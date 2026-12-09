import { beforeAll, describe, it, expect, vi } from "vite-plus/test";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import {
  pagesRouter,
  matchRoute,
  apiRouter,
  invalidateRouteCache,
  type Route,
} from "../packages/vinext/src/routing/pages-router.js";
import {
  appRouteGraph,
  appRouter as scanAppRouter,
  computeRootParamNames,
  matchAppRoute,
  invalidateAppRouteCache,
  type AppRoute,
} from "../packages/vinext/src/routing/app-router.js";
import { setStrictRouteMatching } from "../packages/vinext/src/routing/app-route-graph.js";
import { toSlash } from "pathslash";
import {
  createValidFileMatcher,
  findFileWithExts,
  routeSourceOptimizeEntries,
  scanWithExtensions,
} from "../packages/vinext/src/routing/file-matcher.js";

/** Expected canonical (forward-slash) path for router-output assertions. */
function canonical(base: string, relativePath = ""): string {
  return toSlash(relativePath ? path.join(base, relativePath) : base);
}

// Each case rebuilds the App Router graph from a real fixture directory, and
// the graph cache holds a single appDir at a time, so cases that interleave the
// shared fixture with per-test temp dirs rebuild from scratch dozens of times.
// On Windows the filesystem scan is far slower than on Linux, and under the
// unit project's parallelism a single rebuild can exceed the 5s default. Give
// only Windows the integration project's headroom so these fs-bound cases don't
// time out; Linux keeps the default.
if (process.platform === "win32") vi.setConfig({ testTimeout: 30000 });

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/pages-basic/pages");
const EMPTY_PAGE = "export default function Page() { return null; }\n";
const EMPTY_ROUTE = "export async function GET() { return Response.json({ ok: true }); }\n";

async function withTempDir<T>(prefix: string, run: (tmpDir: string) => Promise<T>): Promise<T> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await run(tmpDir);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

function makeTestAppRoute(
  pattern: string,
  patternParts: string[],
): AppRoute & { patternParts: string[] } {
  return {
    pattern,
    patternParts,
    pagePath: null,
    routePath: null,
    layouts: [],
    templates: [],
    parallelSlots: [],
    loadingPath: null,
    errorPath: null,
    layoutErrorPaths: [],
    errorPaths: [],
    errorTreePositions: [],
    notFoundPath: null,
    notFoundPaths: [],
    forbiddenPaths: [],
    forbiddenPath: null,
    unauthorizedPaths: [],
    unauthorizedPath: null,
    routeSegments: [],
    layoutTreePositions: [],
    isDynamic: pattern.includes(":"),
    params: [],
    rootParamNames: [],
    siblingIntercepts: [],
  };
}

// A dangling convention symlink is skipped and a valid one followed, as in
// Next.js's test/production/app-dir/dangling-symlink-project-dir (#4742).
describe("convention file discovery", () => {
  it("continues after a dangling symlink and returns a symlink to an existing file", async () => {
    await withTempDir("vinext-conventions-", async (root) => {
      await writeFile(path.join(root, "handler.ts"), "");
      await symlink("missing.ts", path.join(root, "proxy.tsx"), "file");
      await symlink("handler.ts", path.join(root, "proxy.ts"), "file");

      expect(findFileWithExts(root, "proxy", createValidFileMatcher())).toBe(
        canonical(root, "proxy.ts"),
      );
    });
  });
});

describe("pagesRouter - route discovery", () => {
  it("discovers pages from the fixture directory", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);

    expect(routes.length).toBeGreaterThan(0);

    const patterns = routes.map((r) => r.pattern);
    expect(patterns).toContain("/");
    expect(patterns).toContain("/about");
    expect(patterns).toContain("/ssr");
  });

  it("discovers dynamic routes", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);

    const dynamicRoute = routes.find((r) => r.pattern === "/posts/:id");
    expect(dynamicRoute).toBeDefined();
    expect(dynamicRoute!.pattern).toBe("/posts/:id");
    expect(dynamicRoute!.isDynamic).toBe(true);
    expect(dynamicRoute!.params).toEqual(["id"]);
  });

  it("sorts static routes before dynamic routes at the same depth", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);

    const aboutIndex = routes.findIndex((route) => route.pattern === "/about");
    const postIndex = routes.findIndex((route) => route.pattern === "/posts/:id");

    expect(aboutIndex).not.toBe(-1);
    expect(postIndex).not.toBe(-1);
    expect(aboutIndex).toBeLessThan(postIndex);
  });

  // Ported from Next.js: test/e2e/404-page/404-page.test.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/404-page/404-page.test.ts
  // Next.js never treats TypeScript declaration files as pages
  // (build/route-discovery.ts createPagesMapping, and Turbopack's
  // crates/next-core/src/pages_structure.rs).
  it("ignores TypeScript declaration files", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);

    expect(routes.map((r) => r.pattern)).not.toContain("/declaration-file.d");
    expect(routes.filter((r) => r.filePath.endsWith(".d.ts"))).toEqual([]);
  });

  // Webpack only skips declaration files when `ts` is a page extension
  // (createPagesMapping), so an explicit `d.ts` page extension still routes them.
  it("routes TypeScript declaration files when `ts` is not a page extension", async () => {
    const routes = await pagesRouter(FIXTURE_DIR, ["d.ts"]);

    expect(routes.map((r) => r.pattern)).toContain("/declaration-file");
  });

  // Webpack's app loader resolves layout.d.ts through pageExtensions, so only
  // page and route scans skip declaration files.
  it("keeps declaration files in layout scans", async () => {
    const appDir = path.resolve(
      import.meta.dirname,
      "fixtures/check-declaration-page-extensions/app",
    );
    const scan = async (stem: string, options?: { keepDeclarationFiles?: boolean }) => {
      const files: string[] = [];
      for await (const file of scanWithExtensions(
        stem,
        appDir,
        ["ts", "d.ts"],
        undefined,
        options,
      )) {
        files.push(file);
      }
      return files.sort();
    };

    expect(await scan("**/page")).toEqual(["page.ts"]);
    expect(await scan("**/layout", { keepDeclarationFiles: true })).toEqual(["layout.d.ts"]);
  });

  // The dependency scan can't parse every declaration file, so none of them
  // are optimizer entries.
  it("keeps declaration files out of optimizer entries", () => {
    expect(routeSourceOptimizeEntries("pages")).toEqual([
      "pages/**/*.{tsx,jsx,js}",
      "pages/**/!(.*|*.d).ts",
    ]);
  });

  it("ignores _app.tsx and _document.tsx", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);
    const patterns = routes.map((r) => r.pattern);

    expect(patterns).not.toContain("/_app");
    expect(patterns).not.toContain("/_document");
    expect(patterns).not.toContain("/_error");
  });

  // Ported from Next.js: test/e2e/app-dir/underscore-ignore-app-paths
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/underscore-ignore-app-paths/underscore-ignore-app-paths.test.ts
  it("serves pages/_foo.tsx even when app/ also exists", async () => {
    await withTempDir("vinext-pages-underscore-mixed-", async (tmpDir) => {
      const pagesDir = path.join(tmpDir, "pages");
      const appDir = path.join(tmpDir, "app");
      await mkdir(pagesDir, { recursive: true });
      await mkdir(appDir, { recursive: true });
      await writeFile(path.join(pagesDir, "_dashboard.tsx"), EMPTY_PAGE);
      await writeFile(path.join(pagesDir, "_hidden.tsx"), EMPTY_PAGE);
      await writeFile(path.join(pagesDir, "index.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "page.tsx"), EMPTY_PAGE);

      invalidateRouteCache(pagesDir);
      const routes = await pagesRouter(pagesDir);
      const patterns = routes.map((r) => r.pattern);

      // Pages Router: underscore-prefixed pages SHOULD be discovered
      expect(patterns).toContain("/_dashboard");
      expect(patterns).toContain("/_hidden");
      expect(patterns).toContain("/");

      // App Router: underscore-prefixed folders should still be ignored
      invalidateAppRouteCache();
      const appRoutes = await appRouter(appDir);
      const appPatterns = appRoutes.map((r) => r.pattern);
      expect(appPatterns).toContain("/");
    });
  });

  it("rejects non-terminal catch-all routes during discovery", async () => {
    await withTempDir("vinext-pages-nonterminal-catchall-", async (tmpDir) => {
      const pagesDir = path.join(tmpDir, "pages");
      await mkdir(path.join(pagesDir, "[...slug]", "edit"), { recursive: true });
      await writeFile(path.join(pagesDir, "[...slug]", "edit", "index.tsx"), EMPTY_PAGE);

      const routes = await pagesRouter(pagesDir);

      expect(routes).toEqual([]);
    });
  });

  it("rejects non-terminal optional catch-all routes during discovery", async () => {
    await withTempDir("vinext-pages-nonterminal-optional-catchall-", async (tmpDir) => {
      const pagesDir = path.join(tmpDir, "pages");
      await mkdir(path.join(pagesDir, "[[...slug]]", "edit"), { recursive: true });
      await writeFile(path.join(pagesDir, "[[...slug]]", "edit", "index.tsx"), EMPTY_PAGE);

      const routes = await pagesRouter(pagesDir);

      expect(routes).toEqual([]);
    });
  });
});

describe("matchRoute - URL matching", () => {
  it("matches static routes", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);

    const result = matchRoute("/", routes);
    expect(result).not.toBeNull();
    expect(result!.route.pattern).toBe("/");

    const aboutResult = matchRoute("/about", routes);
    expect(aboutResult).not.toBeNull();
    expect(aboutResult!.route.pattern).toBe("/about");
  });

  it("matches dynamic routes and extracts params", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);

    const result = matchRoute("/posts/42", routes);
    expect(result).not.toBeNull();
    expect(result!.route.pattern).toBe("/posts/:id");
    expect(result!.params).toEqual({ id: "42" });

    expect(matchRoute("/posts/a%2561", routes)?.params).toEqual({ id: "a%61" });
    expect(matchRoute("/posts/b%2Fc", routes)?.params).toEqual({ id: "b/c" });
  });

  it("does not decode static filesystem route identity", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);

    expect(matchRoute("/%61bout", routes)).toBeNull();
  });

  it("preserves encoded slashes within a single static segment", () => {
    const encodedRoute = {
      pattern: "/a%2Fb",
      patternParts: ["a%2Fb"],
      filePath: "/tmp/pages/a%2Fb.tsx",
      isDynamic: false,
      params: [],
    } as Route;
    const nestedRoute = {
      pattern: "/a/b",
      patternParts: ["a", "b"],
      filePath: "/tmp/pages/a/b.tsx",
      isDynamic: false,
      params: [],
    } as Route;

    expect(matchRoute("/a%2Fb", [encodedRoute, nestedRoute])?.route.pattern).toBe("/a%2Fb");
    expect(matchRoute("/a/b", [encodedRoute, nestedRoute])?.route.pattern).toBe("/a/b");
    expect(matchRoute("/a%2fb", [encodedRoute, nestedRoute])).toBeNull();
  });

  it("returns null for unmatched routes", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);

    const result = matchRoute("/nonexistent", routes);
    expect(result).toBeNull();
  });

  it("strips query strings before matching", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);

    const result = matchRoute("/?foo=bar", routes);
    expect(result).not.toBeNull();
    expect(result!.route.pattern).toBe("/");
  });

  it("strips trailing slashes before matching", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);

    const result = matchRoute("/about/", routes);
    expect(result).not.toBeNull();
    expect(result!.route.pattern).toBe("/about");
  });

  it("discovers catch-all routes [...slug]", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);

    const catchAll = routes.find((r) => r.pattern.includes(":slug+"));
    expect(catchAll).toBeTruthy();
    expect(catchAll!.pattern).toBe("/docs/:slug+");
    expect(catchAll!.isDynamic).toBe(true);
    expect(catchAll!.params).toContain("slug");
  });

  it("matches catch-all routes with multiple segments", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);

    const result = matchRoute("/docs/getting-started/install", routes);
    expect(result).not.toBeNull();
    expect(result!.route.pattern).toBe("/docs/:slug+");
    expect(result!.params.slug).toEqual(["getting-started", "install"]);
  });

  it("matches catch-all routes with single segment", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);

    const result = matchRoute("/docs/intro", routes);
    expect(result).not.toBeNull();
    expect(result!.params.slug).toEqual(["intro"]);
  });

  it("does not match catch-all with zero segments", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);

    // /docs alone should NOT match [...slug] (requires at least 1 segment)
    const result = matchRoute("/docs", routes);
    expect(result).toBeNull();
  });

  it("rejects malformed non-terminal catch-all patterns in the matcher", () => {
    const malformedRoute = {
      pattern: "/:slug+/edit",
      patternParts: [":slug+", "edit"],
      filePath: "/tmp/pages/[...slug]/edit/index.tsx",
      isDynamic: true,
      params: ["slug"],
    } as Route;

    expect(matchRoute("/foo", [malformedRoute])).toBeNull();
    expect(matchRoute("/foo/edit", [malformedRoute])).toBeNull();
  });

  it("rejects malformed non-terminal optional catch-all patterns in the matcher", () => {
    const malformedRoute = {
      pattern: "/:slug*/edit",
      patternParts: [":slug*", "edit"],
      filePath: "/tmp/pages/[[...slug]]/edit/index.tsx",
      isDynamic: true,
      params: ["slug"],
    } as Route;

    expect(matchRoute("/", [malformedRoute])).toBeNull();
    expect(matchRoute("/foo/edit", [malformedRoute])).toBeNull();
  });

  it("skips malformed catch-all patterns and continues to later valid routes", () => {
    const malformedRoute = {
      pattern: "/:slug+/edit",
      patternParts: [":slug+", "edit"],
      filePath: "/tmp/pages/[...slug]/edit/index.tsx",
      isDynamic: true,
      params: ["slug"],
    } as Route;
    const validRoute = {
      pattern: "/foo",
      patternParts: ["foo"],
      filePath: "/tmp/pages/foo.tsx",
      isDynamic: false,
      params: [],
    } as Route;

    const result = matchRoute("/foo", [malformedRoute, validRoute]);

    expect(result).not.toBeNull();
    expect(result!.route.pattern).toBe("/foo");
  });
});

describe("apiRouter - route discovery", () => {
  it("rejects non-terminal catch-all API routes during discovery", async () => {
    await withTempDir("vinext-api-nonterminal-catchall-", async (tmpDir) => {
      const pagesDir = path.join(tmpDir, "pages");
      await mkdir(path.join(pagesDir, "api", "[...slug]"), { recursive: true });
      await writeFile(path.join(pagesDir, "api", "[...slug]", "edit.ts"), EMPTY_ROUTE);

      const routes = await apiRouter(pagesDir);

      expect(routes).toEqual([]);
    });
  });

  it("rejects non-terminal optional catch-all API routes during discovery", async () => {
    await withTempDir("vinext-api-nonterminal-optional-catchall-", async (tmpDir) => {
      const pagesDir = path.join(tmpDir, "pages");
      await mkdir(path.join(pagesDir, "api", "[[...slug]]"), { recursive: true });
      await writeFile(path.join(pagesDir, "api", "[[...slug]]", "edit.ts"), EMPTY_ROUTE);

      const routes = await apiRouter(pagesDir);

      expect(routes).toEqual([]);
    });
  });

  // Regression for #1542: pages whose path *starts with* `/api-…` (e.g.
  // `/api-docs/[...slug]`, `/api-info`) must be classified as PAGE routes,
  // not API routes. Next.js only treats files under `pages/api/` (with the
  // trailing slash) as API routes — substring matches against `api-` are a
  // false positive. The upstream Next.js fixture at
  // `.nextjs-ref/test/e2e/prerender/pages/api-docs/[...slug].js` is the
  // canonical case.
  it("does not treat pages/api-docs/* as API routes (issue #1542)", async () => {
    await withTempDir("vinext-issue-1542-api-docs-", async (tmpDir) => {
      const pagesDir = path.join(tmpDir, "pages");
      await mkdir(path.join(pagesDir, "api-docs"), { recursive: true });
      await writeFile(path.join(pagesDir, "api-docs", "[...slug].tsx"), EMPTY_PAGE);
      await mkdir(path.join(pagesDir, "api-info"), { recursive: true });
      await writeFile(path.join(pagesDir, "api-info", "index.tsx"), EMPTY_PAGE);
      // A real API route co-exists so we also verify the positive case.
      await mkdir(path.join(pagesDir, "api"), { recursive: true });
      await writeFile(path.join(pagesDir, "api", "hello.ts"), EMPTY_ROUTE);

      invalidateRouteCache(pagesDir);

      const pages = await pagesRouter(pagesDir);
      const apis = await apiRouter(pagesDir);

      const pagePatterns = pages.map((r) => r.pattern);
      const apiPatterns = apis.map((r) => r.pattern);

      // `/api-docs/[...slug]` and `/api-info` are pages, not API routes.
      expect(pagePatterns).toContain("/api-docs/:slug+");
      expect(pagePatterns).toContain("/api-info");
      expect(apiPatterns).not.toContain("/api-docs/:slug+");
      expect(apiPatterns).not.toContain("/api-info");

      // The real API route is still discovered correctly.
      expect(apiPatterns).toContain("/api/hello");
      expect(pagePatterns).not.toContain("/api/hello");

      // matchRoute against the page table resolves the `/api-…` URLs to
      // their page files. A regression would either yield null (no match)
      // or match against the API trie instead.
      const matchedDocs = matchRoute("/api-docs/first", pages);
      expect(matchedDocs).not.toBeNull();
      expect(matchedDocs!.route.pattern).toBe("/api-docs/:slug+");
      expect(matchedDocs!.route.filePath).toBe(
        canonical(path.join(pagesDir, "api-docs", "[...slug].tsx")),
      );

      const matchedInfo = matchRoute("/api-info", pages);
      expect(matchedInfo).not.toBeNull();
      expect(matchedInfo!.route.pattern).toBe("/api-info");
    });
  });
});

// ---------------------------------------------------------------
// App Router routing tests
// ---------------------------------------------------------------

const APP_FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-basic/app");

// The app-basic fixture is large (over 2000 files) and never changes during
// this file, while most tests clear the route cache before scanning, so every
// test would pay a full scan. Its read-only tests share one; the cache test
// calls the real appRouter, and other fixtures still scan on every call.
let appBasicRoutes: ReturnType<typeof scanAppRouter> | undefined;
function appRouter(...args: Parameters<typeof scanAppRouter>): ReturnType<typeof scanAppRouter> {
  if (args[0] === APP_FIXTURE_DIR && args.length === 1) {
    appBasicRoutes ??= scanAppRouter(APP_FIXTURE_DIR);
    return appBasicRoutes;
  }
  return scanAppRouter(...args);
}

// The shared scan runs once, outside every test's own time budget.
beforeAll(async () => {
  await appRouter(APP_FIXTURE_DIR);
}, 60_000);

describe("appRouter - route discovery", () => {
  it("discovers page routes from the app directory", async () => {
    const routes = await appRouter(APP_FIXTURE_DIR);
    const pagePatterns = routes.filter((r) => r.pagePath).map((r) => r.pattern);

    expect(pagePatterns).toContain("/");
    expect(pagePatterns).toContain("/about");
    expect(pagePatterns).toContain("/blog/:slug");
  });

  it("discovers route handler (API) routes", async () => {
    const routes = await appRouter(APP_FIXTURE_DIR);
    const apiRoutes = routes.filter((r) => r.routePath);

    expect(apiRoutes.length).toBeGreaterThan(0);
    const apiPatterns = apiRoutes.map((r) => r.pattern);
    expect(apiPatterns).toContain("/api/hello");
  });

  it("caches the route manifest with the route list", async () => {
    invalidateAppRouteCache();

    const graph = await appRouteGraph(APP_FIXTURE_DIR);
    const routes = await scanAppRouter(APP_FIXTURE_DIR);
    const cachedGraph = await appRouteGraph(APP_FIXTURE_DIR);

    expect(routes).toBe(graph.routes);
    expect(cachedGraph).toBe(graph);
    expect(graph.routeManifest.segmentGraph.routes.size).toBeGreaterThan(0);
    // A real scan of app-basic, outside the shared one.
  }, 30_000);

  it("rejects page and route handler files at the same app route", async () => {
    // Next.js docs forbid page.js and route.js at the same normalized route:
    // https://github.com/vercel/next.js/blob/ae61573e062e900050b8e6b24626e450accc4570/docs/01-app/01-getting-started/15-route-handlers.mdx#L150-L163
    await withTempDir("vinext-app-page-route-conflict-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "foo"), { recursive: true });
      await writeFile(path.join(appDir, "foo", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "foo", "route.ts"), EMPTY_ROUTE);

      invalidateAppRouteCache();
      await expect(appRouter(appDir)).rejects.toThrow(
        "Conflicting route and page at /foo: route at /foo/route and page at /foo/page",
      );
    });
  });

  // Ported from Next.js: test/e2e/app-dir/conflicting-page-segments/conflicting-page-segments.test.ts
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/conflicting-page-segments/conflicting-page-segments.test.ts
  it("rejects two route-group pages that resolve to the same path with Next.js's message", async () => {
    invalidateAppRouteCache();
    await expect(
      appRouter(path.resolve(import.meta.dirname, "./fixtures/app-conflicting-page-segments/app")),
    ).rejects.toThrow(
      "You cannot have two parallel pages that resolve to the same path. Please check /(group-a)/page and /(group-b)/page.",
    );
  });

  it("names conflicting pages that use a compound page extension", async () => {
    invalidateAppRouteCache();
    await expect(
      appRouter(
        path.resolve(
          import.meta.dirname,
          "./fixtures/app-conflicting-page-segments-page-extensions/app",
        ),
        ["page.tsx"],
      ),
    ).rejects.toThrow(
      "You cannot have two parallel pages that resolve to the same path. Please check /(group-a)/page and /(group-b)/page.",
    );
  });

  it("doesn't report an @children page as a duplicate ordinary page", async () => {
    // Turbopack's page_path_except_parallel skips parallel segments, and
    // webpack ignores duplicate app paths containing `@`.
    invalidateAppRouteCache();
    const error = await appRouter(
      path.resolve(
        import.meta.dirname,
        "./fixtures/app-conflicting-page-segments-children-slot/app",
      ),
    ).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(String(error)).toContain("two routes that resolve to the same path");
  });

  it("treats a static folder ending in + as a page segment, not a catch-all", async () => {
    invalidateAppRouteCache();
    await expect(
      appRouter(
        path.resolve(
          import.meta.dirname,
          "./fixtures/app-conflicting-page-segments-static-plus/app",
        ),
      ),
    ).rejects.toThrow(
      "You cannot have two parallel pages that resolve to the same path. Please check /(group-a)/foo+/page and /(group-b)/foo+/page.",
    );
  });

  it("reads catch-alls from folder names and shows %5F as _ like Turbopack", async () => {
    // A static `%3Abar%2B` folder isn't a catch-all, and Turbopack's
    // normalize_underscore shows `%5F` as `_` in the page names.
    invalidateAppRouteCache();
    await expect(
      appRouter(
        path.resolve(import.meta.dirname, "./fixtures/app-conflicting-page-segments-escaped/app"),
      ),
    ).rejects.toThrow(
      "You cannot have two parallel pages that resolve to the same path. Please check /(group-a)/_foo/%3Abar%2B/page and /(group-b)/_foo/%3Abar%2B/page.",
    );
  });

  it("doesn't report a static %3Aid folder and a dynamic [id] folder as duplicate pages", async () => {
    // Turbopack keys its duplicate check by AppPath, where `%3Aid` is a
    // static segment and `[id]` a dynamic one, so they aren't the same page.
    invalidateAppRouteCache();
    const error = await appRouter(
      path.resolve(
        import.meta.dirname,
        "./fixtures/app-conflicting-page-segments-static-dynamic/app",
      ),
    ).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(String(error)).toContain("two routes that resolve to the same path");
  });

  it.each([
    // Turbopack never compares a folder's own page with one reached through a
    // route group below it.
    ["a page and a route-group page below it", "direct-group", undefined],
    // `page.tsx` and `page.page.tsx` in one folder are one page, not two.
    ["overlapping pageExtensions in one folder", "overlapping-extensions", ["tsx", "page.tsx"]],
    // Turbopack reads `%5F` as `_`, so these folders name the same AppPage.
    ["%5F and _ spellings of one folder", "escaped-underscore", undefined],
  ])("doesn't report %s as two parallel pages", async (_name, fixture, pageExtensions) => {
    invalidateAppRouteCache();
    const error = await appRouter(
      path.resolve(import.meta.dirname, `./fixtures/app-conflicting-page-segments-${fixture}/app`),
      pageExtensions,
    ).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(String(error)).toContain("two routes that resolve to the same path");
  });

  it("names the first two of several conflicting pages in code point order", async () => {
    // Turbopack walks folders in code point order, which puts `～` (U+FF5E)
    // before `😀` (U+1F600) even though UTF-16 order doesn't.
    invalidateAppRouteCache();
    await expect(
      appRouter(
        path.resolve(import.meta.dirname, "./fixtures/app-conflicting-page-segments-three/app"),
      ),
    ).rejects.toThrow(
      "You cannot have two parallel pages that resolve to the same path. Please check /(group-b)/page and /(group-～)/page.",
    );
  });

  it("discovers layouts from root to leaf", async () => {
    const routes = await appRouter(APP_FIXTURE_DIR);
    const homeRoute = routes.find((r) => r.pattern === "/");

    expect(homeRoute).toBeDefined();
    expect(homeRoute!.layouts.length).toBeGreaterThan(0);
    // Root layout should be the first
    expect(homeRoute!.layouts[0]).toContain("layout.tsx");
  });

  // Ported from Next.js: test/e2e/app-dir/app/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app/index.test.ts
  it("records loading boundaries at every segment, including segments without layouts", async () => {
    await withTempDir("vinext-app-segment-loading-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "parent", "slow"), { recursive: true });
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "parent", "loading.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "parent", "slow", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "parent", "slow", "loading.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "parent", "slow", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const route = routes.find((candidate) => candidate.pattern === "/parent/slow");

      expect(route?.loadingPath).toBe(canonical(appDir, "parent/slow/loading.tsx"));
      expect(route?.loadingPaths).toEqual([
        canonical(appDir, "parent/loading.tsx"),
        canonical(appDir, "parent/slow/loading.tsx"),
      ]);
      expect(route?.loadingTreePositions).toEqual([1, 2]);
    });
  });

  it("records the owner position of a not-found boundary without a layout", async () => {
    await withTempDir("vinext-app-not-found-owner-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "[locale]", "posts", "[slug]"), { recursive: true });
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "[locale]", "not-found.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "[locale]", "posts", "[slug]", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const route = routes.find((candidate) => candidate.pattern === "/:locale/posts/:slug");

      expect(route?.notFoundPath).toBe(canonical(appDir, "[locale]/not-found.tsx"));
      expect(route?.notFoundTreePosition).toBe(1);
    });
  });

  it("records every segment's HTTP access boundaries with their positions", async () => {
    // Issue #4045: app/not-found.tsx sits above a root layout at
    // app/[locale]/layout.tsx, but it is neither a layout's boundary nor the
    // route's nearest one.
    await withTempDir("vinext-app-segment-boundaries-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "[locale]", "shop"), { recursive: true });
      await writeFile(path.join(appDir, "not-found.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "forbidden.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "[locale]", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "[locale]", "not-found.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "[locale]", "shop", "unauthorized.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "[locale]", "shop", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const route = routes.find((candidate) => candidate.pattern === "/:locale/shop");

      expect(route?.notFoundPaths).toEqual([canonical(appDir, "[locale]/not-found.tsx")]);
      expect(route?.segmentNotFoundPaths).toEqual([
        canonical(appDir, "not-found.tsx"),
        canonical(appDir, "[locale]/not-found.tsx"),
      ]);
      expect(route?.segmentNotFoundTreePositions).toEqual([0, 1]);
      expect(route?.segmentForbiddenPaths).toEqual([canonical(appDir, "forbidden.tsx")]);
      expect(route?.segmentForbiddenTreePositions).toEqual([0]);
      expect(route?.segmentUnauthorizedPaths).toEqual([
        canonical(appDir, "[locale]/shop/unauthorized.tsx"),
      ]);
      expect(route?.segmentUnauthorizedTreePositions).toEqual([2]);
    });
  });

  it("records no segment HTTP access boundaries for a route handler", async () => {
    // A route handler never renders them, so its requests must not import them.
    await withTempDir("vinext-app-route-handler-boundaries-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "[locale]", "api"), { recursive: true });
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "[locale]", "not-found.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "[locale]", "forbidden.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "[locale]", "api", "unauthorized.tsx"), EMPTY_PAGE);
      await writeFile(
        path.join(appDir, "[locale]", "api", "route.ts"),
        "export function GET() { return new Response('ok'); }",
      );

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const route = routes.find((candidate) => candidate.pattern === "/:locale/api");

      expect(route?.routePath).toBe(canonical(appDir, "[locale]/api/route.ts"));
      expect(route?.segmentNotFoundPaths).toEqual([]);
      expect(route?.segmentForbiddenPaths).toEqual([]);
      expect(route?.segmentUnauthorizedPaths).toEqual([]);
    });
  });

  it("records auth boundary owner positions without co-located layouts", async () => {
    await withTempDir("vinext-app-auth-owner-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "[locale]", "posts", "[slug]"), { recursive: true });
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "[locale]", "forbidden.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "[locale]", "unauthorized.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "[locale]", "posts", "[slug]", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const route = routes.find((candidate) => candidate.pattern === "/:locale/posts/:slug");

      expect(route?.forbiddenTreePosition).toBe(1);
      expect(route?.unauthorizedTreePosition).toBe(1);
    });
  });

  it("detects dynamic segments", async () => {
    const routes = await appRouter(APP_FIXTURE_DIR);
    const blogRoute = routes.find((r) => r.pattern === "/blog/:slug");

    expect(blogRoute).toBeDefined();
    expect(blogRoute!.isDynamic).toBe(true);
    expect(blogRoute!.params).toEqual(["slug"]);
  });

  it("discovers dynamic params captured by a nested root layout", async () => {
    await withTempDir("vinext-app-root-params-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "[lang]", "[locale]", "other", "[slug]"), {
        recursive: true,
      });
      await writeFile(path.join(appDir, "[lang]", "[locale]", "layout.tsx"), EMPTY_PAGE);
      await writeFile(
        path.join(appDir, "[lang]", "[locale]", "other", "[slug]", "page.tsx"),
        EMPTY_PAGE,
      );

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const route = routes.find((r) => r.pattern === "/:lang/:locale/other/:slug");

      expect(route).toBeDefined();
      expect(route!.params).toEqual(["lang", "locale", "slug"]);
      expect(route!.rootParamNames).toEqual(["lang", "locale"]);
    });
  });

  it("preserves root layout params on synthetic parallel slot routes", async () => {
    await withTempDir("vinext-app-root-params-parallel-slot-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "[lang]", "@modal", "details"), {
        recursive: true,
      });
      await writeFile(path.join(appDir, "[lang]", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "[lang]", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "[lang]", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "[lang]", "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "[lang]", "@modal", "details", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const route = routes.find((r) => r.pattern === "/:lang/details");

      expect(route).toBeDefined();
      expect(route!.rootParamNames).toEqual(["lang"]);
    });
  });

  it("computes root layout params for dynamic and catch-all segments", () => {
    expect(computeRootParamNames(["[lang]", "[...slug]", "page"], [2])).toEqual(["lang", "slug"]);
    expect(computeRootParamNames(["[[...rest]]"], [1])).toEqual(["rest"]);
  });

  it("sorts static routes before dynamic routes at the same depth", async () => {
    const routes = await appRouter(APP_FIXTURE_DIR);

    // Verify that top-level static routes (e.g. /about) come before
    // top-level dynamic routes without static prefixes (e.g. /blog/:slug).
    // Note: dynamic routes with static prefixes (e.g. /_sites/:subdomain)
    // may legitimately sort before pure-dynamic routes due to precedence.
    const aboutIdx = routes.findIndex((r) => r.pattern === "/about");
    const blogIdx = routes.findIndex((r) => r.pattern === "/blog/:slug");

    expect(aboutIdx).not.toBe(-1);
    expect(blogIdx).not.toBe(-1);
    expect(aboutIdx).toBeLessThan(blogIdx);
  });

  it("rejects non-terminal catch-all pages during discovery", async () => {
    await withTempDir("vinext-app-nonterminal-catchall-page-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "[...slug]", "edit"), { recursive: true });
      await writeFile(path.join(appDir, "[...slug]", "edit", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);

      expect(routes).toEqual([]);
    });
  });

  it("rejects non-terminal optional catch-all route handlers during discovery", async () => {
    await withTempDir("vinext-app-nonterminal-optional-catchall-route-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "[[...slug]]", "edit"), { recursive: true });
      await writeFile(path.join(appDir, "[[...slug]]", "edit", "route.ts"), EMPTY_ROUTE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);

      expect(routes).toEqual([]);
    });
  });

  it("rejects non-terminal catch-all routes even when the suffix is behind a route group", async () => {
    await withTempDir("vinext-app-nonterminal-catchall-group-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "[...slug]", "(admin)", "edit"), { recursive: true });
      await writeFile(path.join(appDir, "[...slug]", "(admin)", "edit", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);

      expect(routes).toEqual([]);
    });
  });

  it("allows terminal catch-all when only transparent route groups follow on disk", async () => {
    await withTempDir("vinext-app-terminal-catchall-group-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "[...slug]", "(admin)"), { recursive: true });
      await writeFile(path.join(appDir, "[...slug]", "(admin)", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);

      expect(routes.map((route) => route.pattern)).toEqual(["/:slug+"]);
    });
  });

  it("allows terminal optional catch-all when only transparent route groups follow on disk", async () => {
    await withTempDir("vinext-app-terminal-optional-catchall-group-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "[[...slug]]", "(admin)"), { recursive: true });
      await writeFile(path.join(appDir, "[[...slug]]", "(admin)", "route.ts"), EMPTY_ROUTE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);

      expect(routes.map((route) => route.pattern)).toEqual(["/:slug*"]);
    });
  });

  it("rejects non-terminal catch-all in synthetic @slot subroutes", async () => {
    await withTempDir("vinext-app-slot-nonterminal-catchall-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "dashboard", "@modal", "[...slug]", "edit"), {
        recursive: true,
      });
      await writeFile(path.join(appDir, "dashboard", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "dashboard", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "dashboard", "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(
        path.join(appDir, "dashboard", "@modal", "[...slug]", "edit", "page.tsx"),
        EMPTY_PAGE,
      );

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const patterns = routes.map((route) => route.pattern);

      expect(patterns).toContain("/dashboard");
      expect(patterns).not.toContain("/dashboard/:slug+/edit");
    });
  });

  it("rejects non-terminal optional catch-all in synthetic @slot subroutes", async () => {
    await withTempDir("vinext-app-slot-nonterminal-optional-catchall-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "dashboard", "@modal", "[[...slug]]", "edit"), {
        recursive: true,
      });
      await writeFile(path.join(appDir, "dashboard", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "dashboard", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "dashboard", "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(
        path.join(appDir, "dashboard", "@modal", "[[...slug]]", "edit", "page.tsx"),
        EMPTY_PAGE,
      );

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const patterns = routes.map((route) => route.pattern);

      expect(patterns).toContain("/dashboard");
      expect(patterns).not.toContain("/dashboard/:slug*/edit");
    });
  });

  it("allows terminal synthetic @slot catch-all when only route groups follow", async () => {
    await withTempDir("vinext-app-slot-terminal-catchall-group-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "dashboard", "@modal", "[...slug]", "(admin)"), {
        recursive: true,
      });
      await writeFile(path.join(appDir, "dashboard", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "dashboard", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "dashboard", "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(
        path.join(appDir, "dashboard", "@modal", "[...slug]", "(admin)", "page.tsx"),
        EMPTY_PAGE,
      );

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const patterns = routes.map((route) => route.pattern);

      expect(patterns).toContain("/dashboard/:slug+");
      const match = matchAppRoute("/dashboard/a/b", routes);
      expect(match).not.toBeNull();
      expect(match!.route.pattern).toBe("/dashboard/:slug+");
      expect(match!.params.slug).toEqual(["a", "b"]);
    });
  });

  it("does not create nested @slot sub-routes without a children default fallback", async () => {
    await withTempDir("vinext-app-slot-missing-children-default-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "inbox", "@modal", "profile"), { recursive: true });
      await writeFile(path.join(appDir, "inbox", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "inbox", "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "inbox", "@modal", "profile", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const patterns = routes.map((route) => route.pattern);

      expect(patterns).toContain("/inbox");
      expect(patterns).not.toContain("/inbox/profile");
      expect(matchAppRoute("/inbox/profile", routes)).toBeNull();
    });
  });

  it("does not discover nested @slot sub-routes when the slot root has no page or default", async () => {
    await withTempDir("vinext-app-slot-nested-only-rootless-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "inbox", "@modal", "profile"), { recursive: true });
      await writeFile(path.join(appDir, "inbox", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "inbox", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "inbox", "@modal", "profile", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const patterns = routes.map((route) => route.pattern);

      // Strict route matching (Next.js's default since vercel/next.js#97397)
      // drops /inbox too: its @modal slot renders nothing there.
      expect(patterns).not.toContain("/inbox");
      expect(patterns).not.toContain("/inbox/profile");
      expect(matchAppRoute("/inbox/profile", routes)).toBeNull();
    });
  });

  // Ported from Next.js:
  // test/e2e/app-dir/parallel-routes-leaf-segments/fixtures/no-build-error/app/no-children
  // https://github.com/vercel/next.js/tree/v16.2.6/test/e2e/app-dir/parallel-routes-leaf-segments/fixtures/no-build-error/app/no-children
  it("discovers a nested-only slot route for a layout-only parent", async () => {
    await withTempDir("vinext-app-slot-nested-layout-only-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "inbox", "@modal", "profile"), { recursive: true });
      await writeFile(
        path.join(appDir, "inbox", "layout.tsx"),
        "export default function Layout({ children, modal }) { return children ?? modal }",
      );
      await writeFile(path.join(appDir, "inbox", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "inbox", "@modal", "profile", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const match = matchAppRoute("/inbox/profile", routes);

      expect(match).toMatchObject({
        route: {
          pagePath: canonical(path.join(appDir, "inbox", "default.tsx")),
          parallelSlots: [
            expect.objectContaining({
              name: "modal",
              pagePath: canonical(path.join(appDir, "inbox", "@modal", "profile", "page.tsx")),
            }),
          ],
        },
        params: {},
      });
    });
  });

  it("rejects non-terminal catch-all intercept targets", async () => {
    await withTempDir("vinext-app-intercept-nonterminal-catchall-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "feed", "@modal", "(...)photos", "[...slug]", "edit"), {
        recursive: true,
      });
      await mkdir(path.join(appDir, "photos", "[id]"), { recursive: true });
      await writeFile(path.join(appDir, "feed", "page.tsx"), EMPTY_PAGE);
      // Next.js's strict route matching drops a route whose slot renders
      // nothing at its URL, so the slot declares its default.
      await writeFile(path.join(appDir, "feed", "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "photos", "[id]", "page.tsx"), EMPTY_PAGE);
      await writeFile(
        path.join(appDir, "feed", "@modal", "(...)photos", "[...slug]", "edit", "page.tsx"),
        EMPTY_PAGE,
      );

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const feedRoute = routes.find((route) => route.pattern === "/feed");

      expect(feedRoute).toBeDefined();
      const modalSlot = feedRoute!.parallelSlots.find((slot) => slot.name === "modal");
      expect(modalSlot?.interceptingRoutes ?? []).toHaveLength(0);
    });
  });

  it("rejects non-terminal optional catch-all intercept targets", async () => {
    await withTempDir("vinext-app-intercept-nonterminal-optional-catchall-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "feed", "@modal", "(...)photos", "[[...slug]]", "edit"), {
        recursive: true,
      });
      await mkdir(path.join(appDir, "photos", "[id]"), { recursive: true });
      await writeFile(path.join(appDir, "feed", "page.tsx"), EMPTY_PAGE);
      // Next.js's strict route matching drops a route whose slot renders
      // nothing at its URL, so the slot declares its default.
      await writeFile(path.join(appDir, "feed", "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "photos", "[id]", "page.tsx"), EMPTY_PAGE);
      await writeFile(
        path.join(appDir, "feed", "@modal", "(...)photos", "[[...slug]]", "edit", "page.tsx"),
        EMPTY_PAGE,
      );

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const feedRoute = routes.find((route) => route.pattern === "/feed");

      expect(feedRoute).toBeDefined();
      const modalSlot = feedRoute!.parallelSlots.find((slot) => slot.name === "modal");
      expect(modalSlot?.interceptingRoutes ?? []).toHaveLength(0);
    });
  });

  it("allows terminal catch-all intercept targets when only route groups follow", async () => {
    await withTempDir("vinext-app-intercept-terminal-catchall-group-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "feed", "@modal", "(...)photos", "[...slug]", "(admin)"), {
        recursive: true,
      });
      await mkdir(path.join(appDir, "photos", "[id]"), { recursive: true });
      await writeFile(path.join(appDir, "feed", "page.tsx"), EMPTY_PAGE);
      // Next.js's strict route matching drops a route whose slot renders
      // nothing at its URL, so the slot declares its default.
      await writeFile(path.join(appDir, "feed", "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "photos", "[id]", "page.tsx"), EMPTY_PAGE);
      await writeFile(
        path.join(appDir, "feed", "@modal", "(...)photos", "[...slug]", "(admin)", "page.tsx"),
        EMPTY_PAGE,
      );

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const feedRoute = routes.find((route) => route.pattern === "/feed");

      expect(feedRoute).toBeDefined();
      const modalSlot = feedRoute!.parallelSlots.find((slot) => slot.name === "modal");
      expect(modalSlot).toBeDefined();
      expect(modalSlot!.interceptingRoutes).toHaveLength(1);
      expect(modalSlot!.interceptingRoutes[0].targetPattern).toBe("/photos/:slug+");
      expect(modalSlot!.interceptingRoutes[0].params).toEqual(["slug"]);
    });
  });

  it("rejects (..) intercepting routes at the normalized root", async () => {
    // Ported from Next.js:
    // packages/next/src/shared/lib/router/utils/interception-routes.test.ts
    // https://github.com/vercel/next.js/blob/ae61573e062e900050b8e6b24626e450accc4570/packages/next/src/shared/lib/router/utils/interception-routes.test.ts#L66-L75
    await withTempDir("vinext-app-intercept-root-parent-marker-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "@modal", "(..)foo"), { recursive: true });
      await writeFile(path.join(appDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "(..)foo", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      await expect(appRouter(appDir)).rejects.toThrow(
        "Cannot use (..) marker at the root level, use (.) instead.",
      );
    });
  });

  it("rejects (..) intercepting routes at the root after route group normalization", async () => {
    // Next.js validates the normalized intercepting route, so transparent
    // route groups do not make an upward marker valid at the URL root.
    // https://github.com/vercel/next.js/blob/ae61573e062e900050b8e6b24626e450accc4570/packages/next/src/shared/lib/router/utils/interception-routes.ts#L60-L95
    await withTempDir("vinext-app-intercept-group-root-parent-marker-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "(group)", "@modal", "(..)foo"), { recursive: true });
      await writeFile(path.join(appDir, "(group)", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "(group)", "@modal", "(..)foo", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      await expect(appRouter(appDir)).rejects.toThrow(
        "Cannot use (..) marker at the root level, use (.) instead.",
      );
    });
  });

  it("rejects (..)(..) intercepting routes at root or one visible level up", async () => {
    // Ported from Next.js:
    // packages/next/src/shared/lib/router/utils/interception-routes.test.ts
    // https://github.com/vercel/next.js/blob/ae61573e062e900050b8e6b24626e450accc4570/packages/next/src/shared/lib/router/utils/interception-routes.test.ts#L66-L75
    await withTempDir("vinext-app-intercept-two-up-marker-root-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "@modal", "(..)(..)foo"), { recursive: true });
      await writeFile(path.join(appDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "(..)(..)foo", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      await expect(appRouter(appDir)).rejects.toThrow(
        "Cannot use (..)(..) marker at the root level or one level up.",
      );
    });

    await withTempDir("vinext-app-intercept-two-up-marker-one-level-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "feed", "@modal", "(..)(..)foo"), { recursive: true });
      await writeFile(path.join(appDir, "feed", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "feed", "@modal", "(..)(..)foo", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      await expect(appRouter(appDir)).rejects.toThrow(
        "Cannot use (..)(..) marker at the root level or one level up.",
      );
    });
  });

  // A `@slot` folder inside a slot belongs to the layout that holds it, not to
  // the slot's sub-routes. Next.js's parallel-routes-and-interception fixture
  // has @foo/nested/page.js beside @foo/nested/@a/page.js, which vinext read
  // as two `/parallel/nested` routes and failed the build on.
  it("doesn't count a nested slot's page as a sub-route of the slot around it", async () => {
    await withTempDir("vinext-app-nested-slot-in-slot-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      const nested = path.join(appDir, "parallel", "@foo", "nested");
      for (const dir of [path.join(nested, "@a"), path.join(appDir, "parallel", "nested")]) {
        await mkdir(dir, { recursive: true });
      }
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "parallel", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "parallel", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "parallel", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "parallel", "@foo", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "parallel", "@foo", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "parallel", "nested", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(nested, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(nested, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(nested, "@a", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(nested, "@a", "default.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      expect(routes.map((route) => route.pattern)).toContain("/parallel/nested");
    });
  });

  // Next.js renders an intercepting route's layout with all of its slots: its
  // page in its own slot, every other slot's page at the same path or else its
  // default, and `children` only when the folder declares it
  // (vercel/next.js#97184). Ported from
  // test/e2e/app-dir/interception-dynamic-segment ("should omit undeclared
  // children and preserve parent state").
  it("records the slots an intercepting route's layout renders beside its page", async () => {
    await withTempDir("vinext-app-intercept-layout-slots-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      const marker = path.join(appDir, "@modal", "(.)test-nested");
      for (const dir of [
        path.join(marker, "@sidebar", "deeper"),
        path.join(marker, "@panel", "deeper"),
        path.join(appDir, "test-nested"),
        path.join(appDir, "@modal"),
        path.join(appDir, "with-children", "@modal", "(.)open", "@info"),
      ]) {
        await mkdir(dir, { recursive: true });
      }
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "test-nested", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(marker, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(marker, "@sidebar", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(marker, "@sidebar", "deeper", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(marker, "@panel", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(marker, "@panel", "deeper", "page.tsx"), EMPTY_PAGE);
      const open = path.join(appDir, "with-children", "@modal", "(.)open");
      await writeFile(path.join(appDir, "with-children", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "with-children", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "with-children", "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(open, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(open, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(open, "@info", "default.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const intercepts = routes
        .find((route) => route.pattern === "/")!
        .parallelSlots.find((slot) => slot.name === "modal")!.interceptingRoutes;
      const relative = (file: string) => path.relative(appDir, file);
      const slotsOf = (pagePath: string) => {
        const intercept = intercepts.find((ir) => relative(ir.pagePath) === pagePath)!;
        return {
          pageSlots: intercept.layoutPageSlots,
          slots: intercept.layoutSlots?.map((slot) => ({
            ...slot,
            modulePath: relative(slot.modulePath),
            segments: slot.segments.length,
          })),
        };
      };

      // No page, default or route folder declares children: the layout gets
      // its page in @sidebar and @panel's default, and no children.
      expect(slotsOf("@modal/(.)test-nested/@sidebar/page.tsx")).toEqual({
        pageSlots: ["sidebar"],
        slots: [
          {
            isDefault: true,
            layoutIndex: 0,
            modulePath: "@modal/(.)test-nested/@panel/default.tsx",
            name: "panel",
            segments: 1,
          },
        ],
      });
      // At /test-nested/deeper, @sidebar renders its own deeper page.
      expect(slotsOf("@modal/(.)test-nested/@panel/deeper/page.tsx").slots).toEqual([
        expect.objectContaining({
          isDefault: false,
          modulePath: "@modal/(.)test-nested/@sidebar/deeper/page.tsx",
          name: "sidebar",
        }),
      ]);

      const withChildren = routes
        .find((route) => route.pattern === "/with-children")!
        .parallelSlots.flatMap((slot) => slot.interceptingRoutes)
        .find((ir) => relative(ir.pagePath) === "with-children/@modal/(.)open/page.tsx")!;
      // A page in the layout's own folder goes in children, beside @info.
      expect(withChildren.layoutPageSlots).toEqual(["children"]);
      expect(withChildren.layoutSlots?.map((slot) => [slot.name, slot.isDefault])).toEqual([
        ["info", true],
      ]);
    });
  });

  // A folder of an intercepting route that holds the page's next @slot keeps
  // its `children` in Next.js's loader tree without a layout, and
  // getSelectedLayoutSegmentPath (shared/lib/segment.ts:36-69) walks into it.
  it("records the layout-less folders on an intercept's path that declare children", async () => {
    await withTempDir("vinext-app-intercept-branch-children-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      const withPage = path.join(appDir, "@modal", "(.)open");
      const withDefault = path.join(appDir, "@modal", "(.)menu");
      const undeclared = path.join(appDir, "@modal", "(.)bare");
      for (const dir of [
        path.join(withPage, "@info", "deeper"),
        path.join(withPage, "deeper"),
        path.join(withDefault, "@info", "deeper"),
        path.join(undeclared, "@info", "deeper"),
      ]) {
        await mkdir(dir, { recursive: true });
      }
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(withPage, "@info", "deeper", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(withPage, "deeper", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(withDefault, "@info", "deeper", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(withDefault, "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(undeclared, "@info", "deeper", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const intercepts = routes
        .find((route) => route.pattern === "/")!
        .parallelSlots.find((slot) => slot.name === "modal")!.interceptingRoutes;
      const branchChildrenOf = (pagePath: string) =>
        intercepts.find((ir) => path.relative(appDir, ir.pagePath) === pagePath)!.branchChildren;

      // `(.)open` has no layout; its children renders deeper/page.tsx.
      expect(branchChildrenOf("@modal/(.)open/@info/deeper/page.tsx")).toEqual([
        { depth: 1, isDefault: false },
      ]);
      // `(.)menu` declares children with its default only.
      expect(branchChildrenOf("@modal/(.)menu/@info/deeper/page.tsx")).toEqual([
        { depth: 1, isDefault: true },
      ]);
      // `(.)bare` declares no children: the walk follows @info.
      expect(branchChildrenOf("@modal/(.)bare/@info/deeper/page.tsx")).toEqual([]);
    });
  });

  // Next.js renders a slot's sub-route like any route tree, so a layout in it
  // gets its own slots beside the slot's page. Ported from
  // test/e2e/app-dir/parallel-routes-and-interception ("should match parallel
  // routes"), where @foo/nested/layout renders @a and @b at /parallel/nested.
  it("records the slots the layouts of a parallel slot's sub-route hold", async () => {
    await withTempDir("vinext-app-slot-config-layout-slots-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      const nested = path.join(appDir, "parallel", "@foo", "nested");
      for (const dir of [
        path.join(nested, "@a"),
        path.join(nested, "@b"),
        path.join(appDir, "parallel", "nested"),
      ]) {
        await mkdir(dir, { recursive: true });
      }
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "parallel", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "parallel", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "parallel", "nested", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "parallel", "@foo", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "parallel", "@foo", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(nested, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(nested, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(nested, "@a", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(nested, "@a", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(nested, "@b", "default.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const relative = (file: string) => path.relative(appDir, file);
      const foo = routes
        .find((route) => route.pattern === "/parallel/nested")!
        .parallelSlots.find((slot) => slot.name === "foo")!;
      expect(foo.configLayoutPaths?.map(relative)).toEqual(["parallel/@foo/nested/layout.tsx"]);
      // The slot's page goes in the layout's children, beside @a's page at
      // the same path and @b's default.
      expect(foo.configLayoutPageSlots).toEqual(["children"]);
      expect(
        foo.configLayoutSlots?.map((slot) => ({
          isDefault: slot.isDefault,
          layoutIndex: slot.layoutIndex,
          modulePath: relative(slot.modulePath),
          name: slot.name,
        })),
      ).toEqual([
        {
          isDefault: false,
          layoutIndex: 0,
          modulePath: "parallel/@foo/nested/@a/page.tsx",
          name: "a",
        },
        {
          isDefault: true,
          layoutIndex: 0,
          modulePath: "parallel/@foo/nested/@b/default.tsx",
          name: "b",
        },
      ]);

      // At /parallel the slot renders its root page, under no nested layout.
      const fooAtRoot = routes
        .find((route) => route.pattern === "/parallel")!
        .parallelSlots.find((slot) => slot.name === "foo")!;
      expect(fooAtRoot.configLayoutSlots).toEqual([]);
    });
  });

  // Ported from Next.js: test/e2e/app-dir/parallel-routes-pruned-matchers
  // ("keeps a complete nested parallel route matcher"): the slot's own
  // @outer/layout gets @outer/@inner/specific beside @outer/specific.
  it("records the slots a parallel slot's own layout holds", async () => {
    await withTempDir("vinext-app-slot-root-layout-slots-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      const outer = path.join(appDir, "nested-parallel", "@outer");
      for (const dir of [
        path.join(outer, "@inner", "specific"),
        path.join(outer, "specific"),
        path.join(appDir, "nested-parallel", "specific"),
      ]) {
        await mkdir(dir, { recursive: true });
      }
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "nested-parallel", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "nested-parallel", "specific", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(outer, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(outer, "specific", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(outer, "@inner", "specific", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const relative = (file: string) => path.relative(appDir, file);
      const outerSlot = routes
        .find((route) => route.pattern === "/nested-parallel/specific")!
        .parallelSlots.find((slot) => slot.name === "outer")!;
      expect(relative(outerSlot.pagePath!)).toBe("nested-parallel/@outer/specific/page.tsx");
      expect(relative(outerSlot.layoutPath!)).toBe("nested-parallel/@outer/layout.tsx");
      // The root layout renders apart from configLayoutPaths; its slots take
      // layoutIndex -1.
      expect(outerSlot.configLayoutPaths).toEqual([]);
      expect(outerSlot.configLayoutPageSlots).toEqual([]);
      expect(
        outerSlot.configLayoutSlots?.map((slot) => ({
          isDefault: slot.isDefault,
          layoutIndex: slot.layoutIndex,
          modulePath: relative(slot.modulePath),
          name: slot.name,
        })),
      ).toEqual([
        {
          isDefault: false,
          layoutIndex: -1,
          modulePath: "nested-parallel/@outer/@inner/specific/page.tsx",
          name: "inner",
        },
      ]);
    });
  });

  // Ported from Next.js: test/e2e/app-dir/parallel-routes-pruned-matchers
  // ("omits the permanently-not-found matcher for %s", "keeps
  // /split-matcher/%s while pruning the broader matcher", "keeps a named-only
  // matcher when every declared slot matches"). A route minted by a slot
  // catch-all, with no children page or default, is a page matcher strict
  // route matching prunes.
  it("prunes a slot-minted catch-all route strict route matching omits", async () => {
    await withTempDir("vinext-app-pruned-slot-catchall-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      const files = [
        "layout.tsx",
        "page.tsx",
        "split-matcher/layout.tsx",
        "split-matcher/foo/page.tsx",
        "split-matcher/bar/page.tsx",
        "split-matcher/@slot/[...parts]/page.tsx",
        "named-catchall/layout.tsx",
        "named-catchall/@catchall/[...slug]/page.tsx",
        "named-catchall/@specific/foo/page.tsx",
      ];
      for (const file of files) {
        await mkdir(path.dirname(path.join(appDir, file)), { recursive: true });
        await writeFile(path.join(appDir, file), EMPTY_PAGE);
      }

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const patterns = routes.map((route) => route.pattern);

      expect(patterns).not.toContain("/split-matcher/:parts+");
      expect(patterns).not.toContain("/named-catchall/:slug+");
      expect(patterns).toEqual(
        expect.arrayContaining(["/split-matcher/foo", "/split-matcher/bar", "/named-catchall/foo"]),
      );
      expect(matchAppRoute("/split-matcher/anything", routes)).toBeNull();
      expect(matchAppRoute("/named-catchall/anything", routes)).toBeNull();
    });
  });

  // A folder without a layout renders only its children (Next.js:
  // create-component-tree.tsx), so its slots shape the URLs that exist but no
  // layout renders them. Ported from test/e2e/app-dir/parallel-routes-and-interception
  // ("should load CSS for a default page that exports another page"), where
  // default-css/@slot sat beside the root layout's own @slot.
  it("keeps a layout-less folder's slots out of the routes' rendered slots", async () => {
    await withTempDir("vinext-app-unrendered-slot-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      for (const dir of [
        path.join(appDir, "@slot"),
        path.join(appDir, "default-css", "@slot", "more"),
      ]) {
        await mkdir(dir, { recursive: true });
      }
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@slot", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "default-css", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "default-css", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "default-css", "@slot", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "default-css", "@slot", "more", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const slotKeys = (pattern: string) =>
        routes.find((route) => route.pattern === pattern)!.parallelSlots.map((slot) => slot.key);
      // The slot's sub-page still makes /default-css/more a route.
      expect(slotKeys("/default-css/more")).toEqual(["slot@@slot"]);
      expect(slotKeys("/default-css")).toEqual(["slot@@slot"]);
    });
  });

  it("allows (..) intercepting routes in route groups with one visible parent segment", async () => {
    // Next.js validates the normalized intercepting route: /(group) is root,
    // but /shop/(group) has one visible segment and can climb to /.
    // https://github.com/vercel/next.js/blob/ae61573e062e900050b8e6b24626e450accc4570/packages/next/src/shared/lib/router/utils/interception-routes.ts#L60-L95
    await withTempDir("vinext-app-intercept-group-with-visible-parent-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "shop", "(group)", "@modal", "(..)foo"), {
        recursive: true,
      });
      await writeFile(path.join(appDir, "shop", "(group)", "page.tsx"), EMPTY_PAGE);
      // Next.js's strict route matching drops a route whose slot renders
      // nothing at its URL, so the slot declares its default.
      await writeFile(path.join(appDir, "shop", "(group)", "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(
        path.join(appDir, "shop", "(group)", "@modal", "(..)foo", "page.tsx"),
        EMPTY_PAGE,
      );

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const shopRoute = routes.find((route) => route.pattern === "/shop");
      expect(shopRoute).toBeDefined();

      const modalSlot = shopRoute!.parallelSlots.find((slot) => slot.name === "modal");
      expect(modalSlot).toBeDefined();
      expect(modalSlot!.interceptingRoutes).toHaveLength(1);
      expect(modalSlot!.interceptingRoutes[0].targetPattern).toBe("/foo");
    });
  });

  it("(..) climbs visible route segments, not filesystem dirs (route group between segments)", async () => {
    // Bug: computeInterceptTarget uses path.dirname() which counts filesystem dirs,
    // but (..) should count visible route segments (skipping route groups).
    // Structure: app/a/(group)/b/@modal/(..)(..)target/page.tsx
    // Visible path: /a/b → (..)(..) should climb 2 visible segments → root → /target
    // Bug produces: /a/target (climbs past "b" and "(group)", lands on "a")
    await withTempDir("vinext-app-intercept-route-group-climb-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "a", "(group)", "b", "@modal", "(..)(..)target"), {
        recursive: true,
      });
      await writeFile(path.join(appDir, "a", "(group)", "b", "page.tsx"), EMPTY_PAGE);
      // Next.js's strict route matching drops a route whose slot renders
      // nothing at its URL, so the slot declares its default.
      await writeFile(path.join(appDir, "a", "(group)", "b", "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(
        path.join(appDir, "a", "(group)", "b", "@modal", "(..)(..)target", "page.tsx"),
        EMPTY_PAGE,
      );
      // The actual target route
      await mkdir(path.join(appDir, "target"), { recursive: true });
      await writeFile(path.join(appDir, "target", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const bRoute = routes.find((r) => r.pattern === "/a/b");
      expect(bRoute).toBeDefined();

      const modalSlot = bRoute!.parallelSlots.find((s) => s.name === "modal");
      expect(modalSlot).toBeDefined();
      expect(modalSlot!.interceptingRoutes).toHaveLength(1);
      // (..)(..) should climb 2 visible segments (b → a → root), landing at /target
      expect(modalSlot!.interceptingRoutes[0].targetPattern).toBe("/target");
    });
  });

  it("(..) with single route group between segments resolves correctly", async () => {
    // Structure: app/shop/(featured)/products/@modal/(..)cart/page.tsx
    // Visible path: /shop/products → (..) climbs 1 visible segment above products → /shop
    // Target: /shop/cart
    await withTempDir("vinext-app-intercept-single-group-climb-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "shop", "(featured)", "products", "@modal", "(..)cart"), {
        recursive: true,
      });
      await writeFile(path.join(appDir, "shop", "(featured)", "products", "page.tsx"), EMPTY_PAGE);
      // Next.js's strict route matching drops a route whose slot renders
      // nothing at its URL, so the slot declares its default.
      await writeFile(
        path.join(appDir, "shop", "(featured)", "products", "@modal", "default.tsx"),
        EMPTY_PAGE,
      );
      await writeFile(
        path.join(appDir, "shop", "(featured)", "products", "@modal", "(..)cart", "page.tsx"),
        EMPTY_PAGE,
      );
      await mkdir(path.join(appDir, "shop", "cart"), { recursive: true });
      await writeFile(path.join(appDir, "shop", "cart", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const productsRoute = routes.find((r) => r.pattern === "/shop/products");
      expect(productsRoute).toBeDefined();

      const modalSlot = productsRoute!.parallelSlots.find((s) => s.name === "modal");
      expect(modalSlot).toBeDefined();
      expect(modalSlot!.interceptingRoutes).toHaveLength(1);
      expect(modalSlot!.interceptingRoutes[0].targetPattern).toBe("/shop/cart");
    });
  });

  it("(..) skips multiple consecutive route groups when climbing", async () => {
    // Structure: app/a/(g1)/(g2)/b/@modal/(..)(..)target/page.tsx
    // Visible path: /a/b → (..)(..) climbs 2 visible segments → root → /target
    await withTempDir("vinext-app-intercept-multi-group-climb-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "a", "(g1)", "(g2)", "b", "@modal", "(..)(..)target"), {
        recursive: true,
      });
      await writeFile(path.join(appDir, "a", "(g1)", "(g2)", "b", "page.tsx"), EMPTY_PAGE);
      // Next.js's strict route matching drops a route whose slot renders
      // nothing at its URL, so the slot declares its default.
      await writeFile(
        path.join(appDir, "a", "(g1)", "(g2)", "b", "@modal", "default.tsx"),
        EMPTY_PAGE,
      );
      await writeFile(
        path.join(appDir, "a", "(g1)", "(g2)", "b", "@modal", "(..)(..)target", "page.tsx"),
        EMPTY_PAGE,
      );
      await mkdir(path.join(appDir, "target"), { recursive: true });
      await writeFile(path.join(appDir, "target", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const bRoute = routes.find((r) => r.pattern === "/a/b");
      expect(bRoute).toBeDefined();

      const modalSlot = bRoute!.parallelSlots.find((s) => s.name === "modal");
      expect(modalSlot).toBeDefined();
      expect(modalSlot!.interceptingRoutes).toHaveLength(1);
      expect(modalSlot!.interceptingRoutes[0].targetPattern).toBe("/target");
    });
  });

  it("rejects sibling intercept targets that differ only by param name", async () => {
    await withTempDir("vinext-app-intercept-dynamic-conflict-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "feed", "@modal", "(.)photos", "[id]"), { recursive: true });
      await mkdir(path.join(appDir, "feed", "@modal", "(.)photos", "[slug]"), {
        recursive: true,
      });
      await mkdir(path.join(appDir, "feed", "photos", "[id]"), { recursive: true });
      await writeFile(path.join(appDir, "feed", "page.tsx"), EMPTY_PAGE);
      // Next.js's strict route matching drops a route whose slot renders
      // nothing at its URL, so the slot declares its default.
      await writeFile(path.join(appDir, "feed", "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "feed", "photos", "[id]", "page.tsx"), EMPTY_PAGE);
      await writeFile(
        path.join(appDir, "feed", "@modal", "(.)photos", "[id]", "page.tsx"),
        EMPTY_PAGE,
      );
      await writeFile(
        path.join(appDir, "feed", "@modal", "(.)photos", "[slug]", "page.tsx"),
        EMPTY_PAGE,
      );

      invalidateAppRouteCache();
      await expect(appRouter(appDir)).rejects.toThrow(/different slug names/);
    });
  });

  it("excludes private folders (underscore prefix) from route discovery", async () => {
    await withTempDir("vinext-app-private-folder-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      // _components is a private folder — should be excluded
      await mkdir(path.join(appDir, "_components"), { recursive: true });
      await writeFile(path.join(appDir, "_components", "page.tsx"), EMPTY_PAGE);
      // _lib/utils is also private — nested private folder
      await mkdir(path.join(appDir, "_lib", "utils"), { recursive: true });
      await writeFile(path.join(appDir, "_lib", "utils", "page.tsx"), EMPTY_PAGE);
      // Regular routes should still be discovered
      await mkdir(path.join(appDir, "about"), { recursive: true });
      await writeFile(path.join(appDir, "about", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const patterns = routes.map((r) => r.pattern);

      expect(patterns).toContain("/");
      expect(patterns).toContain("/about");
      expect(patterns).not.toContain("/_components");
      expect(patterns).not.toContain("/_lib/utils");
    });
  });
});

describe("matchAppRoute - URL matching", () => {
  it("matches static routes", async () => {
    const routes = await appRouter(APP_FIXTURE_DIR);

    const result = matchAppRoute("/", routes);
    expect(result).not.toBeNull();
    expect(result!.route.pattern).toBe("/");

    const aboutResult = matchAppRoute("/about", routes);
    expect(aboutResult).not.toBeNull();
    expect(aboutResult!.route.pattern).toBe("/about");
  });

  it("matches dynamic routes and extracts params", async () => {
    const routes = await appRouter(APP_FIXTURE_DIR);

    const result = matchAppRoute("/blog/hello-world", routes);
    expect(result).not.toBeNull();
    expect(result!.route.pattern).toBe("/blog/:slug");
    expect(result!.params).toEqual({ slug: "hello-world" });
  });

  it("returns null for unmatched routes", async () => {
    const routes = await appRouter(APP_FIXTURE_DIR);

    const result = matchAppRoute("/nonexistent", routes);
    expect(result).toBeNull();
  });

  it("matches API route handlers", async () => {
    const routes = await appRouter(APP_FIXTURE_DIR);

    const result = matchAppRoute("/api/hello", routes);
    expect(result).not.toBeNull();
    expect(result!.route.routePath).toBeTruthy();
  });

  it("route groups are transparent in URL pattern", async () => {
    const routes = await appRouter(APP_FIXTURE_DIR);
    const patterns = routes.map((r) => r.pattern);

    // (marketing)/features -> /features (no "(marketing)" in URL)
    expect(patterns).toContain("/features");
    expect(patterns.some((p) => p.includes("marketing"))).toBe(false);
  });

  it("matches catch-all routes with multiple segments", async () => {
    const routes = await appRouter(APP_FIXTURE_DIR);

    const result = matchAppRoute("/docs/getting-started/install", routes);
    expect(result).not.toBeNull();
    expect(result!.route.pattern).toBe("/docs/:slug+");
    expect(result!.params.slug).toEqual(["getting-started", "install"]);
  });

  it("matches catch-all routes with single segment", async () => {
    const routes = await appRouter(APP_FIXTURE_DIR);

    const result = matchAppRoute("/docs/intro", routes);
    expect(result).not.toBeNull();
    expect(result!.params.slug).toEqual(["intro"]);
  });

  it("does not match catch-all with zero segments", async () => {
    const routes = await appRouter(APP_FIXTURE_DIR);
    // /docs alone should NOT match [...slug]
    const result = matchAppRoute("/docs", routes);
    expect(result).toBeNull();
  });

  it("matches optional catch-all with zero segments", async () => {
    const routes = await appRouter(APP_FIXTURE_DIR);

    const result = matchAppRoute("/optional", routes);
    expect(result).not.toBeNull();
    expect(result!.route.pattern).toBe("/optional/:path*");
    expect(result!.params).not.toHaveProperty("path");
  });

  it("matches optional catch-all with multiple segments", async () => {
    const routes = await appRouter(APP_FIXTURE_DIR);

    const result = matchAppRoute("/optional/a/b/c", routes);
    expect(result).not.toBeNull();
    expect(result!.params.path).toEqual(["a", "b", "c"]);
  });

  it("rejects malformed non-terminal catch-all patterns in the matcher", () => {
    const malformedRoute = makeTestAppRoute("/:slug+/edit", [":slug+", "edit"]);

    expect(matchAppRoute("/foo", [malformedRoute])).toBeNull();
    expect(matchAppRoute("/foo/edit", [malformedRoute])).toBeNull();
  });

  it("rejects malformed non-terminal optional catch-all patterns in the matcher", () => {
    const malformedRoute = makeTestAppRoute("/:slug*/edit", [":slug*", "edit"]);

    expect(matchAppRoute("/", [malformedRoute])).toBeNull();
    expect(matchAppRoute("/foo/edit", [malformedRoute])).toBeNull();
  });

  it("skips malformed catch-all patterns and continues to later valid routes", () => {
    const malformedRoute = makeTestAppRoute("/:slug+/edit", [":slug+", "edit"]);
    const validRoute = makeTestAppRoute("/foo", ["foo"]);

    const result = matchAppRoute("/foo", [malformedRoute, validRoute]);

    expect(result).not.toBeNull();
    expect(result!.route.pattern).toBe("/foo");
  });

  it("discovers template.tsx files", async () => {
    const routes = await appRouter(APP_FIXTURE_DIR);

    // Root template should be discovered for the home page
    const homeRoute = routes.find((r) => r.pattern === "/");
    expect(homeRoute).toBeDefined();
    expect(homeRoute!.templates.length).toBeGreaterThan(0);
    expect(homeRoute!.templates[0]).toContain("template");
  });

  it("includes templates array even when no template exists", async () => {
    const routes = await appRouter(APP_FIXTURE_DIR);

    // All routes should have a templates array (may be empty or populated)
    for (const route of routes) {
      expect(Array.isArray(route.templates)).toBe(true);
    }
  });

  it("@slot directories do not appear in URL patterns", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const patterns = routes.map((r) => r.pattern);

    // No pattern should contain "@team" or "@analytics"
    expect(patterns.some((p) => p.includes("@"))).toBe(false);
    // Specifically, there should be no route like /dashboard/@team
    expect(patterns).not.toContain("/dashboard/@team");
    expect(patterns).not.toContain("/dashboard/@analytics");
  });

  it("@slot/page.tsx files do not create standalone routes", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const patterns = routes.map((r) => r.pattern);

    // Slot pages should not generate their own routes
    expect(patterns).not.toContain("/dashboard/team");
    expect(patterns).not.toContain("/dashboard/analytics");
  });

  it("discovers parallel slots on dashboard route", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const dashboardRoute = routes.find((r) => r.pattern === "/dashboard");

    expect(dashboardRoute).toBeDefined();
    expect(dashboardRoute!.parallelSlots.length).toBe(2);

    const slotNames = dashboardRoute!.parallelSlots.map((s) => s.name).sort();
    expect(slotNames).toEqual(["analytics", "team"]);
  });

  it("parallel slot pages and defaults are discovered", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const dashboardRoute = routes.find((r) => r.pattern === "/dashboard");
    expect(dashboardRoute).toBeDefined();

    const teamSlot = dashboardRoute!.parallelSlots.find((s) => s.name === "team");
    expect(teamSlot).toBeDefined();
    expect(teamSlot!.pagePath).not.toBeNull();
    expect(teamSlot!.pagePath).toContain("@team");
    expect(teamSlot!.defaultPath).not.toBeNull();
    expect(teamSlot!.defaultPath).toContain("@team");

    const analyticsSlot = dashboardRoute!.parallelSlots.find((s) => s.name === "analytics");
    expect(analyticsSlot).toBeDefined();
    expect(analyticsSlot!.pagePath).not.toBeNull();
    expect(analyticsSlot!.defaultPath).not.toBeNull();
  });

  it("discovers slot-local not-found metadata conventions", async () => {
    await withTempDir("vinext-app-slot-not-found-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "slot", "@foo"), { recursive: true });
      await writeFile(path.join(appDir, "slot", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "slot", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "slot", "@foo", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "slot", "@foo", "not-found.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const route = routes.find((candidate) => candidate.pattern === "/slot");
      const slot = route?.parallelSlots.find((candidate) => candidate.name === "foo");

      expect(slot?.notFoundPath).toBe(canonical(appDir, "slot/@foo/not-found.tsx"));
      expect(slot?.notFoundTreePosition).toBe(0);
    });
  });

  it("discovers layout.tsx inside parallel slot directories", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const dashboardRoute = routes.find((r) => r.pattern === "/dashboard");
    expect(dashboardRoute).toBeDefined();

    // @team has a layout.tsx
    const teamSlot = dashboardRoute!.parallelSlots.find((s) => s.name === "team");
    expect(teamSlot).toBeDefined();
    expect(teamSlot!.layoutPath).not.toBeNull();
    expect(teamSlot!.layoutPath).toContain("@team");
    expect(teamSlot!.layoutPath).toContain("layout.tsx");

    // @analytics does NOT have a layout.tsx
    const analyticsSlot = dashboardRoute!.parallelSlots.find((s) => s.name === "analytics");
    expect(analyticsSlot).toBeDefined();
    expect(analyticsSlot!.layoutPath).toBeNull();
  });

  it("inherited parallel slots preserve layoutPath from parent", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const settingsRoute = routes.find((r) => r.pattern === "/dashboard/settings");
    expect(settingsRoute).toBeDefined();

    // @team slot inherited from dashboard should still have layoutPath
    const teamSlot = settingsRoute!.parallelSlots.find((s) => s.name === "team");
    expect(teamSlot).toBeDefined();
    expect(teamSlot!.layoutPath).not.toBeNull();
    expect(teamSlot!.layoutPath).toContain("@team");
  });

  it("routes without @slot dirs have empty parallelSlots", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const homeRoute = routes.find((r) => r.pattern === "/");

    expect(homeRoute).toBeDefined();
    expect(homeRoute!.parallelSlots).toEqual([]);
  });

  it("decodes URL-encoded directory names into URL patterns", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const patterns = routes.map((r) => r.pattern);

    // %5Fsites directory should decode to _sites in the URL pattern
    expect(patterns).toContain("/_sites/:subdomain");
    // The raw percent-encoded form should NOT appear
    expect(patterns.some((p) => p.includes("%5F"))).toBe(false);
  });

  it("matches requests against decoded URL-encoded routes", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);

    const result = matchAppRoute("/_sites/my-site", routes);
    expect(result).not.toBeNull();
    expect(result!.route.pattern).toBe("/_sites/:subdomain");
    expect(result!.params).toEqual({ subdomain: "my-site" });
  });

  it("keeps encoded slashes distinct from real nested routes", async () => {
    await withTempDir("vinext-app-encoded-slash-route-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "a%2Fb"), { recursive: true });
      await mkdir(path.join(appDir, "a", "b"), { recursive: true });
      await writeFile(path.join(appDir, "a%2Fb", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "a", "b", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const patterns = routes.map((route) => route.pattern);

      expect(patterns).toContain("/a%2Fb");
      expect(patterns).toContain("/a/b");

      expect(matchAppRoute("/a%2Fb", routes)?.route.pattern).toBe("/a%2Fb");
      expect(matchAppRoute("/a/b", routes)?.route.pattern).toBe("/a/b");
    });
  });

  it("prioritizes static-prefix routes over bare catch-all routes", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);

    // /_sites/:subdomain has a static prefix "_sites" and should sort
    // before bare dynamic routes like /:slug at the same depth
    const sitesIdx = routes.findIndex((r) => r.pattern === "/_sites/:subdomain");
    const optionalCatchAllIdx = routes.findIndex((r) => r.pattern === "/optional/:path*");

    expect(sitesIdx).not.toBe(-1);
    expect(optionalCatchAllIdx).not.toBe(-1);
    // Static-prefix route should come before optional catch-all
    expect(sitesIdx).toBeLessThan(optionalCatchAllIdx);
  });

  it("child routes inherit parent parallel slots with default.tsx fallback", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const settingsRoute = routes.find((r) => r.pattern === "/dashboard/settings");

    expect(settingsRoute).toBeDefined();
    // Settings inherits @team and @analytics from dashboard layout
    expect(settingsRoute!.parallelSlots.length).toBe(2);

    const slotNames = settingsRoute!.parallelSlots.map((s) => s.name).sort();
    expect(slotNames).toEqual(["analytics", "team"]);

    // Inherited slots should NOT have pagePath (page.tsx is for /dashboard only)
    const teamSlot = settingsRoute!.parallelSlots.find((s) => s.name === "team");
    expect(teamSlot).toBeDefined();
    expect(teamSlot!.pagePath).toBeNull();
    // But should have defaultPath
    expect(teamSlot!.defaultPath).not.toBeNull();
    expect(teamSlot!.defaultPath).toContain("@team");

    const analyticsSlot = settingsRoute!.parallelSlots.find((s) => s.name === "analytics");
    expect(analyticsSlot).toBeDefined();
    expect(analyticsSlot!.pagePath).toBeNull();
    expect(analyticsSlot!.defaultPath).not.toBeNull();
    expect(analyticsSlot!.defaultPath).toContain("@analytics");
  });

  it("discovers intercepting routes inside parallel slots", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const feedRoute = routes.find((r) => r.pattern === "/feed");

    expect(feedRoute).toBeDefined();
    expect(feedRoute!.parallelSlots.length).toBe(1);

    const modalSlot = feedRoute!.parallelSlots.find((s) => s.name === "modal");
    expect(modalSlot).toBeDefined();
    expect(modalSlot!.interceptingRoutes.length).toBe(1);

    const intercept = modalSlot!.interceptingRoutes[0];
    expect(intercept.convention).toBe("...");
    expect(intercept.targetPattern).toBe("/photos/:id");
    expect(intercept.params).toEqual(["id"]);
    expect(intercept.pagePath).toContain("(...)photos");
  });

  it("discovers intercept not-found from its branch instead of the ordinary slot branch", async () => {
    await withTempDir("vinext-app-intercept-not-found-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      const modalDir = path.join(appDir, "@modal");

      await mkdir(path.join(modalDir, "feed"), { recursive: true });
      await mkdir(path.join(modalDir, "(.)photo", "[id]"), { recursive: true });
      await mkdir(path.join(appDir, "feed"), { recursive: true });
      await mkdir(path.join(appDir, "photo", "[id]"), { recursive: true });

      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "feed", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "photo", "[id]", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(modalDir, "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(modalDir, "not-found.tsx"), EMPTY_PAGE);
      await writeFile(path.join(modalDir, "feed", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(modalDir, "feed", "not-found.tsx"), EMPTY_PAGE);
      await writeFile(path.join(modalDir, "(.)photo", "[id]", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const feedRoute = routes.find((route) => route.pattern === "/feed");
      const modalSlot = feedRoute?.parallelSlots.find((slot) => slot.name === "modal");
      const intercept = modalSlot?.interceptingRoutes.find(
        (candidate) => candidate.targetPattern === "/photo/:id",
      );

      expect(modalSlot?.notFoundPath).toBe(canonical(path.join(modalDir, "feed", "not-found.tsx")));
      expect(modalSlot?.notFoundTreePosition).toBe(1);
      expect(intercept?.notFoundPath).toBe(canonical(path.join(modalDir, "not-found.tsx")));
      expect(intercept?.notFoundBranchSegments).toEqual(["photo", "[id]"]);
      expect(intercept?.notFoundTreePosition).toBe(0);
    });
  });

  it("keeps slot-root not-found ancestry for nested intercept markers", async () => {
    await withTempDir("vinext-app-nested-intercept-not-found-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      const modalDir = path.join(appDir, "@modal");

      await mkdir(path.join(modalDir, "foo", "qux"), { recursive: true });
      await mkdir(path.join(modalDir, "foo", "(.)photo", "[id]"), { recursive: true });
      await mkdir(path.join(modalDir, "foo", "(.)video", "[id]"), { recursive: true });
      await mkdir(path.join(appDir, "foo", "qux"), { recursive: true });
      await mkdir(path.join(appDir, "foo", "photo", "[id]"), { recursive: true });
      await mkdir(path.join(appDir, "foo", "video", "[id]"), { recursive: true });

      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "foo", "qux", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "foo", "photo", "[id]", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "foo", "video", "[id]", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(modalDir, "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(modalDir, "not-found.tsx"), EMPTY_PAGE);
      await writeFile(path.join(modalDir, "foo", "qux", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(modalDir, "foo", "qux", "not-found.tsx"), EMPTY_PAGE);
      await writeFile(path.join(modalDir, "foo", "(.)photo", "[id]", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(modalDir, "foo", "(.)video", "not-found.tsx"), EMPTY_PAGE);
      await writeFile(path.join(modalDir, "foo", "(.)video", "[id]", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const sourceRoute = routes.find((route) => route.pattern === "/foo/qux");
      const modalSlot = sourceRoute?.parallelSlots.find((slot) => slot.name === "modal");
      const intercept = modalSlot?.interceptingRoutes.find(
        (candidate) => candidate.targetPattern === "/foo/photo/:id",
      );
      const localIntercept = modalSlot?.interceptingRoutes.find(
        (candidate) => candidate.targetPattern === "/foo/video/:id",
      );

      expect(modalSlot?.notFoundPath).toBe(
        canonical(path.join(modalDir, "foo", "qux", "not-found.tsx")),
      );
      expect(modalSlot?.notFoundTreePosition).toBe(2);
      expect(intercept?.notFoundPath).toBe(canonical(path.join(modalDir, "not-found.tsx")));
      expect(intercept?.notFoundBranchSegments).toEqual(["foo", "photo", "[id]"]);
      expect(intercept?.notFoundTreePosition).toBe(0);
      expect(localIntercept?.notFoundPath).toBe(
        canonical(path.join(modalDir, "foo", "(.)video", "not-found.tsx")),
      );
      expect(localIntercept?.notFoundBranchSegments).toEqual(["foo", "video", "[id]"]);
      expect(localIntercept?.notFoundTreePosition).toBe(2);
      // Every not-found on the branch gets its own boundary, outermost first.
      expect(modalSlot?.notFoundPaths).toEqual([
        canonical(path.join(modalDir, "not-found.tsx")),
        canonical(path.join(modalDir, "foo", "qux", "not-found.tsx")),
      ]);
      expect(modalSlot?.notFoundTreePositions).toEqual([0, 2]);
      expect(localIntercept?.notFoundPaths).toEqual([
        canonical(path.join(modalDir, "not-found.tsx")),
        canonical(path.join(modalDir, "foo", "(.)video", "not-found.tsx")),
      ]);
      expect(localIntercept?.notFoundTreePositions).toEqual([0, 2]);
    });
  });

  it("finds an inherited slot's not-found files on its mirrored branch", async () => {
    await withTempDir("vinext-app-inherited-slot-not-found-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      const teamDir = path.join(appDir, "@team");

      await mkdir(path.join(teamDir, "x", "[name]"), { recursive: true });
      await mkdir(path.join(appDir, "x", "[id]"), { recursive: true });
      await mkdir(path.join(appDir, "y"), { recursive: true });

      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "x", "[id]", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "y", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(teamDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(teamDir, "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(teamDir, "not-found.tsx"), EMPTY_PAGE);
      await writeFile(path.join(teamDir, "x", "[name]", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(teamDir, "x", "[name]", "not-found.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const teamSlot = (pattern: string) =>
        routes
          .find((route) => route.pattern === pattern)
          ?.parallelSlots.find((slot) => slot.name === "team");

      // The route's [id] mirrors the slot's [name], so the slot renders
      // @team/x/[name] and owns that branch's not-found files.
      const mirrored = teamSlot("/x/:id");
      expect(mirrored?.pagePath).toBe(canonical(path.join(teamDir, "x", "[name]", "page.tsx")));
      expect(mirrored?.notFoundPath).toBe(
        canonical(path.join(teamDir, "x", "[name]", "not-found.tsx")),
      );
      expect(mirrored?.notFoundTreePosition).toBe(2);
      expect(mirrored?.notFoundPaths).toEqual([
        canonical(path.join(teamDir, "not-found.tsx")),
        canonical(path.join(teamDir, "x", "[name]", "not-found.tsx")),
      ]);
      expect(mirrored?.notFoundTreePositions).toEqual([0, 2]);

      // A default branch keeps only the slot root's not-found.
      const fallback = teamSlot("/y");
      expect(fallback?.pagePath).toBeNull();
      expect(fallback?.notFoundPaths).toEqual([canonical(path.join(teamDir, "not-found.tsx"))]);
      expect(fallback?.notFoundTreePositions).toEqual([0]);
    });
  });

  it("finds every error file on a slot's active branch", async () => {
    await withTempDir("vinext-app-slot-errors-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      const teamDir = path.join(appDir, "@team");

      await mkdir(path.join(teamDir, "x", "[id]"), { recursive: true });
      await mkdir(path.join(appDir, "x", "[id]"), { recursive: true });
      await mkdir(path.join(appDir, "y"), { recursive: true });

      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "x", "[id]", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "y", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(teamDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(teamDir, "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(teamDir, "error.tsx"), EMPTY_PAGE);
      await writeFile(path.join(teamDir, "x", "[id]", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(teamDir, "x", "[id]", "error.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const teamSlot = (pattern: string) =>
        routes
          .find((route) => route.pattern === pattern)
          ?.parallelSlots.find((slot) => slot.name === "team");

      const active = teamSlot("/x/:id");
      expect(active?.errorPaths).toEqual([
        canonical(path.join(teamDir, "error.tsx")),
        canonical(path.join(teamDir, "x", "[id]", "error.tsx")),
      ]);
      expect(active?.errorTreePositions).toEqual([0, 2]);

      // A default branch keeps only the slot root's error.
      const fallback = teamSlot("/y");
      expect(fallback?.errorPaths).toEqual([canonical(path.join(teamDir, "error.tsx"))]);
      expect(fallback?.errorTreePositions).toEqual([0]);
    });
  });

  it("keeps source-route not-found ownership for slot-less sibling intercepts", async () => {
    await withTempDir("vinext-app-sibling-intercept-not-found-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      const sourceDir = path.join(appDir, "[locale]", "feed");

      await mkdir(path.join(sourceDir, "(.)photo", "[id]"), { recursive: true });
      await mkdir(path.join(sourceDir, "photo", "[id]"), { recursive: true });
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(sourceDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(sourceDir, "not-found.tsx"), EMPTY_PAGE);
      await writeFile(path.join(sourceDir, "(.)photo", "[id]", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(sourceDir, "photo", "[id]", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const sourceRoute = routes.find((route) => route.pattern === "/:locale/feed");
      const intercept = sourceRoute?.siblingIntercepts.find(
        (candidate) => candidate.targetPattern === "/:locale/feed/photo/:id",
      );

      expect(sourceRoute?.notFoundPath).toBe(canonical(path.join(sourceDir, "not-found.tsx")));
      expect(sourceRoute?.notFoundTreePosition).toBe(2);
      expect(intercept?.notFoundPath).toBeNull();
      expect(intercept?.notFoundTreePosition).toBeNull();
    });
  });

  it("records a sibling intercept's own error, forbidden and unauthorized boundaries", async () => {
    await withTempDir("vinext-app-sibling-intercept-access-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      const sourceDir = path.join(appDir, "feed");
      const interceptDir = path.join(sourceDir, "(.)photo");

      await mkdir(path.join(interceptDir, "[id]"), { recursive: true });
      await mkdir(path.join(sourceDir, "photo", "[id]"), { recursive: true });
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(sourceDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(sourceDir, "forbidden.tsx"), EMPTY_PAGE);
      await writeFile(path.join(sourceDir, "error.tsx"), EMPTY_PAGE);
      await writeFile(path.join(interceptDir, "forbidden.tsx"), EMPTY_PAGE);
      await writeFile(path.join(interceptDir, "error.tsx"), EMPTY_PAGE);
      await writeFile(path.join(interceptDir, "[id]", "unauthorized.tsx"), EMPTY_PAGE);
      await writeFile(path.join(interceptDir, "[id]", "error.tsx"), EMPTY_PAGE);
      await writeFile(path.join(interceptDir, "[id]", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(sourceDir, "photo", "[id]", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const sourceRoute = routes.find((route) => route.pattern === "/feed");
      const intercept = sourceRoute?.siblingIntercepts.find(
        (candidate) => candidate.targetPattern === "/feed/photo/:id",
      );

      // Positions count from the source segment: (.)photo is 1, [id] is 2.
      expect(intercept?.forbiddenPath).toBe(canonical(path.join(interceptDir, "forbidden.tsx")));
      expect(intercept?.forbiddenTreePosition).toBe(1);
      expect(intercept?.unauthorizedPath).toBe(
        canonical(path.join(interceptDir, "[id]", "unauthorized.tsx")),
      );
      expect(intercept?.unauthorizedTreePosition).toBe(2);
      expect(intercept?.forbiddenPaths).toEqual([
        canonical(path.join(interceptDir, "forbidden.tsx")),
      ]);
      expect(intercept?.forbiddenTreePositions).toEqual([1]);
      expect(intercept?.unauthorizedPaths).toEqual([
        canonical(path.join(interceptDir, "[id]", "unauthorized.tsx")),
      ]);
      expect(intercept?.unauthorizedTreePositions).toEqual([2]);
      // The source segment's error.tsx stays the source route's.
      expect(intercept?.errorPaths).toEqual([
        canonical(path.join(interceptDir, "error.tsx")),
        canonical(path.join(interceptDir, "[id]", "error.tsx")),
      ]);
      expect(intercept?.errorTreePositions).toEqual([1, 2]);
    });
  });

  it("records a slot intercept's own error, forbidden and unauthorized boundaries", async () => {
    await withTempDir("vinext-app-slot-intercept-access-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      const slotDir = path.join(appDir, "feed", "@modal");
      const interceptDir = path.join(slotDir, "(.)photo");

      await mkdir(path.join(interceptDir, "[id]"), { recursive: true });
      await mkdir(path.join(appDir, "feed", "photo", "[id]"), { recursive: true });
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "feed", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "feed", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(slotDir, "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(slotDir, "forbidden.tsx"), EMPTY_PAGE);
      await writeFile(path.join(interceptDir, "forbidden.tsx"), EMPTY_PAGE);
      await writeFile(path.join(interceptDir, "[id]", "unauthorized.tsx"), EMPTY_PAGE);
      await writeFile(path.join(interceptDir, "[id]", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(slotDir, "error.tsx"), EMPTY_PAGE);
      await writeFile(path.join(interceptDir, "[id]", "error.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "feed", "photo", "[id]", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const sourceRoute = routes.find((route) => route.pattern === "/feed");
      const intercept = sourceRoute?.parallelSlots
        .find((slot) => slot.name === "modal")
        ?.interceptingRoutes.find((candidate) => candidate.targetPattern === "/feed/photo/:id");

      // Positions count from the slot, as for its not-found files: the slot
      // root is 0, (.)photo is 1, [id] is 2. The singular fields keep the
      // nearest boundary; the arrays keep every one so each segment gets its
      // own.
      expect(intercept?.forbiddenPath).toBe(canonical(path.join(interceptDir, "forbidden.tsx")));
      expect(intercept?.forbiddenTreePosition).toBe(1);
      expect(intercept?.forbiddenPaths).toEqual([
        canonical(path.join(slotDir, "forbidden.tsx")),
        canonical(path.join(interceptDir, "forbidden.tsx")),
      ]);
      expect(intercept?.forbiddenTreePositions).toEqual([0, 1]);
      expect(intercept?.unauthorizedPath).toBe(
        canonical(path.join(interceptDir, "[id]", "unauthorized.tsx")),
      );
      expect(intercept?.unauthorizedTreePosition).toBe(2);
      expect(intercept?.unauthorizedPaths).toEqual([
        canonical(path.join(interceptDir, "[id]", "unauthorized.tsx")),
      ]);
      expect(intercept?.unauthorizedTreePositions).toEqual([2]);
      expect(intercept?.errorPaths).toEqual([
        canonical(path.join(slotDir, "error.tsx")),
        canonical(path.join(interceptDir, "[id]", "error.tsx")),
      ]);
      expect(intercept?.errorTreePositions).toEqual([0, 2]);
    });
  });

  it("discovers intercept layout chains inside parallel slots", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/interception-dynamic-segment/interception-dynamic-segment.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/interception-dynamic-segment/interception-dynamic-segment.test.ts
    await withTempDir("vinext-app-intercept-layout-chain-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");

      await mkdir(path.join(appDir, "@modal", "(.)explicit-layout", "deeper"), {
        recursive: true,
      });
      await mkdir(path.join(appDir, "explicit-layout", "deeper"), {
        recursive: true,
      });

      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "(.)explicit-layout", "layout.tsx"), EMPTY_PAGE);
      await writeFile(
        path.join(appDir, "@modal", "(.)explicit-layout", "deeper", "page.tsx"),
        EMPTY_PAGE,
      );
      await writeFile(path.join(appDir, "explicit-layout", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "explicit-layout", "deeper", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const homeRoute = routes.find((route) => route.pattern === "/");

      expect(homeRoute).toBeDefined();

      const modalSlot = homeRoute!.parallelSlots.find((slot) => slot.name === "modal");
      expect(modalSlot).toBeDefined();
      expect(modalSlot!.interceptingRoutes).toHaveLength(1);
      expect(modalSlot!.interceptingRoutes[0]).toMatchObject({
        convention: ".",
        targetPattern: "/explicit-layout/deeper",
        layoutPaths: [canonical(path.join(appDir, "@modal", "(.)explicit-layout", "layout.tsx"))],
      });
    });
  });

  it("discovers nested intercept layout chains in outermost-to-innermost order", async () => {
    await withTempDir("vinext-app-intercept-layout-depth-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");

      await mkdir(path.join(appDir, "@modal", "(.)foo", "bar", "baz"), {
        recursive: true,
      });
      await mkdir(path.join(appDir, "foo", "bar", "baz"), {
        recursive: true,
      });

      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "(.)foo", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "(.)foo", "loading.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "(.)foo", "bar", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "(.)foo", "bar", "loading.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "(.)foo", "bar", "baz", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "foo", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "foo", "bar", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "foo", "bar", "baz", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const homeRoute = routes.find((route) => route.pattern === "/");

      expect(homeRoute).toBeDefined();

      const modalSlot = homeRoute!.parallelSlots.find((slot) => slot.name === "modal");
      expect(modalSlot).toBeDefined();
      expect(modalSlot!.interceptingRoutes).toHaveLength(1);
      expect(modalSlot!.interceptingRoutes[0]?.layoutPaths).toEqual([
        canonical(path.join(appDir, "@modal", "(.)foo", "layout.tsx")),
        canonical(path.join(appDir, "@modal", "(.)foo", "bar", "layout.tsx")),
      ]);
      expect(modalSlot!.interceptingRoutes[0]?.loadingPaths).toEqual([
        canonical(path.join(appDir, "@modal", "(.)foo", "loading.tsx")),
        canonical(path.join(appDir, "@modal", "(.)foo", "bar", "loading.tsx")),
      ]);
      expect(modalSlot!.interceptingRoutes[0]?.loadingTreePositions).toEqual([1, 2]);
    });
  });

  it("includes loading boundaries on common slot ancestry before an intercept marker", async () => {
    await withTempDir("vinext-app-intercept-common-loading-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");

      await mkdir(path.join(appDir, "@modal", "gallery", "(.)photo"), { recursive: true });
      await mkdir(path.join(appDir, "gallery", "photo"), { recursive: true });
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "gallery", "loading.tsx"), EMPTY_PAGE);
      await writeFile(
        path.join(appDir, "@modal", "gallery", "(.)photo", "loading.tsx"),
        EMPTY_PAGE,
      );
      await writeFile(path.join(appDir, "@modal", "gallery", "(.)photo", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "gallery", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "gallery", "photo", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const galleryRoute = routes.find((route) => route.pattern === "/gallery");
      const modalSlot = galleryRoute?.parallelSlots.find((slot) => slot.name === "modal");
      const intercept = modalSlot?.interceptingRoutes[0];

      expect(intercept?.loadingPaths).toEqual([
        canonical(path.join(appDir, "@modal", "gallery", "loading.tsx")),
        canonical(path.join(appDir, "@modal", "gallery", "(.)photo", "loading.tsx")),
      ]);
      expect(intercept?.loadingTreePositions).toEqual([1, 2]);
      expect(intercept?.branchSegments).toEqual(["gallery", "photo"]);
    });
  });

  it("keeps the layouts on common slot ancestry before an intercept marker", async () => {
    // The intercepted slot replaces the slot's layout chain, so it renders
    // @modal/gallery/layout.tsx around its own branch, as Next.js does.
    await withTempDir("vinext-app-intercept-common-layout-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");

      await mkdir(path.join(appDir, "@modal", "gallery", "(.)photo"), { recursive: true });
      await mkdir(path.join(appDir, "gallery", "photo"), { recursive: true });
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "gallery", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "gallery", "not-found.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "gallery", "(.)photo", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "@modal", "gallery", "(.)photo", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "gallery", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "gallery", "photo", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const galleryRoute = routes.find((route) => route.pattern === "/gallery");
      const modalSlot = galleryRoute?.parallelSlots.find((slot) => slot.name === "modal");
      const intercept = modalSlot?.interceptingRoutes[0];

      expect(intercept?.layoutPaths).toEqual([
        canonical(path.join(appDir, "@modal", "gallery", "layout.tsx")),
        canonical(path.join(appDir, "@modal", "gallery", "(.)photo", "layout.tsx")),
      ]);
      expect(intercept?.layoutSegments).toEqual([["gallery"], ["gallery", "photo"]]);
      expect(intercept?.notFoundPaths).toEqual([
        canonical(path.join(appDir, "@modal", "gallery", "not-found.tsx")),
      ]);
      expect(intercept?.notFoundTreePositions).toEqual([1]);
    });
  });

  it("allows inherited intercepting slots to reuse the same target pattern", async () => {
    await withTempDir("vinext-app-intercept-inherited-slot-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");

      await mkdir(path.join(appDir, "intercepting-routes", "@modal", "(.)photo", "[id]"), {
        recursive: true,
      });
      await mkdir(path.join(appDir, "intercepting-routes", "photo", "[id]"), {
        recursive: true,
      });

      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "intercepting-routes", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "intercepting-routes", "page.tsx"), EMPTY_PAGE);
      await writeFile(
        path.join(appDir, "intercepting-routes", "photo", "[id]", "page.tsx"),
        EMPTY_PAGE,
      );
      await writeFile(
        path.join(appDir, "intercepting-routes", "@modal", "default.tsx"),
        EMPTY_PAGE,
      );
      await writeFile(
        path.join(appDir, "intercepting-routes", "@modal", "(.)photo", "[id]", "page.tsx"),
        EMPTY_PAGE,
      );

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);

      const galleryRoute = routes.find((route) => route.pattern === "/intercepting-routes");
      const detailRoute = routes.find(
        (route) => route.pattern === "/intercepting-routes/photo/:id",
      );

      expect(galleryRoute).toBeDefined();
      expect(detailRoute).toBeDefined();

      const galleryModal = galleryRoute!.parallelSlots.find((slot) => slot.name === "modal");
      const detailModal = detailRoute!.parallelSlots.find((slot) => slot.name === "modal");

      expect(galleryModal?.interceptingRoutes[0]?.targetPattern).toBe(
        "/intercepting-routes/photo/:id",
      );
      expect(detailModal?.interceptingRoutes[0]?.targetPattern).toBe(
        "/intercepting-routes/photo/:id",
      );
      expect(detailModal?.interceptingRoutes[0]?.pagePath).toBe(
        galleryModal?.interceptingRoutes[0]?.pagePath,
      );
    });
  });

  it("intercepting route pages are not standalone routes", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const patterns = routes.map((r) => r.pattern);

    // The intercepting page should not create a standalone route at its intercept path
    // (it lives inside @modal which is filtered from route discovery)
    expect(patterns.some((p) => p.includes("("))).toBe(false);
    // But the actual target route should exist
    expect(patterns).toContain("/photos/:id");
  });

  it("discovers the full photo page as a regular route", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const photoRoute = routes.find((r) => r.pattern === "/photos/:id");

    expect(photoRoute).toBeDefined();
    expect(photoRoute!.isDynamic).toBe(true);
    expect(photoRoute!.params).toEqual(["id"]);
    expect(photoRoute!.pagePath).toContain("photos/[id]/page.tsx");
  });

  it("discovers forbidden.tsx boundary file at the root", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const homeRoute = routes.find((r) => r.pattern === "/");
    expect(homeRoute).toBeDefined();
    expect(homeRoute!.forbiddenPath).toBeTruthy();
    expect(homeRoute!.forbiddenPath).toContain("forbidden.tsx");
  });

  it("discovers unauthorized.tsx boundary file at the root", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const homeRoute = routes.find((r) => r.pattern === "/");
    expect(homeRoute).toBeDefined();
    expect(homeRoute!.unauthorizedPath).toBeTruthy();
    expect(homeRoute!.unauthorizedPath).toContain("unauthorized.tsx");
  });

  // --- Parallel slot sub-routes ---

  it("generates routes for nested pages inside parallel slots", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    // @team/members/page.tsx should create a route at /dashboard/members
    const membersRoute = routes.find((r) => r.pattern === "/dashboard/members");
    expect(membersRoute).toBeDefined();
  });

  it("slot sub-route uses parent default.tsx as page", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const membersRoute = routes.find((r) => r.pattern === "/dashboard/members");
    expect(membersRoute).toBeDefined();
    // The children slot uses dashboard/default.tsx as the page component
    expect(membersRoute!.pagePath).not.toBeNull();
    expect(membersRoute!.pagePath).toContain("default.tsx");
    expect(membersRoute!.pagePath).toContain("dashboard");
  });

  it("slot sub-route has matching slot with sub-page path", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const membersRoute = routes.find((r) => r.pattern === "/dashboard/members");
    expect(membersRoute).toBeDefined();

    // @team slot should point to the sub-page
    const teamSlot = membersRoute!.parallelSlots.find((s) => s.name === "team");
    expect(teamSlot).toBeDefined();
    expect(teamSlot!.pagePath).not.toBeNull();
    expect(teamSlot!.pagePath).toContain("@team");
    expect(teamSlot!.pagePath).toContain("members");

    // @analytics slot has no members sub-page, should have null pagePath
    const analyticsSlot = membersRoute!.parallelSlots.find((s) => s.name === "analytics");
    expect(analyticsSlot).toBeDefined();
    expect(analyticsSlot!.pagePath).toBeNull();
    // But should still have defaultPath
    expect(analyticsSlot!.defaultPath).not.toBeNull();
  });

  it("slot sub-route inherits parent layouts", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const membersRoute = routes.find((r) => r.pattern === "/dashboard/members");
    const dashboardRoute = routes.find((r) => r.pattern === "/dashboard");
    expect(membersRoute).toBeDefined();
    expect(dashboardRoute).toBeDefined();

    // Should have same layouts as the parent route
    expect(membersRoute!.layouts).toEqual(dashboardRoute!.layouts);
  });

  // The page and the slot-only URL must share the layout's children slot, so
  // a soft navigation between them can keep the page in that slot.
  // The slot-only URL renders the children default.tsx that strict route
  // matching (Next.js 16.4.6) requires there.
  it("binds a layout's own page to the children slot its slot-only URLs give their default", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const pageRoute = routes.find((r) => r.pattern === "/slot-subpage-children");
    const drawerRoute = routes.find((r) => r.pattern === "/slot-subpage-children/drawer");

    expect(pageRoute?.childrenSlot).toEqual({
      id: "slot:children:/slot-subpage-children",
      ownerTreePath: "/slot-subpage-children",
      state: "active",
    });
    expect(drawerRoute?.pagePath).toBe(
      canonical(path.join(APP_FIXTURE_DIR, "slot-subpage-children", "default.tsx")),
    );
    expect(drawerRoute?.childrenSlot).toMatchObject({
      id: "slot:children:/slot-subpage-children",
      state: "default",
      synthetic: true,
    });
  });

  // A layout-only route whose own slot page matches its URL renders its
  // default.tsx in the children slot its ordinary pages fill, as a slot
  // sub-route does. That default is the route's page, and it must not take
  // the children slot as an active page would, or a soft navigation from an
  // ordinary page would replace that page instead of keeping it
  // (reuseActiveSegmentInDefaultSlot in Next.js's render-tree.ts).
  it("binds a layout-only slot route's ordinary pages to the children slot it gives its default", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const layoutRoute = routes.find((r) => r.pattern === "/layout-declared-children");
    const otherRoute = routes.find((r) => r.pattern === "/layout-declared-children/other");

    expect(layoutRoute?.pagePath).toBe(
      canonical(path.join(APP_FIXTURE_DIR, "layout-declared-children", "default.tsx")),
    );
    expect(layoutRoute?.childrenSlot).toEqual({
      id: "slot:children:/layout-declared-children",
      ownerTreePath: "/layout-declared-children",
      state: "default",
      synthetic: true,
      declared: true,
    });
    expect(otherRoute?.childrenSlot).toEqual({
      id: "slot:children:/layout-declared-children",
      ownerTreePath: "/layout-declared-children",
      state: "active",
    });
  });

  // Without that default (only valid under `deprecated.looseRouteMatching`),
  // the children slot is unmatched there and Next.js renders its built-in
  // default, which calls notFound().
  it("binds a layout-only slot route's ordinary pages to the children slot it leaves unmatched", async () => {
    await withTempDir("vinext-app-layout-declared-children-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      await mkdir(path.join(appDir, "box", "other"), { recursive: true });
      await mkdir(path.join(appDir, "box", "@panel"), { recursive: true });
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "box", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "box", "other", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "box", "@panel", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "box", "@panel", "default.tsx"), EMPTY_PAGE);

      // Strict route matching prunes /box, whose children slot has no page
      // or default (normalize-catchall-routes.ts, pruneUnrenderableRoutes).
      invalidateAppRouteCache();
      expect((await appRouter(appDir)).some((r) => r.pattern === "/box")).toBe(false);

      setStrictRouteMatching(false);
      invalidateAppRouteCache();
      let routes: AppRoute[];
      try {
        routes = await appRouter(appDir);
      } finally {
        setStrictRouteMatching(true);
        invalidateAppRouteCache();
      }
      const layoutRoute = routes.find((r) => r.pattern === "/box");
      const otherRoute = routes.find((r) => r.pattern === "/box/other");

      expect(layoutRoute?.pagePath).toBeNull();
      expect(layoutRoute?.childrenSlot).toEqual({
        id: "slot:children:/box",
        ownerTreePath: "/box",
        state: "unmatched",
        synthetic: true,
        declared: true,
      });
      expect(otherRoute?.childrenSlot).toEqual({
        id: "slot:children:/box",
        ownerTreePath: "/box",
        state: "active",
      });
    });
  });

  // Ported from Next.js:
  // test/e2e/app-dir/explicit-parallel-route-children-detection ("finds route
  // targets nested beneath an ordinary children branch")
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/explicit-parallel-route-children-detection/explicit-parallel-route-children-detection.test.ts
  // `content` is a real children branch of /nested although its pages are all
  // below named slots, so /nested/content/anything renders content's @left and
  // @right with /nested's @sidebar catch-all beside them.
  it("finds route targets nested beneath an ordinary children branch", async () => {
    await withTempDir("vinext-app-nested-children-detection-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");
      const nested = path.join(appDir, "nested");
      for (const dir of [
        path.join(nested, "@sidebar", "[...slug]"),
        path.join(nested, "content", "@left", "[...slug]"),
        path.join(nested, "content", "@right", "[...slug]"),
      ]) {
        await mkdir(dir, { recursive: true });
      }
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(nested, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(nested, "@sidebar", "[...slug]", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(nested, "content", "layout.tsx"), EMPTY_PAGE);
      for (const slot of ["@left", "@right"]) {
        await writeFile(path.join(nested, "content", slot, "[...slug]", "page.tsx"), EMPTY_PAGE);
      }

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const route = routes.find((r) => r.pattern === "/nested/content/:slug+");
      expect(route).toBeDefined();
      const slotPage = (name: string) =>
        route!.parallelSlots.find((slot) => slot.name === name)?.pagePath;
      expect(slotPage("sidebar")).toBe(
        canonical(path.join(nested, "@sidebar", "[...slug]", "page.tsx")),
      );
      expect(slotPage("left")).toBe(
        canonical(path.join(nested, "content", "@left", "[...slug]", "page.tsx")),
      );
      expect(slotPage("right")).toBe(
        canonical(path.join(nested, "content", "@right", "[...slug]", "page.tsx")),
      );
    });
  });

  it("discovers layout routes whose own content is parallel slot pages", async () => {
    await withTempDir("vinext-app-layout-parallel-slot-route-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");

      await mkdir(path.join(appDir, "users", "[username]", "@feed"), { recursive: true });
      await mkdir(path.join(appDir, "users", "[username]", "@modal"), { recursive: true });
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "users", "[username]", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "users", "[username]", "@feed", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "users", "[username]", "@feed", "default.tsx"), EMPTY_PAGE);
      await writeFile(
        path.join(appDir, "users", "[username]", "@modal", "default.tsx"),
        EMPTY_PAGE,
      );

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const route = routes.find((r) => r.pattern === "/users/:username");

      expect(route).toBeDefined();
      expect(route!.pagePath).toBeNull();
      expect(route!.parallelSlots.map((slot) => slot.name).sort()).toEqual(["feed", "modal"]);
      expect(route!.parallelSlots.find((slot) => slot.name === "feed")!.pagePath).toContain(
        canonical(path.join("@feed", "page.tsx")),
      );
    });
  });

  it("discovers nested parallel slot sub-routes from layout-only parent", async () => {
    // Ported from Next.js: test/e2e/app-dir/parallel-routes-and-interception/parallel-routes-and-interception.test.ts (line 510)
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/parallel-routes-and-interception/parallel-routes-and-interception.test.ts
    // Next.js fixture: app/parallel-nested/home/layout.tsx + @parallelB/default.tsx + @parallelB/nested/page.tsx (no home/page.tsx)
    await withTempDir("vinext-app-nested-parallel-slot-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");

      await mkdir(path.join(appDir, "parallel-nested", "home", "@parallelB", "nested"), {
        recursive: true,
      });
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "parallel-nested", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "parallel-nested", "home", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "parallel-nested", "home", "loading.tsx"), EMPTY_PAGE);
      await writeFile(
        path.join(appDir, "parallel-nested", "home", "@parallelB", "default.tsx"),
        EMPTY_PAGE,
      );
      await writeFile(
        path.join(appDir, "parallel-nested", "home", "@parallelB", "nested", "page.tsx"),
        EMPTY_PAGE,
      );
      await writeFile(
        path.join(appDir, "parallel-nested", "home", "@parallelB", "nested", "loading.tsx"),
        EMPTY_PAGE,
      );

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const patterns = routes.map((r) => r.pattern);

      // Parent layout-only route should exist
      expect(patterns).toContain("/parallel-nested/home");
      const parentRoute = routes.find((r) => r.pattern === "/parallel-nested/home")!;
      expect(parentRoute.pagePath).toBeNull();
      expect(parentRoute.loadingPath).toContain(canonical(path.join("home", "loading.tsx")));
      expect(parentRoute.parallelSlots.map((slot) => slot.name).sort()).toEqual(["parallelB"]);

      // Nested slot sub-route should be discovered even though parent has no page.tsx
      expect(patterns).toContain("/parallel-nested/home/nested");
      const nestedRoute = routes.find((r) => r.pattern === "/parallel-nested/home/nested")!;
      expect(nestedRoute.loadingPath).toBeNull();
      expect(nestedRoute.loadingPaths).toEqual(parentRoute.loadingPaths);
      expect(nestedRoute.loadingTreePositions).toEqual(parentRoute.loadingTreePositions);
      expect(nestedRoute.parallelSlots.map((slot) => slot.name).sort()).toEqual(["parallelB"]);
      const parallelBSlot = nestedRoute.parallelSlots.find((slot) => slot.name === "parallelB")!;
      expect(parallelBSlot.pagePath).toContain(
        canonical(path.join("@parallelB", "nested", "page.tsx")),
      );
      expect(parallelBSlot.loadingPaths).toEqual([
        canonical(
          path.join(appDir, "parallel-nested", "home", "@parallelB", "nested", "loading.tsx"),
        ),
      ]);
      expect(parallelBSlot.loadingTreePositions).toEqual([1]);
    });
  });

  // --- Hyphenated param names (issue #71) ---

  it("discovers optional catch-all with hyphenated param name [[...sign-in]]", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const patterns = routes.map((r) => r.pattern);

    // [[...sign-in]] should produce :sign-in* pattern
    expect(patterns).toContain("/sign-in/:sign-in*");
  });

  it("hyphenated optional catch-all has correct params and isDynamic", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const route = routes.find((r) => r.pattern === "/sign-in/:sign-in*");

    expect(route).toBeDefined();
    expect(route!.isDynamic).toBe(true);
    expect(route!.params).toContain("sign-in");
  });

  it("matches hyphenated optional catch-all with zero segments", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);

    const result = matchAppRoute("/sign-in", routes);
    expect(result).not.toBeNull();
    expect(result!.route.pattern).toBe("/sign-in/:sign-in*");
    expect(result!.params).not.toHaveProperty("sign-in");
  });

  it("matches hyphenated optional catch-all with segments", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);

    const result = matchAppRoute("/sign-in/sso/callback", routes);
    expect(result).not.toBeNull();
    expect(result!.route.pattern).toBe("/sign-in/:sign-in*");
    expect(result!.params["sign-in"]).toEqual(["sso", "callback"]);
  });

  it("discovers dynamic segment with hyphenated param name [auth-method]", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);
    const patterns = routes.map((r) => r.pattern);

    // [auth-method] should produce :auth-method pattern
    expect(patterns).toContain("/auth/:auth-method");
  });

  it("matches dynamic segment with hyphenated param name", async () => {
    invalidateAppRouteCache();
    const routes = await appRouter(APP_FIXTURE_DIR);

    const result = matchAppRoute("/auth/google", routes);
    expect(result).not.toBeNull();
    expect(result!.route.pattern).toBe("/auth/:auth-method");
    expect(result!.params["auth-method"]).toBe("google");
  });

  // --- Inherited parallel slots ---

  it("does not attach pre-root parallel slots when the root layout is below app", async () => {
    // Next.js allows multiple root layouts when app/layout is omitted:
    // https://github.com/vercel/next.js/blob/ae61573e062e900050b8e6b24626e450accc4570/docs/01-app/03-api-reference/03-file-conventions/layout.mdx#L140-L145
    // Parallel route children above the selected root layout are not available to that root:
    // https://github.com/vercel/next.js/blob/ae61573e062e900050b8e6b24626e450accc4570/packages/next/src/server/app-render/create-component-tree.tsx#L1273-L1290
    await withTempDir("vinext-app-pre-root-parallel-slot-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");

      await mkdir(path.join(appDir, "@modal"), { recursive: true });
      await mkdir(path.join(appDir, "(group)"), { recursive: true });
      await writeFile(path.join(appDir, "@modal", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "(group)", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "(group)", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const homeRoute = routes.find((route) => route.pattern === "/");

      expect(homeRoute).toBeDefined();
      expect(homeRoute!.layouts).toEqual([canonical(path.join(appDir, "(group)", "layout.tsx"))]);
      expect(homeRoute!.parallelSlots.find((slot) => slot.name === "modal")).toBeUndefined();
    });
  });

  it("attaches parallel slots inside the selected root layout subtree", async () => {
    await withTempDir("vinext-app-root-subtree-parallel-slot-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");

      await mkdir(path.join(appDir, "(group)", "@modal"), { recursive: true });
      await writeFile(path.join(appDir, "(group)", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "(group)", "page.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "(group)", "@modal", "default.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const homeRoute = routes.find((route) => route.pattern === "/");

      expect(homeRoute).toBeDefined();
      const modalSlot = homeRoute!.parallelSlots.find((slot) => slot.name === "modal");
      expect(modalSlot).toBeDefined();
      expect(modalSlot!.ownerDir).toBe(canonical(path.join(appDir, "(group)", "@modal")));
      expect(modalSlot!.layoutIndex).toBe(0);
      expect(modalSlot!.defaultPath).toBe(
        canonical(path.join(appDir, "(group)", "@modal", "default.tsx")),
      );
    });
  });

  it("preserves same-named parallel slots from multiple layout levels", async () => {
    await withTempDir("vinext-app-parallel-slot-priority-", async (tmpDir) => {
      const appDir = path.join(tmpDir, "app");

      // Root-level @sidebar
      await mkdir(path.join(appDir, "@sidebar"), { recursive: true });
      await writeFile(path.join(appDir, "@sidebar", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "page.tsx"), EMPTY_PAGE);

      // Dashboard-level @sidebar (closer ancestor to /dashboard/settings)
      await mkdir(path.join(appDir, "dashboard", "@sidebar"), { recursive: true });
      await writeFile(path.join(appDir, "dashboard", "@sidebar", "default.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "dashboard", "layout.tsx"), EMPTY_PAGE);
      await writeFile(path.join(appDir, "dashboard", "page.tsx"), EMPTY_PAGE);

      // The leaf route
      await mkdir(path.join(appDir, "dashboard", "settings"), { recursive: true });
      await writeFile(path.join(appDir, "dashboard", "settings", "page.tsx"), EMPTY_PAGE);

      invalidateAppRouteCache();
      const routes = await appRouter(appDir);
      const settingsRoute = routes.find((r) => r.pattern === "/dashboard/settings");
      expect(settingsRoute).toBeDefined();

      const sidebarSlots = settingsRoute!.parallelSlots.filter((s) => s.name === "sidebar");
      expect(sidebarSlots).toHaveLength(2);

      const sidebarByOwner = new Map(
        sidebarSlots.map((slot) => [toSlash(path.relative(appDir, slot.ownerDir)), slot]),
      );

      expect([...sidebarByOwner.keys()].sort()).toEqual(["@sidebar", "dashboard/@sidebar"]);
      expect(sidebarByOwner.get("@sidebar")!.layoutIndex).toBe(0);
      expect(sidebarByOwner.get("dashboard/@sidebar")!.layoutIndex).toBe(1);
    });
  });
});

// --- Pages Router: hyphenated param names ---

describe("pagesRouter - hyphenated param names", () => {
  it("discovers optional catch-all with hyphenated param name [[...sign-up]]", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);
    const patterns = routes.map((r) => r.pattern);

    // [[...sign-up]] should produce :sign-up* pattern
    expect(patterns).toContain("/sign-up/:sign-up*");
  });

  it("hyphenated optional catch-all has correct params and isDynamic", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);
    const route = routes.find((r) => r.pattern === "/sign-up/:sign-up*");

    expect(route).toBeDefined();
    expect(route!.isDynamic).toBe(true);
    expect(route!.params).toContain("sign-up");
  });

  it("matches hyphenated optional catch-all with zero segments", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);

    const result = matchRoute("/sign-up", routes);
    expect(result).not.toBeNull();
    expect(result!.route.pattern).toBe("/sign-up/:sign-up*");
    expect(result!.params).not.toHaveProperty("sign-up");
  });

  it("matches hyphenated optional catch-all with segments", async () => {
    const routes = await pagesRouter(FIXTURE_DIR);

    const result = matchRoute("/sign-up/step/2", routes);
    expect(result).not.toBeNull();
    expect(result!.route.pattern).toBe("/sign-up/:sign-up*");
    expect(result!.params["sign-up"]).toEqual(["step", "2"]);
  });
});

describe("pagesRouter - dotted/colon param names (Next.js parity)", () => {
  it("discovers dynamic segments with dots", async () => {
    await withTempDir("vinext-pages-dotted-param-", async (tmpDir) => {
      const pagesDir = path.join(tmpDir, "pages");
      await mkdir(path.join(pagesDir, "products"), { recursive: true });
      await writeFile(
        path.join(pagesDir, "products", "[variant.id].tsx"),
        "export default function Page() { return null; }",
      );

      invalidateRouteCache(pagesDir);
      const routes = await pagesRouter(pagesDir);
      const patterns = routes.map((r) => r.pattern);

      expect(patterns).toContain("/products/:variant.id");
      invalidateRouteCache(pagesDir);
    });
  });

  // `:` is a reserved character in Windows filenames — it delimits an NTFS
  // alternate data stream, so writing `[repo:name].tsx` there silently produces
  // a `[repo` file instead. The scenario is unreachable on Windows, so gate it
  // to POSIX and keep the assertion unconditional.
  it.runIf(process.platform !== "win32")("discovers dynamic segments with colons", async () => {
    await withTempDir("vinext-pages-colon-param-", async (tmpDir) => {
      const pagesDir = path.join(tmpDir, "pages");
      await mkdir(path.join(pagesDir, "repos"), { recursive: true });
      await writeFile(
        path.join(pagesDir, "repos", "[repo:name].tsx"),
        "export default function Page() { return null; }",
      );

      invalidateRouteCache(pagesDir);
      const routes = await pagesRouter(pagesDir);
      const patterns = routes.map((r) => r.pattern);

      expect(patterns).toContain("/repos/:repo:name");
      invalidateRouteCache(pagesDir);
    });
  });

  it("extracts params correctly for dotted dynamic segments", async () => {
    await withTempDir("vinext-pages-dotted-match-", async (tmpDir) => {
      const pagesDir = path.join(tmpDir, "pages");
      await mkdir(pagesDir, { recursive: true });
      await writeFile(
        path.join(pagesDir, "[variant.id].tsx"),
        "export default function Page() { return null; }",
      );

      invalidateRouteCache(pagesDir);
      const routes = await pagesRouter(pagesDir);
      const result = matchRoute("/abc", routes);

      expect(result).not.toBeNull();
      expect(result!.route.pattern).toBe("/:variant.id");
      expect(result!.params["variant.id"]).toBe("abc");
      invalidateRouteCache(pagesDir);
    });
  });

  // The + and * cases are split because `*` is a reserved character in Windows
  // filenames — a literal `[id*].tsx` file can't exist there, so that scenario
  // is gated to POSIX (where it's reachable).
  it("skips routes whose param names end in + (would collide with internal modifiers)", async () => {
    await withTempDir("vinext-pages-skip-plus-", async (tmpDir) => {
      const pagesDir = path.join(tmpDir, "pages");
      await mkdir(pagesDir, { recursive: true });
      await writeFile(
        path.join(pagesDir, "[id+].tsx"),
        "export default function Page() { return null; }",
      );

      invalidateRouteCache(pagesDir);
      const routes = await pagesRouter(pagesDir);

      // Skipped entirely to avoid ambiguity with internal :name+ / :name* modifiers
      expect(routes).toHaveLength(0);
      invalidateRouteCache(pagesDir);
    });
  });

  it.runIf(process.platform !== "win32")(
    "skips routes whose param names end in * (would collide with internal modifiers)",
    async () => {
      await withTempDir("vinext-pages-skip-star-", async (tmpDir) => {
        const pagesDir = path.join(tmpDir, "pages");
        await mkdir(pagesDir, { recursive: true });
        await writeFile(
          path.join(pagesDir, "[id*].tsx"),
          "export default function Page() { return null; }",
        );

        invalidateRouteCache(pagesDir);
        const routes = await pagesRouter(pagesDir);

        // Skipped entirely to avoid ambiguity with internal :name+ / :name* modifiers
        expect(routes).toHaveLength(0);
        invalidateRouteCache(pagesDir);
      });
    },
  );
});
