// Expected values probed against Next.js 16.4.6 (`next build` + `next start`,
// with webpack and with Turbopack) on the same app tree: a segment without a
// layout renders only its children, so its named slots render nowhere, while
// the layout above renders its own slot of the same name.
//
// The default-css case is ported from Next.js v16.4.6:
// test/e2e/app-dir/parallel-routes-and-interception/parallel-routes-and-interception.test.ts
// ("should load CSS for a default page that exports another page")
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/parallel-routes-and-interception/parallel-routes-and-interception.test.ts

import { expect, test } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const BASE = process.env.VINEXT_E2E_BASE_URL ?? "http://localhost:4174";

test.describe("slots of a segment without a layout", () => {
  test("render nowhere, beside the parent layout's slot of the same name", async ({ page }) => {
    const response = await page.goto(`${BASE}/layoutless-slot/inner`);
    expect(response?.status()).toBe(200);
    await waitForAppRouterHydration(page);
    await expect(page.locator("#children")).toHaveText(/inner-page/);
    await expect(page.locator("#slot")).toHaveText("outer-slot-default");

    await page.click('[href="/layoutless-slot/inner/more"]');
    await expect(page).toHaveURL(/\/layoutless-slot\/inner\/more$/);
    await expect(page.locator("#children")).toHaveText(/inner-page/);
    await expect(page.locator("#slot")).toHaveText("outer-slot-default");
    await expect(page.locator("body")).not.toContainText("inner-slot");
  });

  test("still give the segment the URLs of their pages", async ({ page }) => {
    const response = await page.goto(`${BASE}/layoutless-slot/inner/more`);
    expect(response?.status()).toBe(200);
    await expect(page.locator("#children")).toHaveText(/inner-page/);
    await expect(page.locator("#slot")).toHaveText("outer-slot-default");
  });
});

test("loads CSS for a default page that exports another page", async ({ page }) => {
  const redText = () =>
    page.evaluate(() => getComputedStyle(document.getElementById("red-text")!).color);

  await page.goto(`${BASE}/default-css`);
  await waitForAppRouterHydration(page);
  expect(await redText()).toBe("rgb(255, 0, 0)");

  // /default-css/more renders the segment's default.tsx, which re-exports the page.
  await page.click('[href="/default-css/more"]');
  await expect(page).toHaveURL(/\/default-css\/more$/);
  expect(await redText()).toBe("rgb(255, 0, 0)");

  await page.reload();
  expect(await redText()).toBe("rgb(255, 0, 0)");
});
