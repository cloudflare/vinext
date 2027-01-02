import type { AppMiddlewareContext } from "./app-middleware.js";
import type { EdgeApiExecutionRuntime } from "./edge-api-runtime.js";
import type { NextI18nConfig } from "../config/next-config.js";
import type { MiddlewareResponseMergeOptions } from "./middleware-response-headers.js";
import {
  beginRouteCacheability,
  markRouteCacheabilityDynamic,
  resetRouteCacheability,
} from "vinext/shims/cacheability-classification";
import { getRequestExecutionContext } from "vinext/shims/request-context";
import { isPages404SubresourceRequest } from "./http-error-responses.js";
import { pagesRouteHasPriorityOverAppRoute } from "./hybrid-route-priority.js";
import { isLocaleRedirect, markLocaleRedirect, resolvePagesLocaleRedirect } from "./pages-i18n.js";
import type { RuntimePagesDataKind } from "./pages-route-data-kind.js";
import { cloneRequestWithHeaders, cloneRequestWithUrl } from "./request-pipeline.js";
import {
  VINEXT_PAGES_NO_FALLBACK_HEADER,
  VINEXT_PAGES_NOT_FOUND_RENDER_HEADER,
  VINEXT_PRERENDER_NOT_FOUND_HEADER,
} from "./headers.js";
import { pagesNoFallbackHeaderValue } from "./pages-no-fallback.js";
import { isNextDataJsonResponse } from "./pages-data-route.js";
import { resetFrameworkRequestRoute } from "./request-tracing.js";
import { hasPrerenderNotFoundMarker } from "./prerender-not-found.js";
import { mergeHeaders } from "./worker-utils.js";
import { stripBasePath } from "../utils/base-path.js";
import { isWebSocketUpgradeResponse } from "./websocket-upgrade-response.js";

export type PagesEntry = {
  getRuntimePageDataKind?: (
    url: string,
    request: Request,
    excludedPatterns?: ReadonlySet<string>,
  ) => RuntimePagesDataKind;
  handleApiRoute?: (
    request: Request,
    url: string,
    ctx: unknown,
    trustedRevalidateOrigin: string | undefined,
    edgeRuntime: EdgeApiExecutionRuntime,
    initialResponseHeaders?: Headers,
  ) => Promise<Response> | Response;
  matchApiRoute?: (url: string, request: Request) => PagesRouteMatch | null;
  matchPageRoute?: (
    url: string,
    request: Request,
    excludedPatterns?: ReadonlySet<string>,
  ) => PagesRouteMatch | null;
  vinextConfig?: {
    basePath?: string;
    i18n?: NextI18nConfig | null;
    trailingSlash?: boolean;
  };
  renderPage?: (
    request: Request,
    url: string,
    query: Record<string, unknown>,
    parsedUrl: unknown,
    middlewareRequestHeaders?: Headers | null,
    options?: PagesFallbackRenderOptions,
    initialResponseHeaders?: Headers,
  ) => Promise<Response> | Response;
};

type PagesFallbackRenderOptions = {
  isDataReq?: boolean;
  /** Patterns of `fallback: false` pages that rejected this path; matching skips them. */
  noFallbackRoutes?: readonly string[];
  /** Answer a `fallback: false` rejection with the marked 404, so routing can go on. */
  reportNoFallback?: boolean;
  /** The request's RSC classification for the /404 check, when the render request's `RSC` differs. */
  isRscRequest?: boolean;
};

type PagesRouteMatch = {
  route: {
    isDynamic: boolean;
    pattern: string;
  };
};

type AppRouteMatch = {
  route: {
    isDynamic: boolean;
    pattern: string;
  };
};

type RenderPagesFallbackDependencies = {
  loadPagesEntry: () => Promise<PagesEntry> | PagesEntry;
  buildRequestHeaders: (
    requestHeaders: Headers,
    middlewareRequestHeaders: Headers,
  ) => Headers | null;
  applyRouteHandlerMiddlewareContext: (
    response: Response,
    middlewareContext: AppMiddlewareContext,
    options?: MiddlewareResponseMergeOptions,
  ) => Response;
  /**
   * Returns the `__prerender_bypass` Set-Cookie header emitted by a
   * `draftMode().enable()`/`disable()` call inside middleware, if any. Reading
   * it clears it. Mirrors how App Router route handlers and page renders surface
   * the middleware-enabled draft cookie so the same flow works when the request
   * falls through to a Pages Router route.
   *
   * Note: this closes the draft-mode flow for production (Cloudflare Workers /
   * Node), where middleware runs inline in the same RSC handler context that
   * builds this fallback. In hybrid *dev*, middleware runs in a separate Vite
   * Pages SSR runner and `draftMode()` inside middleware is not yet permitted
   * there (it throws a scope error before any cookie is set), so this getter
   * returns `null` and no cookie is appended. That dev limitation is pre-existing
   * and tracked separately from #1520.
   */
  getDraftModeCookieHeader: () => string | null | undefined;
};

type RenderPagesFallbackOptions = {
  allowRscDocumentFallback?: boolean;
  appRouteMatch?: AppRouteMatch | null;
  /**
   * The build's render of a path a config rewrite moved, which the build
   * leaves to runtime: a dynamic page answers it without rendering, so its
   * getStaticPaths runs only for its own paths, as in `next build`.
   */
  discardsDynamicPageRender?: boolean;
  isDataRequest?: boolean;
  isRscRequest: boolean;
  initialResponseHeaders?: Headers;
  matchKind?: "dynamic" | "static";
  middlewareContext: AppMiddlewareContext;
  /** Raw (still percent-encoded) Pages route URL; defaults to `url.pathname`. */
  pathname?: string;
  pagesDataRequest?: Request | null;
  request: Request;
  /**
   * The basePath `request.url` still carries. The page renderer receives the
   * URL without it, as in the Pages Router pipeline, so `req.url` and `asPath`
   * leave it out like Next.js.
   */
  requestBasePath?: string;
  /** The shared cache entry answers every host; a request-time render is not stored. */
  sharedAcrossHosts?: boolean;
  /**
   * Patterns of `fallback: false` pages that rejected this path, which the
   * request owns across every call. Matching skips them, and a page that
   * rejects the path joins them while routing goes on to the next matching
   * route of either router, as in Next.js (`NoFallbackError`).
   */
  noFallbackRoutes?: Set<string>;
  /**
   * Return a rejection as the marked 404 instead of routing on, for the
   * request stage that dispatched this render to route on itself.
   */
  returnNoFallbackRejection?: boolean;
  url: URL;
};

function applyPagesMiddlewareContext(
  response: Response,
  middlewareContext: AppMiddlewareContext,
  isJsonDataRender: boolean,
): Response {
  if (!middlewareContext.headers && middlewareContext.status === null) {
    return response;
  }

  const middlewareHeaders: Record<string, string | string[]> = {};
  if (middlewareContext.headers) {
    for (const [key, value] of middlewareContext.headers) {
      // Only the page handler's own `fallback: false` rejection, and its own
      // /404 or `notFound` render, carry these internal markers; a copy
      // middleware staged must not turn an ordinary response into one (the
      // App request handler skips the outer policy for a `plain-text` one),
      // as the Pages request pipeline also ensures.
      if (
        key !== "set-cookie" &&
        key !== VINEXT_PAGES_NO_FALLBACK_HEADER &&
        key !== VINEXT_PAGES_NOT_FOUND_RENDER_HEADER
      ) {
        middlewareHeaders[key] = value;
      }
    }
    const cookies = middlewareContext.headers.getSetCookie();
    if (cookies.length > 0) {
      middlewareHeaders["set-cookie"] = cookies;
    }
  }

  // A page data response with a bodyless status (getServerSideProps set it)
  // keeps its JSON Content-Type, as in the Pages request pipeline and Next.js.
  return mergeHeaders(response, middlewareHeaders, middlewareContext.status ?? undefined, {
    keepOwnBodylessContentType: isJsonDataRender,
  });
}

/**
 * The Pages route `renderPagesFallback` renders for a raw (still
 * percent-encoded) route pathname, matched against the same tries without
 * rendering it. An entry with a handler but no matcher renders a path no App
 * route matches unless that render answers 404, so only the render can tell
 * whether Pages serves it, which `"indeterminate"` reports.
 */
export function matchPagesFallbackRoute(
  pagesEntry: PagesEntry,
  pathname: string,
  request: Request,
  // `fallback: false` pages that already rejected the path, which matching
  // skips as `renderPagesFallback` does.
  noFallbackRoutes?: ReadonlySet<string>,
): PagesRouteMatch | "indeterminate" | null {
  const isApiPathname = pathname.startsWith("/api/") || pathname === "/api";
  if (isApiPathname && typeof pagesEntry.matchApiRoute === "function") {
    return pagesEntry.matchApiRoute(pathname, request);
  }
  if (!isApiPathname && typeof pagesEntry.matchPageRoute === "function") {
    return noFallbackRoutes?.size
      ? pagesEntry.matchPageRoute(pathname, request, noFallbackRoutes)
      : pagesEntry.matchPageRoute(pathname, request);
  }
  const handler = isApiPathname ? pagesEntry.handleApiRoute : pagesEntry.renderPage;
  return typeof handler === "function" ? "indeterminate" : null;
}

/**
 * Fallback handler to route App Router requests to the Pages Router when no App Router route matches.
 */
export async function renderPagesFallback(
  options: RenderPagesFallbackOptions,
  dependencies: RenderPagesFallbackDependencies,
): Promise<Response | null> {
  const {
    allowRscDocumentFallback = false,
    appRouteMatch = null,
    discardsDynamicPageRender = false,
    isDataRequest = false,
    isRscRequest,
    initialResponseHeaders,
    matchKind,
    middlewareContext,
    pathname = options.url.pathname,
    pagesDataRequest = null,
    noFallbackRoutes,
    request,
    requestBasePath = "",
    returnNoFallbackRejection = false,
    sharedAcrossHosts = false,
    url,
  } = options;
  const {
    loadPagesEntry,
    buildRequestHeaders,
    applyRouteHandlerMiddlewareContext,
    getDraftModeCookieHeader,
  } = dependencies;

  if (isRscRequest && !allowRscDocumentFallback) return null;

  const pagesEntry = await loadPagesEntry();

  let pagesRequestHeaders = middlewareContext.requestHeaders
    ? buildRequestHeaders(request.headers, middlewareContext.requestHeaders)
    : null;
  // The App handler never hands the prerender step's 404 request to Pages,
  // not even after a rewrite that keeps its path, so a 404 marker here was
  // forwarded by a subrequest or set by middleware. Drop it, or the Pages
  // handler would treat a rewrite to the 404 path as a miss.
  if (hasPrerenderNotFoundMarker(pagesRequestHeaders ?? request.headers)) {
    pagesRequestHeaders = new Headers(pagesRequestHeaders ?? request.headers);
    pagesRequestHeaders.delete(VINEXT_PRERENDER_NOT_FOUND_HEADER);
  }

  // Matching only reads headers. Moving the body into a header-overriding
  // clone before a Pages route claims the request would leave it unusable for
  // the App Router when no Pages route matches.
  const matchRequest = pagesRequestHeaders
    ? new Request(request.url, { headers: pagesRequestHeaders, method: request.method })
    : request;
  const claimPagesRequest = (source: Request = request) =>
    pagesRequestHeaders ? cloneRequestWithHeaders(source, pagesRequestHeaders) : source;

  const queryIndex = pathname.indexOf("?");
  const pagesPathname = queryIndex === -1 ? pathname : pathname.slice(0, queryIndex);
  const pagesSearch = queryIndex === -1 ? url.search || "" : pathname.slice(queryIndex);
  // `pathname` is the raw Pages route identity, as in the Pages-only pipeline:
  // the route trie decodes dynamic captures once. Decoding it here would let
  // `/%66r/...` select the `fr` locale (and `/%61bout` select `/about`) after
  // middleware matched the encoded spelling, and decode dynamic params twice.
  const pagesUrl = pagesPathname + pagesSearch;
  if (pagesPathname.startsWith("/api/") || pagesPathname === "/api") {
    if (typeof pagesEntry.handleApiRoute !== "function") return null;
    const hasApiMatcher = typeof pagesEntry.matchApiRoute === "function";
    const apiMatch = hasApiMatcher
      ? (pagesEntry.matchApiRoute?.(pagesUrl, matchRequest) ?? null)
      : null;
    if (hasApiMatcher && apiMatch === null) return null;
    if (apiMatch !== null && matchKind === "static" && apiMatch.route.isDynamic) return null;
    if (apiMatch !== null && matchKind === "dynamic" && !apiMatch.route.isDynamic) return null;
    if (appRouteMatch !== null) {
      if (
        apiMatch === null ||
        !pagesRouteHasPriorityOverAppRoute(apiMatch.route, appRouteMatch.route)
      ) {
        return null;
      }
    }
    if (apiMatch !== null) {
      beginRouteCacheability("pages-api", apiMatch.route.pattern);
    }
    const executionContext = getRequestExecutionContext();
    const pagesRequest = claimPagesRequest();
    const apiArgs = [
      pagesRequest,
      pagesUrl,
      executionContext ?? undefined,
      executionContext?.trustedRevalidateOrigin,
      executionContext?.hostRuntime ?? "node",
    ] as const;
    const pagesApiResponse = await (initialResponseHeaders
      ? pagesEntry.handleApiRoute(...apiArgs, initialResponseHeaders)
      : pagesEntry.handleApiRoute(...apiArgs));
    // An edge API route's WebSocket upgrade cannot be rebuilt with headers.
    if (isWebSocketUpgradeResponse(pagesApiResponse)) return pagesApiResponse;
    const draftCookie = getDraftModeCookieHeader();
    // Only the page handler marks a /404 or `notFound` render; a copy the API
    // route or middleware set must not make the App request handler treat
    // this response as the plain-text 404. Only a response carrying a copy
    // loads the marker helpers.
    const apiResponse = applyDraftModeCookie(
      // A Node-runtime Pages API handler in Next.js writes to the response that
      // already holds middleware's headers, so its challenges replace
      // middleware's rather than joining them.
      applyRouteHandlerMiddlewareContext(pagesApiResponse, middlewareContext, {
        appendResponseChallenges: false,
      }),
      draftCookie,
    );
    if (!apiResponse.headers.has(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER)) return apiResponse;
    const { takePagesNotFoundRenderMarker } = await import("./pages-not-found-render.js");
    return takePagesNotFoundRenderMarker(apiResponse).response;
  }

  if (typeof pagesEntry.renderPage !== "function") return null;
  const renderPage = pagesEntry.renderPage;
  const hasPageMatcher = typeof pagesEntry.matchPageRoute === "function";
  let lastRejectedPattern: string | undefined;
  // With no Pages route left to answer, the last page that rejected the path
  // owns the request again, as the rejecting page's own 404 does in a Pages
  // app, until an App route that renders claims it.
  const passOn = (): null => {
    if (lastRejectedPattern !== undefined) {
      beginRouteCacheability("pages-page", lastRejectedPattern);
    }
    return null;
  };
  for (;;) {
    const pageMatch = hasPageMatcher
      ? ((noFallbackRoutes?.size
          ? pagesEntry.matchPageRoute?.(pagesUrl, matchRequest, noFallbackRoutes)
          : pagesEntry.matchPageRoute?.(pagesUrl, matchRequest)) ?? null)
      : null;
    if (hasPageMatcher && pageMatch === null) return passOn();
    if (pageMatch !== null && matchKind === "static" && pageMatch.route.isDynamic) return passOn();
    if (pageMatch !== null && matchKind === "dynamic" && !pageMatch.route.isDynamic)
      return passOn();
    if (
      appRouteMatch !== null &&
      (pageMatch === null ||
        !pagesRouteHasPriorityOverAppRoute(pageMatch.route, appRouteMatch.route))
    ) {
      return passOn();
    }
    if (pageMatch !== null) {
      // The bridge runs in the App request environment, while the Pages renderer
      // can use a separate module graph. Register ownership here so the outer
      // admission finalizer can apply the Pages manifest decision.
      beginRouteCacheability("pages-page", pageMatch.route.pattern);
      const runtimeDataKind = sharedAcrossHosts
        ? noFallbackRoutes?.size
          ? pagesEntry.getRuntimePageDataKind?.(pagesUrl, matchRequest, noFallbackRoutes)
          : pagesEntry.getRuntimePageDataKind?.(pagesUrl, matchRequest)
        : undefined;
      if (runtimeDataKind === "server" || runtimeDataKind === "initial") {
        // The build keeps the host in the key of a page that names getInitialProps,
        // or under a custom _app that does. One an imported wrapper attaches is only
        // seen here, after the key was chosen, and it can read the host this entry
        // is shared across, so the render isn't stored. It counts as dynamic, as
        // Next.js counts a getInitialProps page, so a Workers Cache probe of
        // the shared dispatch classifies it as one too.
        markRouteCacheabilityDynamic("getInitialProps render shares a cache entry across hosts");
      }
    }
    if (discardsDynamicPageRender && pageMatch?.route.isDynamic === true) {
      return new Response(null, { status: 200 });
    }
    const reportsNoFallback = noFallbackRoutes !== undefined && pageMatch !== null;
    // A page that may reject the path renders on a copy, so the route that
    // answers once routing resumes still receives the request body.
    const rendersOnCopy = reportsNoFallback && request.body !== null && !request.bodyUsed;
    const pagesRequest = claimPagesRequest(rendersOnCopy ? request.clone() : request);
    const renderRequestUrl = new URL(pagesDataRequest?.url ?? pagesRequest.url);
    if (!pagesDataRequest) {
      renderRequestUrl.pathname = stripBasePath(renderRequestUrl.pathname, requestBasePath);
    }
    const renderRequest =
      renderRequestUrl.href === pagesRequest.url
        ? pagesRequest
        : cloneRequestWithUrl(pagesRequest, renderRequestUrl.href);
    const renderArgs = [
      renderRequest,
      pagesUrl,
      {},
      getRequestExecutionContext() ?? undefined,
      middlewareContext.requestHeaders,
    ] as const;
    // Next.js's /404 page check counts a request as RSC when it had `RSC: 1`
    // before middleware or has it after (base-server.ts `handleRSCRequest`
    // only ever sets `isRSCRequest`), so the page handler gets that
    // classification when the render request's `RSC` header no longer says it.
    const renderHasRscHeader = renderRequest.headers.get("rsc") === "1";
    const pages404IsRscRequest = isRscRequest || renderHasRscHeader;
    const rscChanged = pages404IsRscRequest !== renderHasRscHeader;
    const renderOptions: PagesFallbackRenderOptions | undefined =
      isDataRequest || reportsNoFallback || rscChanged
        ? {
            ...(isDataRequest ? { isDataReq: true } : {}),
            ...(rscChanged ? { isRscRequest: pages404IsRscRequest } : {}),
            ...(reportsNoFallback
              ? {
                  reportNoFallback: true,
                  ...(noFallbackRoutes.size > 0 ? { noFallbackRoutes: [...noFallbackRoutes] } : {}),
                }
              : {}),
          }
        : undefined;
    // Next.js answers the locale-detection redirect before any page or
    // response cache (router-server.ts, `getLocaleRedirect`). The page handler
    // checks it too, but `renderPage` may dispatch to a shared response stage
    // that answers `/` from its cache without running the handler, so check it
    // here with the same inputs the handler would see.
    const localeRedirect = resolvePagesLocaleRedirect(
      pagesUrl,
      renderRequest,
      pagesEntry.vinextConfig?.i18n,
      pagesEntry.vinextConfig?.basePath,
      pagesEntry.vinextConfig?.trailingSlash,
    );
    const pagesRes =
      localeRedirect ??
      (await (initialResponseHeaders
        ? renderPage(...renderArgs, renderOptions, initialResponseHeaders)
        : renderOptions
          ? renderPage(...renderArgs, renderOptions)
          : renderPage(...renderArgs)));
    if (pagesRes.status === 404 && pageMatch === null) return passOn();
    if (
      reportsNoFallback &&
      pagesRes.status === 404 &&
      pagesRes.headers.get(VINEXT_PAGES_NO_FALLBACK_HEADER) ===
        pagesNoFallbackHeaderValue(pageMatch.route.pattern)
    ) {
      // Best effort: a tee branch's cancel settles only once the original the
      // next route reads is consumed too, so awaiting it would hang.
      if (!renderRequest.bodyUsed) void renderRequest.body?.cancel().catch(() => {});
      if (returnNoFallbackRejection) {
        // The request stage routes on with its own copy of the body.
        if (rendersOnCopy) void request.body?.cancel().catch(() => {});
        return pagesRes;
      }
      // Next.js routes the request on without the page, to the next matching
      // route of either router, then the remaining rewrites, then the App
      // not-found page. The rejecting page no longer owns the request.
      await pagesRes.body?.cancel();
      noFallbackRoutes.add(pageMatch.route.pattern);
      lastRejectedPattern = pageMatch.route.pattern;
      resetRouteCacheability();
      resetFrameworkRequestRoute();
      continue;
    }
    // The page answered on a copy, so nothing reads the original body, nor
    // the copy if the page left it unread.
    if (rendersOnCopy) {
      void request.body?.cancel().catch(() => {});
      if (!renderRequest.bodyUsed) void renderRequest.body?.cancel().catch(() => {});
    }
    // The page handler marks every render Next.js's base-server.ts `is404Page`
    // check applies to (a top-level /404 render that isn't a page data
    // request, or the 404 a getStaticProps or getServerSideProps `notFound`
    // answers with), and answers a subresource request for it with the
    // plain-text 404. Next.js sets that status and content type after
    // middleware's, so keep middleware's other headers only, as the Pages
    // request pipeline does. A render a response-stage cache stored from a
    // document request still carries the marker, which stays on the response
    // until the App request handler strips it, past any response stage this
    // bridge runs in. Next.js makes the check before the page runs and before
    // it answers a conditional request, so a marked render becomes the
    // plain-text 404 whatever the cache stored (its 304, or a stored redirect,
    // without its target). Only a marked render for a subresource request
    // loads the marker helpers.
    const notFoundRenderHelpers =
      pagesRes.headers.has(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER) &&
      isPages404SubresourceRequest(
        renderRequest.method,
        renderRequest.headers.get("sec-fetch-dest"),
        pages404IsRscRequest,
        false,
      )
        ? await import("./pages-not-found-render.js")
        : null;
    const notFoundRender = notFoundRenderHelpers?.readPagesNotFoundRender(pagesRes) ?? null;
    if (notFoundRenderHelpers && notFoundRender !== null) {
      const { pagesSubresourceNotFoundResponse, withoutStoredPagesRenderHeaders } =
        notFoundRenderHelpers;
      const merged = applyPagesMiddlewareContext(
        withoutStoredPagesRenderHeaders(pagesRes, notFoundRender),
        {
          ...middlewareContext,
          status: null,
        },
        // The body is replaced with the plain-text 404 below.
        false,
      );
      merged.body?.cancel().catch(() => {});
      // The App request handler strips the marker; `plain-text` tells it the
      // no-store Cache-Control is final, as Next.js sets it after middleware's.
      const headers = new Headers(merged.headers);
      headers.set(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER, "plain-text");
      return applyDraftModeCookie(
        pagesSubresourceNotFoundResponse(headers, renderRequest.method),
        getDraftModeCookieHeader(),
      );
    }
    // Next.js answers a getStaticProps or getServerSideProps `notFound` with
    // 404 after middleware's status (resolve-routes.ts, then pages-handler.ts
    // `res.statusCode = 404`), so a marked notFound render keeps its own, as
    // in the Pages request pipeline.
    const notFoundRenderMarker =
      pageMatch !== null && pageMatch.route.pattern !== "/404"
        ? pagesRes.headers.get(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER)
        : null;
    const isMarkedNotFoundRender =
      notFoundRenderMarker === "page" || notFoundRenderMarker === "plain-text";
    const response = applyDraftModeCookie(
      // Judged from the response, since an entry may have no matcher: `/500`
      // answers a data URL with its HTML document.
      applyPagesMiddlewareContext(
        pagesRes,
        isMarkedNotFoundRender ? { ...middlewareContext, status: null } : middlewareContext,
        isDataRequest && isNextDataJsonResponse(pagesRes),
      ),
      getDraftModeCookieHeader(),
    );
    return isLocaleRedirect(pagesRes) ? markLocaleRedirect(response) : response;
  }
}

/**
 * Append a middleware-emitted `__prerender_bypass` Set-Cookie header to a Pages
 * Router fallback response. Returns the response unchanged when there is no
 * draft cookie to add. App Router route handlers/page renders surface this same
 * cookie via `finalizeRouteHandlerResponse`/the page response builder; this
 * keeps draft-mode parity for requests that fall through to the Pages Router.
 */
function applyDraftModeCookie(
  response: Response,
  draftCookie: string | null | undefined,
): Response {
  if (!draftCookie) return response;
  const headers = new Headers(response.headers);
  headers.append("Set-Cookie", draftCookie);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
