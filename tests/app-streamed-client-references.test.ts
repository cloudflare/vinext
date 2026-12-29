import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { wrapClientReferenceRequire } from "../packages/vinext/src/server/app-streamed-client-references.js";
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
});
