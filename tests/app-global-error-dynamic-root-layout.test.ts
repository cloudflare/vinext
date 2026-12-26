/**
 * Ported from Next.js:
 * test/e2e/app-dir/global-error/layout-error/index.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/global-error/layout-error/index.test.ts
 * test/e2e/app-dir/global-error/with-style-import/index.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/global-error/with-style-import/index.test.ts
 *
 * A root layout that always throws, made dynamic by `revalidate = 0` or
 * `dynamic = "force-dynamic"`. Next.js prerenders neither `/` nor
 * `/_not-found` (the layout's segment config makes both dynamic), so
 * `next build` passes and the page renders global-error at runtime.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";
import { PRERENDER_NOT_FOUND_PATH } from "../packages/vinext/src/server/prerender-not-found.js";
import { buildAppFixture } from "./helpers.js";

const FIXTURES = [
  ["revalidate = 0", "app-global-error-layout-error"],
  ['dynamic = "force-dynamic"', "app-global-error-with-style-import"],
] as const;

describe.each(FIXTURES)("App Router throwing root layout with %s (prerender)", (_, name) => {
  const fixtureDir = path.resolve(import.meta.dirname, "./fixtures", name);
  let outDir: string;
  let routes: PrerenderRouteResult[];
  let loggedErrors: string[];
  let exportOutDir: string;
  let exportRoutes: PrerenderRouteResult[];

  beforeAll(async () => {
    const rscBundlePath = await buildAppFixture(fixtureDir);
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), `vinext-${name}-out-`));
    const { prerenderApp } = await import("../packages/vinext/src/build/prerender.js");
    const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await prerenderApp({
        mode: "default",
        rscBundlePath,
        routes: await appRouter(path.join(fixtureDir, "app")),
        outDir,
        config: await resolveNextConfig({}),
      });
      routes = result.routes;
      loggedErrors = consoleError.mock.calls.map((args) => args.map(String).join(" "));
      exportOutDir = fs.mkdtempSync(path.join(os.tmpdir(), `vinext-${name}-export-out-`));
      const exportResult = await prerenderApp({
        mode: "export",
        rscBundlePath,
        routes: await appRouter(path.join(fixtureDir, "app")),
        outDir: exportOutDir,
        config: await resolveNextConfig({ output: "export" }),
      });
      exportRoutes = exportResult.routes;
    } finally {
      consoleError.mockRestore();
    }
  }, 180_000);

  afterAll(() => {
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
    if (exportOutDir) fs.rmSync(exportOutDir, { recursive: true, force: true });
  });

  it("leaves / to runtime", () => {
    expect(routes.find((result) => result.route === "/")).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
    expect(fs.existsSync(path.join(outDir, "index.html"))).toBe(false);
  });

  it("leaves the 404 page to runtime without failing the build", async () => {
    expect(routes.find((result) => result.route === "/404")).toBeUndefined();
    expect(fs.existsSync(path.join(outDir, "404.html"))).toBe(false);
    // The not-found page never renders, so its layout error isn't printed.
    expect(loggedErrors.join("\n")).not.toContain("/_not-found");
    expect(loggedErrors.join("\n")).not.toContain(PRERENDER_NOT_FOUND_PATH);

    const { assertNoFatalPrerenderRoutes } =
      await import("../packages/vinext/src/build/run-prerender.js");
    expect(() => assertNoFatalPrerenderRoutes(routes)).not.toThrow();
  });

  // A static export has no runtime to leave the 404 to, so it fails, as
  // next build's export of a dynamic page does.
  it("fails a static export of the 404 page", () => {
    expect(exportRoutes.find((result) => result.route === "/404")).toEqual({
      route: "/404",
      status: "error",
      error:
        "Route uses dynamic rendering (force-dynamic or revalidate=0) which is not supported with output: 'export'",
    });
    expect(fs.existsSync(path.join(exportOutDir, "404.html"))).toBe(false);
  });
});
