/**
 * Next.js 16.4.6 fails the build when a named parallel route slot has no
 * `default` file and a page below the slot's owner leaves it unmatched, but
 * only with the legacy loose route matching (`deprecated.looseRouteMatching`,
 * or `experimental.explicitParallelRouteChildren: false`). Webpack throws
 * `MissingDefaultParallelRouteError` from `next-app-loader`; Turbopack emits
 * the same diagnostic from `directory_tree_to_loader_tree` when strict
 * matching is off.
 */
// Ported from Next.js: test/e2e/app-dir/parallel-routes-leaf-segments/parallel-routes-leaf-segments.build-error.test.ts
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/parallel-routes-leaf-segments/parallel-routes-leaf-segments.build-error.test.ts
import fs from "node:fs";
import path from "node:path";
import { createBuilder } from "vite";
import { afterEach, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { resolveNextConfig } from "../packages/vinext/src/config/next-config.js";
import { createValidFileMatcher } from "../packages/vinext/src/routing/file-matcher.js";
import { appRouter, invalidateAppRouteCache } from "../packages/vinext/src/routing/app-router.js";
import { setStrictRouteMatching } from "../packages/vinext/src/routing/app-route-graph.js";
import { assertParallelRouteDefaults } from "../packages/vinext/src/routing/missing-parallel-route-default.js";
import { createIsolatedFixture } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures", "app-missing-parallel-default");

afterEach(() => {
  setStrictRouteMatching(true);
  invalidateAppRouteCache();
});

function captureError(run: () => void): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the check to throw");
}

describe("missing parallel route defaults (loose route matching)", () => {
  it("reports each non-leaf slot without a default, and no leaf slot", async () => {
    const appDir = path.join(FIXTURE_DIR, "app");
    const matcher = createValidFileMatcher();
    // The fixture's next.config sets deprecated.looseRouteMatching; strict
    // matching would prune the routes this check reads.
    setStrictRouteMatching(false);
    invalidateAppRouteCache();
    const routes = await appRouter(appDir, undefined, matcher);
    const error = captureError(() => assertParallelRouteDefaults(routes, appDir, matcher));

    expect(error.name).toBe("MissingDefaultParallelRouteError");
    expect(error.message).toContain(
      "Missing required default.js file for parallel route at app/with-children/@header\n" +
        'The parallel route slot "@header" is missing a default.js file. When using parallel routes, each slot must have a default.js file to serve as a fallback.\n\n' +
        "Create a default.js file at: app/with-children/@header/default.js\n\n" +
        "Learn more: https://nextjs.org/docs/messages/slot-missing-default",
    );
    expect(error.message).toContain(
      "Create a default.js file at: app/with-groups/(dashboard)/(overview)/@metrics/default.js",
    );
    // Both bundlers read every `@slot` directory, so a slot with only a layout
    // still needs a default.
    expect(error.message).toContain(
      "Create a default.js file at: app/layout-only/@panel/default.js",
    );
    // app/leaf has no child route, and /leaf/extra comes from @side's own page.
    expect(error.message).not.toContain("app/leaf/");
    // Turbopack exempts a slot with child routes of its own (`slot_has_children`).
    expect(error.message).not.toContain("app/slot-children/");
  });

  it("fails the production build", async () => {
    const root = await createIsolatedFixture(FIXTURE_DIR, "vinext-missing-parallel-default-");
    try {
      const builder = await createBuilder({
        root,
        configFile: false,
        plugins: [vinext({ appDir: root })],
        logLevel: "silent",
      });
      await expect(builder.buildApp()).rejects.toThrow(
        "Create a default.js file at: app/with-children/@header/default.js",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 120000);

  it("is on only with loose route matching, as in Next.js's config.ts", async () => {
    expect((await resolveNextConfig({})).strictRouteMatching).toBe(true);
    expect(
      (await resolveNextConfig({ deprecated: { looseRouteMatching: true } })).strictRouteMatching,
    ).toBe(false);
    expect(
      (await resolveNextConfig({ experimental: { explicitParallelRouteChildren: false } }))
        .strictRouteMatching,
    ).toBe(false);
  });
});
