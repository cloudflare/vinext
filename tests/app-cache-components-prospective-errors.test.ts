/**
 * Ported from Next.js:
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/cache-components-errors/prospective-errors.test.ts
 * (Cache Components Prospective Render Errors - Standard Build)
 *
 * With `cacheComponents`, `next build` prerenders each page and route handler
 * with a prospective render whose errors are ignored, then a final render that
 * decides the output. The fixture's pages and route handlers throw only on
 * their first render, so Next.js logs nothing and prerenders all of them.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/app-render.tsx
 *
 * vinext renders a page again only when its first render errors, so a page
 * that renders without errors is rendered once.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";
import { server as mswServer } from "./_msw/server.js";
import { buildAppFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/app-cache-components-prospective-errors",
);

describe("cacheComponents prospective render errors (standard build)", () => {
  let outDir: string;
  let routes: PrerenderRouteResult[];
  let logged = "";

  beforeAll(async () => {
    // The unit project's MSW interceptor stalls loopback 5xx bodies from the
    // prerender server; this test only talks to that local server.
    mswServer.close();
    const rscBundlePath = await buildAppFixture(FIXTURE_DIR);
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-cc-prospective-"));

    const { prerenderApp } = await import("../packages/vinext/src/build/prerender.js");
    const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
    const { scanMetadataFiles } = await import("../packages/vinext/src/server/metadata-routes.js");

    const capture = (...args: unknown[]) => {
      logged += args.map((a) => (typeof a === "string" ? a : inspect(a))).join(" ") + "\n";
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(capture);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(capture);
    try {
      const result = await prerenderApp({
        mode: "default",
        rscBundlePath,
        routes: await appRouter(path.join(FIXTURE_DIR, "app")),
        metadataRoutes: scanMetadataFiles(path.join(FIXTURE_DIR, "app")),
        outDir,
        config: await resolveNextConfig({ cacheComponents: true }),
      });
      routes = result.routes;
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  }, 180_000);

  afterAll(() => {
    // The shared MSW setup closes the server again after this file.
    mswServer.listen({ onUnhandledRequest: "error" });
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("prerenders the control page /ok that never throws", () => {
    expect(routes.find((r) => r.route === "/ok")).toMatchObject({ status: "rendered" });
  });

  it("renders a page that renders without errors once", () => {
    const html = fs.readFileSync(path.join(outDir, "count.html"), "utf8");
    expect(html).toMatch(/renders: (<!-- -->)?1</);
  });

  it.each(["/error", "/string", "/null", "/object", "/client-error"])(
    "prerenders the page %s whose first render throws",
    (route) => {
      expect(routes.find((r) => r.route === route)).toMatchObject({ status: "rendered" });
    },
  );

  // Next.js prerenders a Route Handler, and a metadata route, as an App
  // Route, after the same prospective pass (route-modules/app-route/module.ts).
  it.each(["/routes/error", "/routes/string", "/routes/object", "/routes/undefined"])(
    "prerenders the route handler %s whose first call throws",
    (route) => {
      expect(routes.find((r) => r.route === route)).toMatchObject({ status: "rendered" });
    },
  );

  // Next.js checks only the final pass's return (prerenderToResponse in
  // route-modules/app-route/module.ts).
  it.each(["/routes/invalid-return", "/routes/non-response"])(
    "prerenders the route handler %s whose first call returns no Response",
    (route) => {
      expect(routes.find((r) => r.route === route)).toMatchObject({ status: "rendered" });
      expect(fs.readFileSync(path.join(outDir, `${route.slice(1)}.route`), "utf8")).toContain(
        "response of the second call",
      );
      expect(logged).not.toContain(route);
    },
  );

  it("leaves dynamic a route handler whose first call reads the request before it throws", () => {
    // Next.js's prospective pass is aborted by the read, and the route is
    // dynamic without a final pass (prerenderToResponse in
    // route-modules/app-route/module.ts).
    const result = routes.find((r) => r.route === "/routes/request-read");
    expect(result).toMatchObject({ status: "skipped", reason: "dynamic" });
    expect(fs.existsSync(path.join(outDir, "routes/request-read.route"))).toBe(false);
  });

  it("leaves dynamic a route handler whose first call makes an uncached fetch before it throws", () => {
    const result = routes.find((r) => r.route === "/routes/no-store-fetch");
    expect(result).toMatchObject({ status: "skipped", reason: "dynamic" });
    expect(fs.existsSync(path.join(outDir, "routes/no-store-fetch.route"))).toBe(false);
  });

  it("doesn't store a route handler whose first call makes a fetch with no cache config before it throws", () => {
    expect(routes.find((r) => r.route === "/routes/auto-fetch")?.status).not.toBe("rendered");
    expect(fs.existsSync(path.join(outDir, "routes/auto-fetch.route"))).toBe(false);
  });

  it("keeps the request from work a discarded route handler call queued", () => {
    const stored = fs.readFileSync(path.join(outDir, "routes/queued-request-read.route"), "utf8");
    expect(stored).toContain("saved: request read rejected");
    expect(stored).not.toContain("request host");
  });

  it("doesn't store a metadata route whose first call makes an uncached fetch before it throws", () => {
    expect(routes.find((r) => r.route === "/manifest.webmanifest")?.status).not.toBe("rendered");
    expect(fs.existsSync(path.join(outDir, "manifest.webmanifest.route"))).toBe(false);
  });

  it("prerenders a metadata route whose first call throws", () => {
    expect(routes.find((r) => r.route === "/sitemap.xml")).toMatchObject({ status: "rendered" });
    expect(fs.readFileSync(path.join(outDir, "sitemap.xml.route"), "utf8")).toContain(
      "https://example.com/sitemap-call-2",
    );
  });

  it("calls a metadata route that doesn't throw once", () => {
    expect(routes.find((r) => r.route === "/robots.txt")).toMatchObject({ status: "rendered" });
    expect(fs.readFileSync(path.join(outDir, "robots.txt.route"), "utf8")).toContain(
      "/robots-call-1",
    );
  });

  it("does not log the prospective render errors", () => {
    expect(logged).not.toContain("BOOM (Error)");
    expect(logged).not.toContain("BOOM (string)");
    expect(logged).not.toContain("{ boom: '(Object)' }");
    expect(logged).not.toContain("BOOM (client Error)");
    expect(logged).not.toContain("BOOM (Error route)");
    expect(logged).not.toContain("BOOM (string route)");
    expect(logged).not.toContain("{ boom: '(Object route)' }");
    expect(logged).not.toContain("BOOM (Error sitemap)");
    for (const route of [
      "/ok",
      "/count",
      "/error",
      "/string",
      "/null",
      "/object",
      "/client-error",
    ]) {
      expect(logged).not.toContain(`Error occurred prerendering page "${route}"`);
    }
  });

  it("still logs and skips a page whose final render errors too", () => {
    expect(logged).toContain('Error occurred prerendering page "/always-error"');
    expect(logged).toContain("BOOM (every render)");
    expect(routes.find((r) => r.route === "/always-error")).toMatchObject({ status: "skipped" });
  });

  it("does not let a discarded render change the error object the next render throws", () => {
    // Next.js's prospective render gives a thrown error no digest, so a page
    // that throws the same error object until it has one fails both renders.
    expect(logged).toContain('Error occurred prerendering page "/reused-error"');
    expect(logged).toContain("BOOM (reused error)");
    expect(routes.find((r) => r.route === "/reused-error")).toMatchObject({ status: "skipped" });
  });
});
