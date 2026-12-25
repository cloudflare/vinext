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
import { startPrerenderProdServer } from "../packages/vinext/src/build/prerender-server-pool.js";
import { readPrerenderSecret } from "../packages/vinext/src/build/server-manifest.js";
import type { NextConfigInput } from "../packages/vinext/src/config/next-config.js";
import {
  VINEXT_PRERENDER_AFTER_DYNAMIC_HEADER,
  VINEXT_PRERENDER_AFTER_ERROR_HEADER,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
  VINEXT_PRERENDER_SECRET_HEADER,
} from "../packages/vinext/src/server/headers.js";

const FIXTURE = path.resolve(import.meta.dirname, "./fixtures/app-after-build-error");
// Every page's payload renders not-found.tsx, so its 404 case has an app of
// its own, without pages.
const NOT_FOUND_FIXTURE = path.resolve(
  import.meta.dirname,
  "./fixtures/app-after-build-error-not-found",
);
const REVALIDATE_FIXTURE = path.resolve(
  import.meta.dirname,
  "./fixtures/app-after-build-revalidate",
);
const CATCHALL_SLOT_FIXTURE = path.resolve(
  import.meta.dirname,
  "./fixtures/app-after-build-catchall-slot",
);
const USE_CACHE_TIMEOUT_FIXTURE = path.resolve(
  import.meta.dirname,
  "./fixtures/app-after-build-use-cache-timeout",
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
  onProgress?: (update: { route: string }) => void,
): Promise<PrerenderResult & { rscBundlePath: string }> {
  const rscBundlePath = await buildAppFixture(fixture, nextConfig);
  const { prerenderApp } = await import("../packages/vinext/src/build/prerender.js");
  const { appRouter } = await import("../packages/vinext/src/routing/app-router.js");
  const { resolveNextConfig } = await import("../packages/vinext/src/config/next-config.js");
  const { scanMetadataFiles } = await import("../packages/vinext/src/server/metadata-routes.js");
  const result = await prerenderApp({
    mode: "default",
    rscBundlePath,
    routes: await appRouter(path.join(fixture, "app")),
    metadataRoutes: scanMetadataFiles(path.join(fixture, "app")),
    outDir,
    config: await resolveNextConfig(basePath === undefined ? {} : { basePath }),
    onProgress,
  });
  return { ...result, rscBundlePath };
}

describe("after() errors at build time fail the build", () => {
  let outDir: string;
  let result: PrerenderResult & { rscBundlePath: string };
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
        return {
          // The build gets a public file for this page's path, which the
          // prerender server serves from the response's static-file signal.
          beforeFiles: [
            { source: "/rewrite-to-public", destination: "/after-build-public.txt" },
            // And an image for this one, from the image optimization signal.
            {
              source: "/rewrite-to-image",
              destination: "/_next/image?url=%2Fafter-build-image.png&w=64&q=75",
            },
          ],
          afterFiles: [
            { source: "/rewrite-overlap/aliased", destination: "/rewrite-overlap/target" },
          ],
          fallback: [],
        };
      },
      async headers() {
        return [
          {
            source: "/page-after-succeeds",
            headers: [{ key: VINEXT_PRERENDER_AFTER_ERROR_HEADER, value: "spoofed" }],
          },
          // Nor a page path rewritten to the image endpoint, whose config
          // headers travel in the image optimization signal.
          {
            source: "/rewrite-to-image",
            headers: [
              { key: VINEXT_PRERENDER_AFTER_ERROR_HEADER, value: "spoofed" },
              { key: VINEXT_PRERENDER_AFTER_DYNAMIC_HEADER, value: "1" },
            ],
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
    // Its dynamic API runs only inside Suspense, after the shell: Next.js'
    // exportAppPage still awaits executeAfter() before it leaves the page
    // dynamic (export/routes/app-page.ts).
    "/late-dynamic-page-throws-in-after",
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

  it("serves the public file a rewrite routes a page's path to", () => {
    const entry = result.routes.find((r) => r.route === "/rewrite-to-public");
    expect(entry, JSON.stringify(entry)).toMatchObject({ status: "rendered" });
    // Rebuilding the response for its after() work must keep its static-file
    // signal, or the prerender server answers with an empty body.
    expect(fs.readFileSync(path.join(outDir, "rewrite-to-public.html"), "utf8")).toBe(
      "Public file a beforeFiles rewrite serves\n",
    );
  });

  it("serves the image a rewrite routes a page's path to the image endpoint for", async () => {
    // Rebuilding the response for its after() work must keep its image
    // optimization signal, or the prerender server answers the build's
    // request with the endpoint's redirect carrier instead of the image. (The
    // build leaves this page to runtime either way: its RSC request is
    // rewritten to the endpoint with the `_rsc` param, an invalid query.)
    const serverDir = path.dirname(result.rscBundlePath);
    const secret = readPrerenderSecret(serverDir);
    expect(secret).toBeTruthy();
    const server = await startPrerenderProdServer(path.dirname(serverDir), {
      rscEntryPath: result.rscBundlePath,
      serverDir,
    });
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/rewrite-to-image`, {
        headers: { [VINEXT_PRERENDER_SECRET_HEADER]: secret! },
        redirect: "manual",
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
      // Only the runner reports an after() outcome: the next.config headers
      // with the build's after-result names, which the signal carries, are
      // dropped from the image too.
      expect(response.headers.has(VINEXT_PRERENDER_AFTER_ERROR_HEADER)).toBe(false);
      expect(response.headers.has(VINEXT_PRERENDER_AFTER_DYNAMIC_HEADER)).toBe(false);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(
        fs.readFileSync(path.join(FIXTURE, "public", "after-build-image.png")),
      );
    } finally {
      await server.close();
    }
    // So the spoofed after-error header doesn't fail the route.
    expect(result.routes.find((r) => r.route === "/rewrite-to-image")).toEqual({
      route: "/rewrite-to-image",
      status: "skipped",
      reason: "dynamic",
    });
  });

  it("leaves a dynamic page whose after() work throws dynamic, still running and logging that work", async () => {
    expect(result.routes.find((r) => r.route === "/dynamic-page-throws-in-after")).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
    // Its dynamic API ran in the shell, so the build doesn't wait for its
    // after() work, which runs once the body closes, as before the build
    // waited for after() work.
    await vi.waitFor(() => {
      expect(
        errorMessages.some(
          (message) =>
            message.startsWith("[vinext] after() task failed:") &&
            message.includes('after on route "/dynamic-page-throws-in-after"'),
        ),
      ).toBe(true);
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

// Next.js' AfterContext runs after() callbacks under withExecuteRevalidates()
// (server/after/after-context.ts), so executeAfter() also waits for the cache
// invalidations they queue. The build's data cache is a no-op handler, so the
// CDN adapter's purge is the work there is to wait for.
describe("after() cache invalidations at build time", () => {
  const CDN_CACHE_ADAPTER_KEY = Symbol.for("vinext.cdnCacheAdapter");
  const globals = globalThis as unknown as Record<PropertyKey, unknown>;
  const purgedTags: string[] = [];
  let purgedBeforeRouteFinished: boolean | undefined;
  let outDir: string;
  let result: PrerenderResult;

  beforeAll(async () => {
    const { DefaultCdnCacheAdapter } = await import("../packages/vinext/src/shims/cdn-cache.js");
    // The prerender server runs in this process and uses this adapter.
    globals[CDN_CACHE_ADAPTER_KEY] = new (class extends DefaultCdnCacheAdapter {
      override async revalidateTag(tags: string | string[]): Promise<void> {
        // Long enough for the route to finish first if the build didn't wait.
        await new Promise((resolve) => setTimeout(resolve, 500));
        purgedTags.push(...[tags].flat());
      }
    })();
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-after-build-revalidate-"));
    result = await prerenderFixture(REVALIDATE_FIXTURE, outDir, undefined, undefined, (update) => {
      if (update.route === "/revalidates-in-after") {
        purgedBeforeRouteFinished = purgedTags.some((tag) =>
          tag.includes("after-build-revalidate"),
        );
      }
    });
  }, 180_000);

  afterAll(() => {
    delete globals[CDN_CACHE_ADAPTER_KEY];
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("waits for the invalidations an after() callback queues before it uses the page", () => {
    expect(result.routes.find((r) => r.route === "/revalidates-in-after")).toMatchObject({
      status: "rendered",
    });
    expect(purgedBeforeRouteFinished).toBe(true);
  });
});

// A "use cache" fill that times out fails the page's render. Next.js' export
// throws that error before it awaits executeAfter() (export/routes/app-page.ts),
// so the page fails with it and the build doesn't wait for its after() work.
describe('after() work of a page whose "use cache" fill times out at build time', () => {
  let outDir: string;
  let result: PrerenderResult;

  beforeAll(async () => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-after-build-use-cache-timeout-"));
    // beforeAll would time out if the build waited for the page's after()
    // work, which never settles.
    result = await prerenderFixture(USE_CACHE_TIMEOUT_FIXTURE, outDir, {
      cacheComponents: true,
      experimental: { useCacheTimeout: 2 },
    });
  }, 120_000);

  afterAll(() => {
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("fails the page with its render error, without waiting for its after() work", () => {
    const entry = result.routes.find((r) => r.route === "/after-hangs");
    expect(entry, JSON.stringify(result.routes, null, 2)).toMatchObject({
      status: "error",
      fatal: true,
    });
  });
});

// `/baz` has only a slot page, so its children slot falls through to the
// sibling catch-all page, as in Next.js' parallel-routes-catchall test
// ("explicit slot but no page"). Next.js' normalizeCatchAllRoutes
// (server/lib/router-utils/normalize-catchall-routes.ts) adds
// `/[...catchAll]/page` to `/baz`'s app paths, so its loader tree renders the
// catch-all's folder with its layout, whose force-dynamic leaves `/baz`
// dynamic: the build never runs the page's after() work.
describe("after() work of a slot-only route whose children fall through to a catch-all", () => {
  let outDir: string;
  let result: PrerenderResult;
  // The prerender server runs in this process: an after() task it ran without
  // waiting for would be logged here.
  const errorMessages: string[] = [];
  const consoleError = vi.spyOn(console, "error");

  beforeAll(async () => {
    consoleError.mockImplementation((...args: unknown[]) => {
      errorMessages.push(args.map(String).join(" "));
    });
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-after-build-catchall-slot-"));
    result = await prerenderFixture(CATCHALL_SLOT_FIXTURE, outDir);
  }, 180_000);

  afterAll(() => {
    consoleError.mockRestore();
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("drops the after() work of /baz, which its catch-all layout leaves dynamic", () => {
    const entry = result.routes.find((r) => r.route === "/baz");
    expect(entry, JSON.stringify(result.routes, null, 2)).toBeDefined();
    expect(entry, JSON.stringify(result.routes, null, 2)).not.toMatchObject({ status: "error" });
    expect(errorMessages.filter((message) => message.includes('on route "/baz"'))).toEqual([]);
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
describe("after() work of the 404 page under a force-dynamic root layout at build time", () => {
  let outDir: string;
  let result: PrerenderResult;

  beforeAll(async () => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-after-build-not-found-force-dynamic-"));
    result = await prerenderFixture(
      path.resolve(import.meta.dirname, "./fixtures/app-after-build-error-not-found-force-dynamic"),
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

// An edge root layout leaves its pages dynamic, but not /_not-found: its page
// file is Next.js' built-in one (build/route-discovery.ts), which inherits
// nothing from the app's layouts (build/get-static-info-including-layouts.ts),
// so the build prerenders it, runs its after() work and fails on its error.
describe("after() errors in the 404 page under an edge root layout at build time fail the build", () => {
  let outDir: string;
  let result: PrerenderResult;

  beforeAll(async () => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-after-build-not-found-edge-"));
    result = await prerenderFixture(
      path.resolve(import.meta.dirname, "./fixtures/app-after-build-error-not-found-edge"),
      outDir,
    );
  }, 180_000);

  afterAll(() => {
    if (outDir) fs.rmSync(outDir, { recursive: true, force: true });
  });

  it("fails /404 as fatal, leaving the edge page dynamic", () => {
    const entry = result.routes.find((r) => r.route === "/404");
    expect(entry, JSON.stringify(result.routes, null, 2)).toMatchObject({
      status: "error",
      fatal: true,
    });
    if (entry?.status === "error") {
      expect(entry.error).toBe('My cool error thrown inside after on route "/_not-found"');
    }
    expect(result.routes.find((r) => r.route === "/")).toMatchObject({
      status: "skipped",
      reason: "dynamic",
    });
  });
});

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
