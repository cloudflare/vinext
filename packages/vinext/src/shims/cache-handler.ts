import type { RenderObservation } from "../server/cache-proof.js";
import {
  FLIGHT_HEADERS,
  NEXT_HTML_REQUEST_ID_HEADER,
  NEXT_REQUEST_ID_HEADER,
} from "../server/headers.js";
import { shareIsolatePromise } from "../server/isolate-shared-promise.js";
import { isAppPprDynamicFallbackShellHtml } from "../server/app-ppr-shell-marker.js";
import { getRequestContext, isInsideUnifiedScope } from "./unified-request-context.js";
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

/**
 * A page's per-segment prefetch responses (Next.js's `segmentData`), keyed by
 * the `Next-Router-Segment-Prefetch` value that asks for each: `/_tree`,
 * `/_index` (the root), `/_head`, `/_full`, or a segment request key such as
 * `/$d$teamSlug/$d$project/__PAGE__` (server/app-segment-request-key.ts).
 * Each value is the Flight bytes of that response. A plain record, not a Map,
 * so every serializing adapter carries it like `rscData`.
 */
export type AppPageSegmentData = Readonly<Record<string, ArrayBuffer>>;

export type CachedAppPageValue = {
  kind: "APP_PAGE";
  html: string;
  rscData: ArrayBuffer | undefined;
  headers: Record<string, string | string[]> | undefined;
  postponed: string | undefined;
  /**
   * The page's segment responses, collected from this entry's own `rscData`
   * in the same write (server/app-segment-data.ts), so they are never older
   * or newer than it. Two entries carry it: a Cache Components static shell
   * (`appIsrStaticShellRscKey`) and, without Cache Components, a static or
   * ISR page's RSC entry (`appIsrRscKey`), as Next.js collects segments on
   * its legacy prerender too. A fully dynamic page has no entry.
   */
  segmentData?: AppPageSegmentData;
  /**
   * Set, in place of `segmentData`, by a read of an adapter that stores each
   * segment response apart from the entry (`getSegment`), so reading the
   * entry doesn't download them: each is read on its own with the key the
   * entry was read under. Never stored: a write of a read entry drops it
   * (`withoutSegmentDataStoredApart`, and KV's `serializeForJSON`).
   */
  segmentDataStoredApart?: true;
  /**
   * Set on a build-time prerender: by a read-only adapter whose entries are
   * prerenders, and by the startup seed from the build's prerendered output. A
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
  /**
   * Read one segment response of the APP_PAGE entry stored under `key`, for
   * a handler that stores them apart: its `get()` then returns the entry with
   * `segmentDataStoredApart` instead of `segmentData`. `segmentKey` is the
   * `Next-Router-Segment-Prefetch` value. Resolves to the response's bytes,
   * or null when the entry has no such segment (or no entry exists); throws
   * when the read itself fails. A handler that keeps them in the entry
   * leaves this out, and readers use `get().segmentData`.
   */
  getSegment?(key: string, segmentKey: string): Promise<ArrayBuffer | null>;
};

export class NoOpCacheHandler implements CacheHandler {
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
  /** Every read reports the entry stale, so it is served and regenerated. */
  alwaysStale: boolean;
  cacheControl?: CacheControlMetadata;
};

const DEFAULT_MEMORY_CACHE_MAX_SIZE = 50 * 1024 * 1024;

/**
 * Whether this runs in the dev server, vinext's equivalent of Next.js's
 * `process.env.__NEXT_DEV_SERVER`. Builds replace `process.env.NODE_ENV`
 * statically, so production code never takes a dev branch.
 */
function isDevServer(): boolean {
  return typeof process !== "undefined" && process.env.NODE_ENV === "development";
}

/**
 * Next.js's `MIN_PRERENDERABLE_EXPIRE` (server/use-cache/constants.ts): the
 * shortest `expire` that isn't dynamic, and the minimum time the dev server
 * retains an entry.
 */
const DEV_MIN_RETENTION_SECONDS = 300;

/**
 * Like Next.js's `DEV_MEMORY_CACHE_SIZE` (server/use-cache/handlers.ts): the
 * dev-only built-in handlers use the framework default size, so
 * `cacheMaxMemorySize: 0` does not disable caching in development.
 */
const DEV_MEMORY_CACHE_SIZE = DEFAULT_MEMORY_CACHE_MAX_SIZE;

type MemoryCacheHandlerOptions = Pick<CacheHandlerContext, "maxMemoryCacheSize"> & {
  cacheMaxMemorySize?: number;
  /**
   * Dev server retention, like Next.js's default `"use cache"` handler under
   * `next dev` (server/lib/cache-handlers/default.ts): an entry past its
   * `expire` is still served stale, and so regenerated in the background,
   * until `max(expire, 300s)` passes, and a zero-`revalidate` entry is kept.
   * Defaults to whether this is the dev server.
   */
  dev?: boolean;
  /**
   * Report every entry stale, so each read serves it and regenerates it in
   * the background. The dev replacement for a `cacheMaxMemorySize: 0` handler
   * uses this; see {@link getUseCacheHandler}.
   */
  revalidateOnEveryRead?: boolean;
  /**
   * A cache life stored for every entry instead of the one it was written
   * with. The dev private handler forces Next.js's dynamic life.
   */
  forcedCacheLife?: { revalidate: 0; expire: number };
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

/**
 * The value a store keeps for a write: `segmentDataStoredApart` describes
 * where a read found an entry's segments, so a store that holds the value
 * itself drops it, or every segment read of the stored entry would go to a
 * `getSegment` that store doesn't have. Its segments are then split from the
 * payload, as for any entry without `segmentData`.
 */
export function withoutSegmentDataStoredApart<T extends IncrementalCacheValue | null>(value: T): T {
  if (value?.kind !== "APP_PAGE" || value.segmentDataStoredApart === undefined) return value;
  const { segmentDataStoredApart: _storedApart, ...page } = value;
  return page as T;
}

export class MemoryCacheHandler implements CacheHandler {
  private store = new Map<string, MemoryEntry>();
  private tagsManifest = new Map<string, TagManifestEntry>();
  private readonly maxMemoryCacheSize: number;
  private readonly dev: boolean;
  private readonly revalidateOnEveryRead: boolean;
  private readonly forcedCacheLife: MemoryCacheHandlerOptions["forcedCacheLife"];
  private currentMemoryCacheSize = 0;

  constructor(options?: number | MemoryCacheHandlerOptions) {
    this.maxMemoryCacheSize = resolveMemoryCacheMaxSize(options);
    const settings = typeof options === "number" ? undefined : options;
    this.dev = settings?.dev ?? isDevServer();
    this.revalidateOnEveryRead = settings?.revalidateOnEveryRead ?? false;
    this.forcedCacheLife = settings?.forcedCacheLife;
  }

  /** Whether `cacheMaxMemorySize: 0` turned this handler into a no-op. */
  isDisabled(): boolean {
    return this.maxMemoryCacheSize === 0;
  }

  /**
   * Drop one entry. The cache handler interface has no per-key delete; the
   * dev tiered handler uses this on its own front handler to evict an entry
   * the backing handler no longer has.
   */
  evict(key: string): void {
    this.deleteEntry(key);
  }

  private estimateEntrySize(entry: MemoryEntry): number {
    return (
      estimateIncrementalCacheValueSize(entry.value) +
      entry.tags.reduce((sum, tag) => sum + tag.length, 0) +
      64
    );
  }

  private deleteEntry(key: string): void {
    const existing = this.store.get(key);
    if (!existing) return;
    this.currentMemoryCacheSize -= this.estimateEntrySize(existing);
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

  /** Whether `key` holds a page, not a shell, that a read would not find expired. */
  private holdsLivePage(key: string): boolean {
    const entry = this.store.get(key);
    const value = entry?.value;
    if (!entry || value?.kind !== "APP_PAGE" || isAppPprDynamicFallbackShellHtml(value.html)) {
      return false;
    }
    const now = Date.now();
    if (entry.tags.some((tag) => this.isTagExpired(tag, entry.lastModified, now))) return false;
    const retainUntil =
      entry.expireAt === null
        ? null
        : this.dev
          ? Math.max(entry.expireAt, entry.lastModified + DEV_MIN_RETENTION_SECONDS * 1000)
          : entry.expireAt;
    return retainUntil === null || now <= retainUntil;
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

    // Like Next.js's IncrementalCache (`combinedTags = [...ctx.tags,
    // ...ctx.softTags]` in incremental-cache/index.ts), a fetch read's own
    // tags count whatever the entry carries: another fetch of the same URL
    // may have stored it under different tags, and revalidating this fetch's
    // tag must still miss it.
    const fetchTags = ctx?.kind === "FETCH" ? readStringArrayField(ctx, "tags") : [];
    for (const tag of [...readStringArrayField(ctx, "softTags"), ...fetchTags]) {
      if (this.isTagExpired(tag, entry.lastModified, now)) return null;
      hasStaleTag ||= this.isTagStale(tag, entry.lastModified);
    }

    this.touchEntry(key, entry);

    // In dev, an entry is retained for at least `MIN_PRERENDERABLE_EXPIRE`, so
    // a short-`expire` entry still lingers long enough that a reload hits it.
    // It affects retention only: the entry keeps its real `expire`, and past
    // it is served stale. Like Next.js's default handler, which switches from
    // `revalidate` to `max(expire, MIN_PRERENDERABLE_EXPIRE)` under the dev
    // server (server/lib/cache-handlers/default.ts). Tag invalidation above
    // still drops it immediately.
    const retainUntil =
      entry.expireAt === null
        ? null
        : this.dev
          ? Math.max(entry.expireAt, entry.lastModified + DEV_MIN_RETENTION_SECONDS * 1000)
          : entry.expireAt;
    if (retainUntil !== null && now > retainUntil) {
      return {
        lastModified: entry.lastModified,
        value: entry.value,
        cacheState: "expired",
        cacheControl: entry.cacheControl,
      };
    }

    const requestedRevalidate = readPositiveNumberField(ctx, "revalidate");
    const requestedRevalidateAt =
      requestedRevalidate === undefined ? null : entry.lastModified + requestedRevalidate * 1000;
    const isStale =
      hasStaleTag ||
      entry.alwaysStale ||
      (entry.expireAt !== null && now > entry.expireAt) ||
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
    // A path's own shell shares its page's key and never replaces a page
    // stored there. Checked here, with no await before the write, so a page
    // another request stored after the shell's producer read the key is kept.
    if (ctx?.appPageShellPart !== undefined && this.holdsLivePage(key)) return;
    const tagSet = new Set<string>();
    if (data && "tags" in data && Array.isArray(data.tags)) {
      for (const tag of data.tags) tagSet.add(tag);
    }
    for (const tag of readStringArrayField(ctx, "tags")) {
      tagSet.add(tag);
    }
    const tags = [...tagSet];

    let effectiveRevalidate = readCacheControlRevalidateField(ctx);
    let effectiveExpire = readCacheControlNumberField(ctx, "expire");
    const effectiveStale = readCacheControlNumberField(ctx, "stale");
    if (data && "revalidate" in data && typeof data.revalidate === "number") {
      effectiveRevalidate = data.revalidate;
    } else if (data && "revalidate" in data && data.revalidate === false) {
      // Preserve a non-expiring value when no context policy was supplied,
      // but never let it override an explicit `ctx.revalidate: 0` no-store.
      effectiveRevalidate ??= false;
    }
    if (this.forcedCacheLife) {
      effectiveRevalidate = this.forcedCacheLife.revalidate;
      effectiveExpire = this.forcedCacheLife.expire;
    }
    // A zero `revalidate` is a no-store. The dev server keeps a `"use cache"`
    // entry with one, which carries its `expire`: its minimum retention serves
    // the previous value across reloads while it regenerates, as Next.js's
    // default handler keeps an `expire: 0` entry only under `next dev`.
    const keepsZeroRevalidate = this.dev && data?.kind === "FETCH" && effectiveExpire !== undefined;
    if (effectiveRevalidate === 0 && !keepsZeroRevalidate) return;

    const now = readCacheTimestamp(ctx, Date.now());
    const revalidateAt =
      typeof effectiveRevalidate === "number" && effectiveRevalidate > 0
        ? now + effectiveRevalidate * 1000
        : null;
    // A zero `expire` is past as soon as it is written. Only the dev server
    // stores such an entry, and retains it for its minimum retention.
    const expireAt =
      typeof effectiveExpire === "number" &&
      (effectiveExpire > 0 || (this.dev && effectiveExpire === 0))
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
      value: withoutSegmentDataStoredApart(data),
      tags,
      lastModified: now,
      revalidateAt,
      expireAt,
      alwaysStale: this.revalidateOnEveryRead || effectiveRevalidate === 0,
      cacheControl,
    };
    const entrySize = this.estimateEntrySize(entry);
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

class LazyDataCacheHandler implements CacheHandler {
  private resolved: Promise<CacheHandler> | undefined;
  private loadedHandler: CacheHandler | undefined;

  constructor(private readonly load: () => Promise<void>) {}

  private resolve(): Promise<CacheHandler> {
    return (this.resolved ??= shareIsolatePromise(
      this.load().then(() => {
        const registered = globalHandlers[HANDLER_KEY];
        if (registered && registered !== this) {
          this.loadedHandler = registered;
          return registered;
        }

        const fallback = new MemoryCacheHandler();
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
    await (await this.resolve()).set(key, data, ctx);
  }

  async revalidateTag(tags: string | string[], durations?: { expire?: number }): Promise<void> {
    await (await this.resolve()).revalidateTag(tags, durations);
  }

  async getSegment(key: string, segmentKey: string): Promise<ArrayBuffer | null> {
    const handler = await this.resolve();
    return handler.getSegment ? handler.getSegment(key, segmentKey) : null;
  }

  resetRequestCache(): void {
    this.loadedHandler?.resetRequestCache?.();
  }
}

function getActiveHandler(): CacheHandler {
  return globalHandlers[HANDLER_KEY] ?? (globalHandlers[HANDLER_KEY] = new MemoryCacheHandler());
}

export function configureMemoryCacheHandler(options?: MemoryCacheHandlerOptions): void {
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

// ---------------------------------------------------------------------------
// Dev-only built-in handlers for "use cache"
// ---------------------------------------------------------------------------
//
// Like Next.js (server/use-cache/handlers.ts), the dev server reads "use cache"
// entries through built-in in-memory handlers so warm reloads resolve from
// memory: a replacement for a `cacheMaxMemorySize: 0` handler, a front for a
// configured (possibly slow or remote) handler, and a private handler. They
// are never a configured handler and are kept out of the active handler slot,
// so production uses exactly what was configured. Tag invalidation reaches
// them through `revalidateTagOnDataCacheHandlers`.

const DEV_SIZE_ZERO_HANDLER_KEY = Symbol.for("vinext.devSizeZeroCacheHandler");
const DEV_PRIVATE_HANDLER_KEY = Symbol.for("vinext.devPrivateCacheHandler");
const DEV_TIERED_HANDLERS_KEY = Symbol.for("vinext.devTieredCacheHandlers");
const DEV_FRONT_HANDLERS_KEY = Symbol.for("vinext.devFrontCacheHandlers");

type DevHandlerGlobals = {
  [DEV_SIZE_ZERO_HANDLER_KEY]?: MemoryCacheHandler;
  [DEV_PRIVATE_HANDLER_KEY]?: MemoryCacheHandler;
  [DEV_TIERED_HANDLERS_KEY]?: WeakMap<CacheHandler, TieredCacheHandler>;
  [DEV_FRONT_HANDLERS_KEY]?: Set<MemoryCacheHandler>;
};
const devHandlers = globalThis as unknown as DevHandlerGlobals;

function isBackgroundSyncableValue(entry: CacheHandlerValue): boolean {
  // A backing entry with a cache state carries staleness the front can't
  // recompute (a stale tag only the backing knows, or its own clock), so it
  // isn't mirrored: the read serves it, and the "use cache" regeneration that
  // follows writes the fresh value through both tiers.
  return entry.cacheState === undefined && entry.value !== null;
}

function frontWriteContext(entry: CacheHandlerValue): Record<string, unknown> {
  const tags =
    entry.value && "tags" in entry.value && Array.isArray(entry.value.tags) ? entry.value.tags : [];
  return {
    tags,
    timestamp: entry.lastModified,
    ...(entry.cacheControl ? { cacheControl: entry.cacheControl } : {}),
  };
}

/**
 * Development-only. Puts a fast built-in in-memory front handler in front of
 * a configured backing handler, so a warm `"use cache"` read resolves from
 * memory while the front stays in sync with the backing. Like Next.js's
 * `createTieredCacheHandler` (server/use-cache/tiered-cache-handler.ts):
 *
 * - a front hit is served at once, and the backing is consulted in the
 *   background: an entry it no longer has is evicted from the front, and a
 *   newer one replaces the front's;
 * - a front miss reads the backing and mirrors what it returns into the front;
 * - a write goes through to both tiers.
 *
 * Background syncs for a key run one at a time, chained, so the front converges
 * on the latest backing state without parallel backing reads.
 */
export class TieredCacheHandler implements CacheHandler {
  private readonly inFlightSyncs = new Map<string, Promise<void>>();

  constructor(
    readonly front: MemoryCacheHandler,
    readonly backing: CacheHandler,
  ) {}

  private scheduleBackgroundSync(key: string, sync: () => Promise<void>): void {
    const previous = this.inFlightSyncs.get(key);
    const pending: Promise<void> = (previous ? previous.then(sync) : sync())
      .catch(() => {
        // Background warming; a failure leaves the front as it was.
      })
      .finally(() => {
        if (this.inFlightSyncs.get(key) === pending) this.inFlightSyncs.delete(key);
      });
    this.inFlightSyncs.set(key, pending);
    // Like Next.js, which registers the sync on the request's pending writes,
    // keep the request alive until it lands.
    if (isInsideUnifiedScope()) getRequestContext().executionContext?.waitUntil(pending);
  }

  private async reconcileFrontFromBacking(
    key: string,
    ctx: Record<string, unknown> | undefined,
    frontEntry: CacheHandlerValue,
  ): Promise<void> {
    const backingEntry = await this.backing.get(key, ctx);
    if (!backingEntry || backingEntry.cacheState === "expired") {
      // The backing no longer has the entry (it was purged out of band). The
      // read just served was the last one from the front.
      this.front.evict(key);
      return;
    }
    if (backingEntry.lastModified > frontEntry.lastModified) {
      if (isBackgroundSyncableValue(backingEntry)) {
        await this.front.set(key, backingEntry.value, frontWriteContext(backingEntry));
      } else {
        // The next read goes to the backing, which knows the entry's state.
        this.front.evict(key);
      }
    }
  }

  async get(key: string, ctx?: Record<string, unknown>): Promise<CacheHandlerValue | null> {
    const frontEntry = await this.front.get(key, ctx);
    if (frontEntry && frontEntry.cacheState !== "expired") {
      this.scheduleBackgroundSync(key, () => this.reconcileFrontFromBacking(key, ctx, frontEntry));
      return frontEntry;
    }

    // A cold or evicted front entry pays the backing's latency once.
    const backingEntry = await this.backing.get(key, ctx);
    if (backingEntry && isBackgroundSyncableValue(backingEntry)) {
      this.scheduleBackgroundSync(key, () =>
        this.front.set(key, backingEntry.value, frontWriteContext(backingEntry)),
      );
    }
    return backingEntry;
  }

  async set(
    key: string,
    data: IncrementalCacheValue | null,
    ctx?: Record<string, unknown>,
  ): Promise<void> {
    await Promise.all([this.front.set(key, data, ctx), this.backing.set(key, data, ctx)]);
  }

  async revalidateTag(tags: string | string[], durations?: { expire?: number }): Promise<void> {
    await Promise.all([
      this.front.revalidateTag(tags, durations),
      this.backing.revalidateTag(tags, durations),
    ]);
  }

  // An entry marked `segmentDataStoredApart` came from the backing, whose
  // store holds its segments. The front's copy of such an entry has no mark
  // (MemoryCacheHandler.set drops it), so its segments are split from the
  // payload and never read here.
  async getSegment(key: string, segmentKey: string): Promise<ArrayBuffer | null> {
    return this.backing.getSegment ? this.backing.getSegment(key, segmentKey) : null;
  }

  resetRequestCache(): void {
    this.backing.resetRequestCache?.();
  }
}

function getDevTieredCacheHandler(backing: CacheHandler): TieredCacheHandler {
  const tiered = (devHandlers[DEV_TIERED_HANDLERS_KEY] ??= new WeakMap());
  let handler = tiered.get(backing);
  if (!handler) {
    // Created with the dev retention, so a short-`expire` value still hits the
    // front instead of falling through to the slow backing on every read.
    const front = new MemoryCacheHandler({ cacheMaxMemorySize: DEV_MEMORY_CACHE_SIZE, dev: true });
    (devHandlers[DEV_FRONT_HANDLERS_KEY] ??= new Set()).add(front);
    handler = new TieredCacheHandler(front, backing);
    tiered.set(backing, handler);
  }
  return handler;
}

/**
 * The handler a shared `"use cache"` (or `"use cache: remote"`) entry is read
 * from and written to. In production this is the active data cache handler.
 * Like Next.js under `next dev` (`initializeCacheHandlers` and
 * `getDevTieredCacheHandler` in server/use-cache/handlers.ts), the dev server
 * reads through a built-in in-memory handler instead:
 *
 * - `cacheMaxMemorySize: 0` would make every reload a miss, so a real
 *   in-memory handler replaces the no-op one. It reports every entry stale, so
 *   each read serves the previous value and regenerates it in the background,
 *   close to "no cache" while keeping reloads fast.
 * - A configured handler may be slow or remote, so a built-in front handler
 *   is placed in front of it (see {@link TieredCacheHandler}).
 */
export function getUseCacheHandler(): CacheHandler {
  const active = getActiveHandler();
  if (!isDevServer()) return active;
  if (active instanceof MemoryCacheHandler) {
    if (!active.isDisabled()) return active;
    return (devHandlers[DEV_SIZE_ZERO_HANDLER_KEY] ??= new MemoryCacheHandler({
      cacheMaxMemorySize: DEV_MEMORY_CACHE_SIZE,
      dev: true,
      revalidateOnEveryRead: true,
    }));
  }
  return getDevTieredCacheHandler(active);
}

/**
 * The dev server's handler for `"use cache: private"` entries, or `undefined`
 * outside it, where private caches must not be persisted. Like Next.js's
 * `getPrivateCacheHandler` (server/use-cache/handlers.ts), this is never the
 * configured handler, which may write to a shared or remote backend: private
 * entries hold data derived from one request's cookies and headers. Its
 * entries carry Next.js's forced dynamic life (`revalidate: 0`, a five-minute
 * `expire`), so each read serves the previous value and regenerates it in the
 * background. It caches under `cacheMaxMemorySize: 0` too.
 *
 * Its keys must be scoped to the request, see
 * {@link computeDevPrivateCacheKeyRequestSuffix}.
 */
export function getDevPrivateCacheHandler(): CacheHandler | undefined {
  if (!isDevServer()) return undefined;
  return (devHandlers[DEV_PRIVATE_HANDLER_KEY] ??= new MemoryCacheHandler({
    cacheMaxMemorySize: DEV_MEMORY_CACHE_SIZE,
    dev: true,
    forcedCacheLife: { revalidate: 0, expire: DEV_MIN_RETENTION_SECONDS },
  }));
}

/**
 * Invalidate tags on the active data cache handler and, in dev, on the
 * built-in handlers above. Like Next.js's `getCacheHandlers`, which merges the
 * dev handlers in wherever tag operations iterate: they are not the active
 * handler, but `revalidateTag()` and `revalidatePath()` must still reach their
 * entries.
 */
export async function revalidateTagOnDataCacheHandlers(
  tags: string | string[],
  durations?: { expire?: number },
): Promise<void> {
  const handlers: CacheHandler[] = [getActiveHandler()];
  if (isDevServer()) {
    const sizeZero = devHandlers[DEV_SIZE_ZERO_HANDLER_KEY];
    if (sizeZero) handlers.push(sizeZero);
    const privateHandler = devHandlers[DEV_PRIVATE_HANDLER_KEY];
    if (privateHandler) handlers.push(privateHandler);
    for (const front of devHandlers[DEV_FRONT_HANDLERS_KEY] ?? []) handlers.push(front);
  }
  await Promise.all(handlers.map((handler) => handler.revalidateTag(tags, durations)));
}

/**
 * Next-internal cookies that must not vary a dev private cache key, like
 * Next.js's `COOKIES_EXCLUDED_FROM_PRIVATE_CACHE_KEY`
 * (server/use-cache/use-cache-wrapper.ts). The Instant Navigation Testing
 * cookie toggles while a navigation lock is held.
 */
const COOKIES_EXCLUDED_FROM_PRIVATE_CACHE_KEY = new Set<string>([
  "next-instant-navigation-testing",
]);

/**
 * Request and transport headers that must not vary a dev private cache key,
 * Next.js's `HEADERS_EXCLUDED_FROM_PRIVATE_CACHE_KEY`. They differ between
 * otherwise equivalent requests (a reload adds `cache-control`/`pragma`, and
 * `accept`/`sec-fetch-*` differ between an HTML navigation and an RSC
 * request for the same page), or are connection- and proxy-level. `cookie` is
 * keyed separately, through the cookie list that applies the exclusions above.
 * vinext's flight and request-id headers are excluded too, as `headers()` and
 * Next.js's `getHeaders` strip them, so the raw request headers can be passed.
 */
const HEADERS_EXCLUDED_FROM_PRIVATE_CACHE_KEY = new Set<string>([
  "accept",
  "accept-encoding",
  "cache-control",
  "connection",
  "cookie",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "if-unmodified-since",
  "keep-alive",
  "pragma",
  "priority",
  "purpose",
  "range",
  "sec-fetch-dest",
  "sec-fetch-mode",
  "sec-fetch-site",
  "sec-fetch-user",
  "sec-purpose",
  "te",
  "upgrade",
  "upgrade-insecure-requests",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-port",
  "x-forwarded-proto",
  ...FLIGHT_HEADERS,
  NEXT_REQUEST_ID_HEADER,
  NEXT_HTML_REQUEST_ID_HEADER,
]);

function compareEntryNames(a: [string, string], b: [string, string]): number {
  return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
}

/**
 * The part of a dev private cache key that scopes it to the request, so
 * entries for requests with different cookies or headers don't collide. Like
 * Next.js's `computePrivateCacheKeyRequestSuffix`, it varies by every cookie
 * and header except the excluded ones, and is empty when none remain. Header
 * names are compared lowercased. Takes `[name, value]` pairs, such as the
 * request's cookie map and `Headers` entries.
 */
export function computeDevPrivateCacheKeyRequestSuffix(
  cookies: Iterable<[string, string]>,
  headers: Iterable<[string, string]>,
): string {
  const relevantCookies: [string, string][] = [];
  for (const [name, value] of cookies) {
    if (!COOKIES_EXCLUDED_FROM_PRIVATE_CACHE_KEY.has(name)) {
      relevantCookies.push([name, value]);
    }
  }
  const relevantHeaders: [string, string][] = [];
  for (const [name, value] of headers) {
    const lowerName = name.toLowerCase();
    if (!HEADERS_EXCLUDED_FROM_PRIVATE_CACHE_KEY.has(lowerName)) {
      relevantHeaders.push([lowerName, value]);
    }
  }
  if (relevantCookies.length === 0 && relevantHeaders.length === 0) return "";
  relevantCookies.sort(compareEntryNames);
  relevantHeaders.sort(compareEntryNames);
  return JSON.stringify({ cookies: relevantCookies, headers: relevantHeaders });
}
