// A Pages Router page whose getStaticPaths/getStaticProps combination Next.js
// refuses to render throws from the render, which shows in dev and fails the
// build while the page is prerendered.
// Ported from Next.js: test/e2e/catches-missing-getStaticProps/catches-missing-getStaticProps.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/catches-missing-getStaticProps/catches-missing-getStaticProps.test.ts
// https://github.com/vercel/next.js/blob/canary/packages/next/src/server/render.tsx
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { format } from "node:util";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";
import { buildPagesFixture, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/pages-missing-get-static-props");
const USAGE_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-get-static-paths-usage",
);
const BUILD_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-get-static-paths-build",
);
const CUSTOM_404_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-get-static-paths-404",
);
const ERROR_REGEX = /getStaticPaths was added without a getStaticProps in/;
const NON_DYNAMIC_ERROR =
  "getStaticPaths is only allowed for dynamic SSG pages and was found on '/non-dynamic'.";
const MISSING_PATHS_ERROR =
  "getStaticPaths is required for dynamic SSG pages and is missing for '/ssg/[id]'.";

async function prerenderFixture(fixtureDir: string): Promise<PrerenderRouteResult[]> {
  const pagesBundlePath = await buildPagesFixture(fixtureDir);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-missing-gsp-"));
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

function routeErrors(routes: PrerenderRouteResult[], pattern: string) {
  return routes
    .filter((route) => route.route === pattern)
    .map((route) => (route.status === "error" ? route : { status: route.status }));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Catches Missing getStaticProps", () => {
  it("should catch it in development mode", async () => {
    const { server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { appDir: null });
    try {
      const res = await fetch(`${baseUrl}/hello`);
      const html = await res.text();
      expect(html).toMatch(ERROR_REGEX);

      // Next.js answers 405 only for a getStaticProps page, so any other
      // method still gets the error.
      const post = await fetch(`${baseUrl}/hello`, { method: "POST" });
      expect(post.status).toBe(500);
      expect(await post.text()).toMatch(ERROR_REGEX);
    } finally {
      await server.close();
    }
  }, 60_000);

  it("should catch it in server build mode", async () => {
    const routes = await prerenderFixture(FIXTURE_DIR);
    expect(routes.map((route) => route.status)).not.toContain("rendered");
    expect(routeErrors(routes, "/:slug")).toEqual([
      expect.objectContaining({
        status: "error",
        fatal: true,
        error: expect.stringMatching(ERROR_REGEX),
      }),
    ]);

    // The fatal route fails `vinext build`, with the error in its output.
    const { assertNoFatalPrerenderRoutes } =
      await import("../packages/vinext/src/build/run-prerender.js");
    expect(() => assertNoFatalPrerenderRoutes(routes)).toThrow(ERROR_REGEX);
  }, 120_000);
});

describe("getStaticPaths usage checks next to it in render.tsx", () => {
  it("shows the error in development mode", async () => {
    const { server, baseUrl } = await startFixtureServer(USAGE_FIXTURE_DIR, { appDir: null });
    try {
      const nonDynamic = await fetch(`${baseUrl}/non-dynamic`);
      expect(nonDynamic.status).toBe(500);
      expect(await nonDynamic.text()).toContain(NON_DYNAMIC_ERROR);

      const missingPaths = await fetch(`${baseUrl}/ssg/1`);
      expect(missingPaths.status).toBe(500);
      expect(await missingPaths.text()).toContain(MISSING_PATHS_ERROR);

      // Next.js dev calls getStaticPaths first, so an unlisted
      // `fallback: false` path 404s, for any method, and a listed one throws.
      const unlisted = await fetch(`${baseUrl}/no-props/unlisted`);
      expect(unlisted.status).toBe(404);
      expect(await unlisted.text()).not.toMatch(ERROR_REGEX);
      const unlistedPost = await fetch(`${baseUrl}/no-props/unlisted`, { method: "POST" });
      expect(unlistedPost.status).toBe(404);
      await unlistedPost.body?.cancel();
      const listed = await fetch(`${baseUrl}/no-props/listed`);
      expect(listed.status).toBe(500);
      expect(await listed.text()).toMatch(ERROR_REGEX);

      // Draft mode skips that 404 (pages-handler.ts `hasStaticPaths &&
      // !isDraftMode`), so a preview request for an unlisted path throws too.
      const preview = await fetch(`${baseUrl}/api/preview`);
      const previewCookies = preview.headers
        .getSetCookie()
        .map((cookie) => cookie.split(";")[0])
        .join("; ");
      expect(previewCookies).toContain("__prerender_bypass=");
      await preview.body?.cancel();
      const unlistedPreview = await fetch(`${baseUrl}/no-props/unlisted`, {
        headers: { cookie: previewCookies },
      });
      expect(unlistedPreview.status).toBe(500);
      expect(await unlistedPreview.text()).toMatch(ERROR_REGEX);

      // An edge page keeps its 404 under a preview cookie, as before this
      // check. Its render never throws the usage error: Next.js's edge SSR
      // template passes neither data method to it (build/templates/edge-ssr.ts).
      const edgeUnlistedPreview = await fetch(`${baseUrl}/edge-no-props/unlisted`, {
        headers: { cookie: previewCookies },
      });
      expect(edgeUnlistedPreview.status).toBe(404);
      expect(await edgeUnlistedPreview.text()).not.toMatch(ERROR_REGEX);
      const edgeListed = await fetch(`${baseUrl}/edge-no-props/listed`);
      expect(edgeListed.status).toBe(200);
      expect(await edgeListed.text()).not.toMatch(ERROR_REGEX);
    } finally {
      await server.close();
    }
  }, 60_000);

  it("fails the build", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const routes = await prerenderFixture(USAGE_FIXTURE_DIR);
    const logged = errorLog.mock.calls.map((args) => format(...args)).join("\n");

    expect(routeErrors(routes, "/non-dynamic")).toEqual([
      expect.objectContaining({ status: "error", fatal: true }),
    ]);
    // The render's error reaches the build output through the server's log.
    expect(logged).toContain(NON_DYNAMIC_ERROR);

    expect(routeErrors(routes, "/ssg/:id")).toEqual([
      expect.objectContaining({
        status: "error",
        fatal: true,
        error: expect.stringContaining(MISSING_PATHS_ERROR),
      }),
    ]);

    expect(routeErrors(routes, "/no-props/:slug")).toEqual([
      expect.objectContaining({
        status: "error",
        fatal: true,
        error: expect.stringMatching(ERROR_REGEX),
      }),
    ]);
  }, 120_000);
});

// Which of these pages fail `next build`: a getStaticProps page's error is an
// isPageStatic error on every runtime (build/utils.ts); the others only fail
// the build for a page it prerenders (build/index.ts staticPages).
describe("getStaticPaths usage errors that fail next build", () => {
  it("fails the build only for the pages next build rejects", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const routes = await prerenderFixture(BUILD_FIXTURE_DIR);

    // A custom `_app` inheriting App.getInitialProps keeps its pages static.
    expect(routeErrors(routes, "/non-dynamic")).toEqual([
      expect.objectContaining({ status: "error", fatal: true }),
    ]);
    // A custom `/500` whose render throws answers 500 too, but isn't rendered.
    expect(routeErrors(routes, "/500")).toEqual([
      expect.objectContaining({ status: "error", fatal: true }),
    ]);
    // So does a custom `/404`, which is rendered apart from the other pages.
    expect(routeErrors(routes, "/404")).toEqual([
      expect.objectContaining({ status: "error", fatal: true }),
    ]);
    // The edge runtime doesn't exempt a getStaticProps page.
    expect(routeErrors(routes, "/edge-ssg")).toEqual([
      expect.objectContaining({ status: "error", fatal: true }),
    ]);
    // Next.js never prerenders these, nor calls their getStaticPaths.
    expect(routeErrors(routes, "/edge/:slug")).toEqual([]);
    expect(routeErrors(routes, "/initial-props/:slug")).toEqual([]);
  }, 120_000);
});

// Next.js checks each page module during page-data collection and prerenders
// it without routing (build/utils.ts isPageStatic, export/worker.ts), so a
// next.config redirect or rewrite of its URL doesn't stop the build failing.
const SHADOWED_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-get-static-paths-shadowed",
);
const SHADOWED_NEXT_CONFIG = {
  async redirects() {
    return [
      { source: "/redirected", destination: "/", permanent: false },
      { source: "/redirected-ssg", destination: "/", permanent: false },
      { source: "/404", destination: "/", permanent: false },
      { source: "/moved", destination: "/", permanent: false },
      { source: "/dynamic/a", destination: "/", permanent: false },
    ];
  },
  async rewrites() {
    return {
      beforeFiles: [{ source: "/rewritten", destination: "/" }],
      afterFiles: [],
      fallback: [],
    };
  },
};

async function prerenderShadowedFixture(
  nextConfig: Record<string, unknown>,
  fixtureDir = SHADOWED_FIXTURE_DIR,
): Promise<PrerenderRouteResult[]> {
  const pagesBundlePath = await buildPagesFixture(fixtureDir, nextConfig);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-shadowed-gsp-"));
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
      config: await resolveNextConfig(nextConfig),
    });
    return result.routes;
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

function shadowedStatuses(routes: PrerenderRouteResult[]) {
  return Object.fromEntries(
    ["/redirected", "/redirected-ssg", "/rewritten", "/404", "/moved"].map((pattern) => [
      pattern,
      routes
        .filter((route) => route.route === pattern)
        .map((route) =>
          route.status === "error"
            ? { status: route.status, fatal: route.fatal === true }
            : { status: route.status },
        ),
    ]),
  );
}

const DATA_METHOD_ERRORS = {
  "/redirected": [{ status: "error", fatal: true }],
  "/redirected-ssg": [{ status: "error", fatal: true }],
  "/rewritten": [{ status: "error", fatal: true }],
  "/404": [{ status: "error", fatal: true }],
};

describe("data-method errors on pages shadowed by a redirect or rewrite", () => {
  it("fails the build for the pages without a redirect or rewrite", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(shadowedStatuses(await prerenderShadowedFixture({}))).toEqual({
      ...DATA_METHOD_ERRORS,
      "/moved": [{ status: "rendered" }],
    });
  }, 120_000);

  it("still fails the build when a redirect or rewrite shadows them", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const routes = await prerenderShadowedFixture(SHADOWED_NEXT_CONFIG);
    expect(shadowedStatuses(routes)).toEqual({
      ...DATA_METHOD_ERRORS,
      // A valid page behind a redirect is still left to runtime.
      "/moved": [{ status: "skipped" }],
    });
    // A dynamic page behind a redirect isn't checked again: its getStaticPaths,
    // which throws when called twice, ran once, while its paths were collected.
    expect(
      routes
        .filter((route) => route.route === "/dynamic/:slug")
        .map((route) => (route.status === "error" ? route.error : route.status)),
    ).toEqual(["skipped"]);
    const redirected = routes.find((route) => route.route === "/redirected");
    expect(redirected?.status === "error" ? redirected.error : undefined).toContain(
      "getStaticPaths is only allowed for dynamic SSG pages and was found on '/redirected'.",
    );
  }, 120_000);
});

// Without a custom /404, `next build` renders `_error` as the static 404
// (build/index.ts, `defaultMap['/404'] = { page: hasPages404 ? '/404' : '/_error' }`),
// whatever a catch-all redirect says.
const SHADOWED_ERROR_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-get-static-paths-shadowed-error",
);
const CATCH_ALL_REDIRECT_CONFIG = {
  async redirects() {
    return [{ source: "/:path+", destination: "/", permanent: false }];
  },
};

function notFoundStatuses(routes: PrerenderRouteResult[]) {
  return routes
    .filter((route) => route.route === "/404")
    .map((route) =>
      route.status === "error"
        ? { status: route.status, fatal: route.fatal === true }
        : { status: route.status },
    );
}

describe("data-method errors on an _error page shadowed by a catch-all redirect", () => {
  it("fails the build without a redirect", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const routes = await prerenderShadowedFixture({}, SHADOWED_ERROR_FIXTURE_DIR);
    expect(notFoundStatuses(routes)).toEqual([{ status: "error", fatal: true }]);
  }, 120_000);

  it("still fails the build when a catch-all redirect shadows the not-found render", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const routes = await prerenderShadowedFixture(
      CATCH_ALL_REDIRECT_CONFIG,
      SHADOWED_ERROR_FIXTURE_DIR,
    );
    expect(notFoundStatuses(routes)).toEqual([{ status: "error", fatal: true }]);
    const notFound = routes.find((route) => route.route === "/404");
    expect(notFound?.status === "error" ? notFound.error : undefined).toContain(
      "getStaticPaths is only allowed for dynamic SSG pages",
    );
  }, 120_000);

  // An `_error` that inherits next/error's getInitialProps counts as having
  // none (build/utils.ts `hasCustomGetInitialProps`), so `next build` still
  // renders it as the static 404, and the render rejects getStaticPaths.
  it("fails the build for an _error that inherits next/error's getInitialProps", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const routes = await prerenderFixture(
      path.resolve(import.meta.dirname, "fixtures/pages-error-extends-next-error"),
    );
    const logged = errorLog.mock.calls.map((args) => format(...args)).join("\n");
    const error = "renderPage returned 500 for /404";
    expect(routeErrors(routes, "/404")).toEqual([
      expect.objectContaining({ status: "error", fatal: true, error }),
    ]);
    // The render's error reaches the build output through the server's log.
    expect(logged).toContain(
      "getStaticPaths is only allowed for dynamic SSG pages and was found on '/_error'.",
    );
    const { assertNoFatalPrerenderRoutes } =
      await import("../packages/vinext/src/build/run-prerender.js");
    expect(() => assertNoFatalPrerenderRoutes(routes)).toThrow(error);
  }, 120_000);
});

// A non-dynamic page with both getStaticProps and getStaticPaths fails
// `next build` in isPageStatic (build/utils.ts), with that check's wording,
// before any render runs.
describe("isPageStatic getStaticPaths check for non-dynamic SSG pages", () => {
  const isPageStaticError = (page: string) =>
    `getStaticPaths can only be used with dynamic pages, not '${page}'.`;

  it("fails the build with next build's wording", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const routes = await prerenderFixture(BUILD_FIXTURE_DIR);

    expect(routeErrors(routes, "/ssg-non-dynamic")).toEqual([
      expect.objectContaining({
        status: "error",
        fatal: true,
        error: expect.stringContaining(isPageStaticError("/ssg-non-dynamic")),
      }),
    ]);
    // isPageStatic checks the exports before getStaticProps runs, so a
    // `revalidate: 0` page fails too.
    expect(routeErrors(routes, "/ssg-revalidate-zero")).toEqual([
      expect.objectContaining({
        status: "error",
        fatal: true,
        error: expect.stringContaining(isPageStaticError("/ssg-revalidate-zero")),
      }),
    ]);
    // isPageStatic runs on the edge runtime too.
    expect(routeErrors(routes, "/edge-ssg")).toEqual([
      expect.objectContaining({
        status: "error",
        fatal: true,
        error: expect.stringContaining(isPageStaticError("/edge-ssg")),
      }),
    ]);

    // The fatal route fails `vinext build`, with the error in its output.
    const { assertNoFatalPrerenderRoutes } =
      await import("../packages/vinext/src/build/run-prerender.js");
    expect(() => assertNoFatalPrerenderRoutes(routes)).toThrow(
      isPageStaticError("/ssg-non-dynamic"),
    );
  }, 120_000);

  // `next build` runs isPageStatic on a custom /404 like any other page.
  it("fails the build for a custom /404 with next build's wording", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const routes = await prerenderFixture(CUSTOM_404_FIXTURE_DIR);

    // One error, and no render of the page by the 404 step.
    expect(routeErrors(routes, "/404")).toEqual([
      expect.objectContaining({
        status: "error",
        fatal: true,
        error: expect.stringContaining(isPageStaticError("/404")),
      }),
    ]);
  }, 120_000);
});

// With a custom /404, `_error` is never rendered as the static 404, but
// `next build` still checks a custom `_error`: isPageStatic runs on it
// whatever the app's /404 and /500 (build/index.ts `errorPageStaticResult`),
// and without a pages/500 it prerenders `_error` as the static /500
// (build/index.ts `useDefaultStatic500`), whose render rejects getStaticPaths.
// Probed with Next 16.2.7, `next build --webpack` and `--turbopack` alike.
describe("data-method errors on a custom _error next to a custom /404", () => {
  const fixture = (name: string) => path.resolve(import.meta.dirname, "fixtures", name);

  it("fails the build for getStaticProps with getStaticPaths, even with a custom /500", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const routes = await prerenderFixture(fixture("pages-error-get-static-paths-404-500"));

    const error = "getStaticPaths can only be used with dynamic pages, not '/_error'.";
    expect(routeErrors(routes, "/_error")).toEqual([
      expect.objectContaining({
        status: "error",
        fatal: true,
        error: expect.stringContaining(error),
      }),
    ]);
    // The custom /404 still renders.
    expect(routeErrors(routes, "/404")).toEqual([{ status: "rendered" }]);
    const { assertNoFatalPrerenderRoutes } =
      await import("../packages/vinext/src/build/run-prerender.js");
    expect(() => assertNoFatalPrerenderRoutes(routes)).toThrow(error);
  }, 120_000);

  it("fails the build for getStaticProps with revalidate: 0 and getStaticPaths", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const routes = await prerenderFixture(
      fixture("pages-error-get-static-paths-revalidate-0-404-500"),
    );

    expect(routeErrors(routes, "/_error")).toEqual([
      expect.objectContaining({
        status: "error",
        fatal: true,
        error: expect.stringContaining(
          "getStaticPaths can only be used with dynamic pages, not '/_error'.",
        ),
      }),
    ]);
  }, 120_000);

  it("fails the build for getStaticPaths alone without a custom /500", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const routes = await prerenderFixture(fixture("pages-error-get-static-paths-only-404"));

    expect(routeErrors(routes, "/_error")).toEqual([
      expect.objectContaining({
        status: "error",
        fatal: true,
        error: expect.stringContaining(
          "getStaticPaths is only allowed for dynamic SSG pages and was found on '/_error'.",
        ),
      }),
    ]);
  }, 120_000);

  it("fails the build for getStaticPaths on an _error that inherits next/error's getInitialProps", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const routes = await prerenderFixture(fixture("pages-error-extends-next-error-404"));

    expect(routeErrors(routes, "/_error")).toEqual([
      expect.objectContaining({
        status: "error",
        fatal: true,
        error: expect.stringContaining(
          "getStaticPaths is only allowed for dynamic SSG pages and was found on '/_error'.",
        ),
      }),
    ]);
  }, 120_000);

  it("fails the build for getStaticPaths on an edge-runtime _error without a custom /500", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const routes = await prerenderFixture(fixture("pages-error-edge-get-static-paths-404"));

    expect(routeErrors(routes, "/_error")).toEqual([
      expect.objectContaining({
        status: "error",
        fatal: true,
        error: expect.stringContaining(
          "getStaticPaths is only allowed for dynamic SSG pages and was found on '/_error'.",
        ),
      }),
    ]);
  }, 120_000);

  it("passes for a falsy getStaticProps export beside getStaticPaths with a custom /500", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const routes = await prerenderFixture(fixture("pages-error-falsy-get-static-props-404-500"));

    expect(routeErrors(routes, "/_error")).toEqual([]);
    expect(routes.filter((route) => route.status === "error")).toEqual([]);
  }, 120_000);

  it("passes for getStaticPaths alone when a custom /500 replaces _error's", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const routes = await prerenderFixture(fixture("pages-error-get-static-paths-only-404-500"));

    expect(routeErrors(routes, "/_error")).toEqual([]);
    expect(routes.filter((route) => route.status === "error")).toEqual([]);
  }, 120_000);
});
