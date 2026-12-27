import { test, expect } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const BASE = "http://localhost:4174";

test.describe("Catch-all routes", () => {
  test("renders with single segment", async ({ page }) => {
    await page.goto(`${BASE}/docs/getting-started`);
    await expect(page.locator("h1")).toHaveText("Documentation");
    await expect(page.locator("main > p:first-of-type")).toHaveText("Path: getting-started");
    await expect(page.locator("main > p:nth-of-type(2)")).toHaveText("Segments: 1");
  });

  test("renders with multiple segments", async ({ page }) => {
    await page.goto(`${BASE}/docs/api/reference/hooks`);
    await expect(page.locator("h1")).toHaveText("Documentation");
    await expect(page.locator("main > p:first-of-type")).toHaveText("Path: api/reference/hooks");
    await expect(page.locator("main > p:nth-of-type(2)")).toHaveText("Segments: 3");
  });

  test("renders with two segments", async ({ page }) => {
    await page.goto(`${BASE}/docs/guides/deployment`);
    await expect(page.locator("h1")).toHaveText("Documentation");
    await expect(page.locator("main > p:first-of-type")).toHaveText("Path: guides/deployment");
    await expect(page.locator("main > p:nth-of-type(2)")).toHaveText("Segments: 2");
  });
});

test.describe("Optional catch-all routes", () => {
  test("renders at root (no segments)", async ({ page }) => {
    await page.goto(`${BASE}/optional`);
    await expect(page.locator("h1")).toHaveText("Optional Catch-All");
    await expect(page.locator("main > p:first-of-type")).toHaveText("Path: (root)");
    await expect(page.locator("main > p:nth-of-type(2)")).toHaveText("Segments: 0");
  });

  test("renders with single segment", async ({ page }) => {
    await page.goto(`${BASE}/optional/hello`);
    await expect(page.locator("h1")).toHaveText("Optional Catch-All");
    await expect(page.locator("main > p:first-of-type")).toHaveText("Path: hello");
    await expect(page.locator("main > p:nth-of-type(2)")).toHaveText("Segments: 1");
  });

  test("renders with deep nesting", async ({ page }) => {
    await page.goto(`${BASE}/optional/a/b/c/d`);
    await expect(page.locator("h1")).toHaveText("Optional Catch-All");
    await expect(page.locator("main > p:first-of-type")).toHaveText("Path: a/b/c/d");
    await expect(page.locator("main > p:nth-of-type(2)")).toHaveText("Segments: 4");
  });
});

test.describe("Route groups", () => {
  test("route group URL excludes group name", async ({ page }) => {
    await page.goto(`${BASE}/features`);
    await expect(page.locator("h1")).toHaveText("Features");
    await expect(page.locator("main > p")).toHaveText("This page is in a route group.");
  });

  test("route group page is accessible via client navigation", async ({ page }) => {
    await page.goto(`${BASE}/`);
    await waitForAppRouterHydration(page);

    // Navigate to features page — it's under (marketing) group
    await page.evaluate(() => {
      window.location.href = "/features";
    });
    await expect(page.locator("h1")).toHaveText("Features");
    expect(page.url()).toBe(`${BASE}/features`);
  });
});

test.describe("Nested dynamic routes", () => {
  test("category page renders with param", async ({ page }) => {
    await page.goto(`${BASE}/shop/electronics`);
    await expect(page.locator("h1")).toHaveText("Category: electronics");
  });

  test("item page renders with both params", async ({ page }) => {
    await page.goto(`${BASE}/shop/electronics/phone`);
    await expect(page.locator("h1")).toHaveText("Item: phone in electronics");
  });

  test("different category renders correctly", async ({ page }) => {
    await page.goto(`${BASE}/shop/clothing`);
    await expect(page.locator("h1")).toHaveText("Category: clothing");
  });

  test("nested item under different category", async ({ page }) => {
    await page.goto(`${BASE}/shop/clothing/shirt`);
    await expect(page.locator("h1")).toHaveText("Item: shirt in clothing");
  });

  test("navigating between categories via client navigation", async ({ page }) => {
    await page.goto(`${BASE}/shop/electronics`);
    await expect(page.locator("h1")).toHaveText("Category: electronics");
    await waitForAppRouterHydration(page);

    await page.evaluate(() => {
      (window as any).__NAV_MARKER__ = true;
    });

    // Navigate to item
    await page.evaluate(() => {
      window.history.pushState(null, "", "/shop/electronics/laptop");
    });
    // Full navigation to verify rendering
    await page.goto(`${BASE}/shop/electronics/laptop`);
    await expect(page.locator("h1")).toHaveText("Item: laptop in electronics");
  });
});

test.describe("Server-side redirects", () => {
  test("redirect() returns redirect response", async ({ page }) => {
    await page.goto(`${BASE}/redirect-test`);
    // Should have followed the redirect to /about
    expect(page.url()).toBe(`${BASE}/about`);
    await expect(page.locator("h1")).toHaveText("About");
  });

  test("permanentRedirect() returns redirect response", async ({ page }) => {
    await page.goto(`${BASE}/permanent-redirect-test`);
    // Should have followed the redirect to /about
    expect(page.url()).toBe(`${BASE}/about`);
    await expect(page.locator("h1")).toHaveText("About");
  });

  test("client navigation handles delayed redirect under loading boundary", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto(`${BASE}/`);
    await waitForAppRouterHydration(page);
    await page.getByTestId("delayed-protected-loading-link").click();

    // The fixture page awaits 500ms before throwing redirect(); the route has
    // its own loading.tsx, so the Suspense fallback must paint during that
    // window. This covers the second half of the cross-route-loading fix —
    // without the keyed Suspense, React's transition reconciliation would
    // hold the previous page visible and skip the fallback entirely.
    await expect(page.getByText("delayed protected loading...")).toBeVisible();

    await expect(page).toHaveURL(`${BASE}/about`);
    await expect(page.locator("h1")).toHaveText("About");
    expect(pageErrors.filter((message) => message.includes("NEXT_REDIRECT"))).toHaveLength(0);
  });

  test("client navigation handles a delayed generateMetadata redirect", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto(`${BASE}/`);
    await waitForAppRouterHydration(page);
    await page.getByTestId("metadata-redirect-link").click();

    await expect(page).toHaveURL(`${BASE}/about`);
    await expect(page.locator("h1")).toHaveText("About");
    expect(pageErrors.filter((message) => message.includes("NEXT_REDIRECT"))).toHaveLength(0);
  });

  test("client navigation renders not-found metadata from delayed generateMetadata", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    await page.goto(`${BASE}/`);
    await waitForAppRouterHydration(page);
    await page.getByTestId("metadata-streaming-not-found-link").click();

    await expect(page).toHaveURL(`${BASE}/metadata-streaming-not-found`);
    await expect(page.getByTestId("metadata-streaming-not-found")).toBeVisible();
    await expect(page).toHaveTitle("Streamed not-found metadata");
    expect(pageErrors.filter((message) => message.includes("NEXT_HTTP_ERROR"))).toHaveLength(0);
  });
});

test.describe("Dashboard nested not-found", () => {
  test("notFound() in nested route renders dashboard-scoped 404", async ({ page }) => {
    const response = await page.goto(`${BASE}/dashboard/missing`);
    expect(response?.status()).toBe(404);
    await expect(page.locator("#dashboard-not-found")).toBeVisible();
    await expect(page.locator("#dashboard-not-found h2")).toHaveText("Dashboard: Page Not Found");
  });

  test("dashboard layout is preserved when nested not-found renders", async ({ page }) => {
    await page.goto(`${BASE}/dashboard/missing`);
    // The dashboard layout should still wrap the not-found page
    await expect(page.locator("#dashboard-layout")).toBeVisible();
    await expect(page.locator("#dashboard-not-found")).toBeVisible();
  });
});

test.describe("Client navigation hooks SSR", () => {
  test("usePathname renders correct pathname on SSR", async ({ page }) => {
    await page.goto(`${BASE}/client-nav-test`);
    await expect(page.locator("h1")).toHaveText("Client Nav Test");
    await expect(page.locator('[data-testid="client-pathname"]')).toHaveText("/client-nav-test");
  });

  test("useSearchParams renders query param on SSR", async ({ page }) => {
    await page.goto(`${BASE}/client-nav-test?q=hello`);
    await expect(page.locator('[data-testid="client-pathname"]')).toHaveText("/client-nav-test");
    await expect(page.locator('[data-testid="client-search-q"]')).toHaveText("hello");
  });

  test("useSearchParams is empty when no query", async ({ page }) => {
    await page.goto(`${BASE}/client-nav-test`);
    await expect(page.locator('[data-testid="client-search-q"]')).toHaveText("");
  });
});

test.describe('"use client" page component with usePathname (issue #688)', () => {
  test("usePathname renders correct pathname when page itself is use client", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto(`${BASE}/use-client-page-pathname`);
    await waitForAppRouterHydration(page);

    await expect(page.locator("#client-page-pathname")).toHaveText("/use-client-page-pathname");
    expect(errors.filter((e) => e.includes("Hydration"))).toHaveLength(0);
  });

  // The server canonicalizes the unreserved `%75` to `u`, so it renders
  // `/use-client-page-pathname`; the client must hydrate with that pathname
  // rather than the raw spelling browsers keep in the address bar.
  test("hydrates an unreserved alias with the canonical pathname", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });

    await page.goto(`${BASE}/%75se-client-page-pathname?q=alias#details`);
    await waitForAppRouterHydration(page);

    await expect(page.locator("#client-page-pathname")).toHaveText("/use-client-page-pathname");
    await expect(page.locator("#client-page-search-q")).toHaveText("alias");
    expect(new URL(page.url()).pathname).toBe("/use-client-page-pathname");
    expect(new URL(page.url()).search).toBe("?q=alias");
    expect(new URL(page.url()).hash).toBe("#details");
    expect(errors.filter((e) => /hydrat/i.test(e))).toEqual([]);
  });

  test("soft-navigates to an unreserved alias with the canonical pathname", async ({ page }) => {
    await page.goto(`${BASE}/`);
    await waitForAppRouterHydration(page);

    await page.evaluate(() => {
      const router = (window as unknown as { next?: { router?: { push(href: string): void } } })
        .next?.router;
      if (!router) throw new Error("window.next App Router is not installed");
      router.push("/%75se-client-page-pathname?q=soft");
    });

    await expect(page.locator("#client-page-pathname")).toHaveText("/use-client-page-pathname");
    await expect(page.locator("#client-page-search-q")).toHaveText("soft");
    expect(new URL(page.url()).pathname).toBe("/use-client-page-pathname");
  });

  test("useSearchParams works on use client page with query string", async ({ page }) => {
    await page.goto(`${BASE}/use-client-page-pathname?q=test`);
    await waitForAppRouterHydration(page);

    await expect(page.locator("#client-page-search-q")).toHaveText("test");
  });

  test("usePathname + useParams on dynamic use client page", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto(`${BASE}/use-client-page-pathname/my-slug`);
    await waitForAppRouterHydration(page);

    await expect(page.locator("#client-page-dynamic-pathname")).toHaveText(
      "/use-client-page-pathname/my-slug",
    );
    await expect(page.locator("#client-page-dynamic-slug")).toHaveText("my-slug");
    expect(errors.filter((e) => e.includes("Hydration"))).toHaveLength(0);
  });
});
