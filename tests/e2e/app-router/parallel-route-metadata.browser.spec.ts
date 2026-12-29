/**
 * experimental.parallelRouteMetadata: which boundary a slot's own head error
 * reaches, in a production build, where the client gets each error sanitized.
 * The head each route selects, in dev and production, is covered in
 * tests/app-parallel-route-metadata.test.ts.
 *
 * Ported from Next.js (vercel/next.js#97345):
 * test/e2e/app-dir/metadata-streaming-parallel-routes/metadata-streaming-parallel-routes.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-streaming-parallel-routes/metadata-streaming-parallel-routes.test.ts
 * test/e2e/app-dir/parallel-route-not-found/parallel-route-not-found.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/parallel-route-not-found/parallel-route-not-found.test.ts
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  startChildProductionServer,
  stopChildProductionServer,
  type ChildProductionServer,
} from "../production-server";
import { linkFixtureNodeModules, waitForAppRouterHydration } from "../helpers";

const FIXTURE_DIR = path.resolve(process.cwd(), "tests/fixtures/app-parallel-route-metadata");

type App = {
  baseUrl: string;
  stop: () => Promise<void>;
};

async function copyFixture(): Promise<string> {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-parallel-route-metadata-"));
  await fs.cp(FIXTURE_DIR, fixtureRoot, { recursive: true });
  await fs.writeFile(path.join(fixtureRoot, "package.json"), '{"private":true,"type":"module"}');
  await linkFixtureNodeModules(fixtureRoot);
  return fixtureRoot;
}

async function startProduction(): Promise<App> {
  const fixtureRoot = await copyFixture();
  const vinext = (await import("../../../packages/vinext/src/index.js")).default;
  const { createBuilder } = await import("vite");
  const builder = await createBuilder({
    root: fixtureRoot,
    configFile: false,
    plugins: [vinext({ appDir: fixtureRoot })],
    logLevel: "silent",
  });
  await builder.buildApp();
  const server: ChildProductionServer = await startChildProductionServer(fixtureRoot);
  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    stop: async () => {
      await stopChildProductionServer(server);
      await fs.rm(fixtureRoot, { recursive: true, force: true });
    },
  };
}

test.describe("experimental.parallelRouteMetadata (production)", () => {
  let app: App;

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    app = await startProduction();
  });

  test.afterAll(async () => {
    await app?.stop();
  });

  test.setTimeout(60_000);

  test("ignores the head errors of slots the layout doesn't render", async ({ page }) => {
    await page.goto(`${app.baseUrl}/conditional-slot`);
    await waitForAppRouterHydration(page);
    await expect(page.locator("#conditional-children")).toHaveText("conditional children");
    await expect(page).toHaveTitle("conditional children title");
    await expect(page.locator("body")).not.toContainText("This page could not be found");
  });

  test("replays a slot's viewport error without waiting for its metadata", async ({ page }) => {
    await page.goto(`${app.baseUrl}/outlet-error-start`);
    await waitForAppRouterHydration(page);
    await page.click("#independent-outlet-errors-link");
    await expect(page.locator("#outlet-viewport-error")).toHaveText(
      "viewport error reached boundary",
    );
    await expect(page.locator("body")).toContainText("children page");
    await expect(page).toHaveTitle("independent outlet errors");
  });

  // Next.js renders a MetadataOutlet in a slot's `__DEFAULT__` segment too
  // (create-component-tree.tsx), so a default.tsx's own head error reaches
  // the boundaries above that slot. The slot's own error.tsx isn't one of
  // them: the synthetic default tree holds only its defaultPage
  // (next-app-loader).
  test("throws a slot default.tsx's head error from its outlet", async ({ page }) => {
    await page.goto(`${app.baseUrl}/default-slot-error/inner`);
    await expect(page.locator("#default-slot-error-boundary")).toHaveText(
      "default slot error reached boundary",
    );
    await expect(page.locator("#default-slot-own-error-boundary")).toHaveCount(0);
    await expect(page).toHaveTitle("default slot error children title");
  });

  test("throws notFound() from a rendered slot's outlet", async ({ page }) => {
    await page.goto(`${app.baseUrl}/slot-not-found/not-found-metadata/slot-error`);
    // The rendered @bar outlet is outside the children route that owns the
    // custom not-found boundary, so the error reaches the root boundary.
    await expect(page.locator("body")).toContainText("This page could not be found");
    await expect(page.locator("body")).not.toContainText("Custom Not Found!");
  });

  test("handles notFound() in the page's generateMetadata beside slots", async ({ page }) => {
    await page.goto(`${app.baseUrl}/slot-not-found/not-found-metadata/page-error`);
    await expect(page.locator("body")).toContainText("Custom Not Found!");
  });

  test("handles notFound() in a slot with no `children` page", async ({ page }) => {
    await page.goto(`${app.baseUrl}/slot-not-found/not-found-metadata/no-page`);
    await expect(page.locator("body")).toContainText("Custom Not Found!");
  });

  // Next.js's intercepting render is a loader tree like any other: its
  // branches resolve on their own and each renders a MetadataOutlet
  // (create-component-tree.tsx).
  test("heads a slot intercept's render with the selected branch", async ({ page }) => {
    // `children` renders the built-in default, so the intercepting render
    // heads the route, with its intercepted slot's branch.
    await page.goto(`${app.baseUrl}/slot-intercept`);
    await waitForAppRouterHydration(page);
    await expect(page).toHaveTitle("slot intercept side title");
    await page.click("#slot-intercept-link");
    await expect(page.locator("#slot-intercept-modal")).toHaveText("photo modal");
    await expect(page.locator("#slot-intercept-side")).toHaveText("side page");
    await expect(page).toHaveTitle("slot intercept modal title");
  });

  test("heads a sibling intercept's render with its `children` branch", async ({ page }) => {
    await page.goto(`${app.baseUrl}/sibling-intercept`);
    await waitForAppRouterHydration(page);
    await expect(page).toHaveTitle("sibling intercept feed title");
    await page.click("#sibling-intercept-link");
    await expect(page.locator("#sibling-intercept-modal")).toHaveText("photo modal");
    await expect(page).toHaveTitle("sibling intercept modal title");
  });

  test("updates the selected slot's title on a client navigation", async ({ page }) => {
    await page.goto(`${app.baseUrl}/parallel-routes-no-children/first`);
    await waitForAppRouterHydration(page);
    await expect(page).toHaveTitle("first page - @bar");
    await page.click('[href="/parallel-routes-no-children/second"]');
    await expect(page.locator("#bar-page")).toHaveText("test-page @bar - 2");
    await expect(page).toHaveTitle("second page - @bar");
  });
});
