import type { AppMiddlewareContext } from "./app-middleware.js";
import type { EdgeApiExecutionRuntime } from "./edge-api-runtime.js";
import type { MiddlewareResponseMergeOptions } from "./middleware-response-headers.js";
import {
  beginRouteCacheability,
  markRouteCacheabilityDynamic,
} from "vinext/shims/cacheability-classification";
import { getRequestExecutionContext } from "vinext/shims/request-context";
import { pagesRouteHasPriorityOverAppRoute } from "./hybrid-route-priority.js";
import { isLocaleRedirect, markLocaleRedirect } from "./pages-i18n.js";
import type { RuntimePagesDataKind } from "./pages-route-data-kind.js";
import { cloneRequestWithHeaders, cloneRequestWithUrl } from "./request-pipeline.js";
import { VINEXT_PAGES_NOT_FOUND_HEADER, VINEXT_PRERENDER_NOT_FOUND_HEADER } from "./headers.js";
import { hasPrerenderNotFoundMarker } from "./prerender-not-found.js";
import { mergeHeaders } from "./worker-utils.js";
import { stripBasePath } from "../utils/base-path.js";
import { isWebSocketUpgradeResponse } from "./websocket-upgrade-response.js";

export type PagesEntry = {
  getRuntimePageDataKind?: (url: string, request: Request) => RuntimePagesDataKind;
  handleApiRoute?: (
    request: Request,
    url: string,
    ctx: unknown,
    trustedRevalidateOrigin: string | undefined,
    edgeRuntime: EdgeApiExecutionRuntime,
    initialResponseHeaders?: Headers,
  ) => Promise<Response> | Response;
  matchApiRoute?: (url: string, request: Request) => PagesRouteMatch | null;
  matchPageRoute?: (url: string, request: Request) => PagesRouteMatch | null;
  renderPage?: (
    request: Request,
    url: string,
    query: Record<string, unknown>,
    parsedUrl: unknown,
    middlewareRequestHeaders?: Headers | null,
    options?: { isDataReq?: boolean; markNotFound?: boolean },
    initialResponseHeaders?: Headers,
  ) => Promise<Response> | Response;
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
      // Only the Pages renderer may mark its notFound 404 for the App Router.
      if (lowerKey === VINEXT_PAGES_NOT_FOUND_HEADER) continue;
      if (lowerKey !== "set-cookie") {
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
    request,
    requestBasePath = "",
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
  const claimPagesRequest = () =>
    pagesRequestHeaders ? cloneRequestWithHeaders(request, pagesRequestHeaders) : request;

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
    return applyDraftModeCookie(
      // A Node-runtime Pages API handler in Next.js writes to the response that
      // already holds middleware's headers, so its challenges replace
      // middleware's rather than joining them.
      applyRouteHandlerMiddlewareContext(pagesApiResponse, middlewareContext, {
        appendResponseChallenges: false,
      }),
      draftCookie,
    );
  }

  if (typeof pagesEntry.renderPage !== "function") return null;
  const hasPageMatcher = typeof pagesEntry.matchPageRoute === "function";
  const pageMatch = hasPageMatcher
    ? (pagesEntry.matchPageRoute?.(pagesUrl, matchRequest) ?? null)
    : null;
  if (hasPageMatcher && pageMatch === null) return null;
  if (pageMatch !== null && matchKind === "static" && pageMatch.route.isDynamic) return null;
  if (pageMatch !== null && matchKind === "dynamic" && !pageMatch.route.isDynamic) return null;
  if (
    appRouteMatch !== null &&
    (pageMatch === null || !pagesRouteHasPriorityOverAppRoute(pageMatch.route, appRouteMatch.route))
  ) {
    return null;
  }
  if (pageMatch !== null) {
    // The bridge runs in the App request environment, while the Pages renderer
    // can use a separate module graph. Register ownership here so the outer
    // admission finalizer can apply the Pages manifest decision.
    beginRouteCacheability("pages-page", pageMatch.route.pattern);
    const runtimeDataKind = sharedAcrossHosts
      ? pagesEntry.getRuntimePageDataKind?.(pagesUrl, matchRequest)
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
  const pagesRequest = claimPagesRequest();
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
  const pagesRes = isDataRequest
    ? await (initialResponseHeaders
        ? pagesEntry.renderPage(...renderArgs, { isDataReq: true }, initialResponseHeaders)
        : pagesEntry.renderPage(...renderArgs, { isDataReq: true }))
    : pagesDataRequest
      ? await (initialResponseHeaders
          ? pagesEntry.renderPage(...renderArgs, undefined, initialResponseHeaders)
          : pagesEntry.renderPage(...renderArgs))
      : // A document notFound is marked so the App Router can render its
        // not-found in its place (see VINEXT_PAGES_NOT_FOUND_HEADER).
        await (initialResponseHeaders
          ? pagesEntry.renderPage(...renderArgs, { markNotFound: true }, initialResponseHeaders)
          : pagesEntry.renderPage(...renderArgs, { markNotFound: true }));
  if (pagesRes.status === 404 && pageMatch === null) return null;
  const response = applyDraftModeCookie(
    applyPagesMiddlewareContext(pagesRes, middlewareContext),
    getDraftModeCookieHeader(),
  );
  return isLocaleRedirect(pagesRes) ? markLocaleRedirect(response) : response;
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
