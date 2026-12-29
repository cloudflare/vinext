import { expect, test } from "@playwright/test";
import { waitForAppRouterHydration } from "../../helpers";

const BASE = "http://localhost:4174";

// A layout in a route group, below an ancestor loading.tsx and shared by two
// pages, stays mounted across a client navigation between those pages and
// across a revalidating Server Action after it. Next.js keys the loading
// boundary by the segment directly below loading.tsx, here the route group, so
// it keeps the layout's input and the page's client state, which shows the
// action's result.
// https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/layout-router.tsx
test("Link and a revalidating action keep a shared group layout below loading.tsx", async ({
  page,
}) => {
  await page.goto(`${BASE}/nextjs-compat/action-group-layout-keep/a`);
  await waitForAppRouterHydration(page);
  await expect(page.locator("#group-layout-page")).toHaveText("a");
  await page.fill("#group-layout-draft", "typed on a");

  await page.click("#group-layout-go-b");
  await expect(page.locator("#group-layout-page")).toHaveText("b");
  await expect(page.locator("#group-layout-draft")).toHaveValue("typed on a");

  await page.fill("#group-layout-draft", "hello");
  await page.click("#group-layout-save");

  await expect(page.locator("#group-layout-output")).toHaveText("saved");
  await expect(page.locator("#group-layout-draft")).toHaveValue("hello");
});

test("a revalidating action on a directly loaded page keeps the group layout", async ({ page }) => {
  await page.goto(`${BASE}/nextjs-compat/action-group-layout-keep/b`);
  await waitForAppRouterHydration(page);

  await page.fill("#group-layout-draft", "hello");
  await page.click("#group-layout-save");

  await expect(page.locator("#group-layout-output")).toHaveText("saved");
  await expect(page.locator("#group-layout-draft")).toHaveValue("hello");
});
