import { getCdnCacheAdapter } from "./cdn-cache.js";
import { type CacheLifeConfig, parseCacheLifeProfiles } from "../utils/cache-life-profiles.js";
import { getHeadersAccessPhase, isInsideAnyCacheScope } from "./internal/headers-state.js";
import { isRouteCacheabilityProbe } from "./cacheability-classification.js";
import { getPprFallbackShellState } from "./ppr-fallback-shell.js";
import { getOrCreateAls } from "./internal/als-registry.js";
import { untrackedDateNow } from "./internal/untracked-clock.js";
import type { ResumeDataCache } from "./resume-data-cache.js";
import {
  getRequestContext,
  isInsideUnifiedScope,
  runWithUnifiedStateMutation,
} from "./unified-request-context.js";

export type { CacheLifeConfig };

/**
 * The built-in profiles merged with next.config `cacheLife`, baked in at
 * build time like Next.js's `process.env.__NEXT_CACHE_LIFE` define.
 */
export const cacheLifeProfiles: Record<string, CacheLifeConfig> = parseCacheLifeProfiles(
  process.env.__VINEXT_CACHE_LIFE_PROFILES,
);

export {
  _recordUseCacheRootParamRead,
  _registerCacheContextAccessor,
  getRegisteredCacheContext,
} from "./internal/cache-context-accessor.js";

export type UnstableCacheRevalidationMode = "foreground" | "background";
export type ActionRevalidationKind = 0 | 1 | 2;

type TagInvalidationDurations = { expire?: number } | undefined;

/** A CDN purge waiting for the request boundary, after its data-cache invalidation. */
export type PendingCdnTagInvalidation = Readonly<{
  tag: string;
  durations: TagInvalidationDurations;
  dataInvalidation: Promise<void>;
}>;

export type CacheState = {
  actionRevalidationKind: ActionRevalidationKind;
  /**
   * The request is an authorized on-demand revalidation (`res.revalidate()`).
   * Like Next.js's `workStore.isOnDemandRevalidate`, the data caches then skip
   * their reads but still execute and store fresh results. Set once when the
   * request context is created; nested scopes inherit it.
   */
  isOnDemandRevalidate: boolean;
  pendingCdnTagInvalidations: PendingCdnTagInvalidation[];
  /**
   * Tags this request revalidated, each with when it last did so (`Date.now()`,
   * the clock cache entry timestamps use). Like Next.js's
   * `workStore.pendingRevalidatedTags`, the time lets a `"use cache"` read keep
   * an entry produced after the revalidation; see `_isRevalidatedAfter`.
   */
  pendingRevalidatedTags: Map<string, number>;
  pendingRevalidations: Set<Promise<void>>;
  requestScopedCacheLife: CacheLifeConfig | null;
  /** Records the cache entries a fallback shell render reads or writes. */
  resumeDataCacheCollector: ResumeDataCache | null;
  /** The resumed shell's entries, read before the cache handler. */
  resumeDataCacheSeed: ResumeDataCache | null;
  unstableCacheRevalidation: UnstableCacheRevalidationMode;
};

const FALLBACK_KEY = Symbol.for("vinext.cache.fallback");
const globalState = globalThis as unknown as Record<PropertyKey, unknown>;
const cacheAls = getOrCreateAls<CacheState>("vinext.cache.als");

const ACTION_DID_NOT_REVALIDATE = 0 satisfies ActionRevalidationKind;
export const ACTION_DID_REVALIDATE_STATIC_AND_DYNAMIC = 1 satisfies ActionRevalidationKind;
export const ACTION_DID_REVALIDATE_DYNAMIC_ONLY = 2 satisfies ActionRevalidationKind;

const fallbackState = (globalState[FALLBACK_KEY] ??= {
  actionRevalidationKind: ACTION_DID_NOT_REVALIDATE,
  isOnDemandRevalidate: false,
  pendingCdnTagInvalidations: [],
  pendingRevalidatedTags: new Map<string, number>(),
  pendingRevalidations: new Set<Promise<void>>(),
  requestScopedCacheLife: null,
  resumeDataCacheCollector: null,
  resumeDataCacheSeed: null,
  unstableCacheRevalidation: "foreground",
} satisfies CacheState) as CacheState;

function getCacheState(): CacheState {
  if (isInsideUnifiedScope()) {
    return getRequestContext();
  }
  return cacheAls.getStore() ?? fallbackState;
}

export function _runWithCacheState<T>(fn: () => Promise<T>): Promise<T>;
export function _runWithCacheState<T>(fn: () => T | Promise<T>): T | Promise<T>;
export function _runWithCacheState<T>(fn: () => T | Promise<T>): T | Promise<T> {
  if (isInsideUnifiedScope()) {
    return runWithUnifiedStateMutation((context) => {
      context.actionRevalidationKind = ACTION_DID_NOT_REVALIDATE;
      context.requestScopedCacheLife = null;
      context.unstableCacheRevalidation = "foreground";
    }, fn);
  }
  const state: CacheState = {
    actionRevalidationKind: ACTION_DID_NOT_REVALIDATE,
    isOnDemandRevalidate: false,
    pendingCdnTagInvalidations: [],
    pendingRevalidatedTags: new Map<string, number>(),
    pendingRevalidations: new Set<Promise<void>>(),
    requestScopedCacheLife: null,
    resumeDataCacheCollector: null,
    resumeDataCacheSeed: null,
    unstableCacheRevalidation: "foreground",
  };
  return cacheAls.run(state, fn);
}

export function _initRequestScopedCacheState(): void {
  const state = getCacheState();
  state.actionRevalidationKind = ACTION_DID_NOT_REVALIDATE;
  state.requestScopedCacheLife = null;
}

/**
 * Whether the current request is an authorized on-demand revalidation, so the
 * data caches must skip their reads (not their writes). Mirrors Next.js's
 * `workStore.isOnDemandRevalidate` checks in use-cache-wrapper, patch-fetch
 * and unstable-cache.
 *
 * @internal
 */
export function _isOnDemandRevalidate(): boolean {
  return getCacheState().isOnDemandRevalidate === true;
}

export function markActionRevalidation(kind: ActionRevalidationKind): void {
  if (getHeadersAccessPhase() !== "action") return;

  const state = getCacheState();
  state.actionRevalidationKind =
    state.actionRevalidationKind === ACTION_DID_REVALIDATE_STATIC_AND_DYNAMIC
      ? ACTION_DID_REVALIDATE_STATIC_AND_DYNAMIC
      : kind;
}

export function getAndClearActionRevalidationKind(): ActionRevalidationKind {
  const state = getCacheState();
  const kind = state.actionRevalidationKind;
  state.actionRevalidationKind = ACTION_DID_NOT_REVALIDATE;
  return kind;
}

function hasRequestScopedCacheState(): boolean {
  if (isInsideUnifiedScope() || cacheAls.getStore() !== undefined) return true;
  const phase = getHeadersAccessPhase();
  return phase === "action" || phase === "route-handler";
}

/**
 * Install the resume data cache this request's cache reads use. Outside a
 * request scope there is nothing to resume, so the process state stays clean.
 *
 * @internal
 */
export function _setResumeDataCacheSeed(seed: ResumeDataCache | null): void {
  if (!hasRequestScopedCacheState()) return;
  getCacheState().resumeDataCacheSeed = seed;
}

/** @internal */
export function _getResumeDataCacheSeed(): ResumeDataCache | null {
  if (!hasRequestScopedCacheState()) return null;
  return getCacheState().resumeDataCacheSeed;
}

/** @internal */
export function _setResumeDataCacheCollector(collector: ResumeDataCache | null): void {
  if (!hasRequestScopedCacheState()) return;
  getCacheState().resumeDataCacheCollector = collector;
}

/** @internal */
export function _getResumeDataCacheCollector(): ResumeDataCache | null {
  if (!hasRequestScopedCacheState()) return null;
  return getCacheState().resumeDataCacheCollector;
}

/**
 * Record that this request revalidated `tag` now. Revalidating it again moves
 * the time forward: like Next.js (`revalidate.ts`), the latest revalidation
 * decides which entries are stale.
 *
 * @internal
 */
export function _markPendingRevalidatedTag(tag: string): void {
  if (!hasRequestScopedCacheState()) return;
  getCacheState().pendingRevalidatedTags.set(tag, untrackedDateNow());
}

/**
 * Whether this request revalidated any of `tags`, whenever it did. The fetch
 * and `unstable_cache` reads use this, as Next.js's incremental cache does.
 *
 * @internal
 */
export function _hasPendingRevalidatedTag(tags: readonly string[]): boolean {
  if (!hasRequestScopedCacheState()) return false;
  const pendingTags = getCacheState().pendingRevalidatedTags;
  return tags.some((tag) => pendingTags.has(tag));
}

/**
 * Whether this request revalidated any of `tags` after a `"use cache"` entry
 * dated `entryTimestamp` was produced, which makes the entry stale. Ported
 * from Next.js's `isRevalidatedAfter` (use-cache-wrapper.ts): an entry
 * produced after the revalidation already reflects it, so a Server Action
 * that calls `updateTag()` and then reads the same cache twice runs it once,
 * not twice. An entry without a usable timestamp predates every revalidation.
 *
 * Entry timestamps and revalidation times both come from `Date.now()`, so
 * they compare on one clock. Its millisecond resolution can't order an entry
 * and a revalidation made in the same millisecond, so a tie counts as stale,
 * like the memory handler's tags manifest; `_nextCacheEntryTimestamp` keeps a
 * generation that starts after this request's revalidation out of the tie.
 *
 * @internal
 */
export function _isRevalidatedAfter(
  tags: readonly string[],
  entryTimestamp: number | undefined,
): boolean {
  if (!hasRequestScopedCacheState()) return false;
  const pendingTags = getCacheState().pendingRevalidatedTags;
  if (pendingTags.size === 0) return false;
  const timestamp =
    typeof entryTimestamp === "number" && Number.isFinite(entryTimestamp) ? entryTimestamp : 0;
  return tags.some((tag) => {
    const revalidatedAt = pendingTags.get(tag);
    return revalidatedAt !== undefined && revalidatedAt >= timestamp;
  });
}

/**
 * The timestamp for a `"use cache"` entry whose generation starts now: never
 * at or before a revalidation this request already made, since the entry is
 * produced after it. Without this, an entry generated in the millisecond of an
 * `updateTag()` it follows would tie, and the next read would discard it.
 *
 * @internal
 */
export function _nextCacheEntryTimestamp(): number {
  // Framework bookkeeping, not the page's sync IO.
  const now = untrackedDateNow();
  if (!hasRequestScopedCacheState()) return now;
  let latest = -Infinity;
  for (const revalidatedAt of getCacheState().pendingRevalidatedTags.values()) {
    if (revalidatedAt > latest) latest = revalidatedAt;
  }
  return latest >= now ? latest + 1 : now;
}

/**
 * Record a cache invalidation that must finish before the current action or
 * route-handler request is finalized. The public revalidation APIs remain
 * synchronous, matching Next.js, while the request boundary owns the await.
 *
 * Returns false outside a request-like phase so standalone calls can retain
 * their historical background-work behavior without accumulating promises in
 * the process-global fallback state.
 *
 * @internal
 */
export function _queuePendingRevalidation(promise: Promise<void>): boolean {
  if (!hasRequestScopedCacheState()) return false;

  getCacheState().pendingRevalidations.add(promise);
  // Draining rethrows failures at the request boundary. This observer only
  // prevents runtimes from reporting a transient unhandled rejection before
  // that boundary gets a chance to await the original promise.
  void promise.catch(() => {});
  return true;
}

/**
 * Defer the CDN purge for `tag` to the current Server Action or Route Handler
 * boundary, so the request sends one adapter call per cacheLife profile like
 * Next.js' `executeRevalidates`. Edge purges are rate limited (Workers Cache
 * allows 5 requests a minute per account), so per-call purges run out fast.
 *
 * Only those two phases defer: their executors always drain before the
 * request finishes. Once the response has closed, `after()` callbacks run
 * past the last drain, so they purge immediately too. Everywhere else returns
 * false and the caller purges immediately.
 *
 * @internal
 */
export function _queuePendingCdnTagInvalidation(
  tag: string,
  durations: TagInvalidationDurations,
  dataInvalidation: Promise<void>,
): boolean {
  const phase = getHeadersAccessPhase();
  if (phase !== "action" && phase !== "route-handler") return false;
  if (isInsideUnifiedScope() && getRequestContext().afterContext.responseClosed) return false;

  getCacheState().pendingCdnTagInvalidations.push({ tag, durations, dataInvalidation });
  return true;
}

/**
 * Ask the CDN adapter to invalidate `tags`, logging rather than rethrowing a
 * failure. The data cache is already invalidated by then, so a failed edge
 * purge leaves edge-cached responses stale until they expire, and failing the
 * request would not change that. It would only report a committed Server
 * Action write as a failure.
 *
 * @internal
 */
export async function _revalidateCdnTags(
  tags: string | string[],
  durations?: { expire?: number },
): Promise<void> {
  try {
    await getCdnCacheAdapter().revalidateTag(tags, durations);
  } catch (error) {
    console.error(
      "[vinext] CDN cache invalidation failed; edge-cached responses may stay stale until they expire:",
      error,
    );
  }
}

async function flushCdnTagInvalidations(
  invalidations: readonly PendingCdnTagInvalidation[],
): Promise<void> {
  if (invalidations.length === 0) return;

  const settled = await Promise.allSettled(
    invalidations.map(({ dataInvalidation }) => dataInvalidation),
  );
  const batches = new Map<string, { durations: TagInvalidationDurations; tags: Set<string> }>();
  invalidations.forEach(({ tag, durations }, index) => {
    // Purging the edge for a tag whose data-cache invalidation failed would
    // let the edge refetch and re-cache stale data.
    if (settled[index].status === "rejected") return;
    const key = durations === undefined ? "" : JSON.stringify(durations);
    let batch = batches.get(key);
    if (!batch) {
      batch = { durations, tags: new Set() };
      batches.set(key, batch);
    }
    batch.tags.add(tag);
  });
  await Promise.all(
    [...batches.values()].map(({ durations, tags }) => _revalidateCdnTags([...tags], durations)),
  );
}

/**
 * Await and clear every cache invalidation queued in the current request,
 * then send the deferred CDN purges in batches. Clearing before awaiting also
 * lets a later drain observe work enqueued by an async continuation while
 * this batch is settling.
 *
 * @internal
 */
export async function _drainPendingRevalidations(): Promise<void> {
  const state = getCacheState();
  let didReject = false;
  let firstRejection: unknown;
  while (state.pendingRevalidations.size > 0 || state.pendingCdnTagInvalidations.length > 0) {
    const pending = [...state.pendingRevalidations];
    state.pendingRevalidations.clear();
    // Mutate in place: shallow-cloned child scopes share this array.
    const cdnInvalidations = state.pendingCdnTagInvalidations.splice(0);
    const results = await Promise.allSettled(pending);
    for (const result of results) {
      if (result.status === "rejected" && !didReject) {
        didReject = true;
        firstRejection = result.reason;
      }
    }
    await flushCdnTagInvalidations(cdnInvalidations);
  }
  if (didReject) throw firstRejection;
}

function mergeCacheLife(current: CacheLifeConfig | null, config: CacheLifeConfig): CacheLifeConfig {
  if (current === null) return { ...config };

  if (config.stale !== undefined) {
    current.stale =
      current.stale !== undefined ? Math.min(current.stale, config.stale) : config.stale;
  }
  if (config.revalidate !== undefined) {
    current.revalidate =
      current.revalidate !== undefined
        ? Math.min(current.revalidate, config.revalidate)
        : config.revalidate;
  }
  if (config.expire !== undefined) {
    current.expire =
      current.expire !== undefined ? Math.min(current.expire, config.expire) : config.expire;
  }
  return current;
}

export function _setRequestScopedCacheLife(config: CacheLifeConfig): void {
  const state = getCacheState();
  state.requestScopedCacheLife = mergeCacheLife(state.requestScopedCacheLife, config);
}

export function _peekRequestScopedCacheLife(): CacheLifeConfig | null {
  const config = getCacheState().requestScopedCacheLife;
  return config === null ? null : { ...config };
}

export function _consumeRequestScopedCacheLife(): CacheLifeConfig | null {
  const state = getCacheState();
  const config = state.requestScopedCacheLife;
  state.requestScopedCacheLife = null;
  return config;
}

/**
 * Capture access to the current request's cache-life slot for work that may
 * finish after the AsyncLocalStorage request scope has returned. RSC response
 * bodies are consumed by the server runtime later, so resolving the active
 * store from a stream-finalization callback can otherwise read a detached
 * context and lose cacheLife claims made while rendering the body.
 */
export function _captureRequestScopedCacheLifeAccessors(): {
  consume: () => CacheLifeConfig | null;
  peek: () => CacheLifeConfig | null;
} {
  const state = getCacheState();
  return {
    consume() {
      const config = state.requestScopedCacheLife;
      state.requestScopedCacheLife = null;
      return config;
    },
    peek() {
      const config = state.requestScopedCacheLife;
      return config === null ? null : { ...config };
    },
  };
}

/**
 * Run `fn` with the request's cache settings, including its revalidation mode,
 * but its own record of cache lives, so work
 * done on the request's behalf after the fact leaves the request untouched.
 */
export function runWithDetachedCacheObservations<T>(fn: () => Promise<T>): Promise<T> {
  if (isInsideUnifiedScope()) {
    return runWithUnifiedStateMutation((context) => {
      context.requestScopedCacheLife = null;
    }, fn);
  }
  return cacheAls.run(
    {
      ...getCacheState(),
      requestScopedCacheLife: null,
    },
    fn,
  );
}

/**
 * Whether a stale `fetch()`, `"use cache"` or `unstable_cache` entry must be
 * regenerated before the read returns, instead of being served while it
 * refreshes in the background. This is the one freshness policy for every
 * persistent data cache.
 *
 * Like Next.js's `willConsumerServerCache`, the answer is yes whenever whoever
 * consumes the value will persist it in a server cache: static generation (a
 * prerender, a cacheability probe, an ISR or route handler regeneration, which
 * run in the foreground mode) and an enclosing `"use cache"` or
 * `unstable_cache` scope, even inside a dynamic request, and the production
 * and warmup of a fallback shell, a prerender even when a request asks for it,
 * whose resume data cache replays its entries at any age. Collecting a resume
 * data cache alone doesn't qualify: an ordinary render keeps the stale value
 * it served there, as Next.js's background revalidation does.
 * Serving the stale
 * value there would store it again and extend its lifetime. Only an ordinary
 * dynamic request, whose output nothing stores, opts into the background mode.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/work-unit-async-storage.external.ts
 */
export function shouldRevalidateStaleCacheEntryInForeground(): boolean {
  return (
    getCacheState().unstableCacheRevalidation !== "background" ||
    getPprFallbackShellState() !== null ||
    process.env.VINEXT_PRERENDER === "1" ||
    isRouteCacheabilityProbe() ||
    isInsideAnyCacheScope()
  );
}
