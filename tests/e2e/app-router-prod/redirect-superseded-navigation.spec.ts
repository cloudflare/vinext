import { expect, test, type Page, type Request } from "@playwright/test";

const REDIRECT_TARGET = "/redirect-superseded/redir/index";

function isRedirectTargetRsc(url: URL): boolean {
  return url.pathname === REDIRECT_TARGET && url.searchParams.has("_rsc");
}

/**
 * Holds every RSC request for the redirect target until `release()`, so the
 * redirect navigation stays in flight for as long as the test needs.
 */
async function holdRedirectTarget(page: Page) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests: Request[] = [];
  page.on("request", (request) => {
    if (isRedirectTargetRsc(new URL(request.url()))) requests.push(request);
  });
  await page.route(isRedirectTargetRsc, async (route) => {
    await released;
    // The browser has aborted the request if its navigation was superseded.
    await route.continue().catch(() => undefined);
  });
  return {
    requests,
    release,
    /** Resolves once every held request has finished or failed. */
    async settled(): Promise<void> {
      await Promise.all(
        requests.map((request) =>
          request
            .response()
            .then((response) => response?.finished())
            .catch(() => undefined),
        ),
      );
    },
  };
}

async function startOn(page: Page, path: string) {
  await page.goto("/redirect-superseded");
  await expect(page.locator("#start-page")).toBeVisible();
  await page.waitForFunction(() => Boolean((window as any).next?.router));

  const targetRequested = page.waitForRequest((request) =>
    isRedirectTargetRsc(new URL(request.url())),
  );
  await page.evaluate((href) => (window as any).next.router.push(href), path);
  await targetRequested; // the redirect target is loading
}

// A client navigation that lands on a page calling redirect()
// follows it from the redirect boundary. A navigation the user starts while
// the redirect target is still loading must win; the redirect must not be
// re-dispatched after it and cancel it.
test("a newer navigation is not cancelled by a page redirect() still in flight", async ({
  page,
}) => {
  const target = await holdRedirectTarget(page);
  const rscRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.searchParams.has("_rsc")) rscRequests.push(url.pathname);
  });

  await startOn(page, "/redirect-superseded/redir");
  await page.click("#to-home");

  await expect(page.locator("#home-page"), `RSC requests: ${rscRequests.join(", ")}`).toBeVisible({
    timeout: 5_000,
  });

  // Let the held redirect target through, and wait until it has settled.
  target.release();
  await target.settled();
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );

  // The redirect was followed once, and /home stays.
  expect(target.requests, `RSC requests: ${rscRequests.join(", ")}`).toHaveLength(1);
  expect(new URL(page.url()).pathname, `RSC requests: ${rscRequests.join(", ")}`).toBe(
    "/redirect-superseded/home",
  );
  await expect(page.locator("#home-page")).toBeVisible();
});

// The same page redirect is followed again on a later visit.
test("a page redirect() is followed again after navigating away", async ({ page }) => {
  await page.goto("/redirect-superseded");
  await expect(page.locator("#start-page")).toBeVisible();

  for (let visit = 0; visit < 2; visit++) {
    await page.click("#to-redir");
    await expect(page.locator("#redir-target")).toHaveText("Redirect target index");
    expect(new URL(page.url()).pathname).toBe(REDIRECT_TARGET);

    await page.click("#to-home");
    await expect(page.locator("#home-page")).toBeVisible();
    expect(new URL(page.url()).pathname).toBe("/redirect-superseded/home");
  }
});

// A layout is kept when the client moves between its pages, so its redirect
// boundary keeps the same reset key and children. A navigation that commits
// under it must render again, and follow the layout's redirect, rather than
// stay blank.
test("a layout redirect() superseded by a sibling page navigation is followed after it commits", async ({
  page,
}) => {
  const target = await holdRedirectTarget(page);

  await startOn(page, "/redirect-superseded/layout-redir/a");

  const siblingResponse = page.waitForResponse(
    (response) => {
      const url = new URL(response.url());
      return url.pathname === "/redirect-superseded/layout-redir/b" && url.searchParams.has("_rsc");
    },
    { timeout: 5_000 },
  );
  await page.click("#to-layout-redir-b");

  // The sibling navigation commits while the redirect target is still held:
  // the redirect followed from /a did not cancel it.
  expect((await siblingResponse).ok()).toBe(true);
  await page.waitForURL("**/redirect-superseded/layout-redir/b", { timeout: 5_000 });

  // The layout redirects every page under it, so /b is redirected too, by a
  // new request for the target made after /b committed.
  await expect.poll(() => target.requests.length).toBe(2);
  target.release();
  await expect(page.locator("#redir-target")).toHaveText("Redirect target index", {
    timeout: 10_000,
  });
  expect(new URL(page.url()).pathname).toBe(REDIRECT_TARGET);
});
