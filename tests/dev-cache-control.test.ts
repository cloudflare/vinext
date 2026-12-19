/**
 * Next.js sends exactly `Cache-Control: no-store` on every development
 * document and RSC / data response, whatever the route's caching config. A
 * browser reuses a stored response for a history navigation without
 * revalidating it, so a storable document would let a back navigation restore
 * a page from before the latest edit. Development static assets stay
 * revalidatable.
 *
 * Ported from Next.js: test/development/dev-cache-control/dev-cache-control.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/development/dev-cache-control/dev-cache-control.test.ts
 * Source: the `routeModule.isDev` branches of
 * packages/next/src/build/templates/app-page-runtime.ts and
 * packages/next/src/server/route-modules/pages/pages-handler.ts
 * (vercel/next.js#97505).
 *
 * The browser back navigation itself is covered by the
 * `dev-back-navigation-cache` Playwright specs of both routers.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { ViteDevServer } from "vite-plus";
import { APP_FIXTURE_DIR, PAGES_FIXTURE_DIR, fetchRsc, startFixtureServer } from "./helpers.js";

const TIMEOUT = 60_000;

describe("dev Cache-Control (Pages Router)", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(PAGES_FIXTURE_DIR));
  }, TIMEOUT);

  afterAll(async () => {
    await server?.close();
  });

  for (const route of ["/about", "/gssp-named-export", "/isr-test"]) {
    it(
      `sends no-store for the ${route} document`,
      async () => {
        const res = await fetch(`${baseUrl}${route}`);
        await res.text();
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("no-store");
      },
      TIMEOUT,
    );
  }

  for (const route of ["/gssp-named-export", "/isr-test"]) {
    it(
      `sends no-store for the ${route} _next/data response`,
      async () => {
        const res = await fetch(`${baseUrl}/_next/data/test-build-id${route}.json`, {
          headers: { "x-nextjs-data": "1" },
        });
        await res.text();
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("no-store");
      },
      TIMEOUT,
    );
  }
});

describe("dev Cache-Control (App Router)", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(APP_FIXTURE_DIR, { appRouter: true }));
  }, TIMEOUT);

  afterAll(async () => {
    await server?.close();
  });

  // A page without segment config, `dynamic = "force-static"`,
  // `dynamic = "force-dynamic"` and `revalidate = 3600`.
  for (const route of ["/", "/static-test", "/dynamic-test", "/unstable-cache-test"]) {
    it(
      `sends no-store for the ${route} document`,
      async () => {
        const res = await fetch(`${baseUrl}${route}`, { redirect: "manual" });
        await res.text();
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("no-store");
      },
      TIMEOUT,
    );

    it(
      `sends no-store for the ${route} RSC response`,
      async () => {
        const res = await fetchRsc(baseUrl, route, { redirect: "manual" });
        await res.arrayBuffer();
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("no-store");
      },
      TIMEOUT,
    );
  }

  // Next.js keeps development assets revalidatable, so the browser answers a
  // page load with a conditional request and reuses the stored body on 304.
  // Vite's own middleware serves the dev modules, with its own `ETag`.
  it(
    "keeps development static assets revalidatable",
    async () => {
      // The document's own module script, the client entry.
      const html = await (await fetch(`${baseUrl}/`)).text();
      const assetPath = html.match(/<script type="module" src="(\/[^"]+)"/)?.[1];
      expect(assetPath).toBeTruthy();

      const first = await fetch(`${baseUrl}${assetPath}`);
      await first.arrayBuffer();
      expect(first.status).toBe(200);
      expect(first.headers.get("cache-control")).not.toMatch(/no-store/);
      const etag = first.headers.get("etag");
      expect(etag).toBeTruthy();

      const revalidated = await fetch(`${baseUrl}${assetPath}`, {
        headers: { "if-none-match": etag! },
      });
      await revalidated.arrayBuffer();
      expect(revalidated.status).toBe(304);
    },
    TIMEOUT,
  );
});
