import { expect, test, type Page, type Route } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

// Ported from Next.js:
// test/e2e/app-dir/segment-cache/prefetch-scheduling/prefetch-scheduling.test.ts
// Next.js's scheduler sends the most recently hovered link's prefetch first,
// then the most recently scheduled, and lets the hovered link exceed the
// default limit of 4 requests. vinext has no separate route-tree phase, so the
// order is asserted on the page prefetch requests as they are sent.
const ROOT = "/nextjs-compat/prefetch-scheduling";

type HeldPrefetches = {
  /** Page numbers in the order their prefetch requests were sent. */
  sent: number[];
  release(): Promise<void>;
};

async function holdPrefetches(page: Page): Promise<HeldPrefetches> {
  const sent: number[] = [];
  const held: Route[] = [];
  let holding = true;
  await page.route(`**${ROOT}/*`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const pageNumber = Number(url.pathname.slice(ROOT.length + 1));
    if (request.headers()["rsc"] !== "1" || !Number.isInteger(pageNumber)) {
      await route.continue();
      return;
    }
    sent.push(pageNumber);
    if (holding) held.push(route);
    else await route.continue();
  });
  return {
    sent,
    async release() {
      holding = false;
      await Promise.all(held.splice(0).map((route) => route.continue().catch(() => {})));
    },
  };
}

async function openPage(page: Page): Promise<void> {
  await page.goto(ROOT);
  await waitForAppRouterHydration(page);
}

test.describe("Next.js compat: prefetch scheduling", () => {
  test.beforeEach(() => {
    test.skip(
      test.info().project.name !== "app-router-bfcache-prod",
      "prefetching is production-only",
    );
  });

  test("prioritizes links nearest the top of the document when many enter the viewport at once", async ({
    page,
  }) => {
    const prefetches = await holdPrefetches(page);
    await openPage(page);
    await page.locator('input[type="checkbox"]').click();
    // Four requests fill the default bandwidth; the top links take them.
    await expect.poll(() => prefetches.sent.length).toBe(4);
    expect([...prefetches.sent].sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
    await prefetches.release();
    // The rest follow, nearest the top first.
    await expect.poll(() => prefetches.sent.slice(4)).toEqual([5, 6, 7]);
  });

  test("increases the priority of a viewport-initiated prefetch on hover", async ({ page }) => {
    const prefetches = await holdPrefetches(page);
    await openPage(page);
    await page.locator('input[type="checkbox"]').click();
    await expect.poll(() => prefetches.sent.length).toBe(4);

    // Page 6 is still queued; hovering sends it at once, ahead of 5 and 7.
    await page.locator(`a[href="${ROOT}/6"]`).hover();
    await expect.poll(() => prefetches.sent.at(-1)).toBe(6);
    await prefetches.release();
    await expect.poll(() => prefetches.sent.slice(5)).toEqual([5, 7]);
  });

  test("reserve special bandwidth for the most recently hovered link", async ({ page }) => {
    const prefetches = await holdPrefetches(page);
    await openPage(page);
    await page.locator('input[type="checkbox"]').click();
    await expect.poll(() => prefetches.sent.length).toBe(4);

    // The default bandwidth is full, so more links send nothing.
    await page.locator("#show-more-links").click();
    await expect(page.locator(`a[href="${ROOT}/8"]`)).toBeVisible();
    await page.waitForTimeout(300);
    expect(prefetches.sent).toHaveLength(4);

    // A hover may exceed it.
    await page.locator(`a[href="${ROOT}/7"]`).hover();
    await expect.poll(() => prefetches.sent.at(-1)).toBe(7);
    expect(prefetches.sent).toHaveLength(5);
    await prefetches.release();
  });

  test("reschedules a link's prefetch when it re-enters the viewport", async ({ page }) => {
    const prefetches = await holdPrefetches(page);
    await openPage(page);
    const checkbox = page.locator('input[type="checkbox"]');
    await checkbox.click();
    await expect.poll(() => prefetches.sent.length).toBe(4);
    // Hiding the links cancels the queued prefetches.
    await checkbox.click();
    await prefetches.release();
    await page.waitForTimeout(300);
    expect(prefetches.sent).toHaveLength(4);

    // Shown again, the canceled prefetches are scheduled again.
    await checkbox.click();
    await expect.poll(() => [...prefetches.sent].sort((a, b) => a - b)).toContain(5);
    await expect(async () => {
      expect(new Set(prefetches.sent)).toEqual(new Set([1, 2, 3, 4, 5, 6, 7]));
    }).toPass();
  });
});
