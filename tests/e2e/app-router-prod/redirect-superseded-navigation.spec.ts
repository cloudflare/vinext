import { expect, test } from "@playwright/test";

// A client navigation that lands on a page calling redirect()
// follows it from the redirect boundary. A navigation the user starts while
// the redirect target is still loading must win; the redirect must not be
// re-dispatched after it and cancel it.
test("a newer navigation is not cancelled by a page redirect() still in flight", async ({
  page,
}) => {
  await page.route(
    (url) => url.pathname === "/redirect-superseded/redir/index" && url.searchParams.has("_rsc"),
    async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.continue().catch(() => undefined);
    },
  );

  const rscRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.searchParams.has("_rsc")) rscRequests.push(url.pathname);
  });

  await page.goto("/redirect-superseded");
  await expect(page.locator("#start-page")).toBeVisible();
  await page.waitForFunction(() => Boolean((window as any).next?.router));

  const targetRequested = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname === "/redirect-superseded/redir/index" && url.searchParams.has("_rsc");
  });
  await page.evaluate(() => (window as any).next.router.push("/redirect-superseded/redir"));
  await targetRequested; // the redirect target is loading

  await page.click("#to-home");

  await expect(page.locator("#home-page"), `RSC requests: ${rscRequests.join(", ")}`).toBeVisible({
    timeout: 5_000,
  });
  // It must stay on /home once the delayed redirect target settles.
  await page.waitForTimeout(2_000);
  expect(new URL(page.url()).pathname, `RSC requests: ${rscRequests.join(", ")}`).toBe(
    "/redirect-superseded/home",
  );
  await expect(page.locator("#home-page")).toBeVisible();
});

// The boundary remembers a redirect it followed only until a tree commits, so
// the same page redirect is followed again on a later visit.
test("a page redirect() is followed again after navigating away", async ({ page }) => {
  await page.goto("/redirect-superseded");
  await expect(page.locator("#start-page")).toBeVisible();

  for (let visit = 0; visit < 2; visit++) {
    await page.click("#to-redir");
    await expect(page.locator("#redir-target")).toHaveText("Redirect target index");
    expect(new URL(page.url()).pathname).toBe("/redirect-superseded/redir/index");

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
  await page.route(
    (url) => url.pathname === "/redirect-superseded/redir/index" && url.searchParams.has("_rsc"),
    async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.continue().catch(() => undefined);
    },
  );

  await page.goto("/redirect-superseded");
  await expect(page.locator("#start-page")).toBeVisible();
  await page.waitForFunction(() => Boolean((window as any).next?.router));

  const targetRequested = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname === "/redirect-superseded/redir/index" && url.searchParams.has("_rsc");
  });
  await page.evaluate(() =>
    (window as any).next.router.push("/redirect-superseded/layout-redir/a"),
  );
  await targetRequested; // the layout's redirect target is loading

  await page.click("#to-layout-redir-b");

  // The layout redirects every page under it, so /b ends on its target too.
  await expect(page.locator("#redir-target")).toHaveText("Redirect target index", {
    timeout: 10_000,
  });
  expect(new URL(page.url()).pathname).toBe("/redirect-superseded/redir/index");
});
