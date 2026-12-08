import { test, expect } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const BASE = "http://localhost:4174";

test.describe("Loading boundaries (loading.tsx)", () => {
  test("slow page eventually renders content", async ({ page }) => {
    await page.goto(`${BASE}/slow`);
    // The page should render — loading.tsx should resolve to the actual page
    await expect(page.locator("h1")).toHaveText("Slow Page", {
      timeout: 10_000,
    });
    await expect(page.locator("main > p")).toHaveText("This page has a loading boundary.");
  });

  test("slow page serves HTML response", async ({ page }) => {
    const response = await page.goto(`${BASE}/slow`);
    expect(response?.status()).toBe(200);
    expect(response?.headers()["content-type"]).toContain("text/html");
  });

  /**
   * OpenNext Compat: loading.tsx Suspense visibility timing
   *
   * Ported from: https://github.com/opennextjs/opennextjs-cloudflare/blob/main/examples/e2e/app-router/e2e/ssr.test.ts
   *
   * OpenNext verifies that loading.tsx boundary is visible BEFORE the page content
   * resolves. This confirms Suspense streaming works correctly — the loading state
   * is sent immediately in the initial HTML shell, then replaced by the resolved content.
   *
   * The slow page has a 2s async delay. The loading.tsx fallback should appear in
   * the initial streamed HTML shell before the page component resolves.
   */
  test("loading boundary is visible before content resolves", async ({ page }) => {
    // Ref: opennextjs-cloudflare ssr.test.ts "Server Side Render and loading.tsx"

    // Navigate to slow page — loading.tsx should show first due to 2s server delay
    void page.goto(`${BASE}/slow`);

    // loading.tsx fallback should appear quickly in the streamed shell
    const loading = page.locator("#loading-fallback");
    await expect(loading).toBeVisible({ timeout: 5_000 });

    // Then the actual page content should resolve
    await expect(page.locator("h1")).toHaveText("Slow Page", {
      timeout: 10_000,
    });
  });

  // Ported from Next.js: test/e2e/app-dir/app/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app/index.test.ts
  test("loading boundary streams when a sync server page suspends with use()", async ({ page }) => {
    void page.goto(`${BASE}/slow-use`);

    await expect(page.locator("#loading-use-fallback")).toBeVisible({ timeout: 5_000 });
    await expect(page.locator("h1")).toHaveText("Slow use() Page", {
      timeout: 10_000,
    });
  });

  test("ancestor loading boundary streams for a nested sync use() page", async ({ page }) => {
    void page.goto(`${BASE}/slow-use-ancestor/child`);

    await expect(page.locator("#loading-use-ancestor-fallback")).toBeVisible({ timeout: 5_000 });
    await expect(page.locator("h1")).toHaveText("Nested slow use() Page", {
      timeout: 10_000,
    });
  });

  // Ported from Next.js: test/e2e/app-dir/app/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app/index.test.ts
  test("slow nested layout streams its ancestor loading fallback before resolving", async () => {
    const streamFallback = async () => {
      const response = await fetch(`${BASE}/slow-layout-with-loading/slow`);
      if (!response.body) throw new Error("Expected a streaming response body");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let html = "";
      try {
        while (!html.includes('id="slow-layout-loading"')) {
          const { done, value } = await reader.read();
          if (done) throw new Error("Response ended before the loading fallback was streamed");
          html += decoder.decode(value, { stream: true });
        }
      } finally {
        await reader.cancel();
      }
    };

    // Compile this route before starting the timing assertion. Vite's first
    // request can spend longer than the threshold transforming a new fixture;
    // the second request isolates server-render streaming from dev compilation.
    await streamFallback();
    await expect(
      Promise.race([
        streamFallback(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Loading fallback did not stream promptly")), 1_500),
        ),
      ]),
    ).resolves.toBeUndefined();
  });

  test("ancestor loading-shell prefetch stops before the slow descendant layout", async () => {
    const fetchLoadingShell = () =>
      fetch(`${BASE}/slow-layout-with-loading/slow?_rsc=loading-shell`, {
        headers: {
          RSC: "1",
          "Next-Router-Prefetch": "1",
          "Next-Router-Segment-Prefetch": "1",
          "X-Vinext-Rsc-Render-Mode": "prefetch-loading-shell",
        },
      });

    // Warm the generated route before measuring request-time tree traversal.
    await (await fetchLoadingShell()).text();
    const startedAt = performance.now();
    const response = await fetchLoadingShell();
    const body = await response.text();
    const durationMs = performance.now() - startedAt;

    expect(response.status).toBe(200);
    expect(durationMs).toBeLessThan(1_500);
    expect(body).toContain("Loading layout");
    expect(body).not.toContain("Slow layout resolved");
    expect(body).not.toContain("slow-layout-message");
  });

  test("client navigation uses an ancestor-only loading shell", async ({ page }) => {
    await page.goto(BASE);
    const link = page.getByTestId("slow-layout-with-loading-link");
    await link.waitFor();
    await page.waitForTimeout(250);

    await link.click();
    await expect(page.locator("#slow-layout-loading")).toBeVisible({ timeout: 1_500 });
    await expect(page.locator("#slow-layout-message")).toHaveText("Slow layout resolved", {
      timeout: 10_000,
    });
  });

  test("slot-only loading-shell prefetch stops before the slow slot page", async () => {
    const fetchLoadingShell = () =>
      fetch(`${BASE}/slow-slot-loading/slow?_rsc=slot-loading-shell`, {
        headers: {
          RSC: "1",
          "Next-Router-Prefetch": "1",
          "Next-Router-Segment-Prefetch": "1",
          "X-Vinext-Rsc-Render-Mode": "prefetch-loading-shell",
        },
      });

    await (await fetchLoadingShell()).text();
    const startedAt = performance.now();
    const response = await fetchLoadingShell();
    const body = await response.text();
    const durationMs = performance.now() - startedAt;

    expect(response.status).toBe(200);
    expect(durationMs).toBeLessThan(1_500);
    expect(body).toContain("Loading named slot");
    expect(body).not.toContain("Slow named slot resolved");
  });

  test("client navigation streams a slot-only loading boundary", async ({ page }) => {
    await page.goto(BASE);
    const link = page.getByTestId("slow-slot-loading-link");
    await link.waitFor();
    await page.waitForTimeout(250);

    await link.click();
    await expect(page.locator("#slow-slot-loading")).toBeVisible({ timeout: 1_500 });
    await expect(page.locator("#slow-slot-message")).toHaveText("Slow named slot resolved", {
      timeout: 10_000,
    });
  });

  test("client interception streams its branch loading boundary", async ({ page }) => {
    await page.goto(`${BASE}/slow-intercept`);
    await waitForAppRouterHydration(page);
    const link = page.getByTestId("slow-intercept-link");
    await link.waitFor();

    await link.click();
    await expect(page.locator("#slow-intercept-loading")).toBeVisible({ timeout: 1_500 });
    await expect(page.locator("#slow-intercept-message")).toHaveText(
      "Slow intercepted photo resolved",
      { timeout: 10_000 },
    );
  });

  test("a sibling intercepting layout's Suspense fallback streams while its sync page suspends", async ({
    page,
  }) => {
    await page.goto(`${BASE}/nextjs-compat/sibling-intercept-layout-suspense`);
    await waitForAppRouterHydration(page);

    // Like Next.js, the navigation commits with the intercepting layout and
    // its own Suspense fallback while the page's use() is pending, without
    // loading.tsx. The page resolves 3s after the request.
    await page.getByRole("link", { name: "Photo 1" }).click();
    await expect(page.locator("#sibling-intercept-layout-suspense-spinner")).toBeVisible({
      timeout: 5_000,
    });
    await expect(page).toHaveURL(/\/sibling-intercept-layout-suspense\/photo\/1$/);
    await expect(
      page.locator(
        "#sibling-intercept-layout-suspense-layout #sibling-intercept-layout-suspense-modal",
      ),
    ).toBeVisible();
    await expect(page.locator("#sibling-intercept-layout-suspense-intercepted")).toHaveCount(0);

    await expect(page.locator("#sibling-intercept-layout-suspense-intercepted")).toHaveText(
      "Intercepted: Photo 1",
      { timeout: 10_000 },
    );
    await expect(page.locator("#sibling-intercept-layout-suspense-spinner")).toHaveCount(0);
  });

  // Next.js renders a parent segment's loading.tsx around the child segment's
  // layout (layout-router.tsx's LoadingBoundary uses `parentLoadingData`), so
  // it never renders inside that layout. Regression for cloudflare/vinext#3725.
  // Related Next.js test: test/e2e/app-dir/app-prefetch-false-loading/app-prefetch-false-loading.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-prefetch-false-loading/app-prefetch-false-loading.test.ts
  for (const target of [
    {
      name: "a sibling page",
      from: "",
      current: "overview",
      link: "settings",
      heading: "Settings page",
      shell: "tabs",
    },
    {
      name: "a page with its own layout",
      from: "",
      current: "overview",
      link: "nested",
      heading: "Nested page",
      shell: "tabs",
    },
    // A template's Slot is keyed by its child segment, so it remounts here; the
    // ancestor loading must stay outside it, as in Next.js. This and the plain
    // targets' links use prefetch={false}: with no omitted layout mounted, a
    // prefetched loading shell may commit on click, which is a separate path.
    {
      name: "a sibling page under a group template",
      from: "/alpha",
      current: "alpha",
      link: "beta",
      heading: "Beta page",
      shell: "grouped-template",
    },
    // Nothing sits between the loading and the pages, and the browser keys the
    // page's Slot by the page, so the boundary must not live on the page entry.
    {
      name: "a sibling page with nothing in between",
      from: "/plain/one",
      current: "one",
      link: "two",
      heading: "Plain two page",
      shell: null,
    },
    // The pages' own layouts sit below a layout-less segment, so the browser
    // swaps their Slots; the boundary must not live on those layout entries.
    {
      name: "a sibling page with its own layout below a layout-less segment",
      from: "/plain/three",
      current: "three",
      link: "four",
      heading: "Plain four page",
      shell: null,
    },
  ]) {
    test(`an ancestor loading keeps the current page when navigating to ${target.name}`, async ({
      page,
    }) => {
      await page.goto(`${BASE}/ancestor-loading-shared-layout${target.from}`);
      await waitForAppRouterHydration(page);
      await expect(page.locator(`#ancestor-shared-layout-${target.current}`)).toBeVisible();

      await page.evaluate(() => {
        const state = window as unknown as { __sawAncestorSharedLayoutLoading?: boolean };
        state.__sawAncestorSharedLayoutLoading = false;
        new MutationObserver(() => {
          if (document.getElementById("ancestor-shared-layout-loading")) {
            state.__sawAncestorSharedLayoutLoading = true;
          }
        }).observe(document.body, { childList: true, subtree: true });
      });

      await page.locator(`#ancestor-shared-layout-${target.link}-link`).click();
      // The target page takes 3s; the current page and its shell stay on screen meanwhile.
      await page.waitForTimeout(500);
      await expect(page.locator(`#ancestor-shared-layout-${target.current}`)).toBeVisible();
      if (target.shell) {
        await expect(page.locator(`#ancestor-shared-layout-${target.shell}`)).toBeVisible();
      }
      await expect(page.locator(`#ancestor-shared-layout-${target.link}`)).toHaveText(
        target.heading,
        { timeout: 10_000 },
      );

      const sawLoading = await page.evaluate(
        () =>
          (window as unknown as { __sawAncestorSharedLayoutLoading?: boolean })
            .__sawAncestorSharedLayoutLoading,
      );
      expect(sawLoading).toBe(false);
    });
  }

  for (const target of [
    { name: "a page", path: "settings", heading: "Settings page", shell: "tabs" },
    { name: "a templated page", path: "templated", heading: "Templated page", shell: "tabs" },
    // Only a template sits between the loading and the page, so the route
    // entry's per-segment boundary is the one that streams the fallback.
    {
      name: "a page under a group template",
      path: "beta",
      heading: "Beta page",
      shell: "grouped-template",
    },
    {
      name: "a page with nothing in between",
      path: "plain/two",
      id: "two",
      heading: "Plain two page",
      shell: null,
    },
  ] as { name: string; path: string; id?: string; heading: string; shell: string | null }[]) {
    test(`an ancestor loading replaces the segments below it on first entry to ${target.name}`, async ({
      page,
    }) => {
      void page.goto(`${BASE}/ancestor-loading-shared-layout/${target.path}`);

      await expect(page.locator("#ancestor-shared-layout-loading")).toBeVisible({
        timeout: 5_000,
      });
      // Whatever sits between the loading and the page (if anything) renders
      // at once but the page takes 3s, so the loading UI must replace it rather
      // than render inside it.
      await page.waitForTimeout(600);
      await expect(page.locator("#ancestor-shared-layout-loading")).toBeVisible();
      if (target.shell) {
        await expect(page.locator(`#ancestor-shared-layout-${target.shell}`)).toBeHidden();
      }
      await expect(page.locator(`#ancestor-shared-layout-${target.id ?? target.path}`)).toHaveText(
        target.heading,
        { timeout: 10_000 },
      );
      await expect(page.locator("#ancestor-shared-layout-loading")).toHaveCount(0);
    });
  }

  test("ancestor loading above a slot's owner layout wraps that layout on first entry", async ({
    page,
  }) => {
    void page.goto(`${BASE}/ancestor-loading-shared-layout/slotted`);

    await expect(page.locator("#ancestor-shared-layout-loading")).toBeVisible({ timeout: 5_000 });
    // The owner layout and its page render at once but the @panel slot takes
    // 3s, so the loading UI must replace the layout rather than the slot.
    await page.waitForTimeout(600);
    await expect(page.locator("#ancestor-shared-layout-loading")).toBeVisible();
    await expect(page.locator("#ancestor-shared-layout-slotted")).toBeHidden();
    await expect(page.locator("#ancestor-shared-layout-panel")).toHaveText("Panel slot", {
      timeout: 10_000,
    });
    await expect(page.locator("#ancestor-shared-layout-slotted-page")).toBeVisible();
    await expect(page.locator("#ancestor-shared-layout-loading")).toHaveCount(0);
  });

  test("slow nested layout and page include both loading fallbacks in initial HTML", async ({
    request,
  }) => {
    const response = await request.get(`${BASE}/slow-layout-and-page-with-loading/slow`);
    const html = await response.text();

    expect(response.status()).toBe(200);
    expect(html).toContain('id="slow-combined-layout-loading"');
    expect(html).toContain('id="slow-combined-page-loading"');
  });

  test("slow nested layout and page eventually render final content", async ({ page }) => {
    await page.goto(`${BASE}/slow-layout-and-page-with-loading/slow`);

    await expect(page.locator("#slow-combined-layout-message")).toHaveText("Slow layout resolved", {
      timeout: 10_000,
    });
    await expect(page.locator("#slow-combined-page-message")).toHaveText("Slow page resolved", {
      timeout: 10_000,
    });
  });
});
