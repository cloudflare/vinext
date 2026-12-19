import fs from "node:fs/promises";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, startFixtureServer } from "./helpers.js";

// basePath "/docs" with pages/docs/[slug].jsx, guarded by the matcher
// "/docs/:path*". Its URL /docs/docs/internal/ still starts with the basePath
// once stripped, which must not be stripped a second time for middleware.
const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/pages-basepath-trailing-slash");

async function startServer(
  fixtureRoot: string,
  mode: "development" | "production",
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  if (mode === "development") {
    const started = await startFixtureServer(fixtureRoot);
    return { baseUrl: started.baseUrl, close: () => started.server.close() };
  }

  const builder = await createBuilder({
    root: fixtureRoot,
    configFile: false,
    plugins: [vinext({ appDir: fixtureRoot })],
    logLevel: "silent",
  });
  await builder.buildApp();

  const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
  const { server } = await startProdServer({
    port: 0,
    host: "127.0.0.1",
    outDir: path.join(fixtureRoot, "dist"),
    noCompression: true,
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("basePath production fixture did not bind to a TCP port");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

// Observed against Next.js 16.2.7 (`next build --webpack && next start`) with
// this fixture: every request is denied, and middleware sees the route path.
describe.each(["development", "production"] as const)(
  "Pages route whose first segment repeats the basePath (%s)",
  (mode) => {
    let fixtureRoot: string;
    let baseUrl: string;
    let close: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      fixtureRoot = await createIsolatedFixture(
        FIXTURE_DIR,
        `vinext-pages-basepath-repeated-segment-${mode}-`,
      );
      ({ baseUrl, close } = await startServer(fixtureRoot, mode));
    }, 120000);

    afterAll(async () => {
      await close?.();
      await fs.rm(fixtureRoot, { recursive: true, force: true });
    });

    it("runs middleware for the page with the basePath stripped once", async () => {
      const res = await fetch(`${baseUrl}/docs/docs/internal/`, { redirect: "manual" });
      expect(res.status).toBe(403);
      expect(res.headers.get("x-guard-pathname")).toBe("/docs/internal/");
      expect(await res.text()).toBe("blocked by middleware");
    });

    it("runs middleware for a file-looking page path", async () => {
      const res = await fetch(`${baseUrl}/docs/docs/v1.2`, { redirect: "manual" });
      expect(res.status).toBe(403);
      expect(res.headers.get("x-guard-pathname")).toBe("/docs/v1.2");
      expect(await res.text()).toBe("blocked by middleware");
    });

    // No page matches these paths, so they reach the 404 page only if
    // middleware lets them through.
    it.each([
      ["/docs/docs/a/v1.2", "/docs/a/v1.2"],
      ["/docs/private/report.json", "/private/report.json"],
    ])("runs middleware for the unrouted file-looking path %s", async (url, guardPathname) => {
      const res = await fetch(`${baseUrl}${url}`, { redirect: "manual" });
      expect(res.status).toBe(403);
      expect(res.headers.get("x-guard-pathname")).toBe(guardPathname);
      expect(await res.text()).toBe("blocked by middleware");
    });

    it("renders the 404 page for an unrouted file-looking path middleware skips", async () => {
      const res = await fetch(`${baseUrl}/docs/missing.json`, { redirect: "manual" });
      expect(res.status).toBe(404);
      expect(await res.text()).toContain("404 - Page Not Found");
    });

    // Next.js applies its `isNonHtmlSecFetchDest()` 404 outside the basePath
    // too (router-server.ts).
    it("returns a plain-text 404 for subresource requests outside the basePath", async () => {
      for (const method of ["GET", "HEAD"]) {
        const res = await fetch(`${baseUrl}/missing.png`, {
          method,
          headers: { "sec-fetch-dest": "image" },
          redirect: "manual",
        });
        expect(res.status, method).toBe(404);
        if (mode === "development") {
          // Vite dev only: Vite's base middleware answers every request
          // outside the basePath before vinext sees it, with a plain-text 404
          // that renders no page.
          expect(res.headers.get("content-type")).toBe("text/plain");
          expect(await res.text()).toBe(
            method === "GET"
              ? "The server is configured with a public base URL of /docs/ - did you mean to visit /docs/missing.png instead?"
              : "",
          );
          continue;
        }
        expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
        expect(res.headers.get("cache-control")).toBe(
          "private, no-cache, no-store, max-age=0, must-revalidate",
        );
        expect(await res.text()).toBe(method === "GET" ? "Not Found" : "");
      }
    });

    // Next.js base-server.ts: a /404 render answers a non-HTML
    // `Sec-Fetch-Dest` with the plain-text 404. Its data request never gets
    // there in this app, which has middleware.
    it("returns a plain-text 404 for subresource requests to the getStaticProps /404 page", async () => {
      const res = await fetch(`${baseUrl}/docs/404/`, {
        headers: { "sec-fetch-dest": "image" },
        redirect: "manual",
      });
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await res.text()).toBe("Not Found");

      const html = await (await fetch(`${baseUrl}/docs/hello/`)).text();
      const buildId = /"buildId":"([^"]+)"/.exec(html)?.[1];
      expect(buildId).toBeTruthy();
      const data = await fetch(`${baseUrl}/docs/_next/data/${buildId}/404.json`, {
        headers: { "sec-fetch-dest": "image" },
        redirect: "manual",
      });
      // With middleware, Next.js answers a data request that resolves to /404
      // with a 404 `{}` before any page check (router-server.ts `invokeRender()`).
      expect(data.status).toBe(404);
      expect(data.headers.get("content-type")).toContain("application/json");
      expect(await data.text()).toBe("{}");
    });

    it("runs middleware for the page's data request", async () => {
      const html = await (await fetch(`${baseUrl}/docs/hello/`)).text();
      const buildId = /"buildId":"([^"]+)"/.exec(html)?.[1];
      expect(buildId).toBeTruthy();

      const res = await fetch(`${baseUrl}/docs/_next/data/${buildId}/docs/internal.json`, {
        headers: { "x-nextjs-data": "1" },
        redirect: "manual",
      });
      expect(res.status).toBe(403);
      expect(res.headers.get("x-guard-pathname")).toBe("/docs/internal/");
      expect(await res.text()).toBe("blocked by middleware");
    });
  },
);
