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
   * An `rsc` entry's per-segment prefetch responses (`segmentData`), packed
   * into the entry's own file after its payload, so one asset read returns
   * the whole entry. `rscByteLength` is where the payload ends; each key's
   * response is the file's bytes `[start, end)`.
   */
  segments?: { rscByteLength: number; ranges: Record<string, [start: number, end: number]> };
};

export type StaticAssetCacheIndex = Record<string, StaticAssetCacheMetadata>;
