// A layout whose own slot page matches its URL, with a `children` that
// `other/page.tsx` declares and only default.tsx fills there (strict route
// matching, Next.js 16.4.6, requires it). A hard load renders that default,
// which calls notFound() as Next.js's built-in parallel route default does. On a soft
// navigation Next.js keeps whatever `children` showed before
// (reuseActiveSegmentInDefaultSlot in render-tree.ts), so the other page stays
// next to the slot's page.
// https://github.com/vercel/next.js/pull/97184

import { expect, test } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const BASE = "http://localhost:4174";

test("renders not-found for a layout-only route's declared children on a hard load", async ({
  page,
}) => {
  const response = await page.goto(`${BASE}/layout-declared-children`);
  expect(response?.status()).toBe(404);
  await expect(page.getByTestId("layout-declared-panel")).toHaveCount(0);
});

test("keeps the active children page on a soft navigation to the layout's slot page", async ({
  page,
}) => {
  await page.goto(`${BASE}/layout-declared-children/other`);
  await expect(page.getByTestId("layout-declared-other")).toHaveText("Other");
  await waitForAppRouterHydration(page);
  await page.evaluate(() => {
    Reflect.set(window, "__layoutDeclaredSentinel", true);
  });

  await page.getByTestId("layout-declared-panel-link").click();

  await expect(page).toHaveURL(`${BASE}/layout-declared-children`);
  await expect(page.getByTestId("layout-declared-panel")).toHaveText("Panel");
  await expect(page.getByTestId("layout-declared-other")).toHaveText("Other");
  expect(await page.evaluate(() => Reflect.get(window, "__layoutDeclaredSentinel"))).toBe(true);
});
