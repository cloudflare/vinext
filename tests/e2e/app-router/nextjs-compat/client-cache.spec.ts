/**
 * Next.js Compat E2E: App Router client cache semantics.
 *
 * Ported from Next.js:
 * test/e2e/app-dir/app-client-cache/client-cache.original.test.ts
 * test/e2e/app-dir/app-client-cache/client-cache.parallel-routes.test.ts
 * https://github.com/vercel/next.js/tree/canary/test/e2e/app-dir/app-client-cache
 */

import { expect, test, type Page, type Request } from "@playwright/test";
import { waitForAppRouterHydration } from "../../helpers";

const ROOT = "/nextjs-compat/client-cache";

type RscRequest = {
  partial: boolean;
  pathname: string;
};

type DelayedNavigationCachePublicationState = {
  releaseOldNavigationTail: (() => void) | null;
};

type ClientCacheTestWindow = Window & {
  __VINEXT_DELAYED_NAVIGATION_CACHE_PUBLICATION__?: DelayedNavigationCachePublicationState;
  __VINEXT_CLIENT_CACHE_TEE_COUNT__?: () => number;
  next?: {
    router?: {
      refresh(): void;
    };
  };
};

async function installFixedTime(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const NativeDate = Date;
    let now = NativeDate.parse("2023-04-17T00:00:00Z");

    class FixedDate extends NativeDate {
      constructor(...args: unknown[]) {
        if (args.length === 0) {
          super(now);
        } else {
          super(args[0] as string | number | Date);
        }
      }

      static now() {
        return now;
      }
    }

    Object.defineProperty(window, "__VINEXT_CLIENT_CACHE_ADVANCE_TIME__", {
      value(ms: number) {
        now += ms;
      },
    });
    window.Date = FixedDate as DateConstructor;
  });
}

async function advanceTime(page: Page, ms: number): Promise<void> {
  await page.evaluate((duration) => {
    const advance = Reflect.get(window, "__VINEXT_CLIENT_CACHE_ADVANCE_TIME__");
    if (typeof advance !== "function") throw new Error("Fixed clock is not installed");
    advance(duration);
  }, ms);
}

function trackRscRequests(page: Page): RscRequest[] {
  const requests: RscRequest[] = [];
  page.on("request", (request: Request) => {
    const url = new URL(request.url());
    if (!url.searchParams.has("_rsc") || request.headers()["rsc"] !== "1") return;
    requests.push({
      partial: request.headers()["x-vinext-rsc-render-mode"] === "prefetch-loading-shell",
      pathname: url.pathname,
    });
  });
  return requests;
}

async function openHome(page: Page): Promise<void> {
  await page.goto(ROOT);
  await waitForAppRouterHydration(page);
  await expect(page.locator("#client-cache-home")).toBeVisible();
}

async function readRandom(page: Page): Promise<string> {
  return page.locator("#client-cache-random").innerText();
}

async function navigateHome(page: Page): Promise<void> {
  await page.click("#client-cache-back");
  await expect(page.locator("#client-cache-home")).toBeVisible();
}

async function navigateHomeFromNoLoading(page: Page): Promise<void> {
  await page.click("#client-cache-no-loading-back");
  await expect(page.locator("#client-cache-home")).toBeVisible();
}

async function navigateTo(page: Page, selector: string, id: string): Promise<string> {
  await page.click(selector);
  await expect(page.locator("#client-cache-id")).toHaveText(id);
  return readRandom(page);
}

async function readNoLoadingRandom(page: Page): Promise<string> {
  return page.locator("#client-cache-no-loading-random").innerText();
}

async function navigateToNoLoading(page: Page): Promise<string> {
  await page.click("#client-cache-no-loading-auto");
  await expect(page.locator("#client-cache-no-loading-id")).toHaveText("1");
  return readNoLoadingRandom(page);
}

async function navigateToLateDynamic(page: Page): Promise<string> {
  await page.click("#client-cache-late-dynamic");
  return page.locator("#client-cache-late-dynamic-random").innerText();
}

async function navigateHomeFromLateDynamic(page: Page): Promise<void> {
  await page.click("#client-cache-late-dynamic-back");
  await expect(page.locator("#client-cache-home")).toBeVisible();
}

async function revealAccordionLink(page: Page, href: string) {
  await page.locator(`[data-link-accordion="${href}"]`).click();
  return page.locator(`a[data-link-accordion-anchor="${href}"]`);
}

function requestsFor(requests: RscRequest[], pathname: string): RscRequest[] {
  return requests.filter((request) => request.pathname === pathname);
}

test.describe("Next.js compat: client cache", () => {
  test.beforeEach(async ({ page }) => {
    await installFixedTime(page);
  });

  test("auto partial prefetch promotes to a committed full payload and reuses it", async ({
    page,
  }) => {
    const requests = trackRscRequests(page);
    await openHome(page);
    await page.hover("#client-cache-auto");

    await expect
      .poll(() => requestsFor(requests, `${ROOT}/1`).some((request) => request.partial))
      .toBe(true);

    requests.length = 0;
    const initial = await navigateTo(page, "#client-cache-auto", "1");
    expect(requestsFor(requests, `${ROOT}/1`).some((request) => !request.partial)).toBe(true);

    await navigateHome(page);
    await advanceTime(page, 5_000);
    requests.length = 0;
    const reused = await navigateTo(page, "#client-cache-auto", "1");
    expect(reused).toBe(initial);
    expect(requestsFor(requests, `${ROOT}/1`)).toEqual([]);
  });

  test("re-hovering an auto loading shell reuses the cached prefetch (#2937)", async ({ page }) => {
    // Next.js parity:
    // test/e2e/app-dir/app-client-cache/client-cache.experimental.test.ts
    // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/app-client-cache/client-cache.experimental.test.ts
    const requests = trackRscRequests(page);
    const target = `${ROOT}/default-stale/1`;
    await openHome(page);

    await expect
      .poll(() => requestsFor(requests, target).some((request) => request.partial))
      .toBe(true);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const cache = Reflect.get(window, "__VINEXT_RSC_PREFETCH_CACHE__") as Map<
            string,
            {
              cacheForNavigation?: boolean;
              expiresAt?: number;
              outcome?: string;
              pending?: Promise<void>;
              timestamp: number;
            }
          >;
          return Array.from(cache.entries()).some(
            ([key, entry]) =>
              key.includes("/nextjs-compat/client-cache/default-stale/1") &&
              entry.cacheForNavigation === false &&
              entry.outcome === "cache-seeded" &&
              entry.pending === undefined &&
              entry.expiresAt !== undefined &&
              entry.expiresAt - entry.timestamp === 300_000,
          );
        }),
      )
      .toBe(true);

    requests.length = 0;
    await page.hover("#client-cache-home");
    await page.hover("#client-cache-default-stale-auto");
    await page.waitForTimeout(250);

    expect(requestsFor(requests, target)).toEqual([]);
  });

  test("hovering prefetch={false} emits zero requests", async ({ page }) => {
    const requests = trackRscRequests(page);
    await openHome(page);
    requests.length = 0;

    await page.hover("#client-cache-none");
    await page.waitForTimeout(250);

    expect(requestsFor(requests, `${ROOT}/2`)).toEqual([]);
  });

  test("auto cache expires after 30s and renews its TTL after revalidation", async ({ page }) => {
    const requests = trackRscRequests(page);
    await openHome(page);
    const initial = await navigateTo(page, "#client-cache-auto", "1");

    await navigateHome(page);
    await advanceTime(page, 30_001);
    requests.length = 0;
    const renewed = await navigateTo(page, "#client-cache-auto", "1");
    expect(renewed).not.toBe(initial);
    expect(requestsFor(requests, `${ROOT}/1`).some((request) => !request.partial)).toBe(true);

    await navigateHome(page);
    await advanceTime(page, 5_000);
    requests.length = 0;
    expect(await navigateTo(page, "#client-cache-auto", "1")).toBe(renewed);
    expect(requestsFor(requests, `${ROOT}/1`)).toEqual([]);
  });

  test("dynamic auto full cache without loading expires immediately", async ({ page }) => {
    // Ported from Next.js:
    // test/e2e/app-dir/app-client-cache/client-cache.experimental.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-client-cache/client-cache.experimental.test.ts
    const requests = trackRscRequests(page);
    await openHome(page);

    const initial = await navigateToNoLoading(page);
    await navigateHomeFromNoLoading(page);

    requests.length = 0;
    const renewed = await navigateToNoLoading(page);
    expect(renewed).not.toBe(initial);
    expect(requestsFor(requests, `${ROOT}/no-loading/1`).some((request) => !request.partial)).toBe(
      true,
    );
  });

  test("auto prefetch of a dynamic page without loading never renders the page (#4083)", async ({
    page,
  }) => {
    // Next.js's automatic prefetch of a route it renders dynamically stops at
    // the route tree when no loading.js is below the shared layout, and keeps
    // it for staleTimes.static. Hovers don't fetch again; the click fetches the
    // page because staleTimes.dynamic is 0.
    const target = "/nextjs-compat/client-cache-full-render/1";
    const requests = trackRscRequests(page);
    await openHome(page);
    await expect.poll(() => requestsFor(requests, target).length).toBe(1);
    expect(requestsFor(requests, target)[0]?.partial).toBe(true);

    for (let hover = 0; hover < 3; hover++) {
      await page.hover("#client-cache-full-render-auto");
      await page.mouse.move(0, 0);
      await advanceTime(page, 2_000);
    }
    await page.waitForTimeout(500);
    expect(requestsFor(requests, target)).toHaveLength(1);

    await page.click("#client-cache-full-render-auto");
    await expect(page.locator("#client-cache-full-render-id")).toHaveText("1");
    expect(requestsFor(requests, target).map((request) => request.partial)).toEqual([true, false]);
  });

  test("auto prefetch of a page that renders dynamically at runtime is never reused (#4083)", async ({
    page,
  }) => {
    // Next.js would have prefetched only the route tree, kept it for
    // staleTimes.static, and fetched the page on click.
    const target = "/nextjs-compat/client-cache-runtime-dynamic";
    const requests = trackRscRequests(page);
    await openHome(page);
    await expect.poll(() => requestsFor(requests, target).length).toBeGreaterThan(0);
    await page.waitForTimeout(500);
    const prefetched = requestsFor(requests, target).length;

    for (let hover = 0; hover < 3; hover++) {
      await page.hover("#client-cache-runtime-dynamic-auto");
      await page.mouse.move(0, 0);
      await advanceTime(page, 2_000);
    }
    await page.waitForTimeout(500);
    expect(requestsFor(requests, target)).toHaveLength(prefetched);

    await page.click("#client-cache-runtime-dynamic-auto");
    await expect(page.locator("#client-cache-runtime-dynamic-random")).toBeVisible();
    expect(requestsFor(requests, target)).toHaveLength(prefetched + 1);
    expect(requestsFor(requests, target).at(-1)?.partial).toBe(false);
  });

  test("an intercepted auto prefetch of a dynamic intercepting page is never reused", async ({
    page,
  }) => {
    // Next.js builds `ƒ /nextjs-compat/client-cache-intercept/(..)client-cache-intercept-static/[id]`
    // as its own route: without generateStaticParams the modal renders on every
    // request, so the prefetch from its source only learns the route and the
    // click fetches it, though the target page is static.
    const target = "/nextjs-compat/client-cache-intercept-static/1";
    const requests = trackRscRequests(page);
    await page.goto("/nextjs-compat/client-cache-intercept");
    await waitForAppRouterHydration(page);
    await expect.poll(() => requestsFor(requests, target).length).toBeGreaterThan(0);
    await page.waitForTimeout(500);
    const prefetched = requestsFor(requests, target).length;
    expect(requestsFor(requests, target).every((request) => request.partial)).toBe(true);

    await page.click("#client-cache-intercept-static-link");
    await expect(page.locator("#client-cache-intercept-dynamic-modal")).toBeVisible();
    expect(requestsFor(requests, target)).toHaveLength(prefetched + 1);
    expect(requestsFor(requests, target).at(-1)?.partial).toBe(false);
  });

  test("an intercepted auto prefetch of a static intercepting page is reused", async ({ page }) => {
    // `● .../(..)client-cache-intercept-dynamic/[id]`: generateStaticParams
    // makes the modal static, so its full prefetch serves the click, though the
    // target page is dynamic.
    const target = "/nextjs-compat/client-cache-intercept-dynamic/1";
    const requests = trackRscRequests(page);
    await page.goto("/nextjs-compat/client-cache-intercept");
    await waitForAppRouterHydration(page);
    await expect.poll(() => requestsFor(requests, target).length).toBeGreaterThan(0);
    await page.waitForTimeout(500);
    const prefetched = requestsFor(requests, target).length;
    expect(requestsFor(requests, target).at(-1)?.partial).toBe(false);

    await page.click("#client-cache-intercept-dynamic-link");
    await expect(page.locator("#client-cache-intercept-static-modal")).toHaveText("1");
    await page.waitForTimeout(500);
    expect(requestsFor(requests, target)).toHaveLength(prefetched);
  });

  for (const { name, selector } of [
    { name: "a revalidatePath Server Action", selector: "#client-cache-revalidate-action" },
    { name: "router.refresh()", selector: "#client-cache-invalidate" },
  ]) {
    test(`${name} re-prefetches visible links without rendering a dynamic page (#4083)`, async ({
      page,
    }) => {
      const dynamicTarget = "/nextjs-compat/client-cache-full-render/1";
      const linkTargets = [
        `${ROOT}/0`,
        `${ROOT}/1`,
        `${ROOT}/default-stale/1`,
        `${ROOT}/no-loading/1`,
        dynamicTarget,
        "/nextjs-compat/client-cache-late-dynamic",
        "/nextjs-compat/client-cache-static-param/1",
      ];
      const requests = trackRscRequests(page);
      await openHome(page);
      // Let every initial prefetch go out so later requests are re-prefetches.
      for (const pathname of linkTargets) {
        await expect.poll(() => requestsFor(requests, pathname).length).toBeGreaterThan(0);
      }

      requests.length = 0;
      await page.click(selector);

      // Every visible link is re-prefetched after the invalidation, as in
      // Next.js. The force-dynamic page's re-prefetch is its route shell, never
      // a render of the page.
      for (const pathname of linkTargets) {
        await expect.poll(() => requestsFor(requests, pathname).length).toBeGreaterThan(0);
      }
      await page.waitForTimeout(500);
      expect(requestsFor(requests, dynamicTarget).every((request) => request.partial)).toBe(true);

      await page.click("#client-cache-full-render-auto");
      await expect(page.locator("#client-cache-full-render-id")).toHaveText("1");
    });
  }

  test("a loading-shell prefetch without a loading boundary carries only the route tree", async ({
    page,
  }) => {
    // Next.js answers a pre-PPR prefetch with no loading boundary with only the
    // router state and a [null, null] head, rendering no layout
    // (walkTreeWithFlightRouterState()):
    // https://github.com/vercel/next.js/blob/v16.2.6/packages/next/src/server/app-render/walk-tree-with-flight-router-state.tsx
    const response = await page.request.get(`${ROOT}/no-loading/1?_rsc=no-loading-shell`, {
      headers: {
        RSC: "1",
        "Next-Router-Prefetch": "1",
        "Next-Router-Segment-Prefetch": "1",
        "X-Vinext-Rsc-Render-Mode": "prefetch-loading-shell",
      },
    });
    const body = await response.text();
    expect(response.status()).toBe(200);
    expect(body).toContain(`route:${ROOT}/no-loading/1`);
    expect(body).not.toContain('"lang":"en"');
    expect(body).not.toContain("App Basic");

    // The browser's own prefetch gets the same route tree, and navigation
    // fetches the page.
    const requests = trackRscRequests(page);
    const browserPrefetch = page.waitForResponse(
      (candidate) =>
        new URL(candidate.url()).pathname === `${ROOT}/no-loading/1` &&
        candidate.request().headers()["x-vinext-rsc-render-mode"] === "prefetch-loading-shell",
    );
    await openHome(page);
    const browserPrefetchBody = await (await browserPrefetch).text();
    expect(browserPrefetchBody).toContain(`route:${ROOT}/no-loading/1`);
    expect(browserPrefetchBody).not.toContain('"lang":"en"');
    await navigateToNoLoading(page);
    expect(requestsFor(requests, `${ROOT}/no-loading/1`).some((request) => !request.partial)).toBe(
      true,
    );
  });

  test("a static route's loading-shell prefetch without a loading boundary carries only the route tree", async ({
    page,
  }) => {
    // A static route's shell runs no layout either, so it depends on nothing
    // in the request (issue #4496).
    const response = await page.request.get("/about?_rsc=no-loading-static-shell", {
      headers: {
        RSC: "1",
        "Next-Router-Prefetch": "1",
        "Next-Router-Segment-Prefetch": "1",
        "X-Vinext-Rsc-Render-Mode": "prefetch-loading-shell",
      },
    });
    const body = await response.text();
    expect(response.status()).toBe(200);
    expect(body).toContain("route:/about");
    expect(body).not.toContain('"lang":"en"');
    expect(body).not.toContain("App Basic");
  });

  // Issue #4637: without PPR, Next.js's automatic prefetch never renders a
  // page that may read searchParams (walkTreeWithFlightRouterState()), so a
  // page that requires a query never runs before navigation, and never with
  // an empty one.
  for (const trigger of ["link", "router"] as const) {
    test(`an automatic ${trigger} prefetch with search params never renders the page`, async ({
      page,
    }) => {
      const record = "/nextjs-compat/client-cache-required-search/record";
      const item = trigger === "link" ? "from-link" : "from-router";
      const prefetch = page.waitForResponse((candidate) => {
        const url = new URL(candidate.url());
        return (
          url.pathname === record &&
          url.searchParams.get("item") === item &&
          candidate.request().headers()["next-router-prefetch"] === "1"
        );
      });
      await page.goto("/nextjs-compat/client-cache-required-search");
      await waitForAppRouterHydration(page);
      if (trigger === "router") await page.click("#required-search-prefetch");
      const response = await prefetch;
      const body = await response.text();
      expect(response.status()).toBe(200);
      expect(body).toContain(`route:${record}`);
      // Neither the page nor generateMetadata ran: no page output, and no
      // serialized error from a missing item.
      expect(body).not.toContain("required-search-item");
      expect(body).not.toMatch(/:E\{/);

      await page.click(trigger === "link" ? "#required-search-link" : "#required-search-push");
      await expect(page.locator("#required-search-item")).toHaveText(item);
      await expect(page).toHaveTitle(`Record ${item}`);
    });
  }

  test("a refresh() Server Action keeps prefetches and refetches only dynamic data", async ({
    page,
  }) => {
    // Next.js evicts only its BFCache for a dynamic-only revalidation and keeps
    // every prefetch without re-prefetching (server-action-reducer.ts calls
    // invalidateEntirePrefetchCache() only for ActionDidRevalidateStaticAndDynamic):
    // https://github.com/vercel/next.js/blob/v16.2.6/packages/next/src/client/components/router-reducer/reducers/server-action-reducer.ts
    // Next.js parity, without Cache Components: "Server Action refresh()
    // refreshes dynamic data only, not cached" in
    // test/e2e/app-dir/segment-cache/refresh/segment-cache-refresh.test.ts
    const fullRenderTarget = "/nextjs-compat/client-cache-full-render/1";
    const linkTargets = [
      `${ROOT}/0`,
      `${ROOT}/1`,
      `${ROOT}/default-stale/1`,
      `${ROOT}/no-loading/1`,
      fullRenderTarget,
      "/nextjs-compat/client-cache-runtime-dynamic",
      "/nextjs-compat/client-cache-late-dynamic",
      "/nextjs-compat/client-cache-static-param/1",
    ];
    const requests = trackRscRequests(page);
    await openHome(page);
    for (const pathname of linkTargets) {
      await expect.poll(() => requestsFor(requests, pathname).length).toBeGreaterThan(0);
    }
    // A visited dynamic page is reused for its 30s dynamic stale time.
    const visited = await navigateTo(page, "#client-cache-none", "2");
    await navigateHome(page);
    expect(await navigateTo(page, "#client-cache-none", "2")).toBe(visited);
    await navigateHome(page);
    // A visited prefetch={true} page stays in the prefetch cache.
    const visitedFull = await navigateTo(page, "#client-cache-full", "0");
    await navigateHome(page);
    // The remounted home Links may re-prefetch an expired dynamic prefetch; let
    // those requests land before counting the ones the action causes.
    await expect
      .poll(async () => {
        const sent = requests.length;
        await page.waitForTimeout(300);
        return requests.length === sent;
      })
      .toBe(true);

    requests.length = 0;
    const actionResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.request().headers()["next-action"] !== undefined,
    );
    await page.click("#client-cache-refresh-action");
    await (await actionResponse).finished();
    // Allow for the revalidation cooldown and the prefetch queue before
    // asserting that no link was re-prefetched.
    await page.waitForTimeout(1_000);
    expect(requests.filter((request) => linkTargets.includes(request.pathname))).toEqual([]);

    // The visited response was evicted, so the dynamic page renders again.
    const refreshed = await navigateTo(page, "#client-cache-none", "2");
    expect(refreshed).not.toBe(visited);
    expect(requestsFor(requests, `${ROOT}/2`).some((request) => !request.partial)).toBe(true);

    // The visited prefetch={true} payload is still reused, as Next.js keeps a
    // full prefetch in its segment cache, and nothing since the action has
    // fetched it again.
    await navigateHome(page);
    expect(await navigateTo(page, "#client-cache-full", "0")).toBe(visitedFull);
    expect(requestsFor(requests, `${ROOT}/0`)).toEqual([]);
  });

  test("a pending prefetch that becomes dynamic uses the completed dynamic bound", async ({
    page,
  }) => {
    const target = "/nextjs-compat/client-cache-late-dynamic";
    const requests = trackRscRequests(page);
    await openHome(page);
    await page.hover("#client-cache-late-dynamic");
    await expect
      .poll(() => requestsFor(requests, target).some((request) => !request.partial))
      .toBe(true);

    const initial = await navigateToLateDynamic(page);
    requests.length = 0;
    await navigateHomeFromLateDynamic(page);

    // The provisional pending marker would expire this at the 30s floor. The
    // completed 60s dynamic bound must replace it instead.
    await advanceTime(page, 30_001);
    const reused = await navigateToLateDynamic(page);
    expect(requestsFor(requests, target)).toEqual([]);
    expect(reused).toBe(initial);

    await navigateHomeFromLateDynamic(page);
    await advanceTime(page, 30_000);
    requests.length = 0;
    const renewed = await navigateToLateDynamic(page);
    expect(requestsFor(requests, target).some((request) => !request.partial)).toBe(true);
    expect(renewed).not.toBe(initial);
  });

  test("parallel-slot state changes independently and the full payload remains reusable", async ({
    page,
  }) => {
    const requests = trackRscRequests(page);
    await openHome(page);
    await expect(page.locator("#client-cache-breadcrumbs")).toHaveText("Root Breadcrumb");
    await page.hover("#client-cache-full");

    await expect
      .poll(() => requestsFor(requests, `${ROOT}/0`).some((request) => !request.partial))
      .toBe(true);
    expect(requestsFor(requests, `${ROOT}/0`).some((request) => request.partial)).toBe(false);

    requests.length = 0;
    const initial = await navigateTo(page, "#client-cache-full", "0");
    await expect(page.locator("#client-cache-breadcrumbs")).toHaveText('Catchall {"id":"0"}');
    expect(requestsFor(requests, `${ROOT}/0`)).toEqual([]);

    await navigateHome(page);
    await expect(page.locator("#client-cache-breadcrumbs")).toHaveText("Root Breadcrumb");
    requests.length = 0;
    const reused = await navigateTo(page, "#client-cache-full", "0");
    await expect(page.locator("#client-cache-breadcrumbs")).toHaveText('Catchall {"id":"0"}');
    expect(reused).toBe(initial);
    expect(requestsFor(requests, `${ROOT}/0`)).toEqual([]);
  });

  test("prefetch=true with search params reuses a zero-dynamic-stale page", async ({ page }) => {
    // Ported from Next.js:
    // test/e2e/app-dir/app-client-cache/client-cache.experimental.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-client-cache/client-cache.experimental.test.ts
    const home = "/nextjs-compat/client-cache-search";
    const target = `${home}/0`;
    const requests = trackRscRequests(page);
    await page.goto(home);
    await waitForAppRouterHydration(page);
    await expect(page.locator("#client-cache-search-home")).toBeVisible();
    await expect
      .poll(() => requestsFor(requests, target).some((request) => !request.partial))
      .toBe(true);

    requests.length = 0;
    await page.click(`a[href="${target}?timeout=0"]`);
    await expect(page.locator("#client-cache-search-id")).toHaveText("0");
    const initial = await page.locator("#client-cache-search-random").innerText();
    expect(requestsFor(requests, target)).toEqual([]);

    await page.click(`a[href="${home}"]`);
    await expect(page.locator("#client-cache-search-home")).toBeVisible();
    requests.length = 0;
    await page.click(`a[href="${target}?timeout=0"]`);
    await expect(page.locator("#client-cache-search-id")).toHaveText("0");
    expect(await page.locator("#client-cache-search-random").innerText()).toBe(initial);
    expect(requestsFor(requests, target)).toEqual([]);

    await page.click(`a[href="${home}"]`);
    await expect(page.locator("#client-cache-search-home")).toBeVisible();
    await advanceTime(page, 30_000);
    requests.length = 0;
    await page.click(`a[href="${target}?timeout=0"]`);
    await expect(page.locator("#client-cache-search-id")).toHaveText("0");
    expect(await page.locator("#client-cache-search-random").innerText()).toBe(initial);
    expect(requestsFor(requests, target)).toEqual([]);

    await page.click(`a[href="${home}"]`);
    await expect(page.locator("#client-cache-search-home")).toBeVisible();
    await advanceTime(page, 270_000);
    requests.length = 0;
    await page.click(`a[href="${target}?timeout=0"]`);
    await expect(page.locator("#client-cache-search-id")).toHaveText("0");
    expect(await page.locator("#client-cache-search-random").innerText()).not.toBe(initial);
  });

  test("parallel-slot page state resets between dynamic siblings", async ({ page }) => {
    await openHome(page);
    await navigateTo(page, "#client-cache-full", "0");
    await page.click("#client-cache-breadcrumb-count");
    await expect(page.locator("#client-cache-breadcrumb-count")).toHaveAttribute("data-count", "1");

    await page.click("#client-cache-sibling");
    await expect(page.locator("#client-cache-id")).toHaveText("1");
    await expect(page.locator("#client-cache-breadcrumb-count")).toHaveAttribute("data-count", "0");
  });

  test("prefetch=true reuses the full parallel-route page for five minutes", async ({ page }) => {
    // Ported from Next.js:
    // test/e2e/app-dir/app-client-cache/client-cache.parallel-routes.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-client-cache/client-cache.parallel-routes.test.ts
    const requests = trackRscRequests(page);
    await openHome(page);

    const targetLink = await revealAccordionLink(page, `${ROOT}/0`);
    await expect
      .poll(() => requestsFor(requests, `${ROOT}/0`).some((request) => !request.partial))
      .toBe(true);

    // Delay the redundant cache branch that formerly blocked committed-cache
    // publication after the prefetch was consumed. The consumed snapshot must
    // remain discoverable during that handoff so a Link remount cannot start a
    // duplicate request.
    await page.evaluate(() => {
      const testWindow = window as ClientCacheTestWindow;
      const state: DelayedNavigationCachePublicationState = {
        releaseOldNavigationTail: null,
      };
      testWindow.__VINEXT_DELAYED_NAVIGATION_CACHE_PUBLICATION__ = state;
      const originalTee = Reflect.get(
        ReadableStream.prototype,
        "tee",
      ) as typeof ReadableStream.prototype.tee;
      ReadableStream.prototype.tee = function (this: ReadableStream<unknown>) {
        ReadableStream.prototype.tee = originalTee;
        const [reactBranch, cacheBranch] = originalTee.call(this);
        const cacheReader = cacheBranch.getReader();
        const delayedCacheBranch = new ReadableStream({
          async start(controller) {
            while (true) {
              const result = await cacheReader.read();
              if (result.done) break;
              controller.enqueue(result.value);
            }
            await new Promise<void>((resolve) => {
              state.releaseOldNavigationTail = resolve;
            });
            controller.close();
          },
          cancel(reason) {
            return cacheReader.cancel(reason);
          },
        });
        return [reactBranch, delayedCacheBranch];
      } as typeof ReadableStream.prototype.tee;
    });

    requests.length = 0;
    await targetLink.click();
    await expect(page.locator("#client-cache-id")).toHaveText("0");
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            typeof (window as ClientCacheTestWindow).__VINEXT_DELAYED_NAVIGATION_CACHE_PUBLICATION__
              ?.releaseOldNavigationTail === "function",
        ),
      )
      .toBe(true);
    const initial = await readRandom(page);
    expect(requestsFor(requests, `${ROOT}/0`)).toEqual([]);

    const homeLink = await revealAccordionLink(page, ROOT);
    await expect
      .poll(() => requestsFor(requests, ROOT).some((request) => !request.partial))
      .toBe(true);
    requests.length = 0;
    await homeLink.click();
    await expect(page.locator("#client-cache-home")).toBeVisible();
    expect(requestsFor(requests, ROOT)).toEqual([]);

    requests.length = 0;
    const cachedTargetLink = await revealAccordionLink(page, `${ROOT}/0`);
    expect(requestsFor(requests, `${ROOT}/0`)).toEqual([]);
    await cachedTargetLink.click();
    await expect(page.locator("#client-cache-id")).toHaveText("0");
    expect(await readRandom(page)).toBe(initial);
    expect(requestsFor(requests, `${ROOT}/0`)).toEqual([]);
    await page.evaluate(() => {
      const state = (window as ClientCacheTestWindow)
        .__VINEXT_DELAYED_NAVIGATION_CACHE_PUBLICATION__;
      if (
        state?.releaseOldNavigationTail === null ||
        state?.releaseOldNavigationTail === undefined
      ) {
        throw new Error("Consumed prefetch cache tail was not delayed");
      }
      state.releaseOldNavigationTail();
    });

    const cachedHomeLink = await revealAccordionLink(page, ROOT);
    await cachedHomeLink.click();
    await expect(page.locator("#client-cache-home")).toBeVisible();

    await advanceTime(page, 5 * 60 * 1_000);

    requests.length = 0;
    const renewedTargetLink = await revealAccordionLink(page, `${ROOT}/0`);
    await expect
      .poll(() => requestsFor(requests, `${ROOT}/0`).some((request) => !request.partial))
      .toBe(true);
    requests.length = 0;
    await renewedTargetLink.click();
    await expect(page.locator("#client-cache-id")).toHaveText("0");
    expect(await readRandom(page)).not.toBe(initial);
    expect(requestsFor(requests, `${ROOT}/0`)).toEqual([]);
  });

  test("initial hydration seeds the visited cache for later client navigation", async ({
    page,
  }) => {
    const requests = trackRscRequests(page);
    await page.goto(`${ROOT}/2`);
    await waitForAppRouterHydration(page);
    const initial = await readRandom(page);

    await navigateHome(page);
    requests.length = 0;
    expect(await navigateTo(page, "#client-cache-none", "2")).toBe(initial);
    expect(requestsFor(requests, `${ROOT}/2`)).toEqual([]);
  });

  test("back and forward restore the committed client cache payload", async ({ page }) => {
    const requests = trackRscRequests(page);
    await openHome(page);
    const initial = await navigateTo(page, "#client-cache-none", "2");

    await page.goBack();
    await expect(page.locator("#client-cache-home")).toBeVisible();
    requests.length = 0;
    await page.goForward();
    await expect(page.locator("#client-cache-id")).toHaveText("2");
    expect(await readRandom(page)).toBe(initial);
    expect(requestsFor(requests, `${ROOT}/2`)).toEqual([]);
  });

  test("committed no-prefetch navigations publish cache snapshots after immediate back", async ({
    page,
  }) => {
    // Ported from Next.js:
    // test/e2e/app-dir/segment-cache/cached-navigations/cached-navigations.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/segment-cache/cached-navigations/cached-navigations.test.ts
    await page.addInitScript((targetPath) => {
      const testWindow = window as ClientCacheTestWindow;
      const originalFetch = window.fetch.bind(window);
      const state: DelayedNavigationCachePublicationState = {
        releaseOldNavigationTail: null,
      };
      testWindow.__VINEXT_DELAYED_NAVIGATION_CACHE_PUBLICATION__ = state;

      window.fetch = async (input, init) => {
        const rawUrl =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const url = new URL(rawUrl, window.location.href);
        const headers = new Headers(input instanceof Request ? input.headers : undefined);
        if (init?.headers) {
          new Headers(init.headers).forEach((value, key) => {
            headers.set(key, value);
          });
        }

        const response = await originalFetch(input, init);
        if (
          state.releaseOldNavigationTail !== null ||
          url.pathname !== targetPath ||
          !url.searchParams.has("_rsc") ||
          headers.get("rsc") !== "1" ||
          response.body === null
        ) {
          return response;
        }

        const targetBody = response.body;
        const originalTee = targetBody.tee.bind(targetBody);
        targetBody.tee = function () {
          const [reactBranch, cacheBranch] = originalTee();
          const cacheReader = cacheBranch.getReader();
          const delayedCacheBranch = new ReadableStream<Uint8Array<ArrayBuffer>>({
            async start(controller) {
              while (true) {
                const result = await cacheReader.read();
                if (result.done) break;
                controller.enqueue(result.value);
              }
              await new Promise<void>((resolve) => {
                state.releaseOldNavigationTail = resolve;
              });
              controller.close();
            },
            cancel(reason) {
              return cacheReader.cancel(reason);
            },
          });
          return [reactBranch, delayedCacheBranch];
        };
        return response;
      };
    }, `${ROOT}/2`);

    const requests = trackRscRequests(page);
    await openHome(page);
    const initial = await navigateTo(page, "#client-cache-none", "2");
    await expect(page.locator("#client-cache-breadcrumbs")).toHaveText('Catchall {"id":"2"}');
    await navigateHome(page);

    await page.evaluate(() => {
      const state = (window as ClientCacheTestWindow)
        .__VINEXT_DELAYED_NAVIGATION_CACHE_PUBLICATION__;
      if (
        state?.releaseOldNavigationTail === null ||
        state?.releaseOldNavigationTail === undefined
      ) {
        throw new Error("Old navigation tail was not delayed");
      }
      state.releaseOldNavigationTail();
    });

    await page.evaluate(() => {
      const testWindow = window as ClientCacheTestWindow;
      let teeCount = 0;
      const originalTee = Reflect.get(
        ReadableStream.prototype,
        "tee",
      ) as typeof ReadableStream.prototype.tee;
      ReadableStream.prototype.tee = function (this: ReadableStream<unknown>) {
        teeCount += 1;
        return originalTee.call(this);
      } as typeof ReadableStream.prototype.tee;
      testWindow.__VINEXT_CLIENT_CACHE_TEE_COUNT__ = () => teeCount;
    });

    requests.length = 0;
    expect(await navigateTo(page, "#client-cache-none", "2")).toBe(initial);
    await expect(page.locator("#client-cache-breadcrumbs")).toHaveText('Catchall {"id":"2"}');
    expect(requestsFor(requests, `${ROOT}/2`)).toEqual([]);
    expect(
      await page.evaluate(() => {
        const readTeeCount = (window as ClientCacheTestWindow).__VINEXT_CLIENT_CACHE_TEE_COUNT__;
        if (readTeeCount === undefined) throw new Error("ReadableStream.tee counter missing");
        return readTeeCount();
      }),
    ).toBe(0);
  });

  test("router refresh invalidates committed client cache payloads", async ({ page }) => {
    const requests = trackRscRequests(page);
    await openHome(page);
    const initial = await navigateTo(page, "#client-cache-none", "2");
    await navigateHome(page);

    await page.click("#client-cache-invalidate");
    await expect
      .poll(() => requestsFor(requests, ROOT).some((request) => !request.partial))
      .toBe(true);

    requests.length = 0;
    const refreshed = await navigateTo(page, "#client-cache-none", "2");
    expect(refreshed).not.toBe(initial);
    expect(requestsFor(requests, `${ROOT}/2`).some((request) => !request.partial)).toBe(true);
  });

  test("fresh dynamic pages reset client state inside a synthetic children slot", async ({
    page,
  }) => {
    await page.goto("/nextjs-compat/client-cache-children-slot/one");
    await waitForAppRouterHydration(page);

    await page.locator("#children-slot-increment").click();
    await expect(page.locator("#children-slot-count")).toHaveText("1");
    await page.locator("#children-slot-next").click();

    await expect(page.locator("#children-slot-id")).toHaveText("two");
    await expect(page.locator("#children-slot-count")).toHaveText("0");
  });

  test("a navigation tail cannot republish after refresh invalidates its cache generation", async ({
    page,
  }) => {
    await page.addInitScript((targetPath) => {
      const testWindow = window as ClientCacheTestWindow;
      const originalFetch = window.fetch.bind(window);
      const state: DelayedNavigationCachePublicationState = {
        releaseOldNavigationTail: null,
      };
      testWindow.__VINEXT_DELAYED_NAVIGATION_CACHE_PUBLICATION__ = state;

      window.fetch = async (input, init) => {
        const rawUrl =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const url = new URL(rawUrl, window.location.href);
        const headers = new Headers(input instanceof Request ? input.headers : undefined);
        if (init?.headers) {
          new Headers(init.headers).forEach((value, key) => {
            headers.set(key, value);
          });
        }

        const response = await originalFetch(input, init);
        if (
          state.releaseOldNavigationTail !== null ||
          url.pathname !== targetPath ||
          !url.searchParams.has("_rsc") ||
          headers.get("rsc") !== "1" ||
          response.body === null
        ) {
          return response;
        }

        const targetBody = response.body;
        const originalTee = targetBody.tee.bind(targetBody);
        targetBody.tee = function () {
          const [reactBranch, cacheBranch] = originalTee();
          const cacheReader = cacheBranch.getReader();
          const delayedCacheBranch = new ReadableStream<Uint8Array<ArrayBuffer>>({
            async start(controller) {
              while (true) {
                const result = await cacheReader.read();
                if (result.done) break;
                controller.enqueue(result.value);
              }
              await new Promise<void>((resolve) => {
                state.releaseOldNavigationTail = resolve;
              });
              controller.close();
            },
            cancel(reason) {
              return cacheReader.cancel(reason);
            },
          });
          return [reactBranch, delayedCacheBranch];
        };
        return response;
      };
    }, `${ROOT}/2`);

    const requests = trackRscRequests(page);
    await openHome(page);
    const initial = await navigateTo(page, "#client-cache-none", "2");

    await page.evaluate(() => {
      const router = (window as ClientCacheTestWindow).next?.router;
      if (router === undefined) throw new Error("Missing app router instance");
      router.refresh();
    });
    await expect
      .poll(() => requestsFor(requests, `${ROOT}/2`).filter((request) => !request.partial).length)
      .toBeGreaterThanOrEqual(2);
    await expect.poll(() => readRandom(page)).not.toBe(initial);
    const refreshed = await readRandom(page);

    await page.evaluate(() => {
      const state = (window as ClientCacheTestWindow)
        .__VINEXT_DELAYED_NAVIGATION_CACHE_PUBLICATION__;
      if (
        state?.releaseOldNavigationTail === null ||
        state?.releaseOldNavigationTail === undefined
      ) {
        throw new Error("Old navigation tail was not delayed");
      }
      state.releaseOldNavigationTail();
    });
    await navigateHome(page);
    requests.length = 0;

    expect(await navigateTo(page, "#client-cache-none", "2")).toBe(refreshed);
    expect(requestsFor(requests, `${ROOT}/2`)).toEqual([]);
  });
});
