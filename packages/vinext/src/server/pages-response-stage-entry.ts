/** Cacheable Pages render/API stage. This is the only Pages Worker stage that imports user pages. */

import { runWithExecutionContext, type ExecutionContextLike } from "vinext/shims/request-context";
import { createWorkerRevalidationContext } from "./worker-revalidation-context.js";
import { withCloudflarePlatform } from "./worker-cloudflare-platform.js";
import {
  isPagesResponseStageProps,
  PAGES_RESPONSE_STAGE_POLICY_OWNER_HEADER,
  PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
  type WorkerResponseStageProps,
} from "./worker-stages.js";
import type {
  VinextRequestStageTransport,
  VinextResponseStageDispatchOptions,
} from "./multi-stage.js";
import { withResponseStageCacheability } from "./response-stage-cacheability.js";
import { VINEXT_PAGES_NO_FALLBACK_HEADER } from "./headers.js";
import {
  applyResponseStagePolicyHeaders,
  stripInheritedResponseStageCookies,
} from "./response-stage-policy.js";
import {
  beginRouteCacheability,
  markRouteCacheabilityDynamic,
} from "vinext/shims/cacheability-classification";
import { preserveFullyBufferedBodyMetadata } from "vinext/shims/unified-request-context";
import { validateCdnRequest } from "./cache-control.js";
import type { RuntimePagesDataKind } from "./pages-route-data-kind.js";
import { createWorkerPrerenderReadinessResponse } from "./worker-prerender-discovery.js";

// @ts-expect-error -- virtual module resolved by vinext at build time
import { registerConfiguredCacheAdapters } from "virtual:vinext-cache-adapters";
// @ts-expect-error -- virtual module resolved by vinext at build time
import { registerConfiguredImageOptimizer } from "virtual:vinext-image-adapters";
// Response-only generated entry: page/API modules and rendering, without the
// user middleware module or request-stage routing runtime.
// @ts-expect-error -- virtual module resolved by vinext at build time
import * as pagesEntry from "virtual:vinext-pages-response-entry";
// @ts-expect-error -- virtual module resolved by vinext at build time
import __cacheabilityManifest from "virtual:vinext-cacheability-manifest";

type PagesWorkerEnv = Record<string, unknown>;

type PagesWorkerExecutionContext = ExecutionContextLike & {
  cache?: unknown;
};

type PagesStreamedHtmlResponse = Response & {
  __vinextStreamedHtmlResponse?: boolean;
};

/** Remove a body length inherited from response staging before transport drops the stream tag. */
function stripStreamedHtmlContentLength(response: Response): Response {
  if (
    (response as PagesStreamedHtmlResponse).__vinextStreamedHtmlResponse !== true ||
    !response.headers.has("Content-Length")
  ) {
    return response;
  }
  try {
    response.headers.delete("Content-Length");
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.delete("Content-Length");
    const stripped = preserveFullyBufferedBodyMetadata(
      response,
      new Response(response.body, {
        headers,
        status: response.status,
        statusText: response.statusText,
      }),
    ) as PagesStreamedHtmlResponse;
    stripped.__vinextStreamedHtmlResponse = true;
    return stripped;
  }
}

export async function renderPagesResponse(
  request: Request,
  env: PagesWorkerEnv | undefined,
  platformCtx: PagesWorkerExecutionContext | undefined,
  props: WorkerResponseStageProps,
  stagedHeaders?: Headers,
  dispatchRequestStage?: VinextRequestStageTransport,
  dispatchOptions: VinextResponseStageDispatchOptions = { cache: "bypass" },
): Promise<Response> {
  // Props from another build or protocol, such as a stored replay that
  // outlived its deploy, are incompatible rather than invalid: check them
  // before this protocol's shape.
  const stage: unknown = props;
  if (
    stage &&
    typeof stage === "object" &&
    typeof Reflect.get(stage, "protocolVersion") === "number" &&
    (Reflect.get(stage, "protocolVersion") !== PAGES_RESPONSE_STAGE_PROTOCOL_VERSION ||
      Reflect.get(stage, "buildId") !== pagesEntry.buildId)
  ) {
    return new Response("Vinext Pages response stage deployment mismatch", { status: 409 });
  }
  if (!isPagesResponseStageProps(props)) {
    return new Response("Invalid vinext Pages response stage", { status: 400 });
  }
  if (props.requestHost !== new URL(request.url).host) {
    return new Response("Invalid vinext Pages response stage", { status: 400 });
  }

  await pagesEntry.__ensureInstrumentation?.(platformCtx);
  registerConfiguredImageOptimizer(env);
  const renderHeaders = new Headers(stagedHeaders ?? props.stagedHeaders ?? []);
  // A request-stage Content-Length describes neither the page nor API body.
  // Do not expose it as response-owned state; user code can still set its own.
  renderHeaders.delete("Content-Length");
  const initialResponseHeaders = new Headers(renderHeaders);
  // Legacy/local callers may supply policy metadata without a staged snapshot.
  // Keep that fallback while treating policy as admission provenance rather
  // than the transport for the response state visible to Pages user code.
  if (props.stagedHeaders === null && stagedHeaders === undefined) {
    applyResponseStagePolicyHeaders(initialResponseHeaders, props.cacheability.policyHeaders);
    applyResponseStagePolicyHeaders(renderHeaders, props.cacheability.policyHeaders);
  }
  let ctx = createWorkerRevalidationContext(
    platformCtx,
    (internalRequest) => {
      if (!dispatchRequestStage) {
        throw new Error("Pages response stage requires a request-stage dispatcher");
      }
      return dispatchRequestStage(internalRequest);
    },
    "node",
  );
  if (props.kind === "pages-prerender-discovery") {
    ctx = { ...ctx, isPrerenderPathDiscovery: true };
  } else if (props.kind === "pages-page" && dispatchOptions.regeneratesStoredEntry === true) {
    ctx = { ...ctx, isStoredEntryRegeneration: true };
  }
  let runtimeDataKind: RuntimePagesDataKind | undefined;
  const runtimeDataKindIsRequestTime = (): boolean => {
    if (props.kind !== "pages-page") return false;
    // A render past a rejecting `fallback: false` page owns its policy.
    const excluded = props.renderOptions?.noFallbackRoutes;
    runtimeDataKind ??= pagesEntry.getRuntimePageDataKind(
      props.resolvedUrl,
      request,
      excluded?.length ? new Set(excluded) : undefined,
    );
    return runtimeDataKind === "server" || runtimeDataKind === "initial";
  };
  const render = async (cacheabilityContext: ExecutionContextLike): Promise<Response> => {
    if (props.kind === "pages-prerender-discovery") {
      const readinessResponse = createWorkerPrerenderReadinessResponse(
        cacheabilityContext,
        request,
      );
      if (readinessResponse) {
        return (await validateCdnRequest(request)) ?? readinessResponse;
      }
      const { handleAppPrerenderEndpoint } = await import("./app-prerender-endpoints.js");
      const response = await runWithExecutionContext(cacheabilityContext, () =>
        handleAppPrerenderEndpoint(request, {
          isPrerenderEnabled: () => true,
          loadPagesRoutes: async () => pagesEntry.pageRoutes,
          // The build reads the built _app and _error from this stage, the one
          // that imports user pages, to classify pages the way Next.js does.
          loadPagesBuildInfo: async () => pagesEntry.__pagesBuildInfo(),
          pathname: new URL(request.url).pathname,
          staticParamsMap: {},
        }),
      );
      return response ?? new Response("This page could not be found", { status: 404 });
    }
    if (props.kind === "pages-api") {
      if (typeof pagesEntry.handleApiRoute !== "function") {
        return new Response("This page could not be found", { status: 404 });
      }
      return runWithExecutionContext(cacheabilityContext, () => {
        beginRouteCacheability("pages-api", props.cacheability.resolvedRoutePathname);
        return pagesEntry.handleApiRoute(
          request,
          props.apiUrl,
          cacheabilityContext,
          new URL(request.url).origin,
          cacheabilityContext.hostRuntime ?? "node",
          initialResponseHeaders,
          undefined,
          props.middlewareSetCookies,
        );
      });
    }
    if (typeof pagesEntry.renderPage !== "function") {
      return new Response("This page could not be found", { status: 404 });
    }
    if (props.sharedAcrossHosts && runtimeDataKindIsRequestTime()) {
      // The build keeps the host in the key of a page that names getInitialProps,
      // or under a custom _app that does. One an imported wrapper attaches is only
      // seen here, after the key was chosen, and it can read the host this entry
      // is shared across, so the render isn't stored. It counts as dynamic, as
      // Next.js counts a getInitialProps page, so a Workers Cache probe of
      // the shared dispatch classifies it as one too.
      void runWithExecutionContext(cacheabilityContext, () =>
        markRouteCacheabilityDynamic("getInitialProps render shares a cache entry across hosts"),
      );
    }
    return stripStreamedHtmlContentLength(
      await pagesEntry.renderPage(
        request,
        props.resolvedUrl,
        null,
        cacheabilityContext,
        renderHeaders,
        props.middlewareSetCookies
          ? { ...props.renderOptions, middlewareSetCookies: props.middlewareSetCookies }
          : (props.renderOptions ?? undefined),
        initialResponseHeaders,
      ),
    );
  };
  const handle = async (cacheabilityContext: ExecutionContextLike): Promise<Response> =>
    stripInheritedResponseStageCookies(await render(cacheabilityContext), renderHeaders);
  const response = await withResponseStageCacheability(
    {
      buildId: pagesEntry.buildId,
      cache: props.kind === "pages-prerender-discovery" ? "bypass" : dispatchOptions.cache,
      context: ctx,
      policyHeaders: props.cacheability.policyHeaders,
      policyHeadersAppliedBeforeRender: true,
      // The page handler's `fallback: false` rejection goes back to the
      // request stage, which resumes routing; only the route that answers is
      // admitted or probed.
      isInternalTransport:
        props.kind === "pages-page" && props.renderOptions?.reportNoFallback
          ? (rendered) =>
              rendered.status === 404 && rendered.headers.has(VINEXT_PAGES_NO_FALLBACK_HEADER)
          : undefined,
      probeMode: props.cacheability.probeMode,
      rawManifest: __cacheabilityManifest,
      registerCacheAdapters: () => registerConfiguredCacheAdapters(env),
      request,
      representation: props.cacheability.representation,
      resolvedRoutePathname: props.cacheability.resolvedRoutePathname,
    },
    handle,
  );
  if (props.kind !== "pages-page") return response;

  const headers = new Headers(response.headers);
  headers.set(
    PAGES_RESPONSE_STAGE_POLICY_OWNER_HEADER,
    runtimeDataKindIsRequestTime() ? "request-time" : "static",
  );
  return preserveFullyBufferedBodyMetadata(
    response,
    new Response(response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    }),
  );
}

export function handleResponseStage(
  request: Request,
  env: PagesWorkerEnv | undefined,
  ctx: PagesWorkerExecutionContext | undefined,
  props: WorkerResponseStageProps,
  dispatchRequestStage: VinextRequestStageTransport,
  options: VinextResponseStageDispatchOptions,
): Promise<Response> {
  // The adapter restored the client's `cf` on this request, so
  // getCloudflareContext() in the render reads it as a single-stage Worker's does.
  return withCloudflarePlatform(
    request,
    env,
    ctx,
    () => renderPagesResponse(request, env, ctx, props, undefined, dispatchRequestStage, options),
    "node",
  );
}
