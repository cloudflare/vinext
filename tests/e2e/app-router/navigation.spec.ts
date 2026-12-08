import { test, expect } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const BASE = "http://localhost:4174";

test.describe("App Router Client-side Navigation", () => {
  test("Link click navigates without full page reload", async ({ page }) => {
    await page.goto(`${BASE}/`);
    await expect(page.locator("h1")).toHaveText("Welcome to App Router");
    await waitForAppRouterHydration(page);

    // Set marker to detect full page reload
    await page.evaluate(() => {
      (window as any).__NAV_MARKER__ = true;
    });

    // Click the Link to About
    await page.click('a[href="/about"]');

    // Wait for the About content to appear
    await expect(page.locator("h1")).toHaveText("About");
    await expect(page.locator("main > p")).toContainText("This is the about page.");

    // Verify no full reload (marker should survive)
    const marker = await page.evaluate(() => (window as any).__NAV_MARKER__);
    expect(marker).toBe(true);

    // URL should have changed
    expect(page.url()).toBe(`${BASE}/about`);
  });

  // Ported from Next.js: test/e2e/app-dir/fallback-prefetch/fallback-prefetch.test.ts
  // (next.js 16.4.6). The `force-static` page's generateStaticParams returns
  // no paths, so the prefetch and navigation reach a path the build never
  // generated, which must render on demand without a failed request.
  test("prefetches an ungenerated force-static dynamic route without errors", async ({ page }) => {
    const failedResponses: Array<{ status: number; url: string }> = [];
    page.on("response", (response) => {
      if (!response.ok() && response.status() !== 304) {
        failedResponses.push({ status: response.status(), url: response.url() });
      }
    });

    await page.goto(`${BASE}/fallback-prefetch`);
    await waitForAppRouterHydration(page);
    await page.evaluate(() => {
      (window as any).__NAV_MARKER__ = true;
    });

    await page.click('[data-testid="fallback-prefetch-link"]');
    await expect(page.locator('[data-testid="fallback-prefetch-page"]')).toHaveText(
      "Fallback page: random-id",
    );

    expect(await page.evaluate(() => (window as any).__NAV_MARKER__)).toBe(true);
    expect(failedResponses).toEqual([]);
  });

  test("Link activates with the Enter key without a full page reload", async ({ page }) => {
    await page.goto(`${BASE}/`);
    await expect(page.locator("h1")).toHaveText("Welcome to App Router");
    await waitForAppRouterHydration(page);

    await page.evaluate(() => {
      (window as any).__NAV_MARKER__ = true;
    });

    const aboutLink = page.locator('a[href="/about"]');
    await aboutLink.focus();
    await page.keyboard.press("Enter");

    await expect(page.locator("h1")).toHaveText("About");
    await expect(page.locator("main > p")).toContainText("This is the about page.");
    await expect(page).toHaveURL(`${BASE}/about`);
    expect(await page.evaluate(() => (window as any).__NAV_MARKER__)).toBe(true);
  });

  test("Link navigates back from about to home", async ({ page }) => {
    await page.goto(`${BASE}/about`);
    await expect(page.locator("h1")).toHaveText("About");
    await waitForAppRouterHydration(page);

    await page.evaluate(() => {
      (window as any).__NAV_MARKER__ = true;
    });

    await page.click('a[href="/"]');
    await expect(page.locator("h1")).toHaveText("Welcome to App Router");

    const marker = await page.evaluate(() => (window as any).__NAV_MARKER__);
    expect(marker).toBe(true);
    expect(page.url()).toBe(`${BASE}/`);
  });

  test("browser back/forward buttons work after client navigation", async ({ page }) => {
    await page.goto(`${BASE}/`);
    await expect(page.locator("h1")).toHaveText("Welcome to App Router");
    await waitForAppRouterHydration(page);

    // Navigate: Home -> About via link
    await page.click('a[href="/about"]');
    await expect(page.locator("h1")).toHaveText("About");

    // Go back
    await page.goBack();
    await expect(page.locator("h1")).toHaveText("Welcome to App Router");
    expect(page.url()).toBe(`${BASE}/`);

    // Go forward
    await page.goForward();
    await expect(page.locator("h1")).toHaveText("About");
    expect(page.url()).toBe(`${BASE}/about`);
  });

  test("multiple sequential navigations work without reload", async ({ page }) => {
    await page.goto(`${BASE}/`);
    await expect(page.locator("h1")).toHaveText("Welcome to App Router");
    await waitForAppRouterHydration(page);

    await page.evaluate(() => {
      (window as any).__NAV_MARKER__ = true;
    });

    // Home -> About
    await page.click('a[href="/about"]');
    await expect(page.locator("h1")).toHaveText("About");

    // About -> Home
    await page.click('a[href="/"]');
    await expect(page.locator("h1")).toHaveText("Welcome to App Router");

    // Home -> Blog
    await page.click('a[href="/blog/hello-world"]');
    await expect(page.locator("h1")).toHaveText("Blog Post");
    await expect(page.locator("main > p")).toContainText("Slug: hello-world");

    // All without full reload
    const marker = await page.evaluate(() => (window as any).__NAV_MARKER__);
    expect(marker).toBe(true);
  });

  test("navigation to dynamic route renders correct params", async ({ page }) => {
    await page.goto(`${BASE}/`);
    await expect(page.locator("h1")).toHaveText("Welcome to App Router");
    await waitForAppRouterHydration(page);

    await page.click('a[href="/blog/hello-world"]');
    await expect(page.locator("h1")).toHaveText("Blog Post");
    await expect(page.locator("main > p")).toContainText("Slug: hello-world");
    expect(page.url()).toBe(`${BASE}/blog/hello-world`);
  });

  test("navigation to dashboard preserves nested layout", async ({ page }) => {
    await page.goto(`${BASE}/`);
    await expect(page.locator("h1")).toHaveText("Welcome to App Router");
    await waitForAppRouterHydration(page);

    await page.click('a[href="/dashboard"]');
    await expect(page.locator("h1")).toHaveText("Dashboard");
    await expect(page.locator("#dashboard-layout")).toBeVisible();
    await expect(page.locator("#dashboard-layout > nav span")).toHaveText("Dashboard Nav");
  });

  test("scroll-to-top happens after new content renders", async ({ page }) => {
    await page.goto(`${BASE}/`);
    await expect(page.locator("h1")).toHaveText("Welcome to App Router");
    await waitForAppRouterHydration(page);

    // Make the page scrollable and scroll down
    await page.evaluate(() => {
      document.body.style.minHeight = "3000px";
      window.scrollTo(0, 1500);
    });

    // Verify we actually scrolled
    const scrollBefore = await page.evaluate(() => window.scrollY);
    expect(scrollBefore).toBeGreaterThan(0);

    // Navigate via Link
    await page.click('a[href="/about"]');
    await expect(page.locator("h1")).toHaveText("About");

    // Verify we're at the top after the new content rendered
    const scrollAfter = await page.evaluate(() => window.scrollY);
    expect(scrollAfter).toBe(0);
  });
});
