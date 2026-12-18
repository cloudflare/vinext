import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  MemoryCacheHandler,
  NoOpCacheHandler,
  configureMemoryCacheHandler,
  configureUseCacheMemorySize,
  getDataCacheHandler,
  getUseCacheHandler,
  getUseCacheHandlers,
  registerDataCacheHandler,
  registerLazyDataCacheHandler,
  setDataCacheHandler,
  type CacheHandler,
  type CacheHandlerValue,
  type IncrementalCacheValue,
} from "../packages/vinext/src/shims/cache-handler.js";
import { registerCachedFunction } from "../packages/vinext/src/shims/cache-runtime.js";
import { cacheLife, cacheTag, revalidateTag } from "../packages/vinext/src/shims/cache.js";
import { refreshUseCacheDevKeys } from "../packages/vinext/src/shims/use-cache-dev-refresh.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";

// Stands in for a configured, non-isolate-local data cache adapter such as
// responseStoreAdapter() or kvDataAdapter(): every call is a network round trip.
class RemoteAdapter implements CacheHandler {
  readonly calls: string[] = [];
  readonly revalidatedTags: string[] = [];
  private readonly store = new Map<string, CacheHandlerValue>();
  async get(key: string): Promise<CacheHandlerValue | null> {
    this.calls.push(`get ${key}`);
    return this.store.get(key) ?? null;
  }
  async set(key: string, data: IncrementalCacheValue | null): Promise<void> {
    this.calls.push(`set ${key}`);
    if (data) this.store.set(key, { lastModified: Date.now(), value: data });
  }
  async revalidateTag(tags: string | string[]): Promise<void> {
    this.revalidatedTags.push(...(Array.isArray(tags) ? tags : [tags]));
  }
}

// A process that hasn't run plain "use cache" yet, with vinext's own memory
// data handler installed: its default kind has no memory store, so it takes
// that handler.
const installVinextMemoryHandler = (): CacheHandler => {
  for (const name of ["vinext.cacheHandler", "vinext.explicitCacheHandler"]) {
    delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for(name)];
  }
  configureMemoryCacheHandler({ cacheMaxMemorySize: 50 * 1024 * 1024 });
  delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for("vinext.useCacheDefaultHandler")];
  return getDataCacheHandler();
};

const inRequest = <T>(fn: () => Promise<T>) => runWithRequestContext(createRequestContext(), fn);

// A dynamic App render, which would serve a stale entry and regenerate it in
// the background.
const inDynamicRender = <T>(fn: () => Promise<T>) =>
  runWithRequestContext(createRequestContext({ unstableCacheRevalidation: "background" }), fn);

// Next.js (server/use-cache/handlers.ts): `cacheHandlers.default` is the
// in-memory handler sized by `cacheMaxMemorySize`; only `remote` (and other
// named kinds) go to the configured/platform handler, and `remote` falls back
// to `default` when there is none. Configuring the incremental/data cache never
// moves plain "use cache".
// https://github.com/vercel/next.js/blob/canary/packages/next/src/server/use-cache/handlers.ts
describe('"use cache" handler routing with a configured data cache adapter', () => {
  let adapter: RemoteAdapter;
  beforeEach(() => {
    configureMemoryCacheHandler({ cacheMaxMemorySize: 50 * 1024 * 1024 });
    adapter = new RemoteAdapter();
    setDataCacheHandler(adapter);
  });
  afterEach(() => {
    setDataCacheHandler(new MemoryCacheHandler());
  });

  it('keeps plain "use cache" in instance memory, off the adapter', async () => {
    let runs = 0;
    const cached = registerCachedFunction(async (id: string) => {
      runs++;
      return `row:${id}`;
    }, "test:plain-default-kind");

    expect(await cached("a")).toBe("row:a");
    expect(await cached("a")).toBe("row:a");
    expect(runs).toBe(1);
    expect(adapter.calls).toEqual([]);
  });

  it('keeps "use cache: default" in instance memory too', async () => {
    let runs = 0;
    const cached = registerCachedFunction(
      async (id: string) => `row:${id}:${++runs}`,
      "test:explicit-default-kind",
      "default",
    );

    expect(await cached("a")).toBe("row:a:1");
    expect(await cached("a")).toBe("row:a:1");
    expect(adapter.calls).toEqual([]);
  });

  it('sends "use cache: remote" to the adapter', async () => {
    let runs = 0;
    const cached = registerCachedFunction(
      async (id: string) => `row:${id}:${++runs}`,
      "test:remote-kind",
      "remote",
    );
    expect(await cached("a")).toBe("row:a:1");
    expect(await cached("a")).toBe("row:a:1");
    expect(adapter.calls.filter((call) => call.startsWith("set "))).toHaveLength(1);
    expect(adapter.calls.filter((call) => call.startsWith("get ")).length).toBeGreaterThan(1);
  });

  it("revalidateTag invalidates both the adapter and the default kind's memory", async () => {
    let runs = 0;
    const cached = registerCachedFunction(async () => {
      cacheTag("default-kind-tag");
      return `value-${++runs}`;
    }, "test:default-kind-revalidate");

    const first = await inRequest(() => cached());
    expect(await inRequest(() => cached())).toBe(first);

    await inRequest(async () => revalidateTag("default-kind-tag", "max"));

    expect(adapter.revalidatedTags).toContain("default-kind-tag");
    const fresh = await inRequest(() => cached());
    // Stale-while-revalidate may serve the old value once while it refreshes.
    expect(fresh === first || fresh === "value-2").toBe(true);
    expect(runs).toBe(2);
    expect(adapter.calls).toEqual([]);
  });

  // Next.js's default "use cache" handler treats an entry past its revalidate
  // time as missing instead of serving it stale, but still serves an entry with
  // a stale tag: https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/server/lib/cache-handlers/default.ts
  describe("past its revalidate time", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const entry = (tags: string[] = []): IncrementalCacheValue => ({
      kind: "FETCH",
      data: { headers: {}, body: "cached", url: "" },
      tags,
      revalidate: 1,
    });

    // cache-runtime passes `missPastRevalidate` on plain "use cache" reads.
    const plainRead = { missPastRevalidate: true };

    it('is a miss for a plain "use cache" read', async () => {
      const handler = getUseCacheHandler("");
      await handler.set("past-revalidate", entry(), { revalidate: 1, expire: 60 });
      expect((await handler.get("past-revalidate", plainRead))?.cacheState).toBeUndefined();

      vi.setSystemTime(Date.now() + 1_500);
      expect(await handler.get("past-revalidate", plainRead)).toBeNull();
    });

    it("is still served stale when only a tag is stale", async () => {
      const handler = getUseCacheHandler("");
      await handler.set("stale-tag", entry(["stale-tag"]), { revalidate: 60, expire: 600 });
      vi.setSystemTime(Date.now() + 10);
      await handler.revalidateTag("stale-tag", { expire: 600 });
      vi.setSystemTime(Date.now() + 10);
      expect((await handler.get("stale-tag", plainRead))?.cacheState).toBe("stale");
    });

    // Without an adapter, plain "use cache" shares the memory handler with
    // unstable_cache and fetch, which keep stale-while-revalidate as Next.js's
    // incremental cache does.
    it("keeps stale-while-revalidate for other reads of a shared memory handler", async () => {
      const memory = installVinextMemoryHandler();
      expect(getUseCacheHandler("")).toBe(memory);
      await memory.set("shared", entry(), { revalidate: 1, expire: 60 });
      vi.setSystemTime(Date.now() + 1_500);
      expect((await memory.get("shared"))?.cacheState).toBe("stale");
      expect(await memory.get("shared", plainRead)).toBeNull();
    });

    it('reruns a plain "use cache" function in a request that serves stale entries', async () => {
      let runs = 0;
      const cached = registerCachedFunction(async () => {
        cacheLife({ revalidate: 1, expire: 60 });
        return `value-${++runs}`;
      }, "test:default-kind-past-revalidate");
      expect(await inDynamicRender(() => cached())).toBe("value-1");
      expect(await inDynamicRender(() => cached())).toBe("value-1");
      vi.setSystemTime(Date.now() + 1_500);
      expect(await inDynamicRender(() => cached())).toBe("value-2");
      expect(runs).toBe(2);
      expect(adapter.calls).toEqual([]);
    });

    // Next.js canary's default handler skips storing an `expire: 0` entry in
    // production, so the next read is a miss, even in the same millisecond.
    it("doesn't serve an entry stored with expire 0", async () => {
      let runs = 0;
      const cached = registerCachedFunction(async () => {
        cacheLife({ expire: 0 });
        return `value-${++runs}`;
      }, "test:default-kind-expire-zero");
      expect(await inDynamicRender(() => cached())).toBe("value-1");
      expect(await inDynamicRender(() => cached())).toBe("value-2");
      expect(runs).toBe(2);
      expect(adapter.calls).toEqual([]);
    });
  });

  // Like Next.js canary's default LRU (`entry.size + cacheKey.length`), keys
  // count toward cacheMaxMemorySize once: "use cache" keys carry the arguments,
  // and cache-runtime stores the key in the value as `data.url`.
  it("counts cache keys toward the default kind's cacheMaxMemorySize once", async () => {
    try {
      configureUseCacheMemorySize({ cacheMaxMemorySize: 1024 });
      const handler = getUseCacheHandler("");
      const value = (key: string): IncrementalCacheValue => ({
        kind: "FETCH",
        data: { headers: {}, body: "x", url: key },
        tags: [],
        revalidate: 60,
      });
      const set = (key: string) => handler.set(key, value(key), { revalidate: 60 });

      await set("k".repeat(2048));
      expect(await handler.get("k".repeat(2048))).toBeNull();

      // A 600-character key fits once, not twice; two of them don't fit.
      await set("a".repeat(600));
      expect(await handler.get("a".repeat(600))).not.toBeNull();
      await set("b".repeat(600));
      expect(await handler.get("a".repeat(600))).toBeNull();
      expect(await handler.get("b".repeat(600))).not.toBeNull();
    } finally {
      configureUseCacheMemorySize({ cacheMaxMemorySize: 50 * 1024 * 1024 });
    }
  });

  it("sizes the default kind's memory handler from cacheMaxMemorySize", async () => {
    let runs = 0;
    const cached = registerCachedFunction(async () => `value-${++runs}`, "test:default-kind-sized");
    expect(await cached()).toBe("value-1");

    // Configuring the same size again (both entries do at load) keeps entries.
    const before = getUseCacheHandler("");
    configureMemoryCacheHandler({ cacheMaxMemorySize: 50 * 1024 * 1024 });
    expect(getUseCacheHandler("")).toBe(before);
    expect(await cached()).toBe("value-1");

    // `cacheMaxMemorySize: 0` disables the in-memory cache, as in Next.js; the
    // default kind still does not fall back to the adapter.
    configureMemoryCacheHandler({ cacheMaxMemorySize: 0 });
    expect(getUseCacheHandler("")).not.toBe(before);
    // Like Next's `createDefaultCacheHandler(0)`, a no-op handler: tag
    // invalidations leave no markers behind in a long-lived isolate.
    expect(getUseCacheHandler("")).toBeInstanceOf(NoOpCacheHandler);
    expect(getUseCacheHandlers()).toContain(getUseCacheHandler(""));
    expect(await cached()).toBe("value-2");
    expect(await cached()).toBe("value-3");
    expect(adapter.calls).toEqual([]);

    // The request-only stages size the default kind without touching the data handler.
    configureUseCacheMemorySize({ cacheMaxMemorySize: 50 * 1024 * 1024 });
    expect(getDataCacheHandler()).toBe(adapter);
    expect(getUseCacheHandler("")).not.toBe(before);
  });
});

describe('"use cache" handler routing without an adapter', () => {
  afterEach(() => {
    setDataCacheHandler(new MemoryCacheHandler());
  });

  it("shares vinext's memory handler between the default and remote kinds", () => {
    const memory = installVinextMemoryHandler();
    expect(getUseCacheHandler("")).toBe(memory);
    expect(getUseCacheHandler("remote")).toBe(memory);
    expect(getUseCacheHandlers()[0]).toBe(memory);
  });

  // Next.js tells its built-in handlers apart by identity: a memory handler an
  // app sets is a data cache adapter, which plain "use cache" doesn't use.
  it('gives plain "use cache" its own store beside a memory handler an app sets', () => {
    installVinextMemoryHandler();
    const appHandler = new MemoryCacheHandler();
    setDataCacheHandler(appHandler);
    delete (globalThis as Record<PropertyKey, unknown>)[
      Symbol.for("vinext.useCacheDefaultHandler")
    ];
    expect(getUseCacheHandler("remote")).toBe(appHandler);
    expect(getUseCacheHandler("")).not.toBe(appHandler);
    expect(getUseCacheHandlers()).toContain(getUseCacheHandler(""));
  });

  // Instrumentation and page modules evaluate before the response entry's body
  // configures the memory handler: a memory handler they set stays the adapter.
  it("keeps a memory handler an app sets when the entry configures the memory handler", () => {
    const appHandler = new MemoryCacheHandler({ cacheMaxMemorySize: 1024 });
    setDataCacheHandler(appHandler);
    configureMemoryCacheHandler({ cacheMaxMemorySize: 50 * 1024 * 1024 });
    expect(getDataCacheHandler()).toBe(appHandler);
    expect(getUseCacheHandler("remote")).toBe(appHandler);
    expect(getUseCacheHandler("")).not.toBe(appHandler);
  });

  it("disables every kind while the no-op handler is installed (prerendering)", async () => {
    const noop = new NoOpCacheHandler();
    setDataCacheHandler(noop);
    expect(getUseCacheHandler("")).toBe(noop);
    expect(getUseCacheHandler("remote")).toBe(noop);

    let runs = 0;
    const cached = registerCachedFunction(async () => ++runs, "test:default-kind-noop");
    await cached();
    await cached();
    expect(runs).toBe(2);
  });

  // Next.js's default "use cache" handler, which it uses when no handler is
  // configured, misses past revalidate in production (default.ts).
  it('reruns a plain "use cache" function past its revalidate time', async () => {
    setDataCacheHandler(new MemoryCacheHandler());
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    try {
      let runs = 0;
      const cached = registerCachedFunction(async () => {
        cacheLife({ revalidate: 1, expire: 60 });
        return `value-${++runs}`;
      }, "test:no-adapter-past-revalidate");
      expect(await inDynamicRender(() => cached())).toBe("value-1");
      expect(await inDynamicRender(() => cached())).toBe("value-1");
      vi.setSystemTime(Date.now() + 1_500);
      expect(await inDynamicRender(() => cached())).toBe("value-2");
      expect(runs).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // Without a configured handler, Next.js gives `remote` the same default handler
  // (handlers.ts `initializeCacheHandlers`), which misses past revalidate.
  it('reruns a "use cache: remote" function past its revalidate time', async () => {
    const memory = installVinextMemoryHandler();
    expect(getUseCacheHandler("remote")).toBe(memory);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    try {
      let runs = 0;
      const cached = registerCachedFunction(
        async () => {
          cacheLife({ revalidate: 1, expire: 60 });
          return `value-${++runs}`;
        },
        "test:no-adapter-remote-past-revalidate",
        "remote",
      );
      expect(await inDynamicRender(() => cached())).toBe("value-1");
      expect(await inDynamicRender(() => cached())).toBe("value-1");
      vi.setSystemTime(Date.now() + 1_500);
      expect(await inDynamicRender(() => cached())).toBe("value-2");
      expect(runs).toBe(2);

      // Its expire 0 entries aren't stored either.
      let expireZeroRuns = 0;
      const expireZero = registerCachedFunction(
        async () => {
          cacheLife({ expire: 0 });
          return `value-${++expireZeroRuns}`;
        },
        "test:no-adapter-remote-expire-zero",
        "remote",
      );
      expect(await inDynamicRender(() => expireZero())).toBe("value-1");
      expect(await inDynamicRender(() => expireZero())).toBe("value-2");
    } finally {
      vi.useRealTimers();
    }
  });

  it('doesn\'t serve a plain "use cache" entry stored with expire 0', async () => {
    setDataCacheHandler(new MemoryCacheHandler());
    let runs = 0;
    const cached = registerCachedFunction(async () => {
      cacheLife({ expire: 0 });
      return `value-${++runs}`;
    }, "test:no-adapter-expire-zero");
    expect(await inDynamicRender(() => cached())).toBe("value-1");
    expect(await inDynamicRender(() => cached())).toBe("value-2");
  });

  it('keeps plain "use cache" entries made before a lazy adapter falls back to memory', async () => {
    const keys = [
      "vinext.cacheHandler",
      "vinext.configuredCacheHandler",
      "vinext.explicitCacheHandler",
      "vinext.lazyCacheHandler",
    ].map((name) => Symbol.for(name));
    const globals = globalThis as unknown as Record<PropertyKey, unknown>;
    const previous = keys.map((key) => globals[key]);
    for (const key of keys) delete globals[key];
    try {
      configureUseCacheMemorySize({ cacheMaxMemorySize: 50 * 1024 * 1024 });
      registerLazyDataCacheHandler(async () => {});
      let plainRuns = 0;
      const plain = registerCachedFunction(
        async () => `plain-${++plainRuns}`,
        "test:plain-before-lazy-fallback",
      );
      const remote = registerCachedFunction(
        async () => "remote",
        "test:remote-triggers-lazy-fallback",
        "remote",
      );

      // While the proxy is unresolved, plain "use cache" has a handler of its own.
      const before = getUseCacheHandler("");
      expect(await inDynamicRender(() => plain())).toBe("plain-1");

      // A remote lookup resolves the proxy to its memory fallback.
      expect(await inDynamicRender(() => remote())).toBe("remote");

      expect(getUseCacheHandler("")).toBe(before);
      expect(await inDynamicRender(() => plain())).toBe("plain-1");
      expect(plainRuns).toBe(1);
    } finally {
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete globals[key];
        else globals[key] = previous[index];
      });
    }
  });

  // The first "use cache: remote" call goes through the unresolved proxy, which
  // resolves to vinext's memory fallback: like Next's `remote` falling back to
  // its default handler, that call doesn't store an expire 0 entry either.
  it('doesn\'t store a "use cache: remote" expire 0 entry when a lazy adapter falls back to memory', async () => {
    const keys = [
      "vinext.cacheHandler",
      "vinext.configuredCacheHandler",
      "vinext.explicitCacheHandler",
      "vinext.lazyCacheHandler",
    ].map((name) => Symbol.for(name));
    const globals = globalThis as unknown as Record<PropertyKey, unknown>;
    const previous = keys.map((key) => globals[key]);
    for (const key of keys) delete globals[key];
    try {
      configureUseCacheMemorySize({ cacheMaxMemorySize: 50 * 1024 * 1024 });
      registerLazyDataCacheHandler(async () => {});
      let runs = 0;
      const remote = registerCachedFunction(
        async () => {
          cacheLife({ expire: 0 });
          return `value-${++runs}`;
        },
        "test:remote-expire-zero-lazy-fallback",
        "remote",
      );
      expect(await inDynamicRender(() => remote())).toBe("value-1");
      expect(await inDynamicRender(() => remote())).toBe("value-2");
    } finally {
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete globals[key];
        else globals[key] = previous[index];
      });
    }
  });

  // Instrumentation (and middleware) can run plain "use cache" before a request
  // registers the configured adapter. Next.js sets its default handler up
  // before either runs, so their entries are still there for the render.
  it('keeps plain "use cache" entries made before an adapter is registered', async () => {
    const keys = [
      "vinext.cacheHandler",
      "vinext.configuredCacheHandler",
      "vinext.explicitCacheHandler",
      "vinext.lazyCacheHandler",
      "vinext.useCacheDefaultHandler",
    ].map((name) => Symbol.for(name));
    const globals = globalThis as unknown as Record<PropertyKey, unknown>;
    const previous = keys.map((key) => globals[key]);
    for (const key of keys) delete globals[key];
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    try {
      configureUseCacheMemorySize({ cacheMaxMemorySize: 50 * 1024 * 1024 });
      let runs = 0;
      const cached = registerCachedFunction(async () => {
        cacheTag("before-adapter-tag");
        cacheLife({ revalidate: 1, expire: 60 });
        return `value-${++runs}`;
      }, "test:plain-before-adapter");

      // Instrumentation, with no data handler registered yet.
      expect(await cached()).toBe("value-1");

      const adapter = new RemoteAdapter();
      registerDataCacheHandler(() => adapter);
      expect(getDataCacheHandler()).toBe(adapter);
      expect(await inDynamicRender(() => cached())).toBe("value-1");
      expect(runs).toBe(1);
      expect(adapter.calls).toEqual([]);

      // The store is the default kind's alone now: past its revalidate time an
      // entry is a miss, and tag revalidation still reaches it.
      vi.setSystemTime(Date.now() + 1_500);
      expect(await inDynamicRender(() => cached())).toBe("value-2");
      await inRequest(async () => revalidateTag("before-adapter-tag", { expire: 0 }));
      vi.setSystemTime(Date.now() + 10);
      expect(await inDynamicRender(() => cached())).toBe("value-3");
      expect(adapter.calls).toEqual([]);
    } finally {
      vi.useRealTimers();
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete globals[key];
        else globals[key] = previous[index];
      });
    }
  });

  // A configured in-memory data handler is a data cache adapter like any other:
  // plain "use cache" keeps the store it already has.
  it('keeps plain "use cache" entries when a memory data handler is registered later', async () => {
    const keys = [
      "vinext.cacheHandler",
      "vinext.configuredCacheHandler",
      "vinext.explicitCacheHandler",
      "vinext.lazyCacheHandler",
      "vinext.useCacheDefaultHandler",
    ].map((name) => Symbol.for(name));
    const globals = globalThis as unknown as Record<PropertyKey, unknown>;
    const previous = keys.map((key) => globals[key]);
    for (const key of keys) delete globals[key];
    try {
      configureUseCacheMemorySize({ cacheMaxMemorySize: 50 * 1024 * 1024 });
      let runs = 0;
      const cached = registerCachedFunction(async () => {
        cacheTag("before-memory-adapter-tag");
        return `value-${++runs}`;
      }, "test:plain-before-memory-adapter");

      // Instrumentation fills the fallback store.
      expect(await cached()).toBe("value-1");
      const before = getUseCacheHandler("");

      const registeredCalls: string[] = [];
      class RecordingMemoryHandler extends MemoryCacheHandler {
        override async get(key: string, ctx?: Record<string, unknown>) {
          registeredCalls.push(`get ${key}`);
          return super.get(key, ctx);
        }
        override async set(
          key: string,
          data: IncrementalCacheValue | null,
          ctx?: Record<string, unknown>,
        ) {
          registeredCalls.push(`set ${key}`);
          return super.set(key, data, ctx);
        }
      }
      const registered = new RecordingMemoryHandler();
      registerDataCacheHandler(() => registered);
      expect(getDataCacheHandler()).toBe(registered);

      expect(getUseCacheHandler("")).toBe(before);
      expect(getUseCacheHandler("remote")).toBe(registered);
      expect(await inDynamicRender(() => cached())).toBe("value-1");
      expect(runs).toBe(1);
      expect(registeredCalls).toEqual([]);

      // Tag revalidation still reaches the kept store.
      await inRequest(async () => revalidateTag("before-memory-adapter-tag", { expire: 0 }));
      expect(await inDynamicRender(() => cached())).toBe("value-2");
      expect(registeredCalls).toEqual([]);

      // Prerendering's no-op handler still turns the default kind off.
      setDataCacheHandler(new NoOpCacheHandler());
      expect(await cached()).toBe("value-3");
      expect(await cached()).toBe("value-4");
    } finally {
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete globals[key];
        else globals[key] = previous[index];
      });
    }
  });

  it('keeps plain "use cache" off a memory data handler registered before its first lookup', async () => {
    const keys = [
      "vinext.cacheHandler",
      "vinext.configuredCacheHandler",
      "vinext.explicitCacheHandler",
      "vinext.lazyCacheHandler",
      "vinext.useCacheDefaultHandler",
    ].map((name) => Symbol.for(name));
    const globals = globalThis as unknown as Record<PropertyKey, unknown>;
    const previous = keys.map((key) => globals[key]);
    for (const key of keys) delete globals[key];
    try {
      configureUseCacheMemorySize({ cacheMaxMemorySize: 50 * 1024 * 1024 });
      const registered = new MemoryCacheHandler();
      const registeredSet = vi.spyOn(registered, "set");
      const registeredGet = vi.spyOn(registered, "get");
      registerDataCacheHandler(() => registered);

      let runs = 0;
      const plain = registerCachedFunction(
        async () => `plain-${++runs}`,
        "test:plain-after-memory-adapter",
      );
      const remote = registerCachedFunction(
        async () => "remote",
        "test:remote-after-memory-adapter",
        "remote",
      );

      expect(getUseCacheHandler("")).not.toBe(registered);
      expect(getUseCacheHandler("remote")).toBe(registered);
      expect(await inDynamicRender(() => plain())).toBe("plain-1");
      expect(await inDynamicRender(() => plain())).toBe("plain-1");
      expect(registeredGet).not.toHaveBeenCalled();
      expect(registeredSet).not.toHaveBeenCalled();

      // "use cache: remote" still goes to the registered handler.
      expect(await inDynamicRender(() => remote())).toBe("remote");
      expect(registeredSet).toHaveBeenCalledTimes(1);
    } finally {
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete globals[key];
        else globals[key] = previous[index];
      });
    }
  });

  // Only prerendering's no-op handler turns plain "use cache" off: an app's
  // zero-sized memory handler is an adapter like any other.
  it('gives plain "use cache" its own store beside a zero-sized memory handler an app registers', async () => {
    const keys = [
      "vinext.cacheHandler",
      "vinext.configuredCacheHandler",
      "vinext.explicitCacheHandler",
      "vinext.lazyCacheHandler",
      "vinext.useCacheDefaultHandler",
    ].map((name) => Symbol.for(name));
    const globals = globalThis as unknown as Record<PropertyKey, unknown>;
    const previous = keys.map((key) => globals[key]);
    for (const key of keys) delete globals[key];
    try {
      configureUseCacheMemorySize({ cacheMaxMemorySize: 50 * 1024 * 1024 });
      const registered = new MemoryCacheHandler(0);
      registerDataCacheHandler(() => registered);
      expect(getDataCacheHandler()).toBe(registered);

      let runs = 0;
      const plain = registerCachedFunction(
        async () => `plain-${++runs}`,
        "test:plain-after-zero-memory-adapter",
      );

      expect(getUseCacheHandler("")).not.toBe(registered);
      expect(getUseCacheHandler("remote")).toBe(registered);
      expect(await inDynamicRender(() => plain())).toBe("plain-1");
      expect(await inDynamicRender(() => plain())).toBe("plain-1");
      expect(runs).toBe(1);
      expect(getUseCacheHandlers()).toContain(getUseCacheHandler(""));
    } finally {
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete globals[key];
        else globals[key] = previous[index];
      });
    }
  });

  it("doesn't serve an expire 0 entry made before an adapter is registered", async () => {
    const keys = [
      "vinext.cacheHandler",
      "vinext.configuredCacheHandler",
      "vinext.explicitCacheHandler",
      "vinext.lazyCacheHandler",
      "vinext.useCacheDefaultHandler",
    ].map((name) => Symbol.for(name));
    const globals = globalThis as unknown as Record<PropertyKey, unknown>;
    const previous = keys.map((key) => globals[key]);
    for (const key of keys) delete globals[key];
    try {
      configureUseCacheMemorySize({ cacheMaxMemorySize: 50 * 1024 * 1024 });
      let runs = 0;
      const cached = registerCachedFunction(async () => {
        cacheLife({ expire: 0 });
        return `value-${++runs}`;
      }, "test:expire-zero-before-adapter");

      // Instrumentation stores it in the shared handler, before the adapter.
      expect(await cached()).toBe("value-1");

      registerDataCacheHandler(() => new RemoteAdapter());
      expect(await inDynamicRender(() => cached())).toBe("value-2");
      expect(await inDynamicRender(() => cached())).toBe("value-3");
    } finally {
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete globals[key];
        else globals[key] = previous[index];
      });
    }
  });

  // A response entry sizes plain "use cache" before its user modules evaluate,
  // then configures the data handler in its body. A page or instrumentation that
  // ran "use cache" at top level in between keeps its entry.
  it("keeps a top-level entry when the response entry configures the memory handler", async () => {
    const keys = [
      "vinext.cacheHandler",
      "vinext.configuredCacheHandler",
      "vinext.explicitCacheHandler",
      "vinext.lazyCacheHandler",
      "vinext.useCacheDefaultHandler",
      "vinext.useCacheDefaultHandlerMaxSize",
    ].map((name) => Symbol.for(name));
    const globals = globalThis as unknown as Record<PropertyKey, unknown>;
    const previous = keys.map((key) => globals[key]);
    for (const key of keys) delete globals[key];
    try {
      const size = { cacheMaxMemorySize: 50 * 1024 * 1024 };
      configureUseCacheMemorySize(size);
      let runs = 0;
      const cached = registerCachedFunction(async () => {
        cacheTag("top-level-tag");
        return `value-${++runs}`;
      }, "test:top-level-before-response-entry-body");

      expect(await cached()).toBe("value-1");
      const before = getUseCacheHandler("");
      configureMemoryCacheHandler(size);
      expect(getUseCacheHandler("")).toBe(before);
      expect(await inDynamicRender(() => cached())).toBe("value-1");
      expect(runs).toBe(1);

      // Its tag markers are still reached by revalidateTag.
      await inRequest(async () => revalidateTag("top-level-tag", { expire: 0 }));
      expect(await inDynamicRender(() => cached())).toBe("value-2");
    } finally {
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete globals[key];
        else globals[key] = previous[index];
      });
    }
  });

  it("sizes the fallback memory handler in a stage that never configures it", async () => {
    // A request-only stage (middleware, instrumentation) with no adapter: only
    // configureUseCacheMemorySize ran, and no data handler is registered yet.
    const handlerKey = Symbol.for("vinext.cacheHandler");
    const globals = globalThis as unknown as Record<PropertyKey, unknown>;
    const previous = globals[handlerKey];
    delete globals[handlerKey];
    try {
      configureUseCacheMemorySize({ cacheMaxMemorySize: 0 });
      let runs = 0;
      const cached = registerCachedFunction(async () => ++runs, "test:request-stage-sized-zero");
      await cached();
      await cached();
      expect(runs).toBe(2);
      expect(getUseCacheHandler("")).toBe(getDataCacheHandler());

      // A registered handler is kept.
      const registered = new MemoryCacheHandler();
      setDataCacheHandler(registered);
      configureUseCacheMemorySize({ cacheMaxMemorySize: 50 * 1024 * 1024 });
      expect(getDataCacheHandler()).toBe(registered);
    } finally {
      configureUseCacheMemorySize({ cacheMaxMemorySize: 50 * 1024 * 1024 });
      globals[handlerKey] = previous;
    }
  });

  // Next.js canary's default handler serves a stale entry under `next dev` until
  // `max(expire, MIN_PRERENDERABLE_EXPIRE)` instead of dropping it at
  // revalidate, keeps `expire: 0` entries, and still drops entries with an
  // expired tag; the wrapper refreshes what it serves in the background, and
  // keys dev entries by the HMR refresh hash.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/cache-handlers/default.ts
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/use-cache/use-cache-wrapper.ts
  describe("on the dev server", () => {
    const refreshHashKey = Symbol.for("vinext.useCacheDevRefreshHash");
    const plainRead = { missPastRevalidate: true };
    const entry = (tags: string[] = [], revalidate = 1): IncrementalCacheValue => ({
      kind: "FETCH",
      data: { headers: {}, body: "cached", url: "" },
      tags,
      revalidate,
    });

    beforeEach(() => {
      vi.stubEnv("NODE_ENV", "development");
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      delete (globalThis as Record<PropertyKey, unknown>)[refreshHashKey];
    });

    it("serves an entry stale past revalidate until max(expire, 5 minutes)", async () => {
      const memory = installVinextMemoryHandler();
      const start = Date.now();
      await memory.set("dev-short", entry(), { revalidate: 1, expire: 60 });
      await memory.set("dev-long", entry(), { revalidate: 1, expire: 600 });
      expect((await memory.get("dev-short", plainRead))?.cacheState).toBeUndefined();

      vi.setSystemTime(start + 1_500);
      expect((await memory.get("dev-short", plainRead))?.cacheState).toBe("stale");
      // Past its real expire, it is still kept for five minutes.
      vi.setSystemTime(start + 120_000);
      expect((await memory.get("dev-short", plainRead))?.cacheState).toBe("stale");
      // "use cache: remote" falls back to the same store and gets the same policy.
      expect((await memory.get("dev-short", { builtInMissPastRevalidate: true }))?.cacheState).toBe(
        "stale",
      );

      vi.setSystemTime(start + 300_001);
      expect(await memory.get("dev-short", plainRead)).toBeNull();
      expect((await memory.get("dev-long", plainRead))?.cacheState).toBe("stale");
      vi.setSystemTime(start + 600_001);
      expect(await memory.get("dev-long", plainRead)).toBeNull();
    });

    it("keeps revalidate 0 and expire 0 entries, served stale", async () => {
      const memory = installVinextMemoryHandler();
      const start = Date.now();
      await memory.set("dev-revalidate-zero", entry([], 0), {
        missPastRevalidate: true,
        cacheControl: { revalidate: 0, expire: 0 },
      });
      expect((await memory.get("dev-revalidate-zero", plainRead))?.cacheState).toBe("stale");
      vi.setSystemTime(start + 300_001);
      expect(await memory.get("dev-revalidate-zero", plainRead)).toBeNull();

      // Other reads of the shared memory handler still don't store revalidate 0.
      await memory.set("dev-fetch-revalidate-zero", entry([], 0), { revalidate: 0 });
      expect(await memory.get("dev-fetch-revalidate-zero")).toBeNull();
    });

    it("still drops an entry once its tag expires", async () => {
      const memory = installVinextMemoryHandler();
      await memory.set("dev-tagged", entry(["dev-tag"], 60), { revalidate: 60, expire: 600 });
      vi.setSystemTime(Date.now() + 10);
      await memory.revalidateTag("dev-tag", { expire: 0 });
      vi.setSystemTime(Date.now() + 10);
      expect(await memory.get("dev-tagged", plainRead)).toBeNull();
    });

    it('serves a stale "use cache" result and refreshes it in the background', async () => {
      installVinextMemoryHandler();
      let runs = 0;
      const cached = registerCachedFunction(async () => {
        cacheLife({ revalidate: 1, expire: 600 });
        return `value-${++runs}`;
      }, "test:dev-serve-stale");
      expect(await inDynamicRender(() => cached())).toBe("value-1");
      expect(await inDynamicRender(() => cached())).toBe("value-1");
      expect(runs).toBe(1);

      vi.setSystemTime(Date.now() + 1_500);
      expect(await inDynamicRender(() => cached())).toBe("value-1");
      await vi.waitFor(() => expect(runs).toBe(2));
      // Once the refresh is stored, a read gets it (a read before that serves the
      // stale value again and starts another refresh).
      await vi.waitFor(async () =>
        expect(await inDynamicRender(() => cached())).not.toBe("value-1"),
      );
    });

    it("refreshes a short-lived entry on every request render", async () => {
      installVinextMemoryHandler();
      let runs = 0;
      const cached = registerCachedFunction(async () => {
        cacheLife({ expire: 0 });
        return `value-${++runs}`;
      }, "test:dev-expire-zero");
      expect(await inDynamicRender(() => cached())).toBe("value-1");
      expect(await inDynamicRender(() => cached())).toBe("value-1");
      await vi.waitFor(() => expect(runs).toBe(2));
    });

    it("misses entries stored before a server module update", async () => {
      installVinextMemoryHandler();
      let runs = 0;
      const cached = registerCachedFunction(async () => {
        cacheLife({ revalidate: 60, expire: 600 });
        return `value-${++runs}`;
      }, "test:dev-hmr-refresh");
      refreshUseCacheDevKeys();
      expect(await inDynamicRender(() => cached())).toBe("value-1");
      expect(await inDynamicRender(() => cached())).toBe("value-1");

      refreshUseCacheDevKeys();
      expect(await inDynamicRender(() => cached())).toBe("value-2");
      expect(await inDynamicRender(() => cached())).toBe("value-2");
    });
  });

  it("recognises isolate-local handlers from another copy of the module", () => {
    // Duplicated stage modules (and the prerender process) each have their own
    // handler classes, so `instanceof` fails; the shared brand still matches.
    const foreign: CacheHandler = Object.assign(
      {
        get: async () => null,
        set: async () => {},
        revalidateTag: async () => {},
      },
      {
        [Symbol.for("vinext.isolateLocalCacheHandler")]: "none",
        [Symbol.for("vinext.noOpCacheHandler")]: true,
      },
    );
    expect(foreign instanceof NoOpCacheHandler).toBe(false);
    setDataCacheHandler(foreign);
    expect(getDataCacheHandler()).toBe(foreign);
    expect(getUseCacheHandler("")).toBe(foreign);
  });
});
