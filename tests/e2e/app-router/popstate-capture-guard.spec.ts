import { expect, test, type Page } from "@playwright/test";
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

// Navigates Home -> B on the client, then reloads B with its client modules
// held, so history changes land before the reloaded document hydrates. Chrome
// keeps both entries same-document across the reload (as in Next.js's
// back-before-hydration test).
async function reloadPageBHoldingClientModules(page: Page, baseURL: string | undefined) {
  await page.goto(`${baseURL}/popstate-capture-guard`);
  await waitForAppRouterHydration(page);
  await page.getByRole("link", { name: "Go to B" }).click();
  await expect(page.getByRole("heading", { name: "Page B" })).toBeVisible();

  let holding = true;
  const held: Array<() => void> = [];
  await page.route(/\/@(?:id|vite|fs)\/|\.[cm]?[jt]sx?(?:\?|$)/, async (route) => {
    if (holding) await new Promise<void>((resolve) => held.push(resolve));
    await route.continue();
  });
  await page.reload({ waitUntil: "commit" });
  await expect(page.getByRole("heading", { name: "Page B" })).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __stayed: boolean }).__stayed = true;
  });
  return () => {
    holding = false;
    for (const release of held) release();
  };
}

// Ported from Next.js's test/e2e/app-dir/back-before-hydration ("reconciles the
// URL with the rendered content once hydration completes").
test("Back before a reloaded page hydrates renders the traversed-to page", async ({
  page,
  baseURL,
}) => {
  const releaseModules = await reloadPageBHoldingClientModules(page, baseURL);
  await page.goBack({ waitUntil: "commit" });
  expect(new URL(page.url()).pathname).toBe("/popstate-capture-guard");
  releaseModules();
  await waitForAppRouterHydration(page);

  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/popstate-capture-guard");
  expect(await page.evaluate(() => (window as unknown as { __stayed?: boolean }).__stayed)).toBe(
    true,
  );

  await page.goForward();
  await expect(page.getByRole("heading", { name: "Page B" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
});

// A push before hydration that copies the entry's App Router state is replayed
// as a traversal to the new entry, which then holds this document's history
// state, not the copied state of the document before the reload.
test("a pushState of copied App Router state before hydration gets fresh history state", async ({
  page,
  baseURL,
}) => {
  const releaseModules = await reloadPageBHoldingClientModules(page, baseURL);
  const copiedTreeSnapshotId = await page.evaluate(() => {
    const state = window.history.state as Record<string, unknown>;
    window.history.pushState(state, "", "/popstate-capture-guard/b?copied=1");
    return state.__vinext_treeSnapshotId;
  });
  expect(typeof copiedTreeSnapshotId).toBe("string");
  releaseModules();
  await waitForAppRouterHydration(page);

  await expect
    .poll(() =>
      page.evaluate(
        () => (window.history.state as Record<string, unknown> | null)?.__vinext_treeSnapshotId,
      ),
    )
    .not.toBe(copiedTreeSnapshotId);
  expect(
    await page.evaluate(
      () => typeof (window.history.state as Record<string, unknown>).__vinext_treeSnapshotId,
    ),
  ).toBe("string");
  await expect(page.getByRole("heading", { name: "Page B" })).toBeVisible();
  expect(page.url()).toBe(`${baseURL}/popstate-capture-guard/b?copied=1`);
  expect(await page.evaluate(() => (window as unknown as { __stayed?: boolean }).__stayed)).toBe(
    true,
  );
});
