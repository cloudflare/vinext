import { expect, test, type Request } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const BASE = "http://localhost:4174";
const ROOT = "/nextjs-compat/client-cache";

// Dev counterpart of "initial hydration seeds the visited cache for later
// client navigation" in nextjs-compat/client-cache.spec.ts, which runs only
// against a production server. In dev, React StrictMode (on by default for the
// App Router) replays BrowserRoot's layout effects as setup, cleanup, setup;
// the replayed cleanup must not drop the hydrated route from the visited cache.
test("initial hydration seeds the visited cache in dev under StrictMode", async ({ page }) => {
  const rscRequests: string[] = [];
  page.on("request", (request: Request) => {
    const url = new URL(request.url());
    if (url.searchParams.has("_rsc") && request.headers()["rsc"] === "1") {
      rscRequests.push(url.pathname);
    }
  });

  await page.goto(`${BASE}${ROOT}/2`);
  await waitForAppRouterHydration(page);
  await expect(page.locator("#client-cache-id")).toHaveText("2");
  const initial = await page.locator("#client-cache-random").innerText();

  await page.click("#client-cache-back");
  await expect(page.locator("#client-cache-home")).toBeVisible();
  rscRequests.length = 0;

  await page.click("#client-cache-none");
  await expect(page.locator("#client-cache-id")).toHaveText("2");
  expect(await page.locator("#client-cache-random").innerText()).toBe(initial);
  expect(rscRequests.filter((pathname) => pathname === `${ROOT}/2`)).toEqual([]);
});
