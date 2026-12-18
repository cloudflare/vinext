import { expect, test } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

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

// The router's popstate listener is added late, so a Back/Forward press before
// it is replayed (Next.js's hasMissedTraversal()), and the hydration commit's
// history writes are skipped meanwhile. A pushState made before hydration also
// leaves the activation entry, but it isn't a traversal: the entry gets the
// hydration commit's history state, and the page it was made on stays.
test("a pushState made before hydration keeps the hydration commit's history state", async ({
  page,
  baseURL,
}) => {
  let releaseModules!: () => void;
  const modulesReleased = new Promise<void>((resolve) => {
    releaseModules = resolve;
  });
  // Hold the client modules so the push lands before the app hydrates.
  await page.route(/\/@(?:id|vite|fs)\/|\.[cm]?[jt]sx?(?:\?|$)/, async (route) => {
    await modulesReleased;
    await route.continue();
  });

  await page.goto(`${baseURL}/popstate-capture-guard`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
  await page.evaluate(() => history.pushState(null, "", "/popstate-capture-guard/b"));
  releaseModules();
  await waitForAppRouterHydration(page);

  await expect
    .poll(() =>
      page.evaluate(
        () =>
          typeof (window.history.state as Record<string, unknown> | null)?.__vinext_treeSnapshotId,
      ),
    )
    .toBe("string");
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/popstate-capture-guard/b");
});
