import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import {
  isAppRouterRscRequestForPath,
  waitForAppRouterHydration,
  waitForResponseEnd,
} from "../../helpers";

const BASE = "http://localhost:4174";
const ROUTE_BASE = `${BASE}/nextjs-compat/router-autoscroll`;

type RouterAutoscrollControls = {
  push: (href: string) => void;
  pushThenRefresh: (href: string) => void;
  pushNoScroll: (href: string) => void;
  refresh: () => void;
  replace: (href: string) => void;
};

type HydrationCallbackState = {
  hasRouterAutoscrollControls: boolean;
};

declare global {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- Window augmentation requires interface merging.
  interface Window {
    __vinextReleaseHeldBody?: () => void;
    __vinextRouterAutoscroll?: RouterAutoscrollControls;
    __vinextRouterAutoscrollHydrationCallbackState?: HydrationCallbackState;
  }
}

async function waitForControls(page: Page) {
  await waitForAppRouterHydration(page);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const controls = window.__vinextRouterAutoscroll;
        return {
          push: typeof controls?.push,
          pushThenRefresh: typeof controls?.pushThenRefresh,
          pushNoScroll: typeof controls?.pushNoScroll,
          refresh: typeof controls?.refresh,
        };
      }),
    )
    .toEqual({
      push: "function",
      pushThenRefresh: "function",
      pushNoScroll: "function",
      refresh: "function",
    });
}

async function push(page: Page, href: string, options: { scroll?: boolean } = {}) {
  await page.evaluate(
    ({ href: targetHref, scroll }) => {
      const controls = window.__vinextRouterAutoscroll;
      if (!controls) {
        throw new Error("router autoscroll controls are not installed");
      }
      if (scroll === false) {
        controls.pushNoScroll(targetHref);
      } else {
        controls.push(targetHref);
      }
    },
    { href, scroll: options.scroll },
  );
}

async function scrollTo(page: Page, position: { x: number; y: number }) {
  await page.evaluate(({ x, y }) => {
    window.scrollTo(x, y);
  }, position);
  await expectScroll(page, position);
}

async function expectScroll(page: Page, position: { x: number; y: number }) {
  await expect
    .poll(() =>
      page.evaluate(() => ({
        x: document.documentElement.scrollLeft,
        y: document.documentElement.scrollTop,
      })),
    )
    .toEqual(position);
}

// Avoid mutating the root style attribute, which React owns during client
// navigations: add the rule through an adopted stylesheet, as Next.js does.
async function setScrollPaddingTop(page: Page, scrollPaddingTop: string) {
  await page.evaluate((rule) => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(rule);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }, `html { scroll-padding-top: ${scrollPaddingTop}; }`);
}

async function readElementDocumentTop(page: Page, selector: string) {
  return page
    .locator(selector)
    .evaluate((element) => Math.round(element.getBoundingClientRect().top + window.scrollY));
}

async function expectActiveElementId(page: Page, id: string) {
  await expect.poll(() => page.evaluate(() => document.activeElement?.id ?? null)).toBe(id);
}

// Next.js' App Router scroll handler leaves focus untouched after a navigation,
// so a programmatic router.push() keeps focus on the document body.
async function expectFocusOnBody(page: Page) {
  await expect.poll(() => page.evaluate(() => document.activeElement === document.body)).toBe(true);
}

async function expectActiveElementHref(page: Page, href: string) {
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute("href") ?? null))
    .toBe(href);
}

test.describe("Next.js compat: App Router autoscroll", () => {
  test("fires the Next-compatible hydration callback after route client effects commit", async ({
    page,
  }) => {
    // Ported from Next.js's app-index hydration test hook used by:
    // test/e2e/app-dir/router-autoscroll/router-autoscroll.test.ts
    // https://github.com/vercel/next.js/blob/v16.2.6/packages/next/src/client/app-index.tsx
    await page.addInitScript(() => {
      window.__vinextRouterAutoscrollHydrationCallbackState = undefined;
      window.__NEXT_HYDRATED_CB = () => {
        window.__vinextRouterAutoscrollHydrationCallbackState = {
          hasRouterAutoscrollControls: typeof window.__vinextRouterAutoscroll?.push === "function",
        };
      };
    });

    await page.goto(`${ROUTE_BASE}/0/0/100/10000/page1`);
    await waitForAppRouterHydration(page);

    await expect
      .poll(() => page.evaluate(() => window.__vinextRouterAutoscrollHydrationCallbackState))
      .toEqual({ hasRouterAutoscrollControls: true });
  });

  // Ported from Next.js:
  // test/e2e/app-dir/router-autoscroll/router-autoscroll.test.ts
  test("scrolls to top of document when navigating between pages without layout offset", async ({
    page,
  }) => {
    await page.goto(`${ROUTE_BASE}/0/0/100/10000/page1`);
    await waitForControls(page);

    await scrollTo(page, { x: 0, y: 1000 });
    await push(page, "/nextjs-compat/router-autoscroll/0/0/100/10000/page2");
    await expect(page.locator("#page")).toHaveText("page2");
    await expectScroll(page, { x: 0, y: 0 });
  });

  // Ported from Next.js:
  // test/e2e/app-dir/router-autoscroll/router-autoscroll.test.ts
  test("scrolls to top of the navigated page when document top would hide it", async ({ page }) => {
    await page.goto(`${ROUTE_BASE}/0/1000/100/1000/page1`);
    await waitForControls(page);
    // The shared app-basic fixture renders template content above this route.
    // Upstream's standalone fixture expects y=1000; the equivalent observable
    // contract here is the actual document top of the page segment.
    const pageDocumentTop = await readElementDocumentTop(page, "#page");

    await scrollTo(page, { x: 0, y: 1500 });
    await push(page, "/nextjs-compat/router-autoscroll/0/1000/100/1000/page2");
    await expect(page.locator("#page")).toHaveText("page2");
    await expectScroll(page, { x: 0, y: pageDocumentTop });
  });

  test("scrolls down to the navigated page when it is below the viewport", async ({ page }) => {
    await page.goto(`${ROUTE_BASE}/0/1000/100/1000/page1`);
    await waitForControls(page);
    await expectScroll(page, { x: 0, y: 0 });
    const pageDocumentTop = await readElementDocumentTop(page, "#page");

    await push(page, "/nextjs-compat/router-autoscroll/0/1000/100/1000/page2");
    await expect(page.locator("#page")).toHaveText("page2");
    await expectScroll(page, { x: 0, y: pageDocumentTop });
  });

  test("does not scroll when the navigated page top is already in the viewport", async ({
    page,
  }) => {
    await page.goto(`${ROUTE_BASE}/10/1000/100/1000/page1`);
    await waitForControls(page);

    await scrollTo(page, { x: 0, y: 800 });
    await push(page, "/nextjs-compat/router-autoscroll/10/1000/100/1000/page2");
    await expect(page.locator("#page")).toHaveText("page2");
    await expectScroll(page, { x: 0, y: 800 });
  });

  // Ported from Next.js:
  // test/e2e/app-dir/router-autoscroll/router-autoscroll.test.ts
  test("does not scroll to the top of the document if the page is in the viewport", async ({
    page,
  }) => {
    await page.goto(`${ROUTE_BASE}/10/100/100/1000/page1`);
    await waitForControls(page);

    await scrollTo(page, { x: 0, y: 50 });
    await push(page, "/nextjs-compat/router-autoscroll/10/100/100/1000/page2");
    await expect(page.locator("#page")).toHaveText("page2");
    await expectScroll(page, { x: 0, y: 50 });
  });

  // Ported from Next.js (vercel/next.js#96308):
  // test/e2e/app-dir/router-autoscroll/router-autoscroll.test.ts
  for (const scrollPaddingTop of ["100px", "50%"]) {
    test(`scrolls when the page top is obscured by scroll padding (${scrollPaddingTop})`, async ({
      page,
    }) => {
      await page.goto(`${ROUTE_BASE}/10/100/100/1000/page1`);
      await waitForControls(page);

      await setScrollPaddingTop(page, scrollPaddingTop);
      await scrollTo(page, { x: 0, y: 50 });
      await push(page, "/nextjs-compat/router-autoscroll/10/100/100/1000/page2");
      await expect(page.locator("#page")).toHaveText("page2");
      await expectScroll(page, { x: 0, y: 0 });
    });
  }

  // Ported from Next.js (vercel/next.js#96308):
  // test/e2e/app-dir/router-autoscroll/router-autoscroll.test.ts
  test("maintains scroll when the page top is below the scroll padding boundary", async ({
    page,
  }) => {
    await page.goto(`${ROUTE_BASE}/10/1000/100/1000/page1`);
    await waitForControls(page);

    await setScrollPaddingTop(page, "100px");
    await scrollTo(page, { x: 0, y: 800 });
    await push(page, "/nextjs-compat/router-autoscroll/10/1000/100/1000/page2");
    await expect(page.locator("#page")).toHaveText("page2");
    await expectScroll(page, { x: 0, y: 800 });
  });

  // Ported from Next.js:
  // test/e2e/app-dir/router-autoscroll/router-autoscroll.test.ts
  test("scrolls to the top of the document if possible while focusing the page", async ({
    page,
  }) => {
    await page.goto(`${ROUTE_BASE}/10/100/100/1000/page1`);
    await waitForControls(page);

    await scrollTo(page, { x: 0, y: 200 });
    await push(page, "/nextjs-compat/router-autoscroll/10/100/100/1000/page2");
    await expect(page.locator("#page")).toHaveText("page2");
    await expectScroll(page, { x: 0, y: 0 });
  });

  test("preserves horizontal scroll while vertically autoscrolling", async ({ page }) => {
    await page.goto(`${ROUTE_BASE}/0/0/10000/10000/page1`);
    await waitForControls(page);

    await scrollTo(page, { x: 1000, y: 1000 });
    await push(page, "/nextjs-compat/router-autoscroll/0/0/10000/10000/page2");
    await expect(page.locator("#page")).toHaveText("page2");
    await expectScroll(page, { x: 1000, y: 0 });
  });

  // Ported from Next.js:
  // test/e2e/app-dir/router-autoscroll/router-autoscroll.test.ts
  test("router.refresh() keeps the current scroll position when called alone", async ({ page }) => {
    await page.goto(`${ROUTE_BASE}/10/10000/100/1000/page1`);
    await waitForControls(page);

    await scrollTo(page, { x: 0, y: 12000 });
    await page.evaluate(() => {
      const controls = window.__vinextRouterAutoscroll;
      if (!controls) {
        throw new Error("router autoscroll controls are not installed");
      }
      controls.refresh();
    });
    await expectScroll(page, { x: 0, y: 12000 });
  });

  // Ported from Next.js:
  // test/e2e/app-dir/router-autoscroll/router-autoscroll.test.ts
  test("router.refresh() does not stop router.push() from scrolling", async ({ page }) => {
    await page.goto(`${ROUTE_BASE}/10/10000/100/1000/page1`);
    await waitForControls(page);
    const pageDocumentTop = await readElementDocumentTop(page, "#page");

    await scrollTo(page, { x: 0, y: 12000 });
    await page.evaluate(() => {
      const controls = window.__vinextRouterAutoscroll;
      if (!controls) {
        throw new Error("router autoscroll controls are not installed");
      }
      controls.pushThenRefresh("/nextjs-compat/router-autoscroll/10/10000/100/1000/page2");
    });
    await expect(page.locator("#page")).toHaveText("page2");
    await expectScroll(page, { x: 0, y: pageDocumentTop });
  });

  // Ported from Next.js:
  // test/e2e/app-dir/router-autoscroll/router-autoscroll.test.ts
  test("server action refresh keeps the current scroll position", async ({ page }) => {
    await page.goto(`${ROUTE_BASE}/server-action-refresh`);
    await waitForControls(page);
    const initialTimestamp = await page.locator("#server-timestamp").textContent();

    await scrollTo(page, { x: 0, y: 1000 });
    await page.locator("#refresh-button").click();

    await expect
      .poll(() => page.locator("#server-timestamp").textContent())
      .not.toBe(initialTimestamp);
    await expectScroll(page, { x: 0, y: 1000 });
  });

  // Ported from Next.js:
  // test/e2e/app-dir/router-autoscroll/router-autoscroll.test.ts
  for (const [kind, label] of [
    ["display-none", "display: none"],
    ["fixed", "position: fixed"],
    ["sticky", "position: sticky"],
  ] as const) {
    test(`scrolls to the top of the layout when the first child is ${label}`, async ({ page }) => {
      await page.goto(`${ROUTE_BASE}`);
      await waitForControls(page);

      await scrollTo(page, { x: 1000, y: 500 });
      await push(page, `/nextjs-compat/router-autoscroll/skipped-target/${kind}`);
      await expect(page.locator('[data-testid="selected-scroll-target"]')).toHaveText(
        `Selected target: ${kind}`,
      );
      await expectScroll(page, { x: 1000, y: 0 });
      await expectFocusOnBody(page);
    });
  }

  // Ported from Next.js:
  // test/e2e/app-dir/router-autoscroll/router-autoscroll.test.ts
  test("applies scroll when loading commits and keeps it stable for final content", async ({
    page,
  }) => {
    await page.goto(`${ROUTE_BASE}`);
    await waitForControls(page);

    await scrollTo(page, { x: 1000, y: 500 });
    await page.evaluate(() => {
      const controls = window.__vinextRouterAutoscroll;
      if (!controls) {
        throw new Error("router autoscroll controls are not installed");
      }
      controls.push("/nextjs-compat/router-autoscroll/loading-scroll");
    });
    await expectScroll(page, { x: 1000, y: 500 });

    await expect(page.locator("#loading-component")).toBeVisible();
    await expectScroll(page, { x: 1000, y: 0 });

    await expect(page.locator("#content-that-is-visible")).toBeVisible();
    await expectScroll(page, { x: 1000, y: 0 });
  });

  test.describe("loading boundary above the new segment", () => {
    const LOADING_ABOVE_SEGMENT = `${ROUTE_BASE}/loading-above-segment`;

    async function clickFromScrolledLink(page: Page, id: string) {
      await page.goto(LOADING_ABOVE_SEGMENT);
      await waitForControls(page);
      await page.locator(`#${id}`).scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      await page.locator(`#${id}`).click();
    }

    async function expectFallbackScrolledToTop(page: Page, pendingId: string) {
      await expect(page.locator("#loading-above-segment-fallback")).toBeVisible();
      // The page is still loading, so this scroll came from the fallback.
      await expect(page.locator(`#${pendingId}`)).toHaveCount(0);
      await expectScroll(page, { x: 0, y: 0 });
    }

    // Ported from Next.js:
    // test/e2e/app-dir/router-autoscroll/router-autoscroll.test.ts
    test("scrolls to the loading fallback, then keeps a user scroll for the final content", async ({
      page,
    }) => {
      await clickFromScrolledLink(page, "to-slow");
      await expectFallbackScrolledToTop(page, "slow-page");

      await scrollTo(page, { x: 0, y: 500 });
      await expect(page.locator("#slow-page")).toBeVisible({ timeout: 10_000 });
      await expectScroll(page, { x: 0, y: 500 });
    });

    // Ported from Next.js:
    // test/e2e/app-dir/router-autoscroll/router-autoscroll.test.ts
    test("scrolls to the loading fallback, then to the hash target once it mounts", async ({
      page,
    }) => {
      await clickFromScrolledLink(page, "to-slow-hash");
      await expectFallbackScrolledToTop(page, "hash-target");

      await expect(page.locator("#hash-target")).toBeVisible({ timeout: 10_000 });
      await expect
        .poll(() =>
          page.evaluate(() =>
            Math.round(document.getElementById("hash-target")!.getBoundingClientRect().top),
          ),
        )
        .toBe(0);
    });

    // Next.js wraps the loading boundary of every segment in a scroll handler,
    // so the hash stays pending when a layout or template sits between the
    // loading segment and the page and the fallback replaces both.
    for (const between of ["layout", "template"]) {
      test(`scrolls to the hash target once it mounts below a ${between} under the loading segment`, async ({
        page,
      }) => {
        await clickFromScrolledLink(page, `to-${between}-between-slow-hash`);
        await expectFallbackScrolledToTop(page, "hash-target");

        await expect(page.locator(`#${between}-between-slow-page`)).toBeAttached({
          timeout: 10_000,
        });
        await expect(page.locator("#hash-target")).toBeVisible();
        await expect
          .poll(() =>
            page.evaluate(() =>
              Math.round(document.getElementById("hash-target")!.getBoundingClientRect().top),
            ),
          )
          .toBe(0);
      });
    }

    // Ported from Next.js:
    // test/e2e/app-dir/router-autoscroll/router-autoscroll.test.ts
    test("does not leak a pending hash into a later navigation without a hash", async ({
      page,
    }) => {
      await clickFromScrolledLink(page, "to-slow-hash");
      await expectFallbackScrolledToTop(page, "hash-target");

      await page.locator("#cancel-to-loading-above-segment").scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      await page.locator("#cancel-to-loading-above-segment").click();
      await expect(page.locator("#to-slow")).toBeAttached();
      await expectScroll(page, { x: 0, y: 0 });
    });

    // Ported from Next.js:
    // test/e2e/app-dir/router-autoscroll/router-autoscroll.test.ts
    test("does not scroll when leaving with scroll false during a pending hash", async ({
      page,
    }) => {
      await clickFromScrolledLink(page, "to-slow-hash");
      await expectFallbackScrolledToTop(page, "hash-target");

      await page.locator("#cancel-no-scroll").scrollIntoViewIfNeeded();
      const scrollYBeforeClick = await page.evaluate(() => window.scrollY);
      expect(scrollYBeforeClick).toBeGreaterThan(0);
      await page.locator("#cancel-no-scroll").click();
      await expect(page.locator("#to-slow")).toBeAttached();
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(scrollYBeforeClick - 100);
    });
  });

  // Next.js leaves the hash pending when the loading fallback has no client
  // rects, so the page scrolls to the target once it mounts.
  test("scrolls to the hash target once it mounts behind an empty loading fallback", async ({
    page,
  }) => {
    // Compile the slow route first: in dev, a cold compile can hold the
    // navigation until the page is ready, so no fallback would commit.
    await page.request.get(`${ROUTE_BASE}/empty-loading/slow`);
    await page.goto(`${ROUTE_BASE}/empty-loading`);
    await waitForControls(page);
    await page.locator("#to-empty-loading-slow-hash").scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await page.locator("#to-empty-loading-slow-hash").click();

    // The empty fallback commits first: the old page is gone, the new one isn't there.
    await expect(page.locator("#to-empty-loading-slow-hash")).toHaveCount(0);
    await expect(page.locator("#empty-loading-slow-page")).toHaveCount(0);
    await expect(page.locator("#empty-loading-slow-page")).toBeAttached({ timeout: 10_000 });
    await expect(page.locator("#hash-target")).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() =>
          Math.round(document.getElementById("hash-target")!.getBoundingClientRect().top),
        ),
      )
      .toBe(0);
  });

  // Next.js puts a navigation's scroll on the segments it creates, and a
  // history traversal creates none, so a navigation the user leaves with
  // back/forward never scrolls the page they return to:
  // packages/next/src/client/components/render-tree.ts (accumulateScrollRef)
  // Next.js has no test for this in test/e2e/app-dir.
  test.describe("back/forward while a navigation is still loading", () => {
    async function openSourcePage(page: Page, direction: "back" | "forward") {
      await page.goto(ROUTE_BASE);
      await waitForControls(page);
      await scrollTo(page, { x: 0, y: 1500 });
      await push(page, "/nextjs-compat/router-autoscroll/empty-loading");
      await expect(page.locator("#to-empty-loading-slow-hash")).toBeAttached();
      await expectScroll(page, { x: 0, y: 0 });
      await scrollTo(page, { x: 0, y: 600 });
      if (direction === "forward") {
        await page.goBack();
        await expect(page.locator("#to-focus-target")).toBeAttached();
        await expectScroll(page, { x: 0, y: 1500 });
      }
    }

    async function goForwardToSourcePage(page: Page) {
      await page.goForward();
      await expect(page).toHaveURL(`${ROUTE_BASE}/empty-loading`);
      await expect(page.locator("#to-empty-loading-slow-hash")).toBeAttached();
      await scrollTo(page, { x: 0, y: 600 });
    }

    for (const direction of ["back", "forward"] as const) {
      test(`keeps the scroll position after going ${direction} before the navigation commits`, async ({
        page,
      }) => {
        // Hold the response's body once its headers have arrived: from then on
        // the router no longer aborts the request.
        await page.addInitScript((pathname) => {
          const originalFetch = window.fetch;
          window.fetch = async (input, init) => {
            const response = await originalFetch(input, init);
            const url = new URL(response.url);
            if (url.pathname !== pathname || !url.searchParams.has("_rsc") || !response.body) {
              return response;
            }
            const released = new Promise<void>((resolve) => {
              window.__vinextReleaseHeldBody = resolve;
            });
            const body = response.body.pipeThrough(new TransformStream({ start: () => released }));
            return Object.defineProperty(new Response(body, response), "url", {
              value: response.url,
            });
          };
        }, "/nextjs-compat/router-autoscroll/non-focusable-target");
        await openSourcePage(page, direction);

        await page.locator("#to-non-focusable").click();
        await page.waitForFunction(() => window.__vinextReleaseHeldBody !== undefined);
        if (direction === "forward") {
          await goForwardToSourcePage(page);
        } else {
          await page.goBack();
          await expect(page).toHaveURL(ROUTE_BASE);
          await expect(page.locator("#to-focus-target")).toBeAttached();
        }
        const position = { x: 0, y: direction === "forward" ? 600 : 1500 };
        await expectScroll(page, position);

        // Restoring the scroll position can take another frame. Let it finish,
        // or it could undo the scroll this test looks for.
        await page.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))),
            ),
        );
        await page.evaluate(() => window.__vinextReleaseHeldBody!());
        // Give a scroll time to happen before checking it did not.
        await page.waitForTimeout(500);
        await expectScroll(page, position);
      });

      test(`keeps the scroll position after going ${direction} once the navigation commits`, async ({
        page,
      }) => {
        // The loading fallback is empty, so its commit has nothing to scroll
        // and the navigation's scroll is still pending.
        const slowPath = "/nextjs-compat/router-autoscroll/empty-loading/slow";
        // Compile the slow route first: in dev, a cold compile can hold the
        // navigation until the page is ready, so no fallback would commit.
        await page.request.get(`${BASE}${slowPath}`);
        await openSourcePage(page, direction);

        const slowResponse = page.waitForResponse((response) =>
          isAppRouterRscRequestForPath(response.request(), slowPath),
        );
        if (direction === "forward") {
          // Unlike a push, a replace keeps the forward entry.
          await page.evaluate((href) => window.__vinextRouterAutoscroll!.replace(href), slowPath);
        } else {
          await push(page, slowPath);
        }
        await expect(page).toHaveURL(`${BASE}${slowPath}`);
        await expect(page.locator("#empty-loading-slow-page")).toHaveCount(0);
        if (direction === "forward") {
          await goForwardToSourcePage(page);
        } else {
          await page.goBack();
          await expect(page).toHaveURL(`${ROUTE_BASE}/empty-loading`);
          await expect(page.locator("#to-empty-loading-slow-hash")).toBeAttached();
        }
        await expectScroll(page, { x: 0, y: 600 });

        await waitForResponseEnd(page, await slowResponse);
        // Give a scroll time to happen before checking it did not.
        await page.waitForTimeout(500);
        await expectScroll(page, { x: 0, y: 600 });
      });
    }
  });

  test("does not scroll when scroll is false", async ({ page }) => {
    await page.goto(`${ROUTE_BASE}/0/0/100/10000/page1`);
    await waitForControls(page);

    await scrollTo(page, { x: 0, y: 1000 });
    await push(page, "/nextjs-compat/router-autoscroll/0/0/100/10000/page2", {
      scroll: false,
    });
    await expect(page.locator("#page")).toHaveText("page2");
    await expectScroll(page, { x: 0, y: 1000 });
  });

  // Ported from Next.js:
  // test/e2e/app-dir/router-autoscroll/router-autoscroll.test.ts
  test("scrolls on same-page search param changes while preserving scroll false", async ({
    page,
  }) => {
    await page.goto(`${ROUTE_BASE}/loading-scroll?skipSleep=1`);
    await waitForControls(page);
    await expect(page.locator("#content-that-is-visible")).toBeVisible();

    await page.locator("#pages").scrollIntoViewIfNeeded();
    const samePageScrollY = await page.evaluate(() => Math.round(window.scrollY));
    expect(samePageScrollY).toBeGreaterThan(0);

    await page.locator('a[href="?page=2&skipSleep=1"]').click();
    await expect(page.locator("#current-page")).toHaveText("2");
    await expectScroll(page, { x: 0, y: 0 });

    // Keep this away from the document's maximum scroll position. The loading
    // shell can briefly make the document shorter during the navigation, and
    // browsers permanently clamp a scroll position that exceeds that
    // intermediate maximum even after the final content restores the height.
    const noScrollY = 1_000;
    await scrollTo(page, { x: 0, y: noScrollY });

    await push(page, "/nextjs-compat/router-autoscroll/loading-scroll?page=3&skipSleep=1", {
      scroll: false,
    });
    await expect(page.locator("#current-page")).toHaveText("3");
    await expectScroll(page, { x: 0, y: noScrollY });
  });

  // Ported from Next.js:
  // test/e2e/app-dir/navigation-focus/navigation-focus.test.ts
  test("keeps focus on the source link for an interactive segment", async ({ page }) => {
    await page.goto(`${ROUTE_BASE}`);
    await waitForControls(page);

    await page.locator("#to-interactive-segment").click();
    await expect(page.locator('[data-testid="segment-container"]')).toBeVisible();
    await expectActiveElementHref(page, "/nextjs-compat/router-autoscroll/focus-target");
  });

  // Ported from Next.js:
  // test/e2e/app-dir/navigation-focus/navigation-focus.test.ts
  test("keeps focus on the source link for a scrollable segment", async ({ page }) => {
    await page.goto(`${ROUTE_BASE}`);
    await waitForControls(page);

    await page.locator("#to-scrollable-segment").click();
    await expect(page.locator('[data-testid="segment-container"]')).toBeVisible();
    await expectActiveElementHref(page, "/nextjs-compat/router-autoscroll/scrollable-segment");
  });

  // Ported from Next.js:
  // test/e2e/app-dir/navigation-focus/navigation-focus.test.ts
  test("keeps focus on the source link for a segment with a focusable descendant", async ({
    page,
  }) => {
    await page.goto(`${ROUTE_BASE}`);
    await waitForControls(page);

    await page.locator("#to-focusable-descendant").click();
    await expect(page.locator('[data-testid="focusable-descendant"]')).toBeVisible();
    await expectActiveElementHref(
      page,
      "/nextjs-compat/router-autoscroll/segment-with-focusable-descendant",
    );
  });

  // Ported from Next.js:
  // test/e2e/app-dir/navigation-focus/navigation-focus.test.ts
  test("keeps focus on the source link for fragment navigation to a new segment", async ({
    page,
  }) => {
    await page.goto(`${ROUTE_BASE}`);
    await waitForControls(page);

    await page.locator("#to-uri-fragment").click();
    await expect(page).toHaveURL(`${ROUTE_BASE}/uri-fragments#section-2`);
    await expectActiveElementHref(page, "/nextjs-compat/router-autoscroll/uri-fragments#section-2");
  });

  // Ported from Next.js:
  // test/e2e/app-dir/navigation-focus/navigation-focus.test.ts
  test("keeps focus on the source link for same-page fragment navigation", async ({ page }) => {
    await page.goto(`${ROUTE_BASE}/uri-fragments`);
    await waitForControls(page);

    await page.locator("#to-section-1").click();
    await expect(page).toHaveURL(`${ROUTE_BASE}/uri-fragments#section-1`);
    await expectActiveElementHref(page, "#section-1");
  });

  // Next.js' InnerScrollHandler drops the scroll intent when the leaf segment
  // has no rendered hash target, rather than scrolling to the route content:
  // packages/next/src/client/components/layout-router.tsx
  test("drops the scroll intent for a missing cross-route fragment", async ({ page }) => {
    await page.goto(`${ROUTE_BASE}`);
    await waitForControls(page);
    // Keep the document tall enough after navigating, so the browser does not
    // clamp the scroll position itself.
    await page.evaluate(() => {
      document.body.style.minHeight = "20000px";
    });
    await scrollTo(page, { x: 0, y: 500 });

    await push(page, "/nextjs-compat/router-autoscroll/uri-fragments#missing");
    await expect(page).toHaveURL(`${ROUTE_BASE}/uri-fragments#missing`);
    await expect(page.locator("#section-1")).toBeVisible();
    await expectScroll(page, { x: 0, y: 500 });
  });

  // Next.js gives a hash-only navigation a fresh, forced scroll ref
  // (app-router-state.ts) and handles it in the same InnerScrollHandler, whose
  // leaf segment drops the intent when no rendered hash target exists:
  // packages/next/src/client/components/layout-router.tsx
  test("drops the scroll intent for a missing same-document fragment", async ({ page }) => {
    await page.goto(`${ROUTE_BASE}/uri-fragments`);
    await waitForControls(page);
    await page.evaluate(() => {
      document.body.style.minHeight = "2000px";
    });
    await scrollTo(page, { x: 0, y: 500 });

    await push(page, "/nextjs-compat/router-autoscroll/uri-fragments#missing");
    await expect(page).toHaveURL(`${ROUTE_BASE}/uri-fragments#missing`);
    // Give a scroll a frame to happen before checking it did not.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    await expectScroll(page, { x: 0, y: 500 });
  });

  // Next.js' InnerScrollHandler scrolls any rendered hash target into view,
  // HTML or not, and leaves focus untouched:
  // packages/next/src/client/components/layout-router.tsx
  test("scrolls a non-HTML hash target into view without moving focus", async ({ page }) => {
    await page.goto(`${ROUTE_BASE}`);
    await waitForControls(page);

    await push(page, "/nextjs-compat/router-autoscroll/uri-fragments#svg-target");
    await expect(page).toHaveURL(`${ROUTE_BASE}/uri-fragments#svg-target`);
    await expect
      .poll(() => page.locator("article").evaluate((article) => article.scrollTop))
      .toBeGreaterThan(0);
    await expect(page.locator("#svg-target")).toBeInViewport();
    await expectFocusOnBody(page);
  });

  // Ported from Next.js:
  // test/e2e/app-dir/router-autoscroll/router-autoscroll.test.ts
  test("scrolls to top when navigating to a page with new metadata", async ({ page }) => {
    await page.goto(`${ROUTE_BASE}`);
    await waitForControls(page);

    await page.evaluate(() => {
      window.scrollTo(0, document.documentElement.scrollHeight);
    });
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);

    await page.locator("#to-new-metadata").click();
    await expect(page.locator("#new-metadata-page")).toBeVisible();
    await expectScroll(page, { x: 0, y: 0 });
  });

  test("does not focus an interactive segment or reset horizontal scroll", async ({ page }) => {
    await page.goto(`${ROUTE_BASE}/0/0/10000/10000/page1`);
    await waitForControls(page);

    await scrollTo(page, { x: 1000, y: 1000 });
    await push(page, "/nextjs-compat/router-autoscroll/focus-target");
    await expect(page.locator('[data-testid="segment-container"]')).toHaveCount(1);
    await expectScroll(page, { x: 1000, y: 0 });
    await expectFocusOnBody(page);
  });

  // Ported from Next.js:
  // test/e2e/app-dir/navigation-focus/navigation-focus.test.ts
  test("does not steal focus for a non-focusable selected target", async ({ page }) => {
    await page.goto(`${ROUTE_BASE}`);
    await waitForControls(page);

    await scrollTo(page, { x: 0, y: 500 });
    await page.click("#to-non-focusable");
    await expect(page.locator('[data-testid="non-focusable-target"]')).toBeVisible();
    await expectScroll(page, { x: 0, y: 0 });
    await expectActiveElementId(page, "to-non-focusable");
  });

  test("only the latest rapid navigation consumes the scroll intent", async ({ page }) => {
    await page.goto(`${ROUTE_BASE}`);
    await waitForControls(page);

    await scrollTo(page, { x: 1000, y: 500 });
    await page.evaluate(() => {
      const controls = window.__vinextRouterAutoscroll;
      if (!controls) {
        throw new Error("router autoscroll controls are not installed");
      }
      controls.push("/nextjs-compat/router-autoscroll/race/a");
      controls.push("/nextjs-compat/router-autoscroll/race/b");
      controls.push("/nextjs-compat/router-autoscroll/race/c");
    });

    await expect(page.locator('[data-testid="race-target"]')).toHaveText("Race target c");
    await expectScroll(page, { x: 1000, y: 0 });
    await expectFocusOnBody(page);

    await expect.poll(() => page.url(), { timeout: 1500 }).toBe(`${ROUTE_BASE}/race/c`);
    await expect(page.locator('[data-testid="race-target"]')).toHaveText("Race target c");
    await expectScroll(page, { x: 1000, y: 0 });
    await expectFocusOnBody(page);
  });
});
