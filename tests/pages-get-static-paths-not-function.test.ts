// A dynamic Pages Router page whose getStaticPaths export is truthy but not a
// function fails `next build`: Next.js tests `!!getStaticPaths`
// (packages/next/src/build/utils.ts isPageStatic, server/render.tsx) and then
// calls it (build/static-paths/pages.ts buildPagesStaticPaths), which throws.
// Vinext's prerender must fail the route instead of building it with no paths.
// `next dev` calls the same export for a request (base-server.ts, then
// server/dev/static-paths-worker.ts), so the request fails there too.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";
import { handleAppPrerenderEndpoint } from "../packages/vinext/src/server/app-prerender-endpoints.js";
import { buildPagesFixture, startFixtureServer } from "./helpers.js";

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

const NOT_A_FUNCTION = "getStaticPaths is not a function";

describe("getStaticPaths export that isn't a function", () => {
  it("fails the request in development mode", async () => {
    const { server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { appDir: null });
    try {
      const broken = await fetch(`${baseUrl}/posts/1`);
      expect(broken.status).toBe(500);
      expect(await broken.text()).toContain(NOT_A_FUNCTION);

      // A valid dynamic page next to it still renders.
      const ok = await fetch(`${baseUrl}/ok/a`);
      expect(ok.status).toBe(200);
      expect(await ok.text()).toContain("ok <!-- -->a");

      // Next.js never calls the export for an edge page, so it renders.
      const edge = await fetch(`${baseUrl}/edge/1`);
      expect(edge.status).toBe(200);
      expect(await edge.text()).toContain("edge page");
    } finally {
      await server.close();
    }
  }, 60_000);

  it("fails the request on the production server", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const pagesBundlePath = await buildPagesFixture(FIXTURE_DIR);
    const outDir = path.dirname(path.dirname(pagesBundlePath));
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const { server, port } = await startProdServer({ host: "127.0.0.1", port: 0, outDir });
    try {
      const broken = await fetch(`http://127.0.0.1:${port}/posts/1`);
      expect(broken.status).toBe(500);
      await broken.body?.cancel();
      expect(consoleError.mock.calls.flat().map(String).join("\n")).toContain(NOT_A_FUNCTION);

      const ok = await fetch(`http://127.0.0.1:${port}/ok/a`);
      expect(ok.status).toBe(200);
      expect(await ok.text()).toContain("ok <!-- -->a");

      const edge = await fetch(`http://127.0.0.1:${port}/edge/1`);
      expect(edge.status).toBe(200);
      expect(await edge.text()).toContain("edge page");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  }, 120_000);

  it("fails the Pages Router prerender for the route (prod server)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const routes = await prerenderFixture(FIXTURE_DIR);

    // The broken page fails the build, as in `next build`.
    expect(routes.filter((r) => r.route === "/posts/:id")).toEqual([
      expect.objectContaining({
        status: "error",
        fatal: true,
        error: expect.stringContaining(NOT_A_FUNCTION),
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
        error: expect.stringContaining(NOT_A_FUNCTION),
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
