import { normalizePathnameForRouteMatch } from "../routing/utils.js";
import { normalizePath } from "./normalize-path.js";

declare global {
  var __VINEXT_PREGENERATED_CONCRETE_PATHS: unknown;
}

/** Stable post-build module populated after prerendering completes. */
export const PREGENERATED_CONCRETE_PATHS_MODULE = "__vinext_pregenerated_concrete_paths.js";

export function normalizePregeneratedPathname(pathname: string): string {
  return normalizePath(normalizePathnameForRouteMatch(pathname));
}

/**
 * The cache pathname of an App route reached past a `dynamicParams = false`
 * route that rejected the path. Next.js rejects before the rejecting route
 * reads its response cache; vinext reads it first, so the route that answers
 * keeps an entry of its own, at runtime and when the build seeds it.
 */
export function resumedRouteCachePathname(
  cachePathname: string,
  routePattern: string,
  options: { keepTrailingSlash?: boolean } = {},
): string {
  // The ISR key drops a trailing slash only at the end of the whole key, so a
  // page's drops the path's here: under `trailingSlash: true` runtime handles
  // `/path/` while the prerender manifest records `/path`, and both name one
  // entry. A Route Handler keeps it: its key tells `/path/` from `/path`
  // (`appIsrRouteKey`), and the build seeds no resumed Route Handler.
  const queryIndex = cachePathname.indexOf("?");
  const path = queryIndex === -1 ? cachePathname : cachePathname.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : cachePathname.slice(queryIndex);
  const keyPath =
    !options.keepTrailingSlash && path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  const separator = query ? "&" : "?";
  return `${keyPath}${query}${separator}__vinext_route=${encodeURIComponent(routePattern)}`;
}

/**
 * Stores concrete URL paths pre-rendered at build time per route pattern.
 * Used by the PPR fallback-shell guard to avoid serving fallback shells for
 * known routes whose exact cache entry is temporarily absent.
 *
 * Populated by `seed-cache.ts` (Node) or from `globalThis.__VINEXT_PREGENERATED_CONCRETE_PATHS`
 * injected by `deploy.ts` after prerender (Workers).
 */
const concreteUrlPathsByRoute = new Map<string, Set<string>>();

export function clearPregeneratedConcretePaths(): void {
  concreteUrlPathsByRoute.clear();
}

export function addPregeneratedRoute(routePattern: string): void {
  if (!concreteUrlPathsByRoute.has(routePattern)) {
    concreteUrlPathsByRoute.set(routePattern, new Set());
  }
}

export function addPregeneratedConcretePath(routePattern: string, pathname: string): void {
  addPregeneratedRoute(routePattern);
  let paths = concreteUrlPathsByRoute.get(routePattern);
  if (!paths) return;
  paths.add(normalizePregeneratedPathname(pathname));
}

export function getRenderedConcreteUrlPathsForRoute(
  routePattern: string,
): ReadonlySet<string> | undefined {
  return concreteUrlPathsByRoute.get(routePattern);
}

/**
 * Populate the registry from `globalThis.__VINEXT_PREGENERATED_CONCRETE_PATHS`.
 * No-op when the global is not set (Node path — seed-cache handles it later).
 * Pathnames are normalised so they match the runtime `cleanPathname`.
 */
export function initPregeneratedPathsFromGlobals(): void {
  const raw = globalThis.__VINEXT_PREGENERATED_CONCRETE_PATHS;
  const data = parsePregeneratedConcretePaths(raw);
  if (!data) return;
  clearPregeneratedConcretePaths();
  for (const [routePattern, pathnames] of data) {
    addPregeneratedRoute(routePattern);
    for (const pathname of pathnames) {
      addPregeneratedConcretePath(routePattern, pathname);
    }
  }
}

function parsePregeneratedConcretePaths(value: unknown): Array<[string, string[]]> | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: Array<[string, string[]]> = [];
  for (const entry of value) {
    if (!Array.isArray(entry)) return undefined;
    if (entry.length !== 2) return undefined;
    const [pattern, paths] = entry;
    if (typeof pattern !== "string") return undefined;
    if (!Array.isArray(paths)) return undefined;
    const strings: string[] = [];
    for (const p of paths) {
      if (typeof p !== "string") return undefined;
      strings.push(p);
    }
    result.push([pattern, strings]);
  }
  return result;
}
