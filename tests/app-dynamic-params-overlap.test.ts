// A `dynamicParams = false` route that does not list the requested params
// declines the request, and routing goes on to the next matching dynamic route
// (here a catch-all), as in Next.js: the page and route templates throw
// `NoFallbackError`, and the router server resumes without the tried route.
// Ported from Next.js: test/e2e/app-dir/dynamic-params-request-modes/dynamic-params-request-modes.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/dynamic-params-request-modes/dynamic-params-request-modes.test.ts
// https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/router-utils/resolve-routes.ts
import type http from "node:http";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixture, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-dynamic-params-overlap");

type Target = {
  baseUrl: string;
  close: () => Promise<void>;
  prerenderRoutes?: PrerenderRouteResult[];
};

const targets: Array<[string, () => Promise<Target>]> = [
  [
    "dev",
    async () => {
      const root = await createIsolatedFixture(FIXTURE_DIR, "vinext-dynamic-params-overlap-dev-");
      const { server, baseUrl } = await startFixtureServer(root, { appRouter: true });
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
      const root = await createIsolatedFixture(FIXTURE_DIR, "vinext-dynamic-params-overlap-prod-");
      const builder = await createBuilder({
        root,
        configFile: false,
        plugins: [vinext({ appDir: root })],
        logLevel: "silent",
      });
      await builder.buildApp();
      // As `vinext build` prerenders, so the server seeds what the build stored.
      const { runPrerender } = await import("../packages/vinext/src/build/run-prerender.js");
      const prerenderRoutes = (await runPrerender({ root }))?.routes ?? [];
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
        prerenderRoutes,
        async close() {
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await removeIsolatedFixture(root);
        },
      };
    },
  ],
];

describe.each(targets)("dynamicParams = false overlap (%s)", (_name, start) => {
  let target: Target;

  beforeAll(async () => {
    target = await start();
  }, 180_000);

  afterAll(async () => {
    await target?.close();
  });

  it("renders a listed path with the closed route", async () => {
    const response = await fetch(`${target.baseUrl}/overlap/known`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<p id="specific">Specific route</p>');
  });

  it("renders an unlisted path with the less specific catch-all", async () => {
    const response = await fetch(`${target.baseUrl}/overlap/unlisted`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<p id="catch-all">unlisted</p>');
  });

  it("answers an unlisted RSC request with the less specific catch-all", async () => {
    const response = await fetch(`${target.baseUrl}/overlap/unlisted`, { headers: { RSC: "1" } });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("catch-all");
  });

  it("answers an unlisted path with the less specific Route Handler", async () => {
    const known = await fetch(`${target.baseUrl}/api-overlap/known`);
    expect(known.status).toBe(200);
    await expect(known.json()).resolves.toEqual({ route: "specific" });

    const unlisted = await fetch(`${target.baseUrl}/api-overlap/unlisted`);
    expect(unlisted.status).toBe(200);
    await expect(unlisted.json()).resolves.toEqual({ route: "catch-all", rest: ["unlisted"] });
  });

  it("answers an unlisted form POST with the less specific Route Handler", async () => {
    // A form POST may be a server action, which routing matches on the raw
    // pathname: that match skips the rejected route too.
    const body = new FormData();
    body.set("field", "value");
    const response = await fetch(`${target.baseUrl}/api-overlap/unlisted`, {
      method: "POST",
      body,
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ route: "catch-all", rest: ["unlisted"] });
  });

  it("keeps a cached catch-all's entry apart from the closed route's", async () => {
    // The closed route reads the cache before it checks its params, so the
    // catch-all's entry must not be the one the closed route reads for the
    // path, or a stale hit would regenerate it as the closed route. That holds
    // for a path the catch-all lists too, which the build seeds there.
    for (const pathname of ["/isr-overlap/unlisted", "/isr-overlap/prerendered"]) {
      const segment = pathname.slice("/isr-overlap/".length);
      const cacheStates: Array<string | null> = [];
      const read = async () => {
        const response = await fetch(`${target.baseUrl}${pathname}`);
        cacheStates.push(response.headers.get("x-nextjs-cache"));
        return { status: response.status, html: await response.text() };
      };
      for (let attempt = 0; attempt < 3; attempt++) {
        const { status, html } = await read();
        expect(status).toBe(200);
        expect(html).toContain(`<p id="catch-all">${segment}</p>`);
        expect(html).not.toContain("Specific route");
        // Let the entry go stale, so the next read regenerates it.
        await new Promise((resolve) => setTimeout(resolve, 1_200));
      }
      const { html } = await read();
      expect(html).toContain(`<p id="catch-all">${segment}</p>`);
      expect(html).not.toContain("Specific route");
      // The catch-all's response is stored and read back, as for its own path.
      if (_name === "production") expect(cacheStates).toContain("STALE");
      // The build's render of the path the catch-all lists answers the first
      // request, as Next.js serves it from the build.
      if (_name === "production" && pathname === "/isr-overlap/prerendered") {
        expect(cacheStates[0]).not.toBe("MISS");
      }
    }
  });

  it("prerenders a catch-all path the closed route rejects under the catch-all's entry", () => {
    if (!target.prerenderRoutes) return;
    const isrRoutes = target.prerenderRoutes.filter((route) =>
      route.route.startsWith("/isr-overlap/"),
    );
    expect(isrRoutes).toHaveLength(3);
    expect(isrRoutes).toContainEqual(
      expect.objectContaining({
        route: "/isr-overlap/:slug",
        path: "/isr-overlap/known",
        status: "rendered",
      }),
    );
    // next.config sends forged resumed-route and rewritten markers for this
    // path, which must neither leave it to runtime nor move it to a
    // `__vinext_route` key no request reads.
    expect(isrRoutes.find((route) => route.route === "/isr-overlap/:slug")).not.toHaveProperty(
      "resumed",
    );
    // Rendered past the closed route's rejection, so stored under the
    // catch-all's own entry for the path, which the closed route never reads.
    expect(isrRoutes).toContainEqual(
      expect.objectContaining({
        route: "/isr-overlap/:rest+",
        path: "/isr-overlap/prerendered",
        status: "rendered",
        resumed: true,
      }),
    );
    // A rewrite sends `aliased` to a path the closed route rejects. Runtime
    // keys that render by the rewritten path too, which the manifest does not
    // record, so the build leaves it to runtime rather than seed a key no
    // request reads.
    expect(isrRoutes).toContainEqual(
      expect.objectContaining({ route: "/isr-overlap/:rest+", status: "skipped" }),
    );
    expect(isrRoutes).not.toContainEqual(expect.objectContaining({ path: "/isr-overlap/aliased" }));
  });

  it("caches a rewritten catch-all render past the closed route at runtime", async () => {
    const cacheStates: Array<string | null> = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch(`${target.baseUrl}/isr-overlap/aliased`);
      cacheStates.push(response.headers.get("x-nextjs-cache"));
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain('<p id="catch-all">rewrite-target</p>');
      expect(html).not.toContain("Specific route");
    }
    // Rendered on the first request, then read back from its runtime entry.
    if (_name === "production") expect(cacheStates).toEqual(["MISS", "HIT"]);
  });

  it("keeps a cached catch-all Route Handler's slashed and unslashed entries apart", async () => {
    // Under skipTrailingSlashRedirect a Route Handler sees `/path/` and `/path`
    // as requests of their own, and its cache keeps an entry for each, past a
    // closed route's rejection too.
    const read = async (pathname: string) => {
      const response = await fetch(`${target.baseUrl}${pathname}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { route: string; renderId: string };
      expect(body.route).toBe("catch-all");
      return { cache: response.headers.get("x-nextjs-cache"), renderId: body.renderId };
    };
    const unslashed = await read("/isr-api-overlap/unlisted");
    const unslashedAgain = await read("/isr-api-overlap/unlisted");
    const slashed = await read("/isr-api-overlap/unlisted/");
    const slashedAgain = await read("/isr-api-overlap/unlisted/");
    if (_name !== "production") return;
    expect(unslashedAgain).toEqual({ cache: "HIT", renderId: unslashed.renderId });
    expect(slashed.cache).toBe("MISS");
    expect(slashed.renderId).not.toBe(unslashed.renderId);
    expect(slashedAgain).toEqual({ cache: "HIT", renderId: slashed.renderId });
  });

  it("answers an unlisted route-tree prefetch with the less specific catch-all's tree", async () => {
    const headers = {
      RSC: "1",
      "Next-Router-Prefetch": "1",
      "Next-Router-Segment-Prefetch": "/_tree",
    };
    const known = await fetch(`${target.baseUrl}/overlap/known`, { headers });
    expect(known.status).toBe(200);
    const knownTree = await known.text();
    expect(knownTree).toContain("slug");
    expect(knownTree).not.toContain("rest");

    const unlisted = await fetch(`${target.baseUrl}/overlap/unlisted`, { headers });
    expect(unlisted.status).toBe(200);
    const unlistedTree = await unlisted.text();
    expect(unlistedTree).toContain("rest");
    expect(unlistedTree).not.toContain("slug");
  });
});
