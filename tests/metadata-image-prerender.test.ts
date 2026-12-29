/**
 * Generated metadata routes are prerendered by default, without "use cache".
 *
 * Next.js compiles `app/opengraph-image.tsx` and the other generated metadata
 * files into GET Route Handlers that are static unless they use a request-time
 * API or dynamic config. Its build lists `/icon`, `/opengraph-image`,
 * `/robots.txt`, `/gsp/icon/small`, ... in the prerender manifest, and its
 * `app/icon.tsx` is a plain `ImageResponse` function.
 * Ported from Next.js: test/e2e/app-dir/metadata-dynamic-routes/index.test.ts
 * ("should contain generated routes in prerender manifest")
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-dynamic-routes/index.test.ts
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";
import { createIsolatedFixture } from "./helpers.js";

const FIXTURE_SOURCE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/app-metadata-image-prerender",
);

describe("generated metadata route prerendering", () => {
  let fixtureDir: string;
  let routes: PrerenderRouteResult[];

  beforeAll(async () => {
    fixtureDir = await createIsolatedFixture(
      FIXTURE_SOURCE_DIR,
      "vinext-metadata-image-prerender-",
    );
    const builder = await createBuilder({
      root: fixtureDir,
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
      logLevel: "silent",
    });
    await builder.buildApp();

    const { runPrerender } = await import("../packages/vinext/src/build/run-prerender.js");
    const result = await runPrerender({ root: fixtureDir, concurrency: 1 });
    routes = result?.routes ?? [];
  }, 180_000);

  afterAll(async () => {
    if (fixtureDir) await fs.rm(fixtureDir, { recursive: true, force: true });
  });

  const find = (route: string, pathname = route) =>
    routes.find((r) => r.route === route && ("path" in r ? r.path : r.route) === pathname);
  const artifactPath = (name: string) =>
    path.join(fixtureDir, "dist/server/prerendered-routes", `${name}.route`);

  it('prerenders static generated metadata routes without "use cache"', async () => {
    // The page itself is prerendered, so the prerender phase ran.
    expect(find("/")).toMatchObject({ status: "rendered" });
    expect(routes.filter((r) => r.status === "error")).toEqual([]);

    const ogImage = find("/opengraph-image");
    expect(ogImage, "/opengraph-image missing from prerender results").toMatchObject({
      status: "rendered",
      router: "metadata",
      responseStatus: 200,
      headers: expect.objectContaining({ "content-type": "image/png" }),
    });
    // The response body is stored as the route's artifact: a PNG.
    const artifact = await fs.readFile(artifactPath("opengraph-image"));
    expect([...artifact.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);

    expect(find("/robots.txt")).toMatchObject({
      status: "rendered",
      router: "metadata",
      responseStatus: 200,
    });
    // One artifact per generateImageMetadata id below a static prefix.
    for (const pathname of ["/icon/small", "/icon/large"]) {
      expect(find("/icon", pathname), `${pathname} missing`).toMatchObject({
        status: "rendered",
        router: "metadata",
        responseStatus: 200,
      });
    }
    // Under a dynamic segment, one per the route's own generateStaticParams.
    expect(
      find("/blog/:slug/opengraph-image", "/blog/first/opengraph-image"),
      "/blog/first/opengraph-image missing",
    ).toMatchObject({ status: "rendered", router: "metadata", responseStatus: 200 });
  });

  it("leaves dynamic generated metadata routes to request time", async () => {
    // Dynamic config: never rendered at build time.
    expect(routes.find((r) => r.route === "/twitter-image")).toBeUndefined();
    // A request-time API: rendered, found dynamic, and not stored.
    expect(find("/request/opengraph-image")).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
    await expect(fs.access(artifactPath("request/opengraph-image"))).rejects.toThrow();
  });

  it("stores a 404 response and leaves other error statuses dynamic, as Next.js does", async () => {
    expect(find("/gone/icon")).toMatchObject({
      status: "rendered",
      router: "metadata",
      responseStatus: 404,
    });
    expect(find("/broken/icon")).toMatchObject({ status: "skipped", reason: "dynamic" });
    await expect(fs.access(artifactPath("broken/icon"))).rejects.toThrow();
  });

  it("writes no metadata route artifacts into a static export", async () => {
    const { staticExportApp } = await import("../packages/vinext/src/build/static-export.js");
    const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
    const appDir = path.join(fixtureDir, "app");
    const outDir = path.join(fixtureDir, "out");
    const result = await staticExportApp({
      rscBundlePath: path.join(fixtureDir, "dist/server/index.js"),
      routes: await appRouter(appDir),
      appDir,
      outDir,
      config: await resolveNextConfig({ output: "export" }),
    });

    expect(result.errors).toEqual([]);
    expect(result.files).toContain("index.html");
    const files = await fs.readdir(outDir, { recursive: true });
    expect(files.filter((file) => file.endsWith(".route"))).toEqual([]);
  }, 120_000);
});
