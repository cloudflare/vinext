import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { wrapClientReferenceRequire } from "../packages/vinext/src/server/app-streamed-client-references.js";
import { trackDynamicImport } from "../packages/vinext/src/shims/internal/track-dynamic-import.js";
import { runWithExecutionContext } from "../packages/vinext/src/shims/request-context.js";

// plugin-rsc's SSR entry imports its build's virtual modules.
vi.mock("@vitejs/plugin-rsc/ssr", () => ({ setOnClientReference() {} }));

const originalRequire = globalThis.__vite_rsc_client_require__;
const originalCacheComponents = process.env.__NEXT_CACHE_COMPONENTS;

afterEach(() => {
  globalThis.__vite_rsc_client_require__ = originalRequire;
  if (originalCacheComponents === undefined) delete process.env.__NEXT_CACHE_COMPONENTS;
  else process.env.__NEXT_CACHE_COMPONENTS = originalCacheComponents;
});

describe("wrapClientReferenceRequire with cacheComponents", () => {
  // A client prerender loads a reference outside every request, and the
  // wrapper memoizes it for the isolate. workerd drops a cancelled request's
  // continuations unless it registered the load with its waitUntil().
  it("keeps the request that starts a load alive until it settles", async () => {
    process.env.__NEXT_CACHE_COMPONENTS = "true";
    let release: () => void = () => {};
    const loaded = new Promise<object>((resolve) => {
      release = () => resolve({});
    });
    const load = vi.fn(() => loaded);
    globalThis.__vite_rsc_client_require__ = load;
    wrapClientReferenceRequire(new Set(), () => undefined);
    const creator = { waitUntil: vi.fn() };
    const joiner = { waitUntil: vi.fn() };

    const first = runWithExecutionContext(creator, () =>
      globalThis.__vite_rsc_client_require__!("/app/client.tsx"),
    );
    const joined = runWithExecutionContext(joiner, () =>
      globalThis.__vite_rsc_client_require__!("/app/client.tsx"),
    );
    expect(load).toHaveBeenCalledOnce();
    expect(creator.waitUntil).toHaveBeenCalledOnce();
    expect(joiner.waitUntil).not.toHaveBeenCalled();
    // React records the module's load state on the promise it is given.
    expect(joined).toBe(first);

    let kept = false;
    void creator.waitUntil.mock.calls[0]![0].then(() => {
      kept = true;
    });
    await Promise.resolve();
    expect(kept).toBe(false);
    release();
    await Promise.all([first, joined]);
    expect(kept).toBe(true);
  });

  // A reference's module evaluates outside every request scope, and an
  // `import()` it starts as it evaluates (`const slow = import("./slow")`) is
  // shared by every later prerender in the isolate, which waits for it. The
  // load can settle while that import is still pending, so the import itself
  // must keep the creating request alive.
  it("keeps the request alive for the imports a reference starts as it evaluates", async () => {
    process.env.__NEXT_CACHE_COMPONENTS = "true";
    const imports: Array<() => void> = [];
    const pendingImport = () =>
      new Promise<object>((resolve) => {
        imports.push(() => resolve({}));
      });
    globalThis.__vite_rsc_client_require__ = async () => {
      void trackDynamicImport(pendingImport());
      await Promise.resolve();
      void trackDynamicImport(pendingImport());
      return {};
    };
    wrapClientReferenceRequire(new Set(), () => undefined);
    const creator = { waitUntil: vi.fn() };

    await runWithExecutionContext(creator, () =>
      globalThis.__vite_rsc_client_require__!("/app/client.tsx"),
    );
    // The reference's load and each import it started.
    expect(creator.waitUntil).toHaveBeenCalledTimes(3);
    const kept = creator.waitUntil.mock.calls.map(() => false);
    creator.waitUntil.mock.calls.forEach(([promise], index) => {
      void promise.then(() => {
        kept[index] = true;
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Only the load has settled: both imports still hold the request.
    expect(kept.filter(Boolean)).toHaveLength(1);
    for (const release of imports) release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(kept).toEqual([true, true, true]);
  });

  // The RSC and SSR environments each load isolate-shared-promise.ts. The
  // helper `trackDynamicImport` calls is the instance the RSC entry published
  // first, while the SSR instance runs the load on behalf of its request.
  it("keeps the request alive when the SSR environment loads its own module instances", async () => {
    process.env.__NEXT_CACHE_COMPONENTS = "true";
    const rscInstance = await import("../packages/vinext/src/server/isolate-shared-promise.js");
    vi.resetModules();
    try {
      const ssrInstance = await import("../packages/vinext/src/server/isolate-shared-promise.js");
      const ssr = await import("../packages/vinext/src/server/app-streamed-client-references.js");
      expect(ssrInstance.shareIsolatePromise).not.toBe(rscInstance.shareIsolatePromise);
      expect(
        (globalThis as Record<symbol, unknown>)[Symbol.for("vinext.shareIsolatePromise")],
      ).toBe(rscInstance.shareIsolatePromise);

      let releaseImport: () => void = () => {};
      globalThis.__vite_rsc_client_require__ = async () => {
        void trackDynamicImport(
          new Promise<object>((resolve) => {
            releaseImport = () => resolve({});
          }),
        );
        return {};
      };
      ssr.wrapClientReferenceRequire(new Set(), () => undefined);
      const creator = { waitUntil: vi.fn() };

      await runWithExecutionContext(creator, () =>
        globalThis.__vite_rsc_client_require__!("/app/client.tsx"),
      );
      // The reference's load and the import it started.
      expect(creator.waitUntil).toHaveBeenCalledTimes(2);
      releaseImport();
    } finally {
      vi.resetModules();
    }
  });

  // Once the load has settled, the request that started it may have ended, so
  // an import the module starts later is no longer that request's to keep.
  it("doesn't register an import started after the load settles", async () => {
    process.env.__NEXT_CACHE_COMPONENTS = "true";
    let startLater: () => void = () => {};
    globalThis.__vite_rsc_client_require__ = async () => {
      startLater = () => void trackDynamicImport(Promise.resolve({}));
      return {};
    };
    wrapClientReferenceRequire(new Set(), () => undefined);
    const creator = { waitUntil: vi.fn() };

    await runWithExecutionContext(creator, () =>
      globalThis.__vite_rsc_client_require__!("/app/client.tsx"),
    );
    expect(creator.waitUntil).toHaveBeenCalledOnce();
    startLater();
    expect(creator.waitUntil).toHaveBeenCalledOnce();
  });
});
