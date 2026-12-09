/**
 * App Router file-system routing.
 *
 * Scans the app/ directory following Next.js App Router conventions:
 * - app/page.tsx -> /
 * - app/about/page.tsx -> /about
 * - app/blog/[slug]/page.tsx -> /blog/:slug
 * - app/[...catchAll]/page.tsx -> /:catchAll+
 * - app/route.ts -> / (API route)
 * - app/(group)/page.tsx -> / (route groups are transparent)
 * - Layouts: app/layout.tsx wraps all children
 * - Loading: app/loading.tsx -> Suspense fallback
 * - Error: app/error.tsx -> ErrorBoundary
 * - Not Found: app/not-found.tsx
 */
import { createValidFileMatcher, type ValidFileMatcher } from "./file-matcher.js";
import { createRouteTrieCache, matchRouteWithTrie } from "./route-matching.js";
import {
  buildAppRouteGraph,
  convertSegmentsToRouteParts,
  type AppRoute,
  type AppRouteGraphRoute,
  type RouteManifest,
} from "./app-route-graph.js";
export type { AppRoute } from "./app-route-graph.js";
export {
  computeAppRouteStaticSiblings,
  computeRootParamNames,
  convertSegmentsToRouteParts,
} from "./app-route-graph.js";

type AppRouteGraph = {
  routes: AppRouteGraphRoute[];
  routeManifest: RouteManifest;
};

// Cache for app routes
let cachedGraph: AppRouteGraph | null = null;
let cachedAppDir: string | null = null;
let cachedPageExtensionsKey: string | null = null;
let cacheGeneration = 0;
// The scan in flight, shared by every caller that asks for the same app
// directory and extensions in the same cache generation. The RSC, SSR and
// client environments ask for the routes at the same time on a cold start;
// without this each started its own full filesystem walk.
let pendingScan: {
  appDir: string;
  pageExtensionsKey: string;
  generation: number;
  graph: Promise<AppRouteGraph>;
} | null = null;

export function invalidateAppRouteCache(): void {
  cacheGeneration++;
  cachedGraph = null;
  cachedAppDir = null;
  cachedPageExtensionsKey = null;
  pendingScan = null;
}

/**
 * Scan the app/ directory and return the route graph.
 * TODO(#726): Layer 4 should consume this read model directly once the
 * navigation planner owns route graph facts.
 *
 * @internal
 */
export async function appRouteGraph(
  appDir: string,
  pageExtensions?: readonly string[],
  matcher?: ValidFileMatcher,
): Promise<AppRouteGraph> {
  matcher ??= createValidFileMatcher(pageExtensions);
  const pageExtensionsKey = JSON.stringify(matcher.extensions);
  while (true) {
    if (cachedGraph && cachedAppDir === appDir && cachedPageExtensionsKey === pageExtensionsKey) {
      return cachedGraph;
    }

    const scanGeneration = cacheGeneration;
    let scan = pendingScan;
    if (
      scan === null ||
      scan.appDir !== appDir ||
      scan.pageExtensionsKey !== pageExtensionsKey ||
      scan.generation !== scanGeneration
    ) {
      const started = {
        appDir,
        pageExtensionsKey,
        generation: scanGeneration,
        graph: buildAppRouteGraph(appDir, matcher),
      };
      pendingScan = started;
      scan = started;
      // A failed or finished scan is never shared again: the next caller
      // either reads the cache or starts a fresh walk.
      const release = () => {
        if (pendingScan === started) pendingScan = null;
      };
      void started.graph.then(release, release);
    }
    const graph = await scan.graph;
    // A watcher may invalidate while the async filesystem scan is still in
    // flight. Retry instead of returning or caching that obsolete snapshot.
    // Watcher invalidations arrive in finite bursts, so intentionally wait for
    // a quiescent scan rather than bounding retries and publishing stale routes.
    if (scanGeneration !== cacheGeneration) continue;

    cachedGraph = graph;
    cachedAppDir = appDir;
    cachedPageExtensionsKey = pageExtensionsKey;
    return graph;
  }
}

/**
 * Scan the app/ directory and return a list of routes.
 */
export async function appRouter(
  appDir: string,
  pageExtensions?: readonly string[],
  matcher?: ValidFileMatcher,
): Promise<AppRouteGraphRoute[]> {
  const graph = await appRouteGraph(appDir, pageExtensions, matcher);
  return graph.routes;
}

/** Whether the route's ordinary main tree has a loading boundary unique to it. */
export function appRouteHasMainTreeLoadingBoundary(route: AppRoute): boolean {
  return (
    route.loadingPath != null ||
    (route.loadingPaths?.some(
      (_loadingPath, index) => (route.loadingTreePositions?.[index] ?? 0) > 0,
    ) ??
      false)
  );
}

/**
 * A route's layouts below a dynamic URL segment, one generateStaticParams
 * provider each, keyed by the layout's directory. Next.js composes only the
 * segments of a route's own loader tree, each segment as its own step
 * (build/static-paths/app.ts generateRouteStaticParams), and route groups put
 * different layouts at the same URL pattern prefix, so neither the pattern nor
 * a shared provider identifies a layout.
 */
export function appRouteLayoutStaticParamsGroups(
  route: Pick<AppRoute, "layouts" | "layoutTreePositions" | "routeSegments">,
): { key: string; layoutPath: string; pattern: string }[] {
  const groups: { key: string; layoutPath: string; pattern: string }[] = [];
  for (const [index, layoutPath] of route.layouts.entries()) {
    const segments = route.routeSegments.slice(0, route.layoutTreePositions[index] ?? 0);
    const urlSegments = convertSegmentsToRouteParts(segments)?.urlSegments ?? [];
    const pattern = `/${urlSegments.join("/")}`;
    if (!pattern.includes(":")) continue;
    groups.push({ key: `layouts:${segments.join("/")}`, layoutPath, pattern });
  }
  return groups;
}

// Trie cache — keyed by route array identity (same array = same trie)
const appTrieCache = createRouteTrieCache<AppRoute>();

/**
 * Match a URL against App Router routes.
 */
export function matchAppRoute(
  url: string,
  routes: AppRoute[],
): { route: AppRoute; params: Record<string, string | string[]> } | null {
  return matchRouteWithTrie(url, routes, appTrieCache);
}
