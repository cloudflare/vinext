/**
 * An invalid `revalidate` passed to `fetch` or `unstable_cache` fails the
 * render with Next.js's message, as patch-fetch.ts validateRevalidate does
 * (server/lib/patch-fetch.ts:95-125, called at :588 and from
 * web/spec-extension/unstable-cache.ts:88).
 *
 * Ported from Next.js: test/e2e/app-dir/app-invalid-revalidate
 * https://github.com/vercel/next.js/tree/canary/test/e2e/app-dir/app-invalid-revalidate
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fetchMock = vi.fn(async () => new Response("ok"));
vi.stubGlobal("fetch", fetchMock);

const { withFetchCache, setCurrentFetchCacheMode } =
  await import("../packages/vinext/src/shims/fetch-cache.js");
const { MemoryCacheHandler, setCacheHandler, unstable_cache } =
  await import("../packages/vinext/src/shims/cache.js");
const { runInWorkStoreScope, runWithWorkStoreRoute } =
  await import("../packages/vinext/src/shims/internal/work-store-scope.js");
const { assertValidRevalidate } =
  await import("../packages/vinext/src/shims/internal/validate-revalidate.js");
const { createRequestContext, runWithRequestContext } =
  await import("../packages/vinext/src/shims/unified-request-context.js");

function inRequest<T>(fn: () => Promise<T>): Promise<T> {
  return runWithRequestContext(createRequestContext({}), fn);
}

/** Runs `fn` as dispatch runs a matched route: in the work store, named. */
function inRoute<T>(route: string, fn: () => Promise<T>): Promise<T> {
  return inRequest(() => runInWorkStoreScope(() => runWithWorkStoreRoute(route, fn)));
}

const invalidRevalidate = { next: { revalidate: "1" as unknown as number } };

describe("assertValidRevalidate", () => {
  it.each([undefined, false, Infinity, 0, 1, 60.5])("accepts %s", (value) => {
    expect(() => assertValidRevalidate(value, "/")).not.toThrow();
  });

  it.each(["1", -1, Number.NaN, null, {}])("rejects %s", (value) => {
    expect(() => assertValidRevalidate(value, "/")).toThrow(/Invalid revalidate value/);
  });
});

describe("fetch with an invalid next.revalidate", () => {
  let cleanup: (() => void) | null = null;

  beforeEach(() => {
    fetchMock.mockClear();
    setCacheHandler(new MemoryCacheHandler());
    cleanup = withFetchCache();
  });

  afterEach(() => {
    cleanup?.();
    cleanup = null;
  });

  it("rejects with the route the work store names", async () => {
    await expect(
      inRoute("/", () => fetch("https://example.vercel.sh", invalidRevalidate)),
    ).rejects.toThrow(
      /Invalid revalidate value "1" on "\/", must be a non-negative number or false/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("names a dynamic route by its pattern, as Next.js's workStore.route does", async () => {
    await expect(
      inRoute("/blog/[slug]", () => fetch("https://example.vercel.sh", invalidRevalidate)),
    ).rejects.toThrow(/Invalid revalidate value "1" on "\/blog\/\[slug\]"/);
  });

  it("leaves a fetch outside the work store alone, as Next.js does without one", async () => {
    await inRequest(() => fetch("https://example.vercel.sh", invalidRevalidate));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("skips the value cache: no-store replaces", async () => {
    await inRoute("/", () =>
      fetch("https://example.vercel.sh", { cache: "no-store", next: { revalidate: -1 } }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("skips the value a force-no-store segment replaces", async () => {
    await inRoute("/", async () => {
      setCurrentFetchCacheMode("force-no-store");
      await fetch("https://example.vercel.sh", { next: { revalidate: -1 } });
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("unstable_cache with an invalid revalidate", () => {
  afterEach(() => {
    setCacheHandler(new MemoryCacheHandler());
  });

  it("throws naming the callback", () => {
    expect(() =>
      unstable_cache(
        async function readNow() {
          return Date.now();
        },
        [],
        { revalidate: "1" as unknown as number },
      ),
    ).toThrow(/Invalid revalidate value "1" on "unstable_cache readNow"/);
  });
});
