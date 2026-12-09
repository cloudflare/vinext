// Ported from Next.js: test/e2e/app-dir/pages-prefetch-as-app-route/pages-prefetch-as-app-route.test.ts
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/pages-prefetch-as-app-route/pages-prefetch-as-app-route.test.ts
// (vercel/next.js#98182)
//
// Fixture: tests/fixtures/app-basic/pages/prefetch-as-app-route.tsx
import { expect, test, type Page } from "@playwright/test";

async function hoverAppLink(page: Page): Promise<void> {
  await page.goto("/prefetch-as-app-route");
  await page.waitForFunction(() => Boolean((window as any).__VINEXT_ROOT__));
  await page.evaluate(() => ((window as any).beforeNav = 1));
  await page.locator("#app-link").hover();

  // the prefetch marks the `as` App route, not the Pages route behind `href`
  await expect
    .poll(() => page.evaluate(() => (window as any).next.router.components["/about"]?.__appRouter))
    .toBe(true);
  expect(
    await page.evaluate(() => (window as any).next.router.components["/prefetch-as-app-route"]),
  ).toBeUndefined();
}

test("hard-navigates to the App route behind a prefetched `as`", async ({ page }) => {
  await hoverAppLink(page);

  await page.locator("#app-link").click();
  await expect(page.locator("#app-page")).toBeVisible();

  expect(await page.evaluate(() => (window as any).beforeNav)).toBeUndefined();
  expect(new URL(page.url()).pathname).toBe("/about");
});

test("keeps shallow navigation on the page after prefetching the link", async ({ page }) => {
  await hoverAppLink(page);

  await page.locator("#tab-b").click();
  await expect(page.locator("#tab")).toHaveText("b");

  // a hard navigation would have reset the flag
  expect(await page.evaluate(() => (window as any).beforeNav)).toBe(1);
  expect(new URL(page.url()).search).toBe("?tab=b");
});

// `/prefetch-flagged-prefix` is a Pages route and the static prefix of the App
// route `app/prefetch-flagged-prefix/[id]`, so the dynamic client router filter
// flags it.
async function hoverFlaggedLink(page: Page): Promise<void> {
  await page.goto("/prefetch-as-app-route");
  await page.waitForFunction(() => Boolean((window as any).__VINEXT_ROOT__));
  await page.evaluate(() => ((window as any).beforeNav = 1));
  await page.locator("#flagged-link").hover();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as any).next.router.components["/prefetch-flagged-prefix"]?.__appRouter,
      ),
    )
    .toBe(true);
}

test("hard-navigates when the flagged `href` route is pushed with another `as`", async ({
  page,
}) => {
  await hoverFlaggedLink(page);

  await page.locator("#push-pretty").click();
  await expect(page.locator("#flagged-page")).toHaveText(
    "hello from pages/prefetch-flagged-prefix",
  );

  expect(await page.evaluate(() => (window as any).beforeNav)).toBeUndefined();
  expect(new URL(page.url()).pathname).toBe("/prefetch-flagged-pretty");
});

test("hard-navigates when a config rewrite resolves to the flagged route", async ({ page }) => {
  await hoverFlaggedLink(page);

  await page.locator("#push-pretty-rewrite").click();
  await expect(page.locator("#flagged-page")).toHaveText(
    "hello from pages/prefetch-flagged-prefix",
  );

  expect(await page.evaluate(() => (window as any).beforeNav)).toBeUndefined();
  expect(new URL(page.url()).pathname).toBe("/prefetch-flagged-pretty");
});
