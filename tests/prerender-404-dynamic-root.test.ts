// Issue #3680: the prerendered 404 page must not render through a top-level
// dynamic route. Next.js builds it from its own entry (`/_not-found` in the App
// Router, `/404` from `pages/404` or `_error` in the Pages Router), so no route,
// redirect, middleware or rewrite takes part. vinext renders it the same way,
// at the prerender's not-found endpoint, which only the build can reach.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  VINEXT_PRERENDER_NOT_FOUND_PATH,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
  VINEXT_PRERENDER_SECRET_HEADER,
} from "../packages/vinext/src/server/headers.js";
import { readPrerenderSecret } from "../packages/vinext/src/build/server-manifest.js";
import { buildAppFixture, buildPagesFixture } from "./helpers.js";

const APP_FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-root-params-export");
const APP_DYNAMIC_ROOT_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/app-dynamic-root-404-path",
);
const PAGES_FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/pages-dynamic-root-404");
const HYBRID_FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/hybrid-dynamic-root-404");

// Rewrites that would claim any path a 404 request could use, so only a 404
// page rendered without routing escapes them.
const CATCH_ALL_REWRITES = async () => ({
  beforeFiles: [{ source: "/404", destination: "/hello" }],
  afterFiles: [],
  fallback: [{ source: "/:path*", destination: "/hello" }],
});

type TestServer = { port: number; close: () => Promise<void> };

async function startServer(options: {
  rscEntryPath?: string;
  serverDir: string;
  serverEntryPath?: string;
}): Promise<{ server: TestServer; restore: () => void }> {
  const { enterPrerenderPhase } = await import("../packages/vinext/src/build/prerender-phase.js");
  const { startPrerenderProdServer } =
    await import("../packages/vinext/src/build/prerender-server-pool.js");
  const restore = enterPrerenderPhase();
  const server = await startPrerenderProdServer(path.dirname(options.serverDir), options);
  return { server, restore };
}

describe("static export 404 with a dynamic root layout", () => {
  let rscBundlePath: string;
  let outDir: string;

  beforeAll(async () => {
    rscBundlePath = await buildAppFixture(APP_FIXTURE_DIR, { output: "export" });
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-dynamic-root-404-app-"));
  }, 120_000);

  afterAll(() => {
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("writes 404.html from the default document without running the [lang] layout", async () => {
    const { staticExportApp } = await import("../packages/vinext/src/build/static-export.js");
    const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");

    const appDir = path.join(APP_FIXTURE_DIR, "app");
    const result = await staticExportApp({
      routes: await appRouter(appDir),
      appDir,
      rscBundlePath,
      outDir,
      config: await resolveNextConfig({ output: "export" }),
    });

    expect(result.errors).toEqual([]);
    expect(result.files).toContain("lv.html");
    expect(result.files).toContain("en.html");
    expect(fs.readFileSync(path.join(outDir, "lv.html"), "utf-8")).toContain('<html lang="lv">');

    expect(result.files).toContain("404.html");
    const html404 = fs.readFileSync(path.join(outDir, "404.html"), "utf-8");
    expect(html404).toContain("This page could not be found.");
    // The [lang] layout is the only one that sets <html lang>.
    expect(html404).not.toMatch(/<html lang=/);
    expect(html404).not.toContain("localized home");
  }, 60_000);
});

describe("static export 404 with a root dynamic route", () => {
  let rscBundlePath: string;
  let outDir: string;

  beforeAll(async () => {
    rscBundlePath = await buildAppFixture(APP_DYNAMIC_ROOT_FIXTURE_DIR, {
      output: "export",
      rewrites: CATCH_ALL_REWRITES,
    });
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-dynamic-root-404-app-path-"));
  }, 120_000);

  afterAll(() => {
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("writes 404.html from the not-found page, not the [slug] page or a rewrite", async () => {
    const { staticExportApp } = await import("../packages/vinext/src/build/static-export.js");
    const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");

    const appDir = path.join(APP_DYNAMIC_ROOT_FIXTURE_DIR, "app");
    const result = await staticExportApp({
      routes: await appRouter(appDir),
      appDir,
      rscBundlePath,
      outDir,
      config: await resolveNextConfig({ output: "export" }),
    });

    expect(result.errors).toEqual([]);
    expect(result.files).toContain("hello.html");
    expect(result.files).toContain("404.html");
    const html404 = fs.readFileSync(path.join(outDir, "404.html"), "utf-8");
    expect(html404).toContain("This page could not be found.");
    expect(html404).not.toContain("slug page");
  }, 60_000);
});

describe("App Router prerender server's not-found endpoint", () => {
  let server: TestServer | undefined;
  let restore: (() => void) | undefined;
  let secret: string | undefined;

  beforeAll(async () => {
    const rscBundlePath = await buildAppFixture(APP_DYNAMIC_ROOT_FIXTURE_DIR, {
      rewrites: CATCH_ALL_REWRITES,
    });
    const serverDir = path.dirname(rscBundlePath);
    secret = readPrerenderSecret(serverDir);
    ({ server, restore } = await startServer({ rscEntryPath: rscBundlePath, serverDir }));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    restore?.();
  });

  it("renders the root not-found page without routing", async () => {
    expect(secret).toBeTruthy();
    const res = await fetch(`http://127.0.0.1:${server!.port}${VINEXT_PRERENDER_NOT_FOUND_PATH}`, {
      headers: { [VINEXT_PRERENDER_SECRET_HEADER]: secret! },
    });
    expect(res.status).toBe(404);
    expect(res.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBeNull();
    const html = await res.text();
    expect(html).toContain("This page could not be found.");
    expect(html).not.toContain("slug page");
  }, 60_000);

  // The secret gate marks its own refusal, so a build missing its secret
  // fails on /404 instead of leaving 404.html out.
  it("refuses a request without the build's secret with a marked 403", async () => {
    const requestHeaders: Record<string, string>[] = [
      {},
      { [VINEXT_PRERENDER_SECRET_HEADER]: "stale" },
    ];
    for (const headers of requestHeaders) {
      const res = await fetch(
        `http://127.0.0.1:${server!.port}${VINEXT_PRERENDER_NOT_FOUND_PATH}`,
        { headers },
      );
      expect(res.status).toBe(403);
      expect(res.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe("1");
      await res.body?.cancel();
    }
  }, 60_000);
});

describe("Pages Router 404 with a dynamic root page", () => {
  let pagesBundlePath: string;
  let outDir: string;

  beforeAll(async () => {
    pagesBundlePath = await buildPagesFixture(PAGES_FIXTURE_DIR);
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-dynamic-root-404-pages-"));
  }, 120_000);

  afterAll(() => {
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("renders the 404 page from pages/_error, not pages/[slug]", async () => {
    const { prerenderPages } = await import("../packages/vinext/src/build/prerender.js");
    const { pagesRouter, apiRouter } =
      await import("../packages/vinext/src/routing/pages-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");

    const pagesDir = path.join(PAGES_FIXTURE_DIR, "pages");
    const { routes } = await prerenderPages({
      mode: "default",
      pagesBundlePath,
      routes: await pagesRouter(pagesDir),
      apiRoutes: await apiRouter(pagesDir),
      pagesDir,
      outDir,
      config: await resolveNextConfig({}),
    });

    expect(
      routes.find((r) => r.route === "/:slug" && r.status === "rendered" && r.path === "/hello"),
    ).toBeDefined();

    expect(routes.find((r) => r.route === "/404")).toMatchObject({
      route: "/404",
      status: "rendered",
      router: "pages",
    });
    const html404 = fs.readFileSync(path.join(outDir, "404.html"), "utf-8");
    expect(html404).toContain("Custom Pages error");
    expect(html404).not.toContain("slug page");
  }, 60_000);
});

describe("Pages Router 404 with a dynamic root page and catch-all rewrites", () => {
  let pagesBundlePath: string;
  let outDir: string;

  beforeAll(async () => {
    pagesBundlePath = await buildPagesFixture(PAGES_FIXTURE_DIR, {
      rewrites: CATCH_ALL_REWRITES,
    });
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-dynamic-root-404-pages-rewrite-"));
  }, 120_000);

  afterAll(() => {
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  // Next.js prerenders `/404` without routing, so neither a rewrite of `/404`
  // nor a fallback rewrite of every miss reaches it.
  it("still writes the 404 page from pages/_error", async () => {
    const { prerenderPages } = await import("../packages/vinext/src/build/prerender.js");
    const { pagesRouter, apiRouter } =
      await import("../packages/vinext/src/routing/pages-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");

    const pagesDir = path.join(PAGES_FIXTURE_DIR, "pages");
    const { routes } = await prerenderPages({
      mode: "default",
      pagesBundlePath,
      routes: await pagesRouter(pagesDir),
      apiRoutes: await apiRouter(pagesDir),
      pagesDir,
      outDir,
      config: await resolveNextConfig({}),
    });

    expect(routes.find((r) => r.route === "/404")).toMatchObject({
      route: "/404",
      status: "rendered",
      router: "pages",
    });
    const html404 = fs.readFileSync(path.join(outDir, "404.html"), "utf-8");
    expect(html404).toContain("Custom Pages error");
    expect(html404).not.toContain("slug page");
  }, 60_000);
});

describe("Pages Router prerender server's not-found endpoint", () => {
  let server: TestServer | undefined;
  let restore: (() => void) | undefined;
  let secret: string | undefined;

  beforeAll(async () => {
    const pagesBundlePath = await buildPagesFixture(PAGES_FIXTURE_DIR, {
      rewrites: CATCH_ALL_REWRITES,
    });
    const serverDir = path.dirname(pagesBundlePath);
    secret = readPrerenderSecret(serverDir);
    ({ server, restore } = await startServer({ serverDir, serverEntryPath: pagesBundlePath }));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    restore?.();
  });

  const endpoint = (search = "") =>
    `http://127.0.0.1:${server!.port}${VINEXT_PRERENDER_NOT_FOUND_PATH}${search}`;

  it("renders pages/_error without routing", async () => {
    expect(secret).toBeTruthy();
    const res = await fetch(endpoint(), { headers: { [VINEXT_PRERENDER_SECRET_HEADER]: secret! } });
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain("Custom Pages error");
    expect(html).not.toContain("slug page");
  }, 60_000);

  it("refuses a request without the build's secret with a marked 403", async () => {
    const res = await fetch(endpoint());
    expect(res.status).toBe(403);
    expect(res.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe("1");
    await res.body?.cancel();
  }, 60_000);

  it("answers 400 for a locale the app doesn't have", async () => {
    const res = await fetch(endpoint("?locale=fr"), {
      headers: { [VINEXT_PRERENDER_SECRET_HEADER]: secret! },
    });
    expect(res.status).toBe(400);
    await res.body?.cancel();
  }, 60_000);
});

describe("hybrid prerender server's not-found endpoint", () => {
  let server: TestServer | undefined;
  let restore: (() => void) | undefined;
  let secret: string | undefined;

  beforeAll(async () => {
    const rscBundlePath = await buildAppFixture(HYBRID_FIXTURE_DIR, {
      rewrites: CATCH_ALL_REWRITES,
    });
    const serverDir = path.dirname(rscBundlePath);
    secret = readPrerenderSecret(serverDir);
    ({ server, restore } = await startServer({ rscEntryPath: rscBundlePath, serverDir }));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    restore?.();
  });

  it("renders the App Router's not-found page, not the Pages [slug] page", async () => {
    const res = await fetch(`http://127.0.0.1:${server!.port}${VINEXT_PRERENDER_NOT_FOUND_PATH}`, {
      headers: { [VINEXT_PRERENDER_SECRET_HEADER]: secret! },
    });
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain("This page could not be found.");
    expect(html).not.toContain("slug page");
  }, 60_000);

  // `next build` still prerenders a hybrid build's Pages Router `/404` on its
  // own, so its errors fail the build.
  it("renders the Pages Router's 404 page with router=pages, not the [slug] page", async () => {
    const res = await fetch(
      `http://127.0.0.1:${server!.port}${VINEXT_PRERENDER_NOT_FOUND_PATH}?router=pages`,
      { headers: { [VINEXT_PRERENDER_SECRET_HEADER]: secret! } },
    );
    expect(res.status).toBe(404);
    expect(res.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBeNull();
    expect(await res.text()).not.toContain("slug page");
  }, 60_000);
});
