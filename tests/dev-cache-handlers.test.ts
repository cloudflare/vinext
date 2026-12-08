/**
 * Dev-only "use cache" handler behavior, ported from Next.js:
 *
 * - vercel/next.js#94662 (cloudflare/vinext#1936): under the dev server the
 *   default in-memory handler serves an entry stale until
 *   `max(expire, MIN_PRERENDERABLE_EXPIRE)`, not until it expires.
 * - vercel/next.js#94694 (cloudflare/vinext#1937): a dedicated, dev-only,
 *   never-configurable private handler, keyed by the request's cookies and
 *   headers minus transport headers.
 * - vercel/next.js#94784 (cloudflare/vinext#2110): `cacheMaxMemorySize: 0`
 *   gets a real in-memory handler in dev, and a configured handler gets a
 *   built-in in-memory front (TieredCacheHandler).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  MemoryCacheHandler,
  TieredCacheHandler,
  computeDevPrivateCacheKeyRequestSuffix,
  configureMemoryCacheHandler,
  getDataCacheHandler,
  getDevPrivateCacheHandler,
  getUseCacheHandler,
  revalidateTagOnDataCacheHandlers,
  setDataCacheHandler,
  type CacheHandler,
  type CacheHandlerValue,
  type CachedFetchValue,
  type IncrementalCacheValue,
} from "../packages/vinext/src/shims/cache-handler.js";

const GLOBAL_KEYS = [
  "vinext.cacheHandler",
  "vinext.configuredCacheHandler",
  "vinext.explicitCacheHandler",
  "vinext.lazyCacheHandler",
  "vinext.devSizeZeroCacheHandler",
  "vinext.devPrivateCacheHandler",
  "vinext.devTieredCacheHandlers",
  "vinext.devFrontCacheHandlers",
];

function resetHandlerGlobals(): void {
  const g = globalThis as unknown as Record<PropertyKey, unknown>;
  for (const key of GLOBAL_KEYS) delete g[Symbol.for(key)];
}

function fetchValue(body: string, tags: string[] = []): CachedFetchValue {
  return {
    kind: "FETCH",
    data: { headers: {}, body, url: "key" },
    tags,
    revalidate: 1,
  };
}

/** The context `"use cache"` writes with (see cache-runtime.ts). */
function useCacheContext(
  life: { revalidate: number; expire: number },
  tags: string[] = [],
): Record<string, unknown> {
  return {
    fetchCache: true,
    tags,
    timestamp: Date.now(),
    cacheControl: { revalidate: life.revalidate, expire: life.expire },
  };
}

function bodyOf(entry: CacheHandlerValue | null): string | undefined {
  return entry?.value?.kind === "FETCH" ? entry.value.data.body : undefined;
}

const START = new Date("2026-01-01T00:00:00Z").getTime();

beforeEach(() => {
  resetHandlerGlobals();
  vi.useFakeTimers();
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetHandlerGlobals();
});

describe("MemoryCacheHandler dev retention (#1936)", () => {
  it("serves an entry stale past its expire until the dev minimum retention", async () => {
    const handler = new MemoryCacheHandler({ dev: true });
    await handler.set("k", fetchValue("v"), useCacheContext({ revalidate: 1, expire: 2 }));

    vi.setSystemTime(START + 3_000);
    const pastExpire = await handler.get("k");
    expect(bodyOf(pastExpire)).toBe("v");
    expect(pastExpire?.cacheState).toBe("stale");
    // Retention only: the entry keeps its real cache life.
    expect(pastExpire?.cacheControl).toEqual({ revalidate: 1, expire: 2 });

    vi.setSystemTime(START + 301_000);
    expect((await handler.get("k"))?.cacheState).toBe("expired");
  });

  it("keeps an entry until a long expire, serving it stale after revalidate", async () => {
    const handler = new MemoryCacheHandler({ dev: true });
    await handler.set("k", fetchValue("v"), useCacheContext({ revalidate: 1, expire: 900 }));

    vi.setSystemTime(START + 600_000);
    expect((await handler.get("k"))?.cacheState).toBe("stale");
    vi.setSystemTime(START + 901_000);
    expect((await handler.get("k"))?.cacheState).toBe("expired");
  });

  it("expires at expire outside the dev server", async () => {
    const handler = new MemoryCacheHandler({ dev: false });
    await handler.set("k", fetchValue("v"), useCacheContext({ revalidate: 1, expire: 2 }));

    vi.setSystemTime(START + 3_000);
    expect((await handler.get("k"))?.cacheState).toBe("expired");
  });

  it("defaults to the dev retention only in the dev server", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const dev = new MemoryCacheHandler();
    vi.stubEnv("NODE_ENV", "production");
    const prod = new MemoryCacheHandler();
    for (const handler of [dev, prod]) {
      await handler.set("k", fetchValue("v"), useCacheContext({ revalidate: 1, expire: 2 }));
    }

    vi.setSystemTime(START + 3_000);
    expect((await dev.get("k"))?.cacheState).toBe("stale");
    expect((await prod.get("k"))?.cacheState).toBe("expired");
  });

  it("still drops a tag-invalidated entry at once", async () => {
    const handler = new MemoryCacheHandler({ dev: true });
    await handler.set(
      "k",
      fetchValue("v", ["t"]),
      useCacheContext({ revalidate: 1, expire: 900 }, ["t"]),
    );

    vi.setSystemTime(START + 1);
    await handler.revalidateTag("t");
    vi.setSystemTime(START + 2);
    expect(await handler.get("k")).toBeNull();
  });

  it("keeps a zero-revalidate or zero-expire use cache entry only in dev", async () => {
    const dev = new MemoryCacheHandler({ dev: true });
    const prod = new MemoryCacheHandler({ dev: false });
    for (const handler of [dev, prod]) {
      const value = { ...fetchValue("v"), revalidate: 0 };
      await handler.set("k", value, useCacheContext({ revalidate: 0, expire: 0 }));
    }

    vi.setSystemTime(START + 60_000);
    const hit = await dev.get("k");
    expect(bodyOf(hit)).toBe("v");
    expect(hit?.cacheState).toBe("stale");
    expect(await prod.get("k")).toBeNull();
  });

  it("does not keep a zero-revalidate fetch write without an expire", async () => {
    const handler = new MemoryCacheHandler({ dev: true });
    await handler.set("k", { ...fetchValue("v"), revalidate: 0 }, { revalidate: 0 });
    expect(await handler.get("k")).toBeNull();
  });
});

describe("getUseCacheHandler (#2110)", () => {
  it("is the active handler outside the dev server", () => {
    vi.stubEnv("NODE_ENV", "production");
    configureMemoryCacheHandler({ cacheMaxMemorySize: 0 });
    expect(getUseCacheHandler()).toBe(getDataCacheHandler());

    const custom = new MemoryCacheHandler();
    const remote: CacheHandler = {
      get: async () => null,
      set: async () => {},
      revalidateTag: async () => {},
    };
    setDataCacheHandler(remote);
    expect(getUseCacheHandler()).toBe(remote);
    setDataCacheHandler(custom);
    expect(getUseCacheHandler()).toBe(custom);
  });

  it("replaces a cacheMaxMemorySize: 0 handler with a real one in dev that revalidates every read", async () => {
    vi.stubEnv("NODE_ENV", "development");
    configureMemoryCacheHandler({ cacheMaxMemorySize: 0 });
    const disabled = getDataCacheHandler();
    const handler = getUseCacheHandler();
    expect(handler).not.toBe(disabled);
    expect(getUseCacheHandler()).toBe(handler);

    await handler.set("k", fetchValue("v"), useCacheContext({ revalidate: 900, expire: 3600 }));
    const hit = await handler.get("k");
    expect(bodyOf(hit)).toBe("v");
    // Served, and regenerated in the background by the "use cache" runtime.
    expect(hit?.cacheState).toBe("stale");
    // The configured handler is untouched for every other consumer.
    expect(await disabled.get("k")).toBeNull();
  });

  it("uses a sized default handler directly in dev", () => {
    vi.stubEnv("NODE_ENV", "development");
    configureMemoryCacheHandler({});
    expect(getUseCacheHandler()).toBe(getDataCacheHandler());
  });

  describe("tiered front for a configured handler", () => {
    function createBacking() {
      const store = new MemoryCacheHandler({ dev: false });
      let gate: Promise<void> | null = null;
      const backing = {
        gets: 0,
        sets: 0,
        hold(): () => void {
          let release!: () => void;
          gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          return release;
        },
        purge(key: string) {
          store.evict(key);
        },
        async get(key: string, ctx?: Record<string, unknown>) {
          backing.gets++;
          if (gate) await gate;
          return store.get(key, ctx);
        },
        async set(key: string, data: IncrementalCacheValue | null, ctx?: Record<string, unknown>) {
          backing.sets++;
          await store.set(key, data, ctx);
        },
        async revalidateTag(tags: string | string[], durations?: { expire?: number }) {
          await store.revalidateTag(tags, durations);
        },
      };
      return backing;
    }

    async function flushBackgroundSyncs(): Promise<void> {
      for (let i = 0; i < 50; i++) await Promise.resolve();
    }

    it("serves a warm read from the front without waiting on the backing", async () => {
      vi.stubEnv("NODE_ENV", "development");
      const backing = createBacking();
      setDataCacheHandler(backing);
      const handler = getUseCacheHandler();
      expect(handler).toBeInstanceOf(TieredCacheHandler);
      expect(getUseCacheHandler()).toBe(handler);

      await handler.set("k", fetchValue("v"), useCacheContext({ revalidate: 900, expire: 3600 }));
      expect(backing.sets).toBe(1);

      const release = backing.hold();
      const hit = await handler.get("k");
      expect(bodyOf(hit)).toBe("v");
      release();
      await flushBackgroundSyncs();
    });

    it("evicts a front entry the backing no longer has, after serving it once", async () => {
      vi.stubEnv("NODE_ENV", "development");
      const backing = createBacking();
      setDataCacheHandler(backing);
      const handler = getUseCacheHandler();
      await handler.set("k", fetchValue("v"), useCacheContext({ revalidate: 900, expire: 3600 }));

      backing.purge("k");
      expect(bodyOf(await handler.get("k"))).toBe("v");
      await flushBackgroundSyncs();
      expect(await handler.get("k")).toBeNull();
    });

    it("mirrors a backing entry into the front on a cold read", async () => {
      vi.stubEnv("NODE_ENV", "development");
      const backing = createBacking();
      await backing.set("k", fetchValue("v"), useCacheContext({ revalidate: 900, expire: 3600 }));
      setDataCacheHandler(backing);
      const handler = getUseCacheHandler() as TieredCacheHandler;

      expect(bodyOf(await handler.get("k"))).toBe("v");
      await flushBackgroundSyncs();
      expect(bodyOf(await handler.front.get("k"))).toBe("v");
    });

    it("lets tag invalidation reach the front", async () => {
      vi.stubEnv("NODE_ENV", "development");
      const backing = createBacking();
      setDataCacheHandler(backing);
      const handler = getUseCacheHandler();
      await handler.set(
        "k",
        fetchValue("v", ["t"]),
        useCacheContext({ revalidate: 900, expire: 3600 }, ["t"]),
      );

      vi.setSystemTime(START + 1);
      await revalidateTagOnDataCacheHandlers("t");
      vi.setSystemTime(START + 2);
      expect(await handler.get("k")).toBeNull();
    });
  });
});

describe("getDevPrivateCacheHandler (#1937)", () => {
  it("does not exist outside the dev server", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(getDevPrivateCacheHandler()).toBeUndefined();
  });

  it("is never the configured handler, and caches under cacheMaxMemorySize: 0", async () => {
    vi.stubEnv("NODE_ENV", "development");
    configureMemoryCacheHandler({ cacheMaxMemorySize: 0 });
    const configured: CacheHandler = {
      get: async () => null,
      set: async () => {},
      revalidateTag: async () => {},
    };
    setDataCacheHandler(configured);

    const handler = getDevPrivateCacheHandler();
    expect(handler).toBeDefined();
    expect(handler).not.toBe(configured);
    expect(handler).not.toBe(getUseCacheHandler());
    expect(getDevPrivateCacheHandler()).toBe(handler);

    await handler!.set("k", fetchValue("v"), useCacheContext({ revalidate: 900, expire: 86400 }));
    const hit = await handler!.get("k");
    expect(bodyOf(hit)).toBe("v");
    // Next.js's forced dynamic life: serve stale, regenerate in the background.
    expect(hit?.cacheState).toBe("stale");
    expect(hit?.cacheControl).toEqual({ revalidate: 0, expire: 300 });

    vi.setSystemTime(START + 301_000);
    expect((await handler!.get("k"))?.cacheState).toBe("expired");
  });

  it("is reached by tag invalidation", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const handler = getDevPrivateCacheHandler()!;
    await handler.set(
      "k",
      fetchValue("v", ["t"]),
      useCacheContext({ revalidate: 900, expire: 3600 }, ["t"]),
    );

    vi.setSystemTime(START + 1);
    await revalidateTagOnDataCacheHandlers(["t"]);
    vi.setSystemTime(START + 2);
    expect(await handler.get("k")).toBeNull();
  });
});

describe("computeDevPrivateCacheKeyRequestSuffix (#1937)", () => {
  it("is empty without application cookies or headers", () => {
    expect(
      computeDevPrivateCacheKeyRequestSuffix(
        [["next-instant-navigation-testing", "1"]],
        [
          ["Accept", "text/html"],
          ["cache-control", "no-cache"],
          ["sec-fetch-mode", "navigate"],
          ["cookie", "session=a"],
          ["RSC", "1"],
          ["next-router-state-tree", "%5B%5D"],
          ["x-nextjs-request-id", "abc"],
        ],
      ),
    ).toBe("");
  });

  it("varies by application cookies and headers, independent of order", () => {
    const a = computeDevPrivateCacheKeyRequestSuffix(
      [
        ["theme", "dark"],
        ["session", "a"],
      ],
      [
        ["x-tenant", "acme"],
        ["accept", "text/x-component"],
      ],
    );
    const sameReordered = computeDevPrivateCacheKeyRequestSuffix(
      new Map([
        ["session", "a"],
        ["theme", "dark"],
      ]),
      [
        ["Accept", "text/html"],
        ["X-Tenant", "acme"],
        ["pragma", "no-cache"],
      ],
    );
    const otherSession = computeDevPrivateCacheKeyRequestSuffix(
      [
        ["session", "b"],
        ["theme", "dark"],
      ],
      [["x-tenant", "acme"]],
    );

    expect(a).not.toBe("");
    expect(sameReordered).toBe(a);
    expect(otherSession).not.toBe(a);
  });
});

// `segmentDataStoredApart` says where a read found an entry's segments: a
// store that keeps the value itself has none apart, so a write drops it.
describe("segmentDataStoredApart on writes", () => {
  const page = (extra: Record<string, unknown> = {}): IncrementalCacheValue =>
    ({
      kind: "APP_PAGE",
      html: "",
      rscData: new TextEncoder().encode("payload").buffer as ArrayBuffer,
      headers: undefined,
      postponed: undefined,
      status: undefined,
      ...extra,
    }) as IncrementalCacheValue;

  it("isn't stored by the memory handler", async () => {
    const handler = new MemoryCacheHandler();
    await handler.set("page", page({ segmentDataStoredApart: true }), { revalidate: 60 });
    const stored = await handler.get("page");
    expect(stored?.value).not.toHaveProperty("segmentDataStoredApart");
    expect(stored?.value).toMatchObject({ kind: "APP_PAGE" });
  });

  it("isn't kept by a tiered front mirroring a marked backing entry; getSegment reads the backing", async () => {
    const segments: Record<string, ArrayBuffer> = {
      "/_tree": new TextEncoder().encode("tree").buffer as ArrayBuffer,
    };
    const backing: CacheHandler = {
      async get() {
        return { lastModified: Date.now(), value: page({ segmentDataStoredApart: true }) };
      },
      async set() {},
      async revalidateTag() {},
      async getSegment(_key: string, segmentKey: string) {
        return segments[segmentKey] ?? null;
      },
    };
    const front = new MemoryCacheHandler();
    const tiered = new TieredCacheHandler(front, backing);
    const read = await tiered.get("page");
    expect(read?.value).toMatchObject({ segmentDataStoredApart: true });
    await front.set("page", read!.value, { revalidate: 60 });
    expect((await front.get("page"))?.value).not.toHaveProperty("segmentDataStoredApart");
    const tree = await tiered.getSegment("page", "/_tree");
    expect(new TextDecoder().decode(tree!)).toBe("tree");
  });

  it("leaves other values as they are", async () => {
    const value = page();
    const handler = new MemoryCacheHandler();
    await handler.set("page", value, { revalidate: 60 });
    expect((await handler.get("page"))?.value).toEqual(value);
  });
});
