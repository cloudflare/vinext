import { test, expect, type Page, type Response } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

// A dynamicParams = false route advertises its params as closed, so the router
// never predicts it for a value it has not learned: the server may reject that
// value with the route-level 404 even though no segment reads it. An open
// route is still predicted from a shell learned for another value.
// Ported from Next.js test/e2e/app-dir/segment-cache-dynamic-params (v16.4.6)
// and vercel/next.js#98889; cloudflare/vinext#3335.

const base = "/closed-params-prediction";

function isLoadingShellPrefetch(response: Response, pathname: string): boolean {
  return (
    new URL(response.url()).pathname === pathname &&
    response.request().headers()["x-vinext-rsc-render-mode"] === "prefetch-loading-shell"
  );
}

async function prefetchLoadingShell(page: Page, href: string): Promise<void> {
  const prefetch = page.waitForResponse((response) => isLoadingShellPrefetch(response, href));
  await page.evaluate((target) => {
    const next = Reflect.get(window, "next") as { router: { prefetch(href: string): void } };
    next.router.prefetch(target);
  }, href);
  await (await prefetch).finished();
}

// Clicks a link to `href` and holds its navigation request, so only what the
// router predicted is on screen until `release` runs.
async function clickHeld(page: Page, href: string): Promise<{ release(): Promise<void> }> {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const matcher = (url: URL) => url.pathname === href;
  await page.route(matcher, async (route) => {
    if (route.request().resourceType() === "fetch") await gate;
    await route.continue();
  });
  await page.click(`nav a[href="${href}"]`);
  return {
    async release() {
      open();
      // Let the held handler continue its request before the route goes
      // away; a plain unroute handles the held request itself first.
      await page.unrouteAll({ behavior: "wait" });
    },
  };
}

test("does not predict a closed route for a value it has not learned", async ({ page }) => {
  await page.goto(base);
  await waitForAppRouterHydration(page);
  await prefetchLoadingShell(page, `${base}/closed/allowed`);

  const held = await clickHeld(page, `${base}/closed/rejected`);
  await page.waitForTimeout(300);
  // The shell learned for /allowed must not commit for /rejected.
  await expect(page.locator("[data-closed-loading]")).toHaveCount(0);
  await expect(page.locator("#page-heading")).toHaveText("closed params prediction");
  await held.release();

  await expect(page.locator("h1")).toHaveText("404 - Page Not Found", { timeout: 10_000 });
  await expect(page.locator("[data-closed-loading]")).toHaveCount(0);
});

test("predicts an open route from a shell learned for another value", async ({ page }) => {
  await page.goto(base);
  await waitForAppRouterHydration(page);
  await prefetchLoadingShell(page, `${base}/open/allowed`);

  const held = await clickHeld(page, `${base}/open/other`);
  await expect(page.locator("[data-open-loading]")).toBeVisible();
  await held.release();

  await expect(page.locator("#page-heading")).toHaveText("open other", { timeout: 10_000 });
});

test("rejects an unlisted value's route tree at the routing level", async ({ request }) => {
  const headers = {
    RSC: "1",
    "Next-Router-Prefetch": "1",
    "Next-Router-Segment-Prefetch": "/_tree",
  };
  const allowed = await request.get(`${base}/closed/allowed`, { headers, maxRedirects: 0 });
  expect(allowed.status()).toBe(200);
  const rejected = await request.get(`${base}/closed/rejected`, { headers, maxRedirects: 0 });
  expect(rejected.status()).toBe(404);
});
