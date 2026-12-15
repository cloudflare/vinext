import type { RenderObservation } from "../server/cache-proof.js";
import { shareIsolatePromise } from "../server/isolate-shared-promise.js";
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
 * Set on a `MemoryCacheHandler` that is plain `"use cache"`'s store alone: an
 * entry past its time-based revalidate (or expire) is a miss instead of a stale
 * hit, while a tag-stale entry is still served stale. `Symbol.for`, so another
 * copy of the module can set it on a store it pins.
 */
const MISS_ON_TIME_REVALIDATE = Symbol.for("vinext.missOnTimeRevalidate");

export class NoOpCacheHandler implements CacheHandler {
  readonly [ISOLATE_LOCAL_HANDLER]: IsolateLocalStorage = "none";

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

type MemoryEntry = {
  value: IncrementalCacheValue | null;
  tags: string[];
  lastModified: number;
  revalidateAt: number | null;
  expireAt: number | null;
  cacheControl?: CacheControlMetadata;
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

export class MemoryCacheHandler implements CacheHandler {
  readonly [ISOLATE_LOCAL_HANDLER]: IsolateLocalStorage;
  private store = new Map<string, MemoryEntry>();
  private tagsManifest = new Map<string, TagManifestEntry>();
  private readonly maxMemoryCacheSize: number;
  private currentMemoryCacheSize = 0;
  [MISS_ON_TIME_REVALIDATE] = false;

  constructor(options?: number | MemoryCacheHandlerOptions) {
    this.maxMemoryCacheSize = resolveMemoryCacheMaxSize(options);
    // At size zero nothing is stored, so it is a no-op store, as Next.js's
    // `createDefaultCacheHandler(0)` is.
    this[ISOLATE_LOCAL_HANDLER] = this.maxMemoryCacheSize === 0 ? "none" : "memory";
  }

  // Like Next.js's memory caches, the key counts too: "use cache" keys carry the
  // serialized arguments.
  private estimateEntrySize(key: string, entry: MemoryEntry): number {
    return (
      key.length +
      estimateIncrementalCacheValueSize(entry.value) +
      entry.tags.reduce((sum, tag) => sum + tag.length, 0) +
      64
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
    const entry = this.store.get(key);
    if (!entry) return null;

    const now = Date.now();
    let hasStaleTag = false;
    for (const tag of entry.tags) {
      if (this.isTagExpired(tag, entry.lastModified, now)) {
        this.deleteEntry(key);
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
      (entry.expireAt !== null && now > entry.expireAt) ||
      // Stored by the shared handler before it became the default kind's alone,
      // which no longer stores `expire: 0` entries (see `set`).
      entry.cacheControl?.expire === 0;
    if (this[MISS_ON_TIME_REVALIDATE] && isPastRevalidate) {
      // Not worth serving stale and warming in a store likely to evict it.
      this.deleteEntry(key);
      return null;
    }

    this.touchEntry(key, entry);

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

  async set(
    key: string,
    data: IncrementalCacheValue | null,
    ctx?: Record<string, unknown>,
  ): Promise<void> {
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
    if (effectiveRevalidate === 0) return;
    // Like Next.js's default "use cache" handler in production, an `expire: 0`
    // entry is regenerated on every read, so it isn't stored.
    if (this[MISS_ON_TIME_REVALIDATE] && effectiveExpire === 0) return;

    const now = readCacheTimestamp(ctx, Date.now());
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

    if (this.maxMemoryCacheSize === 0) return;

    const entry = {
      value: data,
      tags,
      lastModified: now,
      revalidateAt,
      expireAt,
      cacheControl,
    };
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
    for (const tag of tagList) {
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
  return new MemoryCacheHandler(globalSizes[DEFAULT_KIND_MAX_SIZE_KEY]);
}

// The handler a lazy proxy delegates to once loaded, read through a shared symbol
// so another copy of the module sees it too.
const RESOLVED_HANDLER = Symbol.for("vinext.resolvedCacheHandler");
// The memory handler a lazy proxy fell back to when its adapter registered none.
const LAZY_FALLBACK_HANDLER_KEY = Symbol.for("vinext.lazyFallbackCacheHandler");

class LazyDataCacheHandler implements CacheHandler {
  private resolved: Promise<CacheHandler> | undefined;
  private loadedHandler: CacheHandler | undefined;

  constructor(private readonly load: () => Promise<void>) {}

  get [RESOLVED_HANDLER](): CacheHandler | undefined {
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
        globalHandlers[LAZY_FALLBACK_HANDLER_KEY] = fallback;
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
    await (await this.resolve()).set(key, data, ctx);
  }

  async revalidateTag(tags: string | string[], durations?: { expire?: number }): Promise<void> {
    await (await this.resolve()).revalidateTag(tags, durations);
  }

  resetRequestCache(): void {
    this.loadedHandler?.resetRequestCache?.();
  }
}

// The fallback `getActiveHandler` created because nothing was registered, and
// the size it was made at. A module an entry imports can run "use cache" before
// the entry's body configures `cacheMaxMemorySize`; a different size then
// replaces this fallback.
const IMPLICIT_FALLBACK_HANDLER_KEY = Symbol.for("vinext.implicitFallbackCacheHandler");
const IMPLICIT_FALLBACK_MAX_SIZE_KEY = Symbol.for("vinext.implicitFallbackCacheHandlerMaxSize");

function getActiveHandler(): CacheHandler {
  const active = globalHandlers[HANDLER_KEY];
  if (active) return active;
  const fallback = createFallbackMemoryHandler();
  globalHandlers[HANDLER_KEY] = fallback;
  globalHandlers[IMPLICIT_FALLBACK_HANDLER_KEY] = fallback;
  globalSizes[IMPLICIT_FALLBACK_MAX_SIZE_KEY] = resolveMemoryCacheMaxSize(
    globalSizes[DEFAULT_KIND_MAX_SIZE_KEY],
  );
  return fallback;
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

// In-flight "use cache" generations per memory handler and key, like the `pendingSets`
// of Next.js's default handler: a miss on a key being generated waits for that
// write and reads again, instead of running the function a second time.
const PENDING_GENERATIONS_KEY = Symbol.for("vinext.useCacheDefaultPendingGenerations");
const globalPending = globalThis as unknown as Record<
  PropertyKey,
  WeakMap<CacheHandler, Map<string, Promise<void>>> | undefined
>;

function getPendingGenerations(
  handler: CacheHandler,
  create: boolean,
): Map<string, Promise<void>> | undefined {
  // Only in an isolate-local memory store, whichever kind reaches it (without an
  // adapter, "use cache: remote" too, as Next's `remote` falls back to its
  // default handler): there a waiting miss reads the pending entry. A no-op
  // store would only serialize the misses, and an adapter is shared by other
  // isolates this map can't see. A lazy adapter that failed to load delegates to
  // a memory fallback, which callers still reach through the proxy.
  const store =
    (handler as Partial<Record<typeof RESOLVED_HANDLER, CacheHandler | undefined>>)[
      RESOLVED_HANDLER
    ] ?? handler;
  if (isolateLocalStorage(store) !== "memory") return undefined;
  const byHandler = (globalPending[PENDING_GENERATIONS_KEY] ??= new WeakMap());
  let pending = byHandler.get(store);
  if (!pending && create) byHandler.set(store, (pending = new Map()));
  return pending;
}

/**
 * The write of a `"use cache"` entry another call is generating for this key,
 * in an isolate-local memory store, to wait for before reading it.
 */
export function getPendingUseCacheGeneration(
  handler: CacheHandler,
  key: string,
): Promise<void> | undefined {
  return getPendingGenerations(handler, false)?.get(key);
}

/**
 * Claim the generation of a `"use cache"` entry for this key until `settled`
 * settles, so concurrent misses wait for its write. Returns the pending write
 * of the call that already holds the claim, for a losing miss to wait for and
 * read again, or `undefined` when the caller may generate: it holds the claim,
 * or the handler isn't an isolate-local memory store.
 */
export function claimPendingUseCacheGeneration(
  handler: CacheHandler,
  key: string,
  settled: Promise<unknown>,
): Promise<void> | undefined {
  const pending = getPendingGenerations(handler, true);
  if (!pending) return undefined;
  const holder = pending.get(key);
  if (holder) return holder;
  // Other requests await it: on workerd, keep the generation running if its own
  // request is canceled, and resume each waiter in its own request.
  const done = shareIsolatePromise(
    settled.then(
      () => undefined,
      () => undefined,
    ),
  );
  pending.set(key, done);
  void done.then(() => {
    if (pending.get(key) === done) pending.delete(key);
  });
  return undefined;
}

/**
 * The default kind's own memory store, like Next.js's default "use cache"
 * handler (server/lib/cache-handlers/default.ts): an entry past its revalidate
 * time is a miss rather than served stale and regenerated in the background,
 * while an entry with a stale tag is still served stale.
 */
function getDefaultKindMemoryHandler(): CacheHandler {
  const handler = (globalHandlers[DEFAULT_KIND_HANDLER_KEY] ??= new MemoryCacheHandler(
    globalSizes[DEFAULT_KIND_MAX_SIZE_KEY],
  ));
  // A shared memory store pinned below is the default kind's alone once an
  // adapter has replaced it as the data handler.
  const flags = handler as Partial<Record<typeof MISS_ON_TIME_REVALIDATE, boolean>>;
  if (flags[MISS_ON_TIME_REVALIDATE] === false) flags[MISS_ON_TIME_REVALIDATE] = true;
  return handler;
}

/**
 * The handler for a `"use cache"` kind, as Next.js's `getCacheHandler(kind)`
 * (server/use-cache/handlers.ts) picks it:
 *
 * - plain `"use cache"` (kind `""`) and `"use cache: default"` are in-memory
 *   per isolate. They share the data handler when that is itself isolate-local
 *   (the default memory handler, or the no-op handler prerendering installs),
 *   and otherwise use a memory handler of their own. A shared memory handler
 *   they used stays theirs when an adapter replaces it as the data handler.
 * - `"use cache: remote"` and other named kinds use the configured data cache
 *   adapter, which without one is the same memory handler, as Next's `remote`
 *   falls back to `default`.
 */
export function getUseCacheHandler(kind: string): CacheHandler {
  const dataHandler = getActiveHandler();
  const isDefaultKind = kind === "" || kind === "default";
  if (!isDefaultKind) return dataHandler;
  // Plain "use cache" ran on its own memory handler while the lazy proxy was
  // unresolved; keep its entries there after the proxy falls back to memory.
  const defaultKind = globalHandlers[DEFAULT_KIND_HANDLER_KEY];
  if (defaultKind && dataHandler === globalHandlers[LAZY_FALLBACK_HANDLER_KEY]) return defaultKind;
  const storage = isolateLocalStorage(dataHandler);
  if (storage === undefined) return getDefaultKindMemoryHandler();
  // Pin a shared memory store as the default kind's, so an adapter registered
  // later (instrumentation and middleware can run first) doesn't take its
  // entries or tag markers.
  if (storage === "memory" && defaultKind !== dataHandler) {
    globalHandlers[DEFAULT_KIND_HANDLER_KEY] = dataHandler;
  }
  return dataHandler;
}

/**
 * Every distinct handler `"use cache"` entries may be stored in, for tag
 * invalidation, as Next.js's `getCacheHandlers()` revalidates each of them.
 */
export function getUseCacheHandlers(): CacheHandler[] {
  const handlers = [getActiveHandler()];
  const defaultKind = globalHandlers[DEFAULT_KIND_HANDLER_KEY];
  if (defaultKind && defaultKind !== handlers[0]) handlers.push(defaultKind);
  return handlers;
}

/**
 * Size plain `"use cache"`'s memory store from `cacheMaxMemorySize`, leaving the
 * data cache handler alone. Every entry that can run a `"use cache"` function
 * calls it at load, the request-only stages (middleware, instrumentation) too.
 */
export function configureUseCacheMemorySize(options?: MemoryCacheHandlerOptions): void {
  const maxSize = resolveMemoryCacheMaxSize(options);
  // Keep the default kind's entries unless the size changes.
  if (globalSizes[DEFAULT_KIND_MAX_SIZE_KEY] !== maxSize) {
    globalSizes[DEFAULT_KIND_MAX_SIZE_KEY] = maxSize;
    delete globalHandlers[DEFAULT_KIND_HANDLER_KEY];
  }
  // A fallback made before this ran, at another size, is made again at this one
  // on next use. A registered handler is kept.
  const implicit = globalHandlers[IMPLICIT_FALLBACK_HANDLER_KEY];
  if (
    implicit &&
    globalHandlers[HANDLER_KEY] === implicit &&
    globalSizes[IMPLICIT_FALLBACK_MAX_SIZE_KEY] !== maxSize
  ) {
    delete globalHandlers[HANDLER_KEY];
    delete globalHandlers[IMPLICIT_FALLBACK_HANDLER_KEY];
    if (globalHandlers[DEFAULT_KIND_HANDLER_KEY] === implicit) {
      delete globalHandlers[DEFAULT_KIND_HANDLER_KEY];
    }
  }
}

export function configureMemoryCacheHandler(options?: MemoryCacheHandlerOptions): void {
  configureUseCacheMemorySize(options);
  const current = globalHandlers[HANDLER_KEY];
  if (current && !(current instanceof MemoryCacheHandler)) return;
  globalHandlers[HANDLER_KEY] = new MemoryCacheHandler(options);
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
