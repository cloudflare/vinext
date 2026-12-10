// Next.js passes a segment's error.tsx to the LayoutRouter of every parallel
// route of that segment, so it catches a named slot's error inside the layout.
// Ported from Next.js:
// test/e2e/app-dir/explicit-parallel-route-children-known-limitations/explicit-parallel-route-children-known-limitations.test.ts
// ("still attaches a regular error boundary to a named slot")
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/explicit-parallel-route-children-known-limitations/explicit-parallel-route-children-known-limitations.test.ts

import { expect, test } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const BASE = "http://localhost:4174";

test("catches a named slot's error in the owning segment's error boundary", async ({ page }) => {
  await page.goto(`${BASE}/parallel-slot-owner-error/broken`);

  await expect(page.getByTestId("owner-error-boundary")).toHaveText("Owner error: panel failed");
  await expect(page.getByTestId("owner-error-layout")).toBeVisible();
  await expect(page.getByTestId("owner-error-children-default")).toHaveText(
    "Owner children default",
  );
});

test("catches a named slot's error after a client navigation", async ({ page }) => {
  await page.goto(`${BASE}/parallel-slot-owner-error`);
  await expect(page.getByTestId("owner-error-panel-page")).toHaveText("Panel page");
  await waitForAppRouterHydration(page);
  // A document load would render the same fallback, so prove the page stayed.
  await page.evaluate(() => {
    Reflect.set(window, "__ownerErrorSentinel", true);
  });

  await page.getByTestId("owner-error-broken-link").click();

  await expect(page.getByTestId("owner-error-boundary")).toHaveText("Owner error: panel failed");
  await expect(page.getByTestId("owner-error-layout")).toBeVisible();
  expect(await page.evaluate(() => Reflect.get(window, "__ownerErrorSentinel"))).toBe(true);
});
