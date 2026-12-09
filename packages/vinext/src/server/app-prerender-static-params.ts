import {
  pickRootParams,
  runWithGenerateStaticParamsRootParams,
  runWithRootParamsScope,
  type RootParams,
} from "vinext/shims/root-params";
import {
  readEmptyGenerateStaticParamsErrorFactory,
  throwEmptyGenerateStaticParamsError,
} from "vinext/shims/internal/empty-generate-static-params-error";
import { patternToNextRoute } from "../routing/route-pattern.js";
import { isUnknownRecord } from "../utils/record.js";
import { shareIsolatePromise } from "./isolate-shared-promise.js";

type GenerateStaticParamsFunction = (input: { params: RootParams }) => unknown;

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
   * Under Cache Components an empty result throws, from the module's
   * compiler-injected factory (build/static-paths/app.ts:795,812).
   */
  throwOnEmptyResults?: boolean;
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
 */
export function createAppPrerenderStaticParamsResolver(
  sources: readonly unknown[],
  rootParamNames?: readonly string[],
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
  let resolvedFns: GenerateStaticParamsFunction[] | null = null;
  // Each module's compiler-injected empty result error factory, by the
  // generateStaticParams it exports (app-segments.ts:102-109 in Next.js).
  const emptyErrorFactories = new Map<GenerateStaticParamsFunction, () => Error>();
  const rejectEmptyResult = (fn: GenerateStaticParamsFunction): never =>
    throwEmptyGenerateStaticParamsError(emptyErrorFactories.get(fn));
  let resolvePromise: Promise<GenerateStaticParamsFunction[]> | null = null;
  const resolveFns = (): Promise<GenerateStaticParamsFunction[]> => {
    if (resolvedFns) return Promise.resolve(resolvedFns);
    if (!resolvePromise) {
      resolvePromise = shareIsolatePromise(
        (async () => {
          const maybeFns = await Promise.all(
            usableSources.map(async (source) => {
              if (isGenerateStaticParamsFunction(source)) return source;
              const mod = await source.load();
              const fn =
                mod && typeof mod === "object"
                  ? (mod as { generateStaticParams?: unknown }).generateStaticParams
                  : undefined;
              if (!isGenerateStaticParamsFunction(fn)) return null;
              const createEmptyParamsError = readEmptyGenerateStaticParamsErrorFactory(mod);
              if (createEmptyParamsError) emptyErrorFactories.set(fn, createEmptyParamsError);
              return fn;
            }),
          );
          resolvedFns = maybeFns.filter((fn): fn is GenerateStaticParamsFunction => fn !== null);
          return resolvedFns;
        })(),
      );
    }
    return resolvePromise;
  };

  return async (input) => {
    const fns = await resolveFns();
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
      return runWithParentRootParams(input.params, async () => {
        const result = await single({ params: input.params });
        if (!Array.isArray(result)) {
          return invalidGenerateStaticParamsResult("generateStaticParams must return an array");
        }
        if (result.length === 0 && input.throwOnEmptyResults) rejectEmptyResult(single);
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

    for (const generateStaticParams of fns) {
      const nextParamSets: RootParams[] = [];
      const hasParentSets = paramSets.length > 0;

      for (const parentParams of hasParentSets ? paramSets : [{}]) {
        const result = await runWithParentRootParams(parentParams, async () =>
          generateStaticParams({ params: parentParams }),
        );

        if (!Array.isArray(result)) {
          return invalidGenerateStaticParamsResult("generateStaticParams must return an array");
        }
        if (result.length === 0) {
          if (input.throwOnEmptyResults) rejectEmptyResult(generateStaticParams);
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
  throwOnEmptyResults?: boolean;
};

export async function callAppPrerenderStaticParams(
  options: CallAppPrerenderStaticParamsOptions,
): Promise<unknown> {
  const picked = pickRootParams(options.params, options.rootParamNamesByPattern[options.pattern]);
  const route = options.route ?? options.pattern;
  return runWithRootParamsScope(picked, () =>
    options.fn({
      params: options.params,
      route,
      ...(options.rejectEmptyResults ? { rejectEmptyResults: true } : {}),
      ...(options.throwOnEmptyResults ? { throwOnEmptyResults: true } : {}),
    }),
  );
}
