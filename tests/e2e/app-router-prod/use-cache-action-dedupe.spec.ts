import { expect, test } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

// Ported from Next.js test/e2e/app-dir/use-cache-test-utils.ts
// "should dedupe sequential calls in a server action and its subsequent render"
// (vercel/next.js#96726). After updateTag() in a Server Action, the re-render
// must not reuse the entry that predates the revalidation, but an entry the
// re-render itself regenerated must be reused by its later reads.
test("dedupes sequential 'use cache' reads in a server action and its re-render", async ({
  page,
}) => {
  await page.goto("/use-cache-action-dedupe");
  await waitForAppRouterHydration(page);

  const initial = await page.locator("#first").innerText();
  await expect(page.locator("#second")).toHaveText(initial);

  // No revalidation: the action's reads and the re-render's reads all serve
  // the entry the initial render produced.
  await page.locator("#no-revalidate").click();
  await expect(page.locator("#first")).toHaveText(initial);
  await expect(page.locator("#second")).toHaveText(initial);

  // The action reads the still-valid entry twice, then revalidates the tag.
  await page.locator("#revalidate").click();
  await expect(page.locator("#action-read")).toHaveText(`revalidate ${initial} ${initial}`);
  await expect(page.locator("#first")).not.toHaveText(initial);

  const revalidated = await page.locator("#first").innerText();
  // The re-render's second read must reuse the entry its first read generated.
  expect(await page.locator("#second").innerText()).toBe(revalidated);
});
