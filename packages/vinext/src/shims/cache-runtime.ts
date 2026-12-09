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
  computeDevPrivateCacheKeyRequestSuffix,
  getDevPrivateCacheHandler,
  getUseCacheHandler,
  MemoryCacheHandler,
  type CachedFetchValue,
  type CacheControlMetadata,
  type CacheHandlerValue,
} from "./cache-handler.js";
import {
  cacheLifeProfiles,
  _isOnDemandRevalidate,
  _isRevalidatedAfter,
  _nextCacheEntryTimestamp,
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
import {
  getHeadersContext,
  isDraftModeEnabled,
  markDynamicUsage,
  peekDynamicUsage,
} from "./headers.js";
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
import { workUnitAsyncStorage, type PrerenderStore } from "./internal/work-unit-async-storage.js";
import { RENDER_STAGES_BY_DATA_KIND } from "./internal/staged-rendering.js";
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
import { isAppRenderAbortError } from "../server/app-render-abort-error.js";
import { logRequestError } from "../server/request-error-log.js";
import { isNavigationSignalError } from "../utils/navigation-signal.js";
import {
  markUseCacheErrorLogged,
  wasUseCacheErrorLogged,
} from "./internal/use-cache-logged-errors.js";
import { isInsideWorkStoreScope } from "./internal/work-store-scope.js";
import { withoutSyncIOTracking } from "./internal/sync-io.js";
import { createHangingInputAbortSignal } from "./internal/staged-prerender-cache-tasks.js";
import {
  createNestedCacheShortExpireError,
  createNestedCacheZeroRevalidateError,
  createUseCachePrivateInsidePublicUseCacheError,
  createUseCachePrivateInsideUnstableCacheError,
  createUseCachePrivateOutsideRequestContextError,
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
/**
 * A call whose arguments a staged final prerender stopped encoding: an input
 * still pending at its final stage. Settles the cache task, and the caller
 * gets a promise that hangs until the prerender ends.
 */
const HANGING_INPUT: unique symbol = Symbol("vinext.hangingInput");
type ShellResult<T> = T | typeof OMITTED_FROM_SHELL | typeof HANGING_INPUT;

/** Next.js's `scheduleOnNextTick`: after pending microtasks, before the next task. */
function scheduleAfterMicrotasks(callback: () => void): void {
  void Promise.resolve().then(() => {
    if (typeof process !== "undefined" && typeof process.nextTick === "function") {
      process.nextTick(callback);
    } else {
      setTimeout(callback, 0);
    }
  });
}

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
      logUseCacheError(error);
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

/**
 * Log an error thrown inside a cached function in production, like Next.js's
 * `use-cache-wrapper.ts` (`Log.error(error)` in its Flight `onError`). The
 * caller may catch it, and a page that does still prerenders and is stored
 * (issue #4464), so this is the only trace the failure leaves. In development
 * the error reaches the caller untouched and the dev overlay shows it.
 *
 * Like Next.js's `createReactServerErrorHandler`, control-flow signals
 * (redirect, notFound, bailouts, dynamic usage) and aborts are not failures. A
 * logged error is marked so the render's error handler, if the caller doesn't
 * catch it, doesn't log it a second time.
 */
function logUseCacheError(error: unknown): void {
  if (process.env.NODE_ENV !== "production") return;
  if (typeof error === "string" || isAppRenderAbortError(error)) return;
  if (isNavigationSignalError(error)) return;
  const digest =
    error && typeof error === "object" && "digest" in error ? String(error.digest) : undefined;
  if (digest === "BAILOUT_TO_CLIENT_SIDE_RENDERING" || digest === "DYNAMIC_SERVER_USAGE") return;
  if (wasUseCacheErrorLogged(error)) return;
  markUseCacheErrorLogged(error);
  logRequestError('[vinext] Error in a "use cache" function:', error);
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
  /**
   * This request's shared `"use cache"` invocations, for request-scoped
   * deduplication (see `CacheInvocationState`). Null outside a request scope.
   */
  _cacheInvocations: CacheInvocationState | null;
};

/**
 * What a `"use cache"` invocation produced, kept so the calls that join it can
 * serve it as a hit: the Flight body plus the metadata a hit propagates.
 */
export type SharedCacheInvocationEntry = {
  body: string;
  tags: readonly string[];
  cacheControl: CacheControlMetadata | undefined;
  timestamp: number;
  rootParamNames: ReadonlySet<string> | undefined;
};

/**
 * Request-scoped deduplication of shared `"use cache"` invocations, ported from
 * Next.js's `workStore.pendingCacheInvocations` and
 * `workStore.completedCacheInvocations` (use-cache-wrapper.ts). Within one
 * request root params are fixed, so both are keyed by the coarse cache key.
 *
 * - `pending`: an invocation still looking up or filling its entry. A call
 *   with the same key joins it instead of reading the handler again and, on a
 *   miss, running the function a second time. It resolves to null when the
 *   invocation produced nothing shareable (a result that can't be stored), and
 *   the joiner then runs on its own.
 * - `completed`: a finished invocation retained for the rest of the request,
 *   only where a second lookup costs real work: a configured handler may be
 *   remote, so `get` can be a round trip. The built-in memory handler's read
 *   is a map lookup, so its entries aren't retained, as Next.js's
 *   `isBuiltInCacheHandler` check does.
 */
export type CacheInvocationState = {
  pending: Map<string, Promise<SharedCacheInvocationEntry | null>>;
  completed: Map<string, SharedCacheInvocationEntry>;
};

/** @internal */
export function createCacheInvocationState(): CacheInvocationState {
  return { pending: new Map(), completed: new Map() };
}

/**
 * The current request's invocation state, or null outside a request scope: a
 * process-wide map would let one request serve another's retained entries.
 */
function _getCacheInvocations(): CacheInvocationState | null {
  const state = isInsideUnifiedScope() ? getRequestContext() : _privateAls.getStore();
  if (!state) return null;
  return (state._cacheInvocations ??= createCacheInvocationState());
}

/**
 * The invocation a call with `key` can join, found synchronously. A pending
 * invocation is joined unconditionally, as in Next.js: its fill is shared, and
 * its failure reaches every joiner. A completed one is a stored entry instead,
 * reused only when this request isn't an on-demand revalidation (Next.js's
 * `shouldForceRevalidate`) and nothing this request revalidated since it was
 * produced covers it, page-path soft tags included.
 */
function findCacheInvocation(
  state: CacheInvocationState,
  key: string,
  softTags: readonly string[],
  reuseCompleted: boolean,
): Promise<SharedCacheInvocationEntry | null> | undefined {
  const pending = state.pending.get(key);
  if (pending) return pending;
  if (!reuseCompleted || _isOnDemandRevalidate()) return undefined;
  const completed = state.completed.get(key);
  if (!completed) return undefined;
  if (_isRevalidatedAfter([...completed.tags, ...softTags], completed.timestamp)) {
    state.completed.delete(key);
    return undefined;
  }
  return Promise.resolve(completed);
}

type CacheInvocationLeader = {
  /**
   * Hand the collected entry to the calls that joined, or join later, before
   * the invocation's handler writes settle. It stays registered as pending
   * until `resolve`, so a later call still joins instead of reading a handler
   * the write hasn't reached yet.
   */
  share(entry: SharedCacheInvocationEntry): void;
  /** Settle the invocation with what it produced, or null when nothing is storable. */
  resolve(entry: SharedCacheInvocationEntry | null): void;
  reject(error: unknown): void;
};

/**
 * Register the invocation for `key` as pending, so concurrent calls join it.
 * Once it settles it leaves the pending map; a storable entry moves to the
 * completed map when `retain` is set, as Next.js's
 * `ResolvableSharedCacheResult.cleanupAndRetain` does.
 */
function registerCacheInvocationLeader(
  state: CacheInvocationState,
  key: string,
  retain: boolean,
): CacheInvocationLeader {
  let resolvePending!: (entry: SharedCacheInvocationEntry | null) => void;
  let rejectPending!: (error: unknown) => void;
  const pending = new Promise<SharedCacheInvocationEntry | null>((resolve, reject) => {
    resolvePending = resolve;
    rejectPending = reject;
  });
  state.pending.set(key, pending);
  const release = () => {
    if (state.pending.get(key) === pending) state.pending.delete(key);
  };
  // Set once `share` handed joiners an entry: the invocation's outcome is then
  // that entry, whatever its writes do afterwards.
  let shared: SharedCacheInvocationEntry | undefined;
  return {
    share(entry) {
      if (shared) return;
      shared = entry;
      resolvePending(entry);
    },
    resolve(entry) {
      release();
      const settled = shared ?? entry;
      if (settled && retain) state.completed.set(key, settled);
      resolvePending(settled);
    },
    reject(error) {
      // A failure after the entry was shared (nothing past collection throws
      // today) leaves the shared entry with the joiners that already have it,
      // but nothing for a later call to reuse.
      if (shared) {
        release();
        return;
      }
      // Nothing awaits the pending promise unless a concurrent call joined it;
      // the leader rethrows the failure into its own caller.
      pending.catch(() => {});
      release();
      rejectPending(error);
    },
  };
}

/**
 * A private cache entry in `_privateCache`, stored as a promise before the
 * function runs so concurrent calls in the request join it instead of running
 * the function again (Next.js's `pendingCacheInvocations`, which private
 * caches use too). It resolves to null when the result can't be stored.
 */
type PrivateCacheEntry = {
  isOmittedFromShell: boolean;
  result: unknown;
  serialized?: SerializedCacheResult["cacheEntry"];
  tags: readonly string[];
  timestamp: number;
};

const _PRIVATE_FALLBACK_KEY = Symbol.for("vinext.cacheRuntime.privateFallback");
const _g = globalThis as unknown as Record<PropertyKey, unknown>;
const _privateAls = getOrCreateAls<PrivateCacheState>("vinext.cacheRuntime.privateAls");

const _privateFallbackState = (_g[_PRIVATE_FALLBACK_KEY] ??= {
  _privateCache: new Map<string, unknown>(),
  // Outside a request scope nothing is deduplicated (see `_getCacheInvocations`).
  _cacheInvocations: null,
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
      uCtx._cacheInvocations = createCacheInvocationState();
    }, fn);
  }
  const state: PrivateCacheState = {
    _privateCache: new Map(),
    _cacheInvocations: createCacheInvocationState(),
  };
  return _privateAls.run(state, fn);
}

/**
 * Clear the private per-request cache. Should be called at the start of each request.
 * Only needed when not using runWithPrivateCache() (legacy path).
 */
export function clearPrivateCache(): void {
  if (isInsideUnifiedScope()) {
    const ctx = getRequestContext();
    ctx._privateCache = new Map();
    ctx._cacheInvocations = createCacheInvocationState();
    return;
  }
  const state = _privateAls.getStore();
  if (state) {
    state._privateCache = new Map();
    state._cacheInvocations = createCacheInvocationState();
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

/** Counts dev registrations, so two in the same millisecond still differ. */
let devRegistrationCount = 0;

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
  const baseFunctionId = options.serverReferenceId
    ? JSON.stringify([id, options.serverReferenceId])
    : id;

  const isDev = typeof process !== "undefined" && process.env.NODE_ENV === "development";
  // The dev server reads and writes the cache like production (issues #1936,
  // #1937). An HMR edit re-evaluates the module, and so registers the function
  // again, but its id (module path + export name) stays the same. Keying entries
  // by this registration makes the edited function miss instead of serving the
  // old body's value, like Next.js's `hmrRefreshHash` in the cache key.
  const devRegistration = isDev
    ? `${Date.now().toString(36)}.${++devRegistrationCount}`
    : undefined;
  const cacheFunctionId = devRegistration
    ? JSON.stringify([baseFunctionId, devRegistration])
    : baseFunctionId;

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
      // Next.js runs a private cache in a runtime prerender only once its
      // session stage is released (use-cache-wrapper.ts:2202-2214, v16.4.6),
      // so what it renders counts as session data (`w`). The wait stays
      // outside the cache-task counts, which would hold the stage it waits for.
      const stagedRendering =
        workUnit?.type === "prerender-runtime" ? workUnit.stagedRendering : null;
      if (
        stagedRendering &&
        stagedRendering.currentStage < RENDER_STAGES_BY_DATA_KIND.sessionData
      ) {
        return stagedRendering
          .waitForStage(RENDER_STAGES_BY_DATA_KIND.sessionData)
          .then(() => invoke(args, replay));
      }
    }

    // Like Next.js's final prerender, a shell leaves a short-lived outermost
    // cache out: it's not worth a static shell, so its lifetime and tags don't
    // count toward the shell's either. The value is still stored for requests.
    // A runtime prefetch keeps short-lived caches. Both leave out those about
    // to go stale, and an App Shell those that go stale within its own life.
    const shellState = cacheContextStorage.getStore() ? null : getPprFallbackShellState();

    // Like Next.js, a staged final prerender stops waiting for arguments that
    // are still pending at its final stage (`createHangingInputAbortSignal`).
    const hangingInputSignal = replay ? undefined : createHangingInputAbortSignal();
    // A static prerender's short-lived outermost cache is a dynamic hole too,
    // as Next.js's prerender resolves it with a hanging promise
    // (use-cache-wrapper.ts, `prerender-dynamic`): what renders after it, sync
    // IO included, never runs in the static shell. A runtime prerender keeps it.
    const isStaticPrerenderOutermost =
      hangingInputSignal !== undefined &&
      outerWorkUnit?.type === "prerender" &&
      !cacheContextStorage.getStore();
    const omitFromShell = (life: ShellCacheLife | undefined) =>
      life !== undefined &&
      ((shellState?.phase === "final" &&
        (isSoonStaleCacheLife(life) ||
          (!shellState.isRuntimePrefetch && isShortLivedCacheLife(life)) ||
          (shellState.prefetchStage === "shell" && isShellStaleCacheLife(life)))) ||
        (isStaticPrerenderOutermost && isShortLivedCacheLife(life)));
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
      let isMissingHangingInput = false;
      const encodeArguments = () => {
        if (!hangingInputSignal) {
          return rsc.encodeReply(keyArgs, { temporaryReferences: clientReferences });
        }
        // The encoding stops only if it is still waiting for an input, so the
        // reply then lacks that input's part. One already encoded is whole.
        const encodeController = new AbortController();
        let isEncoded = false;
        const stopWaiting = () => {
          if (isEncoded) return;
          isMissingHangingInput = true;
          encodeController.abort();
        };
        if (hangingInputSignal.aborted) {
          // A call that starts after the final stage gets the same tick.
          scheduleAfterMicrotasks(stopWaiting);
        } else {
          hangingInputSignal.addEventListener("abort", stopWaiting, { once: true });
        }
        return rsc
          .encodeReply(keyArgs, {
            temporaryReferences: clientReferences,
            signal: encodeController.signal,
          })
          .then((reply) => {
            isEncoded = true;
            return reply;
          });
      };
      const flightArguments =
        replay ??
        (await snapshotFlightReply(
          await waitForPprFallbackShellCacheInput(encodeArguments()),
          isPageInvocation ? pagePropsArgIndex : undefined,
        ));
      // Such a reply can't be decoded: React's `decodeReply` closes it and
      // rejects its pending references with "Connection closed.", which would
      // fail the prerender. Next.js decodes it from an iterable it keeps open
      // until the prerender ends (use-cache-wrapper.ts `generateCacheEntry`,
      // "we intentionally keep the iterable alive"), so the function never
      // gets those inputs while the prerender runs, and the call is a hole.
      // The call hangs the same way here, without counting as a pending cache
      // read the staged prerender's task boundary would wait for.
      if (isMissingHangingInput) return HANGING_INPUT;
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

      // "use cache: private" uses a per-request in-memory cache. The entry is
      // stored as a promise before the function runs, so a concurrent call in
      // the same request joins it instead of running the function again and
      // racing its write (issues #2924, #1453). Like Next.js, a joiner shares
      // the leader's failure, and a failed or unstorable invocation leaves
      // nothing behind for a later call to reuse.
      if (cacheVariant === "private") {
        const privateCache = _getPrivateState()._privateCache!;
        const privateJoined = privateCache.get(cacheKey) as
          | Promise<PrivateCacheEntry | null>
          | undefined;
        if (privateJoined !== undefined) {
          const privateHit = await privateJoined;
          // Like Next.js's completed invocations, an entry this request
          // revalidated after producing it (`updateTag()` in a Server Action)
          // is discarded, page-path tags included.
          if (
            privateHit &&
            !_isRevalidatedAfter(
              [...privateHit.tags, ...getCurrentFetchSoftTags()],
              privateHit.timestamp,
            )
          ) {
            if (privateHit.isOmittedFromShell) return OMITTED_FROM_SHELL;
            // The private cache is heterogeneous across cached functions; the key
            // includes this function's stable id, so a hit belongs to this TResult.
            if (privateHit.serialized) {
              return rsc.createFromReadableStream<TResult>(
                uint8ToStream(base64ToUint8(privateHit.serialized.body)),
                {},
              );
            }
            return privateHit.result as TResult;
          }
          if (privateCache.get(cacheKey) === privateJoined) privateCache.delete(cacheKey);
        }

        const timestamp = _nextCacheEntryTimestamp();
        const execution = runPrivateCacheInvocation(cacheKey, id, timestamp, rsc, () =>
          executeWithContext(callFn, callArgs, cacheVariant, rsc, omitFromShell),
        );
        const entry: Promise<PrivateCacheEntry | null> = execution.then((completed) =>
          completed.cacheable
            ? { ...completed, timestamp: completed.timestamp ?? timestamp }
            : null,
        );
        privateCache.set(cacheKey, entry);
        // Nothing awaits the stored promise unless a concurrent call joined it;
        // the leader rethrows the failure into its own caller below.
        entry.then(
          (completed) => {
            if (completed === null && privateCache.get(cacheKey) === entry) {
              privateCache.delete(cacheKey);
            }
          },
          () => {
            if (privateCache.get(cacheKey) === entry) privateCache.delete(cacheKey);
          },
        );
        const completed = await execution;
        return completed.isOmittedFromShell ? OMITTED_FROM_SHELL : (completed.result as TResult);
      }

      // A dev fill can be probed for a deadlock: the probe replays this call by
      // its server reference and encoded arguments.
      const probeTarget =
        isDev && options.serverReferenceId
          ? { referenceId: options.serverReferenceId, args: flightArguments }
          : undefined;

      // Draft mode skips shared cache lookup/storage: the key covers function
      // id, build seed and arguments but not draft state, so a preview request
      // would otherwise seed unpublished content into an entry later served to
      // public requests. Mirrors Next.js's `isDraftMode` guard.
      if (isDraftModeEnabled()) {
        return (
          await executeWithContext(callFn, callArgs, cacheVariant, rsc, undefined, probeTarget)
        ).result;
      }

      // Shared cache ("use cache" / "use cache: remote")
      // In dev, a built-in in-memory handler that serves the previous value
      // and regenerates it (see `getUseCacheHandler`).
      // Its clock reads are the handler's, not the page's sync IO.
      const handler = withoutSyncIOTracking(getUseCacheHandler());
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
      // Only a tag this request revalidated after the shell was built
      // bypasses it. The coarse key is
      // enough: a shell keeps its root params concrete. A nested cache never
      // reads it, so a hit has no enclosing cache to key by root params.
      const resumeEntry = readUseCacheResumeDataCacheEntry(coarseCacheKey);
      if (
        resumeEntry &&
        !_isRevalidatedAfter([...resumeEntry.tags, ...softTags], resumeEntry.timestamp)
      ) {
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
      // Request-scoped deduplication (issues #2820, #3321), like Next.js's
      // intra-request `pendingCacheInvocations`/`completedCacheInvocations`. A
      // joiner serves the other invocation's entry as a hit: it gets its own
      // copy of the value, and its tags, lifetime and root params reach its own
      // enclosing cache or request before any handler write settles. So two
      // outer caches that share an inner one both carry the inner's metadata.
      // The maps live on the request on purpose and are never shared across
      // requests: on workerd a promise created in one request's I/O context
      // can't be awaited from another request's, so a module-level map would
      // hang or throw there.
      const invocations = _getCacheInvocations();
      // Found synchronously, so when there is nothing to join the leader below
      // registers in the same turn.
      //
      // A replay (`invokeCacheFunction`) regenerates the stored entry, so it
      // never reuses a completed invocation, as Next.js skips completed ones
      // when `shouldForceRevalidate` (use-cache-wrapper.ts:3036-3044 in
      // 16.4.6). Otherwise a replay in the request that filled the entry is
      // served that fill and never reaches the cache handler. A pending one is
      // still joined: its fill is the regeneration.
      const joinable = invocations
        ? findCacheInvocation(invocations, coarseCacheKey, softTags, !replay)
        : undefined;
      const joined = joinable ? await joinable : undefined;
      if (joined) {
        if (omitFromShell(joined.cacheControl)) return OMITTED_FROM_SHELL;
        const result = await rsc.createFromReadableStream<TResult>(
          uint8ToStream(base64ToUint8(joined.body)),
          {},
        );
        propagateRootParamNamesToParent(joined.rootParamNames);
        recordRootParamNamesInShellVaryParams(joined.rootParamNames);
        propagateCacheTagsToRequest(joined.tags);
        recordRequestScopedCacheControl(joined.cacheControl);
        if (joined.cacheControl) {
          collectUseCacheResumeDataCacheEntry(coarseCacheKey, {
            body: joined.body,
            cacheControl: joined.cacheControl,
            tags: [...joined.tags],
            timestamp: joined.timestamp,
          });
        }
        return result;
      }
      // Registered in the same synchronous turn in which the lookup above found
      // nothing to join, so a concurrent call can't become a second leader.
      // Entries are retained where a second lookup costs real work: anything
      // but the built-in memory handler (a subclass may be remote).
      const leader = invocations
        ? registerCacheInvocationLeader(
            invocations,
            coarseCacheKey,
            handler.constructor !== MemoryCacheHandler,
          )
        : undefined;
      // What this invocation produced for the calls that join it: set by a
      // servable hit or by a propagating generation whose result can be stored.
      let sharedEntry: SharedCacheInvocationEntry | undefined;
      const lookup = async (): Promise<ShellResult<TResult>> => {
        // A handler failure (e.g. a transient KV error, or a key the store
        // rejects) must not surface as a render error: fall through to fresh
        // execution so control-flow signals like notFound()/redirect() thrown by
        // `fn` still propagate with their digest intact instead of being masked
        // by the handler's own exception.
        //
        // Like Next.js's `shouldForceRevalidate`, an on-demand revalidation
        // (`res.revalidate()`) ignores the existing entry but still executes and
        // stores the fresh result below.
        //
        // A tag this request revalidated doesn't skip the read: like Next.js
        // (`shouldDiscardCacheEntry`), an entry is discarded only when the
        // revalidation came after it was produced (issue #2819), so an entry
        // written after an `updateTag()` is still served.
        let existing: CacheHandlerValue | null = null;
        // Recorded before the read: a regeneration observed here may finish and unregister
        // while a slow read is still returning the entry it is replacing.
        let observedRegeneration = backgroundRegenerations.get(cacheKey);
        // Passed to these reads and the writes below, so a handler can tell a write
        // filling what a read missed.
        const cacheRead = {};
        if (!_isOnDemandRevalidate()) {
          try {
            existing = await handler.get(cacheKey, { kind: "FETCH", softTags, cacheRead });
          } catch (error) {
            console.error(
              "[vinext] use cache: handler.get failed; treating as a cache miss:",
              error,
            );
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
          !_isRevalidatedAfter([...(redirectValue.tags ?? []), ...softTags], existing?.lastModified)
        ) {
          const redirectNames = rootParamNamesFromTags(redirectValue.tags);
          const combinedNames = addKnownRootParamNames(id, redirectNames);
          cacheKey = coarseCacheKey + computeRootParamsCacheKeySuffix(rootParams, combinedNames);
          if (existing?.cacheState) staleRedirect = existing;
          observedRegeneration = backgroundRegenerations.get(cacheKey);
          try {
            existing = await handler.get(cacheKey, { kind: "FETCH", softTags, cacheRead });
          } catch (error) {
            console.error(
              "[vinext] use cache: handler.get failed; treating as a cache miss:",
              error,
            );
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
          const timestamp = _nextCacheEntryTimestamp();
          // A background regeneration isn't part of the shell render, so only a
          // propagating generation can be left out of it.
          const { result, ctx, effectiveLife, isOmittedFromShell, collectedResult } =
            await runCachedFunctionWithContext(
              callFn,
              callArgs,
              cacheVariant,
              (value, _context, fillWatch) => serializeCacheResult(value, rsc, fillWatch),
              propagate ? omitFromShell : undefined,
              probeTarget,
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
            const serialized = collectedResult.cacheEntry;
            if (propagate) {
              const entryCacheControl = {
                revalidate: revalidateSeconds,
                expire: effectiveLife.expire,
                stale: effectiveLife.stale,
              };
              collectUseCacheResumeDataCacheEntry(coarseCacheKey, {
                body: serialized.body,
                cacheControl: entryCacheControl,
                tags: ctx.tags,
                timestamp,
              });
              sharedEntry = {
                body: serialized.body,
                tags: [...ctx.tags],
                cacheControl: entryCacheControl,
                timestamp,
                rootParamNames,
              };
              // Like Next.js (vercel/next.js d0df62e), the calls that joined
              // this invocation get its tags, lifetime and root params as soon
              // as collection completes, not once the handler writes below
              // settle: a joined inner cache's metadata reaches every outer
              // scope that shares it even while a slow (remote) write, or the
              // root-param redirect write, is still pending (issue #3321).
              leader?.share(sharedEntry);
            }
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
          !_isRevalidatedAfter([...(existing.value.tags ?? []), ...softTags], existing.lastModified)
        ) {
          sharedEntry = {
            body: existing.value.data.body,
            tags: existing.value.tags ?? [],
            cacheControl: existing.cacheControl,
            timestamp: existing.lastModified,
            rootParamNames: knownRootParamsByFunctionId.get(id),
          };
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
                timestamp: existing.lastModified,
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
      };
      if (!leader) return lookup();
      try {
        const value = await lookup();
        leader.resolve(sharedEntry ?? null);
        return value;
      } catch (error) {
        leader.reject(error);
        throw error;
      }
    }, cacheVariant);
    if (hangingInputSignal) {
      // A hanging input signal exists only in a staged final prerender.
      const prerenderStore = outerWorkUnit as PrerenderStore;
      return task.then((result) => {
        if (result === HANGING_INPUT) {
          return makeHangingPromise<TResult>(
            prerenderStore.renderSignal,
            prerenderStore.route ?? "unknown",
            'dynamic "use cache"',
          );
        }
        if (result === OMITTED_FROM_SHELL && shellState !== null) {
          return createPprFallbackShellSuspensePromiseForState<TResult>(
            shellState,
            'dynamic "use cache"',
          );
        }
        if (result === OMITTED_FROM_SHELL) {
          return makeHangingPromise<TResult>(
            prerenderStore.renderSignal,
            prerenderStore.route ?? "unknown",
            'dynamic "use cache"',
          );
        }
        return result as TResult;
      });
    }
    if (shellState === null) return task as Promise<TResult>;
    return task.then((result) =>
      result === OMITTED_FROM_SHELL
        ? createPprFallbackShellSuspensePromiseForState<TResult>(shellState, 'dynamic "use cache"')
        : (result as TResult),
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
  // vinext reaches here only from `generateStaticParams` (its work unit).
  const error = createUseCachePrivateOutsideRequestContextError(
    "generateStaticParams",
    isInsideUnifiedScope() ? getRequestContext().headersContext?.staticParamsRoute : undefined,
  );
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
  effectiveLife: CacheLifeConfig;
  serialized?: SerializedCacheResult["cacheEntry"];
  tags: readonly string[];
}> {
  const { result, ctx, effectiveLife, isOmittedFromShell, collectedResult } =
    await runCachedFunctionWithContext<T, SerializedCacheResult<Awaited<ReturnType<T>>> | null>(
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
    effectiveLife,
    serialized: collectedResult?.cacheEntry,
    tags: ctx.tags,
  };
}

type PrivateCacheInvocation = {
  isOmittedFromShell: boolean;
  result: unknown;
  cacheable: boolean;
  serialized?: SerializedCacheResult["cacheEntry"];
  tags: readonly string[];
  /** A dev handler hit's production time; a fresh run takes the caller's. */
  timestamp?: number;
};

/**
 * Runs a `"use cache: private"` invocation that missed the request's own map.
 * In production that is all: private entries are never persisted. The dev
 * server also keeps them in its private handler (issue #2110), like Next.js
 * under `next dev`, so a reload serves the previous value while it regenerates.
 * The key carries the request's cookies and headers, because the value may be
 * derived from them: a request with other cookies must not see it.
 */
async function runPrivateCacheInvocation(
  cacheKey: string,
  id: string,
  timestamp: number,
  rsc: RscModule,
  execute: () => ReturnType<typeof executeWithContext>,
): Promise<PrivateCacheInvocation> {
  const handler = getDevPrivateCacheHandler();
  // A shell render decides from the cache's own lifetime whether to leave it
  // out, and the dev handler stores a forced one, so a shell always runs it.
  if (!handler || getPprFallbackShellState() !== null) return execute();
  const headersContext = getHeadersContext();
  const devKey =
    cacheKey +
    computeDevPrivateCacheKeyRequestSuffix(
      headersContext?.cookies ?? [],
      headersContext?.headers.entries() ?? [],
    );
  const softTags = getCurrentFetchSoftTags();

  // Execute and store, after a miss or in a stale entry's background regeneration.
  const fill = async (staleEntry?: CacheHandlerValue): Promise<PrivateCacheInvocation> => {
    const fillTimestamp = staleEntry ? _nextCacheEntryTimestamp() : timestamp;
    const completed = await execute();
    if (completed.cacheable && completed.serialized && !completed.isOmittedFromShell) {
      const cacheControl = {
        revalidate: completed.effectiveLife.revalidate ?? cacheLifeProfiles.default.revalidate,
        expire: completed.effectiveLife.expire,
        stale: completed.effectiveLife.stale,
      };
      try {
        await handler.set(
          devKey,
          {
            kind: "FETCH",
            data: {
              headers: completed.serialized.headers,
              body: completed.serialized.body,
              url: devKey,
            },
            tags: [...completed.tags],
            revalidate: cacheControl.revalidate ?? 0,
          } satisfies CachedFetchValue,
          {
            fetchCache: true,
            tags: completed.tags,
            timestamp: fillTimestamp,
            cacheControl,
            ...(staleEntry ? { staleEntry } : {}),
          },
        );
      } catch {
        // A handler failure skips caching but must not fail the render.
      }
    }
    return completed;
  };

  let existing: CacheHandlerValue | null = null;
  if (!_isOnDemandRevalidate()) {
    try {
      existing = await handler.get(devKey, { kind: "FETCH", softTags });
    } catch {
      existing = null;
    }
  }
  if (
    existing?.value &&
    existing.value.kind === "FETCH" &&
    existing.value.data.headers[VINEXT_RSC_MARKER_HEADER] === "1" &&
    isServableCacheState(existing.cacheState) &&
    !_isRevalidatedAfter([...(existing.value.tags ?? []), ...softTags], existing.lastModified)
  ) {
    const tags = existing.value.tags ?? [];
    try {
      const serialized = {
        headers: existing.value.data.headers,
        body: existing.value.data.body,
      };
      const result = await rsc.createFromReadableStream<unknown>(
        uint8ToStream(base64ToUint8(serialized.body)),
        {},
      );
      // Like a fresh run, the entry's tags reach the enclosing request.
      propagateCacheTagsToRequest(tags);
      if (existing.cacheState === "stale" && !backgroundRegenerations.has(devKey)) {
        const staleEntry = existing;
        regenerateInBackground(id, devKey, () => fill(staleEntry));
      }
      return {
        isOmittedFromShell: false,
        result,
        cacheable: true,
        serialized,
        tags,
        timestamp: existing.lastModified,
      };
    } catch {
      // A corrupted entry falls through to a fresh run.
    }
  }
  return fill();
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
    // Like Next.js (use-cache-wrapper.ts aborts `timeoutAbortController` once
    // the fill is done), a fill that settles on its own also aborts the watch.
    // Its signal may be combined with a fallback shell's into the Flight
    // render's signal (`serializeCacheResult`), and that composite, and the
    // listeners React put on it, stay alive until every source aborts. The
    // shell's may never abort (issue #2996). A settled fill's render is over,
    // so the abort only releases them; its AbortError is not logged as a
    // failure.
    const release = () => {
      watch.abortController.abort(
        new DOMException('The "use cache" fill has settled.', "AbortError"),
      );
    };
    fill.then(
      (value) => {
        if (settled) return;
        finish();
        release();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        finish();
        release();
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
  // Like Next.js's `shouldReportNestedCacheError`, the error also needs the
  // app's `default` profile to be prerenderable: when it is itself dynamic
  // (`revalidate: 0` or a short `expire`), every cache is left out of
  // prerenders by default, so a nested short life degrades nothing silently.
  const defaultLife = cacheLifeProfiles.default;
  const shouldThrow =
    typeof process !== "undefined" &&
    (process.env.VINEXT_PRERENDER === "1" || process.env.NODE_ENV === "development") &&
    !isShortLivedCacheLife(defaultLife);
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
