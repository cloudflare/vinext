import { expect, test, type Page } from "@playwright/test";
import { isAppRouterRscRequestForPath, waitForAppRouterHydration } from "../helpers";

// Ported from Next.js:
// test/e2e/app-dir/segment-cache/dynamic-on-hover/dynamic-on-hover.test.ts
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/segment-cache/dynamic-on-hover/dynamic-on-hover.test.ts
// A <Link unstable_dynamicOnHover> prefetches the static shell when it enters
// the viewport and the dynamic data on hover. The hover request leaves out the
// layouts the shell already holds, and the click needs no request at all.
// Next.js's router-act blocks are mirrored by recording the RSC responses for
// the target during each step.
const ROOT = "/nextjs-compat/dynamic-on-hover";
const HREF = `${ROOT}/dynamic`;

type Recorded = { requests: number; bodies: Promise<string>[] };

function recordRscTraffic(page: Page, pathname: string): Recorded {
  const recorded: Recorded = { requests: 0, bodies: [] };
  page.on("request", (request) => {
    if (isAppRouterRscRequestForPath(request, pathname)) recorded.requests++;
  });
  page.on("response", (response) => {
    if (!isAppRouterRscRequestForPath(response.request(), pathname)) return;
    recorded.bodies.push(response.text().catch(() => ""));
  });
  return recorded;
}

async function takeBodies(recorded: Recorded): Promise<string[]> {
  const bodies = await Promise.all(recorded.bodies);
  recorded.bodies = [];
  recorded.requests = 0;
  return bodies;
}

test.describe("Next.js compat: dynamic on hover", () => {
  test.beforeEach(({}, testInfo) => {
    // Next.js skips it in dev too: prefetching is production-only.
    test.skip(
      testInfo.project.name !== "app-router-bfcache-prod",
      "prefetching is production-only",
    );
  });

  test("prefetches the dynamic data for a Link on hover", async ({ page }) => {
    const traffic = recordRscTraffic(page, HREF);
    await page.goto(ROOT);
    await waitForAppRouterHydration(page);
    await page.evaluate(() => {
      (window as unknown as { __beforeNavigation: boolean }).__beforeNavigation = true;
    });

    // Reveal the link to start prefetching. Since the link has not been
    // hovered yet, the prefetch only includes static data.
    await page.locator(`input[data-link-accordion="${HREF}"]`).click();
    const link = page.locator(`a[href="${HREF}"]`);
    await expect(link).toBeVisible();
    await expect
      .poll(async () => (await Promise.all(traffic.bodies)).join("\n"))
      .toContain("Loading dynamic data...");
    const revealed = (await takeBodies(traffic)).join("\n");
    expect(revealed).toContain("Static content in layout of dynamic page");
    expect(revealed).toContain("Loading dynamic data...");
    expect(revealed).not.toContain("Dynamic content");

    // Hover over the link to prefetch the dynamic data.
    await link.hover();
    await expect
      .poll(async () => (await Promise.all(traffic.bodies)).join("\n"))
      .toContain("Dynamic content");
    const hovered = (await takeBodies(traffic)).join("\n");
    // The static content in the layout was not fetched again, because the
    // shell already holds it.
    expect(hovered).not.toContain("Static content in layout of dynamic page");

    // When navigating to the page, no additional requests are issued, because
    // the entire page was prefetched.
    await link.click();
    await expect(page.locator("#dynamic-content")).toHaveText("Dynamic content");
    await expect(page.getByText("Static content in layout of dynamic page")).toBeVisible();
    await page.waitForTimeout(500);
    expect(traffic.requests).toBe(0);
    expect(
      await page.evaluate(
        () => (window as unknown as { __beforeNavigation?: boolean }).__beforeNavigation,
      ),
    ).toBe(true);
  });
});
