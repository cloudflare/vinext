/**
 * Unit tests for fetch cache shim.
 *
 * Tests the patched fetch() with Next.js caching semantics:
 * - next.revalidate for TTL-based caching
 * - next.tags for tag-based invalidation
 * - cache: 'no-store' and cache: 'force-cache'
 * - Stale-while-revalidate behavior
 * - next property stripping
 * - Independent cache entries per URL
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vite-plus/test";

// We need to mock fetch at the module level BEFORE fetch-cache.ts captures
// `originalFetch`. Use vi.stubGlobal to intercept at import time.
let requestCount = 0;
const defaultFetchMockImplementation = async (
  input: string | URL | Request,
  _init?: RequestInit,
) => {
  requestCount++;
  const url =
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const response = new Response(JSON.stringify({ url, count: requestCount }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  Object.defineProperty(response, "url", {
    value: url,
    configurable: true,
    enumerable: true,
    writable: false,
  });
  return response;
};
const fetchMock = vi.fn(defaultFetchMockImplementation);

// Stub globalThis.fetch BEFORE importing modules that capture it
vi.stubGlobal("fetch", fetchMock);

// Now import — these will capture fetchMock as "originalFetch"
const {
  withFetchCache,
  runWithFetchCache,
  getCollectedFetchTags,
  setCurrentFetchCacheMode,
  setCurrentFetchRevalidate,
  setCurrentForceDynamicFetchDefault,
  setCurrentFetchDraftMode,
  setCurrentFetchSoftTags,
  runWithFetchDedupe,
  getOriginalFetch,
  _resetPendingRefetches,
  consumeDynamicFetchObservations,
  peekDynamicFetchObservations,
  peekUncachedFetchObservation,
  ensureFetchPatch,
} = await import("../packages/vinext/src/shims/fetch-cache.js");
// The uncached-fetch observations are only recorded in cacheComponents builds,
// decided when the patch is installed. Install it as one, after the MSW setup
// file's `beforeAll` wraps the global fetch, then restore the flag so nothing
// else in this file reads it.
// tests/fetch-cache-standard-build.test.ts covers a build without it.
beforeAll(() => {
  const previousCacheComponents = process.env.__NEXT_CACHE_COMPONENTS;
  process.env.__NEXT_CACHE_COMPONENTS = "true";
  try {
    ensureFetchPatch();
  } finally {
    if (previousCacheComponents === undefined) delete process.env.__NEXT_CACHE_COMPONENTS;
    else process.env.__NEXT_CACHE_COMPONENTS = previousCacheComponents;
  }
});
const { getCacheHandler, revalidatePath, revalidateTag, MemoryCacheHandler, setCacheHandler } =
  await import("../packages/vinext/src/shims/cache.js");
const { consumeDynamicUsage, setHeadersContext } =
  await import("../packages/vinext/src/shims/headers.js");
const { runWithExecutionContext } = await import("../packages/vinext/src/shims/request-context.js");
const {
  closeAfterResponse,
  closeAfterResponseWithBody,
  createRequestContext,
  getRequestContext,
  markFullyBufferedBody,
  runWithRequestContext,
} = await import("../packages/vinext/src/shims/unified-request-context.js");
const { registerFrameworkTracingIntegration } =
  await import("../packages/vinext/src/server/tracer.js");
const { _peekRequestScopedCacheLife } =
  await import("../packages/vinext/src/shims/cache-request-state.js");

describe("fetch cache shim", () => {
  let cleanup: (() => void) | null = null;
  let tracedFetchSpans: Array<{ attributes: Record<string, boolean | number | string> }> = [];

  function startTracingRecorder(): void {
    tracedFetchSpans = [];
    registerFrameworkTracingIntegration({
      id: "fetch-cache-outcomes-test",
      enterSpan(descriptor, callback) {
        const recorded = { attributes: { ...descriptor.attributes } };
        tracedFetchSpans.push(recorded);
        return callback({
          setAttribute(key, value) {
            recorded.attributes[key] = value;
          },
        });
      },
    });
  }

  // An ordinary App Router request serves a stale fetch entry and refetches it
  // in the background; every other scope fails closed and refetches first.
  function inOrdinaryAppRequest<T>(fn: () => Promise<T>): Promise<T> {
    return runWithRequestContext(createRequestContext({ cacheRevalidationMode: "background" }), fn);
  }

  function startNewFetchCacheScope(): void {
    cleanup?.();
    cleanup = withFetchCache();
  }

  beforeEach(() => {
    // Reset state
    requestCount = 0;
    fetchMock.mockReset();
    fetchMock.mockImplementation(defaultFetchMockImplementation);
    // Reset the cache handler to a fresh instance for each test
    setCacheHandler(new MemoryCacheHandler());
    // Clear in-flight refetch dedup state
    _resetPendingRefetches();
    consumeDynamicUsage();
    // Install the patched fetch
    cleanup = withFetchCache();
  });

  afterEach(() => {
    consumeDynamicUsage();
    cleanup?.();
    cleanup = null;
  });

  // ── Basic caching with next.revalidate ──────────────────────────────

  it("caches fetch with next.revalidate and returns cached on second call", async () => {
    const res1 = await fetch("https://api.example.com/data", {
      next: { revalidate: 60 },
    });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    // Second call should return cached data (no new network request)
    const res2 = await fetch("https://api.example.com/data", {
      next: { revalidate: 60 },
    });
    const data2 = await res2.json();
    expect(data2.count).toBe(1); // Same count = cached
    expect(fetchMock).toHaveBeenCalledTimes(1); // Only one real fetch
  });

  // Next.js's patch-fetch skips `incrementalCache.get` when
  // `workStore.isOnDemandRevalidate`, but still fetches and stores the fresh
  // response:
  // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/server/lib/patch-fetch.ts
  it("skips the cache read but stores the fresh response during an on-demand revalidation", async () => {
    const request = (isOnDemandRevalidate: boolean) =>
      runWithRequestContext(createRequestContext({ isOnDemandRevalidate }), async () => {
        const response = await fetch("https://api.example.com/on-demand", {
          next: { revalidate: 60 },
        });
        return (await response.json()).count;
      });

    await expect(request(false)).resolves.toBe(1);
    await expect(request(false)).resolves.toBe(1);
    await expect(request(true)).resolves.toBe(2);
    // The on-demand revalidation stored its fresh response.
    await expect(request(false)).resolves.toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("cache: 'force-cache' caches indefinitely", async () => {
    const res1 = await fetch("https://api.example.com/force", {
      cache: "force-cache",
    });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const res2 = await fetch("https://api.example.com/force", {
      cache: "force-cache",
    });
    const data2 = await res2.json();
    expect(data2.count).toBe(1); // Cached
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // Next.js stores CachedFetchData.body as base64:
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/patch-fetch.ts
  it("preserves binary response bodies when replaying the fetch cache", async () => {
    const url = "https://api.example.com/compressed";
    const body = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0x80, 0x00, 0x7f]);

    fetchMock.mockImplementationOnce(async () => {
      const response = new Response(body, {
        status: 200,
        headers: {
          "content-encoding": "gzip",
          "content-type": "application/octet-stream",
        },
      });
      Object.defineProperty(response, "url", {
        value: url,
        configurable: true,
        enumerable: true,
        writable: false,
      });
      return response;
    });

    const cold = await fetch(url, { cache: "force-cache" });
    expect(new Uint8Array(await cold.arrayBuffer())).toEqual(body);

    const cached = await fetch(url, { cache: "force-cache" });
    expect(new Uint8Array(await cached.arrayBuffer())).toEqual(body);
    expect(cached.headers.get("content-encoding")).toBe("gzip");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("preserves Response.url on cached fetch responses", async () => {
    const url = "https://api.example.com/force-url";

    await fetch(url, {
      cache: "force-cache",
    });
    const cached = await fetch(url, {
      cache: "force-cache",
    });

    expect(cached.url).toBe(url);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("preserves actual response URL when it differs from request URL", async () => {
    const requestUrl = "https://api.example.com/redirect-request";
    const responseUrl = "https://api.example.com/redirect-actual";

    fetchMock.mockImplementationOnce(async () => {
      requestCount++;
      const response = new Response(JSON.stringify({ url: responseUrl, count: requestCount }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
      Object.defineProperty(response, "url", {
        value: responseUrl,
        configurable: true,
        enumerable: true,
        writable: false,
      });
      return response;
    });

    const res1 = await fetch(requestUrl, {
      cache: "force-cache",
    });
    expect(res1.url).toBe(responseUrl);

    const cached = await fetch(requestUrl, {
      cache: "force-cache",
    });
    expect(cached.url).toBe(responseUrl);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to the request URL when a cached entry lacks url", async () => {
    const url = "https://api.example.com/legacy-no-url";

    await fetch(url, {
      cache: "force-cache",
    });

    // Simulate a legacy/third-party cache writer (e.g. an external KV backend)
    // that never populated `data.url` on the serialized entry.
    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    for (const [, entry] of store) {
      delete entry.value.data.url;
    }

    startNewFetchCacheScope();
    const cached = await fetch(url, {
      cache: "force-cache",
    });

    expect(cached.url).toBe(url);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("segment fetchCache default-cache caches fetches without per-fetch options", async () => {
    setCurrentFetchCacheMode("default-cache");

    const res1 = await fetch("https://api.example.com/segment-default-cache");
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const res2 = await fetch("https://api.example.com/segment-default-cache");
    const data2 = await res2.json();
    expect(data2.count).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("segment fetchCache default-cache caches Request inputs without per-fetch options", async () => {
    setCurrentFetchCacheMode("default-cache");

    const res1 = await fetch(new Request("https://api.example.com/segment-request-default-cache"));
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const res2 = await fetch(new Request("https://api.example.com/segment-request-default-cache"));
    const data2 = await res2.json();
    expect(data2.count).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("segment fetchCache default-cache caches fetches with metadata-only next options", async () => {
    setCurrentFetchCacheMode("default-cache");

    const res1 = await fetch("https://api.example.com/segment-default-cache-tags", {
      next: { tags: ["segment-default-cache-tags"] },
    });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const res2 = await fetch("https://api.example.com/segment-default-cache-tags", {
      next: { tags: ["segment-default-cache-tags"] },
    });
    const data2 = await res2.json();
    expect(data2.count).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("segment fetchCache default-cache does not override explicit no-store", async () => {
    setCurrentFetchCacheMode("default-cache");

    const res1 = await fetch("https://api.example.com/segment-explicit-no-store", {
      cache: "no-store",
    });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const res2 = await fetch("https://api.example.com/segment-explicit-no-store", {
      cache: "no-store",
    });
    const data2 = await res2.json();
    expect(data2.count).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // revalidate: 0 is an explicit opt-out — default-cache must not override it to force-cache
  it("segment fetchCache default-cache does not override next.revalidate: 0", async () => {
    setCurrentFetchCacheMode("default-cache");

    await fetch("https://api.example.com/segment-default-cache-revalidate-zero", {
      next: { revalidate: 0 },
    });
    // revalidate: 0 bypasses cache entirely (no persistent cache entry)
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(consumeDynamicUsage()).toBe(true);
  });

  // revalidate: false is an explicit opt-out — default-no-store must not override it
  it("segment fetchCache default-no-store does not override next.revalidate: false", async () => {
    setCurrentFetchCacheMode("default-no-store");

    const res1 = await fetch("https://api.example.com/segment-default-no-store-revalidate-false", {
      next: { revalidate: false },
    });
    const data1 = await res1.json();
    // revalidate: false → cache indefinitely (1 year), so second fetch hits cache
    const res2 = await fetch("https://api.example.com/segment-default-no-store-revalidate-false", {
      next: { revalidate: false },
    });
    const data2 = await res2.json();
    expect(data1.count).toBe(1);
    expect(data2.count).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("segment fetchCache default-no-store bypasses cache with metadata-only next options", async () => {
    setCurrentFetchCacheMode("default-no-store");

    const res1 = await fetch("https://api.example.com/segment-default-no-store-tags", {
      next: { tags: ["segment-default-no-store-tags"] },
    });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const res2 = await fetch("https://api.example.com/segment-default-no-store-tags", {
      next: { tags: ["segment-default-no-store-tags"] },
    });
    const data2 = await res2.json();
    expect(data2.count).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("segment fetchCache force-no-store overrides explicit force-cache", async () => {
    setCurrentFetchCacheMode("force-no-store");

    const res1 = await fetch("https://api.example.com/segment-force-no-store", {
      cache: "force-cache",
    });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const res2 = await fetch("https://api.example.com/segment-force-no-store", {
      cache: "force-cache",
    });
    const data2 = await res2.json();
    expect(data2.count).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // The segment's fetchCache mode only steers the data cache. Like Next.js
  // (server/lib/patch-fetch.ts), the real fetch gets the caller's own `cache`
  // option, never the segment mode: workerd rejects modes like "force-cache".
  it("segment fetchCache force-no-store sends the caller's own cache option to the real fetch", async () => {
    setCurrentFetchCacheMode("force-no-store");

    await fetch("https://api.example.com/segment-force-no-store-init", {
      cache: "force-cache",
    });

    expect(fetchMock).toHaveBeenCalledWith("https://api.example.com/segment-force-no-store-init", {
      cache: "force-cache",
    });
  });

  it.each(["only-cache", "force-cache", "default-cache"] as const)(
    "segment fetchCache %s does not add a cache option to the real fetch",
    async (mode) => {
      setCurrentFetchCacheMode(mode);

      await fetch(`https://api.example.com/segment-${mode}-init`);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(`https://api.example.com/segment-${mode}-init`);
      expect(fetchMock.mock.calls[0]?.[1]?.cache).toBeUndefined();
    },
  );

  // Ported from Next.js: test/e2e/app-dir/app-static/app-static.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-static/app-static.test.ts
  // Upstream verifies that explicit uncached fetches in /default-cache and
  // fetchCache = "force-no-store" make the page output non-reusable, while
  // auto/default fetches can still participate in static prerender output.
  it("marks page output dynamic for explicit uncached fetch decisions", async () => {
    setCurrentFetchCacheMode("default-cache");

    await fetch("https://api.example.com/segment-explicit-no-cache", {
      cache: "no-cache",
    });

    expect(consumeDynamicUsage()).toBe(true);

    setCurrentFetchCacheMode("force-no-store");

    await fetch("https://api.example.com/segment-force-no-store-dynamic", {
      cache: "force-cache",
    });

    expect(consumeDynamicUsage()).toBe(true);
  });

  it("does not mark page output dynamic for auto/default pass-through fetches", async () => {
    await fetch("https://api.example.com/auto-pass-through");
    await fetch("https://api.example.com/default-pass-through", {
      cache: "default",
    });

    expect(consumeDynamicUsage()).toBe(false);
    expect(peekDynamicFetchObservations()).toEqual([
      "https://api.example.com/auto-pass-through",
      "https://api.example.com/default-pass-through",
    ]);
  });

  it("does not mark page output dynamic for fetchCache default-cache implicit cache hits", async () => {
    setCurrentFetchCacheMode("default-cache");

    const res1 = await fetch("https://api.example.com/segment-default-cache-static");
    const data1 = await res1.json();
    const res2 = await fetch("https://api.example.com/segment-default-cache-static");
    const data2 = await res2.json();

    expect(data1.count).toBe(1);
    expect(data2.count).toBe(1);
    expect(consumeDynamicUsage()).toBe(false);
  });

  it("uses force-dynamic as a default no-store fetch mode without overriding explicit revalidate", async () => {
    setCurrentForceDynamicFetchDefault(true);

    await fetch("https://api.example.com/force-dynamic-default");
    expect(fetchMock).toHaveBeenLastCalledWith(
      "https://api.example.com/force-dynamic-default",
      undefined,
    );
    expect(consumeDynamicUsage()).toBe(true);

    await fetch("https://api.example.com/force-dynamic-cache-default", {
      cache: "default",
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "https://api.example.com/force-dynamic-cache-default",
      {
        cache: "default",
      },
    );
    expect(consumeDynamicUsage()).toBe(true);

    const res1 = await fetch("https://api.example.com/force-dynamic-explicit-revalidate", {
      next: { revalidate: 3 },
    });
    const data1 = await res1.json();
    const res2 = await fetch("https://api.example.com/force-dynamic-explicit-revalidate", {
      next: { revalidate: 3 },
    });
    const data2 = await res2.json();

    expect(data1.count).toBe(3);
    expect(data2.count).toBe(3);
    expect(consumeDynamicUsage()).toBe(false);
  });

  // Ported from Next.js: test/e2e/app-dir/force-dynamic-fetch-revalidate/force-dynamic-fetch-revalidate.test.ts
  // Upstream noFetchConfigAndForceDynamic uses !currentFetchRevalidate (truthiness),
  // so revalidate: false is treated as "no fetch revalidate config" and force-dynamic wins.
  it("force-dynamic overrides next.revalidate: false to no-store (upstream parity)", async () => {
    setCurrentForceDynamicFetchDefault(true);

    await fetch("https://api.example.com/force-dynamic-revalidate-false", {
      next: { revalidate: false },
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "https://api.example.com/force-dynamic-revalidate-false",
      undefined,
    );
    expect(consumeDynamicUsage()).toBe(true);
  });

  // The force-dynamic fetch default only applies when the segment has no
  // explicit fetchCache mode — an explicit `fetchCache = "default-cache"` /
  // `"default-no-store"` takes precedence over the force-dynamic default.
  it("explicit segment fetchCache takes precedence over force-dynamic fetch default", async () => {
    setCurrentForceDynamicFetchDefault(true);
    setCurrentFetchCacheMode("default-cache");

    const res1 = await fetch("https://api.example.com/force-dynamic-segment-default-cache");
    const data1 = await res1.json();
    const res2 = await fetch("https://api.example.com/force-dynamic-segment-default-cache");
    const data2 = await res2.json();

    // default-cache promotes the fetch to force-cache despite force-dynamic
    expect(data1.count).toBe(1);
    expect(data2.count).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(consumeDynamicUsage()).toBe(false);

    setCurrentFetchCacheMode("default-no-store");

    await fetch("https://api.example.com/force-dynamic-segment-default-no-store");
    expect(fetchMock).toHaveBeenLastCalledWith(
      "https://api.example.com/force-dynamic-segment-default-no-store",
      undefined,
    );
  });

  // Upstream noFetchConfigAndForceDynamic: tags alone are not cache config, so
  // a tags-only fetch under force-dynamic still defaults to no-store. The tags
  // are stripped with the rest of `next` and never registered for
  // revalidation, so they must not re-enable caching.
  it("force-dynamic defaults tags-only fetches to no-store without registering tags", async () => {
    setCurrentForceDynamicFetchDefault(true);

    const res1 = await fetch("https://api.example.com/force-dynamic-tags-only", {
      next: { tags: ["force-dynamic-tags-only"] },
    });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "https://api.example.com/force-dynamic-tags-only",
      undefined,
    );
    expect(getCollectedFetchTags()).toEqual([]);
    expect(consumeDynamicUsage()).toBe(true);

    // No persistent cache entry: a fresh render scope re-fetches.
    startNewFetchCacheScope();
    setCurrentForceDynamicFetchDefault(true);

    const res2 = await fetch("https://api.example.com/force-dynamic-tags-only", {
      next: { tags: ["force-dynamic-tags-only"] },
    });
    const data2 = await res2.json();
    expect(data2.count).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("segment fetchCache only-cache rejects no-store fetches", async () => {
    setCurrentFetchCacheMode("only-cache");

    await expect(
      fetch("https://api.example.com/segment-only-cache", {
        cache: "no-store",
      }),
    ).rejects.toThrow(/only-cache/);
  });

  it("segment fetchCache only-cache rejects no-store Request inputs", async () => {
    setCurrentFetchCacheMode("only-cache");

    await expect(
      fetch(
        new Request("https://api.example.com/segment-only-cache-request", {
          cache: "no-store",
        }),
      ),
    ).rejects.toThrow(/only-cache/);
  });

  it("segment fetchCache only-no-store rejects cacheable fetches", async () => {
    setCurrentFetchCacheMode("only-no-store");

    await expect(
      fetch("https://api.example.com/segment-only-no-store", {
        cache: "force-cache",
      }),
    ).rejects.toThrow(/only-no-store/);
  });

  it("segment fetchCache only-no-store rejects next.revalidate: false fetches", async () => {
    setCurrentFetchCacheMode("only-no-store");

    await expect(
      fetch("https://api.example.com/segment-only-no-store-revalidate-false", {
        next: { revalidate: false },
      }),
    ).rejects.toThrow(/only-no-store/);
  });

  it("segment fetchCache only-no-store rejects cacheable Request inputs", async () => {
    setCurrentFetchCacheMode("only-no-store");

    await expect(
      fetch(
        new Request("https://api.example.com/segment-only-no-store-request", {
          cache: "force-cache",
        }),
      ),
    ).rejects.toThrow(/only-no-store/);
  });

  // ── No caching (no-store, revalidate: 0) ─────────────────────────────
  // Ported from Next.js: test coverage for packages/next/src/server/lib/dedupe-fetch.test.ts
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/dedupe-fetch.test.ts

  it("cache: 'no-store' bypasses persistent cache but dedupes identical render fetches", async () => {
    const res1 = await fetch("https://api.example.com/nostore", {
      cache: "no-store",
    });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const res2 = await fetch("https://api.example.com/nostore", {
      cache: "no-store",
    });
    const data2 = await res2.json();
    expect(data2.count).toBe(1); // Same render fetch is deduped
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("next.revalidate: 0 bypasses persistent cache but dedupes identical render fetches", async () => {
    const res1 = await fetch("https://api.example.com/rev0", {
      next: { revalidate: 0 },
    });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const res2 = await fetch("https://api.example.com/rev0", {
      next: { revalidate: 0 },
    });
    const data2 = await res2.json();
    expect(data2.count).toBe(1); // Same render fetch is deduped
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("dedupes dynamic fetch observations within a fetch cache scope", async () => {
    await fetch("https://api.example.com/dynamic?token=secret", {
      cache: "no-store",
    });
    await fetch("https://api.example.com/dynamic?token=secret", {
      cache: "no-store",
    });
    await fetch(new URL("https://api.example.com/other-dynamic"), {
      cache: "no-store",
    });

    const expected = [
      "https://api.example.com/dynamic?token=secret",
      "https://api.example.com/other-dynamic",
    ];
    expect(peekDynamicFetchObservations()).toEqual(expected);
    expect(consumeDynamicFetchObservations()).toEqual(expected);
    expect(peekDynamicFetchObservations()).toEqual([]);
  });

  it("next.revalidate: false caches indefinitely", async () => {
    const res1 = await fetch("https://api.example.com/revfalse", {
      next: { revalidate: false },
    });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const res2 = await fetch("https://api.example.com/revfalse", {
      next: { revalidate: false },
    });
    const data2 = await res2.json();
    expect(data2.count).toBe(1); // Cached indefinitely
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("next.revalidate: false does not mark page output dynamic", async () => {
    await fetch("https://api.example.com/revfalse-dynamic", {
      next: { revalidate: false },
    });
    expect(consumeDynamicUsage()).toBe(false);
  });

  it("no cache or next options bypasses persistent cache but dedupes identical render fetches", async () => {
    const res1 = await fetch("https://api.example.com/passthrough");
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const res2 = await fetch("https://api.example.com/passthrough");
    const data2 = await res2.json();
    expect(data2.count).toBe(1); // Same render fetch is deduped
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("no cache or next options do not dedupe across request scopes", async () => {
    cleanup?.();
    cleanup = null;

    const data1 = await runWithFetchCache(async () => {
      const res = await fetch("https://api.example.com/request-scoped-dedupe");
      return await res.json();
    });
    const data2 = await runWithFetchCache(async () => {
      const res = await fetch("https://api.example.com/request-scoped-dedupe");
      return await res.json();
    });

    expect(data1.count).toBe(1);
    expect(data2.count).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    cleanup = withFetchCache();
  });

  it("does not dedupe ordinary fetches outside a fetch-cache scope", async () => {
    cleanup?.();
    cleanup = null;

    await fetch("https://api.example.com/outside-scope");
    await fetch("https://api.example.com/outside-scope");

    expect(fetchMock).toHaveBeenCalledTimes(2);

    cleanup = withFetchCache();
  });

  it("dedupes identical uncached responses with independent response bodies", async () => {
    const [res1, res2] = await Promise.all([
      fetch("https://api.example.com/body-dedupe"),
      fetch("https://api.example.com/body-dedupe"),
    ]);

    expect(await res1.json()).toEqual({
      url: "https://api.example.com/body-dedupe",
      count: 1,
    });
    expect(await res2.json()).toEqual({
      url: "https://api.example.com/body-dedupe",
      count: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not dedupe uncached fetches with abort signals", async () => {
    const controller = new AbortController();

    await fetch("https://api.example.com/signal-dedupe", { signal: controller.signal });
    await fetch("https://api.example.com/signal-dedupe", { signal: controller.signal });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not dedupe uncached fetches with side-effecting methods", async () => {
    await fetch("https://api.example.com/post-dedupe", { method: "POST", body: "one" });
    await fetch("https://api.example.com/post-dedupe", { method: "POST", body: "one" });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("dedupes uncached fetches across trace header differences only", async () => {
    const [res1, res2] = await Promise.all([
      fetch("https://api.example.com/trace-dedupe", {
        headers: {
          traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
          tracestate: "vendor=a",
        },
      }),
      fetch("https://api.example.com/trace-dedupe", {
        headers: {
          traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-cccccccccccccccc-01",
          tracestate: "vendor=b",
        },
      }),
    ]);

    expect((await res1.json()).count).toBe(1);
    expect((await res2.json()).count).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await fetch("https://api.example.com/trace-dedupe", {
      headers: { "x-custom": "different" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("dedupes identical Request object inputs as the dedupe key source", async () => {
    const [res1, res2] = await Promise.all([
      fetch(new Request("https://api.example.com/req-input-dedupe")),
      fetch(new Request("https://api.example.com/req-input-dedupe")),
    ]);

    expect((await res1.json()).count).toBe(1);
    expect((await res2.json()).count).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("removes failed dedupe entries so a later fetch in the same scope can retry", async () => {
    fetchMock.mockReset();
    fetchMock
      .mockImplementationOnce(async () => {
        throw new Error("network down");
      })
      .mockImplementation(defaultFetchMockImplementation);

    await expect(fetch("https://api.example.com/retry-after-failure")).rejects.toThrow(
      "network down",
    );

    const res = await fetch("https://api.example.com/retry-after-failure");
    expect((await res.json()).url).toBe("https://api.example.com/retry-after-failure");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("releases a request's dedupe entries once its response closes", async () => {
    const ctx = createRequestContext();
    await runWithRequestContext(ctx, () =>
      runWithFetchDedupe(async () => {
        const first = await fetch("https://api.example.com/release-on-close");
        expect((await first.json()).count).toBe(1);
        const deduped = await fetch("https://api.example.com/release-on-close");
        expect((await deduped.json()).count).toBe(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // The render's dedupe map lives on the nested scope runWithFetchDedupe
        // opened, not on the request context the response closes.
        const entries = getRequestContext().currentFetchDedupeEntries;
        expect(entries).not.toBe(ctx.currentFetchDedupeEntries);
        const [retained] = [...entries.values()].flat();
        const retainedBody = retained.response!.body!;
        await closeAfterResponse(ctx);

        // The unread branch kept for future callers is cancelled and dropped.
        expect(retained.response).toBeNull();
        expect(entries.size).toBe(0);
        await expect(retainedBody.getReader().read()).resolves.toEqual({
          done: true,
          value: undefined,
        });

        // Work that outlives the response, like after(), is not memoized.
        const afterClose = await fetch("https://api.example.com/release-on-close");
        expect((await afterClose.json()).count).toBe(2);
        expect(entries.size).toBe(0);
      }),
    );
  });

  it("keeps no dedupe entries after a fully buffered response is returned", async () => {
    const ctx = createRequestContext();
    await runWithRequestContext(ctx, () =>
      runWithFetchDedupe(async () => {
        const first = await fetch("https://api.example.com/release-buffered");
        expect((await first.json()).count).toBe(1);
        const entries = getRequestContext().currentFetchDedupeEntries;

        // A fully buffered body with no after() work skips close tracking, so
        // the response never reports closing.
        const response = markFullyBufferedBody(new Response("done"));
        expect(closeAfterResponseWithBody(response, ctx)).toBe(response);
        expect(ctx.afterContext.responseClosed).toBe(false);
        expect(entries.size).toBe(0);

        // A continuation still in the request's context keeps nothing either.
        const later = await fetch("https://api.example.com/release-buffered");
        expect((await later.json()).count).toBe(2);
        const again = await fetch("https://api.example.com/release-buffered");
        expect((await again.json()).count).toBe(3);
        expect(entries.size).toBe(0);
        expect(ctx.afterContext.fetchDedupeMaps).toBeNull();
      }),
    );
  });

  it("shares a fetch pending at release with the callers that joined it", async () => {
    let resolveFirst!: (response: Response) => void;
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((resolve) => (resolveFirst = resolve)),
    );
    const ctx = createRequestContext();
    await runWithRequestContext(ctx, () =>
      runWithFetchDedupe(async () => {
        const first = fetch("https://api.example.com/release-while-waiting");
        const waiters = [
          fetch("https://api.example.com/release-while-waiting"),
          fetch("https://api.example.com/release-while-waiting"),
        ];
        // Let every call join the entry before the response closes.
        await new Promise((resolve) => setTimeout(resolve, 0));
        const entries = getRequestContext().currentFetchDedupeEntries;
        const [entry] = [...entries.values()].flat();
        expect(entry.waiters).toBe(2);
        await closeAfterResponse(ctx);
        expect(entries.size).toBe(0);
        resolveFirst(new Response("first"));

        expect(await (await first).text()).toBe("first");
        for (const waiter of waiters) expect(await (await waiter).text()).toBe("first");
        expect(fetchMock).toHaveBeenCalledTimes(1);
        // The last waiter took the kept branch: nothing outlives the callers.
        expect(entry.waiters).toBe(0);
        expect(entry.response).toBeNull();
      }),
    );
  });

  it("dedupes a Request input without calling its own clone()", async () => {
    const request = new Request("https://api.example.com/request-clone-override");
    request.clone = () => {
      throw new Error("clone() called");
    };
    const [res1, res2] = await Promise.all([fetch(request), fetch(request)]);

    expect((await res1.json()).count).toBe(1);
    expect((await res2.json()).count).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not dedupe Request inputs that differ in non-trace headers", async () => {
    const [res1, res2] = await Promise.all([
      fetch(
        new Request("https://api.example.com/req-input-headers", {
          headers: { "x-variant": "a" },
        }),
      ),
      fetch(
        new Request("https://api.example.com/req-input-headers", {
          headers: { "x-variant": "b" },
        }),
      ),
    ]);

    expect((await res1.json()).count).toBe(1);
    expect((await res2.json()).count).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // ── Tag-based invalidation ──────────────────────────────────────────

  it.each([
    { label: "oversized tags only", tags: ["a".repeat(257)], cached: false },
    { label: "non-string tags only", tags: [null, undefined], cached: false },
    { label: "mixed valid and invalid tags", tags: ["posts", "a".repeat(257)], cached: true },
  ])("uses valid tags to decide cacheability for $label", async ({ tags, cached }) => {
    const init = { next: { tags: tags as unknown as string[] } };
    const first = await fetch("https://api.example.com/validated-tags-only", init);
    expect((await first.json()).count).toBe(1);
    expect(getCollectedFetchTags()).toEqual(cached ? ["posts"] : []);

    startNewFetchCacheScope();
    const second = await fetch("https://api.example.com/validated-tags-only", init);
    expect((await second.json()).count).toBe(cached ? 1 : 2);
    expect(fetchMock).toHaveBeenCalledTimes(cached ? 1 : 2);
  });

  it("tags-only fetch inherits the active route revalidate", async () => {
    setCurrentFetchRevalidate(60);

    await fetch("https://api.example.com/route-revalidate", {
      next: { tags: ["route-revalidate"] },
    });

    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    const entries = [...store.values()];
    expect(entries).toHaveLength(1);
    expect(entries[0].value).toMatchObject({
      kind: "FETCH",
      revalidate: 60,
      tags: ["route-revalidate"],
    });
  });

  it("explicit fetch revalidate overrides the active route revalidate", async () => {
    setCurrentFetchRevalidate(60);

    await fetch("https://api.example.com/explicit-fetch-revalidate", {
      next: { revalidate: 5, tags: ["explicit-fetch-revalidate"] },
    });

    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    expect([...store.values()][0].value.revalidate).toBe(5);
  });

  it("tags-only fetch inherits an earlier shorter explicit fetch revalidate", async () => {
    setCurrentFetchRevalidate(60);

    await fetch("https://api.example.com/shorter-explicit-revalidate", {
      next: { revalidate: 5 },
    });
    await fetch("https://api.example.com/inherit-shorter-revalidate", {
      next: { tags: ["inherit-shorter-revalidate"] },
    });

    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    const revalidateByUrl = new Map(
      [...store.values()].map((entry) => [entry.value.data.url, entry.value.revalidate]),
    );
    expect(revalidateByUrl).toEqual(
      new Map([
        ["https://api.example.com/shorter-explicit-revalidate", 5],
        ["https://api.example.com/inherit-shorter-revalidate", 5],
      ]),
    );
  });

  it("tags-only fetch is uncached after an earlier zero revalidate fetch", async () => {
    setCurrentFetchRevalidate(60);

    await fetch("https://api.example.com/zero-explicit-revalidate", {
      next: { revalidate: 0 },
    });
    await fetch("https://api.example.com/inherit-zero-revalidate", {
      next: { tags: ["inherit-zero-revalidate"] },
    });

    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    expect(store).toHaveLength(0);
    expect(consumeDynamicUsage()).toBe(true);
  });

  it("force-static preserves the route revalidate after a zero revalidate fetch", async () => {
    setHeadersContext({
      cookies: new Map(),
      forceStatic: true,
      headers: new Headers(),
    });
    try {
      setCurrentFetchRevalidate(60);

      await fetch("https://api.example.com/force-static-zero-revalidate", {
        next: { revalidate: 0 },
      });
      await fetch("https://api.example.com/force-static-route-revalidate", {
        next: { tags: ["force-static-route-revalidate"] },
      });

      const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
      const store = (handler as any).store as Map<string, any>;
      expect([...store.values()][0].value.revalidate).toBe(60);
      expect(consumeDynamicUsage()).toBe(false);
    } finally {
      setHeadersContext(null);
    }
  });

  it("explicit indefinite fetch caching overrides the active route revalidate", async () => {
    setCurrentFetchRevalidate(60);

    await fetch("https://api.example.com/revalidate-false", {
      next: { revalidate: false, tags: ["revalidate-false"] },
    });
    await fetch("https://api.example.com/force-cache", {
      cache: "force-cache",
      next: { tags: ["force-cache"] },
    });

    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    expect([...store.values()].map((entry) => entry.value.revalidate)).toEqual([
      31_536_000, 31_536_000,
    ]);
  });

  // Next.js only lowers the page's revalidate for a fetch whose own
  // `next.revalidate` is a number below it (server/lib/patch-fetch.ts). A
  // cached fetch without one is stored for a year but leaves a
  // `revalidate = false` page indefinite.
  it.each<{ name: string; init?: RequestInit; fetchCacheMode?: "default-cache" | "force-cache" }>([
    { name: "force-cache", init: { cache: "force-cache" } },
    { name: "revalidate: false", init: { next: { revalidate: false } } },
    { name: "tags only", init: { next: { tags: ["tags-only"] } } },
    { name: "fetchCache = force-cache", fetchCacheMode: "force-cache" },
    { name: "fetchCache = default-cache", fetchCacheMode: "default-cache" },
  ])(
    "a cached fetch with $name leaves an indefinite page lifetime unset",
    async ({ init, fetchCacheMode }) => {
      await runWithRequestContext(createRequestContext(), async () => {
        setCurrentFetchRevalidate(Infinity);
        if (fetchCacheMode) setCurrentFetchCacheMode(fetchCacheMode);

        await fetch("https://api.example.com/indefinite-page-lifetime", init);

        const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
        const store = (handler as any).store as Map<string, any>;
        expect([...store.values()].map((entry) => entry.value.revalidate)).toEqual([31_536_000]);
        expect(_peekRequestScopedCacheLife()).toBeNull();
      });
    },
  );

  it("a tags-only fetch leaves the page lifetime to the route revalidate it inherits", async () => {
    await runWithRequestContext(createRequestContext(), async () => {
      setCurrentFetchRevalidate(60);

      await fetch("https://api.example.com/tags-only-route-lifetime", {
        next: { tags: ["tags-only-route-lifetime"] },
      });

      const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
      const store = (handler as any).store as Map<string, any>;
      expect([...store.values()].map((entry) => entry.value.revalidate)).toEqual([60]);
      expect(_peekRequestScopedCacheLife()).toBeNull();
    });
  });

  it.each<{ name: string; init: RequestInit }>([
    { name: "next.revalidate", init: { next: { revalidate: 60 } } },
    {
      name: "force-cache and next.revalidate",
      init: { cache: "force-cache", next: { revalidate: 60 } },
    },
  ])("a cached fetch with $name sets the page lifetime", async ({ init }) => {
    await runWithRequestContext(createRequestContext(), async () => {
      setCurrentFetchRevalidate(Infinity);

      await fetch("https://api.example.com/finite-page-lifetime", init);

      expect(_peekRequestScopedCacheLife()).toEqual({ revalidate: 60 });
    });
  });

  it("resets the active route revalidate between fetch-cache scopes", async () => {
    setCurrentFetchRevalidate(60);
    cleanup?.();
    cleanup = withFetchCache();

    await fetch("https://api.example.com/no-route-revalidate", {
      next: { tags: ["no-route-revalidate"] },
    });

    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    expect([...store.values()][0].value.revalidate).toBe(31_536_000);
  });

  it("tags-only fetch is uncached when the active route revalidate is zero", async () => {
    setCurrentFetchRevalidate(0);

    await fetch("https://api.example.com/zero-route-revalidate", {
      next: { tags: ["zero-route-revalidate"] },
    });

    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    expect(store).toHaveLength(0);
    expect(consumeDynamicUsage()).toBe(true);
  });

  it("isolates active route revalidate across concurrent fetch-cache scopes", async () => {
    cleanup?.();
    cleanup = null;

    await Promise.all([
      runWithFetchCache(async () => {
        setCurrentFetchRevalidate(10);
        await Promise.resolve();
        await fetch("https://api.example.com/concurrent-route-a", {
          next: { tags: ["concurrent-route-a"] },
        });
      }),
      runWithFetchCache(async () => {
        setCurrentFetchRevalidate(20);
        await Promise.resolve();
        await fetch("https://api.example.com/concurrent-route-b", {
          next: { tags: ["concurrent-route-b"] },
        });
      }),
    ]);

    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    const revalidateByUrl = new Map(
      [...store.values()].map((entry) => [entry.value.data.url, entry.value.revalidate]),
    );
    expect(revalidateByUrl).toEqual(
      new Map([
        ["https://api.example.com/concurrent-route-a", 10],
        ["https://api.example.com/concurrent-route-b", 20],
      ]),
    );

    cleanup = withFetchCache();
  });

  it("next.tags caches and revalidateTag invalidates", async () => {
    const res1 = await fetch("https://api.example.com/posts", {
      next: { tags: ["posts"] },
    });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    // Cached
    const res2 = await fetch("https://api.example.com/posts", {
      next: { tags: ["posts"] },
    });
    const data2 = await res2.json();
    expect(data2.count).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Invalidate via tag
    await Promise.resolve(revalidateTag("posts"));
    startNewFetchCacheScope();

    // Should re-fetch after tag invalidation
    const res3 = await fetch("https://api.example.com/posts", {
      next: { tags: ["posts"] },
    });
    const data3 = await res3.json();
    expect(data3.count).toBe(2); // Fresh fetch
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("revalidateTag only invalidates matching tags", async () => {
    // Cache two different tagged fetches
    await fetch("https://api.example.com/posts-tag", {
      next: { tags: ["posts"] },
    });
    await fetch("https://api.example.com/users-tag", {
      next: { tags: ["users"] },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Invalidate only "posts"
    await Promise.resolve(revalidateTag("posts"));
    startNewFetchCacheScope();

    // Posts should re-fetch
    const postRes = await fetch("https://api.example.com/posts-tag", {
      next: { tags: ["posts"] },
    });
    const postData = await postRes.json();
    expect(postData.count).toBe(3); // Fresh fetch (count continues from 2)

    // Users should still be cached
    const userRes = await fetch("https://api.example.com/users-tag", {
      next: { tags: ["users"] },
    });
    const userData = await userRes.json();
    expect(userData.count).toBe(2); // Still the cached version
    expect(fetchMock).toHaveBeenCalledTimes(3); // Only posts re-fetched
  });

  it("bypasses a stored tagged fetch while its request-local invalidation is pending", async () => {
    const previousHandler = getCacheHandler();
    let markInvalidationStarted!: () => void;
    const invalidationStarted = new Promise<void>((resolve) => {
      markInvalidationStarted = resolve;
    });
    let releaseInvalidation!: () => void;
    const invalidationGate = new Promise<void>((resolve) => {
      releaseInvalidation = resolve;
    });

    let getCalls = 0;
    setCacheHandler({
      async get() {
        getCalls++;
        if (getCalls === 1) return null;
        return {
          lastModified: Date.now(),
          value: {
            kind: "FETCH",
            data: {
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ count: 1 }),
              url: "https://api.example.com/pending-tag",
            },
            tags: ["posts"],
            revalidate: 60,
          },
        };
      },
      async set() {},
      async revalidateTag() {
        markInvalidationStarted();
        await invalidationGate;
      },
    });

    try {
      await runWithRequestContext(createRequestContext(), () =>
        runWithFetchDedupe(async () => {
          const initialResponse = await fetch("https://api.example.com/pending-tag", {
            next: { revalidate: 60, tags: ["posts"] },
          });
          expect((await initialResponse.json()).count).toBe(1);

          expect(revalidateTag("posts", { expire: 0 })).toBeUndefined();
          await invalidationStarted;

          // The current call deliberately omits `next.tags`: the stored entry's
          // tags must reject it and bypass the pre-invalidation request dedupe.
          const response = await fetch("https://api.example.com/pending-tag", {
            next: { revalidate: 60 },
          });
          expect((await response.json()).count).toBe(2);
          expect(fetchMock).toHaveBeenCalledTimes(2);
        }),
      );
    } finally {
      releaseInvalidation();
      setCacheHandler(previousHandler);
    }
  });

  // ── TTL expiry (stale-while-revalidate) ─────────────────────────────

  it("returns stale data after TTL expires and triggers background refetch", async () => {
    await inOrdinaryAppRequest(async () => {
      const res1 = await fetch("https://api.example.com/stale-test", {
        next: { revalidate: 1 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      // Manually expire the cache entry (key is a SHA-256 hash, find it dynamically)
      const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
      const store = (handler as any).store as Map<string, any>;
      for (const [, entry] of store) {
        entry.revalidateAt = Date.now() - 1000; // Expired 1 second ago
      }
      startNewFetchCacheScope();
      const get = vi.spyOn(handler, "get");
      const set = vi.spyOn(handler, "set");

      // Should return stale data immediately
      const res2 = await fetch("https://api.example.com/stale-test", {
        next: { revalidate: 1 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(1); // Stale data (same as first fetch)

      // Wait for background refetch
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fetchMock).toHaveBeenCalledTimes(2); // Original + background refetch
      // The refresh tells the handler which stale entry it replaces.
      const staleEntry = await get.mock.results[0]?.value;
      expect(staleEntry).toMatchObject({ cacheState: "stale" });
      expect(set).toHaveBeenCalledOnce();
      expect(set.mock.calls[0]?.[2]?.staleEntry).toBe(staleEntry);
    });
  });

  it("refreshes stale fetch entries in the foreground in a request that persists its output", async () => {
    const res1 = await fetch("https://api.example.com/foreground-stale", {
      next: { revalidate: 1 },
    });
    expect((await res1.json()).count).toBe(1);

    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    for (const [, entry] of store) {
      entry.revalidateAt = Date.now() - 1000;
    }
    startNewFetchCacheScope();
    const get = vi.spyOn(handler, "get");
    const set = vi.spyOn(handler, "set");

    await runWithRequestContext(createRequestContext(), async () => {
      const res2 = await fetch("https://api.example.com/foreground-stale", {
        next: { revalidate: 1 },
      });
      expect((await res2.json()).count).toBe(2);
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const staleEntry = await get.mock.results[0]?.value;
    expect(staleEntry).toMatchObject({ cacheState: "stale" });
    // The write finishes after the reader gets the response, as on a miss.
    await vi.waitFor(() => expect(set).toHaveBeenCalledOnce());
    expect(set.mock.calls[0]?.[2]?.staleEntry).toBe(staleEntry);
  });

  // Ported from Next.js's patch-fetch: a foreground refresh of a stale entry is
  // kept in `workStore.pendingRevalidates[cacheKey]`, so concurrent reads in the
  // same render wait on it instead of hitting the origin again.
  it("shares one foreground refresh among concurrent reads of a stale entry in a request", async () => {
    await fetch("https://api.example.com/foreground-concurrent", { next: { revalidate: 1 } });

    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    for (const [, entry] of store) {
      entry.revalidateAt = Date.now() - 1000;
    }
    startNewFetchCacheScope();
    const set = vi.spyOn(handler, "set");
    // Hold the refresh in flight until every read has looked up the stale entry.
    let releaseUpstream!: () => void;
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });
    fetchMock.mockImplementation(async (input, init) => {
      await upstreamGate;
      return defaultFetchMockImplementation(input, init);
    });
    const get = vi.spyOn(handler, "get");

    const reads = runWithRequestContext(createRequestContext(), () =>
      Promise.all(
        Array.from({ length: 3 }, async () => {
          const response = await fetch("https://api.example.com/foreground-concurrent", {
            next: { revalidate: 1 },
          });
          return ((await response.json()) as { count: number }).count;
        }),
      ),
    );
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    await Promise.all(get.mock.results.map((result) => result.value));
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseUpstream();
    const bodies = await reads;

    expect(bodies).toEqual([2, 2, 2]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(set).toHaveBeenCalledOnce());

    // The shared refresh is released once it settles: a later stale read in
    // another request refreshes again.
    for (const [, entry] of store) {
      entry.revalidateAt = Date.now() - 1000;
    }
    startNewFetchCacheScope();
    await runWithRequestContext(createRequestContext(), async () => {
      const response = await fetch("https://api.example.com/foreground-concurrent", {
        next: { revalidate: 1 },
      });
      expect(((await response.json()) as { count: number }).count).toBe(3);
    });
  });

  it("keeps a null body on a foreground-refreshed HEAD response", async () => {
    fetchMock.mockImplementation(async () => new Response(null, { status: 200 }));
    await fetch("https://api.example.com/foreground-head", {
      method: "HEAD",
      next: { revalidate: 1 },
    });

    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    for (const [, entry] of store) {
      entry.revalidateAt = Date.now() - 1000;
    }
    startNewFetchCacheScope();

    await runWithRequestContext(createRequestContext(), async () => {
      const response = await fetch("https://api.example.com/foreground-head", {
        method: "HEAD",
        next: { revalidate: 1 },
      });
      expect(response.status).toBe(200);
      expect(response.body).toBeNull();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // Next.js's patch-fetch doesn't pass the caller's signal to a stale
  // revalidation (`doOriginalFetch(true)` in server/lib/patch-fetch.ts).
  it("doesn't let one reader's abort signal cancel a shared foreground refresh", async () => {
    await fetch("https://api.example.com/foreground-signal", { next: { revalidate: 1 } });

    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    for (const [, entry] of store) {
      entry.revalidateAt = Date.now() - 1000;
    }
    startNewFetchCacheScope();
    let releaseUpstream!: () => void;
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });
    const upstreamSignals: Array<AbortSignal | null | undefined> = [];
    fetchMock.mockImplementation(async (input, init) => {
      upstreamSignals.push(init?.signal ?? (input instanceof Request ? input.signal : undefined));
      await upstreamGate;
      return defaultFetchMockImplementation(input, init);
    });
    const get = vi.spyOn(handler, "get");
    const controller = new AbortController();

    const reads = runWithRequestContext(createRequestContext(), () =>
      Promise.all([
        fetch("https://api.example.com/foreground-signal", {
          next: { revalidate: 1 },
          signal: controller.signal,
        }),
        fetch("https://api.example.com/foreground-signal", { next: { revalidate: 1 } }),
      ]),
    );
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await Promise.all(get.mock.results.map((result) => result.value));
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    releaseUpstream();
    const responses = await reads;

    // One origin request, which the first reader's abort didn't reach.
    expect(upstreamSignals).toHaveLength(1);
    expect(upstreamSignals[0]?.aborted).not.toBe(true);
    expect(
      await Promise.all(
        responses.map(async (response) => ((await response.json()) as { count: number }).count),
      ),
    ).toEqual([2, 2]);
  });

  it("a failed foreground fetch refresh still passes the stale entry to the fallback write", async () => {
    await fetch("https://api.example.com/foreground-stale-retry", {
      next: { revalidate: 1 },
    });

    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    for (const [, entry] of store) {
      entry.revalidateAt = Date.now() - 1000;
    }
    startNewFetchCacheScope();
    const get = vi.spyOn(handler, "get");
    const set = vi.spyOn(handler, "set");
    fetchMock.mockRejectedValueOnce(new Error("upstream reset"));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    await runWithRequestContext(createRequestContext(), async () => {
      const res2 = await fetch("https://api.example.com/foreground-stale-retry", {
        next: { revalidate: 1 },
      });
      expect((await res2.json()).count).toBe(2);
    });
    consoleError.mockRestore();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const staleEntry = await get.mock.results[0]?.value;
    expect(staleEntry).toMatchObject({ cacheState: "stale" });
    // The write finishes after the reader gets the response, as on a miss.
    await vi.waitFor(() => expect(set).toHaveBeenCalledOnce());
    expect(set.mock.calls[0]?.[2]?.staleEntry).toBe(staleEntry);
  });

  it("shares a failed foreground refresh's retry instead of retrying per reader", async () => {
    await fetch("https://api.example.com/foreground-concurrent-failure", {
      next: { revalidate: 1 },
    });

    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    for (const [, entry] of store) {
      entry.revalidateAt = Date.now() - 1000;
    }
    startNewFetchCacheScope();
    const set = vi.spyOn(handler, "set");
    const get = vi.spyOn(handler, "get");
    let releaseUpstream!: () => void;
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });
    const upstreamError = new Error("upstream down");
    fetchMock.mockImplementation(async () => {
      await upstreamGate;
      throw upstreamError;
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const reads = runWithRequestContext(createRequestContext(), () =>
        Promise.allSettled(
          Array.from({ length: 3 }, () =>
            fetch("https://api.example.com/foreground-concurrent-failure", {
              next: { revalidate: 1 },
            }),
          ),
        ),
      );
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(3));
      await Promise.all(get.mock.results.map((result) => result.value));
      await new Promise((resolve) => setTimeout(resolve, 0));
      releaseUpstream();
      const results = await reads;

      expect(results).toEqual([
        { status: "rejected", reason: upstreamError },
        { status: "rejected", reason: upstreamError },
        { status: "rejected", reason: upstreamError },
      ]);
      // The populating miss, the shared refresh and its one retry.
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(set).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it.each([
    { name: "a Request input's body", initBody: undefined, expected: "request-body" },
    {
      name: "an init body replacing the Request input's",
      initBody: "init-body",
      expected: "init-body",
    },
  ])("resends $name on a failed foreground refresh's retry", async ({ initBody, expected }) => {
    const seenBodies: string[] = [];
    let failNext = false;
    fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const body = await new Request(input, init).text();
      seenBodies.push(body);
      if (failNext) {
        failNext = false;
        throw new Error("upstream reset");
      }
      return defaultFetchMockImplementation(input, init);
    });
    const makeRequest = () =>
      new Request("https://api.example.com/foreground-retry-body", {
        method: "POST",
        body: "request-body",
        headers: { "content-type": "text/plain" },
      });
    const makeInit = (): RequestInit & { next: { revalidate: number } } => ({
      ...(initBody === undefined ? {} : { body: initBody }),
      next: { revalidate: 1 },
    });

    await fetch(makeRequest(), makeInit());
    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    for (const [, entry] of store) {
      entry.revalidateAt = Date.now() - 1000;
    }
    startNewFetchCacheScope();
    seenBodies.length = 0;
    failNext = true;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await runWithRequestContext(createRequestContext(), async () => {
        const response = await fetch(makeRequest(), makeInit());
        expect(((await response.json()) as { count: number }).count).toBe(2);
      });
    } finally {
      consoleError.mockRestore();
    }
    // The failed attempt and its retry each sent the request's body.
    expect(seenBodies).toEqual([expected, expected]);
  });

  function expireAllFetchEntries(): void {
    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    for (const [, entry] of store) {
      entry.revalidateAt = Date.now() - 1000;
    }
    startNewFetchCacheScope();
  }

  it("refreshes a GET Request input that its init turns into a POST with a body", async () => {
    const seen: string[] = [];
    fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      seen.push(`${request.method} ${await request.text()}`);
      return defaultFetchMockImplementation(input, init);
    });
    const read = () =>
      fetch(new Request("https://api.example.com/foreground-method-override"), {
        method: "POST",
        body: "init-body",
        next: { revalidate: 1 },
      });

    await read();
    expireAllFetchEntries();
    seen.length = 0;
    await runWithRequestContext(createRequestContext(), async () => {
      expect(((await (await read()).json()) as { count: number }).count).toBe(2);
    });
    expect(seen).toEqual(["POST init-body"]);
  });

  // An App page regeneration memoizes its fetches (`runWithFetchDedupe`), so the
  // refresh then gets a memoized clone of the origin response.
  it.each([
    { name: "", memoized: false },
    { name: " with fetch memoization", memoized: true },
  ])(
    "keeps a redirected origin response's redirected flag for every reader of a foreground refresh$name",
    async ({ memoized }) => {
      await fetch("https://api.example.com/foreground-redirected", { next: { revalidate: 1 } });
      expireAllFetchEntries();
      let releaseUpstream!: () => void;
      const upstreamGate = new Promise<void>((resolve) => {
        releaseUpstream = resolve;
      });
      fetchMock.mockImplementation(async (input, init) => {
        await upstreamGate;
        const response = await defaultFetchMockImplementation(input, init);
        Object.defineProperty(response, "redirected", { value: true });
        return response;
      });
      const get = vi.spyOn(getCacheHandler() as InstanceType<typeof MemoryCacheHandler>, "get");

      const readAll = () =>
        Promise.all(
          Array.from({ length: 2 }, () =>
            fetch("https://api.example.com/foreground-redirected", { next: { revalidate: 1 } }),
          ),
        );
      const reads = runWithRequestContext(createRequestContext(), () =>
        memoized ? runWithFetchDedupe(readAll) : readAll(),
      );
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
      await Promise.all(get.mock.results.map((result) => result.value));
      await new Promise((resolve) => setTimeout(resolve, 0));
      releaseUpstream();
      const responses = await reads;

      expect(responses.map((response) => response.redirected)).toEqual([true, true]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  // A Pages API route has no request-scoped fetch state.
  it("shares one foreground refresh among concurrent stale reads with no request scope", async () => {
    await fetch("https://api.example.com/foreground-no-scope", { next: { revalidate: 1 } });
    expireAllFetchEntries();
    cleanup?.();
    cleanup = null;
    let releaseUpstream!: () => void;
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });
    fetchMock.mockImplementation(async (input, init) => {
      await upstreamGate;
      return defaultFetchMockImplementation(input, init);
    });
    const get = vi.spyOn(getCacheHandler() as InstanceType<typeof MemoryCacheHandler>, "get");

    const reads = Promise.all(
      Array.from({ length: 3 }, async () => {
        const response = await fetch("https://api.example.com/foreground-no-scope", {
          next: { revalidate: 1 },
        });
        return ((await response.json()) as { count: number }).count;
      }),
    );
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    await Promise.all(get.mock.results.map((result) => result.value));
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseUpstream();

    expect(await reads).toEqual([2, 2, 2]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // Only Date is faked, so no timer fires: on Workers a timer set by the request
  // that starts the refresh is canceled along with that request.
  it("lets later reads with no request scope refresh again once a refresh whose body never ends passes its deadline", async () => {
    const url = "https://api.example.com/foreground-no-scope-hung-body";
    await fetch(url, { next: { revalidate: 1 } });
    expireAllFetchEntries();
    cleanup?.();
    cleanup = null;
    let closeBody!: () => void;
    fetchMock.mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("partial"));
              closeBody = () => controller.close();
            },
          }),
        ),
    );
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // The reader that starts the refresh gets the open origin response.
      const first = await fetch(url, { next: { revalidate: 1 } });
      expect(first.status).toBe(200);

      // A read before the timeout shares the refresh, still waiting on the body.
      const get = vi.spyOn(getCacheHandler() as InstanceType<typeof MemoryCacheHandler>, "get");
      let joinedSettled = false;
      const joined = fetch(url, { next: { revalidate: 1 } }).finally(() => {
        joinedSettled = true;
      });
      await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
      await get.mock.results[0]?.value;
      await flush();
      expect(joinedSettled).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      vi.setSystemTime(Date.now() + 60_000);
      fetchMock.mockImplementation(defaultFetchMockImplementation);
      const later = await fetch(url, { next: { revalidate: 1 } });
      expect(((await later.json()) as { count: number }).count).toBe(2);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // Evicting the slot doesn't cut off the readers already holding it.
      closeBody();
      expect(await first.text()).toBe("partial");
      expect(await (await joined).text()).toBe("partial");

      // The timed-out refresh finishing late doesn't overwrite the newer entry.
      const cachedAfter = await fetch(url, { next: { revalidate: 1 } });
      expect(((await cachedAfter.json()) as { count: number }).count).toBe(2);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a replacing refresh's value when the write of the refresh it replaced lands later", async () => {
    const url = "https://api.example.com/foreground-no-scope-late-write";
    await fetch(url, { next: { revalidate: 1 } });
    expireAllFetchEntries();
    cleanup?.();
    cleanup = null;
    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const originalSet = handler.set.bind(handler);
    let releaseFirstWrite!: () => void;
    const firstWriteGate = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    // The first refresh's write is slow to land.
    const set = vi.spyOn(handler, "set").mockImplementationOnce(async (...args) => {
      await firstWriteGate;
      return originalSet(...args);
    });
    const readCount = async () =>
      ((await (await fetch(url, { next: { revalidate: 1 } })).json()) as { count: number }).count;

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      // The first refresh has the whole body and starts its write.
      expect(await readCount()).toBe(2);
      await vi.waitFor(() => expect(set).toHaveBeenCalledOnce());

      // Past its deadline a later read replaces it, and stores its value first.
      vi.advanceTimersByTime(60_000);
      expect(await readCount()).toBe(3);
      await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(2));
      await set.mock.results[1]?.value;

      // The first write lands last, with the older value; the newer one is
      // stored again after it.
      releaseFirstWrite();
      await set.mock.results[0]?.value;
      await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(3));
      await set.mock.results[2]?.value;
      expect(await readCount()).toBe(3);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the newest refresh's value when a refresh still waiting to store its value again is replaced", async () => {
    const url = "https://api.example.com/foreground-no-scope-late-write-third";
    await fetch(url, { next: { revalidate: 1 } });
    expireAllFetchEntries();
    cleanup?.();
    cleanup = null;
    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const originalSet = handler.set.bind(handler);
    let releaseFirstWrite!: () => void;
    const firstWriteGate = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    const set = vi.spyOn(handler, "set").mockImplementationOnce(async (...args) => {
      await firstWriteGate;
      return originalSet(...args);
    });
    const readCount = async () =>
      ((await (await fetch(url, { next: { revalidate: 1 } })).json()) as { count: number }).count;
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      // A: its write is held.
      expect(await readCount()).toBe(2);
      await vi.waitFor(() => expect(set).toHaveBeenCalledOnce());

      // B replaces A past its deadline and stores its value, then still has to
      // store it again after A's write.
      vi.advanceTimersByTime(60_000);
      expect(await readCount()).toBe(3);
      await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(2));
      await set.mock.results[1]?.value;
      await flush();

      // B's entry goes stale, and C refreshes it before A's write lands.
      vi.advanceTimersByTime(2_000);
      expect(await readCount()).toBe(4);
      await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(3));
      await set.mock.results[2]?.value;

      // A lands; C, not B, stores its value again after it.
      releaseFirstWrite();
      await set.mock.results[0]?.value;
      await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(4));
      await set.mock.results[3]?.value;
      await flush();
      expect(set).toHaveBeenCalledTimes(4);
      expect(await readCount()).toBe(4);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a replaced refresh's second write when the refresh replacing it stores nothing", async () => {
    const url = "https://api.example.com/foreground-no-scope-late-write-uncacheable";
    await fetch(url, { next: { revalidate: 1 } });
    expireAllFetchEntries();
    cleanup?.();
    cleanup = null;
    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    const originalSet = handler.set.bind(handler);
    let releaseFirstWrite!: () => void;
    const firstWriteGate = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    const set = vi.spyOn(handler, "set").mockImplementationOnce(async (...args) => {
      await firstWriteGate;
      return originalSet(...args);
    });
    const readCount = async () =>
      ((await (await fetch(url, { next: { revalidate: 1 } })).json()) as { count: number }).count;
    const cachedCount = () => {
      const [entry] = [...store.values()];
      return (
        JSON.parse(Buffer.from(entry.value.data.body, "base64").toString()) as {
          count: number;
        }
      ).count;
    };
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      // A: its write is held.
      expect(await readCount()).toBe(2);
      await vi.waitFor(() => expect(set).toHaveBeenCalledOnce());

      // B replaces A past its deadline and stores its value, then still has to
      // store it again after A's write.
      vi.advanceTimersByTime(60_000);
      expect(await readCount()).toBe(3);
      await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(2));
      await set.mock.results[1]?.value;
      await flush();

      // B's entry goes stale, and C replaces it, but C's origin answers with
      // a response that isn't cached.
      vi.advanceTimersByTime(2_000);
      fetchMock.mockImplementationOnce(async () => new Response("unavailable", { status: 503 }));
      const uncacheable = await fetch(url, { next: { revalidate: 1 } });
      expect(uncacheable.status).toBe(503);
      expect(await uncacheable.text()).toBe("unavailable");
      await flush();
      expect(set).toHaveBeenCalledTimes(2);

      // A lands with the older value; B still stores its value again after it.
      releaseFirstWrite();
      await set.mock.results[0]?.value;
      await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(3));
      await set.mock.results[2]?.value;
      await flush();
      expect(cachedCount()).toBe(3);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a newer refresh's value when the refresh before it failed while an older rewrite was pending", async () => {
    const url = "https://api.example.com/foreground-no-scope-late-write-rejected";
    await fetch(url, { next: { revalidate: 1 } });
    expireAllFetchEntries();
    cleanup?.();
    cleanup = null;
    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    const originalSet = handler.set.bind(handler);
    let releaseFirstWrite!: () => void;
    const firstWriteGate = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    const set = vi.spyOn(handler, "set").mockImplementationOnce(async (...args) => {
      await firstWriteGate;
      return originalSet(...args);
    });
    const readCount = async () =>
      ((await (await fetch(url, { next: { revalidate: 1 } })).json()) as { count: number }).count;
    const cachedCount = () => {
      const [entry] = [...store.values()];
      return (
        JSON.parse(Buffer.from(entry.value.data.body, "base64").toString()) as {
          count: number;
        }
      ).count;
    };
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      // A: its write is held.
      expect(await readCount()).toBe(2);
      await vi.waitFor(() => expect(set).toHaveBeenCalledOnce());

      // B replaces A past its deadline and stores its value, then still has to
      // store it again after A's write.
      vi.advanceTimersByTime(60_000);
      expect(await readCount()).toBe(3);
      await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(2));
      await set.mock.results[1]?.value;
      await flush();

      // B's entry goes stale, and C replaces it, but both of C's origin
      // attempts fail.
      vi.advanceTimersByTime(2_000);
      const upstreamError = new Error("upstream down");
      fetchMock
        .mockImplementationOnce(async () => {
          throw upstreamError;
        })
        .mockImplementationOnce(async () => {
          throw upstreamError;
        });
      await expect(fetch(url, { next: { revalidate: 1 } })).rejects.toBe(upstreamError);
      await flush();
      expect(set).toHaveBeenCalledTimes(2);

      // D refreshes the still-stale entry and stores the newest value.
      expect(await readCount()).toBe(4);
      await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(3));
      await set.mock.results[2]?.value;

      // A lands with the oldest value; D, not B, stores its value again after it.
      releaseFirstWrite();
      await set.mock.results[0]?.value;
      await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(4));
      await set.mock.results[3]?.value;
      await flush();
      expect(set).toHaveBeenCalledTimes(4);
      expect(cachedCount()).toBe(4);
      expect(fetchMock).toHaveBeenCalledTimes(6);
    } finally {
      vi.useRealTimers();
      consoleError.mockRestore();
    }
  });

  it("gives readers that joined a foreground refresh its response while its cache write is still running", async () => {
    const url = "https://api.example.com/foreground-concurrent-held-write";
    await fetch(url, { next: { revalidate: 1 } });
    expireAllFetchEntries();
    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const originalSet = handler.set.bind(handler);
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    // The refresh's write doesn't land until the end of the test.
    const set = vi.spyOn(handler, "set").mockImplementationOnce(async (...args) => {
      await writeGate;
      return originalSet(...args);
    });
    let releaseUpstream!: () => void;
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });
    fetchMock.mockImplementation(async (input, init) => {
      await upstreamGate;
      return defaultFetchMockImplementation(input, init);
    });
    const get = vi.spyOn(handler, "get");

    try {
      const reads = runWithRequestContext(createRequestContext(), () =>
        Promise.all(
          Array.from({ length: 3 }, async () => {
            const response = await fetch(url, { next: { revalidate: 1 } });
            return ((await response.json()) as { count: number }).count;
          }),
        ),
      );
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(3));
      await Promise.all(get.mock.results.map((result) => result.value));
      await new Promise((resolve) => setTimeout(resolve, 0));
      releaseUpstream();

      expect(await reads).toEqual([2, 2, 2]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(set).toHaveBeenCalledOnce();
    } finally {
      releaseWrite();
    }
    await set.mock.results[0]?.value;
  });

  it("returns a foreground refresh's response to its reader before the body ends", async () => {
    await fetch("https://api.example.com/foreground-streaming-error", {
      next: { revalidate: 1 },
    });
    expireAllFetchEntries();
    let closeBody!: () => void;
    fetchMock.mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("partial "));
              closeBody = () => {
                controller.enqueue(new TextEncoder().encode("error"));
                controller.close();
              };
            },
          }),
          { status: 500 },
        ),
    );

    await runWithRequestContext(createRequestContext(), async () => {
      // Resolves while the origin body is still open.
      const response = await fetch("https://api.example.com/foreground-streaming-error", {
        next: { revalidate: 1 },
      });
      expect(response.status).toBe(500);
      closeBody();
      expect(await response.text()).toBe("partial error");
    });
  });

  it("a miss passes the token its read was given to the write filling it", async () => {
    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const get = vi.spyOn(handler, "get");
    const set = vi.spyOn(handler, "set");

    await fetch("https://api.example.com/miss-fill", { next: { revalidate: 60 } });
    await vi.waitFor(() => expect(set).toHaveBeenCalledOnce());

    const cacheRead = get.mock.calls[0]?.[1]?.cacheRead;
    expect(cacheRead).toBeTypeOf("object");
    expect(set.mock.calls[0]?.[2]?.cacheRead).toBe(cacheRead);
  });

  it("foreground fetch refresh treats a shorter current revalidate as stale", async () => {
    const res1 = await fetch("https://api.example.com/foreground-shorter-revalidate", {
      next: { revalidate: 60 },
    });
    expect((await res1.json()).count).toBe(1);

    const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
    const store = (handler as any).store as Map<string, any>;
    for (const [, entry] of store) {
      entry.lastModified = Date.now() - 2_000;
      entry.revalidateAt = Date.now() + 58_000;
    }
    startNewFetchCacheScope();

    await runWithRequestContext(createRequestContext(), async () => {
      const res2 = await fetch("https://api.example.com/foreground-shorter-revalidate", {
        next: { revalidate: 1 },
      });
      expect((await res2.json()).count).toBe(2);
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("refreshes in the background when a shorter current revalidate makes a fetch stale", async () => {
    await inOrdinaryAppRequest(async () => {
      const res1 = await fetch("https://api.example.com/background-shorter-revalidate", {
        next: { revalidate: 60 },
      });
      expect((await res1.json()).count).toBe(1);

      const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
      const store = (handler as any).store as Map<string, any>;
      for (const [, entry] of store) {
        entry.lastModified = Date.now() - 2_000;
        entry.revalidateAt = Date.now() + 58_000;
      }
      startNewFetchCacheScope();

      const res2 = await fetch("https://api.example.com/background-shorter-revalidate", {
        next: { revalidate: 1 },
      });
      expect((await res2.json()).count).toBe(1);

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  it("does not clone the upstream response body for stale background revalidation", async () => {
    await inOrdinaryAppRequest(async () => {
      const res1 = await fetch("https://api.example.com/background-no-returned-clone", {
        next: { revalidate: 1 },
      });
      expect((await res1.json()).count).toBe(1);

      const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
      const store = (handler as any).store as Map<string, any>;
      for (const [, entry] of store) {
        entry.revalidateAt = Date.now() - 1000;
      }
      startNewFetchCacheScope();

      const cloneSpy = vi.spyOn(Response.prototype, "clone");
      try {
        const res2 = await fetch("https://api.example.com/background-no-returned-clone", {
          next: { revalidate: 1 },
        });
        expect((await res2.json()).count).toBe(1);

        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(cloneSpy).not.toHaveBeenCalled();
      } finally {
        cloneSpy.mockRestore();
      }

      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  it("preserves Request bodies for stale background revalidation", async () => {
    await inOrdinaryAppRequest(async () => {
      const seenBodies: string[] = [];
      fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
        requestCount++;
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const body = input instanceof Request ? await new Request(input, init).text() : "";
        seenBodies.push(body);
        return new Response(JSON.stringify({ url, count: requestCount, body }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });

      const makeRequest = () =>
        new Request("https://api.example.com/stale-request-body", {
          method: "POST",
          body: "request-body-content",
          headers: { "content-type": "text/plain" },
        });

      const res1 = await fetch(makeRequest(), { next: { revalidate: 1 } });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);
      expect(data1.body).toBe("request-body-content");

      const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
      const store = (handler as any).store as Map<string, any>;
      for (const [, entry] of store) {
        entry.revalidateAt = Date.now() - 1000;
      }
      startNewFetchCacheScope();

      const res2 = await fetch(makeRequest(), { next: { revalidate: 1 } });
      const data2 = await res2.json();
      expect(data2.count).toBe(1);
      expect(data2.body).toBe("request-body-content");

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(seenBodies).toEqual(["request-body-content", "request-body-content"]);
    });
  });

  it("registers stale background refetch with waitUntil when ExecutionContext is available", async () => {
    const waitUntilSpy = vi.fn<(p: Promise<unknown>) => void>();
    const mockCtx = { waitUntil: waitUntilSpy };

    await runWithExecutionContext(mockCtx, async () => {
      await inOrdinaryAppRequest(async () => {
        // Populate cache
        const res1 = await fetch("https://api.example.com/waituntil-test", {
          next: { revalidate: 1 },
        });
        expect((await res1.json()).count).toBe(1);

        // Manually expire the entry
        const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
        const store = (handler as any).store as Map<string, any>;
        for (const [, entry] of store) {
          entry.revalidateAt = Date.now() - 1000;
        }
        startNewFetchCacheScope();
        // The populating miss registered its cache write.
        expect(waitUntilSpy).toHaveBeenCalledTimes(1);
        waitUntilSpy.mockClear();

        // Trigger stale hit — should fire background refetch via waitUntil
        const res2 = await fetch("https://api.example.com/waituntil-test", {
          next: { revalidate: 1 },
        });
        const data2 = await res2.json();
        expect(data2.count).toBe(1); // Stale data returned

        expect(waitUntilSpy).toHaveBeenCalledTimes(1);
        expect(waitUntilSpy.mock.calls[0]![0]).toBeInstanceOf(Promise);

        // Wait for the refetch to complete
        await waitUntilSpy.mock.calls[0]![0];
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });
    });
  });

  it("registers stale background refetch with waitUntil inside a unified request scope", async () => {
    const waitUntilSpy = vi.fn<(p: Promise<unknown>) => void>();
    const mockCtx = { waitUntil: waitUntilSpy };

    await runWithExecutionContext(mockCtx, async () => {
      await inOrdinaryAppRequest(async () => {
        const res1 = await fetch("https://api.example.com/unified-waituntil-test", {
          next: { revalidate: 1 },
        });
        expect((await res1.json()).count).toBe(1);

        const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
        const store = (handler as any).store as Map<string, any>;
        for (const [, entry] of store) {
          entry.revalidateAt = Date.now() - 1000;
        }
        startNewFetchCacheScope();
        // The populating miss registered its cache write.
        expect(waitUntilSpy).toHaveBeenCalledTimes(1);
        waitUntilSpy.mockClear();

        const res2 = await fetch("https://api.example.com/unified-waituntil-test", {
          next: { revalidate: 1 },
        });
        expect((await res2.json()).count).toBe(1);

        expect(waitUntilSpy).toHaveBeenCalledTimes(1);
        expect(waitUntilSpy.mock.calls[0]![0]).toBeInstanceOf(Promise);
        await waitUntilSpy.mock.calls[0]![0];
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });
    });
  });

  // Next.js's patch-fetch queues each fetch cache write in
  // workStore.pendingRevalidateWrites, which the route passes to ctx.waitUntil:
  // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/templates/app-route.ts
  it("keeps the request alive until a miss's cache write completes", async () => {
    let finishWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    let stored = false;
    class DeferredCacheHandler extends MemoryCacheHandler {
      override async set(
        ...args: Parameters<InstanceType<typeof MemoryCacheHandler>["set"]>
      ): Promise<void> {
        await writeGate;
        await super.set(...args);
        stored = true;
      }
    }
    setCacheHandler(new DeferredCacheHandler());
    const waitUntilSpy = vi.fn<(p: Promise<unknown>) => void>();

    await runWithExecutionContext({ waitUntil: waitUntilSpy }, async () => {
      await runWithRequestContext(
        createRequestContext({ isOnDemandRevalidate: true }),
        async () => {
          const response = await fetch("https://api.example.com/deferred-write", {
            next: { revalidate: 60 },
          });
          expect((await response.json()).count).toBe(1);
        },
      );
    });

    expect(waitUntilSpy).toHaveBeenCalledTimes(1);
    expect(stored).toBe(false);
    finishWrite();
    await waitUntilSpy.mock.calls[0]![0];
    expect(stored).toBe(true);
  });

  it("deduplicates concurrent stale background refetches for the same cache key", async () => {
    await inOrdinaryAppRequest(async () => {
      // Use a deferred promise to control when the background refetch resolves,
      // ensuring all concurrent stale hits see stale data before the refetch completes.
      let resolveRefetch!: () => void;
      const refetchGate = new Promise<void>((r) => {
        resolveRefetch = r;
      });

      // Populate cache (first call resolves normally)
      const res1 = await fetch("https://api.example.com/dedup-stale", {
        next: { revalidate: 1 },
      });
      expect((await res1.json()).count).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Subsequent calls wait on the gate before resolving
      fetchMock.mockImplementation(async (input: string | URL | Request) => {
        await refetchGate;
        requestCount++;
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        return new Response(JSON.stringify({ url, count: requestCount }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });

      // Expire the entry
      const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
      const store = (handler as any).store as Map<string, any>;
      for (const [, entry] of store) {
        entry.revalidateAt = Date.now() - 1000;
      }
      startNewFetchCacheScope();

      // Fire 5 concurrent stale hits — should all return stale data
      // but only trigger ONE background refetch
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          fetch("https://api.example.com/dedup-stale", {
            next: { revalidate: 1 },
          }),
        ),
      );

      // All 5 should return the stale data
      for (const res of results) {
        const data = await res.json();
        expect(data.count).toBe(1);
      }

      // Let the background refetch complete
      resolveRefetch();
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Original fetch (1) + exactly one background refetch (1) = 2 total
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  it("allows a new background refetch after the previous one completes", async () => {
    await inOrdinaryAppRequest(async () => {
      // Populate cache
      await fetch("https://api.example.com/dedup-cycle", {
        next: { revalidate: 1 },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Expire the entry
      const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
      const store = (handler as any).store as Map<string, any>;
      for (const [, entry] of store) {
        entry.revalidateAt = Date.now() - 1000;
      }
      startNewFetchCacheScope();

      // First stale hit — triggers background refetch
      await fetch("https://api.example.com/dedup-cycle", {
        next: { revalidate: 1 },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Expire again
      for (const [, entry] of store) {
        entry.revalidateAt = Date.now() - 1000;
      }
      startNewFetchCacheScope();

      // Second stale hit — should trigger a NEW background refetch
      // (the previous one completed and cleaned up)
      await fetch("https://api.example.com/dedup-cycle", {
        next: { revalidate: 1 },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
  });

  it("cleans up dedup entry when background refetch fails, allowing retry", async () => {
    await inOrdinaryAppRequest(async () => {
      // Populate cache
      await fetch("https://api.example.com/dedup-error", {
        next: { revalidate: 1 },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Make subsequent fetches reject
      fetchMock.mockImplementation(async () => {
        throw new Error("network down");
      });

      // Expire the entry
      const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
      const store = (handler as any).store as Map<string, any>;
      for (const [, entry] of store) {
        entry.revalidateAt = Date.now() - 1000;
      }
      startNewFetchCacheScope();

      // Stale hit — background refetch will fail
      const res = await fetch("https://api.example.com/dedup-error", {
        next: { revalidate: 1 },
      });
      expect((await res.json()).count).toBe(1); // Still returns stale data
      await new Promise((resolve) => setTimeout(resolve, 50));

      // The failed refetch should have been called and cleaned up
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Restore working fetch and expire again
      fetchMock.mockImplementation(defaultFetchMockImplementation);
      for (const [, entry] of store) {
        entry.revalidateAt = Date.now() - 1000;
      }
      startNewFetchCacheScope();

      // A new stale hit should trigger a fresh refetch (dedup entry was cleaned up)
      await fetch("https://api.example.com/dedup-error", {
        next: { revalidate: 1 },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
  });

  it("background revalidation does not cache error responses", async () => {
    await inOrdinaryAppRequest(async () => {
      // Populate cache with a good response
      const res1 = await fetch("https://api.example.com/revalidate-error-test", {
        next: { revalidate: 1 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);
      expect(res1.status).toBe(200);

      // Manually expire the cache entry
      const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
      const store = (handler as any).store as Map<string, any>;
      for (const [, entry] of store) {
        entry.revalidateAt = Date.now() - 1000;
      }

      // Make the upstream return a 500 error for the background refetch
      fetchMock.mockImplementationOnce(
        async () =>
          new Response("Internal Server Error", {
            status: 500,
            headers: { "content-type": "text/plain" },
          }),
      );

      // Should return stale data immediately (stale-while-revalidate)
      const res2 = await fetch("https://api.example.com/revalidate-error-test", {
        next: { revalidate: 1 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(1); // Stale data returned
      expect(res2.status).toBe(200);

      // Wait for background refetch to complete
      await new Promise((resolve) => setTimeout(resolve, 50));

      // The background refetch got a 500, so the cache should still hold the
      // original good response — not the error.
      // Expire the entry again to force another stale read from cache.
      for (const [, entry] of store) {
        entry.revalidateAt = Date.now() - 1000;
      }

      // Restore good fetch for next background refetch
      fetchMock.mockImplementation(defaultFetchMockImplementation);

      const res3 = await fetch("https://api.example.com/revalidate-error-test", {
        next: { revalidate: 1 },
      });
      // If the bug exists, this will be 500 (the error was cached).
      // If fixed, this will be 200 (the original good data was preserved).
      expect(res3.status).toBe(200);
    });
  });

  it("force-cleans dedup entry after timeout when upstream fetch hangs", async () => {
    await inOrdinaryAppRequest(async () => {
      vi.useFakeTimers();
      try {
        // Populate cache
        await fetch("https://api.example.com/dedup-hang", {
          next: { revalidate: 1 },
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Make subsequent fetches hang forever
        fetchMock.mockImplementation(() => new Promise(() => {}));

        // Expire the entry
        const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
        const store = (handler as any).store as Map<string, any>;
        for (const [, entry] of store) {
          entry.revalidateAt = Date.now() - 1000;
        }
        startNewFetchCacheScope();

        // Stale hit — background refetch hangs
        await fetch("https://api.example.com/dedup-hang", {
          next: { revalidate: 1 },
        });
        expect(fetchMock).toHaveBeenCalledTimes(2); // Hung fetch was called

        // Another stale hit before timeout — dedup suppresses it
        for (const [, entry] of store) {
          entry.revalidateAt = Date.now() - 1000;
        }
        startNewFetchCacheScope();
        await fetch("https://api.example.com/dedup-hang", {
          next: { revalidate: 1 },
        });
        expect(fetchMock).toHaveBeenCalledTimes(2); // Still suppressed

        // Advance past the 60s timeout — dedup entry should be force-cleaned
        vi.advanceTimersByTime(60_000);

        // Restore working fetch and expire again
        fetchMock.mockImplementation(defaultFetchMockImplementation);
        for (const [, entry] of store) {
          entry.revalidateAt = Date.now() - 1000;
        }
        startNewFetchCacheScope();

        // New stale hit should trigger a fresh refetch
        await fetch("https://api.example.com/dedup-hang", {
          next: { revalidate: 1 },
        });

        // Flush the microtask for the background refetch
        await vi.advanceTimersByTimeAsync(50);
        expect(fetchMock).toHaveBeenCalledTimes(3); // New refetch succeeded
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("hung fetch settling after timeout does not evict replacement refetch", async () => {
    await inOrdinaryAppRequest(async () => {
      vi.useFakeTimers();
      try {
        let resolveHungFetch!: (resp: Response) => void;

        // Populate cache
        await fetch("https://api.example.com/dedup-race", {
          next: { revalidate: 1 },
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Make next fetch hang until we resolve it manually
        fetchMock.mockImplementation(
          () =>
            new Promise<Response>((resolve) => {
              resolveHungFetch = resolve;
            }),
        );

        // Expire and trigger a stale hit — background refetch #1 hangs
        const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
        const store = (handler as any).store as Map<string, any>;
        for (const [, entry] of store) {
          entry.revalidateAt = Date.now() - 1000;
        }
        startNewFetchCacheScope();
        await fetch("https://api.example.com/dedup-race", {
          next: { revalidate: 1 },
        });
        expect(fetchMock).toHaveBeenCalledTimes(2); // Hung fetch was called

        // Advance past the 60s timeout — dedup entry is force-cleaned
        vi.advanceTimersByTime(60_000);

        // Restore working fetch for the replacement refetch
        fetchMock.mockImplementation(defaultFetchMockImplementation);

        // Expire and trigger a new stale hit — background refetch #2 starts
        for (const [, entry] of store) {
          entry.revalidateAt = Date.now() - 1000;
        }
        startNewFetchCacheScope();
        await fetch("https://api.example.com/dedup-race", {
          next: { revalidate: 1 },
        });

        // Let refetch #2 complete
        await vi.advanceTimersByTimeAsync(50);
        expect(fetchMock).toHaveBeenCalledTimes(3); // Replacement refetch ran

        // Now the hung refetch #1 finally settles — it must NOT evict #2's slot
        resolveHungFetch(
          new Response(JSON.stringify({ url: "stale", count: 999 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
        await vi.advanceTimersByTimeAsync(50);

        // Expire again — a new stale hit should NOT start another refetch
        // because #2's slot should still be gone (it completed normally).
        // The key behavior: #1 settling did not delete #2's entry while #2 was live.
        // Since #2 already completed and cleaned up its own slot, a new refetch
        // should start normally (proving #1 didn't corrupt state).
        for (const [, entry] of store) {
          entry.revalidateAt = Date.now() - 1000;
        }
        startNewFetchCacheScope();
        await fetch("https://api.example.com/dedup-race", {
          next: { revalidate: 1 },
        });
        await vi.advanceTimersByTimeAsync(50);
        expect(fetchMock).toHaveBeenCalledTimes(4); // Clean new refetch
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // ── Independent cache entries per URL ───────────────────────────────

  it("different URLs get independent cache entries", async () => {
    const res1 = await fetch("https://api.example.com/url-a", {
      next: { revalidate: 60 },
    });
    const data1 = await res1.json();
    expect(data1.url).toBe("https://api.example.com/url-a");
    expect(data1.count).toBe(1);

    const res2 = await fetch("https://api.example.com/url-b", {
      next: { revalidate: 60 },
    });
    const data2 = await res2.json();
    expect(data2.url).toBe("https://api.example.com/url-b");
    expect(data2.count).toBe(2); // Different URL = different cache

    // Re-fetch url-a should be cached
    const res3 = await fetch("https://api.example.com/url-a", {
      next: { revalidate: 60 },
    });
    const data3 = await res3.json();
    expect(data3.count).toBe(1); // Cached
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("same URL with different methods get separate cache entries", async () => {
    const getRes = await fetch("https://api.example.com/method-test", {
      method: "GET",
      next: { revalidate: 60 },
    });
    const getData = await getRes.json();
    expect(getData.count).toBe(1);

    const postRes = await fetch("https://api.example.com/method-test", {
      method: "POST",
      body: "test",
      next: { revalidate: 60 },
    });
    const postData = await postRes.json();
    expect(postData.count).toBe(2); // Different method = different cache

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // ── next property stripping ─────────────────────────────────────────

  it("strips next property before passing to real fetch", async () => {
    await fetch("https://api.example.com/strip-test", {
      next: { revalidate: 60, tags: ["test"] },
      headers: { "X-Custom": "value" },
    });

    // Verify the mock was called with init that does NOT have `next`
    const call = fetchMock.mock.calls[0];
    const init = call[1] as RequestInit;
    expect(init).toBeDefined();
    expect((init as any).next).toBeUndefined();
    expect(new Headers(init.headers).get("x-custom")).toBe("value");
  });

  it("strips next property for no-store fetches too", async () => {
    await fetch("https://api.example.com/strip-nostore", {
      cache: "no-store",
      next: { tags: ["test"] },
    });

    const call = fetchMock.mock.calls[0];
    const init = call[1] as RequestInit;
    expect((init as any).next).toBeUndefined();
  });

  // ── Draft mode bypass ───────────────────────────────────────────────
  // Next.js: patch-fetch.ts calls the original fetch with `init` unchanged
  // when workStore.isDraftMode is set.

  describe("draft mode", () => {
    // Seed a published entry, then fetch the same URL in a draft scope.
    async function expectDraftBypass(
      url: string,
      runDraft: (fetchDraft: () => Promise<Response>) => Promise<void>,
    ): Promise<void> {
      const published = await fetch(url, { next: { revalidate: false } });
      expect((await published.json()).count).toBe(1);
      startNewFetchCacheScope();

      await runDraft(async () => {
        const draft = await fetch(url, { next: { revalidate: false, tags: ["draft"] } });
        expect((await draft.json()).count).toBe(2);
        expect(getCollectedFetchTags()).toEqual([]);
        expect(consumeDynamicUsage()).toBe(false);
        return draft;
      });

      startNewFetchCacheScope();
      const after = await fetch(url, { next: { revalidate: false } });
      expect((await after.json()).count).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    }

    it("skips the cache in App Router draft mode", async () => {
      await expectDraftBypass("https://api.example.com/draft", async (fetchDraft) => {
        setHeadersContext({ cookies: new Map(), draftModeEnabled: true, headers: new Headers() });
        try {
          await fetchDraft();
        } finally {
          setHeadersContext(null);
        }
      });
    });

    it("skips the cache in a Pages Router preview render", async () => {
      await expectDraftBypass("https://api.example.com/pages-preview", async (fetchDraft) => {
        setCurrentFetchDraftMode(true);
        await fetchDraft();
      });
    });

    it("passes init to the real fetch unchanged", async () => {
      setHeadersContext({ cookies: new Map(), draftModeEnabled: true, headers: new Headers() });
      try {
        // Inherited RequestInit members must reach the real fetch.
        const init = Object.assign(
          Object.create({ method: "POST", headers: { "x-draft": "1" }, body: "payload" }),
          { next: { revalidate: false } },
        ) as RequestInit;
        await fetch("https://api.example.com/draft-init", init);

        expect(fetchMock.mock.calls[0][1]).toBe(init);
      } finally {
        setHeadersContext(null);
      }
    });
  });

  // ── Tag collection during rendering ─────────────────────────────────

  it("collects tags during render pass via getCollectedFetchTags", async () => {
    await fetch("https://api.example.com/tag-collect-a", {
      next: { tags: ["posts", "list"] },
    });
    await fetch("https://api.example.com/tag-collect-b", {
      next: { tags: ["users"] },
    });

    const tags = getCollectedFetchTags();
    expect(tags).toContain("posts");
    expect(tags).toContain("list");
    expect(tags).toContain("users");
    expect(tags).toHaveLength(3);
  });

  it("does not collect duplicate tags", async () => {
    await fetch("https://api.example.com/dup-tag-a", {
      next: { tags: ["data"] },
    });
    await fetch("https://api.example.com/dup-tag-b", {
      next: { tags: ["data"] },
    });

    const tags = getCollectedFetchTags();
    expect(tags.filter((t) => t === "data")).toHaveLength(1);
  });

  it("revalidatePath invalidates fetch cache through current render soft tags", async () => {
    setCurrentFetchSoftTags(["_N_T_/posts/hello"]);

    const res1 = await fetch("https://api.example.com/path-soft-tag", {
      next: { revalidate: 3600 },
    });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    await Promise.resolve(revalidatePath("/posts/hello"));
    startNewFetchCacheScope();
    setCurrentFetchSoftTags(["_N_T_/posts/hello"]);

    const res2 = await fetch("https://api.example.com/path-soft-tag", {
      next: { revalidate: 3600 },
    });
    const data2 = await res2.json();

    expect(data2.count).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // ── Only caches successful responses ────────────────────────────────

  it("does not cache non-2xx responses", async () => {
    // Override mock to return 404 once
    fetchMock.mockImplementationOnce(async () => {
      requestCount++;
      return new Response("Not found", { status: 404 });
    });

    const res1 = await fetch("https://api.example.com/missing-page", {
      next: { revalidate: 60 },
    });
    expect(res1.status).toBe(404);

    // Should re-fetch since 404 wasn't cached
    startNewFetchCacheScope();
    const res2 = await fetch("https://api.example.com/missing-page", {
      next: { revalidate: 60 },
    });
    expect(res2.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // ── URL and Request object inputs ───────────────────────────────────

  it("handles URL objects as input", async () => {
    const url = new URL("https://api.example.com/url-obj");
    const res = await fetch(url, { next: { revalidate: 60 } });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.count).toBe(1);

    // Cached on second call
    const res2 = await fetch(url, { next: { revalidate: 60 } });
    const data2 = await res2.json();
    expect(data2.count).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("handles Request objects as input", async () => {
    const req = new Request("https://api.example.com/req-obj");
    const res = await fetch(req, { next: { revalidate: 60 } });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.count).toBe(1);

    // Cached on second call with same URL
    const req2 = new Request("https://api.example.com/req-obj");
    const res2 = await fetch(req2, { next: { revalidate: 60 } });
    const data2 = await res2.json();
    expect(data2.count).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shares persistent cache entries between equivalent URL and Request inputs", async () => {
    const url = "https://api.example.com";
    const urlResponse = await fetch(url, { next: { revalidate: 60 } });
    expect((await urlResponse.json()).count).toBe(1);

    startNewFetchCacheScope();
    const requestResponse = await fetch(new Request(url), {
      next: { revalidate: 60 },
    });
    expect((await requestResponse.json()).count).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("includes synthesized Blob content types in the persistent cache key", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      requestCount++;
      const request = new Request(input, init);
      return new Response(
        JSON.stringify({
          contentType: request.headers.get("content-type"),
          count: requestCount,
        }),
      );
    });
    const url = "https://api.example.com/blob-content-type";

    const jsonResponse = await fetch(url, {
      method: "POST",
      body: new Blob(["same-body"], { type: "application/json" }),
      next: { revalidate: 60 },
    });
    expect(await jsonResponse.json()).toEqual({
      contentType: "application/json",
      count: 1,
    });

    startNewFetchCacheScope();
    const textResponse = await fetch(url, {
      method: "POST",
      body: new Blob(["same-body"], { type: "text/plain" }),
      next: { revalidate: 60 },
    });
    expect(await textResponse.json()).toEqual({
      contentType: "text/plain",
      count: 2,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("serializes ArrayBuffer and ArrayBufferView byte ranges in persistent cache keys", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      requestCount++;
      const request = new Request(input, init);
      return new Response(
        JSON.stringify({
          bytes: Array.from(new Uint8Array(await request.arrayBuffer())),
          count: requestCount,
        }),
      );
    });
    const url = "https://api.example.com/buffer-source-body";

    const arrayBufferResponse = await fetch(url, {
      method: "POST",
      body: Uint8Array.of(0x80).buffer,
      next: { revalidate: 60 },
    });
    expect(await arrayBufferResponse.json()).toEqual({ bytes: [0x80], count: 1 });

    startNewFetchCacheScope();
    const viewBytes = Uint8Array.of(0, 0x81, 0);
    const dataViewResponse = await fetch(url, {
      method: "POST",
      body: new DataView(viewBytes.buffer, 1, 1),
      next: { revalidate: 60 },
    });
    expect(await dataViewResponse.json()).toEqual({ bytes: [0x81], count: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("hashes invalid UTF-8 body bytes without replacement-character collisions", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      requestCount++;
      const request = new Request(input, init);
      return new Response(
        JSON.stringify({
          bytes: Array.from(new Uint8Array(await request.arrayBuffer())),
          count: requestCount,
        }),
      );
    });
    const url = "https://api.example.com/binary-body";

    const firstResponse = await fetch(url, {
      method: "POST",
      body: Uint8Array.of(0x80),
      next: { revalidate: 60 },
    });
    expect(await firstResponse.json()).toEqual({ bytes: [0x80], count: 1 });

    startNewFetchCacheScope();
    const secondResponse = await fetch(url, {
      method: "POST",
      body: Uint8Array.of(0x81),
      next: { revalidate: 60 },
    });
    expect(await secondResponse.json()).toEqual({ bytes: [0x81], count: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("hashes binary Blob bodies without lossy text decoding", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      requestCount++;
      const request = new Request(input, init);
      return new Response(
        JSON.stringify({
          bytes: Array.from(new Uint8Array(await request.arrayBuffer())),
          count: requestCount,
        }),
      );
    });
    const url = "https://api.example.com/binary-blob-body";

    const firstResponse = await fetch(url, {
      method: "POST",
      body: new Blob([Uint8Array.of(0x80)]),
      next: { revalidate: 60 },
    });
    expect(await firstResponse.json()).toEqual({ bytes: [0x80], count: 1 });

    startNewFetchCacheScope();
    const secondResponse = await fetch(url, {
      method: "POST",
      body: new Blob([Uint8Array.of(0x81)]),
      next: { revalidate: 60 },
    });
    expect(await secondResponse.json()).toEqual({ bytes: [0x81], count: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("distinguishes an empty string body from an absent body in the persistent cache key", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      requestCount++;
      const request = new Request(input, init);
      return new Response(
        JSON.stringify({
          contentType: request.headers.get("content-type"),
          count: requestCount,
        }),
      );
    });
    const url = "https://api.example.com/empty-string-body";

    const absentResponse = await fetch(url, {
      method: "POST",
      next: { revalidate: 60 },
    });
    expect(await absentResponse.json()).toEqual({
      contentType: null,
      count: 1,
    });

    startNewFetchCacheScope();
    const emptyResponse = await fetch(url, {
      method: "POST",
      body: "",
      next: { revalidate: 60 },
    });
    expect(await emptyResponse.json()).toEqual({
      contentType: "text/plain;charset=UTF-8",
      count: 2,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("distinguishes an empty binary body from an absent body in the persistent cache key", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      requestCount++;
      const request = new Request(input, init);
      return new Response(
        JSON.stringify({
          hasBody: request.body !== null,
          count: requestCount,
        }),
      );
    });
    const url = "https://api.example.com/empty-binary-body";

    const absentResponse = await fetch(url, {
      method: "POST",
      next: { revalidate: 60 },
    });
    expect(await absentResponse.json()).toEqual({ hasBody: false, count: 1 });

    startNewFetchCacheScope();
    const emptyResponse = await fetch(url, {
      method: "POST",
      body: new Uint8Array(),
      next: { revalidate: 60 },
    });
    expect(await emptyResponse.json()).toEqual({ hasBody: true, count: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("includes Request object bodies in the cache key", async () => {
    const req1 = new Request("https://api.example.com/req-body", {
      method: "POST",
      body: "alpha",
      headers: { "content-type": "text/plain" },
    });
    const res1 = await fetch(req1, { next: { revalidate: 60 } });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const req2 = new Request("https://api.example.com/req-body", {
      method: "POST",
      body: "bravo",
      headers: { "content-type": "text/plain" },
    });
    const res2 = await fetch(req2, { next: { revalidate: 60 } });
    const data2 = await res2.json();
    expect(data2.count).toBe(2); // Different Request body = different cache
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("same Request object bodies hit the same cache entry", async () => {
    const req1 = new Request("https://api.example.com/req-body-same", {
      method: "POST",
      body: "same-body",
      headers: { "content-type": "text/plain" },
    });
    const res1 = await fetch(req1, { next: { revalidate: 60 } });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const req2 = new Request("https://api.example.com/req-body-same", {
      method: "POST",
      body: "same-body",
      headers: { "content-type": "text/plain" },
    });
    const res2 = await fetch(req2, { next: { revalidate: 60 } });
    const data2 = await res2.json();
    expect(data2.count).toBe(1); // Same Request body = cached
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("Request FormData values with commas do not collide in the cache key", async () => {
    const formA = new FormData();
    formA.append("name", "a,b");
    formA.append("name", "c");

    const req1 = new Request("https://api.example.com/req-form-body", {
      method: "POST",
      body: formA,
    });
    const res1 = await fetch(req1, { next: { revalidate: 60 } });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const formB = new FormData();
    formB.append("name", "a");
    formB.append("name", "b,c");

    const req2 = new Request("https://api.example.com/req-form-body", {
      method: "POST",
      body: formB,
    });
    const res2 = await fetch(req2, { next: { revalidate: 60 } });
    const data2 = await res2.json();
    expect(data2.count).toBe(2); // Different Request FormData body = different cache
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("same Request FormData bodies hit the same cache entry despite generated multipart boundaries", async () => {
    const makeForm = () => {
      const form = new FormData();
      form.append("name", "same-value");
      return form;
    };

    const req1 = new Request("https://api.example.com/req-form-same", {
      method: "POST",
      body: makeForm(),
    });
    const res1 = await fetch(req1, { next: { revalidate: 60 } });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const req2 = new Request("https://api.example.com/req-form-same", {
      method: "POST",
      body: makeForm(),
    });
    const res2 = await fetch(req2, { next: { revalidate: 60 } });
    const data2 = await res2.json();
    expect(data2.count).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("same multipart Request bodies hit the same cache entry even with different boundaries", async () => {
    const makeMultipartRequest = (boundary: string) =>
      new Request("https://api.example.com/req-form-boundary", {
        method: "POST",
        headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
        body: [
          `--${boundary}`,
          'Content-Disposition: form-data; name="name"',
          "",
          "same-value",
          `--${boundary}--`,
          "",
        ].join("\r\n"),
      });

    const res1 = await fetch(makeMultipartRequest("boundary-a"), { next: { revalidate: 60 } });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const res2 = await fetch(makeMultipartRequest("boundary-b"), { next: { revalidate: 60 } });
    const data2 = await res2.json();
    expect(data2.count).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("uses replacement content-type headers when serializing Request bodies", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      requestCount++;
      const request = new Request(input, init);
      return new Response(
        JSON.stringify({
          contentType: request.headers.get("content-type"),
          count: requestCount,
        }),
      );
    });
    const makeMultipartRequest = () =>
      new Request("https://api.example.com/req-form-replaced-content-type", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=base" },
        body: [
          "--base",
          'Content-Disposition: form-data; name="name"',
          "",
          "same-value",
          "--base--",
          "",
        ].join("\r\n"),
      });

    const jsonResponse = await fetch(makeMultipartRequest(), {
      headers: { "content-type": "application/json" },
      next: { revalidate: 60 },
    });
    expect(await jsonResponse.json()).toEqual({
      contentType: "application/json",
      count: 1,
    });

    const textResponse = await fetch(makeMultipartRequest(), {
      headers: { "content-type": "text/plain" },
      next: { revalidate: 60 },
    });
    expect(await textResponse.json()).toEqual({
      contentType: "text/plain",
      count: 2,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("separates generated FormData content types from explicit bare multipart headers", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      requestCount++;
      const request = new Request(input, init);
      return new Response(
        JSON.stringify({
          contentType: request.headers.get("content-type"),
          count: requestCount,
        }),
      );
    });
    const makeForm = () => {
      const form = new FormData();
      form.append("name", "same-value");
      return form;
    };
    const url = "https://api.example.com/form-data-content-type-source";

    const generatedResponse = await fetch(url, {
      method: "POST",
      body: makeForm(),
      next: { revalidate: 60 },
    });
    expect((await generatedResponse.json()).count).toBe(1);

    startNewFetchCacheScope();
    const bareResponse = await fetch(url, {
      method: "POST",
      headers: { "content-type": "multipart/form-data" },
      body: makeForm(),
      next: { revalidate: 60 },
    });
    expect(await bareResponse.json()).toEqual({
      contentType: "multipart/form-data",
      count: 2,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("malformed multipart Request bodies bypass cache instead of hashing raw bytes", async () => {
    const makeMalformedMultipartRequest = () =>
      new Request("https://api.example.com/req-form-malformed", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=expected" },
        body: [
          "--actual",
          'Content-Disposition: form-data; name="name"',
          "",
          "value",
          "--actual--",
          "",
        ].join("\r\n"),
      });

    const res1 = await fetch(makeMalformedMultipartRequest(), { next: { revalidate: 60 } });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const res2 = await fetch(makeMalformedMultipartRequest(), { next: { revalidate: 60 } });
    const data2 = await res2.json();
    expect(data2.count).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("urlencoded Request bodies with different charset headers get separate cache entries", async () => {
    const makeRequest = (charset: string) =>
      new Request("https://api.example.com/req-form-charset", {
        method: "POST",
        headers: { "content-type": `application/x-www-form-urlencoded; charset=${charset}` },
        body: "name=value",
      });

    const res1 = await fetch(makeRequest("utf-8"), { next: { revalidate: 60 } });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const res2 = await fetch(makeRequest("shift_jis"), { next: { revalidate: 60 } });
    const data2 = await res2.json();
    expect(data2.count).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // ── force-cache with next.revalidate ────────────────────────────────

  it("cache: 'force-cache' with next.revalidate uses the specified TTL", async () => {
    await inOrdinaryAppRequest(async () => {
      const res1 = await fetch("https://api.example.com/force-ttl", {
        cache: "force-cache",
        next: { revalidate: 1 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      // Verify it's cached
      const res2 = await fetch("https://api.example.com/force-ttl", {
        cache: "force-cache",
        next: { revalidate: 1 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(1);

      // Expire the cache manually (key is a SHA-256 hash, find it dynamically)
      const handler = getCacheHandler() as InstanceType<typeof MemoryCacheHandler>;
      const store = (handler as any).store as Map<string, any>;
      for (const [, entry] of store) {
        entry.revalidateAt = Date.now() - 1000;
      }
      startNewFetchCacheScope();

      // Should return stale
      const res3 = await fetch("https://api.example.com/force-ttl", {
        cache: "force-cache",
        next: { revalidate: 1 },
      });
      const data3 = await res3.json();
      expect(data3.count).toBe(1); // Stale data returned
      // Background refetch
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  // ── Cleanup clears per-request state ─────────────────────────────────

  it("cleanup function clears collected tags", async () => {
    // Collect some tags
    await fetch("https://api.example.com/cleanup-test", {
      next: { tags: ["cleanup-tag"] },
    });
    expect(getCollectedFetchTags()).toContain("cleanup-tag");

    // Cleanup should reset tag state
    cleanup!();
    cleanup = null;
    expect(getCollectedFetchTags()).toHaveLength(0);

    // Re-install for afterEach cleanup
    cleanup = withFetchCache();
  });

  // ── getOriginalFetch ────────────────────────────────────────────────

  it("getOriginalFetch returns the module-level original fetch", () => {
    const orig = getOriginalFetch();
    expect(typeof orig).toBe("function");
    // It should be fetchMock since that was the global fetch when the module loaded
    expect(orig).toBe(fetchMock);
  });

  // ── next: {} empty passes through ───────────────────────────────────

  it("next: {} with no revalidate or tags bypasses persistent cache but dedupes render fetches", async () => {
    const res1 = await fetch("https://api.example.com/empty-next", { next: {} });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const res2 = await fetch("https://api.example.com/empty-next", { next: {} });
    const data2 = await res2.json();
    expect(data2.count).toBe(1); // Same render fetch is deduped
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // ── Concurrent request isolation via ALS ─────────────────────────────

  it("concurrent runWithFetchCache calls have isolated tags", async () => {
    // Clean up the withFetchCache() from beforeEach — runWithFetchCache
    // manages its own ALS scope.
    cleanup?.();
    cleanup = null;

    const [tags1, tags2] = await Promise.all([
      runWithFetchCache(async () => {
        await fetch("https://api.example.com/concurrent-a", {
          next: { tags: ["request-1"] },
        });
        return getCollectedFetchTags();
      }),
      runWithFetchCache(async () => {
        await fetch("https://api.example.com/concurrent-b", {
          next: { tags: ["request-2"] },
        });
        return getCollectedFetchTags();
      }),
    ]);

    expect(tags1).toEqual(["request-1"]);
    expect(tags2).toEqual(["request-2"]);

    // Re-install for afterEach
    cleanup = withFetchCache();
  });

  // ── Auth header isolation in cache keys ─────────────────────────────

  describe("auth header cache isolation", () => {
    it("different Authorization headers produce separate cache entries", async () => {
      // Alice fetches with her token — explicitly opt into caching
      const res1 = await fetch("https://api.example.com/me", {
        headers: { Authorization: "Bearer alice-token" },
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      // Bob fetches with his token — should NOT get Alice's cached response
      const res2 = await fetch("https://api.example.com/me", {
        headers: { Authorization: "Bearer bob-token" },
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // Different cache entry
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Alice fetches again — should get her cached response
      const res3 = await fetch("https://api.example.com/me", {
        headers: { Authorization: "Bearer alice-token" },
        next: { revalidate: 60 },
      });
      const data3 = await res3.json();
      expect(data3.count).toBe(1); // Cached from first request
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("different Cookie headers produce separate cache entries", async () => {
      const res1 = await fetch("https://api.example.com/profile", {
        headers: { Cookie: "session=alice" },
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      // Bob's cookie should get a separate cache entry
      const res2 = await fetch("https://api.example.com/profile", {
        headers: { Cookie: "session=bob" },
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // Fresh fetch, not Alice's data
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("requests without auth headers share cache (public data)", async () => {
      const res1 = await fetch("https://api.example.com/public", {
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      // No auth headers → same cache entry
      const res2 = await fetch("https://api.example.com/public", {
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(1); // Cached
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("auth headers with force-cache still produce per-user cache entries", async () => {
      const res1 = await fetch("https://api.example.com/forced", {
        headers: { Authorization: "Bearer alice" },
        cache: "force-cache",
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/forced", {
        headers: { Authorization: "Bearer bob" },
        cache: "force-cache",
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // Separate cache entry
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("auth headers with tags-only (no explicit revalidate) bypass cache", async () => {
      // When only tags are specified but no explicit revalidate or force-cache,
      // auth headers should cause a cache bypass
      const res1 = await fetch("https://api.example.com/tagged-auth", {
        headers: { Authorization: "Bearer alice" },
        next: { tags: ["user-data"] },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      // Same user, same tags — should still bypass (no explicit cache opt-in)
      const res2 = await fetch("https://api.example.com/tagged-auth", {
        headers: { Authorization: "Bearer alice" },
        next: { tags: ["user-data"] },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(1); // Same render fetch is deduped
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("bases the auth cache bypass on effective replacement headers", async () => {
      fetchMock.mockImplementation(async (input, init) => {
        requestCount++;
        const request = new Request(input, init);
        return new Response(
          JSON.stringify({
            authorization: request.headers.get("authorization"),
            count: requestCount,
          }),
        );
      });
      const makeBaseAuthRequest = () =>
        new Request("https://api.example.com/replaced-auth-bypass", {
          headers: { Authorization: "Bearer removed" },
        });

      const anonymousResponse = await fetch(makeBaseAuthRequest(), {
        headers: {},
        next: { tags: ["public-data"] },
      });
      expect(await anonymousResponse.json()).toEqual({ authorization: null, count: 1 });

      startNewFetchCacheScope();
      const cachedAnonymousResponse = await fetch(makeBaseAuthRequest(), {
        headers: {},
        next: { tags: ["public-data"] },
      });
      expect(await cachedAnonymousResponse.json()).toEqual({ authorization: null, count: 1 });

      startNewFetchCacheScope();
      const authenticatedResponse = await fetch("https://api.example.com/effective-auth-bypass", {
        headers: { Authorization: "Bearer effective" },
        next: { tags: ["user-data"] },
      });
      expect(await authenticatedResponse.json()).toEqual({
        authorization: "Bearer effective",
        count: 2,
      });

      startNewFetchCacheScope();
      const freshAuthenticatedResponse = await fetch(
        "https://api.example.com/effective-auth-bypass",
        {
          headers: { Authorization: "Bearer effective" },
          next: { tags: ["user-data"] },
        },
      );
      expect(await freshAuthenticatedResponse.json()).toEqual({
        authorization: "Bearer effective",
        count: 3,
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("auth-keyed safety bypass records a dynamic fetch observation without marking the page dynamic", async () => {
      await fetch("https://api.example.com/auth-bypass-page-output", {
        headers: { Authorization: "Bearer alice" },
        next: { tags: ["user-data"] },
      });

      // The fetch itself is bypassed (not cached) and recorded as a dynamic
      // fetch observation. Like Next.js's `autoNoCache`, it doesn't make the
      // page dynamic, so a static page that makes it is still stored.
      expect(peekDynamicFetchObservations()).toEqual([
        "https://api.example.com/auth-bypass-page-output",
      ]);
      // The safety bypass is automatic, not an explicit uncached-fetch
      // decision, so the page is not marked dynamic.
      expect(consumeDynamicUsage()).toBe(false);
      // It has no explicit cache config either, which a cacheComponents
      // prerender leaves hanging whatever the fetch's headers
      // (`hasNoExplicitCacheConfig` in Next.js's patch-fetch.ts).
      expect(peekUncachedFetchObservation()).toBe(true);
    });

    it("records a tags-only fetch as uncached without changing its fetch cache entry", async () => {
      fetchMock.mockClear();
      const first = await fetch("https://api.example.com/tags-only-uncached", {
        next: { tags: ["tags-only-uncached"] },
      });
      const second = await fetch("https://api.example.com/tags-only-uncached", {
        next: { tags: ["tags-only-uncached"] },
      });

      // Tags aren't a cache config (`hasNoExplicitCacheConfig` in Next.js's
      // patch-fetch.ts ignores them), so a cacheComponents prerender leaves
      // the fetch hanging. The fetch is still cached, and is no dynamic fetch
      // observation, as before.
      expect(peekUncachedFetchObservation()).toBe(true);
      expect(peekDynamicFetchObservations()).toEqual([]);
      expect(await second.json()).toEqual(await first.json());
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(consumeDynamicUsage()).toBe(false);
    });

    it("records a fetch with no cache config as uncached until the observations are consumed", async () => {
      await fetch("https://api.example.com/no-cache-config");

      expect(peekUncachedFetchObservation()).toBe(true);
      expect(consumeDynamicFetchObservations()).toEqual([
        "https://api.example.com/no-cache-config",
      ]);
      expect(peekUncachedFetchObservation()).toBe(false);
    });

    it("records a fetch with no cache config as uncached only once its promise is consumed", async () => {
      // With cacheComponents, Next.js returns a hanging promise for this fetch
      // in a prerender (`makeDynamicHangingPromise` in patch-fetch.ts), so a
      // page that never awaits it stays static.
      const pending = fetch("https://api.example.com/no-cache-config-unawaited");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(peekUncachedFetchObservation()).toBe(false);
      expect(pending).toBeInstanceOf(Promise);

      const response = await pending;
      expect(response).toBeInstanceOf(Response);
      expect(peekUncachedFetchObservation()).toBe(true);
    });

    it("records a fetch with no cache config as uncached when only a catch handler is attached", async () => {
      const value = await fetch("https://api.example.com/no-cache-config-catch").catch(() => null);
      expect(value).toBeInstanceOf(Response);
      expect(peekUncachedFetchObservation()).toBe(true);
    });

    it("does not record a fetch with no cache config whose detached catch handler never runs", async () => {
      // Attaching a handler doesn't make a render wait on Next.js's hanging
      // promise; only consuming the chained promise does.
      void fetch("https://api.example.com/no-cache-config-detached-catch").catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(peekUncachedFetchObservation()).toBe(false);

      const chained = fetch("https://api.example.com/no-cache-config-chained-catch").catch(
        () => null,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(peekUncachedFetchObservation()).toBe(false);
      expect(await chained).toBeInstanceOf(Response);
      expect(peekUncachedFetchObservation()).toBe(true);
    });

    it("records a fetch with no cache config once its detached finally handler runs", async () => {
      // Next.js's hanging promise never runs the handler in a prerender, so
      // anything it changes would be output Next.js never stores.
      let ran = false;
      let settled!: () => void;
      const done = new Promise<void>((resolve) => {
        settled = resolve;
      });
      void fetch("https://api.example.com/no-cache-config-detached-finally").finally(() => {
        ran = true;
        settled();
      });
      await done;
      expect(ran).toBe(true);
      expect(peekUncachedFetchObservation()).toBe(true);
    });

    it("records a fetch with no cache config once its detached catch handler runs", async () => {
      fetchMock.mockImplementationOnce(() => Promise.reject(new TypeError("network down")));
      let settled!: () => void;
      const done = new Promise<void>((resolve) => {
        settled = resolve;
      });
      void fetch("https://api.example.com/no-cache-config-detached-catch-rejected").catch(() => {
        settled();
      });
      await done;
      expect(peekUncachedFetchObservation()).toBe(true);
    });

    it("records a fetch promise reused across requests in each request that consumes it", async () => {
      // runWithFetchCache manages its own ALS scope.
      cleanup?.();
      cleanup = null;
      try {
        // A promise memoized in module scope by the first request.
        let shared!: Promise<Response>;
        const first = await runWithFetchCache(async () => {
          shared = fetch("https://api.example.com/no-cache-config-shared");
          await shared;
          return peekUncachedFetchObservation();
        });
        const later = await Promise.all(
          [0, 1].map(() =>
            runWithFetchCache(async () => {
              expect(peekUncachedFetchObservation()).toBe(false);
              await shared;
              return peekUncachedFetchObservation();
            }),
          ),
        );
        expect(first).toBe(true);
        expect(later).toEqual([true, true]);
      } finally {
        cleanup = withFetchCache();
      }
    });

    it("keeps the native chaining-cycle rejection for a catch handler returning its own chain", async () => {
      fetchMock.mockImplementationOnce(() => Promise.reject(new TypeError("network down")));
      const chained: Promise<unknown> = fetch(
        "https://api.example.com/no-cache-config-catch-cycle",
      ).catch(() => chained);
      const outcome = await Promise.race([
        chained.then(
          () => "fulfilled",
          (error: unknown) => error,
        ),
        new Promise((resolve) => setTimeout(() => resolve("pending"), 100)),
      ]);
      expect(outcome).toBeInstanceOf(TypeError);
      expect((outcome as TypeError).message).toMatch(/cycle/i);
    });

    it("records a fetch whose next.revalidate Next.js rejects as uncached", async () => {
      // Next.js's `validateRevalidate` throws "Invalid revalidate value" for
      // these, so none of them is a cache config that lets the page be stored.
      for (const revalidate of [-1, Number.NaN, "60", null]) {
        await fetch("https://api.example.com/invalid-revalidate", {
          next: { revalidate: revalidate as number },
        });
        expect(peekUncachedFetchObservation()).toBe(true);
        consumeDynamicFetchObservations();
      }

      // Values it accepts still count as a cache config.
      await fetch("https://api.example.com/valid-revalidate-false", {
        next: { revalidate: false },
      });
      await fetch("https://api.example.com/valid-revalidate-60", { next: { revalidate: 60 } });
      expect(peekUncachedFetchObservation()).toBe(false);
    });

    it("records a fetch with an invalid next.revalidate as uncached alongside another cache config", async () => {
      // Next.js validates `next.revalidate` on its own, so it throws for these
      // too, whatever the call's cache mode or the route's fetchCache.
      await fetch("https://api.example.com/invalid-revalidate-force-cache", {
        cache: "force-cache",
        next: { revalidate: -1 },
      });
      expect(peekUncachedFetchObservation()).toBe(true);
      consumeDynamicFetchObservations();

      setCurrentFetchCacheMode("auto");
      try {
        await fetch("https://api.example.com/invalid-revalidate-route-auto", {
          next: { revalidate: Number.NaN },
        });
        expect(peekUncachedFetchObservation()).toBe(true);
      } finally {
        setCurrentFetchCacheMode(null);
      }
    });

    it("records an explicit cache: default fetch as uncached", async () => {
      await fetch("https://api.example.com/default-cache-mode", { cache: "default" });

      // Next.js's `hasNoExplicitCacheConfig` treats "default" as no config.
      expect(peekUncachedFetchObservation()).toBe(true);
    });

    it("does not record a fetch with another explicit cache mode as uncached", async () => {
      await fetch("https://api.example.com/reload-cache-mode", { cache: "reload" });
      await fetch("https://api.example.com/reload-cache-mode-tags", {
        cache: "reload",
        next: { tags: ["reload-tags"] },
      });
      await fetch("https://api.example.com/reload-cache-mode-auth", {
        cache: "reload",
        headers: { Authorization: "Bearer alice" },
      });

      // Any call-level cache mode other than "default" is an explicit cache
      // config in Next.js, so a cacheComponents prerender doesn't hang on it.
      expect(peekUncachedFetchObservation()).toBe(false);
    });

    it("does not record fetches as uncached under an explicit fetchCache = auto", async () => {
      setCurrentFetchCacheMode("auto");
      try {
        await fetch("https://api.example.com/route-auto-no-config");
        await fetch("https://api.example.com/route-auto-tags", {
          next: { tags: ["route-auto-tags"] },
        });
        await fetch("https://api.example.com/route-auto-auth", {
          headers: { Authorization: "Bearer alice" },
        });
        await fetch("https://api.example.com/route-auto-empty-next", { next: {} });

        // Next.js requires `pageFetchCacheMode == undefined`, so an explicit
        // route `fetchCache = "auto"` counts as cache config.
        expect(peekUncachedFetchObservation()).toBe(false);
        // They stay dynamic fetch observations, as before.
        expect(peekDynamicFetchObservations()).toEqual([
          "https://api.example.com/route-auto-auth",
          "https://api.example.com/route-auto-empty-next",
          "https://api.example.com/route-auto-no-config",
        ]);
      } finally {
        setCurrentFetchCacheMode(null);
      }
    });

    it("explicit no-store with auth headers marks the page dynamic instead of taking the auth bypass", async () => {
      await fetch("https://api.example.com/nostore-auth-dynamic", {
        cache: "no-store",
        headers: { Authorization: "Bearer alice" },
      });

      // An explicit `no-store` is an explicit uncached-fetch decision, so it
      // hits the no-store branch (full markDynamicUsage) before the softer
      // auth-safety bypass: the page is marked dynamic, not merely recorded
      // as a dynamic fetch observation.
      expect(peekDynamicFetchObservations()).toEqual([
        "https://api.example.com/nostore-auth-dynamic",
      ]);
      expect(consumeDynamicUsage()).toBe(true);
    });

    it("X-API-Key header is included in cache key", async () => {
      const res1 = await fetch("https://api.example.com/api-key", {
        headers: { "X-API-Key": "key-alice" },
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/api-key", {
        headers: { "X-API-Key": "key-bob" },
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // Different key = different cache
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("auth headers from Request object are included in cache key", async () => {
      const req1 = new Request("https://api.example.com/req-auth", {
        headers: { Authorization: "Bearer alice" },
      });
      const res1 = await fetch(req1, { next: { revalidate: 60 } });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const req2 = new Request("https://api.example.com/req-auth", {
        headers: { Authorization: "Bearer bob" },
      });
      const res2 = await fetch(req2, { next: { revalidate: 60 } });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // Different auth = different cache
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("applies RequestInit overrides when deduping Request inputs", async () => {
      fetchMock.mockImplementation(async (input, init) => {
        requestCount++;
        const request = new Request(input, init);
        return new Response(
          JSON.stringify({
            authorization: request.headers.get("authorization"),
            credentials: request.credentials,
          }),
        );
      });
      const request = new Request("https://api.example.com/req-auth-override", {
        headers: { Authorization: "Bearer base" },
        credentials: "same-origin",
      });

      const [aliceResponse, bobResponse] = await Promise.all([
        fetch(request, {
          cache: "no-store",
          headers: { Authorization: "Bearer alice" },
          credentials: "include",
        }),
        fetch(request, {
          cache: "no-store",
          headers: { Authorization: "Bearer bob" },
          credentials: "omit",
        }),
      ]);

      expect(await aliceResponse.json()).toEqual({
        authorization: "Bearer alice",
        credentials: "include",
      });
      expect(await bobResponse.json()).toEqual({
        authorization: "Bearer bob",
        credentials: "omit",
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("does not persist a deduped response under a different RequestInit cache key", async () => {
      fetchMock.mockImplementation(async (input, init) => {
        requestCount++;
        const request = new Request(input, init);
        return new Response(
          JSON.stringify({
            authorization: request.headers.get("authorization"),
            count: requestCount,
          }),
        );
      });
      const request = new Request("https://api.example.com/req-auth-cache-override");

      const aliceResponse = await fetch(request, {
        headers: { Authorization: "Bearer alice" },
        next: { revalidate: 60 },
      });
      expect(await aliceResponse.json()).toEqual({
        authorization: "Bearer alice",
        count: 1,
      });

      const bobResponse = await fetch(request, {
        headers: { Authorization: "Bearer bob" },
        next: { revalidate: 60 },
      });
      expect(await bobResponse.json()).toEqual({
        authorization: "Bearer bob",
        count: 2,
      });

      startNewFetchCacheScope();
      const cachedBobResponse = await fetch(request, {
        headers: { Authorization: "Bearer bob" },
        next: { revalidate: 60 },
      });
      expect(await cachedBobResponse.json()).toEqual({
        authorization: "Bearer bob",
        count: 2,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("replaces Request headers when deriving the persistent cache key", async () => {
      fetchMock.mockImplementation(async (input, init) => {
        requestCount++;
        const request = new Request(input, init);
        return new Response(
          JSON.stringify({
            authorization: request.headers.get("authorization"),
            count: requestCount,
          }),
        );
      });
      const authenticatedRequest = new Request("https://api.example.com/replaced-headers", {
        headers: { Authorization: "Bearer alice" },
      });

      const anonymousResponse = await fetch(authenticatedRequest, {
        headers: {},
        next: { revalidate: 60 },
      });
      expect(await anonymousResponse.json()).toEqual({
        authorization: null,
        count: 1,
      });

      const authenticatedResponse = await fetch(authenticatedRequest, {
        next: { revalidate: 60 },
      });
      expect(await authenticatedResponse.json()).toEqual({
        authorization: "Bearer alice",
        count: 2,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("includes inherited Request options in the persistent cache key", async () => {
      fetchMock.mockImplementation(async (input, init) => {
        requestCount++;
        const request = new Request(input, init);
        return new Response(
          JSON.stringify({
            redirect: request.redirect,
            count: requestCount,
          }),
        );
      });
      const manualRequest = new Request("https://api.example.com/request-options", {
        redirect: "manual",
      });
      const followRequest = new Request("https://api.example.com/request-options", {
        redirect: "follow",
      });

      const manualResponse = await fetch(manualRequest, {
        next: { revalidate: 60 },
      });
      expect(await manualResponse.json()).toEqual({
        redirect: "manual",
        count: 1,
      });

      const followResponse = await fetch(followRequest, {
        next: { revalidate: 60 },
      });
      expect(await followResponse.json()).toEqual({
        redirect: "follow",
        count: 2,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    // Adapted from Next.js: packages/next/src/server/lib/dedupe-fetch.test.ts
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/dedupe-fetch.test.ts
    it("does not consume an ineligible Request body while checking dedupe eligibility", async () => {
      fetchMock.mockImplementationOnce(async (input) => {
        expect(input).toBe(request);
        expect(request.bodyUsed).toBe(false);
        return new Response(await request.text());
      });
      const request = new Request("https://api.example.com/request-body", {
        method: "POST",
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("stream data"));
            controller.close();
          },
        }),
        duplex: "half",
      } as RequestInit & { duplex: "half" });

      const response = await fetch(request, { cache: "no-store" });

      expect(await response.text()).toBe("stream data");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  // ── cache: 'no-cache' bypass ────────────────────────────────────────

  it("cache: 'no-cache' bypasses cache entirely", async () => {
    const res1 = await fetch("https://api.example.com/nocache", {
      cache: "no-cache" as RequestCache,
    });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const res2 = await fetch("https://api.example.com/nocache", {
      cache: "no-cache" as RequestCache,
    });
    const data2 = await res2.json();
    expect(data2.count).toBe(1); // Same render fetch is deduped
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("cache: 'no-store' with auth headers bypasses cache", async () => {
    const res1 = await fetch("https://api.example.com/nostore-auth", {
      cache: "no-store",
      headers: { Authorization: "Bearer token" },
    });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const res2 = await fetch("https://api.example.com/nostore-auth", {
      cache: "no-store",
      headers: { Authorization: "Bearer token" },
    });
    const data2 = await res2.json();
    expect(data2.count).toBe(1); // Same render fetch is deduped
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("cache: 'no-cache' with auth headers bypasses cache", async () => {
    const res1 = await fetch("https://api.example.com/nocache-auth", {
      cache: "no-cache" as RequestCache,
      headers: { Cookie: "session=alice" },
    });
    const data1 = await res1.json();
    expect(data1.count).toBe(1);

    const res2 = await fetch("https://api.example.com/nocache-auth", {
      cache: "no-cache" as RequestCache,
      headers: { Cookie: "session=bob" },
    });
    const data2 = await res2.json();
    expect(data2.count).toBe(2); // Always fresh
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // ── Cache key: body type handling ─────────────────────────────────

  describe("cache key body type handling", () => {
    it("different string bodies produce separate cache entries", async () => {
      const res1 = await fetch("https://api.example.com/body-str", {
        method: "POST",
        body: '{"type":"a"}',
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/body-str", {
        method: "POST",
        body: '{"type":"b"}',
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // Different body = different cache
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("same string bodies hit the same cache entry", async () => {
      const res1 = await fetch("https://api.example.com/body-same", {
        method: "POST",
        body: '{"query":"test"}',
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/body-same", {
        method: "POST",
        body: '{"query":"test"}',
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(1); // Same body = same cache
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("Uint8Array bodies are included in cache key", async () => {
      const bodyA = new TextEncoder().encode("payload-a");
      const bodyB = new TextEncoder().encode("payload-b");

      const res1 = await fetch("https://api.example.com/body-uint8", {
        method: "POST",
        body: bodyA,
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/body-uint8", {
        method: "POST",
        body: bodyB,
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // Different binary body = different cache
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("same Uint8Array bodies hit the same cache entry", async () => {
      const body1 = new TextEncoder().encode("same-payload");
      const body2 = new TextEncoder().encode("same-payload");

      const res1 = await fetch("https://api.example.com/body-uint8-same", {
        method: "POST",
        body: body1,
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/body-uint8-same", {
        method: "POST",
        body: body2,
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(1); // Same payload = same cache
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("Blob bodies are included in cache key", async () => {
      const blobA = new Blob(["blob-content-a"], { type: "text/plain" });
      const blobB = new Blob(["blob-content-b"], { type: "text/plain" });

      const res1 = await fetch("https://api.example.com/body-blob", {
        method: "POST",
        body: blobA,
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/body-blob", {
        method: "POST",
        body: blobB,
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // Different blob = different cache
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("FormData bodies are included in cache key", async () => {
      const formA = new FormData();
      formA.append("name", "alice");

      const formB = new FormData();
      formB.append("name", "bob");

      const res1 = await fetch("https://api.example.com/body-form", {
        method: "POST",
        body: formA,
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/body-form", {
        method: "POST",
        body: formB,
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // Different form data = different cache
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("FormData values with commas do not collide in the cache key", async () => {
      const formA = new FormData();
      formA.append("name", "a,b");
      formA.append("name", "c");

      const formB = new FormData();
      formB.append("name", "a");
      formB.append("name", "b,c");

      const res1 = await fetch("https://api.example.com/body-form-comma", {
        method: "POST",
        body: formA,
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/body-form-comma", {
        method: "POST",
        body: formB,
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // Different multi-value form data = different cache
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("FormData entry order is preserved in the cache key", async () => {
      const formA = new FormData();
      formA.append("a", "1");
      formA.append("b", "2");
      formA.append("a", "3");

      const formB = new FormData();
      formB.append("a", "1");
      formB.append("a", "3");
      formB.append("b", "2");

      const res1 = await fetch("https://api.example.com/body-form-order", {
        method: "POST",
        body: formA,
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/body-form-order", {
        method: "POST",
        body: formB,
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("FormData file metadata is included in the cache key", async () => {
      const formA = new FormData();
      formA.append("file", new File(["same-bytes"], "a.txt", { type: "text/plain" }));

      const formB = new FormData();
      formB.append("file", new File(["same-bytes"], "b.bin", { type: "application/octet-stream" }));

      const res1 = await fetch("https://api.example.com/body-form-file-metadata", {
        method: "POST",
        body: formA,
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/body-form-file-metadata", {
        method: "POST",
        body: formB,
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("hashes FormData file bytes without lossy text decoding", async () => {
      const makeForm = (byte: number) => {
        const form = new FormData();
        form.append(
          "file",
          new File([Uint8Array.of(byte)], "binary.bin", {
            type: "application/octet-stream",
          }),
        );
        return form;
      };

      const res1 = await fetch("https://api.example.com/body-form-file-binary", {
        method: "POST",
        body: makeForm(0x80),
        next: { revalidate: 60 },
      });
      expect((await res1.json()).count).toBe(1);

      startNewFetchCacheScope();
      const res2 = await fetch("https://api.example.com/body-form-file-binary", {
        method: "POST",
        body: makeForm(0x81),
        next: { revalidate: 60 },
      });
      expect((await res2.json()).count).toBe(2);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("ReadableStream bodies are included in cache key", async () => {
      const streamA = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("stream-a"));
          controller.close();
        },
      });
      const streamB = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("stream-b"));
          controller.close();
        },
      });

      const res1 = await fetch("https://api.example.com/body-stream", {
        method: "POST",
        body: streamA,
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/body-stream", {
        method: "POST",
        body: streamB,
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // Different stream = different cache
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("hashes ReadableStream bytes without lossy text decoding", async () => {
      const makeStream = (byte: number) =>
        new ReadableStream({
          start(controller) {
            controller.enqueue(Uint8Array.of(byte));
            controller.close();
          },
        });

      const res1 = await fetch("https://api.example.com/body-stream-binary", {
        method: "POST",
        body: makeStream(0x80),
        next: { revalidate: 60 },
      });
      expect((await res1.json()).count).toBe(1);

      startNewFetchCacheScope();
      const res2 = await fetch("https://api.example.com/body-stream-binary", {
        method: "POST",
        body: makeStream(0x81),
        next: { revalidate: 60 },
      });
      expect((await res2.json()).count).toBe(2);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    // Workers sends the bytes of these chunks, so they're keyed by those bytes.
    it.each([
      ["DataView", (bytes: Uint8Array) => new DataView(bytes.buffer, 2, 2)],
      ["ArrayBuffer", (bytes: Uint8Array) => bytes.buffer.slice(2, 4)],
      ["Uint16Array", (bytes: Uint8Array) => new Uint16Array(bytes.buffer, 2, 1)],
    ])("keys a ReadableStream body with %s chunks by their bytes", async (_name, toChunk) => {
      // Each chunk covers bytes 2 and 3 of the buffer.
      const read = async (byte: number, outside = 0) => {
        startNewFetchCacheScope();
        const res = await fetch("https://api.example.com/body-stream-view-chunks", {
          method: "POST",
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(toChunk(Uint8Array.of(outside, outside, 0, byte, outside)));
              controller.close();
            },
          }),
          next: { revalidate: 60 },
        });
        return (await res.json()).count;
      };

      expect(await read(0x61)).toBe(1);
      expect(await read(0x62)).toBe(2);
      // Bytes outside the chunk aren't sent, so they aren't keyed.
      expect(await read(0x61, 0xff)).toBe(1);
    });

    // Runtimes send the bytes a view's internal slots cover, whatever its own
    // buffer, byteOffset and byteLength properties say.
    describe.each([
      ["Uint8Array", (buffer: ArrayBuffer) => new Uint8Array(buffer, 2, 2)],
      ["DataView", (buffer: ArrayBuffer) => new DataView(buffer, 2, 2)],
      ["Uint16Array", (buffer: ArrayBuffer) => new Uint16Array(buffer, 2, 1)],
    ])("a %s with shadowed byte range properties", (name, toView) => {
      const shadowedView = (byte: number) => {
        const view = toView(Uint8Array.of(0, 0, 0, byte).buffer);
        const decoy = new Uint8Array(2);
        Object.defineProperties(view, {
          buffer: { value: decoy.buffer },
          byteOffset: { value: 0 },
          byteLength: { value: decoy.byteLength },
        });
        return view;
      };

      it.each([
        ["body", (view: ArrayBufferView): BodyInit => view as BodyInit],
        [
          "ReadableStream chunk",
          (view: ArrayBufferView): BodyInit =>
            new ReadableStream({
              start(controller) {
                controller.enqueue(view);
                controller.close();
              },
            }),
        ],
      ])("is keyed as a %s by the bytes it covers", async (source, toBody) => {
        const read = async (byte: number) => {
          startNewFetchCacheScope();
          const res = await fetch(`https://api.example.com/body-shadowed-view/${name}/${source}`, {
            method: "POST",
            body: toBody(shadowedView(byte)),
            next: { revalidate: 60 },
          });
          return (await res.json()).count;
        };

        expect(await read(0x61)).toBe(1);
        expect(await read(0x62)).toBe(2);
        expect(await read(0x61)).toBe(1);
      });
    });

    it("sends every chunk of a ReadableStream body with mixed chunk types", async () => {
      await fetch("https://api.example.com/body-stream-mixed-chunks", {
        method: "POST",
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(Uint8Array.of(0x61));
            controller.enqueue(new DataView(Uint8Array.of(0x62).buffer));
            controller.enqueue(Uint8Array.of(0x63));
            controller.close();
          },
        }),
        next: { revalidate: 60 },
      });

      const body = (fetchMock.mock.calls[0][1] as RequestInit).body;
      expect([...new Uint8Array(await new Response(body).arrayBuffer())]).toEqual([
        0x61, 0x62, 0x63,
      ]);
    });

    // Bodies such as async iterables are built into a Request as fetch would,
    // and keyed by that Request's bytes.
    describe("bodies built into a Request", () => {
      const read = async (body: unknown, init: RequestInit = {}) => {
        startNewFetchCacheScope();
        const res = await fetch("https://api.example.com/body-built-request", {
          method: "POST",
          body: body as BodyInit,
          duplex: "half",
          next: { revalidate: 60 },
          ...init,
        } as RequestInit);
        return (await res.json()).count as number;
      };
      // The request as fetch sends it, with any init body in place of its own.
      const sent = (callIndex: number) => {
        const [input, init] = fetchMock.mock.calls[callIndex];
        return new Request(input, init);
      };
      async function* iterable(...chunks: string[]) {
        for (const chunk of chunks) yield new TextEncoder().encode(chunk);
      }

      it("keys async iterable bodies by their bytes and sends each body", async () => {
        expect(await read(iterable('{"user":', '"a"}'))).toBe(1);
        expect(await read(iterable('{"user":', '"b"}'))).toBe(2);
        expect(await read(iterable('{"user":"a"}'))).toBe(1);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(await sent(0).text()).toBe('{"user":"a"}');
        expect(await sent(1).text()).toBe('{"user":"b"}');
      });

      it("keys bodies the runtime converts to strings by that string", async () => {
        expect(await read({ toString: () => "a" })).toBe(1);
        expect(await read({ toString: () => "b" })).toBe(2);
        expect(await read({ toString: () => "a" })).toBe(1);
        expect(sent(0).headers.get("content-type")).toBe("text/plain;charset=UTF-8");
        expect(await sent(1).text()).toBe("b");
      });

      it("sends objects shaped like FormData or a Blob as the runtime does", async () => {
        // An array has keys() and a Response has arrayBuffer(), but neither is
        // a FormData or Blob body.
        expect(await read([1, 2])).toBe(1);
        expect(await read([1, 3])).toBe(2);
        expect(await read(new Response("payload"))).toBe(3);
        expect(await sent(0).text()).toBe("1,2");
        expect(await sent(2).text()).toBe("[object Response]");
      });

      it("keys a form body's bytes as sent", async () => {
        const form = { headers: { "content-type": "application/x-www-form-urlencoded" } };
        expect(await read({ toString: () => "a=%41" }, form)).toBe(1);
        expect(await read({ toString: () => "a=A" }, form)).toBe(2);
        expect(await read({ toString: () => "a=%41" }, form)).toBe(1);
      });

      it("rejects a body fetch would reject before reading it", async () => {
        let pulls = 0;
        async function* body() {
          pulls++;
          yield new TextEncoder().encode("a");
        }
        await expect(read(body(), { method: "GET" })).rejects.toThrow(TypeError);
        expect(pulls).toBe(0);
        expect(fetchMock).not.toHaveBeenCalled();
      });

      it("keys a Request body's ArrayBuffer chunks by their bytes", async () => {
        const readRequest = async (byte: number) => {
          startNewFetchCacheScope();
          const request = new Request("https://api.example.com/body-request-buffer-chunks", {
            method: "POST",
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(Uint8Array.of(byte).buffer);
                controller.close();
              },
            }),
            duplex: "half",
          } as RequestInit);
          const res = await fetch(request, { next: { revalidate: 60 } });
          return (await res.json()).count;
        };
        expect(await readRequest(0x61)).toBe(1);
        expect(await readRequest(0x62)).toBe(2);
        expect(await readRequest(0x61)).toBe(1);
      });

      it("fetches a Request body with string chunks uncached", async () => {
        const request = () =>
          new Request("https://api.example.com/body-request-string-chunks", {
            method: "POST",
            body: new ReadableStream({
              start(controller) {
                controller.enqueue("a");
                controller.close();
              },
            }),
            duplex: "half",
          } as RequestInit);
        startNewFetchCacheScope();
        await fetch(request(), { next: { revalidate: 60 } });
        startNewFetchCacheScope();
        await fetch(request(), { next: { revalidate: 60 } });
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });
    });
  });

  // ── Cache key: header inclusion (all headers minus blocklist) ──────

  describe("cache key header inclusion", () => {
    it("different Accept headers produce separate cache entries", async () => {
      const res1 = await fetch("https://api.example.com/accept-test", {
        headers: { Accept: "application/json" },
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/accept-test", {
        headers: { Accept: "text/html" },
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // Different Accept = different cache
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("different Accept-Language headers produce separate cache entries", async () => {
      const res1 = await fetch("https://api.example.com/lang-test", {
        headers: { "Accept-Language": "en-US" },
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/lang-test", {
        headers: { "Accept-Language": "fr-FR" },
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // Different language = different cache
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("custom headers are included in cache key", async () => {
      const res1 = await fetch("https://api.example.com/custom-hdr", {
        headers: { "X-Feature-Flag": "variant-a" },
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/custom-hdr", {
        headers: { "X-Feature-Flag": "variant-b" },
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // Different custom header = different cache
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("traceparent and tracestate headers are excluded from cache key", async () => {
      const res1 = await fetch("https://api.example.com/trace-test", {
        headers: {
          traceparent: "00-trace-id-1-01",
          tracestate: "vendor=value1",
          "X-Custom": "same",
        },
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      // Same request but different trace headers — should hit cache
      const res2 = await fetch("https://api.example.com/trace-test", {
        headers: {
          traceparent: "00-trace-id-2-01",
          tracestate: "vendor=value2",
          "X-Custom": "same",
        },
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(1); // Cached — trace headers excluded from key
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("same headers produce same cache entry regardless of order", async () => {
      const res1 = await fetch("https://api.example.com/hdr-order", {
        headers: new Headers([
          ["X-First", "1"],
          ["X-Second", "2"],
        ]),
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      // Headers in different construction order — Headers object normalizes
      const res2 = await fetch("https://api.example.com/hdr-order", {
        headers: new Headers([
          ["X-Second", "2"],
          ["X-First", "1"],
        ]),
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(1); // Same cache entry
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("requests with no headers vs with headers get separate cache entries", async () => {
      const res1 = await fetch("https://api.example.com/hdr-vs-none", {
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/hdr-vs-none", {
        headers: { "X-Extra": "present" },
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // Different cache entry
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  // ── Requests changed after fetch is called ──────────────────────────

  // fetch copies its request when it is called. A cached fetch's key is built,
  // and it is sent, only after awaits, so a request the caller changes in the
  // meantime must be neither sent nor keyed with the change. Otherwise a key
  // built for one request caches the response to another.
  describe("a request changed after fetch is called", () => {
    type WorkersInit = RequestInit & { cf?: Record<string, unknown> };
    type ChangedRequest = { input: string | URL | Request; init?: WorkersInit; change(): void };

    const url = "https://api.example.com/changed-request";
    const encode = (value: string) => new TextEncoder().encode(value);
    const stream = (chunk: Uint8Array) =>
      new ReadableStream({
        start(controller) {
          controller.enqueue(chunk);
          controller.close();
        },
      });

    beforeEach(() => {
      fetchMock.mockImplementation(async (input, init) => {
        requestCount++;
        const request = new Request(input, init);
        const cf =
          (init as WorkersInit | undefined)?.cf ?? (input as { cf?: Record<string, unknown> }).cf;
        const sent = [
          request.url,
          ...request.headers.values(),
          await request.text(),
          JSON.stringify(cf),
        ].join(" ");
        return Response.json({ sent, count: requestCount });
      });
    });

    it.each<[string, () => ChangedRequest]>([
      [
        "a URL",
        () => {
          const input = new URL(`${url}?user=alice`);
          return { input, change: () => input.searchParams.set("user", "bobby") };
        },
      ],
      [
        "a Headers object",
        () => {
          const headers = new Headers({ "x-user": "alice" });
          return { input: url, init: { headers }, change: () => headers.set("x-user", "bobby") };
        },
      ],
      [
        "a headers record",
        () => {
          const headers: Record<string, string> = { "x-user": "alice" };
          return { input: url, init: { headers }, change: () => (headers["x-user"] = "bobby") };
        },
      ],
      [
        "a headers array",
        () => {
          const headers: [string, string][] = [["x-user", "alice"]];
          return { input: url, init: { headers }, change: () => (headers[0][1] = "bobby") };
        },
      ],
      [
        "a Request's headers",
        () => {
          const input = new Request(url, { headers: { "x-user": "alice" } });
          return { input, change: () => input.headers.set("x-user", "bobby") };
        },
      ],
      [
        "a RequestInit cf",
        () => {
          const cf = { resolveOverride: "alice.example.com" };
          return { input: url, init: { cf }, change: () => (cf.resolveOverride = "bobby") };
        },
      ],
      [
        "a Request's cf",
        () => {
          const cf = { resolveOverride: "alice.example.com" };
          // Node's Request drops `cf`; workerd's Request carries it.
          const input = new Request(url);
          Object.defineProperty(input, "cf", { value: cf, configurable: true });
          return { input, change: () => (cf.resolveOverride = "bobby") };
        },
      ],
      [
        "a cf option's nested value",
        () => {
          const cf = { cacheTags: ["alice"] };
          return { input: url, init: { cf }, change: () => (cf.cacheTags[0] = "bobby") };
        },
      ],
      [
        "a cf option's nested value beside one JSON can't hold",
        () => {
          const cf = { image: { format: "alice", ignored: () => {} } };
          return { input: url, init: { cf }, change: () => (cf.image.format = "bobby") };
        },
      ],
      [
        "a Uint8Array body",
        () => {
          const body = encode("alice");
          return {
            input: url,
            init: { method: "POST", body },
            change: () => body.set(encode("bobby")),
          };
        },
      ],
      [
        "a URLSearchParams body",
        () => {
          const body = new URLSearchParams({ user: "alice" });
          return {
            input: url,
            init: { method: "POST", body },
            change: () => body.set("user", "bobby"),
          };
        },
      ],
      [
        "a FormData body",
        () => {
          const body = new FormData();
          body.set("user", "alice");
          return {
            input: url,
            init: { method: "POST", body },
            change: () => body.set("user", "bobby"),
          };
        },
      ],
      [
        "a FormData body's File name",
        () => {
          const file = new File(["data"], "alice.txt");
          const body = new FormData();
          body.set("file", file);
          return {
            input: url,
            init: { method: "POST", body },
            change: () => Object.defineProperty(file, "name", { value: "bobby.txt" }),
          };
        },
      ],
      [
        "a ReadableStream body's chunk",
        () => {
          const chunk = encode("alice");
          return {
            input: url,
            init: { method: "POST", body: stream(chunk), duplex: "half" } as WorkersInit,
            change: () => chunk.set(encode("bobby")),
          };
        },
      ],
      [
        "a Request body's chunk",
        () => {
          const chunk = encode("alice");
          const input = new Request(url, {
            method: "POST",
            body: stream(chunk),
            duplex: "half",
          } as RequestInit);
          return { input, change: () => chunk.set(encode("bobby")) };
        },
      ],
    ])("%s isn't sent or keyed with the change", async (_, changedRequest) => {
      const read = async ({ input, init }: ChangedRequest) =>
        (await fetch(input, { ...init, next: { revalidate: 60 } })).json();

      // Change the request while its cached response is read: after its key
      // is built, and before it is sent.
      const handler = getCacheHandler();
      const get = handler.get.bind(handler);
      const request = changedRequest();
      vi.spyOn(handler, "get").mockImplementationOnce(async (...args) => {
        request.change();
        return get(...args);
      });

      const response = await read(request);
      expect(response.sent).toContain("alice");
      expect(response.sent).not.toContain("bobby");
      // The same request, unchanged, reads that response from the cache.
      expect(await read(changedRequest())).toEqual(response);
    });
  });

  // ── Workers cf.resolveOverride ──────────────────────────────────────

  describe("cf.resolveOverride in cache keys", () => {
    type WorkersInit = RequestInit & { cf?: Record<string, unknown> };

    // Node's Request drops `cf`; workerd's Request carries it.
    function requestWithCf(url: string, cf: Record<string, unknown>): Request {
      const request = new Request(url);
      Object.defineProperty(request, "cf", { value: cf, configurable: true });
      return request;
    }

    function readOrigin(input: string | URL | Request, init?: RequestInit): unknown {
      const initCf = (init as WorkersInit | undefined)?.cf;
      if (initCf !== undefined) return initCf.resolveOverride ?? null;
      return (input as { cf?: { resolveOverride?: unknown } }).cf?.resolveOverride ?? null;
    }

    beforeEach(() => {
      fetchMock.mockImplementation(async (input, init) => {
        requestCount++;
        return new Response(
          JSON.stringify({ origin: readOrigin(input, init), count: requestCount }),
        );
      });
    });

    async function cachedFetch(cf: Record<string, unknown>) {
      const init: WorkersInit = { cf, next: { revalidate: 60 } };
      return (await fetch("https://api.example.com/tenant-data", init)).json();
    }

    it("keeps different origins in separate persistent entries", async () => {
      expect(await cachedFetch({ resolveOverride: "origin-a.example.com" })).toEqual({
        origin: "origin-a.example.com",
        count: 1,
      });

      startNewFetchCacheScope();
      expect(await cachedFetch({ resolveOverride: "origin-b.example.com" })).toEqual({
        origin: "origin-b.example.com",
        count: 2,
      });

      startNewFetchCacheScope();
      expect(await cachedFetch({ resolveOverride: "origin-a.example.com" })).toEqual({
        origin: "origin-a.example.com",
        count: 1,
      });
      expect(await cachedFetch({ resolveOverride: "origin-b.example.com" })).toEqual({
        origin: "origin-b.example.com",
        count: 2,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("ignores cf properties that do not select the origin", async () => {
      await cachedFetch({ resolveOverride: "origin-a.example.com", cacheTtl: 5 });

      startNewFetchCacheScope();
      const cached = await cachedFetch({
        resolveOverride: "origin-a.example.com",
        cacheTtlByStatus: { "100-599": -1 },
        cacheTags: ["tenant-a"],
      });
      expect(cached).toEqual({ origin: "origin-a.example.com", count: 1 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("keys a Request input's resolveOverride, replaced by a RequestInit cf", async () => {
      const request = requestWithCf("https://api.example.com/request-cf", {
        resolveOverride: "origin-a.example.com",
      });

      const inherited = await fetch(request, { next: { revalidate: 60 } });
      expect(await inherited.json()).toEqual({ origin: "origin-a.example.com", count: 1 });

      startNewFetchCacheScope();
      const overrideInit: WorkersInit = {
        cf: { resolveOverride: "origin-b.example.com" },
        next: { revalidate: 60 },
      };
      const overridden = await fetch(request, overrideInit);
      expect(await overridden.json()).toEqual({ origin: "origin-b.example.com", count: 2 });

      startNewFetchCacheScope();
      const plain = await fetch("https://api.example.com/request-cf", { next: { revalidate: 60 } });
      expect(await plain.json()).toEqual({ origin: null, count: 3 });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("dedupes render fetches only within the same origin", async () => {
      const fetchOrigin = (cf: Record<string, unknown>) => {
        const init: WorkersInit = { cf, cache: "no-store" };
        return fetch("https://api.example.com/tenant-dedupe", init).then((res) => res.json());
      };

      const [a1, b, a2] = await Promise.all([
        fetchOrigin({ resolveOverride: "origin-a.example.com" }),
        fetchOrigin({ resolveOverride: "origin-b.example.com" }),
        fetchOrigin({ resolveOverride: "origin-a.example.com", cacheTtl: 5 }),
      ]);

      expect(a1).toEqual({ origin: "origin-a.example.com", count: 1 });
      expect(b).toEqual({ origin: "origin-b.example.com", count: 2 });
      expect(a2).toEqual(a1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  // ── Body restoration after cache key generation ───────────────────

  describe("body restoration (_ogBody)", () => {
    // Next.js sends a stream body as the bytes it was keyed by, too.
    it("ReadableStream body is sent as the bytes its cache key was built from", async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("stream-body-content"));
          controller.close();
        },
      });

      await fetch("https://api.example.com/stream-restore", {
        method: "POST",
        body: stream,
        next: { revalidate: 60 },
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const init = fetchMock.mock.calls[0][1] as RequestInit;
      expect(init.body).toBeInstanceOf(Uint8Array);
      expect(new TextDecoder().decode(init.body as Uint8Array)).toBe("stream-body-content");
    });

    it("Blob body is correctly passed to real fetch after cache key generation", async () => {
      const blob = new Blob(["blob-body-content"], { type: "text/plain" });

      await fetch("https://api.example.com/blob-restore", {
        method: "POST",
        body: blob,
        next: { revalidate: 60 },
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const call = fetchMock.mock.calls[0];
      const init = call[1] as RequestInit;
      // The body should be a Blob (reconstructed)
      expect(init.body).toBeInstanceOf(Blob);
      const text = await (init.body as Blob).text();
      expect(text).toBe("blob-body-content");
    });

    it("Uint8Array body is correctly passed to real fetch after cache key generation", async () => {
      const body = new TextEncoder().encode("uint8-body-content");

      await fetch("https://api.example.com/uint8-restore", {
        method: "POST",
        body: body,
        next: { revalidate: 60 },
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const call = fetchMock.mock.calls[0];
      const init = call[1] as RequestInit;
      expect(init.body).toBeInstanceOf(Uint8Array);
      const decoded = new TextDecoder().decode(init.body as Uint8Array);
      expect(decoded).toBe("uint8-body-content");
    });

    it("string body is correctly passed to real fetch after cache key generation", async () => {
      await fetch("https://api.example.com/string-restore", {
        method: "POST",
        body: '{"key":"value"}',
        next: { revalidate: 60 },
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const call = fetchMock.mock.calls[0];
      const init = call[1] as RequestInit;
      expect(init.body).toBe('{"key":"value"}');
    });

    it("Request object body is still passed through after cache key generation", async () => {
      const request = new Request("https://api.example.com/request-restore", {
        method: "POST",
        body: "request-body-content",
        headers: { "content-type": "text/plain" },
      });

      await fetch(request, { next: { revalidate: 60 } });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [forwardedRequest, forwardedInit] = fetchMock.mock.calls[0];
      expect(forwardedRequest).toBe(request);
      expect(await new Request(forwardedRequest, forwardedInit).text()).toBe(
        "request-body-content",
      );
    });

    it("already-consumed Request bodies bypass cache key generation and defer to the underlying fetch", async () => {
      fetchMock.mockImplementation(async (input: string | URL | Request, _init?: RequestInit) => {
        if (input instanceof Request && input.bodyUsed) {
          throw new TypeError("body already used");
        }
        return defaultFetchMockImplementation(input, _init);
      });

      const request = new Request("https://api.example.com/request-used", {
        method: "POST",
        body: "request-body-content",
        headers: { "content-type": "text/plain" },
      });
      await request.text();

      await expect(fetch(request, { next: { revalidate: 60 } })).rejects.toThrow(
        "body already used",
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("cache key oversized body safeguards", () => {
    it("oversized Blob body bypasses cache and still fetches", async () => {
      const largeBlob = new Blob(["x".repeat(1024 * 1024 + 1)]);

      const res1 = await fetch("https://api.example.com/large-blob", {
        method: "POST",
        body: largeBlob,
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/large-blob", {
        method: "POST",
        body: largeBlob,
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // bypassed cache because body is oversized
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("oversized ReadableStream body bypasses cache and preserves stream body", async () => {
      const makeLargeStream = () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(1024 * 1024 + 1));
            controller.close();
          },
        });

      await fetch("https://api.example.com/large-stream", {
        method: "POST",
        body: makeLargeStream(),
        next: { revalidate: 60 },
      });

      await fetch("https://api.example.com/large-stream", {
        method: "POST",
        body: makeLargeStream(),
        next: { revalidate: 60 },
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      const init = fetchMock.mock.calls[0][1] as RequestInit;
      expect(init.body).toBeInstanceOf(ReadableStream);
    });

    it("oversized Uint8Array body bypasses cache and still fetches", async () => {
      const largeBuffer = new Uint8Array(1024 * 1024 + 1);

      const res1 = await fetch("https://api.example.com/large-uint8", {
        method: "POST",
        body: largeBuffer,
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/large-uint8", {
        method: "POST",
        body: largeBuffer,
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // bypassed cache because body is oversized
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("oversized string body bypasses cache and still fetches", async () => {
      const largeString = "x".repeat(1024 * 1024 + 1);

      const res1 = await fetch("https://api.example.com/large-string", {
        method: "POST",
        body: largeString,
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/large-string", {
        method: "POST",
        body: largeString,
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // bypassed cache because body is oversized
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("oversized body with explicit cache opt-in does not mark page output dynamic", async () => {
      await fetch("https://api.example.com/large-body-page-output", {
        method: "POST",
        body: "x".repeat(1024 * 1024 + 1),
        cache: "force-cache",
      });

      // The developer opted into caching; failing to build a cache key is an
      // internal vinext limitation, not an explicit uncached-fetch decision.
      // The fetch is recorded as a dynamic fetch observation, but the page is
      // not marked dynamic.
      expect(consumeDynamicUsage()).toBe(false);
      expect(peekDynamicFetchObservations()).toContain(
        "https://api.example.com/large-body-page-output",
      );
      // An explicit cache opt-in isn't an uncached fetch for cacheComponents.
      expect(peekUncachedFetchObservation()).toBe(false);
    });

    it("oversized Request body bypasses cache without cloning the body when content-length exceeds the limit", async () => {
      const cloneSpy = vi.spyOn(Request.prototype, "clone");
      const request = new Request("https://api.example.com/large-request-stream", {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(1024 * 1024 + 1),
        },
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array([1]));
            controller.close();
          },
        }),
        duplex: "half",
      } as RequestInit & { duplex: "half" });

      try {
        const res = await fetch(request, { next: { revalidate: 60 } });
        const data = await res.json();

        expect(data.count).toBe(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(cloneSpy).not.toHaveBeenCalled();
        expect(request.bodyUsed).toBe(false);
      } finally {
        cloneSpy.mockRestore();
      }
    });

    it("ReadableStream with many small chunks accumulating past limit bypasses cache", async () => {
      const chunkSize = 64 * 1024; // 64 KiB per chunk
      const numChunks = 17; // 17 * 64 KiB = 1088 KiB > 1 MiB

      const makeLargeMultiChunkStream = () =>
        new ReadableStream({
          start(controller) {
            for (let i = 0; i < numChunks; i++) {
              controller.enqueue(new Uint8Array(chunkSize));
            }
            controller.close();
          },
        });

      const res1 = await fetch("https://api.example.com/large-multi-chunk", {
        method: "POST",
        body: makeLargeMultiChunkStream(),
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/large-multi-chunk", {
        method: "POST",
        body: makeLargeMultiChunkStream(),
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // bypassed cache because cumulative size exceeds limit
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("does not wait for one tee branch to cancel before oversized stream fallback", async () => {
      let chunk = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunk >= 10) {
            controller.close();
            return;
          }
          chunk++;
          controller.enqueue(new Uint8Array(600 * 1024));
        },
      });
      let timeout: ReturnType<typeof setTimeout> | undefined;

      try {
        const response = await Promise.race([
          fetch("https://api.example.com/large-pull-stream", {
            method: "POST",
            body: stream,
            next: { revalidate: 60 },
          }),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error("oversized stream fallback timed out")),
              1_000,
            );
          }),
        ]);

        expect((await response.json()).count).toBe(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        clearTimeout(timeout);
      }
    });

    it("FormData with large File entry bypasses cache and still fetches", async () => {
      const largeContent = "x".repeat(1024 * 1024 + 1);
      const largeFile = new File([largeContent], "big.txt", { type: "text/plain" });
      const form = new FormData();
      form.append("file", largeFile);

      const res1 = await fetch("https://api.example.com/large-formdata", {
        method: "POST",
        body: form,
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/large-formdata", {
        method: "POST",
        body: form,
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // bypassed cache because file is oversized
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("FormData with oversized File metadata bypasses cache key generation", async () => {
      const form = new FormData();
      form.append("file", new File([], `${"x".repeat(1024 * 1024)}.txt`));

      const res1 = await fetch("https://api.example.com/large-formdata-metadata", {
        method: "POST",
        body: form,
        next: { revalidate: 60 },
      });
      expect((await res1.json()).count).toBe(1);

      const res2 = await fetch("https://api.example.com/large-formdata-metadata", {
        method: "POST",
        body: form,
        next: { revalidate: 60 },
      });
      expect((await res2.json()).count).toBe(2);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  // ── URLSearchParams body ──────────────────────────────────────────

  describe("URLSearchParams body", () => {
    it("different URLSearchParams bodies produce separate cache entries", async () => {
      const paramsA = new URLSearchParams({ q: "alpha" });
      const paramsB = new URLSearchParams({ q: "beta" });

      const res1 = await fetch("https://api.example.com/body-usp", {
        method: "POST",
        body: paramsA,
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/body-usp", {
        method: "POST",
        body: paramsB,
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2); // Different params = different cache
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("same URLSearchParams bodies hit the same cache entry", async () => {
      const params1 = new URLSearchParams({ q: "same" });
      const params2 = new URLSearchParams({ q: "same" });

      const res1 = await fetch("https://api.example.com/body-usp-same", {
        method: "POST",
        body: params1,
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/body-usp-same", {
        method: "POST",
        body: params2,
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(1); // Same params = cached
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("explicit URLSearchParams charset headers remain part of the cache key", async () => {
      const res1 = await fetch("https://api.example.com/body-usp-charset", {
        method: "POST",
        body: new URLSearchParams({ q: "same" }),
        headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
        next: { revalidate: 60 },
      });
      const data1 = await res1.json();
      expect(data1.count).toBe(1);

      const res2 = await fetch("https://api.example.com/body-usp-charset", {
        method: "POST",
        body: new URLSearchParams({ q: "same" }),
        headers: { "content-type": "application/x-www-form-urlencoded; charset=shift_jis" },
        next: { revalidate: 60 },
      });
      const data2 = await res2.json();
      expect(data2.count).toBe(2);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  // ── Set-Cookie stripping from cached responses ──────────────────────────

  describe("Set-Cookie header stripping", () => {
    it("does not include Set-Cookie in cached response headers", async () => {
      fetchMock.mockImplementationOnce(
        async () =>
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: {
              "content-type": "application/json",
              "set-cookie": "session=abc123; Path=/; HttpOnly",
              "x-custom": "keep-me",
            },
          }),
      );

      // First request — response has Set-Cookie
      const res1 = await fetch("https://api.example.com/set-cookie-test", {
        next: { revalidate: 300 },
      });
      expect(res1.headers.get("set-cookie")).toBe("session=abc123; Path=/; HttpOnly");
      expect(res1.headers.get("x-custom")).toBe("keep-me");

      // Second request — served from cache, Set-Cookie must be absent
      const res2 = await fetch("https://api.example.com/set-cookie-test", {
        next: { revalidate: 300 },
      });
      expect(res2.headers.get("set-cookie")).toBeNull();
      expect(res2.headers.get("x-custom")).toBe("keep-me");
    });
  });

  describe("fetch tracing outcomes", () => {
    // Ported from Next.js: packages/next/src/server/lib/patch-fetch.test.ts
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/patch-fetch.test.ts
    it("records cache miss and hit outcomes", async () => {
      startTracingRecorder();

      await fetch("https://api.example.com/traced-cache", { next: { revalidate: 60 } });
      await fetch("https://api.example.com/traced-cache", { next: { revalidate: 60 } });

      expect(tracedFetchSpans.map(({ attributes }) => attributes)).toEqual([
        expect.objectContaining({
          "next.fetch.idx": 2,
          "next.fetch.cache_status": "miss",
          "next.fetch.cache_reason": "revalidate: 60",
        }),
        expect.objectContaining({
          "next.fetch.idx": 3,
          "next.fetch.cache_status": "hit",
          "next.fetch.cache_reason": "revalidate: 60",
        }),
      ]);
    });

    it("records explicit no-store as a skipped fetch", async () => {
      startTracingRecorder();

      await fetch("https://api.example.com/traced-no-store", { cache: "no-store" });

      expect(tracedFetchSpans[0]?.attributes).toMatchObject({
        "next.fetch.idx": 2,
        "next.fetch.cache_status": "skip",
        "next.fetch.cache_reason": "cache: no-store",
      });
    });

    it("does not record cache outcomes outside a request work context", async () => {
      cleanup?.();
      cleanup = null;
      startTracingRecorder();

      await fetch("https://api.example.com/outside-request", { cache: "no-store" });

      expect(tracedFetchSpans[0]?.attributes).not.toHaveProperty("next.fetch.idx");
      expect(tracedFetchSpans[0]?.attributes).not.toHaveProperty("next.fetch.cache_status");
      expect(tracedFetchSpans[0]?.attributes).not.toHaveProperty("next.fetch.cache_reason");
    });

    it("keeps internal fetches out of public framework tracing and caching", async () => {
      startTracingRecorder();
      const init = { next: { internal: true } } as unknown as RequestInit;

      await fetch("https://api.example.com/internal", init);

      expect(tracedFetchSpans).toEqual([]);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect((fetchMock.mock.calls[0]?.[1]?.next as { internal?: boolean })?.internal).toBe(true);
    });
  });
});
