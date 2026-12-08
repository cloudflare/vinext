/**
 * `assetPrefix` integration tests.
 *
 * Mirrors Next.js's `assetPrefix` behaviour:
 *  - Path prefix (e.g. `/custom-asset-prefix`): every emitted script/CSS URL
 *    starts with that prefix and lives under `_next/static/` to match
 *    Next.js's URL convention. Fetching those URLs from the prod server
 *    must succeed.
 *  - Absolute URL (e.g. `https://cdn.example.com`): emitted URLs are fully
 *    qualified — runtime serving on the deployment origin is a no-op.
 *  - Combined with `basePath`: routes stay under `basePath`, assets under
 *    `assetPrefix`. They are independent.
 *  - Unset (default): URLs live under `/_next/static/` — the Next.js
 *    canonical convention. On-disk layout mirrors the URL so the
 *    static-file layer can serve hits and naturally return plain-text
 *    `404 + "Not Found"` on misses.
 *
 * Ported from Next.js: test/e2e/app-dir/asset-prefix/asset-prefix.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/asset-prefix/asset-prefix.test.ts
 *
 * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/assetPrefix
 */

import { describe, it, expect, afterAll, vi } from "vite-plus/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build, createBuilder, resolveConfig } from "vite";
import vinext from "../packages/vinext/src/index.js";
import {
  isAbsoluteAssetPrefix,
  isNextStaticPath,
  resolveAssetUrlPrefix,
  resolveAssetsDir,
  assetPrefixPathname,
  ASSET_PREFIX_URL_DIR,
} from "../packages/vinext/src/utils/asset-prefix.js";
import { manifestFileWithAssetPrefix } from "../packages/vinext/src/utils/manifest-paths.js";
import { createWorkerFileNames } from "../packages/vinext/src/build/client-build-config.js";
import {
  resolveAppRouterAssetPath,
  resolveServiceWorkerAssetPath,
} from "../packages/vinext/src/server/prod-server.js";
import { normalizeAssetPrefix } from "../packages/vinext/src/config/next-config.js";
import { renderVinextBuiltUrl } from "../packages/vinext/src/utils/built-asset-url.js";

const APP_FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-basic");
const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");

// ── Unit tests on the asset-prefix helpers ────────────────────────────────────

describe("normalizeAssetPrefix", () => {
  it("returns an empty string when unset, null, or empty", () => {
    expect(normalizeAssetPrefix(undefined)).toBe("");
    expect(normalizeAssetPrefix(null)).toBe("");
    expect(normalizeAssetPrefix("")).toBe("");
    expect(normalizeAssetPrefix("   ")).toBe("");
  });

  it("trims trailing slashes and preserves a path prefix", () => {
    expect(normalizeAssetPrefix("/cdn")).toBe("/cdn");
    expect(normalizeAssetPrefix("/cdn/")).toBe("/cdn");
    expect(normalizeAssetPrefix("/cdn//")).toBe("/cdn");
    expect(normalizeAssetPrefix("/custom-asset-prefix")).toBe("/custom-asset-prefix");
  });

  it("adds a leading slash to bare path prefixes", () => {
    // Next.js accepts both `cdn` and `/cdn`; normalize to the leading-slash form.
    expect(normalizeAssetPrefix("cdn")).toBe("/cdn");
  });

  it("preserves absolute URLs verbatim (sans trailing slash)", () => {
    expect(normalizeAssetPrefix("https://cdn.example.com")).toBe("https://cdn.example.com");
    expect(normalizeAssetPrefix("https://cdn.example.com/")).toBe("https://cdn.example.com");
    expect(normalizeAssetPrefix("https://cdn.example.com/sub")).toBe("https://cdn.example.com/sub");
    expect(normalizeAssetPrefix("HTTP://cdn.example.com")).toBe("HTTP://cdn.example.com");
  });

  it("throws on non-string values to surface config typos early", () => {
    expect(() => normalizeAssetPrefix(42 as unknown as string)).toThrow(/must be a string/);
    expect(() => normalizeAssetPrefix({} as unknown as string)).toThrow(/must be a string/);
  });

  it("throws on unparseable absolute URLs", () => {
    // A URL that begins with the http(s) scheme but cannot be parsed —
    // the colon-only host triggers `URL.canParse` to return false.
    expect(() => normalizeAssetPrefix("https://:::")).toThrow(/parseable URL/);
  });
});

describe("isAbsoluteAssetPrefix", () => {
  it("is true for http/https URLs and false for path prefixes or empty", () => {
    expect(isAbsoluteAssetPrefix("https://cdn.example.com")).toBe(true);
    expect(isAbsoluteAssetPrefix("http://cdn.example.com")).toBe(true);
    expect(isAbsoluteAssetPrefix("HTTPS://cdn.example.com")).toBe(true);
    expect(isAbsoluteAssetPrefix("/custom-asset-prefix")).toBe(false);
    expect(isAbsoluteAssetPrefix("")).toBe(false);
  });
});

describe("resolveAssetsDir", () => {
  it("returns `_next/static` when no prefix is configured (Next.js canonical default)", () => {
    expect(resolveAssetsDir("")).toBe(ASSET_PREFIX_URL_DIR);
  });

  it("returns `<prefix>/_next/static` for path prefixes so disk and URL align", () => {
    expect(resolveAssetsDir("/custom-asset-prefix")).toBe("custom-asset-prefix/_next/static");
    expect(resolveAssetsDir("/cdn")).toBe(`cdn/${ASSET_PREFIX_URL_DIR}`);
  });

  it("returns `_next/static` for absolute-URL prefixes — the CDN owns the URL prefix", () => {
    expect(resolveAssetsDir("https://cdn.example.com")).toBe(ASSET_PREFIX_URL_DIR);
    expect(resolveAssetsDir("https://cdn.example.com/sub")).toBe(ASSET_PREFIX_URL_DIR);
  });
});

describe("renderVinextBuiltUrl", () => {
  it("appends deployment IDs without an asset prefix", () => {
    expect(renderVinextBuiltUrl("_next/static/chunk.js", "", "dpl_123")).toBe(
      "/_next/static/chunk.js?dpl=dpl_123",
    );
  });

  it("versions chunks JavaScript hosts name, as the imports between chunks are (#3437)", () => {
    // Next.js test/e2e/app-dir/worker: every `/_next/` request carries `dpl`.
    expect(renderVinextBuiltUrl("_next/static/chunk.js", "", "dpl_123", "js")).toBe(
      "/_next/static/chunk.js?dpl=dpl_123",
    );
    expect(renderVinextBuiltUrl("_next/static/chunk.js", "", undefined, "js")).toBe(
      "/_next/static/chunk.js",
    );
    expect(
      renderVinextBuiltUrl("_next/static/media/font.abcd1234.woff2", "", "dpl_123", "js"),
    ).toBe("/_next/static/media/font.abcd1234.woff2");
  });

  it("versions stylesheets JavaScript hosts name, like the links the server renders", () => {
    expect(renderVinextBuiltUrl("_next/static/css/page.css", "", "dpl_123", "js")).toBe(
      "/_next/static/css/page.css?dpl=dpl_123",
    );
    expect(renderVinextBuiltUrl("cdn/_next/static/css/page.css", "/cdn", "dpl_123", "js")).toBe(
      "/cdn/_next/static/css/page.css?dpl=dpl_123",
    );
  });

  it("versions worker entries and worker-owned assets", () => {
    expect(
      renderVinextBuiltUrl(
        "_next/static/workers/image-worker.js",
        "",
        "dpl_123",
        "js",
        "_next/static/chunks/page.js",
      ),
    ).toBe("/_next/static/workers/image-worker.js?dpl=dpl_123");
    expect(
      renderVinextBuiltUrl(
        "_next/static/test-image.png",
        "",
        "dpl_123",
        "js",
        "_next/static/workers/image-worker.js",
      ),
    ).toBe("/_next/static/test-image.png?dpl=dpl_123");
  });

  it("keeps font files referenced from CSS query-free", () => {
    // Fonts are content-hashed and preloaded by their bare URL (see
    // tests/app-router-font-google-prod.test.ts); a deployment query on the
    // `@font-face` url() would make the browser download them twice.
    for (const ext of ["woff2", "woff", "ttf", "otf", "eot"]) {
      expect(
        renderVinextBuiltUrl(`_next/static/media/font.abcd1234.${ext}`, "", "dpl_123", "css"),
      ).toBe(`/_next/static/media/font.abcd1234.${ext}`);
    }
    expect(renderVinextBuiltUrl("_next/static/media/bg.abcd1234.png", "", "dpl_123", "css")).toBe(
      "/_next/static/media/bg.abcd1234.png?dpl=dpl_123",
    );
  });

  it("names font files in stylesheets without a deployment ID, as their preloads do", () => {
    // A next/font CSS module names its font files with a Vite query.
    expect(
      renderVinextBuiltUrl(
        "_next/static/media/geist.B1a2C3d4.woff2?vinext_css_url_asset=geist.woff2",
        "",
        "dpl_123",
        "css",
        "layout.tsx.css",
      ),
    ).toBe("/_next/static/media/geist.B1a2C3d4.woff2?vinext_css_url_asset=geist.woff2");
    expect(
      renderVinextBuiltUrl("_next/static/media/hero.png", "", "dpl_123", "css", "page.css"),
    ).toBe("/_next/static/media/hero.png?dpl=dpl_123");
  });

  it("combines path asset prefixes and deployment IDs", () => {
    expect(renderVinextBuiltUrl("cdn/_next/static/chunk.js", "/cdn", "dpl_123")).toBe(
      "/cdn/_next/static/chunk.js?dpl=dpl_123",
    );
  });

  it("combines absolute asset prefixes and deployment IDs", () => {
    expect(
      renderVinextBuiltUrl("_next/static/chunk.js", "https://cdn.example.com", "dpl_123"),
    ).toBe("https://cdn.example.com/_next/static/chunk.js?dpl=dpl_123");
  });

  it("is installed for deployment-only builds", async () => {
    const plugins = vinext({
      nextConfig: () => ({ deploymentId: "dpl_123" }),
    }) as any[];
    const configPlugin = plugins.find((plugin) => plugin.name === "vinext:config");
    const config = await configPlugin.config(
      { root: APP_FIXTURE_DIR, plugins: [] },
      { command: "build", mode: "production" },
    );
    const renderBuiltUrl = config.experimental?.renderBuiltUrl;

    expect(renderBuiltUrl).toBeTypeOf("function");
    expect(renderBuiltUrl("_next/static/chunk.js", {})).toBe("/_next/static/chunk.js?dpl=dpl_123");
  });

  it.each([
    { assetPrefix: "/cdn" },
    { assetPrefix: "https://cdn.example.com", basePath: "/docs" },
    { deploymentId: "dpl_123" },
  ])("defers public/ files to Vite's base URL (%o)", async (nextConfig) => {
    const plugins = vinext({ nextConfig: () => nextConfig }) as any[];
    const configPlugin = plugins.find((plugin) => plugin.name === "vinext:config");
    const config = await configPlugin.config(
      { root: APP_FIXTURE_DIR, plugins: [] },
      { command: "build", mode: "production" },
    );
    const renderBuiltUrl = config.experimental?.renderBuiltUrl;

    expect(renderBuiltUrl).toBeTypeOf("function");
    for (const hostType of ["css", "js", "html"] as const) {
      // `undefined` makes Vite fall back to `base + url`, so public/ files
      // stay under basePath with no assetPrefix, `_next/static` or `?dpl=`.
      expect(
        renderBuiltUrl("icon.svg", { type: "public", hostType, hostId: "x", ssr: false }),
      ).toBeUndefined();
    }
  });

  it.each(["array", "factory"] as const)(
    "preserves %s worker plugins and output arrays without duplication",
    async (pluginShape) => {
      const userWorkerPlugin = { name: "user-worker-plugin" };
      const config = await resolveConfig(
        {
          root: APP_FIXTURE_DIR,
          configFile: false,
          plugins: [vinext({ nextConfig: () => ({ deploymentId: "dpl_123" }) })],
          worker: {
            plugins:
              pluginShape === "array"
                ? // Vite 8 retains runtime compatibility with the Vite 7 array shape.
                  ([userWorkerPlugin] as any)
                : () => [userWorkerPlugin],
            rolldownOptions: {
              output: [{ exports: "named" }, { sourcemap: true }],
            },
          },
        },
        "build",
      );

      const outputs = config.worker.rolldownOptions.output;
      expect(outputs).toHaveLength(2);
      expect(outputs).toEqual([
        expect.objectContaining({
          exports: "named",
          entryFileNames: expect.any(Function),
          chunkFileNames: expect.any(Function),
        }),
        expect.objectContaining({
          sourcemap: true,
          entryFileNames: expect.any(Function),
          chunkFileNames: expect.any(Function),
        }),
      ]);

      const workerConfig = await config.worker.plugins([]);
      const names = workerConfig.plugins.map((plugin) => plugin.name);
      expect(names.filter((name) => name === "user-worker-plugin")).toHaveLength(1);
      expect(names.filter((name) => name === "vinext:worker-image-imports")).toHaveLength(1);
      expect(
        names.filter((name) => name === "vinext:worker-validate-server-only-imports"),
      ).toHaveLength(1);
    },
    30_000,
  );

  it("installs isolated worker filenames for an empty output array", async () => {
    const config = await resolveConfig(
      {
        root: APP_FIXTURE_DIR,
        configFile: false,
        plugins: [vinext({ nextConfig: () => ({ deploymentId: "dpl_123" }) })],
        worker: { rolldownOptions: { output: [] } },
      },
      "build",
    );

    expect(config.worker.rolldownOptions.output).toEqual([
      expect.objectContaining({
        entryFileNames: expect.any(Function),
        chunkFileNames: expect.any(Function),
      }),
    ]);

    // Names are hash-only, but two workers whose code is identical still get
    // distinct names (and source maps) from their module ids.
    const [{ entryFileNames }] = config.worker.rolldownOptions.output as Array<{
      entryFileNames: (chunk: { facadeModuleId: string | null }) => string;
    }>;
    const entryName = (id: string) => entryFileNames({ facadeModuleId: id });
    const consentWorker = entryName(`${APP_FIXTURE_DIR}/app/consent-banner-worker.ts?worker_file`);
    const otherWorker = entryName(`${APP_FIXTURE_DIR}/app/other-worker.ts?worker_file`);
    expect(consentWorker).toMatch(/^_next\/static\/workers\/[0-9a-f]{8}-\[hash\]\.js$/);
    expect(otherWorker).toMatch(/^_next\/static\/workers\/[0-9a-f]{8}-\[hash\]\.js$/);
    expect(consentWorker).not.toBe(otherWorker);
    // Root paths inside virtual ids (worker image metadata) don't change
    // names when the app moves.
    const imageMetaName = (root: string) =>
      createWorkerFileNames("_next/static", root).entryFileNames({
        facadeModuleId: `\0vinext-worker-image-meta:${root}/app/hero.png`,
      });
    expect(imageMetaName("/srv/a/app-root")).toBe(imageMetaName("/srv/b/app-root"));
    expect(imageMetaName("/srv/a/app-root")).not.toBe(
      createWorkerFileNames("_next/static", "/srv/a/app-root").entryFileNames({
        facadeModuleId: "\0vinext-worker-image-meta:/srv/a/app-root/app/other.png",
      }),
    );
    expect(imageMetaName("/srv/a/app-root")).not.toBe(
      createWorkerFileNames("_next/static", "/srv/a/app-root").entryFileNames({
        facadeModuleId: "\0vinext-worker-image-meta:app/hero.png",
      }),
    );
    // Root paths elsewhere in virtual ids are kept verbatim.
    expect(
      createWorkerFileNames("_next/static", "/srv/a/app-root").entryFileNames({
        facadeModuleId: "\0plugin:/srv/a/app-root/foo",
      }),
    ).not.toBe(
      createWorkerFileNames("_next/static", "/srv/a/app-root").entryFileNames({
        facadeModuleId: "\0plugin:<root>/foo",
      }),
    );
    // Query variants of one file are distinct modules.
    expect(entryName(`${APP_FIXTURE_DIR}/app/lazy.js?one`)).not.toBe(
      entryName(`${APP_FIXTURE_DIR}/app/lazy.js?two`),
    );

    // Names don't depend on the directory the build was launched from.
    const virtualWorker = entryName("\0virtual:lazy-worker");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(path.dirname(APP_FIXTURE_DIR));
    try {
      expect(entryName("\0virtual:lazy-worker")).toBe(virtualWorker);
      expect(entryName(`${APP_FIXTURE_DIR}/app/consent-banner-worker.ts?worker_file`)).toBe(
        consentWorker,
      );
    } finally {
      cwd.mockRestore();
    }
  });
});

describe("resolveAssetUrlPrefix", () => {
  it("returns `/_next/static/` when no prefix is configured", () => {
    expect(resolveAssetUrlPrefix("")).toBe("/_next/static/");
  });

  it("concatenates the prefix with the static dir for path prefixes", () => {
    expect(resolveAssetUrlPrefix("/cdn")).toBe("/cdn/_next/static/");
    expect(resolveAssetUrlPrefix("/custom-asset-prefix")).toBe(
      "/custom-asset-prefix/_next/static/",
    );
  });

  it("preserves the full URL for absolute-URL prefixes", () => {
    expect(resolveAssetUrlPrefix("https://cdn.example.com")).toBe(
      "https://cdn.example.com/_next/static/",
    );
    expect(resolveAssetUrlPrefix("https://cdn.example.com/sub")).toBe(
      "https://cdn.example.com/sub/_next/static/",
    );
  });
});

describe("manifestFileWithAssetPrefix", () => {
  it("uses basePath-compatible base when assetPrefix is unset", () => {
    expect(manifestFileWithAssetPrefix("_next/static/chunks/page.js", "/docs/", "")).toBe(
      "docs/_next/static/chunks/page.js",
    );
  });

  it("anchors unprefixed manifest files under a path assetPrefix", () => {
    expect(manifestFileWithAssetPrefix("_next/static/chunks/page.js", "/", "/cdn")).toBe(
      "cdn/_next/static/chunks/page.js",
    );
  });

  it("does not double-prefix files already emitted under a path assetPrefix", () => {
    expect(manifestFileWithAssetPrefix("cdn/_next/static/chunks/page.js", "/docs/", "/cdn")).toBe(
      "cdn/_next/static/chunks/page.js",
    );
  });

  it("anchors manifest files under an absolute assetPrefix", () => {
    expect(
      manifestFileWithAssetPrefix(
        "_next/static/chunks/page.js",
        "/docs/",
        "https://cdn.example.com/assets",
      ),
    ).toBe("https://cdn.example.com/assets/_next/static/chunks/page.js");
  });
});

describe("assetPrefixPathname", () => {
  it("returns empty for unset prefix and absolute URLs without a path component", () => {
    expect(assetPrefixPathname("")).toBe("");
    expect(assetPrefixPathname("https://cdn.example.com")).toBe("");
    expect(assetPrefixPathname("https://cdn.example.com/")).toBe("");
  });

  it("returns the path component for path-prefix and pathful URL prefixes", () => {
    expect(assetPrefixPathname("/custom-asset-prefix")).toBe("/custom-asset-prefix");
    expect(assetPrefixPathname("https://cdn.example.com/sub")).toBe("/sub");
  });
});

describe("resolveAppRouterAssetPath", () => {
  it("accepts `/_next/static/<file>` when no prefix is configured", () => {
    expect(resolveAppRouterAssetPath("/_next/static/foo-abc.js", "", "")).toBe(
      "/_next/static/foo-abc.js",
    );
    expect(resolveAppRouterAssetPath("/about", "", "")).toBeNull();
  });

  it("does not match the legacy /assets/ layout (hard cutover)", () => {
    // The historical Vite default `/assets/` is no longer emitted or served.
    // Requests under that prefix fall through to the RSC handler (which
    // renders the 404 page) — not the static-file layer.
    expect(resolveAppRouterAssetPath("/assets/foo-abc.js", "", "")).toBeNull();
  });

  it("recognises `<prefix>/_next/static/<file>` for path-prefix configs", () => {
    expect(
      resolveAppRouterAssetPath(
        "/custom-asset-prefix/_next/static/foo-abc.js",
        "/custom-asset-prefix",
        "/custom-asset-prefix",
      ),
    ).toBe("/custom-asset-prefix/_next/static/foo-abc.js");
  });

  it("strips the path component for absolute-URL prefixes with a path", () => {
    // Disk layout for absolute-URL prefixes is `_next/static/...` (no
    // extra prefix dir on disk), so a same-origin proxy that forwards the
    // full URL path lands on the right file once the URL prefix is stripped.
    expect(
      resolveAppRouterAssetPath(
        "/sub/_next/static/foo-abc.js",
        "/sub",
        "https://cdn.example.com/sub",
      ),
    ).toBe("/_next/static/foo-abc.js");
  });

  it("accepts `/_next/static/<file>` for absolute-URL prefixes without a path", () => {
    expect(
      resolveAppRouterAssetPath("/_next/static/foo-abc.js", "", "https://cdn.example.com"),
    ).toBe("/_next/static/foo-abc.js");
  });

  it("returns null for unrelated paths when a prefix is configured", () => {
    expect(
      resolveAppRouterAssetPath(
        "/some-other-path/foo.js",
        "/custom-asset-prefix",
        "/custom-asset-prefix",
      ),
    ).toBeNull();
  });
});

describe("resolveServiceWorkerAssetPath", () => {
  it("serves compiled service workers from their basePath location", () => {
    expect(resolveServiceWorkerAssetPath("/_next/static/service-worker/sw.js", "")).toBe(
      "/_next/static/service-worker/sw.js",
    );
    expect(resolveServiceWorkerAssetPath("/base/_next/static/service-worker/sw.js", "/base")).toBe(
      "/base/_next/static/service-worker/sw.js",
    );
    expect(resolveServiceWorkerAssetPath("/_next/static/service-worker/sw.js", "/base")).toBeNull();
    expect(resolveServiceWorkerAssetPath("/base/_next/static/chunk.js", "/base")).toBeNull();
  });

  it("keeps basePath where an absolute assetPrefix with the same pathname strips it", () => {
    // The prod server tries this lookup first: the asset prefix lookup would
    // strip `/base`, but the worker is written below it.
    const pathname = "/base/_next/static/service-worker/sw.js";
    expect(resolveAppRouterAssetPath(pathname, "/base", "https://cdn.example.com/base")).toBe(
      "/_next/static/service-worker/sw.js",
    );
    expect(resolveServiceWorkerAssetPath(pathname, "/base")).toBe(pathname);
  });
});

describe("isNextStaticPath", () => {
  it("matches `/_next/static/*` at the root", () => {
    expect(isNextStaticPath("/_next/static/foo-abc.js", "", "")).toBe(true);
    expect(isNextStaticPath("/_next/static/chunks/main.js", "", "")).toBe(true);
  });

  it("does not match unrelated paths", () => {
    expect(isNextStaticPath("/", "", "")).toBe(false);
    expect(isNextStaticPath("/about", "", "")).toBe(false);
    expect(isNextStaticPath("/_next/data/foo.json", "", "")).toBe(false);
    // `/_next/static` alone (no trailing slash) is not a static-asset path.
    expect(isNextStaticPath("/_next/static", "", "")).toBe(false);
  });

  it("strips basePath before matching", () => {
    expect(isNextStaticPath("/docs/_next/static/foo.js", "/docs", "")).toBe(true);
    expect(isNextStaticPath("/docs/about", "/docs", "")).toBe(false);
    // basePath set but request without basePath — still matches the root form.
    expect(isNextStaticPath("/_next/static/foo.js", "/docs", "")).toBe(true);
  });

  it("strips assetPathPrefix before matching", () => {
    expect(isNextStaticPath("/cdn/_next/static/foo.js", "", "/cdn")).toBe(true);
    expect(isNextStaticPath("/cdn/other", "", "/cdn")).toBe(false);
  });

  it("strips basePath then assetPathPrefix (independent prefixes)", () => {
    expect(isNextStaticPath("/docs/cdn/_next/static/foo.js", "/docs", "/cdn")).toBe(true);
  });

  it("does not partial-match prefixes", () => {
    // `/baseball` should NOT be stripped by `basePath: "/base"`.
    expect(isNextStaticPath("/baseball/_next/static/foo.js", "/base", "")).toBe(false);
  });
});

// ── End-to-end build tests ────────────────────────────────────────────────────

/**
 * Build the app-basic fixture into an isolated tmp dir, optionally patching
 * `next.config.ts` with extra config keys.
 *
 * The fixture is copied so tests can mutate next.config.ts independently
 * without polluting each other or the shared on-disk fixture. node_modules
 * is symlinked to the workspace root to avoid a real install.
 *
 * `registerCleanup` is invoked synchronously right after `mkdtempSync` so
 * the tmp dir is always tracked, even if `createBuilder` or `buildApp`
 * throws before this function returns.
 */
async function buildFixtureWithConfig(
  extraConfigJson: string,
  registerCleanup: (cleanup: () => void) => void,
): Promise<{
  fixtureRoot: string;
  outDir: string;
}> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-asset-prefix-"));
  // Register the cleanup BEFORE any work that can throw. If the copy/symlink/
  // build step fails, the afterAll hook still removes the tmp dir.
  registerCleanup(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const fixtureRoot = path.join(tmpDir, "fixture");
  fs.cpSync(APP_FIXTURE_DIR, fixtureRoot, { recursive: true });
  // Symlink the workspace node_modules so the fixture can resolve React,
  // vinext, and @vitejs/plugin-rsc.
  const fixtureNodeModules = path.join(fixtureRoot, "node_modules");
  if (!fs.existsSync(fixtureNodeModules)) {
    fs.symlinkSync(ROOT_NODE_MODULES, fixtureNodeModules, "junction");
  }

  // Patch next.config.ts to add the extra keys. We splice them in right after
  // the opening `{` to avoid clobbering the existing async functions.
  const nextConfigPath = path.join(fixtureRoot, "next.config.ts");
  const original = fs.readFileSync(nextConfigPath, "utf-8");
  const patched = original.replace(
    "const nextConfig: NextConfig = {",
    `const nextConfig: NextConfig = {\n  ${extraConfigJson}`,
  );
  fs.writeFileSync(nextConfigPath, patched);

  const outDir = path.join(fixtureRoot, "dist");

  const builder = await createBuilder({
    root: fixtureRoot,
    configFile: false,
    plugins: [vinext({ appDir: fixtureRoot })],
    logLevel: "silent",
  });
  await builder.buildApp();

  return { fixtureRoot, outDir };
}

function directoryContainsFileWithExtension(dir: string, extension: string): boolean {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (directoryContainsFileWithExtension(entryPath, extension)) return true;
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(extension)) return true;
  }
  return false;
}

/**
 * Return the `url(...)` emitted for `url(/heart-mask.svg)` in
 * `app/asset-prefix-public-css/public-css.css`. The file lives in `public/`,
 * so Next.js never applies `assetPrefix` (or `_next/static`, or `?dpl=`) to it.
 */
function findPublicCssMaskUrl(clientDir: string): string {
  const cssFiles: string[] = [];
  const collect = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) collect(entryPath);
      else if (entry.isFile() && entry.name.endsWith(".css")) cssFiles.push(entryPath);
    }
  };
  collect(clientDir);
  for (const file of cssFiles) {
    const css = fs.readFileSync(file, "utf8");
    if (!css.includes(".public-css-mask")) continue;
    const match = css.match(/url\(\s*["']?([^"')]*heart-mask\.svg[^"')]*)["']?\s*\)/);
    if (match) return match[1];
  }
  throw new Error(`no built CSS under ${clientDir} references heart-mask.svg`);
}

// Pages Router build pipeline — server then client. Matches the pattern
// in tests/pages-router.test.ts for the SSR-manifest basePath test.
async function buildInlinePagesApp(root: string): Promise<string> {
  const outDir = path.join(root, "dist");
  await build({
    root,
    configFile: false,
    plugins: [vinext({ disableAppRouter: true })],
    logLevel: "silent",
    build: {
      outDir: path.join(outDir, "server"),
      ssr: "virtual:vinext-server-entry",
      rolldownOptions: { output: { entryFileNames: "entry.js" } },
    },
  });
  await build({
    root,
    configFile: false,
    plugins: [vinext({ disableAppRouter: true })],
    logLevel: "silent",
    build: {
      outDir: path.join(outDir, "client"),
      manifest: true,
      ssrManifest: true,
      rolldownOptions: { input: "virtual:vinext-client-entry" },
    },
  });
  return outDir;
}

describe("assetPrefix end-to-end build", () => {
  // Track tmp dirs so we can clean up even if a build throws. `cleanups` is
  // populated by `buildFixtureWithConfig` synchronously right after the tmp
  // dir is created, so a thrown `createBuilder`/`buildApp` still leaves the
  // tmp dir registered for the afterAll teardown.
  const cleanups: Array<() => void> = [];
  afterAll(() => {
    for (const c of cleanups) c();
  });
  const register = (cleanup: () => void) => cleanups.push(cleanup);

  // Ported from Next.js: test/production/deployment-id-handling/deployment-id-handling.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/production/deployment-id-handling/deployment-id-handling.test.ts
  // Next 16 under Turbopack versions every `/_next/static` request, chunks
  // and dynamic imports included (#3437). Native ESM keys a module by its full
  // URL, so the same `?dpl=` has to reach every place a chunk is named: the
  // imports between chunks, `__vite__mapDeps`, and the HTML tags. Otherwise
  // one chunk runs twice, once per URL.
  it("deployment ID: versions every chunk URL and loads no chunk under two URLs", async () => {
    const built = await buildFixtureWithConfig(`deploymentId: "dpl_123",`, register);
    const clientDir = path.join(built.outDir, "client");
    const builtFiles: string[] = [];
    const collectFiles = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const entryPath = path.join(dir, entry.name);
        if (entry.isDirectory()) collectFiles(entryPath);
        else if (entry.isFile() && /\.(?:js|css|html)$/.test(entry.name))
          builtFiles.push(entryPath);
      }
    };
    collectFiles(clientDir);

    // Every URL each built chunk is reached under, keyed by its path.
    const urlsByChunk = new Map<string, Set<string>>();
    const recordChunkUrl = (url: URL) => {
      const urls = urlsByChunk.get(url.pathname) ?? new Set<string>();
      urls.add(url.pathname + url.search);
      urlsByChunk.set(url.pathname, urls);
    };
    const origin = "http://vinext.test";
    const chunkSpecifierRe =
      /["'`]((?:\.{1,2}\/|\/_next\/static\/)[^"'`\s?]*?\.js)(\?[^"'`\s]*)?["'`]/g;
    let chunkSpecifiers = 0;
    for (const file of builtFiles.filter((name) => name.endsWith(".js"))) {
      const fileUrl = new URL(
        "/" + path.relative(clientDir, file).split(path.sep).join("/"),
        origin,
      );
      for (const match of fs.readFileSync(file, "utf8").matchAll(chunkSpecifierRe)) {
        const target = new URL(match[1] + (match[2] ?? ""), fileUrl);
        if (!fs.existsSync(path.join(clientDir, target.pathname))) continue;
        chunkSpecifiers++;
        expect(match[2], `${match[1]} in ${path.relative(clientDir, file)}`).toBe("?dpl=dpl_123");
        recordChunkUrl(target);
      }
    }
    expect(chunkSpecifiers).toBeGreaterThan(0);
    // public/ files are not versioned build assets.
    expect(findPublicCssMaskUrl(clientDir)).toBe("/heart-mask.svg");

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const { server } = await startProdServer({
      port: 0,
      outDir: built.outDir,
      noCompression: true,
    });
    try {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const response = await fetch(`http://localhost:${port}/`);
      expect(response.status).toBe(200);
      const html = await response.text();
      const assetUrls = Array.from(
        html.matchAll(/<(?:script|link)[^>]+(?:src|href)="([^"]*\/_next\/static\/[^"]+)"/g),
        (match) => match[1],
      );
      expect(assetUrls.length).toBeGreaterThan(0);
      const bootstrapModuleUrl = html.match(/<script[^>]+type="module"[^>]+src="([^"]+)"/)?.[1];
      expect(bootstrapModuleUrl).toBeDefined();
      expect(bootstrapModuleUrl).toContain("?dpl=dpl_123");
      for (const assetUrl of assetUrls.filter((url) => /\.(?:js|css)(?:[?#]|$)/.test(url))) {
        expect(assetUrl).toContain("dpl=dpl_123");
        if (/\.js(?:[?#]|$)/.test(assetUrl)) recordChunkUrl(new URL(assetUrl, origin));
      }
      // The RSC payload names client reference chunks by URL as well.
      const flightChunkUrls = Array.from(
        html.matchAll(/(\/_next\/static\/[^"'\\\s]+?\.js(?:\?dpl=[\w-]+)?)/g),
        (match) => match[1],
      );
      for (const chunkUrl of flightChunkUrls) recordChunkUrl(new URL(chunkUrl, origin));

      for (const [chunk, urls] of urlsByChunk) {
        expect([...urls], chunk).toEqual([`${chunk}?dpl=dpl_123`]);
      }
    } finally {
      server.close();
    }
  }, 180_000);

  it("path-prefix: emits assets under <prefix>/_next/static/ on disk and in HTML", async () => {
    const built = await buildFixtureWithConfig(`assetPrefix: "/custom-asset-prefix",`, register);

    // Files land on disk where the URLs say they should — Cloudflare's
    // ASSETS binding (and any static file server) can serve them directly
    // without a runtime rewrite.
    const onDiskStatic = path.join(
      built.outDir,
      "client",
      "custom-asset-prefix",
      "_next",
      "static",
    );
    expect(fs.existsSync(onDiskStatic), `expected on-disk layout under ${onDiskStatic}`).toBe(true);
    expect(directoryContainsFileWithExtension(onDiskStatic, ".js")).toBe(true);

    // Serve the build via startProdServer and verify SSR HTML references
    // the assetPrefix-anchored URLs, and that those URLs return 200.
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const { server } = await startProdServer({
      port: 0,
      outDir: built.outDir,
      noCompression: true,
    });
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const baseUrl = `http://localhost:${port}`;

      const homeRes = await fetch(`${baseUrl}/`);
      expect(homeRes.status).toBe(200);
      const html = await homeRes.text();
      // Helpful when this test starts to drift — uncomment to inspect HTML.
      // console.log("--- HTML ---\n" + html + "\n--- /HTML ---");

      // Bootstrap is emitted as `<script type="module" src="…">` via React's
      // `bootstrapModules` option (see app-ssr-entry.ts). Mirrors the Next.js
      // fixture assertion:
      //   src?.includes('/custom-asset-prefix/_next/static') ||
      //   src?.includes('/custom-asset-prefix/_next/static/immutable')
      const bootstrapSrcRe = /<script[^>]+type="module"[^>]+src="([^"]+\.js)"/;
      const bootstrapMatch = html.match(bootstrapSrcRe);
      expect(
        bootstrapMatch,
        'expected a `<script type="module" src="…">` bootstrap in the HTML',
      ).not.toBeNull();
      expect(bootstrapMatch![1]).toMatch(/^\/custom-asset-prefix\/_next\/static\//);

      // Every `<script src="...">` tag (bootstrap + any preload-related
      // injected tags) must live under the configured prefix. Vite/RSC may
      // inject modulepreload links too — we don't strictly require them
      // here, but they must not leak the old /assets/ default.
      const scriptSrcRe = /<script[^>]+src="([^"]+)"/g;
      const scriptSrcs: string[] = [];
      for (const m of html.matchAll(scriptSrcRe)) {
        scriptSrcs.push(m[1]);
      }
      for (const src of scriptSrcs) {
        expect(src.startsWith("/custom-asset-prefix/_next/static/")).toBe(true);
      }

      // Fetching the bootstrap URL must return 200 with the JS body.
      const bundleRes = await fetch(`${baseUrl}${bootstrapMatch![1]}`);
      expect(bundleRes.status).toBe(200);
      expect(bundleRes.headers.get("content-type")).toContain("javascript");

      // CSS references to public/ files keep their public URL, which the
      // server actually serves, instead of a non-existent _next/static path.
      const publicCssUrl = findPublicCssMaskUrl(path.join(built.outDir, "client"));
      expect(publicCssUrl).toBe("/heart-mask.svg");
      const publicRes = await fetch(`${baseUrl}${publicCssUrl}`);
      expect(publicRes.status).toBe(200);
    } finally {
      server.close();
    }
  }, 180_000);

  it("absolute URL: emits fully-qualified asset URLs and never includes /assets/", async () => {
    const built = await buildFixtureWithConfig(`assetPrefix: "https://cdn.example.com",`, register);

    // Disk layout is just _next/static/ — the CDN owns the URL prefix.
    const onDiskStatic = path.join(built.outDir, "client", "_next", "static");
    expect(fs.existsSync(onDiskStatic), `expected on-disk layout under ${onDiskStatic}`).toBe(true);

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const { server } = await startProdServer({
      port: 0,
      outDir: built.outDir,
      noCompression: true,
    });
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const baseUrl = `http://localhost:${port}`;

      const homeRes = await fetch(`${baseUrl}/`);
      expect(homeRes.status).toBe(200);
      const html = await homeRes.text();

      const bootstrapMatch = html.match(/<script[^>]+type="module"[^>]+src="([^"]+\.js)"/);
      expect(bootstrapMatch).not.toBeNull();
      // Fully qualified — no protocol-relative or path-only URLs.
      expect(bootstrapMatch![1]).toMatch(/^https:\/\/cdn\.example\.com\/_next\/static\//);

      // No emitted asset URL should leak the historical /assets/ default.
      expect(html).not.toMatch(/<script[^>]+src="\/assets\//);

      // public/ files are served by the deployment, not the CDN prefix.
      expect(findPublicCssMaskUrl(path.join(built.outDir, "client"))).toBe("/heart-mask.svg");
    } finally {
      server.close();
    }
  }, 180_000);

  it("basePath + assetPrefix: routes under basePath, assets under assetPrefix", async () => {
    const built = await buildFixtureWithConfig(
      `basePath: "/app",\n  assetPrefix: "/cdn-prefix",`,
      register,
    );

    // On-disk path mirrors the assetPrefix path — independent of basePath.
    const onDiskStatic = path.join(built.outDir, "client", "cdn-prefix", "_next", "static");
    expect(fs.existsSync(onDiskStatic), `expected on-disk layout under ${onDiskStatic}`).toBe(true);

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const { server } = await startProdServer({
      port: 0,
      outDir: built.outDir,
      noCompression: true,
    });
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const baseUrl = `http://localhost:${port}`;

      // Routes live under basePath only.
      const homeRes = await fetch(`${baseUrl}/app/`);
      expect(homeRes.status).toBe(200);
      const html = await homeRes.text();

      const bootstrapMatch = html.match(/<script[^>]+type="module"[^>]+src="([^"]+\.js)"/);
      expect(bootstrapMatch).not.toBeNull();
      // Asset URLs must NOT be under basePath — they are under assetPrefix only.
      expect(bootstrapMatch![1]).toMatch(/^\/cdn-prefix\/_next\/static\//);
      expect(bootstrapMatch![1].startsWith("/app/")).toBe(false);

      // Fetching the asset URL succeeds (no basePath redirect).
      const bundleRes = await fetch(`${baseUrl}${bootstrapMatch![1]}`);
      expect(bundleRes.status).toBe(200);

      // public/ files are served under basePath, never under assetPrefix.
      const publicCssUrl = findPublicCssMaskUrl(path.join(built.outDir, "client"));
      expect(publicCssUrl).toBe("/app/heart-mask.svg");
      const publicRes = await fetch(`${baseUrl}${publicCssUrl}`);
      expect(publicRes.status).toBe(200);
    } finally {
      server.close();
    }
  }, 180_000);

  // Ported from Next.js: packages/next/src/server/config.ts:528-531
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/config.ts
  it("basePath alone: falls back to using basePath as assetPrefix", async () => {
    // Next.js parity — `basePath: "/app"` with no `assetPrefix` should serve
    // assets from `/app/_next/static/...` (NOT `/assets/...` and NOT
    // `/app/assets/...`). The fallback in resolveNextConfig() rewrites
    // `assetPrefix = basePath`, which feeds the rest of the pipeline.
    const built = await buildFixtureWithConfig(`basePath: "/app",`, register);

    // On-disk layout mirrors the asset URL: <basePath>/_next/static/...
    const onDiskStatic = path.join(built.outDir, "client", "app", "_next", "static");
    expect(fs.existsSync(onDiskStatic), `expected on-disk layout under ${onDiskStatic}`).toBe(true);
    // Legacy `<basePath>/assets/` directory should NOT exist — the fallback
    // moves assets to the Next.js-canonical location.
    const onDiskAssets = path.join(built.outDir, "client", "app", "assets");
    expect(fs.existsSync(onDiskAssets)).toBe(false);

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const { server } = await startProdServer({
      port: 0,
      outDir: built.outDir,
      noCompression: true,
    });
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const baseUrl = `http://localhost:${port}`;

      const homeRes = await fetch(`${baseUrl}/app/`);
      expect(homeRes.status).toBe(200);
      const html = await homeRes.text();

      const bootstrapMatch = html.match(/<script[^>]+type="module"[^>]+src="([^"]+\.js)"/);
      expect(bootstrapMatch).not.toBeNull();
      // Asset URL lives under basePath at Next.js's `_next/static/` path.
      expect(bootstrapMatch![1]).toMatch(/^\/app\/_next\/static\//);
      // Critically, the asset URL must NOT include `/assets/` (the old
      // Vite default) anywhere — the fallback should have completely
      // replaced that layout.
      expect(bootstrapMatch![1]).not.toContain("/assets/");

      // The prod-server resolves the URL against the on-disk path and
      // returns the JS bundle.
      const bundleRes = await fetch(`${baseUrl}${bootstrapMatch![1]}`);
      expect(bundleRes.status).toBe(200);
      expect(bundleRes.headers.get("content-type")).toContain("javascript");

      // The basePath fallback for assetPrefix must not move public/ files.
      const publicCssUrl = findPublicCssMaskUrl(path.join(built.outDir, "client"));
      expect(publicCssUrl).toBe("/app/heart-mask.svg");
      const publicRes = await fetch(`${baseUrl}${publicCssUrl}`);
      expect(publicRes.status).toBe(200);
    } finally {
      server.close();
    }
  }, 180_000);

  it("unset: emits URLs under /_next/static/ (Next.js canonical default)", async () => {
    // Default behaviour — no assetPrefix set. URLs and on-disk layout both
    // use Next.js's canonical `_next/static/` path so requests for valid
    // chunks succeed and invalid ones produce a plain-text 404 from the
    // static-file layer (matching Next.js's router-server.ts).
    const built = await buildFixtureWithConfig(`// no assetPrefix`, register);

    // On-disk layout mirrors the URL.
    const onDiskStatic = path.join(built.outDir, "client", "_next", "static");
    expect(fs.existsSync(onDiskStatic), `expected on-disk layout under ${onDiskStatic}`).toBe(true);
    // Legacy `/assets/` directory should NOT exist — the hard cutover
    // removes Vite's historical default in favour of Next.js parity.
    const legacyAssets = path.join(built.outDir, "client", "assets");
    expect(fs.existsSync(legacyAssets)).toBe(false);

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const { server } = await startProdServer({
      port: 0,
      outDir: built.outDir,
      noCompression: true,
    });
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const baseUrl = `http://localhost:${port}`;

      const homeRes = await fetch(`${baseUrl}/`);
      expect(homeRes.status).toBe(200);
      const html = await homeRes.text();

      const bootstrapMatch = html.match(/<script[^>]+type="module"[^>]+src="([^"]+\.js)"/);
      expect(bootstrapMatch).not.toBeNull();
      expect(bootstrapMatch![1]).toMatch(/^\/_next\/static\//);
      // No emitted URL should leak the legacy `/assets/` default.
      expect(html).not.toMatch(/<script[^>]+src="\/assets\//);

      const bundleRes = await fetch(`${baseUrl}${bootstrapMatch![1]}`);
      expect(bundleRes.status).toBe(200);

      // Ported from Next.js: test/e2e/middleware-general/test/index.test.ts
      // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-general/test/index.test.ts
      const rewrittenMissingAsset = await fetch(`${baseUrl}/_next/static/middleware-rewrite.js`);
      expect(rewrittenMissingAsset.status).toBe(200);
      expect(await rewrittenMissingAsset.text()).toBe("rewritten missing asset");

      // Unhandled `_next/static/*` paths still return the canonical plain-text
      // 404 after middleware and routing have had a chance to handle them.
      const invalidRes = await fetch(`${baseUrl}/_next/static/does-not-exist.js`);
      expect(invalidRes.status).toBe(404);
      expect(invalidRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await invalidRes.text()).toBe("Not Found");
    } finally {
      server.close();
    }
  }, 180_000);

  // Regression test for round-5 review feedback on #1311. Mirrors the App
  // Router "basePath alone" test above, but for the Pages Router. The bug:
  // the Pages Router prod-server stripped basePath from the request path
  // BEFORE matching against assetPrefix's path-prefix branch, so when the
  // Next.js parity fallback set `assetPrefix = basePath`, every asset 404'd.
  //
  // Critically: this test FETCHES the asset URLs (not just inspecting HTML),
  // which is what the existing pages-router basePath test missed.
  it("Pages Router with basePath alone serves assets under <basePath>/_next/static/", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-asset-prefix-"));
    register(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    // Spin up a minimal Pages Router fixture inline rather than copy
    // tests/fixtures/pages-basic — that fixture pulls in a large config
    // object (redirects/rewrites/headers) we don't need here.
    fs.symlinkSync(ROOT_NODE_MODULES, path.join(tmpDir, "node_modules"), "junction");
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ type: "module" }));
    fs.writeFileSync(
      path.join(tmpDir, "next.config.mjs"),
      `export default { basePath: "/docs" };\n`,
    );
    fs.mkdirSync(path.join(tmpDir, "pages"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "pages", "index.tsx"),
      `import { useState } from "react";
export default function HomePage() {
  const [count, setCount] = useState(0);
  return (
    <button data-testid="increment" onClick={() => setCount((c) => c + 1)}>
      Count: {count}
    </button>
  );
}
`,
    );
    fs.writeFileSync(
      path.join(tmpDir, "middleware.ts"),
      `import { NextResponse } from "next/server";

export default function middleware(request: Request) {
  const url = new URL(request.url);
  if (url.pathname.endsWith("/_next/static/middleware-rewrite.js")) {
    return new Response("rewritten missing asset", {
      headers: { "content-type": "text/plain" },
    });
  }
  return NextResponse.next({ headers: { "x-middleware-ran": "1" } });
}
`,
    );

    const outDir = await buildInlinePagesApp(tmpDir);

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const { server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir,
      noCompression: true,
    });
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const baseUrl = `http://127.0.0.1:${port}`;

      const homeRes = await fetch(`${baseUrl}/docs/`);
      expect(homeRes.status).toBe(200);
      const html = await homeRes.text();

      // Collect every emitted asset URL (script srcs + stylesheet hrefs).
      // The parity fallback (`assetPrefix = basePath`) puts them all under
      // `<basePath>/_next/static/`, which is the Next.js-canonical layout.
      const assetUrls = new Set<string>();
      for (const m of html.matchAll(
        /<(?:script|link)[^>]+(?:src|href)="(\/docs\/_next\/[^"]+)"/g,
      )) {
        assetUrls.add(m[1]);
      }
      expect(assetUrls.size, "expected at least one asset URL in the SSR HTML").toBeGreaterThan(0);

      // Critically: fetch each asset URL and assert 200. Before the
      // round-5 fix, the Pages Router lookup stripped basePath from the
      // request path before matching assetPrefix's path-prefix branch,
      // which made the helper return null → 404 here. Inspecting HTML
      // alone (as the pre-existing pages-router basePath test did) was
      // not enough to catch the regression.
      for (const url of assetUrls) {
        const assetRes = await fetch(`${baseUrl}${url}`);
        expect(assetRes.status, `expected 200 for ${url}`).toBe(200);
        expect(assetRes.headers.get("x-middleware-ran")).toBeNull();
        if (url.endsWith(".js")) {
          expect(assetRes.headers.get("content-type")).toContain("javascript");
        }
      }

      // Ported from Next.js: test/e2e/middleware-general/test/index.test.ts
      // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-general/test/index.test.ts
      const rewrittenMissingAsset = await fetch(
        `${baseUrl}/docs/_next/static/middleware-rewrite.js`,
      );
      expect(rewrittenMissingAsset.status).toBe(200);
      expect(await rewrittenMissingAsset.text()).toBe("rewritten missing asset");

      const unhandledMissingAsset = await fetch(`${baseUrl}/docs/_next/static/missing.js`);
      expect(unhandledMissingAsset.status).toBe(404);
      expect(unhandledMissingAsset.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await unhandledMissingAsset.text()).toBe("Not Found");
    } finally {
      server.close();
    }
  }, 180_000);
  // Next.js' built-in rewrite maps `${assetPrefix}/_next/:path+` into the
  // basePath (loadRewrites in packages/next/src/lib/load-custom-routes.ts), so
  // a middleware rewrite to a build asset under a path assetPrefix outside the
  // basePath serves it, while an unprefixed `/_next` destination resolves nothing.
  it("Pages Router serves middleware rewrites to assets under an assetPrefix outside basePath", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-asset-prefix-rewrite-"));
    register(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    fs.symlinkSync(ROOT_NODE_MODULES, path.join(tmpDir, "node_modules"), "junction");
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ type: "module" }));
    fs.writeFileSync(
      path.join(tmpDir, "next.config.mjs"),
      `export default { basePath: "/docs", assetPrefix: "/cdn" };\n`,
    );
    fs.mkdirSync(path.join(tmpDir, "pages"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "pages", "index.tsx"),
      `export default function HomePage() {\n  return <p>home</p>;\n}\n`,
    );
    fs.writeFileSync(
      path.join(tmpDir, "middleware.ts"),
      `import { NextResponse, type NextRequest } from "next/server";

export default function middleware(request: NextRequest) {
  const asset = request.nextUrl.searchParams.get("asset") ?? "";
  const prefix = request.nextUrl.pathname.endsWith("/prefixed") ? "/cdn" : "";
  return NextResponse.rewrite(new URL(prefix + asset, request.url));
}

export const config = { matcher: ["/prefixed", "/unprefixed"] };
`,
    );

    const outDir = await buildInlinePagesApp(tmpDir);

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const { server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir,
      noCompression: true,
    });
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const baseUrl = `http://127.0.0.1:${port}`;

      const html = await (await fetch(`${baseUrl}/docs/`)).text();
      const script = html.match(/<script[^>]+src="\/cdn(\/_next\/static\/[^"]+\.js)"/)?.[1];
      expect(script, "expected a script under the assetPrefix").toBeTruthy();
      const asset = encodeURIComponent(script!);

      const prefixed = await fetch(`${baseUrl}/docs/prefixed?asset=${asset}`);
      expect(prefixed.status).toBe(200);
      expect(prefixed.headers.get("content-type")).toContain("javascript");

      const unprefixed = await fetch(`${baseUrl}/docs/unprefixed?asset=${asset}`);
      expect(unprefixed.status).toBe(404);
      expect(unprefixed.headers.get("content-type") ?? "").not.toContain("javascript");
    } finally {
      server.close();
    }
  }, 180_000);
});
