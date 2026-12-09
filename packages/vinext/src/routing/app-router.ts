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
  const validMatcher = matcher ?? createValidFileMatcher(pageExtensions);
  const pageExtensionsKey = JSON.stringify(validMatcher.extensions);
  const first = await readAppRouteGraph(appDir, pageExtensionsKey, validMatcher);
  if (first.generation === cacheGeneration) return first.graph;
  // A watcher or a new config lifecycle invalidated while the scan was in
  // flight, so the caller reads the generation that is now current, once.
  // Every invalidation starts a new generation for the callers after it; a
  // caller never chases a moving target, which would rescan without end while
  // invalidations keep arriving (each new Vite server or builder in the same
  // process invalidates in its config hook).
  return (await readAppRouteGraph(appDir, pageExtensionsKey, validMatcher)).graph;
}

/**
 * The route graph of the current cache generation: the cached one, the scan in
 * flight for this generation, or a new scan. A scan's graph is cached only if
 * no invalidation arrived while it ran, so a stale graph is never handed to a
 * caller that came after the invalidation.
 */
async function readAppRouteGraph(
  appDir: string,
  pageExtensionsKey: string,
  matcher: ValidFileMatcher,
): Promise<{ generation: number; graph: AppRouteGraph }> {
  const generation = cacheGeneration;
  if (cachedGraph && cachedAppDir === appDir && cachedPageExtensionsKey === pageExtensionsKey) {
    return { generation, graph: cachedGraph };
  }

  let scan = pendingScan;
  if (
    scan === null ||
    scan.appDir !== appDir ||
    scan.pageExtensionsKey !== pageExtensionsKey ||
    scan.generation !== generation
  ) {
    const started = {
      appDir,
      pageExtensionsKey,
      generation,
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
  if (generation === cacheGeneration) {
    cachedGraph = graph;
    cachedAppDir = appDir;
    cachedPageExtensionsKey = pageExtensionsKey;
  }
  return { generation, graph };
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
