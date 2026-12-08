import { expect, test, type Page, type Request } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

// Ported from Next.js:
// test/e2e/app-dir/segment-cache/optimistic-routing-redirect-prefetch-loop-regression/optimistic-routing-redirect-prefetch-loop-regression.test.ts
// A full prefetch of a URL the router predicts from a learned pattern is
// redirected to a static route with a different tree. The router must take
// the redirected response once, settle, and serve a later navigation to the
// redirecting URL from that prefetch.
const ROOT = "/nextjs-compat/optimistic-routing-redirect";
const REDIRECTING_URL = `${ROOT}/docs/changelog`;
const MAX_REQUESTS_TO_REDIRECTING_URL = 5;

function isRscRequest(request: Request): boolean {
  return request.headers()["rsc"] === "1";
}

/** Waits until no RSC request has started for `quietMs`. */
async function waitForRscQuiet(page: Page, quietMs = 500): Promise<void> {
  let last = Date.now();
  const onRequest = (request: Request) => {
    if (isRscRequest(request)) last = Date.now();
  };
  page.on("request", onRequest);
  try {
    await expect.poll(() => Date.now() - last >= quietMs, { timeout: 10_000 }).toBe(true);
  } finally {
    page.off("request", onRequest);
  }
}

test.describe("Next.js compat: optimistic routing redirect prefetch loop", () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(
      testInfo.project.name !== "app-router-bfcache-prod",
      "route prediction is production-only",
    );
  });

  test("does not loop when a full prefetch of a predicted route is redirected", async ({
    page,
  }) => {
    let requestsToRedirectingUrl = 0;
    const rscRequests: string[] = [];
    page.on("request", (request) => {
      if (!isRscRequest(request)) return;
      const pathname = new URL(request.url()).pathname;
      rscRequests.push(pathname);
      if (pathname === REDIRECTING_URL) requestsToRedirectingUrl++;
    });

    await page.goto(`${ROOT}/docs/alpha`);
    await waitForAppRouterHydration(page);
    // The initial load renders docs/alpha through [collection]/[...slug],
    // which is when the client learns the pattern for that URL shape.
    await expect(page.locator("#docs-params")).toHaveText("docs/alpha");
    await waitForRscQuiet(page);

    // The sidebar links are predicted from the learned pattern, so revealing
    // them sends nothing.
    rscRequests.length = 0;
    for (const slug of ["beta", "gamma", "delta", "epsilon", "zeta", "eta"]) {
      await page.locator(`input[data-link-accordion="${ROOT}/docs/${slug}"]`).click();
    }
    await waitForRscQuiet(page);
    expect(rscRequests).toEqual([]);

    // A full prefetch of the redirecting URL predicts its route from the
    // pattern; the server redirects to the static changelog page. One
    // attempt is enough to learn that: a client that keeps asking is looping.
    await page.locator(`button[data-prefetch-full="${REDIRECTING_URL}"]`).click();
    await waitForRscQuiet(page);
    expect(requestsToRedirectingUrl).toBeGreaterThan(0);
    expect(requestsToRedirectingUrl).toBeLessThanOrEqual(MAX_REQUESTS_TO_REDIRECTING_URL);

    // The prefetch completed: navigating to the redirecting URL is served from
    // the cache and lands on the redirect target.
    rscRequests.length = 0;
    await page.evaluate((href) => {
      const next = Reflect.get(window, "next") as { router: { push(href: string): void } };
      next.router.push(href);
    }, REDIRECTING_URL);
    await expect(page.locator("#changelog-page")).toHaveText("Changelog");
    await expect(page).toHaveURL(new RegExp(`${ROOT}/changelog$`));
    await waitForRscQuiet(page);
    expect(rscRequests).toEqual([]);
  });
});
