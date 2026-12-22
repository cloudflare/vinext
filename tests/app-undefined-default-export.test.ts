/**
 * Ported from Next.js: test/e2e/app-dir/undefined-default-export/undefined-default-export.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/undefined-default-export/undefined-default-export.test.ts
 *
 * A page, layout or not-found file without a React component default export
 * makes Next.js throw `The default export is not a React Component in
 * "<page path>/<convention>"` (create-component-tree.tsx,
 * errorMissingDefaultExport) in dev and while prerendering, where it fails the
 * build.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { ViteDevServer } from "vite-plus";
import type { PrerenderRouteResult } from "../packages/vinext/src/build/prerender.js";
import { VINEXT_PRERENDER_RENDER_ERROR_HEADER } from "../packages/vinext/src/server/headers.js";
import {
  buildAppFixture,
  createIsolatedFixture,
  removeIsolatedFixtureSync,
  startFixtureServer,
} from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-undefined-default-export");

const FAILING_PATHS = [
  ["/specific-path/1", "/specific-path/1/page"],
  ["/specific-path/2", "/specific-path/2/layout"],
  ["/will-not-found", "/will-not-found/not-found"],
] as const;

// An invalid root segment file fails every render: a route's, whose root
// segment holds it, and a route miss's, which renders Next.js's /_not-found
// page, whose root segment is the app directory's. Each fixture has one: the
// root not-found, or the app directory's loading file.
const ROOT_FILE_FIXTURES = [
  {
    convention: "not-found",
    fixtureDir: path.resolve(
      import.meta.dirname,
      "./fixtures/app-undefined-default-export-not-found",
    ),
  },
  {
    convention: "loading",
    fixtureDir: path.resolve(
      import.meta.dirname,
      "./fixtures/app-undefined-default-export-root-loading",
    ),
  },
] as const;

describe("App Router segment file without a default export (dev)", () => {
  let root: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    root = await createIsolatedFixture(FIXTURE_DIR, "vinext-undefined-default-export-");
    ({ server, baseUrl } = await startFixtureServer(root));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    if (root) removeIsolatedFixtureSync(root);
  });

  it("renders the valid root page", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("hello world");
  });

  // Without `experimental.authInterrupts`, Next.js never loads forbidden.js or
  // unauthorized.js, so their invalid default exports (in this fixture's root)
  // fail neither a route nor the /_not-found page.
  it("leaves the forbidden and unauthorized files alone without authInterrupts", async () => {
    const res = await fetch(`${baseUrl}/does-not-exist`);
    const body = await res.text();
    expect(res.status, body.slice(0, 300)).toBe(404);
    expect(body).not.toContain("The default export is not a React Component");
  });

  it.each(FAILING_PATHS)(
    "errors for %s with Next.js' message",
    async (pathname, segment) => {
      const res = await fetch(`${baseUrl}${pathname}`);
      const body = await res.text();
      expect(res.status, body.slice(0, 300)).toBe(500);
      expect(body.replace(/&quot;|&#34;|\\"/g, '"')).toContain(
        `The default export is not a React Component in "${segment}"`,
      );
    },
    60_000,
  );

  it("errors for a force-dynamic page without a component in dev", async () => {
    const res = await fetch(`${baseUrl}/force-dynamic-page/1`);
    const body = await res.text();
    expect(res.status, body.slice(0, 300)).toBe(500);
    expect(body.replace(/&quot;|&#34;|\\"/g, '"')).toContain(
      'The default export is not a React Component in "/force-dynamic-page/[id]/page"',
    );
  });

  // Dev isn't prerendering, so a force-dynamic segment is checked too.
  it("errors for a force-dynamic segment's layout in dev", async () => {
    const res = await fetch(`${baseUrl}/force-dynamic/1`);
    const body = await res.text();
    expect(res.status, body.slice(0, 300)).toBe(500);
    expect(body.replace(/&quot;|&#34;|\\"/g, '"')).toContain(
      'The default export is not a React Component in "/force-dynamic/[id]/layout"',
    );
  });

  // Next.js checks only the segments a render reaches, and an empty prefetch
  // renders none of them.
  it("leaves an empty prefetch of a page under an invalid layout alone", async () => {
    const res = await fetch(`${baseUrl}/specific-path/2`, {
      headers: { RSC: "1", "x-vinext-rsc-render-mode": "prefetch-empty" },
    });
    const body = await res.text();
    expect(res.status, body.slice(0, 300)).toBe(200);
    expect(body).not.toContain("The default export is not a React Component");
  });
});

describe.each(ROOT_FILE_FIXTURES)(
  "App Router root $convention file without a default export",
  ({ convention, fixtureDir }) => {
    describe("dev", () => {
      let root: string;
      let server: ViteDevServer;
      let baseUrl: string;

      beforeAll(async () => {
        root = await createIsolatedFixture(fixtureDir, `vinext-undefined-root-${convention}-`);
        ({ server, baseUrl } = await startFixtureServer(root));
      }, 120_000);

      afterAll(async () => {
        await server?.close();
        if (root) removeIsolatedFixtureSync(root);
      });

      it.each([
        ["/", `/${convention}`],
        ["/does-not-exist", `/_not-found/${convention}`],
      ])(
        "errors for %s with Next.js' message",
        async (pathname, segment) => {
          const res = await fetch(`${baseUrl}${pathname}`);
          const body = await res.text();
          expect(res.status, body.slice(0, 300)).toBe(500);
          expect(body.replace(/&quot;|&#34;|\\"/g, '"')).toContain(
            `The default export is not a React Component in "${segment}"`,
          );
        },
        60_000,
      );
    });

    describe("prerender", () => {
      let outDir: string;
      let routes: PrerenderRouteResult[];
      let loggedErrors: string[];

      beforeAll(async () => {
        const rscBundlePath = await buildAppFixture(fixtureDir);
        outDir = fs.mkdtempSync(path.join(os.tmpdir(), `vinext-undefined-root-${convention}-out-`));
        const { prerenderApp } = await import("../packages/vinext/src/build/prerender.js");
        const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
        const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          const result = await prerenderApp({
            mode: "default",
            rscBundlePath,
            routes: await appRouter(path.join(fixtureDir, "app")),
            outDir,
            config: await resolveNextConfig({}),
          });
          routes = result.routes;
          loggedErrors = consoleError.mock.calls.map((args) => args.map(String).join(" "));
        } finally {
          consoleError.mockRestore();
        }
      }, 180_000);

      afterAll(() => {
        if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
      });

      it.each([
        ["/", "/", `/${convention}`],
        ["/404", "/_not-found", `/_not-found/${convention}`],
      ])("fails the prerender of %s, printing Next.js' message", (route, pathname, segment) => {
        const error =
          `Error occurred prerendering page "${pathname}". Read more: https://nextjs.org/docs/messages/prerender-error\n` +
          `Error: The default export is not a React Component in "${segment}"`;
        expect(routes.find((result) => result.route === route)).toEqual({
          route,
          status: "error",
          error,
          fatal: true,
        });
        expect(loggedErrors).toContain(error);
      });

      it("writes no 404 page", () => {
        expect(fs.existsSync(path.join(outDir, "404.html"))).toBe(false);
      });
    });
  },
);

// Next.js's /_not-found root segment holds the app directory's own files even
// in an app with only Route Handlers, which list none of them.
describe("App Router root forbidden file without a default export in a Route Handler-only app (dev)", () => {
  let root: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    root = await createIsolatedFixture(
      path.resolve(
        import.meta.dirname,
        "./fixtures/app-undefined-default-export-route-handler-only",
      ),
      "vinext-undefined-route-handler-only-",
    );
    ({ server, baseUrl } = await startFixtureServer(root));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    if (root) removeIsolatedFixtureSync(root);
  });

  it("errors for a route miss with Next.js' message", async () => {
    const res = await fetch(`${baseUrl}/does-not-exist`);
    const body = await res.text();
    expect(res.status, body.slice(0, 300)).toBe(500);
    expect(body.replace(/&quot;|&#34;|\\"/g, '"')).toContain(
      'The default export is not a React Component in "/_not-found/forbidden"',
    );
  });

  it("still answers its Route Handler", async () => {
    const res = await fetch(`${baseUrl}/api`);
    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe("ok");
  });
});

// Next.js's createComponentTreeInternal throws its export error for a
// force-dynamic segment with output: "export" before its prerender-only
// checks, so dev does too, before checking that segment's files.
describe('App Router force-dynamic segment with output: "export" (dev)', () => {
  let root: string;
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    root = await createIsolatedFixture(FIXTURE_DIR, "vinext-undefined-default-export-dev-export-");
    ({ server, baseUrl } = await startFixtureServer(root, { nextConfig: { output: "export" } }));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    if (root) removeIsolatedFixtureSync(root);
  });

  it.each(["/force-dynamic-page/1", "/force-dynamic/1"])(
    "errors for %s with Next.js' force-dynamic export error",
    async (pathname) => {
      const res = await fetch(`${baseUrl}${pathname}`);
      const body = (await res.text())
        .replace(/&quot;|&#34;|\\"/g, '"')
        .replace(/&#x27;|&#39;/g, "'");
      expect(res.status, body.slice(0, 300)).toBe(500);
      expect(body).toContain('Page with `dynamic = "force-dynamic"` couldn\'t be exported.');
      expect(body).not.toContain("The default export is not a React Component");
    },
    60_000,
  );
});

// With output: "export", Next.js's createComponentTreeInternal throws its
// export error at a force-dynamic segment, before checking that segment's
// files. A revalidate = 0 segment still bails out as dynamic usage, which the
// export doesn't check either (exportAppPage).
describe("App Router segment file without a default export below a dynamic segment (static export)", () => {
  let outDir: string;
  let routes: PrerenderRouteResult[];

  beforeAll(async () => {
    const rscBundlePath = await buildAppFixture(FIXTURE_DIR, { output: "export" });
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-undefined-default-export-export-"));
    const { prerenderApp } = await import("../packages/vinext/src/build/prerender.js");
    const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await prerenderApp({
        mode: "export",
        rscBundlePath,
        routes: await appRouter(path.join(FIXTURE_DIR, "app")),
        outDir,
        config: await resolveNextConfig({ output: "export" }),
      });
      routes = result.routes;
    } finally {
      consoleError.mockRestore();
    }
  }, 180_000);

  afterAll(() => {
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it.each([
    ["/force-dynamic-page/:id", "/force-dynamic-page/1"],
    ["/force-dynamic/:id", "/force-dynamic/1"],
  ])("fails the export of %s with Next.js' force-dynamic export error", (route, pathname) => {
    expect(routes.find((result) => result.route === route)).toEqual({
      route,
      status: "error",
      error:
        `Error occurred prerendering page "${pathname}". Read more: https://nextjs.org/docs/messages/prerender-error\n` +
        'Error: Page with `dynamic = "force-dynamic"` couldn\'t be exported. `output: "export"` requires all pages be renderable statically because there is no runtime server to dynamically render routes in this output format. Learn more: https://nextjs.org/docs/app/building-your-application/deploying/static-exports',
      fatal: true,
    });
  });

  it("leaves a revalidate = 0 segment's files unchecked", () => {
    expect(routes.find((result) => result.route === "/revalidate-zero/:id")).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
  });
});

// A next.config header can't pose as the not-found page's render error marker:
// this app's valid 404 is still written.
const FORGED_RENDER_ERROR_CONFIG = {
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [{ key: VINEXT_PRERENDER_RENDER_ERROR_HEADER, value: "not-found" }],
      },
    ];
  },
};

describe("App Router segment file without a default export (prerender)", () => {
  let outDir: string;
  let routes: PrerenderRouteResult[];
  let loggedErrors: string[];

  beforeAll(async () => {
    const rscBundlePath = await buildAppFixture(FIXTURE_DIR, FORGED_RENDER_ERROR_CONFIG);
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-undefined-default-export-out-"));
    const { prerenderApp } = await import("../packages/vinext/src/build/prerender.js");
    const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
    const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await prerenderApp({
        mode: "default",
        rscBundlePath,
        routes: await appRouter(path.join(FIXTURE_DIR, "app")),
        outDir,
        config: await resolveNextConfig(FORGED_RENDER_ERROR_CONFIG),
      });
      routes = result.routes;
      loggedErrors = consoleError.mock.calls.map((args) => args.map(String).join(" "));
    } finally {
      consoleError.mockRestore();
    }
  }, 180_000);

  afterAll(() => {
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("still prerenders the valid root page", () => {
    expect(routes.find((route) => route.route === "/")).toMatchObject({ status: "rendered" });
  });

  // Likewise for a segment with `revalidate = 0`, unless force-static is in
  // effect, as it is for the page below a force-static layout.
  it("leaves a force-dynamic page without a component to runtime", () => {
    expect(routes.find((result) => result.route === "/force-dynamic-page/:id")).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
    expect(loggedErrors.join("\n")).not.toContain("/force-dynamic-page/[id]/page");
  });

  it("leaves a revalidate = 0 segment's files to runtime", () => {
    expect(routes.find((result) => result.route === "/revalidate-zero/:id")).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
    expect(loggedErrors.join("\n")).not.toContain("/revalidate-zero/[id]/layout");
  });

  it("checks a revalidate = 0 page below a force-static layout", () => {
    const error =
      'Error occurred prerendering page "/force-static-revalidate-zero/1". Read more: https://nextjs.org/docs/messages/prerender-error\n' +
      'Error: The default export is not a React Component in "/force-static-revalidate-zero/[id]/page"';
    expect(routes.find((result) => result.route === "/force-static-revalidate-zero/:id")).toEqual({
      route: "/force-static-revalidate-zero/:id",
      status: "error",
      error,
      fatal: true,
    });
    expect(loggedErrors).toContain(error);
  });

  // Next.js's createComponentTree bails out of a force-dynamic segment while
  // prerendering, before it checks that segment's component and the ones below.
  it("leaves a force-dynamic segment's files to runtime", () => {
    const route = routes.find((result) => result.route === "/force-dynamic/:id");
    expect(route).toMatchObject({ status: "skipped", reason: "dynamic" });
    expect(loggedErrors.join("\n")).not.toContain("/force-dynamic/[id]/layout");
  });

  it("writes the valid 404 page under a config header named like the render error marker", () => {
    expect(routes.find((route) => route.route === "/404")).toMatchObject({ status: "rendered" });
    expect(fs.existsSync(path.join(outDir, "404.html"))).toBe(true);
  });

  it.each(FAILING_PATHS)(
    "fails the prerender of %s, printing Next.js' message",
    (pathname, segment) => {
      const error =
        `Error occurred prerendering page "${pathname}". Read more: https://nextjs.org/docs/messages/prerender-error\n` +
        `Error: The default export is not a React Component in "${segment}"`;
      expect(routes.find((route) => route.route === pathname)).toEqual({
        route: pathname,
        status: "error",
        error,
        fatal: true,
      });
      expect(loggedErrors).toContain(error);
    },
  );

  it("fails the build, printing each failing path and its error", async () => {
    const { assertNoFatalPrerenderRoutes } =
      await import("../packages/vinext/src/build/run-prerender.js");
    let message = "";
    try {
      assertNoFatalPrerenderRoutes(routes);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("Prerender failed: 4 routes errored during static generation.");
    for (const [pathname, segment] of FAILING_PATHS) {
      expect(message).toContain(
        `Error occurred prerendering page "${pathname}". Read more: https://nextjs.org/docs/messages/prerender-error
Error: The default export is not a React Component in "${segment}"`,
      );
    }
  });
});
