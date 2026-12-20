import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { memoizeImport } from "../packages/vinext/src/utils/memoize-import.js";
import {
  runWithExecutionContext,
  type ExecutionContextLike,
} from "../packages/vinext/src/shims/request-context.js";
import { createWorkerRevalidationContext } from "../packages/vinext/src/server/worker-revalidation-context.js";
import { createForwardedActionContext } from "../packages/vinext/src/server/app-action-forwarding.js";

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

    // A stage host may pass no context, or one without waitUntil(). The stage
    // still installs a derived context in scope, whose fallback waitUntil()
    // keeps nothing alive, so it must not count as holding the import.
    it("does not memoize under a derived context whose host gave no waitUntil", async () => {
      onWorkerd();
      const handler = () => Promise.resolve(new Response());
      const load = counter();
      const loader = memoizeImport(load);

      for (const base of [undefined, {}]) {
        const derived = createWorkerRevalidationContext(base, handler);
        await runWithExecutionContext(derived, () => loader());
        await runWithExecutionContext(derived, () => loader(derived));
      }

      expect(load).toHaveBeenCalledTimes(4);
    });

    // A forwarded server action re-enters the handler with a copy of the
    // context, whose waitUntil() is bound: the copy must keep the fallback's
    // mark, and a platform waitUntil() must stay usable.
    it("keeps the fallback's mark on a forwarded action's context", async () => {
      onWorkerd();
      const handler = () => Promise.resolve(new Response());
      const load = counter();
      const loader = memoizeImport(load);

      const hostless = createForwardedActionContext(
        createWorkerRevalidationContext(undefined, handler),
      ) as ExecutionContextLike;
      await runWithExecutionContext(hostless, () => loader());
      await runWithExecutionContext(hostless, () => loader());
      expect(load).toHaveBeenCalledTimes(2);

      const platform = { waitUntil: vi.fn() };
      const backed = createForwardedActionContext(
        createWorkerRevalidationContext(platform, handler),
      ) as ExecutionContextLike;
      await runWithExecutionContext(backed, () => loader());
      await loader();
      expect(load).toHaveBeenCalledTimes(3);
      expect(platform.waitUntil).toHaveBeenCalledOnce();
    });

    it("memoizes under a derived context backed by the platform's waitUntil", async () => {
      onWorkerd();
      const platform = { waitUntil: vi.fn() };
      const derived = createWorkerRevalidationContext(platform, () =>
        Promise.resolve(new Response()),
      );
      const load = counter();
      const loader = memoizeImport(load);

      await runWithExecutionContext(derived, () => loader());
      await loader();

      expect(load).toHaveBeenCalledOnce();
      expect(platform.waitUntil).toHaveBeenCalledOnce();
    });
  });
});
