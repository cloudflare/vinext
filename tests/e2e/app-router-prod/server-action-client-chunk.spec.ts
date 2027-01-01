import { expect, test, type Page } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

// The Server Action client loads on a tab's first action. A tab opened before
// a deploy asks for a chunk the new build no longer has, so the page reloads.
const PAGE = "/action-compatibility-skew";
const RESULT_STORAGE_KEY = "action-compatibility-skew-result";

/** Answers script requests with a 404 until the next document load. */
async function removeOldChunks(page: Page): Promise<() => number> {
  let removed = true;
  let missing = 0;
  await page.route("**/*", (route) => {
    const request = route.request();
    if (request.isNavigationRequest()) removed = false;
    if (!removed || request.resourceType() !== "script") return route.continue();
    missing++;
    return route.fulfill({ status: 404, body: "Not Found" });
  });
  return () => missing;
}

for (const hash of ["", "#section"]) {
  test(`reloads ${PAGE}${hash} when the action client chunk is gone`, async ({ page }) => {
    await page.goto(`${PAGE}${hash}`);
    await waitForAppRouterHydration(page);
    const missingChunks = await removeOldChunks(page);

    const reloaded = page.waitForEvent("load");
    await page.click("#save");
    await reloaded;
    expect(missingChunks()).toBeGreaterThan(0);
    await waitForAppRouterHydration(page);

    // The action never ran, so its caller got the load error.
    const result = () => page.evaluate((key) => sessionStorage.getItem(key), RESULT_STORAGE_KEY);
    expect(await result()).toMatch(/^rejected:TypeError/);

    await page.click("#save");
    await expect.poll(result).toBe("resolved:true");
  });
}
