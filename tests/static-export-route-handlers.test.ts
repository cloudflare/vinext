/**
 * A static export writes the body of each GET Route Handler that opts into
 * static generation as a file at the handler's path, as Next.js does, so a
 * static host serves it. The fixture sets `trailingSlash`, which doesn't add
 * an index file for a handler.
 *
 * Ported from Next.js: test/e2e/app-dir-export/test/utils.ts (`api/json`, `api/txt`)
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir-export/test/utils.ts
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { PrerenderResult } from "../packages/vinext/src/build/prerender.js";
import { runPrerender } from "../packages/vinext/src/build/run-prerender.js";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/static-export");

describe("static export: Route Handlers", () => {
  let root = "";
  let result: PrerenderResult | null = null;

  beforeAll(async () => {
    root = await createIsolatedFixture(
      FIXTURE_DIR,
      "vinext-static-export-route-handlers-",
      undefined,
      path.join(FIXTURE_DIR, "node_modules"),
    );
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root })],
      logLevel: "silent",
    });
    await builder.buildApp();
    result = await runPrerender({ root });
  }, 240_000);

  afterAll(async () => {
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  const read = (file: string) => fs.readFile(path.join(root, "dist/client", file), "utf8");

  it('writes a dynamic = "force-static" handler', async () => {
    expect(JSON.parse(await read("api/json"))).toEqual({ answer: 42 });
  });

  it("writes a revalidate = false handler", async () => {
    expect(await read("api/txt")).toBe("this is plain text");
  });

  it("writes each generated param of a dynamic handler", async () => {
    expect(JSON.parse(await read("api/items/first"))).toEqual({ id: "first" });
    expect(JSON.parse(await read("api/items/second"))).toEqual({ id: "second" });
  });

  it("writes no trailing-slash index file for a handler", async () => {
    await expect(fs.access(path.join(root, "dist/client/api/json/index.html"))).rejects.toThrow();
  });

  it("reports the handlers as rendered", () => {
    const rendered = result?.routes.filter(
      (route) => route.status === "rendered" && route.router === "route",
    );
    expect(rendered?.map((route) => ("path" in route && route.path) || route.route).sort()).toEqual(
      ["/api/items/first", "/api/items/second", "/api/json", "/api/txt"],
    );
  });
});
