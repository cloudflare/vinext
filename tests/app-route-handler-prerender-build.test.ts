import fs from "node:fs/promises";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture } from "./helpers.js";

// Ported from Next.js 16.4.6:
// test/e2e/app-dir/cache-components/cache-components.routes.test.ts
//
// With Cache Components, `next build` prerenders every GET Route Handler and
// `next start` serves the ones that finished within one task from the cache,
// so they answer with the value they read "at buildtime". A handler that read
// request data, uncached IO, or needed a new task answers "at runtime".
//
// The fetch-cached and fetch-mixed cases are left out: they fetch a public
// random-number service, which this suite doesn't reach. `immediate` is new
// here: Next.js's scheduler keeps a handler that awaits setImmediate dynamic
// too.

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-route-handler-prerender");

type ManifestRoute = {
  path?: string;
  route: string;
  router?: string;
  status: string;
};

describe("cache-components route handlers", () => {
  let fixtureRoot: string;
  let baseUrl: string;
  let manifestRoutes: ManifestRoute[] = [];
  let close: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    fixtureRoot = await createIsolatedFixture(FIXTURE_DIR, "vinext-route-handler-prerender-");
    const builder = await createBuilder({
      root: fixtureRoot,
      configFile: false,
      plugins: [vinext({ appDir: fixtureRoot })],
      logLevel: "silent",
    });
    await builder.buildApp();

    const { runPrerender } = await import("../packages/vinext/src/build/run-prerender.js");
    const prerendered = await runPrerender({ root: fixtureRoot, concurrency: 1 });
    expect(prerendered).not.toBeNull();

    const manifest = JSON.parse(
      await fs.readFile(path.join(fixtureRoot, "dist/server/vinext-prerender.json"), "utf8"),
    ) as { routes: ManifestRoute[] };
    manifestRoutes = manifest.routes;

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const { server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir: path.join(fixtureRoot, "dist"),
      noCompression: true,
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Route handler prerender fixture did not bind to a TCP port");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
    close = () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
  }, 180_000);

  afterAll(async () => {
    await close?.();
    if (fixtureRoot) await fs.rm(fixtureRoot, { recursive: true, force: true });
  });

  async function render(pathname: string) {
    const response = await fetch(`${baseUrl}${pathname}`);
    expect(response.status).toBe(200);
    return {
      cache: response.headers.get("x-nextjs-cache"),
      json: JSON.parse(await response.text()) as Record<string, string>,
    };
  }

  function renderedRoutePaths() {
    return manifestRoutes
      .filter((route) => route.status === "rendered" && route.router === "route")
      .map((route) => route.path ?? route.route)
      .sort();
  }

  it("records the prerendered route handlers in the manifest", () => {
    expect(renderedRoutePaths()).toEqual(
      [
        "/routes/1",
        "/routes/io-cached",
        "/routes/microtask",
        "/routes/static-stream-async",
        "/routes/static-stream-sync",
        "/routes/static-string-async",
        "/routes/static-string-sync",
        "/routes/use_cache-cached",
      ].sort(),
    );
  });

  it("should not prerender GET route handlers that use dynamic APIs", async () => {
    let { json } = await render("/routes/dynamic-cookies");
    expect(json.value).toEqual("at runtime");
    expect(json.type).toEqual("cookies");

    ({ json } = await render("/routes/dynamic-headers"));
    expect(json.value).toEqual("at runtime");
    expect(json.type).toEqual("headers");

    ({ json } = await render("/routes/dynamic-stream"));
    expect(json.value).toEqual("at runtime");
    expect(json.message).toEqual("dynamic stream");

    ({ json } = await render("/routes/dynamic-url?foo=bar"));
    expect(json.value).toEqual("at runtime");
    expect(json.search).toEqual("?foo=bar");
  });

  it("should prerender GET route handlers that have entirely cached io (unstable_cache)", async () => {
    const first = await render("/routes/io-cached");
    expect(first.json.value).toEqual("at buildtime");
    expect(first.cache).toBe("HIT");
    const second = await render("/routes/io-cached");
    expect(second.json.value).toEqual("at buildtime");
    expect(second.json.message1).toEqual(first.json.message1);
    expect(second.json.message2).toEqual(first.json.message2);
  });

  it('should prerender GET route handlers that have entirely cached io ("use cache")', async () => {
    const first = await render("/routes/use_cache-cached");
    expect(first.json.value).toEqual("at buildtime");
    const second = await render("/routes/use_cache-cached");
    expect(second.json.value).toEqual("at buildtime");
    expect(second.json.message1).toEqual(first.json.message1);
    expect(second.json.message2).toEqual(first.json.message2);
  });

  it("should not prerender GET route handlers that have some uncached io (unstable_cache)", async () => {
    const first = await render("/routes/io-mixed");
    expect(first.json.value).toEqual("at runtime");
    const second = await render("/routes/io-mixed");
    expect(second.json.value).toEqual("at runtime");
    expect(second.json.message1).toEqual(first.json.message1);
    expect(second.json.message2).not.toEqual(first.json.message2);
  });

  it('should not prerender GET route handlers that have some uncached io ("use cache")', async () => {
    const { json } = await render("/routes/use_cache-mixed");
    expect(json.value).toEqual("at runtime");
  });

  it("should prerender GET route handlers that complete synchronously or in a microtask", async () => {
    let { json, cache } = await render("/routes/microtask");
    expect(json.value).toEqual("at buildtime");
    expect(json.message).toBe("microtask");
    expect(cache).toBe("HIT");

    ({ json } = await render("/routes/static-stream-sync"));
    expect(json.value).toEqual("at buildtime");
    expect(json.message).toBe("stream response");

    ({ json } = await render("/routes/static-stream-async"));
    expect(json.value).toEqual("at buildtime");
    expect(json.message).toBe("stream response");

    ({ json } = await render("/routes/static-string-sync"));
    expect(json.value).toEqual("at buildtime");
    expect(json.message).toBe("string response");

    ({ json } = await render("/routes/static-string-async"));
    expect(json.value).toEqual("at buildtime");
    expect(json.message).toBe("string response");
  });

  it("should not prerender GET route handlers that complete in a new Task", async () => {
    const { json } = await render("/routes/task");
    expect(json.value).toEqual("at runtime");
    expect(json.message).toBe("task");
  });

  it("should not prerender GET route handlers that wait for setImmediate", async () => {
    const { json } = await render("/routes/immediate");
    expect(json.value).toEqual("at runtime");
  });

  it("should prerender GET route handlers when accessing params", async () => {
    let { json } = await render("/routes/1");
    expect(json.value).toEqual("at buildtime");
    expect(json.type).toBe("dynamic params");
    expect(json.param).toBe("1");

    ({ json } = await render("/routes/2"));
    expect(json.value).toEqual("at runtime");
    expect(json.type).toBe("dynamic params");
    expect(json.param).toBe("2");
  });
});
