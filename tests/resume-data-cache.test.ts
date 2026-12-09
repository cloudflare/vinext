import { describe, expect, it } from "vite-plus/test";
import {
  _runWithCacheState,
  _setResumeDataCacheCollector,
} from "../packages/vinext/src/shims/cache-request-state.js";
import {
  collectUseCacheResumeDataCacheEntry,
  createResumeDataCache,
  stringifyResumeDataCache,
} from "../packages/vinext/src/shims/resume-data-cache.js";

function storedUseCacheKeys(cache: ReturnType<typeof createResumeDataCache>): string[] {
  const value = stringifyResumeDataCache(cache);
  return value === null ? [] : Object.keys(JSON.parse(value).cache);
}

describe("resume data cache", () => {
  // Ported from Next.js: packages/next/src/server/resume-data-cache/cache-store.ts
  // (serializeUseCacheCacheStore leaves entries with `revalidate: 0` or an
  // expire under MIN_PRERENDERABLE_EXPIRE out of a shell's serialized RDC)
  it("leaves short-lived use cache entries out of a shell's stored resume data cache", async () => {
    const collector = createResumeDataCache();
    await _runWithCacheState(() => {
      _setResumeDataCacheCollector(collector);
      const collect = (key: string, revalidate: number, expire: number) =>
        collectUseCacheResumeDataCacheEntry(key, {
          body: "",
          cacheControl: { revalidate, expire },
          tags: [],
        });
      collect("dynamic", 0, 900);
      collect("seconds", 1, 60);
      collect("just-under", 60, 299);
      collect("minutes", 60, 3600);
      collect("at-dynamic-expire", 60, 300);
    });

    // The prerender's own final render still reads every entry its warmup
    // collected, as Next.js's in-memory prerender RDC does.
    expect([...collector.cache.keys()]).toEqual([
      "dynamic",
      "seconds",
      "just-under",
      "minutes",
      "at-dynamic-expire",
    ]);
    expect(storedUseCacheKeys(collector)).toEqual(["minutes", "at-dynamic-expire"]);
  });

  // Next.js 16.4.6 serializes soon-stale entries (stale under
  // MIN_PREFETCHABLE_STALE); only the prerender leaves them out of the shell.
  it("keeps soon-stale use cache entries in the stored resume data cache", async () => {
    const collector = createResumeDataCache();
    await _runWithCacheState(() => {
      _setResumeDataCacheCollector(collector);
      collectUseCacheResumeDataCacheEntry("soon-stale", {
        body: "",
        cacheControl: { revalidate: 900, expire: 3600, stale: 29 },
        tags: [],
      });
    });

    expect(storedUseCacheKeys(collector)).toEqual(["soon-stale"]);
  });

  it("stores nothing when every collected entry is short-lived", async () => {
    const collector = createResumeDataCache();
    expect(stringifyResumeDataCache(collector)).toBeNull();
    await _runWithCacheState(() => {
      _setResumeDataCacheCollector(collector);
      collectUseCacheResumeDataCacheEntry("dynamic", {
        body: "",
        cacheControl: { revalidate: 0, expire: 900 },
        tags: [],
      });
    });

    expect(stringifyResumeDataCache(collector)).toBeNull();
  });
});
