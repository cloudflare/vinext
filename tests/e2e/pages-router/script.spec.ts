import { test, expect } from "@playwright/test";

const BASE = "http://localhost:4173";

test.describe("next/script", () => {
  // Ported from Next.js: packages/next/src/client/script.tsx
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/client/script.tsx
  // Next.js keeps a ScriptCache for in-flight remote scripts so same-src
  // components mounted together only append one DOM script.
  test("deduplicates simultaneous same-src scripts before load completes", async ({ page }) => {
    await page.goto(`${BASE}/script-dedupe`);
    await expect(page.getByRole("heading", { name: "Script Dedupe" })).toBeVisible();

    await expect.poll(() => page.locator('script[src="/dedupe-script.js"]').count()).toBe(1);
    await expect
      .poll(() => page.evaluate(() => Reflect.get(window, "__vinextScriptDedupeExecutions")))
      .toBe(1);
  });

  // Ported from Next.js: test/e2e/script-loader/script-loader.test.ts
  // ("priority afterInteractive", "priority lazyOnload")
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/script-loader/script-loader.test.ts
  // A custom Document's <NextScript /> renders its scripts without a wrapper,
  // so scripts loaded after hydration are siblings that follow __NEXT_DATA__.
  for (const id of ["placement-after-interactive", "placement-lazy-onload"]) {
    test(`appends ${id} after __NEXT_DATA__`, async ({ page }) => {
      await page.goto(`${BASE}/script-placement`);
      await expect(page.getByRole("heading", { name: "Script Placement" })).toBeVisible();

      await expect.poll(() => page.locator(`#__NEXT_DATA__ ~ script#${id}`).count()).toBe(1);
    });
  }
});
