/**
 * An error thrown in after() work during the build must fail the build.
 *
 * Ported from Next.js:
 * - test/e2e/app-dir/next-after-app-static/build-time-error/build-time-error.test.ts
 *   https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/next-after-app-static/build-time-error/build-time-error.test.ts
 * - test/e2e/app-dir/next-after-app-static/generate-static-params-error/index.test.ts
 *   https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/next-after-app-static/generate-static-params-error/index.test.ts
 *
 * Next.js awaits AfterRunner.executeAfter() for prerendered pages, route
 * handlers and generateStaticParams, and a failed task rejects it
 * (packages/next/src/server/after/run-with-after.ts), failing the build with
 * `Error occurred prerendering page "<path>"` / `Failed to collect page data`.
 *
 * The Next.js test's route handlers (/route-throws-in-after/*) are left out:
 * vinext doesn't prerender App Route handlers at build at all (they are
 * skipped with reason "api"), so their after() work never runs at build. A
 * metadata route, which vinext does prerender and Next.js exports as a route
 * handler, stands in for them.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAppFixture } from "./helpers.js";
import type { PrerenderResult } from "../packages/vinext/src/build/prerender.js";
import type { NextConfigInput } from "../packages/vinext/src/config/next-config.js";
import {
  VINEXT_PRERENDER_AFTER_DYNAMIC_HEADER,
  VINEXT_PRERENDER_AFTER_ERROR_HEADER,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
} from "../packages/vinext/src/server/headers.js";

const FIXTURE = path.resolve(import.meta.dirname, "./fixtures/app-after-build-error");
// Every page's payload renders not-found.tsx, so its 404 case has an app of
// its own, without pages.
const NOT_FOUND_FIXTURE = path.resolve(
  import.meta.dirname,
  "./fixtures/app-after-build-error-not-found",
);
const TIMEOUT_FIXTURE = path.resolve(import.meta.dirname, "./fixtures/app-after-build-timeout");
const TIMEOUT_NOT_FOUND_FIXTURE = path.resolve(
  import.meta.dirname,
  "./fixtures/app-after-build-timeout-not-found",
);
const TIMEOUT_NOT_FOUND_THROWS_FIXTURE = path.resolve(
  import.meta.dirname,
  "./fixtures/app-after-build-timeout-not-found-throws",
);
const TIMEOUT_NOT_FOUND_REDIRECT_FIXTURE = path.resolve(
  import.meta.dirname,
  "./fixtures/app-after-build-timeout-not-found-redirect",
);
const NOT_FOUND_REDIRECT_FIXTURE = path.resolve(
  import.meta.dirname,
  "./fixtures/app-after-build-error-not-found-redirect",
);

async function prerenderFixture(
  fixture: string,
  outDir: string,
  nextConfig?: NextConfigInput,
  basePath?: string,
): Promise<PrerenderResult> {
  const rscBundlePath = await buildAppFixture(fixture, nextConfig);
  const { prerenderApp } = await import("../packages/vinext/src/build/prerender.js");
  const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
  const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
  const { scanMetadataFiles } = await import("../packages/vinext/src/server/metadata-routes.js");
  return prerenderApp({
    mode: "default",
    rscBundlePath,
    routes: await appRouter(path.join(fixture, "app")),
    metadataRoutes: scanMetadataFiles(path.join(fixture, "app")),
    outDir,
    config: await resolveNextConfig(basePath === undefined ? {} : { basePath }),
  });
}

describe("after() errors at build time fail the build", () => {
  let outDir: string;
  let result: PrerenderResult;
  // The prerender server runs in this process: its after() task failures are
  // logged here.
  const errorMessages: string[] = [];
  const consoleError = vi.spyOn(console, "error");

  beforeAll(async () => {
    consoleError.mockImplementation((...args: unknown[]) => {
      errorMessages.push(args.map(String).join(" "));
    });
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-after-build-error-"));
    // A next.config header with the build's after-error header name must not
    // fail a page whose after() work succeeded.
    result = await prerenderFixture(FIXTURE, outDir, {
      // The catch-all lists `aliased`, which this rewrite sends to a path the
      // closed `[slug]` route rejects: a render the build leaves to runtime,
      // whose failed after() task must still fail the build.
      async rewrites() {
        return [{ source: "/rewrite-overlap/aliased", destination: "/rewrite-overlap/target" }];
      },
      async headers() {
        return [
          {
            source: "/page-after-succeeds",
            headers: [{ key: VINEXT_PRERENDER_AFTER_ERROR_HEADER, value: "spoofed" }],
          },
          // Nor does the build's after-dynamic header name on a page whose
          // after() task failed.
          {
            source: "/page-throws-in-after/promise",
            headers: [{ key: VINEXT_PRERENDER_AFTER_DYNAMIC_HEADER, value: "1" }],
          },
          // A config no-store doesn't hide a failed after() task.
          {
            source: "/page-throws-in-after/no-store",
            headers: [{ key: "Cache-Control", value: "no-store" }],
          },
          // Nor does the build's render-error header name on a page that
          // rendered, whether it answers 200 or with a special error.
          {
            source: "/page-throws-in-after/render-error-header",
            headers: [{ key: VINEXT_PRERENDER_RENDER_ERROR_HEADER, value: "1" }],
          },
          {
            source: "/page-throws-in-after/not-found",
            headers: [{ key: VINEXT_PRERENDER_RENDER_ERROR_HEADER, value: "1" }],
          },
          // Headers that leave less room under the HTTP client's 16 KB limit
          // than the encoded task error takes.
          {
            source: "/page-throws-in-after/large-headers",
            headers: [{ key: "x-large", value: "x".repeat(13_500) }],
          },
        ];
      },
    });
  }, 180_000);

  afterAll(() => {
    consoleError.mockRestore();
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  for (const route of [
    "/page-throws-in-after/callback",
    "/page-throws-in-after/promise",
    "/page-throws-in-after/long-message",
    "/page-throws-in-after/lone-surrogate",
    "/page-throws-in-after/large-headers",
    "/page-throws-in-after/no-store",
    "/page-throws-in-after/render-error-header",
    "/page-throws-in-after/redirect",
    "/page-throws-in-after/large-redirect",
    "/page-throws-in-after/malformed-redirect-digest",
    "/page-throws-in-after/malformed-redirect-type",
    "/page-throws-in-after/malformed-fallback-digest",
    "/page-throws-in-after/legacy-not-found-digest",
    "/page-throws-in-after/unterminated-redirect-digest",
    "/page-throws-in-after/not-found",
    "/callback/:myParam",
    "/rewrite-overlap/:rest+",
    "/robots.txt",
    "/large-render-error-metadata/icon",
    "/no-store-metadata/icon",
    "/not-found-status-metadata/icon",
    // An unmatched slot's layout isn't in the rendered tree, so its
    // force-dynamic doesn't leave the page dynamic.
    "/default-slot-force-dynamic",
  ]) {
    it(`fails ${route} as fatal when an after() task throws`, () => {
      const entry = result.routes.find((r) => r.route === route);
      expect(entry, JSON.stringify(result.routes, null, 2)).toMatchObject({
        status: "error",
        fatal: true,
      });
      if (entry?.status === "error") {
        expect(entry.error).toContain("My cool error thrown inside after on route");
      }
    });
  }

  it("reports a long task error message cut short, and a lone surrogate replaced", () => {
    const long = result.routes.find((r) => r.route === "/page-throws-in-after/long-message");
    if (long?.status !== "error") throw new Error(JSON.stringify(long));
    expect(long.error.length).toBeLessThan(1_000);
    expect(long.error.endsWith("…")).toBe(true);

    const surrogate = result.routes.find((r) => r.route === "/page-throws-in-after/lone-surrogate");
    if (surrogate?.status !== "error") throw new Error(JSON.stringify(surrogate));
    expect(surrogate.error).toBe(
      `My cool error thrown inside after on route "/page-throws-in-after/lone-surrogate" ${String.fromCodePoint(0xfffd)}`,
    );

    const large = result.routes.find((r) => r.route === "/page-throws-in-after/large-headers");
    if (large?.status !== "error") throw new Error(JSON.stringify(large));
    expect(large.error).toContain(`"/page-throws-in-after/large-headers" ${"错".repeat(100)}`);

    const largeRedirect = result.routes.find(
      (r) => r.route === "/page-throws-in-after/large-redirect",
    );
    if (largeRedirect?.status !== "error") throw new Error(JSON.stringify(largeRedirect));
    expect(largeRedirect.error).toContain(
      `"/page-throws-in-after/large-redirect" ${"错".repeat(100)}`,
    );

    const largeMarker = result.routes.find((r) => r.route === "/large-render-error-metadata/icon");
    if (largeMarker?.status !== "error") throw new Error(JSON.stringify(largeMarker));
    expect(largeMarker.error).toContain(`"/large-render-error-metadata/icon" ${"错".repeat(100)}`);
  });

  it("prerenders a page whose after() work succeeds, even with a spoofed after-error header", () => {
    const entry = result.routes.find((r) => r.route === "/page-after-succeeds");
    expect(entry, JSON.stringify(entry)).toMatchObject({ status: "rendered" });
  });

  it("runs a special error page's after() work once, not again for its RSC payload request", () => {
    const entry = result.routes.find((r) => r.route === "/special-error-after-runs-once");
    expect(entry, JSON.stringify(entry)).toMatchObject({ status: "rendered" });
  });

  // Next.js' exportAppPage and exportAppRoute catch `isDynamicUsageError` from
  // executeAfter() and leave the route dynamic (export/routes/app-page.ts,
  // export/routes/app-route.ts): a redirect or HTTP access fallback thrown in
  // after() doesn't fail the build.
  for (const route of [
    "/page-redirects-in-after",
    "/page-canonical-redirect-in-after",
    "/page-not-found-in-after",
    "/redirect-in-after-metadata/icon",
  ]) {
    it(`leaves ${route} dynamic when its after() task throws a dynamic usage error`, () => {
      expect(
        result.routes.find((r) => r.route === route),
        JSON.stringify(result.routes.find((r) => r.route === route)),
      ).toEqual({ route, status: "skipped", reason: "dynamic" });
    });
  }

  it("leaves a dynamic page whose after() work throws dynamic", () => {
    expect(result.routes.find((r) => r.route === "/dynamic-page-throws-in-after")).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
  });

  // Next.js' createComponentTree throws DynamicServerError for these configs
  // during the build's prerender, before any component renders or
  // executeAfter() runs (server/app-render/create-component-tree.tsx).
  // A layout's `revalidate = 0` wins over its page's `force-static`, as the
  // layout is visited first. An unmatched slot's default is a bare
  // `__DEFAULT__` node, so its slot layout's `force-static` doesn't cover the
  // default's `revalidate = 0`.
  for (const route of [
    "/force-dynamic-page-throws-in-after/:id",
    "/revalidate-zero-layout/page-throws-in-after",
    "/revalidate-zero-layout/force-static-page-throws-in-after",
    "/default-slot-config",
  ]) {
    it(`leaves ${route}, dynamic by its segment config, dynamic without running its after() work`, () => {
      expect(result.routes.find((r) => r.route === route)).toMatchObject({
        status: "skipped",
        reason: "dynamic",
      });
    });
  }

  it("leaves a page dynamic by its segment config dynamic when the promise it passes to after() rejects", () => {
    expect(
      result.routes.find((r) => r.route === "/revalidate-zero-layout/page-rejects-in-after"),
    ).toMatchObject({ status: "skipped", reason: "dynamic" });
  });

  it("ignores the after() promise of a special error page's second render, for its RSC payload", () => {
    const entry = result.routes.find((r) => r.route === "/special-error-after-promise-runs-once");
    expect(entry, JSON.stringify(entry)).toMatchObject({ status: "rendered" });
  });

  it("leaves an edge-runtime page dynamic without running its after() work", () => {
    // Next.js' build marks an edge-runtime page neither static nor SSG
    // (build/index.ts), so it is never exported.
    expect(result.routes.find((r) => r.route === "/edge-page-throws-in-after")).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
  });

  it("leaves a dynamic page whose after() work never settles dynamic, without waiting for it", () => {
    // beforeAll would time out if the build waited for this page's after() work.
    expect(result.routes.find((r) => r.route === "/dynamic-page-hangs-in-after")).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
  });

  it("leaves a page whose dynamic API runs inside Suspense dynamic, without waiting for its after() work (known limitation)", () => {
    // Next.js waits for this page's after() work (see the page's comment).
    // vinext can't tell a dynamic API inside Suspense from one in the shell,
    // so it doesn't wait, as for the shell, where Next.js doesn't either.
    // beforeAll would time out if the build waited for this page's after()
    // work, which never settles.
    expect(
      result.routes.find((r) => r.route === "/late-dynamic-page-hangs-in-after"),
    ).toMatchObject({ status: "skipped", reason: "dynamic" });
  });

  it("still runs the after() work of a page whose dynamic API runs inside Suspense, logging its failure", async () => {
    expect(
      result.routes.find((r) => r.route === "/late-dynamic-page-throws-in-after"),
    ).toMatchObject({ status: "skipped", reason: "dynamic" });
    await vi.waitFor(() => {
      expect(
        errorMessages.some(
          (message) =>
            message.startsWith("[vinext] after() task failed:") &&
            message.includes('after() ran on route "/late-dynamic-page-throws-in-after"'),
        ),
      ).toBe(true);
    });
  });

  it("leaves a metadata route whose body uses a dynamic API dynamic, without waiting for its after() work", () => {
    // beforeAll would time out if the build started this route's after()
    // callbacks, whose work never settles.
    expect(result.routes.find((r) => r.route === "/late-dynamic-metadata/icon")).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
  });

  it("leaves a metadata route that answers 500 dynamic, without waiting for its after() work", () => {
    // beforeAll would time out if the build waited for this route's after()
    // work, which never settles.
    expect(result.routes.find((r) => r.route === "/error-status-metadata/icon")).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
  });

  it("makes the build fail", async () => {
    const { assertNoFatalPrerenderRoutes } =
      await import("../packages/vinext/src/build/run-prerender.js");
    expect(() => assertNoFatalPrerenderRoutes(result.routes)).toThrow(
      "My cool error thrown inside after on route",
    );
  });
});

describe("after() errors in the 404 page at build time fail the build", () => {
  let outDir: string;
  let result: PrerenderResult;

  beforeAll(async () => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-after-build-error-not-found-"));
    result = await prerenderFixture(NOT_FOUND_FIXTURE, outDir);
  }, 180_000);

  afterAll(() => {
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("fails /404 as fatal without writing 404.html", () => {
    const entry = result.routes.find((r) => r.route === "/404");
    expect(entry, JSON.stringify(result.routes, null, 2)).toMatchObject({
      status: "error",
      fatal: true,
    });
    if (entry?.status === "error") {
      expect(entry.error).toBe('My cool error thrown inside after on route "/_not-found"');
    }
    expect(fs.existsSync(path.join(outDir, "404.html"))).toBe(false);
  });
});

// Next.js builds the route-miss 404 page as /_not-found, the root layout over
// not-found.tsx, so the root layout's config leaves it dynamic as it does any
// page: its after() work never runs at build.
for (const variant of ["force-dynamic", "edge"] as const) {
  describe(`after() work of the 404 page under a ${variant} root layout at build time`, () => {
    let outDir: string;
    let result: PrerenderResult;

    beforeAll(async () => {
      outDir = fs.mkdtempSync(path.join(os.tmpdir(), `vinext-after-build-not-found-${variant}-`));
      result = await prerenderFixture(
        path.resolve(import.meta.dirname, `./fixtures/app-after-build-error-not-found-${variant}`),
        outDir,
      );
    }, 180_000);

    afterAll(() => {
      if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
    });

    it("doesn't run it or fail /404", () => {
      // Whether the build then writes 404.html is outside this test.
      const entry = result.routes.find((r) => r.route === "/404");
      expect(entry, JSON.stringify(result.routes, null, 2)).toBeDefined();
      expect(entry?.status).not.toBe("error");
      expect(result.routes.find((r) => r.route === "/")).toMatchObject({
        status: "skipped",
        reason: "dynamic",
      });
    });
  });
}

// Next.js ignores a runtime export in global-not-found: /_not-found still
// builds as a Node page and is prerendered, so its after() work runs and a
// failed task fails the build.
// test/production/segment-config-precedence/segment-config-precedence-global-not-found.test.ts
describe("after() errors in an edge-runtime global-not-found page at build time fail the build", () => {
  let outDir: string;
  let result: PrerenderResult;

  beforeAll(async () => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-after-build-global-not-found-edge-"));
    result = await prerenderFixture(
      path.resolve(import.meta.dirname, "./fixtures/app-after-build-error-global-not-found-edge"),
      outDir,
      { experimental: { globalNotFound: true } },
    );
  }, 180_000);

  afterAll(() => {
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("fails /404 as fatal", () => {
    expect(result.routes.find((r) => r.route === "/404")).toEqual({
      route: "/404",
      status: "error",
      error: 'My cool error thrown inside after on route "/_not-found"',
      fatal: true,
    });
  });
});

// Next.js' exportAppPage awaits afterRunner.executeAfter() right after it
// buffers the render, before it reads the status, so a 404 page that
// redirects still fails the build on a failed after() task.
describe("after() errors in a redirecting 404 page at build time fail the build", () => {
  let outDir: string;
  let result: PrerenderResult;

  beforeAll(async () => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-after-build-error-not-found-redirect-"));
    result = await prerenderFixture(NOT_FOUND_REDIRECT_FIXTURE, outDir);
  }, 180_000);

  afterAll(() => {
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("fails /404 as fatal", () => {
    const entry = result.routes.find((r) => r.route === "/404");
    expect(entry, JSON.stringify(result.routes, null, 2)).toMatchObject({
      status: "error",
      fatal: true,
    });
    if (entry?.status === "error") {
      expect(entry.error).toBe(
        'My cool error thrown inside after on route "/_not-found" before a redirect',
      );
    }
    expect(fs.existsSync(path.join(outDir, "404.html"))).toBe(false);
  });
});

// Next.js' export worker bounds a page's export, executeAfter() included, by
// staticPageGenerationTimeout, and retries a timed-out page up to 3 attempts
// in all (export/worker.ts exportPageWithRetry), so after() work that never
// settles fails the route instead of hanging the build.
describe("staticPageGenerationTimeout and after() work at build time", () => {
  let outDir: string;
  let result: PrerenderResult;
  const infoMessages: string[] = [];

  beforeAll(async () => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-after-build-timeout-"));
    const info = vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      infoMessages.push(args.map(String).join(" "));
    });
    try {
      // Under a basePath, the messages still name the page, not the request's
      // pathname.
      result = await prerenderFixture(
        TIMEOUT_FIXTURE,
        outDir,
        { basePath: "/docs", staticPageGenerationTimeout: 1 },
        "/docs",
      );
    } finally {
      info.mockRestore();
    }
  }, 180_000);

  afterAll(() => {
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("retries a timed-out page twice before failing it, with Next.js' messages", () => {
    expect(infoMessages.filter((message) => message.includes("/page-hangs-in-after"))).toEqual([
      "Failed to build /page-hangs-in-after (attempt 1 of 3) because it took more than 1 seconds. Retrying again shortly.",
      "Failed to build /page-hangs-in-after (attempt 2 of 3) because it took more than 1 seconds. Retrying again shortly.",
      "Failed to build /page-hangs-in-after after 3 attempts.",
    ]);
  });

  it("prerenders a page whose after() work times out only on its first attempt", () => {
    const entry = result.routes.find((r) => r.route === "/page-slow-in-after-once");
    expect(entry, JSON.stringify(entry)).toMatchObject({ status: "rendered" });
    expect(infoMessages.filter((message) => message.includes("/page-slow-in-after-once"))).toEqual([
      "Failed to build /page-slow-in-after-once (attempt 1 of 3) because it took more than 1 seconds. Retrying again shortly.",
    ]);
  });

  it("retries a later failure of a page that timed out, within the same 3 attempts", () => {
    const entry = result.routes.find((r) => r.route === "/page-slow-then-throws-in-after");
    expect(entry, JSON.stringify(entry)).toMatchObject({ status: "rendered" });
    expect(
      infoMessages.filter((message) => message.includes("/page-slow-then-throws-in-after")),
    ).toEqual([
      "Failed to build /page-slow-then-throws-in-after (attempt 1 of 3) because it took more than 1 seconds. Retrying again shortly.",
      "Failed to build /page-slow-then-throws-in-after (attempt 2 of 3). Retrying again shortly.",
    ]);
  });

  it("fails a timed-out page as fatal when its last attempt fails non-fatally", () => {
    expect(
      infoMessages.filter((message) => message.includes("/page-slow-then-unavailable")),
    ).toEqual([
      "Failed to build /page-slow-then-unavailable (attempt 1 of 3) because it took more than 1 seconds. Retrying again shortly.",
      "Failed to build /page-slow-then-unavailable (attempt 2 of 3). Retrying again shortly.",
      "Failed to build /page-slow-then-unavailable after 3 attempts.",
    ]);
    expect(result.routes.find((r) => r.route === "/page-slow-then-unavailable")).toEqual({
      route: "/page-slow-then-unavailable",
      status: "error",
      error: "RSC handler returned 500",
      fatal: true,
    });
  });

  it("fails a timed-out speculative page as fatal when its last attempt fails", () => {
    expect(
      infoMessages.filter((message) => message.includes("/speculative-page-slow-then-unavailable")),
    ).toEqual([
      "Failed to build /speculative-page-slow-then-unavailable (attempt 1 of 3) because it took more than 1 seconds. Retrying again shortly.",
      "Failed to build /speculative-page-slow-then-unavailable (attempt 2 of 3). Retrying again shortly.",
      "Failed to build /speculative-page-slow-then-unavailable after 3 attempts.",
    ]);
    expect(
      result.routes.find((r) => r.route === "/speculative-page-slow-then-unavailable"),
    ).toEqual({
      route: "/speculative-page-slow-then-unavailable",
      status: "error",
      error: "RSC handler returned 500",
      fatal: true,
    });
  });

  it("fails a static page as fatal once staticPageGenerationTimeout runs out", () => {
    expect(result.routes.find((r) => r.route === "/page-hangs-in-after")).toEqual({
      route: "/page-hangs-in-after",
      status: "error",
      error: "Failed to build /page-hangs-in-after because it took more than 1 seconds.",
      fatal: true,
    });
  });

  it("names a dynamic route's page and path in its retry messages and error, as Next.js does", () => {
    // export/utils.ts getExportPathPageKey: `<page>: <path>` when they differ.
    const pageKey = "/dynamic-page-hangs-in-after/[slug]: /dynamic-page-hangs-in-after/a";
    expect(
      infoMessages.filter((message) => message.includes("/dynamic-page-hangs-in-after")),
    ).toEqual([
      `Failed to build ${pageKey} (attempt 1 of 3) because it took more than 1 seconds. Retrying again shortly.`,
      `Failed to build ${pageKey} (attempt 2 of 3) because it took more than 1 seconds. Retrying again shortly.`,
      `Failed to build ${pageKey} after 3 attempts.`,
    ]);
    expect(result.routes.find((r) => r.route === "/dynamic-page-hangs-in-after/:slug")).toEqual({
      route: "/dynamic-page-hangs-in-after/:slug",
      status: "error",
      error: `Failed to build ${pageKey} because it took more than 1 seconds.`,
      fatal: true,
    });
  });

  it("retries a timed-out metadata route that carries the render-error header name", () => {
    expect(
      infoMessages.filter((message) => message.includes("/metadata-hangs-in-after/icon")),
    ).toEqual([
      "Failed to build /metadata-hangs-in-after/icon (attempt 1 of 3) because it took more than 1 seconds. Retrying again shortly.",
      "Failed to build /metadata-hangs-in-after/icon (attempt 2 of 3) because it took more than 1 seconds. Retrying again shortly.",
      "Failed to build /metadata-hangs-in-after/icon after 3 attempts.",
    ]);
    expect(result.routes.find((r) => r.route === "/metadata-hangs-in-after/icon")).toEqual({
      route: "/metadata-hangs-in-after/icon",
      status: "error",
      error: "Failed to build /metadata-hangs-in-after/icon because it took more than 1 seconds.",
      fatal: true,
    });
  });

  it("waits for generateStaticParams' after() work without the timeout, as Next.js does", () => {
    // build/static-paths/app.ts awaits executeAfter() with no time limit:
    // staticPageGenerationTimeout bounds a page's export, not path collection.
    const entry = result.routes.find((r) => r.route === "/params-slow-in-after/:slug");
    expect(entry, JSON.stringify(result.routes, null, 2)).toMatchObject({ status: "rendered" });
  });
});

describe("staticPageGenerationTimeout and the 404 page's after() work at build time", () => {
  let outDir: string;
  let result: PrerenderResult;

  beforeAll(async () => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-after-build-timeout-not-found-"));
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      result = await prerenderFixture(TIMEOUT_NOT_FOUND_FIXTURE, outDir, {
        staticPageGenerationTimeout: 1,
      });
    } finally {
      info.mockRestore();
    }
  }, 180_000);

  afterAll(() => {
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("fails /404 with Next.js' message naming /404, not the render's internal path", () => {
    expect(result.routes.find((r) => r.route === "/404")).toEqual({
      route: "/404",
      status: "error",
      error: "Failed to build /404 because it took more than 1 seconds.",
      fatal: true,
    });
  });
});

describe("a 404 page that times out, then throws, at build time", () => {
  let outDir: string;
  let result: PrerenderResult;
  const infoMessages: string[] = [];

  beforeAll(async () => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-after-build-timeout-not-found-throws-"));
    const info = vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      infoMessages.push(args.map(String).join(" "));
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      result = await prerenderFixture(TIMEOUT_NOT_FOUND_THROWS_FIXTURE, outDir, {
        staticPageGenerationTimeout: 1,
      });
    } finally {
      info.mockRestore();
      error.mockRestore();
    }
  }, 180_000);

  afterAll(() => {
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("retries its render errors within the 3 attempts, then fails it", () => {
    // export/worker.ts exportPageWithRetry keeps `maxAttempts = 3` after the
    // first timeout, for later ExportPageErrors too.
    expect(infoMessages.filter((message) => message.includes("/404"))).toEqual([
      "Failed to build /404 (attempt 1 of 3) because it took more than 1 seconds. Retrying again shortly.",
      "Failed to build /404 (attempt 2 of 3). Retrying again shortly.",
      "Failed to build /404 after 3 attempts.",
    ]);
    expect(result.routes.find((r) => r.route === "/404")).toEqual({
      route: "/404",
      status: "error",
      error: "RSC handler returned 500",
      fatal: true,
    });
  });
});

describe("a 404 page that times out, then redirects, at build time", () => {
  let outDir: string;
  let result: PrerenderResult;
  const infoMessages: string[] = [];

  beforeAll(async () => {
    outDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "vinext-after-build-timeout-not-found-redirect-"),
    );
    const info = vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      infoMessages.push(args.map(String).join(" "));
    });
    try {
      result = await prerenderFixture(TIMEOUT_NOT_FOUND_REDIRECT_FIXTURE, outDir, {
        staticPageGenerationTimeout: 1,
        // The build's render-error header name on every response, the redirect
        // included, doesn't make the redirect a failed render.
        async headers() {
          return [
            {
              source: "/:path*",
              headers: [{ key: VINEXT_PRERENDER_RENDER_ERROR_HEADER, value: "1" }],
            },
          ];
        },
      });
    } finally {
      info.mockRestore();
    }
  }, 180_000);

  afterAll(() => {
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("stops retrying at the redirect, and doesn't fail it", () => {
    expect(infoMessages.filter((message) => message.includes("/404"))).toEqual([
      "Failed to build /404 (attempt 1 of 3) because it took more than 1 seconds. Retrying again shortly.",
    ]);
    expect(result.routes.find((r) => r.route === "/404")).toBeUndefined();
  });
});
