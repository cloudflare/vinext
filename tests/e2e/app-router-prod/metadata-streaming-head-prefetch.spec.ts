import { expect, test, type Page, type Request } from "@playwright/test";
import { waitForAppRouterHydration, waitForResponseEnd } from "../helpers";

// /metadata-streaming-prefetch links to a force-dynamic page whose
// generateMetadata() takes 3s and which has no loading boundary. Without
// Partial Prefetching, Next.js's automatic <Link> prefetch of such a route
// asks for the head in the same request as the loading-boundary prefetch
// (segment-cache/scheduler.ts), and the navigation shows that head until its
// own arrives. Next.js 16.2.7 (webpack and Turbopack) shows "slow page" ~2.2s
// after a click right after load, and ~120ms after a click once the prefetch
// has settled.
const ROUTE = "/metadata-streaming-prefetch";
const TARGET = `${ROUTE}/slow`;
const GENERATE_METADATA_MS = 3000;

function isPrefetchOf(request: Request, target: string): boolean {
  return (
    new URL(request.url()).pathname === target && request.headers()["next-router-prefetch"] === "1"
  );
}

function waitForShellPrefetch(page: Page, target = TARGET) {
  return page.waitForResponse(
    (response) =>
      isPrefetchOf(response.request(), target) &&
      response.request().headers()["x-vinext-rsc-render-mode"] === "prefetch-loading-shell",
  );
}

/** Counts the prefetch requests sent for `target`. */
function countPrefetches(page: Page, target: string): () => number {
  let count = 0;
  page.on("request", (request) => {
    if (isPrefetchOf(request, target)) count++;
  });
  return () => count;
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

test("shows the head of a settled loading-shell prefetch on navigation while the page's own metadata streams", async ({
  page,
}) => {
  const prefetches = countPrefetches(page, TARGET);
  const shellPrefetch = waitForShellPrefetch(page);
  await page.goto(ROUTE);
  await waitForAppRouterHydration(page);
  const shellResponse = await shellPrefetch;
  await waitForResponseEnd(page, shellResponse);
  // The route and its head, but not the page: no prefetch renders the page of
  // a route that renders dynamically and has no loading boundary. Chromium
  // can report a streamed response the page read whole as aborted, and
  // Playwright then keeps only part of its body (see waitForResponseEnd), so
  // the payload is checked with the same request sent again.
  const shellRequestHeaders = Object.fromEntries(
    Object.entries(await shellResponse.request().allHeaders()).filter(
      // The browser accepts encodings the API client doesn't decode.
      ([name]) => !name.startsWith(":") && name !== "accept-encoding",
    ),
  );
  const shellPayload = await (
    await page.request.get(shellResponse.url(), { headers: shellRequestHeaders })
  ).text();
  // The streamed metadata goes out as plain data, which Flight never defers.
  expect(shellPayload).toContain('{"type":"title","props":{"children":"slow page"}}');
  expect(shellPayload).not.toContain('"id":"slow"');
  // The head came with the shell: no request of its own followed.
  await page.waitForTimeout(500);
  expect(prefetches()).toBe(1);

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

test("shows the head of a settled loading-shell prefetch on navigation to another value of the same dynamic param", async ({
  page,
}) => {
  // Another param value is another page: Next.js mounts its page segment
  // afresh, so the navigation doesn't wait for the new page's metadata.
  const shellPrefetch = waitForShellPrefetch(page, `${ROUTE}/items/2`);
  await page.goto(`${ROUTE}/items/1`);
  await waitForAppRouterHydration(page);
  await expect(page).toHaveTitle("item 1", { timeout: GENERATE_METADATA_MS + 2_000 });
  await waitForResponseEnd(page, await shellPrefetch);

  await page.click("#to-next-item");
  await expect(page.locator("#item")).toHaveText("2", { timeout: 1_000 });
  await expect(page).toHaveTitle("item 2", { timeout: 1_000 });
});

test("shows the head of a settled loading-shell prefetch on navigation to an href a middleware rewrite resolves", async ({
  page,
}) => {
  // No App route matches the href, so only the server resolves it, and its
  // loading shell carries the head of the route it rewrites to.
  const href = "/metadata-streaming-rewritten-slow";
  const shellPrefetch = waitForShellPrefetch(page, href);
  await page.goto(`${ROUTE}/rewrite`);
  await waitForAppRouterHydration(page);
  await waitForResponseEnd(page, await shellPrefetch);

  await page.click("#to-rewritten-slow");
  await expect(page.locator("#slow")).toHaveText("slow", { timeout: 1_000 });
  await expect(page).toHaveTitle("slow page", { timeout: 1_000 });
  expect(new URL(page.url()).pathname).toBe(href);
});
