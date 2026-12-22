// A dynamic Pages Router page whose getStaticPaths export is truthy but not a
// function fails `next build`: Next.js tests `!!getStaticPaths`
// (packages/next/src/build/utils.ts isPageStatic, server/render.tsx) and then
// calls it (build/static-paths/pages.ts buildPagesStaticPaths), which throws.
// Vinext's prerender must fail the route instead of building it with no paths.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";
import { handleAppPrerenderEndpoint } from "../packages/vinext/src/server/app-prerender-endpoints.js";
import { buildPagesFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-get-static-paths-not-function",
);

async function prerenderFixture(fixtureDir: string): Promise<PrerenderRouteResult[]> {
  const pagesBundlePath = await buildPagesFixture(fixtureDir);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-gsp-not-fn-"));
  try {
    const { prerenderPages } = await import("../packages/vinext/src/build/prerender.js");
    const { pagesRouter, apiRouter } =
      await import("../packages/vinext/src/routing/pages-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
    const pagesDir = path.join(fixtureDir, "pages");
    const result = await prerenderPages({
      mode: "default",
      pagesBundlePath,
      routes: await pagesRouter(pagesDir),
      apiRoutes: await apiRouter(pagesDir),
      pagesDir,
      outDir,
      config: await resolveNextConfig({}),
    });
    return result.routes;
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getStaticPaths export that isn't a function", () => {
  it("fails the Pages Router prerender for the route (prod server)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const routes = await prerenderFixture(FIXTURE_DIR);

    // The broken page fails the build, as in `next build`.
    expect(routes.filter((r) => r.route === "/posts/:id")).toEqual([
      expect.objectContaining({
        status: "error",
        fatal: true,
        error: expect.stringContaining("getStaticPaths is not a function"),
      }),
    ]);
    // A valid dynamic page next to it still gets its paths.
    expect(routes.filter((r) => r.route === "/ok/:slug" && r.status === "rendered")).toEqual([
      expect.objectContaining({ status: "rendered" }),
    ]);
  }, 120_000);

  it("fails the hybrid App Router pages-static-paths endpoint for the route", async () => {
    const response = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/pages-static-paths?pattern=/posts/:id"),
      {
        isPrerenderEnabled: () => true,
        loadPagesRoutes: async () => [
          {
            isDynamic: true,
            module: { getStaticPaths: {}, getStaticProps: () => ({ props: {} }) },
            pattern: "/posts/:id",
          },
        ],
        pathname: "/__vinext/prerender/pages-static-paths",
        staticParamsMap: {},
      },
    );

    // A 500 fails the route; a 204 builds it with no paths.
    expect(response?.status).toBe(500);
    expect(await response?.json()).toEqual(
      expect.objectContaining({
        error: expect.stringContaining("getStaticPaths is not a function"),
      }),
    );
  });

  it("keeps answering 204 for a hybrid page without getStaticPaths", async () => {
    const response = await handleAppPrerenderEndpoint(
      new Request("http://localhost/__vinext/prerender/pages-static-paths?pattern=/posts/:id"),
      {
        isPrerenderEnabled: () => true,
        loadPagesRoutes: async () => [
          { isDynamic: true, module: { default: () => null }, pattern: "/posts/:id" },
        ],
        pathname: "/__vinext/prerender/pages-static-paths",
        staticParamsMap: {},
      },
    );

    expect(response?.status).toBe(204);
  });
});
