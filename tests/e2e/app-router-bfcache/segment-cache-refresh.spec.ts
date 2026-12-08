import { expect, test, type Page } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const ROOT = "/nextjs-compat/segment-cache-refresh";

type RscResponseRecord = {
  body: string | null;
  pathname: string;
  settled: boolean;
};

function trackRscResponses(page: Page): RscResponseRecord[] {
  const responses: RscResponseRecord[] = [];
  const recordsByRequest = new WeakMap<object, RscResponseRecord>();
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!url.searchParams.has("_rsc") || request.headers()["rsc"] !== "1") return;
    const record: RscResponseRecord = { body: null, pathname: url.pathname, settled: false };
    recordsByRequest.set(request, record);
    responses.push(record);
  });
  page.on("response", async (response) => {
    const record = recordsByRequest.get(response.request());
    if (!record) return;
    try {
      record.body = await response.text();
    } catch {
      // An aborted response has no body to read.
    }
    record.settled = true;
  });
  page.on("requestfailed", (request) => {
    const record = recordsByRequest.get(request);
    if (record) record.settled = true;
  });
  return responses;
}

// Ported from Next.js:
// test/e2e/app-dir/segment-cache/refresh/segment-cache-refresh.test.ts
// Next.js evicts only its BFCache for a dynamic-only revalidation and keeps
// every prefetch without re-prefetching (server-action-reducer.ts calls
// invalidateEntirePrefetchCache() only for ActionDidRevalidateStaticAndDynamic).
test("Server Action refresh() refreshes dynamic data only, not cached", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "app-router-bfcache-prod", "prefetching is production-only");
  const responses = trackRscResponses(page);
  await page.goto(ROOT);
  await waitForAppRouterHydration(page);
  const initialRender = await page.locator("#dynamic-render").textContent();

  // Reveal the link to the docs page to prefetch it.
  await page.locator(`input[data-link-accordion="${ROOT}/docs"]`).click();
  await expect
    .poll(() =>
      responses.some(
        (response) =>
          response.pathname === `${ROOT}/docs` &&
          response.body?.includes("Static docs page") === true,
      ),
    )
    .toBe(true);
  await expect.poll(() => responses.every((response) => response.settled)).toBe(true);

  // The server form of refresh() re-renders the dynamic data on the page but
  // does not purge cached data, so the docs page is not prefetched again.
  const beforeAction = responses.length;
  await page.locator("#server-refresh-button").click();
  await expect(page.locator("#dynamic-render")).not.toHaveText(initialRender ?? "");
  // Allow for the revalidation cooldown and the prefetch queue.
  await page.waitForTimeout(1_000);
  expect(
    responses.slice(beforeAction).filter((response) => response.pathname === `${ROOT}/docs`),
  ).toEqual([]);

  // Navigating to the docs page needs no additional requests.
  const beforeNavigation = responses.length;
  await page.locator(`a[href="${ROOT}/docs"]`).click();
  await expect(page.locator("#docs-page:visible")).toHaveText("Static docs page");
  expect(responses.slice(beforeNavigation)).toEqual([]);
});
