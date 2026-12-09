// Ported from Next.js v16.4.6:
// test/e2e/app-dir/parallel-routes-and-interception/parallel-routes-and-interception.test.ts
// ("should only scroll to the parallel route that was navigated to")
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/parallel-routes-and-interception/parallel-routes-and-interception.test.ts

import { expect, test } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const BASE = process.env.VINEXT_E2E_BASE_URL ?? "http://localhost:4174";

test("only scrolls to the parallel route that was navigated to", async ({ page }) => {
  await page.goto(`${BASE}/parallel-scroll`);
  await waitForAppRouterHydration(page);

  await page.evaluate(() => window.scrollTo(0, 1000));
  const position = await page.evaluate(() => window.scrollY);
  expect(position).toBeGreaterThan(0);

  await page.click('[href="/parallel-scroll/nav"]');
  await expect(page.locator("#modal")).toBeVisible();
  // The children page stays mounted and the modal slot is the only segment the
  // navigation rendered, so the page keeps its scroll position.
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(position);
});

// Next.js v16.4.6 layout-router's InnerScrollHandler "intentionally leaves
// focus untouched" (test/e2e/app-dir/navigation-focus keeps focus on the link),
// so a slot whose first node is focusable doesn't take focus from the link.
test("leaves focus on the link when the navigated parallel route is focusable", async ({
  page,
}) => {
  await page.goto(`${BASE}/parallel-scroll`);
  await waitForAppRouterHydration(page);

  await page.click('[href="/parallel-scroll/focusable"]');
  await expect(page.locator("#modal-input")).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute("href") ?? null))
    .toBe("/parallel-scroll/focusable");
});

// Probed on Next.js 16.4.6 (`next build` + `next start`, webpack and
// Turbopack): the new page below a slot's own layout takes the scroll, so with
// its top in view the page stays put instead of scrolling to the layout.
test("scrolls to the new page below a parallel route's own layout", async ({ page }) => {
  await page.goto(`${BASE}/parallel-scroll-layout/a`);
  await waitForAppRouterHydration(page);

  const position = await page.evaluate(() => {
    const top = document.getElementById("panel-a")!.getBoundingClientRect().top;
    window.scrollTo(0, top + window.scrollY);
    return window.scrollY;
  });
  expect(position).toBeGreaterThan(0);

  await page.click('[href="/parallel-scroll-layout/b"]');
  await expect(page.locator("#panel-b")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(position);
});
