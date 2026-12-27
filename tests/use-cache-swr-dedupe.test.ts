import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { MemoryCacheHandler } from "../packages/vinext/src/shims/cache.js";

// Ported from Next.js: test/e2e/app-dir/use-cache-swr/use-cache-swr.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache-swr/use-cache-swr.test.ts
// ("deduplicates background revalidations ...", "should not start another regeneration for a
// read during a background cache write").
//
// Next.js tracks background revalidations per resolved "use cache" key
// (`backgroundRevalidations` in packages/next/src/server/use-cache/use-cache-wrapper.ts): a
// request that reads a stale entry while a regeneration of it is in flight, from before its
// generation starts until its cache write settles, serves the stale value and starts none.

type Deferred = { promise: Promise<void>; resolve: () => void };

function deferred(): Deferred {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const PLAIN_USE_CACHE_STORE = Symbol.for("vinext.useCacheDefaultHandler");

describe("use cache background revalidation dedupe", () => {
  const realNow = Date.now();
  let now: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    now = vi.spyOn(Date, "now").mockReturnValue(realNow);
  });

  afterEach(async () => {
    now.mockRestore();
    delete (globalThis as Record<PropertyKey, unknown>)[PLAIN_USE_CACHE_STORE];
    const { setCacheHandler, MemoryCacheHandler } =
      await import("../packages/vinext/src/shims/cache.js");
    setCacheHandler(new MemoryCacheHandler());
  });

  async function setup() {
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");
    const cache = await import("../packages/vinext/src/shims/cache.js");
    const { createRequestContext, runWithRequestContext } =
      await import("../packages/vinext/src/shims/unified-request-context.js");

    // A slow cache backend: when a gate is set, a read returns the entry it found when it
    // started only once the gate opens, and a write lands only once its gate opens.
    const gates: { read?: Deferred; write?: Deferred } = {};
    const readStarted: Deferred[] = [];
    const writeStarted: Deferred[] = [];
    class SlowHandler extends cache.MemoryCacheHandler {
      override async get(...args: Parameters<MemoryCacheHandler["get"]>) {
        const entry = await super.get(...args);
        const gate = gates.read;
        readStarted.shift()?.resolve();
        if (gate) await gate.promise;
        return entry;
      }
      override async set(...args: Parameters<MemoryCacheHandler["set"]>) {
        const gate = gates.write;
        writeStarted.shift()?.resolve();
        if (gate) await gate.promise;
        return super.set(...args);
      }
    }
    const handler = new SlowHandler();
    cache.setCacheHandler(handler);

    const waitUntil: Promise<unknown>[] = [];
    const request = <T>(fn: () => Promise<T>) =>
      runWithRequestContext(
        createRequestContext({
          unstableCacheRevalidation: "background",
          executionContext: { waitUntil: (promise) => void waitUntil.push(promise) },
        }),
        fn,
      );
    const settle = async () => {
      while (waitUntil.length > 0) await Promise.all(waitUntil.splice(0));
    };
    // Only the work kept alive so far, not a lookup that starts later: a request
    // that leads a lookup keeps it alive too, for the requests that join it.
    const settleStarted = () => Promise.all(waitUntil.splice(0));
    const nextRead = () => {
      const started = deferred();
      readStarted.push(started);
      return started.promise;
    };
    const nextWrite = () => {
      const started = deferred();
      writeStarted.push(started);
      return started.promise;
    };
    return {
      cache,
      handler,
      gates,
      registerCachedFunction,
      request,
      settle,
      settleStarted,
      nextRead,
      nextWrite,
    };
  }

  // "remote": a shared handler serves the stale entry. Plain "use cache" misses past its
  // revalidate time, as Next.js's default handler does.
  async function setupRemote(id: string, beforeReturn?: (call: number) => Promise<void>) {
    const ctx = await setup();
    let calls = 0;
    const cached = ctx.registerCachedFunction(
      async () => {
        ctx.cache.cacheLife({ revalidate: 1, expire: 60 });
        const call = ++calls;
        await beforeReturn?.(call);
        return call;
      },
      id,
      "remote",
    );
    return { ...ctx, call: () => ctx.request(() => cached()), calls: () => calls };
  }

  it("concurrent stale reads start a single background regeneration", async () => {
    const { call, calls, settle } = await setupRemote(
      "test:swr-dedupe-concurrent",
      () => new Promise((resolve) => setTimeout(resolve, 20)),
    );
    await expect(call()).resolves.toBe(1);
    await settle();

    now.mockReturnValue(realNow + 1_500);
    // Three requests read the stale entry at the same time.
    await expect(Promise.all([call(), call(), call()])).resolves.toEqual([1, 1, 1]);
    await settle();
    // One initial generation plus one background regeneration.
    expect(calls()).toBe(2);
    await expect(call()).resolves.toBe(2);
  });

  it("a stale read during the regeneration's slow cache write does not regenerate again", async () => {
    const { call, calls, settle, gates, nextWrite } = await setupRemote(
      "test:swr-dedupe-slow-write",
    );
    await expect(call()).resolves.toBe(1);
    await settle();

    now.mockReturnValue(realNow + 1_500);
    gates.write = deferred();
    const writing = nextWrite();
    await expect(call()).resolves.toBe(1);
    await writing;
    // The regeneration has run; its write is still pending.
    expect(calls()).toBe(2);
    // A read while that write is in flight still sees the stale entry.
    await expect(call()).resolves.toBe(1);
    gates.write.resolve();
    await settle();
    expect(calls()).toBe(2);
    await expect(call()).resolves.toBe(2);
  });

  it("a slow read that returns an entry stale at lookup start does not regenerate again", async () => {
    const regenerating = deferred();
    const release = deferred();
    const { call, calls, settle, settleStarted, gates, nextRead } = await setupRemote(
      "test:swr-dedupe-slow-read",
      async (n) => {
        if (n !== 2) return;
        regenerating.resolve();
        await release.promise;
      },
    );
    await expect(call()).resolves.toBe(1);
    await settle();

    now.mockReturnValue(realNow + 1_500);
    await expect(call()).resolves.toBe(1);
    await regenerating.promise;

    // A read starts during the regeneration, and returns the entry it found stale only once
    // the regeneration has finished and stored its value.
    const regeneration = settleStarted();
    gates.read = deferred();
    const reading = nextRead();
    const slowRead = call();
    await reading;
    release.resolve();
    await regeneration;
    expect(calls()).toBe(2);
    gates.read.resolve();
    gates.read = undefined;
    await expect(slowRead).resolves.toBe(1);
    await settle();

    expect(calls()).toBe(2);
    await expect(call()).resolves.toBe(2);
  });

  it("concurrent reads of a tag-stale entry start a single background regeneration", async () => {
    const { cache, handler, registerCachedFunction, request, settle } = await setup();
    // Plain "use cache" in the memory handler, which serves an entry revalidateTag() marked
    // stale with a profile while it regenerates.
    (globalThis as Record<PropertyKey, unknown>)[PLAIN_USE_CACHE_STORE] = handler;
    let calls = 0;
    const cached = registerCachedFunction(async () => {
      cache.cacheTag("swr-dedupe-tag");
      const call = ++calls;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return call;
    }, "test:swr-dedupe-tag");
    const call = () => request(() => cached());

    await expect(call()).resolves.toBe(1);
    await settle();
    now.mockReturnValue(realNow + 10);
    await cache._runWithCacheState(async () => {
      cache.revalidateTag("swr-dedupe-tag", "max");
      await cache._drainPendingRevalidations();
    });
    now.mockReturnValue(realNow + 20);

    await expect(Promise.all([call(), call(), call()])).resolves.toEqual([1, 1, 1]);
    await settle();
    expect(calls).toBe(2);
    await expect(call()).resolves.toBe(2);
  });

  it("regenerates entries for distinct root params independently", async () => {
    const { cache, registerCachedFunction, request, settle } = await setup();
    const { getRootParam, runWithRootParamsScope } =
      await import("../packages/vinext/src/shims/root-params.js");
    const calls: string[] = [];
    const cached = registerCachedFunction(
      async () => {
        cache.cacheLife({ revalidate: 1, expire: 60 });
        const lang = (await getRootParam("lang")) as string;
        calls.push(lang);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return `${lang}-${calls.filter((called) => called === lang).length}`;
      },
      "test:swr-dedupe-root-params",
      "remote",
    );
    const call = (lang: string) =>
      request(() => runWithRootParamsScope({ lang }, () => cached() as Promise<string>));

    await expect(call("en")).resolves.toBe("en-1");
    await expect(call("fr")).resolves.toBe("fr-1");
    await settle();

    now.mockReturnValue(realNow + 1_500);
    await expect(Promise.all([call("en"), call("fr"), call("en"), call("fr")])).resolves.toEqual([
      "en-1",
      "fr-1",
      "en-1",
      "fr-1",
    ]);
    await settle();
    // One regeneration for each language's entry.
    expect(calls.sort()).toEqual(["en", "en", "fr", "fr"]);
    await expect(call("en")).resolves.toBe("en-2");
    await expect(call("fr")).resolves.toBe("fr-2");
  });

  it("a failed regeneration lets a later stale read regenerate again", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { call, calls, settle } = await setupRemote("test:swr-dedupe-failure", async (n) => {
        if (n === 2) throw new Error("regeneration failed");
      });
      await expect(call()).resolves.toBe(1);
      await settle();

      now.mockReturnValue(realNow + 1_500);
      await expect(call()).resolves.toBe(1);
      await settle();
      expect(calls()).toBe(2);
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining("background regeneration failed for test:swr-dedupe-failure"),
        expect.any(Error),
      );

      // The failed task is no longer registered, so the next stale read retries.
      await expect(call()).resolves.toBe(1);
      await settle();
      expect(calls()).toBe(3);
      await expect(call()).resolves.toBe(3);
    } finally {
      error.mockRestore();
    }
  });
});
