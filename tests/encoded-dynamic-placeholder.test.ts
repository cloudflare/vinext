/**
 * Next.js 16.2.7 decodes a percent-encoded dynamic placeholder in an app path
 * segment before validating it (`normalizeEncodedDynamicPlaceholder` in
 * packages/next/src/shared/lib/router/routes/app.ts, used by `parseAppRoute`
 * and so by `validateAppPaths`). Routing itself still treats the directory as
 * static. Probed on next@16.2.7, `next build --webpack` and Turbopack:
 *
 * - app/x/%5Bslug%5D/page.js and app/y/%5B...slug%5D/page.js build and are
 *   served only at the literal paths /x/%5Bslug%5D and /y/%5B...slug%5D, with
 *   params {} (/x/foo and /y/a/b give 404).
 * - app/x/%5B...slug%5D/icon.jsx fails:
 *   Catch-all must be the last part of the URL in route "/x/%5B...slug%5D/icon".
 * - app/x/%5B...slug%5D/sub/page.js fails:
 *   Catch-all must be the last part of the URL in route "/x/%5B...slug%5D/sub".
 * - app/docs/%28.%29%5Bslug%5D/icon.jsx fails, since the segment decodes to an
 *   interception route but the route as written has no "(.)" to split at:
 *   Invalid interception route: /docs/%28.%29%5Bslug%5D/icon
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

describe("percent-encoded dynamic placeholder directories", () => {
  it("keeps routing a %5B...slug%5D page as a static path, as Next does", async () => {
    const appDir = fixtureAppDir("app-metadata-encoded-catchall-invalid");
    const routes = await appRouter(appDir);
    const doc = routes.find((route) => route.pattern.startsWith("/docs"));
    // vinext decodes static segments, so the static pattern reads "[...slug]".
    expect(doc?.isDynamic).toBe(false);
    expect(doc?.params).toEqual([]);
  });

  it("rejects a metadata route below an encoded catch-all", () => {
    const appDir = fixtureAppDir("app-metadata-encoded-catchall-invalid");
    expect(() => scanMetadataFiles(appDir)).toThrow(
      'Catch-all must be the last part of the URL in route "/docs/%5B...slug%5D/icon".',
    );
  });

  it("rejects a metadata route whose interception marker only appears once decoded", () => {
    const appDir = fixtureAppDir("app-metadata-encoded-interception-invalid");
    expect(() => scanMetadataFiles(appDir)).toThrow(
      "Invalid interception route: /docs/%28.%29%5Bslug%5D/icon",
    );
  });

  // The page scanner already decodes the segment before validating it, so this
  // passes today; it guards against a fix that diverges between the scanners.
  it("rejects a page below an encoded catch-all", async () => {
    const appDir = fixtureAppDir("app-encoded-catchall-page-invalid");
    await expect(appRouter(appDir)).rejects.toThrow(/Catch-all must be the last part of the URL/);
  });
});
