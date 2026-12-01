/**
 * Next.js decides which files are dynamic metadata routes from the configured
 * `pageExtensions` (`getCompiledRegexes` in
 * packages/next/src/lib/metadata/is-metadata-route.ts, next@16.2.7). Probed
 * on next@16.2.7 with pageExtensions ["jsx", "mjs"]: both `next build
 * --webpack` and Turbopack list /icon (app/icon.mjs) and /sitemap.xml
 * (app/sitemap.jsx), and no /robots.txt for app/robots.js.
 */
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { ViteDevServer } from "vite-plus";
import { createValidFileMatcher } from "../packages/vinext/src/routing/file-matcher.js";
import { shouldInvalidateAppRouteFile } from "../packages/vinext/src/server/dev-route-files.js";
import {
  invalidateMetadataFileCache,
  scanMetadataFiles,
} from "../packages/vinext/src/server/metadata-routes.js";
import { startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures", "app-metadata-page-extensions");
const APP_DIR = path.join(FIXTURE_DIR, "app");
const PAGE_EXTENSIONS = ["tsx", "jsx", "mjs"];

describe("metadata routes honour pageExtensions (dev)", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { appDir: null }));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  it("serves the page itself", async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("home");
  }, 60_000);

  it("serves app/sitemap.mjs when mjs is a page extension", async () => {
    const res = await fetch(`${baseUrl}/sitemap.xml`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<loc>https://example.com/from-sitemap-mjs</loc>");
  }, 60_000);

  it("does not serve app/robots.js when js is not a page extension", async () => {
    const res = await fetch(`${baseUrl}/robots.txt`);
    const body = await res.text();
    // While the bug is present vinext serves "User-Agent: *\nAllow: /".
    expect({ status: res.status, servesRobotsJs: body.includes("Allow: /") }).toEqual({
      status: 404,
      servesRobotsJs: false,
    });
  }, 60_000);

  it("does not serve app/icon.js when js is not a page extension", async () => {
    const res = await fetch(`${baseUrl}/icon`);
    const body = await res.text();
    // While the bug is present vinext serves the "icon-js" body from app/icon.js.
    expect({ status: res.status, servesIconJs: body === "icon-js" }).toEqual({
      status: 404,
      servesIconJs: false,
    });
  }, 60_000);
});

describe("scanMetadataFiles pageExtensions", () => {
  const scan = (pageExtensions?: string[]) =>
    scanMetadataFiles(APP_DIR, pageExtensions)
      .map((route) => `${route.servedUrl} ${path.basename(route.filePath)}`)
      .sort();

  it("finds dynamic metadata files by the configured page extensions", () => {
    invalidateMetadataFileCache();
    expect(scan(PAGE_EXTENSIONS)).toEqual(["/sitemap.xml sitemap.mjs"]);
  });

  it("keys its cache on the page extensions", () => {
    invalidateMetadataFileCache();
    expect(scan(PAGE_EXTENSIONS)).toEqual(["/sitemap.xml sitemap.mjs"]);
    // Next.js defaults: tsx, ts, jsx, js.
    expect(scan()).toEqual(["/icon icon.js", "/robots.txt robots.js"]);
    expect(scan(PAGE_EXTENSIONS)).toEqual(["/sitemap.xml sitemap.mjs"]);
  });
});

// Next.js 16.2.7 makes a metadata file a route handler when its extension is a
// page extension, even one of the static extensions (`isDynamicRouteExtension`
// in create-app-route-code.ts). Probed with pageExtensions ["jsx", "txt"]: the
// webpack build serves the module's output at /robots.txt, and Turbopack
// compiles app/robots.txt as a module ("Unknown module type" without a loader).
describe("scanMetadataFiles page extensions that are also static extensions", () => {
  const OVERLAP_APP_DIR = path.resolve(
    import.meta.dirname,
    "fixtures",
    "app-metadata-page-extension-overlap",
    "app",
  );
  const scan = (pageExtensions?: string[]) =>
    scanMetadataFiles(OVERLAP_APP_DIR, pageExtensions)
      .map((route) => `${route.servedUrl} ${route.isDynamic ? "dynamic" : "static"}`)
      .sort();

  it("treats robots.txt as a route handler when txt is a page extension", () => {
    invalidateMetadataFileCache();
    // favicon.ico stays static even with `ico`. Next.js 16.2.7 fails the build
    // for that setup with both bundlers (it maps app/favicon.ico to the page
    // /favicon), so vinext keeps serving it as a static file.
    expect(scan(["tsx", "txt", "ico"])).toEqual([
      "/favicon.ico static",
      "/icon.png static",
      "/robots.txt dynamic",
    ]);
  });

  it("keeps them static files otherwise", () => {
    invalidateMetadataFileCache();
    expect(scan()).toEqual(["/favicon.ico static", "/icon.png static", "/robots.txt static"]);
  });
});

describe("dev route-file invalidation pageExtensions", () => {
  const matcher = createValidFileMatcher(PAGE_EXTENSIONS);

  it("invalidates on metadata files with a configured page extension", () => {
    expect(shouldInvalidateAppRouteFile(APP_DIR, path.join(APP_DIR, "sitemap.mjs"), matcher)).toBe(
      true,
    );
    expect(shouldInvalidateAppRouteFile(APP_DIR, path.join(APP_DIR, "icon.png"), matcher)).toBe(
      true,
    );
  });

  it("ignores metadata files whose extension is not a page extension", () => {
    expect(shouldInvalidateAppRouteFile(APP_DIR, path.join(APP_DIR, "icon.js"), matcher)).toBe(
      false,
    );
    expect(shouldInvalidateAppRouteFile(APP_DIR, path.join(APP_DIR, "robots.js"), matcher)).toBe(
      false,
    );
  });
});
