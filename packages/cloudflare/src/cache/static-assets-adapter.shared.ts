import type { CacheControlMetadata } from "vinext/shims/cache-handler";

export const STATIC_ASSET_CACHE_PATH = "/_vinext/static-cache";

export type StaticAssetCacheMetadata = {
  kind: "html" | "rsc" | "route" | "pages" | "redirect" | "not-found";
  lastModified: number;
  cacheControl?: CacheControlMetadata;
  headers?: Record<string, string | string[]>;
  status?: number;
  /**
   * A fallback shell's resume data cache, packaged as `<id>.postponed` beside
   * its HTML so the index stays small.
   */
  postponed?: true;
  /**
   * An `rsc` entry whose file packs its per-segment prefetch responses
   * (`segmentData`) after its payload, so one asset read returns the whole
   * entry: the build's fallback when the deploy's file limit leaves no room
   * for `segmentsApart`. Where each one lies is in the file itself
   * ({@link PackedSegmentsHeader}), so the index, which every isolate loads
   * before its first read, stays the same size however many segments a page has.
   */
  packedSegments?: true;
  /**
   * An `rsc` entry whose per-segment prefetch responses are assets of their
   * own, `<segment id>.segment` ({@link segmentAssetKey}), so reading the
   * entry or one segment downloads only that. Its file is the payload alone.
   * The build stores them so while the deploy's file limit leaves room, and
   * packs them past it.
   */
  segmentsApart?: true;
  /**
   * With `segmentsApart`: the entry has Next.js's `/_full` response, which is
   * its payload, so it is read from the entry's own file.
   */
  fullIsPayload?: true;
};

/** Next.js's `FULL_SEGMENT_REQUEST_KEY`: the whole page payload as a segment response. */
export const FULL_SEGMENT_KEY = "/_full";

/**
 * What a segment asset's id is hashed from, like an entry's from its cache
 * key: the two keys, split by a character neither can hold.
 */
export function segmentAssetKey(cacheKey: string, segmentKey: string): string {
  return `${cacheKey}\u0000${segmentKey}`;
}

/**
 * The start of a packed `rsc` entry's file: a 4-byte big-endian length, then
 * that many bytes of this JSON. Offsets count from the end of the header: the
 * payload is `[0, rscByteLength)`, and each key's response `[start, end)`.
 * Next.js's `/_full` response is the payload itself, so its range is the
 * payload's and its bytes are stored once.
 */
export type PackedSegmentsHeader = {
  rscByteLength: number;
  ranges: Record<string, [start: number, end: number]>;
};

export const PACKED_SEGMENTS_LENGTH_BYTES = 4;

export type StaticAssetCacheIndex = Record<string, StaticAssetCacheMetadata>;
