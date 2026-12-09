import { normalizePathnameForRouteMatch } from "../routing/utils.js";
import { normalizePath } from "./normalize-path.js";

declare global {
  var __VINEXT_PREGENERATED_CONCRETE_PATHS: unknown;
  var __VINEXT_PRERENDERED_APP_ROUTES: unknown;
}

/** Stable post-build module populated after prerendering completes. */
export const PREGENERATED_CONCRETE_PATHS_MODULE = "__vinext_pregenerated_concrete_paths.js";

export function normalizePregeneratedPathname(pathname: string): string {
  return normalizePath(normalizePathnameForRouteMatch(pathname));
}

/**
 * Stores concrete URL paths pre-rendered at build time per route pattern.
 * Used by the PPR fallback-shell guard to avoid serving fallback shells for
 * known routes whose exact cache entry is temporarily absent.
 *
 * Populated by `seed-cache.ts` (Node) or from `globalThis.__VINEXT_PREGENERATED_CONCRETE_PATHS`
 * injected by `deploy.ts` after prerender (Workers).
 *
 * On a global symbol, like the prerendered App routes below: the production
 * server seeds through one instance of this module and a Route Handler's
 * dispatch can read through another, which then saw no paths and rendered
 * a prerendered Cache Components handler again at runtime.
 */
const PREGENERATED_CONCRETE_PATHS_KEY = Symbol.for("vinext.pregeneratedConcretePaths");
const concreteUrlPathsByRoute: Map<string, Set<string>> = ((
  globalThis as typeof globalThis & { [PREGENERATED_CONCRETE_PATHS_KEY]?: Map<string, Set<string>> }
)[PREGENERATED_CONCRETE_PATHS_KEY] ??= new Map());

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

// On a global symbol: the production server seeds through its own module
// instance, and the server entry's render reads through another.
const PRERENDERED_APP_ROUTES_KEY = Symbol.for("vinext.prerenderedAppRoutes");

type PrerenderedAppRoutesGlobal = typeof globalThis & {
  [PRERENDERED_APP_ROUTES_KEY]?: ReadonlySet<string> | null;
};

/**
 * Record the App page route patterns the build's prerender manifest lists, or
 * `null` when this deployment has no prerender manifest.
 */
export function setPrerenderedAppRoutePatterns(patterns: Iterable<string> | null): void {
  (globalThis as PrerenderedAppRoutesGlobal)[PRERENDERED_APP_ROUTES_KEY] = patterns
    ? new Set(patterns)
    : null;
}

/**
 * Whether the build generated an App page route statically, as Next.js reads
 * its prerender manifest for `isSSG`, or `undefined` when no manifest was
 * loaded (dev, or a server built without a prerender step).
 */
export function isPrerenderedAppRoutePattern(routePattern: string): boolean | undefined {
  const patterns = (globalThis as PrerenderedAppRoutesGlobal)[PRERENDERED_APP_ROUTES_KEY];
  return patterns ? patterns.has(routePattern) : undefined;
}

/**
 * Populate the registry from `globalThis.__VINEXT_PREGENERATED_CONCRETE_PATHS`.
 * No-op when the global is not set (Node path — seed-cache handles it later).
 * Pathnames are normalised so they match the runtime `cleanPathname`.
 */
export function initPregeneratedPathsFromGlobals(): void {
  // A Worker's build writes the prerendered App routes whenever it has a
  // prerender manifest, so its absence means there is none.
  const prerenderedAppRoutes = globalThis.__VINEXT_PRERENDERED_APP_ROUTES;
  if (
    Array.isArray(prerenderedAppRoutes) &&
    prerenderedAppRoutes.every((pattern) => typeof pattern === "string")
  ) {
    setPrerenderedAppRoutePatterns(prerenderedAppRoutes);
  }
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
