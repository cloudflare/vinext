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

// A refresh the server redirects to another search of the same page renders
// the page's own slots from the redirected response, as Next.js fills the
// segments with no refresh URL of their own from its primary request and
// only corrects the canonical URL (render-tree.ts, RedirectRetry). The old
// search is never fetched again.
test("refreshes the page's slots at the URL a refresh redirects to", async ({ page }) => {
  await page.goto(`${BASE}${PREFIX}/one?value=redirect-from`);
  await waitForAppRouterHydration(page);
  await expect(page.locator("#retained-value")).toHaveText("redirect-from");
  const originalRender = await page.locator("#retained-render").textContent();

  await page
    .context()
    .addCookies([{ name: "retained-slot-search-redirect", url: BASE, value: "1" }]);
  await page.locator("#refresh-button").click();
  await expect(page).toHaveURL(`${BASE}${PREFIX}/one?value=redirected`);
  await expect(page.locator("#retained-render")).not.toHaveText(originalRender!);
  await expect(page.locator("#retained-value")).toHaveText("redirected");
  await expect(page.locator("#active-page")).toHaveText("one");
});

// The same for a cache-miss traversal the server redirects: the entry's own
// slots render from the redirected response, never from the entry's old URL.
test("renders an entry's slots at the URL a traversal redirects to", async ({ page }) => {
  await page.goto(`${BASE}${PREFIX}/one?value=redirect-from`);
  await waitForAppRouterHydration(page);
  await expect(page.locator("#retained-value")).toHaveText("redirect-from");

  await page.locator(`a[href="${PREFIX}/two?value=second"]`).click();
  await expect(page.locator("#active-page")).toHaveText("two");
  // A refresh leaves the /one entry stale, so going back to it refetches it.
  await page.locator("#refresh-button").click();
  await expect(page.locator("#retained-value")).toHaveText("redirect-from");

  await page
    .context()
    .addCookies([{ name: "retained-slot-search-redirect", url: BASE, value: "1" }]);
  await page.goBack();
  await expect(page).toHaveURL(`${BASE}${PREFIX}/one?value=redirected`);
  await expect(page.locator("#retained-value")).toHaveText("redirected");
  await expect(page.locator("#active-page")).toHaveText("one");
});
