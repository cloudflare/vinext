/**
 * Ported from Next.js: test/e2e/app-dir/app/useReportWebVitals.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app/useReportWebVitals.test.ts
 *
 * Next.js only sends analytics in production, so this runs against
 * `vinext start`. The soft navigation case is vinext's own: canary registers
 * CLS, LCP, INP and FCP with web-vitals v6's `reportSoftNavs`, and Chromium
 * ships the soft navigation Performance APIs that option needs.
 */

import { expect, test, type Page } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const SOURCE = "/nextjs-compat/report-web-vitals";
const TARGET = "/nextjs-compat/report-web-vitals/target";

function collectWebVitals(page: Page, events: Array<Record<string, string>>) {
  return page.route("https://example.vercel.sh/vitals", async (route) => {
    events.push(Object.fromEntries(new URLSearchParams(route.request().postData() ?? "")));
    await route.fulfill({ status: 204, body: "" });
  });
}

// web-vitals flushes CLS, LCP and INP when the page becomes hidden. Hide it in
// place: Chromium's keepalive requests from an unloading page never reach
// page.route, so navigating away would drop those reports.
async function hidePage(page: Page) {
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

test.describe("Next.js compat: useReportWebVitals", () => {
  test("should send web-vitals", async ({ page }) => {
    const events: Array<Record<string, string>> = [];
    await collectWebVitals(page, events);

    await page.goto(SOURCE);
    await waitForAppRouterHydration(page);

    // Refresh will report another set of navigation metrics.
    await page.reload();
    await waitForAppRouterHydration(page);

    // Exercise the interaction reporting path.
    await page.locator("#btn").click();
    await hidePage(page);

    await expect.poll(() => events.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(4);
    expect(events.map((event) => event.name)).not.toContain("FID");
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          navigationURL: expect.stringMatching(/\/report-web-vitals$/),
        }),
      ]),
    );
  });

  test("attributes metrics after a client-side navigation to the new route", async ({ page }) => {
    const events: Array<Record<string, string>> = [];
    await collectWebVitals(page, events);

    await page.goto(SOURCE);
    await waitForAppRouterHydration(page);

    await page.locator("#soft-nav-link").click();
    await expect(page.locator("#target")).toBeVisible();
    await expect(page).toHaveURL(TARGET);
    await hidePage(page);

    await expect
      .poll(
        () =>
          events.filter(
            (event) =>
              event.navigationType === "soft-navigation" &&
              event.navigationURL?.endsWith("/report-web-vitals/target"),
          ).length,
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);

    // Metrics of the initial load keep the URL of the route they occurred on.
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          navigationType: "navigate",
          navigationURL: expect.stringMatching(/\/report-web-vitals$/),
        }),
      ]),
    );
    expect(events.map((event) => event.name)).not.toContain("FID");
  });
});
