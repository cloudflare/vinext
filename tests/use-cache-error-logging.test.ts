/**
 * #4464: an error a `"use cache"` function throws stays local to its caller, so
 * a page that catches it still renders and is stored. Like Next.js
 * (use-cache-wrapper.ts logs every error inside a cached function in
 * production), the error is still logged where it is thrown, once.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { MemoryCacheHandler, setCacheHandler } from "../packages/vinext/src/shims/cache.js";
import { registerCachedFunction } from "../packages/vinext/src/shims/cache-runtime.js";
import { wasUseCacheErrorLogged } from "../packages/vinext/src/shims/internal/use-cache-logged-errors.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('"use cache" error logging (#4464)', () => {
  it("logs a caught error in production and lets the caller recover", async () => {
    vi.stubEnv("NODE_ENV", "production");
    setCacheHandler(new MemoryCacheHandler());
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("cached data source failed");
    let executions = 0;
    const cached = registerCachedFunction(async () => {
      executions++;
      throw failure;
    }, "test:use-cache-error-logging:caught");

    // A page that catches the error and renders a fallback.
    const render = async () => {
      try {
        return await cached();
      } catch {
        return "fallback";
      }
    };

    await expect(render()).resolves.toBe("fallback");
    expect(errorLog).toHaveBeenCalledWith('[vinext] Error in a "use cache" function:', failure);
    // Marked, so the render's error handler won't log it again if it surfaces.
    expect(wasUseCacheErrorLogged(failure)).toBe(true);

    // The failure isn't cached: the next call runs the function again.
    await expect(render()).resolves.toBe("fallback");
    expect(executions).toBe(2);
    // The same error object is logged once.
    expect(errorLog.mock.calls.filter(([, error]) => error === failure).length).toBe(1);
  });

  it("does not log control-flow signals", async () => {
    vi.stubEnv("NODE_ENV", "production");
    setCacheHandler(new MemoryCacheHandler());
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const notFound = Object.assign(new Error("NEXT_NOT_FOUND"), { digest: "NEXT_NOT_FOUND" });
    const cached = registerCachedFunction(async () => {
      throw notFound;
    }, "test:use-cache-error-logging:signal");

    await expect(cached()).rejects.toBe(notFound);
    expect(errorLog).not.toHaveBeenCalledWith(
      '[vinext] Error in a "use cache" function:',
      expect.anything(),
    );
  });

  it("leaves logging to the dev overlay in development", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("dev failure");
    const cached = registerCachedFunction(async () => {
      throw failure;
    }, "test:use-cache-error-logging:dev");

    await expect(cached()).rejects.toBe(failure);
    expect(errorLog).not.toHaveBeenCalledWith(
      '[vinext] Error in a "use cache" function:',
      expect.anything(),
    );
  });
});
