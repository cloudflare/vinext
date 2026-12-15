import { expect, test } from "@playwright/test";

// Issue #5244: in Next.js an app's capturing popstate listener on window runs
// while the page being left is still mounted, so an unsaved-changes guard can
// still act before the previous page renders.
test("a capturing popstate listener runs before the router renders the previous page", async ({
  page,
  baseURL,
}) => {
  await page.goto(`${baseURL}/popstate-capture-guard`);
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
  await page.waitForFunction(() =>
    Array.isArray((window as unknown as { __popstateCaptureSeen?: unknown }).__popstateCaptureSeen),
  );
  await page.getByRole("link", { name: "Go to B" }).click();
  await expect(page.getByRole("heading", { name: "Page B" })).toBeVisible();
  await page.getByLabel("Draft").fill("unsaved");
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { __popstateCaptureSeen?: boolean[] }).__popstateCaptureSeen,
      ),
    )
    .toEqual([true]);
});
