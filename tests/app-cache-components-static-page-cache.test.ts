/**
 * With `cacheComponents: true`, a static App Router page that reads no dynamic
 * API and claims no cacheLife is stored like Next.js's prerender, which keeps
 * INFINITE_CACHE and stores it as `revalidate: false`. A second request is a
 * cache HIT, even when its middleware made uncached fetches. A page that
 * reads a request API or makes an uncached fetch itself is still never stored.
 */
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-cache-components-static");

describe("cacheComponents static page without cacheLife", () => {
  let root: string;
  let server: import("node:http").Server | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    root = await createIsolatedFixture(FIXTURE_DIR, "vinext-cc-static-");
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root })],
      logLevel: "silent",
    });
    await builder.buildApp();
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      outDir: path.join(root, "dist"),
      noCompression: true,
    }));
    const addr = server.address();
    baseUrl = `http://localhost:${typeof addr === "object" && addr ? addr.port : 0}`;
  }, 120_000);

  afterAll(() => {
    server?.close();
    if (root) removeIsolatedFixtureSync(root);
  });

  async function twice(pathname: string, init?: RequestInit) {
    const first = await fetch(`${baseUrl}${pathname}`, init);
    await first.text();
    // Give a background cache write a moment to land.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const second = await fetch(`${baseUrl}${pathname}`, init);
    const body = await second.text();
    return { first, second, body };
  }

  it("stores a page whose 'use cache' function sets a cacheLife", async () => {
    const { second, body } = await twice("/cached");
    expect(body).toContain("cached value");
    expect(second.headers.get("x-vinext-cache")).toBe("HIT");
  });

  it("stores a static page with no cacheLife until it is revalidated", async () => {
    const { first, second, body } = await twice("/terms");
    expect(body).toContain("Terms of service");
    expect(first.headers.get("x-vinext-cache")).toBe("MISS");
    expect(second.headers.get("x-vinext-cache")).toBe("HIT");
    expect(second.headers.get("cache-control")).toBe("s-maxage=31536000, stale-while-revalidate");
    expect(body).toContain('"initialCacheKind":"static"');
  });

  it("stores a static page behind a middleware that makes uncached fetches", async () => {
    const { first, second, body } = await twice("/middleware-fetch");
    expect(body).toContain("Behind middleware");
    expect(first.headers.get("x-vinext-cache")).toBe("MISS");
    expect(second.headers.get("x-vinext-cache")).toBe("HIT");
    expect(second.headers.get("cache-control")).toBe("s-maxage=31536000, stale-while-revalidate");
  });

  it("stores a static page that calls fetch() without waiting on it", async () => {
    // Next.js returns a hanging promise for a fetch with no cache config in a
    // prerender; one the page never waits on, even with a detached catch
    // handler, leaves the page static.
    const { first, second, body } = await twice("/unawaited-fetch");
    expect(body).toContain("Unawaited fetch");
    expect(first.headers.get("x-vinext-cache")).toBe("MISS");
    expect(second.headers.get("x-vinext-cache")).toBe("HIT");
    expect(second.headers.get("cache-control")).toBe("s-maxage=31536000, stale-while-revalidate");
  });

  it("never stores a page whose detached finally handler changed its output", async () => {
    // Next.js's prerender never runs the handler, so it would store "before".
    // The handler ran here, so storing this render would cache output Next.js
    // never produces.
    const { second, body } = await twice("/detached-finally");
    expect(body).toContain("after");
    expect(second.headers.get("x-vinext-cache")).not.toBe("HIT");
    expect(second.headers.get("cache-control") ?? "").not.toContain("s-maxage");
    expect(body).toContain('"initialCacheKind":"dynamic"');
  });

  it("never stores a page whose 'use cache' entry has stale < 30s", async () => {
    // Next.js leaves an entry with `stale < MIN_PREFETCHABLE_STALE` (30s) out
    // of every prerender, static and runtime alike, as a dynamic hole
    // (use-cache-wrapper.ts, `case 'prerender': case 'prerender-runtime'`), so
    // the page is not fully static. It must not be stored on the cold render
    // (MISS) or on a later render that reads the warm entry (HIT).
    for (let i = 0; i < 3; i++) {
      const response = await fetch(`${baseUrl}/short-stale-cache`);
      const body = await response.text();
      expect(body).toContain("short-stale value");
      expect(response.headers.get("x-vinext-cache")).not.toBe("HIT");
      expect(response.headers.get("cache-control") ?? "").not.toContain("s-maxage");
      expect(body).toContain('"initialCacheKind":"dynamic"');
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  });

  it("classes a page dynamic when its short-stale 'use cache' entry resolves after the shell", async () => {
    // The cold call resolves only after the shell, with its Suspense fallback,
    // has streamed, so the entry makes the render dynamic late. The done
    // script must still say so, as on the warm render, which resolves at once.
    for (let i = 0; i < 2; i++) {
      const response = await fetch(`${baseUrl}/short-stale-cache-slow`);
      const body = await response.text();
      expect(body).toContain("short-stale slow value");
      expect(response.headers.get("x-vinext-cache")).not.toBe("HIT");
      expect(response.headers.get("cache-control") ?? "").not.toContain("s-maxage");
      expect(body).toContain('"initialCacheKind":"dynamic"');
    }
  });

  it("never stores a page that catches a short-stale 'use cache' rejection", async () => {
    // Next.js keeps a rejected function's errored stream as an entry with the
    // life it resolved, and leaves it out of prerenders like any other entry
    // with stale < 30s. Catching the rejection must not make the page static.
    for (let i = 0; i < 2; i++) {
      const response = await fetch(`${baseUrl}/short-stale-cache-error`);
      const body = await response.text();
      expect(body).toContain("short-stale error fallback");
      expect(response.headers.get("x-vinext-cache")).not.toBe("HIT");
      expect(response.headers.get("cache-control") ?? "").not.toContain("s-maxage");
      expect(body).toContain('"initialCacheKind":"dynamic"');
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  });

  it("stores a page whose 'use cache' entry has stale of exactly 30s", async () => {
    // The threshold is exclusive: `stale >= MIN_PREFETCHABLE_STALE` stays
    // prefetchable, like Next.js's `use-cache` fixture, which raised its
    // `frequent` profile's stale to 30 to stay in the static shell.
    const { second, body } = await twice("/prefetchable-stale-cache");
    expect(body).toContain("prefetchable-stale value");
    expect(second.headers.get("x-vinext-cache")).toBe("HIT");
    expect(second.headers.get("cache-control")).toBe("s-maxage=100, stale-while-revalidate=900");
  });

  it("never stores a page that reads cookies()", async () => {
    const { second, body } = await twice("/dynamic", { headers: { cookie: "theme=dark" } });
    expect(body).toContain("dark");
    expect(second.headers.get("x-vinext-cache")).not.toBe("HIT");
    expect(second.headers.get("cache-control") ?? "").not.toContain("s-maxage");
  });

  it("never stores a page that makes an uncached fetch", async () => {
    const { second, body } = await twice("/uncached-fetch");
    expect(body).toContain("uncached-value");
    expect(second.headers.get("x-vinext-cache")).not.toBe("HIT");
    expect(second.headers.get("cache-control") ?? "").not.toContain("s-maxage");
    expect(body).toContain('"initialCacheKind":"dynamic"');
  });

  it("never stores a page whose fetch has a revalidate value Next.js rejects", async () => {
    const { second, body } = await twice("/invalid-revalidate-fetch");
    expect(body).toContain("invalid-revalidate-value");
    expect(second.headers.get("x-vinext-cache")).not.toBe("HIT");
    expect(second.headers.get("cache-control") ?? "").not.toContain("s-maxage");
    expect(body).toContain('"initialCacheKind":"dynamic"');
  });

  it("never stores a page whose force-cache fetch has a revalidate value Next.js rejects", async () => {
    const { second, body } = await twice("/invalid-revalidate-force-cache");
    expect(body).toContain("invalid-revalidate-force-cache-value");
    expect(second.headers.get("x-vinext-cache")).not.toBe("HIT");
    expect(second.headers.get("cache-control") ?? "").not.toContain("s-maxage");
    expect(body).toContain('"initialCacheKind":"dynamic"');
  });

  it("never stores a page awaiting a fetch promise an earlier request memoized", async () => {
    // The first request creates the promise; the later ones await the same
    // one and must record it in their own request.
    for (let i = 0; i < 3; i++) {
      const response = await fetch(`${baseUrl}/shared-fetch`);
      const body = await response.text();
      expect(body).toContain("shared-value");
      expect(response.headers.get("x-vinext-cache")).not.toBe("HIT");
      expect(response.headers.get("cache-control") ?? "").not.toContain("s-maxage");
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  });

  it("never stores a page whose fetch has only tags", async () => {
    const { second, body } = await twice("/tagged-fetch");
    expect(body).toContain("tagged-value");
    expect(second.headers.get("x-vinext-cache")).not.toBe("HIT");
    expect(second.headers.get("cache-control") ?? "").not.toContain("s-maxage");
    // The client must not reuse the hydration-seeded response as static.
    expect(body).toContain('"initialCacheKind":"dynamic"');
  });
});
