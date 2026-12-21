import { expect, test, type Page } from "@playwright/test";
import { waitForAppRouterHydration, waitForResponseEnd } from "../helpers";

// /metadata-streaming-prefetch links to a force-dynamic page whose
// generateMetadata() takes 3s and which has no loading boundary. Without
// Partial Prefetching, Next.js's automatic <Link> prefetch of such a route
// still fetches its head on its own (a `metadata-only` request), and the
// navigation shows that head until its own arrives. Next.js 16.2.7 (webpack
// and Turbopack) shows "slow page" ~2.2s after a click right after load, and
// ~120ms after a click once the prefetch has settled.
const ROUTE = "/metadata-streaming-prefetch";
const TARGET = `${ROUTE}/slow`;
const GENERATE_METADATA_MS = 3000;

function waitForHeadPrefetch(page: Page, target = TARGET) {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === target &&
      response.request().headers()["x-vinext-rsc-render-mode"] === "prefetch-head",
  );
}

// Ported from Next.js: test/e2e/app-dir/metadata-streaming/metadata-streaming.test.ts
// "should load the initial html without slow metadata during navigation"
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-streaming/metadata-streaming.test.ts
//
// Upstream's retry() budget (3000ms, 500ms interval) gives up at ~2.5s, before
// a generateMetadata() started at the click could finish.
test("should load the initial html without slow metadata during navigation", async ({ page }) => {
  await page.goto(ROUTE);
  await waitForAppRouterHydration(page);
  await page.click("#to-slow");
  await expect(page).toHaveTitle("slow page", { timeout: 2_500 });
  await expect(page.locator('meta[name="description"]')).toHaveAttribute(
    "content",
    "slow page description",
  );
});

test("shows a settled head prefetch on navigation while the page's own metadata streams", async ({
  page,
}) => {
  const headPrefetch = waitForHeadPrefetch(page);
  await page.goto(ROUTE);
  await waitForAppRouterHydration(page);
  const headResponse = await headPrefetch;
  await waitForResponseEnd(page, headResponse);
  // The head alone: no prefetch renders the page of a route that renders
  // dynamically and has no loading boundary. Chromium can report a streamed
  // response the page read whole as aborted, and Playwright then keeps only
  // part of its body (see waitForResponseEnd), so the payload is checked
  // with the same request sent again.
  const headRequestHeaders = Object.fromEntries(
    Object.entries(await headResponse.request().allHeaders()).filter(
      // The browser accepts encodings the API client doesn't decode.
      ([name]) => !name.startsWith(":") && name !== "accept-encoding",
    ),
  );
  const headPayload = await (
    await page.request.get(headResponse.url(), { headers: headRequestHeaders })
  ).text();
  // The streamed metadata goes out as elements.
  expect(headPayload).toMatch(/\["\$","title",[^,]*,\{"children":"slow page"\}\]/);
  expect(headPayload).not.toContain('"id":"slow"');

  await page.click("#to-slow");
  // Neither the page nor its title waits for the navigation's own
  // generateMetadata().
  await expect(page.locator("#slow")).toHaveText("slow", { timeout: 1_000 });
  await expect(page).toHaveTitle("slow page", { timeout: 1_000 });

  // The navigation's own metadata replaces the prefetched copy, not adds to it.
  await page.waitForTimeout(GENERATE_METADATA_MS + 500);
  await expect(page).toHaveTitle("slow page");
  await expect(page.locator("title", { hasText: "slow page" })).toHaveCount(1);
});

test("shows a settled head prefetch on navigation to another value of the same dynamic param", async ({
  page,
}) => {
  // Another param value is another page: Next.js mounts its page segment
  // afresh, so the navigation doesn't wait for the new page's metadata.
  const headPrefetch = waitForHeadPrefetch(page, `${ROUTE}/items/2`);
  await page.goto(`${ROUTE}/items/1`);
  await waitForAppRouterHydration(page);
  await expect(page).toHaveTitle("item 1", { timeout: GENERATE_METADATA_MS + 2_000 });
  await waitForResponseEnd(page, await headPrefetch);

  await page.click("#to-next-item");
  await expect(page.locator("#item")).toHaveText("2", { timeout: 1_000 });
  await expect(page).toHaveTitle("item 2", { timeout: 1_000 });
});

test("shows a settled head prefetch on navigation to an href a middleware rewrite resolves", async ({
  page,
}) => {
  // No App route matches the href, so only the server resolves it. Next.js
  // decides on the head once the server has resolved the route tree.
  const href = "/metadata-streaming-rewritten-slow";
  const headPrefetch = waitForHeadPrefetch(page, href);
  await page.goto(`${ROUTE}/rewrite`);
  await waitForAppRouterHydration(page);
  await waitForResponseEnd(page, await headPrefetch);

  await page.click("#to-rewritten-slow");
  await expect(page.locator("#slow")).toHaveText("slow", { timeout: 1_000 });
  await expect(page).toHaveTitle("slow page", { timeout: 1_000 });
  expect(new URL(page.url()).pathname).toBe(href);
});
