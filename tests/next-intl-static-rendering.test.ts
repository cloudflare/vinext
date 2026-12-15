/**
 * next-intl static rendering in a production build.
 *
 * Regression test for https://github.com/cloudflare/vinext/issues/3671: a
 * layout sets next-intl's request locale through a React cache() store and a
 * server component below it reads the store. vinext's pre-render probe runs
 * the layout outside React's render, so the store is empty there and the
 * component falls back to headers(). The probe's dynamic usage must not make
 * the page dynamic: `next build` prerenders it, and so must vinext.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import fs from "node:fs";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";
import { buildAppFixture, fetchRsc } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures", "ecosystem", "next-intl");
describe("next-intl static rendering (production)", () => {
  let buildDir: string;
  let prerenderDir: string;
  let routes: PrerenderRouteResult[];
  let server: Server | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    const rscBundlePath = await buildAppFixture(FIXTURE_DIR);
    buildDir = path.dirname(path.dirname(rscBundlePath));
    prerenderDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-next-intl-prerender-"));

    const { prerenderApp } = await import("../packages/vinext/src/build/prerender.js");
    const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
    const previousNextPhase = process.env.NEXT_PHASE;
    process.env.NEXT_PHASE = "phase-production-server";
    try {
      ({ routes } = await prerenderApp({
        mode: "default",
        rscBundlePath,
        routes: await appRouter(path.join(FIXTURE_DIR, "app")),
        outDir: prerenderDir,
        config: await resolveNextConfig({}),
      }));
    } finally {
      if (previousNextPhase === undefined) delete process.env.NEXT_PHASE;
      else process.env.NEXT_PHASE = previousNextPhase;
    }

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({ port: 0, outDir: buildDir, noCompression: true }));
    const address = server.address();
    if (typeof address !== "object" || address === null) {
      throw new Error("production server did not expose a TCP port");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 180_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    for (const dir of [buildDir, prerenderDir]) {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prerenders every locale of a page whose layout sets the request locale", () => {
    const outcomes = routes
      .filter((result) => result.route === "/ssg/:locale/about")
      .map((result) =>
        result.status === "rendered"
          ? (result.path ?? result.route)
          : `${result.status}: ${"reason" in result ? result.reason : ""}`,
      );
    expect(outcomes.sort((a, b) => a.localeCompare(b))).toEqual(["/ssg/de/about", "/ssg/en/about"]);
  });

  it("prerenders [locale] paths that proxy redirects when localePrefix is never", () => {
    // next-intl localePrefix "never" answers 307 for /en/plain. Next.js still
    // prerenders that path: the export worker renders the page and does not
    // run proxy (packages/next/src/export/routes/app-page.ts).
    // https://github.com/cloudflare/vinext/issues/5238
    const outcomes = routes
      .filter((result) => result.route === "/:locale/plain")
      .map((result) => {
        if (result.status === "rendered") return result.path ?? result.route;
        if (result.status === "error") return `error: ${result.error}`;
        return `${result.status}: ${result.reason}`;
      });
    expect(outcomes.sort((a, b) => a.localeCompare(b))).toEqual(["/de/plain", "/en/plain"]);

    for (const locale of ["en", "de"]) {
      const rendered = routes.find(
        (result) => result.status === "rendered" && result.path === `/${locale}/plain`,
      );
      expect(rendered?.status).toBe("rendered");
      if (rendered?.status !== "rendered") continue;
      const htmlFile = rendered.outputFiles.find((file) => file.endsWith(".html"));
      expect(htmlFile).toBeDefined();
      const html = fs.readFileSync(path.join(prerenderDir, htmlFile!), "utf8");
      expect(html).toContain(`data-testid="plain-locale">${locale}`);
    }
  });

  it("still redirects a prefixed localePrefix never URL at runtime", async () => {
    const redirected = await fetch(`${baseUrl}/en/plain`, { redirect: "manual" });
    expect(redirected.status).toBe(307);
    expect(new URL(redirected.headers.get("location") ?? "", baseUrl).pathname).toBe("/plain");

    const page = await fetch(`${baseUrl}/plain`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('data-testid="plain-locale">en');
  });

  it("serves the page from the ISR cache with the layout's locale", async () => {
    const first = await fetch(`${baseUrl}/ssg/de/about`);
    expect(first.status).toBe(200);
    const html = await first.text();
    expect(html).toContain('<html lang="de"');
    expect(html).toMatch(/data-testid="nav"[^>]*>Startseite</);
    expect(html).toMatch(/data-testid="about-title"[^>]*>Über</);

    const second = await fetch(`${baseUrl}/ssg/de/about`);
    expect(second.headers.get("x-vinext-cache")).toBe("HIT");
    expect(second.headers.get("cache-control")).toBe("s-maxage=31536000, stale-while-revalidate");
  });

  it("serves the RSC payload from the ISR cache", async () => {
    const first = await fetchRsc(baseUrl, "/ssg/en/about");
    expect(first.status).toBe(200);
    expect(await first.text()).toContain("About");

    const second = await fetchRsc(baseUrl, "/ssg/en/about");
    expect(second.headers.get("x-vinext-cache")).toBe("HIT");
    expect(second.headers.get("cache-control")).toBe("s-maxage=31536000, stale-while-revalidate");
  });

  it("renders the built-in 404 when the locale layout calls notFound()", async () => {
    // Issue #4045: [locale]/not-found.tsx is inside the [locale] layout and
    // needs its NextIntlClientProvider, so it cannot catch that layout's
    // notFound(). Next.js renders the boundary above the layout instead.
    const response = await fetch(`${baseUrl}/missing.webp`);
    expect(response.status).toBe(404);
    const html = await response.text();
    expect(html).toContain("This page could not be found.");
    expect(html).not.toContain("locale-not-found");

    const rsc = await fetchRsc(baseUrl, "/missing.webp");
    // vinext answers 404 for RSC requests here; Next.js answers 200 and puts
    // the not-found in the flight.
    expect(rsc.status).toBe(404);
    const flight = await rsc.text();
    expect(flight).toContain("This page could not be found.");
    expect(flight).not.toContain("locale-not-found");
  });
});
