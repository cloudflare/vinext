/**
 * Request-scoped `"use cache"` invocations and tag revalidation timestamps.
 *
 * - #2820 / #2924 / #1453 / #3321: like Next.js's `pendingCacheInvocations` and
 *   `completedCacheInvocations` (use-cache-wrapper.ts), concurrent calls with
 *   the same key join one invocation, and a finished one is reused for the rest
 *   of the request where a second lookup costs real work.
 * - #2819: like Next.js's `isRevalidatedAfter`, a tag this request revalidated
 *   discards only the entries produced before the revalidation.
 *
 * The pending/completed suite is adapted from cloudflare/vinext#2936 by
 * @NriotHrreion.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  configureMemoryCacheHandler,
  getDataCacheHandler,
  MemoryCacheHandler,
  setDataCacheHandler,
  type CacheHandlerValue,
  type IncrementalCacheValue,
} from "../packages/vinext/src/shims/cache-handler.js";
import {
  registerCachedFunction,
  type RegisterCachedFunctionOptions,
} from "../packages/vinext/src/shims/cache-runtime.js";
import { cacheTag, revalidateTag } from "../packages/vinext/src/shims/cache.js";
import {
  _isRevalidatedAfter,
  _markPendingRevalidatedTag,
  _nextCacheEntryTimestamp,
  _setResumeDataCacheCollector,
  _setResumeDataCacheSeed,
} from "../packages/vinext/src/shims/cache-request-state.js";
import { createResumeDataCache } from "../packages/vinext/src/shims/resume-data-cache.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";

type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T): void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Counts reads and writes; a subclass is treated as possibly remote. */
class CountingCacheHandler extends MemoryCacheHandler {
  getCalls = 0;
  setCalls = 0;
  readonly writes: Array<{ key: string; tags: readonly string[] }> = [];

  override async get(
    key: string,
    ctx?: Record<string, unknown>,
  ): Promise<CacheHandlerValue | null> {
    this.getCalls++;
    return super.get(key, ctx);
  }

  override async set(
    key: string,
    data: IncrementalCacheValue | null,
    ctx?: Record<string, unknown>,
  ): Promise<void> {
    this.setCalls++;
    const tags = data && data.kind === "FETCH" ? (data.tags ?? []) : [];
    this.writes.push({ key, tags });
    return super.set(key, data, ctx);
  }
}

function registerPrivate<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => Promise<TResult>,
  id: string,
  options?: RegisterCachedFunctionOptions,
): (...args: TArgs) => Promise<TResult> {
  return registerCachedFunction(fn, id, "private", options);
}

/** A clock that moves forward on every read, so entries and revalidations order. */
function useAdvancingClock(): void {
  let now = 1_700_000_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => (now += 10));
}

describe("use cache request-scoped invocations", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setDataCacheHandler(new MemoryCacheHandler());
  });

  describe("pending invocations", () => {
    it("deduplicates concurrent private-cache calls by their serialized key", async () => {
      // Ported from Next.js: test/e2e/app-dir/use-cache/app/(dynamic)/private-dedup/page.tsx
      // and test/e2e/app-dir/use-cache-private ("dedupes private caches within
      // a route handler request").
      const started = createDeferred<void>();
      const release = createDeferred<void>();
      let executions = 0;
      const cached = registerPrivate(async ({ id }: { id: number }) => {
        executions++;
        started.resolve();
        await release.promise;
        return `${id}:${executions}`;
      }, "test:private-pending-dedupe");

      await runWithRequestContext(createRequestContext(), async () => {
        const first = cached({ id: 1 });
        await started.promise;
        const second = cached({ id: 1 });

        await nextTask();
        release.resolve();

        const [firstResult, secondResult] = await Promise.all([first, second]);
        expect(secondResult).toBe(firstResult);
        // A later call in the same request reuses it too, never the other
        // value of a racing second execution (#1453).
        await expect(cached({ id: 1 })).resolves.toBe(firstResult);
      });

      expect(executions).toBe(1);
    });

    it("deduplicates the handler lookup and fill for concurrent public-cache calls", async () => {
      const handler = new CountingCacheHandler();
      setDataCacheHandler(handler);
      const started = createDeferred<void>();
      const release = createDeferred<void>();
      let executions = 0;
      const cached = registerCachedFunction(async ({ id }: { id: number }) => {
        executions++;
        started.resolve();
        await release.promise;
        return `${id}:${executions}`;
      }, "test:public-pending-dedupe");

      await runWithRequestContext(createRequestContext(), async () => {
        const first = cached({ id: 1 });
        await started.promise;
        const second = cached({ id: 1 });

        await nextTask();
        release.resolve();

        const [firstResult, secondResult] = await Promise.all([first, second]);
        expect(secondResult).toBe(firstResult);
      });

      expect(executions).toBe(1);
      expect(handler.getCalls).toBe(1);
      expect(handler.setCalls).toBe(1);
    });

    it("drops a rejected private pending invocation so the next call can retry", async () => {
      const started = createDeferred<void>();
      const release = createDeferred<void>();
      const failure = new Error("private cache fill failed");
      let shouldFail = true;
      let executions = 0;
      const cached = registerPrivate(async ({ id }: { id: number }) => {
        executions++;
        started.resolve();
        await release.promise;
        if (shouldFail) throw failure;
        return `${id}:${executions}`;
      }, "test:private-pending-retry");

      await runWithRequestContext(createRequestContext(), async () => {
        const first = cached({ id: 1 });
        await started.promise;
        const second = cached({ id: 1 });

        await nextTask();
        release.resolve();

        const failed = await Promise.allSettled([first, second]);
        expect(failed).toEqual([
          { status: "rejected", reason: failure },
          { status: "rejected", reason: failure },
        ]);
        expect(executions).toBe(1);

        shouldFail = false;
        await expect(cached({ id: 1 })).resolves.toBe("1:2");
        expect(executions).toBe(2);
      });
    });

    it("joins private calls started in the same turn, then serves a later call the completed entry (#2924)", async () => {
      // Ported from Next.js: test/e2e/app-dir/use-cache-private/app/route-handler/route.ts,
      // which starts both calls in one `Promise.all` with fresh argument
      // objects, so neither has registered its entry when the other starts.
      let executions = 0;
      const cached = registerPrivate(async ({ id }: { id: string }) => {
        executions++;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return `${id}:${Math.random()}`;
      }, "test:private-same-turn");

      await runWithRequestContext(createRequestContext(), async () => {
        const [a, b] = await Promise.all([cached({ id: "dedupe" }), cached({ id: "dedupe" })]);
        expect(b).toBe(a);
        await new Promise((resolve) => setTimeout(resolve, 10));
        await expect(cached({ id: "dedupe" })).resolves.toBe(a);
      });

      expect(executions).toBe(1);
    });

    it("does not share private pending invocations across request contexts", async () => {
      let executions = 0;
      const cached = registerPrivate(async ({ id }: { id: number }) => {
        executions++;
        await nextTask();
        return `${id}:${executions}`;
      }, "test:private-pending-request-isolation");

      await Promise.all([
        runWithRequestContext(createRequestContext(), () => cached({ id: 1 })),
        runWithRequestContext(createRequestContext(), () => cached({ id: 1 })),
      ]);

      expect(executions).toBe(2);
    });

    it("propagates a joined inner cache's metadata to each outer cache scope (#3321)", async () => {
      // Ported from Next.js: test/e2e/app-dir/use-cache-custom-handler
      // ("should dedupe nested caches across different outer cache scopes"):
      // three writes, and both outer entries carry the inner cache's tag.
      const handler = new CountingCacheHandler();
      setDataCacheHandler(handler);
      const started = createDeferred<void>();
      const release = createDeferred<void>();
      let innerExecutions = 0;
      const inner = registerCachedFunction(async () => {
        cacheTag("inner-tag");
        innerExecutions++;
        started.resolve();
        await release.promise;
        return `inner:${innerExecutions}`;
      }, "test:nested-dedupe-inner");
      const outerA = registerCachedFunction(
        async () => `a(${await inner()})`,
        "test:nested-dedupe-outer-a",
      );
      const outerB = registerCachedFunction(
        async () => `b(${await inner()})`,
        "test:nested-dedupe-outer-b",
      );

      await runWithRequestContext(createRequestContext(), async () => {
        const a = outerA();
        await started.promise;
        const b = outerB();
        await nextTask();
        release.resolve();
        await expect(Promise.all([a, b])).resolves.toEqual(["a(inner:1)", "b(inner:1)"]);
      });

      expect(innerExecutions).toBe(1);
      expect(handler.setCalls).toBe(3);
      const outerWrites = handler.writes.filter(({ key }) => key.includes("nested-dedupe-outer"));
      expect(outerWrites).toHaveLength(2);
      for (const write of outerWrites) expect(write.tags).toContain("inner-tag");
    });

    it("hands a joined inner cache's metadata to the joiner before the inner write settles (#3321)", async () => {
      // Like Next.js (vercel/next.js d0df62e): a joiner must not wait for the
      // leader's (possibly remote) handler write to inherit the inner entry.
      const innerWrite = createDeferred<void>();
      class SlowInnerWriteHandler extends CountingCacheHandler {
        override async set(
          key: string,
          data: IncrementalCacheValue | null,
          ctx?: Record<string, unknown>,
        ): Promise<void> {
          if (key.includes("slow-write-inner")) await innerWrite.promise;
          return super.set(key, data, ctx);
        }
      }
      const handler = new SlowInnerWriteHandler();
      setDataCacheHandler(handler);
      const started = createDeferred<void>();
      const release = createDeferred<void>();
      let innerExecutions = 0;
      const inner = registerCachedFunction(async () => {
        cacheTag("slow-inner-tag");
        innerExecutions++;
        started.resolve();
        await release.promise;
        return `inner:${innerExecutions}`;
      }, "test:slow-write-inner");
      const outerA = registerCachedFunction(
        async () => `a(${await inner()})`,
        "test:slow-write-outer-a",
      );
      const outerB = registerCachedFunction(
        async () => `b(${await inner()})`,
        "test:slow-write-outer-b",
      );

      await runWithRequestContext(createRequestContext(), async () => {
        const a = outerA();
        await started.promise;
        const b = outerB();
        await nextTask();
        release.resolve();

        // The inner write is still pending, yet the joining outer finishes,
        // tagged with the inner cache's tag.
        await expect(b).resolves.toBe("b(inner:1)");
        const outerBWrite = handler.writes.find(({ key }) => key.includes("slow-write-outer-b"));
        expect(outerBWrite?.tags).toContain("slow-inner-tag");
        expect(handler.writes.some(({ key }) => key.includes("slow-write-inner"))).toBe(false);

        innerWrite.resolve();
        await expect(a).resolves.toBe("a(inner:1)");
      });

      expect(innerExecutions).toBe(1);
    });
  });

  describe("completed invocations", () => {
    it("reuses a completed private-cache invocation for sequential calls", async () => {
      // Ported from Next.js: test/e2e/app-dir/use-cache/app/(dynamic)/private-dedup-sequential/page.tsx
      let executions = 0;
      const cached = registerPrivate(
        async ({ id }: { id: number }) => `${id}:${++executions}`,
        "test:private-completed-dedupe",
      );

      await runWithRequestContext(createRequestContext(), async () => {
        const first = await cached({ id: 1 });
        await nextTask();
        const second = await cached({ id: 1 });

        expect(second).toBe(first);
      });

      expect(executions).toBe(1);
    });

    it("reuses a completed remote-cache invocation without a second handler lookup", async () => {
      // Ported from Next.js: test/e2e/app-dir/use-cache-custom-handler ("dedup-sequential").
      const handler = new CountingCacheHandler();
      setDataCacheHandler(handler);
      let executions = 0;
      const cached = registerCachedFunction(
        async ({ id }: { id: number }) => `${id}:${++executions}`,
        "test:remote-completed-dedupe",
        "remote",
      );

      await runWithRequestContext(createRequestContext(), async () => {
        const first = await cached({ id: 1 });
        await nextTask();
        const second = await cached({ id: 1 });

        expect(second).toBe(first);
      });

      expect(executions).toBe(1);
      expect(handler.getCalls).toBe(1);
      expect(handler.setCalls).toBe(1);
    });

    it("uses the built-in memory handler instead of retaining a completed invocation", async () => {
      configureMemoryCacheHandler();
      const handler = getDataCacheHandler();
      const getSpy = vi.spyOn(handler, "get");
      let executions = 0;
      const cached = registerCachedFunction(
        async ({ id }: { id: number }) => `${id}:${++executions}`,
        "test:built-in-completed-skip",
      );

      await runWithRequestContext(createRequestContext(), async () => {
        const first = await cached({ id: 1 });
        await nextTask();
        const second = await cached({ id: 1 });

        expect(second).toBe(first);
      });

      expect(executions).toBe(1);
      expect(getSpy).toHaveBeenCalledTimes(2);
    });

    it("does not reuse a completed remote-cache invocation after tag invalidation", async () => {
      const handler = new CountingCacheHandler();
      setDataCacheHandler(handler);
      let executions = 0;
      const cached = registerCachedFunction(
        async ({ id }: { id: number }) => {
          cacheTag("completed-invocation-tag");
          return `${id}:${++executions}`;
        },
        "test:remote-completed-invalidation",
        "remote",
      );

      await runWithRequestContext(createRequestContext(), async () => {
        await expect(cached({ id: 1 })).resolves.toBe("1:1");

        revalidateTag("completed-invocation-tag");
        await nextTask();

        await expect(cached({ id: 1 })).resolves.toBe("1:2");
      });

      expect(executions).toBe(2);
    });

    it("does not reuse a completed invocation during an on-demand revalidation", async () => {
      const handler = new CountingCacheHandler();
      setDataCacheHandler(handler);
      let executions = 0;
      const cached = registerCachedFunction(
        async () => `${++executions}`,
        "test:remote-completed-on-demand",
        "remote",
      );

      await runWithRequestContext(
        createRequestContext({ isOnDemandRevalidate: true }),
        async () => {
          await expect(cached()).resolves.toBe("1");
          await expect(cached()).resolves.toBe("2");
        },
      );
    });

    it("does not reuse completed private-cache invocations across requests", async () => {
      let executions = 0;
      const cached = registerPrivate(
        async ({ id }: { id: number }) => `${id}:${++executions}`,
        "test:private-completed-request-isolation",
      );

      const first = await runWithRequestContext(createRequestContext(), () => cached({ id: 1 }));
      const second = await runWithRequestContext(createRequestContext(), () => cached({ id: 1 }));

      expect(first).toBe("1:1");
      expect(second).toBe("1:2");
      expect(executions).toBe(2);
    });
  });
});

describe("use cache tag revalidation timestamps (#2819)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setDataCacheHandler(new MemoryCacheHandler());
  });

  it("keeps entries produced after a revalidation in the same request", async () => {
    // Ported from Next.js: test/e2e/app-dir/use-cache/app/(dynamic)/action-dedupe
    // (two reads, a revalidation, two more reads: each pair is equal, the
    // pairs differ).
    useAdvancingClock();
    setDataCacheHandler(new MemoryCacheHandler());
    let executions = 0;
    const cached = registerCachedFunction(async () => {
      cacheTag("action-dedupe");
      return `value:${++executions}`;
    }, "test:revalidated-after-dedupe");

    await runWithRequestContext(createRequestContext(), async () => {
      const before = [await cached(), await cached()];
      revalidateTag("action-dedupe");
      const after = [await cached(), await cached()];

      expect(before[1]).toBe(before[0]);
      expect(after[1]).toBe(after[0]);
      expect(after[0]).not.toBe(before[0]);
    });

    expect(executions).toBe(2);
  });

  it("keeps a private entry produced after a revalidation in the same request", async () => {
    useAdvancingClock();
    let executions = 0;
    const cached = registerPrivate(async () => {
      cacheTag("private-revalidated");
      return `value:${++executions}`;
    }, "test:private-revalidated-after");

    await runWithRequestContext(createRequestContext(), async () => {
      const first = await cached();
      revalidateTag("private-revalidated");
      const second = await cached();
      const third = await cached();

      expect(second).not.toBe(first);
      expect(third).toBe(second);
    });

    expect(executions).toBe(2);
  });

  it("orders entries and revalidations by time, a tie counting as stale", async () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    await runWithRequestContext(createRequestContext(), async () => {
      expect(_isRevalidatedAfter(["t"], now - 1)).toBe(false);
      _markPendingRevalidatedTag("t");
      // Produced before, or in the same millisecond as, the revalidation.
      expect(_isRevalidatedAfter(["t"], now - 1)).toBe(true);
      expect(_isRevalidatedAfter(["t"], now)).toBe(true);
      // No timestamp predates every revalidation.
      expect(_isRevalidatedAfter(["t"], undefined)).toBe(true);
      expect(_isRevalidatedAfter(["other"], now - 1)).toBe(false);

      // A generation that starts after the revalidation, still in its
      // millisecond, is dated past it.
      const timestamp = _nextCacheEntryTimestamp();
      expect(timestamp).toBe(now + 1);
      expect(_isRevalidatedAfter(["t"], timestamp)).toBe(false);

      // Revalidating again moves the time forward.
      now += 100;
      _markPendingRevalidatedTag("t");
      expect(_isRevalidatedAfter(["t"], timestamp)).toBe(true);
    });
  });

  it("bypasses a resume data cache entry only when the revalidation came after it", async () => {
    useAdvancingClock();
    setDataCacheHandler(new MemoryCacheHandler());
    let executions = 0;
    const cached = registerCachedFunction(async () => {
      cacheTag("rdc-timestamp");
      return `value:${++executions}`;
    }, "test:rdc-revalidated-after");

    const warmup = createResumeDataCache();
    await runWithRequestContext(createRequestContext(), () => {
      _setResumeDataCacheCollector(warmup);
      return cached();
    });
    expect(warmup.cache.size).toBe(1);
    const [[key, entry]] = [...warmup.cache.entries()];
    expect(entry.timestamp).toEqual(expect.any(Number));

    const read = (seed: ReturnType<typeof createResumeDataCache>) =>
      runWithRequestContext(createRequestContext(), () => {
        // Nothing in the handler: only the seed can serve the first value.
        setDataCacheHandler(new MemoryCacheHandler());
        _setResumeDataCacheSeed(seed);
        _markPendingRevalidatedTag("rdc-timestamp");
        return cached();
      });

    // The shell was built before this request's revalidation.
    await expect(read(warmup)).resolves.toBe("value:2");

    // An entry dated after the revalidation is still replayed.
    const future = createResumeDataCache();
    future.cache.set(key, { ...entry, timestamp: Date.now() + 60_000 });
    await expect(read(future)).resolves.toBe("value:1");
    expect(executions).toBe(2);
  });
});

describe("use cache resume data cache across passes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setDataCacheHandler(new MemoryCacheHandler());
  });

  // #4161, ported from the intent of vercel/next.js "preserve served stale
  // values through final runtime prerender": a render that served a stale
  // value collects that value, and the final pass that resumes from what the
  // first pass collected (app-page-dispatch.ts seeds it) embeds the same
  // value even after the background regeneration stored a newer one.
  it("keeps a served stale value for the final pass after the regeneration lands", async () => {
    let stale = false;
    class StaleHandler extends MemoryCacheHandler {
      override async get(key: string, ctx?: Record<string, unknown>) {
        const entry = await super.get(key, ctx);
        return entry && stale ? { ...entry, cacheState: "stale" as const } : entry;
      }
    }
    const handler = new StaleHandler();
    setDataCacheHandler(handler);
    let executions = 0;
    let regenerated!: () => void;
    const regeneration = new Promise<void>((resolve) => (regenerated = resolve));
    const cached = registerCachedFunction(async () => {
      executions++;
      if (executions > 1) setTimeout(regenerated, 0);
      return `value:${executions}`;
    }, "test:rdc-stale-final-pass");

    await runWithRequestContext(createRequestContext(), () => cached());
    stale = true;

    const collected = createResumeDataCache();
    await runWithRequestContext(
      createRequestContext({ unstableCacheRevalidation: "background" }),
      async () => {
        _setResumeDataCacheCollector(collected);
        await expect(cached()).resolves.toBe("value:1");
        await regeneration;
        await new Promise((resolve) => setTimeout(resolve, 10));

        // The final pass reads what the first pass collected.
        _setResumeDataCacheCollector(null);
        _setResumeDataCacheSeed(collected);
        await expect(cached()).resolves.toBe("value:1");
      },
    );
    expect(executions).toBe(2);
    // A later request reads the regenerated value from the handler.
    stale = false;
    await expect(runWithRequestContext(createRequestContext(), () => cached())).resolves.toBe(
      "value:2",
    );
  });

  // #4518: like vercel/next.js#101077 (after 16.4.6), an on-demand
  // revalidation's final pass reuses the entries its first pass collected
  // instead of bypassing them with the handler.
  it("reads the resume data cache before an on-demand revalidation bypasses the handler", async () => {
    setDataCacheHandler(new MemoryCacheHandler());
    let executions = 0;
    const cached = registerCachedFunction(
      async () => `value:${++executions}`,
      "test:rdc-on-demand-revalidate",
    );

    const collected = createResumeDataCache();
    await runWithRequestContext(createRequestContext({ isOnDemandRevalidate: true }), async () => {
      _setResumeDataCacheCollector(collected);
      await expect(cached()).resolves.toBe("value:1");
      _setResumeDataCacheCollector(null);
      _setResumeDataCacheSeed(collected);
      await expect(cached()).resolves.toBe("value:1");
    });
    expect(executions).toBe(1);

    // Without one it still regenerates.
    await expect(
      runWithRequestContext(createRequestContext({ isOnDemandRevalidate: true }), () => cached()),
    ).resolves.toBe("value:2");
  });
});

describe("revalidation inside a cached function (#3134)", () => {
  afterEach(() => {
    setDataCacheHandler(new MemoryCacheHandler());
  });

  it("rejects revalidateTag inside a use cache function with Next.js's message", async () => {
    setDataCacheHandler(new MemoryCacheHandler());
    const cached = registerCachedFunction(async () => {
      revalidateTag("inside-cache");
      return "never";
    }, "test:revalidate-inside-cache");

    await expect(runWithRequestContext(createRequestContext(), () => cached())).rejects.toThrow(
      '`revalidateTag("inside-cache")` can\'t be called inside a cached function. Call it from a Server Action or Route Handler instead.\nLearn more: https://nextjs.org/docs/messages/revalidate-in-use-cache',
    );
  });
});
