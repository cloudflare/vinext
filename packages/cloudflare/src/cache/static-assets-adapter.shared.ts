import type { CacheControlMetadata } from "vinext/shims/cache-handler";

export const STATIC_ASSET_CACHE_PATH = "/_vinext/static-cache";

// The adapter's own reads from the Assets binding never leave the Worker, but
// Workers asset metrics group them by this host. It names the adapter so those
// reads are told apart from site traffic, and stays on the reserved `.invalid`
// TLD so it can never resolve.
export const STATIC_ASSET_CACHE_ORIGIN = "https://static-cache.vinext.invalid";

export type StaticAssetCacheMetadata = {
  kind: "html" | "rsc" | "route" | "pages" | "redirect" | "not-found";
  lastModified: number;
  cacheControl?: CacheControlMetadata;
  headers?: Record<string, string | string[]>;
  status?: number;
};

export type StaticAssetCacheIndex = Record<string, StaticAssetCacheMetadata>;
