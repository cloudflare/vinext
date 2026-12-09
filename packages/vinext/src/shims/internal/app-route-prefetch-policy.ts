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
import type {
  VinextLinkPrefetchIntercept,
  VinextLinkPrefetchRoute,
} from "../../client/vinext-next-data.js";
import {
  createRouteTrieCache,
  matchRouteWithTrie,
  matchRouteWithTrieRawPathname,
} from "../../routing/route-matching.js";
import { matchRoutePatternPrefix, matchRoutePatternRaw } from "../../routing/route-pattern.js";
import { decodePercentEncodedUnreserved, splitPathSegments } from "../../routing/utils.js";
import { stripBasePath } from "../../utils/base-path.js";
import type { PrefetchedRouteTree } from "./app-prefetched-route-tree.js";
import {
  SEGMENT_CACHE_ROUTE_TREE_READER,
  type SegmentCacheRouteTreeReaderScope,
} from "./segment-cache-route-tree-reader.js";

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
   * The route renders dynamically (`rendersDynamically`), so the prefetch
   * never renders its page: an href with search params fetches the loading
   * shell instead of the page with empty search params.
   */
  rendersDynamically?: true;
  /** Fetch the route tree before the concrete page segment. */
  requiresRouteTreePrefetch?: true;
  shouldPrefetch: boolean;
  /**
   * Fetch the Cache Components page's static shell. It's reused by a
   * navigation only when it holds the whole page; otherwise a navigation
   * shows it while the page renders.
   */
  staticShell?: true;
  /**
   * With `staticShell`, how far a Partial Prefetching route's prefetch goes:
   * its App Shell, or its prefetch rendered for the request up to the
   * prefetch or navigation stage. Unset for the static shell.
   */
  prefetchStage?: "shell" | "prefetch" | "navigation";
  /**
   * With `staticShell`, a segment's `unstable_instant` asks for a runtime
   * prefetch, so the server renders the shell for the request instead of
   * serving the stored one (`prefetchesAtRuntime` in
   * server/app-page-static-shell-prefetch.ts). A Partial Prefetching route's
   * App Shell also asks for one when its route tree's `ShouldAttemptStaticShell`
   * hint is unset.
   */
  prefetchesAtRuntime?: true;
  /**
   * With a `prefetch` or `navigation` stage, the route tree's
   * `ShouldAttemptStaticPrefetch` hint is set: the build's prerender read no
   * request data before that stage, so the prefetch is a static request
   * first, and a runtime one only when its response asks for it (Next.js's
   * scheduler.ts:1158-1171, 2300-2334).
   */
  staticPrefetchAttempt?: true;
};

/**
 * Whether the prefetch sends a static request first and follows it with a
 * runtime one only when the response reports a hole for request data
 * (`fetchAppShellWithRuntimeFallback`), as Next.js's scheduler decides per
 * stage: the App Shell on `ShouldAttemptStaticShell`, a deeper stage on
 * `ShouldAttemptStaticPrefetch` (scheduler.ts:1158-1171).
 */
export function attemptsStaticRequestFirst(policy: AppRoutePrefetchPolicy): boolean {
  if (policy.staticShell !== true) return false;
  switch (policy.prefetchStage) {
    case "shell":
      return policy.prefetchesAtRuntime !== true;
    case "prefetch":
    case "navigation":
      return policy.staticPrefetchAttempt === true;
    case undefined:
      return false;
    default:
      policy.prefetchStage satisfies never;
      return false;
  }
}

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
  shouldPrefetch: true,
};

/** Next.js's `PrefetchHint.ShouldAttemptStaticShell` (shared/lib/app-router-types.ts). */
const PREFETCH_HINT_SHOULD_ATTEMPT_STATIC_SHELL = 0b100000000000000;
/** Next.js's `PrefetchHint.ShouldAttemptStaticPrefetch` (shared/lib/app-router-types.ts:295). */
const PREFETCH_HINT_SHOULD_ATTEMPT_STATIC_PREFETCH = 0b1000000000000000;

/**
 * Whether the route's tree says its App Shell needs a runtime request: the
 * build's prerender of its App Shell stage read request data, so the server
 * left `ShouldAttemptStaticShell` unset (Next.js's scheduler reads the same
 * bit, `pingSegmentInCacheComponentsTree`). The server stamps it on every
 * node, so the root's is the route's. Unknown until the route's tree is
 * cached: the static attempt goes first then, and its response's
 * `needsRuntimeRequest` still sends the runtime request
 * (`fetchAppShellWithRuntimeFallback`).
 */
function isAppShellStaticAttemptRuled(href: string): boolean {
  const tree = readCachedRouteTree(href);
  return tree !== null && (tree.prefetchHints & PREFETCH_HINT_SHOULD_ATTEMPT_STATIC_SHELL) === 0;
}

/**
 * Whether the route's tree says a prefetch past the App Shell can be served
 * statically: the build's prerender read no request data (session or URL
 * data) before the prefetch stage, so Next.js's Speculative phase tries a
 * static request before a runtime one (dynamic-rendering-utils.ts:401-480,
 * stamped on every node by collect-segment-data.tsx:418-424). Unlike the App
 * Shell's, an unknown tree doesn't try: without the build's word, the runtime
 * prefetch is the one that's sure to hold the stage's content.
 */
function isStaticPrefetchAttemptHinted(href: string): boolean {
  const tree = readCachedRouteTree(href);
  return tree !== null && (tree.prefetchHints & PREFETCH_HINT_SHOULD_ATTEMPT_STATIC_PREFETCH) !== 0;
}

/**
 * The href's route tree, if the segment cache holds its route entry. Entries
 * are keyed by the browser URL, basePath included, as the prefetch that
 * fetched the tree requested it.
 */
function readCachedRouteTree(href: string): PrefetchedRouteTree | null {
  if (typeof window === "undefined") return null;
  // The segment cache publishes its lookup when its module loads (with the
  // App Router runtime). The policy is also in the Pages Router's Link graph,
  // which must not import the segment cache and the AppElements codec behind
  // it; until that module loads, no tree is cached.
  const reader = (globalThis as SegmentCacheRouteTreeReaderScope)[SEGMENT_CACHE_ROUTE_TREE_READER];
  if (reader === undefined) return null;
  const url = new URL(href, window.location.href);
  return reader({ nextUrl: null, pathname: url.pathname, search: url.search });
}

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
  const matching = findActiveIntercepts(route, interceptionContext, pathname);
  if (interceptionContext !== null && matching.length > 0) {
    return (
      matching.some((intercept) => intercept.rendersDynamically === true) ||
      matchRouteWithTrieRawPathname(interceptionContext, routes, linkPrefetchRouteTrieCache)?.route
        .rendersDynamically === true
    );
  }
  return route.rendersDynamically === true;
}

/** The route's intercepting pages that the interception context renders instead. */
function findActiveIntercepts(
  route: VinextLinkPrefetchRoute,
  interceptionContext: string | null,
  pathname: string,
): VinextLinkPrefetchIntercept[] {
  if (interceptionContext === null || !route.intercepts) return [];
  // Raw segments, as the server's intercept gate matches the still-encoded
  // target and source: `/%70hotos/1` isn't `/photos/:id`, and `/%61dmin`
  // doesn't claim an `/admin` intercept.
  const pathParts = splitPathSegments(pathname);
  const contextParts = splitPathSegments(interceptionContext);
  return route.intercepts.filter(
    (intercept) =>
      matchRoutePatternRaw(pathParts, intercept.targetPatternParts) !== null &&
      matchRoutePatternPrefix(contextParts, intercept.sourcePatternParts),
  );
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
  if (!match) {
    if (isExport) return NO_APP_ROUTE_PREFETCH;
    // With Cache Components, Next.js prefetches the static shell of whatever
    // page the rewrite renders, so the prefetch holds that page's Suspense
    // fallbacks. A loading shell stops at a loading.tsx and carries no page
    // without one. The shell stays keyed to this URL: it never seeds another
    // URL's prefetch or a route prediction, as the client can't tell which
    // route rendered it (test/e2e/app-dir/segment-cache/
    // optimistic-routing-rewrite-detection-regression).
    return interceptionContext === null &&
      process.env.NODE_ENV === "production" &&
      String(process.env.__NEXT_CACHE_COMPONENTS) === "true"
      ? { ...UNMATCHED_APP_ROUTE_PREFETCH, staticShell: true }
      : UNMATCHED_APP_ROUTE_PREFETCH;
  }
  // Document-only entries are route handlers: an RSC prefetch would run the
  // handler and download its body, which a navigation can never reuse.
  if (match.route.documentOnly === true) return NO_APP_ROUTE_PREFETCH;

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
  //
  // Only the encoded delimiter keeps the static shell out too: the shell is
  // keyed like any other payload. A root-level route still prefetches its
  // static shell, which no navigation reuses as the page, as Next.js does
  // (test/e2e/app-dir/segment-cache/optimistic-routing-rewrite-detection-regression
  // reads the root-level [teamSlug] page's Suspense fallback from it).
  const isFullyDynamicRootRoute =
    route.patternParts.length === 1 && route.patternParts[0]?.startsWith(":");
  const hasCacheComponentsEncodedPathDelimiter =
    route.isDynamic &&
    String(process.env.__NEXT_CACHE_COMPONENTS) === "true" &&
    ENCODED_PATH_DELIMITER_RE.test(routeUrl.pathname);
  const hasCacheComponentsLearningOnlyDynamicPath =
    hasCacheComponentsEncodedPathDelimiter ||
    (route.isDynamic &&
      String(process.env.__NEXT_CACHE_COMPONENTS) === "true" &&
      isFullyDynamicRootRoute &&
      !requiresRouteTreePrefetch);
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
  // The page's static shell never renders search params, so an href with a
  // query string can prefetch the shell too, but not the page itself.
  const canPrefetchPageShell =
    !hasCacheComponentsEncodedPathDelimiter && (requiresRouteTreePrefetch || !rendersDynamically);
  const canPrefetchPage =
    !hasSearchParams && !hasCacheComponentsLearningOnlyDynamicPath && canPrefetchPageShell;
  // A dynamic route's active parallel branches come from the click-time target
  // tree, so a navigation can't reuse a full render of its page. A page under
  // a loading boundary prefetches its loading shell instead, so a navigation
  // can commit loading.js at once.
  const isReusablePage =
    canPrefetchPage &&
    (requiresRouteTreePrefetch ||
      (route.requiresDynamicNavigationRequest !== true && !route.canPrefetchLoadingShell));
  // Like Next.js, a Cache Components build prefetches a page's static shell,
  // so the prefetch never renders the page's dynamic holes. An intercepted
  // page has none: it's never prerendered. A page under a loading boundary
  // gets one too: Next.js prefetches its prerender, which stops at the
  // boundary only where the page itself suspends.
  //
  // So does a dynamic route with parallel slots: Next.js's segment cache
  // prefetches each slot's segments like any other, and the shell renders the
  // slots the request has mounted. A page under root params gets its own
  // shell, rendered with its root params, as Next.js prerenders a shell per
  // root param value (build/static-paths/app.ts). A route that prefetches at
  // runtime renders the prefetch with the request's search params, so those
  // hrefs get one too (`PrefetchHint.HasRuntimePrefetch`). So does a Partial
  // Prefetching route's App Shell, which keeps the root params concrete and
  // leaves the others to holes (vercel/next.js@643e34a).
  //
  // An href with a query string gets the page's shell too. Like Next.js's
  // static prefetch, the shell never renders search params: its prerender
  // leaves them to a hanging promise (`makeHangingSearchParams`,
  // server/request/search-params.ts), and the segment cache drops the search
  // string from a static prefetch's vary path (segment-cache/vary-path.ts). So
  // every query string of a page shares the one shell.
  const staticShell =
    (canPrefetchPageShell ||
      (route.instant === "runtime" && !hasCacheComponentsEncodedPathDelimiter)) &&
    interceptionContext === null &&
    process.env.NODE_ENV === "production" &&
    String(process.env.__NEXT_CACHE_COMPONENTS) === "true";
  const cacheForNavigation = isReusablePage && !staticShell;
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
    ...(rendersDynamically ? { rendersDynamically: true } : {}),
    ...(requiresRouteTreePrefetch ? { requiresRouteTreePrefetch: true } : {}),
    shouldPrefetch: true,
    ...(staticShell ? { staticShell: true } : {}),
    // Like Next.js with Partial Prefetching, a link's automatic prefetch gets
    // only the App Shell (vercel/next.js#94510).
    ...(staticShell && route.partialPrefetching === true
      ? { prefetchStage: "shell" as const }
      : {}),
    // So does a Partial Prefetching route whose static App Shell attempt
    // reported a hole for request data.
    ...(staticShell &&
    (route.instant === "runtime" ||
      (route.partialPrefetching === true && isAppShellStaticAttemptRuled(href)))
      ? { prefetchesAtRuntime: true }
      : {}),
  };
}

/**
 * A prefetch past the shell stage (`<Link prefetch={true}>`,
 * `prefetch="navigation"`, `router.prefetch(href, { kind: "full" })`) of a
 * route that opts into Partial Prefetching. Like Next.js's segment cache
 * scheduler, it's never a legacy full prefetch with the page's dynamic data:
 * the server renders the page for the request up to `stage`, leaving dynamic
 * data at its Suspense fallbacks, and a navigation shows it while the rest
 * renders. Null when the route doesn't opt in, or has no such prefetch here.
 */
export function resolvePartialAppRoutePrefetch(
  href: string,
  interceptionContext: string | null,
  stage: "prefetch" | "navigation",
): AppRoutePrefetchPolicy | null {
  if (
    typeof window === "undefined" ||
    interceptionContext !== null ||
    process.env.NODE_ENV !== "production" ||
    String(process.env.__NEXT_CACHE_COMPONENTS) !== "true"
  ) {
    return null;
  }
  if (readAppRoutePartialPrefetching(href) !== true) return null;
  return {
    cacheForNavigation: false,
    dynamicStaleTime: "ignore",
    fallbackTtl: "static",
    prefetchShellFirst: true,
    shouldPrefetch: true,
    staticShell: true,
    prefetchStage: stage,
    ...(isStaticPrefetchAttemptHinted(href) ? { staticPrefetchAttempt: true as const } : {}),
  };
}

/**
 * Whether the href's App route opts into Partial Prefetching, or null when
 * the manifest has no route for it.
 */
export function readAppRoutePartialPrefetching(href: string): boolean | null {
  if (typeof window === "undefined") return null;
  const routes = window.__VINEXT_LINK_PREFETCH_ROUTES__;
  if (!routes) return null;
  const routeHref = toSameOriginRouteHref(href);
  if (routeHref === null) return null;
  const match = matchRouteWithTrie(routeHref, routes, linkPrefetchRouteTrieCache);
  if (!match || match.route.documentOnly === true) return null;
  return match.route.partialPrefetching === true;
}

/**
 * The dev error for a navigation from a `<Link>` that asks for more than the
 * shell to a route without Partial Prefetching, whose prefetch includes the
 * route's dynamic data.
 *
 * Ported from Next.js: packages/next/src/shared/lib/instant-messages.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/shared/lib/instant-messages.ts
 */
export function createLinkPrefetchPartialError(pathname: string): Error {
  return new Error(
    `Next.js encountered dynamic data during prefetching for "${pathname}".\n\n` +
      `This will lead to slower, more expensive prefetches.\n\n` +
      `Ways to fix this:\n` +
      `  - [upgrade] Opt into Partial Prefetching by exporting \`const prefetch = 'partial'\` from the page or layout, or by setting \`partialPrefetching: true\` in next.config to opt the whole app in\n` +
      `  - [disable] Remove \`prefetch={true}\` or \`prefetch="navigation"\` from the <Link> to use the default prefetch\n` +
      `  - [ignore] Set \`export const instant = false\` to opt the route out of instant-navigation validation\n\n` +
      `Learn more: https://nextjs.org/docs/messages/instant-link-prefetch-partial`,
  );
}

/**
 * Whether the page the href renders sets an `unstable_instant` config. Next.js
 * ignores a full prefetch of such a page (`SubtreeHasInstant` in the segment
 * cache's `scheduler.ts`): its instant config decides what's prefetched, so
 * the prefetch is an automatic one. Under an interception context that one of
 * the route's intercepting pages matches, that page's tree counts instead,
 * with the route the context resolves to.
 */
export function hasAppRouteInstantConfig(
  href: string,
  interceptionContext: string | null = null,
): boolean {
  if (typeof window === "undefined") return false;
  const routes = window.__VINEXT_LINK_PREFETCH_ROUTES__;
  if (!routes) return false;
  const routeHref = toSameOriginRouteHref(href);
  if (routeHref === null) return false;
  const match = matchRouteWithTrie(routeHref, routes, linkPrefetchRouteTrieCache);
  if (!match) return false;
  const pathname = new URL(routeHref, "http://vinext.local").pathname;
  const matching = findActiveIntercepts(match.route, interceptionContext, pathname);
  if (interceptionContext !== null && matching.length > 0) {
    return (
      matching.some((intercept) => intercept.instant !== undefined) ||
      matchRouteWithTrieRawPathname(interceptionContext, routes, linkPrefetchRouteTrieCache)?.route
        .instant !== undefined
    );
  }
  return match.route.instant !== undefined;
}

/**
 * Whether the page the href renders exports `prefetch = "force-disabled"`.
 * Next.js never initiates a prefetch for such a segment
 * (`StaticPrefetchDisabled` in the segment cache's `scheduler.ts`), and the
 * page is the segment vinext's prefetch request is for, so no `<Link>` or
 * `router.prefetch()` fetches it. Under an interception context that the
 * route's intercepting pages match, those pages decide instead.
 */
export function isAppRoutePrefetchDisabled(
  href: string,
  interceptionContext: string | null = null,
): boolean {
  const match = matchAppPrefetchRoute(href);
  if (match === null) return false;
  const matching = findActiveIntercepts(match.route, interceptionContext, match.pathname);
  if (interceptionContext !== null && matching.length > 0) {
    return matching.every((intercept) => intercept.prefetchDisabled === true);
  }
  return match.route.prefetchDisabled === true;
}

/**
 * Whether a segment of the href's route exports `instant = false`, which
 * Next.js reads (`SubtreeHasInstantFalse`) only to skip the dev warning for a
 * `<Link prefetch={true}>` navigation to a route without Partial Prefetching.
 */
export function hasAppRouteInstantFalse(href: string): boolean {
  return matchAppPrefetchRoute(href)?.route.instantFalse === true;
}

function matchAppPrefetchRoute(
  href: string,
): { pathname: string; route: VinextLinkPrefetchRoute } | null {
  if (typeof window === "undefined") return null;
  const routes = window.__VINEXT_LINK_PREFETCH_ROUTES__;
  if (!routes) return null;
  const routeHref = toSameOriginRouteHref(href);
  if (routeHref === null) return null;
  const match = matchRouteWithTrie(routeHref, routes, linkPrefetchRouteTrieCache);
  if (!match) return null;
  return { pathname: new URL(routeHref, "http://vinext.local").pathname, route: match.route };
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
