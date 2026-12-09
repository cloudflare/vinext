/**
 * Tests for seeding the memory cache from pre-rendered routes.
 *
 * Verifies that seedMemoryCacheFromPrerender() reads vinext-prerender.json
 * and the corresponding HTML/RSC files from disk, then populates the
 * CacheHandler so pre-rendered pages are served as cache HITs on first request.
 */
import { describe, it, expect, beforeEach, afterEach } from "vite-plus/test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  MemoryCacheHandler,
  setCacheHandler,
  getCacheHandler,
  revalidatePath,
  type CacheHandler,
  type CacheHandlerValue,
  type IncrementalCacheValue,
} from "../packages/vinext/src/shims/cache.js";
import type { CachedAppPageValue } from "../packages/vinext/src/shims/cache-handler.js";
import { _drainPendingRevalidations } from "../packages/vinext/src/shims/cache-request-state.js";
import {
  appIsrCacheKey,
  appIsrFallbackShellKey,
  appIsrStaticShellRscKey,
  pagesIsrCacheKey,
} from "../packages/vinext/src/server/isr-cache.js";
import {
  getRenderedConcreteUrlPathsForRoute,
  isPrerenderedAppRoutePattern,
  setPrerenderedAppRoutePatterns,
} from "../packages/vinext/src/server/pregenerated-concrete-paths.js";
import { seedMemoryCacheFromPrerender } from "../packages/vinext/src/server/seed-cache.js";
import { hasSeededPrerenderedPages } from "../packages/vinext/src/server/seeded-prerendered-pages.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function createTempServerDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vinext-seed-cache-"));
}

/**
 * Write a vinext-prerender.json manifest and corresponding pre-rendered files
 * to a temporary directory structure matching the production build layout.
 */
function setupPrerenderFixture(
  serverDir: string,
  manifest: { buildId: string; trailingSlash?: boolean; routes: unknown[] },
  files: Record<string, string>,
): void {
  fs.writeFileSync(
    path.join(serverDir, "vinext-prerender.json"),
    JSON.stringify(manifest, null, 2),
    "utf-8",
  );

  const prerenderDir = path.join(serverDir, "prerendered-routes");
  for (const [filePath, content] of Object.entries(files)) {
    const fullPath = path.join(prerenderDir, filePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, "utf-8");
  }
}

/**
 * Write raw content to vinext-prerender.json (for corrupt manifest tests).
 */
function writeRawManifest(serverDir: string, content: string): void {
  fs.writeFileSync(path.join(serverDir, "vinext-prerender.json"), content, "utf-8");
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("seedMemoryCacheFromPrerender", () => {
  let serverDir: string;

  beforeEach(() => {
    serverDir = createTempServerDir();
    setCacheHandler(new MemoryCacheHandler());
  });

  afterEach(() => {
    fs.rmSync(serverDir, { recursive: true, force: true });
    setPrerenderedAppRoutePatterns(null);
  });

  // ── App Router ISR routes ─────────────────────────────────────────────────

  it("seeds App Router ISR routes with HTML and RSC entries", async () => {
    const buildId = "test-build-001";
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [{ route: "/about", status: "rendered", revalidate: 60, router: "app" }],
      },
      {
        "about.html": "<html><body>About page</body></html>",
        "about.rsc": "RSC payload for about",
      },
    );

    await seedMemoryCacheFromPrerender(serverDir);

    const htmlKey = appIsrCacheKey("/about", "html", buildId);
    const htmlEntry = await getCacheHandler().get(htmlKey);
    expect(htmlEntry).not.toBeNull();
    const htmlValue = htmlEntry?.value;
    expect(htmlValue).not.toBeNull();
    expect(htmlValue?.kind).toBe("APP_PAGE");
    if (htmlValue?.kind === "APP_PAGE") {
      expect(htmlValue.html).toBe("<html><body>About page</body></html>");
    }

    const rscKey = appIsrCacheKey("/about", "rsc", buildId);
    const rscEntry = await getCacheHandler().get(rscKey);
    expect(rscEntry).not.toBeNull();
    const rscValue = rscEntry?.value;
    expect(rscValue).not.toBeNull();
    expect(rscValue?.kind).toBe("APP_PAGE");
    if (rscValue?.kind === "APP_PAGE") {
      expect(rscValue.rscData).toBeDefined();
      const rscText = new TextDecoder().decode(rscValue.rscData!);
      expect(rscText).toBe("RSC payload for about");
    }
  });

  it("seeds prerendered metadata responses as App Route entries", async () => {
    const buildId = "metadata-build";
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [
          {
            route: "/robots.txt",
            status: "rendered",
            revalidate: 900,
            expire: 3600,
            stale: 300,
            router: "metadata",
            headers: {
              "content-type": "text/plain",
              "x-vinext-metadata-route-cache": "1",
            },
            responseStatus: 200,
          },
        ],
      },
      { "robots.txt.route": "User-Agent: *\nAllow: /buildtime\n" },
    );

    expect(await seedMemoryCacheFromPrerender(serverDir)).toBe(1);
    const entry = await getCacheHandler().get(appIsrCacheKey("/robots.txt", "route", buildId));
    expect(entry?.value?.kind).toBe("APP_ROUTE");
    expect(entry?.cacheControl).toEqual({ revalidate: 900, expire: 3600, stale: 300 });
    if (entry?.value?.kind === "APP_ROUTE") {
      expect(new TextDecoder().decode(entry.value.body)).toContain("/buildtime");
      expect(entry.value.headers["content-type"]).toBe("text/plain");
    }
  });

  it("does not seed invalid metadata client stale times", async () => {
    const policies: Array<{ cacheControl?: { stale?: number } }> = [];
    setupPrerenderFixture(
      serverDir,
      {
        buildId: "metadata-invalid-stale-build",
        routes: [
          {
            route: "/robots.txt",
            status: "rendered",
            revalidate: 900,
            stale: -1,
            router: "metadata",
            responseStatus: 200,
          },
        ],
      },
      { "robots.txt.route": "User-Agent: *\nAllow: /\n" },
    );

    await seedMemoryCacheFromPrerender(serverDir, {
      async writeAppRouteEntry(_key, _data, policy) {
        policies.push(policy);
      },
    });

    expect(policies).toHaveLength(1);
    expect(policies[0].cacheControl).toEqual({ revalidate: 900 });
  });

  it("does not seed metadata responses with zero revalidate", async () => {
    let writes = 0;
    setupPrerenderFixture(
      serverDir,
      {
        buildId: "metadata-zero-revalidate-build",
        routes: [
          {
            route: "/robots.txt",
            status: "rendered",
            revalidate: 0,
            router: "metadata",
            responseStatus: 200,
          },
        ],
      },
      { "robots.txt.route": "User-Agent: *\nAllow: /\n" },
    );

    const seeded = await seedMemoryCacheFromPrerender(serverDir, {
      async writeAppRouteEntry() {
        writes++;
      },
    });

    expect(seeded).toBe(0);
    expect(writes).toBe(0);
  });

  it("normalizes metadata keys and preserves route and user invalidation tags", async () => {
    const writes: Array<{ key: string; policy: { tags?: string[] } }> = [];
    setupPrerenderFixture(
      serverDir,
      {
        buildId: "metadata-encoded-build",
        routes: [
          {
            route: "/products/sitemap.xml",
            path: "/products/sitemap/hello%20world.xml",
            routeSegments: ["products"],
            status: "rendered",
            revalidate: 900,
            router: "metadata",
            headers: {
              "content-type": "application/xml",
              "x-vinext-metadata-route-cache": "1",
            },
            tags: ["metadata-user-tag"],
          },
        ],
      },
      {
        "products/sitemap/hello%20world.xml.route": '<?xml version="1.0"?><urlset></urlset>',
      },
    );

    await seedMemoryCacheFromPrerender(serverDir, {
      buildAppRouteKey(pathname) {
        return `metadata:${pathname}`;
      },
      async writeAppRouteEntry(key, _data, policy) {
        writes.push({ key, policy });
      },
    });

    expect(writes).toHaveLength(1);
    expect(writes[0].key).toBe("metadata:/products/sitemap/hello world.xml");
    expect(writes[0].policy.tags).toEqual(
      expect.arrayContaining([
        "/products/sitemap/hello world.xml",
        "_N_T_/products/sitemap/hello world.xml",
        "_N_T_/layout",
        "_N_T_/products/route",
        "metadata-user-tag",
      ]),
    );
  });

  // A build prerender that reads the query is skipped as dynamic, so Next.js
  // serves a seeded page to every query. The seeded entries say so, as the
  // Cloudflare Static Assets adapter's do, since they carry no render
  // observation to prove it (app-page-cache.ts reads either).
  it("marks seeded App Router entries as prerendered, so they serve every query", async () => {
    const buildId = "test-build-prerendered";
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [{ route: "/static", status: "rendered", revalidate: false, router: "app" }],
      },
      {
        "static.html": "<html><body>Static</body></html>",
        "static.rsc": "RSC payload",
      },
    );

    await seedMemoryCacheFromPrerender(serverDir);

    for (const kind of ["html", "rsc"] as const) {
      const entry = await getCacheHandler().get(appIsrCacheKey("/static", kind, buildId));
      expect(entry?.value).toMatchObject({ kind: "APP_PAGE", prerendered: true });
    }
  });

  it("replays prerendered App Router Link headers", async () => {
    const buildId = "test-build-link-header";
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [
          {
            route: "/preloads",
            status: "rendered",
            revalidate: false,
            router: "app",
            headers: { link: "</font.woff2>; rel=preload; as=font" },
          },
        ],
      },
      {
        "preloads.html": "<html><body>Preloads</body></html>",
        "preloads.rsc": "RSC payload",
      },
    );

    await seedMemoryCacheFromPrerender(serverDir);

    const htmlKey = appIsrCacheKey("/preloads", "html", buildId);
    const htmlEntry = await getCacheHandler().get(htmlKey);
    expect(htmlEntry?.value).toMatchObject({
      kind: "APP_PAGE",
      headers: { link: "</font.woff2>; rel=preload; as=font" },
    });
  });

  // As in Next.js, a page's special error that escaped the shell is seeded
  // with its status, and a redirect with its location, on both entries.
  it.each([
    { status: 404, headers: undefined },
    { status: 307, headers: { location: "/target" } },
  ])("seeds a prerendered $status special error on both entries", async ({ status, headers }) => {
    const buildId = `test-build-special-error-${status}`;
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [
          {
            route: "/special-error",
            status: "rendered",
            revalidate: 60,
            router: "app",
            responseStatus: status,
            ...(headers ? { headers } : {}),
          },
        ],
      },
      {
        "special-error.html": headers ? "" : "<html><body>not found</body></html>",
        "special-error.rsc": "RSC payload with digest",
      },
    );

    await seedMemoryCacheFromPrerender(serverDir);

    for (const kind of ["html", "rsc"] as const) {
      const entry = await getCacheHandler().get(appIsrCacheKey("/special-error", kind, buildId));
      expect(entry?.value).toMatchObject({ kind: "APP_PAGE", status, headers });
    }
  });

  it("seeds the index route correctly", async () => {
    const buildId = "test-build-002";
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [{ route: "/", status: "rendered", revalidate: 30, router: "app" }],
      },
      {
        "index.html": "<html><body>Home</body></html>",
        "index.rsc": "RSC payload for index",
      },
    );

    await seedMemoryCacheFromPrerender(serverDir);

    const htmlKey = appIsrCacheKey("/", "html", buildId);
    const htmlEntry = await getCacheHandler().get(htmlKey);
    expect(htmlEntry).not.toBeNull();
    expect(htmlEntry?.value?.kind).toBe("APP_PAGE");
  });

  it("seeds dynamic routes using their concrete path", async () => {
    const buildId = "test-build-003";
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [
          {
            route: "/blog/:slug",
            status: "rendered",
            revalidate: 120,
            path: "/blog/hello-world",
            router: "app",
          },
        ],
      },
      {
        "blog/hello-world.html": "<html><body>Blog post</body></html>",
        "blog/hello-world.rsc": "RSC blog payload",
      },
    );

    await seedMemoryCacheFromPrerender(serverDir);

    const htmlKey = appIsrCacheKey("/blog/hello-world", "html", buildId);
    const htmlEntry = await getCacheHandler().get(htmlKey);
    expect(htmlEntry).not.toBeNull();
    expect(htmlEntry?.value?.kind).toBe("APP_PAGE");
  });

  it("seeds encoded dynamic App Router paths under the runtime-normalized cache key", async () => {
    const buildId = "encoded-path-test";
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [
          {
            route: "/:id",
            status: "rendered",
            revalidate: false,
            path: "/sticks%20%26%20stones",
            router: "app",
          },
        ],
      },
      {
        "sticks%20%26%20stones.html":
          "<html><body>params.id is sticks%20%26%20stones</body></html>",
        "sticks%20%26%20stones.rsc": "RSC encoded payload",
      },
    );

    await seedMemoryCacheFromPrerender(serverDir);

    const htmlKey = appIsrCacheKey("/sticks & stones", "html", buildId);
    const htmlEntry = await getCacheHandler().get(htmlKey);
    expect(htmlEntry).not.toBeNull();
    if (htmlEntry?.value?.kind === "APP_PAGE") {
      expect(htmlEntry.value.html).toBe(
        "<html><body>params.id is sticks%20%26%20stones</body></html>",
      );
    }

    const staleEncodedKey = appIsrCacheKey("/sticks%20%26%20stones", "html", buildId);
    expect(await getCacheHandler().get(staleEncodedKey)).toBeNull();
  });

  // ── Return value ──────────────────────────────────────────────────────────

  it("returns the number of seeded routes", async () => {
    setupPrerenderFixture(
      serverDir,
      {
        buildId: "count-test",
        routes: [
          { route: "/a", status: "rendered", revalidate: 60, router: "app" },
          { route: "/b", status: "rendered", revalidate: 60, router: "app" },
          { route: "/c", status: "skipped", reason: "ssr" },
        ],
      },
      {
        "a.html": "<html>A</html>",
        "a.rsc": "RSC a",
        "b.html": "<html>B</html>",
        "b.rsc": "RSC b",
      },
    );

    const count = await seedMemoryCacheFromPrerender(serverDir);
    expect(count).toBe(2);
  });

  it("returns 0 when no manifest exists", async () => {
    const count = await seedMemoryCacheFromPrerender(serverDir);
    expect(count).toBe(0);
  });

  it("preserves legacy revalidate context while writing cache-control metadata", async () => {
    const contexts: Record<string, unknown>[] = [];
    const handler: CacheHandler = {
      async get(): Promise<CacheHandlerValue | null> {
        return null;
      },
      async set(
        _key: string,
        _data: IncrementalCacheValue | null,
        ctx?: Record<string, unknown>,
      ): Promise<void> {
        contexts.push(ctx ?? {});
      },
      async revalidateTag(): Promise<void> {
        // not used by this test
      },
    };
    setCacheHandler(handler);

    setupPrerenderFixture(
      serverDir,
      {
        buildId: "seed-context-test",
        routes: [{ route: "/isr", status: "rendered", revalidate: 60, expire: 300, router: "app" }],
      },
      {
        "isr.html": "<html>ISR</html>",
        "isr.rsc": "RSC isr",
      },
    );

    await seedMemoryCacheFromPrerender(serverDir);

    // Path-derived implicit tags are attached so revalidatePath('/isr') can
    // invalidate seeded entries — see #1486.
    const expectedTags = [
      "/isr",
      "_N_T_/isr",
      "_N_T_/layout",
      "_N_T_/isr/layout",
      "_N_T_/isr/page",
    ];
    expect(contexts).toEqual([
      { cacheControl: { revalidate: 60, expire: 300 }, revalidate: 60, tags: expectedTags },
      { cacheControl: { revalidate: 60, expire: 300 }, revalidate: 60, tags: expectedTags },
    ]);
  });

  it("can write through an injected app page cache writer", async () => {
    const writes: {
      key: string;
      metadata: { expireSeconds?: number; revalidateSeconds?: number; tags?: string[] };
      valueKind: string;
    }[] = [];

    setupPrerenderFixture(
      serverDir,
      {
        buildId: "seed-injected-writer-test",
        routes: [{ route: "/isr", status: "rendered", revalidate: 60, expire: 300, router: "app" }],
      },
      {
        "isr.html": "<html>ISR</html>",
        "isr.rsc": "RSC isr",
      },
    );

    await seedMemoryCacheFromPrerender(serverDir, {
      async writeAppPageEntry(key, data, metadata): Promise<void> {
        writes.push({ key, metadata, valueKind: data.kind });
      },
    });

    // Path-derived implicit tags so revalidatePath('/isr') can invalidate
    // these entries — see #1486.
    const expectedTags = [
      "/isr",
      "_N_T_/isr",
      "_N_T_/layout",
      "_N_T_/isr/layout",
      "_N_T_/isr/page",
    ];
    expect(writes).toEqual([
      {
        key: appIsrCacheKey("/isr", "html", "seed-injected-writer-test"),
        metadata: { expireSeconds: 300, revalidateSeconds: 60, tags: expectedTags },
        valueKind: "APP_PAGE",
      },
      {
        key: appIsrCacheKey("/isr", "rsc", "seed-injected-writer-test"),
        metadata: { expireSeconds: 300, revalidateSeconds: 60, tags: expectedTags },
        valueKind: "APP_PAGE",
      },
    ]);
  });

  it("seeds the prerender's client stale time onto both artifacts", async () => {
    // A prerendered page's `cacheLife` resolves before the artifact is written,
    // so the seeded entry can carry the claim. Without it, a page served from
    // the seed would be reusable for the configured staleTimes default while an
    // identical runtime-rendered entry honored `cacheLife`.
    const writes: { key: string; staleSeconds?: number }[] = [];

    setupPrerenderFixture(
      serverDir,
      {
        buildId: "seed-stale-test",
        routes: [
          {
            route: "/isr",
            status: "rendered",
            revalidate: 60,
            expire: 300,
            stale: 30,
            router: "app",
          },
        ],
      },
      {
        "isr.html": "<html>ISR</html>",
        "isr.rsc": "RSC isr",
      },
    );

    await seedMemoryCacheFromPrerender(serverDir, {
      async writeAppPageEntry(key, _data, metadata): Promise<void> {
        writes.push({ key, staleSeconds: metadata.staleSeconds });
      },
    });

    expect(writes).toEqual([
      { key: appIsrCacheKey("/isr", "html", "seed-stale-test"), staleSeconds: 30 },
      { key: appIsrCacheKey("/isr", "rsc", "seed-stale-test"), staleSeconds: 30 },
    ]);
  });

  it("can use injected runtime app page cache key builders", async () => {
    const keys: string[] = [];

    setupPrerenderFixture(
      serverDir,
      {
        buildId: "manifest-build-id",
        routes: [{ route: "/isr", status: "rendered", revalidate: 60, router: "app" }],
      },
      {
        "isr.html": "<html>ISR</html>",
        "isr.rsc": "RSC isr",
      },
    );

    await seedMemoryCacheFromPrerender(serverDir, {
      buildAppPageHtmlKey(pathname) {
        return `runtime-build:${pathname}:html`;
      },
      buildAppPageRscKey(pathname) {
        return `runtime-build:${pathname}:rsc`;
      },
      async writeAppPageEntry(key): Promise<void> {
        keys.push(key);
      },
    });

    expect(keys).toEqual(["runtime-build:/isr:html", "runtime-build:/isr:rsc"]);
  });

  // ── revalidatePath invalidation of seeded entries (#1486) ─────────────────

  it("revalidatePath invalidates seeded HTML and RSC entries", async () => {
    const buildId = "revalidate-seeded-test";
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [{ route: "/posts", status: "rendered", revalidate: 60, router: "app" }],
      },
      {
        "posts.html": "<html>Posts (seeded)</html>",
        "posts.rsc": "RSC posts seeded",
      },
    );

    await seedMemoryCacheFromPrerender(serverDir);

    const htmlKey = appIsrCacheKey("/posts", "html", buildId);
    const rscKey = appIsrCacheKey("/posts", "rsc", buildId);

    // Sanity: both seeded entries are present before revalidation.
    expect(await getCacheHandler().get(htmlKey)).not.toBeNull();
    expect(await getCacheHandler().get(rscKey)).not.toBeNull();

    // revalidatePath should invalidate both seeded artifacts.
    await Promise.resolve(revalidatePath("/posts"));

    expect(await getCacheHandler().get(htmlKey)).toBeNull();
    expect(await getCacheHandler().get(rscKey)).toBeNull();
  });

  it("user cache tags from the prerender manifest invalidate seeded entries", async () => {
    const buildId = "revalidate-seeded-user-tag-test";
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [
          {
            route: "/update-tag-test",
            status: "rendered",
            revalidate: false,
            router: "app",
            tags: ["test-update-tag"],
          },
        ],
      },
      {
        "update-tag-test.html": "<html>Seeded data</html>",
        "update-tag-test.rsc": "RSC seeded data",
      },
    );

    await seedMemoryCacheFromPrerender(serverDir);

    const htmlKey = appIsrCacheKey("/update-tag-test", "html", buildId);
    const rscKey = appIsrCacheKey("/update-tag-test", "rsc", buildId);
    expect(await getCacheHandler().get(htmlKey)).not.toBeNull();
    expect(await getCacheHandler().get(rscKey)).not.toBeNull();

    await getCacheHandler().revalidateTag("test-update-tag");

    expect(await getCacheHandler().get(htmlKey)).toBeNull();
    expect(await getCacheHandler().get(rscKey)).toBeNull();
  });

  // ── Static routes (revalidate: false) ─────────────────────────────────────

  it("seeds static routes (revalidate: false) with no expiry", async () => {
    const buildId = "test-build-004";
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [{ route: "/static", status: "rendered", revalidate: false, router: "app" }],
      },
      {
        "static.html": "<html><body>Static page</body></html>",
        "static.rsc": "RSC static payload",
      },
    );

    await seedMemoryCacheFromPrerender(serverDir);

    const htmlKey = appIsrCacheKey("/static", "html", buildId);
    const htmlEntry = await getCacheHandler().get(htmlKey);
    expect(htmlEntry).not.toBeNull();
    expect(htmlEntry?.cacheState).toBeUndefined();
  });

  // ── Skipped and errored routes ────────────────────────────────────────────

  it("does not seed skipped routes", async () => {
    const buildId = "test-build-005";
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [
          { route: "/ssr-page", status: "skipped", reason: "ssr" },
          { route: "/about", status: "rendered", revalidate: 60, router: "app" },
        ],
      },
      {
        "about.html": "<html><body>About</body></html>",
        "about.rsc": "RSC about",
      },
    );

    await seedMemoryCacheFromPrerender(serverDir);

    const skippedKey = appIsrCacheKey("/ssr-page", "html", buildId);
    expect(await getCacheHandler().get(skippedKey)).toBeNull();

    const aboutKey = appIsrCacheKey("/about", "html", buildId);
    expect(await getCacheHandler().get(aboutKey)).not.toBeNull();
  });

  // Next.js buffers a MISS only for a route its prerender manifest lists, by
  // route pattern (`isSSG`), so seeding records the App routes the build
  // generated statically, and forgets them without a manifest.
  // Like Next.js, which stores a partially static route's HTML and `postponed`
  // state, a dynamic Cache Components path's own shell is seeded under its own
  // key, where a request finds and resumes a path's own shell, with the
  // status of the special error it renders.
  it.each([
    { name: "a dynamic path", responseStatus: undefined },
    { name: "a notFound() shell with a dynamic hole", responseStatus: 404 },
  ])("seeds $name's own shell with its postponed state", async ({ responseStatus }) => {
    const {
      formatAppPprShellState,
      isAppPprDynamicFallbackShellHtml,
      markAppPprDynamicFallbackShellHtml,
      parseAppPprShellState,
    } = await import("../packages/vinext/src/server/app-ppr-fallback-shell.js");
    const shellHtml = markAppPprDynamicFallbackShellHtml(
      "<!DOCTYPE html><html><body>shell</body></html>",
    );
    const postponed = formatAppPprShellState({
      prelude: true,
      postponed: { replayNodes: [] },
      resumeDataCache: null,
      generated: null,
    });
    setupPrerenderFixture(
      serverDir,
      {
        buildId: "test-build-own-shell",
        routes: [
          {
            route: "/live/:id",
            path: "/live/1",
            status: "skipped",
            reason: "dynamic",
            postponedShell: {
              revalidate: 60,
              ...(responseStatus ? { responseStatus } : {}),
            },
          },
        ],
      },
      { "live/1.html": shellHtml, "live/1.postponed": postponed },
    );
    const shellWrites: Array<[string, CachedAppPageValue]> = [];
    const pageWrites: string[] = [];

    const count = await seedMemoryCacheFromPrerender(serverDir, {
      writeAppPageEntry: async (key) => {
        pageWrites.push(key);
      },
      writeAppPageFallbackShellEntry: async (key, value) => {
        shellWrites.push([key, value]);
      },
    });

    expect(count).toBe(1);
    // Never a complete page: its requests resume the shell.
    expect(pageWrites).toEqual([]);
    expect(shellWrites).toHaveLength(1);
    const [key, value] = shellWrites[0]!;
    expect(key).toBe(appIsrCacheKey("/live/1", "html", "test-build-own-shell"));
    expect(value).toMatchObject({ html: shellHtml, postponed, status: responseStatus });
    expect(isAppPprDynamicFallbackShellHtml(value.html)).toBe(true);
    expect(parseAppPprShellState(value.postponed)?.postponed).toEqual({ replayNodes: [] });
  });

  it("records the App route patterns the build generated statically", async () => {
    setupPrerenderFixture(
      serverDir,
      {
        buildId: "test-build-static-routes",
        routes: [
          { route: "/about", status: "rendered", revalidate: 60, router: "app" },
          {
            route: "/blog/:slug",
            path: "/blog/post-a",
            status: "rendered",
            revalidate: 60,
            router: "app",
          },
          { route: "/feed", status: "skipped", reason: "dynamic" },
          { route: "/empty/:id", status: "skipped", reason: "empty-static-params" },
        ],
      },
      {
        "about.html": "<html><body>About</body></html>",
        "blog/post-a.html": "<html><body>Post A</body></html>",
      },
    );

    await seedMemoryCacheFromPrerender(serverDir);
    expect(isPrerenderedAppRoutePattern("/about")).toBe(true);
    expect(isPrerenderedAppRoutePattern("/blog/:slug")).toBe(true);
    expect(isPrerenderedAppRoutePattern("/empty/:id")).toBe(true);
    expect(isPrerenderedAppRoutePattern("/feed")).toBe(false);

    fs.rmSync(path.join(serverDir, "vinext-prerender.json"));
    await seedMemoryCacheFromPrerender(serverDir);
    expect(isPrerenderedAppRoutePattern("/about")).toBeUndefined();
  });

  it("does not seed errored routes", async () => {
    const buildId = "test-build-006";
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [{ route: "/broken", status: "error", error: "render failed" }],
      },
      {},
    );

    const count = await seedMemoryCacheFromPrerender(serverDir);
    expect(count).toBe(0);
  });

  // ── Multiple routes ───────────────────────────────────────────────────────

  it("seeds multiple routes in one pass", async () => {
    const buildId = "test-build-007";
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [
          { route: "/", status: "rendered", revalidate: 30, router: "app" },
          { route: "/about", status: "rendered", revalidate: 60, router: "app" },
          {
            route: "/blog/:slug",
            status: "rendered",
            revalidate: 120,
            path: "/blog/post-1",
            router: "app",
          },
        ],
      },
      {
        "index.html": "<html>Home</html>",
        "index.rsc": "RSC home",
        "about.html": "<html>About</html>",
        "about.rsc": "RSC about",
        "blog/post-1.html": "<html>Blog Post 1</html>",
        "blog/post-1.rsc": "RSC blog 1",
      },
    );

    const count = await seedMemoryCacheFromPrerender(serverDir);
    expect(count).toBe(3);

    for (const pathname of ["/", "/about", "/blog/post-1"]) {
      const htmlKey = appIsrCacheKey(pathname, "html", buildId);
      expect(
        await getCacheHandler().get(htmlKey),
        `expected cache entry for ${pathname}`,
      ).not.toBeNull();
    }
  });

  // ── Graceful degradation ──────────────────────────────────────────────────

  it("is a no-op when vinext-prerender.json does not exist", async () => {
    const count = await seedMemoryCacheFromPrerender(serverDir);
    expect(count).toBe(0);
  });

  it("skips routes whose HTML files are missing from disk", async () => {
    const buildId = "test-build-008";
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [{ route: "/missing", status: "rendered", revalidate: 60, router: "app" }],
      },
      {},
    );

    const count = await seedMemoryCacheFromPrerender(serverDir);
    expect(count).toBe(0);
  });

  it("returns 0 and warns on corrupt manifest JSON", async () => {
    writeRawManifest(serverDir, "{ this is not valid json !!!");

    const count = await seedMemoryCacheFromPrerender(serverDir);
    expect(count).toBe(0);
  });

  it("returns 0 when manifest has no buildId", async () => {
    writeRawManifest(serverDir, JSON.stringify({ routes: [] }));

    const count = await seedMemoryCacheFromPrerender(serverDir);
    expect(count).toBe(0);
  });

  // ── trailingSlash ──────────────────────────────────────────────────────────

  it("reads files from trailingSlash directory layout", async () => {
    const buildId = "test-build-010";
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        trailingSlash: true,
        routes: [{ route: "/about", status: "rendered", revalidate: 60, router: "app" }],
      },
      {
        "about/index.html": "<html><body>About (trailing slash)</body></html>",
        "about.rsc": "RSC about",
      },
    );

    await seedMemoryCacheFromPrerender(serverDir);

    const htmlKey = appIsrCacheKey("/about", "html", buildId);
    const htmlEntry = await getCacheHandler().get(htmlKey);
    expect(htmlEntry).not.toBeNull();
    if (htmlEntry?.value?.kind === "APP_PAGE") {
      expect(htmlEntry.value.html).toBe("<html><body>About (trailing slash)</body></html>");
    }
  });

  // ── RSC file optional ─────────────────────────────────────────────────────

  it("seeds HTML even when RSC file is missing", async () => {
    const buildId = "test-build-009";
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [{ route: "/html-only", status: "rendered", revalidate: 60, router: "app" }],
      },
      {
        "html-only.html": "<html><body>HTML only</body></html>",
      },
    );

    const count = await seedMemoryCacheFromPrerender(serverDir);
    expect(count).toBe(1);

    const htmlKey = appIsrCacheKey("/html-only", "html", buildId);
    expect(await getCacheHandler().get(htmlKey)).not.toBeNull();

    const rscKey = appIsrCacheKey("/html-only", "rsc", buildId);
    expect(await getCacheHandler().get(rscKey)).toBeNull();
  });

  // ── Long pathnames (FNV hash path) ────────────────────────────────────────

  it("seeds routes with very long pathnames that hit the hash path", async () => {
    const buildId = "hash-test";
    const longSlug = "a".repeat(200);
    const longPath = `/blog/${longSlug}`;
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [
          {
            route: "/blog/:slug",
            status: "rendered",
            revalidate: 60,
            path: longPath,
            router: "app",
          },
        ],
      },
      {
        [`blog/${longSlug}.html`]: "<html>Long path</html>",
        [`blog/${longSlug}.rsc`]: "RSC long",
      },
    );

    const count = await seedMemoryCacheFromPrerender(serverDir);
    expect(count).toBe(1);

    // Verify the hashed key matches what appIsrCacheKey produces.
    const htmlKey = appIsrCacheKey(longPath, "html", buildId);
    expect(htmlKey).toContain("__hash:");
    expect(await getCacheHandler().get(htmlKey)).not.toBeNull();
  });

  it("clears pregenerated concrete paths from a previous build and repopulates from the current manifest", async () => {
    setupPrerenderFixture(
      serverDir,
      {
        buildId: "build-a",
        routes: [
          {
            route: "/en/blog/:slug",
            status: "rendered",
            router: "app",
            path: "/en/blog/known-post",
            revalidate: 60,
          },
        ],
      },
      {
        "en/blog/known-post.html": "<html>build A</html>",
        "en/blog/known-post.rsc": "build-a-flight",
      },
    );
    await seedMemoryCacheFromPrerender(serverDir);

    const buildAPaths = getRenderedConcreteUrlPathsForRoute("/en/blog/:slug");
    expect(buildAPaths).toBeDefined();
    expect(buildAPaths!.has("/en/blog/known-post")).toBe(true);

    setupPrerenderFixture(
      serverDir,
      {
        buildId: "build-b",
        routes: [
          {
            route: "/en/blog/:slug",
            status: "rendered",
            router: "app",
            path: "/en/blog/new-post",
            revalidate: 60,
          },
        ],
      },
      {
        "en/blog/new-post.html": "<html>build B</html>",
        "en/blog/new-post.rsc": "build-b-flight",
      },
    );
    await seedMemoryCacheFromPrerender(serverDir);

    const buildBPaths = getRenderedConcreteUrlPathsForRoute("/en/blog/:slug");
    expect(buildBPaths).toBeDefined();
    expect(buildBPaths!.has("/en/blog/known-post")).toBe(false);
    expect(buildBPaths!.has("/en/blog/new-post")).toBe(true);
    expect(buildBPaths!.size).toBe(1);
  });

  it("excludes fallback-shell placeholder paths from concrete path registry", async () => {
    const buildId = "fallback-shell-test";
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [
          {
            route: "/en/blog/:slug",
            status: "rendered",
            router: "app",
            path: "/en/blog/known-post",
            revalidate: 60,
          },
          {
            route: "/en/blog/:slug",
            status: "rendered",
            router: "app",
            path: "/en/blog/[slug]",
            revalidate: 60,
            fallback: true,
          },
        ],
      },
      {
        "en/blog/known-post.html": "<html>known post</html>",
        "en/blog/known-post.rsc": "flight-data",
      },
    );
    await seedMemoryCacheFromPrerender(serverDir);

    const paths = getRenderedConcreteUrlPathsForRoute("/en/blog/:slug");
    expect(paths).toBeDefined();
    expect(paths!.has("/en/blog/known-post")).toBe(true);
    expect(paths!.has("/en/blog/[slug]")).toBe(false);
    expect(paths!.size).toBe(1);
  });

  it("seeds fallback shells apart from the page of their literal path", async () => {
    const buildId = "fallback-shell-key-test";
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [
          {
            route: "/en/blog/:slug",
            status: "rendered",
            router: "app",
            path: "/en/blog/[slug]",
            revalidate: 60,
            fallback: true,
          },
        ],
      },
      {
        "en/blog/[slug].html": "<html>shell</html>",
        "en/blog/[slug].rsc": "shell-flight-data",
        "en/blog/[slug].postponed": '{"cache":{},"fetch":{}}',
      },
    );
    await seedMemoryCacheFromPrerender(serverDir);

    // The shell is seeded apart from the page a literal `/en/blog/%5Bslug%5D`
    // request renders, which decodes to the same pathname.
    const shellEntry = await getCacheHandler().get(
      appIsrFallbackShellKey("/en/blog/[slug]", "html", buildId),
    );
    // With the resume data cache its build render collected.
    expect(shellEntry?.value).toMatchObject({
      kind: "APP_PAGE",
      html: "<html>shell</html>",
      postponed: '{"cache":{},"fetch":{}}',
    });
    const shellRscEntry = await getCacheHandler().get(
      appIsrFallbackShellKey("/en/blog/[slug]", "rsc", buildId),
    );
    expect(shellRscEntry?.value).toMatchObject({ kind: "APP_PAGE" });
    await expect(
      getCacheHandler().get(appIsrCacheKey("/en/blog/[slug]", "html", buildId)),
    ).resolves.toBeNull();
    await expect(
      getCacheHandler().get(appIsrCacheKey("/en/blog/[slug]", "rsc", buildId)),
    ).resolves.toBeNull();
  });

  // The build writes each segment response as `<route>.segments<key>.segment.rsc`
  // and lists the keys, so seeding reads them without listing directories.
  describe("segment prefetch data", () => {
    const pageKey = "/$d$teamSlug/!KGRvbWFpbnMp/__PAGE__";
    const segmentText = (value: CacheHandlerValue["value"] | undefined) =>
      value?.kind === "APP_PAGE"
        ? Object.fromEntries(
            Object.entries(value.segmentData ?? {}).map(([key, bytes]) => [
              key,
              new TextDecoder().decode(bytes),
            ]),
          )
        : null;

    it("seeds a page's segments onto its RSC entry", async () => {
      const buildId = "segments-rsc";
      setupPrerenderFixture(
        serverDir,
        {
          buildId,
          routes: [
            {
              route: "/[teamSlug]/(domains)/dashboard",
              path: "/acme/dashboard",
              status: "rendered",
              revalidate: 60,
              router: "app",
              fallback: false,
              segments: { entry: "rsc", keys: ["/_tree", "/_index", pageKey] },
            },
          ],
        },
        {
          "acme/dashboard.html": "<html>acme</html>",
          "acme/dashboard.rsc": "acme payload",
          "acme/dashboard.segments/_tree.segment.rsc": "tree",
          "acme/dashboard.segments/_index.segment.rsc": "root",
          [`acme/dashboard.segments${pageKey}.segment.rsc`]: "page",
        },
      );
      await seedMemoryCacheFromPrerender(serverDir);

      const rsc = await getCacheHandler().get(appIsrCacheKey("/acme/dashboard", "rsc", buildId));
      expect(segmentText(rsc?.value)).toEqual({
        "/_tree": "tree",
        "/_index": "root",
        [pageKey]: "page",
      });
      const html = await getCacheHandler().get(appIsrCacheKey("/acme/dashboard", "html", buildId));
      expect(html?.value).not.toHaveProperty("segmentData");
    });

    // Two paths of one route share its segment keys; each keeps its own.
    it("keeps two paths of one route apart", async () => {
      const buildId = "segments-two-paths";
      const keys = ["/_tree", "/$d$teamSlug/__PAGE__", "/!IWJhbmfpbmc"];
      const files: Record<string, string> = {};
      for (const team of ["acme", "globex"]) {
        files[`${team}/dashboard.html`] = `<html>${team}</html>`;
        files[`${team}/dashboard.rsc`] = `${team} payload`;
        for (const key of keys)
          files[`${team}/dashboard.segments${key}.segment.rsc`] = `${team} ${key}`;
      }
      // Each path's `/_full` is its payload, left out as Nitro's output leaves
      // it (build/nitro-prerender-output.ts): each is restored from its own.
      setupPrerenderFixture(
        serverDir,
        {
          buildId,
          routes: ["acme", "globex"].map((team) => ({
            route: "/[teamSlug]/dashboard",
            path: `/${team}/dashboard`,
            status: "rendered",
            revalidate: 60,
            router: "app",
            fallback: false,
            segments: { entry: "rsc", keys: [...keys, "/_full"] },
          })),
        },
        files,
      );
      await seedMemoryCacheFromPrerender(serverDir);

      for (const team of ["acme", "globex"]) {
        const rsc = await getCacheHandler().get(
          appIsrCacheKey(`/${team}/dashboard`, "rsc", buildId),
        );
        expect(segmentText(rsc?.value)).toEqual({
          ...Object.fromEntries(keys.map((key) => [key, `${team} ${key}`])),
          "/_full": `${team} payload`,
        });
      }
    });

    it("seeds a Cache Components page's static shell with its segments, a dynamic page's too", async () => {
      const buildId = "segments-shell";
      setupPrerenderFixture(
        serverDir,
        {
          buildId,
          routes: [
            {
              route: "/[teamSlug]/(domains)/portal",
              path: "/globex/portal",
              status: "skipped",
              reason: "dynamic",
              segments: {
                entry: "static-shell",
                keys: ["/_tree", "/_head"],
                revalidate: 30,
                expire: 300,
                tags: ["team"],
                headers: { "x-shell": "1" },
              },
            },
          ],
        },
        {
          "globex/portal.static-shell.rsc": "shell payload",
          "globex/portal.segments/_tree.segment.rsc": "tree",
          "globex/portal.segments/_head.segment.rsc": "",
        },
      );
      expect(await seedMemoryCacheFromPrerender(serverDir)).toBe(1);

      const shell = await getCacheHandler().get(appIsrStaticShellRscKey("/globex/portal", buildId));
      expect(shell?.value).toMatchObject({
        kind: "APP_PAGE",
        html: "",
        headers: { "x-shell": "1" },
        prerendered: true,
      });
      if (shell?.value?.kind !== "APP_PAGE") throw new Error("expected APP_PAGE");
      expect(new TextDecoder().decode(shell.value.rscData!)).toBe("shell payload");
      expect(segmentText(shell.value)).toEqual({ "/_tree": "tree", "/_head": "" });
      // The dynamic page itself is not seeded.
      expect(
        await getCacheHandler().get(appIsrCacheKey("/globex/portal", "rsc", buildId)),
      ).toBeNull();
      // Its tags reach it, so revalidateTag and revalidatePath drop it.
      revalidatePath("/globex/portal");
      await _drainPendingRevalidations();
      expect(
        await getCacheHandler().get(appIsrStaticShellRscKey("/globex/portal", buildId)),
      ).toBeNull();
    });

    it("seeds none of a path's segments when one of its files is missing", async () => {
      const buildId = "segments-missing";
      setupPrerenderFixture(
        serverDir,
        {
          buildId,
          routes: [
            {
              route: "/about",
              status: "rendered",
              revalidate: 60,
              router: "app",
              segments: { entry: "rsc", keys: ["/_tree", "/_index"] },
            },
          ],
        },
        {
          "about.html": "<html>about</html>",
          "about.rsc": "about payload",
          "about.segments/_tree.segment.rsc": "tree",
        },
      );
      await seedMemoryCacheFromPrerender(serverDir);
      const rsc = await getCacheHandler().get(appIsrCacheKey("/about", "rsc", buildId));
      expect(rsc?.value).toMatchObject({ kind: "APP_PAGE" });
      expect(rsc?.value).not.toHaveProperty("segmentData");
    });
  });

  it("retains empty static-param route markers without seeding an artifact", async () => {
    setupPrerenderFixture(
      serverDir,
      {
        buildId: "empty-static-params",
        routes: [
          {
            route: "/blog/:slug",
            status: "skipped",
            reason: "empty-static-params",
          },
        ],
      },
      {},
    );

    await expect(seedMemoryCacheFromPrerender(serverDir)).resolves.toBe(0);
    expect(getRenderedConcreteUrlPathsForRoute("/blog/:slug")).toEqual(new Set());
  });

  it("clears pregenerated concrete paths when manifest is absent from a subsequent build", async () => {
    setupPrerenderFixture(
      serverDir,
      {
        buildId: "build-a",
        routes: [
          {
            route: "/en/blog/:slug",
            status: "rendered",
            router: "app",
            path: "/en/blog/known-post",
            revalidate: 60,
          },
        ],
      },
      { "en/blog/known-post.html": "<html>A</html>" },
    );
    await seedMemoryCacheFromPrerender(serverDir);
    expect(getRenderedConcreteUrlPathsForRoute("/en/blog/:slug")).toBeDefined();

    fs.rmSync(path.join(serverDir, "vinext-prerender.json"));
    await seedMemoryCacheFromPrerender(serverDir);

    expect(getRenderedConcreteUrlPathsForRoute("/en/blog/:slug")).toBeUndefined();
  });
  // ── Pages Router routes (#4389) ───────────────────────────────────────────

  // The Node production server served every prerendered Pages route by
  // rendering it again, as only App Router entries were seeded. They are
  // seeded under the Pages handler's own keys and values now.
  it("seeds prerendered Pages Router pages, redirects and notFound results", async () => {
    const buildId = "test-build-pages";
    const props = { pageProps: { slug: "first" }, __N_SSG: true };
    const nextData = JSON.stringify({ props, gsp: true });
    const html = `<html><script id="__NEXT_DATA__" type="application/json">${nextData}</script></html>`;
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [
          {
            route: "/posts/:slug",
            path: "/posts/first",
            status: "rendered",
            revalidate: 30,
            router: "pages",
          },
          {
            route: "/posts/:slug",
            path: "/posts/gone",
            status: "rendered",
            revalidate: 30,
            router: "pages",
            notFound: true,
          },
          {
            route: "/posts/:slug",
            path: "/posts/moved",
            status: "rendered",
            revalidate: false,
            router: "pages",
            redirectProps: { __N_REDIRECT: "/posts/first", __N_REDIRECT_STATUS: 307 },
          },
        ],
      },
      {
        "posts/first.html": html,
        "posts/gone.html": "<html>404</html>",
        "posts/moved.html": "<html></html>",
      },
    );

    expect(await seedMemoryCacheFromPrerender(serverDir)).toBe(3);

    const page = await getCacheHandler().get(pagesIsrCacheKey("/posts/first", buildId));
    expect(page?.value).toMatchObject({ kind: "PAGES", html, pageData: props, status: 200 });
    expect(page?.cacheControl).toMatchObject({ revalidate: 30 });

    const redirect = await getCacheHandler().get(pagesIsrCacheKey("/posts/moved", buildId));
    expect(redirect?.value).toEqual({
      kind: "REDIRECT",
      props: { __N_REDIRECT: "/posts/first", __N_REDIRECT_STATUS: 307 },
    });

    const notFound = await getCacheHandler().get(pagesIsrCacheKey("/posts/gone", buildId));
    expect(notFound).not.toBeNull();
    expect(notFound?.value).toBeNull();
  });

  it("leaves Pages routes that getServerSideProps renders out of the cache", async () => {
    const buildId = "test-build-gssp";
    const nextData = JSON.stringify({ props: { pageProps: {} }, gssp: true });
    setupPrerenderFixture(
      serverDir,
      {
        buildId,
        routes: [{ route: "/dashboard", status: "rendered", router: "pages" }],
      },
      {
        "dashboard.html": `<html><script id="__NEXT_DATA__" type="application/json">${nextData}</script></html>`,
      },
    );

    expect(await seedMemoryCacheFromPrerender(serverDir)).toBe(0);
    expect(await getCacheHandler().get(pagesIsrCacheKey("/dashboard", buildId))).toBeNull();
    expect(hasSeededPrerenderedPages()).toBe(false);
  });

  // Next.js serves an automatically static page from the HTML its build
  // exported, so the page renders once (test/e2e/react-current-version
  // "should only render once in SSR"). The Pages handler reads the cache for
  // such a page only when its adapter can hold the build's document, which
  // the seeded cache now reports.
  it("reports seeded automatically static Pages documents to the Pages handler", async () => {
    const buildId = "test-build-auto-export";
    const nextData = JSON.stringify({ props: { pageProps: {} }, autoExport: true });
    const html = `<html><script id="__NEXT_DATA__" type="application/json">${nextData}</script></html>`;
    const manifest = {
      buildId,
      routes: [{ route: "/", status: "rendered", router: "pages" }],
    };
    setupPrerenderFixture(serverDir, manifest, { "index.html": html });

    expect(await seedMemoryCacheFromPrerender(serverDir)).toBe(1);
    expect(hasSeededPrerenderedPages()).toBe(true);

    // Entries written somewhere else (a deploy-time KV package) are not in
    // this process's cache.
    expect(await seedMemoryCacheFromPrerender(serverDir, { writePagesEntry: async () => {} })).toBe(
      1,
    );
    expect(hasSeededPrerenderedPages()).toBe(false);

    // A build without prerender output fails closed.
    await seedMemoryCacheFromPrerender(serverDir);
    expect(hasSeededPrerenderedPages()).toBe(true);
    fs.rmSync(path.join(serverDir, "vinext-prerender.json"));
    expect(await seedMemoryCacheFromPrerender(serverDir)).toBe(0);
    expect(hasSeededPrerenderedPages()).toBe(false);
  });
});
