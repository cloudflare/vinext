/**
 * An `unstable_cache()` callback that catches a rejected request API read, and
 * returns a fallback, must not publish that fallback as the shared entry.
 *
 * Adapted from cloudflare/vinext#3099 by @james-elicx ("reject unsafe unstable
 * cache fills").
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  MemoryCacheHandler,
  setCacheHandler,
  unstable_cache,
} from "../packages/vinext/src/shims/cache.js";
import { headers } from "../packages/vinext/src/shims/headers.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";

afterEach(() => {
  vi.restoreAllMocks();
  setCacheHandler(new MemoryCacheHandler());
});

describe("unstable_cache fills after invalid dynamic usage", () => {
  it("does not publish a fallback caught inside unstable_cache", async () => {
    const handler = new MemoryCacheHandler();
    const set = vi.spyOn(handler, "set");
    setCacheHandler(handler);
    let executions = 0;
    const cached = unstable_cache(async () => {
      executions++;
      try {
        await headers();
      } catch {
        return "caught-invalid-fallback";
      }
      return "unreachable";
    }, ["caught-invalid-dynamic-usage"]);

    for (let attempt = 0; attempt < 2; attempt++) {
      const context = createRequestContext({
        headersContext: { headers: new Headers(), cookies: new Map() },
      });
      await runWithRequestContext(context, async () => {
        await expect(cached()).rejects.toThrow("unstable_cache()");
        // Recorded on the request, so the render fails too.
        expect(context.invalidDynamicUsageError).toBeInstanceOf(Error);
      });
    }

    // Each request ran the callback: nothing was stored for the next one.
    expect(executions).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(set).not.toHaveBeenCalled();
  });

  it("still publishes a fill when the request's invalid usage came before it", async () => {
    const handler = new MemoryCacheHandler();
    const set = vi.spyOn(handler, "set");
    setCacheHandler(handler);
    const earlier = new Error("an earlier invalid read elsewhere in the render");
    const cached = unstable_cache(async () => "value", ["invalid-usage-before-fill"]);

    const context = createRequestContext({ invalidDynamicUsageError: earlier });
    await runWithRequestContext(context, async () => {
      await expect(cached()).resolves.toBe("value");
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(set).toHaveBeenCalledTimes(1);
  });
});
