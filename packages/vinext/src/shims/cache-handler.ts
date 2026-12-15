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
  // Identifies the built-in handler across duplicated module instances.
  readonly [MEMORY_CACHE_HANDLER_BRAND] = true;
  private store = new Map<string, MemoryEntry>();
  private tagsManifest = new Map<string, TagManifestEntry>();
  private readonly maxMemoryCacheSize: number;
  private currentMemoryCacheSize = 0;

  constructor(options?: number | MemoryCacheHandlerOptions) {
    this.maxMemoryCacheSize = resolveMemoryCacheMaxSize(options);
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

    if (isStored) this.touchEntry(key, entry);

    if (entry.expireAt !== null && now > entry.expireAt) {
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
