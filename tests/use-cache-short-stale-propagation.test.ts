/**
 * A PPR fallback shell leaves out a "use cache" entry whose stale time is
 * below `MIN_PREFETCHABLE_STALE` (30s), suspending on it as a dynamic hole.
 * Like Next.js, which defers a prerender's entry metadata until the entry
 * passes that check (`maybePropagateCacheEntryMetadata`, then
 * `propagateCacheEntryMetadata` after the short-stale early return in
 * packages/next/src/server/use-cache/use-cache-wrapper.ts), the omitted entry's
 * life and tags must not reach the shell's request, while an enclosing cache
 * still collects them.
 */
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  MemoryCacheHandler,
  cacheLife,
  cacheTag,
  setCacheHandler as setDataCacheHandler,
} from "../packages/vinext/src/shims/cache.js";
import { registerCachedFunction } from "../packages/vinext/src/shims/cache-runtime.js";
import { _peekRequestScopedCacheLife } from "../packages/vinext/src/shims/cache-request-state.js";
import { getCollectedFetchTags } from "../packages/vinext/src/shims/fetch-cache.js";
import { workUnitAsyncStorage } from "../packages/vinext/src/shims/internal/work-unit-async-storage.js";
import {
  createPprFallbackShellState,
  runWithPprFallbackShellState,
} from "../packages/vinext/src/shims/ppr-fallback-shell.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";

// Plain "use cache" reads the handler set here, as in the other "use cache" tests.
function setCacheHandler(handler: MemoryCacheHandler): void {
  setDataCacheHandler(handler);
  (globalThis as Record<PropertyKey, unknown>)[Symbol.for("vinext.useCacheDefaultHandler")] =
    handler;
}

let handler: MemoryCacheHandler;
beforeEach(() => {
  handler = new MemoryCacheHandler();
  setCacheHandler(handler);
});

type RequestMetadata = {
  life: ReturnType<typeof _peekRequestScopedCacheLife>;
  tags: string[];
  omitted: boolean;
};

/**
 * Calls `cached` in a Cache Components prerender's fallback shell and reports
 * what reached the request once the call settled or suspended.
 */
function callInFallbackShell(cached: () => Promise<unknown>): Promise<RequestMetadata> {
  const state = createPprFallbackShellState({
    fallbackParamNames: ["slug"],
    routePattern: "/:slug",
  });
  return runWithRequestContext(createRequestContext(), () =>
    workUnitAsyncStorage.run(
      { type: "prerender", renderSignal: state.abortController.signal },
      () =>
        runWithPprFallbackShellState(state, async () => {
          let settled = false;
          const call = cached().then(
            () => (settled = true),
            () => (settled = true),
          );
          try {
            // A left-out entry suspends without settling.
            await vi.waitFor(() => expect(settled || state.hasDynamicBoundary).toBe(true));
            return {
              life: _peekRequestScopedCacheLife(),
              tags: getCollectedFetchTags(),
              omitted: !settled,
            };
          } finally {
            state.abortController.abort();
            await call;
          }
        }),
    ),
  );
}

describe("short-stale 'use cache' metadata in a PPR fallback shell", () => {
  it("keeps a left-out MISS's life and tags off the request", async () => {
    const cached = registerCachedFunction(async () => {
      cacheLife({ stale: 18, revalidate: 100, expire: 1000 });
      cacheTag("short-stale-miss");
      return "value";
    }, "test:short-stale-propagation-miss");

    await expect(callInFallbackShell(cached)).resolves.toEqual({
      life: null,
      tags: [],
      omitted: true,
    });
  });

  it("keeps a left-out HIT's life and tags off the request", async () => {
    const cached = registerCachedFunction(async () => {
      cacheLife({ stale: 18, revalidate: 100, expire: 1000 });
      cacheTag("short-stale-hit");
      return "value";
    }, "test:short-stale-propagation-hit");
    // Fill the entry outside any render, where nothing is left out.
    await expect(cached()).resolves.toBe("value");
    const set = vi.spyOn(handler, "set");

    await expect(callInFallbackShell(cached)).resolves.toEqual({
      life: null,
      tags: [],
      omitted: true,
    });
    expect(set).not.toHaveBeenCalled();
  });

  // Next.js shares a failed fill's errored entry with its metadata, so a
  // concurrent request leaves out a short-stale rejection like the leader does.
  it("leaves out a short-stale rejection for a request that joins the failed fill", async () => {
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const cached = registerCachedFunction(async () => {
      runs++;
      cacheLife({ stale: 18, revalidate: 100, expire: 1000 });
      await gate;
      throw new Error("fill failed");
    }, "test:short-stale-propagation-shared-rejection");

    const leader = callInFallbackShell(cached);
    const joiner = callInFallbackShell(cached);
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();

    const omitted = { life: null, tags: [], omitted: true };
    await expect(Promise.all([leader, joiner])).resolves.toEqual([omitted, omitted]);
    expect(runs).toBe(1);
  });

  it("still propagates a short-stale entry into an enclosing cache", async () => {
    const inner = registerCachedFunction(async () => {
      cacheLife({ stale: 18, revalidate: 100, expire: 1000 });
      cacheTag("short-stale-inner");
      return "inner";
    }, "test:short-stale-propagation-inner");
    const outer = registerCachedFunction(
      async () => `outer:${await inner()}`,
      "test:short-stale-propagation-outer",
    );
    const set = vi.spyOn(handler, "set");

    // The outer entry takes the inner's short stale, so the shell leaves it out too.
    await expect(callInFallbackShell(outer)).resolves.toEqual({
      life: null,
      tags: [],
      omitted: true,
    });
    const outerWrite = set.mock.calls.find(([, value]) =>
      String(value && "data" in value && value.data.url).includes(
        "test:short-stale-propagation-outer",
      ),
    );
    expect(outerWrite?.[2]).toMatchObject({
      tags: expect.arrayContaining(["short-stale-inner"]),
      cacheControl: { stale: 18, revalidate: 100, expire: 1000 },
    });
  });

  it("propagates a prefetchable entry's life and tags to the request", async () => {
    const cached = registerCachedFunction(async () => {
      cacheLife({ stale: 30, revalidate: 100, expire: 1000 });
      cacheTag("prefetchable");
      return "value";
    }, "test:short-stale-propagation-prefetchable");

    await expect(callInFallbackShell(cached)).resolves.toEqual({
      life: { stale: 30, revalidate: 100, expire: 1000 },
      tags: ["prefetchable"],
      omitted: false,
    });
  });
});
