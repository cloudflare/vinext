import { expect, test } from "@playwright/test";

// Ported from Next.js: test/e2e/import-meta-env/import-meta-env.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/import-meta-env/import-meta-env.test.ts
// This project runs `vinext build` + `vinext start`, so isNextDev is false.
const expectedMode = "production";

test.describe("import.meta.env", () => {
  test("exposes built-in environment values on the server and client", async ({ page }) => {
    await page.goto("/docs");

    expect(JSON.parse(await page.locator("#server-env dd").first().innerText())).toEqual({
      DEV: false,
      PROD: true,
      MODE: expectedMode,
      BASE_URL: "/docs/",
      SSR: true,
    });
    await expect(page.locator("#client-env")).toBeVisible();
    expect(JSON.parse(await page.locator("#client-env dd").first().innerText())).toEqual({
      DEV: false,
      PROD: true,
      MODE: expectedMode,
      BASE_URL: "/docs/",
      SSR: false,
    });
  });

  test("supports static bracket access and unknown properties", async ({ page }) => {
    await page.goto("/docs");

    await expect(page.locator("#server-env dd").nth(1)).toHaveText(expectedMode);
    await expect(page.locator("#server-env dd").nth(2)).toHaveText("undefined");
    await expect(page.locator("#client-env dd:nth-of-type(2)")).toHaveText(expectedMode);
    await expect(page.locator("#client-env dd:nth-of-type(3)")).toHaveText("undefined");
  });
});
