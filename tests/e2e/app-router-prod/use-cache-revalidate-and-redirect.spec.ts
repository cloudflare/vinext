import { expect, test } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

// Ported from Next.js test/e2e/app-dir/use-cache-test-utils.ts
// "should revalidate caches after redirect". A Server Action that revalidates
// and then redirects forwards its revalidated tags to the redirect target's
// render, which treats them as revalidated when its request started
// (`previouslyRevalidatedTags` and `requestStartTime` in Next.js's
// use-cache-wrapper.ts). The fixture keeps its entries where the action's
// revalidation doesn't reach them, like a remote cache handler it hasn't
// propagated to yet, so only the forwarded tags can discard them.
test("revalidates 'use cache' entries in a Server Action's redirect target", async ({ page }) => {
  await page.goto("/use-cache-revalidate-and-redirect");
  await waitForAppRouterHydration(page);
  const valueA = await page.locator("#a").innerText();
  await expect(page.locator("#b")).toHaveText(valueA);

  await page.locator('a[href="/use-cache-revalidate-and-redirect/redirect"]').click();
  await page.locator("#revalidate-tag-redirect").click();

  await expect(page.locator("#a")).not.toHaveText(valueA);
  const newValueA = await page.locator("#a").innerText();
  // The target's second read reuses the entry its first read regenerated.
  await expect(page.locator("#b")).toHaveText(newValueA);

  await page.locator('a[href="/use-cache-revalidate-and-redirect/redirect"]').click();
  await page.locator("#revalidate-path-redirect").click();

  await expect(page.locator("#a")).not.toHaveText(newValueA);
  const finalValueA = await page.locator("#a").innerText();
  await expect(page.locator("#b")).toHaveText(finalValueA);
});
