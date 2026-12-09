import { describe, expect, it, vi } from "vite-plus/test";
import { memoizeModuleLoader } from "../packages/vinext/src/utils/memoize-module-loader.js";

describe("memoizeModuleLoader", () => {
  it("shares one in-flight load across concurrent callers", async () => {
    let resolveLoad!: (value: { value: number }) => void;
    const load = vi.fn(
      () =>
        new Promise<{ value: number }>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const memoized = memoizeModuleLoader(load);

    const first = memoized();
    const second = memoized();
    expect(second).toBe(first);
    expect(load).toHaveBeenCalledTimes(1);

    resolveLoad({ value: 42 });
    await expect(first).resolves.toEqual({ value: 42 });
    await expect(memoized()).resolves.toEqual({ value: 42 });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("retries after a rejected load", async () => {
    const load = vi
      .fn<() => Promise<{ value: number }>>()
      .mockRejectedValueOnce(new Error("temporary module load failure"))
      .mockResolvedValueOnce({ value: 42 });
    const memoized = memoizeModuleLoader(load);

    await expect(memoized()).rejects.toThrow("temporary module load failure");
    await expect(memoized()).resolves.toEqual({ value: 42 });
    expect(load).toHaveBeenCalledTimes(2);
  });

  // On Workers the memoized import outlives the request that started it. If
  // that request is canceled, workerd drops the import's continuations and
  // every later request awaiting it hangs, so the load must go through the
  // server's isolate-sharing helper, which keeps the starting request alive.
  it("shares the load through the server's isolate helper once", async () => {
    const key = Symbol.for("vinext.shareIsolatePromise");
    type ShareLoad = <T>(promise: Promise<T>) => Promise<T>;
    const globals = globalThis as { [key]?: ShareLoad };
    const previous = globals[key];
    const share = vi.fn((promise: Promise<unknown>) => promise);
    globals[key] = share as ShareLoad;
    try {
      const memoized = memoizeModuleLoader(async () => ({ value: 42 }));
      const first = memoized();
      expect(memoized()).toBe(first);
      await expect(first).resolves.toEqual({ value: 42 });
      expect(share).toHaveBeenCalledTimes(1);
    } finally {
      if (previous) globals[key] = previous;
      else delete globals[key];
    }
  });
});
