// In an app with both routers, a path a `fallback: false` page does not list
// goes on to the next matching route of either router, as in Next.js: the
// page throws `NoFallbackError` and the router handles the request again
// without the pages it already tried. With none left, the App not-found page
// answers.
// Ported from Next.js: test/production/app-dir/route-scoped-cache/route-scoped-cache.test.ts
// https://github.com/vercel/next.js/blob/canary/test/production/app-dir/route-scoped-cache/route-scoped-cache.test.ts
// https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/router-server.ts
import type http from "node:http";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, startFixtureServer, removeIsolatedFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/hybrid-fallback-false-next-route");

function routeText(html: string): string | undefined {
  return html
    .match(/<div id="route">([\s\S]*?)<\/div>/)?.[1]
    .replaceAll("<!-- -->", "")
    .replace(/\s+/g, " ");
}

type Target = { baseUrl: string; close: () => Promise<void> };

const targets: Array<[string, () => Promise<Target>]> = [
  [
    "dev",
    async () => {
      const root = await createIsolatedFixture(FIXTURE_DIR, "vinext-hybrid-fallback-false-dev-");
      const { server, baseUrl } = await startFixtureServer(root, { appRouter: true });
      // Compile both routers' modules up front, so a test times its own requests.
      for (const pathname of ["/closed/unlisted", "/pages-closed/unlisted"]) {
        await (await fetch(`${baseUrl}${pathname}`)).text();
      }
      return {
        baseUrl,
        async close() {
          await server.close();
          await removeIsolatedFixture(root);
        },
      };
    },
  ],
  [
    "production",
    async () => {
      const root = await createIsolatedFixture(FIXTURE_DIR, "vinext-hybrid-fallback-false-prod-");
      const builder = await createBuilder({
        root,
        configFile: false,
        plugins: [vinext({ appDir: root })],
        logLevel: "silent",
      });
      await builder.buildApp();
      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      const { server } = await startProdServer({
        host: "127.0.0.1",
        port: 0,
        outDir: path.join(root, "dist"),
        noCompression: true,
      });
      const address = (server as http.Server).address();
      if (!address || typeof address === "string") throw new Error("Server did not bind");
      return {
        baseUrl: `http://127.0.0.1:${address.port}`,
        async close() {
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await removeIsolatedFixture(root);
        },
      };
    },
  ],
];

describe.each(targets)("hybrid Pages fallback: false miss (%s)", (_name, start) => {
  let target: Target;

  beforeAll(async () => {
    target = await start();
  }, 180_000);

  afterAll(async () => {
    await target?.close();
  });

  async function render(pathname: string): Promise<{ status: number; html: string }> {
    const response = await fetch(`${target.baseUrl}${pathname}`);
    return { status: response.status, html: await response.text() };
  }

  it("renders a listed path with the page that lists it", async () => {
    const { status, html } = await render("/closed/listed");
    expect(status).toBe(200);
    expect(routeText(html)).toBe("pages closed: listed");
  });

  it("renders the next matching App route for a path the page does not list", async () => {
    const { status, html } = await render("/closed/unlisted");
    expect(status).toBe(200);
    expect(routeText(html)).toBe("app closed rest: [unlisted]");
  });

  it("keeps the middleware response of the rejected request once", async () => {
    const response = await fetch(`${target.baseUrl}/closed/unlisted`);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-fixture-middleware")).toBe("1");
    expect(response.headers.getSetCookie()).toEqual(["mw=1; Path=/"]);
    expect(routeText(await response.text())).toBe("app closed rest: [unlisted]");
  });

  it("renders the next matching Pages route for a path the page does not list", async () => {
    const { status, html } = await render("/pages-closed/unlisted");
    expect(status).toBe(200);
    expect(routeText(html)).toBe("pages closed rest: [unlisted]");
  });

  it("renders the next matching Pages route for a path a closed App route does not list", async () => {
    const listed = await render("/app-closed/listed");
    expect(listed.status).toBe(200);
    expect(routeText(listed.html)).toBe("app closed slug: listed");

    const unlisted = await render("/app-closed/unlisted");
    expect(unlisted.status).toBe(200);
    expect(routeText(unlisted.html)).toBe("pages app-closed rest: [unlisted]");
  });

  it("skips a rejecting page when a closed App route rejects the path after it", async () => {
    // A `fallback: false` page rejects first, then the closed App route, and
    // the Pages catch-all after both answers.
    const pageListed = await render("/chain/a/b/c/listed");
    expect(pageListed.status).toBe(200);
    expect(routeText(pageListed.html)).toBe("pages chain id: listed");

    const appListed = await render("/chain/a/b/c/app-listed");
    expect(appListed.status).toBe(200);
    expect(routeText(appListed.html)).toBe("app chain rest: [app-listed]");

    const unlisted = await render("/chain/a/b/c/unlisted");
    expect(unlisted.status).toBe(200);
    expect(routeText(unlisted.html)).toBe("pages chain all: [b|c|unlisted]");
  });

  it("answers with the App not-found page when no other route matches", async () => {
    const { status, html } = await render("/only-closed/unlisted");
    expect(status).toBe(404);
    expect(routeText(html)).toBe("app not found");
  });

  // Next.js base-server.ts: a Pages /404 render answers a non-HTML
  // `Sec-Fetch-Dest` with the plain-text 404, after middleware, so a
  // middleware rewrite's status and content type yield to it.
  it("returns a plain-text 404 for subresource requests to the Pages /404 page", async () => {
    for (const pathname of ["/404", "/subresource-404/mw-rewrite-404.png"]) {
      const response = await fetch(`${target.baseUrl}${pathname}`, {
        headers: { "sec-fetch-dest": "image" },
      });
      expect(response.status, pathname).toBe(404);
      expect(response.headers.get("content-type"), pathname).toBe("text/plain; charset=utf-8");
      expect(response.headers.get("cache-control"), pathname).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.get("x-subresource-mw"), pathname).toBe(
        pathname === "/404" ? null : "1",
      );
      expect(await response.text(), pathname).toBe("Not Found");
    }
  });

  it("answers a data request with the next matching Pages route", async () => {
    const html = await (await fetch(`${target.baseUrl}/closed/listed`)).text();
    const buildId = /"buildId":"([^"]+)"/.exec(html)?.[1];
    const data = (pathname: string) =>
      fetch(`${target.baseUrl}/_next/data/${buildId}${pathname}.json`);

    const resumed = await data("/pages-closed/unlisted");
    expect(resumed.status).toBe(200);
    await expect(resumed.json()).resolves.toEqual({ pageProps: { rest: ["unlisted"] } });
  });

  // The Pages client holds the rejecting page for the path, so a data 404
  // makes it hard-navigate to the route of either router that answers it.
  it.each([
    ["the next matching App route", "/closed/unlisted", "1"],
    ["no other route", "/only-closed/unlisted", null],
  ])("answers a data request with a data 404 when %s answers", async (_name, pathname, mw) => {
    const html = await (await fetch(`${target.baseUrl}/closed/listed`)).text();
    const buildId = /"buildId":"([^"]+)"/.exec(html)?.[1];

    const response = await fetch(`${target.baseUrl}/_next/data/${buildId}${pathname}.json`, {
      headers: { "x-nextjs-data": "1" },
    });

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    expect(response.headers.get("x-fixture-middleware")).toBe(mw);
    await expect(response.json()).resolves.toEqual({});
  });
});

describe("hybrid Pages fallback: false miss during warm-path discovery", () => {
  let root: string;

  beforeAll(async () => {
    root = await createIsolatedFixture(FIXTURE_DIR, "vinext-hybrid-fallback-false-warm-");
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root })],
      logLevel: "silent",
    });
    await builder.buildApp();
  }, 180_000);

  afterAll(async () => {
    if (root) await removeIsolatedFixture(root);
  });

  it("assigns a warm path to the route of either router that answers it", async () => {
    // Cache warming probes each path as the route recorded for it.
    const { discoverPrerenderPathManifest } =
      await import("../packages/vinext/src/build/prerender-paths.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
    const manifest = await discoverPrerenderPathManifest({
      root,
      appDir: path.join(root, "app"),
      pagesDir: path.join(root, "pages"),
      rscBundlePath: path.join(root, "dist/server/index.js"),
      nextConfig: await resolveNextConfig({}),
      candidatePaths: ["/closed/unlisted", "/pages-closed/unlisted", "/only-closed/unlisted"],
    });

    expect(manifest?.routePatterns?.["/closed/listed"]).toMatchObject({
      kind: "pages-page",
      pattern: "/closed/:id",
    });
    expect(manifest?.routePatterns?.["/closed/unlisted"]).toMatchObject({
      kind: "app-page",
      pattern: "/closed/:rest+",
    });
    expect(manifest?.appPaths).toContain("/closed/unlisted");
    expect(manifest?.pagesPaths).not.toContain("/closed/unlisted");
    // Listed by the App route alone, not passed as a candidate.
    expect(manifest?.routePatterns?.["/closed/app-listed"]).toMatchObject({
      kind: "app-page",
      pattern: "/closed/:rest+",
    });
    expect(manifest?.pagesPaths).not.toContain("/closed/app-listed");
    expect(manifest?.routePatterns?.["/pages-closed/unlisted"]).toMatchObject({
      kind: "pages-page",
      pattern: "/pages-closed/:rest+",
    });
    // The App not-found page answers a path every matching page rejects.
    expect(manifest?.routePatterns?.["/only-closed/unlisted"]).toBeUndefined();
    expect(manifest?.pagesPaths).not.toContain("/only-closed/unlisted");
    // An App-listed path a Pages route answers past a rejecting page warms
    // that route's data target too.
    expect(manifest?.routePatterns?.["/gen/x/app-gen"]).toMatchObject({
      kind: "pages-page",
      pattern: "/gen/:rest+",
    });
    expect(manifest?.pagesDataPaths?.some((path) => path.endsWith("/gen/x/app-gen.json"))).toBe(
      true,
    );
    // A Route Handler's listing too.
    expect(manifest?.routePatterns?.["/gen/x/y/handler-gen"]).toMatchObject({
      kind: "pages-page",
      pattern: "/gen/:rest+",
    });
    expect(
      manifest?.pagesDataPaths?.some((path) => path.endsWith("/gen/x/y/handler-gen.json")),
    ).toBe(true);
  }, 120_000);

  it("keeps a path every page rejects for a fallback rewrite that may answer it", async () => {
    const { discoverPrerenderPathManifest } =
      await import("../packages/vinext/src/build/prerender-paths.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
    const manifest = await discoverPrerenderPathManifest({
      root,
      appDir: path.join(root, "app"),
      pagesDir: path.join(root, "pages"),
      rscBundlePath: path.join(root, "dist/server/index.js"),
      nextConfig: await resolveNextConfig({
        async rewrites() {
          return {
            beforeFiles: [],
            afterFiles: [],
            fallback: [{ source: "/only-closed/:id", destination: "/closed/listed" }],
          };
        },
      }),
      candidatePaths: ["/only-closed/unlisted"],
    });

    expect(manifest?.routePatterns?.["/only-closed/unlisted"]).toMatchObject({
      kind: "pages-page",
      pattern: "/only-closed/:id",
    });
  }, 120_000);

  // The fallback rewrite may end at a Route Handler, whose response is no RSC
  // payload, so the rejecting page's placeholder warms no RSC target.
  it("warms no RSC target for a rejected path a fallback rewrite moves", async () => {
    const { discoverPrerenderPathManifest } =
      await import("../packages/vinext/src/build/prerender-paths.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
    const manifest = await discoverPrerenderPathManifest({
      root,
      appDir: path.join(root, "app"),
      pagesDir: path.join(root, "pages"),
      rscBundlePath: path.join(root, "dist/server/index.js"),
      includeCanonicalRsc: true,
      requestRouting: "uncached-stage",
      nextConfig: await resolveNextConfig({
        async rewrites() {
          return {
            beforeFiles: [],
            afterFiles: [],
            fallback: [{ source: "/only-closed/:id", destination: "/gen/x/y/handler-gen" }],
          };
        },
      }),
      candidatePaths: ["/only-closed/unlisted"],
    });

    expect(manifest?.routePatterns?.["/only-closed/unlisted"]).toMatchObject({
      kind: "pages-page",
      pattern: "/only-closed/:id",
    });
    expect(manifest?.rscPaths ?? []).not.toContain("/only-closed/unlisted");
  }, 120_000);

  // `next build` prerenders each path a page's getStaticPaths lists by that
  // page, without routing (build/utils.ts `buildPagesStaticPaths`), so the
  // path is stored under the page that listed it, as in a Pages-only app.
  it("stores a path the next Pages route lists under that route, as next build does", async () => {
    const { runPrerender } = await import("../packages/vinext/src/build/run-prerender.js");
    const result = await runPrerender({ root, concurrency: 1 });
    const byPath = (urlPath: string) =>
      result?.routes.find((route) => "path" in route && route.path === urlPath);

    expect(byPath("/pages-closed/listed")).toMatchObject({ status: "rendered" });
    // `/pages-closed/rest-listed` reaches `pages-closed/[...rest]` only past
    // `pages-closed/[id]`, which rejects it.
    expect(byPath("/pages-closed/rest-listed")).toMatchObject({
      route: "/pages-closed/:rest+",
      status: "rendered",
      responseStatus: 200,
    });
    expect(result?.routes.filter((route) => route.status === "error")).toEqual([]);
  }, 180_000);
});
