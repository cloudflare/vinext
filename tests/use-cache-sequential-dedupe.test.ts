/**
 * Reuse of a completed "use cache" entry for the rest of a request.
 *
 * Ported from Next.js (vercel/next.js#96727):
 * - test/e2e/app-dir/use-cache-custom-handler/app/sequential-dedupe/page.tsx
 *   "should reach the cache handler only once for sequential calls in a request"
 *   counts `ModernCustomCacheHandler::get` and expects one read.
 * - test/e2e/app-dir/use-cache/app/(dynamic)/private-dedup-sequential
 *
 * Next.js retains a completed invocation on the work store
 * (`completedCacheInvocations`, use-cache-wrapper.ts) for private caches and for
 * kinds whose handler is platform- or config-supplied (`!isBuiltInCacheHandler`),
 * so a second sequential call with non-reference-equal arguments joins it
 * instead of reading the handler again. In vinext, "use cache: remote" with a
 * configured data cache adapter is that platform-supplied handler.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  MemoryCacheHandler,
  cacheTag,
  revalidateTag,
  setCacheHandler,
  type CacheHandler,
} from "../packages/vinext/src/shims/cache.js";
import {
  NoOpCacheHandler,
  configureMemoryCacheHandler,
  createFrameworkNoOpCacheHandler,
  getDataCacheHandler,
  registerLazyDataCacheHandler,
} from "../packages/vinext/src/shims/cache-handler.js";
import {
  clearPrivateCache,
  registerCachedFunction,
} from "../packages/vinext/src/shims/cache-runtime.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";
import { getRootParam, runWithRootParamsScope } from "../packages/vinext/src/shims/root-params.js";
import {
  runStaticParamsCheckDetached,
  runWithDetachedDynamicUsage,
  setHeadersContext,
} from "../packages/vinext/src/shims/headers.js";
import { runStaticParamsGeneration } from "../packages/vinext/src/server/static-params-generation.js";
import { runInWorkStoreScope } from "../packages/vinext/src/shims/internal/work-store-scope.js";
import { getDevPrivateCacheHandler } from "../packages/vinext/src/shims/internal/dev-private-cache-handler.js";

/** A data cache adapter (not vinext's own memory handler) that counts reads. */
class CountingAdapter implements CacheHandler {
  readonly inner = new MemoryCacheHandler();
  gets = 0;
  sets = 0;
  async get(...args: Parameters<CacheHandler["get"]>) {
    this.gets++;
    return this.inner.get(...args);
  }
  async set(...args: Parameters<CacheHandler["set"]>) {
    this.sets++;
    return this.inner.set(...args);
  }
  async revalidateTag(...args: Parameters<CacheHandler["revalidateTag"]>) {
    return this.inner.revalidateTag(...args);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Two sequential calls with fresh argument objects and a delay between them, as
// in the Next.js fixture, so reuse can only come from this request's entry.
async function callTwice<T>(getData: (params: { id: number }) => Promise<T>): Promise<T[]> {
  const a = await getData({ id: 1 });
  await sleep(20);
  const b = await getData({ id: 1 });
  return [a, b];
}

function registerCounted(id: string, variant: string, tag?: string) {
  const counter = { executions: 0 };
  const getData = registerCachedFunction(
    async (params: { id: number }) => {
      if (tag) cacheTag(tag);
      counter.executions++;
      return `${params.id}:${counter.executions}`;
    },
    id,
    variant,
  );
  return { counter, getData };
}

describe("use cache: sequential calls in one request", () => {
  afterEach(() => setCacheHandler(new MemoryCacheHandler()));

  it('"use cache: private" runs its body once for two sequential calls', async () => {
    clearPrivateCache();
    let executions = 0;
    const getData = registerCachedFunction(
      async (params: { id: number }) => {
        executions++;
        return `${params.id}:${executions}`;
      },
      "test:private-dedup-sequential",
      "private",
    );

    const [first, second] = await runWithRequestContext(createRequestContext(), async () => {
      const a = await getData({ id: 1 });
      await sleep(20);
      const b = await getData({ id: 1 });
      return [a, b];
    });

    expect(second).toBe(first);
    expect(executions).toBe(1);
  });

  it('"use cache: private" runs its body again once its tag is revalidated in the request', async () => {
    // Next.js discards a completed invocation, private ones included, whose tag
    // was revalidated since (`shouldDiscardCacheEntry`), e.g. by `updateTag()`
    // in a server action before the re-render.
    clearPrivateCache();
    const { counter, getData } = registerCounted(
      "test:private-dedup-revalidated",
      "private",
      "private-dedup-tag",
    );

    const [first, second] = await runWithRequestContext(createRequestContext(), async () => {
      const a = await getData({ id: 1 });
      revalidateTag("private-dedup-tag");
      const b = await getData({ id: 1 });
      return [a, b];
    });

    expect(first).toBe("1:1");
    expect(second).toBe("1:2");
    expect(counter.executions).toBe(2);
  });

  it('"use cache: private" runs its body again when its tag is revalidated during its generation', async () => {
    // Next.js dates an entry from when its generation started, so a
    // revalidation while the body is still running discards it.
    clearPrivateCache();
    let release!: () => void;
    const paused = new Promise<void>((resolve) => (release = resolve));
    let executions = 0;
    let generating!: () => void;
    const started = new Promise<void>((resolve) => (generating = resolve));
    const getData = registerCachedFunction(
      async (params: { id: number }) => {
        cacheTag("private-dedup-during-tag");
        executions++;
        if (executions === 1) {
          generating();
          await paused;
        }
        return `${params.id}:${executions}`;
      },
      "test:private-dedup-revalidated-during",
      "private",
    );

    const [first, second] = await runWithRequestContext(createRequestContext(), async () => {
      const pending = getData({ id: 1 });
      await started;
      revalidateTag("private-dedup-during-tag");
      release();
      const a = await pending;
      const b = await getData({ id: 1 });
      return [a, b];
    });

    expect(first).toBe("1:1");
    expect(second).toBe("1:2");
    expect(executions).toBe(2);
  });

  it('"use cache: private" keeps a result produced after its tag was revalidated', async () => {
    // Next.js discards only entries produced before the revalidation
    // (`isRevalidatedAfter`), so a re-render after `updateTag()` still runs the
    // body once.
    clearPrivateCache();
    const { counter, getData } = registerCounted(
      "test:private-dedup-after-revalidation",
      "private",
      "private-dedup-after-tag",
    );

    const [first, second] = await runWithRequestContext(createRequestContext(), async () => {
      revalidateTag("private-dedup-after-tag");
      return callTwice(getData);
    });

    expect(first).toBe("1:1");
    expect(second).toBe("1:1");
    expect(counter.executions).toBe(1);
  });

  it('"use cache: private" runs its body again when its tag is revalidated a second time', async () => {
    // Only the latest revalidation of a tag counts (`isRevalidatedAfter`), so a
    // tag revalidated before the result was produced, then again after, drops
    // it. The order doesn't come from the clock, which Workers keeps fixed.
    clearPrivateCache();
    const { counter, getData } = registerCounted(
      "test:private-dedup-revalidated-twice",
      "private",
      "private-dedup-twice-tag",
    );
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      const [first, second] = await runWithRequestContext(createRequestContext(), async () => {
        revalidateTag("private-dedup-twice-tag");
        const a = await getData({ id: 1 });
        revalidateTag("private-dedup-twice-tag");
        const b = await getData({ id: 1 });
        return [a, b];
      });

      expect(first).toBe("1:1");
      expect(second).toBe("1:2");
      expect(counter.executions).toBe(2);
    } finally {
      now.mockRestore();
    }
  });

  it('"use cache: private" in dev keeps a result generated after its tag was revalidated during the lookup', async () => {
    // A result the call generated is dated from its generation start, as
    // Next.js dates an entry, not from before the dev store's lookup: a
    // revalidation while the lookup was pending doesn't drop it.
    vi.stubEnv("NODE_ENV", "development");
    clearPrivateCache();
    try {
      const { counter, getData } = registerCounted(
        "test:dev-private-revalidated-during-lookup",
        "private",
        "dev-private-lookup-tag",
      );
      const store = getDevPrivateCacheHandler();
      const get = store.get.bind(store);
      let lookups = 0;
      const spy = vi.spyOn(store, "get").mockImplementation(async (...args) => {
        if (lookups++ === 0) void revalidateTag("dev-private-lookup-tag");
        return get(...args);
      });
      try {
        const [first, second] = await runWithRequestContext(createRequestContext(), () =>
          callTwice(getData),
        );

        expect(first).toBe("1:1");
        expect(second).toBe("1:1");
        expect(counter.executions).toBe(1);
      } finally {
        spy.mockRestore();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('"use cache: private" runs its body on every call on an on-demand revalidation', async () => {
    clearPrivateCache();
    const { counter, getData } = registerCounted("test:private-dedup-on-demand", "private");

    const [first, second] = await runWithRequestContext(
      createRequestContext({ isOnDemandRevalidate: true }),
      () => callTwice(getData),
    );

    expect(first).toBe("1:1");
    expect(second).toBe("1:2");
    expect(counter.executions).toBe(2);
  });

  it('"use cache: private" runs its body on every call in draft mode', async () => {
    clearPrivateCache();
    const { counter, getData } = registerCounted("test:private-dedup-draft", "private");

    const [first, second] = await runWithRequestContext(createRequestContext(), async () => {
      setHeadersContext({ cookies: new Map(), draftModeEnabled: true, headers: new Headers() });
      try {
        return await callTwice(getData);
      } finally {
        setHeadersContext(null);
      }
    });

    expect(first).toBe("1:1");
    expect(second).toBe("1:2");
    expect(counter.executions).toBe(2);
  });

  it('"use cache: remote" with an adapter reaches the adapter once for two sequential calls', async () => {
    const adapter = new CountingAdapter();
    setCacheHandler(adapter);

    let executions = 0;
    const getData = registerCachedFunction(
      async (params: { id: number }) => {
        executions++;
        return `${params.id}:${executions}`;
      },
      "test:remote-dedup-sequential",
      "remote",
    );

    const [first, second] = await runWithRequestContext(createRequestContext(), async () => {
      // A fresh object literal per call and a delay between them, as in the
      // Next.js fixture: reuse must come from the stored entry of this request.
      const a = await getData({ id: 1 });
      await sleep(20);
      const b = await getData({ id: 1 });
      return [a, b];
    });

    expect(second).toBe(first);
    expect(executions).toBe(1);
    expect(adapter.sets).toBe(1);
    // Next.js: `toIncludeRepeated("ModernCustomCacheHandler::get", 1)`.
    expect(adapter.gets).toBe(1);
  });

  it('"use cache: remote" reuses an adapter hit for the rest of the request only', async () => {
    const adapter = new CountingAdapter();
    setCacheHandler(adapter);
    const { counter, getData } = registerCounted("test:remote-dedup-hit", "remote");

    // The first request fills the adapter.
    await runWithRequestContext(createRequestContext(), () => getData({ id: 1 }));
    expect(adapter.gets).toBe(1);

    // The next request reads the hit once, then reuses it.
    const [first, second] = await runWithRequestContext(createRequestContext(), () =>
      callTwice(getData),
    );
    expect(second).toBe(first);
    expect(counter.executions).toBe(1);
    expect(adapter.gets).toBe(2);

    // A new request doesn't see the previous request's entries.
    await runWithRequestContext(createRequestContext(), () => getData({ id: 1 }));
    expect(adapter.gets).toBe(3);
    expect(counter.executions).toBe(1);
  });

  it('"use cache: remote" drops a reused entry once its tag is revalidated in the request', async () => {
    const adapter = new CountingAdapter();
    setCacheHandler(adapter);
    const { counter, getData } = registerCounted(
      "test:remote-dedup-revalidated",
      "remote",
      "dedup-tag",
    );

    const [first, second] = await runWithRequestContext(createRequestContext(), async () => {
      const a = await getData({ id: 1 });
      revalidateTag("dedup-tag");
      const b = await getData({ id: 1 });
      return [a, b];
    });

    expect(first).toBe("1:1");
    expect(second).toBe("1:2");
    expect(counter.executions).toBe(2);
    // As in Next.js, a discarded entry sends the call back to the handler.
    expect(adapter.gets).toBe(2);
  });

  it('"use cache: remote" keeps an entry produced after its tag was revalidated', async () => {
    // Next.js discards only entries from before the revalidation
    // (`isRevalidatedAfter`): the entry the next call produces is reused for the
    // rest of the request. The order doesn't come from the clock, which Workers
    // keeps fixed.
    const adapter = new CountingAdapter();
    setCacheHandler(adapter);
    const { counter, getData } = registerCounted(
      "test:remote-dedup-after-revalidation",
      "remote",
      "dedup-after-tag",
    );
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      const results = await runWithRequestContext(createRequestContext(), async () => {
        const a = await getData({ id: 1 });
        revalidateTag("dedup-after-tag");
        const b = await getData({ id: 1 });
        const c = await getData({ id: 1 });
        return [a, b, c];
      });

      expect(results).toEqual(["1:1", "1:2", "1:2"]);
      expect(counter.executions).toBe(2);
      expect(adapter.gets).toBe(2);
      expect(adapter.sets).toBe(2);
    } finally {
      now.mockRestore();
    }
  });

  it('"use cache: remote" keeps a fill joined from a concurrent request for the rest of the request', async () => {
    // Next.js registers a call as its request's invocation before it joins
    // another request's pending fill (use-cache-wrapper.ts,
    // `crossRequestPendingCacheInvocations`), so the joined result is a
    // completed invocation and the joiner's next call doesn't read the handler.
    const adapter = new CountingAdapter();
    setCacheHandler(adapter);
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const getData = registerCachedFunction(
      async (params: { id: number }) => {
        const run = ++runs;
        await gate;
        return `${params.id}:${run}`;
      },
      "test:remote-dedup-joined-fill",
      "remote",
    );
    const pending: Promise<unknown>[] = [];
    const request = <T>(fn: () => Promise<T>) =>
      runWithRequestContext(
        createRequestContext({
          executionContext: { waitUntil: (promise) => void pending.push(promise) },
        }),
        fn,
      );

    const leader = request(() => getData({ id: 1 }));
    const joiner = request(() => callTwice(getData));
    // Let both requests reach their lookup before the fill settles.
    await sleep(10);
    release();

    await expect(leader).resolves.toBe("1:1");
    await expect(joiner).resolves.toEqual(["1:1", "1:1"]);
    await Promise.all(pending);
    expect(runs).toBe(1);
    // Only the leader read the adapter.
    expect(adapter.gets).toBe(1);
  });

  describe("a fill joined from a concurrent request keeps the leader's date", () => {
    // Next.js's joiner keeps the shared entry, with the timestamp of the
    // leader's generation start, as its own invocation (use-cache-wrapper.ts,
    // `crossRequestPendingCacheInvocations`), so `shouldDiscardCacheEntry`
    // compares the joiner's revalidations with when the fill started.
    const tag = "dedup-joined-tag";
    function setup(id: string) {
      const adapter = new CountingAdapter();
      setCacheHandler(adapter);
      let runs = 0;
      let started!: () => void;
      const leaderStarted = new Promise<void>((resolve) => (started = resolve));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const getData = registerCachedFunction(
        async (params: { id: number }) => {
          cacheTag(tag);
          const run = ++runs;
          started();
          await gate;
          return `${params.id}:${run}`;
        },
        id,
        "remote",
      );
      const pending: Promise<unknown>[] = [];
      const request = <T>(fn: () => Promise<T>) =>
        runWithRequestContext(
          createRequestContext({
            executionContext: { waitUntil: (promise) => void pending.push(promise) },
          }),
          fn,
        );
      return { adapter, getData, request, leaderStarted, release, pending, runs: () => runs };
    }

    it("drops it once the joiner revalidated its tag after the fill started", async () => {
      const { adapter, getData, request, leaderStarted, release, pending, runs } = setup(
        "test:remote-dedup-joined-revalidated",
      );
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      try {
        const leader = request(() => getData({ id: 1 }));
        await leaderStarted;
        const joiner = request(async () => {
          revalidateTag(tag);
          return callTwice(getData);
        });
        // Let the joiner reach the pending fill before it settles.
        await sleep(10);
        release();

        await expect(leader).resolves.toBe("1:1");
        // The first call is served the fill, as in Next.js. The fill started
        // before the joiner's revalidation, so the second call reads the handler
        // again instead of reusing it.
        await expect(joiner).resolves.toEqual(["1:1", "1:2"]);
        await Promise.all(pending);
        expect(runs()).toBe(2);
        expect(adapter.gets).toBe(2);
      } finally {
        now.mockRestore();
      }
    });

    it("drops a joined handler hit once the joiner revalidated its tag", async () => {
      // A handler hit can be older than the lookup that read it: an adapter
      // that hasn't seen the joiner's revalidation yet still returns the old
      // entry. Next.js's joiner keeps the entry's own timestamp, from its
      // generation, so the joiner's earlier revalidation still drops it.
      class EventuallyConsistentAdapter extends CountingAdapter {
        gate: Promise<void> | undefined;
        onGet: (() => void) | undefined;
        override async get(...args: Parameters<CacheHandler["get"]>) {
          this.onGet?.();
          await this.gate;
          return super.get(...args);
        }
        override async revalidateTag() {}
      }
      const adapter = new EventuallyConsistentAdapter();
      setCacheHandler(adapter);
      const { counter, getData } = registerCounted(
        "test:remote-dedup-joined-hit-revalidated",
        "remote",
        tag,
      );
      const pending: Promise<unknown>[] = [];
      const request = <T>(fn: () => Promise<T>) =>
        runWithRequestContext(
          createRequestContext({
            executionContext: { waitUntil: (promise) => void pending.push(promise) },
          }),
          fn,
        );
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      try {
        // An earlier request stores the entry.
        await expect(request(() => getData({ id: 1 }))).resolves.toBe("1:1");
        await Promise.all(pending);

        let release!: () => void;
        adapter.gate = new Promise<void>((resolve) => (release = resolve));
        let lookedUp!: () => void;
        const leaderLookedUp = new Promise<void>((resolve) => (lookedUp = resolve));
        adapter.onGet = lookedUp;
        let revalidated!: () => void;
        const joinerRevalidated = new Promise<void>((resolve) => (revalidated = resolve));
        const joiner = request(async () => {
          revalidateTag(tag);
          revalidated();
          await leaderLookedUp;
          return callTwice(getData);
        });
        await joinerRevalidated;
        // The leader's lookup starts after the joiner's revalidation.
        const leader = request(() => getData({ id: 1 }));
        await leaderLookedUp;
        adapter.onGet = undefined;
        // Let the joiner reach the pending lookup before it settles.
        await sleep(10);
        release();

        await expect(leader).resolves.toBe("1:1");
        // The first call is served the hit, as in Next.js. The second drops it
        // and reads the handler again; the hit path then treats the entry as
        // stale for this request and runs the body.
        await expect(joiner).resolves.toEqual(["1:1", "1:2"]);
        await Promise.all(pending);
        expect(counter.executions).toBe(2);
        expect(adapter.gets).toBe(3);
      } finally {
        now.mockRestore();
      }
    });

    it("keeps it when the fill started after the joiner revalidated its tag", async () => {
      const { adapter, getData, request, leaderStarted, release, pending, runs } = setup(
        "test:remote-dedup-joined-after-revalidation",
      );
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      try {
        let revalidated!: () => void;
        const joinerRevalidated = new Promise<void>((resolve) => (revalidated = resolve));
        const joiner = request(async () => {
          revalidateTag(tag);
          revalidated();
          await leaderStarted;
          return callTwice(getData);
        });
        await joinerRevalidated;
        const leader = request(() => getData({ id: 1 }));
        await leaderStarted;
        await sleep(10);
        release();

        await expect(leader).resolves.toBe("1:1");
        await expect(joiner).resolves.toEqual(["1:1", "1:1"]);
        await Promise.all(pending);
        expect(runs()).toBe(1);
        expect(adapter.gets).toBe(1);
      } finally {
        now.mockRestore();
      }
    });
  });

  it('"use cache: remote" bypasses the reused entry on an on-demand revalidation', async () => {
    const adapter = new CountingAdapter();
    setCacheHandler(adapter);
    const { counter, getData } = registerCounted("test:remote-dedup-on-demand", "remote");

    const [first, second] = await runWithRequestContext(
      createRequestContext({ isOnDemandRevalidate: true }),
      () => callTwice(getData),
    );

    expect(first).toBe("1:1");
    expect(second).toBe("1:2");
    expect(counter.executions).toBe(2);
    expect(adapter.gets).toBe(0);
  });

  it('"use cache: remote" keeps a root params scope\'s entry to that scope', async () => {
    // One request can run generateStaticParams under each parent's root
    // params: an entry read with one must not answer a call with another.
    const adapter = new CountingAdapter();
    setCacheHandler(adapter);
    let executions = 0;
    const getData = registerCachedFunction(
      async (params: { id: number }) => {
        executions++;
        return `${params.id}:${String(await getRootParam("lang"))}`;
      },
      "test:remote-dedup-root-params",
      "remote",
    );
    const inLang = (lang: string) => runWithRootParamsScope({ lang }, () => getData({ id: 1 }));

    const results = await runWithRequestContext(createRequestContext(), async () => [
      await inLang("en"),
      await inLang("fr"),
      await inLang("en"),
    ]);

    expect(results).toEqual(["1:en", "1:fr", "1:en"]);
    expect(executions).toBe(2);
    // The third call reuses the first's entry without a read.
    expect(adapter.gets).toBe(2);
  });

  it("keeps no entries for vinext's own memory handler", async () => {
    // Like Next.js's built-in handlers: plain "use cache", and "use cache:
    // remote" without an adapter, read a map in memory, so their entries aren't
    // kept for the request.
    for (const name of ["vinext.cacheHandler", "vinext.explicitCacheHandler"]) {
      delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for(name)];
    }
    configureMemoryCacheHandler({ cacheMaxMemorySize: 50 * 1024 * 1024 });
    delete (globalThis as Record<PropertyKey, unknown>)[
      Symbol.for("vinext.useCacheDefaultHandler")
    ];
    const memory = getDataCacheHandler();
    let gets = 0;
    const get = memory.get.bind(memory);
    memory.get = (...args) => {
      gets++;
      return get(...args);
    };

    try {
      const remote = registerCounted("test:memory-remote-no-retain", "remote");
      const plain = registerCounted("test:memory-default-no-retain", "");
      const context = createRequestContext();
      await runWithRequestContext(context, async () => {
        await callTwice(remote.getData);
        await callTwice(plain.getData);
      });

      expect(remote.counter.executions).toBe(1);
      expect(plain.counter.executions).toBe(1);
      expect(context.completedCacheInvocations.size).toBe(0);
      // Both kinds share vinext's memory handler and read it on every call.
      expect(gets).toBe(4);
    } finally {
      memory.get = get;
    }
  });

  it("keeps no entries when another module copy's lazy adapter falls back to memory", async () => {
    // Duplicated stage modules each have their own LazyDataCacheHandler class but
    // share the handler slot on globalThis. A proxy registered by another copy
    // that finds no adapter resolves to vinext's memory handler, which is
    // built-in, so nothing is kept for the request.
    for (const name of [
      "vinext.cacheHandler",
      "vinext.configuredCacheHandler",
      "vinext.explicitCacheHandler",
      "vinext.lazyCacheHandler",
      "vinext.useCacheDefaultHandler",
    ]) {
      delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for(name)];
    }
    vi.resetModules();
    const foreign = await import("../packages/vinext/src/shims/cache-handler.js");
    foreign.registerLazyDataCacheHandler(async () => {});
    const proxy = getDataCacheHandler();
    expect(proxy).toBe(foreign.getDataCacheHandler());

    const remote = registerCounted("test:foreign-lazy-fallback-no-retain", "remote");
    const context = createRequestContext();
    await runWithRequestContext(context, () => callTwice(remote.getData));

    expect(remote.counter.executions).toBe(1);
    expect(context.completedCacheInvocations.size).toBe(0);
  });

  it("keeps a route handler's generateStaticParams entries apart from its request", async () => {
    // Next.js runs a route's generateStaticParams in a work store of its own, so
    // the request doesn't reuse an entry the generator read.
    const adapter = new CountingAdapter();
    setCacheHandler(adapter);
    const { counter, getData } = registerCounted("test:static-params-scope", "remote");

    const context = createRequestContext();
    const [fromGenerator, fromRequest] = await runWithRequestContext(context, async () => {
      const a = await runStaticParamsGeneration({}, "/api/[id]", ["api", "[id]"], () =>
        getData({ id: 1 }),
      );
      const b = await getData({ id: 1 });
      return [a, b];
    });

    expect(fromGenerator).toBe("1:1");
    // The generator's write reached the adapter, so the request reads it there.
    expect(fromRequest).toBe("1:1");
    expect(counter.executions).toBe(1);
    expect(adapter.gets).toBe(2);
    expect(context.completedCacheInvocations.size).toBe(1);
  });

  it("keeps a page's dynamicParams check entries apart from its render", async () => {
    // Next.js runs the page's generateStaticParams in a work store of its own,
    // so the render doesn't reuse an entry the generator read.
    const adapter = new CountingAdapter();
    setCacheHandler(adapter);
    const { counter, getData } = registerCounted("test:static-params-check-scope", "remote");

    const context = createRequestContext();
    const [fromGenerator, fromRender] = await runWithRequestContext(context, async () => {
      const a = await runStaticParamsCheckDetached(() => getData({ id: 1 }));
      const b = await getData({ id: 1 });
      return [a, b];
    });

    expect(fromGenerator).toBe("1:1");
    expect(fromRender).toBe("1:1");
    expect(counter.executions).toBe(1);
    expect(adapter.gets).toBe(2);
    expect(context.completedCacheInvocations.size).toBe(1);
  });

  it("keeps the entry of a configured adapter that failed to load for the request", async () => {
    // Like Next.js, a configured handler's invocation stays completed for the
    // request even when its write fails, so the body runs once.
    for (const name of [
      "vinext.cacheHandler",
      "vinext.configuredCacheHandler",
      "vinext.explicitCacheHandler",
      "vinext.lazyCacheHandler",
    ]) {
      delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for(name)];
    }
    registerLazyDataCacheHandler(async () => {
      throw new Error("adapter failed to load");
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const remote = registerCounted("test:rejected-lazy-adapter", "remote");
      const context = createRequestContext();
      const [first, second] = await runWithRequestContext(context, () => callTwice(remote.getData));

      expect(first).toBe("1:1");
      expect(second).toBe("1:1");
      expect(remote.counter.executions).toBe(1);
      expect(context.completedCacheInvocations.size).toBe(1);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("keeps the entry of a configured adapter that hasn't loaded yet", async () => {
    // A lazy proxy stands for a configured adapter, which Next.js records as not
    // built in when it registers it. With one of the request's soft tags already
    // revalidated, the call skips the read and keeps its fill before the write
    // starts loading the adapter, so the next call must reuse that entry.
    for (const name of [
      "vinext.cacheHandler",
      "vinext.configuredCacheHandler",
      "vinext.explicitCacheHandler",
      "vinext.lazyCacheHandler",
    ]) {
      delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for(name)];
    }
    const adapter = new CountingAdapter();
    let release!: () => void;
    const loaded = new Promise<void>((resolve) => {
      release = resolve;
    });
    registerLazyDataCacheHandler(async () => {
      await loaded;
      setCacheHandler(adapter);
    });

    const waitUntil: Promise<unknown>[] = [];
    try {
      const remote = registerCounted("test:unloaded-lazy-adapter", "remote");
      const context = createRequestContext({
        currentFetchSoftTags: ["dedup-soft-tag"],
        executionContext: { waitUntil: (promise) => void waitUntil.push(promise) },
      });
      // As in an App Router render, a call returns once its write has started.
      const [first, second] = await runWithRequestContext(context, () =>
        runInWorkStoreScope(async () => {
          void revalidateTag("dedup-soft-tag");
          return callTwice(remote.getData);
        }),
      );

      expect(first).toBe("1:1");
      expect(second).toBe("1:1");
      expect(remote.counter.executions).toBe(1);
      expect(context.completedCacheInvocations.size).toBe(1);
      expect(adapter.gets).toBe(0);
    } finally {
      release();
      await Promise.all(waitUntil);
    }
  });

  it("drops the entry of a lazy adapter once it resolves to vinext's fallback memory handler", async () => {
    // A configured adapter that registers nothing (its factory failed, and the
    // generated registration caught it) leaves vinext's fallback memory handler,
    // which is built in: an entry kept while the proxy was loading is dropped.
    for (const name of [
      "vinext.cacheHandler",
      "vinext.configuredCacheHandler",
      "vinext.explicitCacheHandler",
      "vinext.lazyCacheHandler",
    ]) {
      delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for(name)];
    }
    let release!: () => void;
    const loaded = new Promise<void>((resolve) => {
      release = resolve;
    });
    registerLazyDataCacheHandler(async () => {
      await loaded;
    });

    const waitUntil: Promise<unknown>[] = [];
    const remote = registerCounted("test:lazy-adapter-falls-back", "remote");
    const context = createRequestContext({
      currentFetchSoftTags: ["fallback-soft-tag"],
      executionContext: { waitUntil: (promise) => void waitUntil.push(promise) },
    });
    try {
      await runWithRequestContext(context, () =>
        runInWorkStoreScope(async () => {
          void revalidateTag("fallback-soft-tag");
          await remote.getData({ id: 1 });
          // Kept as the configured adapter's while the proxy loads.
          expect(context.completedCacheInvocations.size).toBe(1);
          release();
          await Promise.all(waitUntil);
          await remote.getData({ id: 1 });
        }),
      );

      expect(context.completedCacheInvocations.size).toBe(0);
    } finally {
      release();
      await Promise.all(waitUntil);
    }
  });

  it("keeps the entries of a no-op adapter an app sets, not of prerendering's", async () => {
    // Next.js counts only the handlers it creates as built in, so an app's
    // no-op adapter keeps its completed invocations for the request, while
    // vinext's own prerendering no-op handler keeps none.
    setCacheHandler(new NoOpCacheHandler());
    const configured = registerCounted("test:app-no-op-adapter", "remote");
    const configuredContext = createRequestContext();
    await runWithRequestContext(configuredContext, () => callTwice(configured.getData));
    expect(configured.counter.executions).toBe(1);
    expect(configuredContext.completedCacheInvocations.size).toBe(1);

    setCacheHandler(createFrameworkNoOpCacheHandler());
    const framework = registerCounted("test:prerender-no-op-handler", "remote");
    const frameworkContext = createRequestContext();
    await runWithRequestContext(frameworkContext, () => callTwice(framework.getData));
    expect(framework.counter.executions).toBe(2);
    expect(frameworkContext.completedCacheInvocations.size).toBe(0);
  });

  it("keeps a layout probe's entries apart from the render", async () => {
    // Next.js has no layout probe, so the render reads its handler itself.
    const adapter = new CountingAdapter();
    setCacheHandler(adapter);
    const { counter, getData } = registerCounted("test:layout-probe-scope", "remote");

    const context = createRequestContext();
    const [fromProbe, fromRender] = await runWithRequestContext(context, async () => {
      const a = await runWithDetachedDynamicUsage(() => getData({ id: 1 }));
      const b = await getData({ id: 1 });
      return [a, b];
    });

    expect(fromProbe).toBe("1:1");
    expect(fromRender).toBe("1:1");
    expect(counter.executions).toBe(1);
    expect(adapter.gets).toBe(2);
    expect(context.completedCacheInvocations.size).toBe(1);
  });
});
