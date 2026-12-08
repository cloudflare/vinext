import type { AppMiddlewareContext } from "./app-middleware.js";
import type { EdgeApiExecutionRuntime } from "./edge-api-runtime.js";
import type { MiddlewareResponseMergeOptions } from "./middleware-response-headers.js";
import {
  beginRouteCacheability,
  markRouteCacheabilityDynamic,
  resetRouteCacheability,
} from "vinext/shims/cacheability-classification";
import { getRequestExecutionContext } from "vinext/shims/request-context";
import { pagesRouteHasPriorityOverAppRoute } from "./hybrid-route-priority.js";
import { isLocaleRedirect, markLocaleRedirect } from "./pages-i18n.js";
import type { RuntimePagesDataKind } from "./pages-route-data-kind.js";
import { cloneRequestWithHeaders, cloneRequestWithUrl } from "./request-pipeline.js";
import {
  VINEXT_PAGES_NO_FALLBACK_HEADER,
  VINEXT_PAGES_NOT_FOUND_HEADER,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
} from "./headers.js";
import { pagesNoFallbackHeaderValue } from "./pages-no-fallback.js";
import { resetFrameworkRequestRoute } from "./request-tracing.js";
import { stripInheritedResponseStageCookies } from "./response-stage-policy.js";
import { mergeHeaders } from "./worker-utils.js";
import { stripBasePath } from "../utils/base-path.js";
import { isWebSocketUpgradeResponse } from "./websocket-upgrade-response.js";
import { mergeMiddlewareResponseHeaders } from "./middleware-response-headers.js";
import { applyRouteHandlerMiddlewareContext as applyMiddlewareHeadersToResponse } from "./app-route-handler-middleware-context.js";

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
    middlewareResponseHeaders?: Headers,
  ) => Promise<Response> | Response;
  matchApiRoute?: (url: string, request: Request) => PagesRouteMatch | null;
  matchPageRoute?: (
    url: string,
    request: Request,
    excludedPatterns?: ReadonlySet<string>,
  ) => PagesRouteMatch | null;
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
  /** Middleware's Set-Cookie values among the render's initial headers. */
  middlewareSetCookies?: readonly string[];
  /** Patterns of `fallback: false` pages that rejected this path; matching skips them. */
  noFallbackRoutes?: readonly string[];
  /** Answer a `fallback: false` rejection with the marked 404, so routing can go on. */
  reportNoFallback?: boolean;
  /**
   * Mark a document notFound 404 so the App Router can render its not-found in
   * its place (see VINEXT_PAGES_NOT_FOUND_HEADER).
   */
  markNotFound?: boolean;
  /** Render the 404 page without matching the URL, for the prerender's not-found endpoint. */
  notFoundPage?: boolean;
  originalUrl?: string;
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
): Response {
  if (!middlewareContext.headers && middlewareContext.status === null) {
    return response;
  }

  const middlewareHeaders: Record<string, string | string[]> = {};
  if (middlewareContext.headers) {
    for (const [key, value] of middlewareContext.headers) {
      const lowerKey = key.toLowerCase();
      // Only the Pages renderer may mark its notFound 404 for the App Router,
      // and only the page handler's own `fallback: false` rejection carries
      // the no-fallback marker; a copy middleware staged must not turn an
      // ordinary 404 into one, as the Pages request pipeline also ensures.
      if (lowerKey === VINEXT_PAGES_NOT_FOUND_HEADER) continue;
      // Nor may middleware forge the prerender's render error marker.
      if (lowerKey === VINEXT_PRERENDER_RENDER_ERROR_HEADER) continue;
      if (key !== "set-cookie" && key !== VINEXT_PAGES_NO_FALLBACK_HEADER) {
        middlewareHeaders[key] = value;
      }
    }
    const cookies = middlewareContext.headers.getSetCookie();
    if (cookies.length > 0) {
      middlewareHeaders["set-cookie"] = cookies;
    }
  }

  return mergeHeaders(response, middlewareHeaders, middlewareContext.status ?? undefined);
}

/**
 * Compose request-stage middleware headers onto a Pages API response returned
 * by a response stage. The stage's API route already applied them per runtime
 * (before a Node handler ran, ahead of an edge handler's) and removed the
 * inherited cookies, so only headers the response lacks (for example on a
 * stage protocol error) and middleware's cookies, ahead of the response's
 * own, are re-added here.
 */
export function applyMiddlewareHeadersToStagedPagesApiResponse(
  response: Response,
  middlewareHeaders: Headers | null | undefined,
): Response {
  if (!middlewareHeaders) return response;
  const missingHeaders = new Headers();
  for (const [name, value] of middlewareHeaders) {
    if (name.toLowerCase() !== "set-cookie" && !response.headers.has(name)) {
      missingHeaders.set(name, value);
    }
  }
  for (const cookie of middlewareHeaders.getSetCookie())
    missingHeaders.append("Set-Cookie", cookie);
  return applyMiddlewareHeadersToResponse(response, { headers: missingHeaders, status: null });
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
): PagesRouteMatch | "indeterminate" | null {
  const isApiPathname = pathname.startsWith("/api/") || pathname === "/api";
  const matchRoute = isApiPathname ? pagesEntry.matchApiRoute : pagesEntry.matchPageRoute;
  if (typeof matchRoute === "function") return matchRoute(pathname, request);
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

  const pagesRequestHeaders = middlewareContext.requestHeaders
    ? buildRequestHeaders(request.headers, middlewareContext.requestHeaders)
    : null;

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
    // Next.js writes middleware response headers onto the Node response before
    // a Pages API handler runs, so the handler's own setHeader() replaces them.
    // The API route installs them itself (and appends an edge handler's after
    // them); only middleware's status is applied here.
    let middlewareResponseHeaders: Headers | undefined;
    if (middlewareContext.headers) {
      middlewareResponseHeaders = new Headers();
      mergeMiddlewareResponseHeaders(middlewareResponseHeaders, middlewareContext.headers);
    }
    const pagesApiResponse = await (initialResponseHeaders || middlewareResponseHeaders
      ? pagesEntry.handleApiRoute(...apiArgs, initialResponseHeaders, middlewareResponseHeaders)
      : pagesEntry.handleApiRoute(...apiArgs));
    // An edge API route's WebSocket upgrade cannot be rebuilt with headers.
    if (isWebSocketUpgradeResponse(pagesApiResponse)) return pagesApiResponse;
    const draftCookie = getDraftModeCookieHeader();
    return applyDraftModeCookie(
      applyRouteHandlerMiddlewareContext(pagesApiResponse, { ...middlewareContext, headers: null }),
      draftCookie,
    );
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
    // A document request is marked; a data request keeps its JSON notFound.
    const marksNotFound = !isDataRequest && !pagesDataRequest;
    const renderOptions: PagesFallbackRenderOptions | undefined =
      isDataRequest || reportsNoFallback || marksNotFound
        ? {
            ...(isDataRequest ? { isDataReq: true } : {}),
            ...(marksNotFound ? { markNotFound: true } : {}),
            ...(reportsNoFallback
              ? {
                  reportNoFallback: true,
                  ...(noFallbackRoutes.size > 0 ? { noFallbackRoutes: [...noFallbackRoutes] } : {}),
                }
              : {}),
          }
        : undefined;
    // Like Next.js, the page's `res` starts with middleware's cookies, so its
    // setHeader("Set-Cookie") keeps them first and dedupes against them. They
    // are removed again here, and applyPagesMiddlewareContext() merges them.
    const middlewareSetCookies = middlewareContext.headers?.getSetCookie() ?? [];
    let pagesRes: Response;
    if (middlewareSetCookies.length > 0) {
      const middlewareCookieHeaders = new Headers();
      for (const cookie of middlewareSetCookies) {
        middlewareCookieHeaders.append("Set-Cookie", cookie);
      }
      const renderHeaders = new Headers(initialResponseHeaders);
      for (const cookie of middlewareSetCookies) renderHeaders.append("Set-Cookie", cookie);
      pagesRes = stripInheritedResponseStageCookies(
        await renderPage(...renderArgs, { ...renderOptions, middlewareSetCookies }, renderHeaders),
        middlewareCookieHeaders,
      );
    } else {
      pagesRes = await (initialResponseHeaders
        ? renderPage(...renderArgs, renderOptions, initialResponseHeaders)
        : renderOptions
          ? renderPage(...renderArgs, renderOptions)
          : renderPage(...renderArgs));
    }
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
    const response = applyDraftModeCookie(
      applyPagesMiddlewareContext(pagesRes, middlewareContext),
      getDraftModeCookieHeader(),
    );
    return isLocaleRedirect(pagesRes) ? markLocaleRedirect(response) : response;
  }
}

/**
 * Render a hybrid build's Pages Router 404 page (`pages/404`, else `_error`)
 * for `pagesUrl` without matching it, for the prerender's not-found endpoint.
 */
export async function renderPagesNotFound(
  pagesEntry: PagesEntry,
  request: Request,
  pagesUrl: string,
): Promise<Response> {
  if (typeof pagesEntry.renderPage !== "function") {
    return new Response("This page could not be found", { status: 404 });
  }
  return pagesEntry.renderPage(
    request,
    pagesUrl,
    {},
    getRequestExecutionContext() ?? undefined,
    null,
    { notFoundPage: true, originalUrl: pagesUrl },
  );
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
