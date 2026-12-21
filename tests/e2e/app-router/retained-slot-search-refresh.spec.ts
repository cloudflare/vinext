import { test, expect } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const BASE = "http://localhost:4174";
const PREFIX = "/nextjs-compat/retained-slot-search";

// Ported from Next.js:
// test/e2e/app-dir/parallel-routes-revalidation-test-utils.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/parallel-routes-revalidation-test-utils.ts
test("refreshes a retained slot using its original URL after multiple navigations", async ({
  page,
}) => {
  await page.goto(`${BASE}${PREFIX}/one?value=first`);
  await waitForAppRouterHydration(page);
  const originalRender = await page.locator("#retained-render").textContent();
  await expect(page.locator("#retained-value")).toHaveText("first");

  for (const [name, value] of [
    ["two", "second"],
    ["three", "third"],
  ]) {
    await page.locator(`a[href="${PREFIX}/${name}?value=${value}"]`).click();
    await expect(page.locator("#active-page")).toHaveText(name);
    await expect(page.locator("#retained-value")).toHaveText("first");
    await expect(page.locator("#retained-render")).toHaveText(originalRender!);
  }

  await page.locator("#refresh-button").click();
  await expect(page.locator("#retained-render")).not.toHaveText(originalRender!);
  await expect(page.locator("#retained-value")).toHaveText("first");
  await expect(page.locator("#active-page")).toHaveText("three");
  expect(new URL(page.url()).search).toBe("?value=third");
});
