import { expect, test } from "@playwright/test";

// Served by the pages-router project's pages-i18n-public-rewrite server.
const BASE_URL = "http://localhost:4224";

// Ported from Next.js: test/e2e/i18n-data-fetching-redirect/redirect-from-context.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/i18n-data-fetching-redirect/redirect-from-context.test.ts
test.describe("getStaticProps fallback redirect to the locale from context", () => {
  for (const locale of ["en", "sv"]) {
    test(`fetches the fallback's data in its locale (${locale})`, async ({ page }) => {
      await page.goto(`${BASE_URL}/${locale}/gsp-fallback-redirect/from-ctx`);

      await expect(page).toHaveURL(`${BASE_URL}/${locale}/home`);
      await expect(page.locator("#router-locale")).toHaveText(locale);
      await expect(page.locator("#router-pathname")).toHaveText("/home");
      await expect(page.locator("#router-as-path")).toHaveText("/home");
    });
  }
});
