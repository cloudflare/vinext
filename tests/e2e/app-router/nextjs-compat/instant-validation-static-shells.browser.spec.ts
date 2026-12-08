import { expect, test, type Page } from "@playwright/test";
import { removeTempApp, serveTempAppInDev, writeTempApp, type TempApp } from "./temp-app-fixture";

// Ported from Next.js:
// test/e2e/app-dir/instant-validation-static-shells/instant-validation-static-shells.test.ts
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/instant-validation-static-shells/instant-validation-static-shells.test.ts
//
// The dev half: `next dev` validates a Cache Components page's static shell
// after it renders and shows a blocked one in the overlay. The build half is
// tests/prerender.test.ts ("a Cache Components page whose shell came out
// empty").
//
// Differences from Next.js: vinext's overlay shows the error as a server
// error, not as a "Blocking Route" insight, and Next.js's source frame
// (`await connection()` at 6:19) comes from its owner stack, which vinext's
// shell render reports as the hole's component stack.

// The validation ends after the response, and nothing on the page tells when,
// so a page without errors is given time for one to arrive, as Next.js's
// waitForNoErrorToast waits.
const VALIDATION_SETTLE_MS = 3_000;

function overlaySurface(page: Page) {
  return page
    .getByTestId("vinext-dev-error-overlay")
    .or(page.getByTestId("vinext-dev-error-indicator"));
}

test.describe("instant validation - opting out of static shells", () => {
  test.setTimeout(120_000);
  let fixtureRoot = "";
  let app: TempApp;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    fixtureRoot = await writeTempApp("instant-validation-static-shells-valid");
    app = await serveTempAppInDev(fixtureRoot);
  });

  test.afterAll(async () => {
    await app?.close();
    if (fixtureRoot) await removeTempApp(fixtureRoot);
  });

  for (const [name, route] of [
    [
      "does not require a static shell if a root layouts is configured as blocking",
      "/blocking-root-layout",
    ],
    ["does not require a static shell if a layout is configured as blocking", "/blocking-layout"],
    ["does not require a static shell if a page is configured as blocking", "/blocking-page"],
  ] as const) {
    test(name, async ({ page }) => {
      await page.goto(`${app.baseUrl}${route}`);
      await expect(page.locator("main")).toBeVisible();
      await page.waitForTimeout(VALIDATION_SETTLE_MS);
      await expect(overlaySurface(page)).toHaveCount(0);
    });
  }
});

test.describe("instant validation", () => {
  test.describe("requires a static shell if a below a static layout page is configured as blocking", () => {
    test.setTimeout(120_000);
    let fixtureRoot = "";
    let app: TempApp;

    test.beforeAll(async () => {
      test.setTimeout(120_000);
      fixtureRoot = await writeTempApp("instant-validation-static-shells-invalid");
      app = await serveTempAppInDev(fixtureRoot);
    });

    test.afterAll(async () => {
      await app?.close();
      if (fixtureRoot) await removeTempApp(fixtureRoot);
    });

    test("errors in dev", async ({ page }) => {
      await page.goto(`${app.baseUrl}/blocking-page-below-static`);
      await expect(page.locator("main")).toBeVisible();

      await expect(overlaySurface(page).first()).toBeVisible({ timeout: 30_000 });
      const indicator = page.getByTestId("vinext-dev-error-indicator");
      if ((await page.getByTestId("vinext-dev-error-overlay").count()) === 0) {
        await indicator.click();
      }
      const message = page.getByTestId("vinext-dev-error-message");
      await expect(message).toContainText(
        'Route "/blocking-page-below-static": Next.js encountered uncached data during prerendering.',
      );
    });
  });
});
