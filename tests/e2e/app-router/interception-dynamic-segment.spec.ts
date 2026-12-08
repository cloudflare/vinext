// Ported from Next.js: test/e2e/app-dir/interception-dynamic-segment/interception-dynamic-segment.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/interception-dynamic-segment/interception-dynamic-segment.test.ts

import { test, expect } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const BASE = process.env.VINEXT_E2E_BASE_URL ?? "http://localhost:4174";
const ROOT = `${BASE}/interception-dyn-seg`;

test.describe("interception-dynamic-segment", () => {
  test("intercepts dynamic [username]/[id] route with (.) from home", async ({ page }) => {
    await page.goto(ROOT);
    await waitForAppRouterHydration(page);

    await page.click("#link-foo-1");

    // Client navigation — modal slot should show intercepted content
    await expect(page.locator("#modal")).toContainText("intercepted");
    await expect(page.locator("#modal-segment")).toHaveText("modal segment: 1");
    await expect(page.locator("#modal-segments")).toHaveText("modal segments: (__SLOT__)|foo|1");
    // The catch-all fallback should NOT be visible during interception
    await expect(page.locator("#modal")).not.toContainText("catch-all");
  });

  test("refresh after interception shows full page (not intercepted)", async ({ page }) => {
    await page.goto(ROOT);
    await waitForAppRouterHydration(page);

    await page.click("#link-foo-1");
    await expect(page.locator("#modal")).toContainText("intercepted");

    // Hard refresh should serve the direct (non-intercepted) response
    await page.reload();

    await expect(page.locator("#modal")).toContainText("catch-all");
    await expect(page.locator("#children")).toContainText("not intercepted");
  });

  test("back/forward navigation preserves intercepted state", async ({ page }) => {
    await page.goto(ROOT);
    await waitForAppRouterHydration(page);

    await page.click("#link-foo-1");
    await expect(page.locator("#modal")).toContainText("intercepted");

    await page.goBack();
    await expect(page).toHaveURL(ROOT);

    await page.goForward();
    await expect(page.locator("#modal")).toContainText("intercepted");
  });

  test("repeated interceptions from home work consistently", async ({ page }) => {
    await page.goto(ROOT);
    await waitForAppRouterHydration(page);

    for (let i = 0; i < 2; i++) {
      await page.goto(ROOT);
      await waitForAppRouterHydration(page);

      await page.click("#link-foo-1");
      await expect(page.locator("#modal")).toContainText("intercepted");
    }
  });

  test("intercepts (.)test-nested with @sidebar parallel route", async ({ page }) => {
    await page.goto(ROOT);
    await waitForAppRouterHydration(page);

    await page.click("#link-test-nested");

    // Modal slot shows intercepted sidebar content, rendered in the
    // intercepting route's layout as its @sidebar slot, a slot nested inside
    // the @modal slot. The layout has no ordinary children route.
    await expect(page.locator("#nested-sidebar-slot")).toContainText(
      "Intercepted test-nested sidebar",
    );
    await expect(page.locator("#unexpected-children-slot")).toHaveCount(0);
    // The intercepting layout sees only the segments below it, as Next.js's
    // layout-router gives it: its page's slot, and no children route.
    await expect(page.locator("#nested-layout-segments")).toHaveText(
      /^\s*sidebar: \(__SLOT__\); children:\s*$/,
    );
    // As in Next.js 16.4.6, the static segment keeps its interception marker
    // and the nested @sidebar slot adds its own `(__SLOT__)` segment.
    await expect(page.locator("#modal-segment")).toHaveText("modal segment: (__SLOT__)");
    await expect(page.locator("#modal-segments")).toHaveText(
      "modal segments: (__SLOT__)|(.)test-nested|(__SLOT__)",
    );
    // Children slot should still contain the home page content
    await expect(page.locator("#children")).toContainText("CHILDREN SLOT");
  });

  test("resolves @modal/sub/(.)target/[id] from the actual marker", async ({ page }) => {
    await page.goto(`${ROOT}/sub`);
    await waitForAppRouterHydration(page);

    await page.click("#link-sub-target-42");

    await expect(page.locator("#modal")).toContainText("Intercepted sub target 42");
    await expect(page.locator("#modal-segment")).toHaveText("modal segment: 42");
    // As in Next.js 16.4.6, the static segment keeps its interception marker.
    await expect(page.locator("#modal-segments")).toHaveText(
      "modal segments: (__SLOT__)|sub|(.)target|42",
    );
    await expect(page.locator("#children")).toContainText("/sub/target/42");
  });

  test("direct visit to test-nested shows actual page (not intercepted)", async ({ page }) => {
    await page.goto(`${ROOT}/test-nested`);

    await expect(page.locator("body")).toContainText("Actual test-nested page");
    await expect(page.locator("body")).toContainText("Actual test-nested sidebar");
  });
});
