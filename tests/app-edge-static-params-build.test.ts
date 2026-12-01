/**
 * Next.js fails the build of an App source that exports both
 * `runtime = "edge"` and `generateStaticParams`, before compiling it
 * (build/analysis/get-page-static-info.ts getAppPageStaticInfo, E42):
 *   Page "<page>" cannot use both `export const runtime = 'edge'` and export `generateStaticParams`.
 * It reads page and route files, the layouts above each page (naming the
 * page) and code-generated metadata files. `vinext build` must fail the same
 * way.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createBuilder } from "vite";
import { describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-edge-static-params");

function edgeStaticParamsError(page: string): string {
  return `Page "${page}" cannot use both \`export const runtime = 'edge'\` and export \`generateStaticParams\`.`;
}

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

  it("builds an edge page and a generateStaticParams page that don't combine them", async () => {
    await expect(vinextBuild("valid")).resolves.toBeUndefined();
  }, 120_000);
});
