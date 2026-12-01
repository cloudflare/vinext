/**
 * Next.js fails the build of an App source that exports both
 * `runtime = "edge"` and `generateStaticParams`, before compiling it
 * (build/analysis/get-page-static-info.ts getAppPageStaticInfo, E42):
 *   Page "<page>" cannot use both `export const runtime = 'edge'` and export `generateStaticParams`.
 * It reads page and route files, the layouts above each page (naming the
 * page) and code-generated metadata files. Collecting each built route's
 * modules, defaults included, then throws E502 for a runtime export under
 * that name (build/segment-config/app/app-segments.ts attach):
 *   Edge runtime is not supported with `generateStaticParams`.
 * `vinext build` must fail the same way.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createBuilder } from "vite";
import { describe, expect, it } from "vite-plus/test";
import { assertNoEdgeRuntimeWithGenerateStaticParams } from "../packages/vinext/src/build/app-edge-static-params.js";
import vinext from "../packages/vinext/src/index.js";
import { appRouter, invalidateAppRouteCache } from "../packages/vinext/src/routing/app-router.js";
import { createValidFileMatcher } from "../packages/vinext/src/routing/file-matcher.js";
import {
  invalidateMetadataFileCache,
  scanMetadataFiles,
} from "../packages/vinext/src/server/metadata-routes.js";
import { createIsolatedFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-edge-static-params");

function edgeStaticParamsError(page: string): string {
  return `Page "${page}" cannot use both \`export const runtime = 'edge'\` and export \`generateStaticParams\`.`;
}

/** What Next.js throws when it collects a built route's modules (E502). */
const COLLECTED_EDGE_STATIC_PARAMS_ERROR =
  "Edge runtime is not supported with `generateStaticParams`.";

/** Runs the Vite build of a copy of one of the fixture's apps. */
async function vinextBuild(app: string): Promise<void> {
  const fixtureDir = await createIsolatedFixture(
    path.join(FIXTURE_DIR, app),
    `vinext-edge-static-params-${app}-`,
  );
  try {
    const builder = await createBuilder({
      root: fixtureDir,
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
      logLevel: "silent",
    });
    await builder.buildApp();
  } finally {
    await fs.rm(fixtureDir, { recursive: true, force: true });
  }
}

describe("runtime = 'edge' with generateStaticParams", () => {
  it("fails the build for an app page", async () => {
    await expect(vinextBuild("page")).rejects.toThrow(edgeStaticParamsError("/blog/[slug]/page"));
  }, 120_000);

  it("fails the build for a route handler", async () => {
    await expect(vinextBuild("route")).rejects.toThrow(edgeStaticParamsError("/api/[id]/route"));
  }, 120_000);

  it("fails the build for a layout, naming the page below it", async () => {
    await expect(vinextBuild("layout")).rejects.toThrow(edgeStaticParamsError("/docs/[slug]/page"));
  }, 120_000);

  it("fails the build for a metadata route", async () => {
    await expect(vinextBuild("metadata")).rejects.toThrow(edgeStaticParamsError("/gallery/icon"));
  }, 120_000);

  it("fails the build for a rendered parallel route default", async () => {
    await expect(vinextBuild("slot-default")).rejects.toThrow(COLLECTED_EDGE_STATIC_PARAMS_ERROR);
  }, 120_000);

  it("fails the build for generateStaticParams exported under an alias", async () => {
    await expect(vinextBuild("alias")).rejects.toThrow(COLLECTED_EDGE_STATIC_PARAMS_ERROR);
  }, 120_000);

  it("builds pages that don't combine them, and a private folder that does", async () => {
    await expect(vinextBuild("valid")).resolves.toBeUndefined();
  }, 120_000);
});

describe("which sources Next.js analyzes", () => {
  async function analyze(app: string, pageExtensions?: string[]): Promise<void> {
    const appDir = path.join(FIXTURE_DIR, "analysis", app, "app");
    const fileMatcher = createValidFileMatcher(pageExtensions);
    invalidateAppRouteCache();
    invalidateMetadataFileCache();
    assertNoEdgeRuntimeWithGenerateStaticParams({
      appDir,
      fileMatcher,
      metadataRoutes: scanMetadataFiles(appDir),
      readMdxEsm: null,
      routes: await appRouter(appDir, pageExtensions, fileMatcher),
    });
  }

  it("names a page with its whole configured extension removed", async () => {
    await expect(analyze("compound-extension", ["page.tsx"])).rejects.toThrow(
      edgeStaticParamsError("/blog/[slug]/page"),
    );
  });

  it("reads every layout extension in a folder, including a folder named ..docs", async () => {
    await expect(analyze("layout-extensions")).rejects.toThrow(
      edgeStaticParamsError("/..docs/page"),
    );
  });

  it("reads only metadata files with a page extension", async () => {
    await expect(analyze("metadata-extension")).rejects.toThrow(edgeStaticParamsError("/icon"));
    await expect(analyze("metadata-extension", ["tsx"])).resolves.toBeUndefined();
  });

  it("reads a re-export specifier's local name, as Next.js' analyzer does", async () => {
    await expect(analyze("local-alias")).rejects.toThrow(edgeStaticParamsError("/page"));
  });

  it("doesn't collect a slot layout above the slot's default, as Next.js doesn't", async () => {
    await expect(analyze("slot-layout")).resolves.toBeUndefined();
  });

  it("collects the root not-found", async () => {
    await expect(analyze("root-not-found")).rejects.toThrow(COLLECTED_EDGE_STATIC_PARAMS_ERROR);
  });

  it("skips a dangling symlink", async () => {
    await expect(analyze("dangling-symlink")).resolves.toBeUndefined();
  });
});
