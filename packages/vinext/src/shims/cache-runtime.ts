/**
 * "use cache" runtime
 *
 * This module provides the runtime for "use cache" directive support.
 * Functions marked with "use cache" are transformed by the vinext:use-cache
 * Vite plugin to wrap them with `registerCachedFunction()`.
 *
 * The runtime:
 * 1. Generates a cache key from deployment/build ID + function identity + serialized arguments
 * 2. Checks the CacheHandler for a cached value
 * 3. On HIT: returns the cached value (deserialized via RSC stream)
 * 4. On MISS: creates an AsyncLocalStorage context for cacheLife/cacheTag,
 *    calls the original function, serializes the result via RSC stream,
 *    collects metadata, stores the result
 *
 * Serialization uses the RSC protocol (renderToReadableStream /
 * createFromReadableStream / encodeReply) from @vitejs/plugin-rsc.
 * This correctly handles React elements, client references, Promises,
 * and all RSC-serializable types — unlike JSON.stringify which silently
 * drops $$typeof Symbols and function values.
 *
 * Cache variants:
 * - "use cache"           — shared cache (default profile)
 * - "use cache: remote"   — shared cache (explicit)
 * - "use cache: private"  — per-request cache (not shared across requests)
 */

import { cache as reactCache } from "react";
import {
  getDataCacheHandler,
  type CachedFetchValue,
  type CacheControlMetadata,
  type CacheHandlerValue,
} from "./cache-handler.js";
import {
  cacheLifeProfiles,
  _hasPendingRevalidatedTag,
  _isOnDemandRevalidate,
  _setRequestScopedCacheLife,
  _registerCacheContextAccessor,
  runWithDetachedCacheObservations,
  shouldRevalidateStaleCacheEntryInForeground,
  type CacheLifeConfig,
} from "./cache-request-state.js";
import { VINEXT_RSC_MARKER_HEADER } from "../server/headers.js";
import {
  addCollectedRequestTags,
  getCurrentFetchSoftTags,
  runWithDetachedFetchObservations,
} from "./fetch-cache.js";
import { getOrCreateAls } from "./internal/als-registry.js";
import { isWellKnownProperty } from "./internal/thenable-well-known-properties.js";
import {
  createUseCacheAccessError,
  recordInvalidDynamicUsageError,
} from "./internal/headers-state.js";
import {
  isInsideUnifiedScope,
  getRequestContext,
  runWithUnifiedStateMutation,
  type UnifiedRequestContext,
} from "./unified-request-context.js";
import { isDraftModeEnabled, markDynamicUsage, peekDynamicUsage } from "./headers.js";
import { getFallbackParamsSnapshot, restoreThenableParams } from "./thenable-params.js";
import {
  createPprFallbackShellRequestDataSuspensePromise,
  createPprFallbackShellSuspensePromiseForState,
  getPprFallbackShellState,
  recordPprFallbackShellVaryParams,
  trackPprFallbackShellCacheTask,
  waitForPprFallbackShellCacheInput,
} from "./ppr-fallback-shell.js";
import {
  hasUseCachePageMarker,
  hasUseCacheLayoutMarker,
  isUseCacheFunctionReference,
  withoutUseCacheSegmentMarker,
} from "./internal/app-page-props-cache-key.js";
import { getCurrentRootParams, type RootParams } from "./root-params.js";
import {
  collectUseCacheResumeDataCacheEntry,
  readUseCacheResumeDataCacheEntry,
} from "./resume-data-cache.js";
import {
  isRouteCacheabilityProbe,
  recordRouteCacheabilityProbeBailout,
} from "./cacheability-classification.js";
import { workUnitAsyncStorage } from "./internal/work-unit-async-storage.js";
import { UseCacheDeadlockError, UseCacheTimeoutError } from "./internal/use-cache-errors.js";
import {
  getUseCacheProbe,
  isInsideUseCacheProbeScope,
  USE_CACHE_PROBE_IDLE_MS,
  USE_CACHE_PROBE_MIN_BUDGET_MS,
} from "./internal/use-cache-probe.js";
import {
  makeHangingPromise,
  suppressHangingPromiseAbortRejections,
} from "./internal/make-hanging-promise.js";
import type { VinextCacheFunctionInvocation } from "../server/multi-stage.js";
import { shareIsolatePromise } from "../server/isolate-shared-promise.js";
import { isInsideWorkStoreScope } from "./internal/work-store-scope.js";
import {
  createNestedCacheShortExpireError,
  createNestedCacheZeroRevalidateError,
  createUseCachePrivateInsidePublicUseCacheError,
  createUseCachePrivateInsideUnstableCacheError,
} from "./internal/cache-scope-messages.js";

import {
  snapshotFlightReply,
  restoreFlightReply,
  flightArgumentsKey,
  type CacheFlightArguments,
} from "./cache-flight-arguments.js";

const replayableFunctions = new WeakMap<object, (args: CacheFlightArguments) => Promise<unknown>>();

export function replayCachedFunction(fn: object, args: CacheFlightArguments): Promise<unknown> {
  const replay = replayableFunctions.get(fn);
  if (!replay || args.version !== 1) throw new Error("Invalid cache function arguments");
  return replay(args);
}

// ---------------------------------------------------------------------------
// Constants for nested-dynamic cache life detection
// ---------------------------------------------------------------------------

/**
 * Threshold below which expire is considered "dynamic" (5 minutes in seconds),
 * as Next.js's `MIN_PRERENDERABLE_EXPIRE`: a static shell leaves such a cache
 * out, a runtime prefetch keeps it.
 */
const DYNAMIC_EXPIRE = 300;

/**
 * Stale time under which every shell leaves a cache out (30 seconds), as
 * Next.js's `MIN_PREFETCHABLE_STALE`: it's not worth prefetching. Like
 * Next.js (vercel/next.js#94678), static shells and runtime prefetches apply
 * it alike.
 */
const MIN_PREFETCHABLE_STALE = 30;

/**
 * Stale time under which an App Shell leaves a cache out (5 minutes), as
 * Next.js's `MIN_SHELL_STALE`: a client may keep the shell longer than the
 * cache's stale time. A static shell and a prefetch still render it.
 */
const MIN_SHELL_STALE = 300;

/** A cache result a shell render leaves out, as a dynamic hole. */
const OMITTED_FROM_SHELL: unique symbol = Symbol("vinext.omittedFromShell");
type ShellResult<T> = T | typeof OMITTED_FROM_SHELL;

type ShellCacheLife = { revalidate?: number | false; expire?: number; stale?: number };

function isShortLivedCacheLife(life: ShellCacheLife): boolean {
  return life.revalidate === 0 || (life.expire !== undefined && life.expire < DYNAMIC_EXPIRE);
}

function isSoonStaleCacheLife(life: ShellCacheLife): boolean {
  return life.stale !== undefined && life.stale < MIN_PREFETCHABLE_STALE;
}

function isShellStaleCacheLife(life: ShellCacheLife): boolean {
  return life.stale !== undefined && life.stale < MIN_SHELL_STALE;
}

/**
 * Used purely as `cause` for the nested-dynamic cache error: its captured stack
 * points at the inner "use cache" invocation that propagated a dynamic cache
 * life up to the outer cache. Constructed eagerly while the caller is still on
 * the synchronous stack.
 */
export class NestedDynamicUseCacheError extends Error {
  constructor() {
    super('This "use cache" has a dynamic cache life that was propagated to its parent.');
    this.name = 'Nested dynamic "use cache"';
  }
}

// ---------------------------------------------------------------------------
// Cache execution context — AsyncLocalStorage for cacheLife/cacheTag
// ---------------------------------------------------------------------------

export type CacheContext = {
  /** Tags collected via cacheTag() during execution */
  tags: string[];
  /** Cache life configs collected via cacheLife() — minimum-wins rule applies */
  lifeConfigs: CacheLifeConfig[];
  /** Resolved lives of nested caches; they only constrain fields cacheLife() left unset */
  nestedLifeConfigs: CacheLifeConfig[];
  /** Cache variant: "default" | "remote" | "private" */
  variant: string;
  /** Root params observed while producing this public cache entry. */
  readRootParamNames?: Set<string>;
  /** Whether cacheLife() was called with an explicit revalidate value */
  hasExplicitRevalidate: boolean;
  /** Whether cacheLife() was called with an explicit expire value */
  hasExplicitExpire: boolean;
  /**
   * The first nested public "use cache" invocation with a dynamic cache life
   * (revalidate === 0 or expire < DYNAMIC_EXPIRE) that propagated up to this
   * cache. Used as `cause` for the nested-dynamic cache error.
   */
  dynamicNestedCacheError: Error | undefined;
  /**
   * Dynamic request API error recorded inside this cache scope. This persists
   * even if user code catches the original throw, so the wrapper can avoid
   * storing request-specific output under a shared cache key.
   */
  invalidDynamicUsageError?: unknown;
  /**
   * Like Next.js's cache store `revalidate`: the shortest revalidate of a fetch
   * with an explicit `next.revalidate`, or of a nested cache, in this scope.
   * It lowers the cache's revalidate unless `cacheLife()` set one, never the
   * request's directly, and is what a later implicit fetch in the scope gets.
   */
  fetchRevalidate?: number;
};

// Store on globalThis via Symbol so headers.ts can detect "use cache" scope
// without a direct import (avoiding circular dependencies).
export const cacheContextStorage = getOrCreateAls<CacheContext>("vinext.cacheRuntime.contextAls");
// `unstable_cache()` owns a separate scope in cache.ts. Use the shared ALS
// registry directly here so checking the parent does not pull the full
// `next/cache` implementation into the use-cache runtime chunk.
const unstableCacheContextStorage = getOrCreateAls<boolean>("vinext.unstableCache.als");

// Register the context accessor so cacheLife()/cacheTag() in cache.ts can
// access the context without a circular import.
_registerCacheContextAccessor(() => cacheContextStorage.getStore() ?? null);

/**
 * Get the current cache context. Returns null if not inside a "use cache" function.
 */
export function getCacheContext(): CacheContext | null {
  return cacheContextStorage.getStore() ?? null;
}

// ---------------------------------------------------------------------------
// Lazy RSC module loading
// ---------------------------------------------------------------------------

/**
 * RSC serialization APIs from @vitejs/plugin-rsc/react/rsc.
 * Lazily loaded because they require the `react-server` condition, which only
 * the Vite RSC environment has; other environments may import this module.
 */
type RscModule = {
  renderToReadableStream: (
    data: unknown,
    options?: {
      onError?: (error: unknown) => string | undefined;
      signal?: AbortSignal;
      temporaryReferences?: unknown;
    },
  ) => ReadableStream<Uint8Array>;
  createFromReadableStream: <T>(
    stream: ReadableStream<Uint8Array>,
    options?: object,
    context?: { preserveServerReferences?: boolean },
  ) => Promise<T>;
  encodeReply: (v: unknown[], options?: unknown) => Promise<string | FormData>;
  createTemporaryReferenceSet: () => unknown;
  createClientTemporaryReferenceSet: () => unknown;
  decodeReply: (body: string | FormData, options?: unknown) => Promise<unknown[]>;
};

type SerializedCacheResult<TResult = unknown> = {
  result: TResult;
  cacheEntry: {
    body: string;
    headers: Record<string, string>;
  } | null;
};

function getUseCacheDeploymentIdDefine(): string | undefined {
  try {
    // Keep this direct reference so Vite's define transform can inline it for
    // Worker bundles where the process global might not exist at runtime.
    return process.env.__VINEXT_DEPLOYMENT_ID || process.env.NEXT_DEPLOYMENT_ID;
  } catch (error) {
    if (error instanceof ReferenceError) return undefined;
    throw error;
  }
}

function getUseCacheBuildIdDefine(): string | undefined {
  try {
    // Keep this direct reference so Vite's define transform can inline it for
    // Worker bundles where the process global might not exist at runtime.
    return process.env.__VINEXT_BUILD_ID;
  } catch (error) {
    if (error instanceof ReferenceError) return undefined;
    throw error;
  }
}

function getUseCacheKeySeed(): string | undefined {
  return getUseCacheDeploymentIdDefine() || getUseCacheBuildIdDefine();
}

/**
 * Build the shared-cache key for a "use cache" function from its build-scoped
 * identity and serialized arguments.
 *
 * This is a logical handler key, not a storage key. Backend-specific adapters
 * are responsible for mapping it to their physical key constraints after
 * applying any storage prefixes.
 *
 * Exported for testing.
 */
export function buildUseCacheKey(
  id: string,
  keySeed: string | undefined,
  argsKey?: string,
): string {
  const scopedId = keySeed ? `build:${encodeURIComponent(keySeed)}:${id}` : id;
  return argsKey === undefined ? `use-cache:${scopedId}` : `use-cache:${scopedId}:${argsKey}`;
}

let _rscModule: Promise<RscModule> | undefined;

function getRscModule(): Promise<RscModule> {
  return (_rscModule ??= shareIsolatePromise(
    import("@vitejs/plugin-rsc/react/rsc") as Promise<RscModule>,
  ));
}

// ---------------------------------------------------------------------------
// RSC stream helpers
// ---------------------------------------------------------------------------

/** Collect a ReadableStream<Uint8Array> into a single Uint8Array. */
async function collectStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    totalLength += value.length;
  }
  if (chunks.length === 1) return chunks[0];
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

/** Encode a Uint8Array as a base64 string for storage. Uses Node Buffer. */
function uint8ToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

/** Decode a base64 string back to Uint8Array. Uses Node Buffer. */
function base64ToUint8(base64: string): Uint8Array {
  return new Uint8Array(Buffer.from(base64, "base64"));
}

/** Create a ReadableStream from a Uint8Array. */
function uint8ToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

async function serializeCacheResult<TResult>(
  result: PromiseLike<TResult>,
  rsc: RscModule,
  fillWatch?: UseCacheFillWatch,
): Promise<SerializedCacheResult<TResult>> {
  const fillSignal = fillWatch?.signal;
  let serializationError: { value: unknown } | undefined;
  // A fallback shell aborts its renders once caches are ready. A lazy
  // component here can still be suspended on fallback params, and Flight
  // re-pings a rejected suspension forever unless this render aborts too.
  // A stalled fill aborts it as well (see `runCachedFunctionWithContext`).
  const shellSignal = getPprFallbackShellState()?.reactAbortController.signal;
  const stream = rsc.renderToReadableStream(result, {
    onError(error) {
      serializationError ??= { value: error };
      return undefined;
    },
    signal:
      shellSignal && fillSignal
        ? AbortSignal.any([shellSignal, fillSignal])
        : (shellSignal ?? fillSignal),
  });
  // Each chunk is progress: the deadlock probe waits for the fill to go idle.
  const observedStream = fillWatch
    ? stream.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            fillWatch.onProgress();
            controller.enqueue(chunk);
          },
        }),
      )
    : stream;
  const [returnStream, savedStream] = observedStream.tee();

  try {
    // Decode the value that the caller receives from the same Flight stream
    // whose other branch is persisted. This matches Next.js and ensures an
    // errored Flight row rejects the callable-cache invocation instead of
    // returning the original, unserializable object.
    const [deserializedResult, bytes] = await Promise.all([
      // Load the real module of each Server Action in the result, as Next.js's
      // `__next_require__` does, so the caller can invoke it. A preserved
      // reference only re-serializes, and throws when called, which broke a
      // cached action that generateStaticParams() or a render calls.
      rsc.createFromReadableStream<TResult>(returnStream, {}),
      // Draining the saved branch is part of cache entry generation: lazy
      // Server Components may execute here and contribute tags, cache life,
      // or root param dependencies to the active cache scope.
      collectStream(savedStream),
    ]);
    return {
      result: deserializedResult,
      cacheEntry: serializationError
        ? null
        : {
            body: uint8ToBase64(bytes),
            headers: { [VINEXT_RSC_MARKER_HEADER]: "1" },
          },
    };
  } catch (error) {
    throw serializationError?.value ?? error;
  }
}

// ---------------------------------------------------------------------------
// Cache life resolution
// ---------------------------------------------------------------------------

const CACHE_LIFE_FIELDS = ["stale", "revalidate", "expire"] as const;

/** Per field, the smallest value any config sets. */
function minimumCacheLife(configs: readonly CacheLifeConfig[]): CacheLifeConfig {
  const result: CacheLifeConfig = {};
  for (const config of configs) {
    for (const field of CACHE_LIFE_FIELDS) {
      const value = config[field];
      const current = result[field];
      if (value !== undefined && (current === undefined || value < current)) {
        result[field] = value;
      }
    }
  }
  return result;
}

/**
 * Resolve a cache scope's effective life, like Next.js's `collectResult`
 * (use-cache-wrapper.ts). A field set by `cacheLife()` takes the minimum
 * across those calls and wins over nested caches. Any other field takes the
 * minimum of the default profile and the nested caches' lives.
 */
function resolveCacheLife(ctx: CacheContext): CacheLifeConfig {
  const explicit = minimumCacheLife(ctx.lifeConfigs);
  const collected = minimumCacheLife([cacheLifeProfiles.default, ...ctx.nestedLifeConfigs]);
  const result: CacheLifeConfig = {};
  for (const field of CACHE_LIFE_FIELDS) {
    const value = explicit[field] ?? collected[field];
    if (value !== undefined) result[field] = value;
  }
  return result;
}

/**
 * Hand a finished cache scope's life to what encloses it, like Next.js's
 * `propagateCacheEntryMetadata`: an enclosing cache collects it as a nested
 * life, and only an outermost cache reaches the request.
 */
function propagateCacheLife(parentCtx: CacheContext | undefined, life: CacheLifeConfig): void {
  if (parentCtx) {
    parentCtx.nestedLifeConfigs.push(life);
    lowerScopeFetchRevalidate(parentCtx, life.revalidate);
  } else {
    _setRequestScopedCacheLife(life);
  }
}

/**
 * Lowers a cache scope's store revalidate, as Next.js's
 * `propagateCacheLifeAndTagsToRevalidateStore` does for a nested cache.
 */
function lowerScopeFetchRevalidate(ctx: CacheContext, revalidate: number | undefined): void {
  if (revalidate === undefined) return;
  ctx.fetchRevalidate = Math.min(ctx.fetchRevalidate ?? Infinity, revalidate);
}

/**
 * Like Next.js's `collectedRevalidate`, an explicit `cacheLife()` revalidate
 * wins; otherwise a fetch in the scope with a shorter `next.revalidate` lowers
 * the cache's.
 */
function lowerToFetchRevalidate(life: CacheLifeConfig, ctx: CacheContext): CacheLifeConfig {
  if (ctx.fetchRevalidate === undefined || ctx.hasExplicitRevalidate) return life;
  const revalidate = life.revalidate ?? cacheLifeProfiles.default.revalidate;
  if (revalidate !== undefined && revalidate <= ctx.fetchRevalidate) return life;
  return { ...life, revalidate: ctx.fetchRevalidate };
}

// ---------------------------------------------------------------------------
// Private per-request cache for "use cache: private"
// Uses AsyncLocalStorage for request isolation so concurrent requests
// on Workers don't share private cache entries.
// ---------------------------------------------------------------------------
export type PrivateCacheState = {
  _privateCache: Map<string, unknown> | null;
};

const _PRIVATE_FALLBACK_KEY = Symbol.for("vinext.cacheRuntime.privateFallback");
const _g = globalThis as unknown as Record<PropertyKey, unknown>;
const _privateAls = getOrCreateAls<PrivateCacheState>("vinext.cacheRuntime.privateAls");

const _privateFallbackState = (_g[_PRIVATE_FALLBACK_KEY] ??= {
  _privateCache: new Map<string, unknown>(),
} satisfies PrivateCacheState) as PrivateCacheState;

function _getPrivateState(): PrivateCacheState {
  if (isInsideUnifiedScope()) {
    const ctx = getRequestContext();
    if (ctx._privateCache === null) {
      ctx._privateCache = new Map();
    }
    return ctx;
  }
  return _privateAls.getStore() ?? _privateFallbackState;
}

/**
 * Run a function within a private cache ALS scope.
 * Ensures per-request isolation for "use cache: private" entries
 * on concurrent runtimes.
 */
export function runWithPrivateCache<T>(fn: () => Promise<T>): Promise<T>;
export function runWithPrivateCache<T>(fn: () => T | Promise<T>): T | Promise<T>;
export function runWithPrivateCache<T>(fn: () => T | Promise<T>): T | Promise<T> {
  if (isInsideUnifiedScope()) {
    return runWithUnifiedStateMutation((uCtx) => {
      uCtx._privateCache = new Map();
    }, fn);
  }
  const state: PrivateCacheState = {
    _privateCache: new Map(),
  };
  return _privateAls.run(state, fn);
}

/**
 * Clear the private per-request cache. Should be called at the start of each request.
 * Only needed when not using runWithPrivateCache() (legacy path).
 */
export function clearPrivateCache(): void {
  if (isInsideUnifiedScope()) {
    getRequestContext()._privateCache = new Map();
    return;
  }
  const state = _privateAls.getStore();
  if (state) {
    state._privateCache = new Map();
  } else {
    _privateFallbackState._privateCache = new Map();
  }
}

// ---------------------------------------------------------------------------
// Root-param-aware shared cache keys
// ---------------------------------------------------------------------------

const ROOT_PARAM_REDIRECT_HEADER = "x-vinext-use-cache-root-params";
const ROOT_PARAM_TAG_PREFIX = "__vinext_use_cache_root_param__:";
const _KNOWN_ROOT_PARAMS_KEY = Symbol.for("vinext.cacheRuntime.knownRootParamsByFunctionId");

const knownRootParamsByFunctionId = (_g[_KNOWN_ROOT_PARAMS_KEY] ??= new Map<
  string,
  Set<string>
>()) as Map<string, Set<string>>;

function addKnownRootParamNames(id: string, names: ReadonlySet<string>): Set<string> {
  const known = knownRootParamsByFunctionId.get(id);
  if (known) {
    for (const name of names) known.add(name);
    return known;
  }
  const created = new Set(names);
  knownRootParamsByFunctionId.set(id, created);
  return created;
}

function computeRootParamsCacheKeySuffix(
  rootParams: RootParams,
  paramNames: ReadonlySet<string>,
): string {
  if (paramNames.size === 0) return "";
  return `:root-params:${JSON.stringify(
    [...paramNames].sort().map((name) => [name, rootParams[name]]),
  )}`;
}

function rootParamNamesFromTags(tags: readonly string[] | undefined): Set<string> {
  const names = new Set<string>();
  for (const tag of tags ?? []) {
    if (tag.startsWith(ROOT_PARAM_TAG_PREFIX)) {
      names.add(tag.slice(ROOT_PARAM_TAG_PREFIX.length));
    }
  }
  return names;
}

function isRootParamRedirect(entry: CacheHandlerValue | null): boolean {
  return (
    entry?.value?.kind === "FETCH" && entry.value.data.headers[ROOT_PARAM_REDIRECT_HEADER] === "1"
  );
}

/**
 * A hit skips the function, so the root params its earlier runs read count
 * toward a shell's vary params instead.
 */
function recordRootParamNamesInShellVaryParams(names: ReadonlySet<string> | undefined): void {
  if (names) recordPprFallbackShellVaryParams(getPprFallbackShellState(), names);
}

function propagateRootParamNamesToParent(names: ReadonlySet<string> | undefined): void {
  if (!names || names.size === 0) return;
  const parent = cacheContextStorage.getStore();
  if (!parent || parent.variant === "private") return;
  for (const name of names) parent.readRootParamNames?.add(name);
}

// ---------------------------------------------------------------------------
// Core runtime: registerCachedFunction
// ---------------------------------------------------------------------------

export type RegisterCachedFunctionOptions = {
  /**
   * Whether the original function declaration accepts a second argument.
   * Function.length cannot represent default or rest parameters, so the
   * transform records this separately for metadata parent resolution.
   */
  acceptsSecondArgument?: boolean;
  /** Number of declared arguments supplied by the directive transform. */
  argumentCount?: number;
  /**
   * Set only for an inline function that closes over values. It decrypts the
   * capture envelope bound ahead of the call arguments and must reject any
   * other first argument.
   */
  decryptCaptures?: (value: unknown) => Promise<unknown[]>;
  encodeInvocation?: (args: CacheFlightArguments) => Promise<string>;
  serverReferenceId?: string;
};

// Like Next.js, an entry past its `expire` is a miss: it is regenerated, never served. A
// stale entry is served only when nothing will persist the value, and then regenerates in
// the background; see `shouldRevalidateStaleCacheEntryInForeground`.
function isServableCacheState(cacheState: string | undefined): boolean {
  if (cacheState === "expired") return false;
  if (cacheState !== "stale") return true;
  return !shouldRevalidateStaleCacheEntryInForeground();
}

// Like Next.js, the background regeneration feeds neither its cache life nor its tags (its
// own or its fetches') back into the request, or an enclosing cache, that served the stale
// value.
//
// Like Next.js (`backgroundRevalidations` in use-cache-wrapper.ts), one regeneration runs per
// lookup key at a time. It stays registered until its handler write settles, so a request that
// reads the stale entry meanwhile serves it without regenerating again.
const backgroundRegenerations = new Map<string, Promise<void>>();

function regenerateInBackground(
  id: string,
  cacheKey: string,
  regenerate: () => Promise<unknown>,
): void {
  const regeneration: Promise<void> = runWithDetachedCacheObservations(() =>
    runWithDetachedFetchObservations(() => cacheContextStorage.exit(regenerate)),
  )
    .then(
      () => undefined,
      (error: unknown) => {
        console.error(`[vinext] use cache: background regeneration failed for ${id}:`, error);
      },
    )
    .finally(() => {
      if (backgroundRegenerations.get(cacheKey) === regeneration) {
        backgroundRegenerations.delete(cacheKey);
      }
    });
  backgroundRegenerations.set(cacheKey, regeneration);
  if (isInsideUnifiedScope()) getRequestContext().executionContext?.waitUntil(regeneration);
}

/**
 * Register a function as a cached function. This is called by the Vite
 * transform for each "use cache" function.
 *
 * @param fn - The original async function
 * @param id - A stable identifier for the function (module path + export name)
 * @param variant - Cache variant: "" (default/shared), "remote", "private"
 * @returns A wrapper function that checks cache before calling the original
 */
export function registerCachedFunction<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => Promise<TResult>,
  id: string,
  variant?: string,
  options: RegisterCachedFunctionOptions = {},
): (...args: TArgs) => Promise<TResult> {
  const cacheVariant = variant ?? "";
  // Next.js omits page searchParams only from public caches. A private cache
  // may read them, so they stay in its cache key (use-cache-wrapper.ts restores
  // `outerSearchParams` when `isPrivate`).
  const omitAppPageSearchParams = cacheVariant !== "private";
  // A replayable entry stores this reference ID for Response Store
  // regeneration. Keep entries produced with an older build's opaque alias
  // unreachable if a stable deployment/build ID is reused.
  const cacheFunctionId = options.serverReferenceId
    ? JSON.stringify([id, options.serverReferenceId])
    : id;

  // In dev mode, skip the shared cache so code changes are immediately
  // visible after HMR. Without this, the MemoryCacheHandler returns stale
  // results because the cache key (module path + export name) doesn't
  // change when the file is edited — only the function body changes.
  // Per-request ("use cache: private") caching still works in dev since
  // it's scoped to a single request and doesn't persist across HMR.
  const isDev = typeof process !== "undefined" && process.env.NODE_ENV === "development";

  const invoke = (args: TArgs, replay?: CacheFlightArguments): Promise<TResult> => {
    // Like Next.js (vercel/next.js#96426), a cache read reached only after uncached IO
    // outlived the prerender is not part of it. Reject instead of running the function
    // and filling an entry the ended prerender can no longer use.
    const outerWorkUnit = workUnitAsyncStorage.getStore();
    if (
      (outerWorkUnit?.type === "prerender" || outerWorkUnit?.type === "prerender-runtime") &&
      outerWorkUnit.renderSignal.aborted
    ) {
      return makeHangingPromise<TResult>(
        outerWorkUnit.renderSignal,
        outerWorkUnit.route ?? "unknown",
        '"use cache" called after prerender ended',
      );
    }
    if (cacheVariant === "private") {
      const parentCtx = cacheContextStorage.getStore();
      if (parentCtx && parentCtx.variant !== "private") {
        throwPrivateUseCacheInsidePublicUseCacheError();
      }
      if (unstableCacheContextStorage.getStore() === true) {
        throwPrivateUseCacheInsideUnstableCacheError();
      }
      if (workUnitAsyncStorage.getStore()?.type === "generate-static-params") {
        throwPrivateUseCacheOutsideRequestError();
      }
      // Next.js decides that a private cache requires request-time execution at
      // the cache boundary, before key serialization or any private user code.
      const expression = '"use cache: private"';
      // A shell, rendered in a prerender work unit or not, leaves the cache to a
      // hole each request resumes, so it doesn't make the shell itself dynamic.
      // A runtime prefetch's shell renders it.
      const fallbackShellPromise =
        createPprFallbackShellRequestDataSuspensePromise<TResult>(expression);
      if (fallbackShellPromise) return fallbackShellPromise;
      markDynamicUsage();
      const workUnit = workUnitAsyncStorage.getStore();
      // A runtime prerender renders private caches, as Next.js's does.
      const isPrerenderWorkUnit =
        workUnit?.type === "prerender" || workUnit?.type === "prerender-client";
      if (isPrerenderWorkUnit) {
        if (isRouteCacheabilityProbe()) {
          recordRouteCacheabilityProbeBailout("private-cache", {
            cacheable: false,
            dynamicUsage: true,
            reason: `${expression} requires request-time execution`,
          });
        }
        suppressHangingPromiseAbortRejections(workUnit.renderSignal);
        workUnit.signalPrerenderBailout?.(expression);
        return new Promise<TResult>(() => {});
      }
      if (isRouteCacheabilityProbe()) {
        recordRouteCacheabilityProbeBailout("private-cache", {
          cacheable: false,
          dynamicUsage: true,
          classificationFailure: true,
          reason: `${expression} probe was not running in a prerender work unit`,
        });
        return new Promise<TResult>(() => {});
      }
    }

    // Like Next.js's final prerender, a shell leaves a short-lived outermost
    // cache out: it's not worth a static shell, so its lifetime and tags don't
    // count toward the shell's either. The value is still stored for requests.
    // A runtime prefetch keeps short-lived caches. Both leave out those about
    // to go stale, and an App Shell those that go stale within its own life.
    const shellState = cacheContextStorage.getStore() ? null : getPprFallbackShellState();
    const omitFromShell = (life: ShellCacheLife | undefined) =>
      shellState?.phase === "final" &&
      life !== undefined &&
      (isSoonStaleCacheLife(life) ||
        (!shellState.isRuntimePrefetch && isShortLivedCacheLife(life)) ||
        (shellState.prefetchStage === "shell" && isShellStaleCacheLife(life)));

    const task = trackPprFallbackShellCacheTask(async (): Promise<ShellResult<TResult>> => {
      const codec = await getRscModule();
      const clientReferences = codec.createClientTemporaryReferenceSet();
      const serverReferences = codec.createTemporaryReferenceSet();
      const rsc: RscModule = {
        ...codec,
        renderToReadableStream: (value, options) =>
          codec.renderToReadableStream(value, {
            ...options,
            temporaryReferences: serverReferences,
          }),
        createFromReadableStream: (stream, options, context) =>
          codec.createFromReadableStream(
            stream,
            {
              ...options,
              temporaryReferences: clientReferences,
            },
            context,
          ),
      };
      const keySeed = getUseCacheKeySeed();
      const captures =
        !replay && options.decryptCaptures ? await options.decryptCaptures(args[0]) : undefined;
      const hasCaptureEnvelope = captures !== undefined;
      // Like Next.js (use-cache-wrapper.ts, `isPageSegmentFunction`), page
      // semantics come only from the invocation: the page component, page
      // probe and page metadata/viewport call sites mark a cache function's
      // props with `$$isPage`, and Response Store replay args keep it. Where
      // the function is defined does not matter, and a direct user call is an
      // ordinary cache call. Read and remove the marker here.
      //
      // The call site passes the props as its first argument, but arguments
      // bound ahead of it arrive first: a capture envelope, or values bound by
      // user code with `.bind(null, ...)`. So locate the marked props instead
      // of assuming an index. Positions are the same in `args`/`admittedArgs`
      // (envelope) and `executionArgs` (captures).
      // Discard unused props before locating framework markers. A zero-argument
      // cached page/layout must neither serialize nor reconstruct its props.
      const limitedArgs =
        options.argumentCount === undefined
          ? args
          : hasCaptureEnvelope
            ? [args[0], ...args.slice(1, 1 + options.argumentCount)]
            : args.slice(0, options.argumentCount);
      const pagePropsArgIndex =
        replay?.pagePropsIndex ?? limitedArgs.findIndex(hasUseCachePageMarker);
      const layoutPropsArgIndex =
        replay?.layoutPropsIndex ?? limitedArgs.findIndex(hasUseCacheLayoutMarker);
      const isPageInvocation = pagePropsArgIndex !== -1;
      const segmentPropsIndex = isPageInvocation ? pagePropsArgIndex : layoutPropsArgIndex;
      const admittedArgs =
        segmentPropsIndex !== -1 && !replay
          ? replaceArgument(
              limitedArgs,
              segmentPropsIndex,
              withoutUseCacheSegmentMarker(
                limitedArgs[segmentPropsIndex] as Record<string, unknown>,
                isPageInvocation,
              ),
            )
          : limitedArgs;
      const executionArgs = hasCaptureEnvelope
        ? [captures, ...admittedArgs.slice(1)]
        : admittedArgs;
      const outerParams =
        !replay && segmentPropsIndex !== -1
          ? (executionArgs[segmentPropsIndex] as Record<string, unknown>).params
          : undefined;
      const fallbackParams = getFallbackParamsSnapshot(outerParams);
      const serializationArgs = fallbackParams
        ? replaceArgument(executionArgs, segmentPropsIndex, {
            ...(executionArgs[segmentPropsIndex] as Record<string, unknown>),
            params: fallbackParams,
          })
        : executionArgs;
      const pagePropsIndex =
        omitAppPageSearchParams && isPageInvocation ? pagePropsArgIndex : undefined;
      // React owns argument semantics. Execute and persist exactly the same
      // multipart snapshot, including native File metadata; key it like Next.js.
      const keyArgs =
        pagePropsIndex === undefined
          ? serializationArgs
          : toReplayablePageArgs(serializationArgs, pagePropsIndex);
      const flightArguments =
        replay ??
        (await snapshotFlightReply(
          await waitForPprFallbackShellCacheInput(
            rsc.encodeReply(keyArgs, { temporaryReferences: clientReferences }),
          ),
          isPageInvocation ? pagePropsArgIndex : undefined,
        ));
      if (!replay && layoutPropsArgIndex !== -1) {
        flightArguments.layoutPropsIndex = layoutPropsArgIndex;
      }
      let cacheKey = buildUseCacheKey(
        cacheFunctionId,
        keySeed,
        flightArgumentsKey(flightArguments),
      );
      let callArgs = (await rsc.decodeReply(restoreFlightReply(flightArguments), {
        temporaryReferences: serverReferences,
      })) as TArgs;

      if (segmentPropsIndex !== -1) {
        const props = callArgs[segmentPropsIndex] as Record<string, unknown>;
        callArgs = replaceArgument(callArgs, segmentPropsIndex, {
          ...props,
          params: restoreThenableParams(
            (await props.params) as Record<string, string | string[]>,
            outerParams,
          ),
        }) as TArgs;
      }
      // The encoded args omit a public page's searchParams. Access must still
      // fail like Next's erroring searchParams, including on a replay.
      const callFn =
        segmentPropsIndex !== -1 && pagePropsIndex !== undefined
          ? withErroringPageSearchParams(fn, pagePropsIndex)
          : fn;

      if (fallbackParams) {
        const placeholderShellState = getPprFallbackShellState();
        if (placeholderShellState) placeholderShellState.hasPlaceholderParamCache = true;
        // Speculative shell params are incomplete: a placeholder must not hit
        // a concrete route's entry or become an unguarded persisted replay.
        // Keep decoded values plus lazy framework suspension for execution;
        // concrete params still follow the normal cache path below.
        const execution = await executeWithContext(
          callFn,
          callArgs,
          cacheVariant,
          rsc,
          omitFromShell,
        );
        return execution.isOmittedFromShell ? OMITTED_FROM_SHELL : execution.result;
      }

      // "use cache: private" uses per-request in-memory cache
      if (cacheVariant === "private") {
        const privateCache = _getPrivateState()._privateCache!;
        const privateHit = privateCache.get(cacheKey) as
          | {
              isOmittedFromShell: boolean;
              result: TResult;
              serialized?: SerializedCacheResult["cacheEntry"];
            }
          | undefined;
        if (privateHit !== undefined) {
          if (privateHit.isOmittedFromShell) return OMITTED_FROM_SHELL;
          // The private cache is heterogeneous across cached functions; the key
          // includes this function's stable id, so a hit belongs to this TResult.
          if (privateHit.serialized) {
            return rsc.createFromReadableStream<TResult>(
              uint8ToStream(base64ToUint8(privateHit.serialized.body)),
              {},
            );
          }
          return privateHit.result;
        }

        const execution = await executeWithContext(
          callFn,
          callArgs,
          cacheVariant,
          rsc,
          omitFromShell,
        );
        if (execution.cacheable) privateCache.set(cacheKey, execution);
        return execution.isOmittedFromShell ? OMITTED_FROM_SHELL : execution.result;
      }

      // Draft mode joins dev in skipping shared cache lookup/storage: the key
      // covers function id, build seed and arguments but not draft state, so a
      // preview request would otherwise seed unpublished content into an entry
      // later served to public requests. Mirrors Next.js's `isDraftMode` guard.
      if (isDev || isDraftModeEnabled()) {
        // A dev fill can be probed for a deadlock: the probe replays this
        // call by its server reference and encoded arguments.
        const probeTarget =
          isDev && options.serverReferenceId
            ? { referenceId: options.serverReferenceId, args: flightArguments }
            : undefined;
        return (
          await executeWithContext(callFn, callArgs, cacheVariant, rsc, undefined, probeTarget)
        ).result;
      }

      // Shared cache ("use cache" / "use cache: remote")
      const handler = getDataCacheHandler();
      const rootParams = getCurrentRootParams();
      const knownRootParamNames = knownRootParamsByFunctionId.get(id);
      const coarseCacheKey = cacheKey;
      if (knownRootParamNames && rootParams) {
        cacheKey += computeRootParamsCacheKeySuffix(rootParams, knownRootParamNames);
      }

      // Check cache — deserialize via RSC stream when available, JSON otherwise.
      // Pass soft tags so that revalidatePath() / revalidateTag() invalidation
      // applies to "use cache" entries even when the entry carries no hard tags.
      // The soft tags are path-derived implicit tags set by the enclosing route
      // handler or page dispatch — see setCurrentFetchSoftTags in fetch-cache.ts.
      const softTags = getCurrentFetchSoftTags();
      // A resumed fallback shell renders its cached parts from the values it
      // was built with, whatever their age, like Next.js's resume data cache.
      // Only a tag this request revalidated bypasses it. The coarse key is
      // enough: a shell keeps its root params concrete. A nested cache never
      // reads it, so a hit has no enclosing cache to key by root params.
      const resumeEntry = readUseCacheResumeDataCacheEntry(coarseCacheKey);
      if (resumeEntry && !_hasPendingRevalidatedTag([...resumeEntry.tags, ...softTags])) {
        if (omitFromShell(resumeEntry.cacheControl)) return OMITTED_FROM_SHELL;
        try {
          const result = await rsc.createFromReadableStream<TResult>(
            uint8ToStream(base64ToUint8(resumeEntry.body)),
            {},
            { preserveServerReferences: true },
          );
          propagateCacheTagsToRequest(resumeEntry.tags);
          recordRootParamNamesInShellVaryParams(knownRootParamNames);
          recordRequestScopedCacheControl(resumeEntry.cacheControl);
          collectUseCacheResumeDataCacheEntry(coarseCacheKey, resumeEntry);
          return result;
        } catch {
          // A corrupted entry falls through to the cache handler.
        }
      }
      // A handler failure (e.g. a transient KV error, or a key the store
      // rejects) must not surface as a render error: fall through to fresh
      // execution so control-flow signals like notFound()/redirect() thrown by
      // `fn` still propagate with their digest intact instead of being masked
      // by the handler's own exception.
      //
      // Like Next.js's `shouldForceRevalidate`, an on-demand revalidation
      // (`res.revalidate()`) ignores the existing entry but still executes and
      // stores the fresh result below.
      let existing: CacheHandlerValue | null = null;
      // Recorded before the read: a regeneration observed here may finish and unregister
      // while a slow read is still returning the entry it is replacing.
      let observedRegeneration = backgroundRegenerations.get(cacheKey);
      // Passed to these reads and the writes below, so a handler can tell a write
      // filling what a read missed.
      const cacheRead = {};
      if (!_hasPendingRevalidatedTag(softTags) && !_isOnDemandRevalidate()) {
        try {
          existing = await handler.get(cacheKey, { kind: "FETCH", softTags, cacheRead });
        } catch (error) {
          console.error("[vinext] use cache: handler.get failed; treating as a cache miss:", error);
        }
      }
      const redirectValue = existing?.value;
      // A redirect read stale and followed, which the redirect's own write refreshes.
      let staleRedirect: CacheHandlerValue | undefined;
      if (
        isRootParamRedirect(existing) &&
        isServableCacheState(existing?.cacheState) &&
        rootParams &&
        redirectValue?.kind === "FETCH" &&
        !_hasPendingRevalidatedTag([...(redirectValue.tags ?? []), ...softTags])
      ) {
        const redirectNames = rootParamNamesFromTags(redirectValue.tags);
        const combinedNames = addKnownRootParamNames(id, redirectNames);
        cacheKey = coarseCacheKey + computeRootParamsCacheKeySuffix(rootParams, combinedNames);
        if (existing?.cacheState) staleRedirect = existing;
        observedRegeneration = backgroundRegenerations.get(cacheKey);
        try {
          existing = await handler.get(cacheKey, { kind: "FETCH", softTags, cacheRead });
        } catch (error) {
          console.error("[vinext] use cache: handler.get failed; treating as a cache miss:", error);
          existing = null;
        }
      }
      // Execute the function and store its result. A background regeneration doesn't
      // propagate: the request already used the stale value, which it passes as staleEntry.
      const generate = async (
        propagate: boolean,
        staleEntry?: CacheHandlerValue,
      ): Promise<ShellResult<TResult>> => {
        // Like Next.js, an entry is dated from when its generation started, so a tag
        // invalidated while it ran still covers it.
        const timestamp = Date.now();
        // A background regeneration isn't part of the shell render, so only a
        // propagating generation can be left out of it.
        const { result, ctx, effectiveLife, isOmittedFromShell, collectedResult } =
          await runCachedFunctionWithContext(
            callFn,
            callArgs,
            cacheVariant,
            (value, _context, fillWatch) => serializeCacheResult(value, rsc, fillWatch),
            propagate ? omitFromShell : undefined,
          );

        const rootParamNames =
          ctx.readRootParamNames && ctx.readRootParamNames.size > 0
            ? addKnownRootParamNames(id, ctx.readRootParamNames)
            : knownRootParamsByFunctionId.get(id);

        if (propagate && !isOmittedFromShell) {
          // Bubble the cache scope's tags up to the surrounding request so the
          // enclosing page / route-handler ISR entry is tagged for on-demand
          // revalidation (issue #1453). `ctx.tags` already includes any nested
          // child cache's tags via `runCachedFunctionWithContext`.
          propagateCacheTagsToRequest(ctx.tags);
        }
        const revalidateSeconds =
          effectiveLife.revalidate ?? cacheLifeProfiles.default.revalidate ?? 900;

        // Serialization ran while the cache ALS was active so lazy Server
        // Component work is reflected in `ctx` before selecting the final key.
        if (collectedResult?.cacheEntry) {
          try {
            let cacheFunctionInvocation: VinextCacheFunctionInvocation | undefined;
            if (options.serverReferenceId && options.encodeInvocation) {
              try {
                cacheFunctionInvocation = {
                  // Like the cache key, a public page cache replays without the
                  // page's searchParams: encoding them would read search params
                  // and turn every cached page render dynamic.
                  encryptedArgs: await options.encodeInvocation(flightArguments),
                  referenceId: options.serverReferenceId,
                  rootParams: Object.fromEntries(
                    Object.entries(rootParams ?? {}).filter((entry) => entry[1] !== undefined),
                  ) as Record<string, string | string[]>,
                  softTags,
                };
              } catch {
                // Some request-local values cannot be replayed after this render.
              }
            }
            const serialized = collectedResult.cacheEntry;
            if (propagate) {
              collectUseCacheResumeDataCacheEntry(coarseCacheKey, {
                body: serialized.body,
                cacheControl: {
                  revalidate: revalidateSeconds,
                  expire: effectiveLife.expire,
                  stale: effectiveLife.stale,
                },
                tags: ctx.tags,
              });
            }
            const cacheValue = {
              kind: "FETCH",
              data: {
                headers: serialized.headers,
                body: serialized.body,
                url: cacheKey,
              },
              tags: ctx.tags,
              revalidate: revalidateSeconds,
            } satisfies CachedFetchValue;
            const cacheContext = {
              fetchCache: true,
              tags: ctx.tags,
              timestamp,
              cacheRead,
              ...(cacheFunctionInvocation ? { cacheFunctionInvocation } : {}),
              cacheControl: {
                revalidate: revalidateSeconds,
                expire: effectiveLife.expire,
                // Persisted so a later hit re-registers the same claim; otherwise
                // the enclosing render's minimum depends on cache temperature.
                stale: effectiveLife.stale,
              },
            };

            let write: Promise<unknown>;
            if (rootParamNames && rootParamNames.size > 0 && rootParams) {
              const specificCacheKey =
                coarseCacheKey + computeRootParamsCacheKeySuffix(rootParams, rootParamNames);
              const redirectTags = [
                ...ctx.tags,
                ...[...rootParamNames].map((name) => ROOT_PARAM_TAG_PREFIX + name),
              ];
              // Write the useful entry last, once the redirect's write settles. A
              // bounded LRU that can retain only one of the pair must keep the
              // specific value, not the redirect. A failed redirect write still
              // stores the specific value.
              try {
                await handler.set(
                  coarseCacheKey,
                  {
                    kind: "FETCH",
                    data: {
                      headers: { [ROOT_PARAM_REDIRECT_HEADER]: "1" },
                      body: "",
                      url: coarseCacheKey,
                    },
                    tags: redirectTags,
                    revalidate: revalidateSeconds,
                  },
                  {
                    ...cacheContext,
                    tags: redirectTags,
                    // A cold isolate reads the coarse key first.
                    ...(coarseCacheKey === cacheKey
                      ? staleEntry && { staleEntry }
                      : staleRedirect && { staleEntry: staleRedirect }),
                  },
                );
              } catch {
                // The specific entry is still worth storing.
              }
              cacheValue.data.url = specificCacheKey;
              write = handler.set(specificCacheKey, cacheValue, {
                ...cacheContext,
                // The stale entry this write refreshes, so a handler can tell a refresh
                // from a write.
                ...(staleEntry && specificCacheKey === cacheKey ? { staleEntry } : {}),
              });
            } else {
              write = handler.set(cacheKey, cacheValue, {
                ...cacheContext,
                ...(staleEntry ? { staleEntry } : {}),
              });
            }
            const stored = write.then(
              () => undefined,
              () => {
                // A handler failure skips caching but must not fail the render.
              },
            );
            // Like Next.js, which queues the write on the work store, a call in a
            // render, Server Action or route handler returns once the (specific
            // entry's) write has started, and the request keeps it alive. A
            // background regeneration is the write, so it waits.
            if (propagate && isInsideWorkStoreScope()) {
              if (isInsideUnifiedScope()) getRequestContext().executionContext?.waitUntil(stored);
            } else {
              await stored;
            }
          } catch {
            // A handler failure skips caching but must not fail the render.
          }
        }

        if (isOmittedFromShell) return OMITTED_FROM_SHELL;
        return collectedResult ? collectedResult.result : result;
      };

      if (
        existing?.value &&
        existing.value.kind === "FETCH" &&
        existing.value.data.headers[VINEXT_RSC_MARKER_HEADER] === "1" &&
        isServableCacheState(existing.cacheState) &&
        !_hasPendingRevalidatedTag([...(existing.value.tags ?? []), ...softTags])
      ) {
        if (omitFromShell(existing.cacheControl)) return OMITTED_FROM_SHELL;
        try {
          propagateRootParamNamesToParent(knownRootParamsByFunctionId.get(id));
          recordRootParamNamesInShellVaryParams(knownRootParamsByFunctionId.get(id));
          // Surface the cached entry's tags to the surrounding request so the
          // enclosing page / route-handler ISR entry carries them even on a data
          // cache HIT — otherwise `revalidateTag()` could not evict the rendered
          // output that embeds this cached value (issue #1453).
          propagateCacheTagsToRequest(existing.value.tags);
          const result = await rsc.createFromReadableStream<TResult>(
            uint8ToStream(base64ToUint8(existing.value.data.body)),
            {},
          );
          recordRequestScopedCacheControl(existing.cacheControl);
          // vinext always stores a lifetime. Without one, a custom handler's
          // entry may be short-lived, so a resumed request runs it again.
          if (existing.cacheControl) {
            collectUseCacheResumeDataCacheEntry(coarseCacheKey, {
              body: existing.value.data.body,
              cacheControl: existing.cacheControl,
              tags: existing.value.tags ?? [],
            });
          }
          if (
            existing.cacheState === "stale" &&
            observedRegeneration === undefined &&
            !backgroundRegenerations.has(cacheKey)
          ) {
            const staleEntry = existing;
            regenerateInBackground(id, cacheKey, () => generate(false, staleEntry));
          }
          return result;
        } catch {
          // Corrupted entry, fall through to re-execute
        }
      }

      return generate(true, existing?.cacheState ? existing : undefined);
    }, cacheVariant);
    if (shellState === null) return task as Promise<TResult>;
    return task.then((result) =>
      result === OMITTED_FROM_SHELL
        ? createPprFallbackShellSuspensePromiseForState<TResult>(shellState, 'dynamic "use cache"')
        : result,
    );
  };

  const cachedFn = memoizeInCacheScope((...args: TArgs) => invoke(args));
  replayableFunctions.set(cachedFn, (data) => invoke([] as unknown as TArgs, data));

  // Preserve the original function's arity on the wrapper. The wrapper is
  // declared as `(...args)` (arity 0), which hides the original signature.
  // Callers like `resolveModuleMetadata` rely on `fn.length` to decide whether
  // to pass optional arguments (e.g. the `parent` metadata) — matching Next.js,
  // which omits the `parent` argument when a cached `generateMetadata` does not
  // declare/use it, so non-serializable parent values (like a `URL`
  // `metadataBase`) never reach the cache-key encoder.
  // Function `length` is always `configurable: true` per spec, so this is safe.
  Object.defineProperty(cachedFn, "length", { value: fn.length, configurable: true });

  // Tag the wrapper so callers (e.g. the OTel tracer extension) can detect
  // that this is a "use cache" function without relying on React server
  // reference internals.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (cachedFn as any)[USE_CACHE_FUNCTION_SYMBOL] = true;

  if (options.acceptsSecondArgument !== undefined) {
    Reflect.set(cachedFn, USE_CACHE_ACCEPTS_SECOND_ARGUMENT_SYMBOL, options.acceptsSecondArgument);
  }

  return cachedFn;
}

/** Memoize in one React render without skipping cache guards or scoped serialization. */
export function memoizeInCacheScope<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => TResult,
): (...args: TArgs) => TResult {
  const memoized = reactCache(
    (
      _parent: CacheContext | undefined,
      _workUnit: ReturnType<typeof workUnitAsyncStorage.getStore>,
      _unstable: boolean,
      ...args: TArgs
    ) => fn(...args),
  );
  return (...args) =>
    memoized(
      cacheContextStorage.getStore(),
      workUnitAsyncStorage.getStore(),
      unstableCacheContextStorage.getStore() === true,
      ...args,
    );
}

/** @internal Symbol used to identify "use cache" wrapper functions. */
const USE_CACHE_FUNCTION_SYMBOL = Symbol.for("vinext.useCacheFunction");
/** @internal Symbol carrying transform-derived cached function argument metadata. */
const USE_CACHE_ACCEPTS_SECOND_ARGUMENT_SYMBOL = Symbol.for("vinext.useCacheAcceptsSecondArgument");

/** Whether a loaded server reference is a transformed `"use cache"` function. */
export function isUseCacheFunction(
  value: unknown,
): value is (...args: unknown[]) => Promise<unknown> {
  return isUseCacheFunctionReference(value);
}

function throwPrivateUseCacheInsidePublicUseCacheError(): never {
  const error = createUseCachePrivateInsidePublicUseCacheError();
  const ctx = getRequestContext();
  if (ctx) ctx.invalidDynamicUsageError = error;
  throw error;
}

function throwPrivateUseCacheInsideUnstableCacheError(): never {
  const error = createUseCachePrivateInsideUnstableCacheError();
  const ctx = getRequestContext();
  if (ctx) ctx.invalidDynamicUsageError = error;
  throw error;
}

function throwPrivateUseCacheOutsideRequestError(): never {
  const error = new Error('"use cache: private" cannot be used outside of a request context.');
  const ctx = getRequestContext();
  if (ctx) ctx.invalidDynamicUsageError = error;
  throw error;
}

function recordRequestScopedCacheControl(cacheControl: CacheControlMetadata | undefined): void {
  if (cacheControl === undefined) return;
  // A hit must contribute the same claim its producing execution did — to the
  // enclosing cache scope when nested, else to the request (like the MISS
  // path's `propagateCacheLife`); otherwise the inner claim vanishes once the
  // outer entry goes warm.
  const life: CacheLifeConfig = {
    // `false` is an indefinite lifetime and does not constrain the enclosing
    // scope's finite revalidation window.
    revalidate: cacheControl.revalidate === false ? undefined : cacheControl.revalidate,
    expire: cacheControl.expire,
    stale: cacheControl.stale,
  };
  const parentCtx = cacheContextStorage.getStore();
  propagateCacheLife(parentCtx, life);

  // A warm nested HIT must preserve the same dynamic-cache validation as the
  // MISS that produced it. The persisted cache-control fields already contain
  // the values Next.js checks at the cache read site, so derive the signal
  // from them instead of extending the stored payload. Capture the current
  // inner-cache call site while it is still on the stack; the enclosing scope
  // later applies its explicit cacheLife suppression exactly as on a MISS.
  if (
    parentCtx &&
    parentCtx.variant !== "private" &&
    (cacheControl.revalidate === 0 ||
      (cacheControl.expire !== undefined && cacheControl.expire < DYNAMIC_EXPIRE))
  ) {
    const error = new NestedDynamicUseCacheError();
    if (typeof Error.captureStackTrace === "function") {
      Error.captureStackTrace(error, recordRequestScopedCacheControl);
    }
    parentCtx.dynamicNestedCacheError ??= error;
  }
}

/**
 * Bubble a `"use cache"` scope's tags toward where they can drive invalidation.
 *
 * When this cache is nested inside another (`parentCtx` present), the tags flow
 * into the parent scope so they end up on the outer cache entry — mirroring
 * Next.js's `propagateCacheLifeAndTagsToRevalidateStore`. The outermost scope
 * (no parent) instead records onto the surrounding request's collected tags, so
 * the enclosing page / route-handler ISR entry carries them and `revalidateTag`
 * can evict the rendered output (issue #1453).
 *
 * Used by both the data cache HIT and MISS paths. On MISS the parent-bubble for
 * the *executed* scope also happens in `runCachedFunctionWithContext`; this keeps
 * the HIT path (where that function never runs) correct without dropping a nested
 * inner entry's stored tags. Deduped to keep tag lists tidy.
 */
function propagateCacheTagsToRequest(tags: readonly string[] | undefined): void {
  if (!tags || tags.length === 0) return;
  const parentCtx = cacheContextStorage.getStore();
  if (parentCtx) {
    for (const tag of tags) {
      if (!parentCtx.tags.includes(tag)) {
        parentCtx.tags.push(tag);
      }
    }
    return;
  }
  addCollectedRequestTags(tags);
}

// ---------------------------------------------------------------------------
// Helper: execute function within cache context
// ---------------------------------------------------------------------------

// oxlint-disable-next-line @typescript-eslint/no-explicit-any
async function executeWithContext<T extends (...args: any[]) => Promise<any>>(
  fn: T,
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  args: any[],
  variant: string,
  rsc: RscModule,
  omitFromShell?: (life: CacheLifeConfig) => boolean,
  probeTarget?: UseCacheProbeTarget,
): Promise<{
  isOmittedFromShell: boolean;
  result: Awaited<ReturnType<T>>;
  cacheable: boolean;
  serialized?: SerializedCacheResult["cacheEntry"];
}> {
  const { result, ctx, isOmittedFromShell, collectedResult } = await runCachedFunctionWithContext<
    T,
    SerializedCacheResult<Awaited<ReturnType<T>>> | null
  >(
    fn,
    args,
    variant,
    (value, _context, fillWatch) => serializeCacheResult(value, rsc, fillWatch),
    omitFromShell,
    probeTarget,
  );
  // A cache left out of a shell doesn't count toward its lifetime (see
  // `runCachedFunctionWithContext`). Otherwise, as on the shared MISS path, the
  // scope's tags, its fetches' included, reach the request.
  if (!isOmittedFromShell) propagateCacheTagsToRequest(ctx.tags);
  return {
    isOmittedFromShell,
    result: collectedResult ? collectedResult.result : result,
    cacheable: collectedResult?.cacheEntry !== null,
    serialized: collectedResult?.cacheEntry,
  };
}

type UseCacheFillTimeout = {
  ms: number;
  /** Built where the cache is called, like Next.js, so its stack points there. */
  error: UseCacheTimeoutError;
  /** Present only where the deadlock probe may run: a dev request. */
  deadlockError?: UseCacheDeadlockError;
};

/** What the deadlock probe needs to run a fill's call again. */
type UseCacheProbeTarget = {
  referenceId: string;
  args: CacheFlightArguments;
};

/**
 * Watches one timed fill: aborting stops its Flight render, and each chunk
 * that render emits is progress, which the deadlock probe waits to stop.
 */
class UseCacheFillWatch {
  readonly abortController = new AbortController();
  lastProgressAt = performance.now();
  private progressListener: (() => void) | undefined;

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  onProgress(): void {
    this.lastProgressAt = performance.now();
    this.progressListener?.();
  }

  setProgressListener(listener: (() => void) | undefined): void {
    this.progressListener = listener;
  }
}

function readTimeoutSeconds(raw: string | undefined, fallback: number): number {
  const seconds = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : fallback;
}

/**
 * How long a `"use cache"` fill may stay pending before it fails with
 * `UseCacheTimeoutError`, ported from Next.js's `getUseCacheFillTimeoutMs`
 * (use-cache-wrapper.ts). Without it a fill that never settles (a cache
 * awaiting request data, or a module-scoped promise) hung the request, or
 * the whole build.
 *
 * - A prerender (build, ISR regeneration, fallback shell, cacheability
 *   probe) clamps `experimental.useCacheTimeout` to 90% of
 *   `staticPageGenerationTimeout`, as Next.js does.
 * - A dev request uses `useCacheTimeout` as configured. Next.js skips a read
 *   made in its staged render's Dynamic stage, a legitimate dynamic hole
 *   (such as a cache behind `await connection()`). vinext has no stages, so
 *   it skips a read made after the request already used dynamic data.
 * - Production requests, like Next.js's, have no fill timeout.
 * - A call the deadlock probe replays is not timed: the probe has its own
 *   budget, and the outer fill's timeout still applies.
 */
function getUseCacheFillTimeout(
  outerWorkUnit: ReturnType<typeof workUnitAsyncStorage.getStore>,
): UseCacheFillTimeout | null {
  if (isInsideUseCacheProbeScope()) return null;
  const pageTimeout = readTimeoutSeconds(process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT, 60);
  const fillTimeout = readTimeoutSeconds(process.env.__VINEXT_USE_CACHE_TIMEOUT, pageTimeout * 0.9);
  let seconds: number;
  let route: string | undefined;
  let isDevRequest = false;
  if (outerWorkUnit?.type === "prerender" || outerWorkUnit?.type === "prerender-runtime") {
    seconds = Math.min(fillTimeout, pageTimeout * 0.9);
    route = outerWorkUnit.route;
  } else if (
    process.env.NODE_ENV === "development" &&
    (outerWorkUnit === undefined || outerWorkUnit.type === "request") &&
    isInsideUnifiedScope() &&
    !peekDynamicUsage()
  ) {
    seconds = fillTimeout;
    isDevRequest = true;
  } else {
    return null;
  }
  const error = new UseCacheTimeoutError(route);
  const deadlockError = isDevRequest ? new UseCacheDeadlockError(route) : undefined;
  if (typeof Error.captureStackTrace === "function") {
    Error.captureStackTrace(error, runCachedFunctionWithContext);
    if (deadlockError) Error.captureStackTrace(deadlockError, runCachedFunctionWithContext);
  }
  return { ms: seconds * 1000, error, deadlockError };
}

/**
 * Settle with `fill`, or reject once the fill has been pending for
 * `timeout.ms`, or as soon as the deadlock probe shows it can't finish. The
 * abort also stops the fill's Flight render. Like Next.js's
 * `workStore.invalidDynamicUsageError`, the error is recorded on the request
 * so a user `try`/`catch` around the call can't hide it.
 */
function raceUseCacheFillTimeout<T>(
  fill: Promise<T>,
  timeout: UseCacheFillTimeout,
  watch: UseCacheFillWatch,
  probeTarget: UseCacheProbeTarget | undefined,
): Promise<T> {
  const requestContext = isInsideUnifiedScope() ? getRequestContext() : null;
  const deadline = performance.now() + timeout.ms;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let stopProbe: (() => void) | undefined;
    const finish = () => {
      settled = true;
      clearTimeout(timer);
      stopProbe?.();
    };
    const fail = (error: Error) => {
      if (settled) return;
      finish();
      if (requestContext) recordInvalidDynamicUsageError(requestContext, error);
      watch.abortController.abort(error);
      reject(error);
    };
    const timer = setTimeout(() => fail(timeout.error), timeout.ms);
    const deadlockError = timeout.deadlockError;
    if (deadlockError && probeTarget && requestContext) {
      stopProbe = scheduleUseCacheProbe({
        deadline,
        watch,
        target: probeTarget,
        requestContext,
        onDeadlock: () => fail(deadlockError),
      });
    }
    fill.then(
      (value) => {
        if (settled) return;
        finish();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        finish();
        reject(error);
      },
    );
  });
}

/**
 * Probe a dev fill that has gone idle, ported from Next.js's
 * `setupProbeScheduler` (use-cache-probe-scheduler.ts). After
 * `USE_CACHE_PROBE_IDLE_MS` without a Flight chunk, the dev server runs the
 * same call in a fresh module scope (see `shims/internal/use-cache-probe.ts`).
 * If it completes there while the fill is still idle, the fill is waiting on
 * state it shares with the outer render, and fails with
 * `UseCacheDeadlockError` instead of waiting out the timeout. Skipped when no
 * probe is installed (production, Workers) or when the deadline leaves no
 * room for the idle wait plus `USE_CACHE_PROBE_MIN_BUDGET_MS`. Returns a stop
 * function.
 */
function scheduleUseCacheProbe(options: {
  deadline: number;
  watch: UseCacheFillWatch;
  target: UseCacheProbeTarget;
  requestContext: UnifiedRequestContext;
  onDeadlock: () => void;
}): () => void {
  const { deadline, watch, target, requestContext, onDeadlock } = options;
  const probe = getUseCacheProbe();
  if (
    !probe ||
    deadline - performance.now() < USE_CACHE_PROBE_IDLE_MS + USE_CACHE_PROBE_MIN_BUDGET_MS
  ) {
    return () => {};
  }
  let stopped = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const startProbe = () => {
    const startedAtProgress = watch.lastProgressAt;
    // The remaining budget, less a second so the probe gives up before the
    // fill's own timeout fires.
    const timeoutMs = deadline - performance.now() - 1_000;
    probe({
      referenceId: target.referenceId,
      args: target.args,
      headersContext: requestContext.headersContext,
      draftModeCookieHeader: requestContext.draftModeCookieHeader,
      rootParams: requestContext.rootParams,
      timeoutMs,
    }).then(
      (completed) => {
        // Chunks arrived while the probe ran: the fill is moving after all.
        if (completed && !stopped && watch.lastProgressAt === startedAtProgress) onDeadlock();
      },
      () => {
        // An inconclusive probe leaves the fill to its timeout.
      },
    );
  };

  const scheduleAfterIdle = () => {
    if (idleTimer !== undefined || stopped) return;
    const now = performance.now();
    const wait = Math.max(0, USE_CACHE_PROBE_IDLE_MS - (now - watch.lastProgressAt));
    // A late chunk must not schedule a probe the timeout would cut short.
    if (deadline - now < wait + USE_CACHE_PROBE_MIN_BUDGET_MS) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (stopped) return;
      if (performance.now() - watch.lastProgressAt < USE_CACHE_PROBE_IDLE_MS) {
        scheduleAfterIdle();
        return;
      }
      startProbe();
    }, wait);
  };

  watch.setProgressListener(scheduleAfterIdle);
  scheduleAfterIdle();
  return () => {
    stopped = true;
    watch.setProgressListener(undefined);
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = undefined;
  };
}

/**
 * Core helper that runs a cached function with context, handles nested-dynamic
 * cache-life error propagation, and calls an optional post-execution callback.
 *
 * When the current execution is nested inside another public "use cache",
 * we eagerly capture a NestedDynamicUseCacheError at the entry point. After
 * execution, if the inner resolved a dynamic cache life (revalidate === 0 or
 * expire < DYNAMIC_EXPIRE), we propagate the captured error to the outer
 * context. If this (outer) cache itself lacks an explicit cacheLife for the
 * relevant dynamic field, we throw the appropriate nested-dynamic error with
 * the inner's stack as `cause`.
 *
 * Callers and propagation paths:
 * - Shared cache MISS (`registerCachedFunction`, production): allocates the
 *   eager error only when the inner is nested inside a public parent, and
 *   propagates its cache life/dynamicNestedCacheError up to the parent.
 * - Private variant (`"use cache: private"`): always reaches here via
 *   `executeWithContext`. The variant is excluded from being a *parent* that
 *   throws (see the `parentCtx.variant !== "private"` guard below). Entry into
 *   a private cache from a public parent is rejected earlier to prevent request
 *   data from flowing into a shared cache entry.
 * - Dev mode (`registerCachedFunction`, NODE_ENV=development): skips the
 *   shared cache and always reaches here via `executeWithContext`.
 *
 * In all three paths, this helper propagates the resolved life to the
 * enclosing cache scope, or to the request when there is none. The
 * request-scoped store uses minimum-wins accumulation, so the order of
 * sibling caches does not affect correctness.
 */
type CachedFunctionResult<T, TCollected> = {
  result: T;
  ctx: CacheContext;
  effectiveLife: CacheLifeConfig;
  /** An outermost cache a shell leaves out: its life doesn't reach the request. */
  isOmittedFromShell: boolean;
  collectedResult: TCollected | undefined;
};

async function runCachedFunctionWithContext<
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  T extends (...args: any[]) => Promise<any>,
  TCollected = never,
>(
  fn: T,
  // oxlint-disable-next-line @typescript-eslint/no-explicit-any
  args: any[],
  variant: string,
  collectResult?: (
    result: PromiseLike<Awaited<ReturnType<T>>>,
    context: CacheContext,
    fillWatch?: UseCacheFillWatch,
  ) => Promise<TCollected>,
  omitFromShell?: (life: CacheLifeConfig) => boolean,
  probeTarget?: UseCacheProbeTarget,
): Promise<CachedFunctionResult<Awaited<ReturnType<T>>, TCollected>> {
  const parentCtx = cacheContextStorage.getStore();

  // Eagerly capture an error at the call site if we're inside a public cache.
  // Private parents are intentionally excluded — "use cache: private" is
  // dynamic-by-definition and never triggers the throw upstream.
  //
  // `Error.captureStackTrace` is a V8-specific API (Node.js, Cloudflare
  // Workers, Chrome). It is guarded for robustness in case vinext is ever
  // run under a non-V8 runtime (e.g. JavaScriptCore in Bun); the `super()`
  // call in the `Error` constructor already captures a stack — the
  // captureStackTrace call just trims the constructor frame.
  //
  // Performance note: this allocation runs for every nested public cache
  // call, including those where the inner ultimately resolves a non-dynamic
  // cache life — in which case the error is silently discarded later. This
  // matches Next.js, which captures eagerly so the resulting `cause` points
  // at the original `"use cache"` call site rather than the post-execution
  // detection point. If a future profile ever shows this as a hot-path
  // bottleneck for cache-heavy workloads, switching to a lazy capture would
  // be the optimization — at the cost of less useful stack frames.
  let eagerError: Error | undefined;
  if (parentCtx && parentCtx.variant !== "private") {
    eagerError = new NestedDynamicUseCacheError();
    if (typeof Error.captureStackTrace === "function") {
      Error.captureStackTrace(eagerError, runCachedFunctionWithContext);
    }
  }

  const ctx: CacheContext = {
    tags: [],
    lifeConfigs: [],
    nestedLifeConfigs: [],
    variant: variant || "default",
    readRootParamNames: new Set(),
    hasExplicitRevalidate: false,
    hasExplicitExpire: false,
    dynamicNestedCacheError: undefined,
    invalidDynamicUsageError: undefined,
  };

  let collectedResult: TCollected | undefined;
  const workUnitType: "cache" | "private-cache" = variant === "private" ? "private-cache" : "cache";
  // Only the outermost fill is timed: a stalled nested cache stalls its parent,
  // whose timer reports it.
  const fillTimeout = parentCtx ? null : getUseCacheFillTimeout(workUnitAsyncStorage.getStore());
  const fillWatch = fillTimeout ? new UseCacheFillWatch() : undefined;
  let result: Awaited<ReturnType<T>>;
  let effectiveLife: CacheLifeConfig;
  let isOmittedFromShell = false;
  try {
    const fill = workUnitAsyncStorage.run({ type: workUnitType }, () =>
      cacheContextStorage.run(ctx, async () => {
        if (!collectResult) return await fn(...args);
        // Like Next.js's `createLazyResult`, the function only runs once the
        // collector awaits it. Serialization awaits it inside its Flight render,
        // so the function body and the components it returns share that
        // render's React.cache scope.
        let value: Promise<Awaited<ReturnType<T>>> | undefined;
        const lazyValue: PromiseLike<Awaited<ReturnType<T>>> = {
          // oxlint-disable-next-line unicorn/no-thenable
          then: (onFulfilled, onRejected) =>
            (value ??= new Promise((resolve) => resolve(fn(...args)))).then(
              onFulfilled,
              onRejected,
            ),
        };
        collectedResult = await collectResult(lazyValue, ctx, fillWatch);
        return await lazyValue;
      }),
    );
    result =
      fillTimeout && fillWatch
        ? await raceUseCacheFillTimeout(fill, fillTimeout, fillWatch, probeTarget)
        : await fill;
  } finally {
    // Sequencing invariant: this must run after `fn(...args)` settles. By
    // then every nested cache has finished and pushed its own life into
    // `ctx.nestedLifeConfigs` (it sees `ctx` as its `parentCtx`). Like
    // Next.js, whose `collectResult` also reads an errored stream, a failed
    // function still propagates: a cached page that calls `cacheLife()` and
    // then `notFound()` keeps its lifetime.
    effectiveLife = lowerToFetchRevalidate(resolveCacheLife(ctx), ctx);
    // A shell leaves a short-lived outermost cache out, so its life doesn't
    // count toward the shell's (`omitFromShell` is only set for an outermost
    // cache in a shell render).
    isOmittedFromShell = omitFromShell?.(effectiveLife) === true;
    if (!isOmittedFromShell) propagateCacheLife(parentCtx, effectiveLife);
    // Propagate the eager error to the parent if this inner cache resolved
    // dynamic, alongside the life it explains. `??=` keeps the first dynamic
    // child as the cause, matching Next.js: see `dynamicNestedCacheError ??=`
    // in packages/next/src/server/use-cache/use-cache-wrapper.ts.
    if (
      parentCtx &&
      eagerError &&
      (effectiveLife.revalidate === 0 ||
        (effectiveLife.expire !== undefined && effectiveLife.expire < DYNAMIC_EXPIRE))
    ) {
      parentCtx.dynamicNestedCacheError ??= eagerError;
    }
  }

  if (ctx.invalidDynamicUsageError) {
    throw ctx.invalidDynamicUsageError;
  }

  // Like the sequencing invariant above, this holds for both sequential inner
  // calls (`await innerA(); await innerB()`) and parallel ones
  // (`await Promise.all([innerA(), innerB()])`): `fn`'s returned promise only
  // settles once every nested call it awaits has propagated.
  if (parentCtx) {
    // Bubble this inner cache's tags into the parent cache scope so the
    // outer entry (and ultimately the request) is invalidated when a tag
    // declared by a nested `"use cache"` is revalidated. Matches Next.js's
    // `propagateCacheLifeAndTagsToRevalidateStore`. Deduped to keep the
    // parent's tag list tidy across many nested calls (issue #1453).
    for (const tag of ctx.tags) {
      if (!parentCtx.tags.includes(tag)) {
        parentCtx.tags.push(tag);
      }
    }
    if (parentCtx.variant !== "private") {
      for (const name of ctx.readRootParamNames ?? []) {
        parentCtx.readRootParamNames?.add(name);
      }
    }
  }

  // If a nested inner cache propagated a dynamic life into this context,
  // and this outer cache lacks an explicit cacheLife for the relevant field,
  // throw the nested-dynamic error now.
  //
  // Like Next.js, this checks the entry's resolved `revalidate`/`expire`
  // together with `hasExplicitRevalidate`/`hasExplicitExpire`, per field. An
  // explicit field is the entry's value (it wins over nested lives), so a
  // dynamic value without one can only come from a nested cache, while an
  // outer that explicitly chose a dynamic value itself is allowed.
  //
  // If both `revalidate === 0` and `expire < DYNAMIC_EXPIRE` are true,
  // only the revalidate error is thrown (the expire branch is unreachable),
  // matching Next.js which surfaces `revalidate: 0` first.
  //
  // The throw is gated on either the build's prerender phase
  // (`VINEXT_PRERENDER=1`, set by build/prerender.ts when running prerender)
  // or development mode. This matches Next.js, which only throws when the
  // work unit type is `prerender` or `request` in development (see
  // use-cache-wrapper.ts cases 'prerender'/'request' at the read site).
  // Production dynamic SSR is not subject to the throw — a runtime request
  // that nests a dynamic cache inside a non-cacheLife() outer will just run
  // both functions; the outer simply won't be cached (its effective
  // revalidate resolves to the nested 0). Surfacing the throw there would
  // diverge from Next.js.
  //
  const shouldThrow =
    typeof process !== "undefined" &&
    (process.env.VINEXT_PRERENDER === "1" || process.env.NODE_ENV === "development");
  if (shouldThrow && ctx.dynamicNestedCacheError) {
    if (effectiveLife.revalidate === 0 && !ctx.hasExplicitRevalidate) {
      throw createNestedCacheZeroRevalidateError(ctx.dynamicNestedCacheError);
    }
    if (
      effectiveLife.expire !== undefined &&
      effectiveLife.expire < DYNAMIC_EXPIRE &&
      !ctx.hasExplicitExpire
    ) {
      throw createNestedCacheShortExpireError(ctx.dynamicNestedCacheError);
    }
  }

  return { result, ctx, effectiveLife, isOmittedFromShell, collectedResult };
}

function isPagePropsObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function replaceArgument(args: readonly unknown[], index: number, value: unknown): unknown[] {
  const result = [...args];
  result[index] = value;
  return result;
}

/**
 * Response Store replay args for a public page cache: drop `searchParams` from
 * the page props at `index` (after a capture envelope, if any), as Next.js does
 * for the serialized arguments (use-cache-wrapper.ts, `isPageSegmentFunction`).
 * The replay regains page semantics from `CacheFlightArguments.pagePropsIndex`.
 */
function toReplayablePageArgs(args: readonly unknown[], index: number): unknown[] {
  const props = args[index];
  if (!isPagePropsObject(props)) return [...args];
  const { searchParams: _searchParams, ...pageProps } = props;
  return replaceArgument(args, index, pageProps);
}

/**
 * Run `fn` with an erroring `searchParams` in the page props at `index` when
 * they have none (they are omitted from a public page cache's arguments, and
 * from a Response Store replay of them), instead of `undefined`.
 */
function withErroringPageSearchParams<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => Promise<TResult>,
  index: number,
): (...args: TArgs) => Promise<TResult> {
  return (...args) => {
    const props = args[index];
    if (!isPagePropsObject(props) || "searchParams" in props) return fn(...args);
    // Made inside the cache scope, so it can record an access on this scope.
    return fn(
      ...(replaceArgument(args, index, {
        ...props,
        searchParams: makeErroringPageSearchParams(),
      }) as TArgs),
    );
  };
}

// Next.js's `wellKnownProperties` (shared/lib/utils/reflect-utils.ts). Unlike
// `isWellKnownProperty`, `value` and `error` aren't reserved, so reading them
// throws unless React wrote them onto the promise.
function isNextWellKnownProperty(prop: string): boolean {
  return prop !== "value" && prop !== "error" && isWellKnownProperty(prop);
}

/**
 * Ported from Next.js's `makeErroringSearchParamsForUseCache`
 * (server/request/search-params.ts): reading `then` or a param throws, and
 * everything else reads the underlying promise, with methods bound to it.
 */
function makeErroringPageSearchParams(): Promise<Record<string, never>> {
  // Like Next.js, which closes over the workStore, an access records the
  // invalid use on the cache scope and request the value was made for, even
  // after it escapes the cache function.
  const cacheContext = cacheContextStorage.getStore() ?? null;
  const requestContext = isInsideUnifiedScope() ? getRequestContext() : null;
  const promise = Promise.resolve({});
  return new Proxy(promise, {
    get(target, prop, receiver) {
      if (
        !Object.hasOwn(target, prop) &&
        typeof prop === "string" &&
        (prop === "then" || !isNextWellKnownProperty(prop))
      ) {
        const error = createUseCacheAccessError("searchParams");
        if (cacheContext) cacheContext.invalidDynamicUsageError ??= error;
        // A cache the value escaped into must not store a result either.
        const activeCacheContext = cacheContextStorage.getStore();
        if (activeCacheContext && activeCacheContext !== cacheContext) {
          activeCacheContext.invalidDynamicUsageError ??= error;
        }
        if (requestContext) recordInvalidDynamicUsageError(requestContext, error);
        throw error;
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
