import { getCdnCacheAdapter } from "./cdn-cache.js";
import type { CacheHandlerValue } from "./cache-handler.js";
import { type CacheLifeConfig, parseCacheLifeProfiles } from "../utils/cache-life-profiles.js";
import { getHeadersAccessPhase, isInsideAnyCacheScope } from "./internal/headers-state.js";
import { getOrCreateAls } from "./internal/als-registry.js";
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

export type CacheRevalidationMode = "foreground" | "background";
export type ActionRevalidationKind = 0 | 1 | 2;

type TagInvalidationDurations = { expire?: number } | undefined;

/** A CDN purge waiting for the request boundary, after its data-cache invalidation. */
export type PendingCdnTagInvalidation = Readonly<{
  tag: string;
  durations: TagInvalidationDurations;
  dataInvalidation: Promise<void>;
}>;

type PendingRevalidatedTag = {
  /** When the tag was last revalidated, on the clock entries are dated with. */
  revalidatedAt: number;
  /** Its place in the request's order (`RequestCacheFills.seq`). */
  seq: number;
};

type RequestCacheFill = {
  entry: CacheHandlerValue;
  tags: readonly string[];
  /** The request's order when the fill began. */
  seq: number;
  /**
   * A built-in handler's revalidation count when the fill began
   * (`cacheHandlerRevalidationCount`).
   */
  handlerRevalidations: number | undefined;
};

type RequestCacheFills = {
  /** Counts the request's revalidations. */
  seq: number;
  fills: Map<string, RequestCacheFill>;
};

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
   * Tags revalidated in this request, each mapped to when it was last
   * revalidated (`Date.now()`, the clock cache entries are dated with). Like
   * Next.js's `workStore.pendingRevalidatedTags[].revalidatedAt`.
   */
  pendingRevalidatedTags: Map<string, PendingRevalidatedTag>;
  /**
   * The order of this request's revalidations and the `"use cache"` entries it
   * stored after one, by a counter rather than the clock. Shared by nested
   * scopes, like the other reference-typed fields.
   */
  requestCacheFills: RequestCacheFills;
  pendingRevalidations: Set<Promise<void>>;
  requestScopedCacheLife: CacheLifeConfig | null;
  /**
   * Set by App Router requests: whether this render may consume stale
   * persistent cache entries (`"background"`: serve stale, refresh in the
   * background, as an ordinary request does) or must refresh them first
   * because it persists what it renders (`"foreground"`, an ISR regeneration).
   * Like Next.js, which waits for fresh data whenever the render's result is
   * stored, it governs `"use cache"`, `unstable_cache` and patched `fetch()`.
   * `null` when no App Router request set it (the Pages Router, the dev
   * server's other paths, work outside a request): `"use cache"` and
   * `unstable_cache` then fail closed and refresh first, while `fetch()`, whose
   * caching Next.js only has in the App Router, serves stale.
   */
  cacheRevalidationMode: CacheRevalidationMode | null;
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
  pendingRevalidatedTags: new Map(),
  requestCacheFills: { seq: 0, fills: new Map() },
  pendingRevalidations: new Set<Promise<void>>(),
  requestScopedCacheLife: null,
  cacheRevalidationMode: null,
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
      context.cacheRevalidationMode = null;
    }, fn);
  }
  const state: CacheState = {
    actionRevalidationKind: ACTION_DID_NOT_REVALIDATE,
    isOnDemandRevalidate: false,
    pendingCdnTagInvalidations: [],
    pendingRevalidatedTags: new Map(),
    requestCacheFills: { seq: 0, fills: new Map() },
    pendingRevalidations: new Set<Promise<void>>(),
    requestScopedCacheLife: null,
    cacheRevalidationMode: null,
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
 * Record that `tag` was revalidated now. Revalidating it again moves the time
 * forward: the latest revalidation decides which entries are stale, as in
 * Next.js's `revalidate()` (web/spec-extension/revalidate.ts).
 *
 * @internal
 */
export function _markPendingRevalidatedTag(tag: string): void {
  if (!hasRequestScopedCacheState()) return;
  const state = getCacheState();
  const order = state.requestCacheFills;
  order.seq += 1;
  state.pendingRevalidatedTags.set(tag, { revalidatedAt: Date.now(), seq: order.seq });
}

/**
 * Whether any of `tags` was revalidated in this request, whenever that was.
 * The fetch cache and `unstable_cache` check this, like Next.js's incremental
 * cache.
 *
 * @internal
 */
export function _hasPendingRevalidatedTag(tags: readonly string[]): boolean {
  if (!hasRequestScopedCacheState()) return false;
  const pendingTags = getCacheState().pendingRevalidatedTags;
  return tags.some((tag) => pendingTags.has(tag));
}

/**
 * Whether any of `tags` was revalidated in this request at or after
 * `entryTimestamp`, which makes an entry dated then stale. An entry produced
 * after the revalidation already reflects it and stays usable, so a Server
 * Action's `updateTag()` doesn't make every later read in its re-render run
 * the function again. Like Next.js's `isRevalidatedAfter` in
 * use-cache-wrapper.ts, which `"use cache"` reads check.
 *
 * Next.js dates both with a sub-millisecond clock and discards only entries
 * strictly older. Vinext's entries and tag markers are dated with `Date.now()`,
 * so an entry from the same millisecond may predate the revalidation: it is
 * discarded, as the cache handlers' own tag checks do.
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
  return tags.some((tag) => {
    const revalidatedAt = pendingTags.get(tag)?.revalidatedAt;
    // A handler may return an entry without a usable date, which can't be
    // shown to postdate the revalidation.
    return (
      revalidatedAt !== undefined &&
      !(typeof entryTimestamp === "number" && entryTimestamp > revalidatedAt)
    );
  });
}

/**
 * The request's own state, never the process-wide fallback: what a request
 * stores for itself must not outlive it.
 */
function getOwnRequestCacheState(): CacheState | undefined {
  if (isInsideUnifiedScope()) return getRequestContext();
  return cacheAls.getStore();
}

/**
 * Start a `"use cache"` fill. Returns a function that records the entry the
 * fill stores, so later reads in this request can reuse it by order instead
 * of by date. Dates can't order a fill after a revalidation that got the same
 * timestamp: Workers keeps `Date.now()` fixed between I/O, and Node's moves in
 * whole milliseconds. A cache handler's own tag check and
 * `_isRevalidatedAfter` would then both count the fresh entry as stale, and
 * every read would regenerate it again.
 *
 * Records only while the request has revalidated a tag, which is when dates
 * can disagree with the order. A recorded fill is reused until one of its
 * tags is revalidated after the fill began.
 *
 * @internal
 */
export function _beginRequestCacheFill(
  handlerRevalidations: number | undefined,
): ((key: string, entry: CacheHandlerValue, tags: readonly string[]) => void) | undefined {
  const state = getOwnRequestCacheState();
  if (!state) return undefined;
  const { pendingRevalidatedTags, requestCacheFills } = state;
  const seq = requestCacheFills.seq;
  return (key, entry, tags) => {
    if (pendingRevalidatedTags.size === 0) return;
    requestCacheFills.fills.set(key, { entry, tags, seq, handlerRevalidations });
  };
}

/**
 * The entry this request stored under `key` after revalidating a tag, unless
 * one of its tags, or of `softTags`, was revalidated since its fill began.
 *
 * @internal
 */
export function _getRequestCacheFill(
  key: string,
  softTags: readonly string[],
): Pick<RequestCacheFill, "entry" | "handlerRevalidations"> | undefined {
  const state = getOwnRequestCacheState();
  const fill = state?.requestCacheFills.fills.get(key);
  if (!state || !fill) return undefined;
  const pendingTags = state.pendingRevalidatedTags;
  const isRevalidatedSince = (tag: string) => (pendingTags.get(tag)?.seq ?? 0) > fill.seq;
  if (fill.tags.some(isRevalidatedSince) || softTags.some(isRevalidatedSince)) {
    state.requestCacheFills.fills.delete(key);
    return undefined;
  }
  return fill;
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
 * Whether a stale "use cache" or unstable_cache entry may be served as is
 * while it regenerates in the background (see `cacheRevalidationMode`). Like
 * Next.js's `willConsumerServerCache`, it may not when its immediate consumer
 * will persist the result in a server cache: a "use cache" (shared or private)
 * or unstable_cache scope, even in a dynamic request, or a request that
 * regenerates in the foreground. That consumer would store the stale value and
 * extend its lifetime, so the entry is regenerated first.
 * Source: https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/work-unit-async-storage.external.ts
 */
export function shouldServeStaleCacheEntry(): boolean {
  return getCacheState().cacheRevalidationMode === "background" && !isInsideAnyCacheScope();
}

/**
 * Whether a stale patched `fetch()` entry must be refetched before it is
 * returned: in an App Router render that persists its output (an ISR
 * regeneration sets `"foreground"`), or in a "use cache" or unstable_cache
 * scope, even in a dynamic request, as Next.js's patch-fetch does
 * (`willConsumerServerCache`). Elsewhere, including where no App Router request
 * set a mode, the stale entry is served and refetched in the background.
 * Source: https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/patch-fetch.ts
 */
export function shouldRefreshStaleFetchFirst(): boolean {
  return getCacheState().cacheRevalidationMode === "foreground" || isInsideAnyCacheScope();
}
