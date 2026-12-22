// The dev-only store for "use cache: private" entries, ported from Next.js's
// dedicated private handler (server/use-cache/handlers.ts,
// `getPrivateCacheHandler`). Private entries can hold data derived from the
// request's cookies and headers, so this store is never one of the kind-keyed
// handlers a data cache adapter or `cacheHandler` config can replace, and it is
// only created when cache-runtime.ts runs in development. Production keeps
// private entries per request.

import type {
  CacheControlMetadata,
  CacheHandler,
  CacheHandlerValue,
  IncrementalCacheValue,
} from "../cache-handler.js";
import {
  readCacheControlNumberField,
  readCacheControlRevalidateField,
  readCacheTimestamp,
} from "../../utils/cache-control-metadata.js";

/** Next.js's `DEV_MEMORY_CACHE_SIZE` for its dev-only built-in handlers. */
const DEV_MEMORY_CACHE_SIZE = 50 * 1024 * 1024;

type Entry = {
  value: IncrementalCacheValue | null;
  tags: string[];
  lastModified: number;
  revalidate: number | false | undefined;
  expireAt: number | null;
  cacheControl: CacheControlMetadata | undefined;
  size: number;
};

type TagManifestEntry = { stale?: number; expired?: number };

/**
 * The size of the payload a base64 body encodes. Next.js charges an entry's
 * buffered `byteLength`; the runtime stores the same bytes base64-encoded.
 */
function base64ByteLength(body: string): number {
  const padding = body.endsWith("==") ? 2 : body.endsWith("=") ? 1 : 0;
  return Math.floor((body.length * 3) / 4) - padding;
}

function readTags(ctx: Record<string, unknown> | undefined, field: string): string[] {
  const value = ctx?.[field];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/**
 * An in-memory LRU store with Next.js's default handler semantics: an entry is
 * stale past its `revalidate` (immediately for `revalidate: 0`, which the
 * runtime forces for private entries in dev) and gone past its `expire` or once
 * one of its tags is expired. Unlike vinext's `MemoryCacheHandler`, it stores
 * `revalidate: 0` entries, which are served stale while a fresh one is warmed.
 */
class DevPrivateCacheHandler implements CacheHandler {
  private store = new Map<string, Entry>();
  private tagsManifest = new Map<string, TagManifestEntry>();
  private currentSize = 0;

  async get(key: string, ctx?: Record<string, unknown>): Promise<CacheHandlerValue | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    const now = Date.now();
    if (
      (entry.expireAt !== null && now > entry.expireAt) ||
      entry.tags.some((tag) => this.isTagExpired(tag, entry.lastModified, now))
    ) {
      this.deleteEntry(key);
      return null;
    }
    const softTags = readTags(ctx, "softTags");
    if (softTags.some((tag) => this.isTagExpired(tag, entry.lastModified, now))) return null;

    this.store.delete(key);
    this.store.set(key, entry);

    const isStale =
      entry.revalidate === 0 ||
      (typeof entry.revalidate === "number" &&
        now > entry.lastModified + entry.revalidate * 1000) ||
      [...entry.tags, ...softTags].some((tag) => this.isTagStale(tag, entry.lastModified));
    return {
      lastModified: entry.lastModified,
      value: entry.value,
      cacheControl: entry.cacheControl,
      ...(isStale ? { cacheState: "stale" } : {}),
    };
  }

  async set(
    key: string,
    data: IncrementalCacheValue | null,
    ctx?: Record<string, unknown>,
  ): Promise<void> {
    const tags = new Set(readTags(ctx, "tags"));
    if (data && "tags" in data && Array.isArray(data.tags)) {
      for (const tag of data.tags) tags.add(tag);
    }
    const revalidate = readCacheControlRevalidateField(ctx);
    const expire = readCacheControlNumberField(ctx, "expire");
    const stale = readCacheControlNumberField(ctx, "stale");
    const lastModified = readCacheTimestamp(ctx, Date.now());
    // The runtime stores the key in `data.url` too: count it once, like
    // `MemoryCacheHandler.estimateEntrySize`.
    const keyInValue = data?.kind === "FETCH" && data.data.url === key;
    const size =
      (keyInValue ? 0 : key.length) +
      (data?.kind === "FETCH" ? base64ByteLength(data.data.body) + data.data.url.length : 0) +
      [...tags].reduce((sum, tag) => sum + tag.length, 0) +
      64;

    // Like Next.js's `LRUCache.set()`, an oversized value is rejected before the
    // existing entry is touched, so the still-servable one stays.
    if (size > DEV_MEMORY_CACHE_SIZE) return;
    this.deleteEntry(key);
    this.store.set(key, {
      value: data,
      tags: [...tags],
      lastModified,
      revalidate,
      expireAt: typeof expire === "number" ? lastModified + expire * 1000 : null,
      cacheControl:
        revalidate === undefined
          ? undefined
          : {
              revalidate,
              ...(expire === undefined ? {} : { expire }),
              ...(stale === undefined ? {} : { stale }),
            },
      size,
    });
    this.currentSize += size;
    while (this.currentSize > DEV_MEMORY_CACHE_SIZE) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.deleteEntry(oldestKey);
    }
  }

  async revalidateTag(tags: string | string[], durations?: { expire?: number }): Promise<void> {
    const now = Date.now();
    for (const tag of Array.isArray(tags) ? tags : [tags]) {
      const existing = this.tagsManifest.get(tag) ?? {};
      if (durations) {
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

  resetRequestCache(): void {}

  private deleteEntry(key: string): void {
    const existing = this.store.get(key);
    if (!existing) return;
    this.currentSize -= existing.size;
    this.store.delete(key);
  }

  private isTagExpired(tag: string, lastModified: number, now: number): boolean {
    const expired = this.tagsManifest.get(tag)?.expired;
    // Like Next.js's `areTagsExpired`: only an expiration strictly after the
    // entry's timestamp expires it.
    return expired !== undefined && expired <= now && expired > lastModified;
  }

  private isTagStale(tag: string, lastModified: number): boolean {
    const stale = this.tagsManifest.get(tag)?.stale;
    return stale !== undefined && stale > lastModified;
  }
}

// On globalThis so every module instance (and a re-evaluated runtime after an
// HMR update) shares one store.
const DEV_PRIVATE_HANDLER_KEY = Symbol.for("vinext.devPrivateCacheHandler");
const globalHandlers = globalThis as unknown as Record<PropertyKey, CacheHandler | undefined>;

/** The dev private store, created on first use. Call only in development. */
export function getDevPrivateCacheHandler(): CacheHandler {
  return (globalHandlers[DEV_PRIVATE_HANDLER_KEY] ??= new DevPrivateCacheHandler());
}

/**
 * The dev private store if development created one, for tag invalidation, as
 * Next.js's `getCacheHandlers()` includes its private handler.
 */
export function peekDevPrivateCacheHandler(): CacheHandler | undefined {
  return globalHandlers[DEV_PRIVATE_HANDLER_KEY];
}
