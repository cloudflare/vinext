import type { IncrementalCacheValue } from "vinext/shims/cache";

import { isUnknownRecord } from "./cache-control-metadata.js";

/**
 * Every `IncrementalCacheValue` kind. A `Record` over the union, so a kind added
 * to the type and missing here fails typecheck.
 */
const KNOWN_KINDS: Record<IncrementalCacheValue["kind"], true> = {
  FETCH: true,
  APP_PAGE: true,
  PAGES: true,
  APP_ROUTE: true,
  REDIRECT: true,
  IMAGE: true,
};

/**
 * Whether a value read back from a cache backend has the shape its readers rely
 * on: a record with a known `kind`, and for FETCH, `data.headers` and `data.body`.
 * Shared by the KV and Response Store data adapters, which treat anything else
 * as a cache miss.
 */
export function isValidCachedValue(value: unknown): boolean {
  if (!isUnknownRecord(value)) return false;
  const kind = value.kind;
  if (typeof kind !== "string" || !Object.hasOwn(KNOWN_KINDS, kind)) return false;
  // Every FETCH reader (fetch cache, unstable_cache, "use cache") reads
  // `data.headers` and `data.body` unguarded. `data.url` may be missing:
  // the fetch cache falls back to the request URL.
  if (kind === "FETCH") {
    const data = value.data;
    if (!isUnknownRecord(data)) return false;
    if (!isUnknownRecord(data.headers) || typeof data.body !== "string") return false;
  }
  return true;
}
