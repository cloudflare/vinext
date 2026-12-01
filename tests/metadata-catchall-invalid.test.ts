/**
 * Next.js 16.2.7 fails `next build` (webpack and Turbopack) when a metadata
 * route sits below a catch-all segment, because the metadata file name ends up
 * after the catch-all in the route. Probed on next@16.2.7:
 *   Catch-all must be the last part of the URL in route "/x/[...slug]/icon".
 *   Optional catch-all must be the last part of the URL in route
 *   "/x/[[...slug]]/opengraph-image".
 * Source: validateAppRoute in packages/next/src/build/validate-app-paths.ts.
 */
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { appRouter, invalidateAppRouteCache } from "../packages/vinext/src/routing/app-router.js";
import {
  invalidateMetadataFileCache,
  scanMetadataFiles,
} from "../packages/vinext/src/server/metadata-routes.js";

function fixtureAppDir(name: string): string {
  return path.resolve(import.meta.dirname, "fixtures", name, "app");
}

afterEach(() => {
  invalidateAppRouteCache();
  invalidateMetadataFileCache();
});

describe("metadata route below a catch-all segment", () => {
  it("rejects a generateImageMetadata icon below a required catch-all", async () => {
    const appDir = fixtureAppDir("app-metadata-catchall-invalid");
    // The pages themselves are valid; only the metadata route is rejected.
    await expect(appRouter(appDir)).resolves.toBeDefined();
    expect(() => scanMetadataFiles(appDir)).toThrow(
      'Catch-all must be the last part of the URL in route "/docs/[...slug]/icon".',
    );
  });

  it("rejects a static icon below an optional catch-all", async () => {
    const appDir = fixtureAppDir("app-metadata-optional-catchall-invalid");
    await expect(appRouter(appDir)).resolves.toBeDefined();
    expect(() => scanMetadataFiles(appDir)).toThrow(
      'Optional catch-all must be the last part of the URL in route "/docs/[[...slug]]/icon.svg".',
    );
  });

  // Next.js validates the intercepted part of an interception route on its
  // own, so the error names that part. Probed on next@16.2.7 (webpack and
  // Turbopack) with the same layouts.
  it("rejects an icon below an intercepted required catch-all", async () => {
    const appDir = fixtureAppDir("app-metadata-intercepted-catchall-invalid");
    await expect(appRouter(appDir)).resolves.toBeDefined();
    expect(() => scanMetadataFiles(appDir)).toThrow(
      'Catch-all must be the last part of the URL in route "[...slug]/icon".',
    );
  });

  it("rejects a static icon below an intercepted optional catch-all", async () => {
    const appDir = fixtureAppDir("app-metadata-intercepted-optional-catchall-invalid");
    await expect(appRouter(appDir)).resolves.toBeDefined();
    expect(() => scanMetadataFiles(appDir)).toThrow(
      'Optional catch-all must be the last part of the URL in route "[[...slug]]/icon.svg".',
    );
  });
});
