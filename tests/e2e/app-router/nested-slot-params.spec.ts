// useParams() returns the params of every segment of the router state tree,
// parallel routes at any depth included: Next.js's getSelectedParams walks
// every parallel route of the tree. So a page that a nested slot (the `@slot`
// of a layout inside a slot) matches by another pattern sees its own params.
// https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/router-reducer/compute-changed-path.ts

import { expect, test } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const BASE = `${process.env.VINEXT_E2E_BASE_URL ?? "http://localhost:4174"}/nested-slot-params`;

test("useParams() in a nested slot's catch-all page sees its own params on a document load", async ({
  page,
}) => {
  await page.goto(`${BASE}/deep`);
  await waitForAppRouterHydration(page);
  await expect(page.locator("#nested-slot-params-prop")).toHaveText("prop slug: deep");
  await expect(page.locator("#nested-slot-params-hook")).toHaveText('useParams: {"slug":["deep"]}');
});

test("useParams() in a nested slot's catch-all page sees its own params after a soft navigation", async ({
  page,
}) => {
  await page.goto(BASE);
  await waitForAppRouterHydration(page);
  await expect(page.locator("#nested-slot-params-outer")).toHaveText("outer default");

  await page.locator('a[href="/nested-slot-params/deep"]').click();
  await expect(page.locator("#nested-slot-params-prop")).toHaveText("prop slug: deep");
  await expect(page.locator("#nested-slot-params-hook")).toHaveText('useParams: {"slug":["deep"]}');
});
