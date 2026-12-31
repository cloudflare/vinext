/**
 * Pages Router request pipeline — canonical 9-step Next.js execution order.
 *
 * This module owns the ordering once so it doesn't have to be copy-pasted
 * across prod-server.ts (Node), deploy.ts (Cloudflare Worker), and index.ts
 * (Vite dev middleware).
 *
 * Callers supply a `deps` object with injected callbacks:
 * - Prod/worker callers supply `renderPage`/`handleApi` and get
 *   `{type:"response"}` back.
 * - Dev callers omit them and get `{type:"render"|"api"|"next"}` intents
 *   which they handle themselves (preserving their streaming SSR path).
 */

import type {
  NextI18nConfig,
  NextRedirect,
  NextRewrite,
  NextHeader,
} from "../config/next-config.js";
import type { BasePathMatchState, RequestContext } from "../config/config-matchers.js";
import {
  encodeRedirectLocation,
  matchRedirect,
  matchRewrite,
  preserveRedirectDestinationQuery,
  requestContextFromRequest,
  applyMiddlewareRequestHeaders,
  isExternalUrl,
  proxyExternalRequest,
} from "../config/config-matchers.js";
import {
  buildMiddlewarePrefetchSkipResponse,
  buildNextDataNotFoundResponse,
  isNextDataJsonResponse,
} from "./pages-data-route.js";
import {
  cloneRequestWithHeaders,
  cloneRequestWithUrl,
  normalizeTrailingSlash,
} from "./request-pipeline.js";
import { applyConfigHeadersToHeaderRecord } from "./config-headers.js";
import { applyCdnResponseHeaders, NEVER_CACHE_CONTROL } from "./cache-control.js";
import type { HeaderRecord } from "./request-pipeline.js";
import {
  finalizeMissingStaticAssetResponse,
  mergeHeaders,
  mergeStaticFileHeaders,
} from "./worker-utils.js";
import { isImageOptimizationPath } from "./image-optimization.js";
import { withExternalRewriteResponseHeaders } from "./middleware-response-headers.js";
import {
  assetPrefixPathname,
  isAssetPrefixBuildAsset,
  isNextStaticPath,
} from "../utils/asset-prefix.js";
import {
  detectPathnameLocale,
  extractLocaleFromUrl,
  normalizeDefaultLocalePathname,
  stripI18nLocaleForApiRoute,
} from "./pages-i18n.js";
import { mergeRewriteQuery } from "../utils/query.js";
import { restoreBasePath } from "../utils/base-path.js";
import { patternToNextFormat } from "../routing/route-validation.js";
import { normalizePathnameForRouteMatchStrict } from "../routing/utils.js";
import { publicFileRouteKey } from "../utils/public-file-path.js";
import {
  isOnDemandRevalidateRequest,
  PRERENDER_REVALIDATE_HEADER,
} from "./revalidation-request.js";
import {
  isNonHtmlSubresourceRequest,
  isPages404SubresourceRequest,
  methodNotAllowedResponse,
  notFoundStaticAssetResponse,
  sanitizeMethodNotAllowedHeaders,
} from "./http-error-responses.js";
import {
  markRouteCacheabilityDynamic,
  resetRouteCacheability,
} from "vinext/shims/cacheability-classification";
import type { PagesRouteDataKind } from "./pages-route-data-kind.js";
import {
  replaceFrameworkRequestRoute,
  resetFrameworkRequestRoute,
  setFrameworkRequestRoute,
} from "./request-tracing.js";
import {
  FLIGHT_HEADERS,
  VINEXT_PAGES_DEV_COMPILE_ERROR_HEADER,
  VINEXT_PAGES_NO_FALLBACK_HEADER,
  VINEXT_PAGES_NOT_FOUND_RENDER_HEADER,
  VINEXT_PRERENDER_NOT_FOUND_HEADER,
  VINEXT_PRERENDER_REWRITTEN_HEADER,
} from "./headers.js";
import {
  pagesSubresourceNotFoundResponse,
  takePagesNotFoundRenderMarker,
  withoutStoredPagesRenderHeaders,
} from "./pages-not-found-render.js";
import { pagesNoFallbackHeaderValue, withoutPagesNoFallbackHeader } from "./pages-no-fallback.js";
import { takePagesDevCompileErrorMarker } from "./pages-dev-compile-error.js";
import { isPrerenderNotFoundPathname, isPrerenderNotFoundRequest } from "./prerender-not-found.js";
import {
  MIDDLEWARE_OVERRIDE_HEADERS,
  MIDDLEWARE_REQUEST_HEADER_PREFIX,
} from "../utils/protocol-headers.js";

/**
 * Like Next.js (`server/web/adapter.ts`: "Flight headers are not overridable /
 * removable so they are applied at the end"), add the request's flight headers
 * to a non-empty middleware request-header override, as App middleware does.
 */
function keepFlightHeadersInOverride(middlewareHeaders: HeaderRecord, request: Request): void {
  const overrideHeaders = middlewareHeaders[MIDDLEWARE_OVERRIDE_HEADERS];
  if (typeof overrideHeaders !== "string" || !overrideHeaders) return;

  const overwrittenHeaders: string[] = [];
  for (const name of FLIGHT_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) {
      middlewareHeaders[`${MIDDLEWARE_REQUEST_HEADER_PREFIX}${name}`] = value;
      overwrittenHeaders.push(name);
    }
  }
  if (overwrittenHeaders.length > 0) {
    middlewareHeaders[MIDDLEWARE_OVERRIDE_HEADERS] =
      `${overrideHeaders},${overwrittenHeaders.join(",")}`;
  }
}

function ruleUsesUnkeyedRequestCondition(rule: NextRedirect | NextRewrite): boolean {
  return [...(rule.has ?? []), ...(rule.missing ?? [])].some(
    (condition) =>
      condition.type === "header" || condition.type === "cookie" || condition.type === "host",
  );
}

function markConditionalRewriteCacheability(rewrite: NextRewrite): void {
  if (ruleUsesUnkeyedRequestCondition(rewrite)) {
    markRouteCacheabilityDynamic(
      "next.config rewrite depends on request headers, cookies, or hostnames",
    );
  }
}

function markConditionalRedirectCacheability(redirect: NextRedirect): void {
  if (ruleUsesUnkeyedRequestCondition(redirect)) {
    markRouteCacheabilityDynamic(
      "next.config redirect depends on request headers, cookies, or hostnames",
    );
  }
}

// All "render options" that are passed through to the renderPage callback
export type PagesRenderOptions = {
  isDataReq?: boolean;
  renderErrorPageOnMiss?: boolean;
  originalUrl?: string;
  /**
   * Patterns of `fallback: false` routes that rejected this path. Route
   * matching skips them, as Next.js's resolve-routes.ts skips `invokedOutputs`.
   */
  noFallbackRoutes?: string[];
  /**
   * Answer a `fallback: false` rejection with only a bodiless 404 marked with
   * {@link VINEXT_PAGES_NO_FALLBACK_HEADER}, so the pipeline can resume routing
   * past the rejecting route before any error page renders.
   */
  reportNoFallback?: boolean;
  /**
   * Pattern of a `fallback: false` route that already rejected this path when
   * nothing else answers it: that page renders its 404 without calling
   * `getStaticPaths()` again.
   */
  noFallbackRejected?: string;
  /**
   * Whether the request was an RSC request (`RSC: 1`) before middleware, set
   * only when middleware's request-header override removed `RSC`. Next.js's
   * /404 page check reads the classification made before middleware.
   */
  isRscRequest?: boolean;
  /**
   * Dev: whether a middleware or next.config rewrite resolved the rendered
   * URL, even to the request's own path. `next dev`'s /favicon.ico
   * short-circuit reads the final pathname, so the request's pathname alone
   * doesn't tell what it sees.
   */
  resolvedByRewrite?: boolean;
};

export type FilesystemRoutePhase = "direct" | "beforeFiles" | "afterFiles" | "fallback";

function headersFromRecord(record: HeaderRecord): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(record)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

type PageRouteMatch = {
  route: { isDynamic: boolean; pattern?: string; dataKind?: PagesRouteDataKind };
};

/**
 * Whether a filesystem route may serve `requestPathname` from the client
 * build directory. Like Next.js, only a public file or a build asset resolves
 * there: the directory also holds build metadata and private artifacts. A
 * direct GET/HEAD reaches this route only for a public file, since servers
 * answer existing build assets before middleware.
 */
export function isServableFilesystemRoute(
  requestPathname: string,
  phase: FilesystemRoutePhase,
  method: string,
  publicFiles: ReadonlySet<string>,
  basePath = "",
  assetPathPrefix = "",
  pathnameHasBasePath = true,
): boolean {
  // Judge the pathname as a URL carries it, then resolve any dot segments
  // that only appear once decoded (`..%2F`, `..%5C`) before classifying it.
  const assetUrl = new URL("http://localhost");
  assetUrl.pathname = requestPathname;
  const decodedAssetUrl = new URL(assetUrl);
  let publicFileKey: string;
  // The file a server serves for the pathname, decoded once. It must pass the
  // same checks, since `%5C` or `%2F` decode to a separator only in the URL.
  let servedPathname: string;
  let servedFileKey: string;
  try {
    decodedAssetUrl.pathname = decodeURIComponent(assetUrl.pathname);
    publicFileKey = normalizePathnameForRouteMatchStrict(assetUrl.pathname);
    servedPathname = decodeURIComponent(requestPathname);
    servedFileKey = publicFileRouteKey(servedPathname);
  } catch {
    return false;
  }
  const decodedPathname = decodedAssetUrl.pathname;
  // Like Next.js, a file resolves only for a pathname under the basePath,
  // whether the request's own or a rewrite destination. Its built-in rewrite
  // still maps `${assetPrefix}/_next/*` into the basePath.
  if (!pathnameHasBasePath && !isAssetPrefixBuildAsset(decodedPathname, assetPathPrefix)) {
    return false;
  }
  const isPublicFile =
    pathnameHasBasePath && publicFiles.has(publicFileKey) && publicFiles.has(servedFileKey);
  // Public files precede API routes in the filesystem order, so a file such as
  // public/api/schema.json is served rather than handed to API routing.
  if (!isPublicFile && (requestPathname === "/api" || requestPathname.startsWith("/api/"))) {
    return false;
  }
  if (phase === "direct" && (method === "GET" || method === "HEAD") && !isPublicFile) {
    return false;
  }
  // Every rewrite phase must stay inside the public filesystem boundary.
  // Authorize the normalized destination, never the original request's
  // build-asset classification.
  return (
    isPublicFile ||
    (isNextStaticPath(decodedPathname, basePath, assetPathPrefix) &&
      isNextStaticPath(servedPathname, basePath, assetPathPrefix))
  );
}

export async function fetchWorkerFilesystemRoute(
  request: Request,
  requestPathname: string,
  phase: FilesystemRoutePhase,
  fetchAsset: (request: Request) => Promise<Response>,
  publicFiles: ReadonlySet<string>,
  basePath = "",
  assetPathPrefix = "",
  pathnameHasBasePath = true,
): Promise<Response | false> {
  const isRetrievalMethod = request.method === "GET" || request.method === "HEAD";
  const assetUrl = new URL(request.url);
  assetUrl.pathname = requestPathname;
  assetUrl.search = "";
  // A direct GET/HEAD for a public file reaches the Worker when run_worker_first
  // routes it here, so serve it after middleware. A direct build-asset request
  // reaches the Worker only after Workers Static Assets found no such file.
  if (
    !isServableFilesystemRoute(
      requestPathname,
      phase,
      request.method,
      publicFiles,
      basePath,
      assetPathPrefix,
      pathnameHasBasePath,
    )
  ) {
    return false;
  }
  // Never forward a mutating method or body to the asset binding. A HEAD probe
  // establishes existence without reading the asset body; only a real asset is
  // then converted to the framework's deterministic 405 response.
  const assetRequest = isRetrievalMethod
    ? new Request(assetUrl, request)
    : new Request(assetUrl, { method: "HEAD", headers: request.headers });
  const response = await fetchAsset(assetRequest);
  if (response.status === 404) return false;
  if (!isRetrievalMethod) {
    if (response.body && !response.body.locked) {
      void response.body.cancel().catch(() => {
        // Ignore cancellation failures for the discarded existence probe.
      });
    }
    return methodNotAllowedResponse("GET, HEAD");
  }
  return response;
}

export type MiddlewareResult = {
  continue: boolean;
  /** The pathname matches middleware, irrespective of request `has`/`missing` conditions. */
  pathnameEligible?: boolean;
  redirectUrl?: string;
  redirectStatus?: number;
  rewriteUrl?: string;
  /** False when a same-origin rewrite target was outside the basePath. */
  rewriteHadBasePath?: boolean;
  rewriteStatus?: number;
  status?: number;
  responseHeaders?: Iterable<[string, string]>;
  response?: Response;
  waitUntilPromises?: Promise<unknown>[];
};

// The deps object injected by each runtime adapter
export type PagesPipelineDeps = {
  // Config values
  assetPrefix?: string;
  basePath: string;
  trailingSlash: boolean;
  /** next.config `skipTrailingSlashRedirect`: serve both slash forms without a 308. */
  skipTrailingSlashRedirect?: boolean;
  /**
   * next.config `skipProxyUrlNormalize`: middleware sees the request's flight
   * headers, and its request-header override applies to them as given.
   */
  skipProxyUrlNormalize?: boolean;
  i18nConfig: NextI18nConfig | null;
  configRedirects: NextRedirect[];
  configRewrites: {
    beforeFiles: NextRewrite[];
    afterFiles: NextRewrite[];
    fallback: NextRewrite[];
  };
  configHeaders: NextHeader[];

  // Pre-computed per-request values (adapter sets these)
  hadBasePath: boolean; // adapter computes: !basePath || hasBasePath(originalPathname, basePath)
  isDataReq: boolean; // true if this was a /_next/data/ request (already normalized by adapter)
  isDataRequest: boolean; // trusted data classification for middleware protocol handling
  hasMiddleware: boolean; // true only when the app defines middleware/proxy
  /**
   * The development server: the 404 outside the basePath and the middleware
   * data soft miss the pipeline answers get the Cache-Control Next.js's
   * development server sends them.
   */
  isDev?: boolean;
  /**
   * The build's own prerender of a page, which the adapter authenticated
   * against the build's prerender secret while prerendering. Like Next.js's
   * export worker, the build renders the page itself, so middleware does not
   * run for it.
   */
  isBuildPrerender?: boolean;
  /**
   * next.config `output: "export"`. Read from the embedded config: the
   * pipeline runs unbundled in the Node prod server, without the
   * `process.env.__NEXT_CONFIG_OUTPUT` define.
   */
  isStaticExport?: boolean;
  ctx?: unknown; // Cloudflare ExecutionContext or undefined (for Node)
  /** False when routing and middleware run outside the shared response stage. */
  recordCacheability?: boolean;
  // Raw, un-re-encoded query string (incl. leading "?") for building redirect Location
  // headers. Node adapters that build the Web Request from a raw req.url string should
  // pass it so the redirect query isn't re-encoded by URL parsing (e.g. a literal "#"
  // would otherwise be truncated as a fragment). Falls back to url.search when omitted.
  rawSearch?: string;
  // Raw, basePath-stripped request pathname used only for config source
  // matching and capture substitution. Filesystem routing keeps using the
  // normalized pathname from request.url.
  configMatchPathname?: string;
  /**
   * `shouldRestoreLocaleRootTrailingSlash` for the raw request pathname
   * (basePath included), which the basePath-stripped request no longer shows.
   */
  restoreLocaleRootTrailingSlash?: boolean;

  /**
   * Validate an on-demand revalidation credential using the runtime's
   * authoritative build secret. Production adapters must inject the verifier
   * exported by the generated server entry so this early middleware decision
   * uses the same baked secret as the eventual page renderer.
   */
  authorizeOnDemandRevalidate?: (headerValue: string | null) => boolean;

  // Route + render/api callbacks (optional — if absent, emit intent instead of Response)
  /** `excludedPatterns` lists `fallback: false` routes that already rejected the path. */
  matchPageRoute?:
    | ((
        pathname: string,
        request: Request,
        excludedPatterns?: ReadonlySet<string>,
      ) => PageRouteMatch | null)
    | null;
  /**
   * Return the matching Pages (or hybrid App) API route, if one exists.
   *
   * When supplied, an `/api/*` filesystem miss continues through afterFiles and
   * fallback rewrites instead of being committed to the API 404 response.
   */
  matchApiRoute?:
    | ((url: string, request: Request) => PageRouteMatch | null | Promise<PageRouteMatch | null>)
    | null;
  runMiddleware?:
    | ((
        request: Request,
        ctx: unknown,
        opts: {
          isDataRequest: boolean;
          isStaleDataRequest?: boolean;
          restoreLocaleRootTrailingSlash?: boolean;
        },
      ) => Promise<MiddlewareResult>)
    | null;
  /** Original URL presented to middleware when URL normalization is disabled. */
  middlewareRequest?: Request;
  /**
   * Marks a stale or malformed data URL, answered only if middleware does not
   * handle the request. Its 404 is chosen from the request middleware leaves.
   */
  dataNotFoundResponse?: Response | null;
  /**
   * Runs once routing has settled on `dataNotFoundResponse`'s JSON 404, before
   * it is sent: the dev server checks the 404 page's client graph there, as
   * Next.js renders /404 for that request. A throw, or a response it resolves
   * to (which keeps the staged middleware headers), answers the request. It
   * doesn't run when a config rewrite's source matches the request, which
   * Next.js would apply before rendering /404.
   */
  beforeDataNotFoundResponse?: (() => Promise<Response | void>) | null;
  /**
   * Runs before a middleware prefetch of a `getServerSideProps` page gets its
   * `x-middleware-skip` response, with the matched route's pattern. Resolves
   * true when the page renders instead: the dev server checks the page's
   * client graph there, as Next.js loads the page (`findPageComponents()`,
   * which `next dev` compiles) before that bailout, and a failed check is
   * reported by the page's render, with the staged response headers.
   */
  middlewarePrefetchSkipNeedsRender?:
    | ((routePattern: string | undefined) => Promise<boolean>)
    | null;
  renderPage?:
    | ((
        request: Request,
        resolvedUrl: string,
        options?: PagesRenderOptions,
        stagedHeaders?: Headers,
      ) => Promise<Response>)
    | null;
  handleApi?:
    | ((
        request: Request,
        apiUrl: string,
        ctx: unknown,
        stagedHeaders: Headers,
      ) => Promise<Response>)
    | null;
  /**
   * `handleApi` installs the staged headers on the handler's `res` before user
   * code runs, as Next.js does, so its response already reflects any header the
   * handler replaced and only middleware's status is applied here.
   * Workers leaves this unset: its response stage strips the inherited cookies
   * so they are not stored, and this merge adds them back.
   */
  handleApiAppliesStagedHeaders?: boolean;
  /**
   * Optional override for proxying external rewrite destinations.
   * When supplied, the pipeline calls this instead of proxyExternalRequest(currentRequest, url).
   * Receives the pipeline's current request (with post-middleware headers applied) and the
   * external target URL. Dev adapters supply this to forward the original Node req body
   * (which is not included in the pipeline's body-less Web Request).
   */
  proxyExternal?: ((currentRequest: Request, externalUrl: string) => Promise<Response>) | null;
  /**
   * Optional filesystem/static-asset probe supplied by each runtime adapter.
   * Called post-middleware (so middleware can intercept/redirect public files) with the
   * resolved basePath-stripped pathname and URL plus the staged middleware response headers.
   * `request` carries the request headers middleware overrode.
   * Node may write directly to `res` and return true; dev/Workers return a Response.
   * Resolves false to continue through rewrites, API routes, and page rendering.
   */
  serveFilesystemRoute?:
    | ((
        requestPathname: string,
        stagedHeaders: HeaderRecord,
        phase: FilesystemRoutePhase,
        resolvedUrl: string,
        request: Request,
        /** Whether the resolved pathname is under the basePath, as Next.js checks before serving filesystem items. */
        resolvedPathnameHasBasePath: boolean,
      ) => Promise<boolean | Response>)
    | null;
};

/**
 * Wrap an adapter's `runMiddleware` callback so middleware receives the original
 * (pre-basePath-stripping) URL. Adapters strip the basePath before handing the
 * request to `runPagesRequest`, but Next.js passes the un-stripped URL to the
 * middleware adapter so `request.nextUrl.basePath` reflects whether the URL
 * actually had the basePath prefix. Requests outside the basePath
 * (`hadBasePath === false`) are passed through untouched so middleware sees
 * `nextUrl.basePath === ""` and can redirect them into the basePath
 * (see the middleware-base-path e2e test / #1830).
 *
 * Shared by the Node prod server (prod-server.ts) and the generated Pages
 * Router worker entry (deploy.ts) to keep the two adapters in sync.
 */
export function wrapMiddlewareWithBasePath(
  runMiddleware: NonNullable<PagesPipelineDeps["runMiddleware"]>,
  basePath: string,
  hadBasePath: boolean,
): NonNullable<PagesPipelineDeps["runMiddleware"]> {
  if (!hadBasePath || !basePath) return runMiddleware;
  return (request, ctx, opts) => {
    const mwUrl = new URL(request.url);
    mwUrl.pathname = restoreBasePath(mwUrl.pathname, basePath);
    // Keep Workers `cf` metadata, which NextRequest.ip / .geo rely on.
    return runMiddleware(cloneRequestWithUrl(request, mwUrl.toString()), ctx, opts);
  };
}

// The result discriminated union
export type PagesPipelineResult =
  // `defaultContentType` is the Content-Type a buffering caller (Node) should apply
  // when the response carries none: "text/html; charset=utf-8" for page renders,
  // "application/octet-stream" for API routes (arbitrary data). It is left UNSET for
  // passthrough responses (middleware short-circuits, external proxies, redirects),
  // which Node sends verbatim without injecting a Content-Type — matching the
  // pre-refactor behavior.
  // `configAnswered`: a next.config redirect or external rewrite answered the
  // request itself, so no page or API route ran.
  // `cacheControlFinal`: the response's Cache-Control is set after
  // middleware's, as Next.js does for its plain-text 404, so a request stage
  // must not put its own policy back over it.
  | {
      type: "response";
      response: Response;
      defaultContentType?: string;
      configAnswered?: true;
      cacheControlFinal?: true;
    }
  // `handled`: an adapter-supplied callback (e.g. Node public-file serving) already
  // wrote the response to its own output; the adapter should just return.
  | { type: "handled" }
  | {
      type: "render";
      resolvedUrl: string;
      renderOptions: PagesRenderOptions | undefined;
      stagedHeaders: HeaderRecord;
      /** Post-middleware request headers — dev adapters apply these to req.headers before SSR. */
      requestHeaders: Headers;
      middlewareStatus: number | undefined;
      isDataReq: boolean;
      /**
       * Resume routing when the rendered page is `fallback: false` and rejects
       * the path (dev only). Returns the next result, or null when no route
       * remains and that page's own 404 answers.
       */
      resumeAfterNoFallback?: (pattern: string) => Promise<PagesPipelineResult | null>;
    }
  | {
      type: "api";
      apiUrl: string;
      /** True only when next.config rewrites changed API resolution. */
      configRewriteFired: boolean;
      stagedHeaders: HeaderRecord;
      /** Post-middleware request headers — dev adapters apply these to req.headers before API handler. */
      requestHeaders: Headers;
      middlewareStatus: number | undefined;
    }
  // Reserved: `runPagesRequest` does not currently emit `{ type: "next" }`. The dev
  // hybrid app+pages passthrough is decided in the dev adapter (index.ts) from the
  // `render`/`api` intent via `hasAppDir`, not here. Kept as forward-compat surface
  // for a future pipeline-level passthrough; prod/worker adapters never observe it.
  | { type: "next" };

/**
 * Run the Pages Router request pipeline.
 *
 * ASSUMPTION: request already has internal headers filtered and basePath stripped.
 * The adapter is responsible for that pre-processing before calling runPagesRequest.
 * The adapter also handles: open-redirect guard, _next/static 404, image optimization,
 * _next/data normalization and classification: adapters must rewrite the data
 * URL to its page pathname and set `isDataReq` (the source of truth here), Node
 * decode/normalize/400, public-file serving.
 * runPagesRequest receives a "clean" request with basePath-stripped URL.
 */
export async function runPagesRequest(
  request: Request,
  deps: PagesPipelineDeps,
): Promise<PagesPipelineResult> {
  const {
    basePath,
    trailingSlash,
    skipTrailingSlashRedirect,
    i18nConfig,
    configRedirects,
    configRewrites,
    configHeaders,
    hadBasePath,
    isDataReq,
    isDataRequest,
  } = deps;
  const conditionalRedirectCacheability =
    deps.recordCacheability === false ? undefined : markConditionalRedirectCacheability;
  const conditionalRewriteCacheability =
    deps.recordCacheability === false ? undefined : markConditionalRewriteCacheability;

  // Proxy helper: use deps.proxyExternal when supplied (dev adapter forwards
  // Node req body), otherwise fall back to proxyExternalRequest(currentReq, url).
  // Accepts a snapshot of the current request so post-middleware headers are included.
  const proxyExternal = (currentReq: Request, externalUrl: string): Promise<Response> =>
    deps.proxyExternal
      ? deps.proxyExternal(currentReq, externalUrl)
      : proxyExternalRequest(currentReq, externalUrl);

  const url = new URL(request.url);
  let pathname = url.pathname;
  const search = url.search;
  const revalidateHeader = request.headers.get(PRERENDER_REVALIDATE_HEADER);
  const isOnDemandRevalidate = deps.authorizeOnDemandRevalidate
    ? deps.authorizeOnDemandRevalidate(revalidateHeader)
    : isOnDemandRevalidateRequest(revalidateHeader);
  const requestConfigPathname = deps.configMatchPathname ?? pathname;

  // Step 1: Reconstruct basePathState
  const basePathState: BasePathMatchState = { basePath, hadBasePath };

  // Step 2: Trailing-slash normalization. Adapters must rewrite `_next/data`
  // URLs to page paths and classify them via `isDataReq`; those requests must
  // never receive path redirects. `skipTrailingSlashRedirect` drops these
  // redirects entirely, like Next.js omitting them from the routes manifest.
  {
    const trailingSlashRedirect =
      isDataReq || skipTrailingSlashRedirect
        ? null
        : normalizeTrailingSlash(pathname, hadBasePath ? basePath : "", trailingSlash, search);
    if (trailingSlashRedirect) {
      return { type: "response", response: trailingSlashRedirect };
    }
  }

  // Step 3: Build pre-middleware request context
  const reqCtx: RequestContext = requestContextFromRequest(request);
  const requestHostname = i18nConfig ? url.hostname : "";
  const requestConfigMatchPathname = i18nConfig
    ? normalizeDefaultLocalePathname(requestConfigPathname, i18nConfig, {
        hostname: requestHostname,
      })
    : requestConfigPathname;
  // Header matching re-adds the root's trailing slash exactly where Next.js
  // does, so a root rule's `/:nextInternalLocale(...)/` source matches.
  const requestHeaderMatchPathname = i18nConfig
    ? normalizeDefaultLocalePathname(requestConfigPathname, i18nConfig, {
        hostname: requestHostname,
        restoreRootTrailingSlash: deps.restoreLocaleRootTrailingSlash,
      })
    : requestConfigPathname;

  // Step 4: Config redirects (before middleware)
  if (configRedirects.length) {
    const redirect = matchRedirect(
      requestConfigMatchPathname,
      configRedirects,
      reqCtx,
      basePathState,
      conditionalRedirectCacheability,
    );
    if (redirect) {
      // matchRedirect has already prefixed a local destination with basePath.
      // Use the raw query (when the adapter supplies it) so the redirect Location
      // isn't re-encoded by URL parsing; fall back to the parsed search otherwise.
      const location = encodeRedirectLocation(
        preserveRedirectDestinationQuery(
          redirect.destination,
          deps.rawSearch ?? search,
          redirect.destinationQuery,
        ),
      );
      return {
        type: "response",
        response: new Response(null, {
          status: redirect.statusCode,
          headers: { Location: location },
        }),
        configAnswered: true,
      };
    }
  }

  // Step 5: Middleware
  // Read before middleware runs: its request-header override can drop the
  // prerender step's 404 marker, which is Vinext's, not the app's.
  const isPrerenderNotFound = isPrerenderNotFoundRequest(request);
  // The path binds the marker to that request, as in the page handler: a
  // same-origin subrequest that forwards the incoming headers still matches
  // its own route.
  const isPrerenderNotFoundPath =
    isPrerenderNotFound &&
    isPrerenderNotFoundPathname(
      i18nConfig ? extractLocaleFromUrl(pathname, i18nConfig).url : pathname,
    );
  const originalResolvedUrl = pathname + search;
  let resolvedUrl = originalResolvedUrl;
  let resolvedPathnameIsRequestPathname = true;
  // Rewrites carry or drop the basePath: middleware by its target URL, config
  // rules unless they set `basePath: false`. Like Next.js, post-middleware
  // rules match against the current state.
  let resolvedPathnameHasBasePath = hadBasePath;
  const currentBasePathState = (): BasePathMatchState => ({
    basePath,
    hadBasePath: resolvedPathnameHasBasePath,
  });
  const middlewareHeaders: HeaderRecord = {};
  // Middleware's own cookies, which Next.js keeps ahead of an external
  // rewrite's upstream cookies.
  let middlewareCookies: string[] = [];
  const mergeConfigHeadersIntoEarlyResponse = (response: Response): Response => {
    if (configHeaders.length === 0) return response;
    const matchedConfigHeaders: HeaderRecord = {};
    applyConfigHeadersToHeaderRecord(matchedConfigHeaders, {
      configHeaders,
      pathname: requestHeaderMatchPathname,
      requestContext: reqCtx,
      basePathState,
      middlewareHeaders: response.headers,
      recordCacheability: deps.recordCacheability,
    });
    return mergeHeaders(response, matchedConfigHeaders);
  };
  let middlewareStatus: number | undefined;
  const serveFilesystemRoute = async (
    requestPathname: string,
    phase: FilesystemRoutePhase,
  ): Promise<PagesPipelineResult | null> => {
    if (!deps.serveFilesystemRoute) return null;
    const served = await deps.serveFilesystemRoute(
      requestPathname,
      middlewareHeaders,
      phase,
      resolvedUrl,
      request,
      resolvedPathnameHasBasePath,
    );
    if (served instanceof Response) {
      const isStaticMethodNotAllowed =
        served.status === 405 && served.headers.get("allow") === "GET, HEAD";
      // As for App Router public files, keep a partial or conditional asset
      // status (206, 304) rather than masking it while keeping its headers.
      // The image endpoint's Cache-Control is the optimizer's own, which
      // Next.js sets after middleware's; a file's is only a default.
      const merge =
        resolvedPathnameHasBasePath && isImageOptimizationPath(requestPathname)
          ? mergeHeaders
          : mergeStaticFileHeaders;
      const response = merge(
        served,
        middlewareHeaders,
        isStaticMethodNotAllowed || !served.ok || served.status === 206
          ? undefined
          : middlewareStatus,
      );
      if (isStaticMethodNotAllowed) {
        sanitizeMethodNotAllowedHeaders(response.headers, "GET, HEAD");
      }
      return {
        type: "response",
        response,
      };
    }
    return served ? { type: "handled" } : null;
  };

  // Next.js skips middleware for authenticated on-demand revalidation. Besides
  // parity, this keeps the internal credential out of user middleware and any
  // external destination it may choose. Its export worker also renders the
  // build's getStaticPaths paths directly, so middleware that redirects the
  // concrete path (next-intl's `localePrefix: "never"`) can't skip them.
  if (
    !isOnDemandRevalidate &&
    deps.isBuildPrerender !== true &&
    typeof deps.runMiddleware === "function"
  ) {
    const result = await deps.runMiddleware(deps.middlewareRequest ?? request, deps.ctx ?? null, {
      isDataRequest,
      isStaleDataRequest: isDataRequest && !!deps.dataNotFoundResponse,
      restoreLocaleRootTrailingSlash: deps.restoreLocaleRootTrailingSlash,
    });

    if (deps.recordCacheability !== false && result.pathnameEligible) {
      markRouteCacheabilityDynamic("middleware can match this pathname");
    }

    // Bubble waitUntil promises
    if (result.waitUntilPromises && result.waitUntilPromises.length > 0) {
      const ctx = deps.ctx as { waitUntil?: (p: Promise<unknown>) => void } | null | undefined;
      if (ctx && typeof ctx.waitUntil === "function") {
        for (const p of result.waitUntilPromises) {
          ctx.waitUntil(p);
        }
      } else {
        // Node: no ctx.waitUntil — settle promises in the background
        void Promise.allSettled(result.waitUntilPromises);
      }
    }

    if (!result.continue) {
      if (result.redirectUrl) {
        const redirectHeaders: Record<string, string | string[]> = {
          Location: result.redirectUrl,
        };
        if (result.responseHeaders) {
          for (const [key, value] of result.responseHeaders) {
            const existing = redirectHeaders[key];
            if (existing === undefined) {
              redirectHeaders[key] = value;
            } else if (Array.isArray(existing)) {
              existing.push(value);
            } else {
              redirectHeaders[key] = [existing, value];
            }
          }
        }
        const headers = new Headers();
        for (const [k, v] of Object.entries(redirectHeaders)) {
          if (Array.isArray(v)) {
            for (const item of v) headers.append(k, item);
          } else {
            headers.set(k, v);
          }
        }
        return {
          type: "response",
          response: mergeConfigHeadersIntoEarlyResponse(
            new Response(null, {
              status: result.redirectStatus ?? 307,
              headers,
            }),
          ),
        };
      }
      if (result.response) {
        return {
          type: "response",
          response: mergeConfigHeadersIntoEarlyResponse(result.response),
        };
      }
    }

    // Collect middleware response headers (Set-Cookie as array, same logic as both prod copies)
    if (result.responseHeaders) {
      for (const [key, value] of result.responseHeaders) {
        if (key === "set-cookie") {
          const existing = middlewareHeaders[key];
          if (Array.isArray(existing)) {
            existing.push(value);
          } else if (existing) {
            middlewareHeaders[key] = [existing as string, value];
          } else {
            middlewareHeaders[key] = [value];
          }
        } else {
          middlewareHeaders[key] = value;
        }
      }
    }

    const stagedCookies = middlewareHeaders["set-cookie"];
    if (Array.isArray(stagedCookies)) middlewareCookies = [...stagedCookies];

    if (result.rewriteUrl) {
      resolvedUrl = result.rewriteUrl;
      resolvedPathnameIsRequestPathname = false;
      resolvedPathnameHasBasePath = result.rewriteHadBasePath ?? true;
    }

    // Reconciled superset: result.status takes priority over result.rewriteStatus
    middlewareStatus = result.status ?? result.rewriteStatus;
  }

  // Step 6: Unpack middleware request headers
  // Next.js's /404 page check reads the `isRSCRequest` metadata, which
  // `handleRSCRequest` (base-server.ts) only ever sets: once before middleware
  // and again on the render pass, over the request middleware's override
  // changed. So the request counts as RSC with `RSC: 1` before or after.
  const hadRscHeader = request.headers.get("rsc") === "1";
  // The request's flight headers survive middleware's override, unless
  // `skipProxyUrlNormalize` is set (Next.js `server/web/adapter.ts`).
  if (!deps.skipProxyUrlNormalize) keepFlightHeadersInOverride(middlewareHeaders, request);
  const { postMwReqCtx, request: postMwReq } = applyMiddlewareRequestHeaders(
    middlewareHeaders,
    request,
  );
  request = postMwReq;
  const isRscRequest = hadRscHeader || request.headers.get("rsc") === "1";
  // Render options carry that classification when middleware's override
  // removed the header; otherwise the page handler reads it from the request.
  // They also carry it on an RSC data request: a /404 page without data
  // methods answers its data URL with 200 to an RSC request and 404 to any
  // other, and a shared response-stage cache keys the render options, not the
  // `RSC` header.
  // Dev: they also say when a rewrite resolved a /favicon.ico render, which
  // `next dev`'s favicon short-circuit tells from the request's own (see
  // `resolvedByRewrite`). Only such renders carry it, so no other render's
  // response-stage identity changes.
  const withRscClassification = (
    options: PagesRenderOptions | undefined,
  ): PagesRenderOptions | undefined => {
    const withRsc =
      isRscRequest === (request.headers.get("rsc") === "1") &&
      !(isRscRequest && (isDataReq || isDataRequest))
        ? options
        : { ...options, isRscRequest };
    return deps.isDev &&
      !resolvedPathnameIsRequestPathname &&
      pathnameForResolvedUrl(resolvedUrl).endsWith("/favicon.ico")
      ? { ...withRsc, resolvedByRewrite: true }
      : withRsc;
  };

  if (deps.dataNotFoundResponse && resolvedUrl === originalResolvedUrl) {
    // Next.js reaches router-server.ts's 404 case with the request headers
    // middleware left, so they decide whether a subresource gets the
    // plain-text 404. That case sets status 404 after middleware's, so both
    // responses keep middleware's headers but not its status.
    deps.dataNotFoundResponse.body?.cancel().catch(() => {});
    if (isNonHtmlSubresourceRequest(request.method, request.headers.get("sec-fetch-dest"))) {
      return {
        type: "response",
        response: notFoundStaticAssetResponse(headersFromRecord(middlewareHeaders), request.method),
      };
    }
    // Next.js applies config rewrites before rendering /404, so a rewrite that
    // matches the URL answers it without compiling the 404 page. vinext sends
    // this 404 before its rewrites run, so it keeps that response and skips
    // the hook when any rewrite's source matches: the first rewrite that
    // applies always matches the request's own pathname.
    if (deps.beforeDataNotFoundResponse) {
      const rewriteContext: RequestContext = {
        ...postMwReqCtx,
        query: new URL(resolvedUrl, url).searchParams,
      };
      const matchesConfigRewrite = [
        ...(configRewrites.beforeFiles ?? []),
        ...(configRewrites.afterFiles ?? []),
        ...(configRewrites.fallback ?? []),
      ].some(
        (rewrite) =>
          matchRewrite(
            requestConfigMatchPathname,
            [rewrite],
            rewriteContext,
            currentBasePathState(),
          ) !== null,
      );
      const errorResponse = matchesConfigRewrite
        ? undefined
        : await deps.beforeDataNotFoundResponse();
      if (errorResponse) {
        return { type: "response", response: mergeHeaders(errorResponse, middlewareHeaders) };
      }
    }
    // The development server's deferred miss carries the policy Next.js sends
    // with its rendered /404 there, set after middleware's. With middleware,
    // router-server.ts answers the data request before /404 renders, with the
    // never-cache policy its 404 case set.
    // Applied through the CDN adapter, so a provider-specific cache header
    // middleware or next.config staged can't outrank it.
    const response = mergeHeaders(buildNextDataNotFoundResponse(), middlewareHeaders);
    const cacheControl =
      deps.isDev && deps.hasMiddleware
        ? NEVER_CACHE_CONTROL
        : deps.dataNotFoundResponse.headers.get("cache-control");
    if (cacheControl) applyCdnResponseHeaders(response.headers, { cacheControl });
    return { type: "response", response };
  }
  if (isPrerenderNotFoundRequest(request) !== isPrerenderNotFoundPath) {
    // The page handler reads the marker from this request, against the
    // rewritten path. Keep it only on the 404 request itself, whatever a
    // middleware request-header override did, so a subrequest that forwards
    // the marker renders its rewrite destination.
    const headers = new Headers(request.headers);
    if (isPrerenderNotFoundPath) headers.set(VINEXT_PRERENDER_NOT_FOUND_HEADER, "1");
    else headers.delete(VINEXT_PRERENDER_NOT_FOUND_HEADER);
    request = cloneRequestWithHeaders(request, headers);
  }
  const pathnameForResolvedUrl = (value: string): string => value.split("#", 1)[0].split("?", 1)[0];
  const rewriteRequestContext = (): RequestContext => ({
    ...postMwReqCtx,
    query: new URL(resolvedUrl, url).searchParams,
  });
  let resolvedPathname = pathnameForResolvedUrl(resolvedUrl);

  const matchResolvedPathname = (p: string): string =>
    i18nConfig ? normalizeDefaultLocalePathname(p, i18nConfig, { hostname: requestHostname }) : p;
  const configSourcePathname = (): string =>
    resolvedPathnameIsRequestPathname
      ? requestConfigMatchPathname
      : matchResolvedPathname(resolvedPathname);
  const matchedPathnameForRoute = (routePattern: string | undefined): string => {
    const matchedPathname = routePattern ? patternToNextFormat(routePattern) : resolvedPathname;
    if (!i18nConfig) return matchedPathname;
    const resolvedLocale = detectPathnameLocale(resolvedPathname, i18nConfig.locales);
    if (resolvedLocale) {
      return matchedPathname === "/"
        ? `/${resolvedLocale}`
        : `/${resolvedLocale}${matchedPathname}`;
    }
    return matchResolvedPathname(matchedPathname);
  };
  const buildMiddlewarePrefetchSkipResult = async (
    match: PageRouteMatch | null,
  ): Promise<PagesPipelineResult | null> => {
    if (!match) return null;

    const dataKind = match.route.dataKind;
    if (
      dataKind !== "server" ||
      !isDataRequest ||
      !deps.hasMiddleware ||
      request.headers.get("x-middleware-prefetch") !== "1"
    ) {
      return null;
    }

    if (await deps.middlewarePrefetchSkipNeedsRender?.(match.route.pattern)) return null;
    return {
      type: "response",
      response: mergeHeaders(
        buildMiddlewarePrefetchSkipResponse(matchedPathnameForRoute(match.route.pattern)),
        middlewareHeaders,
        undefined,
      ),
      defaultContentType: "application/json",
    };
  };

  // Step 7: Config headers staging
  if (configHeaders.length) {
    applyConfigHeadersToHeaderRecord(middlewareHeaders, {
      configHeaders,
      pathname: requestHeaderMatchPathname,
      requestContext: reqCtx,
      basePathState,
      recordCacheability: deps.recordCacheability,
    });
  }
  // Only the page handler's own `fallback: false` rejection, `notFound` 404
  // and development compile error carry these internal markers; a copy
  // middleware or config headers staged is dropped here, so it never reaches
  // the page render or any response produced after this point (middleware's
  // own terminal responses returned earlier).
  delete middlewareHeaders[VINEXT_PAGES_NO_FALLBACK_HEADER];
  delete middlewareHeaders[VINEXT_PAGES_NOT_FOUND_RENDER_HEADER];
  delete middlewareHeaders[VINEXT_PAGES_DEV_COMPILE_ERROR_HEADER];

  // Next.js proxies a next.config external rewrite without the config and
  // middleware headers it staged (resolve-routes returns no resHeaders for
  // one), though its Set-Cookie patch still puts middleware's cookies ahead of
  // the upstream's.
  const proxyConfigRewrite = async (destination: string): Promise<PagesPipelineResult> => ({
    type: "response",
    response: withExternalRewriteResponseHeaders(
      await proxyExternal(request, destination),
      new Headers(),
      middlewareCookies,
    ),
    configAnswered: true,
  });

  // Step 8: External-URL proxy (post-mw rewrite target)
  //
  // A middleware external rewrite keeps the staged headers, as in Next.js,
  // with the upstream's set over them.
  if (isExternalUrl(resolvedUrl)) {
    return {
      type: "response",
      response: withExternalRewriteResponseHeaders(
        await proxyExternal(request, resolvedUrl),
        headersFromRecord(middlewareHeaders),
        middlewareCookies,
      ),
    };
  }

  // Step 9: beforeFiles rewrites
  // Next.js server-utils.ts applies every beforeFiles rule in sequence and
  // continues afterFiles/fallback rules until a destination resolves.
  let configRewriteFired = false;
  for (const rewrite of configRewrites.beforeFiles ?? []) {
    const rewritten = matchRewrite(
      configSourcePathname(),
      [rewrite],
      rewriteRequestContext(),
      currentBasePathState(),
      configSourcePathname(),
      conditionalRewriteCacheability,
    );
    if (rewritten) {
      if (isExternalUrl(rewritten)) return proxyConfigRewrite(rewritten);
      resolvedUrl = mergeRewriteQuery(resolvedUrl, rewritten);
      resolvedPathname = pathnameForResolvedUrl(resolvedUrl);
      resolvedPathnameIsRequestPathname = false;
      resolvedPathnameHasBasePath = !basePath || rewrite.basePath !== false;
      configRewriteFired = true;
    }
  }

  // Next.js resolves middleware and every beforeFiles rewrite before checking
  // the filesystem. This matters when a rewrite moves an existing public-file
  // pathname to a page or API route: the rewritten destination wins rather
  // than the original file producing a static response (or method-level 405).
  // afterFiles and fallback rewrites repeat the same checkpoint in their
  // phase-specific loops below.
  const initialFilesystemResult = await serveFilesystemRoute(
    resolvedPathname,
    resolvedPathnameIsRequestPathname ? "direct" : "beforeFiles",
  );
  if (initialFilesystemResult) return initialFilesystemResult;

  const isMissingBuildAsset = () =>
    isNextStaticPath(resolvedPathname, "", assetPrefixPathname(deps.assetPrefix ?? ""));
  // Like Next.js, only a pathname under the basePath resolves to a file, API
  // route, or page. A rewrite's destination decides this, not the request.
  const isOutsideBasePathUnclaimed = () => basePath && !resolvedPathnameHasBasePath;
  // Like Next.js, keep the routing response headers (config headers and
  // middleware next() headers) on the outside-basePath 404.
  // A subresource (an image, a font...) also gets the plain-text 404, as in
  // Next.js's router-server.ts `isNonHtmlSecFetchDest()` check.
  const outOfBasePathNotFound = async (): Promise<PagesPipelineResult> => {
    if (isMissingBuildAsset()) {
      return {
        type: "response",
        response: notFoundStaticAssetResponse(headersFromRecord(middlewareHeaders)),
      };
    }
    if (isNonHtmlSubresourceRequest(request.method, request.headers.get("sec-fetch-dest"))) {
      return {
        type: "response",
        response: notFoundStaticAssetResponse(headersFromRecord(middlewareHeaders), request.method),
      };
    }
    const response = mergeHeaders(
      new Response("This page could not be found", {
        status: 404,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      }),
      middlewareHeaders,
    );
    if (deps.isDev) {
      // Next.js's router-server.ts renders /404 here, and the development
      // server sends that render with `no-store` (or the draft-mode policy).
      // The helper loads only here, so production requests never pull it
      // (and the preview cookie's node:crypto use) into their path.
      const { pagesDevCacheControl } = await import("./pages-dev-cache-control.js");
      const cacheControl = pagesDevCacheControl(response, request);
      if (cacheControl !== null) applyCdnResponseHeaders(response.headers, { cacheControl });
    }
    return { type: "response", response };
  };

  const handleResolvedApiRoute = async (): Promise<PagesPipelineResult | null> => {
    if (isOutsideBasePathUnclaimed()) return null;
    const apiLookupUrl = stripI18nLocaleForApiRoute(resolvedUrl, i18nConfig);
    const apiLookupPathname = apiLookupUrl.split("?")[0];
    if (!apiLookupPathname.startsWith("/api/") && apiLookupPathname !== "/api") return null;
    // Next.js performs the API filesystem check before afterFiles/fallback
    // rewrites. Only a real API match owns the request at this point; a miss
    // must continue through the remaining custom-route phases.
    const apiMatch = deps.matchApiRoute ? await deps.matchApiRoute(apiLookupUrl, request) : null;
    if (deps.matchApiRoute && !apiMatch) return null;
    if (apiMatch) setFrameworkRequestRoute(matchedPathnameForRoute(apiMatch.route.pattern));
    if (typeof deps.handleApi === "function") {
      let apiRequest = request;
      // Prod re-adds basePath only when the original request carried it.
      // Dev reads the pre-Vite request URL in api-handler.ts instead.
      if (basePath && hadBasePath) {
        const apiRequestUrl = new URL(request.url);
        apiRequestUrl.pathname = restoreBasePath(apiRequestUrl.pathname, basePath);
        apiRequest = cloneRequestWithUrl(request, apiRequestUrl.toString());
      }
      const response = await deps.handleApi(
        apiRequest,
        apiLookupUrl,
        deps.ctx ?? null,
        headersFromRecord(middlewareHeaders),
      );
      const merged = mergeHeaders(
        response,
        deps.handleApiAppliesStagedHeaders ? {} : middlewareHeaders,
        middlewareStatus,
      );
      // Preserve the streaming marker so the adapter can decide stream-vs-buffer.
      // mergeHeaders may create a new Response object (losing non-standard
      // properties), so copy the marker from the original API response.
      if (merged !== response) {
        (merged as { __vinextStreamedApiResponse?: boolean }).__vinextStreamedApiResponse = (
          response as { __vinextStreamedApiResponse?: boolean }
        ).__vinextStreamedApiResponse;
      }
      return {
        type: "response",
        // API routes return arbitrary data; default a missing content-type to
        // application/octet-stream (not text/html) to avoid content sniffing.
        defaultContentType: "application/octet-stream",
        response: merged,
      };
    }
    return {
      type: "api",
      apiUrl: apiLookupUrl,
      configRewriteFired,
      stagedHeaders: middlewareHeaders,
      requestHeaders: request.headers,
      middlewareStatus,
    };
  };

  // Step 11: API routes
  const apiResult = await handleResolvedApiRoute();
  if (apiResult) return apiResult;

  const refreshDataRewriteHeader = () => {
    if (
      (isDataReq || isDataRequest) &&
      resolvedUrl !== originalResolvedUrl &&
      !isExternalUrl(resolvedUrl)
    ) {
      middlewareHeaders["x-nextjs-rewrite"] = resolvedUrl;
    } else {
      delete middlewareHeaders["x-nextjs-rewrite"];
    }
  };

  // Patterns of `fallback: false` pages that rejected the path, which later
  // matching skips (Next.js resolve-routes.ts `invokedOutputs`).
  const noFallbackRoutes: string[] = [];
  // Only a dynamic route with a known pattern can report a `fallback: false`
  // rejection the pipeline can resume past.
  const reportsNoFallback = (match: PageRouteMatch | null): boolean =>
    match?.route.isDynamic === true && match.route.pattern !== undefined;
  const matchPage = (candidatePathname: string): PageRouteMatch | null => {
    if (!deps.matchPageRoute) return null;
    return noFallbackRoutes.length > 0
      ? deps.matchPageRoute(candidatePathname, request, new Set(noFallbackRoutes))
      : deps.matchPageRoute(candidatePathname, request);
  };

  // afterFiles and fallback rules already applied. Resumed routing continues
  // with the rest: Next.js's rerun skips the page a rewrite reached once it was
  // invoked and moves on to the following rules (`check: true`).
  type RewriteCursor = { phase: "afterFiles" | "fallback"; rules: NextRewrite[]; next: number };
  const afterFilesCursor: RewriteCursor = {
    phase: "afterFiles",
    rules: configRewrites.afterFiles ?? [],
    next: 0,
  };
  const fallbackCursor: RewriteCursor = {
    phase: "fallback",
    rules: configRewrites.fallback ?? [],
    next: 0,
  };
  // Apply a phase's remaining rewrites until one resolves a page. `undefined`
  // means no rule matched; `{ match: null }` that rules rewrote the path to no page.
  const applyRewriteRules = async (
    cursor: RewriteCursor,
  ): Promise<{ result: PagesPipelineResult } | { match: PageRouteMatch | null } | undefined> => {
    let outcome: { match: PageRouteMatch | null } | undefined;
    while (cursor.next < cursor.rules.length) {
      const rewrite = cursor.rules[cursor.next++];
      const rewritten = matchRewrite(
        configSourcePathname(),
        [rewrite],
        rewriteRequestContext(),
        currentBasePathState(),
        configSourcePathname(),
        conditionalRewriteCacheability,
      );
      if (!rewritten) continue;
      if (isExternalUrl(rewritten)) {
        return { result: await proxyConfigRewrite(rewritten) };
      }
      resolvedUrl = mergeRewriteQuery(resolvedUrl, rewritten);
      resolvedPathname = pathnameForResolvedUrl(resolvedUrl);
      resolvedPathnameIsRequestPathname = false;
      resolvedPathnameHasBasePath = !basePath || rewrite.basePath !== false;
      configRewriteFired = true;
      const filesystemResult = await serveFilesystemRoute(resolvedPathname, cursor.phase);
      if (filesystemResult) return { result: filesystemResult };
      const apiResult = await handleResolvedApiRoute();
      if (apiResult) return { result: apiResult };
      outcome = { match: matchPage(resolvedPathname) };
      refreshDataRewriteHeader();
      if (outcome.match) break;
    }
    return outcome;
  };

  // Step 12: afterFiles rewrites
  // The prerender step's request for the 404 page is a route miss, as in
  // Next.js, even where a top-level dynamic route would match it. The page
  // handler agrees, so the miss defers to fallback rewrites like any other.
  let pageMatch =
    !isOutsideBasePathUnclaimed() &&
    deps.matchPageRoute &&
    !(resolvedPathnameIsRequestPathname && isPrerenderNotFoundPath)
      ? deps.matchPageRoute(resolvedPathname, request)
      : null;
  // matchPageRoute is a route-table scan; only re-run it below if afterFiles
  // actually rewrote resolvedPathname (the common case leaves it unchanged).
  let resolvedPathnameChanged = false;
  if (!pageMatch || pageMatch.route.isDynamic) {
    const outcome = await applyRewriteRules(afterFilesCursor);
    if (outcome && "result" in outcome) return outcome.result;
    if (outcome) {
      pageMatch = outcome.match;
      resolvedPathnameChanged = true;
    }
  }
  refreshDataRewriteHeader();

  /**
   * Continue routing past a `fallback: false` page that rejected the path.
   * Next.js throws `NoFallbackError` there and router-server.ts handles the
   * request again, skipping the pages it already invoked: the next matching
   * route renders, then the remaining afterFiles and fallback rewrites apply.
   * `{ match: null }` means a rewrite reached no route, so the request is a
   * route miss at the rewritten URL (Next.js keeps the rewritten `parsedUrl`).
   * Returns null when nothing else applies, so the rejecting page's own 404
   * answers.
   */
  const resumePastNoFallback = async (
    pattern: string,
  ): Promise<{ result: PagesPipelineResult } | { match: PageRouteMatch | null } | null> => {
    noFallbackRoutes.push(pattern);
    let match = matchPage(resolvedPathname);
    let rewrote = false;
    const cursors = [afterFilesCursor, fallbackCursor].filter(
      (cursor) => cursor.next < cursor.rules.length,
    );
    if (!match && cursors.length > 0) {
      // The rejecting page no longer owns the request, so a public file, API
      // route or proxy a rewrite reaches is classified and traced as itself.
      resetRouteCacheability();
      resetFrameworkRequestRoute();
      for (const cursor of cursors) {
        const outcome = await applyRewriteRules(cursor);
        if (outcome && "result" in outcome) return outcome;
        if (outcome) {
          rewrote = true;
          match = outcome.match;
        }
        if (match) break;
      }
    }
    if (!match) {
      if (rewrote) return { match: null };
      // No rule moved the request: the rejecting page answers with its own 404.
      replaceFrameworkRequestRoute(matchedPathnameForRoute(pattern));
      return null;
    }
    resetRouteCacheability();
    replaceFrameworkRequestRoute(matchedPathnameForRoute(match.route.pattern));
    return { match };
  };

  // Step 13: Render + fallback rewrites
  if (typeof deps.renderPage === "function") {
    const depsRenderPage = deps.renderPage;
    const renderPage = (
      renderRequest: Request,
      renderUrl: string,
      options: PagesRenderOptions | undefined,
      headers: Headers,
    ): Promise<Response> =>
      depsRenderPage(renderRequest, renderUrl, withRscClassification(options), headers);
    // Reuse the Step 12 match unless afterFiles changed the pathname.
    let renderPageMatch = pageMatch;
    if (
      (isOutsideBasePathUnclaimed() || isDataReq || isDataRequest) &&
      !renderPageMatch &&
      configRewrites.fallback?.length
    ) {
      const outcome = await applyRewriteRules(fallbackCursor);
      if (outcome && "result" in outcome) return outcome.result;
      if (outcome) renderPageMatch = outcome.match;
    }
    const prefetchSkipResult = await buildMiddlewarePrefetchSkipResult(renderPageMatch);
    if (prefetchSkipResult) return prefetchSkipResult;
    if (isOutsideBasePathUnclaimed()) return await outOfBasePathNotFound();
    // A data request must not defer-render the error page or run fallback rewrites.
    // All adapters normalize real `/_next/data/` URLs before this point.
    const shouldDeferErrorPageOnMiss =
      !isDataReq && !isDataRequest && !!deps.matchPageRoute && !renderPageMatch;
    // Only a dynamic route can be a `fallback: false` page.
    const initialRenderOptions: PagesRenderOptions | undefined = shouldDeferErrorPageOnMiss
      ? { renderErrorPageOnMiss: false }
      : reportsNoFallback(renderPageMatch)
        ? isDataReq
          ? { isDataReq: true, reportNoFallback: true }
          : { reportNoFallback: true }
        : isDataReq
          ? { isDataReq: true }
          : undefined;

    // Next.js sets a data request's matched path in the route module's
    // `prepare`, before the page renders, when the status so far is 200, so
    // getServerSideProps sees it on `res`, and a status it sets, a notFound or
    // a failed render keeps it.
    // Next.js's base-server.ts sets it before it gives a direct `/404` or
    // `/500` request its status, so their data requests keep it too.
    const matchedPathForRender = (match: PageRouteMatch | null): string | null =>
      (isDataReq || isDataRequest) && match && (middlewareStatus ?? 200) === 200
        ? matchedPathnameForRoute(match.route.pattern)
        : null;
    // Convert staged middleware headers to a Web Headers object for renderPage.
    // Adapters that need to inject per-request values (e.g. CSP nonces) into the
    // rendered HTML can access them via this argument.
    const stageRenderHeaders = (match: PageRouteMatch | null): Headers => {
      const headers = headersFromRecord(middlewareHeaders);
      const matchedPath = matchedPathForRender(match);
      if (matchedPath !== null) headers.set("x-nextjs-matched-path", matchedPath);
      return headers;
    };
    let stagedHeaders = stageRenderHeaders(renderPageMatch);

    // The build leaves a path a config rewrite moves to runtime outside
    // `output: "export"` (below), so it never uses such a render. Next.js's
    // export worker renders a listed path by its own page and never reaches
    // the rewrite's destination, so the destination's getStaticPaths runs only
    // for its own paths. Don't render a dynamic destination for the build.
    const discardedBuildRender = (match: PageRouteMatch | null): PagesPipelineResult | null =>
      deps.isBuildPrerender === true &&
      resolvedUrl !== originalResolvedUrl &&
      match?.route.isDynamic === true &&
      deps.isStaticExport !== true
        ? {
            type: "response",
            response: new Response(null, {
              status: 200,
              headers: { [VINEXT_PRERENDER_REWRITTEN_HEADER]: "1" },
            }),
          }
        : null;
    const discardedInitialRender = discardedBuildRender(renderPageMatch);
    if (discardedInitialRender) return discardedInitialRender;

    if (renderPageMatch) {
      setFrameworkRequestRoute(matchedPathnameForRoute(renderPageMatch.route.pattern));
    }
    let response = await renderPage(request, resolvedUrl, initialRenderOptions, stagedHeaders);

    // Fallback rewrites if 404 + deferred
    let matchedFallbackRewrite = false;
    if (response.status === 404 && shouldDeferErrorPageOnMiss && fallbackCursor.rules.length) {
      while (fallbackCursor.next < fallbackCursor.rules.length) {
        const rewrite = fallbackCursor.rules[fallbackCursor.next++];
        const fallbackRewrite = matchRewrite(
          configSourcePathname(),
          [rewrite],
          rewriteRequestContext(),
          currentBasePathState(),
          configSourcePathname(),
          conditionalRewriteCacheability,
        );
        if (!fallbackRewrite) continue;
        if (isExternalUrl(fallbackRewrite)) return proxyConfigRewrite(fallbackRewrite);
        resolvedUrl = mergeRewriteQuery(resolvedUrl, fallbackRewrite);
        resolvedPathname = pathnameForResolvedUrl(resolvedUrl);
        resolvedPathnameIsRequestPathname = false;
        resolvedPathnameHasBasePath = !basePath || rewrite.basePath !== false;
        configRewriteFired = true;
        const fallbackFilesystemResult = await serveFilesystemRoute(resolvedPathname, "fallback");
        if (fallbackFilesystemResult) return fallbackFilesystemResult;
        const fallbackApiResult = await handleResolvedApiRoute();
        if (fallbackApiResult) return fallbackApiResult;
        renderPageMatch = deps.matchPageRoute
          ? deps.matchPageRoute(resolvedPathname, request)
          : null;
        const discardedFallbackRender = discardedBuildRender(renderPageMatch);
        if (discardedFallbackRender) return discardedFallbackRender;
        if (renderPageMatch) {
          setFrameworkRequestRoute(matchedPathnameForRoute(renderPageMatch.route.pattern));
        }
        response = await renderPage(
          request,
          resolvedUrl,
          reportsNoFallback(renderPageMatch) ? { reportNoFallback: true } : undefined,
          stagedHeaders,
        );
        matchedFallbackRewrite = true;
        // Development: a target page that fails to compile answers, even with
        // a 404 (its `_error` returned `notFound`), as Next.js stops at the
        // first fallback rewrite that resolves to a page.
        if (
          response.status !== 404 ||
          response.headers.has(VINEXT_PAGES_NO_FALLBACK_HEADER) ||
          response.headers.has(VINEXT_PAGES_DEV_COMPILE_ERROR_HEADER)
        ) {
          break;
        }
      }
    }

    let resumedPastNoFallback = false;
    // A `fallback: false` rejection nothing else answered: the page handler's
    // 404 is router-server.ts's 404 case, as for an unmatched path.
    let rejectedWithoutResume = false;
    for (;;) {
      const marker = response.headers.get(VINEXT_PAGES_NO_FALLBACK_HEADER);
      if (marker === null) break;
      response = withoutPagesNoFallbackHeader(response);
      // Only the page just rendered can reject the path, once, and only with
      // the handler's bodiless 404. Anything else is a copy of the header from
      // user code, which is ignored.
      const rejected = renderPageMatch?.route.pattern;
      if (
        response.status !== 404 ||
        rejected === undefined ||
        marker !== pagesNoFallbackHeaderValue(rejected) ||
        noFallbackRoutes.includes(rejected)
      ) {
        break;
      }
      const rejectingRenderOptions: PagesRenderOptions = {
        ...(isDataReq ? { isDataReq: true } : {}),
        ...(noFallbackRoutes.length > 0 ? { noFallbackRoutes: [...noFallbackRoutes] } : {}),
      };
      // The rejection carries no body; this discards it best-effort.
      response.body?.cancel().catch(() => {});
      const resumed = await resumePastNoFallback(rejected);
      if (resumed && "result" in resumed) return resumed.result;
      if (resumed) {
        // Next.js's retried request reaches the final route's prefetch guard.
        // A rewrite to no route leaves a route miss (`match: null`).
        const resumedPrefetchSkip = await buildMiddlewarePrefetchSkipResult(resumed.match);
        if (resumedPrefetchSkip) return resumedPrefetchSkip;
        renderPageMatch = resumed.match;
        resumedPastNoFallback = true;
      }
      stagedHeaders = stageRenderHeaders(renderPageMatch);
      response = await renderPage(
        request,
        resolvedUrl,
        resumed
          ? {
              ...(isDataReq ? { isDataReq: true } : {}),
              noFallbackRoutes: [...noFallbackRoutes],
              ...(reportsNoFallback(resumed.match) ? { reportNoFallback: true } : {}),
            }
          : // Nothing else answers: the rejecting page renders its own 404.
            { ...rejectingRenderOptions, noFallbackRejected: rejected },
        stagedHeaders,
      );
      if (!resumed) {
        rejectedWithoutResume = true;
        break;
      }
    }

    // Only an unmatched resolved asset path gets the static-file response.
    // Middleware, API responses, and rewrites to missing pages retain their 404s.
    if (!renderPageMatch && response.status === 404 && isMissingBuildAsset()) {
      return {
        type: "response",
        response: finalizeMissingStaticAssetResponse(
          mergeHeaders(response, middlewareHeaders, middlewareStatus),
          true,
        ),
      };
    }

    // Deferred 404 re-render
    if (response.status === 404 && shouldDeferErrorPageOnMiss && !matchedFallbackRewrite) {
      response = await renderPage(request, resolvedUrl, undefined, stagedHeaders);
    }

    // The page handler marks every render Next.js's base-server.ts `is404Page`
    // check applies to: a top-level /404 render that isn't a page data request
    // (the handler decides that from the loaded page module), and the 404 a
    // getStaticProps or getServerSideProps `notFound` answers with (Next.js's
    // render404()). A response-stage cache may have stored that render from a
    // document request, so the check runs again here, past the cache.
    const notFoundRender = takePagesNotFoundRenderMarker(response);
    response = notFoundRender.response;
    // Development: a page that fails to compile answers with 500, which
    // Next.js sets after middleware's status (base-server.ts).
    const devCompileError = takePagesDevCompileErrorMarker(response);
    response = devCompileError.response;
    // The page handler answers a subresource that reaches Next.js's 404 case,
    // or the `is404Page` check, with the plain-text 404. Next.js sets that
    // status and content type after middleware's, so keep middleware's other
    // headers only. Next.js makes the `is404Page` check before the page runs
    // and before it answers a conditional request, so a marked render becomes
    // the plain-text 404 whatever a response-stage cache stored for it (the
    // cache's 304, or a stored redirect, without its target).
    const secFetchDest = request.headers.get("sec-fetch-dest");
    if (
      (notFoundRender.notFoundRender !== null &&
        isPages404SubresourceRequest(request.method, secFetchDest, isRscRequest, false)) ||
      ((!renderPageMatch || rejectedWithoutResume) &&
        response.status === 404 &&
        isNonHtmlSubresourceRequest(request.method, secFetchDest))
    ) {
      const merged = mergeHeaders(
        withoutStoredPagesRenderHeaders(response, notFoundRender.notFoundRender),
        middlewareHeaders,
      );
      merged.body?.cancel().catch(() => {});
      return {
        type: "response",
        response: pagesSubresourceNotFoundResponse(merged.headers, request.method),
        cacheControlFinal: true,
      };
    }

    // Next.js answers a getStaticProps or getServerSideProps `notFound` with
    // 404 after middleware's status (resolve-routes.ts, then pages-handler.ts
    // `res.statusCode = 404`), so a marked notFound render keeps its own.
    const responseMiddlewareStatus =
      devCompileError.compileError ||
      (notFoundRender.notFoundRender !== null &&
        renderPageMatch !== null &&
        renderPageMatch.route.pattern !== "/404")
        ? undefined
        : middlewareStatus;

    const matchedPathHeaders = { ...middlewareHeaders };
    if (
      (isDataReq || isDataRequest) &&
      deps.hasMiddleware &&
      !renderPageMatch &&
      response.status === 404 &&
      (middlewareStatus === undefined || middlewareStatus === 200 || middlewareStatus === 404)
    ) {
      const headers = new Headers(response.headers);
      headers.set("content-type", "application/json");
      headers.set("x-nextjs-matched-path", matchResolvedPathname(pathname));
      const notFoundResponse = new Response("{}", { status: 404, headers });
      const softMiss = mergeHeaders(notFoundResponse, matchedPathHeaders, undefined);
      // Next.js's router-server.ts sets its never-cache 404 policy and answers
      // this soft miss before any page renders, so in development it doesn't
      // get the `no-store` the page handler gave the speculative 404.
      if (deps.isDev) {
        applyCdnResponseHeaders(softMiss.headers, { cacheControl: NEVER_CACHE_CONTROL });
      }
      return {
        type: "response",
        response: softMiss,
        defaultContentType: "application/json",
      };
    }
    // Staged before the render too; this covers the responses that don't
    // start from the staged headers (a notFound, a failed render, a page
    // without getServerSideProps). One getServerSideProps replaced wins.
    const matchedPath = matchedPathForRender(renderPageMatch);
    if (matchedPath !== null) matchedPathHeaders["x-nextjs-matched-path"] = matchedPath;
    if (typeof process !== "undefined" && process.env?.VINEXT_PRERENDER === "1") {
      // A build request can satisfy a request-conditional rewrite that real
      // visitors may not. Only an unrewritten page render may become a snapshot;
      // earlier filesystem, API, and proxy returns never carry this confirmation.
      // A page reached past a `fallback: false` page that rejected the path is
      // left to runtime like a rewrite, including its getStaticProps redirect
      // or `notFound`; any other status still surfaces to the build.
      // The public status, as `mergeHeaders` sets it.
      const status = response.status === 304 ? 304 : (responseMiddlewareStatus ?? response.status);
      const resumedResultForRuntime =
        resumedPastNoFallback && ((status >= 200 && status < 400) || status === 404);
      matchedPathHeaders[VINEXT_PRERENDER_REWRITTEN_HEADER] =
        resolvedUrl === originalResolvedUrl && !resumedResultForRuntime ? "0" : "1";
    }
    // A page data response with a bodyless status (getServerSideProps set it)
    // keeps its JSON Content-Type, as in Next.js. Judge it from the response,
    // not the route match, which is optional: `/500` answers a data URL with
    // its HTML document, whose ETag 304 carries none.
    const merged = mergeHeaders(response, matchedPathHeaders, responseMiddlewareStatus, {
      keepOwnBodylessContentType: (isDataReq || isDataRequest) && isNextDataJsonResponse(response),
    });
    // Preserve the streaming marker so the adapter can decide stream-vs-buffer.
    // mergeHeaders may create a new Response object (losing non-standard properties),
    // so we copy the marker from the original render response to the merged one.
    if (merged !== response) {
      (merged as { __vinextStreamedHtmlResponse?: boolean }).__vinextStreamedHtmlResponse = (
        response as { __vinextStreamedHtmlResponse?: boolean }
      ).__vinextStreamedHtmlResponse;
    }
    // Page renders default a missing content-type to text/html.
    return { type: "response", response: merged, defaultContentType: "text/html; charset=utf-8" };
  }
  // dev: apply fallback rewrites eagerly (no renderPage to 404-gate on).
  // If matchPageRoute says there's no match, try fallback rewrites before
  // emitting the render intent — the SSR handler writes to res directly so
  // we cannot inspect its status code after the fact.
  // Reuse the Step 12 match unless afterFiles changed the pathname.
  let devPageMatch = isOutsideBasePathUnclaimed()
    ? null
    : resolvedPathnameChanged
      ? deps.matchPageRoute
        ? deps.matchPageRoute(resolvedPathname, request)
        : null
      : pageMatch;
  if (!devPageMatch && configRewrites.fallback?.length) {
    const outcome = await applyRewriteRules(fallbackCursor);
    if (outcome && "result" in outcome) return outcome.result;
    if (outcome) devPageMatch = outcome.match;
  }
  const prefetchSkipResult = await buildMiddlewarePrefetchSkipResult(devPageMatch);
  if (prefetchSkipResult) return prefetchSkipResult;
  if (isOutsideBasePathUnclaimed()) return await outOfBasePathNotFound();
  refreshDataRewriteHeader();
  if (devPageMatch) setFrameworkRequestRoute(matchedPathnameForRoute(devPageMatch.route.pattern));

  const devRenderIntent = (): PagesPipelineResult => ({
    type: "render",
    resolvedUrl,
    renderOptions: withRscClassification(
      noFallbackRoutes.length > 0
        ? { ...(isDataReq ? { isDataReq: true } : {}), noFallbackRoutes: [...noFallbackRoutes] }
        : isDataReq
          ? { isDataReq: true }
          : undefined,
    ),
    // A resumed intent's headers replace the flushed ones, so keep each set.
    stagedHeaders: { ...middlewareHeaders },
    requestHeaders: request.headers,
    middlewareStatus,
    isDataReq,
    resumeAfterNoFallback: async (pattern) => {
      const resumed = await resumePastNoFallback(pattern);
      if (!resumed) return null;
      if ("result" in resumed) return resumed.result;
      return (await buildMiddlewarePrefetchSkipResult(resumed.match)) ?? devRenderIntent();
    },
  });
  return devRenderIntent();
}
