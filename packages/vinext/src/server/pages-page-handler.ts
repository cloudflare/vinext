/**
 * Pages Router render orchestrator.
 *
 * Extracted from `entries/pages-server-entry.ts` so the request lifecycle
 * lives in a typed, unit-testable module rather than inside a codegen template
 * string — mirroring how `server/app-rsc-handler.ts` contains the App Router
 * handler while `entries/app-rsc-entry.ts` stays thin wiring.
 *
 * `createPagesPageHandler` returns the async render function (`renderPage`)
 * that the entry delegates to. All `next/*`-derived values are passed in as
 * closures so this module stays importable in the test environment (the root
 * vite.config.ts only aliases `vinext/shims/*`, not `next/*`).
 */

import type { ComponentType, ReactNode } from "react";
import { getCdnCacheAdapter } from "vinext/shims/cdn-cache";
import { mergeRouteParamsIntoQuery, parseQueryString as parseQuery } from "../utils/query.js";
import { patternToNextFormat } from "../routing/route-validation.js";
import { normalizePathnameForRouteMatch } from "../routing/utils.js";
import { matchRouteWithTrieRawPathnameExcluding } from "../routing/route-matching.js";
import { extractLocaleFromUrl, markLocaleRedirect, resolvePagesI18nRequest } from "./pages-i18n.js";
import { createPagesReqRes } from "./pages-node-compat.js";
import {
  appendPagesPreviewClearCookies,
  getPagesPreviewState,
  PAGES_PREVIEW_CACHE_CONTROL,
  type PagesPreviewState,
} from "./pages-preview.js";
import {
  markPagesPrerenderRenderError,
  mergePagesNotFoundSourceHeaders,
  resolvePagesPageData,
  resolvePagesStatusPageRenderPath,
  setPagesResponseHeader,
} from "./pages-page-data.js";
import type { PagesPageModule } from "./pages-page-data.js";
import {
  assertPagesStaticPathsUsage,
  PagesStaticPathsUsageError,
  pagesStaticPathsUsageFailsBuild,
} from "./pages-static-paths-usage.js";
import { resolvePagesPageMethodResponse } from "./pages-page-method.js";
import { pagesNoFallbackHeaderValue, withoutPagesNoFallbackHeader } from "./pages-no-fallback.js";
import { isPagesDevOwnFaviconRequest } from "./pages-dev-favicon.js";
import {
  markPagesDevCompileError,
  settlePagesDevCompileErrorMarker,
} from "./pages-dev-compile-error.js";
import { pagesDevCacheControl } from "./pages-dev-cache-control.js";
import {
  applyPagesPrerenderRevalidateHeader,
  renderPagesPageResponse,
} from "./pages-page-response.js";
import { tracePagesDocumentStream, traceFindPageComponents } from "./pages-execution-tracing.js";
import { buildPagesReadinessNextData } from "./pages-readiness.js";
import type { PagesI18nRenderContext } from "./pages-page-response.js";
import type { RenderPageEnhancers } from "./pages-document-initial-props.js";
import {
  BROWSER_REVALIDATE_CACHE_CONTROL,
  NEVER_CACHE_CONTROL,
  STATIC_CACHE_CONTROL,
  applyCdnResponseHeaders,
  hasExplicitNonCacheableResponsePolicy,
  hasCdnResponsePolicy,
  isCdnResponsePolicyHeader,
  shouldUseNextDeployCacheControl,
} from "./cache-control.js";
import {
  buildNextDataPropsJsonResponse,
  buildNextDataNotFoundResponse,
  normalizePagesDataRequest,
  parseNextDataPathname,
} from "./pages-data-route.js";
import { buildDefaultPagesNotFoundResponse } from "./pages-default-404.js";
import {
  createPagesNotFoundRenderToken,
  markPagesNotFoundRender,
  pagesNotFoundRenderMarker,
  settlePagesNotFoundRenderMarker,
} from "./pages-not-found-render.js";
import {
  isNonHtmlSubresourceRequest,
  isPages404SubresourceRequest,
  notFoundStaticAssetResponse,
  pagesDevGlobalCssImportErrorResponse,
} from "./http-error-responses.js";
import { isPrerenderNotFoundPathname, isPrerenderNotFoundRequest } from "./prerender-not-found.js";
import { readTrustedPrerenderRouteParams } from "./prerender-route-params.js";
import {
  isrGet,
  isrSet,
  pagesI18nCacheVariant,
  pagesIsrCacheKey,
  coalesceOnDemandResponse,
  triggerBackgroundRegeneration,
  PRERENDER_REVALIDATE_HEADER,
  PRERENDER_REVALIDATE_ONLY_GENERATED_HEADER,
  isOnDemandRevalidateRequest,
} from "./isr-cache.js";
import { getScriptNonceFromHeaderSources } from "./csp.js";
import { reportRequestError } from "./instrumentation.js";
import { setFrameworkRequestRoute } from "./request-tracing.js";
import {
  closeAfterResponse,
  closeAfterResponseWithBody,
  createRequestContext,
  preserveFullyBufferedBodyMetadata,
  runWithRequestContext,
} from "vinext/shims/unified-request-context";
import { getRequestExecutionContext } from "vinext/shims/request-context";
import { ensureFetchPatch, setCurrentFetchDraftMode } from "vinext/shims/fetch-cache";
import {
  beginRouteCacheability,
  isRouteCacheabilityIdentityProbe,
  isRouteCacheabilityProbe,
  recordRouteCacheability,
  markRouteCacheabilityExplicitResponsePolicy,
  markRouteCacheabilityFinalResponseUncacheable,
} from "vinext/shims/cacheability-classification";
import { collectAssetTags, resolveClientModuleUrl } from "./pages-asset-tags.js";
import {
  NEXTJS_CACHE_HEADER,
  NEXTJS_DEPLOYMENT_ID_HEADER,
  VINEXT_CACHE_HEADER,
  VINEXT_PAGES_NO_FALLBACK_HEADER,
  VINEXT_PAGES_NOT_FOUND_RENDER_HEADER,
  VINEXT_PRERENDER_PAGES_DATA_METHODS_ERROR,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
  VINEXT_REVALIDATED_CACHE_TAG_HEADER,
} from "./headers.js";
import { buildMissIsrCacheControl, ISR_NEVER_CACHE_CONTROL } from "./isr-decision.js";
import { pagesPathCacheTag } from "./pages-cache-tag.js";
import { setCacheStateHeaders } from "./cache-headers.js";
import {
  hasPagesGetInitialProps,
  type PagesGetInitialPropsRouter,
} from "./pages-get-initial-props.js";
import { logPrerenderPageError } from "./prerender-error-log.js";
import { logRequestError } from "./request-error-log.js";
import type { FontOwners } from "vinext/shims/font-utils";
import {
  createPagesStyleRegistry,
  isEdgeRuntimePage,
  type StyledJsxCollectorContext,
} from "./pages-styled-jsx.js";

export async function renderTracedPagesPageResponse(
  options: Parameters<typeof renderPagesPageResponse>[0],
): Promise<Response> {
  let bodyStream: ReadableStream<Uint8Array> | undefined;
  try {
    return await renderPagesPageResponse({
      ...options,
      traceDocument: async (callback) => {
        const result = await tracePagesDocumentStream(options.routePattern, callback);
        bodyStream = result.bodyStream;
        return result;
      },
    });
  } catch (error) {
    if (bodyStream && !bodyStream.locked) await bodyStream.cancel(error).catch(() => {});
    throw error;
  }
}

type PagesStreamedHtmlResponse = Response & {
  __vinextStreamedHtmlResponse?: boolean;
};

function withoutTrailingSlash(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
}

/** Whether `url`, the URL a page renders, has the request's own pathname. */
function rendersRequestedPathname(request: Request, url: string): boolean {
  const queryIndex = url.indexOf("?");
  return (
    withoutTrailingSlash(queryIndex === -1 ? url : url.slice(0, queryIndex)) ===
    withoutTrailingSlash(new URL(request.url).pathname)
  );
}

function preservePagesBodyMetadata(source: Response, target: Response): Response {
  const result = preserveFullyBufferedBodyMetadata(source, target) as PagesStreamedHtmlResponse;
  if ((source as PagesStreamedHtmlResponse).__vinextStreamedHtmlResponse === true) {
    result.__vinextStreamedHtmlResponse = true;
  }
  return result;
}

export function finalizePagesPreviewResponse(
  response: Response,
  preview: PagesPreviewState,
): Response {
  if (preview.data === false && !preview.shouldClear) return response;
  const headers = new Headers(response.headers);
  // Next.js expires stale preview cookies but only applies this policy while
  // draft mode remains active. Keep the cleanup response private as a stricter
  // edge-cache safeguard: otherwise a shared cache can replay Set-Cookie and
  // the ordinary ISR body selected after the invalid cookie was rejected.
  if (preview.data !== false || preview.shouldClear) {
    applyCdnResponseHeaders(headers, { cacheControl: PAGES_PREVIEW_CACHE_CONTROL });
  }
  if (preview.shouldClear) appendPagesPreviewClearCookies(headers);
  return preservePagesBodyMetadata(
    response,
    new Response(response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    }),
  );
}

/**
 * Give a response the page handler rendered its development Cache-Control
 * ({@link pagesDevCacheControl}), as Next.js's pages-handler.ts sets it once
 * the page has rendered. Responses that leave before that keep their own.
 */
function applyPagesDevCacheControl(response: Response, request: Request): Response {
  const cacheControl = pagesDevCacheControl(response, request);
  if (cacheControl !== null) applyCdnResponseHeaders(response.headers, { cacheControl });
  return response;
}

function withPagesCacheState(
  response: Response,
  state: "MISS" | "HIT" | "STALE" | "REVALIDATED",
  revalidatedPathname?: string,
): Response {
  const headers = new Headers(response.headers);
  if (state === "REVALIDATED") {
    headers.set(NEXTJS_CACHE_HEADER, state);
    headers.delete(VINEXT_CACHE_HEADER);
    if (revalidatedPathname !== undefined) {
      headers.set(
        VINEXT_REVALIDATED_CACHE_TAG_HEADER,
        encodeURIComponent(pagesPathCacheTag(revalidatedPathname)),
      );
    }
  } else {
    setCacheStateHeaders(headers, state);
  }
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function stripPagesNotFoundFramingHeaders(response: Response): Response {
  if (!response.headers.has("Content-Length") && !response.headers.has("Transfer-Encoding")) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.delete("Content-Length");
  headers.delete("Transfer-Encoding");
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

type PagesNotFoundResHeaders = Record<string, string | number | boolean | string[]>;

/**
 * `notFoundResHeaders` is the getServerSideProps res as it stands after the
 * 404 render: the middleware and next.config headers, the handler's writes,
 * then any write from the 404 render's own user code.
 */
function applyPagesErrorCachePolicy(
  response: Response,
  revalidateSeconds: number | false | undefined,
  expireSeconds: number | undefined,
  cacheTagPathname: string,
  notFoundResHeaders: PagesNotFoundResHeaders | undefined,
): Response {
  const headers = new Headers(response.headers);
  recordRouteCacheability(
    revalidateSeconds === undefined
      ? { cacheable: false }
      : {
          cacheable: revalidateSeconds !== 0,
          cacheControl: buildMissIsrCacheControl(revalidateSeconds, expireSeconds),
        },
  );
  if (hasExplicitNonCacheableResponsePolicy(headers)) return response;
  // The source route's notFound lifetime controls the outgoing response, not
  // the inner error page's lifetime. Preview and nonce-bearing responses are
  // excluded by the caller, and explicit no-store responses stay untouched.
  if (revalidateSeconds === undefined && notFoundResHeaders?.["cache-control"]) {
    // Next.js pages-handler.ts only applies the getServerSideProps
    // `revalidate: 0` default when `!res.getHeader('Cache-Control')` (the raw
    // value, so `[]` counts as set), then renders the 404 on that same res and
    // keeps a value already there. So the res policy is the one the visitor
    // gets, not the inner 404 page's.
    const policyHeaderNames = Array.from(headers.keys()).filter(isCdnResponsePolicyHeader);
    for (const name of policyHeaderNames) headers.delete(name);
    for (const [name, value] of Object.entries(notFoundResHeaders)) {
      if (isCdnResponsePolicyHeader(name)) setPagesResponseHeader(headers, name, value);
    }
  } else if (revalidateSeconds === undefined) {
    // Reapply the source policy through the adapter so this replacement does
    // not need to inspect adapter-owned header names.
    applyCdnResponseHeaders(headers, { cacheControl: ISR_NEVER_CACHE_CONTROL });
  } else {
    applyCdnResponseHeaders(headers, {
      cacheControl: buildMissIsrCacheControl(revalidateSeconds, expireSeconds),
      tags: [pagesPathCacheTag(cacheTagPathname)],
    });
  }
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type PageRoute = {
  pattern: string;
  patternParts: string[];
  isDynamic: boolean;
  params: string[];
  module: PagesPageModule;
  filePath: string;
};

type PageRouteMatch = {
  route: PageRoute;
  params: Record<string, string | string[]>;
};

type I18nConfig = {
  locales: string[];
  defaultLocale: string;
  localeDetection?: boolean;
  domains?: Array<{
    domain: string;
    defaultLocale: string;
    locales?: string[];
    http?: true;
  }>;
} | null;

type VinextConfigSubset = {
  basePath: string;
  assetPrefix: string;
  trailingSlash: boolean;
  expireTime?: number;
  htmlLimitedBots?: string;
  clientTraceMetadata?: readonly string[];
  disableOptimizedLoading: boolean;
  crossOrigin?: string;
};

/**
 * The development shape of a render error in `__NEXT_DATA__.err`, as the Node
 * dev handler writes it (server/dev-server.ts).
 *
 * Ported from Next.js: `errorToJSON` in `packages/next/src/server/render.tsx`.
 */
function serializeDevPagesError(err: Error): Record<string, unknown> {
  return {
    name: err.name,
    source: "server",
    message: err.message,
    stack: err.stack,
    digest: (err as Error & { digest?: unknown }).digest,
  };
}

function renderErrorResponse(body: string): Response {
  const headers = new Headers();
  markPagesPrerenderRenderError(headers);
  return new Response(body, { headers, status: 500 });
}

/**
 * Marks the error page rendered for a page whose data methods `next build`
 * rejects, so the prerender fails the build for it.
 */
function markPagesPrerenderDataMethodsError(response: Response): Response {
  if (typeof process === "undefined" || !process.env || process.env.VINEXT_PRERENDER !== "1") {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set(VINEXT_PRERENDER_RENDER_ERROR_HEADER, VINEXT_PRERENDER_PAGES_DATA_METHODS_ERROR);
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

export function shouldEmitPagesClientTraceMetadata(
  pageModule: PagesPageModule,
  appComponent: unknown,
): boolean {
  if (typeof pageModule.getServerSideProps === "function") return true;
  if (typeof pageModule.getStaticProps === "function") return false;
  return hasPagesGetInitialProps(pageModule.default) || hasPagesGetInitialProps(appComponent);
}

/**
 * Options accepted by `createPagesPageHandler`.
 *
 * All `next/*`-derived functions are passed as closures from the generated
 * entry so this module avoids `next/*` imports and stays unit-testable.
 */
export type CreatePagesPageHandlerOptions = {
  /** Full page route table (built by the generated entry). */
  pageRoutes: PageRoute[];
  /**
   * Development server: page responses carry the development Cache-Control,
   * as Next.js's pages-handler.ts sends it for `routeModule.isDev`.
   */
  isDev?: boolean;
  /** The `_error` route when present; null otherwise. */
  errorPageRoute: PageRoute | null;
  /** Route matcher — same function the entry uses for `matchRoute`. */
  matchRoute: (url: string, routes: PageRoute[]) => PageRouteMatch | null;
  /** i18n config from next.config.js, or null when i18n is not configured. */
  i18nConfig: I18nConfig;
  /** Subset of embedded vinextConfig used by the render pipeline. */
  vinextConfig: VinextConfigSubset;
  /** Build ID embedded at build time (or null in dev). */
  buildId: string | null;
  /** Whether the app has user-defined middleware. */
  hasMiddleware: boolean;
  /** Absolute file path of `pages/_app` (or null). Used for manifest lookup. */
  appAssetPath: string | null;
  /** Whether next.config rewrites are configured (gates Pages router readiness). */
  hasRewrites: boolean;

  // ── next/*-derived closures ──────────────────────────────────────────────

  /** `setSSRContext` from `next/router`. */
  setSSRContext: ((ctx: Record<string, unknown> | null) => void) | null;
  /**
   * `getPagesNavigationIsReadyFromSerializedState` from `next/router`. Decides
   * the initial `router.isReady` value for the Pages Router navigation
   * compat hooks (mirrors Next.js's Pages adapter readiness gate).
   */
  getPagesNavigationIsReadyFromSerializedState:
    | ((
        routePattern: string | undefined,
        searchString: string,
        nextData?: Record<string, unknown>,
      ) => boolean)
    | null;
  /** `setI18nContext` from `vinext/i18n-context`. */
  setI18nContext: ((ctx: Record<string, unknown>) => void) | null;
  /** `wrapWithRouterContext` from `next/router`. */
  wrapWithRouterContext: ((element: ReactNode) => ReactNode) | null;
  /** Request-scoped `next/router` server instance. */
  router?: PagesGetInitialPropsRouter;
  /** `resetSSRHead` from `next/head`. */
  resetSSRHead: (() => void) | undefined;
  /** `getSSRHeadHTML` from `next/head`. */
  getSSRHeadHTML: (() => string) | undefined;
  /** `setDocumentInitialHead` from `next/head`. */
  setDocumentInitialHead: ((head: ReactNode[]) => void) | undefined;
  /** `flushPreloads` from `next/dynamic`. */
  flushPreloads: (() => Promise<void> | void) | undefined;
  /**
   * The modules whose fonts the document of the page at `routePattern`
   * carries: its own and `_app`'s. null carries every font.
   */
  getFontOwners?: (routePattern: string) => FontOwners | Promise<FontOwners>;
  /**
   * Dev only: the css-global error of the client graph of `_app` and the page
   * at `filePath` (null for the built-in error page), or null. `next dev`
   * fails the page's compilation on it, before any of the page's code runs.
   */
  getDevGlobalCssImportError?: ((filePath: string | null) => Promise<string | null>) | null;
  /** `getSSRFontLinks` from `next/font/google`, scoped to `owners`. */
  getFontLinks: (owners?: FontOwners) => string[];
  /** Combined styles from `next/font/google` + `next/font/local`, scoped to `owners`. */
  getFontStyles: (owners?: FontOwners) => string[];
  /** Combined font preloads, scoped to `owners`. */
  getFontPreloads: (owners?: FontOwners) => Array<{ href: string; type: string }>;
  /** `renderToReadableStream` from `react-dom/server`. */
  renderToReadableStream: (element: ReactNode) => Promise<ReadableStream<Uint8Array>>;
  /** `safeJsonStringify` from `vinext/html`. */
  safeJsonStringify: (value: unknown) => string;
  /** `sanitizeDestination` from the config-matchers module. */
  sanitizeDestination: (dest: string) => string;
  /** Build the React page element for a given set of page props. */
  createPageElement: (
    PageComponent: ComponentType,
    AppComponent: ComponentType | null,
    props: Record<string, unknown>,
  ) => ReactNode;
  /** Build the element with optional App/Component enhancers (for _document). */
  enhancePageElement: (
    PageComponent: ComponentType,
    AppComponent: ComponentType | null,
    props: Record<string, unknown>,
    opts: RenderPageEnhancers,
  ) => ReactNode;
  /** The `_app` page component (or null). */
  AppComponent: ComponentType | null;
  /** The `_document` page component (or null). */
  DocumentComponent: ComponentType | null;
  /** `StyledJsxCollectorContext` from `vinext/shims/styled-jsx-registry`. */
  styledJsx?: StyledJsxCollectorContext | null;
};

// Internal render options (mirrors the options shape passed to `renderPage`).
type RenderPageOptions = {
  isDataReq?: boolean;
  statusCode?: number;
  asPath?: string;
  originalUrl?: string;
  renderErrorPageOnMiss?: boolean;
  __isInternalErrorRender?: boolean;
  /**
   * Whether the page whose error an internal error render shows runs on the
   * edge runtime. Next.js renders that error page from the failing page's
   * edge entry (`build/templates/edge-ssr.ts`), so it keeps the edge runtime.
   */
  __isEdgeRuntime?: boolean;
  __forcedRoute?: PageRoute;
  /** Dev: render without the css-global check (see devFaviconNotFound). */
  __skipDevGlobalCssImportCheck?: boolean;
  /**
   * Dev: serialize `err` into `__NEXT_DATA__`, as `next dev` does for the
   * error page it renders (render.tsx `serializeError`).
   */
  __serializeDevError?: boolean;
  /**
   * Treat `isDataReq` as a data request only when the page has getStaticProps
   * or getServerSideProps, as Next.js's `isNextDataRequest` does for the
   * error page it renders (base-server.ts, pages-handler.ts).
   */
  __dataRequestNeedsDataMethods?: boolean;
  /** Source-page cache lifetime forwarded while rendering a notFound error page. */
  __notFoundRevalidateSeconds?: number | false;
  /** Source-page expire ceiling forwarded for the outgoing notFound response. */
  __notFoundExpireSeconds?: number;
  /** Source-page identity used for the outgoing notFound cache tag. */
  __notFoundCachePathname?: string;
  /** Source gSSP headers that seed the recursively rendered notFound page. */
  __notFoundSourceHeaders?: Record<string, string | number | boolean | string[]>;
  /** Internal recursion guard while a top-level on-demand request owns the batch. */
  __skipOnDemandCoalesce?: boolean;
  /** Patterns of `fallback: false` routes that rejected this path; matching skips them. */
  noFallbackRoutes?: readonly string[];
  /** Mark a `fallback: false` rejection so the request pipeline can resume routing. */
  reportNoFallback?: boolean;
  /** Pattern of a `fallback: false` route already known to reject this path. */
  noFallbackRejected?: string;
  /** The request's RSC classification before middleware, when its override removed `RSC`. */
  isRscRequest?: boolean;
  /** Dev: a rewrite resolved this /favicon.ico render (see devFaviconNotFound). */
  resolvedByRewrite?: boolean;
  err?: unknown;
};

// ---------------------------------------------------------------------------
// Helper: build i18n render context for resolvePagesPageData / renderPagesPageResponse
// ---------------------------------------------------------------------------

function buildI18nRenderContext(
  i18nConfig: I18nConfig,
  locale: string | undefined,
  currentDefaultLocale: string | undefined,
  domainLocales: I18nConfig extends null ? never : NonNullable<I18nConfig>["domains"],
): PagesI18nRenderContext {
  return {
    locale,
    locales: i18nConfig ? i18nConfig.locales : undefined,
    defaultLocale: currentDefaultLocale,
    domainLocales,
  };
}

// ---------------------------------------------------------------------------
// createPagesPageHandler
// ---------------------------------------------------------------------------

/**
 * Create the Pages Router render function (`_renderPage`).
 *
 * The returned function is self-recursive for 404/500 fallback renders and
 * accepts the same options shape the generated entry always passed inline.
 */
const PAGES_STATUS_PAGE_PATTERNS: ReadonlySet<string> = new Set(["/404", "/500", "/_error"]);

export function createPagesPageHandler(
  opts: CreatePagesPageHandlerOptions,
): (
  request: Request,
  url: string,
  manifest: Record<string, string[]> | null | undefined,
  middlewareHeaders: Headers | null | undefined,
  options: RenderPageOptions | null | undefined,
  initialResponseHeaders?: Headers,
) => Promise<Response> {
  const {
    pageRoutes,
    isDev = false,
    errorPageRoute,
    matchRoute,
    i18nConfig,
    vinextConfig,
    buildId,
    hasMiddleware,
    appAssetPath,
    hasRewrites,
    setSSRContext,
    getPagesNavigationIsReadyFromSerializedState,
    setI18nContext,
    wrapWithRouterContext,
    router,
    resetSSRHead,
    getSSRHeadHTML,
    setDocumentInitialHead,
    flushPreloads,
    getFontOwners,
    getDevGlobalCssImportError,
    getFontLinks,
    getFontStyles,
    getFontPreloads,
    renderToReadableStream,
    safeJsonStringify,
    sanitizeDestination,
    createPageElement,
    enhancePageElement,
    AppComponent,
    DocumentComponent,
    styledJsx,
  } = opts;

  function renderToStringAsync(element: ReactNode): Promise<string> {
    return renderToReadableStream(element).then((stream) => new Response(stream).text());
  }

  function findNotFoundRoute(): PageRoute | null {
    for (let i = 0; i < pageRoutes.length; i++) {
      if (pageRoutes[i].pattern === "/404") return pageRoutes[i];
    }
    return errorPageRoute;
  }

  function isrCacheKeyForRequest(
    i18nCacheVariant: string | null,
  ): (router: string, pathname: string) => string {
    return (_router, pathname) =>
      pagesIsrCacheKey(pathname, buildId ?? undefined, i18nCacheVariant);
  }

  // The handler's own `fallback: false` rejections (see the returned wrapper).
  const noFallbackRejections = new WeakSet<Response>();
  // Development: responses that leave Next.js's pages-handler.ts before its
  // development `no-store` and keep their own Cache-Control: one user code
  // sent on a page's `res`, a redirect result, a `notFound` data response.
  // The caller of a recursive 404 render reads it off the response it gets.
  const ownPolicyResponses = new WeakSet<Response>();
  // The value the handler marks its own /404 and `notFound` renders, and its
  // development compile errors, with (see the returned wrapper). Made on
  // first use, inside a request.
  let notFoundRenderToken: string | undefined;
  const getNotFoundRenderToken = (): string =>
    (notFoundRenderToken ??= createPagesNotFoundRenderToken());
  // Requests whose top-level render is the /404 page, which the returned
  // wrapper marks with whatever that render produced (see below).
  const pages404PageRenders = new WeakSet<Request>();

  // The recursive render function — defined inside so it can self-call for
  // fallback/error renders without leaking the `opts` closure to callers.
  async function renderPage(
    request: Request,
    url: string,
    manifest: Record<string, string[]> | null | undefined,
    middlewareHeaders: Headers | null | undefined,
    options: RenderPageOptions | null | undefined,
    initialResponseHeaders?: Headers,
  ): Promise<Response> {
    let isDataReq = !!(options && options.isDataReq);
    const requestUrl = new URL(request.url);
    // Development: a page or error page this call rendered, or the /404
    // router-server.ts renders for a miss, gets pages-handler.ts's `no-store`.
    // A response that keeps its own policy (`source`, before the handler's
    // own finishing steps) is left as it is, and stays marked for a recursive
    // 404 render's caller.
    const withDevCacheControl = (response: Response, source: Response = response): Response => {
      if (!isDev) return response;
      if (!ownPolicyResponses.has(source)) return applyPagesDevCacheControl(response, request);
      ownPolicyResponses.add(response);
      return response;
    };
    const rawOriginalUrl =
      options && typeof options.originalUrl === "string"
        ? options.originalUrl
        : requestUrl.pathname + requestUrl.search;
    const originalRequestUrl = new URL(rawOriginalUrl, requestUrl);
    const originalRequestPathAndSearch = originalRequestUrl.pathname + originalRequestUrl.search;
    let dataRequestPathname: string | null = null;
    let dataRequestSearch = "";
    // Every caller passes the request without its basePath. Stripping it again
    // would turn the page path "/docs/_next/data/..." (basePath "/docs") into a
    // data request.
    const initialDataNorm = normalizePagesDataRequest(
      request,
      buildId,
      "",
      hasMiddleware && vinextConfig.trailingSlash,
    );

    // Auto-detect /_next/data/... requests by inspecting the incoming URL.
    // When the worker pipeline forwards an unrewritten data URL as the `url`
    // arg, normalize it to the page path here.
    if (!isDataReq) {
      if (initialDataNorm.notFoundResponse) {
        return withDevCacheControl(initialDataNorm.notFoundResponse);
      }
      if (initialDataNorm.isDataReq) {
        isDataReq = true;
        dataRequestPathname = initialDataNorm.normalizedPathname;
        dataRequestSearch = initialDataNorm.search;
        if (url && url.startsWith("/_next/data/")) {
          const qs = url.includes("?") ? url.slice(url.indexOf("?")) : "";
          url = initialDataNorm.normalizedPathname + qs;
        }
      }
    } else if (initialDataNorm.isDataReq) {
      dataRequestPathname = initialDataNorm.normalizedPathname;
      dataRequestSearch = initialDataNorm.search;
    }

    if (isDataReq && dataRequestPathname === null && buildId) {
      const originalDataMatch = parseNextDataPathname(originalRequestUrl.pathname, buildId);
      if (originalDataMatch) {
        dataRequestPathname = originalDataMatch.pagePathname;
        dataRequestSearch = originalRequestUrl.search;
      }
    }

    const statusCode =
      options && typeof options.statusCode === "number" ? options.statusCode : undefined;
    const defaultAsPath =
      isDataReq && dataRequestPathname
        ? dataRequestPathname + dataRequestSearch
        : originalRequestPathAndSearch;
    const asPath = options && typeof options.asPath === "string" ? options.asPath : defaultAsPath;
    const renderErrorPageOnMiss = !(options && options.renderErrorPageOnMiss === false);
    // Guard against infinite recursion when the user's custom 500/error page
    // itself throws during render. When this flag is set, the catch block
    // returns a plain "Internal Server Error" text response instead of trying
    // to render an error page again. Fixes #1458.
    const isInternalErrorRender = !!(options && options.__isInternalErrorRender);
    const err = options && options.err;
    // Render /500 (else `_error`) for an error, as Next.js base-server.ts does
    // when SSR throws. Fixes #1458. null when there is no error page or it
    // failed to render. `skipStatusPage` renders `_error` without looking for
    // /500, as `next dev` does for a 500 (base-server.ts skips ensuring /500
    // in development, where the dev overlay is used instead).
    const renderServerErrorPage = async (
      e: unknown,
      isEdgeRuntime?: boolean,
      serializeDevError?: boolean,
      skipStatusPage?: boolean,
      dataRequestNeedsDataMethods?: boolean,
    ): Promise<Response | null> => {
      let errorRoute: PageRoute | null = null;
      if (!skipStatusPage) {
        for (let i = 0; i < pageRoutes.length; i++) {
          if (pageRoutes[i].pattern === "/500") {
            errorRoute = pageRoutes[i];
            break;
          }
        }
      }
      if (!errorRoute && errorPageRoute) {
        if (!skipStatusPage) traceFindPageComponents("/500", () => undefined);
        errorRoute = errorPageRoute;
      }
      if (!errorRoute) return null;
      try {
        return await renderPage(
          request,
          url,
          manifest,
          middlewareHeaders,
          {
            statusCode: 500,
            asPath: url,
            renderErrorPageOnMiss: false,
            __isInternalErrorRender: true,
            __isEdgeRuntime: isEdgeRuntime,
            __forcedRoute: errorRoute,
            __serializeDevError: serializeDevError,
            // Next.js keeps the request's `isNextDataReq` for the error page
            // (base-server.ts `renderErrorToResponse()`); the Worker already
            // re-pointed a data request to the page pathname, so the render
            // can't detect it from the URL.
            isDataReq: dataRequestNeedsDataMethods ? isDataReq : undefined,
            __dataRequestNeedsDataMethods: dataRequestNeedsDataMethods,
            err: e instanceof Error ? e : new Error(String(e)),
          },
          initialResponseHeaders,
        );
      } catch (errorPageErr) {
        console.error("[vinext] Error page render failed:", errorPageErr);
        return null;
      }
    };

    const localeInfo = i18nConfig
      ? resolvePagesI18nRequest(
          url,
          i18nConfig,
          request.headers,
          new URL(request.url).hostname,
          vinextConfig.basePath,
          vinextConfig.trailingSlash,
        )
      : {
          locale: undefined,
          url,
          hadPrefix: false,
          domainLocale: undefined,
          redirectUrl: undefined,
        };

    const locale = localeInfo.locale;
    let routeUrl = localeInfo.url;
    const currentDefaultLocale = i18nConfig
      ? localeInfo.domainLocale
        ? localeInfo.domainLocale.defaultLocale
        : i18nConfig.defaultLocale
      : undefined;
    const domainLocales = i18nConfig ? i18nConfig.domains : undefined;
    // A domain can serve prefixed locales as well as its default locale. Keep
    // both dimensions, and leave old domain-only entries unreachable.
    const i18nCacheVariant = i18nConfig
      ? pagesI18nCacheVariant(locale, localeInfo.domainLocale?.domain)
      : null;
    const pageIsrCacheKey = isrCacheKeyForRequest(i18nCacheVariant);

    if (localeInfo.redirectUrl) {
      return markLocaleRedirect(
        new Response(null, { status: 307, headers: { Location: localeInfo.redirectUrl } }),
      );
    }

    const noFallbackRoutes = options?.noFallbackRoutes?.length
      ? new Set(options.noFallbackRoutes)
      : null;
    const matchPageRoute = (pathname: string): PageRouteMatch | null =>
      noFallbackRoutes
        ? matchRouteWithTrieRawPathnameExcluding(pathname, pageRoutes, noFallbackRoutes)
        : matchRoute(pathname, pageRoutes);

    // Internal error render path: caller has pinned a specific route to render.
    // Skip route matching so we don't accidentally double-route. Fixes #1458.
    let match =
      options && options.__forcedRoute
        ? { route: options.__forcedRoute, params: {} as Record<string, string | string[]> }
        : // The prerender step's request for the 404 page is a route miss, as
          // in Next.js, even where a top-level dynamic route would match it.
          isPrerenderNotFoundRequest(request) && isPrerenderNotFoundPathname(routeUrl.split("?")[0])
          ? null
          : matchPageRoute(routeUrl);
    let isRouteMissErrorRender = false;
    let skipDevGlobalCssImportCheck = options?.__skipDevGlobalCssImportCheck === true;
    // Dev: `next dev` answers an unmatched /favicon.ico, which browsers request
    // on every page load, with an empty 404 instead of building the 404 page
    // (router-server.ts), also once a `fallback: false` page rejected it and
    // routing found nothing else. Next.js reads its final pathname, which keeps
    // the request's basePath and locale prefix, so with a basePath or i18n the
    // request's own /favicon.ico renders the checked 404 page
    // (isPagesDevOwnFaviconRequest). A rewrite that resolved to /favicon.ico
    // there, from any source, the request's own /favicon.ico included
    // (`resolvedByRewrite`), renders it as before the css-global check,
    // without that check: the resolved URL doesn't tell a rewrite to a bare
    // /favicon.ico, which Next.js answers with the empty 404, from one to a
    // prefixed one. Like the Node dev handler.
    const devFaviconNotFound = (): Response | "unchecked" | null => {
      if (!getDevGlobalCssImportError || routeUrl.split("?")[0] !== "/favicon.ico") return null;
      if (vinextConfig.basePath || i18nConfig) {
        return options?.resolvedByRewrite !== true &&
          isPagesDevOwnFaviconRequest(
            requestUrl.pathname,
            vinextConfig.basePath,
            i18nConfig?.locales,
          )
          ? null
          : "unchecked";
      }
      return new Response("", {
        status: 404,
        headers: { "Cache-Control": ISR_NEVER_CACHE_CONTROL },
      });
    };

    // Dev: without middleware, `next dev` answers a `_next/data` request no
    // page answers (no page matches, or a `fallback: false` page doesn't list
    // the path: Next.js's NoFallbackError) by rendering /404
    // (router-server.ts `invokeRender`), so the 404 page's css-global error
    // answers it. With middleware, it answers `{}` first.
    const devDataMissGlobalCssImportError = async (): Promise<Response | null> => {
      if (!getDevGlobalCssImportError || hasMiddleware) return null;
      const message = await getDevGlobalCssImportError(findNotFoundRoute()?.filePath ?? null);
      return message === null ? null : pagesDevGlobalCssImportErrorResponse(message);
    };

    let renderStatusCodeOverride = statusCode;
    let renderAsPath = asPath;

    if (!match) {
      // A subresource (an image, a font...) can't display the 404 page, so it
      // gets the plain-text 404 without rendering it, as in Next.js's
      // router-server.ts `isNonHtmlSecFetchDest()` check, which runs before
      // its `_next/data` miss response too.
      if (isNonHtmlSubresourceRequest(request.method, request.headers.get("sec-fetch-dest"))) {
        return notFoundStaticAssetResponse(undefined, request.method);
      }
      if (isDataReq) {
        const notFoundPageError = await devDataMissGlobalCssImportError();
        if (notFoundPageError) return notFoundPageError;
        return withDevCacheControl(buildNextDataNotFoundResponse());
      }
      if (!renderErrorPageOnMiss) {
        return withDevCacheControl(buildDefaultPagesNotFoundResponse());
      }
      const notFoundRoute = findNotFoundRoute();
      if (notFoundRoute) {
        const faviconNotFound = devFaviconNotFound();
        if (faviconNotFound instanceof Response) return faviconNotFound;
        if (faviconNotFound === "unchecked") skipDevGlobalCssImportCheck = true;
        match = { route: notFoundRoute, params: {} };
        isRouteMissErrorRender = true;
        renderStatusCodeOverride = 404;
        renderAsPath = routeUrl;
      } else {
        return withDevCacheControl(buildDefaultPagesNotFoundResponse());
      }
    }

    // Pages routes match the raw pathname, as in Next.js, so `/q/%6Eew` reaches
    // `/q/[slug]`, but the ISR key decodes it to `/q/new`, which a literal
    // request routes to the static `/q/new`. Outside draft mode, Next.js
    // answers a `getStaticProps` page from the entry cached under that key:
    // when `/q/new` is a `getStaticProps` page too, its prerender. Render that
    // page for its literal pathname. Any other divergent render stays out of
    // the shared caches so it never answers for, or replaces, that entry.
    const routePathname = routeUrl.split("?")[0];
    const cachePathname = normalizePathnameForRouteMatch(routePathname);
    let cacheIdentityDiverges = false;
    if (
      !isRouteMissErrorRender &&
      options?.__forcedRoute === undefined &&
      cachePathname !== routePathname
    ) {
      const cachePathRoute = matchPageRoute(cachePathname)?.route;
      if (cachePathRoute !== match.route) {
        const cachePathModule = cachePathRoute?.module;
        if (
          match.route.isDynamic &&
          typeof match.route.module.getStaticProps === "function" &&
          cachePathRoute &&
          !cachePathRoute.isDynamic &&
          typeof cachePathModule?.getStaticProps === "function" &&
          typeof cachePathModule.getServerSideProps !== "function" &&
          getPagesPreviewState(request.headers.get("cookie"), {
            isOnDemandRevalidate: isOnDemandRevalidateRequest(
              request.headers.get(PRERENDER_REVALIDATE_HEADER),
            ),
          }).data === false
        ) {
          match = { route: cachePathRoute, params: {} };
          routeUrl = cachePathname + routeUrl.slice(routePathname.length);
        } else {
          cacheIdentityDiverges = true;
        }
      }
    }
    // Pages ISR entries are keyed by pathname alone, but Next.js keys its
    // response cache by the route that owns it (route-cache-key.ts). A render
    // past a `fallback: false` page stays out of the ISR cache, so its entry
    // never admits the path for the page that rejected it. A status page
    // (a route miss's `/404`, or a rewrite to one) keeps its own identity.
    if (noFallbackRoutes && !PAGES_STATUS_PAGE_PATTERNS.has(match.route.pattern)) {
      cacheIdentityDiverges = true;
    }

    const { route, params } = match;
    const pageModule = traceFindPageComponents(route.pattern, () => route.module);
    const isEdgeRuntime = options?.__isEdgeRuntime ?? isEdgeRuntimePage(pageModule);
    const isStaticPropsRoute = typeof pageModule.getStaticProps === "function";
    if (
      options?.__dataRequestNeedsDataMethods &&
      !isStaticPropsRoute &&
      typeof pageModule.getServerSideProps !== "function"
    ) {
      isDataReq = false;
    }
    const pagesReadiness = buildPagesReadinessNextData({
      pageModule,
      appComponent: AppComponent as { getInitialProps?: unknown; origGetInitialProps?: unknown },
      hasRewrites,
    });
    const isCacheabilityProbe = isRouteCacheabilityProbe();
    const isTopLevelPageRoute = !isRouteMissErrorRender && options?.__forcedRoute === undefined;
    // A direct /404 request from a subresource (an image, a font...) gets the
    // plain-text 404 without rendering the page, as in Next.js base-server.ts.
    // It runs before cacheability classification and the ISR lookup, so a
    // cached /404 document never answers it. A `_next/data` request is exempt
    // only when the loaded page has getStaticProps or getServerSideProps.
    // Every other top-level /404 render is marked (the returned wrapper), so
    // the request pipeline makes the same check, past any response-stage
    // cache, on what a document request stored, and keeps the plain-text
    // 404's status over middleware's. Such a render answers 404, a
    // `_next/data` request's JSON included, as Next.js's `isNextDataRequest`
    // needs getStaticProps or getServerSideProps (base-server.ts).
    const isPages404Render =
      isTopLevelPageRoute &&
      route.pattern === "/404" &&
      !(isDataReq && (isStaticPropsRoute || typeof pageModule.getServerSideProps === "function"));
    if (isPages404Render) {
      if (
        isPages404SubresourceRequest(
          request.method,
          request.headers.get("sec-fetch-dest"),
          options?.isRscRequest ?? request.headers.get("rsc") === "1",
          false,
        )
      ) {
        return markPagesNotFoundRender(
          notFoundStaticAssetResponse(undefined, request.method),
          getNotFoundRenderToken(),
          "plain-text",
        );
      }
      pages404PageRenders.add(request);
    }
    // Dev: `next dev` fails the page's compilation on a css-global error
    // before any of its code runs, so neither its data methods nor the ISR
    // cache answer it. A page or an error page that fails renders `_error`
    // with the error, never a custom /500, which `next dev` doesn't use
    // (base-server.ts skips ensuring /500 in development). A data request gets
    // that document too. Next.js's `isNextDataRequest` holds for `_error` only
    // when it has getStaticProps or getServerSideProps, and then only for
    // their `redirect` and `notFound` answers (base-server.ts
    // `renderErrorToResponse()`, pages-handler.ts). `_error` that fails too
    // gets the error as text.
    if (getDevGlobalCssImportError && !skipDevGlobalCssImportCheck) {
      const message = await getDevGlobalCssImportError(route.filePath ?? null);
      if (message !== null) {
        const error = new Error(message);
        // A compilation error, which `next dev` reports without
        // `instrumentation.onRequestError` (next-dev-server.ts
        // `WrappedBuildError`).
        logRequestError("[vinext] SSR error:", error);
        // The page's 404 render never happened.
        pages404PageRenders.delete(request);
        const errorResponse = !isInternalErrorRender
          ? await renderServerErrorPage(error, undefined, true, true, true)
          : null;
        // Its 500 holds over middleware's status (see the marker).
        return markPagesDevCompileError(
          errorResponse ?? pagesDevGlobalCssImportErrorResponse(message),
          getNotFoundRenderToken(),
        );
      }
    }
    // A page or custom `_app` getInitialProps runs on every request with the
    // live req/res, like getServerSideProps. Error renders keep their own
    // policy from applyPagesErrorCachePolicy.
    const isInitialPropsRender =
      isTopLevelPageRoute &&
      !isStaticPropsRoute &&
      pagesReadiness.gssp !== true &&
      (pagesReadiness.gip === true || pagesReadiness.appGip === true);
    if (isTopLevelPageRoute) {
      beginRouteCacheability("pages-page", route.pattern);
      if (isRouteCacheabilityIdentityProbe()) {
        return new Response(null, { status: 204 });
      }
      if (pagesReadiness.gssp !== true && !isInitialPropsRender && !isStaticPropsRoute) {
        // Automatic Static Optimization is the Pages Router equivalent of a
        // `getStaticProps` page with no revalidation window. It has no origin
        // ISR entry to copy policy from, so carry Next.js's static policy into
        // the probe/admission result explicitly.
        recordRouteCacheability({ cacheable: true, cacheControl: STATIC_CACHE_CONTROL });
      } else {
        recordRouteCacheability({ cacheable: false });
      }
    }

    // A dev error render carries its request's `err`, so it neither reads nor
    // stores a shared entry: `next dev` caches no render (pages-handler.ts
    // sets a response-cache key only when `!routeModule.isDev`).
    const bypassesIsr =
      isCacheabilityProbe || cacheIdentityDiverges || options?.__serializeDevError === true;
    const routeIsrGet = bypassesIsr ? async () => null : isrGet;
    const routeIsrSet = bypassesIsr ? async () => {} : isrSet;
    const isStaticPropsRender =
      isStaticPropsRoute && typeof pageModule.getServerSideProps !== "function";
    const shouldCoalesceOnDemand =
      !options?.__skipOnDemandCoalesce &&
      !options?.__forcedRoute &&
      !cacheIdentityDiverges &&
      isStaticPropsRoute &&
      isOnDemandRevalidateRequest(request.headers.get(PRERENDER_REVALIDATE_HEADER));
    if (shouldCoalesceOnDemand) {
      const cacheKey = pageIsrCacheKey("pages", routeUrl.split("?")[0]);
      return coalesceOnDemandResponse(cacheKey, request.method, () =>
        renderPage(
          request,
          url,
          manifest,
          middlewareHeaders,
          {
            ...options,
            __skipOnDemandCoalesce: true,
          },
          initialResponseHeaders,
        ),
      );
    }
    const routePattern = patternToNextFormat(route.pattern);
    // A direct request for a status page answers with that status, as in
    // Next.js base-server.ts.
    const renderStatusCode =
      renderStatusCodeOverride ??
      (routePattern === "/404" ? 404 : routePattern === "/500" ? 500 : undefined);
    // Error pages have their own ISR identity rather than the request URL's.
    // Otherwise a cached notFound marker for the source page can short-circuit
    // the recursive /404 render before the custom 404 module (and its
    // getStaticProps) runs.
    // The prerenderer stores _error's 404 document as /404; its 500
    // representation must never reuse that snapshot.
    const isStatusPageIdentity =
      (isStaticPropsRender || pagesReadiness.autoExport) &&
      (routePattern === "/404" || routePattern === "/500" || routePattern === "/_error");
    const statusPagePathname =
      routePattern === "/_error" && renderStatusCode === 404 ? "/404" : routePattern;
    // Pages getStaticProps renders are shared by pathname. Match Next.js by
    // removing request search state before exposing the render URL or router
    // context; otherwise a cold/stale request can persist its query in ISR.
    // A getStaticProps status page is shared by every request that renders
    // it, so the missing or failing request URL never reaches the stored
    // document.
    const renderRouteUrl =
      isStaticPropsRender && isStatusPageIdentity
        ? resolvePagesStatusPageRenderPath(
            statusPagePathname,
            vinextConfig.trailingSlash,
            originalRequestUrl.pathname,
          )
        : isStaticPropsRender
          ? routeUrl.split("?")[0]
          : routeUrl;
    const routerAsPathSource = isStaticPropsRender
      ? renderRouteUrl
      : (renderAsPath ?? renderRouteUrl);
    const routerAsPath = i18nConfig
      ? extractLocaleFromUrl(routerAsPathSource, i18nConfig, locale).url
      : routerAsPathSource;
    const uCtx = createRequestContext({
      executionContext: getRequestExecutionContext(),
      // Like Next.js's per-request IncrementalCache, an authorized on-demand
      // revalidation makes unstable_cache skip its read in getStaticProps.
      isOnDemandRevalidate: isOnDemandRevalidateRequest(
        request.headers.get(PRERENDER_REVALIDATE_HEADER),
      ),
    });

    // The req/res `_app`, the page data and `_document` share for this render.
    let pageReqRes: ReturnType<typeof createPagesReqRes> | null = null;
    const pageResponseSent = (): boolean => pageReqRes?.res.headersSent === true;
    // Next.js keeps rendering and storing a getStaticProps page whose `_app` or
    // `_document` sent the response, but the sent response is already on its
    // way. An on-demand revalidation waits for the entry instead.
    const sendsEarly =
      isStaticPropsRoute &&
      !isOnDemandRevalidateRequest(request.headers.get(PRERENDER_REVALIDATE_HEADER));
    let resolveSentResponse: (response: Response) => void = () => {};
    const sentResponse = new Promise<Response>((resolve) => {
      resolveSentResponse = resolve;
    });
    const reportSsrError = async (e: unknown) => {
      // A build-time prerender reports the failed page as `next build` does
      // (export/worker.ts), once: the forced /500 or _error render that follows
      // a failure logs its own error without the page's line again. A served
      // request logs as `next start` does.
      if (
        !isInternalErrorRender &&
        typeof process !== "undefined" &&
        process.env?.VINEXT_PRERENDER === "1"
      ) {
        logPrerenderPageError(url.split("?")[0] ?? url, e);
      } else {
        logRequestError("[vinext] SSR error:", e);
      }
      await reportRequestError(
        e,
        {
          path: url,
          method: request.method,
          headers: Object.fromEntries(request.headers.entries()),
        },
        {
          routerKind: "Pages Router",
          routePath: route.pattern,
          routeType: "render",
          revalidateReason: isOnDemandRevalidateRequest(
            request.headers.get(PRERENDER_REVALIDATE_HEADER),
          )
            ? "on-demand"
            : typeof pageModule.getStaticProps === "function"
              ? "stale"
              : undefined,
        },
      );
    };
    const rendering = runWithRequestContext(uCtx, async () => {
      ensureFetchPatch();
      try {
        setFrameworkRequestRoute(routePattern);
        const isrCachePathname = isStatusPageIdentity
          ? statusPagePathname
          : renderRouteUrl.split("?")[0];
        const isNotFoundErrorRender =
          routePattern === "/404" || (routePattern === "/_error" && renderStatusCode === 404);
        const isStatusErrorRender =
          isNotFoundErrorRender ||
          routePattern === "/500" ||
          (routePattern === "/_error" && renderStatusCode === 500);
        const errorPageRevalidateSeconds = isNotFoundErrorRender
          ? options?.__notFoundRevalidateSeconds
          : undefined;
        const errorPageExpireSeconds = isNotFoundErrorRender
          ? options?.__notFoundExpireSeconds
          : undefined;
        const errorResponseCachePathname = options?.__notFoundCachePathname ?? isrCachePathname;
        const query = mergeRouteParamsIntoQuery(parseQuery(renderRouteUrl), params);

        // Model Pages Router readiness for `next/navigation` compat hooks. The
        // serialized `__NEXT_DATA__` flags (gssp/gsp/gip/appGip/autoExport) plus
        // the configured-rewrites flag decide the initial `router.isReady` value,
        // mirroring Next.js's Pages adapter. See server/render.tsx readiness rule.
        const isOnDemandRevalidate = isOnDemandRevalidateRequest(
          request.headers.get(PRERENDER_REVALIDATE_HEADER),
        );
        const revalidateOnlyGenerated =
          isOnDemandRevalidate && request.headers.has(PRERENDER_REVALIDATE_ONLY_GENERATED_HEADER);
        const supportsPreview =
          isStaticPropsRoute || typeof pageModule.getServerSideProps === "function";
        const preview = supportsPreview
          ? getPagesPreviewState(request.headers.get("cookie"), {
              isOnDemandRevalidate,
            })
          : ({ data: false, shouldClear: false } satisfies PagesPreviewState);
        const previewData = preview.data;
        setCurrentFetchDraftMode(previewData !== false);
        const pagesNextData = {
          ...pagesReadiness,
          ...(previewData === false ? {} : { isPreview: true as const }),
        };
        // Match Next.js's ServerRouter: SSG renders are not ready on the
        // server, regardless of the triggering request URL. ISR HTML is shared
        // by pathname, so deriving this bit from request search state would
        // persist request-specific router and next/navigation output.
        // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/render.tsx
        const navigationIsReady = isStaticPropsRender
          ? false
          : typeof getPagesNavigationIsReadyFromSerializedState === "function"
            ? getPagesNavigationIsReadyFromSerializedState(
                routePattern,
                originalRequestUrl.search,
                pagesNextData,
              )
            : true;

        function applySSRContext(extra?: Record<string, unknown>): void {
          if (typeof setSSRContext === "function") {
            setSSRContext({
              pathname: routePattern,
              query,
              asPath: routerAsPath,
              navigationIsReady,
              locale,
              locales: i18nConfig ? i18nConfig.locales : undefined,
              defaultLocale: currentDefaultLocale,
              domainLocales,
              ...extra,
            });
          }
          if (i18nConfig && typeof setI18nContext === "function") {
            setI18nContext({
              locale,
              locales: i18nConfig.locales,
              defaultLocale: currentDefaultLocale,
              domainLocales,
              hostname: new URL(request.url).hostname,
            });
          }
        }

        applySSRContext({
          isPreview: previewData !== false,
          nextData: pagesNextData,
        });

        const PageComponent = pageModule.default as ComponentType | undefined;
        if (!PageComponent) {
          return withDevCacheControl(renderErrorResponse("Page has no default export"));
        }

        // Next.js answers 405 only for a getStaticProps page (base-server.ts
        // `isSSG`), so a page without one throws its usage error first, for
        // any method (render.tsx). An edge page without getStaticProps never
        // throws it (`rendersPagesStaticPathsUsageCheck`).
        if (!pageModule.getStaticProps && !isEdgeRuntime) {
          assertPagesStaticPathsUsage(pageModule, routePattern, route.isDynamic);
        }

        // Reject non-GET/HEAD on static (no getServerSideProps) routes with
        // 405 + Allow: GET, HEAD. Skip for error/status pages, data requests,
        // and override renders. Mirrors Next.js base-server.ts L2277 carve-outs.
        if (
          !isDataReq &&
          routePattern !== "/_error" &&
          routePattern !== "/404" &&
          routePattern !== "/500" &&
          renderStatusCodeOverride === undefined
        ) {
          const methodResponse = resolvePagesPageMethodResponse({
            hasGetServerSideProps: typeof pageModule.getServerSideProps === "function",
            method: request.method,
          });
          if (methodResponse) return methodResponse;
        }

        const pageModuleUrl = resolveClientModuleUrl(
          manifest,
          route.filePath,
          vinextConfig.basePath,
          vinextConfig.assetPrefix,
          process.env.__VINEXT_DEPLOYMENT_ID || process.env.NEXT_DEPLOYMENT_ID,
        );
        const appModuleUrl = resolveClientModuleUrl(
          manifest,
          appAssetPath,
          vinextConfig.basePath,
          vinextConfig.assetPrefix,
          process.env.__VINEXT_DEPLOYMENT_ID || process.env.NEXT_DEPLOYMENT_ID,
        );
        const serializedPagesNextData = {
          ...pagesNextData,
          ...(options?.__serializeDevError && err instanceof Error
            ? { err: serializeDevPagesError(err) }
            : {}),
          __vinext: {
            ...pagesNextData.__vinext,
            pageModuleUrl,
            appModuleUrl,
            hasMiddleware,
            // The client reads routeUrl only to replace a fallback render's
            // route, so it carries the render path alone. Keeping the query
            // would echo request search state into every non-getStaticProps
            // document, where Next.js only exposes it through `query`.
            routeUrl: renderRouteUrl.split("?")[0],
          },
        };
        const scriptNonce = getScriptNonceFromHeaderSources(request.headers, middlewareHeaders);
        // A getServerSideProps notFound render takes its policy from the
        // final res state in applyPagesErrorCachePolicy, which already holds
        // the middleware and next.config headers, so it is not restamped.
        const browserCacheControl =
          isStaticPropsRoute && !scriptNonce && !options?.__notFoundSourceHeaders
            ? (initialResponseHeaders ?? middlewareHeaders)?.get("Cache-Control")
            : null;
        const withBrowserPolicy = (response: Response): Response => {
          if (browserCacheControl) response.headers.set("Cache-Control", browserCacheControl);
          return response;
        };

        const shouldApplyErrorResponsePolicy =
          previewData === false &&
          !scriptNonce &&
          isStatusErrorRender &&
          (isStaticPropsRoute || isRouteMissErrorRender || options?.__forcedRoute !== undefined);

        // The page's own and _app's fonts, whatever the process served before.
        const fontOwners = getFontOwners ? await getFontOwners(route.pattern) : null;
        // Build font Link header early — available for ISR cached responses too.
        let fontLinkHeader = "";
        let allFontPreloads: Array<{ href: string; type: string }> = [];
        try {
          allFontPreloads = getFontPreloads(fontOwners);
          if (allFontPreloads.length > 0) {
            // Font files are content-hashed immutable assets. The bare URL
            // must match both the HTML preload and the @font-face source.
            fontLinkHeader = allFontPreloads
              .map(
                (p) => "<" + p.href + ">; rel=preload; as=font; type=" + p.type + "; crossorigin",
              )
              .join(", ");
          }
        } catch {
          /* font preloads not available */
        }
        const parsedRouteUrl = new URL(routeUrl, originalRequestUrl);
        const routePathname = parsedRouteUrl.pathname || "/";
        const pagesResolvedUrl = routePathname + originalRequestUrl.search;
        const createPageReqRes = () => {
          const reqRes = createPagesReqRes({
            body: undefined,
            initialResponseHeaders,
            query,
            request,
            url: originalRequestPathAndSearch,
          });
          if (isDev) {
            // A response user code sends keeps its own Cache-Control, as
            // Next.js's pages-handler.ts never reaches its development
            // `no-store` once the response has ended.
            reqRes.responsePromise = reqRes.responsePromise.then((response) => {
              ownPolicyResponses.add(response);
              return response;
            });
          }
          if (typeof renderStatusCode === "number") {
            reqRes.res.statusCode = renderStatusCode;
          }
          if (options?.__notFoundSourceHeaders) {
            for (const [name, value] of Object.entries(options.__notFoundSourceHeaders)) {
              reqRes.res.setHeader(name, value);
            }
          }
          return reqRes;
        };
        // This request's own req/res; a response user code sends on it is the
        // one the visitor gets. Regeneration renders on a separate one.
        const createForegroundReqRes = () => {
          const reqRes = createPageReqRes();
          pageReqRes = reqRes;
          if (sendsEarly) void reqRes.responsePromise.then(resolveSentResponse);
          return reqRes;
        };

        type PageRenderInput = Pick<
          Parameters<typeof renderPagesPageResponse>[0],
          "documentReqRes" | "expireSeconds" | "gsspRes" | "isFallback" | "isrRevalidateSeconds"
        > & { pageProps: Record<string, unknown>; renderProps: Record<string, unknown> };
        // Shared by the foreground render and stale ISR regeneration, so a
        // regenerated entry runs the same document pipeline as a MISS — the
        // way Next.js re-runs its full render — instead of patching the cached
        // shell. Declared before the data step because regeneration starts
        // inside it.
        // The render's styled-jsx registry, as Next.js's `jsxStyleRegistry`:
        // the `AppTree` that `_app.getInitialProps` renders registers in it
        // too. A request renders once: in the foreground, or, when it serves a
        // stale entry, in the background regeneration.
        const styleRegistry = createPagesStyleRegistry(styledJsx);
        const buildPageResponseOptions = (
          render: PageRenderInput,
        ): Parameters<typeof renderPagesPageResponse>[0] => {
          // Include both the global _app module and the matched page module.
          // _app is wrapped around every page and any CSS/JS it imports must
          // be linked from the rendered HTML (LHF-5 symptom). Match Next.js
          // document ordering: shared _app files first, then page files.
          const pageModuleIds: (string | null | undefined)[] = [];
          if (appAssetPath) pageModuleIds.push(appAssetPath);
          if (route.filePath) pageModuleIds.push(route.filePath);
          const initialStylesheetHrefs = new Set<string>();
          const assetTags = collectAssetTags({
            manifest,
            moduleIds: pageModuleIds,
            scriptNonce,
            disableOptimizedLoading: vinextConfig.disableOptimizedLoading,
            basePath: vinextConfig.basePath,
            assetPrefix: vinextConfig.assetPrefix,
            deploymentId: process.env.__VINEXT_DEPLOYMENT_ID || process.env.NEXT_DEPLOYMENT_ID,
            versionStylesheets: process.env.__VINEXT_UNVERSIONED_STYLESHEETS !== "1",
            crossOrigin: vinextConfig.crossOrigin,
            initialStylesheetHrefs,
          });

          return {
            assetTags,
            buildId,
            clearSsrContext() {
              if (typeof setSSRContext === "function") setSSRContext(null);
            },
            createPageElement(currentProps) {
              const el = createPageElement(PageComponent, AppComponent, currentProps);
              return typeof wrapWithRouterContext === "function" ? wrapWithRouterContext(el) : el;
            },
            enhancePageElement(renderPageOpts) {
              const el = enhancePageElement(
                PageComponent,
                AppComponent,
                render.renderProps,
                renderPageOpts,
              );
              return typeof wrapWithRouterContext === "function" ? wrapWithRouterContext(el) : el;
            },
            DocumentComponent,
            styleRegistry,
            isEdgeRuntime,
            err: err instanceof Error ? err : undefined,
            flushPreloads: typeof flushPreloads === "function" ? flushPreloads : undefined,
            fontLinkHeader,
            fontPreloads: allFontPreloads,
            getFontLinks: () => getFontLinks(fontOwners),
            getFontStyles: () => getFontStyles(fontOwners),
            getSSRHeadHTML: typeof getSSRHeadHTML === "function" ? getSSRHeadHTML : undefined,
            clientTraceMetadata: shouldEmitPagesClientTraceMetadata(pageModule, AppComponent)
              ? vinextConfig.clientTraceMetadata
              : undefined,
            documentReqRes: render.documentReqRes,
            gsspRes: render.gsspRes,
            isInitialPropsRender,
            isrCacheKey: pageIsrCacheKey,
            isrCachePathname,
            expireSeconds: render.expireSeconds,
            isrRevalidateSeconds: render.isrRevalidateSeconds,
            isStaticPropsRoute,
            isrSet: routeIsrSet,
            i18n: buildI18nRenderContext(i18nConfig, locale, currentDefaultLocale, domainLocales),
            isFallback: render.isFallback,
            pageProps: render.pageProps,
            props: render.renderProps,
            params,
            query,
            renderDocumentToString(element) {
              return renderToStringAsync(element);
            },
            renderToReadableStream,
            resetSSRHead: typeof resetSSRHead === "function" ? resetSSRHead : undefined,
            setDocumentInitialHead:
              typeof setDocumentInitialHead === "function" ? setDocumentInitialHead : undefined,
            routePattern,
            routeUrl: renderRouteUrl,
            safeJsonStringify,
            scriptNonce,
            initialStylesheetHrefs,
            crossOrigin: vinextConfig.crossOrigin,
            disableOptimizedLoading: vinextConfig.disableOptimizedLoading,
            // The status-page default only seeds the page's res, so a status
            // `_app` writes there wins, like Next.js. getStaticProps and
            // auto-export renders have no res status to read and keep it.
            statusCode:
              renderStatusCodeOverride ??
              (isStaticPropsRoute || !render.documentReqRes ? renderStatusCode : undefined),
            nextData: serializedPagesNextData,
          };
        };
        // `_error` renders receive the response status as a page prop.
        const withErrorStatusCode = (
          pageProps: Record<string, unknown>,
          renderProps: Record<string, unknown>,
        ) => {
          if (
            routePattern === "/_error" &&
            typeof renderStatusCode === "number" &&
            renderProps.pageProps !== undefined
          ) {
            const statusPageProps = { ...pageProps, statusCode: renderStatusCode };
            return {
              pageProps: statusPageProps,
              renderProps: { ...renderProps, pageProps: statusPageProps },
            };
          }
          return { pageProps, renderProps };
        };

        // The build names the page of each getStaticPaths path it renders. The
        // entry that verified its secret re-attached it, or a Worker's response
        // stage carries it on its execution context. The params are this
        // request's own: the build renders the listed URL, and middleware
        // doesn't run for it. A config rewrite can move the render to another
        // URL (outside `output: "export"` the build discards that render), and
        // the name doesn't describe that URL, so it is only read for a render
        // of the requested URL.
        const listedPath =
          route.isDynamic && rendersRequestedPathname(request, url)
            ? (readTrustedPrerenderRouteParams(request) ??
              getRequestExecutionContext()?.prerenderRouteParams ??
              null)
            : null;
        const pageDataResult = await resolvePagesPageData({
          isDataReq,
          // Next.js's export worker renders a listed path by the page that
          // listed it, so an earlier dynamic page matching the path never runs
          // its getStaticPaths for it. When the build names another page, this
          // one rejects the path without the call and routing resumes past it.
          knownNoFallbackRejection:
            options?.noFallbackRejected === route.pattern ||
            (options?.reportNoFallback === true &&
              listedPath !== null &&
              listedPath.routePattern !== route.pattern),
          prerendersListedPath: listedPath?.routePattern === route.pattern,
          err: err instanceof Error ? err : undefined,
          applyRequestContexts: applySSRContext,
          basePath: vinextConfig.basePath,
          deploymentId: process.env.__VINEXT_DEPLOYMENT_ID || process.env.NEXT_DEPLOYMENT_ID,
          htmlLimitedBots: vinextConfig.htmlLimitedBots,
          createGsspReqRes: createForegroundReqRes,
          createRegenerationReqRes: createPageReqRes,
          createAppTree(appTreeProps) {
            const el = createPageElement(PageComponent, AppComponent, appTreeProps);
            const tree =
              typeof wrapWithRouterContext === "function" ? wrapWithRouterContext(el) : el;
            return styleRegistry?.wrap(tree) ?? tree;
          },
          createPageElement(currentProps) {
            const el = createPageElement(PageComponent, AppComponent, currentProps);
            return typeof wrapWithRouterContext === "function" ? wrapWithRouterContext(el) : el;
          },
          fontLinkHeader,
          i18n: buildI18nRenderContext(i18nConfig, locale, currentDefaultLocale, domainLocales),
          staticPathsDefaultLocale: i18nConfig?.defaultLocale,
          isrCacheKey: pageIsrCacheKey,
          isrGet: routeIsrGet,
          hasPrerenderedPages: getCdnCacheAdapter().hasPrerenderedPages,
          isrSet: routeIsrSet,
          expireSeconds: vinextConfig.expireTime,
          isBuildTimePrerendering:
            typeof process !== "undefined" && process.env && process.env.VINEXT_PRERENDER === "1",
          isEdgeRuntime,
          validatePropsSerialization:
            process.env.NODE_ENV !== "production" || process.env.VINEXT_PRERENDER === "1",
          // `res.revalidate()` issues an internal request carrying the
          // `x-prerender-revalidate` header set to the process revalidate
          // secret; treat it as an on-demand revalidation so getStaticProps
          // sees `revalidateReason: "on-demand"` and the cache entry is
          // regenerated synchronously. SECURITY: authorized by *equality*
          // against the secret (never presence) — `isOnDemandRevalidateRequest`
          // mirrors Next.js's `checkIsOnDemandRevalidate`, preventing an
          // external client from forcing synchronous regeneration via an
          // arbitrary header value (cache-stampede/DoS vector).
          isOnDemandRevalidate,
          revalidateOnlyGenerated,
          regeneratesStoredEntry: getRequestExecutionContext()?.isStoredEntryRegeneration === true,
          previewData,
          pageModule,
          AppComponent,
          router,
          params,
          query,
          asPath: routerAsPath,
          resolvedUrl: pagesResolvedUrl,
          async renderIsrDocument(regeneration) {
            // Next.js renders a regeneration with every Suspense boundary
            // resolved rather than streaming fallbacks into the entry.
            const renderAllReady = async (element: ReactNode) => {
              const stream = await renderToReadableStream(element);
              await (stream as ReadableStream<Uint8Array> & { allReady?: Promise<void> }).allReady;
              return stream;
            };
            const response = await renderPagesPageResponse({
              ...buildPageResponseOptions({
                documentReqRes: regeneration.documentReqRes,
                expireSeconds: regeneration.expireSeconds,
                gsspRes: null,
                isFallback: false,
                isrRevalidateSeconds: regeneration.revalidateSeconds,
                ...withErrorStatusCode(regeneration.pageProps, regeneration.props),
              }),
              isStaleRegeneration: true,
              renderDocumentToString: (element) =>
                renderAllReady(element).then((stream) => new Response(stream).text()),
              renderToReadableStream: renderAllReady,
            });
            // The entry is written; nobody reads this response.
            await response.body?.cancel();
          },
          route: { isDynamic: route.isDynamic },
          routePattern,
          routeUrl: renderRouteUrl,
          isrCachePathname,
          runInFreshUnifiedContext(callback) {
            const revalCtx = createRequestContext({
              executionContext: null,
            });
            return runWithRequestContext(revalCtx, async () => {
              ensureFetchPatch();
              try {
                return await callback();
              } finally {
                await closeAfterResponse(revalCtx);
              }
            });
          },
          safeJsonStringify,
          sanitizeDestination,
          scriptNonce,
          statusCode: renderStatusCode,
          notFoundSourceHeaders: options?.__notFoundSourceHeaders,
          triggerBackgroundRegeneration,
          nextData: serializedPagesNextData,
          userAgent: request.headers.get("user-agent") ?? undefined,
          ifNoneMatch: request.headers.get("if-none-match") ?? undefined,
          ifModifiedSince: request.headers.get("if-modified-since") ?? undefined,
          requestCacheControl: request.headers.get("cache-control") ?? undefined,
        });

        // Next.js throws `NoFallbackError` here, before rendering any error
        // page, and routes the request on to the next matching route
        // (pages-handler.ts, router-server.ts). Report the rejection alone; the
        // pipeline asks for this page's 404 (`noFallbackRejected`) only when
        // nothing else answers.
        if (
          options?.reportNoFallback &&
          pageDataResult.kind !== "render" &&
          pageDataResult.noFallback
        ) {
          const rejection = new Response(null, {
            status: 404,
            headers: {
              [VINEXT_PAGES_NO_FALLBACK_HEADER]: pagesNoFallbackHeaderValue(route.pattern),
              // Internal transport: a cache in front of the response stage
              // must not keep it (Cloudflare caches a bare 404 by default).
              "cache-control": NEVER_CACHE_CONTROL,
            },
          });
          noFallbackRejections.add(rejection);
          return rejection;
        }

        // Nothing else answers the rejected path, so Next.js reaches
        // router-server.ts's 404 case, where a subresource (an image, a
        // font...) gets the plain-text 404 instead of the 404 page.
        if (
          pageDataResult.kind !== "render" &&
          pageDataResult.noFallback &&
          isNonHtmlSubresourceRequest(request.method, request.headers.get("sec-fetch-dest"))
        ) {
          return notFoundStaticAssetResponse(undefined, request.method);
        }

        if (pageDataResult.kind === "notFound") {
          // Next.js answers notFound with render404(), which reaches the same
          // base-server.ts `is404Page` check as a direct /404 request: a
          // subresource gets the plain-text 404, with the headers already set
          // (getServerSideProps's own, the cache state) and the check's
          // Cache-Control and Content-Type over them. Data requests never get
          // here: they answered with the notFound JSON. Either 404 carries
          // VINEXT_PAGES_NOT_FOUND_RENDER_HEADER, so the request pipeline,
          // past any response-stage cache, makes the same check on a stored
          // 404 page and keeps the status over middleware's.
          if (
            isPages404SubresourceRequest(
              request.method,
              request.headers.get("sec-fetch-dest"),
              options?.isRscRequest ?? request.headers.get("rsc") === "1",
              false,
            )
          ) {
            // The page's ISR entry already holds the notFound result, as
            // Next.js's response cache does; this response is never stored.
            markRouteCacheabilityFinalResponseUncacheable("subresource not-found");
            const headers = new Headers();
            for (const [name, value] of Object.entries(pageDataResult.responseHeaders ?? {})) {
              setPagesResponseHeader(headers, name, value);
            }
            if (isOnDemandRevalidate) {
              headers.set(NEXTJS_CACHE_HEADER, "REVALIDATED");
            } else if (pageDataResult.cacheState) {
              setCacheStateHeaders(headers, pageDataResult.cacheState);
            }
            headers.set(
              VINEXT_PAGES_NOT_FOUND_RENDER_HEADER,
              pagesNotFoundRenderMarker(getNotFoundRenderToken(), "plain-text"),
            );
            return notFoundStaticAssetResponse(
              finalizePagesPreviewResponse(new Response(null, { headers }), preview).headers,
              request.method,
            );
          }
          const notFoundRoute = findNotFoundRoute();
          // A `fallback: false` rejection nothing else answered reaches
          // router-server.ts's 404 case, as an unmatched path does.
          const faviconNotFound =
            pageDataResult.noFallback && notFoundRoute ? devFaviconNotFound() : null;
          if (faviconNotFound instanceof Response) return faviconNotFound;
          let notFoundResponse: Response;
          if (notFoundRoute && routePattern !== "/404" && routePattern !== "/_error") {
            notFoundResponse = await renderPage(
              request,
              url,
              manifest,
              middlewareHeaders,
              {
                statusCode: 404,
                asPath: routerAsPath,
                renderErrorPageOnMiss: false,
                __forcedRoute: notFoundRoute,
                __notFoundRevalidateSeconds: pageDataResult.revalidateSeconds,
                __notFoundExpireSeconds: pageDataResult.expireSeconds,
                __notFoundCachePathname: isrCachePathname,
                __notFoundSourceHeaders: pageDataResult.responseHeaders,
                __skipDevGlobalCssImportCheck: faviconNotFound === "unchecked",
              },
              initialResponseHeaders,
            );
          } else {
            notFoundResponse = mergePagesNotFoundSourceHeaders(
              buildDefaultPagesNotFoundResponse(),
              pageDataResult.responseHeaders,
            );
          }
          const renderedNotFoundResponse = notFoundResponse;
          notFoundResponse = stripPagesNotFoundFramingHeaders(notFoundResponse);

          if (isOnDemandRevalidate) {
            notFoundResponse = withPagesCacheState(
              notFoundResponse,
              "REVALIDATED",
              isrCachePathname,
            );
          } else if (pageDataResult.cacheState) {
            notFoundResponse = withPagesCacheState(notFoundResponse, pageDataResult.cacheState);
          }
          notFoundResponse = markPagesNotFoundRender(notFoundResponse, getNotFoundRenderToken());
          // Whichever 404 rendered, the build records the source route's lifetime.
          if (pageDataResult.revalidateSeconds !== undefined) {
            applyPagesPrerenderRevalidateHeader(
              notFoundResponse.headers,
              pageDataResult.revalidateSeconds,
            );
          }
          return withDevCacheControl(
            finalizePagesPreviewResponse(withBrowserPolicy(notFoundResponse), preview),
            renderedNotFoundResponse,
          );
        }
        if (pageDataResult.kind === "response") {
          // The visitor already has the response user code sent; leave it as is.
          if (sendsEarly && pageResponseSent()) return pageDataResult.response;
          // A `fallback: false` data miss nothing else answered.
          if (isDataReq && pageDataResult.noFallback) {
            const notFoundPageError = await devDataMissGlobalCssImportError();
            if (notFoundPageError) return notFoundPageError;
          }
          let response =
            isOnDemandRevalidate && pageDataResult.onDemandRevalidateSuccess !== false
              ? withPagesCacheState(pageDataResult.response, "REVALIDATED", isrCachePathname)
              : pageDataResult.response;
          if (shouldApplyErrorResponsePolicy) {
            response = applyPagesErrorCachePolicy(
              response,
              errorPageRevalidateSeconds,
              errorPageExpireSeconds,
              errorResponseCachePathname,
              // A cached /404 runs no user code, so the source res is final.
              options?.__notFoundSourceHeaders,
            );
          }
          response = finalizePagesPreviewResponse(withBrowserPolicy(response), preview);
          if (!isDev) return response;
          if (isDataReq && hasMiddleware && pageDataResult.noFallback) {
            // Next.js routes a `fallback: false` miss to router-server.ts's 404
            // case, which sets its never-cache policy and, with middleware,
            // answers the data request with the soft miss before any render.
            applyCdnResponseHeaders(response.headers, { cacheControl: NEVER_CACHE_CONTROL });
          } else if (pageDataResult.noFallback || pageDataResult.cachedPage) {
            // Without middleware, the router renders /404 for that miss. A
            // cached page is sent like a rendered one.
            return withDevCacheControl(response, pageDataResult.response);
          }
          // Redirect results, `notFound` data responses and responses user
          // code sent leave pages-handler.ts before its development `no-store`.
          ownPolicyResponses.add(response);
          return response;
        }

        const { pageProps, renderProps } = withErrorStatusCode(
          pageDataResult.pageProps,
          previewData !== false
            ? { ...pageDataResult.props, __N_PREVIEW: true }
            : pageDataResult.props,
        );
        const gsspRes = pageDataResult.gsspRes;
        const documentReqRes =
          serializedPagesNextData.autoExport === true && !options?.__notFoundSourceHeaders
            ? null
            : (pageDataResult.documentReqRes ?? createForegroundReqRes());
        // The error page keeps its own ISR policy and cache identity. A source
        // getStaticProps `notFound` lifetime only controls the outgoing 404
        // response and must not shorten `/404`'s internal cache lifetime.
        const isrRevalidateSeconds = pageDataResult.isrRevalidateSeconds;
        if (
          isStaticPropsRoute &&
          preview.data === false &&
          !preview.shouldClear &&
          isrRevalidateSeconds !== null
        ) {
          recordRouteCacheability({
            cacheable: isrRevalidateSeconds !== 0,
            cacheControl: buildMissIsrCacheControl(isrRevalidateSeconds, vinextConfig.expireTime),
          });
        }

        const isrExpireSeconds = pageDataResult.isrExpireSeconds;
        const isFallbackRender = pageDataResult.isFallback === true;

        // Republish SSR context with isFallback flipped on so `useRouter().isFallback`
        // returns true during render, matching Next.js render.tsx fallback shell.
        if (isFallbackRender) {
          // Next.js clears the concrete params/search state and uses the route
          // pattern as ServerRouter.asPath for a fallback shell. The browser
          // publishes the concrete URL after the fallback data request lands.
          applySSRContext({
            query: {},
            asPath: routePattern,
            navigationIsReady: false,
            isFallback: true,
          });
        }

        // ── _next/data JSON envelope short-circuit ─────────────────────────
        // For client-side navigations Next.js fetches /_next/data/<buildId>/<page>.json
        // and expects the full props envelope (pageProps plus any app-level
        // props like __N_SSP, __N_SSG) as JSON instead of the full HTML page.
        // `/500` and `/_error` answer their HTML document instead, as in
        // Next.js (pages-handler.ts), which keeps the data request's
        // `redirect` and `notFound` answers for them.
        if (isDataReq && routePattern !== "/500" && routePattern !== "/_error") {
          const headers = new Headers();
          let resHasCacheControl = false;
          if (gsspRes && typeof gsspRes.getHeaders === "function") {
            const gsspHeaders = gsspRes.getHeaders();
            for (const k of Object.keys(gsspHeaders)) {
              const v = gsspHeaders[k];
              if (v === undefined || v === null) continue;
              if (k.toLowerCase() === "set-cookie" && Array.isArray(v)) {
                for (const cookie of v) headers.append(k, String(cookie));
              } else {
                headers.set(k, Array.isArray(v) ? v.join(", ") : String(v));
              }
            }
            resHasCacheControl = headers.has("Cache-Control");
          } else if (isInitialPropsRender && documentReqRes) {
            // getInitialProps ran on the document res, which also starts from
            // the middleware and next.config headers. Keep its cache policy so
            // the default below only fills a missing one, as in Next.js.
            const resHeaders = documentReqRes.res.getHeaders();
            for (const [name, value] of Object.entries(resHeaders)) {
              if (isCdnResponsePolicyHeader(name)) setPagesResponseHeader(headers, name, value);
            }
            // Next.js checks the raw value (`!res.getHeader('Cache-Control')`),
            // so `[]` counts as set while `""` does not.
            resHasCacheControl = Boolean(resHeaders["cache-control"]);
          }
          if (hasCdnResponsePolicy(headers)) markRouteCacheabilityExplicitResponsePolicy();
          if (gsspRes || isInitialPropsRender) {
            // Default Cache-Control for gSSP- and getInitialProps-driven
            // _next/data responses — skip when the res already has one.
            // Fixes #1461.
            if (!resHasCacheControl) headers.set("Cache-Control", ISR_NEVER_CACHE_CONTROL);
          } else if (isStaticPropsRoute) {
            if (isrRevalidateSeconds !== null) {
              applyCdnResponseHeaders(headers, {
                cacheControl: buildMissIsrCacheControl(
                  isrRevalidateSeconds,
                  vinextConfig.expireTime,
                ),
                tags: [pagesPathCacheTag(isrCachePathname)],
              });
            } else if (shouldUseNextDeployCacheControl()) {
              headers.set("Cache-Control", BROWSER_REVALIDATE_CACHE_CONTROL);
            }
          }
          // Mirror Next.js pages-handler.ts: set x-nextjs-deployment-id on
          // every _next/data response so the client router can detect a new
          // deployment and trigger a hard navigation (deployment-skew
          // protection). Next.js skips the success path for /_error, and
          // renders /500 as HTML (`!isErrorPage && !is500Page`). Fixes #1829.
          if (routePattern !== "/_error") {
            const deploymentId =
              process.env.__VINEXT_DEPLOYMENT_ID || process.env.NEXT_DEPLOYMENT_ID;
            if (deploymentId) {
              headers.set(NEXTJS_DEPLOYMENT_ID_HEADER, deploymentId);
            }
          }
          // Next.js answers a data request on the same res getServerSideProps
          // wrote, so a status it set there (seeded with the page's own
          // status) reaches the client, as on the HTML response.
          return withDevCacheControl(
            finalizePagesPreviewResponse(
              withBrowserPolicy(
                buildNextDataPropsJsonResponse(renderProps, safeJsonStringify, {
                  headers,
                  // A /404 page without data methods isn't a page data request
                  // to Next.js, so its direct render gets 404, unless it is an
                  // RSC request (base-server.ts `!isRSCRequest`).
                  status:
                    isPages404Render &&
                    !(options?.isRscRequest ?? request.headers.get("rsc") === "1")
                      ? 404
                      : gsspRes
                        ? gsspRes.statusCode
                        : undefined,
                }),
              ),
              preview,
            ),
          );
        }

        const pageResponseOptions: Parameters<typeof renderPagesPageResponse>[0] = {
          ...buildPageResponseOptions({
            documentReqRes,
            expireSeconds: isrExpireSeconds,
            gsspRes,
            isFallback: isFallbackRender,
            isrRevalidateSeconds,
            pageProps,
            renderProps,
          }),
          isOnDemandRevalidate,
          userAgent: request.headers.get("user-agent") ?? undefined,
          ifNoneMatch: request.headers.get("if-none-match") ?? undefined,
          ifModifiedSince: request.headers.get("if-modified-since") ?? undefined,
          requestCacheControl: request.headers.get("cache-control") ?? undefined,
        };
        let pageResponse = await renderTracedPagesPageResponse(pageResponseOptions);
        // The visitor already has the response user code sent; leave it as is.
        if (sendsEarly && pageResponseSent()) return pageResponse;
        const renderedPageResponse = pageResponse;
        if (shouldApplyErrorResponsePolicy) {
          pageResponse = applyPagesErrorCachePolicy(
            pageResponse,
            errorPageRevalidateSeconds,
            errorPageExpireSeconds,
            errorResponseCachePathname,
            // The 404 render ran `_app` and `_document` on this res, which
            // started from the source res, so a later write there wins.
            options?.__notFoundSourceHeaders
              ? (documentReqRes?.res.getHeaders() ?? options.__notFoundSourceHeaders)
              : undefined,
          );
        }
        return withDevCacheControl(
          finalizePagesPreviewResponse(withBrowserPolicy(pageResponse), preview),
          renderedPageResponse,
        );
      } catch (e) {
        await reportSsrError(e);

        // Next.js keeps a response `_app` or `_document` already sent for a
        // getStaticProps page and only reports the error.
        if (sendsEarly && pageResponseSent()) return sentResponse;

        // A data-method error that fails `next build` for this page marks
        // whatever answers it, so the prerender fails the build for it.
        const markDataMethodsError =
          e instanceof PagesStaticPathsUsageError &&
          pagesStaticPathsUsageFailsBuild(pageModule, AppComponent, isEdgeRuntime)
            ? markPagesPrerenderDataMethodsError
            : (response: Response) => response;

        // Data requests can't render HTML, except `/500`, which renders its
        // HTML document; avoid recursion if already rendering the error page.
        // Mirrors Next.js base-server.ts: render /500 or _error when SSR
        // throws. Fixes #1458.
        if (!isInternalErrorRender && (!isDataReq || routePattern === "/500")) {
          const errorResponse = await renderServerErrorPage(e, isEdgeRuntime);
          if (errorResponse) return markDataMethodsError(errorResponse);
        }
        return markDataMethodsError(
          withDevCacheControl(renderErrorResponse("Internal Server Error")),
        );
      }
    });
    // A recursive 404 render's caller reads whether it keeps its own policy.
    const closeResponse = (response: Response): Response => {
      const closed = closeAfterResponseWithBody(response, uCtx);
      if (ownPolicyResponses.has(response)) ownPolicyResponses.add(closed);
      return closed;
    };
    if (!sendsEarly) return closeResponse(await rendering);

    const settled = await Promise.race([
      rendering.then((response) => ({ response, rendered: true })),
      sentResponse.then((response) => ({ response, rendered: false })),
    ]);
    if (pageResponseSent()) {
      // The ISR entry is stored separately; the sent response itself is
      // request-specific and must not become the shared page response.
      markRouteCacheabilityFinalResponseUncacheable(
        "_app or _document sent the response of a getStaticProps page",
      );
    }
    if (!settled.rendered) {
      // The render settles into this same sent response; let it finish
      // storing the entry without holding the visitor's response.
      getRequestExecutionContext()?.waitUntil(
        rendering.then(
          () => undefined,
          () => undefined,
        ),
      );
    }
    return closeResponse(settled.response);
  }

  // The request pipeline resumes routing on the `fallback: false` marker,
  // answers a subresource with the plain-text 404 on the /404 and `notFound`
  // marker, and keeps a development compile error's 500 over middleware's
  // status on its marker, so only the handler's own responses may carry them. A copy that
  // user code set (through getServerSideProps or getInitialProps response
  // headers) is dropped.
  return async (...args: Parameters<typeof renderPage>): Promise<Response> => {
    const [request] = args;
    let rendered: Response;
    let is404PageRender = false;
    try {
      rendered = await renderPage(...args);
    } finally {
      // The pipeline may render the same request again (a fallback rewrite).
      is404PageRender = pages404PageRenders.delete(request);
    }
    if (is404PageRender) {
      rendered = markPagesNotFoundRender(rendered, getNotFoundRenderToken());
    }
    const response = settlePagesDevCompileErrorMarker(
      settlePagesNotFoundRenderMarker(rendered, notFoundRenderToken),
      notFoundRenderToken,
    );
    if (
      noFallbackRejections.has(response) ||
      !response.headers.has(VINEXT_PAGES_NO_FALLBACK_HEADER)
    ) {
      return response;
    }
    return withoutPagesNoFallbackHeader(response);
  };
}
