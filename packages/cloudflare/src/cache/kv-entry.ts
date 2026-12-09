import { Buffer } from "node:buffer";
import type {
  CacheControlMetadata,
  CachedAppPageValue,
  CachedImageValue,
  CachedRouteValue,
  IncrementalCacheValue,
} from "vinext/shims/cache";
import {
  readCacheControlNumberField,
  readCacheTimestamp,
} from "../utils/cache-control-metadata.js";
import {
  FULL_SEGMENT_REQUEST_KEY,
  isFullSegmentPayloadCopy,
} from "vinext/internal/server/app-segment-request-key";
import { resolveKvExpirationTtlSeconds } from "./kv-key.js";

/**
 * The entry the KV data cache stores for one `set()`, built without the
 * Workers runtime, so a deploy can write the same entries in bulk for the
 * routes the build prerendered (see kv-prerender-output.ts). The runtime
 * adapter (kv-data-adapter.runtime.ts) writes through it too.
 */

// ---------------------------------------------------------------------------
// Serialized cache value types — ArrayBuffer fields replaced with base64 strings
// for JSON storage in KV.
// ---------------------------------------------------------------------------

type SerializedCachedAppPageValue = Omit<CachedAppPageValue, "rscData" | "segmentData"> & {
  rscData: string | undefined;
  /** Each segment response's bytes as base64, keyed like `segmentData`. */
  segmentData?: Record<string, string>;
  /**
   * The `/_full` segment response is the entry's `rscData` (Next.js's
   * collectSegmentData stores the page's whole payload under it), so it isn't
   * stored a second time; a read restores it from `rscData`.
   */
  segmentFullIsRscData?: true;
};

/** Cloudflare KV caps a value at 25 MiB (https://developers.cloudflare.com/kv/platform/limits/). */
const KV_VALUE_MAX_BYTES = 25 * 1024 * 1024;

type SerializedCachedRouteValue = Omit<CachedRouteValue, "body"> & { body?: string };
type SerializedCachedImageValue = Omit<CachedImageValue, "buffer"> & { buffer?: string };

/**
 * A variant of `IncrementalCacheValue` safe for JSON serialization:
 * `ArrayBuffer` fields on APP_PAGE, APP_ROUTE, and IMAGE entries are stored
 * as base64 strings and restored to `ArrayBuffer` after `JSON.parse`.
 */
export type SerializedIncrementalCacheValue =
  | Exclude<IncrementalCacheValue, CachedAppPageValue | CachedRouteValue | CachedImageValue>
  | SerializedCachedAppPageValue
  | SerializedCachedRouteValue
  | SerializedCachedImageValue;

/** Shape stored in KV for each cache entry. */
export type KVCacheEntry = {
  value: SerializedIncrementalCacheValue | null;
  tags: string[];
  lastModified: number;
  /** Absolute timestamp (ms) after which the entry is "stale" (but still served). */
  revalidateAt: number | null;
  /** Absolute timestamp (ms) after which the entry must block on fresh render. */
  expireAt?: number | null;
  /** Effective cache-control policy used for response headers. */
  cacheControl?: CacheControlMetadata;
};

/**
 * `cacheControl` as stored. JSON can't hold Infinity, so `revalidate = false`
 * is stored as `false`, like Next.js does, and a cacheLife `expire`/`stale` of
 * ±Infinity as its string. Reads turn them back into numbers.
 */
export type StoredLifetime = number | "Infinity" | "-Infinity";

export type StoredCacheControl = {
  revalidate: number | false;
  expire?: StoredLifetime;
  stale?: StoredLifetime;
};

function toStoredLifetime(seconds: number): StoredLifetime {
  if (seconds === Infinity) return "Infinity";
  if (seconds === -Infinity) return "-Infinity";
  return seconds;
}

/**
 * Validate a cache tag. Returns null if invalid.
 * Tags may already be header-encoded, so their length is not the raw API tag
 * length. The key builder bounds KV keys and safely handles colon tags.
 */
export function validateTag(tag: string): string | null {
  if (typeof tag !== "string" || tag.length === 0) return null;
  // Block control characters and backslashes.
  // Slash is allowed because revalidatePath() relies on pathname tags like
  // "/posts/hello" and "_N_T_/posts/hello".
  // oxlint-disable-next-line no-control-regex -- intentional: reject control chars in tags
  if (/[\x00-\x1f\\]/.test(tag)) return null;
  return tag;
}

/** What `set()` writes for one entry: the stored JSON and its KV options. */
export type KvCacheEntryWrite = {
  value: string;
  expirationTtl: number;
  metadata: { tags: string[] } | undefined;
};

/**
 * Build the KV write for `set(key, data, ctx)`, with `ttlSeconds` the adapter's
 * default KV TTL. Null when the entry isn't stored (`revalidate: 0`).
 */
export function createKvCacheEntryWrite(
  data: IncrementalCacheValue | null,
  ctx: Record<string, unknown> | undefined,
  ttlSeconds: number,
): KvCacheEntryWrite | null {
  // Collect, validate, and dedupe tags from data and context
  const tagSet = new Set<string>();
  if (data && "tags" in data && Array.isArray(data.tags)) {
    for (const t of data.tags) {
      const validated = validateTag(t);
      if (validated) tagSet.add(validated);
    }
  }
  if (ctx && "tags" in ctx && Array.isArray(ctx.tags)) {
    for (const t of ctx.tags as string[]) {
      const validated = validateTag(t);
      if (validated) tagSet.add(validated);
    }
  }
  const tags = [...tagSet];

  // Resolve effective revalidate — data overrides ctx.
  // revalidate: 0 means "don't cache", so skip storage entirely.
  let effectiveRevalidate: number | undefined;
  let effectiveExpire: number | undefined;
  effectiveRevalidate = readCacheControlNumberField(ctx, "revalidate");
  effectiveExpire = readCacheControlNumberField(ctx, "expire");
  const effectiveStale = readCacheControlNumberField(ctx, "stale");
  if (data && "revalidate" in data && typeof data.revalidate === "number") {
    effectiveRevalidate = data.revalidate;
  }
  if (effectiveRevalidate === 0) return null;

  const now = readCacheTimestamp(ctx, Date.now());
  // `revalidate = false` never goes stale, so it gets no revalidateAt. It
  // still gets the KV TTL below, like every entry.
  const revalidateAt =
    typeof effectiveRevalidate === "number" &&
    effectiveRevalidate > 0 &&
    Number.isFinite(effectiveRevalidate)
      ? now + effectiveRevalidate * 1000
      : null;
  const expireAt =
    typeof effectiveExpire === "number" && effectiveExpire > 0
      ? now + effectiveExpire * 1000
      : null;
  const cacheControl: StoredCacheControl | undefined =
    typeof effectiveRevalidate === "number"
      ? {
          revalidate: Number.isFinite(effectiveRevalidate) ? effectiveRevalidate : false,
          ...(effectiveExpire === undefined ? {} : { expire: toStoredLifetime(effectiveExpire) }),
          // Client-router reuse bound — must survive KV so warm hits replay
          // the producing render's claim (see CacheControlMetadata.stale).
          ...(effectiveStale === undefined ? {} : { stale: toStoredLifetime(effectiveStale) }),
        }
      : undefined;

  // Prepare entry — convert ArrayBuffers to base64 for JSON storage
  const serializable = data ? serializeForJSON(data) : null;

  const entry: Omit<KVCacheEntry, "cacheControl"> & { cacheControl?: StoredCacheControl } = {
    value: serializable,
    tags,
    lastModified: now,
    revalidateAt,
    expireAt,
    cacheControl,
  };

  // KV TTL is decoupled from the revalidation period.
  //
  // Staleness (when to trigger background regen) is tracked by `revalidateAt`
  // in the stored JSON — not by KV eviction. KV eviction is purely a storage
  // hygiene mechanism and must never be the reason a stale entry disappears.
  //
  // If KV TTL were tied to the revalidate window (e.g. 10x), a page with
  // revalidate=5 would be evicted after ~50 seconds of no traffic, causing the
  // next request to block on a fresh render instead of serving stale content.
  //
  // Fix: always keep entries for 30 days regardless of revalidate frequency.
  // Background regen overwrites the key with a fresh entry + new revalidateAt,
  // so active pages always have something to serve. Entries only disappear after
  // 30 days of zero traffic, or when explicitly deleted via tag invalidation.
  // Every entry gets it, including `revalidate = false` and entries with no
  // policy.
  //
  // An entry stays servable as stale until its `expire`, which can outlast
  // the TTL (cacheLife("max") expires after a year), so KV keeps it that long.
  const expirationTtl =
    typeof effectiveExpire === "number" &&
    Number.isFinite(effectiveExpire) &&
    effectiveExpire > ttlSeconds
      ? resolveKvExpirationTtlSeconds(Math.ceil(effectiveExpire))
      : ttlSeconds;

  // Store tags in KV metadata so revalidateByPathPrefix can discover them
  // via kv.list() without fetching entry values. Cloudflare KV limits
  // metadata to 1024 bytes — if tags exceed the budget, omit metadata
  // and fall back gracefully (prefix invalidation skips entries without it).
  const metadataJson = JSON.stringify({ tags });
  const metadata = metadataJson.length <= 1024 ? { tags } : undefined;

  let value = JSON.stringify(entry);
  // Segment responses add about the page's payload again. An entry they push
  // past KV's value limit is stored without them, as before they existed:
  // its segments are then split per request (server/app-segment-prefetch.ts).
  if (
    serializable?.kind === "APP_PAGE" &&
    serializable.segmentData !== undefined &&
    Buffer.byteLength(value) > KV_VALUE_MAX_BYTES
  ) {
    value = JSON.stringify({
      ...entry,
      value: { ...serializable, segmentData: undefined, segmentFullIsRscData: undefined },
    });
  }

  return { value, expirationTtl, metadata };
}

/**
 * Deep-clone a cache value, converting ArrayBuffer fields to base64 strings
 * so the entire structure can be JSON.stringify'd for KV storage.
 */
export function serializeForJSON(value: IncrementalCacheValue): SerializedIncrementalCacheValue {
  if (value.kind === "APP_PAGE") {
    // `segmentDataStoredApart` describes where a read found the segments
    // (CachedAppPageValue): this record holds them itself, so it never
    // carries the flag, or every segment read from it would miss.
    const { segmentData, segmentDataStoredApart: _storedApart, ...page } = value;
    const full = segmentData?.[FULL_SEGMENT_REQUEST_KEY];
    const fullIsRscData =
      full !== undefined &&
      value.rscData !== undefined &&
      isFullSegmentPayloadCopy(FULL_SEGMENT_REQUEST_KEY, full, value.rscData);
    return {
      ...page,
      rscData: value.rscData ? arrayBufferToBase64(value.rscData) : undefined,
      // The segment responses stay in the page's one record, so a revalidation
      // replaces them with the page (server/app-segment-data.ts).
      ...(segmentData
        ? {
            segmentData: Object.fromEntries(
              Object.entries(segmentData)
                .filter(([key]) => !(fullIsRscData && key === FULL_SEGMENT_REQUEST_KEY))
                .map(([key, bytes]) => [key, arrayBufferToBase64(bytes)]),
            ),
          }
        : {}),
      ...(fullIsRscData ? { segmentFullIsRscData: true as const } : {}),
    };
  }
  if (value.kind === "APP_ROUTE") {
    return {
      ...value,
      body: arrayBufferToBase64(value.body),
    };
  }
  if (value.kind === "IMAGE") {
    return {
      ...value,
      buffer: arrayBufferToBase64(value.buffer),
    };
  }
  return value;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  return Buffer.from(buffer).toString("base64");
}
