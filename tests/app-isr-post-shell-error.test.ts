// An ISR page whose Server Component throws after the shell has flushed
// (behind loading.tsx, no error.tsx) must not be stored.
//
// Next.js renders a cache-populating request or a regeneration as a static
// generation (`prerenderToStream`). A captured RSC error there sets the result's
// status to 500, and the response cache never persists it as ISR output, so
// any previous entry stays:
// .nextjs-ref/packages/next/src/server/app-render/app-render.tsx (renderError from digestErrorsMap)
// .nextjs-ref/packages/next/src/build/templates/app-page-runtime.ts ('error' in cacheEntry -> 500, no-store)

import fs from "node:fs";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createRscRequestUrl } from "../packages/vinext/src/server/app-rsc-cache-busting.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-isr-post-shell-error");
const CACHE_HANDLER_KEY = Symbol.for("vinext.cacheHandler");
const RSC_REQUEST: RequestInit = { headers: { Accept: "text/x-component", RSC: "1" } };
// Cache writes land after the response body ends, within this window.
const CACHE_WRITE_WINDOW_MS = 2_000;

// The production server runs in this process, so its cache is the memory
// cache handler it registered on globalThis.
function storedKeys(pathname: string): string[] {
  const store: unknown = Reflect.get(Reflect.get(globalThis, CACHE_HANDLER_KEY) ?? {}, "store");
  if (!(store instanceof Map)) throw new Error("Expected the server's memory cache handler");
  return [...store.keys()].filter(
    (key): key is string =>
      typeof key === "string" && (key.endsWith(`:${pathname}`) || key.includes(`:${pathname}:`)),
  );
}

const FAILING_SLUG = Symbol.for("vinext.test.app-isr-post-shell-error.failingSlug");

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("App Router ISR: Server Component error after the shell flushed", () => {
  let baseUrl = "";
  let server: import("node:http").Server | undefined;

  beforeAll(async () => {
    const builder = await createBuilder({
      root: FIXTURE_DIR,
      configFile: false,
      plugins: [vinext({ appDir: FIXTURE_DIR })],
      logLevel: "silent",
    });
    await builder.buildApp();

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      outDir: path.join(FIXTURE_DIR, "dist"),
      noCompression: true,
    }));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  }, 120_000);

  afterAll(() => {
    Reflect.deleteProperty(globalThis, FAILING_SLUG);
    server?.close();
    fs.rmSync(path.join(FIXTURE_DIR, "dist"), { recursive: true, force: true });
  });

  // Control: a page that renders whole is stored and served as a HIT, which
  // shows the route is cache-eligible and storedKeys() reads the server's cache.
  it("stores a page that rendered successfully", async () => {
    const miss = await fetch(`${baseUrl}/posts/ok`);
    expect(await miss.text()).toContain('data-testid="post"');
    await wait(CACHE_WRITE_WINDOW_MS);
    expect(storedKeys("/posts/ok").length).toBeGreaterThan(0);
    const hit = await fetch(`${baseUrl}/posts/ok`);
    await hit.text();
    expect(hit.headers.get("x-vinext-cache")).toBe("HIT");
  });

  it("does not store an HTML render that failed after the shell flushed", async () => {
    const first = await fetch(`${baseUrl}/posts/broken`);
    const firstBody = await first.text();
    // The shell (loading.tsx) flushed before the page threw.
    expect(firstBody).toContain('data-testid="loading"');
    await wait(CACHE_WRITE_WINDOW_MS);

    const later = await fetch(`${baseUrl}/posts/broken`);
    await later.text();
    expect(later.headers.get("x-vinext-cache")).not.toBe("HIT");
    expect(storedKeys("/posts/broken")).toEqual([]);
  });

  it("does not store an RSC render that failed after the shell flushed", async () => {
    const rscUrl = await createRscRequestUrl("/posts/broken-rsc", new Headers(RSC_REQUEST.headers));
    const first = await fetch(new URL(rscUrl, baseUrl), RSC_REQUEST);
    expect(first.headers.get("content-type")).toContain("text/x-component");
    await first.text();
    await wait(CACHE_WRITE_WINDOW_MS);

    const later = await fetch(new URL(rscUrl, baseUrl), RSC_REQUEST);
    await later.text();
    expect(later.headers.get("x-vinext-cache")).not.toBe("HIT");
    expect(storedKeys("/posts/broken-rsc")).toEqual([]);
  });

  it("keeps the previous entry when a regeneration fails after the shell flushed", async () => {
    const miss = await fetch(`${baseUrl}/regen/flaky`);
    expect(await miss.text()).toContain('data-testid="post"');
    await wait(CACHE_WRITE_WINDOW_MS);
    expect(storedKeys("/regen/flaky").length).toBeGreaterThan(0);

    // The entry is stale (revalidate = 1), so this request is served it and
    // regenerates it in the background, which fails after the shell.
    Reflect.set(globalThis, FAILING_SLUG, "flaky");
    try {
      const stale = await fetch(`${baseUrl}/regen/flaky`);
      expect(stale.headers.get("x-vinext-cache")).toBe("STALE");
      expect(await stale.text()).toContain('data-testid="post"');
      await wait(CACHE_WRITE_WINDOW_MS);

      const later = await fetch(`${baseUrl}/regen/flaky`);
      expect(await later.text()).toContain('data-testid="post"');
    } finally {
      Reflect.deleteProperty(globalThis, FAILING_SLUG);
    }
  });
});
