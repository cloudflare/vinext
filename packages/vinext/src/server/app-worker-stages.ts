import { keepOnlyValidatedRscCacheBustingSearchParam } from "./app-rsc-cache-busting.js";
import { VINEXT_RSC_VARY_HEADER } from "./app-rsc-vary.js";
import {
  cacheabilityManifestPageState,
  cacheabilityRequestIdentity,
  cacheabilityRoutePathname,
  type CacheabilityManifest,
} from "./cacheability-manifest.js";
import { APP_RSC_RENDER_MODE_NAVIGATION, type AppRscRenderMode } from "./app-rsc-render-mode.js";
import {
  VINEXT_CACHE_IDENTITY_ORIGIN,
  withCacheIdentityOrigin,
  type VinextResponseStageCacheability,
  type VinextResponseStageDispatchOptions,
  type VinextResponseStageTransport,
} from "./multi-stage.js";
import { VINEXT_ROUTE_MISS_HEADER } from "./headers.js";
import { isTrustedPrerenderState, type TrustedPrerenderState } from "./prerender-route-params.js";

export const APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION = 17;
export const APP_METADATA_RESPONSE_STAGE_NO_MATCH_HEADER = "x-vinext-app-metadata-stage-no-match";
const STATIC_FILE_SIGNAL_TOKEN_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type AppPageParams = Record<string, string | string[]>;

type AppWorkerResponseStageEnvelope = {
  buildId: string | null;
  cacheability: VinextResponseStageCacheability;
  draftModeCookie: string | null;
  middlewareCookieOverlay: string | null;
  /**
   * Present when the request still carries `x-nextjs-data` after middleware:
   * the response stage strips internal headers from what it receives, so it
   * puts the marker of a Pages `_next/data` request back.
   */
  nextDataHeader?: true;
  protocolVersion: typeof APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION;
  /** Canonical public request origin used to partition and validate shared renders. */
  requestOrigin: string;
  scriptNonce: string | null;
};

type AppFullRequestWorkerResponseStageProps = AppWorkerResponseStageEnvelope & {
  kind: "app-full-request";
  /**
   * The public request is HEAD. It is dispatched as GET so a transport that
   * applies HEAD semantics cannot drop the static-file signal's body.
   */
  headRequest: boolean;
  prerenderDiscovery: boolean;
  staticFileSignalToken: string;
  trustedPrerenderState: TrustedPrerenderState | null;
};

export type AppMatchedWorkerResponseStageProps = AppWorkerResponseStageEnvelope & {
  kind: "app-page" | "app-route-handler";
  bypassInterceptionContextCache: boolean;
  /** Origin-cache pathname; differs from cleanPathname after an internal rewrite. */
  cachePathname: string;
  canUseCanonicalLoadingShell: boolean;
  canonicalPathname: string;
  cleanPathname: string;
  /**
   * Present when routing resumed past a dynamicParams = false rejection: the
   * routes that already rejected the path, which the response stage's
   * rematch skips, as the request stage's matching did.
   */
  excludedRoutePatterns?: string[];
  forceDynamic?: boolean;
  interceptionContext: string | null;
  interceptionId: string | null;
  isRscRequest: boolean;
  matchKind: "interception" | "raw-request" | "request" | "resolved";
  mountedSlotsHeader: string | null;
  /**
   * Present when a Node Route Handler answers a Pages `_next/data` request:
   * its raw data pathname, which the handler sees in request.url.
   */
  pagesDataPathname?: string;
  params: AppPageParams;
  /**
   * Present when routing would resume past a dynamicParams = false rejection
   * of these params: the response stage then answers it with a bare marked
   * miss ({@link isAppRouteMissRejection}) instead of the not-found page,
   * which Next.js never renders for a request another route answers.
   */
  reportRouteMiss?: true;
  resolvedUrl: string;
  routePattern: string;
  routePathname: string;
  renderMode: AppRscRenderMode;
};

type AppNotFoundWorkerResponseStageProps = AppWorkerResponseStageEnvelope & {
  kind: "app-not-found";
  canonicalPathname: string;
  cleanPathname: string;
  isRscRequest: boolean;
  mountedSlotsHeader: string | null;
  /** The last `fallback: false` page that rejected the path, which owns the 404. */
  noFallbackOwner?: string;
  renderMode: AppRscRenderMode;
  resolvedUrl: string;
};

type AppMetadataWorkerResponseStageProps = AppWorkerResponseStageEnvelope & {
  kind: "app-metadata";
  canonicalPathname: string;
  cleanPathname: string;
  isRscRequest: boolean;
  mountedSlotsHeader: string | null;
  renderMode: AppRscRenderMode;
  resolvedUrl: string;
  routePathname: string;
};

export type HybridPagesWorkerResponseStageProps = AppWorkerResponseStageEnvelope & {
  kind: "hybrid-pages";
  allowRscDocumentFallback: boolean;
  appRouteMatch: {
    isDynamic: boolean;
    pattern: string;
  } | null;
  canonicalPathname: string;
  cleanPathname: string;
  isDataRequest: boolean;
  isRscRequest: boolean;
  matchKind: "dynamic" | "static";
  /**
   * Present when the request stage routes on past a `fallback: false`
   * rejection: the pages that already rejected the path, which matching
   * skips. A page that rejects it answers with the marked 404.
   */
  noFallbackRoutes?: string[];
  /** Complete response-header snapshot installed before request-time Pages user code runs. */
  preHandlerHeaders: Array<[string, string]> | null;
  resourceKind: "api" | "page";
  requestUrl: string;
  resolvedUrl: string;
  /**
   * The shared cache entry answers every host, as Next.js keys a static page
   * by its path, so a getInitialProps render of a page without
   * getStaticProps, which reads the request, is not stored.
   */
  sharedAcrossHosts: boolean;
};

export type AppWorkerResponseStageProps =
  | AppFullRequestWorkerResponseStageProps
  | AppMatchedWorkerResponseStageProps
  | AppMetadataWorkerResponseStageProps
  | AppNotFoundWorkerResponseStageProps
  | HybridPagesWorkerResponseStageProps;

export type DispatchAppWorkerResponseStage =
  VinextResponseStageTransport<AppWorkerResponseStageProps>;

export type RenderAppWorkerResponseStageLocally = (
  request: Request,
  props: AppWorkerResponseStageProps,
) => Promise<Response>;

/** Normalize a shared App page HEAD request onto its method-invariant GET representation. */
export function prepareSharedAppPageDispatch(
  request: Request,
  cache: VinextResponseStageDispatchOptions["cache"],
): Request {
  return cache !== "bypass" && request.method.toUpperCase() === "HEAD"
    ? new Request(request, { method: "GET" })
    : request;
}

type SharedAppCacheIdentity = NonNullable<VinextResponseStageDispatchOptions["cacheIdentity"]>;

/** App Router dispatches whose shared cache entry every host can reuse. */
export type SharedAppCacheIdentityProps = Exclude<
  AppWorkerResponseStageProps,
  { kind: "app-full-request" | "hybrid-pages" }
>;

function sharedAppCacheIdentity(
  requestUrl: string,
  init: { headers: Headers; method: string },
  props: SharedAppCacheIdentityProps,
): SharedAppCacheIdentity {
  // Next.js keys its response cache by pathname, so the identity names one
  // origin for every host. Admission refuses a render that read the host.
  return {
    props: { ...props, requestOrigin: VINEXT_CACHE_IDENTITY_ORIGIN },
    request: new Request(withCacheIdentityOrigin(requestUrl), init),
  };
}

/**
 * Build the cache identity of a shared App Router dispatch: the dispatched
 * request and props under the cache identity origin.
 */
export function createSharedAppCacheIdentity(
  request: Request,
  props: SharedAppCacheIdentityProps,
): SharedAppCacheIdentity {
  return sharedAppCacheIdentity(
    request.url,
    { headers: new Headers(request.headers), method: request.method },
    props,
  );
}

/**
 * Build the query-free cache identity of a shared App page dispatch. The user
 * query leaves both the URL and `resolvedUrl`; an RSC request's validated
 * `_rsc` and the render mode stay because they select the representation. HTML identities also drop the RSC selector headers.
 */
export function createSharedAppPageCacheIdentity(
  request: Request,
  props: AppMatchedWorkerResponseStageProps,
): SharedAppCacheIdentity {
  const queryFree = withoutAppPageDispatchQuery(request.url, props);
  const headers = new Headers(request.headers);
  if (!props.isRscRequest) {
    // HTML dispatch reads none of the RSC selectors: its render mode is fixed
    // to navigation, and every other selector is RSC-gated or already in the
    // props. Transports key these Vary fields, so keep them out of the key.
    for (const name of VINEXT_RSC_VARY_HEADER.split(",")) headers.delete(name.trim());
  }
  return {
    ...sharedAppCacheIdentity(queryFree.url, { headers, method: request.method }, queryFree.props),
    queryFree: true,
  };
}

/**
 * Build the query-free cache identity of a shared Route Handler or metadata
 * route dispatch. Next.js keys a route handler by its pathname: the query and
 * the RSC selectors pick no representation of a handler's response, and a
 * handler that reads the request's URL or headers is dynamic, so admission
 * refuses its response. Keeping them in the identity would only let a client
 * store one entry per query or selector value. The method, path and route
 * props stay; the selector headers and the props derived from them leave.
 */
export function createSharedAppRouteCacheIdentity(
  request: Request,
  props: AppMatchedWorkerResponseStageProps | AppMetadataWorkerResponseStageProps,
): SharedAppCacheIdentity {
  const url = new URL(request.url);
  url.search = "";
  const headers = new Headers(request.headers);
  for (const name of VINEXT_RSC_VARY_HEADER.split(",")) headers.delete(name.trim());
  const searchIndex = props.resolvedUrl.indexOf("?");
  return {
    ...sharedAppCacheIdentity(
      url.toString(),
      { headers, method: request.method },
      {
        ...props,
        ...(props.kind === "app-metadata"
          ? {}
          : { interceptionContext: null, interceptionId: null }),
        isRscRequest: false,
        mountedSlotsHeader: null,
        renderMode: APP_RSC_RENDER_MODE_NAVIGATION,
        resolvedUrl:
          searchIndex === -1 ? props.resolvedUrl : props.resolvedUrl.slice(0, searchIndex),
      },
    ),
    queryFree: true,
  };
}

/**
 * Build the cache identity of a shared hybrid Pages page dispatch: the
 * dispatched request and props under `origin`, so every host that names it
 * shares one entry.
 */
export function createSharedHybridPagesCacheIdentity(
  request: Request,
  props: HybridPagesWorkerResponseStageProps,
  origin: string,
): SharedAppCacheIdentity {
  return {
    props: {
      ...props,
      requestOrigin: origin,
      requestUrl: withCacheIdentityOrigin(props.requestUrl, origin),
    },
    regenerateFromDispatch: true,
    request: new Request(withCacheIdentityOrigin(request.url, origin), {
      headers: new Headers(request.headers),
      method: request.method,
    }),
  };
}

/**
 * Drop the user query from an App page dispatch URL and its `resolvedUrl`,
 * keeping an RSC request's validated `_rsc`, the rule the query-free cache
 * identity uses.
 */
export function withoutAppPageDispatchQuery(
  requestUrl: string,
  props: AppMatchedWorkerResponseStageProps,
): { props: AppMatchedWorkerResponseStageProps; url: string } {
  const url = new URL(requestUrl);
  keepOnlyValidatedRscCacheBustingSearchParam(url, props.isRscRequest);
  const searchIndex = props.resolvedUrl.indexOf("?");
  return {
    props: {
      ...props,
      resolvedUrl: searchIndex === -1 ? props.resolvedUrl : props.resolvedUrl.slice(0, searchIndex),
    },
    url: url.toString(),
  };
}

/**
 * Whether the Workers Cache request-stage projection gives a shared App page
 * dispatch the `static-candidate` state, so its dispatch drops the user query.
 * It is decided from the inputs completed-response admission uses: the
 * header-canonicalized request's representation, the pathname after rewrites
 * and the matched route pattern.
 */
export function isStaticCandidateAppPageDispatch(
  projection: CacheabilityManifest,
  request: Request,
  props: AppMatchedWorkerResponseStageProps,
): boolean {
  const identity = cacheabilityRequestIdentity(request, props.cacheability.representation);
  if (!identity) return false;
  return (
    cacheabilityManifestPageState(
      projection,
      { kind: "app-page", pattern: props.routePattern },
      identity.representation,
      cacheabilityRoutePathname(props.cacheability.resolvedRoutePathname, identity.representation),
    ) === "static-candidate"
  );
}

function isAppPageParams(value: unknown): value is AppPageParams {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  for (const param of Object.values(value)) {
    if (typeof param === "string") continue;
    if (!Array.isArray(param) || param.some((item) => typeof item !== "string")) return false;
  }
  return true;
}

function isCanonicalHttpOrigin(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value;
  } catch {
    return false;
  }
}

export function isAppWorkerResponseStageProps(
  value: unknown,
): value is AppWorkerResponseStageProps {
  if (!value || typeof value !== "object") return false;
  const props = value as Partial<AppWorkerResponseStageProps>;
  if (
    props.protocolVersion !== APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION ||
    (props.buildId !== null && typeof props.buildId !== "string") ||
    !isResponseStageCacheability(props.cacheability) ||
    (props.draftModeCookie !== null && typeof props.draftModeCookie !== "string") ||
    (props.middlewareCookieOverlay !== null && typeof props.middlewareCookieOverlay !== "string") ||
    (props.nextDataHeader !== undefined && props.nextDataHeader !== true) ||
    !isCanonicalHttpOrigin(props.requestOrigin) ||
    (props.scriptNonce !== null && typeof props.scriptNonce !== "string")
  ) {
    return false;
  }
  if (props.kind === "app-full-request") {
    return (
      typeof props.headRequest === "boolean" &&
      typeof props.prerenderDiscovery === "boolean" &&
      typeof props.staticFileSignalToken === "string" &&
      STATIC_FILE_SIGNAL_TOKEN_RE.test(props.staticFileSignalToken) &&
      (props.trustedPrerenderState === null || isTrustedPrerenderState(props.trustedPrerenderState))
    );
  }
  if (props.kind === "hybrid-pages") {
    const hybrid = props as Partial<HybridPagesWorkerResponseStageProps>;
    const appRouteMatch = hybrid.appRouteMatch;
    return (
      typeof hybrid.allowRscDocumentFallback === "boolean" &&
      (appRouteMatch === null ||
        (typeof appRouteMatch === "object" &&
          typeof appRouteMatch.isDynamic === "boolean" &&
          typeof appRouteMatch.pattern === "string" &&
          appRouteMatch.pattern.startsWith("/"))) &&
      typeof hybrid.canonicalPathname === "string" &&
      hybrid.canonicalPathname.startsWith("/") &&
      typeof hybrid.cleanPathname === "string" &&
      hybrid.cleanPathname.startsWith("/") &&
      typeof hybrid.isDataRequest === "boolean" &&
      typeof hybrid.isRscRequest === "boolean" &&
      (hybrid.matchKind === "dynamic" || hybrid.matchKind === "static") &&
      (hybrid.noFallbackRoutes === undefined ||
        (Array.isArray(hybrid.noFallbackRoutes) &&
          hybrid.noFallbackRoutes.every((pattern) => typeof pattern === "string"))) &&
      (hybrid.preHandlerHeaders === null || isSerializedHeaders(hybrid.preHandlerHeaders)) &&
      (hybrid.resourceKind === "api" || hybrid.resourceKind === "page") &&
      typeof hybrid.requestUrl === "string" &&
      typeof hybrid.resolvedUrl === "string" &&
      hybrid.resolvedUrl.startsWith("/") &&
      typeof hybrid.sharedAcrossHosts === "boolean"
    );
  }
  if (props.kind === "app-metadata" || props.kind === "app-not-found") {
    const special = props as Partial<
      AppMetadataWorkerResponseStageProps | AppNotFoundWorkerResponseStageProps
    >;
    return (
      typeof special.canonicalPathname === "string" &&
      special.canonicalPathname.startsWith("/") &&
      typeof special.cleanPathname === "string" &&
      special.cleanPathname.startsWith("/") &&
      typeof special.isRscRequest === "boolean" &&
      (special.mountedSlotsHeader === null || typeof special.mountedSlotsHeader === "string") &&
      typeof special.resolvedUrl === "string" &&
      special.resolvedUrl.startsWith("/") &&
      (props.kind !== "app-metadata" ||
        (typeof props.routePathname === "string" && props.routePathname.startsWith("/"))) &&
      (props.kind !== "app-not-found" ||
        props.noFallbackOwner === undefined ||
        typeof props.noFallbackOwner === "string") &&
      (special.renderMode === "navigation" ||
        special.renderMode === "prefetch-empty" ||
        special.renderMode === "prefetch-dynamic-shell" ||
        special.renderMode === "prefetch-loading-shell")
    );
  }
  return (
    (props.kind === "app-page" || props.kind === "app-route-handler") &&
    typeof props.bypassInterceptionContextCache === "boolean" &&
    typeof props.cachePathname === "string" &&
    props.cachePathname.startsWith("/") &&
    typeof props.canUseCanonicalLoadingShell === "boolean" &&
    typeof props.canonicalPathname === "string" &&
    props.canonicalPathname.startsWith("/") &&
    typeof props.cleanPathname === "string" &&
    props.cleanPathname.startsWith("/") &&
    (props.excludedRoutePatterns === undefined ||
      (Array.isArray(props.excludedRoutePatterns) &&
        props.excludedRoutePatterns.every((pattern) => typeof pattern === "string"))) &&
    (props.forceDynamic === undefined || typeof props.forceDynamic === "boolean") &&
    (props.interceptionContext === null || typeof props.interceptionContext === "string") &&
    (props.interceptionId === null || typeof props.interceptionId === "string") &&
    typeof props.isRscRequest === "boolean" &&
    (props.matchKind === "interception" ||
      props.matchKind === "raw-request" ||
      props.matchKind === "request" ||
      props.matchKind === "resolved") &&
    (props.mountedSlotsHeader === null || typeof props.mountedSlotsHeader === "string") &&
    (props.pagesDataPathname === undefined ||
      (props.kind === "app-route-handler" &&
        typeof props.pagesDataPathname === "string" &&
        props.pagesDataPathname.startsWith("/"))) &&
    isAppPageParams(props.params) &&
    (props.reportRouteMiss === undefined || props.reportRouteMiss === true) &&
    typeof props.resolvedUrl === "string" &&
    props.resolvedUrl.startsWith("/") &&
    typeof props.routePattern === "string" &&
    props.routePattern.startsWith("/") &&
    typeof props.routePathname === "string" &&
    props.routePathname.startsWith("/") &&
    (props.renderMode === "navigation" ||
      props.renderMode === "prefetch-empty" ||
      props.renderMode === "prefetch-dynamic-shell" ||
      props.renderMode === "prefetch-loading-shell")
  );
}

/**
 * A response stage's dynamicParams = false rejection, which the request stage
 * routes on past: internal transport, like a Pages `fallback: false`
 * rejection, so neither cache admission nor a cacheability probe takes it for
 * the request's answer.
 */
export function isAppRouteMissRejection(
  props: AppWorkerResponseStageProps,
  response: Response,
): boolean {
  return (
    (props.kind === "app-page" || props.kind === "app-route-handler") &&
    props.reportRouteMiss === true &&
    response.status === 404 &&
    response.headers.has(VINEXT_ROUTE_MISS_HEADER)
  );
}

function isSerializedHeaders(value: unknown): value is Array<[string, string]> {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        typeof entry[1] === "string",
    )
  );
}

function isResponseStageCacheability(value: unknown): value is VinextResponseStageCacheability {
  if (!value || typeof value !== "object") return false;
  const cacheability = value as Partial<VinextResponseStageCacheability>;
  return (
    (cacheability.probeMode === null ||
      cacheability.probeMode === "probe" ||
      cacheability.probeMode === "identity") &&
    (cacheability.policyHeaders === null ||
      (Array.isArray(cacheability.policyHeaders) &&
        cacheability.policyHeaders.every(
          (entry) =>
            Array.isArray(entry) &&
            entry.length === 2 &&
            typeof entry[0] === "string" &&
            typeof entry[1] === "string",
        ))) &&
    (cacheability.representation === undefined ||
      cacheability.representation === "app-route" ||
      cacheability.representation === "html" ||
      cacheability.representation === "pages-data" ||
      cacheability.representation === "rsc-full" ||
      cacheability.representation === "rsc-loading-shell") &&
    typeof cacheability.resolvedRoutePathname === "string" &&
    cacheability.resolvedRoutePathname.startsWith("/")
  );
}
