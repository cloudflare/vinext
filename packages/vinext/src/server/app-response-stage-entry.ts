/** Cacheable App response stage. This is the only multi-stage App entry that imports user routes. */

import rscHandler, {
  __cacheabilityManifest,
  __ensureHybridPagesApplication,
  __ensureInstrumentation,
} from "virtual:vinext-app-response-entry";
import { ensureFetchPatch } from "vinext/shims/fetch-cache";
import { runWithExecutionContext, type ExecutionContextLike } from "vinext/shims/request-context";
import { createRequestContext, runWithRequestContext } from "vinext/shims/unified-request-context";
import { runInWorkStoreScope } from "vinext/shims/internal/work-store-scope";
// @ts-expect-error -- virtual module resolved by vinext
import { registerConfiguredCacheAdapters } from "virtual:vinext-cache-adapters";
// @ts-expect-error -- virtual module resolved by vinext
import { registerConfiguredImageOptimizer } from "virtual:vinext-image-adapters";
import {
  APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
  isAppRouteMissRejection,
  isAppWorkerResponseStageProps,
  type AppWorkerResponseStageProps,
} from "./app-worker-stages.js";
import { serializeImageOptimizationSignalForTransport } from "./image-optimization.js";
import { serializeStaticFileSignalForTransport } from "./static-file-signal.js";
import { createWorkerRevalidationContext } from "./worker-revalidation-context.js";
import { validateCdnRequest } from "./cache-control.js";
import { createWorkerPrerenderReadinessResponse } from "./worker-prerender-discovery.js";
import type {
  VinextCacheFunctionInvocation,
  VinextRequestStageTransport,
  VinextResponseStageDispatchOptions,
} from "./multi-stage.js";
import { withResponseStageCacheability } from "./response-stage-cacheability.js";
import { VINEXT_PAGES_NO_FALLBACK_HEADER } from "./headers.js";
import { attachRequestCfMetadata } from "./request-pipeline.js";
import { serializeResponseStageLinkProvenance } from "./app-response-header-provenance.js";
import {
  attachFrameworkRequestError,
  attachFrameworkRequestRoute,
  captureFrameworkRequestRoute,
  clearFrameworkRequestError,
} from "./request-tracing.js";

type AppResponseStageEnv = Record<string, unknown>;

/** Invoke one transformed public cache function without rendering its owning route. */
export async function invokeCacheFunction(
  invocation: VinextCacheFunctionInvocation,
  env: AppResponseStageEnv | undefined,
  platformCtx: ExecutionContextLike | undefined,
  dispatchRequestStage: VinextRequestStageTransport,
): Promise<void> {
  await __ensureInstrumentation(platformCtx);
  const [{ loadServerAction }, { invokeCacheFunction: invokeRegisteredCacheFunction }] =
    await Promise.all([
      import("@vitejs/plugin-rsc/core/rsc"),
      import("vinext/shims/cache-callable-runtime"),
    ]);
  registerConfiguredCacheAdapters(env);
  ensureFetchPatch();
  const executionContext = createWorkerRevalidationContext(
    platformCtx,
    (request) => dispatchRequestStage(request),
    "node",
  );
  const context = createRequestContext({
    currentFetchCacheMode: invocation.fetchCacheMode,
    currentForceDynamicFetchDefault: invocation.forceDynamicFetchDefault,
    currentFetchRoute: invocation.route,
    currentFetchSoftTags: invocation.softTags,
    executionContext,
    rootParams: invocation.rootParams,
  });
  // Like Next.js, which restores the work store before regenerating a cache
  // entry, the replay runs in the work store scope.
  await runWithRequestContext(context, () =>
    runInWorkStoreScope(() => invokeRegisteredCacheFunction(invocation, loadServerAction)),
  );
}

export async function handleResponseStage(
  request: Request,
  env: AppResponseStageEnv | undefined,
  platformCtx: ExecutionContextLike | undefined,
  props: AppWorkerResponseStageProps,
  dispatchRequestStage: VinextRequestStageTransport,
  options: VinextResponseStageDispatchOptions = { cache: "bypass" },
): Promise<Response> {
  // Props from another build or protocol, such as a stored replay that
  // outlived its deploy, are incompatible rather than invalid: check them
  // before this protocol's shape.
  const stage: unknown = props;
  if (
    stage &&
    typeof stage === "object" &&
    typeof Reflect.get(stage, "protocolVersion") === "number" &&
    (Reflect.get(stage, "protocolVersion") !== APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION ||
      Reflect.get(stage, "buildId") !== (process.env.__VINEXT_BUILD_ID ?? null))
  ) {
    return new Response("Incompatible vinext App response stage", { status: 409 });
  }
  if (!isAppWorkerResponseStageProps(props)) {
    return new Response("Invalid vinext App response stage", { status: 400 });
  }
  if (props.kind === "app-full-request" && props.headRequest) {
    request = attachRequestCfMetadata(new Request(request, { method: "HEAD" }), request);
  }
  if (props.requestOrigin !== new URL(request.url).origin) {
    return new Response("Invalid vinext App response stage", { status: 400 });
  }
  await __ensureInstrumentation(platformCtx);
  if (props.kind === "app-full-request" && props.prerenderDiscovery) {
    await __ensureHybridPagesApplication(platformCtx);
  }
  registerConfiguredImageOptimizer(env);
  let ctx = createWorkerRevalidationContext(
    platformCtx,
    (internalRequest) => dispatchRequestStage(internalRequest),
    "node",
  );
  if (props.kind === "app-full-request" && props.prerenderDiscovery) {
    ctx = { ...ctx, isPrerenderPathDiscovery: true };
  } else if (props.kind === "hybrid-pages" && options.regeneratesStoredEntry === true) {
    ctx = { ...ctx, isStoredEntryRegeneration: true };
  }
  // The request stage authenticated this state against the build's prerender
  // secret. The platform context was rebuilt on the way here (the CDN
  // adapter's gateway and this stage both derive their own), so restore the
  // server-owned build-prerender mark from it, as for discovery above. A
  // cacheability probe carries the same secret, but must still see middleware
  // to classify the route.
  if (
    props.kind === "app-full-request" &&
    props.trustedPrerenderState !== null &&
    props.cacheability.probeMode === null
  ) {
    ctx = { ...ctx, isBuildPrerender: true };
  }
  // The request stage stripped the secret, so a hybrid Pages render can't
  // verify the build's page and params from the header: restore them from the
  // authenticated state, as the Pages response stage does.
  if (props.kind === "app-full-request" && props.trustedPrerenderState?.routeParams) {
    ctx = { ...ctx, prerenderRouteParams: props.trustedPrerenderState.routeParams };
  }
  return withResponseStageCacheability(
    {
      buildId: process.env.__VINEXT_BUILD_ID,
      cache: options.cache,
      context: ctx,
      forceDynamic:
        (props.kind === "app-page" || props.kind === "app-route-handler") &&
        props.forceDynamic === true,
      policyHeaders: props.cacheability.policyHeaders,
      probeMode: props.cacheability.probeMode,
      rawManifest: __cacheabilityManifest,
      recomposesRequestScopedHeaders: props.kind === "app-page" && props.isRscRequest,
      keepsParamsHeader: props.kind === "app-page" && props.interceptionContext !== null,
      // A Pages `fallback: false` or App dynamicParams = false rejection goes
      // back to the request stage, which routes on; only the route that
      // answers is admitted or probed.
      isInternalTransport:
        props.kind === "hybrid-pages" && props.noFallbackRoutes
          ? (rendered) =>
              rendered.status === 404 && rendered.headers.has(VINEXT_PAGES_NO_FALLBACK_HEADER)
          : (props.kind === "app-page" || props.kind === "app-route-handler") &&
              props.reportRouteMiss
            ? (rendered) => isAppRouteMissRejection(props, rendered)
            : undefined,
      registerCacheAdapters: () => registerConfiguredCacheAdapters(env),
      request,
      representation: props.cacheability.representation,
      resolvedRoutePathname: props.cacheability.resolvedRoutePathname,
    },
    async (cacheabilityContext) => {
      if (props.kind === "app-full-request") {
        if (props.prerenderDiscovery) {
          const readinessResponse = createWorkerPrerenderReadinessResponse(
            cacheabilityContext,
            request,
          );
          if (readinessResponse) {
            return (await validateCdnRequest(request)) ?? readinessResponse;
          }
        }
        const fullEntry = await import("virtual:vinext-rsc-entry");
        const render = () =>
          fullEntry.default(
            request,
            cacheabilityContext,
            false,
            undefined,
            null,
            props.trustedPrerenderState,
          );
        let route: string | undefined;
        let result: Response;
        let failure: unknown;
        let failed = false;
        try {
          ({ result, route } = await captureFrameworkRequestRoute(
            () => runWithExecutionContext(cacheabilityContext, render),
            (matchedRoute) => {
              route = matchedRoute;
            },
          ));
        } catch (error) {
          console.error("[vinext] App response stage error:", error);
          failed = true;
          failure = error;
          result = new Response("Internal Server Error", { status: 500 });
        }
        // The image signal shares the static-file signal's token.
        const serialized = serializeImageOptimizationSignalForTransport(
          serializeStaticFileSignalForTransport(result, props.staticFileSignalToken),
          props.staticFileSignalToken,
        );
        return attachFrameworkRequestRoute(
          failed
            ? attachFrameworkRequestError(serialized, failure)
            : clearFrameworkRequestError(serialized),
          route,
        );
      }
      const render = () =>
        rscHandler.handleResponseStage(request, cacheabilityContext, props, options);
      return serializeResponseStageLinkProvenance(
        await runWithExecutionContext(cacheabilityContext, render),
      );
    },
  );
}
