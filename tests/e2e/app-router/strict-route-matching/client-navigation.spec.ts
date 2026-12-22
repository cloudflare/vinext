/**
 * Client navigations to URLs whose only matcher strict route matching omits
 * render the root not-found, as a direct request does.
 *
 * Ported from Next.js:
 * test/e2e/app-dir/parallel-routes-pruned-matchers
 * https://github.com/vercel/next.js/tree/v16.6.0-canary.26/test/e2e/app-dir/parallel-routes-pruned-matchers
 */
import { expect, test } from "@playwright/test";
import { isAppRouterRscRequestForPath, waitForAppRouterHydration } from "../../helpers";

// Served by the app-router project's app-strict-route-matching server.
const BASE_URL = "http://localhost:4239";

const prunedRoutes: Array<[pathname: string, layoutId: string]> = [
  ["/named-catchall/anything", "named-catchall-layout"],
  ["/split-matcher/anything", "split-matcher-layout"],
  // Not in the upstream test: Next.js canary fails the build for this route
  // ("Parallel route slots cannot render the same URLs"); vinext prunes both
  // matchers instead.
  ["/literal-dynamic/specific", "literal-dynamic-layout"],
  // Not in the upstream test: a deeper default, or a page in an interception
  // folder, gives the layout a children slot with nothing for these URLs.
  ["/deep-default/anything", "deep-default-layout"],
  ["/intercepted-children/anything", "intercepted-children-layout"],
];

test.describe("strict route matching client navigation", () => {
  for (const [pathname, layoutId] of prunedRoutes) {
    test(`renders the same 404 after client navigation to ${pathname}`, async ({ page }) => {
      // Every request for the destination, in order: the click must issue a
      // router (RSC) request first, as upstream's createRouterAct requires. A
      // document request may follow it as the 404 fallback, never precede it.
      const destinationRequests: Array<{ rsc: boolean; status: Promise<number | undefined> }> = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname !== pathname) return;
        destinationRequests.push({
          rsc: isAppRouterRscRequestForPath(request, pathname),
          status: request
            .response()
            .then((response) => response?.status())
            .catch(() => undefined),
        });
      });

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
    await page.goto(`${BASE_URL}/`);
    await waitForAppRouterHydration(page);
    await page.locator(`button[data-router-push="${pathname}"]`).click();

    await expect(page.locator("#named-only-catchalls-layout")).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(pathname);
    await expect(page.locator("#named-only-left-catchall")).toHaveText("left catch-all");
    await expect(page.locator("#named-only-right-catchall")).toHaveText("right catch-all");
  });
});
