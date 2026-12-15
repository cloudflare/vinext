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
import { runWithExecutionContext } from "../packages/vinext/src/shims/request-context.js";
import { getRootParam, runWithRootParamsScope } from "../packages/vinext/src/shims/root-params.js";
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

const inRequest = <T>(fn: () => Promise<T>) => runWithRequestContext(createRequestContext(), fn);

// A dynamic App render, which would serve a stale entry and regenerate it in
// the background.
const inDynamicRender = <T>(fn: () => Promise<T>) =>
  runWithRequestContext(createRequestContext({ unstableCacheRevalidation: "background" }), fn);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// Lets a call started concurrently get as far as it can without the one it waits for.
const settleMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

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

  // Other requests wait on a pending generation, so on workerd it must outlive a
  // canceled request that started it, as other isolate-shared promises do.
  it("keeps a pending generation running with the starting request's waitUntil", async () => {
    const release = deferred();
    let runs = 0;
    const cached = registerCachedFunction(async () => {
      const run = ++runs;
      await release.promise;
      return `value-${run}`;
    }, "test:default-kind-pending-wait-until");
    const kept: Promise<unknown>[] = [];
    const ctx = { waitUntil: (promise: Promise<unknown>) => void kept.push(promise) };

    const first = runWithExecutionContext(ctx, () => inDynamicRender(() => cached()));
    await settleMicrotasks();
    expect(runs).toBe(1);
    expect(kept).toHaveLength(1);

    const second = inDynamicRender(() => cached());
    release.resolve();
    expect(await Promise.all([first, second])).toEqual(["value-1", "value-1"]);
    await Promise.all(kept);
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

  it('doesn\'t make concurrent "use cache: remote" misses wait on each other in an adapter', async () => {
    // An adapter is shared by other isolates, which this isolate's pending
    // generations can't account for.
    const release = deferred();
    let runs = 0;
    const cached = registerCachedFunction(
      async () => {
        ++runs;
        await release.promise;
        return "value";
      },
      "test:remote-kind-adapter-concurrent",
      "remote",
    );
    const calls = [inDynamicRender(() => cached()), inDynamicRender(() => cached())];
    await settleMicrotasks();
    expect(runs).toBe(2);
    release.resolve();
    await Promise.all(calls);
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

    it("is a miss in the default kind's handler", async () => {
      const handler = getUseCacheHandler("");
      await handler.set("past-revalidate", entry(), { revalidate: 1, expire: 60 });
      expect((await handler.get("past-revalidate"))?.cacheState).toBeUndefined();

      vi.setSystemTime(Date.now() + 1_500);
      expect(await handler.get("past-revalidate")).toBeNull();
    });

    it("is still served stale when only a tag is stale", async () => {
      const handler = getUseCacheHandler("");
      await handler.set("stale-tag", entry(["stale-tag"]), { revalidate: 60, expire: 600 });
      vi.setSystemTime(Date.now() + 10);
      await handler.revalidateTag("stale-tag", { expire: 600 });
      vi.setSystemTime(Date.now() + 10);
      expect((await handler.get("stale-tag"))?.cacheState).toBe("stale");
    });

    it("keeps stale-while-revalidate in the shared memory handler without an adapter", async () => {
      const memory = new MemoryCacheHandler();
      setDataCacheHandler(memory);
      expect(getUseCacheHandler("")).toBe(memory);
      await memory.set("shared", entry(), { revalidate: 1, expire: 60 });
      vi.setSystemTime(Date.now() + 1_500);
      expect((await memory.get("shared"))?.cacheState).toBe("stale");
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

    // Next.js's default handler makes a `get()` wait for a pending `set()` of
    // the same key (its `pendingSets`), so an expired entry is regenerated once.
    it("regenerates once for concurrent misses, which wait for the pending write", async () => {
      const regeneration = deferred();
      const started = deferred();
      let runs = 0;
      const cached = registerCachedFunction(async () => {
        cacheLife({ revalidate: 1, expire: 60 });
        const run = ++runs;
        if (run === 2) {
          started.resolve();
          await regeneration.promise;
        }
        return `value-${run}`;
      }, "test:default-kind-concurrent-miss");

      expect(await inDynamicRender(() => cached())).toBe("value-1");
      vi.setSystemTime(Date.now() + 1_500);
      const first = inDynamicRender(() => cached());
      await started.promise;
      const second = inDynamicRender(() => cached());
      await settleMicrotasks();
      expect(runs).toBe(2);

      regeneration.resolve();
      expect(await first).toBe("value-2");
      expect(await second).toBe("value-2");
      expect(runs).toBe(2);
      expect(adapter.calls).toEqual([]);
    });

    it("generates once when two misses read the key at the same time", async () => {
      const regeneration = deferred();
      let runs = 0;
      const cached = registerCachedFunction(async () => {
        const run = ++runs;
        await regeneration.promise;
        return `value-${run}`;
      }, "test:default-kind-simultaneous-miss");

      // Both read before either claims the generation.
      const calls = [inDynamicRender(() => cached()), inDynamicRender(() => cached())];
      await settleMicrotasks();
      expect(runs).toBe(1);

      regeneration.resolve();
      expect(await Promise.all(calls)).toEqual(["value-1", "value-1"]);
      expect(runs).toBe(1);
    });

    it("releases every waiting miss at once when the holder stores nothing", async () => {
      const holder = deferred();
      const started = deferred();
      const waiters = deferred();
      let runs = 0;
      const cached = registerCachedFunction(async () => {
        // No-store: the memory handler keeps nothing at revalidate 0.
        cacheLife({ revalidate: 0, expire: 600 });
        const run = ++runs;
        if (run === 1) {
          started.resolve();
          await holder.promise;
        } else {
          await waiters.promise;
        }
        return `value-${run}`;
      }, "test:default-kind-no-store-waiters");

      const first = inDynamicRender(() => cached());
      await started.promise;
      const rest = [inDynamicRender(() => cached()), inDynamicRender(() => cached())];
      await settleMicrotasks();
      expect(runs).toBe(1);

      // Both waiters read a miss again and run together, not one after another.
      holder.resolve();
      await settleMicrotasks();
      expect(runs).toBe(3);
      waiters.resolve();
      expect(await first).toBe("value-1");
      expect((await Promise.all(rest)).sort()).toEqual(["value-2", "value-3"]);
    });

    it("generates different root params concurrently once the redirect is stored", async () => {
      const coarse = deferred();
      const started = deferred();
      const specific = deferred();
      let runs = 0;
      const cached = registerCachedFunction(async () => {
        const lang = await getRootParam("lang");
        const run = ++runs;
        if (run === 1) {
          started.resolve();
          await coarse.promise;
        } else {
          await specific.promise;
        }
        return `${String(lang)}-${run}`;
      }, "test:default-kind-root-param-misses");
      const withLang = (lang: string) =>
        inDynamicRender(() => runWithRootParamsScope({ lang }, () => cached()));

      // A cold isolate: every call reads the coarse key, and waits on "en".
      const en = withLang("en");
      await started.promise;
      const others = [withLang("fr"), withLang("fr"), withLang("de")];
      await settleMicrotasks();
      expect(runs).toBe(1);

      // Through the redirect, "fr" and "de" each claim their own entry: they run
      // together, and the second "fr" waits for the first.
      coarse.resolve();
      expect(await en).toBe("en-1");
      await settleMicrotasks();
      expect(runs).toBe(3);
      specific.resolve();
      const [fr, frAgain, de] = await Promise.all(others);
      expect(frAgain).toBe(fr);
      expect(fr).toMatch(/^fr-[23]$/);
      expect(de).toMatch(/^de-[23]$/);
      expect(runs).toBe(3);
    });

    // Next.js publishes the root param names and starts the specific key's write,
    // which records its pending set, in the same turn.
    it("makes a call that reads the root param's key first wait for its cold generation", async () => {
      const encoding = deferred();
      const encodingStarted = deferred();
      let runs = 0;
      const cached = registerCachedFunction(
        async () => {
          const lang = await getRootParam("lang");
          return `${String(lang)}-${++runs}`;
        },
        "test:default-kind-root-param-publish",
        undefined,
        {
          serverReferenceId: "test:default-kind-root-param-publish",
          encodeInvocation: async () => {
            encodingStarted.resolve();
            await encoding.promise;
            return "encoded";
          },
        },
      );
      const withLang = (lang: string) =>
        inDynamicRender(() => runWithRootParamsScope({ lang }, () => cached()));

      // The cold call has published "lang" and is still writing its entries.
      const first = withLang("en");
      await encodingStarted.promise;
      const second = withLang("en");
      await settleMicrotasks();
      expect(runs).toBe(1);

      encoding.resolve();
      expect(await first).toBe("en-1");
      expect(await second).toBe("en-1");
      expect(runs).toBe(1);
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

    // Next.js canary recomputes the key from the known root param names after
    // waiting on a pending invocation.
    it("makes a waiting call read the key of a root param its holder discovered", async () => {
      let readsCountry = false;
      const country = deferred();
      const countryRead = deferred();
      let runs = 0;
      const cached = registerCachedFunction(async () => {
        const lang = await getRootParam("lang");
        let suffix = "";
        if (readsCountry) {
          suffix = `-${String(await getRootParam("country"))}`;
          countryRead.resolve();
          await country.promise;
        }
        return `${String(lang)}${suffix}-${++runs}`;
      }, "test:default-kind-root-param-expansion");
      const withParams = (params: Record<string, string>) =>
        inDynamicRender(() => runWithRootParamsScope(params, () => cached()));

      // "lang" is known; the next generation reads "country" as well.
      expect(await withParams({ lang: "de", country: "de" })).toBe("de-1");
      readsCountry = true;
      const first = withParams({ lang: "en", country: "us" });
      await countryRead.promise;
      const second = withParams({ lang: "en", country: "us" });
      await settleMicrotasks();
      expect(runs).toBe(1);

      country.resolve();
      expect(await first).toBe("en-us-2");
      expect(await second).toBe("en-us-2");
      expect(runs).toBe(2);
    });

    // Next.js computes a generation's specific key from the known root param
    // names and starts its write, recording its pending set, in the same turn.
    it("writes a generation's entry under the root param key it claimed", async () => {
      const handler = getUseCacheHandler("");
      const writes: string[] = [];
      let redirectTags: string[] = [];
      const set = handler.set.bind(handler);
      const spy = vi.spyOn(handler, "set").mockImplementation(async (key, data, ctx) => {
        if (data?.kind === "FETCH" && data.data.body !== "") writes.push(key);
        else if (data?.kind === "FETCH") redirectTags = data.tags ?? [];
        return set(key, data, ctx);
      });
      try {
        let reads: "lang" | "country" | "region" = "lang";
        let blockEncoding = false;
        const encoding = deferred();
        const encodingStarted = deferred();
        let runs = 0;
        const id = "test:default-kind-root-param-claimed-key";
        const cached = registerCachedFunction(
          async () => {
            const lang = await getRootParam("lang");
            const suffix = reads === "lang" ? "" : `-${String(await getRootParam(reads))}`;
            return `${String(lang)}${suffix}-${++runs}`;
          },
          id,
          undefined,
          {
            serverReferenceId: id,
            encodeInvocation: async () => {
              if (blockEncoding) {
                blockEncoding = false;
                encodingStarted.resolve();
                await encoding.promise;
              }
              return "encoded";
            },
          },
        );
        const withParams = (params: Record<string, string>) =>
          inDynamicRender(() => runWithRootParamsScope(params, () => cached()));

        expect(await withParams({ lang: "de", country: "de", region: "eu" })).toBe("de-1");

        // Claims the "lang" + "country" key, then waits before writing.
        reads = "country";
        blockEncoding = true;
        const first = withParams({ lang: "en", country: "us", region: "eu" });
        await encodingStarted.promise;

        // Another generation discovers "region" meanwhile, and a call for the
        // first one's params then reads (and generates) the "region" key.
        reads = "region";
        expect(await withParams({ lang: "fr", country: "fr", region: "eu" })).toBe("fr-eu-3");
        expect(await withParams({ lang: "en", country: "us", region: "eu" })).toBe("en-eu-4");

        encoding.resolve();
        expect(await first).toBe("en-us-2");
        // Each generation wrote a key of its own, rather than the first racing
        // the last for the "region" key it never claimed.
        expect(writes).toHaveLength(4);
        expect(new Set(writes).size).toBe(4);
        // The coarse redirect it wrote last still names every known root param,
        // so a cold reader keys on "region" too.
        const rootParamTags = redirectTags
          .filter((tag) => tag.startsWith("__vinext_use_cache_root_param__:"))
          .sort();
        expect(rootParamTags).toEqual(
          ["country", "lang", "region"].map((name) => `__vinext_use_cache_root_param__:${name}`),
        );
      } finally {
        spy.mockRestore();
      }
    });

    it("refreshes a tag-stale entry once, and later reads wait for the refresh", async () => {
      const refresh = deferred();
      const started = deferred();
      let runs = 0;
      const cached = registerCachedFunction(async () => {
        cacheTag("default-kind-stale-refresh");
        cacheLife({ revalidate: 60, expire: 600 });
        const run = ++runs;
        if (run === 2) {
          started.resolve();
          await refresh.promise;
        }
        return `value-${run}`;
      }, "test:default-kind-stale-refresh");

      expect(await inDynamicRender(() => cached())).toBe("value-1");
      vi.setSystemTime(Date.now() + 10);
      await inRequest(async () => revalidateTag("default-kind-stale-refresh", { expire: 600 }));
      vi.setSystemTime(Date.now() + 10);

      // Served stale, refreshing in the background.
      expect(await inDynamicRender(() => cached())).toBe("value-1");
      await started.promise;
      // A later read waits for that refresh instead of starting another.
      const later = inDynamicRender(() => cached());
      await settleMicrotasks();
      expect(runs).toBe(2);

      refresh.resolve();
      expect(await later).toBe("value-2");
      expect(runs).toBe(2);
    });

    it("lets a waiting miss generate the entry when the pending generation fails", async () => {
      const regeneration = deferred();
      const started = deferred();
      let runs = 0;
      const cached = registerCachedFunction(async () => {
        cacheLife({ revalidate: 1, expire: 60 });
        const run = ++runs;
        if (run === 1) {
          started.resolve();
          await regeneration.promise;
          throw new Error("generation failed");
        }
        return `value-${run}`;
      }, "test:default-kind-concurrent-miss-failure");

      const first = inDynamicRender(() => cached());
      await started.promise;
      const second = inDynamicRender(() => cached());
      await settleMicrotasks();
      expect(runs).toBe(1);

      regeneration.resolve();
      await expect(first).rejects.toThrow("generation failed");
      expect(await second).toBe("value-2");
      expect(await inDynamicRender(() => cached())).toBe("value-2");
      expect(runs).toBe(2);
    });
  });

  // Like Next.js canary's default LRU (`entry.size + cacheKey.length`), keys
  // count toward cacheMaxMemorySize: "use cache" keys carry the arguments.
  it("counts cache keys toward the default kind's cacheMaxMemorySize", async () => {
    try {
      configureUseCacheMemorySize({ cacheMaxMemorySize: 1024 });
      const handler = getUseCacheHandler("");
      const value: IncrementalCacheValue = {
        kind: "FETCH",
        data: { headers: {}, body: "x", url: "" },
        tags: [],
        revalidate: 60,
      };
      const ctx = { revalidate: 60 };

      await handler.set("k".repeat(2048), value, ctx);
      expect(await handler.get("k".repeat(2048))).toBeNull();

      await handler.set("a".repeat(600), value, ctx);
      await handler.set("b".repeat(600), value, ctx);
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
    expect(await cached()).toBe("value-2");
    expect(await cached()).toBe("value-3");
    expect(adapter.calls).toEqual([]);

    // The request-only stages size the default kind without touching the data handler.
    configureUseCacheMemorySize({ cacheMaxMemorySize: 50 * 1024 * 1024 });
    expect(getDataCacheHandler()).toBe(adapter);
    expect(getUseCacheHandler("")).not.toBe(before);
    configureUseCacheMemorySize({ cacheMaxMemorySize: 0 });

    // Nothing is stored at size zero, so a concurrent call doesn't wait on another.
    const release = deferred();
    const started = deferred();
    let blockingRuns = 0;
    const blocking = registerCachedFunction(async () => {
      blockingRuns++;
      started.resolve();
      await release.promise;
      return blockingRuns;
    }, "test:default-kind-sized-zero-concurrent");
    const first = blocking();
    await started.promise;
    const second = blocking();
    await settleMicrotasks();
    expect(blockingRuns).toBe(2);
    release.resolve();
    await Promise.all([first, second]);
  });
});

describe('"use cache" handler routing without an adapter', () => {
  afterEach(() => {
    setDataCacheHandler(new MemoryCacheHandler());
  });

  it("shares the one memory handler between the default and remote kinds", () => {
    const memory = new MemoryCacheHandler();
    setDataCacheHandler(memory);
    expect(getUseCacheHandler("")).toBe(memory);
    expect(getUseCacheHandler("remote")).toBe(memory);
    expect(getUseCacheHandlers()[0]).toBe(memory);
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

    // Nothing is stored for a concurrent miss to read, so it doesn't wait.
    const release = deferred();
    const blocking = registerCachedFunction(async () => {
      await release.promise;
      return ++runs;
    }, "test:default-kind-noop-concurrent");
    const calls = [blocking(), blocking()];
    await settleMicrotasks();
    release.resolve();
    expect(new Set(await Promise.all(calls)).size).toBe(2);
  });

  // Next.js maps `remote` to its default handler when none is configured, and
  // that handler's pending sets apply whichever kind reached it.
  it('shares one generation among concurrent "use cache: remote" misses in the fallback memory', async () => {
    setDataCacheHandler(new MemoryCacheHandler());
    const release = deferred();
    let runs = 0;
    const cached = registerCachedFunction(
      async () => {
        const run = ++runs;
        await release.promise;
        return `value-${run}`;
      },
      "test:remote-kind-fallback-concurrent",
      "remote",
    );

    const calls = [inDynamicRender(() => cached()), inDynamicRender(() => cached())];
    await settleMicrotasks();
    expect(runs).toBe(1);
    release.resolve();
    expect(await Promise.all(calls)).toEqual(["value-1", "value-1"]);
  });

  it("shares one generation in the memory fallback of an adapter that fails to load", async () => {
    // A declaratively configured adapter whose module registers nothing: the
    // lazy handler falls back to memory, as the generated adapter module documents.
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
      const release = deferred();
      let runs = 0;
      const cached = registerCachedFunction(
        async () => {
          const run = ++runs;
          await release.promise;
          return `value-${run}`;
        },
        "test:remote-kind-lazy-fallback-concurrent",
        "remote",
      );

      const calls = [inDynamicRender(() => cached()), inDynamicRender(() => cached())];
      await settleMicrotasks();
      expect(runs).toBe(1);
      release.resolve();
      expect(await Promise.all(calls)).toEqual(["value-1", "value-1"]);
    } finally {
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete globals[key];
        else globals[key] = previous[index];
      });
    }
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

  // A module the entry imports (instrumentation, at top level) runs before the
  // entry's body configures cacheMaxMemorySize.
  it("resizes a fallback memory handler made before cacheMaxMemorySize is configured", async () => {
    const keys = [
      "vinext.cacheHandler",
      "vinext.configuredCacheHandler",
      "vinext.explicitCacheHandler",
      "vinext.lazyCacheHandler",
      "vinext.useCacheDefaultHandler",
      "vinext.useCacheDefaultHandlerMaxSize",
      "vinext.implicitFallbackCacheHandler",
      "vinext.implicitFallbackCacheHandlerMaxSize",
    ].map((name) => Symbol.for(name));
    const globals = globalThis as unknown as Record<PropertyKey, unknown>;
    const previous = keys.map((key) => globals[key]);
    for (const key of keys) delete globals[key];
    try {
      let keptRuns = 0;
      const kept = registerCachedFunction(
        async () => `kept-${++keptRuns}`,
        "test:fallback-before-size-kept",
      );
      let resizedRuns = 0;
      const resized = registerCachedFunction(
        async () => `resized-${++resizedRuns}`,
        "test:fallback-before-size-resized",
      );

      // The default size: the fallback and its entries are kept.
      expect(await kept()).toBe("kept-1");
      configureUseCacheMemorySize({ cacheMaxMemorySize: 50 * 1024 * 1024 });
      expect(await kept()).toBe("kept-1");

      // Size zero: nothing is stored from then on.
      expect(await resized()).toBe("resized-1");
      configureUseCacheMemorySize({ cacheMaxMemorySize: 0 });
      expect(await resized()).toBe("resized-2");
      expect(await resized()).toBe("resized-3");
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

  it("recognises isolate-local handlers from another copy of the module", () => {
    // Duplicated stage modules (and the prerender process) each have their own
    // handler classes, so `instanceof` fails; the shared brand still matches.
    const foreign: CacheHandler = Object.assign(
      {
        get: async () => null,
        set: async () => {},
        revalidateTag: async () => {},
      },
      { [Symbol.for("vinext.isolateLocalCacheHandler")]: "none" },
    );
    expect(foreign instanceof NoOpCacheHandler).toBe(false);
    setDataCacheHandler(foreign);
    expect(getDataCacheHandler()).toBe(foreign);
    expect(getUseCacheHandler("")).toBe(foreign);
  });
});
