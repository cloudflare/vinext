// A prerender waits for a `"use cache"` call the page didn't await from the
// start of its lookup, not only once its fill arms the timeout, like Next.js's
// `cacheSignal.beginRead()` before `cacheHandler.get()` and the task
// `cacheSignal.cacheReady()` waits once no read is pending
// (packages/next/src/server/use-cache/use-cache-wrapper.ts,
// packages/next/src/server/app-render/cache-signal.ts). So a fill that hangs
// past `useCacheTimeout` fails the page even when the page settled while the
// call's lookup was still running.
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const ENV_KEYS = ["VINEXT_PRERENDER", "__VINEXT_USE_CACHE_TIMEOUT"] as const;

describe("prerender cache reads", () => {
  const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};

  beforeEach(() => {
    vi.resetModules();
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    process.env.VINEXT_PRERENDER = "1";
    // Seconds; a prerender clamps it to 90% of the 60s page timeout.
    process.env.__VINEXT_USE_CACHE_TIMEOUT = "0.3";
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    vi.restoreAllMocks();
  });

  async function setUp(lookupDelayMs: number) {
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");
    const { setCacheHandler, MemoryCacheHandler } =
      await import("../packages/vinext/src/shims/cache.js");
    const { runWithPrerenderWorkUnit } =
      await import("../packages/vinext/src/server/prerender-work-unit-setup.js");
    const { createRequestContext, runWithRequestContext } =
      await import("../packages/vinext/src/shims/unified-request-context.js");

    class SlowLookupHandler extends MemoryCacheHandler {
      override async get(key: string, ctx?: Record<string, unknown>) {
        await new Promise((resolve) => setTimeout(resolve, lookupDelayMs));
        return super.get(key, ctx);
      }
    }
    setCacheHandler(new SlowLookupHandler());

    // Load the RSC codec the runtime imports on first use, as an earlier page
    // of the build has.
    const warmUp = registerCachedFunction(
      async () => "warm",
      "test:prerender-cache-read-warm-up",
      "remote",
    );
    await warmUp();

    // A fill that never settles, so it runs past the timeout.
    const hanging = registerCachedFunction(
      async () => {
        await new Promise<void>(() => {});
        return "data";
      },
      "test:prerender-cache-read-hanging",
      "remote",
    );

    const prerender = (render: () => Response) =>
      runWithRequestContext(createRequestContext(), () =>
        runWithPrerenderWorkUnit(async () => render(), {
          cacheComponents: true,
          route: "/page",
        }),
      );
    return { hanging, prerender };
  }

  it("fails the page when it settled while a detached call's lookup still ran", async () => {
    const { hanging, prerender } = await setUp(100);

    const response = await prerender(() => {
      void hanging().catch(() => {});
      return new Response("rendered");
    });

    expect(response.status).toBe(500);
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('Route "/page": A `"use cache"` function took too long'),
      }),
    );
  });

  it("fails the page when a detached call starts a task after the page settled", async () => {
    const { hanging, prerender } = await setUp(0);

    const response = await prerender(() => {
      setTimeout(() => void hanging().catch(() => {}), 0);
      return new Response("rendered");
    });

    expect(response.status).toBe(500);
  });

  it("fails the page when a detached call starts in an immediate after the page settled", async () => {
    const { hanging, prerender } = await setUp(0);
    // Run the prerender from an immediate, so the event loop's timers come
    // before its next immediates.
    await new Promise((resolve) => setImmediate(resolve));

    const response = await prerender(() => {
      // Like work React schedules with `setImmediate`, the call starts in an
      // immediate the page queues once it settled. Rendering keeps the turn
      // busy for a few milliseconds after that, so a zero-delay timer queued
      // when the page settled is due before the immediate runs.
      const queueLate = (hops: number): void => {
        if (hops > 0) {
          void Promise.resolve().then(() => queueLate(hops - 1));
          return;
        }
        const until = Date.now() + 3;
        while (Date.now() < until);
        setImmediate(() => void hanging().catch(() => {}));
      };
      queueLate(100);
      return new Response("rendered");
    });

    expect(response.status).toBe(500);
  });

  it("stops serializing a fill once it times out", async () => {
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");
    const { prerender } = await setUp(0);
    let serializedAfterTimeout = false;
    // The function returns at once, but part of its result resolves only
    // after the 300ms timeout. The Flight render reads the thenable inside it
    // only if it is still running then.
    const slowResult = registerCachedFunction(
      async () => ({
        later: new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                inner: {
                  // oxlint-disable-next-line unicorn/no-thenable
                  then(onFulfilled: (value: string) => void) {
                    serializedAfterTimeout = true;
                    onFulfilled("data");
                  },
                },
              }),
            600,
          ),
        ),
      }),
      "test:prerender-cache-read-slow-result",
      "remote",
    );

    const response = await prerender(() => {
      void slowResult().catch(() => {});
      return new Response("rendered");
    });
    expect(response.status).toBe(500);
    await new Promise((resolve) => setTimeout(resolve, 600));

    expect(serializedAfterTimeout).toBe(false);
  });

  it("fails the page when a detached call's argument never resolves", async () => {
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");
    const { prerender } = await setUp(0);
    const awaitsInput = registerCachedFunction(
      async (input: Promise<string>) => await input,
      "test:prerender-cache-read-hanging-input",
      "remote",
    );

    const response = await prerender(() => {
      // Serializing the argument never ends, so the call's key is never built.
      void awaitsInput(new Promise<string>(() => {})).catch(() => {});
      return new Response("rendered");
    });

    expect(response.status).toBe(500);
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('Route "/page": A `"use cache"` function took too long'),
      }),
    );
  });

  it("accepts a call whose argument is another call whose lookup outlasts the timeout", async () => {
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");
    // Each lookup takes 400ms, longer than the 300ms timeout, while each fill
    // is quick. Like Next.js's `cacheSignal.inputReady()`, the outer call's
    // input isn't cut off while the inner call's read is still running.
    const { prerender } = await setUp(400);
    const inner = registerCachedFunction(
      async () => "data",
      "test:prerender-cache-read-input-inner",
      "remote",
    );
    const outer = registerCachedFunction(
      async (input: Promise<string>) => `outer:${await input}`,
      "test:prerender-cache-read-input-outer",
      "remote",
    );

    let result = "";
    const response = await prerender(() => {
      void outer(inner()).then((value) => {
        result = value;
      });
      return new Response("rendered");
    });

    expect(response.status).toBe(200);
    expect(result).toBe("outer:data");
  });

  it("accepts the page once its detached call settles", async () => {
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");
    const { prerender } = await setUp(100);
    const settles = registerCachedFunction(
      async () => "data",
      "test:prerender-cache-read-settles",
      "remote",
    );

    const response = await prerender(() => {
      void settles();
      return new Response("rendered");
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("rendered");
  });
});
