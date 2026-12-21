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

// A shallow history write moves the URL without a render, as Next.js'
// ACTION_RESTORE moves its canonical URL and keeps the tree. A refresh then
// renders the page's own slots at the new URL, never at the one they were
// rendered at.
test("refreshes the page's slots at the URL of a shallow history write", async ({ page }) => {
  await page.goto(`${BASE}${PREFIX}/one?value=first`);
  await waitForAppRouterHydration(page);
  const originalRender = await page.locator("#retained-render").textContent();

  await page.evaluate(
    (href) => window.history.pushState(null, "", href),
    `${PREFIX}/one?value=new`,
  );
  await expect(page).toHaveURL(`${BASE}${PREFIX}/one?value=new`);
  await expect(page.locator("#retained-value")).toHaveText("first");

  await page.locator("#refresh-button").click();
  await expect(page.locator("#retained-render")).not.toHaveText(originalRender!);
  await expect(page.locator("#retained-value")).toHaveText("new");
  await expect(page.locator("#active-page")).toHaveText("one");
  await expect(page).toHaveURL(`${BASE}${PREFIX}/one?value=new`);
});

// A refresh at /two leaves the /three entry stale. Going back to it shows the
// retained slot as it was rendered at the URL that entry kept it from, and the
// entry's own page stays in children. Next.js shows the slot's render from the
// refresh, read from its BFCache; vinext refetches it from that URL, so this
// asserts only what both show.
test("keeps a retained slot's URL and the page on a cache-miss traversal", async ({ page }) => {
  await page.goto(`${BASE}${PREFIX}/one?value=first`);
  await waitForAppRouterHydration(page);
  const originalRender = await page.locator("#retained-render").textContent();

  for (const [name, value] of [
    ["two", "second"],
    ["three", "third"],
    ["two", "second"],
  ]) {
    await page.locator(`a[href="${PREFIX}/${name}?value=${value}"]`).click();
    await expect(page.locator("#active-page")).toHaveText(name);
  }
  await page.locator("#refresh-button").click();
  await expect(page.locator("#retained-render")).not.toHaveText(originalRender!);

  await page.goBack();
  await expect(page).toHaveURL(`${BASE}${PREFIX}/three?value=third`);
  await expect(page.locator("#retained-render")).not.toHaveText(originalRender!);
  await expect(page.locator("#retained-value")).toHaveText("first");
  await expect(page.locator("#active-page")).toHaveText("three");
});

// A child's layout effect can write a shallow entry during the first render,
// before the router's hydration effects run. The router then records the
// page's slots on that entry at the URL it shows, as for any shallow write.
test("records the page's slots at the URL of a shallow write made during hydration", async ({
  page,
}) => {
  await page.goto(`${BASE}${PREFIX}/shallow-on-mount?value=old`);
  await waitForAppRouterHydration(page);
  await expect(page).toHaveURL(`${BASE}${PREFIX}/shallow-on-mount?value=new`);

  const readSlotPaths = () =>
    page.evaluate(
      () =>
        (window.history.state?.__vinext_activeSlotPaths ?? []) as {
          pathAndSearch: string;
          slotId: string;
        }[],
    );
  await expect
    .poll(async () => (await readSlotPaths()).map((slotPath) => slotPath.pathAndSearch))
    .toContain(`${PREFIX}/shallow-on-mount?value=new`);
  expect(
    (await readSlotPaths()).filter((slotPath) => slotPath.pathAndSearch.includes("value=old")),
  ).toEqual([]);
});
