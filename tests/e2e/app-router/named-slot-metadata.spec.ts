// Next.js hands its MetadataOutlet to `children` alone, so a layout without
// `children` loses the route's metadata errors and redirects on a full render.
// A navigation that keeps the layout renders from below it, where the slot
// gets the outlet.
// Ported from Next.js:
// test/e2e/app-dir/explicit-parallel-route-children-known-limitations/explicit-parallel-route-children-known-limitations.test.ts
// ("documents metadata error delivery without children", "documents metadata redirect delivery without children")
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/explicit-parallel-route-children-known-limitations/explicit-parallel-route-children-known-limitations.test.ts

import { expect, test } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const BASE = "http://localhost:4174";

test("serves a named-only route whose metadata throws on an initial load", async ({ page }) => {
  const response = await page.goto(`${BASE}/named-slot-metadata/metadata-error`);

  expect(response?.status()).toBe(200);
  await expect(page.getByTestId("named-slot-metadata-page")).toHaveText(
    "Named slot page: metadata-error",
  );
  await expect(page.getByTestId("named-slot-metadata-error")).toHaveCount(0);
});

test("delivers a named-only route's metadata error after a client navigation", async ({ page }) => {
  await page.goto(`${BASE}/named-slot-metadata/success`);
  await expect(page.getByTestId("named-slot-metadata-page")).toHaveText("Named slot page: success");
  await waitForAppRouterHydration(page);

  await page.getByTestId("to-metadata-error").click();

  await expect(page.getByTestId("named-slot-metadata-error")).toHaveText(
    "Named slot error: metadata failed",
  );
  await expect(page.getByTestId("named-slot-metadata-layout")).toBeVisible();
});

test("follows a named-only route's metadata redirect after a client navigation", async ({
  page,
}) => {
  await page.goto(`${BASE}/named-slot-metadata/other`);
  await expect(page.getByTestId("named-slot-metadata-page")).toHaveText("Named slot page: other");
  await waitForAppRouterHydration(page);

  await page.getByTestId("to-metadata-redirect").click();

  await expect(page).toHaveURL(`${BASE}/named-slot-metadata/success`);
  await expect(page.getByTestId("named-slot-metadata-page")).toHaveText("Named slot page: success");
});
