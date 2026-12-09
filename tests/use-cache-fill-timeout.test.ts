/**
 * #1126: a `"use cache"` fill that never settles fails with Next.js's
 * `UseCacheTimeoutError` instead of hanging the request or the build.
 *
 * Ported from Next.js 16.4.6: `getUseCacheFillTimeoutMs` and the fill timers
 * in packages/next/src/server/use-cache/use-cache-wrapper.ts, and
 * test/e2e/app-dir/use-cache-hanging-inputs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { MemoryCacheHandler, setCacheHandler } from "../packages/vinext/src/shims/cache.js";
import { registerCachedFunction } from "../packages/vinext/src/shims/cache-runtime.js";
import { connection } from "../packages/vinext/src/shims/server.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";
import { UseCacheTimeoutError } from "../packages/vinext/src/shims/internal/use-cache-errors.js";
import { workUnitAsyncStorage } from "../packages/vinext/src/shims/internal/work-unit-async-storage.js";

const TIMEOUT_MESSAGE = 'A `"use cache"` function took too long during prerendering.';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function settle(promise: Promise<unknown>, ms: number): Promise<unknown> {
  return Promise.race([
    promise.then(
      () => "resolved",
      (error: unknown) => error,
    ),
    delay(ms).then(() => "pending"),
  ]);
}

let nextId = 0;
function hangingCache(): () => Promise<string> {
  nextId += 1;
  return registerCachedFunction(async () => {
    await new Promise(() => {});
    return "never";
  }, `use-cache-fill-timeout:hang:${nextId}`);
}

function runInPrerender<T>(fn: () => Promise<T>, route = "/slow"): Promise<T> {
  return workUnitAsyncStorage.run(
    { type: "prerender", renderSignal: new AbortController().signal, route },
    fn,
  );
}

beforeEach(() => {
  setCacheHandler(new MemoryCacheHandler());
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('"use cache" fill timeout (#1126)', () => {
  it("rejects a stalled fill in a prerender with the route in the message", async () => {
    vi.stubEnv("__VINEXT_USE_CACHE_TIMEOUT", "0.05");
    const outcome = await settle(
      runInPrerender(() => hangingCache()()),
      2000,
    );
    expect(outcome).toBeInstanceOf(UseCacheTimeoutError);
    expect((outcome as Error).message).toMatch(
      new RegExp(`^Route "/slow": ${escape(TIMEOUT_MESSAGE)}`),
    );
  });

  it("clamps a prerender fill to 90% of staticPageGenerationTimeout", async () => {
    vi.stubEnv("__VINEXT_USE_CACHE_TIMEOUT", "30");
    vi.stubEnv("__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT", "0.1");
    const outcome = await settle(
      runInPrerender(() => hangingCache()()),
      2000,
    );
    expect(outcome).toBeInstanceOf(UseCacheTimeoutError);
  });

  it("lets a fill that settles in time resolve", async () => {
    vi.stubEnv("__VINEXT_USE_CACHE_TIMEOUT", "1");
    const quick = registerCachedFunction(async () => {
      await delay(10);
      return "done";
    }, "use-cache-fill-timeout:quick");
    await expect(runInPrerender(() => quick())).resolves.toBe("done");
  });

  it("rejects a stalled fill in a dev request and records it on the request", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("__VINEXT_USE_CACHE_TIMEOUT", "0.05");
    const context = createRequestContext();
    let caught: unknown;
    const outcome = await runWithRequestContext(context, () =>
      workUnitAsyncStorage.run({ type: "request" }, () =>
        settle(
          hangingCache()().catch((error: unknown) => {
            caught = error;
          }),
          2000,
        ),
      ),
    );
    // A user try/catch can hide the rejection, but not the recorded error.
    expect(outcome).toBe("resolved");
    expect(caught).toBeInstanceOf(UseCacheTimeoutError);
    expect(context.invalidDynamicUsageError).toBeInstanceOf(UseCacheTimeoutError);
  });

  it("does not time a dev read made after the request used dynamic data", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("__VINEXT_USE_CACHE_TIMEOUT", "0.05");
    const outcome = await runWithRequestContext(createRequestContext(), () =>
      workUnitAsyncStorage.run({ type: "request" }, async () => {
        await connection();
        return settle(hangingCache()(), 300);
      }),
    );
    expect(outcome).toBe("pending");
  });

  it("does not time a production request, like Next.js", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("__VINEXT_USE_CACHE_TIMEOUT", "0.05");
    const outcome = await runWithRequestContext(createRequestContext(), () =>
      workUnitAsyncStorage.run({ type: "request" }, () => settle(hangingCache()(), 300)),
    );
    expect(outcome).toBe("pending");
  });
});

// #2996: Next.js aborts a timed fill's `timeoutAbortController` once the fill is
// done (use-cache-wrapper.ts), so the composite signal it shares with a fallback
// shell's render releases its listeners even when the shell never aborts.
describe('"use cache" fill timeout cleanup (#2996)', () => {
  it("aborts the fill's watch signal once a timed fill resolves", async () => {
    vi.stubEnv("__VINEXT_USE_CACHE_TIMEOUT", "1");
    const abort = vi.spyOn(AbortController.prototype, "abort");
    try {
      const quick = registerCachedFunction(async () => {
        await delay(5);
        return "done";
      }, "use-cache-fill-timeout:cleanup-resolve");
      await expect(runInPrerender(() => quick())).resolves.toBe("done");
      const reasons = abort.mock.calls.map(([reason]) => reason);
      expect(reasons).toContainEqual(
        expect.objectContaining({
          name: "AbortError",
          message: 'The "use cache" fill has settled.',
        }),
      );
    } finally {
      abort.mockRestore();
    }
  });

  it("aborts the fill's watch signal once a timed fill rejects on its own", async () => {
    vi.stubEnv("__VINEXT_USE_CACHE_TIMEOUT", "1");
    const abort = vi.spyOn(AbortController.prototype, "abort");
    try {
      const failing = registerCachedFunction(async () => {
        await delay(5);
        throw new Error("fill failed");
      }, "use-cache-fill-timeout:cleanup-reject");
      await expect(runInPrerender(() => failing())).rejects.toThrow("fill failed");
      const reasons = abort.mock.calls.map(([reason]) => reason);
      expect(reasons).toContainEqual(
        expect.objectContaining({
          name: "AbortError",
          message: 'The "use cache" fill has settled.',
        }),
      );
      // Not a timeout: a settled fill isn't recorded or reported as one.
      expect(reasons.some((reason) => reason instanceof UseCacheTimeoutError)).toBe(false);
    } finally {
      abort.mockRestore();
    }
  });
});

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\`]/g, "\\$&");
}
