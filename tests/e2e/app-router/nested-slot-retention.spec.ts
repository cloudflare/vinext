// A nested parallel slot (the `@slot` of a layout inside a slot) keeps its
// page on a soft navigation to a URL where it would show its default, as a
// top-level slot does. Next.js's updateRenderTreeOnNavigation reuses a slot's
// active segment for a `__DEFAULT__` one at any depth
// (reuseActiveSegmentInDefaultSlot), unless a path param of the owning layout
// changed or the navigation traverses history:
// https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/render-tree.ts

import { expect, test } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const BASE = `${process.env.VINEXT_E2E_BASE_URL ?? "http://localhost:4174"}/nested-slot-retention`;

test("keeps a nested slot's page and segment on a soft navigation to its default", async ({
  page,
}) => {
  await page.goto(`${BASE}/one`);
  await waitForAppRouterHydration(page);
  await expect(page.locator("#nested-retention-inner")).toHaveText("inner one");
  await expect(page.locator("#nested-retention-inner-segment")).toHaveText("inner segment: one");

  await page.locator('a[href="/nested-slot-retention/two"]').click();
  await expect(page.locator("#nested-retention-outer-children")).toHaveText("outer two");
  await expect(page.locator("#nested-retention-inner")).toHaveText("inner one");
  await expect(page.locator("#nested-retention-inner-segment")).toHaveText("inner segment: one");
});

test("renders a nested slot's default on a document request", async ({ page }) => {
  await page.goto(`${BASE}/two`);
  await expect(page.locator("#nested-retention-outer-children")).toHaveText("outer two");
  await expect(page.locator("#nested-retention-inner")).toHaveText("inner default");
  await expect(page.locator("#nested-retention-inner-segment")).toHaveText("inner segment: none");
});

test("restores what a nested slot showed when traversing history", async ({ page }) => {
  await page.goto(`${BASE}/two`);
  await waitForAppRouterHydration(page);
  await expect(page.locator("#nested-retention-inner")).toHaveText("inner default");

  await page.locator('a[href="/nested-slot-retention/one"]').click();
  await expect(page.locator("#nested-retention-inner")).toHaveText("inner one");

  await page.goBack();
  await expect(page.locator("#nested-retention-outer-children")).toHaveText("outer two");
  await expect(page.locator("#nested-retention-inner")).toHaveText("inner default");
  await expect(page.locator("#nested-retention-inner-segment")).toHaveText("inner segment: none");

  await page.goForward();
  await expect(page.locator("#nested-retention-outer-children")).toHaveText("outer one");
  await expect(page.locator("#nested-retention-inner")).toHaveText("inner one");
});

test("renders a nested slot's default once its owning layout's param changes", async ({ page }) => {
  await page.goto(`${BASE}/item/a/info`);
  await waitForAppRouterHydration(page);
  await expect(page.locator("#nested-retention-detail")).toHaveText("detail info a");

  await page.locator('a[href="/nested-slot-retention/item/a"]').click();
  await expect(page.locator("#nested-retention-item-children")).toHaveText("outer item a");
  await expect(page.locator("#nested-retention-detail")).toHaveText("detail info a");

  await page.locator('a[href="/nested-slot-retention/item/b"]').click();
  await expect(page.locator("#nested-retention-item-children")).toHaveText("outer item b");
  await expect(page.locator("#nested-retention-detail")).toHaveText("detail default");
});
