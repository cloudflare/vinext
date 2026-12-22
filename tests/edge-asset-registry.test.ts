/**
 * registerEdgeAsset: how the global fetch serves the files edge routes
 * reference with `new URL("<file>", import.meta.url)`.
 *
 * Next.js's edge sandbox serves them from its origin fetch
 * (server/web/sandbox/fetch-inline-assets.ts), under whatever patch the route
 * has; an edge API route or middleware has no data cache.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

const runtimeFetch = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  return new Response(`origin:${url}:${runtimeFetch.mock.calls.length}`);
});

// A wrapper the app installs over the runtime's fetch after fetch-cache loads,
// as instrumentation's register() can, before route modules register assets.
const appFetch = vi.fn((input: string | URL | Request, init?: RequestInit) =>
  runtimeFetch(input, init),
);

type FetchCacheModule = typeof import("../packages/vinext/src/shims/fetch-cache.js");
let registerEdgeAsset: FetchCacheModule["registerEdgeAsset"];
let ensureFetchPatch: FetchCacheModule["ensureFetchPatch"];

const toBase64 = (text: string) => Buffer.from(text).toString("base64");

describe("registerEdgeAsset", () => {
  beforeAll(async () => {
    // Before fetch-cache captures the runtime's fetch.
    vi.stubGlobal("fetch", runtimeFetch);
    ({ registerEdgeAsset, ensureFetchPatch } =
      await import("../packages/vinext/src/shims/fetch-cache.js"));
    vi.stubGlobal("fetch", appFetch);
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it("serves a registered asset from the global fetch", async () => {
    const url = registerEdgeAsset("a.0000000000000001.txt", toBase64("first"), "file-a");
    expect(url).toBe("blob:a.0000000000000001.txt");
    const res = await fetch(new URL(url));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("first");
    expect(appFetch).not.toHaveBeenCalled();
    expect(runtimeFetch).not.toHaveBeenCalled();
  });

  it("leaves other fetches to the fetch it wraps, without the data cache", async () => {
    const url = "https://example.com/data";
    const first = await fetch(url, { cache: "force-cache" });
    const second = await fetch(url, { cache: "force-cache" });
    // Each force-cache fetch reaches the app's wrapper and the runtime:
    // nothing was cached.
    expect(await first.text()).toBe(`origin:${url}:1`);
    expect(await second.text()).toBe(`origin:${url}:2`);
    expect(appFetch).toHaveBeenCalledTimes(2);
    expect(runtimeFetch).toHaveBeenCalledTimes(2);
  });

  it("drops the bytes of a name its file no longer has", async () => {
    // An edited file registers under a new content-hashed name.
    const url = registerEdgeAsset("a.0000000000000002.txt", toBase64("second"), "file-a");
    expect(await (await fetch(url)).text()).toBe("second");

    runtimeFetch.mockClear();
    await fetch("blob:a.0000000000000001.txt");
    expect(runtimeFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the bytes of a name another file still has", async () => {
    // Two files with the same basename and bytes share a name.
    registerEdgeAsset("b.0000000000000001.txt", toBase64("shared"), "file-b");
    registerEdgeAsset("b.0000000000000001.txt", toBase64("shared"), "file-c");
    registerEdgeAsset("b.0000000000000002.txt", toBase64("edited"), "file-b");

    runtimeFetch.mockClear();
    expect(await (await fetch("blob:b.0000000000000001.txt")).text()).toBe("shared");
    expect(await (await fetch("blob:b.0000000000000002.txt")).text()).toBe("edited");
    expect(runtimeFetch).not.toHaveBeenCalled();
  });

  it("keeps the bytes of a name registered without a file id", async () => {
    // A build registers its (unchanging) files with no id; a dev file that
    // had the same name and is then edited doesn't drop it.
    registerEdgeAsset("c.0000000000000001.txt", toBase64("built"));
    registerEdgeAsset("c.0000000000000001.txt", toBase64("built"), "file-d");
    registerEdgeAsset("c.0000000000000002.txt", toBase64("edited"), "file-d");

    runtimeFetch.mockClear();
    expect(await (await fetch("blob:c.0000000000000001.txt")).text()).toBe("built");
    expect(runtimeFetch).not.toHaveBeenCalled();
  });

  it("serves a registered asset to internal fetches once the full patch is installed", async () => {
    // Next.js sends `next.internal` fetches to its origin fetch, which the edge
    // sandbox answers from the asset first (server/lib/patch-fetch.ts,
    // server/web/sandbox/context.ts).
    const url = registerEdgeAsset("d.0000000000000001.txt", toBase64("internal"));
    ensureFetchPatch();

    runtimeFetch.mockClear();
    const res = await fetch(url, { next: { internal: true } } as RequestInit);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("internal");
    expect(runtimeFetch).not.toHaveBeenCalled();
  });
});
