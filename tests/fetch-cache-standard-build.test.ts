/**
 * The patched fetch in a build without cacheComponents.
 *
 * Only cacheComponents renders read the uncached-fetch observations, so a
 * standard build keeps the plain fetch promise and records none of them.
 * tests/fetch-cache.test.ts installs the patch as a cacheComponents build.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fetchMock = vi.fn(async () => new Response("ok"));
// The shim captures the global fetch as `originalFetch` when it loads.
vi.stubGlobal("fetch", fetchMock);

const { withFetchCache, peekUncachedFetchObservation, peekDynamicFetchObservations } =
  await import("../packages/vinext/src/shims/fetch-cache.js");

describe("fetch cache shim without cacheComponents", () => {
  let cleanup: (() => void) | null = null;

  beforeEach(() => {
    expect(String(process.env.__NEXT_CACHE_COMPONENTS)).not.toBe("true");
    fetchMock.mockClear();
    cleanup = withFetchCache();
  });

  afterEach(() => {
    cleanup?.();
    cleanup = null;
  });

  it("returns the plain promise for a fetch with no cache config", async () => {
    const pending = fetch("https://api.example.com/standard-build");

    expect(Object.getPrototypeOf(pending)).toBe(Promise.prototype);
    expect(await (await pending).text()).toBe("ok");
    // Still a dynamic fetch observation, as before cacheComponents tracking.
    expect(peekDynamicFetchObservations()).toEqual(["https://api.example.com/standard-build"]);
    expect(peekUncachedFetchObservation()).toBe(false);
  });

  it("records no uncached fetch for a tags-only fetch or an invalid next.revalidate", async () => {
    await fetch("https://api.example.com/standard-build-tags", {
      next: { tags: ["standard-build"] },
    });
    await fetch("https://api.example.com/standard-build-invalid", {
      next: { revalidate: -1 },
    });

    expect(peekUncachedFetchObservation()).toBe(false);
  });
});
