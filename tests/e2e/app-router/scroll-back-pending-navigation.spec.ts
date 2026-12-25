import { expect, test, type Page } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const BASE = "http://localhost:4174";

async function scrollListTo600(page: Page): Promise<void> {
  await page.goto(`${BASE}/scroll-back-pending`);
  await waitForAppRouterHydration(page);
  await page.evaluate(() => window.scrollTo(0, 600));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(600);
}

async function expectListRestoredAt600(page: Page): Promise<void> {
  await expect(page).toHaveURL(`${BASE}/scroll-back-pending`);
  await expect(page.locator("#scroll-back-pending-list")).toBeAttached();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(600);

  // Outlast the abandoned page's 2s response, then check the position held.
  await page.waitForTimeout(3500);
  expect(await page.evaluate(() => window.scrollY)).toBe(600);
}

// Going back while a navigation is still loading must not let the abandoned
// navigation's top-of-page fallback scroll the restored page. Next.js keeps the
// restored position in both cases.
test.describe("App Router back during a pending navigation", () => {
  test("keeps the restored scroll position when the navigation had committed a loading fallback", async ({
    page,
  }) => {
    await scrollListTo600(page);

    await page.locator("#to-fallback").click();
    // The empty loading fallback commits the URL before the page resolves.
    await expect(page).toHaveURL(`${BASE}/scroll-back-pending/fallback`);

    await page.goBack();
    await expectListRestoredAt600(page);
  });

  test("keeps the restored scroll position when the navigation had not committed yet", async ({
    page,
  }) => {
    await scrollListTo600(page);

    await page.locator("#to-next").click();
    await expect(page.locator("#scroll-back-pending-next")).toBeVisible();
    await expect(page).toHaveURL(`${BASE}/scroll-back-pending/next`);

    // A slow network: the destination's response headers arrive, and its
    // Flight body only trickles in, so the navigation has not committed yet
    // when Back is pressed.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Network.enable");
    const headersReceived = page.waitForResponse((response) =>
      new URL(response.url()).pathname.startsWith("/scroll-back-pending/blocking"),
    );
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: 1000,
      uploadThroughput: -1,
    });
    await page.locator("#to-blocking").click();
    await headersReceived;
    await expect(page).toHaveURL(`${BASE}/scroll-back-pending/next`);

    await page.goBack();
    await expect(page).toHaveURL(`${BASE}/scroll-back-pending`);
    // Let the abandoned body finish arriving.
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    await expectListRestoredAt600(page);
  });
});
