/**
 * A tag revalidated earlier in a request discards only the "use cache" entries
 * that predate the revalidation, not every entry carrying the tag. Ported from
 * Next.js's `isRevalidatedAfter` (vercel/next.js#96726):
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/use-cache/use-cache-wrapper.ts
 *
 * The adapter here never applies revalidations itself, like a remote store the
 * revalidation hasn't reached yet, so the request's own record of revalidated
 * tags is the only thing that can discard an entry. The clock is driven by
 * hand: entries and revalidations are dated with `Date.now()`.
 *
 * Workers keeps `Date.now()` fixed between I/O, so the frozen-clock cases move
 * no time between a revalidation and the fills after it: the request then
 * orders them by a counter, not by their dates.
 *
 * The end-to-end case (a Server Action's `updateTag()` and its re-render) is
 * tests/e2e/app-router-prod/use-cache-action-dedupe.spec.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  configureMemoryCacheHandler,
  configureUseCacheMemorySize,
  createFrameworkNoOpCacheHandler,
  getDataCacheHandler,
  MemoryCacheHandler,
  NoOpCacheHandler,
  registerLazyDataCacheHandler,
  setDataCacheHandler,
  type CacheHandler,
  type CacheHandlerValue,
  type IncrementalCacheValue,
} from "../packages/vinext/src/shims/cache-handler.js";
import { registerCachedFunction } from "../packages/vinext/src/shims/cache-runtime.js";
import {
  cacheLife,
  cacheTag,
  revalidatePath,
  revalidateTag,
  updateTag,
} from "../packages/vinext/src/shims/cache.js";
import { setCurrentFetchSoftTags } from "../packages/vinext/src/shims/fetch-cache.js";
import { setHeadersAccessPhase } from "../packages/vinext/src/shims/headers.js";
import { runInWorkStoreScope } from "../packages/vinext/src/shims/internal/work-store-scope.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";

// Dates each entry from `ctx.timestamp`, when its generation started, as the
// built-in handlers do, and ignores revalidations.
class LaggingAdapter implements CacheHandler {
  private readonly store = new Map<string, CacheHandlerValue>();
  async get(key: string): Promise<CacheHandlerValue | null> {
    return this.store.get(key) ?? null;
  }
  async set(
    key: string,
    data: IncrementalCacheValue | null,
    ctx?: { timestamp?: number },
  ): Promise<void> {
    if (data) this.store.set(key, { lastModified: ctx?.timestamp ?? Date.now(), value: data });
  }
  async revalidateTag(): Promise<void> {}
}

// Installs vinext's own memory handler, as an app with no data cache adapter
// gets. A `MemoryCacheHandler` an app sets is an adapter, like Next.js's
// user-configured handlers.
function useBuiltInMemoryHandler(cacheMaxMemorySize?: number): MemoryCacheHandler {
  delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for("vinext.cacheHandler")];
  configureMemoryCacheHandler({ cacheMaxMemorySize });
  return getDataCacheHandler() as MemoryCacheHandler;
}

let now = 1_000_000;
const tick = (ms = 10) => {
  now += ms;
};

function inServerAction<T>(fn: () => Promise<T>): Promise<T> {
  return runWithRequestContext(createRequestContext(), async () => {
    setHeadersAccessPhase("action");
    return fn();
  });
}

function taggedCounter(id: string, kind = "remote") {
  let runs = 0;
  const cached = registerCachedFunction(
    async () => {
      cacheTag("pending-tag");
      return `${id}-${++runs}`;
    },
    `test:pending-revalidated-tags:${id}`,
    kind,
  );
  return { cached, runs: () => runs };
}

describe('"use cache" after a tag revalidated in the same request', () => {
  beforeEach(() => {
    setDataCacheHandler(new LaggingAdapter());
    vi.spyOn(Date, "now").mockImplementation(() => now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    setDataCacheHandler(new MemoryCacheHandler());
    configureUseCacheMemorySize();
  });

  it("discards the entry from before the revalidation once, then reuses the regenerated one", async () => {
    const { cached, runs } = taggedCounter("dedupe");
    await inServerAction(() => cached());
    tick();

    const reads = await inServerAction(async () => {
      const beforeRevalidation = [await cached(), await cached()];
      tick();
      updateTag("pending-tag");
      tick();
      const afterRevalidation = [await cached()];
      tick();
      afterRevalidation.push(await cached());
      return { beforeRevalidation, afterRevalidation };
    });

    expect(reads).toEqual({
      beforeRevalidation: ["dedupe-1", "dedupe-1"],
      afterRevalidation: ["dedupe-2", "dedupe-2"],
    });
    expect(runs()).toBe(2);
  });

  it("discards an entry whose generation started before the revalidation", async () => {
    let runs = 0;
    const cached = registerCachedFunction(
      async () => {
        cacheTag("pending-tag");
        const value = `straddle-${++runs}`;
        // The tag is revalidated while the first generation runs.
        if (runs === 1) {
          tick();
          updateTag("pending-tag");
          tick();
        }
        return value;
      },
      "test:pending-revalidated-tags:straddle",
      "remote",
    );

    const reads = await inServerAction(async () => {
      const first = await cached();
      tick();
      const second = await cached();
      tick();
      return [first, second, await cached()];
    });

    expect(reads).toEqual(["straddle-1", "straddle-2", "straddle-2"]);
  });

  it("discards an entry dated in the same millisecond as the revalidation", async () => {
    const { cached, runs } = taggedCounter("same-ms");
    const reads = await inServerAction(async () => {
      const first = await cached();
      // No time passes: the entry may predate the revalidation.
      updateTag("pending-tag");
      tick();
      return [first, await cached()];
    });

    expect(reads).toEqual(["same-ms-1", "same-ms-2"]);
    expect(runs()).toBe(2);
  });

  it("dates a tag revalidated again from its latest revalidation", async () => {
    const { cached } = taggedCounter("again");
    const reads = await inServerAction(async () => {
      updateTag("pending-tag");
      tick();
      // Produced after the first revalidation.
      const first = await cached();
      tick();
      const second = await cached();
      tick();
      updateTag("pending-tag");
      tick();
      return [first, second, await cached()];
    });

    expect(reads).toEqual(["again-1", "again-1", "again-2"]);
  });

  it("reuses the regenerated entry when the clock doesn't move (Workers)", async () => {
    const { cached, runs } = taggedCounter("frozen");
    await inServerAction(() => cached());
    tick();

    const reads = await inServerAction(async () => {
      const beforeRevalidation = [await cached(), await cached()];
      updateTag("pending-tag");
      // No time passes from here on.
      return { beforeRevalidation, afterRevalidation: [await cached(), await cached()] };
    });

    expect(reads).toEqual({
      beforeRevalidation: ["frozen-1", "frozen-1"],
      afterRevalidation: ["frozen-2", "frozen-2"],
    });
    expect(runs()).toBe(2);
  });

  it("reuses the regenerated entry on a frozen clock with the built-in memory handler", async () => {
    // Its own tag check counts an entry dated with the revalidation as expired.
    useBuiltInMemoryHandler();
    let runs = 0;
    const cached = registerCachedFunction(
      async () => {
        cacheTag("frozen-memory-tag");
        return `memory-${++runs}`;
      },
      "test:pending-revalidated-tags:frozen-memory",
      "remote",
    );
    await inServerAction(() => cached());
    tick();

    const reads = await inServerAction(async () => {
      updateTag("frozen-memory-tag");
      return [await cached(), await cached()];
    });

    expect(reads).toEqual(["memory-2", "memory-2"]);
    expect(runs).toBe(2);
  });

  it("keeps no fill the built-in memory handler has since expired", async () => {
    useBuiltInMemoryHandler();
    let runs = 0;
    const cached = registerCachedFunction(
      async () => {
        cacheTag("expiring-memory-tag");
        cacheLife({ revalidate: 1, expire: 2 });
        return `expiring-${++runs}`;
      },
      "test:pending-revalidated-tags:expiring-memory",
      "remote",
    );

    const reads = await inServerAction(async () => {
      updateTag("expiring-memory-tag");
      const first = await cached();
      // Past the entry's expire time, which the handler no longer serves fresh.
      tick(3_000);
      return [first, await cached()];
    });

    expect(reads).toEqual(["expiring-1", "expiring-2"]);
    expect(runs).toBe(2);
  });

  // Next.js's `areTagsExpired` (tags-manifest.external.ts) expires an entry once
  // a profiled revalidation's `expire` passes, entries filled after it included.
  it("keeps no fill past the expire time of a profiled revalidation before it", async () => {
    useBuiltInMemoryHandler();
    let runs = 0;
    const cached = registerCachedFunction(
      async () => {
        cacheTag("profiled-memory-tag");
        return `profiled-${++runs}`;
      },
      "test:pending-revalidated-tags:profiled-memory",
      "remote",
    );

    const reads = await inServerAction(async () => {
      revalidateTag("profiled-memory-tag", { expire: 1 });
      // On a frozen clock, the fill is dated with the revalidation.
      const first = await cached();
      const second = await cached();
      tick(1_500);
      return [first, second, await cached()];
    });

    expect(reads).toEqual(["profiled-1", "profiled-1", "profiled-2"]);
    expect(runs).toBe(2);
  });

  it("keeps no fill whose tag another request revalidated in the built-in memory handler", async () => {
    const handler = useBuiltInMemoryHandler();
    let runs = 0;
    const cached = registerCachedFunction(
      async () => {
        cacheTag("concurrent-memory-tag");
        return `concurrent-${++runs}`;
      },
      "test:pending-revalidated-tags:concurrent-memory",
      "remote",
    );

    const reads = await inServerAction(async () => {
      // An unrelated revalidation is enough for this request to keep its fills.
      updateTag("unrelated-tag");
      const first = await cached();
      const second = await cached();
      tick();
      // Another request revalidates the entry's tag after the fill.
      await handler.revalidateTag("concurrent-memory-tag");
      tick();
      return [first, second, await cached()];
    });

    expect(reads).toEqual(["concurrent-1", "concurrent-1", "concurrent-2"]);
  });

  it("orders a revalidation after a fill on a frozen clock", async () => {
    const { cached } = taggedCounter("frozen-again");
    const reads = await inServerAction(async () => {
      updateTag("pending-tag");
      const first = [await cached(), await cached()];
      updateTag("pending-tag");
      return [...first, await cached(), await cached()];
    });

    expect(reads).toEqual(["frozen-again-1", "frozen-again-1", "frozen-again-2", "frozen-again-2"]);
  });

  it("discards a fill that a revalidation interrupted on a frozen clock", async () => {
    let runs = 0;
    const cached = registerCachedFunction(
      async () => {
        cacheTag("pending-tag");
        const value = `frozen-straddle-${++runs}`;
        if (runs === 1) updateTag("pending-tag");
        return value;
      },
      "test:pending-revalidated-tags:frozen-straddle",
      "remote",
    );

    const reads = await inServerAction(async () => {
      updateTag("pending-tag");
      return [await cached(), await cached(), await cached()];
    });

    expect(reads).toEqual(["frozen-straddle-1", "frozen-straddle-2", "frozen-straddle-2"]);
  });

  it("reuses the regenerated entry written through a lazy adapter that fell back to memory", async () => {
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
      // The adapter import registers nothing, so the proxy falls back to
      // vinext's memory handler once a call has captured it.
      let release!: () => void;
      const loaded = new Promise<void>((resolve) => {
        release = resolve;
      });
      registerLazyDataCacheHandler(() => loaded);
      // Resolve it once the first read's lookup has started on the proxy.
      const proxy = getDataCacheHandler();
      const get = proxy.get.bind(proxy);
      proxy.get = (...args) => {
        const result = get(...args);
        release();
        return result;
      };
      const { cached, runs } = taggedCounter("lazy-fallback");
      const reads = await inServerAction(async () => {
        updateTag("pending-tag");
        // On a frozen clock, the fill is dated with the revalidation.
        return [await cached(), await cached(), await cached()];
      });

      expect(reads).toEqual(["lazy-fallback-1", "lazy-fallback-1", "lazy-fallback-1"]);
      expect(runs()).toBe(1);
    } finally {
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete globals[key];
        else globals[key] = previous[index];
      });
    }
  });

  it("keeps a fill to the request that stored it", async () => {
    useBuiltInMemoryHandler();
    let runs = 0;
    const cached = registerCachedFunction(
      async () => {
        cacheTag("own-request-tag");
        return `own-request-${++runs}`;
      },
      "test:pending-revalidated-tags:own-request",
      "remote",
    );
    await inServerAction(async () => {
      updateTag("own-request-tag");
      await cached();
    });
    // Another request, at the same instant: the handler counts the entry,
    // dated with the revalidation, as expired, and only the request that
    // stored it knows it came after.
    expect(await inServerAction(() => cached())).toBe("own-request-2");
  });

  // A redirecting Server Action forwards its revalidated tags to the target's
  // request, where they count as revalidated when it started, like Next.js's
  // `previouslyRevalidatedTags` and `requestStartTime` (use-cache-wrapper.ts).
  // The end-to-end case is
  // tests/e2e/app-router-prod/use-cache-revalidate-and-redirect.spec.ts.
  function inRedirectTarget<T>(
    previouslyRevalidatedTags: string[],
    fn: () => Promise<T>,
    phase: "render" | "route-handler" = "render",
  ): Promise<T> {
    return runWithRequestContext(createRequestContext({ previouslyRevalidatedTags }), async () => {
      setHeadersAccessPhase(phase);
      return fn();
    });
  }

  it("discards an entry from before a forwarded tag's request, then reuses the regenerated one", async () => {
    const { cached, runs } = taggedCounter("forwarded");
    expect(await inServerAction(() => cached())).toBe("forwarded-1");
    tick();
    // On a frozen clock, the regenerated entry is dated with the request start.
    const reads = await inRedirectTarget(["pending-tag"], async () => [
      await cached(),
      await cached(),
    ]);

    expect(reads).toEqual(["forwarded-2", "forwarded-2"]);
    expect(runs()).toBe(2);
  });

  it("keeps an entry dated after a forwarded tag's request started", async () => {
    const { cached, runs } = taggedCounter("forwarded-after");
    const reads = await inRedirectTarget(["pending-tag"], async () => {
      tick();
      // Another request stores the entry after this one started.
      const stored = await inServerAction(() => cached());
      tick();
      return [stored, await cached()];
    });

    expect(reads).toEqual(["forwarded-after-1", "forwarded-after-1"]);
    expect(runs()).toBe(1);
  });

  it("ignores forwarded tags in a route handler", async () => {
    const { cached } = taggedCounter("forwarded-route");
    expect(await inServerAction(() => cached())).toBe("forwarded-route-1");
    tick();
    // Next.js forwards them only to a page's render
    // (route-modules/app-route/module.ts starts with none).
    expect(await inRedirectTarget(["pending-tag"], () => cached(), "route-handler")).toBe(
      "forwarded-route-1",
    );
  });

  it("reuses the regenerated entry while a remote handler's write is still pending", async () => {
    // Its writes land only when released, like a KV `put` still in flight.
    class HeldWriteAdapter extends LaggingAdapter {
      private readonly held: Array<() => void> = [];
      override set(...args: Parameters<LaggingAdapter["set"]>): Promise<void> {
        if (!this.holding) return super.set(...args);
        return new Promise((resolve) => {
          this.held.push(() => resolve(super.set(...args)));
        });
      }
      holding = false;
      release() {
        for (const land of this.held.splice(0)) land();
      }
    }
    const adapter = new HeldWriteAdapter();
    setDataCacheHandler(adapter);
    const { cached, runs } = taggedCounter("held-write");
    await inServerAction(() => cached());
    tick();

    adapter.holding = true;
    // In a work store, a call returns once its write has started.
    const reads = await runInWorkStoreScope(() =>
      inServerAction(async () => {
        updateTag("pending-tag");
        tick();
        const first = await cached();
        tick();
        return [first, await cached()];
      }),
    );
    adapter.release();

    expect(reads).toEqual(["held-write-2", "held-write-2"]);
    expect(runs()).toBe(2);
  });

  it.each([
    ["rejects", () => Promise.reject(new Error("write failed"))],
    [
      "throws synchronously",
      (): Promise<void> => {
        throw new Error("write failed");
      },
    ],
  ])("reuses the regenerated entry when the handler's write %s", async (name, fail) => {
    class FailingWriteAdapter extends LaggingAdapter {
      failing = false;
      override set(...args: Parameters<LaggingAdapter["set"]>): Promise<void> {
        return this.failing ? fail() : super.set(...args);
      }
    }
    const adapter = new FailingWriteAdapter();
    setDataCacheHandler(adapter);
    const { cached, runs } = taggedCounter(`failed-write-${name}`);
    await inServerAction(() => cached());
    tick();

    adapter.failing = true;
    const reads = await inServerAction(async () => {
      updateTag("pending-tag");
      tick();
      const first = await cached();
      tick();
      return [first, await cached()];
    });

    expect(reads).toEqual([`failed-write-${name}-2`, `failed-write-${name}-2`]);
    expect(runs()).toBe(2);
  });

  it.each([
    ["the no-op handler", () => setDataCacheHandler(createFrameworkNoOpCacheHandler())],
    ["the built-in memory handler sized zero", () => useBuiltInMemoryHandler(0)],
    ["the built-in memory handler too small for the entry", () => useBuiltInMemoryHandler(1)],
    [
      'plain "use cache" sized zero',
      () => configureUseCacheMemorySize({ cacheMaxMemorySize: 0 }),
      "",
    ],
  ])("keeps no fill that %s doesn't store", async (_name, install, kind?: string) => {
    install();
    const { cached, runs } = taggedCounter(`not-stored-${_name}`, kind);
    const reads = await inServerAction(async () => {
      updateTag("pending-tag");
      tick();
      const first = await cached();
      tick();
      return [first, await cached()];
    });

    expect(reads).toEqual([`not-stored-${_name}-1`, `not-stored-${_name}-2`]);
    expect(runs()).toBe(2);
  });

  // A handler.get() hit refreshes the entry's recency, as Next.js reads the
  // built-in handler; reusing the request's fill must too.
  it("refreshes a reused fill's recency in the memory handler", async () => {
    // Room for two entries.
    const handler = useBuiltInMemoryHandler(2);
    vi.spyOn(
      handler as unknown as { estimateEntrySize: () => number },
      "estimateEntrySize",
    ).mockReturnValue(1);
    const a = taggedCounter("recency-a");
    const b = taggedCounter("recency-b");
    const c = taggedCounter("recency-c");
    const reads = await inServerAction(async () => {
      updateTag("pending-tag");
      tick();
      const reads = [await a.cached(), await b.cached(), await a.cached()];
      // Evicts the least recently used entry: B, since A was just read.
      reads.push(await c.cached());
      tick();
      reads.push(await a.cached());
      return reads;
    });

    expect(reads).toEqual([
      "recency-a-1",
      "recency-b-1",
      "recency-a-1",
      "recency-c-1",
      "recency-a-1",
    ]);
    expect(a.runs()).toBe(1);
  });

  it("keeps no fill the memory handler has since evicted", async () => {
    // Room for one entry: the second fill evicts the first.
    const handler = useBuiltInMemoryHandler(1);
    vi.spyOn(
      handler as unknown as { estimateEntrySize: () => number },
      "estimateEntrySize",
    ).mockReturnValue(1);
    const a = taggedCounter("evicted-a");
    const b = taggedCounter("evicted-b");
    const reads = await inServerAction(async () => {
      updateTag("pending-tag");
      tick();
      const first = await a.cached();
      await b.cached();
      tick();
      return [first, await a.cached()];
    });

    expect(reads).toEqual(["evicted-a-1", "evicted-a-2"]);
  });

  // Next.js retains completed invocations for every handler that isn't built
  // in, whatever it stores (`isBuiltInCacheHandler` in use-cache-wrapper.ts).
  it.each([
    ["no-op handler", () => new NoOpCacheHandler()],
    ["a memory handler sized zero", () => new MemoryCacheHandler({ cacheMaxMemorySize: 0 })],
    ["a memory handler too small for the entry", () => new MemoryCacheHandler(1)],
  ])("keeps a fill that an app's %s doesn't store", async (name, createHandler) => {
    setDataCacheHandler(createHandler());
    const { cached, runs } = taggedCounter(`app-handler-${name}`);
    const reads = await inServerAction(async () => {
      updateTag("pending-tag");
      tick();
      const first = await cached();
      tick();
      return [first, await cached()];
    });

    expect(reads).toEqual([`app-handler-${name}-1`, `app-handler-${name}-1`]);
    expect(runs()).toBe(1);
  });

  it.each([
    ["revalidate: 0", { revalidate: 0 }],
    ["expire: 0", { stale: 0, revalidate: 0, expire: 0 }],
  ])("keeps a %s fill with an app's handler", async (name, life) => {
    let runs = 0;
    const cached = registerCachedFunction(
      async () => {
        cacheTag("pending-tag");
        cacheLife(life);
        return `zero-life-${++runs}`;
      },
      `test:pending-revalidated-tags:zero-life-${name}`,
      "remote",
    );
    // On a frozen clock, the adapter's copy is dated with the revalidation, so
    // only the request's own fill can be reused.
    const reads = await inServerAction(async () => {
      updateTag("pending-tag");
      return [await cached(), await cached()];
    });

    expect(reads).toEqual(["zero-life-1", "zero-life-1"]);
    expect(runs).toBe(1);
  });

  it("keeps no zero-life fill with the built-in memory handler", async () => {
    useBuiltInMemoryHandler();
    let runs = 0;
    const cached = registerCachedFunction(
      async () => {
        cacheTag("pending-tag");
        cacheLife({ revalidate: 0 });
        return `built-in-zero-life-${++runs}`;
      },
      "test:pending-revalidated-tags:built-in-zero-life",
      "remote",
    );
    const reads = await inServerAction(async () => {
      updateTag("pending-tag");
      tick();
      const first = await cached();
      tick();
      return [first, await cached()];
    });

    expect(reads).toEqual(["built-in-zero-life-1", "built-in-zero-life-2"]);
  });

  it("compares a revalidated path's implicit tag with the entry's date too", async () => {
    let runs = 0;
    const cached = registerCachedFunction(
      async () => `path-${++runs}`,
      "test:pending-revalidated-tags:path",
      "remote",
    );

    const reads = await inServerAction(async () => {
      setCurrentFetchSoftTags(["_N_T_/pending-path"]);
      const first = await cached();
      tick();
      revalidatePath("/pending-path");
      tick();
      const second = await cached();
      tick();
      return [first, second, await cached()];
    });

    expect(reads).toEqual(["path-1", "path-2", "path-2"]);
  });
});
