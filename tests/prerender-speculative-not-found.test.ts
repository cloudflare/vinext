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
// The in-process prerender's SSR bundle loads react-dom/static on its first
// Cache Components prerender, after Vite's build has set NODE_ENV to
// production. Importing vinext's source here already loaded react and
// react-dom/server under the test environment's NODE_ENV, so load
// react-dom/static with them: a production Fizz build would run on a
// development React. A real `vite build` sets NODE_ENV before it loads the
// config, so before React.
import "react-dom/static";
import { buildAppFixture } from "./helpers.js";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";

const FIXTURE = path.resolve(import.meta.dirname, "./fixtures/app-prerender-speculative-not-found");

function findRoute(results: PrerenderRouteResult[], route: string) {
  return results.find((r) => r.route === route || ("path" in r && r.path === route));
}

// `output: "export"` runs the same exportAppPage in Next.js, which writes the
// page's document whatever its status, so a static host serves the not-found
// boundary at the page's path.
// https://github.com/vercel/next.js/blob/canary/packages/next/src/export/routes/app-page.ts
describe.each([
  { label: "default", mode: "default", nextConfig: undefined, rscFile: "cases/not-found.rsc" },
  {
    label: "cacheComponents",
    mode: "default",
    nextConfig: { cacheComponents: true },
    rscFile: "cases/not-found.rsc",
  },
  {
    label: "output: export",
    mode: "export",
    nextConfig: { output: "export" },
    rscFile: "cases/not-found.txt",
  },
] as const)(
  "prerenderApp: notFound() page without segment config ($label)",
  ({ mode, nextConfig, rscFile }) => {
    let outDir: string;
    let results: PrerenderRouteResult[];

    beforeAll(async () => {
      const rscBundlePath = await buildAppFixture(FIXTURE, nextConfig);
      outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-prerender-spec-nf-"));
      const { prerenderApp } = await import("../packages/vinext/src/build/prerender.js");
      const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
      const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
      const result = await prerenderApp({
        mode,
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
      const rsc = fs.readFileSync(path.join(outDir, rscFile), "utf8");
      expect(rsc).toContain("NEXT_HTTP_ERROR_FALLBACK;404");
    });

    it("stores a notFound() the root not-found boundary catches with status 404", () => {
      expect(findRoute(results, "/cases/root-not-found")).toMatchObject({
        status: "rendered",
        responseStatus: 404,
      });
      expect(fs.existsSync(path.join(outDir, "cases/root-not-found.html"))).toBe(true);
    });

    it("stores a redirect() with its 307 and location, except in a static export", () => {
      const route = findRoute(results, "/cases/redirect");
      if (mode === "export") {
        expect(route).toMatchObject({ status: "skipped", reason: "dynamic" });
        expect(fs.existsSync(path.join(outDir, "cases/redirect.html"))).toBe(false);
        return;
      }
      expect(route).toMatchObject({
        status: "rendered",
        responseStatus: 307,
        headers: { location: "/" },
      });
    });
  },
);
