/**
 * App Router prefetch policy resolution, shared by `<Link>` (`link.tsx`) and
 * `router.prefetch()` (`app-router-navigation.ts`).
 *
 * Decides, from the client prefetch route manifest
 * (`__VINEXT_LINK_PREFETCH_ROUTES__`), whether a prefetched RSC payload can be
 * cached for navigation reuse or must stay a learning-only / loading-shell
 * prefetch. Lives in `shims/internal/` because `link.tsx` is a `"use client"`
 * React module while `app-router-navigation.ts` must stay importable without React —
 * mirrors the layering of `internal/app-route-detection.ts`.
 */
import type { VinextLinkPrefetchRoute } from "../../client/vinext-next-data.js";
import {
  createRouteTrieCache,
  matchRouteWithTrie,
  matchRouteWithTrieRawPathname,
} from "../../routing/route-matching.js";
import { matchRoutePatternPrefix, matchRoutePatternRaw } from "../../routing/route-pattern.js";
import { decodePercentEncodedUnreserved, splitPathSegments } from "../../routing/utils.js";
import { stripBasePath } from "../../utils/base-path.js";

declare global {
  // Window is an ambient interface from lib.dom; interface merging is required
  // for this global browser hook.
  // oxlint-disable-next-line typescript-eslint/consistent-type-definitions
  interface Window {
    __VINEXT_LINK_PREFETCH_ROUTES__?: VinextLinkPrefetchRoute[];
  }
}

/** basePath from next.config.js, injected by the plugin at build time */
const __basePath: string = process.env.__NEXT_ROUTER_BASEPATH ?? "";

const linkPrefetchRouteTrieCache = createRouteTrieCache<VinextLinkPrefetchRoute>();
const ENCODED_PATH_DELIMITER_RE = /%(?:2f|5c)/i;

/**
 * How an App Router prefetch for a given href should behave: whether to issue
 * it at all, whether the response is reusable by a later navigation, and which
 * cache TTL family applies.
 */
export type AppRoutePrefetchPolicy = {
  cacheForNavigation: boolean;
  /**
   * How the dynamic stale-time signal affects this prefetch. Navigation data
   * takes it verbatim, explicit full prefetches fall back to the static window
   * only when it is zero, and loading shells ignore it because their contents
   * are static. "learning-only" keeps a dynamic render out of navigation reuse
   * and holds it for the static window instead.
   */
  dynamicStaleTime: "verbatim" | "full-prefetch" | "ignore" | "learning-only";
  fallbackTtl: "dynamic" | "static";
  prefetchShellFirst: boolean;
  /**
   * Also prefetch the route's head on its own (`prefetch-head`), since this
   * prefetch carries none a navigation can show.
   */
  prefetchesHead?: true;
  /**
   * No manifest route matches the href, so only the server resolves its route
   * (a middleware or proxy rewrite). Whether to prefetch the head is decided
   * from the path the server rendered for the loading shell.
   */
  routeResolvedByServer?: true;
  /**
   * The route renders dynamically (`rendersDynamically`), so the prefetch
   * never renders its page: an href with search params fetches the loading
   * shell instead of the page with empty search params.
   */
  rendersDynamically?: true;
  /** Fetch the route tree before the concrete page segment. */
  requiresRouteTreePrefetch?: true;
  shouldPrefetch: boolean;
};

function toSameOriginRouteHref(href: string): string | null {
  if (typeof window === "undefined") return null;

  let url: URL;
  try {
    url = new URL(href, window.location.href);
  } catch {
    return null;
  }

  if (url.origin !== window.location.origin) return null;

  // The canonical pathname, as the server routes it: `/%70hotos/1` is `/photos/1`.
  const pathname = decodePercentEncodedUnreserved(url.pathname);
  return `${stripBasePath(pathname, __basePath)}${url.search}`;
}

/** Href that cannot be prefetched: no request, nothing reusable. */
const NO_APP_ROUTE_PREFETCH: AppRoutePrefetchPolicy = {
  cacheForNavigation: false,
  dynamicStaleTime: "verbatim",
  fallbackTtl: "static",
  prefetchShellFirst: false,
  shouldPrefetch: false,
};

/**
 * Same-origin href that no manifest route matches. A middleware or proxy
 * rewrite can still map it onto a page at request time, which only the server
 * knows. Next.js's Link has no route manifest and always asks the server,
 * which applies the rewrite and names the rendered path in
 * `x-nextjs-rewritten-path` (`getRenderedPathname` in `client/route-params`).
 * The route is unknown here, so the prefetch is a learning-only loading shell.
 */
const UNMATCHED_APP_ROUTE_PREFETCH: AppRoutePrefetchPolicy = {
  cacheForNavigation: false,
  dynamicStaleTime: "ignore",
  fallbackTtl: "static",
  prefetchShellFirst: false,
  routeResolvedByServer: true,
  shouldPrefetch: true,
};

export function canAutoPrefetchFullAppRoute(href: string): boolean {
  return resolveAutoAppRoutePrefetch(href).cacheForNavigation;
}

/**
 * Whether the page the href renders is dynamic. Under an interception context
 * that one of the route's intercepting pages matches, that page renders
 * instead, and Next.js classifies it as its own route. When several match,
 * any dynamic one counts. The intercepted response also renders the route the
 * context resolves to, which can be a dynamic descendant of the intercept's
 * source, so that route counts too.
 */
function resolveRendersDynamically(
  routes: VinextLinkPrefetchRoute[],
  route: VinextLinkPrefetchRoute,
  interceptionContext: string | null,
  pathname: string,
): boolean {
  if (interceptionContext !== null && route.intercepts) {
    // Raw segments of the canonical target and context, as the server's
    // intercept gate matches them: unreserved escapes are already decoded, and
    // a reserved one such as `%2F` is never a separator.
    const pathParts = splitPathSegments(pathname);
    const contextParts = splitPathSegments(interceptionContext);
    const matching = route.intercepts.filter(
      (intercept) =>
        matchRoutePatternRaw(pathParts, intercept.targetPatternParts) !== null &&
        matchRoutePatternPrefix(contextParts, intercept.sourcePatternParts),
    );
    if (matching.length > 0) {
      return (
        matching.some((intercept) => intercept.rendersDynamically === true) ||
        matchRouteWithTrieRawPathname(interceptionContext, routes, linkPrefetchRouteTrieCache)
          ?.route.rendersDynamically === true
      );
    }
  }
  return route.rendersDynamically === true;
}

/**
 * `interceptionContext` is the prefetch's interception context
 * (`getPrefetchInterceptionContext`).
 */
export function resolveAutoAppRoutePrefetch(
  href: string,
  interceptionContext: string | null = null,
): AppRoutePrefetchPolicy {
  if (typeof window === "undefined") return NO_APP_ROUTE_PREFETCH;

  const routes = window.__VINEXT_LINK_PREFETCH_ROUTES__;
  if (!routes) return NO_APP_ROUTE_PREFETCH;

  const routeHref = toSameOriginRouteHref(href);
  if (routeHref === null) return NO_APP_ROUTE_PREFETCH;

  const match = matchRouteWithTrie(routeHref, routes, linkPrefetchRouteTrieCache);
  const isExport =
    process.env.NODE_ENV === "production" && process.env.__NEXT_CONFIG_OUTPUT === "export";
  // An export build has no server to run a rewrite, so an unmatched href
  // has no artifact to fetch.
  if (!match) return isExport ? NO_APP_ROUTE_PREFETCH : UNMATCHED_APP_ROUTE_PREFETCH;

  // Export builds only emit one full-route Flight artifact per pathname; they
  // have no server that can produce loading-shell, route-tree, or per-segment
  // variants. Reuse that full payload for every matched App route prefetch.
  if (isExport) {
    return resolveFullAppRoutePrefetch();
  }

  const route = match.route;
  const requiresRouteTreePrefetch =
    String(process.env.__NEXT_CACHE_COMPONENTS) === "true" && route.hasRootParams === true;
  // A search-param href renders query-specific output, so its payload can only
  // ever be a shell — never reusable by a navigation to the same route.
  const routeUrl = new URL(routeHref, "http://vinext.local");
  const hasSearchParams = routeUrl.search !== "";
  // A Cache Components dynamic href with an encoded path delimiter must stay
  // in the learning-only Segment Cache. The server decodes the param while the
  // client cache key retains its encoded spelling; publishing that payload for
  // navigation reuse would make the two segment identities disagree. A
  // root-level dynamic route also stays learning-only: Next's unencoded control
  // for this case still performs a dynamic request during navigation. Ordinary
  // prefixed dynamic hrefs do not have either constraint and remain reusable.
  //
  // Next.js parity:
  // test/e2e/app-dir/segment-cache/encoded-slash-params/encoded-slash-params.test.ts
  const isFullyDynamicRootRoute =
    route.patternParts.length === 1 && route.patternParts[0]?.startsWith(":");
  const hasCacheComponentsLearningOnlyDynamicPath =
    route.isDynamic &&
    String(process.env.__NEXT_CACHE_COMPONENTS) === "true" &&
    (ENCODED_PATH_DELIMITER_RE.test(routeUrl.pathname) ||
      (isFullyDynamicRootRoute && !requiresRouteTreePrefetch));
  // Next.js's automatic prefetch of a route it renders dynamically never
  // renders the page. It stops at the nearest loading boundary below the shared
  // layout, or sends only the route tree when there is none
  // (`walkTreeWithFlightRouterState`), and keeps that for `staleTimes.static`.
  // The loading shell is vinext's equivalent. A full prefetch would render the
  // page for a payload that is only fresh for `staleTimes.dynamic` (0 by
  // default).
  const rendersDynamically = resolveRendersDynamically(
    routes,
    route,
    // The server canonicalizes the interception-context header the same way.
    interceptionContext === null ? null : decodePercentEncodedUnreserved(interceptionContext),
    routeUrl.pathname,
  );
  const cacheForNavigation =
    !hasSearchParams &&
    !hasCacheComponentsLearningOnlyDynamicPath &&
    (requiresRouteTreePrefetch ||
      (!route.canPrefetchLoadingShell &&
        route.requiresDynamicNavigationRequest !== true &&
        !rendersDynamically));
  // Next.js's legacy prefetch of such a route always fetches the head with a
  // full prefetch, whose segments only get the loading-boundary prefetch: "The
  // head always uses the legacy full prefetch: it has no loading boundary, so
  // a loading-boundary request would skip it" (scheduler.ts). A loading shell
  // that renders a loading boundary carries the head already, as Next.js's
  // single request for both does. One without a boundary carries only the
  // route, so the head takes a request of its own, as Next.js's `metadata-only`
  // request when the head is all a prefetch still needs
  // (`fetchSegmentPrefetchesUsingRuntimeRequest` in segment-cache/cache.ts).
  const prefetchesHead =
    !cacheForNavigation &&
    rendersDynamically &&
    !route.canPrefetchLoadingShell &&
    String(process.env.__NEXT_CACHE_COMPONENTS) !== "true";
  return {
    // Vinext does not yet have Next.js's per-segment runtime-prefetch hints.
    // Routes with loading boundaries prefetch a shell first so navigation can
    // commit loading.js immediately. Other routes that may be static can be
    // cached for navigation unless their active parallel branches must be
    // derived from the click-time target tree.
    cacheForNavigation,
    // Without Cache Components, Next.js's automatic prefetch of a route it
    // renders dynamically never carries the page (see above). A full prefetch
    // of a route that turns out dynamic while rendering, which the build can't
    // classify, is kept the same way: never reused by a navigation, and fresh
    // for the static period.
    dynamicStaleTime: !cacheForNavigation
      ? "ignore"
      : String(process.env.__NEXT_CACHE_COMPONENTS) === "true"
        ? "verbatim"
        : "learning-only",
    fallbackTtl: "static",
    prefetchShellFirst: requiresRouteTreePrefetch || hasSearchParams || !route.isDynamic,
    ...(prefetchesHead ? { prefetchesHead: true } : {}),
    ...(rendersDynamically ? { rendersDynamically: true } : {}),
    ...(requiresRouteTreePrefetch ? { requiresRouteTreePrefetch: true } : {}),
    shouldPrefetch: true,
  };
}

export function resolveFullAppRoutePrefetch(): AppRoutePrefetchPolicy {
  return {
    cacheForNavigation: true,
    dynamicStaleTime: "full-prefetch",
    fallbackTtl: "static",
    prefetchShellFirst: true,
    shouldPrefetch: true,
  };
}
