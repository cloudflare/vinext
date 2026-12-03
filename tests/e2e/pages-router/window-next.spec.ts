import { test, expect } from "@playwright/test";
import { waitForHydration } from "../helpers";

const BASE = "http://localhost:4173";

// Next.js exposes `window.next = { version, router, ... }` from its Pages
// Router client bootstrap (.nextjs-ref/packages/next/src/client/next.ts:13).
// The Next.js deploy test suite — and many third-party libraries — call
// `window.next.router.push(...)` and `window.next.router.events.on(...)`
// directly, so we must mirror the shape during hydration.
//
// Issue: https://github.com/cloudflare/vinext/issues/1329
test.describe("window.next.router (Pages Router)", () => {
  test("window.next is defined after hydration with the documented shape", async ({ page }) => {
    await page.goto(`${BASE}/`);
    await waitForHydration(page);

    const shape = await page.evaluate(() => {
      const w = window as unknown as {
        next?: {
          version?: unknown;
          router?: {
            push?: unknown;
            replace?: unknown;
            back?: unknown;
            reload?: unknown;
            prefetch?: unknown;
            beforePopState?: unknown;
            pathname?: unknown;
            asPath?: unknown;
            query?: unknown;
            events?: {
              on?: unknown;
              off?: unknown;
              emit?: unknown;
            };
          };
        };
      };
      const r = w.next?.router;
      return {
        hasNext: typeof w.next === "object" && w.next !== null,
        versionType: typeof w.next?.version,
        hasRouter: typeof r === "object" && r !== null,
        pushType: typeof r?.push,
        replaceType: typeof r?.replace,
        backType: typeof r?.back,
        reloadType: typeof r?.reload,
        prefetchType: typeof r?.prefetch,
        beforePopStateType: typeof r?.beforePopState,
        pathnameType: typeof r?.pathname,
        asPathType: typeof r?.asPath,
        queryType: typeof r?.query,
        eventsOnType: typeof r?.events?.on,
        eventsOffType: typeof r?.events?.off,
        eventsEmitType: typeof r?.events?.emit,
      };
    });

    expect(shape.hasNext).toBe(true);
    expect(shape.versionType).toBe("string");
    expect(shape.hasRouter).toBe(true);
    expect(shape.pushType).toBe("function");
    expect(shape.replaceType).toBe("function");
    expect(shape.backType).toBe("function");
    expect(shape.reloadType).toBe("function");
    expect(shape.prefetchType).toBe("function");
    expect(shape.beforePopStateType).toBe("function");
    expect(shape.pathnameType).toBe("string");
    expect(shape.asPathType).toBe("string");
    expect(shape.queryType).toBe("object");
    expect(shape.eventsOnType).toBe("function");
    expect(shape.eventsOffType).toBe("function");
    expect(shape.eventsEmitType).toBe("function");
  });

  // `%6E` is an unreserved `n`, so the push routes and commits the static
  // `/encoded-ssr/new` page rather than its `[slug]` sibling.
  test("window.next.router.push canonicalizes an unreserved escape", async ({ page }) => {
    await page.goto(`${BASE}/`);
    await waitForHydration(page);

    await page.evaluate(() => {
      const w = window as unknown as {
        next: { router: { push: (url: string) => Promise<boolean> } };
      };
      return w.next.router.push("/encoded-ssr/%6Eew?q=soft");
    });

    await expect(page.locator("body")).toContainText("static encoded-ssr new");
    await expect(page.locator("body")).not.toContainText("request-time encoded-ssr");
    expect(new URL(page.url()).pathname).toBe("/encoded-ssr/new");
    expect(
      await page.evaluate(
        () => (window as unknown as { next: { router: { asPath: string } } }).next.router.asPath,
      ),
    ).toBe("/encoded-ssr/new?q=soft");
  });

  test("window.next.router.push canonicalizes a same-origin URL object", async ({ page }) => {
    await page.goto(`${BASE}/`);
    await waitForHydration(page);

    await page.evaluate(() => {
      const w = window as unknown as {
        next: { router: { push: (url: object) => Promise<boolean> } };
      };
      return w.next.router.push({
        host: location.host,
        pathname: "/encoded-ssr/%6Eew",
        protocol: location.protocol,
      });
    });

    await expect(page.locator("body")).toContainText("static encoded-ssr new");
    expect(new URL(page.url()).pathname).toBe("/encoded-ssr/new");
    expect(
      await page.evaluate(
        () => (window as unknown as { next: { router: { asPath: string } } }).next.router.asPath,
      ),
    ).toBe("/encoded-ssr/new");
  });

  test("window.next.router.push canonicalizes a same-origin WHATWG URL", async ({ page }) => {
    await page.goto(`${BASE}/`);
    await waitForHydration(page);

    await page.evaluate(() => {
      const w = window as unknown as {
        next: { router: { push: (url: URL) => Promise<boolean> } };
      };
      return w.next.router.push(new URL("/encoded-ssr/%6Eew?q=url#top", location.origin));
    });

    await expect(page.locator("body")).toContainText("static encoded-ssr new");
    const committed = new URL(page.url());
    expect(committed.pathname).toBe("/encoded-ssr/new");
    expect(committed.search).toBe("?q=url");
    expect(committed.hash).toBe("#top");
  });

  test("window.next.router.push canonicalizes a WHATWG URL from another realm", async ({
    page,
  }) => {
    await page.goto(`${BASE}/`);
    await waitForHydration(page);

    await page.evaluate(() => {
      const w = window as unknown as {
        next: { router: { push: (url: URL) => Promise<boolean> } };
      };
      const frame = document.createElement("iframe");
      document.body.append(frame);
      const FrameURL = (frame.contentWindow as unknown as { URL: typeof URL }).URL;
      const url = new FrameURL("/encoded-ssr/%6Eew?q=frame#top", location.origin);
      frame.remove();
      return w.next.router.push(url);
    });

    await expect(page.locator("body")).toContainText("static encoded-ssr new");
    const committed = new URL(page.url());
    expect(committed.pathname).toBe("/encoded-ssr/new");
    expect(committed.search).toBe("?q=frame");
    expect(committed.hash).toBe("#top");
  });

  test("window.next.router.prefetch warms the canonical route", async ({ page }) => {
    await page.goto(`${BASE}/`);
    await waitForHydration(page);
    const requests: string[] = [];
    page.on("request", (request) => requests.push(decodeURIComponent(request.url())));

    const staticData = page.waitForRequest((request) =>
      request.url().endsWith("/encoded-ssr/new.json"),
    );
    await page.evaluate(() => {
      const w = window as unknown as {
        next: { router: { prefetch: (url: string) => Promise<void> } };
      };
      return w.next.router.prefetch("/encoded-ssr/%6Eew");
    });
    await staticData;
    // Let any later prefetch requests land before the negative check.
    await page.waitForLoadState("networkidle");
    expect(requests.filter((url) => url.includes("[slug]"))).toEqual([]);
  });

  // Mirrors the access pattern used throughout the Next.js deploy suite,
  // e.g. test/e2e/middleware-general/test/index.test.ts which calls
  // `browser.eval('next.router.push(...)')` to drive client navigations.
  test("window.next.router.push triggers a client-side navigation", async ({ page }) => {
    await page.goto(`${BASE}/`);
    await waitForHydration(page);

    // Mark the window so we can detect a full reload (which would clear it).
    await page.evaluate(() => {
      (window as unknown as { __NAV_MARKER__: true }).__NAV_MARKER__ = true;
    });

    await page.evaluate(() => {
      const w = window as unknown as {
        next: { router: { push: (url: string) => Promise<boolean> } };
      };
      return w.next.router.push("/about");
    });

    await expect(page.locator("h1")).toHaveText("About");
    expect(page.url()).toBe(`${BASE}/about`);

    const marker = await page.evaluate(
      () => (window as unknown as { __NAV_MARKER__?: true }).__NAV_MARKER__,
    );
    expect(marker).toBe(true);
  });
});
