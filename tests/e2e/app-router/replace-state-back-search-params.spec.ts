import { expect, test } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

// Issue #5595. In Next.js, Back to a history entry whose query was changed
// with a raw window.history.replaceState renders that entry with the replaced
// query from its first render: useSearchParams, and so useState(tab), read
// "second". Vinext must not mount the restored tree with the query from before
// the replaceState call.
const BASE = "http://localhost:4174";

test("Back to an entry changed with history.replaceState renders its query on the first render", async ({
  page,
}) => {
  await page.goto(`${BASE}/replace-state-back-search-params`);
  await waitForAppRouterHydration(page);
  await expect(page.locator("#first-render")).toHaveText("first");

  await page.click("#second");
  await expect(page).toHaveURL(/\/replace-state-back-search-params\?tab=second$/);
  await expect(page.locator("#now")).toHaveText("second");

  await page.click("#go-to-b");
  await expect(page.locator("#page-b")).toHaveText("b");

  await page.goBack();
  await expect(page).toHaveURL(/\/replace-state-back-search-params\?tab=second$/);
  await expect(page.locator("#now")).toHaveText("second");
  await expect(page.locator("#first-render")).toHaveText("second");
});

test("Back during a pending navigation to an entry changed with history.replaceState renders its query on the first render", async ({
  page,
}) => {
  await page.goto(`${BASE}/replace-state-back-search-params`);
  await waitForAppRouterHydration(page);
  await page.click("#second");
  await expect(page).toHaveURL(/\/replace-state-back-search-params\?tab=second$/);

  await page.click("#go-to-b");
  await expect(page.locator("#page-b")).toHaveText("b");

  // The navigation to the slow page renders with its own render snapshot
  // active, and stays pending while Back restores the copied entry.
  await page.click("#go-to-slow");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (
            globalThis as unknown as Record<
              symbol,
              { navigationSnapshotActiveCount: number } | undefined
            >
          )[Symbol.for("vinext.clientNavigationState")]?.navigationSnapshotActiveCount,
      ),
    )
    .toBe(1);
  await expect(page.locator("#page-b")).toHaveText("b");

  await page.goBack();
  await expect(page).toHaveURL(/\/replace-state-back-search-params\?tab=second$/);
  await expect(page.locator("#now")).toHaveText("second");
  await expect(page.locator("#first-render")).toHaveText("second");
});
