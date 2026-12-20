import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { memoizeImport } from "../packages/vinext/src/utils/memoize-import.js";
import { runWithExecutionContext } from "../packages/vinext/src/shims/request-context.js";

function counter() {
  const load = vi.fn(async () => ({ value: load.mock.calls.length }));
  return load;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("memoizeImport", () => {
  it("imports once outside a request on runtimes other than workerd", async () => {
    const load = counter();
    const loader = memoizeImport(load);

    await loader();
    await loader();

    expect(load).toHaveBeenCalledOnce();
  });

  it("holds the first import with the given context and reuses it", async () => {
    const load = counter();
    const loader = memoizeImport(load);
    const ctx = { waitUntil: vi.fn() };

    await loader(ctx);
    await loader();

    expect(load).toHaveBeenCalledOnce();
    expect(ctx.waitUntil).toHaveBeenCalledOnce();
  });

  it("forgets a rejected import so the next call retries", async () => {
    const load = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue("ok");
    const loader = memoizeImport(load);

    await expect(loader()).rejects.toThrow("boom");
    await expect(loader()).resolves.toBe("ok");
    expect(load).toHaveBeenCalledTimes(2);
  });

  describe("on workerd", () => {
    // `WebSocketPair` is how vinext identifies workerd.
    const onWorkerd = () => vi.stubGlobal("WebSocketPair", class {});

    // A standalone Worker adapter calling a loader with no context: a shared
    // import nothing holds with waitUntil() could be left pending forever by a
    // canceled request, so each call imports afresh until one has a context.
    it("does not memoize an import no context holds", async () => {
      onWorkerd();
      const load = counter();
      const loader = memoizeImport(load);

      await loader();
      await loader(null);
      await loader({});

      expect(load).toHaveBeenCalledTimes(3);
    });

    it("memoizes once a call has a context, given or in scope", async () => {
      onWorkerd();
      const given = counter();
      const givenLoader = memoizeImport(given);
      const ctx = { waitUntil: vi.fn() };

      await givenLoader();
      await givenLoader(ctx);
      await givenLoader();

      expect(given).toHaveBeenCalledTimes(2);
      expect(ctx.waitUntil).toHaveBeenCalledOnce();

      const scoped = counter();
      const scopedLoader = memoizeImport(scoped);
      const request = { waitUntil: vi.fn(), passThroughOnException() {} };

      await runWithExecutionContext(request, () => scopedLoader());
      await scopedLoader();

      expect(scoped).toHaveBeenCalledOnce();
      expect(request.waitUntil).toHaveBeenCalledOnce();
    });
  });
});
