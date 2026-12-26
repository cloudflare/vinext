import {
  pickRootParams,
  runWithGenerateStaticParamsRootParams,
  runWithRootParamsScope,
  type RootParams,
} from "vinext/shims/root-params";
import { setCurrentFetchRoute } from "vinext/shims/fetch-cache-state";
import {
  setCurrentFetchCacheMode,
  setCurrentForceDynamicFetchDefault,
  type FetchCacheMode,
} from "vinext/shims/fetch-cache";
import { runOutsideWorkStoreScope } from "vinext/shims/internal/work-store-scope";
import { isRouteSegmentFetchCache } from "./app-segment-config.js";
import { patternToNextRoute } from "../routing/route-pattern.js";
import { isUnknownRecord } from "../utils/record.js";
import { shareIsolatePromise } from "./isolate-shared-promise.js";

type GenerateStaticParamsFunction = (input: { params: RootParams }) => unknown;

/** A segment's generator, with the `fetchCache` its module exports. */
type ResolvedStaticParamsSource = {
  fetchCache?: FetchCacheMode;
  generateStaticParams: GenerateStaticParamsFunction;
};

/**
 * Before a segment's generator runs, Next.js makes the segment's own
 * `fetchCache` the work store's, for it and the generators after it.
 * Ported from Next.js: generateRouteStaticParams in
 * packages/next/src/build/static-paths/app.ts
 */
function applySourceFetchCache(source: ResolvedStaticParamsSource): void {
  if (source.fetchCache !== undefined) setCurrentFetchCacheMode(source.fetchCache);
}

/**
 * A prerender resolver's input. `rejectEmptyResults` is set where Next.js
 * fails the build on any generateStaticParams that returns no params
 * (`output: "export"`, Cache Components), so the resolver hands the empty
 * result back for the caller to reject instead of passing parents through.
 */
type AppPrerenderStaticParamsResolverInput = {
  params: RootParams;
  rejectEmptyResults?: boolean;
  /**
   * The route being built, as a vinext pattern. A root param error names it,
   * as Next.js names its work store's route.
   */
  route?: string;
};

type AppPrerenderStaticParamsResolver = (input: AppPrerenderStaticParamsResolverInput) => unknown;

/**
 * Next.js rejects malformed generateStaticParams output in every mode
 * (build/static-paths/app.ts callGenerateStaticParams), so it must never read
 * as an empty result that later providers continue from.
 */
function invalidGenerateStaticParamsResult(message: string): never {
  throw new Error(message);
}

/**
 * A lazily-loaded `generateStaticParams` source. Page modules are code-split
 * out of the RSC entry (see `entries/app-rsc-manifest.ts`), so the
 * module-level `generateStaticParamsMap` cannot read `mod.generateStaticParams`
 * synchronously at import time. Instead it embeds `{ load }` thunks that the
 * resolver imports on demand at prerender time (which is already async).
 */
type LazyStaticParamsSource = { load: () => Promise<unknown> };

function isGenerateStaticParamsFunction(value: unknown): value is GenerateStaticParamsFunction {
  return typeof value === "function";
}

function isLazyStaticParamsSource(value: unknown): value is LazyStaticParamsSource {
  return (
    typeof value === "object" &&
    value !== null &&
    "load" in value &&
    typeof (value as { load: unknown }).load === "function"
  );
}

/**
 * A lazy source's module, imported outside the endpoint's work store: Next.js
 * loads a route's segment modules (build/segment-config/app/app-segments.ts
 * collectSegments) before buildAppStaticPaths enters the generators' work
 * store, so a fetch at a module's top level isn't validated there.
 */
async function loadStaticParamsSource(
  source: LazyStaticParamsSource,
): Promise<ResolvedStaticParamsSource | null> {
  const mod = await runOutsideWorkStoreScope(() => source.load());
  if (!mod || typeof mod !== "object") return null;
  const { fetchCache, generateStaticParams } = mod as {
    fetchCache?: unknown;
    generateStaticParams?: unknown;
  };
  if (!isGenerateStaticParamsFunction(generateStaticParams)) return null;
  return isRouteSegmentFetchCache(fetchCache)
    ? { fetchCache, generateStaticParams }
    : { generateStaticParams };
}

function isRootParams(value: unknown): value is RootParams {
  if (!isUnknownRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Build a prerender `generateStaticParams` resolver for one route pattern.
 *
 * `sources` may mix eager functions (layout `generateStaticParams`, which stay
 * eagerly imported) and lazy `{ load }` page sources (code-split page modules).
 * Lazy sources are imported once on first invocation. The returned resolver:
 *
 *  - returns `null` when, after resolving every source, no `generateStaticParams`
 *    export exists for the pattern — the sentinel the prerender driver uses to
 *    skip the route (or error under `output: export`);
 *  - otherwise composes all sources into the cartesian set of param objects.
 *
 * Returns `null` (no resolver) only when the pattern has zero sources at all.
 *
 * `parentSources` are the lazy layouts above these sources in the route's
 * tree, whose generators the build calls in requests of their own. Next.js
 * walks a route's segments in one work store, so a parent generator's
 * segment `fetchCache` still applies when these generators run: the resolver
 * applies the last one before its own sources, without calling the parents.
 */
export function createAppPrerenderStaticParamsResolver(
  sources: readonly unknown[],
  rootParamNames?: readonly string[],
  parentSources: readonly unknown[] = [],
): AppPrerenderStaticParamsResolver | null {
  // A source is usable if it is an eager generateStaticParams function or a
  // lazy `{ load }` page source. Keep them in their original order so the
  // composition order does not depend on the emitter happening to append
  // layout (eager) sources before the page (lazy) source.
  const usableSources = sources.filter(
    (source) => isGenerateStaticParamsFunction(source) || isLazyStaticParamsSource(source),
  );
  if (usableSources.length === 0) return null;

  // Resolve lazy page modules once, on first invocation (prerender time), and
  // memoize the combined function list. Dedup concurrent callers. Resolution
  // preserves `sources` order: each source maps to its eager function or its
  // awaited lazy function, then non-functions are dropped. The request that
  // starts the shared resolution stays alive until it settles.
  type ResolvedSources = {
    fns: ResolvedStaticParamsSource[];
    /** The fetchCache the parent segments' generators leave in the work store. */
    inheritedFetchCache?: FetchCacheMode;
  };
  let resolved: ResolvedSources | null = null;
  let resolvePromise: Promise<ResolvedSources> | null = null;
  const resolveFns = (): Promise<ResolvedSources> => {
    if (resolved) return Promise.resolve(resolved);
    if (!resolvePromise) {
      resolvePromise = shareIsolatePromise(
        (async () => {
          const [maybeFns, maybeParents] = await Promise.all([
            Promise.all(
              usableSources.map(async (source): Promise<ResolvedStaticParamsSource | null> =>
                isGenerateStaticParamsFunction(source)
                  ? { generateStaticParams: source }
                  : loadStaticParamsSource(source),
              ),
            ),
            Promise.all(parentSources.filter(isLazyStaticParamsSource).map(loadStaticParamsSource)),
          ]);
          // Next.js applies a segment's fetchCache only when the segment has a
          // generator (generateRouteStaticParams skips the others).
          let inheritedFetchCache: FetchCacheMode | undefined;
          for (const parent of maybeParents) {
            if (parent?.fetchCache !== undefined) inheritedFetchCache = parent.fetchCache;
          }
          resolved = {
            fns: maybeFns.filter((source): source is ResolvedStaticParamsSource => source !== null),
            inheritedFetchCache,
          };
          return resolved;
        })(),
      );
    }
    return resolvePromise;
  };

  return async (input) => {
    const { fns, inheritedFetchCache } = await resolveFns();
    if (inheritedFetchCache !== undefined) setCurrentFetchCacheMode(inheritedFetchCache);
    // Each generator sees as root params only those its parent params provide.
    const route = patternToNextRoute(input.route ?? "");
    const runWithParentRootParams = <T>(parentParams: RootParams, fn: () => Promise<T>) =>
      runWithGenerateStaticParamsRootParams(route, parentParams, rootParamNames ?? [], fn);
    // No generateStaticParams export anywhere for this pattern. Return null (not
    // []) so the prerender driver treats it as "no static params" — skipping
    // the route, or erroring under `output: export` — exactly as it did when an
    // eager-only resolver returned null at creation time.
    if (fns.length === 0) return null;

    if (fns.length === 1) {
      const single = fns[0];
      // Wrap the single source in the same non-array/non-object guards as the
      // multi-source composition path so the contract is uniform regardless of
      // how many sources were composed.
      applySourceFetchCache(single);
      return runWithParentRootParams(input.params, async () => {
        const result = await single.generateStaticParams({ params: input.params });
        if (!Array.isArray(result)) {
          return invalidGenerateStaticParamsResult("generateStaticParams must return an array");
        }
        for (const item of result) {
          if (!isRootParams(item)) {
            return invalidGenerateStaticParamsResult(
              "generateStaticParams must return an array of objects",
            );
          }
        }
        return result;
      });
    }

    // As in Next.js (build/static-paths/app.ts generateRouteStaticParams), a
    // source that returns no params passes each parent set through unchanged,
    // and while no parent sets exist the next source is called once with `{}`.
    let paramSets: RootParams[] = Object.keys(input.params).length > 0 ? [input.params] : [];

    for (const source of fns) {
      applySourceFetchCache(source);
      const nextParamSets: RootParams[] = [];
      const hasParentSets = paramSets.length > 0;

      for (const parentParams of hasParentSets ? paramSets : [{}]) {
        const result = await runWithParentRootParams(parentParams, async () =>
          source.generateStaticParams({ params: parentParams }),
        );

        if (!Array.isArray(result)) {
          return invalidGenerateStaticParamsResult("generateStaticParams must return an array");
        }
        if (result.length === 0) {
          if (input.rejectEmptyResults) return [];
          if (hasParentSets) nextParamSets.push(parentParams);
          continue;
        }

        for (const item of result) {
          if (!isRootParams(item)) {
            return invalidGenerateStaticParamsResult(
              "generateStaticParams must return an array of objects",
            );
          }
          nextParamSets.push({ ...parentParams, ...item });
        }
      }

      paramSets = nextParamSets;
    }

    return paramSets;
  };
}

type CallAppPrerenderStaticParamsOptions = {
  fn: AppPrerenderStaticParamsResolver;
  params: RootParams;
  pattern: string;
  rejectEmptyResults?: boolean;
  /** The route being built, when the pattern is a shared layout's key. */
  route?: string;
  rootParamNamesByPattern: Record<string, readonly string[] | undefined>;
};

export async function callAppPrerenderStaticParams(
  options: CallAppPrerenderStaticParamsOptions,
): Promise<unknown> {
  const picked = pickRootParams(options.params, options.rootParamNamesByPattern[options.pattern]);
  const route = options.route ?? options.pattern;
  // Like Next.js's generateStaticParams work store, its fetch errors name the
  // route, and it starts with no fetchCache or force-dynamic default: each
  // segment's generator applies its own fetchCache.
  setCurrentFetchRoute(patternToNextRoute(route));
  setCurrentFetchCacheMode(null);
  setCurrentForceDynamicFetchDefault(false);
  return runWithRootParamsScope(picked, () =>
    options.fn(
      options.rejectEmptyResults
        ? { params: options.params, rejectEmptyResults: true, route }
        : { params: options.params, route },
    ),
  );
}
