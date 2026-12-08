/**
 * The dev server's `"use cache"` runtime (cloudflare/vinext#1936, #1937, #2110).
 *
 * Like Next.js under `next dev`, the dev server reads and writes `"use cache"`
 * entries instead of skipping the cache:
 *
 * - An HMR edit registers the function again, and the entry key carries that
 *   registration, like Next.js's `hmrRefreshHash`, so the edited body misses.
 * - Under `cacheMaxMemorySize: 0` the built-in dev handler serves the previous
 *   value and regenerates it in the background.
 * - `"use cache: private"` entries survive across requests in the dev-only
 *   private handler, keyed by the request's cookies and headers.
 *
 * The handlers themselves are covered in dev-cache-handlers.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  MemoryCacheHandler,
  setDataCacheHandler,
} from "../packages/vinext/src/shims/cache-handler.js";
import { registerCachedFunction } from "../packages/vinext/src/shims/cache-runtime.js";
import { cacheTag, revalidateTag } from "../packages/vinext/src/shims/cache.js";
import { headersContextFromRequest } from "../packages/vinext/src/shims/headers.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";

const DEV_HANDLER_KEYS = [
  "vinext.devSizeZeroCacheHandler",
  "vinext.devPrivateCacheHandler",
  "vinext.devTieredCacheHandlers",
  "vinext.devFrontCacheHandlers",
];

function resetDevHandlers(): void {
  const g = globalThis as unknown as Record<PropertyKey, unknown>;
  for (const key of DEV_HANDLER_KEYS) delete g[Symbol.for(key)];
}

/** A dynamic dev request, which serves a stale entry and regenerates it after. */
function devRequest<T>(fn: () => Promise<T>, cookie?: string): Promise<T> {
  const request = new Request("https://example.com/page", {
    headers: cookie ? { cookie } : {},
  });
  return runWithRequestContext(
    createRequestContext({
      headersContext: headersContextFromRequest(request),
      unstableCacheRevalidation: "background",
    }),
    fn,
  );
}

function settleBackgroundWork(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

describe('"use cache" in the dev server', () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "development");
    resetDevHandlers();
    setDataCacheHandler(new MemoryCacheHandler());
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetDevHandlers();
    setDataCacheHandler(new MemoryCacheHandler());
  });

  it("reuses an entry across requests instead of skipping the cache (#1936)", async () => {
    let executions = 0;
    const cached = registerCachedFunction(async () => `value:${++executions}`, "test:dev-reuse");

    await expect(devRequest(() => cached())).resolves.toBe("value:1");
    await expect(devRequest(() => cached())).resolves.toBe("value:1");
    expect(executions).toBe(1);
  });

  it("misses after an HMR edit registers the same function id again", async () => {
    // Ported from the intent of Next.js's `hmrRefreshHash` in the "use cache"
    // key (use-cache-wrapper.ts): the module path and export name survive the
    // edit, so without the registration the old body's value would be served.
    const before = registerCachedFunction(async () => "before edit", "test:dev-hmr");
    await expect(devRequest(() => before())).resolves.toBe("before edit");

    const after = registerCachedFunction(async () => "after edit", "test:dev-hmr");
    await expect(devRequest(() => after())).resolves.toBe("after edit");
    // The registration that is still live keeps its own entry.
    await expect(devRequest(() => before())).resolves.toBe("before edit");
  });

  it("serves then regenerates the previous value under cacheMaxMemorySize: 0", async () => {
    setDataCacheHandler(new MemoryCacheHandler({ cacheMaxMemorySize: 0 }));
    let executions = 0;
    const cached = registerCachedFunction(
      async () => `value:${++executions}`,
      "test:dev-size-zero",
    );

    await expect(devRequest(() => cached())).resolves.toBe("value:1");
    // Every read is stale: the request serves the stored value and the
    // regeneration runs behind it.
    await expect(devRequest(() => cached())).resolves.toBe("value:1");
    await settleBackgroundWork();
    expect(executions).toBe(2);
    await expect(devRequest(() => cached())).resolves.toBe("value:2");
  });

  it("lets revalidateTag reach the built-in dev handler", async () => {
    setDataCacheHandler(new MemoryCacheHandler({ cacheMaxMemorySize: 0 }));
    let executions = 0;
    const cached = registerCachedFunction(async () => {
      cacheTag("dev-tagged");
      return `value:${++executions}`;
    }, "test:dev-revalidate-tag");

    await expect(devRequest(() => cached())).resolves.toBe("value:1");
    revalidateTag("dev-tagged");
    await settleBackgroundWork();
    // The invalidated entry is gone, so the request generates in the foreground.
    await expect(devRequest(() => cached())).resolves.toBe("value:2");
  });

  describe('"use cache: private" (#1937)', () => {
    it("serves a private entry to a later request with the same cookies", async () => {
      let executions = 0;
      const cached = registerCachedFunction(
        async () => `private:${++executions}`,
        "test:dev-private-same-cookies",
        "private",
      );

      await expect(devRequest(() => cached(), "session=a")).resolves.toBe("private:1");
      // Its forced dynamic life serves the previous value and regenerates it.
      await expect(devRequest(() => cached(), "session=a")).resolves.toBe("private:1");
      await settleBackgroundWork();
      expect(executions).toBe(2);
      await expect(devRequest(() => cached(), "session=a")).resolves.toBe("private:2");
    });

    it("does not serve a private entry to a request with other cookies", async () => {
      let executions = 0;
      const cached = registerCachedFunction(
        async () => `private:${++executions}`,
        "test:dev-private-other-cookies",
        "private",
      );

      await expect(devRequest(() => cached(), "session=a")).resolves.toBe("private:1");
      await expect(devRequest(() => cached(), "session=b")).resolves.toBe("private:2");
      expect(executions).toBe(2);
    });

    it("keeps private entries per request outside the dev server", async () => {
      vi.stubEnv("NODE_ENV", "production");
      let executions = 0;
      const cached = registerCachedFunction(
        async () => `private:${++executions}`,
        "test:prod-private",
        "private",
      );

      await expect(devRequest(() => cached(), "session=a")).resolves.toBe("private:1");
      await expect(devRequest(() => cached(), "session=a")).resolves.toBe("private:2");
    });
  });
});
