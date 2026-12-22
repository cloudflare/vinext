import { WorkerEntrypoint } from "cloudflare:workers";
import "vinext/internal/server/cloudflare-workers-tracing";
import {
  VINEXT_PRERENDER_READINESS_PATH,
  VINEXT_RSC_VARY_HEADER,
} from "vinext/internal/server/headers";
import type {
  VinextAssetFetcher,
  VinextRequestStageTransport,
  VinextResponseStageDispatchOptions,
  VinextResponseStageTransport,
} from "vinext/server/multi-stage";
import { loadVinextRequestStage } from "vinext/server/request-stage";
import { loadVinextResponseStage } from "vinext/server/response-stage";
import {
  markFullyBufferedBody,
  traceCachedResponseStart,
} from "vinext/internal/server/response-start-tracing";
import { isNonCacheableCacheControl, splitCacheControlDirectives } from "vinext/shims/cdn-cache";
import {
  createCanonicalRscRequestHeaders,
  createCanonicalRscRequestUrl,
  stripRscCacheBustingSearchParam,
} from "vinext/internal/server/app-rsc-cache-busting";
import { isCanonicalAppPage } from "./app-page-parts.js";
import {
  finalizeGatewayResponse,
  SHARED_RESPONSE_STAGE_HEADER,
  type SharedResponseStage,
} from "./browser-cache-policy.js";
import { getVinextCdnBuildIdentity, VINEXT_CDN_BUILD_ID_HEADER } from "./cdn-build-id.js";
import { hasCacheMethod, invalidateOrPurge } from "./workers-cache-invalidation.js";

type StageBinding = {
  fetch(request: Request): Promise<Response> | Response;
  purge?(options: CachePurgeOptions): unknown;
};

type StageBindingFactory = (options: { props: unknown }) => StageBinding;

type CloudflareStageContext = {
  assets?: VinextAssetFetcher;
  cache?: unknown;
  exports?: Record<string, unknown>;
  props?: unknown;
  hostRuntime?: "worker";
  passThroughOnException?(): void;
  waitUntil?(promise: Promise<unknown>): void;
};

type CloudflareResponseStageInvocation = {
  expectedResponseStageBuildIdentity?: string;
  options: VinextResponseStageDispatchOptions;
  props: unknown;
  requestMethod: string;
  requestUrl: string;
  /** The props and URL are a host-free cache identity; the dispatch rides in a header. */
  restoresDispatch?: true;
};

/** What a host-free identity replaced in the dispatch it keys. */
type ResponseStageDispatchRestore = {
  props: Record<string, unknown>;
  requestUrl: string;
};

type CachePurgeOptions = { tags: string[] };

type RestoredResponseStageRequest = {
  didAccessRequestCf(): boolean;
  request: Request;
};

type CloudflareResponse = Response & {
  readonly webSocket?: WebSocket | null;
};

type CloudflareResponseInit = ResponseInit & {
  webSocket?: WebSocket | null;
};

const CACHED_RESPONSE_STAGE_EXPORT = "VinextCachedResponse";
const UNCACHED_RESPONSE_STAGE_EXPORT = "VinextUncachedResponse";
const AUTHORIZATION_TRANSPORT_HEADER = "x-vinext-internal-authorization";
const REQUEST_CACHE_CONTROL_TRANSPORT_HEADER = "x-vinext-internal-request-cache-control";
const REQUEST_CF_TRANSPORT_HEADER = "x-vinext-internal-request-cf";
const REQUEST_PRAGMA_TRANSPORT_HEADER = "x-vinext-internal-request-pragma";
const RENDER_WHOLE_DOCUMENT_TRANSPORT_HEADER = "x-vinext-internal-render-whole-document";
const DISPATCH_TRANSPORT_HEADER = "x-vinext-internal-dispatch";
/** The stage props a host-free cache identity replaces. */
const HOST_BEARING_PROPS = new Set(["requestHost", "requestOrigin", "requestUrl"]);
const WARMUP_USER_AGENT = "vinext-cloudflare-cdn-warm";
const RESPONSE_STAGE_WIRE_CACHE = {
  bypass: "vinext-cloudflare-v1:bypass",
  shared: "vinext-cloudflare-v1:shared",
} as const;

type ResponseStageWireCache =
  (typeof RESPONSE_STAGE_WIRE_CACHE)[keyof typeof RESPONSE_STAGE_WIRE_CACHE];
/**
 * The statuses of a part Workers Cache just rendered for its entry, inline or
 * as a background refresh of a stale one.
 * https://developers.cloudflare.com/workers/cache/debugging/
 */
const RENDERED_ENTRY_CACHE_STATUSES = new Set(["EXPIRED", "MISS", "UPDATING"]);
const FRAMEWORK_RESPONSE_VARY_FIELDS = new Set(
  VINEXT_RSC_VARY_HEADER.split(",").map((name) => name.trim().toLowerCase()),
);

function isResponseStageReadinessRequest(request: Request): boolean {
  return (
    request.url.includes(VINEXT_PRERENDER_READINESS_PATH) &&
    new URL(request.url).pathname === VINEXT_PRERENDER_READINESS_PATH
  );
}

function responseStageUnavailable(): Response {
  return new Response(null, {
    status: 503,
    headers: { "Cache-Control": "no-store" },
  });
}

/** Stamp the entrypoint that actually produced a response, before Workers Cache stores it. */
function stampResponseStageBuildIdentity(response: Response): Response {
  const buildIdentity = getVinextCdnBuildIdentity();
  // Direct source consumers and unit tests do not pass through vinext's build
  // defines. Production multi-stage output always has this opaque identity.
  if (!buildIdentity) return response;
  try {
    response.headers.set(VINEXT_CDN_BUILD_ID_HEADER, buildIdentity);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set(VINEXT_CDN_BUILD_ID_HEADER, buildIdentity);
    const webSocket = (response as CloudflareResponse).webSocket;
    // A Workers WebSocket upgrade is the one non-standard status that can be
    // reconstructed. Convert other non-HTTP responses before they cross the
    // entrypoint boundary, where a network-error response would reject fetch.
    if (!webSocket && (response.status < 200 || response.status > 599)) {
      const unavailable = responseStageUnavailable();
      unavailable.headers.set(VINEXT_CDN_BUILD_ID_HEADER, buildIdentity);
      return unavailable;
    }
    const init: CloudflareResponseInit = {
      headers,
      status: response.status,
      statusText: response.statusText,
    };
    if (webSocket) init.webSocket = webSocket;
    return new Response(response.body, init);
  }
}

/** Reject a response routed to an entrypoint from another propagating build. */
function validateResponseStageBuildIdentity(response: Response): Response {
  const expectedBuildIdentity = getVinextCdnBuildIdentity();
  if (
    !expectedBuildIdentity ||
    response.headers.get(VINEXT_CDN_BUILD_ID_HEADER) === expectedBuildIdentity
  ) {
    return response;
  }
  // The stale response must not continue producing bytes after the gateway has
  // replaced it. Cancellation is best-effort and must not delay the 503.
  void response.body?.cancel().catch(() => {});
  return responseStageUnavailable();
}

function stripUntrustedTransportHeaders(request: Request): Request {
  if (
    !request.headers.has(AUTHORIZATION_TRANSPORT_HEADER) &&
    !request.headers.has(REQUEST_CACHE_CONTROL_TRANSPORT_HEADER) &&
    !request.headers.has(REQUEST_CF_TRANSPORT_HEADER) &&
    !request.headers.has(REQUEST_PRAGMA_TRANSPORT_HEADER) &&
    !request.headers.has(RENDER_WHOLE_DOCUMENT_TRANSPORT_HEADER) &&
    !request.headers.has(DISPATCH_TRANSPORT_HEADER)
  ) {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.delete(AUTHORIZATION_TRANSPORT_HEADER);
  headers.delete(REQUEST_CACHE_CONTROL_TRANSPORT_HEADER);
  headers.delete(REQUEST_CF_TRANSPORT_HEADER);
  headers.delete(REQUEST_PRAGMA_TRANSPORT_HEADER);
  headers.delete(RENDER_WHOLE_DOCUMENT_TRANSPORT_HEADER);
  headers.delete(DISPATCH_TRANSPORT_HEADER);
  return withRequestCf(new Request(request, { headers }), request);
}

/** Give a request built from another the platform's `request.cf` of that one. */
function withRequestCf(request: Request, source: Request): Request {
  const requestCf = Reflect.get(source, "cf");
  if (requestCf !== undefined) {
    Object.defineProperty(request, "cf", {
      configurable: true,
      enumerable: true,
      value: requestCf,
    });
  }
  return request;
}

function withWorkerHostRuntime(
  context: CloudflareStageContext | undefined,
  env?: unknown,
): CloudflareStageContext {
  const candidateAssets =
    env && typeof env === "object" && Reflect.has(env, "ASSETS")
      ? Reflect.get(env, "ASSETS")
      : undefined;
  const assets =
    candidateAssets &&
    (typeof candidateAssets === "object" || typeof candidateAssets === "function") &&
    Reflect.has(candidateAssets, "fetch") &&
    typeof Reflect.get(candidateAssets, "fetch") === "function"
      ? (candidateAssets as VinextAssetFetcher)
      : context?.assets;

  return {
    ...(assets === undefined ? {} : { assets }),
    ...(context?.cache === undefined ? {} : { cache: context.cache }),
    ...(context?.exports === undefined ? {} : { exports: context.exports }),
    hostRuntime: "worker",
    ...(typeof context?.passThroughOnException === "function"
      ? { passThroughOnException: () => context.passThroughOnException?.() }
      : {}),
    ...(context?.props === undefined ? {} : { props: context.props }),
    ...(typeof context?.waitUntil === "function"
      ? { waitUntil: (promise: Promise<unknown>) => context.waitUntil?.(promise) }
      : {}),
  };
}

function hasFetch(value: unknown): value is StageBinding {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    "fetch" in value &&
    typeof value.fetch === "function"
  );
}

function getResponseStageBinding(
  context: CloudflareStageContext,
  exportName: typeof CACHED_RESPONSE_STAGE_EXPORT | typeof UNCACHED_RESPONSE_STAGE_EXPORT,
  serializedInvocation: string,
): StageBinding | null {
  const binding = context.exports?.[exportName];
  if (typeof binding !== "function") return null;

  // Configurable-entrypoint props cross a Workers RPC boundary. Some vinext
  // route metadata objects intentionally use null prototypes, which are valid
  // in-process but are not supported by Workers RPC serialization. Normalize
  // the transport contract to plain JSON data at the adapter boundary.
  const props: unknown = JSON.parse(serializedInvocation);
  const target = (binding as StageBindingFactory)({ props });
  return hasFetch(target) ? target : null;
}

async function createCacheFacingRequest(
  request: Request,
  serializedInvocation: string,
  identityRequest: Request,
  dispatchRestore: ResponseStageDispatchRestore | null,
): Promise<Request> {
  const authorization = request.headers.get("Authorization");
  let serializedRequestCf: string | null = null;
  const requestCf = Reflect.get(request, "cf");
  if (requestCf !== undefined) {
    try {
      const json = JSON.stringify(requestCf);
      if (json !== undefined) serializedRequestCf = encodeURIComponent(json);
    } catch {
      // A non-serializable platform extension cannot safely cross the stage.
    }
  }
  // Incoming `request.cf` describes the caller/connection, not the public
  // representation. Keep it available to a cold response-stage render without
  // fragmenting warmed cache entries by colo, geography, TCP RTT, or bot data.
  // Workers Cache automatically bypasses requests carrying Authorization, so
  // transport that value under a private header and partition the opaque URL
  // key by its digest instead.
  // https://developers.cloudflare.com/workers/cache/#what-gets-cached
  const authorizationIdentity =
    authorization === null ? "absent" : `present:${authorization.length}:${authorization}`;
  // Workers Cache keeps Vary variants under one URL, and requires every
  // variant of that URL to carry identical Cache-Tag values. App RSC variants
  // can collect different tags, so promote the complete framework selector
  // tuple into the opaque primary key instead of relying on Vary alone.
  const frameworkVaryIdentity = JSON.stringify(
    [...FRAMEWORK_RESPONSE_VARY_FIELDS].map((name) => [name, identityRequest.headers.get(name)]),
  );
  const responseStageBuildIdentity = getVinextCdnBuildIdentity() ?? "";
  const bytes = new TextEncoder().encode(
    `${identityRequest.url}\0${serializedInvocation}\0${authorizationIdentity}\0${frameworkVaryIdentity}\0${responseStageBuildIdentity}`,
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const key = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const url = new URL(request.url);
  url.searchParams.set("__vinext_cache_key", key);
  const headers = new Headers(request.headers);
  const requestCacheControl = headers.get("Cache-Control");
  const requestPragma = headers.get("Pragma");
  headers.delete("Cache-Control");
  headers.delete("Pragma");
  headers.delete("Authorization");
  headers.delete(AUTHORIZATION_TRANSPORT_HEADER);
  headers.delete(REQUEST_CACHE_CONTROL_TRANSPORT_HEADER);
  headers.delete(REQUEST_CF_TRANSPORT_HEADER);
  headers.delete(REQUEST_PRAGMA_TRANSPORT_HEADER);
  headers.delete(DISPATCH_TRANSPORT_HEADER);
  if (authorization !== null) {
    headers.set(AUTHORIZATION_TRANSPORT_HEADER, encodeURIComponent(authorization));
  }
  if (dispatchRestore !== null) {
    // Workers Cache keys neither the host nor this header, so the real host
    // reaches a cold render, or the edge's background refresh, without
    // splitting the entry every host shares.
    headers.set(DISPATCH_TRANSPORT_HEADER, encodeURIComponent(JSON.stringify(dispatchRestore)));
  }
  if (serializedRequestCf !== null) {
    headers.set(REQUEST_CF_TRANSPORT_HEADER, serializedRequestCf);
  }
  if (requestCacheControl !== null) {
    headers.set(REQUEST_CACHE_CONTROL_TRANSPORT_HEADER, encodeURIComponent(requestCacheControl));
  }
  if (requestPragma !== null) {
    headers.set(REQUEST_PRAGMA_TRANSPORT_HEADER, encodeURIComponent(requestPragma));
  }
  const init = {
    // Explicitly replace inherited inbound `cf` metadata. In workerd,
    // Request-from-Request construction otherwise preserves values such as a
    // caller-supplied cacheKey. The response stage receives the original
    // platform metadata through the authenticated internal header above.
    cf: { vary: { default: { action: "passthrough" } } },
    headers,
  } satisfies RequestInit & {
    cf: { vary: { default: { action: "passthrough" } } };
  };
  // Construct from the URL rather than cloning the inbound request. Workers
  // carries cache-bypass state from browser reloads outside the visible header
  // map, and cloning would leak that state into the cache-enabled entrypoint
  // even after the directives above were transported privately.
  return new Request(url, {
    ...init,
    method: request.method,
    // A cache-fronted fetch follows redirects by default; following would
    // re-enter the entrypoint for the redirect target while the invocation
    // props still describe the original URL, re-rendering the redirect
    // source forever. Return redirects to the caller instead.
    redirect: "manual",
  });
}

function restoreResponseStageRequest(
  request: Request,
  requestUrl: string,
  requestMethod: string,
): RestoredResponseStageRequest {
  const headers = new Headers(request.headers);
  const serializedAuthorization = headers.get(AUTHORIZATION_TRANSPORT_HEADER);
  const serializedRequestCacheControl = headers.get(REQUEST_CACHE_CONTROL_TRANSPORT_HEADER);
  const serializedRequestCf = headers.get(REQUEST_CF_TRANSPORT_HEADER);
  const serializedRequestPragma = headers.get(REQUEST_PRAGMA_TRANSPORT_HEADER);
  headers.delete("Cache-Control");
  headers.delete("Pragma");
  headers.delete("Authorization");
  headers.delete(AUTHORIZATION_TRANSPORT_HEADER);
  headers.delete(REQUEST_CACHE_CONTROL_TRANSPORT_HEADER);
  headers.delete(REQUEST_CF_TRANSPORT_HEADER);
  headers.delete(REQUEST_PRAGMA_TRANSPORT_HEADER);
  headers.delete(RENDER_WHOLE_DOCUMENT_TRANSPORT_HEADER);
  headers.delete(DISPATCH_TRANSPORT_HEADER);
  if (serializedAuthorization !== null) {
    try {
      headers.set("Authorization", decodeURIComponent(serializedAuthorization));
    } catch {
      // Malformed internal metadata is stripped rather than exposed to userland.
    }
  }
  let requestCf: unknown;
  if (serializedRequestCf !== null) {
    try {
      requestCf = JSON.parse(decodeURIComponent(serializedRequestCf));
    } catch {
      // Malformed internal metadata is stripped rather than exposed to userland.
    }
  }
  if (serializedRequestCacheControl !== null) {
    try {
      headers.set("Cache-Control", decodeURIComponent(serializedRequestCacheControl));
    } catch {
      // Malformed internal metadata is stripped rather than exposed to userland.
    }
  }
  if (serializedRequestPragma !== null) {
    try {
      headers.set("Pragma", decodeURIComponent(serializedRequestPragma));
    } catch {
      // Malformed internal metadata is stripped rather than exposed to userland.
    }
  }
  const restored = new Request(new Request(requestUrl, request), {
    headers,
    method: requestMethod,
  });
  let didAccessRequestCf = false;
  if (requestCf !== undefined) {
    // Keep provider metadata available to user code without making it part of
    // the shared cache identity. Core request reconstruction preserves this
    // accessor lazily, so only an application read flips the admission veto.
    Object.defineProperty(restored, "cf", {
      configurable: true,
      enumerable: true,
      get() {
        didAccessRequestCf = true;
        return requestCf;
      },
    });
  }
  return {
    didAccessRequestCf: () => didAccessRequestCf,
    request: restored,
  };
}

function isAppPageDocumentInvocation(invocation: CloudflareResponseStageInvocation): boolean {
  const props = invocation.props;
  return (
    props !== null &&
    typeof props === "object" &&
    Reflect.get(props, "kind") === "app-page" &&
    Reflect.get(props, "isRscRequest") === false
  );
}

/** A render of the App response stage, whose stored responses keep their validators. */
function isAppResponseStageInvocation(invocation: CloudflareResponseStageInvocation): boolean {
  const props = invocation.props;
  if (props === null || typeof props !== "object") return false;
  const kind = Reflect.get(props, "kind");
  return (
    kind === "app-page" ||
    kind === "app-route-handler" ||
    kind === "app-metadata" ||
    kind === "app-not-found"
  );
}

/** A Pages page render, as an HTML document or a `_next/data` payload. */
function isPagesPageInvocation(invocation: CloudflareResponseStageInvocation): boolean {
  const props = invocation.props;
  if (props === null || typeof props !== "object") return false;
  const kind = Reflect.get(props, "kind");
  return (
    kind === "pages-page" ||
    (kind === "hybrid-pages" && Reflect.get(props, "resourceKind") === "page")
  );
}

/**
 * Workers Cache revalidates an entry that has a validator with a conditional
 * request, and serves the stale entry meanwhile or fills an expired one.
 */
function revalidatesStoredEntry(request: Request): boolean {
  return request.headers.has("If-None-Match") || request.headers.has("If-Modified-Since");
}

/**
 * No client waits on a deployment warm-up, on a revalidation, as with the
 * Response Store's, or on the gateway's fill of a page's document.
 */
function rendersWholeDocument(request: Request): boolean {
  return (
    request.headers.get("user-agent") === WARMUP_USER_AGENT ||
    request.headers.has(RENDER_WHOLE_DOCUMENT_TRANSPORT_HEADER) ||
    revalidatesStoredEntry(request)
  );
}

/**
 * A conditional revalidation of a Pages page skips getStaticPaths(), so only a
 * successful render may be stored with a validator. Bot renders carry an ETag
 * whatever their status. A 304 answers a revalidation of a stored 200, and a
 * response a shared cache may not store keeps its validators.
 */
function withPagesRevalidationValidator(response: Response): Response {
  if (response.status === 200) return withRevalidationValidator(response);
  const policy = selectedCachePolicy(response);
  if (
    response.status === 304 ||
    (policy !== null && forbidsSharedStorage(policy)) ||
    (!response.headers.has("ETag") && !response.headers.has("Last-Modified"))
  ) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.delete("ETag");
  headers.delete("Last-Modified");
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

/**
 * `no-cache` and a field-qualified `private` still let a shared cache store the
 * response (RFC 9111 sections 5.2.2.4 and 5.2.2.7).
 */
function forbidsSharedStorage(policy: string): boolean {
  return splitCacheControlDirectives(policy).some((directive) => {
    const normalized = directive.toLowerCase();
    return normalized === "private" || normalized.split("=", 1)[0]!.trim() === "no-store";
  });
}

function selectedCachePolicy(response: Response): string | null {
  return (
    response.headers.get("Cloudflare-CDN-Cache-Control") ??
    response.headers.get("CDN-Cache-Control") ??
    response.headers.get("Cache-Control")
  );
}

/** Give a cacheable document a validator, so Workers Cache revalidates it conditionally. */
function withRevalidationValidator(response: Response): Response {
  if (response.headers.has("ETag") || response.headers.has("Last-Modified")) return response;
  const policy = selectedCachePolicy(response);
  if (policy === null || isNonCacheableCacheControl(policy)) return response;
  const headers = new Headers(response.headers);
  headers.set("Last-Modified", new Date().toUTCString());
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function preventResponseCaching(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.delete("CDN-Cache-Control");
  headers.delete("Cloudflare-CDN-Cache-Control");
  headers.delete("Cache-Tag");
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

/**
 * Cloudflare consumes its private cache policy before returning a cached
 * entrypoint response. Strip it here as well for uncached/local fallbacks so
 * the outer gateway never forwards an inner shared-cache policy after adding
 * request-specific middleware or routing headers.
 *
 * The cached entrypoint renders a MISS in its own invocation, which records
 * its "start response" and settles admission there, so nothing in the request
 * stage produces this body whatever the cache status. It is marked as fully
 * buffered for the runtime to send unread, as a replay is; a request-stage
 * `after()` callback still waits for the body to close.
 */
function markSharedResponseStage(
  response: Response,
  provenanceToken: string,
  responseStageProps: unknown,
  exposeEntrypointCacheStatus = false,
  requestMethod?: string,
): Response {
  const headers = new Headers(response.headers);
  const cacheStatus = exposeEntrypointCacheStatus ? headers.get("CF-Cache-Status") : null;
  headers.set(
    SHARED_RESPONSE_STAGE_HEADER,
    cacheStatus ? `${provenanceToken}:${encodeURIComponent(cacheStatus)}` : provenanceToken,
  );
  return markFullyBufferedBody(
    traceCachedResponseStart(
      new Response(response.body, {
        headers,
        status: response.status,
        statusText: response.statusText,
      }),
      cacheStatus,
      responseStageProps,
      requestMethod,
    ),
  );
}

function hasTaggedCustomVary(response: Response): boolean {
  if (!response.headers.get("Cache-Tag")) return false;
  const varyFields = (response.headers.get("Vary") ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  return varyFields.some((name) => !FRAMEWORK_RESPONSE_VARY_FIELDS.has(name));
}

/**
 * Workers Cache purges and invalidations only reach the calling entrypoint's
 * cache, so route both through the cache-bearing response entrypoint.
 */
function withResponseStageCache(context: CloudflareStageContext): CloudflareStageContext {
  const factory = context.exports?.[CACHED_RESPONSE_STAGE_EXPORT];
  if (typeof factory !== "function") return context;
  const fallback = context.cache;
  return {
    ...context,
    cache: {
      purge(options: CachePurgeOptions) {
        const target = (factory as StageBindingFactory)({ props: {} });
        if (hasCacheMethod(target, "purge")) return target.purge(options);
        return hasCacheMethod(fallback, "purge") ? fallback.purge(options) : undefined;
      },
      invalidate(options: CachePurgeOptions) {
        const target = (factory as StageBindingFactory)({ props: {} });
        const targetCanUpdate =
          hasCacheMethod(target, "invalidate") || hasCacheMethod(target, "purge");
        return invalidateOrPurge(targetCanUpdate ? target : fallback, options);
      },
    },
  };
}

function getResponseStageInvocation(
  value: unknown,
  expectedCache?: VinextResponseStageDispatchOptions["cache"],
): CloudflareResponseStageInvocation | null {
  if (!value || typeof value !== "object") return null;
  const expectedResponseStageBuildIdentity = Reflect.get(
    value,
    "expectedResponseStageBuildIdentity",
  );
  if (
    expectedResponseStageBuildIdentity !== undefined &&
    typeof expectedResponseStageBuildIdentity !== "string"
  ) {
    return null;
  }
  const options = Reflect.get(value, "options");
  if (!options || typeof options !== "object") return null;
  const wireCache = Reflect.get(options, "cache");
  let cache: VinextResponseStageDispatchOptions["cache"];
  if (
    expectedResponseStageBuildIdentity !== undefined &&
    wireCache === RESPONSE_STAGE_WIRE_CACHE.shared
  ) {
    cache = "shared";
  } else if (
    expectedResponseStageBuildIdentity !== undefined &&
    wireCache === RESPONSE_STAGE_WIRE_CACHE.bypass
  ) {
    cache = "bypass";
  } else if (
    expectedResponseStageBuildIdentity === undefined &&
    getVinextCdnBuildIdentity() === null &&
    (wireCache === "shared" || wireCache === "bypass")
  ) {
    // Preserve direct source consumers and unit tests. Every built stage must
    // use the versioned discriminator so either side of a rolling deployment
    // rejects a pre-protocol peer before render or cache admission.
    cache = wireCache;
  } else {
    return null;
  }
  if (expectedCache !== undefined && cache !== expectedCache) return null;
  const requestUrl = Reflect.get(value, "requestUrl");
  if (typeof requestUrl !== "string") return null;
  const requestMethod = Reflect.get(value, "requestMethod");
  if (typeof requestMethod !== "string" || requestMethod.length === 0) return null;
  try {
    new URL(requestUrl);
  } catch {
    return null;
  }
  const restoresDispatch = Reflect.get(value, "restoresDispatch");
  if (restoresDispatch !== undefined && restoresDispatch !== true) return null;
  return {
    ...(typeof expectedResponseStageBuildIdentity === "string"
      ? { expectedResponseStageBuildIdentity }
      : {}),
    options: { ...options, cache } as VinextResponseStageDispatchOptions,
    props: Reflect.get(value, "props"),
    requestMethod,
    requestUrl,
    ...(restoresDispatch ? { restoresDispatch } : {}),
  };
}

type ResponseStageDispatch = { props: unknown; request: Request };

/**
 * The dispatch of the other part of the page a canonical App page part belongs
 * to. Next.js keeps a page's document and RSC payload in one entry, so the two
 * dispatches differ only in the RSC request selectors, the URL's `_rsc` and the
 * request type in the props. The request keeps the client's other headers,
 * minus those that would make the fetch conditional or partial. No client
 * waits on a document fetched this way, so it is rendered whole, marked by a
 * header that, unlike the props, does not key its entry.
 */
function otherPagePartDispatch(request: Request, props: unknown): ResponseStageDispatch | null {
  const isRscRequest = isCanonicalAppPage(props, true);
  if (!isRscRequest && !isCanonicalAppPage(props, false)) return null;

  const headers = new Headers(request.headers);
  for (const name of FRAMEWORK_RESPONSE_VARY_FIELDS) headers.delete(name);
  for (const name of [
    "If-Match",
    "If-Modified-Since",
    "If-None-Match",
    "If-Range",
    "If-Unmodified-Since",
    "Range",
  ]) {
    headers.delete(name);
  }
  if (isRscRequest) {
    const url = new URL(request.url);
    stripRscCacheBustingSearchParam(url);
    // Only the client's RSC requests name the deployment they expect.
    headers.delete("x-deployment-id");
    headers.set("Accept", "text/html");
    headers.set(RENDER_WHOLE_DOCUMENT_TRANSPORT_HEADER, "1");
    return {
      props: { ...(props as Record<string, unknown>), isRscRequest: false },
      request: withRequestCf(new Request(url, { headers }), request),
    };
  }
  for (const [name, value] of createCanonicalRscRequestHeaders()) headers.set(name, value);
  return {
    props: { ...(props as Record<string, unknown>), isRscRequest: true, renderMode: "navigation" },
    request: withRequestCf(
      new Request(new URL(createCanonicalRscRequestUrl(request.url), request.url), { headers }),
      request,
    ),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pathAndSearch(url: URL): string {
  return `${url.pathname}${url.search}`;
}

/**
 * What a shared dispatch's host-free identity replaced: the request URL, and
 * the top-level props that name the host. Null when the identity is anything
 * else, so the dispatch keys itself, host and all.
 */
function getDispatchRestore(
  request: Request,
  props: unknown,
  identity: NonNullable<VinextResponseStageDispatchOptions["cacheIdentity"]>,
): ResponseStageDispatchRestore | null {
  // Workers Cache keys the dispatched path and query, so the identity may
  // differ from the dispatch only in its origin and props.
  if (
    identity.request.method !== request.method ||
    pathAndSearch(new URL(identity.request.url)) !== pathAndSearch(new URL(request.url))
  ) {
    return null;
  }
  // Props cross the entrypoint boundary as JSON, so compare them as JSON.
  const dispatched: unknown = JSON.parse(JSON.stringify(props) ?? "null");
  const keyed: unknown = JSON.parse(JSON.stringify(identity.props) ?? "null");
  if (!isPlainObject(dispatched) || !isPlainObject(keyed)) return null;
  if (Object.keys(keyed).some((name) => !Object.hasOwn(dispatched, name))) return null;
  const replaced: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(dispatched)) {
    if (JSON.stringify(value) === JSON.stringify(keyed[name])) continue;
    // Only the host may differ: a render from any other unkeyed prop would
    // store it under a key that doesn't name it.
    if (!HOST_BEARING_PROPS.has(name)) return null;
    replaced[name] = value;
  }
  return { props: replaced, requestUrl: request.url };
}

/**
 * Rebuild the dispatch a host-free invocation keys from the restore header
 * the gateway sent. Null when an identity invocation has no valid restore.
 */
function restoreDispatchInvocation(
  request: Request,
  invocation: CloudflareResponseStageInvocation,
): CloudflareResponseStageInvocation | null {
  if (!invocation.restoresDispatch) return invocation;
  const serialized = request.headers.get(DISPATCH_TRANSPORT_HEADER);
  if (serialized === null || !isPlainObject(invocation.props)) return null;
  let restore: unknown;
  try {
    restore = JSON.parse(decodeURIComponent(serialized));
  } catch {
    return null;
  }
  if (!isPlainObject(restore) || !isPlainObject(restore.props)) return null;
  if (Object.keys(restore.props).some((name) => !HOST_BEARING_PROPS.has(name))) return null;
  const requestUrl = restore.requestUrl;
  if (typeof requestUrl !== "string") return null;
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return null;
  }
  // The restore names the host, never another page under this entry's key.
  if (pathAndSearch(url) !== pathAndSearch(new URL(invocation.requestUrl))) return null;
  const { restoresDispatch: _restoresDispatch, ...dispatch } = invocation;
  return { ...dispatch, props: { ...invocation.props, ...restore.props }, requestUrl };
}

async function invokeResponseStage(
  request: Request,
  env: unknown,
  context: CloudflareStageContext,
  invocation: CloudflareResponseStageInvocation,
): Promise<Response> {
  const dispatchResponseStage: VinextResponseStageTransport = (stageRequest, props, options) =>
    invokeResponseStage(stageRequest, env, context, {
      options,
      props,
      requestMethod: stageRequest.method,
      requestUrl: stageRequest.url,
    });
  const dispatchRequestStage: VinextRequestStageTransport = async (stageRequest) => {
    const { handleRequestStage } = await loadVinextRequestStage<unknown, CloudflareStageContext>();
    return handleRequestStage(stageRequest, env, context, dispatchResponseStage);
  };
  const { handleResponseStage } = await loadVinextResponseStage<unknown, CloudflareStageContext>();
  return handleResponseStage(
    request,
    env,
    context,
    invocation.props,
    dispatchRequestStage,
    invocation.options,
  );
}

/** Cache-bearing entrypoint. Workers Cache HITs bypass this class entirely. */
export class VinextCachedResponse extends WorkerEntrypoint<unknown, unknown> {
  async fetch(request: Request): Promise<Response> {
    const context = withWorkerHostRuntime(this.ctx, this.env);
    const invocation = getResponseStageInvocation(context.props, "shared");
    if (!invocation) {
      return stampResponseStageBuildIdentity(
        new Response("Invalid vinext response-stage invocation", {
          status: 400,
          headers: { "Cache-Control": "no-store" },
        }),
      );
    }
    if (
      invocation.expectedResponseStageBuildIdentity !== undefined &&
      invocation.expectedResponseStageBuildIdentity !== getVinextCdnBuildIdentity()
    ) {
      return stampResponseStageBuildIdentity(responseStageUnavailable());
    }
    const dispatch = restoreDispatchInvocation(request, invocation);
    if (!dispatch) {
      return stampResponseStageBuildIdentity(
        new Response("Invalid vinext response-stage invocation", {
          status: 400,
          headers: { "Cache-Control": "no-store" },
        }),
      );
    }
    const restored = restoreResponseStageRequest(
      request,
      dispatch.requestUrl,
      dispatch.requestMethod,
    );
    // As in Next.js, which renders a static page whole, a document no client
    // waits on has its streamed metadata in <head>.
    const isAppPageDocument = isAppPageDocumentInvocation(dispatch);
    const isPagesPage = isPagesPageInvocation(dispatch);
    const options = {
      ...dispatch.options,
      ...(isAppPageDocument && rendersWholeDocument(request) ? { renderWholeDocument: true } : {}),
      // A conditional revalidation regenerates the stored entry: an App
      // render then refreshes stale data before reading it, as the Response
      // Store's regeneration does. Only a successful Pages render is stored
      // with a validator, so a conditional revalidation proves the entry
      // stored for this build was admitted, and Next.js regenerates such a
      // path without calling getStaticPaths().
      ...((isAppResponseStageInvocation(dispatch) || isPagesPage) &&
      revalidatesStoredEntry(request)
        ? { regeneratesStoredEntry: true }
        : {}),
    };
    const response = await invokeResponseStage(restored.request, this.env, context, {
      ...dispatch,
      options,
    });
    // Workers Cache variants share one purge identity and therefore must carry
    // exactly the same Cache-Tag values. Application-defined Vary fields can
    // also influence cacheTag() calls, and this boundary cannot prove that the
    // resulting tag set is invariant across variants, so fail closed. The RSC
    // selectors are already partitioned by the response-stage invocation.
    // https://developers.cloudflare.com/workers/cache/#content-negotiation-with-vary
    return stampResponseStageBuildIdentity(
      restored.didAccessRequestCf() || hasTaggedCustomVary(response)
        ? preventResponseCaching(response)
        : isAppPageDocument
          ? withRevalidationValidator(response)
          : isPagesPage
            ? withPagesRevalidationValidator(response)
            : response,
    );
  }

  async purge(options: CachePurgeOptions): Promise<unknown> {
    const cache = Reflect.get(this.ctx, "cache");
    if (!hasCacheMethod(cache, "purge")) return undefined;
    return cache.purge(options);
  }

  async invalidate(options: CachePurgeOptions): Promise<unknown> {
    return invalidateOrPurge(Reflect.get(this.ctx, "cache"), options);
  }
}

/** Uncached response entrypoint retained for deployment readiness probes. */
export class VinextUncachedResponse extends WorkerEntrypoint<unknown, unknown> {
  async fetch(request: Request): Promise<Response> {
    const context = withResponseStageCache(withWorkerHostRuntime(this.ctx, this.env));
    const invocation = getResponseStageInvocation(context.props, "bypass");
    if (!invocation) {
      return stampResponseStageBuildIdentity(
        new Response("Invalid vinext response-stage invocation", {
          status: 400,
          headers: { "Cache-Control": "no-store" },
        }),
      );
    }
    if (
      invocation.expectedResponseStageBuildIdentity !== undefined &&
      invocation.expectedResponseStageBuildIdentity !== getVinextCdnBuildIdentity()
    ) {
      return stampResponseStageBuildIdentity(responseStageUnavailable());
    }
    return stampResponseStageBuildIdentity(
      await invokeResponseStage(request, this.env, context, invocation),
    );
  }
}

/** Uncached gateway: request routing and middleware always execute here. */
export default {
  async fetch(
    request: Request,
    env: unknown,
    context: CloudflareStageContext | undefined,
  ): Promise<Response> {
    request = stripUntrustedTransportHeaders(request);
    const sharedResponses = new Map<string, SharedResponseStage>();
    const stageContext = withResponseStageCache(withWorkerHostRuntime(context, env));
    const createInvocation = (
      stageRequest: Request,
      props: unknown,
      options: VinextResponseStageDispatchOptions,
    ): CloudflareResponseStageInvocation => {
      const expectedResponseStageBuildIdentity = getVinextCdnBuildIdentity();
      // The identity is the key's, not the render's, and holds a Request.
      const { cacheIdentity: _cacheIdentity, ...stageOptions } = options;
      return {
        ...(expectedResponseStageBuildIdentity === null
          ? {}
          : { expectedResponseStageBuildIdentity }),
        options: stageOptions,
        props,
        requestMethod: stageRequest.method,
        requestUrl: stageRequest.url,
      };
    };
    /** Fetch a response stage through its named entrypoint, the cached one for a shared dispatch. */
    const fetchResponseStageEntrypoint = async (
      stageRequest: Request,
      props: unknown,
      options: VinextResponseStageDispatchOptions,
    ): Promise<Response> => {
      const invocation = createInvocation(stageRequest, props, options);
      const usesSharedCache = options.cache === "shared";
      // Workers Cache keys ctx.props, so a shared dispatch with a host-free
      // identity passes the identity as props and restores the host the
      // render needs from a header, as Next.js keys its response cache by
      // pathname for every host.
      const { cacheIdentity } = options;
      const dispatchRestore =
        usesSharedCache && cacheIdentity
          ? getDispatchRestore(stageRequest, props, cacheIdentity)
          : null;
      const keyedRequest = dispatchRestore ? cacheIdentity!.request : stageRequest;
      const serializedInvocation = JSON.stringify({
        ...invocation,
        ...(dispatchRestore
          ? {
              props: cacheIdentity!.props,
              requestMethod: keyedRequest.method,
              requestUrl: keyedRequest.url,
              restoresDispatch: true,
            }
          : {}),
        options:
          invocation.expectedResponseStageBuildIdentity === undefined
            ? invocation.options
            : {
                ...invocation.options,
                cache: RESPONSE_STAGE_WIRE_CACHE[options.cache] satisfies ResponseStageWireCache,
              },
      });
      const binding = getResponseStageBinding(
        stageContext,
        usesSharedCache ? CACHED_RESPONSE_STAGE_EXPORT : UNCACHED_RESPONSE_STAGE_EXPORT,
        serializedInvocation,
      );
      if (!binding) {
        return responseStageUnavailable();
      }
      const entrypointRequest = usesSharedCache
        ? await createCacheFacingRequest(
            stageRequest,
            serializedInvocation,
            keyedRequest,
            dispatchRestore,
          )
        : stageRequest;
      return validateResponseStageBuildIdentity(await binding.fetch(entrypointRequest));
    };
    /**
     * Fetch the other part of a canonical App page part Workers Cache just
     * rendered, so its entry is filled or refreshed too. Workers Cache stores
     * only what its entrypoint returns, so the other part renders on its own.
     * A deployment warm-up already requests both parts, and this fetch reaches
     * the entrypoint directly, so it never fetches another part itself.
     */
    const storeOtherPagePart = (
      stageRequest: Request,
      props: unknown,
      options: VinextResponseStageDispatchOptions,
      cacheStatus: string | null,
    ): void => {
      if (
        cacheStatus === null ||
        !RENDERED_ENTRY_CACHE_STATUSES.has(cacheStatus) ||
        stageRequest.headers.get("user-agent") === WARMUP_USER_AGENT ||
        typeof stageContext.waitUntil !== "function"
      ) {
        return;
      }
      stageContext.waitUntil(
        (async () => {
          const otherPart = otherPagePartDispatch(stageRequest, props);
          if (!otherPart) return;
          // A host-free identity differs from its dispatch only in the host,
          // so the other part's identity is the identity's other part, the
          // one a request for that part from any host is keyed by.
          const { cacheIdentity, ...otherOptions } = options;
          const otherIdentity = cacheIdentity
            ? otherPagePartDispatch(cacheIdentity.request, cacheIdentity.props)
            : null;
          const response = await fetchResponseStageEntrypoint(
            otherPart.request,
            otherPart.props,
            otherIdentity ? { ...otherOptions, cacheIdentity: otherIdentity } : otherOptions,
          );
          // Workers Cache stores a response once its body has been read.
          await response.body?.pipeTo(new WritableStream());
        })().catch((error: unknown) => {
          console.error("[vinext] Workers Cache could not store a page's other part:", error);
        }),
      );
    };
    const dispatchResponseStage: VinextResponseStageTransport = async (
      stageRequest,
      props,
      options,
    ) => {
      const usesSharedCache = options.cache === "shared";
      try {
        // Readiness must still verify that the named response entrypoint is available.
        if (!usesSharedCache && !isResponseStageReadinessRequest(stageRequest)) {
          return stampResponseStageBuildIdentity(
            await invokeResponseStage(
              stageRequest,
              env,
              stageContext,
              createInvocation(stageRequest, props, options),
            ),
          );
        }
        const response = await fetchResponseStageEntrypoint(stageRequest, props, options);
        if (!usesSharedCache) return response;
        storeOtherPagePart(stageRequest, props, options, response.headers.get("CF-Cache-Status"));
        const shared = markSharedResponseStage(
          response,
          crypto.randomUUID(),
          props,
          true,
          request.method,
        );
        sharedResponses.set(shared.headers.get(SHARED_RESPONSE_STAGE_HEADER)!, {
          headers: new Headers(shared.headers),
        });
        return shared;
      } catch (error) {
        if (isResponseStageReadinessRequest(stageRequest)) return responseStageUnavailable();
        throw error;
      }
    };
    const { handleRequestStage } = await loadVinextRequestStage<unknown, CloudflareStageContext>();
    return finalizeGatewayResponse(
      await handleRequestStage(request, env, stageContext, dispatchResponseStage),
      sharedResponses,
    );
  },
};
