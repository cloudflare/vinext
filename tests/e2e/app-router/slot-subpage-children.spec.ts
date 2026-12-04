// A URL that only a named slot matches leaves `children` without a page. On a
// soft navigation Next.js keeps whatever `children` showed before
// (reuseActiveSegmentInDefaultSlot in ppr-navigations.ts), so the layout's
// own page stays next to the newly opened slot page.
// Ported from Next.js:
// test/e2e/app-dir/parallel-routes-revalidation/parallel-routes-revalidation.test.ts
// ("handles refreshing when multiple parallel slots are active")
// https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/parallel-routes-revalidation/parallel-routes-revalidation.test.ts

import { expect, test } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const BASE = "http://localhost:4174";

test("keeps the layout's own page when a soft navigation opens a slot-only URL", async ({
  page,
}) => {
  await page.goto(`${BASE}/slot-subpage-children`);
  await expect(page.getByTestId("slot-subpage-page")).toHaveText("Own page");
  await waitForAppRouterHydration(page);

  await page.getByTestId("slot-subpage-drawer-link").click();

  await expect(page).toHaveURL(`${BASE}/slot-subpage-children/drawer`);
  await expect(page.getByTestId("slot-subpage-drawer")).toHaveText("Drawer");
  await expect(page.getByTestId("slot-subpage-page")).toHaveText("Own page");
});
