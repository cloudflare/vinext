/**
 * Client navigations to URLs whose only matcher strict route matching omits
 * render the root not-found, as a direct request does.
 *
 * Ported from Next.js:
 * test/e2e/app-dir/parallel-routes-pruned-matchers
 * https://github.com/vercel/next.js/tree/v16.6.0-canary.26/test/e2e/app-dir/parallel-routes-pruned-matchers
 *
 * The cases marked "not in the upstream test" are apps `next build` rejects
 * (UnmatchedAppPagesError, IncompatibleParallelRouteSlotsError). `next dev`,
 * like this dev server, logs those errors and still omits the matchers; the
 * errors are tested in tests/app-strict-route-matching.test.ts.
 */
import { expect, test, type Page } from "@playwright/test";
import { isAppRouterRscRequestForPath, waitForAppRouterHydration } from "../../helpers";

// Served by the app-router project's app-strict-route-matching server.
const BASE_URL = "http://localhost:4239";

const prunedRoutes: Array<[pathname: string, layoutId: string]> = [
  ["/named-catchall/anything", "named-catchall-layout"],
  ["/split-matcher/anything", "split-matcher-layout"],
  // Not in the upstream test: specific/page and @slot/[id]/page are separate
  // matchers, each missing its other slot ("Parallel route slots cannot render
  // the same URLs"). Dev omits both.
  ["/literal-dynamic/specific", "literal-dynamic-layout"],
  // Not in the upstream test: a deeper default, or a page in an interception
  // folder, gives the layout a children slot with nothing for these URLs, so
  // the @slot catch-all is in no complete route. Dev omits its matcher.
  ["/deep-default/anything", "deep-default-layout"],
  ["/intercepted-children/anything", "intercepted-children-layout"],
];

type DestinationRequest = {
  document: boolean;
  rsc: boolean;
  status: Promise<number | undefined>;
};

/**
 * Records every request for `pathname`, in order, so a test can require the
 * router (RSC) request upstream's createRouterAct expects.
 */
function recordDestinationRequests(page: Page, pathname: string): DestinationRequest[] {
  const requests: DestinationRequest[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname !== pathname) return;
    requests.push({
      document: request.resourceType() === "document",
      rsc: isAppRouterRscRequestForPath(request, pathname),
      status: request
        .response()
        .then((response) => response?.status())
        .catch(() => undefined),
    });
  });
  return requests;
}

/** A soft navigation: router (RSC) requests answered with a 200, no document request. */
async function expectSoftNavigation(requests: readonly DestinationRequest[]): Promise<void> {
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.every((request) => request.rsc && !request.document)).toBe(true);
  expect(await requests[0].status).toBe(200);
}

test.describe("strict route matching client navigation", () => {
  for (const [pathname, layoutId] of prunedRoutes) {
    test(`renders the same 404 after client navigation to ${pathname}`, async ({ page }) => {
      // The click must issue a router (RSC) request first, as upstream's
      // createRouterAct requires. A document request may follow it as the 404
      // fallback, never precede it.
      const destinationRequests = recordDestinationRequests(page, pathname);

      await page.goto(`${BASE_URL}/`);
      await waitForAppRouterHydration(page);
      await page.locator(`button[data-router-push="${pathname}"]`).click();

      // The 404 can fall back to a document navigation. Wait for the
      // destination UI, not the load event for all of its resources.
      await expect(page.locator("#root-not-found")).toHaveText("root not found");
      expect(new URL(page.url()).pathname).toBe(pathname);
      await expect(page.locator(`#${layoutId}`)).toHaveCount(0);
      await expect(page.locator("#home")).toHaveCount(0);
      expect(destinationRequests.length).toBeGreaterThan(0);
      expect(destinationRequests[0].rsc).toBe(true);
      expect(await destinationRequests[0].status).toBe(404);
    });
  }

  test("renders a route with only named slots after client navigation", async ({ page }) => {
    const pathname = "/named-only-catchalls/anything";
    const destinationRequests = recordDestinationRequests(page, pathname);
    await page.goto(`${BASE_URL}/`);
    await waitForAppRouterHydration(page);
    await page.locator(`button[data-router-push="${pathname}"]`).click();

    await expect(page.locator("#named-only-catchalls-layout")).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(pathname);
    await expect(page.locator("#named-only-left-catchall")).toHaveText("left catch-all");
    await expect(page.locator("#named-only-right-catchall")).toHaveText("right catch-all");
    await expectSoftNavigation(destinationRequests);
  });

  // Ported from Next.js normalize-catchall-routes.test.ts ("prunes every
  // incomplete matcher inside an interception subtree"): @modal/(.)photo's
  // pages each miss the other slot below the marker, so the navigation isn't
  // intercepted and renders the photo page. Not in the upstream e2e test:
  // both pages are then in no complete route, which fails `next build`.
  test("doesn't intercept a client navigation with an incomplete interception matcher", async ({
    page,
  }) => {
    const pathname = "/intercept-subtree/photo/anything";
    const destinationRequests = recordDestinationRequests(page, pathname);
    await page.goto(`${BASE_URL}/intercept-subtree`);
    await waitForAppRouterHydration(page);
    await page.locator(`button[data-router-push="${pathname}"]`).click();

    await expect(page.locator("#intercept-subtree-photo")).toHaveText("photo");
    expect(new URL(page.url()).pathname).toBe(pathname);
    await expect(page.locator("#intercept-subtree-modal")).toHaveCount(0);
    await expect(page.locator("#intercept-subtree-modal-catchall")).toHaveCount(0);
    await expectSoftNavigation(destinationRequests);
  });

  test("intercepts a client navigation with a complete interception matcher", async ({ page }) => {
    const pathname = "/intercept-subtree/kept/1";
    const destinationRequests = recordDestinationRequests(page, pathname);
    await page.goto(`${BASE_URL}/intercept-subtree`);
    await waitForAppRouterHydration(page);
    await page.locator(`button[data-router-push="${pathname}"]`).click();

    await expect(page.locator("#intercept-subtree-modal-kept")).toHaveText("intercepted kept");
    expect(new URL(page.url()).pathname).toBe(pathname);
    await expect(page.locator("#intercept-subtree-page")).toBeVisible();
    await expect(page.locator("#intercept-subtree-kept")).toHaveCount(0);
    await expectSoftNavigation(destinationRequests);
  });
});
