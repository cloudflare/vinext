/**
 * An App Router page with no segment config whose render ends in notFound(),
 * with no dynamic API use, is prerendered by `next build` and stored as that
 * path's static 404, beside the not-found boundary it rendered at build time.
 *
 * Ported from Next.js: test/e2e/app-dir/cache-components/cache-components.test.ts
 * ("should prerender static not-found pages")
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/cache-components/cache-components.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAppFixture } from "./helpers.js";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";

const FIXTURE = path.resolve(import.meta.dirname, "./fixtures/app-prerender-speculative-not-found");

function findRoute(results: PrerenderRouteResult[], route: string) {
  return results.find((r) => r.route === route || ("path" in r && r.path === route));
}

describe.each([
  { label: "default", nextConfig: undefined },
  { label: "cacheComponents", nextConfig: { cacheComponents: true } },
])("prerenderApp: notFound() page without segment config ($label)", ({ nextConfig }) => {
  let outDir: string;
  let results: PrerenderRouteResult[];

  beforeAll(async () => {
    const rscBundlePath = await buildAppFixture(FIXTURE, nextConfig);
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-prerender-spec-nf-"));
    const { prerenderApp } = await import("../packages/vinext/src/build/prerender.js");
    const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
    const result = await prerenderApp({
      mode: "default",
      rscBundlePath,
      routes: await appRouter(path.join(FIXTURE, "app")),
      outDir,
      config: await resolveNextConfig(nextConfig ?? {}),
    });
    results = result.routes;
  }, 180_000);

  afterAll(() => {
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("renders the plain home page", () => {
    expect(findRoute(results, "/")).toMatchObject({ status: "rendered" });
  });

  it("stores the segment not-found boundary rendered at build time with status 404", () => {
    expect(findRoute(results, "/cases/not-found")).toMatchObject({
      status: "rendered",
      responseStatus: 404,
    });
    const html = fs.readFileSync(path.join(outDir, "cases/not-found.html"), "utf8");
    expect(html).toContain('<div id="layout">at buildtime</div>');
    expect(html).toContain('<div id="page">at buildtime</div>');
    const rsc = fs.readFileSync(path.join(outDir, "cases/not-found.rsc"), "utf8");
    expect(rsc).toContain("NEXT_HTTP_ERROR_FALLBACK;404");
  });

  it("stores a notFound() the root not-found boundary catches with status 404", () => {
    expect(findRoute(results, "/cases/root-not-found")).toMatchObject({
      status: "rendered",
      responseStatus: 404,
    });
    expect(fs.existsSync(path.join(outDir, "cases/root-not-found.html"))).toBe(true);
  });
});
