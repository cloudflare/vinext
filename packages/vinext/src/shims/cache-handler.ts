import type { RenderObservation } from "../server/cache-proof.js";
import { shareIsolatePromise } from "../server/isolate-shared-promise.js";
import { peekDevPrivateCacheHandler } from "./internal/dev-private-cache-handler.js";
import {
  readCacheControlNumberField,
  readCacheControlRevalidateField,
  readCacheTimestamp,
} from "../utils/cache-control-metadata.js";

export type CacheHandlerValue = {
  lastModified: number;
  age?: number;
  cacheState?: string;
  cacheControl?: CacheControlMetadata;
  value: IncrementalCacheValue | null;
};

export type CacheControlMetadata = {
  revalidate: number | false;
  expire?: number;
  /**
   * Client-router reuse bound from the render's resolved `cacheLife`,
   * persisted so warm hits replay the producing render's claim. Independent
   * of `revalidate`/`expire`; absent means no claim was made.
   */
  stale?: number;
};

export type IncrementalCacheValue =
  | CachedFetchValue
  | CachedAppPageValue
  | CachedPagesValue
  | CachedRouteValue
  | CachedRedirectValue
  | CachedImageValue;

export type CachedFetchValue = {
  kind: "FETCH";
  data: {
    headers: Record<string, string>;
    body: string;
    url: string;
    status?: number;
  };
  tags?: string[];
  revalidate: number | false;
  /**
   * A `"use cache"` entry's resolved `cacheLife` expire and stale, stored in
   * the value beside `revalidate` (like Next.js's `CacheEntry`) so a warm hit
   * replays them even from a handler that doesn't return `cacheControl`.
   */
  expire?: number;
  stale?: number;
};

export type CachedAppPageValue = {
  kind: "APP_PAGE";
  html: string;
  rscData: ArrayBuffer | undefined;
  headers: Record<string, string | string[]> | undefined;
  postponed: string | undefined;
  /**
   * Set by a read-only adapter whose entries are build-time prerenders. A
   * prerender that reads the query is skipped as dynamic, so such an entry
   * serves every query without a render observation, as Next.js serves its
   * static output.
   */
  prerendered?: true;
  renderObservation?: RenderObservation;
  status: number | undefined;
};

export type CachedPagesValue = {
  kind: "PAGES";
  html: string;
  pageData: object;
  generatedFromDataRequest?: boolean;
  headers: Record<string, string | string[]> | undefined;
  status: number | undefined;
};

export type CachedRouteValue = {
  kind: "APP_ROUTE";
  body: ArrayBuffer;
  status: number;
  headers: Record<string, string | string[]>;
};

export type CachedRedirectValue = {
  kind: "REDIRECT";
  props: object;
};

export type CachedImageValue = {
  kind: "IMAGE";
  etag: string;
  buffer: ArrayBuffer;
  extension: string;
  revalidate?: number;
};

export type CacheHandlerContext = {
  dev?: boolean;
  maxMemoryCacheSize?: number;
  revalidatedTags?: string[];
  [key: string]: unknown;
};

export type CacheHandler = {
  get(key: string, ctx?: Record<string, unknown>): Promise<CacheHandlerValue | null>;
  set(
    key: string,
    data: IncrementalCacheValue | null,
    ctx?: Record<string, unknown>,
  ): Promise<void>;
  revalidateTag(tags: string | string[], durations?: { expire?: number }): Promise<void>;
  resetRequestCache?(): void;
};

/**
 * Marks a handler whose entries stay in this isolate (or that keeps none). A
 * `Symbol.for` brand rather than `instanceof`, because duplicated stage modules
 * (and the prerender process's own copy) each have their own copy of a class.
 * The value says whether it keeps entries in memory or keeps none.
 */
const ISOLATE_LOCAL_HANDLER = Symbol.for("vinext.isolateLocalCacheHandler");
type IsolateLocalStorage = "memory" | "none";

/**
 * Marks a no-op handler, which turns plain "use cache" off when it is the data
 * handler. A `Symbol.for` brand for the same reason as the one above.
 */
const NO_OP_HANDLER = Symbol.for("vinext.noOpCacheHandler");

/**
 * Marks a no-op handler vinext made itself (the one prerendering installs, or
 * plain "use cache"'s own store sized zero), as Next.js tells its built-in
 * handlers apart by identity. `vinext/cache` exports `NoOpCacheHandler`, and
 * one an app sets is an adapter, like a memory handler it sets.
 */
const FRAMEWORK_NO_OP_HANDLER = Symbol.for("vinext.frameworkNoOpCacheHandler");

export class NoOpCacheHandler implements CacheHandler {
  readonly [ISOLATE_LOCAL_HANDLER]: IsolateLocalStorage = "none";
  readonly [NO_OP_HANDLER] = true;

  async get(_key: string, _ctx?: Record<string, unknown>): Promise<CacheHandlerValue | null> {
    return null;
  }

  async set(
    _key: string,
    _data: IncrementalCacheValue | null,
    _ctx?: Record<string, unknown>,
  ): Promise<void> {}

  async revalidateTag(_tags: string | string[], _durations?: { expire?: number }): Promise<void> {}
}

/**
 * A no-op handler counted as vinext's own (see `FRAMEWORK_NO_OP_HANDLER`), for
 * the handler prerendering installs.
 *
 * @internal
 */
export function createFrameworkNoOpCacheHandler(): NoOpCacheHandler {
  const handler = new NoOpCacheHandler();
  Object.defineProperty(handler, FRAMEWORK_NO_OP_HANDLER, { value: true });
  return handler;
}

function isFrameworkNoOpHandler(handler: CacheHandler): boolean {
  return (
    (handler as Partial<Record<typeof FRAMEWORK_NO_OP_HANDLER, unknown>>)[
      FRAMEWORK_NO_OP_HANDLER
    ] === true
  );
}

type MemoryEntry = {
  value: IncrementalCacheValue | null;
  tags: string[];
  lastModified: number;
  revalidateAt: number | null;
  expireAt: number | null;
  cacheControl?: CacheControlMetadata;
  /** A copy of a prerendered build artifact, read on a miss. */
  prerendered?: true;
};

const DEFAULT_MEMORY_CACHE_MAX_SIZE = 50 * 1024 * 1024;

type MemoryCacheHandlerOptions = Pick<CacheHandlerContext, "maxMemoryCacheSize"> & {
  cacheMaxMemorySize?: number;
};

function estimateStringMapSize(map: Record<string, string | string[]> | undefined): number {
  if (!map) return 0;
  let size = 0;
  for (const [key, value] of Object.entries(map)) {
    size += key.length;
    if (Array.isArray(value)) {
      for (const item of value) size += item.length;
    } else {
      size += value.length;
    }
  }
  return size;
}

function estimateIncrementalCacheValueSize(value: IncrementalCacheValue | null): number {
  if (value === null) return 25;

  switch (value.kind) {
    case "FETCH":
      return JSON.stringify(value.data ?? "").length;
    case "PAGES":
      return (
        value.html.length +
        JSON.stringify(value.pageData ?? {}).length +
        estimateStringMapSize(value.headers)
      );
    case "APP_PAGE":
      return (
        value.html.length +
        (value.rscData?.byteLength ?? 0) +
        (value.postponed?.length ?? 0) +
        estimateStringMapSize(value.headers)
      );
    case "APP_ROUTE":
      return value.body.byteLength + estimateStringMapSize(value.headers);
    case "REDIRECT":
      return JSON.stringify(value.props ?? {}).length;
    case "IMAGE":
      return value.buffer.byteLength + value.extension.length + value.etag.length;
    default:
      return JSON.stringify(value).length;
  }
}

function resolveMemoryCacheMaxSize(options?: number | MemoryCacheHandlerOptions): number {
  if (typeof options === "number") return options;
  if (typeof options?.cacheMaxMemorySize === "number") return options.cacheMaxMemorySize;
  if (typeof options?.maxMemoryCacheSize === "number") return options.maxMemoryCacheSize;
  return DEFAULT_MEMORY_CACHE_MAX_SIZE;
}

function readStringArrayField(ctx: Record<string, unknown> | undefined, field: string): string[] {
  const value = ctx?.[field];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function readPositiveNumberField(
  ctx: Record<string, unknown> | undefined,
  field: string,
): number | undefined {
  const value = ctx?.[field];
  return typeof value === "number" && value > 0 ? value : undefined;
}

/**
 * When a revalidated tag's entries turn stale and when they expire, like
 * Next.js's tags manifest (server/lib/incremental-cache/tags-manifest.external.ts).
 */
type TagManifestEntry = {
  stale?: number;
  expired?: number;
};

/** A prerendered build artifact the memory cache stores on a miss. */
export type PrerenderedCacheEntry = {
  value: IncrementalCacheValue | null;
  cacheControl?: CacheControlMetadata;
  /** When the artifact was rendered: its file's mtime, as Next.js dates it. */
  lastModified: number;
  /** An automatically static page (no data function), not getStaticProps output. */
  autoExport: boolean;
};

export type PrerenderedPagesReader = {
  /** Returns `null`, without a promise, when `key` has no prerendered artifact. */
  read(key: string): Promise<PrerenderedCacheEntry | null> | null;
  /** Whether `key` still has a prerendered artifact to serve. */
  has(key: string): boolean;
  /**
   * A newer value was written for `key`: never serve its build artifact again,
   * under any of its keys (a localized page has one per `i18n.domains` host),
   * even when memory keeps none of the newer value. Next.js rewrites the file
   * instead; vinext leaves the build output alone.
   *
   * @returns Every key the artifact was served under, `key` among them.
   */
  supersede(key: string): readonly string[];
};

// Shared across module instances: the Node production server installs the
// reader, and the server entry's copy of this module reads it.
const PRERENDERED_PAGES_READER_KEY = Symbol.for("vinext.prerenderedPagesReader");
const MEMORY_CACHE_HANDLER_BRAND = Symbol.for("vinext.memoryCacheHandler");

/**
 * Install (or with `undefined`, remove) the reader the built-in memory cache
 * falls back to on a miss, as Next.js's FileSystemCache reads the build output
 * when its memory cache misses. As in Next.js, a custom cache handler replaces
 * it for getStaticProps output; automatically static pages are still read
 * (`readPrerenderedStaticPage`).
 */
export function setPrerenderedPagesReader(reader: PrerenderedPagesReader | undefined): void {
  const g = globalThis as unknown as Record<PropertyKey, unknown>;
  if (reader) g[PRERENDERED_PAGES_READER_KEY] = reader;
  else delete g[PRERENDERED_PAGES_READER_KEY];
}

function getPrerenderedPagesReader(): PrerenderedPagesReader | undefined {
  return (globalThis as unknown as Record<PropertyKey, PrerenderedPagesReader | undefined>)[
    PRERENDERED_PAGES_READER_KEY
  ];
}

/** Whether prerendered Pages Router output can be served. */
export function hasPrerenderedPagesReader(): boolean {
  return getPrerenderedPagesReader() !== undefined;
}

/** A built-in handler's check that it still holds a value it was given. */
const HOLDS_ENTRY = Symbol.for("vinext.cacheHandlerHoldsEntry");
/** A built-in handler's count of the tag revalidations it has applied. */
const REVALIDATION_COUNT = Symbol.for("vinext.cacheHandlerRevalidationCount");

/** A lazy adapter proxy's handler, once it has loaded one. */
const LOADED_HANDLER = Symbol.for("vinext.lazyCacheHandlerLoaded");

/**
 * `handler`, or the handler a lazy adapter proxy fell back to, when vinext made
 * it itself: one of vinext's own no-op or memory handlers. `undefined` for a
 * handler an app registered or set, a `NoOpCacheHandler` or
 * `MemoryCacheHandler` included. Like Next.js's `isBuiltInCacheHandler`
 * (server/use-cache/handlers.ts), which counts only the handlers
 * `initializeCacheHandlers()` creates.
 */
function builtInUseCacheHandler(handler: CacheHandler): CacheHandler | undefined {
  const loaded = (handler as Partial<Record<typeof LOADED_HANDLER, unknown>>)[LOADED_HANDLER];
  const target =
    typeof loaded === "function"
      ? ((loaded.call(handler) as CacheHandler | undefined) ?? handler)
      : handler;
  return isFrameworkNoOpHandler(target) || isFrameworkMemoryHandler(target) ? target : undefined;
}

/**
 * How many tag revalidations a built-in handler has applied so far, to order a
 * fill that begins now after them (`holdsCacheEntry`), or `undefined` for a
 * handler an app supplied, such as a remote adapter.
 *
 * @internal
 */
export function cacheHandlerRevalidationCount(handler: CacheHandler): number | undefined {
  const builtIn = builtInUseCacheHandler(handler);
  const count = (builtIn as Partial<Record<typeof REVALIDATION_COUNT, unknown>> | undefined)?.[
    REVALIDATION_COUNT
  ];
  return typeof count === "function" ? Number(count.call(builtIn)) : undefined;
}

/**
 * Whether a built-in `handler` still holds `value` under `key` as a fresh
 * entry, counting the tag revalidations it applied after the fill that stored
 * it began (after `since`, from `cacheHandlerRevalidationCount`). Those before
 * are ordered before the fill, even when the clock gave them its date; only a
 * future `expire` one of them set still applies, once it passes.
 * `false` for a built-in handler that keeps nothing (the no-op handler, its
 * memory handler sized zero), or a memory handler that dropped, evicted,
 * expired or invalidated it. `undefined` for a handler an app supplied (a
 * remote adapter, or a `MemoryCacheHandler` it registered or set), whose
 * fills the request keeps whatever it stores, as Next.js retains completed
 * invocations for every handler that isn't built in (`use-cache-wrapper.ts`).
 *
 * @internal
 */
export function holdsCacheEntry(
  handler: CacheHandler,
  key: string,
  value: IncrementalCacheValue,
  since: number | undefined,
  softTags: readonly string[],
): boolean | undefined {
  const builtIn = builtInUseCacheHandler(handler);
  if (!builtIn) return undefined;
  if (isolateLocalStorage(builtIn) === "none") return false;
  const holds = (builtIn as Partial<Record<typeof HOLDS_ENTRY, unknown>>)[HOLDS_ENTRY];
  return typeof holds === "function"
    ? Boolean(holds.call(builtIn, key, value, since ?? 0, softTags))
    : false;
}

/** Whether `handler` is the built-in memory handler, from any module instance. */
export function isBuiltInMemoryCacheHandler(handler: CacheHandler): boolean {
  return (handler as unknown as Record<PropertyKey, unknown>)[MEMORY_CACHE_HANDLER_BRAND] === true;
}

/**
 * An automatically static page's prerendered HTML, for a data cache other than
 * the built-in memory handler (which reads it on a miss itself). Next.js serves
 * a static page's `.html` whatever the cache handler (`requirePage` in
 * server/require.ts, then the `typeof components.Component === "string"`
 * branch in server/base-server.ts); a custom handler only replaces the
 * FileSystemCache read of getStaticProps output.
 */
export async function readPrerenderedStaticPage(key: string): Promise<CacheHandlerValue | null> {
  const reader = getPrerenderedPagesReader();
  if (!reader) return null;
  const pending = reader.read(key);
  const entry = pending ? await pending : null;
  if (!entry?.autoExport) return null;
  return {
    lastModified: entry.lastModified || Date.now(),
    value: entry.value,
    ...(entry.cacheControl ? { cacheControl: entry.cacheControl } : {}),
  };
}

export class MemoryCacheHandler implements CacheHandler {
  readonly [ISOLATE_LOCAL_HANDLER]: IsolateLocalStorage;
  // Identifies the built-in handler across duplicated module instances.
  readonly [MEMORY_CACHE_HANDLER_BRAND] = true;
  private store = new Map<string, MemoryEntry>();
  private tagsManifest = new Map<string, TagManifestEntry>();
  /** The tag revalidations applied so far, and each tag's latest among them. */
  private revalidationCount = 0;
  private tagRevalidationOrder = new Map<string, number>();
  private readonly maxMemoryCacheSize: number;
  private currentMemoryCacheSize = 0;

  constructor(options?: number | MemoryCacheHandlerOptions) {
    this.maxMemoryCacheSize = resolveMemoryCacheMaxSize(options);
    // At size zero nothing is stored, so it is a no-op store, as Next.js's
    // `createDefaultCacheHandler(0)` is.
    this[ISOLATE_LOCAL_HANDLER] = this.maxMemoryCacheSize === 0 ? "none" : "memory";
  }

  /** See `cacheHandlerRevalidationCount`. */
  [REVALIDATION_COUNT](): number {
    return this.revalidationCount;
  }

  /**
   * See `holdsCacheEntry`. Like `readEntry`, but a tag revalidated before
   * `since` counts only through a future `expire` that has since passed, and an
   * entry `readEntry` would serve stale or not at all isn't held, so the read
   * goes through `get()`. A held entry counts as read for eviction, as a `get()`
   * hit does: the request reuses it in place of one.
   */
  [HOLDS_ENTRY](
    key: string,
    value: IncrementalCacheValue,
    since: number,
    softTags: readonly string[],
  ): boolean {
    const entry = this.store.get(key);
    if (!entry || entry.value !== value) return false;
    const now = Date.now();
    if (
      (entry.revalidateAt !== null && now > entry.revalidateAt) ||
      (entry.expireAt !== null && now > entry.expireAt)
    ) {
      return false;
    }
    // A revalidation ordered before the fill is exempt only where the clock gave
    // it the fill's date: an immediate expiry dated `lastModified` (the inclusive
    // tie). A profiled one's future `expire` still takes effect once it passes,
    // with Next.js's strict `expiredAt > timestamp` (`areTagsExpired` in
    // tags-manifest.external.ts).
    const isInvalidatedSince = (tag: string) =>
      (this.tagRevalidationOrder.get(tag) ?? 0) > since
        ? this.isTagExpired(tag, entry.lastModified, now) ||
          this.isTagStale(tag, entry.lastModified)
        : this.isTagExpired(tag, entry.lastModified, now) &&
          this.tagsManifest.get(tag)?.expired !== entry.lastModified;
    if (entry.tags.some(isInvalidatedSince) || softTags.some(isInvalidatedSince)) return false;
    this.touchEntry(key, entry);
    return true;
  }

  // Like Next.js's memory caches, the key counts too: "use cache" keys carry the
  // serialized arguments. A "use cache" value already holds its key as
  // `data.url`, so it is counted once, as Next's `entry.size + cacheKey.length`.
  private estimateEntrySize(key: string, entry: MemoryEntry): number {
    const keyInValue = entry.value?.kind === "FETCH" && entry.value.data?.url === key;
    return (
      (keyInValue ? 0 : key.length) +
      estimateIncrementalCacheValueSize(entry.value) +
      entry.tags.reduce((sum, tag) => sum + tag.length, 0) +
      64
    );
  }

  /**
   * Whether a "use cache" call gets Next.js's default handler semantics here:
   * plain "use cache" passes `missPastRevalidate` to whichever memory store it
   * uses; "use cache: remote" (and other named kinds) pass
   * `builtInMissPastRevalidate`, which applies only in vinext's own memory
   * handler, as Next's `remote` falls back to its default handler when no
   * handler is configured. Deciding here rather than in cache-runtime covers a
   * call that reaches this handler through a lazy adapter proxy that fell back.
   */
  private missesPastRevalidate(ctx: Record<string, unknown> | undefined): boolean {
    return (
      ctx?.missPastRevalidate === true ||
      (ctx?.builtInMissPastRevalidate === true && isFrameworkMemoryHandler(this))
    );
  }

  private deleteEntry(key: string): void {
    const existing = this.store.get(key);
    if (!existing) return;
    this.currentMemoryCacheSize -= this.estimateEntrySize(key, existing);
    this.store.delete(key);
  }

  private touchEntry(key: string, entry: MemoryEntry): void {
    this.store.delete(key);
    this.store.set(key, entry);
  }

  private evictLeastRecentlyUsed(): void {
    while (this.maxMemoryCacheSize > 0 && this.currentMemoryCacheSize > this.maxMemoryCacheSize) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) return;
      this.deleteEntry(oldestKey);
    }
  }

  async get(key: string, ctx?: Record<string, unknown>): Promise<CacheHandlerValue | null> {
    let entry = this.store.get(key);
    if (!entry) {
      const reader = getPrerenderedPagesReader();
      const pending = reader?.read(key);
      const prerendered = pending ? await pending : null;
      // A write while the artifact was read supersedes it.
      entry = this.store.get(key);
      if (!entry && prerendered && reader?.has(key)) {
        // Dated with the file's mtime, even one ahead of this clock; an epoch
        // mtime counts from now. Next.js's IncrementalCache.get uses
        // `lastModified || now` (server/lib/incremental-cache/index.ts).
        entry = this.createEntry(
          prerendered.value,
          { cacheControl: prerendered.cacheControl },
          prerendered.lastModified || Date.now(),
        );
        if (entry) entry.prerendered = true;
        // Like Next.js's FileSystemCache, serve what was read even when the
        // memory limit keeps none of it; the next miss reads it again.
        this.storeEntry(key, entry);
      }
    }
    return entry ? this.readEntry(key, entry, ctx) : null;
  }

  private readEntry(
    key: string,
    entry: MemoryEntry,
    ctx?: Record<string, unknown>,
  ): CacheHandlerValue | null {
    const isStored = this.store.get(key) === entry;
    const now = Date.now();
    let hasStaleTag = false;
    for (const tag of entry.tags) {
      if (this.isTagExpired(tag, entry.lastModified, now)) {
        if (isStored) this.deleteEntry(key);
        return null;
      }
      hasStaleTag ||= this.isTagStale(tag, entry.lastModified);
    }

    for (const tag of readStringArrayField(ctx, "softTags")) {
      if (this.isTagExpired(tag, entry.lastModified, now)) return null;
      hasStaleTag ||= this.isTagStale(tag, entry.lastModified);
    }

    const requestedRevalidate = readPositiveNumberField(ctx, "revalidate");
    const requestedRevalidateAt =
      requestedRevalidate === undefined ? null : entry.lastModified + requestedRevalidate * 1000;
    const isPastRevalidate =
      (entry.revalidateAt !== null && now > entry.revalidateAt) ||
      (requestedRevalidateAt !== null && now > requestedRevalidateAt) ||
      (entry.expireAt !== null && now > entry.expireAt);
    // Like Next.js's default "use cache" handler in production, an entry past its
    // time-based revalidate (or expire) is a miss for "use cache" reads instead
    // of a stale hit, while a tag-stale entry is still served stale. Other reads
    // keep stale-while-revalidate.
    if (this.missesPastRevalidate(ctx) && isPastRevalidate) {
      // Not worth serving stale and warming in a store likely to evict it.
      if (isStored) this.deleteEntry(key);
      return null;
    }

    if (isStored) this.touchEntry(key, entry);

    if (entry.expireAt !== null && now > entry.expireAt) {
      return {
        lastModified: entry.lastModified,
        value: entry.value,
        cacheState: "expired",
        cacheControl: entry.cacheControl,
      };
    }

    const isStale =
      hasStaleTag ||
      (entry.revalidateAt !== null && now > entry.revalidateAt) ||
      (requestedRevalidateAt !== null && now > requestedRevalidateAt);

    if (isStale) {
      return {
        lastModified: entry.lastModified,
        value: entry.value,
        cacheState: "stale",
        cacheControl: entry.cacheControl,
      };
    }

    return {
      lastModified: entry.lastModified,
      value: entry.value,
      cacheControl: entry.cacheControl,
    };
  }

  /** The entry `set()` stores, or `undefined` when its policy stores nothing. */
  private createEntry(
    data: IncrementalCacheValue | null,
    ctx?: Record<string, unknown>,
    lastModified?: number,
  ): MemoryEntry | undefined {
    const tagSet = new Set<string>();
    if (data && "tags" in data && Array.isArray(data.tags)) {
      for (const tag of data.tags) tagSet.add(tag);
    }
    for (const tag of readStringArrayField(ctx, "tags")) {
      tagSet.add(tag);
    }
    const tags = [...tagSet];

    let effectiveRevalidate = readCacheControlRevalidateField(ctx);
    const effectiveExpire = readCacheControlNumberField(ctx, "expire");
    const effectiveStale = readCacheControlNumberField(ctx, "stale");
    if (data && "revalidate" in data && typeof data.revalidate === "number") {
      effectiveRevalidate = data.revalidate;
    } else if (data && "revalidate" in data && data.revalidate === false) {
      // Preserve a non-expiring value when no context policy was supplied,
      // but never let it override an explicit `ctx.revalidate: 0` no-store.
      effectiveRevalidate ??= false;
    }
    if (effectiveRevalidate === 0) return undefined;
    // Like Next.js's default "use cache" handler in production, a "use cache"
    // `expire: 0` entry is regenerated on every read, so it isn't stored.
    if (this.missesPastRevalidate(ctx) && effectiveExpire === 0) return undefined;

    const now = lastModified ?? readCacheTimestamp(ctx, Date.now());
    const revalidateAt =
      typeof effectiveRevalidate === "number" && effectiveRevalidate > 0
        ? now + effectiveRevalidate * 1000
        : null;
    const expireAt =
      typeof effectiveExpire === "number" && effectiveExpire > 0
        ? now + effectiveExpire * 1000
        : null;
    // Absent fields stay absent rather than becoming explicit `undefined`, so a
    // round trip through a serializing cache adapter cannot turn "no claim"
    // into a key that later reads as present.
    const cacheControl: CacheControlMetadata | undefined =
      typeof effectiveRevalidate === "number" || effectiveRevalidate === false
        ? {
            revalidate: effectiveRevalidate,
            ...(effectiveExpire === undefined ? {} : { expire: effectiveExpire }),
            ...(effectiveStale === undefined ? {} : { stale: effectiveStale }),
          }
        : undefined;

    return {
      value: data,
      tags,
      lastModified: now,
      revalidateAt,
      expireAt,
      cacheControl,
    };
  }

  async set(
    key: string,
    data: IncrementalCacheValue | null,
    ctx?: Record<string, unknown>,
  ): Promise<void> {
    // Next.js rewrites the one page file every domain reads; drop the copies
    // of the build artifact memory holds under its other keys too.
    for (const alias of getPrerenderedPagesReader()?.supersede(key) ?? []) {
      if (alias !== key && this.store.get(alias)?.prerendered) this.deleteEntry(alias);
    }
    this.storeEntry(key, this.createEntry(data, ctx));
  }

  private storeEntry(key: string, entry: MemoryEntry | undefined): void {
    if (!entry || this.maxMemoryCacheSize === 0) return;

    const entrySize = this.estimateEntrySize(key, entry);
    if (entrySize > this.maxMemoryCacheSize) {
      this.deleteEntry(key);
      return;
    }

    this.deleteEntry(key);
    this.store.set(key, entry);
    this.currentMemoryCacheSize += entrySize;
    this.evictLeastRecentlyUsed();
  }

  async revalidateTag(tags: string | string[], durations?: { expire?: number }): Promise<void> {
    const tagList = Array.isArray(tags) ? tags : [tags];
    const now = Date.now();
    // Invalidation is lazy, so a marker is the only thing keeping older
    // entries from being served. Like Next.js's tags manifest, markers are
    // never evicted: dropping one would revive every older entry it covers.
    this.revalidationCount += 1;
    for (const tag of tagList) {
      this.tagRevalidationOrder.set(tag, this.revalidationCount);
      const existing = this.tagsManifest.get(tag) ?? {};
      if (durations) {
        // A cacheLife profile serves older entries stale while they
        // revalidate, until its expire time passes.
        this.tagsManifest.set(tag, {
          ...existing,
          stale: now,
          ...(durations.expire === undefined ? {} : { expired: now + durations.expire * 1000 }),
        });
      } else {
        this.tagsManifest.set(tag, { ...existing, expired: now });
      }
    }
  }

  private isTagExpired(tag: string, lastModified: number, now: number): boolean {
    const expired = this.tagsManifest.get(tag)?.expired;
    return expired !== undefined && expired <= now && expired >= lastModified;
  }

  private isTagStale(tag: string, lastModified: number): boolean {
    const stale = this.tagsManifest.get(tag)?.stale;
    return stale !== undefined && stale > lastModified;
  }

  resetRequestCache(): void {}
}

const HANDLER_KEY = Symbol.for("vinext.cacheHandler");
const CONFIGURED_HANDLER_KEY = Symbol.for("vinext.configuredCacheHandler");
const EXPLICIT_HANDLER_KEY = Symbol.for("vinext.explicitCacheHandler");
const LAZY_HANDLER_KEY = Symbol.for("vinext.lazyCacheHandler");
const globalHandlers = globalThis as unknown as Record<PropertyKey, CacheHandler>;
// `cacheMaxMemorySize`, as the entries configured it at load.
const DEFAULT_KIND_MAX_SIZE_KEY = Symbol.for("vinext.useCacheDefaultHandlerMaxSize");
const globalSizes = globalThis as unknown as Record<PropertyKey, number | undefined>;

/**
 * The memory handler used when no data cache adapter is registered, sized from
 * `cacheMaxMemorySize` even in a stage that never calls
 * `configureMemoryCacheHandler` (the request-only stages).
 */
function createFallbackMemoryHandler(): MemoryCacheHandler {
  return markFrameworkMemoryHandler(new MemoryCacheHandler(globalSizes[DEFAULT_KIND_MAX_SIZE_KEY]));
}

/**
 * Marks a memory handler vinext made itself (the fallback, the one
 * `configureMemoryCacheHandler` installs, or plain "use cache"'s own store),
 * as Next.js tells its built-in
 * handlers apart by identity. Plain "use cache" shares only these; a memory
 * handler an app registers or sets is a data cache adapter like any other. A
 * `Symbol.for` brand, so duplicated stage modules recognise each other's.
 */
const FRAMEWORK_MEMORY_HANDLER = Symbol.for("vinext.frameworkMemoryCacheHandler");

function markFrameworkMemoryHandler(handler: MemoryCacheHandler): MemoryCacheHandler {
  Object.defineProperty(handler, FRAMEWORK_MEMORY_HANDLER, { value: true });
  return handler;
}

function isFrameworkMemoryHandler(handler: CacheHandler): boolean {
  return (
    (handler as Partial<Record<typeof FRAMEWORK_MEMORY_HANDLER, unknown>>)[
      FRAMEWORK_MEMORY_HANDLER
    ] === true
  );
}

function isNoOpHandler(handler: CacheHandler): boolean {
  return (handler as Partial<Record<typeof NO_OP_HANDLER, unknown>>)[NO_OP_HANDLER] === true;
}

class LazyDataCacheHandler implements CacheHandler {
  private resolved: Promise<CacheHandler> | undefined;
  private loadedHandler: CacheHandler | undefined;

  constructor(private readonly load: () => Promise<void>) {}

  /** See `builtInUseCacheHandler`. */
  [LOADED_HANDLER](): CacheHandler | undefined {
    return this.loadedHandler;
  }

  private resolve(): Promise<CacheHandler> {
    return (this.resolved ??= shareIsolatePromise(
      this.load().then(() => {
        const registered = globalHandlers[HANDLER_KEY];
        if (registered && registered !== this) {
          this.loadedHandler = registered;
          return registered;
        }

        const fallback = createFallbackMemoryHandler();
        globalHandlers[HANDLER_KEY] = fallback;
        globalHandlers[CONFIGURED_HANDLER_KEY] = fallback;
        delete globalHandlers[LAZY_HANDLER_KEY];
        this.loadedHandler = fallback;
        return fallback;
      }),
    ));
  }

  async get(key: string, ctx?: Record<string, unknown>): Promise<CacheHandlerValue | null> {
    return (await this.resolve()).get(key, ctx);
  }

  async set(
    key: string,
    data: IncrementalCacheValue | null,
    ctx?: Record<string, unknown>,
  ): Promise<void> {
    // Once loaded, forward at once: a built-in handler then holds the entry
    // when `set()` returns, as `holdsCacheEntry` expects of a call that
    // captured this proxy before it fell back to memory.
    const loaded = this.loadedHandler;
    await (loaded ?? (await this.resolve())).set(key, data, ctx);
  }

  async revalidateTag(tags: string | string[], durations?: { expire?: number }): Promise<void> {
    await (await this.resolve()).revalidateTag(tags, durations);
  }

  resetRequestCache(): void {
    this.loadedHandler?.resetRequestCache?.();
  }
}

function getActiveHandler(): CacheHandler {
  return (globalHandlers[HANDLER_KEY] ??= createFallbackMemoryHandler());
}

// Plain "use cache" (Next's `cacheHandlers.default`) keeps its entries in this
// isolate's memory, sized by `cacheMaxMemorySize`, whatever data cache adapter is
// configured. Stored on globalThis so duplicated stage modules share it. It is
// the shared memory data handler once plain "use cache" has used that one.
const DEFAULT_KIND_HANDLER_KEY = Symbol.for("vinext.useCacheDefaultHandler");

/**
 * Whether a handler already keeps its entries in this isolate (or keeps none),
 * so plain "use cache" can share it instead of a memory handler of its own.
 */
function isolateLocalStorage(handler: CacheHandler): IsolateLocalStorage | undefined {
  const storage = (handler as Partial<Record<typeof ISOLATE_LOCAL_HANDLER, unknown>>)[
    ISOLATE_LOCAL_HANDLER
  ];
  return storage === "memory" || storage === "none" ? storage : undefined;
}

/**
 * The default kind's own memory store, used when the data handler isn't
 * isolate-local. Like Next.js's default "use cache" handler
 * (server/lib/cache-handlers/default.ts), plain "use cache" reads miss past
 * revalidate in it (`missPastRevalidate`, passed by cache-runtime). Sized zero,
 * it is a no-op handler that keeps no entries and no tag markers, as Next's
 * `createDefaultCacheHandler(0)` is.
 */
function getDefaultKindMemoryHandler(): CacheHandler {
  const maxSize = globalSizes[DEFAULT_KIND_MAX_SIZE_KEY];
  return (globalHandlers[DEFAULT_KIND_HANDLER_KEY] ??=
    maxSize === 0
      ? createFrameworkNoOpCacheHandler()
      : markFrameworkMemoryHandler(new MemoryCacheHandler(maxSize)));
}

/**
 * The handler for a `"use cache"` kind, as Next.js's `getCacheHandler(kind)`
 * (server/use-cache/handlers.ts) picks it:
 *
 * - plain `"use cache"` (kind `""`) and `"use cache: default"` are in-memory
 *   per isolate. They share the data handler when it is vinext's own memory
 *   handler, are off while prerendering's no-op handler is installed, and
 *   otherwise (an adapter, a memory handler an app registered or set included)
 *   use a memory handler of their own. Once they have a memory
 *   store, it stays theirs when another handler, an in-memory one included,
 *   becomes the data handler; only the no-op handler turns them off.
 * - `"use cache: remote"` and other named kinds use the configured data cache
 *   adapter, which without one is the same memory handler, as Next's `remote`
 *   falls back to `default`. There they miss past revalidate as plain "use
 *   cache" does (`builtInMissPastRevalidate`, passed by cache-runtime).
 */
export function getUseCacheHandler(kind: string): CacheHandler {
  const dataHandler = getActiveHandler();
  const isDefaultKind = kind === "" || kind === "default";
  if (!isDefaultKind) return dataHandler;
  const storage = isolateLocalStorage(dataHandler);
  // The no-op handler (prerendering) turns the default kind off, and vinext's own
  // memory handler sized zero keeps nothing, like Next's
  // `createDefaultCacheHandler(0)`. A zero-sized memory handler an app registers
  // or sets is an adapter: plain "use cache" gets a store of its own below.
  if (isNoOpHandler(dataHandler) || (storage === "none" && isFrameworkMemoryHandler(dataHandler))) {
    return dataHandler;
  }
  // A data handler registered later, an in-memory one included, doesn't take the
  // store plain "use cache" already has (instrumentation and middleware can run
  // first, or a lazy adapter can fall back to memory): its entries and tag
  // markers stay.
  const defaultKind = globalHandlers[DEFAULT_KIND_HANDLER_KEY];
  if (defaultKind) return defaultKind;
  // Vinext's own memory data handler becomes the default kind's store. Any other
  // handler, a memory one an app registered or set included, is an adapter: the
  // default kind gets a memory store of its own.
  if (storage === "memory" && isFrameworkMemoryHandler(dataHandler)) {
    globalHandlers[DEFAULT_KIND_HANDLER_KEY] = dataHandler;
    return dataHandler;
  }
  return getDefaultKindMemoryHandler();
}

/**
 * Every distinct handler `"use cache"` entries may be stored in, for tag
 * invalidation, as Next.js's `getCacheHandlers()` revalidates each of them.
 */
export function getUseCacheHandlers(): CacheHandler[] {
  const handlers = [getActiveHandler()];
  const defaultKind = globalHandlers[DEFAULT_KIND_HANDLER_KEY];
  if (defaultKind && defaultKind !== handlers[0]) handlers.push(defaultKind);
  // Development's "use cache: private" store, as Next.js's `getCacheHandlers()`
  // includes its private handler.
  const devPrivate = peekDevPrivateCacheHandler();
  if (devPrivate) handlers.push(devPrivate);
  return handlers;
}

/**
 * Size plain `"use cache"`'s memory store from `cacheMaxMemorySize`, leaving the
 * data cache handler alone. Every generated server entry runs it, through
 * `virtual:vinext-use-cache-memory-size`, before its user modules evaluate, the
 * request-only stages (middleware, instrumentation) too. Returns whether the
 * size changed.
 */
export function configureUseCacheMemorySize(options?: MemoryCacheHandlerOptions): boolean {
  const maxSize = resolveMemoryCacheMaxSize(options);
  // Keep the default kind's entries unless the size changes.
  if (globalSizes[DEFAULT_KIND_MAX_SIZE_KEY] === maxSize) return false;
  globalSizes[DEFAULT_KIND_MAX_SIZE_KEY] = maxSize;
  delete globalHandlers[DEFAULT_KIND_HANDLER_KEY];
  return true;
}

export function configureMemoryCacheHandler(options?: MemoryCacheHandlerOptions): void {
  const resized = configureUseCacheMemorySize(options);
  const current = globalHandlers[HANDLER_KEY];
  // Only vinext's own memory handler is replaced. A handler an app registered or
  // set, a memory one included, is its data cache adapter: instrumentation and
  // page modules evaluate before the entry's body calls this.
  if (current && !isFrameworkMemoryHandler(current)) return;
  // The entry's prelude sized memory before any user module evaluated, so a
  // fallback a top-level "use cache" call made since is already at this size:
  // keep it, with its entries and tag markers.
  if (current && !resized) return;
  globalHandlers[HANDLER_KEY] = markFrameworkMemoryHandler(new MemoryCacheHandler(options));
}

export function setDataCacheHandler(handler: CacheHandler): void {
  globalHandlers[HANDLER_KEY] = handler;
  globalHandlers[EXPLICIT_HANDLER_KEY] = handler;
  delete globalHandlers[LAZY_HANDLER_KEY];
}

/**
 * Lazily keep the first declaratively configured handler shared across
 * duplicated stage modules. Imperative setters remain able to replace it.
 */
export function registerDataCacheHandler(factory: () => CacheHandler): void {
  if (
    globalHandlers[EXPLICIT_HANDLER_KEY] !== undefined ||
    globalHandlers[CONFIGURED_HANDLER_KEY] !== undefined
  ) {
    return;
  }
  const handler = factory();
  if (
    globalHandlers[EXPLICIT_HANDLER_KEY] !== undefined ||
    globalHandlers[CONFIGURED_HANDLER_KEY] !== undefined
  ) {
    return;
  }
  globalHandlers[HANDLER_KEY] = handler;
  globalHandlers[CONFIGURED_HANDLER_KEY] = handler;
  delete globalHandlers[LAZY_HANDLER_KEY];
}

/** Register a lightweight proxy that imports the configured handler on first use. */
export function registerLazyDataCacheHandler(load: () => Promise<void>): void {
  if (
    globalHandlers[EXPLICIT_HANDLER_KEY] !== undefined ||
    globalHandlers[CONFIGURED_HANDLER_KEY] !== undefined ||
    globalHandlers[LAZY_HANDLER_KEY] !== undefined
  ) {
    return;
  }
  const handler = new LazyDataCacheHandler(load);
  globalHandlers[HANDLER_KEY] = handler;
  globalHandlers[LAZY_HANDLER_KEY] = handler;
}

export function getDataCacheHandler(): CacheHandler {
  return getActiveHandler();
}

export function setCacheHandler(handler: CacheHandler): void {
  setDataCacheHandler(handler);
}

export function getCacheHandler(): CacheHandler {
  return getDataCacheHandler();
}
