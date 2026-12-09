import { expect, test, type Page, type Request } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

// Ported from Next.js:
// test/e2e/app-dir/segment-cache/optimistic-routing-rewrite-detection-regression/optimistic-routing-rewrite-detection-regression.test.ts
// Each prefetched URL arrives through a beforeFiles rewrite whose response
// describes a route the URL would not route to. Its prefetch must still hold
// the rendered page's Suspense fallback, and the router must not learn a
// prediction from it: a later click on another [teamSlug] URL must not commit
// the cached loading state before the server answers.
const ROOT = "/nextjs-compat/optimistic-routing-rewrite";

function isRscRequest(request: Request): boolean {
  return request.headers()["rsc"] === "1";
}

async function revealPrefetch(page: Page, href: string): Promise<void> {
  const prefetch = page.waitForResponse(
    async (response) =>
      isRscRequest(response.request()) &&
      new URL(response.url()).pathname === href &&
      (await response.text()).includes("Loading team"),
  );
  await page.locator(`input[data-link-accordion="${href}"]`).click();
  await prefetch;
}

async function revealAndClick(page: Page, href: string): Promise<void> {
  const rscRequests: string[] = [];
  const onRequest = (request: Request) => {
    if (isRscRequest(request)) rscRequests.push(new URL(request.url()).pathname);
  };
  page.on("request", onRequest);
  await page.locator(`input[data-link-accordion="${href}"]`).click();
  await page.waitForTimeout(300);
  page.off("request", onRequest);
  // prefetch={false}: revealing the link sends nothing.
  expect(rscRequests).toEqual([]);

  // Hold the navigation so only what the router predicted is on screen.
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const matcher = (url: URL) => url.pathname === href;
  await page.route(matcher, async (route) => {
    if (isRscRequest(route.request())) await gate;
    await route.continue();
  });
  await page.locator(`a[href="${href}"]`).click();
  await page.waitForTimeout(300);
  await expect(page.locator("#team-loading")).toHaveCount(0);
  open();
  // Let the held handler continue its request before the route goes away;
  // a plain unroute handles the held request itself first.
  await page.unrouteAll({ behavior: "wait" });
}

test.describe("Next.js compat: optimistic routing rewrite detection", () => {
  test.beforeEach(async ({ page }, testInfo) => {
    test.skip(
      testInfo.project.name !== "app-router-bfcache-prod",
      "route prediction is production-only",
    );
    await page.goto(ROOT);
    await waitForAppRouterHydration(page);
  });

  test("does not predict from a rewrite that shortens the URL", async ({ page }) => {
    await revealPrefetch(page, `${ROOT}/myteam/garbage`);
    await revealAndClick(page, `${ROOT}/yourteam`);
    await expect(page.locator("#team-page")).toHaveAttribute("data-slug", "yourteam");
  });

  test("does not predict from a rewrite to a static-sibling URL", async ({ page }) => {
    await revealPrefetch(page, `${ROOT}/featured`);
    await revealAndClick(page, `${ROOT}/yourteam`);
    await expect(page.locator("#team-page")).toHaveAttribute("data-slug", "yourteam");
  });

  test("does not predict when the rewrite hides a deeper static segment", async ({ page }) => {
    await revealPrefetch(page, `${ROOT}/team-shorter`);
    await revealAndClick(page, `${ROOT}/yourteam`);
    await expect(page.locator("#team-page")).toHaveAttribute("data-slug", "yourteam");
  });
});
