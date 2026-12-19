/**
 * A "use cache" HIT must contribute the same lifetime claim (revalidate, expire,
 * stale) to the enclosing request as the MISS that produced it, whatever data
 * cache handler stores the entry. Next.js's `use cache` handler `CacheEntry`
 * has required `stale`/`revalidate`/`expire` fields
 * (packages/next/src/server/lib/cache-handlers/types.ts), so a warm entry always
 * carries them. vinext's `CacheHandlerValue.cacheControl` is optional, and a
 * custom data cache adapter that returns the stored value without it loses all
 * three claims on a warm HIT.
 */
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  MemoryCacheHandler,
  configureMemoryCacheHandler,
  setDataCacheHandler,
  type CacheHandler,
  type CacheHandlerValue,
  type IncrementalCacheValue,
} from "../packages/vinext/src/shims/cache-handler.js";
import { registerCachedFunction } from "../packages/vinext/src/shims/cache-runtime.js";
import { cacheLife } from "../packages/vinext/src/shims/cache.js";
import { _peekRequestScopedCacheLife } from "../packages/vinext/src/shims/cache-request-state.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";

// A custom remote data cache adapter that round-trips the stored value (which
// every handler must) but not the optional `ctx.cacheControl`.
class ValueOnlyAdapter implements CacheHandler {
  private readonly store = new Map<string, CacheHandlerValue>();
  async get(key: string): Promise<CacheHandlerValue | null> {
    return this.store.get(key) ?? null;
  }
  async set(key: string, data: IncrementalCacheValue | null): Promise<void> {
    if (data) this.store.set(key, { lastModified: Date.now(), value: data });
  }
  async revalidateTag(): Promise<void> {}
}

// One that returns only part of `ctx.cacheControl`, which is valid: its
// `expire` and `stale` are optional.
class PartialCacheControlAdapter implements CacheHandler {
  private readonly store = new Map<string, CacheHandlerValue>();
  async get(key: string): Promise<CacheHandlerValue | null> {
    return this.store.get(key) ?? null;
  }
  async set(
    key: string,
    data: IncrementalCacheValue | null,
    ctx?: { cacheControl?: { revalidate: number | false } },
  ): Promise<void> {
    if (!data || !ctx?.cacheControl) return;
    const cacheControl = { revalidate: ctx.cacheControl.revalidate };
    this.store.set(key, { lastModified: Date.now(), value: data, cacheControl });
  }
  async revalidateTag(): Promise<void> {}
}

// The same, storing the value as JSON, as a remote store would: an infinite
// lifetime comes back as `null`.
class JsonValueOnlyAdapter implements CacheHandler {
  private readonly store = new Map<string, string>();
  async get(key: string): Promise<CacheHandlerValue | null> {
    const stored = this.store.get(key);
    return stored === undefined ? null : { lastModified: Date.now(), value: JSON.parse(stored) };
  }
  async set(key: string, data: IncrementalCacheValue | null): Promise<void> {
    if (data) this.store.set(key, JSON.stringify(data));
  }
  async revalidateTag(): Promise<void> {}
}

const requestLife = (fn: () => Promise<unknown>) =>
  runWithRequestContext(createRequestContext(), async () => {
    await fn();
    return _peekRequestScopedCacheLife();
  });

describe('"use cache: remote" HIT from a handler that drops cacheControl', () => {
  beforeEach(() => {
    configureMemoryCacheHandler({ cacheMaxMemorySize: 50 * 1024 * 1024 });
    setDataCacheHandler(new ValueOnlyAdapter());
  });
  afterEach(() => {
    setDataCacheHandler(new MemoryCacheHandler());
  });

  it("contributes the same lifetime to the request on a warm HIT as on the MISS", async () => {
    let runs = 0;
    const cached = registerCachedFunction(
      async () => {
        cacheLife({ stale: 60, revalidate: 120, expire: 3600 });
        return `value-${++runs}`;
      },
      "test:custom-handler-drops-cache-control",
      "remote",
    );

    const missLife = await requestLife(() => cached());
    expect(missLife).toMatchObject({ stale: 60, revalidate: 120, expire: 3600 });

    const hitLife = await requestLife(() => cached());
    expect(runs).toBe(1); // the second call was a HIT
    expect(hitLife).toEqual(missLife);
  });

  it("reads an infinite lifetime a JSON round-trip lost as no claim", async () => {
    setDataCacheHandler(new JsonValueOnlyAdapter());
    let runs = 0;
    const cached = registerCachedFunction(
      async () => {
        cacheLife({ stale: 60, revalidate: 120, expire: Infinity });
        return `value-${++runs}`;
      },
      "test:json-handler-drops-cache-control",
      "remote",
    );

    await requestLife(() => cached());
    const hitLife = await requestLife(() => cached());
    expect(runs).toBe(1);
    expect(hitLife).toEqual({ stale: 60, revalidate: 120 });
  });

  it("takes the fields a partial cacheControl leaves out from the value", async () => {
    setDataCacheHandler(new PartialCacheControlAdapter());
    let runs = 0;
    const cached = registerCachedFunction(
      async () => {
        cacheLife({ stale: 60, revalidate: 120, expire: 3600 });
        return `value-${++runs}`;
      },
      "test:partial-cache-control",
      "remote",
    );

    const missLife = await requestLife(() => cached());
    const hitLife = await requestLife(() => cached());
    expect(runs).toBe(1);
    expect(hitLife).toEqual(missLife);
  });
});
