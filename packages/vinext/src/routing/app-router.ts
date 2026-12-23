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
  convertSegmentsToRouteParts,
  finishAppRouteGraph,
  scanAppRouteGraph,
  type AppRoute,
  type AppRouteGraphOptions,
  type AppRouteGraphRoute,
  type AppRouteScan,
  type BuiltAppRouteGraph,
} from "./app-route-graph.js";
export type { AppRoute } from "./app-route-graph.js";
export {
  computeAppRouteStaticSiblings,
  computeRootParamNames,
  convertSegmentsToRouteParts,
} from "./app-route-graph.js";

type AppRouteGraph = BuiltAppRouteGraph;

/**
 * The cached scan of one app/ directory, and the graphs built from it. Strict
 * and loose route matching share the scan (the plugin serves the strict graph
 * while typegen reads the loose one), so neither evicts the other and app/ is
 * scanned once per change.
 */
type AppRouteCacheEntry = {
  appDir: string;
  pageExtensionsKey: string;
  scan: Promise<AppRouteScan>;
  /** Graphs by `strictRouteMatching:explicitParallelRouteChildren`. */
  graphs: Map<string, Promise<AppRouteGraph>>;
};

let cachedEntry: AppRouteCacheEntry | null = null;
let cacheGeneration = 0;

export function invalidateAppRouteCache(): void {
  cacheGeneration++;
  cachedEntry = null;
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
  options: AppRouteGraphOptions = {},
): Promise<AppRouteGraph> {
  matcher ??= createValidFileMatcher(pageExtensions);
  const pageExtensionsKey = JSON.stringify(matcher.extensions);
  const strictRouteMatching = options.strictRouteMatching ?? true;
  const explicitParallelRouteChildren = options.explicitParallelRouteChildren ?? true;
  while (true) {
    const scanGeneration = cacheGeneration;
    let entry = cachedEntry;
    if (!entry || entry.appDir !== appDir || entry.pageExtensionsKey !== pageExtensionsKey) {
      entry = {
        appDir,
        pageExtensionsKey,
        scan: scanAppRouteGraph(appDir, matcher),
        graphs: new Map(),
      };
      cachedEntry = entry;
    }
    const graphKey = `${strictRouteMatching}:${explicitParallelRouteChildren}`;
    let pending = entry.graphs.get(graphKey);
    if (!pending) {
      pending = entry.scan.then((scan) =>
        finishAppRouteGraph(scan, { strictRouteMatching, explicitParallelRouteChildren }),
      );
      entry.graphs.set(graphKey, pending);
    }

    let graph: AppRouteGraph;
    try {
      graph = await pending;
    } catch (error) {
      // Don't cache a failed scan: the next call scans again.
      if (cachedEntry === entry) cachedEntry = null;
      if (scanGeneration !== cacheGeneration) continue;
      throw error;
    }
    // A watcher may invalidate while the async filesystem scan is still in
    // flight. Retry instead of returning that obsolete snapshot. Watcher
    // invalidations arrive in finite bursts, so intentionally wait for a
    // quiescent scan rather than bounding retries and publishing stale routes.
    if (scanGeneration !== cacheGeneration) continue;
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
  options?: AppRouteGraphOptions,
): Promise<AppRouteGraphRoute[]> {
  const graph = await appRouteGraph(appDir, pageExtensions, matcher, options);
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
