/**
 * Membership checks of Next.js's client router filter, the build-time bloom
 * filters that the Pages Router consults (`_bfl`) to tell which paths belong
 * to the App Router.
 *
 * Ported from Next.js 16.4: `packages/next/src/lib/create-client-router-filter.ts`
 * (what goes in) and `Router._bfl` in
 * `packages/next/src/shared/lib/router/router.ts` (how a path is checked):
 *   - the static filter holds every static App route and, with
 *     `experimental.clientRouterFilterRedirects`, the static redirect sources
 *     (`__VINEXT_CLIENT_ROUTER_FILTER_REDIRECTS__`);
 *   - the dynamic filter holds the static prefix of every dynamic App route
 *     (`/modal` for `/modal/[id]`), and a path matches when any of its
 *     prefixes is in it. So a Pages route at that prefix matches too.
 *
 * vinext builds the sets from the App route manifests the hybrid client
 * already has: `__VINEXT_LINK_PREFETCH_ROUTES__` for pages and
 * `__VINEXT_APP_ROUTE_HANDLERS__` for route handlers, whose static segments
 * are hashed so the client never sees them in plain text. The sets are exact,
 * so vinext has none of the bloom filter's false positives.
 *
 * Interception routes add the static prefix of the route they intercept
 * (`__VINEXT_CLIENT_ROUTER_FILTER_INTERCEPTS__`), as Next.js does for a
 * dynamic interception path.
 *
 * App routes that begin with a dynamic segment (`/[locale]/about`) have no
 * static prefix. Next.js stores their normalized pattern (`/[]/about`,
 * lib/create-client-router-filter.ts:41-52), which `_bfl`'s prefix check
 * never matches: only a Pages navigation that resolved a dynamic route reads
 * it, to hard-navigate when an App route shadows that route
 * (`hasDynamicFilterCandidate`, shared/lib/router/router.ts:1580-1607). They
 * are left out here because vinext's Pages router already resolves that
 * owner from both exact manifests before navigating
 * (`resolveHybridClientRouteOwner`), the same way the server does.
 */
import type { VinextLinkPrefetchRoute } from "../../client/vinext-next-data.js";
import { hashRoutePathname } from "../../routing/hashed-route-patterns.js";

declare global {
  // oxlint-disable-next-line typescript-eslint/consistent-type-definitions
  interface Window {
    __VINEXT_CLIENT_ROUTER_FILTER_INTERCEPTS__?: string[];
  }
}

type ClientRouterFilter = {
  dynamicPaths: Set<string>;
  hashedDynamicPaths: Set<string>;
  hashedStaticPaths: Set<string>;
  staticPaths: Set<string>;
};

let cachedFilter:
  | {
      filter: ClientRouterFilter;
      handlers: readonly VinextLinkPrefetchRoute[] | undefined;
      intercepts: readonly string[] | undefined;
      redirects: readonly string[] | undefined;
      routes: readonly VinextLinkPrefetchRoute[] | undefined;
    }
  | undefined;

function addRoute(
  route: VinextLinkPrefetchRoute,
  staticPaths: Set<string>,
  dynamicPaths: Set<string>,
): void {
  if (!route.isDynamic) {
    staticPaths.add("/" + route.patternParts.join("/"));
    return;
  }
  const dynamicIndex = route.patternParts.findIndex((part) => part.startsWith(":"));
  const prefix = route.patternParts.slice(0, dynamicIndex === -1 ? undefined : dynamicIndex);
  if (prefix.length > 0) dynamicPaths.add("/" + prefix.join("/"));
}

function getClientRouterFilter(): ClientRouterFilter {
  const routes = window.__VINEXT_LINK_PREFETCH_ROUTES__;
  const handlers = window.__VINEXT_APP_ROUTE_HANDLERS__;
  const intercepts = window.__VINEXT_CLIENT_ROUTER_FILTER_INTERCEPTS__;
  const redirects = window.__VINEXT_CLIENT_ROUTER_FILTER_REDIRECTS__;
  if (
    cachedFilter &&
    cachedFilter.routes === routes &&
    cachedFilter.handlers === handlers &&
    cachedFilter.intercepts === intercepts &&
    cachedFilter.redirects === redirects
  ) {
    return cachedFilter.filter;
  }
  const filter: ClientRouterFilter = {
    dynamicPaths: new Set(),
    hashedDynamicPaths: new Set(),
    hashedStaticPaths: new Set(),
    staticPaths: new Set(),
  };
  for (const route of routes ?? []) addRoute(route, filter.staticPaths, filter.dynamicPaths);
  for (const route of handlers ?? []) {
    addRoute(route, filter.hashedStaticPaths, filter.hashedDynamicPaths);
  }
  for (const prefix of intercepts ?? []) filter.dynamicPaths.add(prefix);
  for (const source of redirects ?? []) filter.staticPaths.add(source);
  cachedFilter = { filter, handlers, intercepts, redirects, routes };
  return filter;
}

function containsPath(paths: Set<string>, hashedPaths: Set<string>, path: string): boolean {
  return paths.has(path) || (hashedPaths.size > 0 && hashedPaths.has(hashRoutePathname(path)));
}

/**
 * Whether `path` (a pathname without a trailing slash) is in the static
 * filter, or any of its prefixes is in the dynamic filter. Mirrors the two
 * checks `_bfl` runs on each normalized `as` path.
 */
export function matchesClientRouterFilterPath(path: string): boolean {
  if (typeof window === "undefined") return false;
  const filter = getClientRouterFilter();
  if (containsPath(filter.staticPaths, filter.hashedStaticPaths, path)) return true;
  const parts = path.split("/");
  for (let i = 0; i < parts.length + 1; i++) {
    const currentPart = parts.slice(0, i).join("/");
    if (currentPart && containsPath(filter.dynamicPaths, filter.hashedDynamicPaths, currentPart)) {
      return true;
    }
  }
  return false;
}
