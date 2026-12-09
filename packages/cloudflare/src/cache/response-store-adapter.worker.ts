import type {
  RevalidationInput,
  ResponseStoreLocationHint,
  WorkersResponseStore,
  WorkersResponseStoreClientEnv,
  WorkersResponseStoreEnv,
  WorkersResponseStoreOptions,
} from "@cloudflare/workers-response-store";
import type {
  VinextCacheFunctionInvocation,
  VinextRequestStageTransport,
  VinextResponseStageDispatchOptions,
  VinextResponseStageTransport,
} from "vinext/server/multi-stage";
import {
  NEXTJS_CACHE_HEADER,
  NEXTJS_DEPLOYMENT_ID_HEADER,
  PRERENDER_REVALIDATE_ONLY_GENERATED_HEADER,
  VINEXT_PARAMS_HEADER,
  VINEXT_PRERENDER_SECRET_HEADER,
  VINEXT_RENDERED_PATH_AND_SEARCH_HEADER,
  VINEXT_REVALIDATED_CACHE_TAG_HEADER,
  VINEXT_RSC_COMPLETION_METADATA_HEADER,
  VINEXT_SPECIAL_ERROR_STATUS_HEADER,
  VINEXT_STALE_TIME_PENDING_HEADER,
} from "vinext/internal/server/headers";
import {
  generateETag,
  generatesETags,
  isPageNotModified,
  readPageConditionalRequest,
} from "vinext/internal/server/http-conditional";
import { loadVinextRequestStage } from "vinext/server/request-stage";
import { loadVinextResponseStage } from "vinext/server/response-stage";
import {
  preserveFullyBufferedBodyMetadata,
  traceCachedResponseStart,
} from "vinext/internal/server/response-start-tracing";
import { isWebSocketUpgradeResponse } from "vinext/internal/server/websocket-upgrade-response";
import { isCanonicalAppPage } from "./app-page-parts.js";
import { encodeCloudflareCacheTag } from "./cdn-adapter.runtime.js";
import {
  finalizeGatewayResponse,
  SHARED_RESPONSE_STAGE_HEADER,
  type SharedResponseStage,
} from "./browser-cache-policy.js";
import {
  hasSharedCacheCredentials,
  isNonCacheableCacheControl,
  type CdnAppPageDocument,
} from "vinext/shims/cdn-cache";
import {
  applyRscCompatibilityIdHeader,
  applyRscDeploymentIdHeader,
  createCanonicalRscRequestHeaders,
  createCanonicalRscRequestUrl,
  stripRscCacheBustingSearchParam,
  VINEXT_RSC_BUILD_ID_HEADER,
  VINEXT_RSC_COMPATIBILITY_ID_HEADER,
  VINEXT_RSC_CONTENT_TYPE,
  VINEXT_RSC_VARY_HEADER,
} from "vinext/internal/server/app-rsc-cache-busting";

import {
  CACHE_FUNCTION_REVALIDATOR_ID,
  captureResponseStoreDataRegeneration,
  DATA_REVALIDATOR_ID,
  isResponseStorePageShell,
  PAGE_SHELL_HEADER,
  runWithResponseStoreInvocation,
  setResponseStore,
  trackResponseStoreRegenerationWork,
  WorkersResponseStoreCacheHandler,
  type ResponseStoreInvocationCapture,
} from "./response-store-data.runtime.js";
import {
  decodeResponseStoreSeedEntries,
  RESPONSE_STORE_SEED_PATH,
  responseStoreSeedSecretMatches,
} from "./response-store-seed.js";

type WorkerExecutionContext = {
  exports?: Record<string, unknown>;
  passThroughOnException(): void;
  props?: unknown;
  waitUntil(promise: Promise<unknown>): void;
};
type StageContext = WorkerExecutionContext & {
  assets?: { fetch(request: Request): Response | Promise<Response> };
  hostRuntime?: "worker";
};
type StoredInvocation = {
  props: unknown;
  request: {
    headers: [string, string][];
    method: string;
    url: string;
  };
};
type SerializedInvocation = {
  replayable: boolean;
  serialized: string;
};

export type VinextResponseStoreEnv = WorkersResponseStoreClientEnv | WorkersResponseStoreEnv;

const ROUTE_REVALIDATOR_ID = "vinext:response";
/** Leads the revalidator args of a page part whose render stores both parts. */
const PAGE_PARTS_REVALIDATOR_ARG = "vinext:page-parts";
const RESPONSE_STORE_KEY_PARAM = "__workers_response_store";
/** A replay header name: replay headers are stored lowercase. */
const SEGMENT_PREFETCH_HEADER = "next-router-segment-prefetch";
const AGE_BASIS_HEADER = "X-Workers-Response-Store-Age-Basis";
const STORED_WITHOUT_ETAG_HEADER = "X-Vinext-Response-Store-Without-ETag";
const WARMUP_USER_AGENT = "vinext-cloudflare-cdn-warm";
const REPLAY_REQUEST_HEADERS = VINEXT_RSC_VARY_HEADER.split(",").map((name) =>
  name.trim().toLowerCase(),
);
const CACHE_REQUEST_VARY_HEADERS = REPLAY_REQUEST_HEADERS.map((name): [string, string] => [
  name,
  "vinext-keyed",
]);

function stageContext(ctx: WorkerExecutionContext, env: VinextResponseStoreEnv): StageContext {
  const assets = Reflect.get(env, "ASSETS");
  return Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx, {
    ...(assets && typeof assets === "object" && typeof Reflect.get(assets, "fetch") === "function"
      ? { assets }
      : {}),
    ...(ctx.exports ? { exports: ctx.exports } : {}),
    hostRuntime: "worker" as const,
    passThroughOnException: () => ctx.passThroughOnException(),
    ...(ctx.props === undefined ? {} : { props: ctx.props }),
    waitUntil: (promise: Promise<unknown>) => {
      trackResponseStoreRegenerationWork(promise);
      ctx.waitUntil(promise);
    },
  });
}

function safeProps(props: unknown): unknown {
  const copy = JSON.parse(JSON.stringify(props)) as unknown;
  if (copy && typeof copy === "object") {
    if ("draftModeCookie" in copy) copy.draftModeCookie = null;
    if ("middlewareCookieOverlay" in copy) copy.middlewareCookieOverlay = null;
  }
  return copy;
}

function replayHeaders(request: Request): [string, string][] {
  return REPLAY_REQUEST_HEADERS.flatMap((name): [string, string][] => {
    const value = request.headers.get(name);
    return value === null ? [] : [[name, value]];
  });
}

function isReplayableInvocation(request: Request, props: unknown): boolean {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return false;
  if (hasSharedCacheCredentials(request.headers)) return false;
  return !(
    props &&
    typeof props === "object" &&
    (["draftModeCookie", "middlewareCookieOverlay"] as const).some(
      (name) => name in props && Reflect.get(props, name) !== null,
    )
  );
}

function prepareInvocation(request: Request, props: unknown): StoredInvocation {
  return {
    props: safeProps(props),
    request: {
      headers: replayHeaders(request),
      method: request.method,
      url: request.url,
    },
  };
}

function serializeInvocation(request: Request, props: unknown): string {
  return JSON.stringify(prepareInvocation(request, props));
}

// A Request built from the stored URL carries no Host header, and a Pages
// render reads the host from its request headers, so a dispatch replay keeps
// the host it was filled on.
function serializeDispatchInvocation(invocation: StoredInvocation): string {
  return JSON.stringify({
    ...invocation,
    request: {
      ...invocation.request,
      headers: [...invocation.request.headers, ["host", new URL(invocation.request.url).host]],
    },
  });
}

function parseInvocation(value: unknown): StoredInvocation {
  if (typeof value !== "string") throw new TypeError("Invalid vinext response-store invocation");
  const invocation = JSON.parse(value) as StoredInvocation;
  if (
    !invocation ||
    typeof invocation !== "object" ||
    !invocation.request ||
    typeof invocation.request.url !== "string" ||
    typeof invocation.request.method !== "string" ||
    !Array.isArray(invocation.request.headers)
  ) {
    throw new TypeError("Invalid vinext response-store invocation");
  }
  return invocation;
}

function restoreRequest(invocation: StoredInvocation): Request {
  return new Request(invocation.request.url, {
    headers: invocation.request.headers,
    method: invocation.request.method,
  });
}

async function invokeRequestStage(
  request: Request,
  env: VinextResponseStoreEnv,
  ctx: WorkerExecutionContext,
): Promise<Response> {
  const { handleRequestStage } = await loadVinextRequestStage<
    VinextResponseStoreEnv,
    StageContext
  >();
  return handleRequestStage(
    request,
    env,
    stageContext(ctx, env),
    async (request, props, options) => {
      const identity = options.revalidatedCacheIdentity;
      if (identity && request.headers.has(PRERENDER_REVALIDATE_ONLY_GENERATED_HEADER)) {
        const generated = await isPageGenerated(identity);
        if (generated !== true) return notGeneratedResponse(generated);
        // A generated page revalidates as any other: the render's own check
        // reads the data cache, which doesn't hold the gateway's pages.
        const headers = new Headers(request.headers);
        headers.delete(PRERENDER_REVALIDATE_ONLY_GENERATED_HEADER);
        request = new Request(request, { headers });
      }
      const response = await invokeResponseStage(request, props, env, ctx, {
        cache: options.cache,
      });
      return identity ? storeRevalidatedPage(response, request, props, identity) : response;
    },
  );
}

/**
 * Whether the Store holds the page under its cookie-less GET's identity, as
 * Next.js asks its response cache before an `unstable_onlyGenerated`
 * revalidation (route-modules/pages/pages-handler.ts:553, v16.4.6). Undefined
 * when the lookup failed.
 */
async function isPageGenerated(identity: {
  props: unknown;
  request: Request;
}): Promise<boolean | undefined> {
  const stored = await readStoredResponse(
    await cacheRequest(prepareInvocation(identity.request, identity.props)),
  );
  if (stored === undefined) return undefined;
  if (stored === null) return false;
  void stored.body?.cancel().catch(() => {});
  return true;
}

/**
 * Next.js's answer to an `unstable_onlyGenerated` revalidation of a page it
 * hasn't generated, which `res.revalidate()` accepts without regenerating
 * anything. A failed lookup is a 500 instead, so the call fails rather than
 * silently skipping a page that may be stored.
 */
function notGeneratedResponse(generated: false | undefined): Response {
  return generated === false
    ? new Response("This page could not be found", {
        status: 404,
        headers: { [NEXTJS_CACHE_HEADER]: "REVALIDATED" },
      })
    : new Response(null, { status: 500 });
}

/**
 * Store a Pages page `res.revalidate()` regenerated under the identity of the
 * page's cookie-less GET, which reads it from then on, as Next.js stores the
 * entry its revalidation renders and serves it
 * (server/api-utils/node/api-resolver.ts:247, v16.4.6): the page renders once.
 *
 * The page's other stored responses (its `/_next/data` JSON, a HEAD, another
 * host's) can't be keyed from this render, so the path tag is purged first,
 * edge copies included, and the page is stored after it. The returned
 * response then drops the regenerated tag, which would make
 * `res.revalidate()` purge the page just stored. A failed purge leaves the
 * tag to it and stores nothing; a failed write leaves the page to its next
 * request.
 */
async function storeRevalidatedPage(
  response: Response,
  dispatchRequest: Request,
  dispatchProps: unknown,
  identity: { props: unknown; request: Request },
): Promise<Response> {
  const encodedTag = response.headers.get(VINEXT_REVALIDATED_CACHE_TAG_HEADER);
  if (!encodedTag || !isCacheable(response, identity.request) || !response.body) return response;
  const [returned, stored] = response.body.tee();
  const headers = new Headers(response.headers);
  try {
    await responseStore.purge({ tags: [encodeCloudflareCacheTag(decodeURIComponent(encodedTag))] });
  } catch (error) {
    await stored.cancel().catch(() => {});
    console.error(
      JSON.stringify({
        message: "Vinext response-store failed to purge a revalidated page",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return new Response(returned, response);
  }
  headers.delete(VINEXT_REVALIDATED_CACHE_TAG_HEADER);
  try {
    // Stored as a MISS of that GET stores it: the read sets its own cache
    // state, and the regenerated tag is the revalidation's alone.
    const storedHeaders = new Headers(headers);
    storedHeaders.delete(NEXTJS_CACHE_HEADER);
    const invocation = prepareInvocation(identity.request, identity.props);
    const page = new Response(stored, {
      headers: storedHeaders,
      status: response.status,
      statusText: response.statusText,
    });
    await responseStore.put(
      await cacheRequest(invocation),
      await forStorage(withoutRequestScopedHeaders(page, identity.props), identity.props),
      {
        coalesce: true,
        purgeExisting: true,
        // A Pages page regenerates from a real GET of the page, as a GET
        // the gateway stores does (`regenerateFromDispatch`).
        revalidator: routeRevalidator(
          serializeDispatchInvocation(
            prepareInvocation(new Request(dispatchRequest.url, { method: "GET" }), dispatchProps),
          ),
          false,
        ),
      },
    );
  } catch (error) {
    await stored.cancel().catch(() => {});
    console.error(
      JSON.stringify({
        message: "Vinext response-store failed to store a revalidated page",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  return new Response(returned, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

async function invokeResponseStage(
  request: Request,
  props: unknown,
  env: VinextResponseStoreEnv,
  ctx: WorkerExecutionContext,
  stageOptions: Pick<
    VinextResponseStageDispatchOptions,
    "cache" | "regeneratesDataEntry" | "regeneratesStoredEntry" | "renderWholeDocument"
  >,
  capture?: ResponseStoreInvocationCapture,
  invocation?: SerializedInvocation,
): Promise<Response> {
  const context = stageContext(ctx, env);
  const dispatchRequestStage: VinextRequestStageTransport = (request) =>
    invokeRequestStage(request, env, ctx);
  const { handleResponseStage } = await loadVinextResponseStage<
    VinextResponseStoreEnv,
    StageContext
  >();
  const storedInvocation = invocation ?? {
    replayable: isReplayableInvocation(request, props),
    serialized: serializeInvocation(request, props),
  };
  return runWithResponseStoreInvocation(
    storedInvocation.serialized,
    storedInvocation.replayable,
    () => handleResponseStage(request, env, context, props, dispatchRequestStage, stageOptions),
    capture,
  );
}

export function createVinextResponseStoreOptions<Env extends VinextResponseStoreEnv>(
  configuration?: Record<string, unknown>,
): WorkersResponseStoreOptions<Env> {
  const locationHint = configuration?.locationHint;
  if (locationHint !== undefined && typeof locationHint !== "string") {
    throw new TypeError("Workers Response Store locationHint must be a string");
  }
  const shards = configuration?.shards;
  if (shards !== undefined && typeof shards !== "number") {
    throw new TypeError("Workers Response Store shards must be a number");
  }
  const purgeBatchWindow = configuration?.purgeBatchWindow;
  if (purgeBatchWindow !== undefined && typeof purgeBatchWindow !== "number") {
    throw new TypeError("Workers Response Store purgeBatchWindow must be a number");
  }
  return {
    ...(locationHint === undefined
      ? {}
      : { locationHint: locationHint as ResponseStoreLocationHint }),
    ...(purgeBatchWindow === undefined ? {} : { purgeBatchWindow }),
    ...(shards === undefined ? {} : { shards }),
    async regenerate(input: RevalidationInput, { env, ctx }): Promise<Response> {
      if (input.id === ROUTE_REVALIDATOR_ID) {
        const invocation = parseInvocation(input.args.at(-1));
        const request = restoreRequest(invocation);
        // Regenerating one part of a page rewrites the other too, as the
        // render that stored it did.
        const otherPart =
          input.args.length > 1 && input.args[0] === PAGE_PARTS_REVALIDATOR_ARG
            ? otherPagePart(request, invocation.props)
            : undefined;
        const capture = otherPagePartCapture(otherPart);
        // No client waits on a regeneration, so it renders the document
        // whole, as Next.js renders a static page. Only the store invokes
        // this callback, and only for an entry it holds, so the render may
        // skip request-time admission such as getStaticPaths().
        const response = await invokeResponseStage(
          request,
          invocation.props,
          env,
          ctx,
          { cache: "shared", regeneratesStoredEntry: true, renderWholeDocument: true },
          capture,
        );
        if (!isCacheable(response, request)) {
          await response.body?.cancel().catch(() => {});
          void capture.rscData?.catch(() => {});
          throw new Error("Vinext response-stage regeneration was not cacheable");
        }
        const stored = withoutRequestScopedHeaders(response, invocation.props);
        // The Store can cancel unawaited work once the regeneration returns.
        try {
          await putOtherPagePart(otherPart, capture, stored);
        } catch (error) {
          console.error(
            JSON.stringify({
              message: "Vinext response-store regeneration failed to store the page's other part",
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
        return forStorage(stored, invocation.props);
      }
      if (
        input.id === CACHE_FUNCTION_REVALIDATOR_ID &&
        typeof input.args[0] === "string" &&
        typeof input.args[1] === "string"
      ) {
        const invocation = JSON.parse(input.args[1]) as VinextCacheFunctionInvocation;
        if (
          !invocation ||
          typeof invocation.referenceId !== "string" ||
          typeof invocation.encryptedArgs !== "string" ||
          !invocation.rootParams ||
          typeof invocation.rootParams !== "object" ||
          !Array.isArray(invocation.softTags)
        ) {
          throw new TypeError("Invalid vinext cache function invocation");
        }
        return captureResponseStoreDataRegeneration(input.args[0], async () => {
          const responseStage = await loadVinextResponseStage<
            VinextResponseStoreEnv,
            StageContext
          >();
          if (!responseStage.invokeCacheFunction) {
            throw new Error("The vinext response stage cannot invoke cache functions");
          }
          await responseStage.invokeCacheFunction(
            invocation,
            env,
            stageContext(ctx, env),
            (request) => invokeRequestStage(request, env, ctx),
          );
        });
      }
      if (input.id === DATA_REVALIDATOR_ID && typeof input.args[0] === "string") {
        const invocation = parseInvocation(input.args.at(-1));
        // A shell regenerates as a render that misses it stores it. Any other
        // entry may be read in the part of the page a stored shell holds,
        // which only a whole render runs: resuming the shell would never call
        // the cached function, and the regeneration would rewrite nothing.
        // A path's own shell under its page's keys regenerates under them.
        const replay = input.args.length > 2 ? parseDataReplay(input.args[1]) : undefined;
        const isShell = replay?.shell === true;
        const pageParts = replay?.pageParts;
        return captureResponseStoreDataRegeneration(
          input.args[0],
          async () => {
            const response = await invokeResponseStage(
              restoreRequest(invocation),
              invocation.props,
              env,
              ctx,
              isShell ? { cache: "bypass" } : { cache: "bypass", regeneratesDataEntry: true },
              pageParts ? { pageParts } : undefined,
            );
            await response.body?.pipeTo(new WritableStream());
            // The App and Pages response stages refuse another build's invocation
            // with a 409. The entry outlives deploys; its page replay doesn't.
            if (response.status === 409) return "incompatible";
          },
          replay?.ownShell === true,
        );
      }
      throw new Error(`Unknown vinext response-store revalidator ${input.id}`);
    },
  };
}

/**
 * The URL a stored invocation is keyed by. The Cache API ignores `Vary`, so the
 * router headers that pick an RSC representation (`RSC`, `Next-Router-Prefetch`,
 * `Next-Router-Segment-Prefetch`, the others in `VINEXT_RSC_VARY_HEADER`) are
 * in the key with their values, as the invocation's replay headers. That makes
 * `_rsc`, a hash of those same headers, redundant, and `dpl` never selects a
 * response, so both leave the key. A segment prefetch is keyed by its pathname
 * and headers only (`SEGMENT_PREFETCH_CACHE_KEY_HEADERS`,
 * server/app-segment-data.ts): no query selects segment data.
 *
 * `x-deployment-id` stays out too: keys are isolated per Worker version, so a
 * client of an older deployment never shares this version's entries.
 */
function cacheKeyUrl(invocation: StoredInvocation): URL {
  const url = new URL(invocation.request.url);
  const isSegmentPrefetch = invocation.request.headers.some(
    ([name]) => name.toLowerCase() === SEGMENT_PREFETCH_HEADER,
  );
  if (isSegmentPrefetch) {
    url.search = "";
  } else {
    url.searchParams.delete("_rsc");
    url.searchParams.delete("dpl");
  }
  return url;
}

async function cacheRequest(invocation: StoredInvocation): Promise<Request> {
  // The stored loopback request includes transport headers that change on every
  // edge invocation; only stable response-stage selectors belong in the key.
  const url = cacheKeyUrl(invocation);
  const identity = JSON.stringify([
    invocation.request.method,
    url.toString(),
    invocation.props,
    invocation.request.headers,
  ]);
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity)),
  );
  url.searchParams.set(
    RESPONSE_STORE_KEY_PARAM,
    `v1.${[...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`,
  );
  return storeKeyRequest(url.toString());
}

function storeKeyRequest(url: string): Request {
  // The opaque URL already partitions these selectors. Keep every Vary field
  // present so cache-selection rules agree on the selected representation.
  return new Request(url, {
    headers: CACHE_REQUEST_VARY_HEADERS,
    method: "GET",
    // A stored redirect is the response; following it would look up its target.
    redirect: "manual",
  });
}

/**
 * What a data revalidator replays beside the render: whether its entry is a
 * shell, its page's keys, and whether the entry is a part of a path's own
 * shell. Each field is optional: a shell with no page keys serializes as
 * `{"shell":true}`.
 */
function parseDataReplay(value: unknown): {
  ownShell: boolean;
  pageParts: ResponseStoreInvocationCapture["pageParts"];
  shell: boolean;
} {
  let replay: unknown;
  try {
    replay = typeof value === "string" ? JSON.parse(value) : undefined;
  } catch {
    replay = undefined;
  }
  if (replay === null || typeof replay !== "object") {
    return { ownShell: false, pageParts: undefined, shell: false };
  }
  const document = Reflect.get(replay, "document");
  const rsc = Reflect.get(replay, "rsc");
  const pageParts = {
    ...(typeof document === "string" ? { document: storeKeyRequest(document) } : {}),
    ...(typeof rsc === "string" ? { rsc: storeKeyRequest(rsc) } : {}),
  };
  return {
    ownShell: Reflect.get(replay, "ownShell") === true,
    pageParts: Object.keys(pageParts).length ? pageParts : undefined,
    // A path's own shell is a shell too.
    shell: Reflect.get(replay, "shell") === true || Reflect.get(replay, "ownShell") === true,
  };
}

/**
 * The request stage recomposes the routed params and path on every App page
 * RSC response, HITs included, so such an entry shared across queries must not
 * carry the values of the request that filled it. Every other response kind
 * (route handlers, metadata routes, HTML, Pages) keeps its headers as rendered.
 * Under an interception context the params stay: an intercepted response's
 * include its target's, which the request stage doesn't match, and the key
 * holds the context.
 */
function withoutRequestScopedHeaders(response: Response, responseStageProps: unknown): Response {
  const isAppPageRsc =
    responseStageProps !== null &&
    typeof responseStageProps === "object" &&
    Reflect.get(responseStageProps, "kind") === "app-page" &&
    Reflect.get(responseStageProps, "isRscRequest") === true;
  // Only the data cache marks a path's own shell, which is never served.
  if (!isAppPageRsc && !response.headers.has(PAGE_SHELL_HEADER)) return response;
  const headers = new Headers(response.headers);
  headers.delete(PAGE_SHELL_HEADER);
  if (isAppPageRsc) {
    if (Reflect.get(responseStageProps, "interceptionContext") == null) {
      headers.delete(VINEXT_PARAMS_HEADER);
    }
    headers.delete(VINEXT_RENDERED_PATH_AND_SEARCH_HEADER);
  }
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

/**
 * The revalidator of a page part. One whose render stores the page's other
 * part says so, as a public config policy's full-URL entry stores its own.
 */
function routeRevalidator(serializedInvocation: string, storesOtherPart: boolean) {
  return {
    id: ROUTE_REVALIDATOR_ID,
    args: storesOtherPart
      ? [PAGE_PARTS_REVALIDATOR_ARG, serializedInvocation]
      : [serializedInvocation],
  };
}

/** The invocation an RSC navigation to an HTML invocation's page stores under. */
function rscPartInvocation(htmlRequest: Request, htmlProps: unknown): StoredInvocation {
  return prepareInvocation(
    new Request(new URL(createCanonicalRscRequestUrl(htmlRequest.url), htmlRequest.url), {
      headers: createCanonicalRscRequestHeaders(),
    }),
    { ...(htmlProps as Record<string, unknown>), isRscRequest: true, renderMode: "navigation" },
  );
}

/** The invocation an HTML request for an RSC invocation's page stores under. */
function documentPartInvocation(rscRequest: Request, rscProps: unknown): StoredInvocation {
  const url = new URL(rscRequest.url);
  stripRscCacheBustingSearchParam(url);
  return prepareInvocation(new Request(url), {
    ...(rscProps as Record<string, unknown>),
    isRscRequest: false,
  });
}

/**
 * The page's RSC payload an HTML render produced, with its document's headers
 * and status.
 */
function rscPartResponse(htmlResponse: Response, rscData: ArrayBuffer): Response {
  const headers = new Headers(htmlResponse.headers);
  headers.delete("Content-Length");
  headers.delete("Link");
  headers.delete("X-Vinext-Response-Store-Replayable");
  headers.delete(VINEXT_PARAMS_HEADER);
  headers.delete(VINEXT_RENDERED_PATH_AND_SEARCH_HEADER);
  headers.set("Content-Type", VINEXT_RSC_CONTENT_TYPE);
  headers.set("Vary", VINEXT_RSC_VARY_HEADER);
  applyRscCompatibilityIdHeader(headers);
  applyRscDeploymentIdHeader(headers);
  // The request stage sends it to a Link's segment prefetch as a 200.
  if (isStoredErrorStatus(htmlResponse.status)) {
    headers.set(VINEXT_SPECIAL_ERROR_STATUS_HEADER, String(htmlResponse.status));
  }
  return new Response(rscData, {
    headers,
    // As in Next.js, the page's RSC payload takes its document's status,
    // except that it carries a redirect as a 200.
    status: htmlResponse.status >= 300 && htmlResponse.status < 400 ? 200 : htmlResponse.status,
  });
}

/**
 * The page's document an RSC render produced, with the headers an HTML request
 * for the page stores: the RSC response's, without the payload's own.
 */
function documentPartResponse(rscResponse: Response, document: CdnAppPageDocument): Response {
  const headers = new Headers(rscResponse.headers);
  for (const name of [
    "Content-Length",
    NEXTJS_DEPLOYMENT_ID_HEADER,
    VINEXT_RSC_BUILD_ID_HEADER,
    VINEXT_RSC_COMPATIBILITY_ID_HEADER,
    VINEXT_RSC_COMPLETION_METADATA_HEADER,
    VINEXT_STALE_TIME_PENDING_HEADER,
  ]) {
    headers.delete(name);
  }
  headers.set("Content-Type", "text/html; charset=utf-8");
  if (document.linkHeader) headers.append("Link", document.linkHeader);
  return new Response(document.html, { headers, status: rscResponse.status });
}

type PagePart = { invocation: StoredInvocation; kind: "document" | "rsc" };

/**
 * The other part of the page a canonical App page render stores. Next.js
 * keeps a page's document and RSC payload in one entry, so a render that
 * stores one part also stores the other, under the key a request for that
 * part reads. A variant has no other part.
 */
function otherPagePart(identityRequest: Request, identityProps: unknown): PagePart | undefined {
  if (isCanonicalAppPage(identityProps, false)) {
    return { invocation: rscPartInvocation(identityRequest, identityProps), kind: "rsc" };
  }
  if (isCanonicalAppPage(identityProps, true)) {
    return { invocation: documentPartInvocation(identityRequest, identityProps), kind: "document" };
  }
  return undefined;
}

/** What a render captures for the other part of its page. */
function otherPagePartCapture(part: PagePart | undefined): ResponseStoreInvocationCapture {
  if (part?.kind === "rsc") return { captureRscData: true };
  if (part?.kind === "document") return { captureDocument: true };
  return {};
}

/**
 * Store the other part of the page from the render that stores this one.
 * Admission settles the document before it completes the response. A miss
 * stores it first, so a failed write leaves the render's own part missing too
 * and the next miss retries both. A regeneration's other part stays stale
 * when it fails, so the next read of that part regenerates it. Concurrent
 * misses coalesce each key on its own, so their parts can come from different
 * renders of the page.
 */
async function putOtherPagePart(
  part: PagePart | undefined,
  capture: ResponseStoreInvocationCapture,
  stored: Response,
  replacesShell = false,
): Promise<void> {
  let response: Response;
  if (part?.kind === "rsc" && capture.rscData) {
    response = rscPartResponse(stored, await capture.rscData);
  } else if (part?.kind === "document" && capture.document) {
    response = documentPartResponse(stored, capture.document);
  } else {
    return;
  }
  const result = await responseStore.put(
    await cacheRequest(part.invocation),
    await forStorage(response, part.invocation.props),
    {
      coalesce: true,
      // Replacing a stored part doesn't purge its edge copy: one more purge for
      // every regeneration would spend the account's shared purge budget. The
      // edge keeps an earlier render's part until its own policy ends. A path's
      // own shell, which the gateway or the render found there, is purged, as
      // the gateway's read would find it, not the page.
      ...(replacesShell ? { purgeExisting: true } : {}),
      revalidator: routeRevalidator(JSON.stringify(part.invocation), true),
    },
  );
  // An unpublished write leaves the pair to the next miss.
  if (!result.backingStoreUpdated) {
    throw new Error(`Vinext response-store did not publish the App page ${part.kind} part`);
  }
}

// A page's notFound(), forbidden() and unauthorized() are stored with their
// status, as in Next.js.
function isStoredErrorStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 404;
}

function isCacheable(response: Response, request: Request): boolean {
  const policy =
    response.headers.get("Cloudflare-CDN-Cache-Control") ??
    response.headers.get("CDN-Cache-Control") ??
    response.headers.get("Cache-Control");
  return (
    response.status >= 200 &&
    // A 304 answers one request's precondition; it is not the page.
    response.status !== 304 &&
    // A 206 for a Range request holds only the part that request selected.
    // Next.js still stores a static route handler's 206, which no Range selects.
    !(response.status === 206 && request.headers.has("Range")) &&
    (response.status < 400 || isStoredErrorStatus(response.status)) &&
    policy !== null &&
    !isNonCacheableCacheControl(policy)
  );
}

/**
 * A page's 304 headers. Next.js sends the 304 before it sets the payload's
 * headers, so it carries no representation or body framing headers.
 */
function notModifiedHeaders(source: Headers): Headers {
  const headers = new Headers(source);
  for (const name of ["Content-Encoding", "Content-Length", "Content-Type", "Transfer-Encoding"]) {
    headers.delete(name);
  }
  return headers;
}

/** Send the 304 for a page whose ETag matched the request's If-None-Match. */
function notModifiedResponse(response: Response): Response {
  void response.body?.cancel().catch(() => {});
  return new Response(null, { headers: notModifiedHeaders(response.headers), status: 304 });
}

/**
 * Whether Next.js sends this stored response with an ETag, which answers a
 * conditional request. `sendRenderResult` gives a page's HTML one, but not its
 * RSC payload or a Pages data request's JSON: it sends those from a Buffer,
 * which it treats as dynamic. It gives a Pages page one whatever its status,
 * but a Pages redirect is sent without an ETag, as is a route handler's
 * response. A Pages API response is never stored.
 */
function answersConditionalRequest(responseStageProps: unknown, status: number): boolean {
  if (responseStageProps === null || typeof responseStageProps !== "object") return false;
  const kind = Reflect.get(responseStageProps, "kind");
  if (kind === "app-page" || kind === "app-not-found") {
    return Reflect.get(responseStageProps, "isRscRequest") !== true;
  }
  let isDataRequest: boolean;
  if (kind === "hybrid-pages") {
    if (Reflect.get(responseStageProps, "resourceKind") !== "page") return false;
    isDataRequest = Reflect.get(responseStageProps, "isDataRequest") === true;
  } else if (kind === "pages-page") {
    const renderOptions: unknown = Reflect.get(responseStageProps, "renderOptions");
    isDataRequest =
      renderOptions !== null &&
      typeof renderOptions === "object" &&
      Reflect.get(renderOptions, "isDataReq") === true;
  } else {
    return false;
  }
  return !isDataRequest && (status < 300 || isStoredErrorStatus(status));
}

/**
 * The entry to store for a response. A page is stored with Next.js's ETag, a
 * hash of its payload, so a regeneration that renders the same page keeps the
 * validator its clients hold. Reading the body never delays a client:
 * admission reads its own branch of the body, no client waits on a
 * regeneration, and a fill's client waits for the store's write.
 *
 * The store gives an entry without an ETag a per-revision one, which Next.js
 * never sends, so such an entry is marked to drop it from its HITs.
 */
async function forStorage(response: Response, responseStageProps: unknown): Promise<Response> {
  const headers = new Headers(response.headers);
  let body: ArrayBuffer | ReadableStream<Uint8Array> | null = response.body;
  if (
    response.body !== null &&
    generatesETags() &&
    answersConditionalRequest(responseStageProps, response.status)
  ) {
    body = await response.arrayBuffer();
    // Next.js hashes the string it decodes from the rendered page.
    headers.set("ETag", generateETag(new TextDecoder().decode(body)));
  } else if (headers.has("ETag")) {
    return response;
  } else {
    headers.set(STORED_WITHOUT_ETAG_HEADER, "1");
  }
  return new Response(body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

/** Whether the stage renders an App page, whose MISS Next.js stores before it sends it. */
function isAppPageStage(responseStageProps: unknown): boolean {
  if (responseStageProps === null || typeof responseStageProps !== "object") return false;
  const kind = Reflect.get(responseStageProps, "kind");
  return kind === "app-page" || kind === "app-not-found";
}

/**
 * Whether Next.js sends this App page document with its ETag on a MISS too.
 * Its response cache buffers a page it stores into the string it sends
 * (server/response-cache/utils.ts), and `sendRenderResult` hashes that string
 * (server/send-payload.ts). The App render streams it here, and the adapter
 * stores it, so the adapter buffers it to send its ETag, which replaces one the
 * page set, as `sendEtagResponse` does.
 */
function sendsAppPageContentEtag(responseStageProps: unknown, rendered: Response): boolean {
  return (
    isAppPageStage(responseStageProps) &&
    generatesETags() &&
    answersConditionalRequest(responseStageProps, rendered.status)
  );
}

/** Whether a request's validators match a page's ETag, as Next.js's `fresh` checks. */
function isRequestFresh(request: Request, etag: string): boolean {
  return isPageNotModified(readPageConditionalRequest(request), etag);
}

/**
 * Send a stored response as Next.js sends a cached one, answering a page's
 * conditional request. With `generateEtags: false`, Next.js keeps an ETag the
 * page set but never answers a conditional request with it.
 */
function storedForRequest(
  stored: Response,
  request: Request,
  responseStageProps: unknown,
): Response {
  if (stored.headers.has(STORED_WITHOUT_ETAG_HEADER)) {
    const headers = new Headers(stored.headers);
    headers.delete("ETag");
    headers.delete(STORED_WITHOUT_ETAG_HEADER);
    return new Response(stored.body, {
      headers,
      status: stored.status,
      statusText: stored.statusText,
    });
  }
  const etag = stored.headers.get("ETag");
  return etag &&
    generatesETags() &&
    answersConditionalRequest(responseStageProps, stored.status) &&
    isRequestFresh(request, etag)
    ? notModifiedResponse(stored)
    : stored;
}

/** A stored response, `null` for the Store's miss, or `undefined` when the lookup failed. */
async function readStoredResponse(key: Request): Promise<Response | null | undefined> {
  try {
    const response = await responseStore.fetch(key);
    // The backend's marker distinguishes a stored 404 from its 404 cache miss.
    const storeStatus = response.headers.get("X-Workers-Response-Store");
    if (
      (response.status >= 200 && response.status < 400) ||
      (isStoredErrorStatus(response.status) &&
        (storeStatus === "BLOB-FRESH" || storeStatus === "BLOB-STALE"))
    )
      return response;
    void response.body?.cancel().catch(() => {});
    if (response.status === 404 && storeStatus === "MISS") {
      return null;
    }
    throw new Error(`Workers Response Store returned ${response.status}`);
  } catch (error) {
    console.error(
      JSON.stringify({
        message: "Vinext response-store response lookup failed; treating as a cache miss",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return undefined;
  }
}

function publicResponse(
  response: Response,
  cacheStatus: string,
  responseStageProps: unknown,
  pendingAdmission = false,
  requestMethod?: string,
): Response {
  // Rebuilding an upgrade drops its `webSocket`, and workerd then rejects the
  // status 101. The stage bypasses the store for it, so return it as is.
  if (isWebSocketUpgradeResponse(response)) return response;
  const headers = new Headers(response.headers);
  const publicCacheStatus =
    cacheStatus === "HIT" && headers.get("CF-Cache-Status") === "UPDATING"
      ? "UPDATING"
      : cacheStatus;
  const ageBasis = /^(\d+):(\d+)$/.exec(headers.get(AGE_BASIS_HEADER) ?? "");
  if (cacheStatus === "HIT" && ageBasis) {
    const elapsed = (BigInt(Date.now()) - BigInt(ageBasis[1])) / 1000n;
    headers.set("Age", String(BigInt(ageBasis[2]) + (elapsed > 0n ? elapsed : 0n)));
  }
  for (const name of [
    "Cache-Tag",
    "CDN-Cache-Control",
    "CF-Cache-Status",
    "Cloudflare-CDN-Cache-Control",
    "X-Workers-Response-Store",
    AGE_BASIS_HEADER,
    "X-Workers-Response-Store-Binding-Invocation",
    "X-Workers-Response-Store-Revision",
  ]) {
    headers.delete(name);
  }
  if (publicCacheStatus) {
    headers.set("X-Nextjs-Cache", publicCacheStatus);
    headers.set("X-Vinext-Cache", publicCacheStatus);
  }
  const cacheControl = headers.get("Cache-Control");
  // Admission can still find a late dynamic API, so the browser must not keep
  // this response: a dynamic render is no-store in Next.js. This is the same
  // pending policy the framework sends when it caches the response itself.
  if (pendingAdmission && (!cacheControl || !isNonCacheableCacheControl(cacheControl, "browser"))) {
    headers.set("Cache-Control", "no-store, must-revalidate");
  }
  return traceCachedResponseStart(
    new Response(response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    }),
    publicCacheStatus ?? null,
    responseStageProps,
    requestMethod,
  );
}

let responseStore: WorkersResponseStore;

/**
 * Store the prerendered data cache entries `vinext deploy` sends, through the
 * data adapter's own `set()`, as a request storing them would. Like the
 * `/__vinext/prerender/*` endpoints, it answers only the build's prerender
 * secret, which rotates per build, so a deploy reaches only the version it
 * uploaded: any other request gets a 404, which the deploy retries while the
 * previous version still answers.
 */
async function seedDataCache(request: Request): Promise<Response> {
  const notFound = () => new Response(null, { status: 404 });
  if (request.method !== "POST") return notFound();
  const { requestStagePrerenderSecret } = await loadVinextRequestStage<
    VinextResponseStoreEnv,
    StageContext
  >();
  if (
    !responseStoreSeedSecretMatches(
      request.headers.get(VINEXT_PRERENDER_SECRET_HEADER),
      requestStagePrerenderSecret,
    )
  ) {
    return notFound();
  }
  const entries = decodeResponseStoreSeedEntries(await request.text());
  if (!entries) return new Response(null, { status: 400 });
  const dataCache = new WorkersResponseStoreCacheHandler(responseStore);
  try {
    await Promise.all(entries.map((entry) => dataCache.set(entry.key, entry.value, entry.context)));
  } catch (error) {
    console.error(
      JSON.stringify({
        message: "Vinext response-store seed failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return new Response(null, { status: 500 });
  }
  return Response.json({ written: entries.length }, { headers: { "Cache-Control": "no-store" } });
}

export function createVinextResponseStoreHandler(store: WorkersResponseStore) {
  responseStore = store;
  setResponseStore(store);
  return handler;
}

const handler = {
  async fetch(
    request: Request,
    env: VinextResponseStoreEnv,
    ctx: WorkerExecutionContext,
  ): Promise<Response> {
    if (new URL(request.url).pathname === RESPONSE_STORE_SEED_PATH) {
      return seedDataCache(request);
    }
    const context = stageContext(ctx, env);
    const dispatchResponseStage: VinextResponseStageTransport = async (
      stageRequest,
      props,
      options,
    ) => {
      if (
        options.cache === "bypass" ||
        (stageRequest.method !== "GET" && stageRequest.method !== "HEAD")
      ) {
        return publicResponse(
          await invokeResponseStage(stageRequest, props, env, ctx, { cache: "bypass" }),
          "BYPASS",
          props,
        );
      }

      // Core supplies a host-free identity for shared App Router dispatches
      // and static Pages pages, query-free for App pages, Route Handlers and
      // metadata routes, behind
      // completed-response admission. The render still receives the real
      // request; the key and RSC seed use the identity, and route replay
      // does unless the identity asks to regenerate from the dispatch.
      const identityRequest = options.cacheIdentity?.request ?? stageRequest;
      const identityProps = options.cacheIdentity?.props ?? props;
      const isWarmup = request.headers.get("user-agent") === WARMUP_USER_AGENT;
      // A dispatch without a query-free identity stores its own part only. A
      // shared HEAD dispatches as GET and stores the GET entry, so it stores
      // both parts.
      const otherPart =
        isWarmup || options.cacheIdentity?.queryFree
          ? otherPagePart(identityRequest, identityProps)
          : undefined;
      // A warm-up renders the page again when its RSC payload is missing.
      const warmupOtherKey =
        isWarmup && otherPart ? await cacheRequest(otherPart.invocation) : undefined;
      const rscKey = otherPart?.kind === "rsc" ? warmupOtherKey : undefined;
      const invocation = prepareInvocation(identityRequest, identityProps);
      const key = await cacheRequest(invocation);
      let stored = await readStoredResponse(key);
      // A path's own shell, stored under its page's keys, isn't the page: the
      // render reads it instead of the Store. A dispatch storing its own part
      // only, whose key a warm-up's shell may have reached, renders too.
      const foundShell = !!stored && isResponseStorePageShell(stored);
      // What the read found for the render: the Store's miss, or a shell. A
      // failed lookup, or a shell that can't be read, is left to the
      // render's own read.
      let ownPartRead: Response | null | undefined = stored === null ? null : undefined;
      if (stored && foundShell && !otherPart) {
        void stored.body?.cancel().catch(() => {});
        stored = null;
      } else if (stored && foundShell) {
        try {
          // Buffered as bytes, which the render's read decodes once.
          ownPartRead = new Response(await stored.arrayBuffer(), stored);
        } catch (error) {
          console.error(
            JSON.stringify({
              message: "Vinext response-store failed to read a path's own shell",
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
        stored = null;
      }
      // Whether the other part is a shell, as the warm-up's read found it.
      let otherPartIsShell = false;
      if (stored) {
        if (!rscKey) {
          return publicResponse(
            storedForRequest(stored, stageRequest, props),
            "HIT",
            props,
            false,
            request.method,
          );
        }

        const storedRsc = await readStoredResponse(rscKey);
        if (storedRsc) {
          void storedRsc.body?.cancel().catch(() => {});
          if (!isResponseStorePageShell(storedRsc)) {
            return publicResponse(
              storedForRequest(stored, stageRequest, props),
              "HIT",
              props,
              false,
              request.method,
            );
          }
          otherPartIsShell = true;
        }
        void stored.body?.cancel().catch(() => {});
      }

      // Only a render needs the other part's key, so a hit doesn't hash it.
      const otherKey =
        warmupOtherKey ?? (otherPart ? await cacheRequest(otherPart.invocation) : undefined);
      const ownPart = otherPart && (otherPart.kind === "rsc" ? "document" : "rsc");
      const capture: ResponseStoreInvocationCapture = {
        ...(isWarmup ? {} : { streamResponse: true }),
        ...otherPagePartCapture(otherPart),
        // A path's own shell is stored under the page's keys: the render's
        // shell reads and writes name their part, and its first read of the
        // dispatch's own part takes what this read found there.
        ...(ownPart && otherKey
          ? {
              pageParts: { [ownPart]: key, [otherPart.kind]: otherKey },
              ...(ownPartRead === undefined
                ? {}
                : { pageShell: { part: ownPart, response: ownPartRead } }),
            }
          : {}),
      };
      // A page stored over a shell purges the shell's edge copies, which the
      // gateway's read would otherwise find instead of the page: a shell the
      // gateway or the render found. A path's own shell stores both parts, so
      // the other part of one found under the dispatch's key is a shell too.
      const replacesOwnShell = () =>
        foundShell || (ownPart !== undefined && capture.pageShellParts?.has(ownPart) === true);
      const replacesShell = () => (replacesOwnShell() ? { purgeExisting: true } : {});
      const replacesOtherShell = () =>
        replacesOwnShell() ||
        otherPartIsShell ||
        (otherPart !== undefined && capture.pageShellParts?.has(otherPart.kind) === true);
      const serializedInvocation = JSON.stringify(invocation);
      // A Pages render can read the request host, so a Pages page regenerates
      // from the request that filled it, not the identity. An entry keyed by
      // its own host regenerates from that host too.
      const revalidatorInvocation = !options.cacheIdentity
        ? serializeDispatchInvocation(invocation)
        : options.cacheIdentity.regenerateFromDispatch
          ? serializeDispatchInvocation(prepareInvocation(stageRequest, props))
          : serializedInvocation;
      // Data-cache writes replay the render that produced them, real query
      // included, so they keep the full invocation.
      // No client waits on a warm-up either, so it renders the document whole.
      const rendered = await invokeResponseStage(
        stageRequest,
        props,
        env,
        ctx,
        isWarmup ? { cache: "shared", renderWholeDocument: true } : { cache: "shared" },
        capture,
        {
          replayable: isReplayableInvocation(stageRequest, props),
          serialized: options.cacheIdentity
            ? serializeInvocation(stageRequest, props)
            : serializedInvocation,
        },
      );
      // Next.js stores the page before it evaluates the ETag, so a render that
      // matched the request's If-None-Match returns the page and its 304 is
      // sent here. Admission keeps its own branch of a deferred body.
      const foreground = (response: Response) =>
        capture.notModified ? notModifiedResponse(response) : response;
      if (capture.admittedResponse) {
        // Next.js sends an App page it stores as what it stored, so the page
        // waits for admission and sends a copy of the admitted body: for a
        // document, the one without this request's client trace metadata.
        // Only a page Next.js generates statically waits, as it buffers only
        // such a page; any other streams, as Next.js streams a dynamic one,
        // since admission needs the whole body. The build's prerender (or
        // cacheability) manifest tells which; without one, a page whose render
        // declared a shared policy stands in.
        const sendsStoredPage =
          !capture.notModified &&
          isAppPageStage(props) &&
          (capture.staticGeneration ?? isCacheable(rendered, stageRequest));
        const admission = sendsStoredPage
          ? capture.admittedResponse.then((admitted) => [admitted, admitted.clone()] as const)
          : undefined;
        ctx.waitUntil(
          (admission ? admission.then(([admitted]) => admitted) : capture.admittedResponse)
            .then(async (admitted) => {
              if (!isCacheable(admitted, stageRequest)) {
                // Not awaited: a branch of the clone the client is sent
                // settles its cancel only once the client's branch is done.
                void admitted.body?.cancel().catch(() => {});
                void capture.rscData?.catch(() => {});
                return;
              }
              const stored = withoutRequestScopedHeaders(admitted, props);
              try {
                await putOtherPagePart(otherPart, capture, stored, replacesOtherShell());
              } catch (error) {
                await stored.body?.cancel().catch(() => {});
                throw error;
              }
              await responseStore.put(key, await forStorage(stored, props), {
                coalesce: true,
                ...replacesShell(),
                revalidator: routeRevalidator(revalidatorInvocation, otherPart !== undefined),
              });
            })
            .catch((error) => {
              console.error(
                JSON.stringify({
                  message: "Vinext response-store admission failed",
                  error: error instanceof Error ? error.message : String(error),
                }),
              );
            }),
        );
        if (!capture.notModified) {
          // The foreground can precede admission. Retain browser revalidation
          // until the completed response has a proven policy.
          if (!admission) return publicResponse(rendered, "MISS", props, true);
          // Next.js stores a page before it sends it (server/response-cache),
          // with the entry's policy, a document with the stored string's ETag,
          // and answers a request it matches with a 304
          // (server/send-payload.ts). A page that isn't stored is sent as it
          // rendered, and one whose render reported an error as the 500
          // admission answered it with (build/templates/app-page-runtime.ts,
          // `'error' in cacheEntry`).
          const body = await rendered.arrayBuffer();
          const copy = await admission.then(([, copy]) => copy).catch(() => null);
          if (copy && capture.failedRender) return publicResponse(copy, "", props);
          if (!copy || !isCacheable(copy, stageRequest)) {
            await copy?.body?.cancel().catch(() => {});
            return publicResponse(new Response(body, rendered), "MISS", props, true);
          }
          if (!sendsAppPageContentEtag(props, rendered)) {
            // An RSC payload is a Buffer, sent without an ETag.
            return publicResponse(copy, "MISS", props);
          }
          const html = await copy.text();
          const headers = new Headers(copy.headers);
          headers.set("ETag", generateETag(html));
          const page = new Response(html, {
            headers,
            status: copy.status,
            statusText: copy.statusText,
          });
          return publicResponse(
            isRequestFresh(stageRequest, headers.get("ETag")!) ? notModifiedResponse(page) : page,
            "MISS",
            props,
          );
        }
        // A 304 has no body to send ahead of admission, and it updates the
        // client's stored headers, so it carries the admitted page's policy.
        const notModified = notModifiedResponse(rendered);
        const admitted = await capture.admittedResponse.catch(() => null);
        return admitted
          ? publicResponse(
              new Response(null, { headers: notModifiedHeaders(admitted.headers), status: 304 }),
              "MISS",
              props,
            )
          : publicResponse(notModified, "MISS", props, true);
      }
      if (!isCacheable(rendered, stageRequest)) {
        void capture.rscData?.catch(() => {});
        return publicResponse(foreground(rendered), "BYPASS", props);
      }
      if (rscKey && !capture.rscData) {
        await rendered.body?.cancel();
        throw new Error("Vinext response-store warmup did not capture the App page RSC payload");
      }

      const [foregroundBody, cacheBody] = rendered.body ? rendered.body.tee() : [null, null];
      const cacheResponse = withoutRequestScopedHeaders(new Response(cacheBody, rendered), props);
      // The ETag the stored App page gets, which Next.js sends on its MISS.
      let contentEtag: string | null = null;
      try {
        // A manifest-backed admission completes the response before it returns.
        await putOtherPagePart(otherPart, capture, cacheResponse, replacesOtherShell());
        const stored = await forStorage(cacheResponse, props);
        if (sendsAppPageContentEtag(props, rendered)) contentEtag = stored.headers.get("ETag");
        await responseStore.put(key, stored, {
          coalesce: true,
          ...replacesShell(),
          revalidator: routeRevalidator(revalidatorInvocation, otherPart !== undefined),
        });
      } catch (error) {
        // Warming must confirm persistence; ordinary requests can serve the render.
        if (isWarmup) throw error;
        void cacheResponse.body?.cancel().catch(() => {});
        console.error(
          JSON.stringify({
            message: "Vinext response-store response fill failed; serving the rendered response",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }

      const page = new Response(foregroundBody, rendered);
      if (contentEtag) {
        page.headers.set("ETag", contentEtag);
        if (!capture.notModified && isRequestFresh(stageRequest, contentEtag)) {
          return publicResponse(notModifiedResponse(page), "MISS", props);
        }
      }
      return publicResponse(foreground(page), "MISS", props);
    };

    const { handleRequestStage } = await loadVinextRequestStage<
      VinextResponseStoreEnv,
      StageContext
    >();
    const sharedResponses = new Map<string, SharedResponseStage>();
    const dispatch: VinextResponseStageTransport = async (stageRequest, props, options) => {
      const response = await dispatchResponseStage(stageRequest, props, options);
      if (options.cache !== "shared") return response;
      // Record the normalized foreground response, never the persisted object.
      const headers = new Headers(response.headers);
      const token = crypto.randomUUID();
      headers.set(SHARED_RESPONSE_STAGE_HEADER, token);
      sharedResponses.set(token, {
        headers: new Headers(headers),
      });
      return preserveFullyBufferedBodyMetadata(
        response,
        new Response(response.body, {
          headers,
          status: response.status,
          statusText: response.statusText,
        }),
      );
    };
    return finalizeGatewayResponse(
      await handleRequestStage(request, env, context, dispatch),
      sharedResponses,
      "X-Vinext-Cache",
    );
  },
};
