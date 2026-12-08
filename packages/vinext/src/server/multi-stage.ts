import type { CacheabilityRepresentation } from "./cacheability-manifest.js";

/**
 * The origin a shared cache identity names in place of the request's. Next.js
 * keys its response cache by pathname, so one stored response answers every
 * host an app serves. `.invalid` never resolves, so no configured domain or
 * host condition can match it when the identity is replayed.
 */
export const VINEXT_CACHE_IDENTITY_ORIGIN = "https://cache-identity.vinext.invalid";

/** Name `origin` in place of a dispatch URL's origin in a shared cache identity. */
export function withCacheIdentityOrigin(
  requestUrl: string,
  origin: string = VINEXT_CACHE_IDENTITY_ORIGIN,
): string {
  const url = new URL(requestUrl);
  return `${origin}${url.pathname}${url.search}`;
}

/** Whether a response-stage cache must reject a field it did not key itself by. */
export function hasUnsupportedResponseStageVary(
  headers: Headers,
  keyedRequestHeaders: Iterable<string> = [],
): boolean {
  const keyedFields = new Set(
    [...keyedRequestHeaders].map((name) => name.trim().toLowerCase()).filter(Boolean),
  );
  return (headers.get("Vary") ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean)
    .some((name) => name === "*" || !keyedFields.has(name));
}

/**
 * Transport-neutral cache intent passed from the request stage to an
 * adapter-owned response-stage transport.
 */
export type VinextResponseStageDispatchOptions = {
  /**
   * Whether the adapter may use its shared response transport. Bypassed work
   * still uses the same response stage, but must not pass through a host cache.
   * Without a `cacheIdentity`, a shared transport must partition its baseline
   * lookup by the request method, complete request URL (including scheme,
   * authority, exact path, and query), plus the complete serialized stage
   * props; each can affect handler selection or response bytes.
   * Framework-managed selectors are already represented by that URL and the
   * serialized props. A verbatim-capable transport must partition stored
   * variants by every named `Vary` request header and never store `Vary: *`.
   * Other transports must reject application-defined variance themselves or
   * opt into completed-response admission and honor core's `no-store` policy.
   */
  cache: "shared" | "bypass";
  /**
   * Render an App page document whole before its first byte, as Next.js
   * renders a static page, so its streamed metadata is in `<head>`. An adapter
   * sets this for a render no client is waiting on, such as a regeneration or
   * a deployment warm-up. It is not a cache selector: a transport must not
   * partition its lookup or stored entry by it.
   */
  renderWholeDocument?: boolean;
  /**
   * Regenerate an entry the adapter already stores for this build. Set only
   * from a platform-invoked regeneration callback, never from anything a
   * client can send: core then treats the path as admitted and skips
   * request-time admission work such as a Pages `getStaticPaths()` call, as
   * Next.js regenerates a generated path without consulting it. It is not a
   * cache selector: a transport must not partition its lookup or stored entry
   * by it.
   */
  regeneratesStoredEntry?: boolean;
  /**
   * Recompute a data cache entry, such as an `unstable_cache` call or a cached
   * `fetch`, by rendering the request that stored it. An App page then renders
   * the part a stored shell holds, which resuming the shell skips: a page
   * renders whole and produces no shell, and a static-shell prefetch renders
   * its shell instead of serving the stored one. Set only from a
   * platform-invoked regeneration callback. It is not a cache selector.
   */
  regeneratesDataEntry?: boolean;
  /**
   * Shared cache identity of an App Router GET/HEAD dispatch, or of a Pages
   * page the build found static (getStaticProps or none), supplied only to
   * adapters that declare a `responseStageCacheIdentity` and require
   * completed-response admission. A transport given one partitions
   * its baseline lookup and stored entry by this request's method and complete
   * URL plus these complete serialized props, instead of the dispatched request
   * and props, and replays this identity for background regeneration, or the
   * dispatched request and props when `regenerateFromDispatch` is set.
   * Everything else in the contract above still applies.
   *
   * The identity names `VINEXT_CACHE_IDENTITY_ORIGIN` in place of the
   * request's origin, in its URL and its `requestOrigin`, so one stored
   * response answers every host, as Next.js's pathname-keyed response cache
   * does. That is safe only because completed-response admission refuses a
   * response whose render used a dynamic API, which every App Router read of
   * the request's host is. Core omits the identity for bypassed dispatches.
   *
   * A Pages page identity instead names the configured i18n domain the
   * request's host selects, as vinext's Pages ISR key keeps the domain, and
   * the cache identity origin for every other host. A page without
   * getStaticProps whose page or `_app` getInitialProps turns out to run is
   * refused admission, because its props say the entry is shared across
   * hosts. A getStaticProps page's `_app` getInitialProps shares its entry,
   * as in Next.js, which keys it by path.
   *
   * Under `responseStageCacheIdentity: "query-free"`, an App page identity
   * also drops the user query from the URL and `resolvedUrl`, keeping
   * framework representation selectors: the render mode and, for RSC
   * requests only, the one validated `_rsc` value. That is safe
   * only because completed-response admission refuses a cacheable App page
   * response unless its render proved it never read `searchParams`. The
   * dispatched request still carries the real query for the render itself. A
   * page identity keeps the query when a `next.config` public cache policy
   * applies (cached per full URL, as Next.js CDN caching is), and for
   * interception and mounted-slot dispatches. A Route Handler or metadata
   * route identity keeps only the method, path (without `.rsc`) and route
   * props, as Next.js keys a route handler by its pathname: the RSC selectors
   * pick no representation of its response, and admission refuses a handler
   * that read the request's URL or headers.
   */
  cacheIdentity?: {
    props: unknown;
    /**
     * Set when the identity dropped the user query. A transport stores a
     * page's other part from one render only under such an identity: one
     * that keeps the query is cached per full URL, and stores its own part.
     */
    queryFree?: true;
    request: Request;
    /**
     * Regenerate from the dispatched request and props. A getStaticProps
     * page's custom `_app` getInitialProps receives the request, host
     * included, so a Pages page regenerates from a real request, as in
     * Next.js, never from the identity's synthetic origin.
     */
    regenerateFromDispatch?: true;
  };
  /**
   * Set on the bypassed dispatch of an authorized Pages on-demand
   * revalidation (`res.revalidate()`) of a page whose cookie-less GET the
   * request stage dispatches as shared: that GET's identity (its
   * `cacheIdentity`, or the GET itself on this host when the page doesn't
   * share one entry across hosts), and the props the revalidation renders
   * with are that GET's. A
   * transport that stores pages may store the regenerated response under it,
   * as Next.js stores the entry its revalidation renders and serves it from
   * then on (server/api-utils/node/api-resolver.ts:247, v16.4.6), so the page
   * renders once. The response is the GET's representation (a revalidation is
   * a HEAD, whose body the request stage drops after the dispatch). It is not
   * a cache selector: the dispatch itself is still bypassed. With
   * `unstable_onlyGenerated`, the transport also answers whether the page was
   * generated from what it holds under this identity
   * (route-modules/pages/pages-handler.ts:553, v16.4.6).
   */
  revalidatedCacheIdentity?: {
    props: unknown;
    request: Request;
  };
};

export type VinextCacheabilityProbeMode = "probe" | "identity";

/** A durably replayable invocation of a transformed public `"use cache"` function. */
export type VinextCacheFunctionInvocation = {
  encryptedArgs: string;
  referenceId: string;
  rootParams: Record<string, string | string[]>;
  softTags: string[];
};

/** Trusted route/admission metadata transported independently of user headers. */
export type VinextResponseStageCacheability = {
  /** Safe positive next.config policy needed for CDN-level Next.js parity. */
  policyHeaders: Array<[string, string]> | null;
  /** Present only after the request stage authenticates an internal probe. */
  probeMode: VinextCacheabilityProbeMode | null;
  /** Resolved route pathname used for manifest authorization after outer rewrites. */
  resolvedRoutePathname: string;
  /** Trusted representation retained when request-stage normalization changes the URL shape. */
  representation?: CacheabilityRepresentation;
};

/**
 * Adapter-owned transport from the request stage to the response stage.
 *
 * The props and options are serializable stage metadata. An adapter may carry
 * them over in-process dispatch, platform RPC, a service binding, or HTTP. If
 * it caches shared dispatches, its baseline identity must include the request
 * method, complete request URL (including scheme, authority, exact path, and
 * query), plus the complete serialized props, or the equivalent fields of
 * `options.cacheIdentity` when core supplies one. An adapter that advertises
 * `responseVary: "verbatim"` must also partition stored variants by every
 * request header named in the returned `Vary` fields and reject `Vary: *` from
 * storage. Adapters without that capability must reject application-defined
 * variance themselves, or opt into completed-response admission and honor
 * core's resulting `no-store` policy.
 *
 * The transport is also the trust boundary for this metadata. It must
 * authenticate both directions and integrity-protect the serialized props,
 * dispatch options, and response so public callers cannot forge trusted route
 * or cache-admission state. Platform bindings can provide that boundary
 * directly; HTTP transports need equivalent authenticated, confidential
 * transport for both request-stage and response-stage endpoints.
 */
export type VinextResponseStageTransport<Props = unknown> = (
  request: Request,
  props: Props,
  options: VinextResponseStageDispatchOptions,
) => Promise<Response>;

/** Adapter-selected server output for an adapter-owned staged runtime. */
export type VinextMultiStageOutput = {
  /** Adapter-owned module that becomes the deployment entry when selected. */
  entry: string;
  /** Complete adapter-owned host entries for independently deployable stages. */
  entries?: {
    request: string;
    response: string;
  };
  type: "multi-stage";
  /** Decide whether the current build host supports this adapter's transport. */
  matchesBuild?: (build: { plugins: readonly { name?: string }[] }) => boolean;
  /** Decorate a host entry without exposing transport-specific exports to core. */
  transformHostEntry?: (module: { code: string; id: string }) => string | null;
  /**
   * Let the adapter finalize host-owned deployment output after it is written.
   * Core supplies paths only; the adapter owns every platform-specific detail.
   */
  finalizeBuildOutput?: (output: {
    outDir: string;
    root: string;
    isPrimaryServerOutput: boolean;
  }) => Promise<void> | void;
};

/** Platform-neutral request-stage handler exposed to deployment adapters. */
export type VinextRequestStageHandler<Env = unknown, Context = unknown> = (
  request: Request,
  env: Env,
  context: Context,
  dispatchResponseStage: VinextResponseStageTransport,
) => Promise<Response>;

/** Adapter-owned reverse transport from a response stage back through request routing. */
export type VinextRequestStageTransport = (request: Request) => Promise<Response>;

/** Adapter-supplied host capability for serving deployment assets. */
export type VinextAssetFetcher = {
  fetch(request: Request): Promise<Response> | Response;
};

/** Optional host capabilities consumed by a platform-neutral request stage. */
export type VinextRequestStageContext = {
  assets?: VinextAssetFetcher;
};

/** Platform-neutral response-stage handler exposed to deployment adapters. */
export type VinextResponseStageHandler<Env = unknown, Context = unknown> = (
  request: Request,
  env: Env,
  context: Context,
  props: unknown,
  dispatchRequestStage: VinextRequestStageTransport,
  options: VinextResponseStageDispatchOptions,
) => Promise<Response>;

export type VinextRequestStageModule<Env = unknown, Context = unknown> = {
  handleRequestStage: VinextRequestStageHandler<Env, Context>;
  /**
   * The build's prerender secret, null when the build has none. An adapter
   * authenticates requests to its own framework endpoints with it.
   */
  requestStagePrerenderSecret?: string | null;
};

export type VinextResponseStageModule<Env = unknown, Context = unknown> = {
  handleResponseStage: VinextResponseStageHandler<Env, Context>;
  invokeCacheFunction?: (
    invocation: VinextCacheFunctionInvocation,
    env: Env,
    context: Context,
    dispatchRequestStage: VinextRequestStageTransport,
  ) => Promise<void>;
};
