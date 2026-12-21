/**
 * An error thrown in after() work during the build must fail the build.
 *
 * Ported from Next.js:
 * - test/e2e/app-dir/next-after-app-static/build-time-error/build-time-error.test.ts
 *   https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/next-after-app-static/build-time-error/build-time-error.test.ts
 * - test/e2e/app-dir/next-after-app-static/generate-static-params-error/index.test.ts
 *   https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/next-after-app-static/generate-static-params-error/index.test.ts
 *
 * Next.js awaits AfterRunner.executeAfter() for prerendered pages, route
 * handlers and generateStaticParams, and a failed task rejects it
 * (packages/next/src/server/after/run-with-after.ts), failing the build with
 * `Error occurred prerendering page "<path>"` / `Failed to collect page data`.
 *
 * The Next.js test's route handlers (/route-throws-in-after/*) are left out:
 * vinext doesn't prerender App Route handlers at build at all (they are
 * skipped with reason "api"), so their after() work never runs at build. A
 * metadata route, which vinext does prerender and Next.js exports as a route
 * handler, stands in for them.
 */
import { describe, it, expect, beforeAll, afterAll } from "vite-plus/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAppFixture } from "./helpers.js";
import type { PrerenderResult } from "../packages/vinext/src/build/prerender.js";

const FIXTURE = path.resolve(import.meta.dirname, "./fixtures/app-after-build-error");

describe("after() errors at build time fail the build", () => {
  let outDir: string;
  let result: PrerenderResult;

  beforeAll(async () => {
    const rscBundlePath = await buildAppFixture(FIXTURE);
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-after-build-error-"));
    const { prerenderApp } = await import("../packages/vinext/src/build/prerender.js");
    const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
    const { scanMetadataFiles } = await import("../packages/vinext/src/server/metadata-routes.js");
    result = await prerenderApp({
      mode: "default",
      rscBundlePath,
      routes: await appRouter(path.join(FIXTURE, "app")),
      metadataRoutes: scanMetadataFiles(path.join(FIXTURE, "app")),
      outDir,
      config: await resolveNextConfig({}),
    });
  }, 180_000);

  afterAll(() => {
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  for (const route of [
    "/page-throws-in-after/callback",
    "/page-throws-in-after/promise",
    "/callback/:myParam",
    "/robots.txt",
  ]) {
    it(`fails ${route} as fatal when an after() task throws`, () => {
      const entry = result.routes.find((r) => r.route === route);
      expect(entry, JSON.stringify(result.routes, null, 2)).toMatchObject({
        status: "error",
        fatal: true,
      });
      if (entry?.status === "error") {
        expect(entry.error).toContain("My cool error thrown inside after on route");
      }
    });
  }

  it("prerenders a page whose after() work succeeds", () => {
    expect(result.routes.find((r) => r.route === "/page-after-succeeds")).toMatchObject({
      status: "rendered",
    });
  });

  it("leaves a dynamic page whose after() work throws dynamic", () => {
    expect(result.routes.find((r) => r.route === "/dynamic-page-throws-in-after")).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
  });

  it("makes the build fail", async () => {
    const { assertNoFatalPrerenderRoutes } =
      await import("../packages/vinext/src/build/run-prerender.js");
    expect(() => assertNoFatalPrerenderRoutes(result.routes)).toThrow(
      "My cool error thrown inside after on route",
    );
  });
});
