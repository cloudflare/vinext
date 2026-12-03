import { test, expect, type Page, type Request } from "@playwright/test";
import {
  isAppRouterRscRequestForPath,
  isAppRouterServerActionRequestForPath,
  waitForAppRouterHydration,
  waitForResponseEnd,
} from "../helpers";

const BASE = "http://localhost:4174";
const FEED_DRAFT_VALUE = "source draft survives";

async function fillFeedSourceState(page: Page, value: string = FEED_DRAFT_VALUE): Promise<void> {
  await expect(page.getByTestId("feed-draft-input")).toBeVisible();
  await page.getByTestId("feed-draft-input").fill(value);
}

async function expectFeedSourceState(
  page: Page,
  options: { draft?: string; tab?: string } = {},
): Promise<void> {
  await expect(page.getByTestId("feed-draft-input")).toHaveValue(options.draft ?? FEED_DRAFT_VALUE);
  await expect(page.getByTestId("feed-tab-state")).toHaveText(`tab:${options.tab ?? "default"}`);
}

test.describe("Parallel Routes", () => {
  test("dashboard renders all parallel slot content", async ({ page }) => {
    await page.goto(`${BASE}/dashboard`);

    // Dashboard layout
    await expect(page.locator("#dashboard-layout")).toBeVisible();
    await expect(page.locator("#dashboard-layout > nav span")).toHaveText("Dashboard Nav");

    // Main children
    await expect(page.locator("h1")).toHaveText("Dashboard");

    // @team parallel slot
    await expect(page.locator('[data-testid="team-panel"]')).toBeVisible();
    await expect(page.locator('[data-testid="team-slot"]')).toBeVisible();

    // @analytics parallel slot
    await expect(page.locator('[data-testid="analytics-panel"]')).toBeVisible();
    await expect(page.locator('[data-testid="analytics-slot"]')).toBeVisible();
  });

  test("child route renders default.tsx fallbacks for inherited slots", async ({ page }) => {
    await page.goto(`${BASE}/dashboard/settings`);

    // Dashboard layout should still be present
    await expect(page.locator("#dashboard-layout")).toBeVisible();
    await expect(page.locator("h1")).toHaveText("Settings");

    // Parallel slots should render their default.tsx components
    await expect(page.locator('[data-testid="team-default"]')).toBeVisible();
    await expect(page.locator('[data-testid="analytics-default"]')).toBeVisible();

    // Should NOT contain the slot page.tsx content
    await expect(page.locator('[data-testid="team-slot"]')).not.toBeVisible();
    await expect(page.locator('[data-testid="analytics-slot"]')).not.toBeVisible();
  });

  // The client keeps the mounted slots that show their defaults, so a refresh
  // leaves them out of its payload, and they stay as Next.js keeps a default
  // segment's content.
  test("router.refresh() keeps the parallel slots showing their defaults", async ({ page }) => {
    await page.goto(`${BASE}/dashboard/settings`);
    await waitForAppRouterHydration(page);
    await expect(page.locator('[data-testid="team-default"]')).toBeVisible();

    for (let refreshes = 0; refreshes < 2; refreshes++) {
      const refresh = page.waitForResponse((response) =>
        isAppRouterRscRequestForPath(response.request(), "/dashboard/settings"),
      );
      await page.evaluate(() => {
        const router = window.next?.router;
        if (!router || !("refresh" in router)) {
          throw new Error("window.next App Router is not installed");
        }
        router.refresh();
      });
      await waitForResponseEnd(page, await refresh);
      await page.waitForTimeout(500);
      await expect(page.locator("h1")).toHaveText("Settings");
      await expect(page.locator('[data-testid="team-default"]')).toBeVisible();
      await expect(page.locator('[data-testid="analytics-default"]')).toBeVisible();
    }
  });

  test("soft navigation preserves active parallel slot content over target defaults", async ({
    page,
  }) => {
    await page.goto(`${BASE}/dashboard`);
    await waitForAppRouterHydration(page);

    await expect(page.locator('[data-testid="team-slot"]')).toBeVisible();
    await expect(page.locator('[data-testid="analytics-slot"]')).toBeVisible();

    await page.click('[data-testid="dash-settings-link"]');
    await expect(page).toHaveURL(`${BASE}/dashboard/settings`);
    await expect(page.locator("h1")).toHaveText("Settings");
    await expect(page.locator('[data-testid="team-slot"]')).toBeVisible();
    await expect(page.locator('[data-testid="analytics-slot"]')).toBeVisible();
    await expect(page.locator('[data-testid="team-default"]')).not.toBeVisible();
    await expect(page.locator('[data-testid="analytics-default"]')).not.toBeVisible();

    await page.reload();
    await waitForAppRouterHydration(page);
    await expect(page.locator('[data-testid="team-default"]')).toBeVisible();
    await expect(page.locator('[data-testid="analytics-default"]')).toBeVisible();
    await expect(page.locator('[data-testid="team-slot"]')).not.toBeVisible();
    await expect(page.locator('[data-testid="analytics-slot"]')).not.toBeVisible();
  });

  test("soft navigation preserves the active children branch over target defaults", async ({
    page,
  }) => {
    // Ported from Next.js: test/e2e/app-dir/parallel-routes-layouts/parallel-routes-layouts.test.ts
    // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/parallel-routes-layouts/parallel-routes-layouts.test.ts
    await page.goto(`${BASE}/parallel-layouts`);
    await waitForAppRouterHydration(page);

    await expect(page.getByTestId("parallel-layouts-children")).toHaveText("Primary page");
    await expect(page.getByTestId("parallel-layouts-foo-page")).toBeVisible();
    await expect(page.getByTestId("parallel-layouts-bar-page")).toBeVisible();

    await page.getByTestId("parallel-layouts-subroute-link").click();
    await expect(page).toHaveURL(`${BASE}/parallel-layouts/subroute`);
    await expect(page.getByTestId("parallel-layouts-bar-subroute")).toBeVisible();
    await expect(page.getByTestId("parallel-layouts-children")).toHaveText("Primary page");
    await expect(page.getByTestId("parallel-layouts-foo-page")).toBeVisible();

    await page.reload();
    await waitForAppRouterHydration(page);
    await expect(page.getByTestId("parallel-layouts-children")).toHaveText("Default page");
    await expect(page.getByTestId("parallel-layouts-foo-default")).toBeVisible();
    await expect(page.getByTestId("parallel-layouts-foo-layout")).not.toBeVisible();
  });

  test("soft navigation preserves a real children route for a slot-only target", async ({
    page,
  }) => {
    await page.goto(`${BASE}/parallel-layouts/settings`);
    await waitForAppRouterHydration(page);
    await expect(page.getByTestId("parallel-layouts-settings-page")).toBeVisible();

    await page.getByTestId("parallel-layouts-modal-link").click();
    await expect(page).toHaveURL(`${BASE}/parallel-layouts/modal`);
    await expect(page.getByTestId("parallel-layouts-bar-modal")).toBeVisible();
    await expect(page.getByTestId("parallel-layouts-settings-page")).toBeVisible();

    await page.reload();
    await waitForAppRouterHydration(page);
    await expect(page.getByTestId("parallel-layouts-children")).toHaveText("Default page");
  });

  test("slot directories are not accessible as direct routes", async ({ page }) => {
    const response = await page.goto(`${BASE}/dashboard/team`);
    expect(response?.status()).toBe(404);
  });

  // Ported from Next.js:
  // test/e2e/app-dir/parallel-routes-leaf-segments/parallel-routes-leaf-segments.no-build-error.test.ts
  // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/parallel-routes-leaf-segments/parallel-routes-leaf-segments.no-build-error.test.ts
  test("slot-only leaf route renders the children default", async ({ page }) => {
    await page.goto(`${BASE}/parallel-leaf-default/other`);

    await expect(page.getByTestId("parallel-leaf-slot")).toHaveText("Parallel leaf other slot");
    await expect(page.getByTestId("parallel-leaf-children")).toHaveText(
      "Parallel leaf children default",
    );
  });
});

test.describe("Intercepting Routes", () => {
  const markerKept = (page: Page) =>
    page.evaluate(() => (window as Window & { __clientNavMarker?: boolean }).__clientNavMarker);
  // The whole intercepting route: the owner's default in its children, headed
  // by its metadata too, and the modal taking the owner's params from the page
  // it opened from.
  const expectWholeInterceptingRoute = async (page: Page, target: RegExp, picId = "1") => {
    await expect(page).toHaveURL(target);
    await expect(page).toHaveTitle("Pic modal");
    await expect(page.locator('meta[name="description"]')).toHaveAttribute(
      "content",
      "Club default",
    );
    await expect(page.locator("#intercept-source-group-modal")).toHaveText(`Pic modal: ${picId}`);
    await expect(page.locator("#intercept-source-group-modal-club")).toHaveText(
      "Modal club: static",
    );
    await expect(page.locator("#intercept-source-group-club-layout")).toContainText(
      "Club layout: static",
    );
    await expect(page.locator("#intercept-source-group-club-default")).toHaveText("Club default");
    await expect(page.locator("#intercept-source-group-static")).toHaveCount(0);
    await expect(page.locator("#intercept-source-group-pic")).toHaveCount(0);
    expect(await markerKept(page)).toBe(true);
  };
  // Every other slot of its tree shows its default alone.
  const expectOtherSlotsInDefault = async (page: Page) => {
    await expect(page.locator("#intercept-source-group-aside-default")).toHaveText("Aside default");
    await expect(page.locator("#intercept-source-group-aside-layout")).toHaveCount(0);
  };
  const refreshRouter = (page: Page) =>
    page.evaluate(() => {
      const router = window.next?.router;
      if (!router || !("refresh" in router)) {
        throw new Error("window.next App Router is not installed");
      }
      router.refresh();
    });

  // A static page in a sibling route group sits outside the slot owner's
  // layout, so it has no slot to show the modal in: like Next.js, the link
  // renders the whole intercepting route instead.
  test("opens the intercepting route from a page in a sibling route group without the slot", async ({
    page,
  }) => {
    const expectInterceptingRoute = (target: RegExp) => expectWholeInterceptingRoute(page, target);

    await page.goto(`${BASE}/nextjs-compat/intercept-source-group/club/static`);
    await waitForAppRouterHydration(page);
    await page.evaluate(() => {
      (window as Window & { __clientNavMarker?: boolean }).__clientNavMarker = true;
    });

    const navigation = page.waitForResponse(
      (response) =>
        response.url().includes("/intercept-source-group/club/static/pics/1") &&
        response.request().headers()["rsc"] === "1",
    );
    await page.getByRole("link", { name: "Pic 1", exact: true }).click();
    expect((await navigation).status()).toBe(200);
    await expectInterceptingRoute(/\/intercept-source-group\/club\/static\/pics\/1$/);
    await expectOtherSlotsInDefault(page);

    // A refresh asks for it from the same source again, as Next.js re-sends
    // its previousNextUrl, and keeps it.
    const refresh = page.waitForResponse(
      (response) =>
        response.url().includes("/intercept-source-group/club/static/pics/1") &&
        response.request().headers()["rsc"] === "1",
    );
    await refreshRouter(page);
    const refreshResponse = await refresh;
    expect(refreshResponse.request().headers()["x-vinext-interception-context"]).toBe(
      "/nextjs-compat/intercept-source-group/club/static",
    );
    await expectInterceptingRoute(/\/intercept-source-group\/club\/static\/pics\/1$/);
    // The slots showing their defaults keep them, refresh after refresh, as
    // Next.js keeps a default segment's content. The response commits after
    // its body is read.
    await waitForResponseEnd(page, refreshResponse);
    await page.waitForTimeout(500);
    await expectOtherSlotsInDefault(page);
    const secondRefresh = page.waitForResponse(
      (response) =>
        response.url().includes("/intercept-source-group/club/static/pics/1") &&
        response.request().headers()["rsc"] === "1",
    );
    await refreshRouter(page);
    await waitForResponseEnd(page, await secondRefresh);
    await page.waitForTimeout(500);
    await expectInterceptingRoute(/\/intercept-source-group\/club\/static\/pics\/1$/);
    await expectOtherSlotsInDefault(page);

    await page.goBack();
    await expect(page).toHaveURL(/\/intercept-source-group\/club\/static$/);
    await expect(page.locator("#intercept-source-group-static")).toBeVisible();
    await expect(page.locator("#intercept-source-group-modal")).toHaveCount(0);
    expect(await markerKept(page)).toBe(true);

    // Its history entry keeps the source, so going forward shows it again.
    await page.goForward();
    await expectInterceptingRoute(/\/intercept-source-group\/club\/static\/pics\/1$/);
    await page.goBack();
    await expect(page.locator("#intercept-source-group-static")).toBeVisible();

    // The target's own slug does not reach the modal, which takes the owner's
    // params from the page it opened from.
    await page.getByRole("link", { name: "Acme pic 1", exact: true }).click();
    await expectInterceptingRoute(/\/intercept-source-group\/club\/acme\/pics\/1$/);
    await expectOtherSlotsInDefault(page);

    await page.reload();
    await waitForAppRouterHydration(page);
    await expect(page).toHaveTitle("Pic page");
    await expect(page.locator("#intercept-source-group-pic")).toHaveText("Pic page: 1");
    await expect(page.locator("#intercept-source-group-club-layout")).toContainText(
      "Club layout: acme",
    );
    await expect(page.locator("#intercept-source-group-modal")).toHaveCount(0);
    await expect(page.locator("#intercept-source-group-club-default")).toHaveCount(0);
    await expect(page.locator('meta[name="description"]')).toHaveCount(0);

    await page.goBack();
    await expect(page).toHaveURL(/\/intercept-source-group\/club\/static$/);
    await expect(page.locator("#intercept-source-group-static")).toBeVisible();
    await expect(page.locator("#intercept-source-group-club-layout")).toHaveCount(0);
  });

  // Like Next.js, an action redirect's entry keeps the source the action sent
  // when its render intercepts, so a refresh asks for it from that source.
  test("keeps the source of the whole intercepting route across an action redirect", async ({
    page,
  }) => {
    await page.goto(`${BASE}/nextjs-compat/intercept-source-group/club/static`);
    await waitForAppRouterHydration(page);
    await page.evaluate(() => {
      (window as Window & { __clientNavMarker?: boolean }).__clientNavMarker = true;
    });
    await page.getByRole("link", { name: "Pic 1", exact: true }).click();
    await expectWholeInterceptingRoute(page, /\/intercept-source-group\/club\/static\/pics\/1$/);

    // The redirect's render replaces the modal, and keeps the other slots'
    // defaults.
    await page.locator("#intercept-source-group-modal-next").click();
    await expectWholeInterceptingRoute(
      page,
      /\/intercept-source-group\/club\/static\/pics\/2$/,
      "2",
    );
    await expectOtherSlotsInDefault(page);

    const refresh = page.waitForRequest(
      (request) =>
        request.url().includes("/intercept-source-group/club/static/pics/2") &&
        request.headers()["rsc"] === "1",
    );
    await refreshRouter(page);
    expect((await refresh).headers()["x-vinext-interception-context"]).toBe(
      "/nextjs-compat/intercept-source-group/club/static",
    );
    await expectWholeInterceptingRoute(
      page,
      /\/intercept-source-group\/club\/static\/pics\/2$/,
      "2",
    );
  });

  // Like Next.js, a slot owner with a layout but no page of its own renders
  // whole too, with its default in the children position.
  test("opens the whole intercepting route of a slot owner without a page", async ({ page }) => {
    await page.goto(`${BASE}/nextjs-compat/intercept-source-group-layout-owner/club/static`);
    await waitForAppRouterHydration(page);
    await page.evaluate(() => {
      (window as Window & { __clientNavMarker?: boolean }).__clientNavMarker = true;
    });
    await page.getByRole("link", { name: "Pic 1", exact: true }).click();

    await expect(page).toHaveURL(/\/intercept-source-group-layout-owner\/club\/static\/pics\/1$/);
    await expect(page.locator("#intercept-layout-owner-modal")).toHaveText("Pic modal: static 1");
    await expect(page.locator("#intercept-layout-owner-layout")).toContainText(
      "Club layout: static",
    );
    await expect(page.locator("#intercept-layout-owner-default")).toHaveText("Club default");
    await expect(page.locator("#intercept-layout-owner-static")).toHaveCount(0);
    await expect(page.locator("#intercept-layout-owner-pic")).toHaveCount(0);
    expect(await markerKept(page)).toBe(true);
  });

  // A slot owner whose page sits in a route group below it, such as
  // `(children)/page.tsx`, owns the slot too, as in Next.js.
  test("opens the whole intercepting route of a slot owner with a grouped page", async ({
    page,
  }) => {
    await page.goto(`${BASE}/nextjs-compat/intercept-source-group-grouped-children/club/static`);
    await waitForAppRouterHydration(page);
    await page.evaluate(() => {
      (window as Window & { __clientNavMarker?: boolean }).__clientNavMarker = true;
    });
    await page.getByRole("link", { name: "Pic 1", exact: true }).click();

    await expect(page).toHaveURL(
      /\/intercept-source-group-grouped-children\/club\/static\/pics\/1$/,
    );
    await expect(page.locator("#intercept-grouped-children-modal")).toHaveText(
      "Pic modal: static 1",
    );
    await expect(page.locator("#intercept-grouped-children-layout")).toContainText(
      "Club layout: static",
    );
    await expect(page.locator("#intercept-grouped-children-default")).toHaveText("Club default");
    // Its tree stops at the club folder, without the page's route group layout.
    await expect(page.locator("#intercept-grouped-children-group-layout")).toHaveCount(0);
    await expect(page.locator("#intercept-grouped-children-page")).toHaveCount(0);
    await expect(page.locator("#intercept-grouped-children-static")).toHaveCount(0);
    await expect(page.locator("#intercept-grouped-children-pic")).toHaveCount(0);
    expect(await markerKept(page)).toBe(true);

    // A soft navigation from it to a club page renders that page inside the
    // group's layout.
    await page.getByRole("link", { name: "Club members", exact: true }).click();
    await expect(page).toHaveURL(/\/intercept-source-group-grouped-children\/club\/members$/);
    await expect(page.locator("#intercept-grouped-children-group-layout")).toContainText(
      "Club page: members",
    );
    await expect(page.locator("#intercept-grouped-children-layout")).toContainText(
      "Club layout: members",
    );
    await expect(page.locator("#intercept-grouped-children-modal")).toHaveCount(0);
    expect(await markerKept(page)).toBe(true);
  });

  // A children slot of a layout above the slot owner, whose own slot has a URL
  // subroute, takes the whole intercepting route's tree rather than keeping
  // the source page.
  test("opens the whole intercepting route beneath a layout whose slot has a subroute", async ({
    page,
  }) => {
    await page.goto(`${BASE}/nextjs-compat/intercept-source-ancestor-children/club/static`);
    await waitForAppRouterHydration(page);
    await page.evaluate(() => {
      (window as Window & { __clientNavMarker?: boolean }).__clientNavMarker = true;
    });
    await page.getByRole("link", { name: "Pic 1", exact: true }).click();

    await expect(page).toHaveURL(/\/intercept-source-ancestor-children\/club\/static\/pics\/1$/);
    await expect(page.locator("#intercept-ancestor-children-modal")).toHaveText("Pic modal: 1");
    await expect(page.locator("#intercept-ancestor-children-club-layout")).toContainText(
      "Club layout: static",
    );
    await expect(page.locator("#intercept-ancestor-children-club-default")).toHaveText(
      "Club default",
    );
    await expect(page.locator("#intercept-ancestor-children-static")).toHaveCount(0);
    await expect(page.locator("#intercept-ancestor-children-pic")).toHaveCount(0);
    expect(await markerKept(page)).toBe(true);
  });

  // A slot of a layout both trees share keeps the page the source showed in
  // it, on the click and on a refresh, as in Next.js 16.2.7 (webpack and
  // Turbopack), where it is a `__DEFAULT__` segment that keeps what the client
  // holds.
  test("keeps a slot of a layout the source and the whole intercepting route share", async ({
    page,
  }) => {
    const sidebar = page.locator("#intercept-ancestor-slot-sidebar");
    await page.goto(`${BASE}/nextjs-compat/intercept-source-ancestor-slot/club/static`);
    await waitForAppRouterHydration(page);
    await page.evaluate(() => {
      (window as Window & { __clientNavMarker?: boolean }).__clientNavMarker = true;
    });
    await expect(sidebar).toHaveText("Sidebar static");

    await page.getByRole("link", { name: "Pic 1", exact: true }).click();
    await expect(page).toHaveURL(/\/intercept-source-ancestor-slot\/club\/static\/pics\/1$/);
    await expect(page.locator("#intercept-ancestor-slot-modal")).toHaveText("Pic modal: 1");
    await expect(page.locator("#intercept-ancestor-slot-club-default")).toHaveText("Club default");
    await expect(sidebar).toHaveText("Sidebar static");

    const refresh = page.waitForResponse(
      (response) =>
        response.url().includes("/intercept-source-ancestor-slot/club/static/pics/1") &&
        response.request().headers()["rsc"] === "1",
    );
    await refreshRouter(page);
    expect((await refresh).status()).toBe(200);
    await expect(page.locator("#intercept-ancestor-slot-modal")).toHaveText("Pic modal: 1");
    await expect(sidebar).toHaveText("Sidebar static");
    expect(await markerKept(page)).toBe(true);

    // A hard load of the target shows the slot's default, as Next.js does.
    await page.reload();
    await waitForAppRouterHydration(page);
    await expect(page.locator("#intercept-ancestor-slot-pic")).toHaveText("Pic page: 1");
    await expect(sidebar).toHaveText("Sidebar default");
  });

  // The intercepting page takes the params above its marker from the page it
  // opened from, as Next.js 16.2.7's interception rewrite captures them from
  // `Next-Url` (webpack and Turbopack).
  test("gives the intercepting page the source's params above its marker", async ({ page }) => {
    await page.goto(`${BASE}/nextjs-compat/intercept-source-params/club/bravo/deep`);
    await waitForAppRouterHydration(page);
    await page.evaluate(() => {
      (window as Window & { __clientNavMarker?: boolean }).__clientNavMarker = true;
    });

    await page.getByRole("link", { name: "Acme pic 1", exact: true }).click();
    await expect(page).toHaveURL(/\/intercept-source-params\/club\/acme\/pics\/1$/);
    await expect(page.locator("#intercept-source-params-modal")).toHaveText("Pic modal: bravo/1");
    await expect(page.locator("#intercept-source-params-deep")).toContainText("Deep: bravo");
    expect(await markerKept(page)).toBe(true);

    await page.reload();
    await waitForAppRouterHydration(page);
    await expect(page.locator("#intercept-source-params-pic")).toHaveText("Pic page: acme/1");
    await expect(page.locator("#intercept-source-params-modal")).toHaveCount(0);
  });

  // A link in the whole intercepting route sends its source again, as Next.js
  // does, so an interception from that source into a slot of a layout both
  // trees share opens softly over it.
  test("opens an interception from the source of the whole intercepting route", async ({
    page,
  }) => {
    await page.goto(`${BASE}/nextjs-compat/intercept-source-group/club/static`);
    await waitForAppRouterHydration(page);
    await page.evaluate(() => {
      (window as Window & { __clientNavMarker?: boolean }).__clientNavMarker = true;
    });
    await page.getByRole("link", { name: "Pic 1", exact: true }).click();
    await expectWholeInterceptingRoute(page, /\/intercept-source-group\/club\/static\/pics\/1$/);

    const navigation = page.waitForRequest(
      (request) =>
        request.url().includes("/intercept-source-group/peek") &&
        request.headers()["rsc"] === "1" &&
        request.headers()["next-router-prefetch"] === undefined,
    );
    await page.getByRole("link", { name: "Peek", exact: true }).click();
    expect((await navigation).headers()["x-vinext-interception-context"]).toBe(
      "/nextjs-compat/intercept-source-group/club/static",
    );
    await expect(page).toHaveURL(/\/intercept-source-group\/peek$/);
    await expect(page.locator("#intercept-source-group-peek-modal")).toHaveText("Peek modal");
    await expect(page.locator("#intercept-source-group-peek")).toHaveCount(0);
    expect(await markerKept(page)).toBe(true);
  });

  // An action redirect from the whole intercepting route sends its source too,
  // so, as in Next.js, the interception it reaches opens softly.
  test("opens an interception from the source of the whole intercepting route by an action redirect", async ({
    page,
  }) => {
    await page.goto(`${BASE}/nextjs-compat/intercept-source-group/club/static`);
    await waitForAppRouterHydration(page);
    await page.evaluate(() => {
      (window as Window & { __clientNavMarker?: boolean }).__clientNavMarker = true;
    });
    await page.getByRole("link", { name: "Pic 1", exact: true }).click();
    await expectWholeInterceptingRoute(page, /\/intercept-source-group\/club\/static\/pics\/1$/);

    await page.locator("#intercept-source-group-modal-peek").click();
    await expect(page).toHaveURL(/\/intercept-source-group\/peek$/);
    await expect(page.locator("#intercept-source-group-peek-modal")).toHaveText("Peek modal");
    await expect(page.locator("#intercept-source-group-peek")).toHaveCount(0);
    expect(await markerKept(page)).toBe(true);
  });

  // A navigation that starts while that redirect still fetches its source page
  // supersedes it, so the redirect doesn't load its own target afterwards.
  test("drops an action redirect from the whole intercepting route that a navigation supersedes", async ({
    page,
  }) => {
    await page.goto(`${BASE}/nextjs-compat/intercept-source-group/club/static`);
    await waitForAppRouterHydration(page);
    await page.evaluate(() => {
      (window as Window & { __clientNavMarker?: boolean }).__clientNavMarker = true;
    });
    await page.getByRole("link", { name: "Pic 1", exact: true }).click();
    await expectWholeInterceptingRoute(page, /\/intercept-source-group\/club\/static\/pics\/1$/);

    // Hold the redirect's fetch of its source page until the navigation starts.
    let sourceFetchStarted!: () => void;
    const sourceFetch = new Promise<void>((resolve) => {
      sourceFetchStarted = resolve;
    });
    let releaseSourceFetch!: () => void;
    const sourceFetchReleased = new Promise<void>((resolve) => {
      releaseSourceFetch = resolve;
    });
    let heldSourceFetch: Request | undefined;
    // Check only once the held fetch has settled, or been aborted, so a slow
    // source page can't let the redirect act after the assertions.
    const sourceFetchSettled = new Promise<void>((resolve) => {
      const settle = (request: Request) => {
        if (request === heldSourceFetch) resolve();
      };
      page.on("requestfinished", settle);
      page.on("requestfailed", settle);
    });
    await page.route(
      (url) => url.pathname === "/nextjs-compat/intercept-source-group/club/static",
      async (route) => {
        if (heldSourceFetch || route.request().headers()["rsc"] !== "1") {
          await route.continue();
          return;
        }
        heldSourceFetch = route.request();
        sourceFetchStarted();
        await sourceFetchReleased;
        await route.continue().catch(() => {});
      },
    );

    await page.locator("#intercept-source-group-modal-peek").click();
    await sourceFetch;
    await page.goBack();
    await expect(page).toHaveURL(/\/intercept-source-group\/club\/static$/);
    await expect(page.locator("#intercept-source-group-static")).toBeVisible();
    releaseSourceFetch();
    await sourceFetchSettled;
    await page.waitForTimeout(250);
    await expect(page).toHaveURL(/\/intercept-source-group\/club\/static$/);
    await expect(page.locator("#intercept-source-group-static")).toBeVisible();
    await expect(page.locator("#intercept-source-group-peek")).toHaveCount(0);
    expect(await markerKept(page)).toBe(true);
  });

  // The interception rewrite takes every param of the intercepting route from
  // the source, those of the slot's folders above the marker too.
  test("takes the params of the slot's folders from the source of the whole intercepting route", async ({
    page,
  }) => {
    await page.goto(`${BASE}/nextjs-compat/intercept-source-group/club/static/one`);
    await waitForAppRouterHydration(page);
    await page.evaluate(() => {
      (window as Window & { __clientNavMarker?: boolean }).__clientNavMarker = true;
    });
    await page.getByRole("link", { name: "Track 1", exact: true }).click();

    await expect(page).toHaveURL(/\/intercept-source-group\/club\/acme\/two\/tracks\/1$/);
    await expect(page.locator("#intercept-source-group-track-modal")).toHaveText(
      "Track modal: static one 1",
    );
    await expect(page.locator("#intercept-source-group-club-layout")).toContainText(
      "Club layout: static",
    );
    await expect(page.locator("#intercept-source-group-club-default")).toHaveText("Club default");
    await expect(page.locator("#intercept-source-group-track")).toHaveCount(0);
    await expect(page.locator("#intercept-source-group-static-album")).toHaveCount(0);
    expect(await markerKept(page)).toBe(true);
  });

  // Next.js navigates from the whole intercepting route's tree path, which runs
  // through the slot's folders to the marker, so it still matches the source.
  test("navigates from the whole intercepting route through the slot's folders", async ({
    page,
  }) => {
    await page.goto(`${BASE}/nextjs-compat/intercept-source-group/club/static/one`);
    await waitForAppRouterHydration(page);
    await page.evaluate(() => {
      (window as Window & { __clientNavMarker?: boolean }).__clientNavMarker = true;
    });
    await page.getByRole("link", { name: "Track 1", exact: true }).click();
    await expect(page.locator("#intercept-source-group-track-modal")).toHaveText(
      "Track modal: static one 1",
    );

    await page.getByRole("link", { name: "Track 2", exact: true }).click();
    await expect(page).toHaveURL(/\/intercept-source-group\/club\/acme\/two\/tracks\/2$/);
    await expect(page.locator("#intercept-source-group-track-modal")).toHaveText(
      "Track modal: static one 2",
    );
    await expect(page.locator("#intercept-source-group-club-default")).toHaveText("Club default");
    await expect(page.locator("#intercept-source-group-track")).toHaveCount(0);
    expect(await markerKept(page)).toBe(true);
  });

  test("opens the modal from a page whose middleware rewrite reaches the slot", async ({
    page,
  }) => {
    // `/club/moved` names a static page without the slot, but middleware
    // rewrites it to `/club/acme`, which has it.
    await page.goto(`${BASE}/nextjs-compat/intercept-source-group/club/moved`);
    await waitForAppRouterHydration(page);
    await expect(page.locator("#intercept-source-group-club-layout")).toContainText(
      "Club layout: acme",
    );
    await page.evaluate(() => {
      (window as Window & { __clientNavMarker?: boolean }).__clientNavMarker = true;
    });

    const navigation = page.waitForResponse(
      (response) =>
        response.url().includes("/intercept-source-group/club/acme/pics/1") &&
        response.request().headers()["rsc"] === "1",
    );
    await page.getByRole("link", { name: "Club pic 1" }).click();
    expect((await navigation).status()).toBe(200);

    await expect(page).toHaveURL(/\/intercept-source-group\/club\/acme\/pics\/1$/);
    await expect(page.locator("#intercept-source-group-modal")).toHaveText("Pic modal: 1");
    await expect(page.locator("#intercept-source-group-club-page")).toBeVisible();
    await expect(page.locator("#intercept-source-group-pic")).toHaveCount(0);
    expect(
      await page.evaluate(
        () => (window as Window & { __clientNavMarker?: boolean }).__clientNavMarker,
      ),
    ).toBe(true);
  });

  // Ported and strengthened from Next.js intercepted route coverage:
  // - test/e2e/app-dir/parallel-routes-revalidation/parallel-routes-revalidation.test.ts
  //   https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/parallel-routes-revalidation/parallel-routes-revalidation.test.ts
  // - test/e2e/app-dir/interception-dynamic-segment/interception-dynamic-segment.test.ts
  //   https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/interception-dynamic-segment/interception-dynamic-segment.test.ts
  // - test/e2e/app-dir/parallel-routes-and-interception/parallel-routes-and-interception.test.ts
  //   https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/parallel-routes-and-interception/parallel-routes-and-interception.test.ts
  test("direct navigation to photo shows full page", async ({ page }) => {
    await page.goto(`${BASE}/photos/42`);

    await expect(page.locator('[data-testid="photo-page"]')).toBeVisible();
    await expect(page.locator("h1")).toContainText("Photo");
    await expect(page.locator('[data-testid="photo-page"]')).toContainText("Full photo view");
    // Should NOT contain modal
    await expect(page.locator('[data-testid="photo-modal"]')).not.toBeVisible();
  });

  test("direct payload cache does not override intercepted navigation", async ({ page }) => {
    await page.goto(`${BASE}/photos/42`);
    await expect(page.locator('[data-testid="photo-page"]')).toBeVisible();

    await page.goto(`${BASE}/feed`);
    await waitForAppRouterHydration(page);

    await page.click("#feed-photo-42-link");

    await expect(page.locator('[data-testid="photo-modal"]')).toBeVisible();
    await expect(page.locator('[data-testid="feed-page"]')).toBeVisible();
    await expect(page.locator('[data-testid="photo-page"]')).not.toBeVisible();
  });

  for (const [linkId, encodedId, expectedId] of [
    ["feed-photo-double-encoded-link", "%2561", "%2561"],
    ["feed-photo-encoded-slash-link", "a%2Fb", "a%2Fb"],
    ["feed-photo-unicode-link", "%e2%9c%93", "%E2%9C%93"],
  ] as const) {
    test(`intercepted navigation preserves canonical App Page param ${encodedId}`, async ({
      page,
    }) => {
      await page.goto(`${BASE}/feed`);
      await waitForAppRouterHydration(page);

      await page.click(`#${linkId}`);

      await expect(page.locator('[data-testid="photo-modal"]')).toBeVisible();
      await expect(page.locator('[data-testid="photo-modal"]')).toContainText(
        `Viewing photo ${expectedId} in modal`,
      );
    });
  }

  test("intercepted payload cache is reused for repeated source-page navigations", async ({
    page,
  }) => {
    await page.goto(`${BASE}/feed`);
    await waitForAppRouterHydration(page);

    await page.click("#feed-photo-42-link");
    await expect(page.locator('[data-testid="photo-modal"]')).toBeVisible();

    await page.goto(`${BASE}/about`);
    await page.goto(`${BASE}/feed`);
    await waitForAppRouterHydration(page);

    await page.click("#feed-photo-42-link");
    await expect(page.locator('[data-testid="photo-modal"]')).toBeVisible();
    await expect(page.locator('[data-testid="photo-page"]')).not.toBeVisible();
  });

  test("chained intercepted navigations keep the original source context", async ({ page }) => {
    await page.goto(`${BASE}/feed`);
    await waitForAppRouterHydration(page);
    await fillFeedSourceState(page);

    await page.click("#feed-photo-42-link");
    await expect(page.locator('[data-testid="photo-modal"]')).toBeVisible();
    await expect(page.locator('[data-testid="photo-modal"]')).toContainText("Viewing photo 42");
    await expectFeedSourceState(page);

    await page.click("#modal-photo-43-link");

    await expect(page.locator('[data-testid="photo-modal"]')).toBeVisible();
    await expect(page.locator('[data-testid="photo-modal"]')).toContainText("Viewing photo 43");
    await expect(page.locator('[data-testid="feed-page"]')).toBeVisible();
    await expectFeedSourceState(page);
    await expect(page.locator('[data-testid="photo-page"]')).not.toBeVisible();
  });

  test("refresh after chained intercepted navigation keeps the proven source context", async ({
    page,
  }) => {
    // Same user-visible contract as Next.js intercepted refresh coverage:
    // test/e2e/app-dir/parallel-routes-revalidation/parallel-routes-revalidation.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/parallel-routes-revalidation/parallel-routes-revalidation.test.ts
    await page.goto(`${BASE}/feed`);
    await waitForAppRouterHydration(page);
    await fillFeedSourceState(page);

    await page.click("#feed-photo-42-link");
    await expect(page.locator('[data-testid="photo-modal"]')).toContainText("Viewing photo 42");
    await expectFeedSourceState(page);

    await page.click("#modal-photo-43-link");
    await expect(page.locator('[data-testid="photo-modal"]')).toContainText("Viewing photo 43");
    await expect(page.locator('[data-testid="feed-page"]')).toBeVisible();
    await expectFeedSourceState(page);
    await expect(page.locator('[data-testid="photo-page"]')).not.toBeVisible();

    await page.click('[data-testid="photo-modal-refresh"]');

    await expect(page.locator('[data-testid="photo-modal"]')).toContainText("Viewing photo 43");
    await expect(page.locator('[data-testid="feed-page"]')).toBeVisible();
    await expectFeedSourceState(page);
    await expect(page.locator('[data-testid="photo-page"]')).not.toBeVisible();
    expect(new URL(page.url()).pathname).toBe("/photos/43");
  });

  test("intercepted navigation preserves source search and client state", async ({ page }) => {
    await page.goto(`${BASE}/feed?tab=popular`);
    await waitForAppRouterHydration(page);
    await fillFeedSourceState(page);

    await page.click("#feed-photo-42-link");

    await expect(page.locator('[data-testid="photo-modal"]')).toContainText("Viewing photo 42");
    await expect(page.locator('[data-testid="feed-page"]')).toBeVisible();
    await expectFeedSourceState(page, { tab: "popular" });
    await expect(page.locator('[data-testid="photo-page"]')).not.toBeVisible();
  });

  test("refresh on direct photo load preserves the full-page render", async ({ page }) => {
    await page.goto(`${BASE}/photos/42`);
    await expect(page.locator('[data-testid="photo-page"]')).toBeVisible();

    await page.reload();
    await waitForAppRouterHydration(page);

    await expect(page.locator('[data-testid="photo-page"]')).toBeVisible();
    await expect(page.locator('[data-testid="photo-modal"]')).not.toBeVisible();
  });

  test("refresh on direct target clears stale intercepted history context", async ({ page }) => {
    const refreshInterceptionHeaders: Array<string | null> = [];
    page.on("request", (request) => {
      if (isAppRouterRscRequestForPath(request, "/photos/42")) {
        refreshInterceptionHeaders.push(request.headers()["x-vinext-interception-context"] ?? null);
      }
    });

    await page.goto(`${BASE}/photos/42`);
    await waitForAppRouterHydration(page);
    await expect(page.locator('[data-testid="photo-page"]')).toBeVisible();

    await page.evaluate(() => {
      const currentState = window.history.state;
      const nextState =
        currentState && typeof currentState === "object" ? Object.assign({}, currentState) : {};
      Reflect.set(nextState, "__vinext_previousNextUrl", "/feed");

      const clientNavigationState = Reflect.get(window, Symbol.for("vinext.clientNavigationState"));
      const originalReplaceState =
        clientNavigationState && typeof clientNavigationState === "object"
          ? Reflect.get(clientNavigationState, "originalReplaceState")
          : null;

      if (typeof originalReplaceState !== "function") {
        throw new Error("Expected Vinext original history.replaceState to be installed");
      }

      originalReplaceState.call(window.history, nextState, "", window.location.href);
    });
    await expect
      .poll(() =>
        page.evaluate(() => {
          const currentState = window.history.state;
          if (!currentState || typeof currentState !== "object") return null;
          const value = Reflect.get(currentState, "__vinext_previousNextUrl");
          return typeof value === "string" ? value : null;
        }),
      )
      .toBe("/feed");

    await page.evaluate(async () => {
      const runtime = Reflect.get(window, Symbol.for("vinext.navigationRuntime"));
      const navigate =
        typeof runtime === "object" &&
        runtime !== null &&
        "functions" in runtime &&
        typeof runtime.functions === "object" &&
        runtime.functions !== null &&
        "navigate" in runtime.functions &&
        typeof runtime.functions.navigate === "function"
          ? runtime.functions.navigate
          : null;
      if (typeof navigate !== "function") {
        throw new Error("Expected Vinext RSC navigation executor to be installed");
      }
      await navigate(window.location.href, 0, "refresh", undefined, undefined, true);
    });

    await expect.poll(() => refreshInterceptionHeaders.length).toBeGreaterThan(0);
    expect(refreshInterceptionHeaders.at(-1)).toBeNull();
    await expect(page.locator('[data-testid="photo-page"]')).toBeVisible();
    await expect(page.locator('[data-testid="photo-modal"]')).not.toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const currentState = window.history.state;
          if (!currentState || typeof currentState !== "object") return null;
          const value = Reflect.get(currentState, "__vinext_previousNextUrl");
          return typeof value === "string" ? value : null;
        }),
      )
      .toBeNull();
  });

  test("hard reload after intercepted navigation renders the full page", async ({ page }) => {
    await page.goto(`${BASE}/feed`);
    await waitForAppRouterHydration(page);

    await page.click("#feed-photo-42-link");
    await expect(page.locator('[data-testid="photo-modal"]')).toBeVisible();
    await expect(page.locator('[data-testid="feed-page"]')).toBeVisible();

    await page.reload();
    await waitForAppRouterHydration(page);

    await expect(page.locator('[data-testid="photo-page"]')).toBeVisible();
    await expect(page.locator('[data-testid="photo-modal"]')).not.toBeVisible();
    await expect(page.locator('[data-testid="feed-page"]')).not.toBeVisible();
  });

  test("router.refresh preserves intercepted modal view", async ({ page }) => {
    await page.goto(`${BASE}/feed`);
    await waitForAppRouterHydration(page);
    await fillFeedSourceState(page);

    await page.click("#feed-photo-42-link");
    await expect(page.locator('[data-testid="photo-modal"]')).toBeVisible();
    await expectFeedSourceState(page);

    await page.click('[data-testid="photo-modal-refresh"]');

    await expect(page.locator('[data-testid="photo-modal"]')).toBeVisible();
    await expect(page.locator('[data-testid="feed-page"]')).toBeVisible();
    await expectFeedSourceState(page);
    await expect(page.locator('[data-testid="photo-page"]')).not.toBeVisible();
  });

  test("navigation superseding a streaming intercepted refresh does not abort it", async ({
    page,
  }) => {
    // Next.js passes no abort signal to router.refresh() or navigation fetches,
    // so a superseded Flight response is never torn down under React:
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/router-reducer/reducers/refresh-reducer.ts
    const errors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    page.on("pageerror", (error) => errors.push(error.message));

    await page.goto(`${BASE}/slow-intercept`);
    await waitForAppRouterHydration(page);
    await page.getByTestId("slow-intercept-link").click();
    await expect(page.locator("#slow-intercept-message")).toHaveText(
      "Slow intercepted photo resolved",
      { timeout: 10_000 },
    );

    // Delay the navigation's response so React keeps rendering the superseded
    // refresh, whose modal page streams for 3s, before the navigation commits.
    await page.route(
      (url) => url.pathname === "/about" && url.searchParams.has("_rsc"),
      async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        await route.continue();
      },
    );
    // Refreshing the modal also refreshes its source page.
    const refreshResponses = Promise.all([
      page.waitForResponse((response) =>
        isAppRouterRscRequestForPath(response.request(), "/slow-intercept/photo"),
      ),
      page.waitForResponse((response) =>
        isAppRouterRscRequestForPath(response.request(), "/slow-intercept"),
      ),
    ]);
    await page.evaluate(() => {
      const router = window.next?.router;
      if (!router || !("refresh" in router)) {
        throw new Error("window.next App Router is not installed");
      }
      router.refresh();
    });
    await refreshResponses;
    await page.waitForTimeout(500);
    await page.getByTestId("slow-intercept-about-link").click();

    await expect(page.getByRole("heading", { name: "About" })).toBeVisible();
    await expect(page.getByTestId("global-error")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("server action from intercepted modal preserves modal tree", async ({ page }) => {
    await page.goto(`${BASE}/feed`);
    await waitForAppRouterHydration(page);
    await fillFeedSourceState(page);

    await page.click("#feed-photo-42-link");
    await expect(page.locator('[data-testid="photo-modal"]')).toBeVisible();
    await expect(page.locator('[data-testid="feed-page"]')).toBeVisible();
    await expectFeedSourceState(page);

    const likesLocator = page.locator('[data-testid="photo-likes"]');
    const baselineText = (await likesLocator.textContent()) ?? "";
    const baseline = Number.parseInt(baselineText, 10);
    expect(Number.isFinite(baseline)).toBe(true);

    await page.click('[data-testid="photo-like-btn"]');

    // Wait for the count to change before asserting — avoids a timing race
    // between action fetch and client state update.
    await expect.poll(async () => (await likesLocator.textContent()) ?? "").not.toBe(baselineText);

    const afterText = (await likesLocator.textContent()) ?? "";
    const after = Number.parseInt(afterText, 10);
    expect(after).toBe(baseline + 1);

    // Critical parity assertion: the server-action rerender must keep the
    // intercepted tree mounted — modal visible, source feed layout intact,
    // direct /photos/[id] page NOT rendered, URL unchanged.
    await expect(page.locator('[data-testid="photo-modal"]')).toBeVisible();
    await expect(page.locator('[data-testid="feed-page"]')).toBeVisible();
    await expectFeedSourceState(page);
    await expect(page.locator('[data-testid="photo-page"]')).not.toBeVisible();
    expect(new URL(page.url()).pathname).toBe("/photos/42");

    // Sanity: a hard refresh still routes to the direct page, mirroring the
    // final assertion in the Next.js reference test.
    await page.reload();
    await waitForAppRouterHydration(page);
    await expect(page.locator('[data-testid="photo-page"]')).toBeVisible();
    await expect(page.locator('[data-testid="photo-modal"]')).not.toBeVisible();
  });

  test("revalidating server action from dynamic intercepted modal returns a result", async ({
    page,
  }) => {
    // Ported from Next.js: test/e2e/app-dir/dynamic-interception-route-revalidate/dynamic-interception-route-revalidate.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/dynamic-interception-route-revalidate/dynamic-interception-route-revalidate.test.ts
    await page.goto(`${BASE}/dynamic-interception-revalidate/en`);
    await waitForAppRouterHydration(page);

    await page.click("[href='/dynamic-interception-revalidate/en/photos/1/view']");
    await expect(page.locator("#dynamic-interception-revalidate-intercepted")).toBeVisible();
    await expect(page.locator("h2")).toHaveText("Photo Id: 1");

    const actionRequest = page.waitForRequest((request) =>
      isAppRouterServerActionRequestForPath(
        request,
        "/dynamic-interception-revalidate/en/photos/1/view",
      ),
    );
    await page.click("#dynamic-interception-revalidate-button");
    expect((await actionRequest).headers()["x-vinext-interception-context"]).toBe(
      "/dynamic-interception-revalidate/en",
    );
    await expect(page.locator("#dynamic-interception-revalidate-loading")).toBeVisible();
    await expect(page.locator("#dynamic-interception-revalidate-result")).toHaveText("Result: 0");

    await expect(page.locator("#dynamic-interception-revalidate-intercepted")).toBeVisible();
    await page.reload();
    await waitForAppRouterHydration(page);
    await expect(page.locator("#dynamic-interception-revalidate-intercepted")).not.toBeVisible();
    await expect(page.locator("#dynamic-interception-revalidate-full")).toBeVisible();
  });

  test("sibling (..) intercepted navigation mounts the modal slot", async ({ page }) => {
    // Ported from the sibling-interception behavior covered by Next.js:
    // test/e2e/app-dir/parallel-routes-and-interception/parallel-routes-and-interception.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/parallel-routes-and-interception/parallel-routes-and-interception.test.ts
    await page.goto(`${BASE}/sibling-source`);
    await waitForAppRouterHydration(page);

    await page.click("#sibling-target-42-link");

    await page.waitForURL(`${BASE}/sibling-target/42`);
    await expect(page.locator('[data-testid="sibling-source-page"]')).toBeVisible();
    await expect(page.locator('[data-testid="sibling-target-modal"]')).toBeVisible();
    await expect(page.locator('[data-testid="sibling-target-modal-id"]')).toContainText(
      "target-id:42",
    );
    await expect(page.locator('[data-testid="sibling-target-page"]')).not.toBeVisible();
  });

  test("top-level sibling (..) film navigation mounts the modal slot", async ({ page }) => {
    await page.goto(`${BASE}/top`);
    await waitForAppRouterHydration(page);

    await page.click("#godfather-film-link");

    await page.waitForURL(`${BASE}/film/tt0068646-the-godfather-1972`);
    await expect(page.locator('[data-testid="top-page"]')).toBeVisible();
    await expect(page.locator("h1")).toContainText("Top 1000");
    await expect(page.locator('[data-testid="film-panel"]')).toBeVisible();
    await expect(page.locator('[data-testid="film-panel-id"]')).toContainText(
      "tt0068646-the-godfather-1972",
    );
    await expect(page.locator('[data-testid="detail-page"]')).not.toBeVisible();
  });

  test("sibling (..) modal preserves source content in a parallel feed slot", async ({ page }) => {
    // Ported from Next.js: test/e2e/app-dir/parallel-routes-and-interception/app/(group)/intercepting-parallel-modal
    // https://github.com/vercel/next.js/tree/canary/test/e2e/app-dir/parallel-routes-and-interception/app/(group)/intercepting-parallel-modal
    await page.goto(`${BASE}/parallel-sibling-modal/vercel`);
    await waitForAppRouterHydration(page);

    await page.click("#parallel-photo-42-link");

    await page.waitForURL(`${BASE}/parallel-sibling-modal/photo/42`);
    await expect(page.locator('[data-testid="parallel-feed-page"]')).toContainText(
      "Feed for vercel",
    );
    await expect(page.locator('[data-testid="parallel-photo-modal"]')).toHaveText("Photo MODAL 42");
    await expect(page.locator('[data-testid="parallel-photo-page"]')).not.toBeVisible();
  });

  test("direct navigation to slot-only parallel source route renders feed slot", async ({
    page,
  }) => {
    await page.goto(`${BASE}/parallel-sibling-modal/vercel`);

    await expect(page.locator('[data-testid="parallel-sibling-layout"]')).toBeVisible();
    await expect(page.locator('[data-testid="parallel-feed-page"]')).toContainText(
      "Feed for vercel",
    );
    await expect(page.locator('[data-testid="parallel-modal-default"]')).toBeVisible();
    await expect(page.locator('[data-testid="parallel-photo-modal"]')).not.toBeVisible();
    await expect(page.locator('[data-testid="parallel-photo-page"]')).not.toBeVisible();
  });

  test("back then forward restores intercepted modal view", async ({ page }) => {
    await page.goto(`${BASE}/feed`);
    await waitForAppRouterHydration(page);
    await fillFeedSourceState(page);

    await page.click("#feed-photo-42-link");
    await expect(page.locator('[data-testid="photo-modal"]')).toBeVisible();
    await expect(page.locator('[data-testid="feed-page"]')).toBeVisible();
    await expectFeedSourceState(page);

    await page.goBack();
    await expect(page.locator('[data-testid="photo-modal"]')).not.toBeVisible();
    await expect(page.locator('[data-testid="feed-page"]')).toBeVisible();
    await expectFeedSourceState(page);

    await page.goForward();
    await expect(page.locator('[data-testid="photo-modal"]')).toBeVisible();
    await expect(page.locator('[data-testid="feed-page"]')).toBeVisible();
    await expectFeedSourceState(page);
    await expect(page.locator('[data-testid="photo-page"]')).not.toBeVisible();
  });
});

test.describe("Route Segment Config", () => {
  test("force-dynamic page returns no-store Cache-Control", async ({ page }) => {
    const response = await page.goto(`${BASE}/dynamic-test`);
    const headers = response?.headers();
    expect(headers?.["cache-control"]).toContain("no-store");
    await expect(page.locator('[data-testid="dynamic-test-page"]')).toBeVisible();
  });

  test("dynamicParams=false returns 404 for unknown params", async ({ page }) => {
    const response = await page.goto(`${BASE}/products/999`);
    expect(response?.status()).toBe(404);
  });

  test("dynamicParams=false allows known params", async ({ page }) => {
    await page.goto(`${BASE}/products/1`);
    await expect(page.locator('[data-testid="product-page"]')).toBeVisible();
  });
});

test.describe("Template", () => {
  test("root template wraps all pages", async ({ page }) => {
    await page.goto(`${BASE}/`);
    await expect(page.locator('[data-testid="root-template"]')).toBeVisible();
  });

  test("root template is present on sub-pages", async ({ page }) => {
    await page.goto(`${BASE}/about`);
    await expect(page.locator('[data-testid="root-template"]')).toBeVisible();
  });
});

test.describe("Viewport Metadata", () => {
  test("viewport exports render as meta tags", async ({ page }) => {
    await page.goto(`${BASE}/metadata-test`);

    // Theme color should be rendered
    const themeColor = page.locator('meta[name="theme-color"]');
    await expect(themeColor).toHaveAttribute("content", "#0070f3");

    // Color scheme should be rendered
    const colorScheme = page.locator('meta[name="color-scheme"]');
    await expect(colorScheme).toHaveAttribute("content", "light dark");
  });
});

test.describe("Shallow Routing (history.pushState/replaceState)", () => {
  // Other app-router specs edit app-basic files on this shared dev server. An
  // unrelated rsc:update landing mid-test re-renders the shallow URL's shared
  // history tree, so keep these history tests off the Vite HMR socket.
  test.beforeEach(async ({ page }) => {
    await page.routeWebSocket("**", () => {});
  });

  // Ported from Next.js: test/e2e/app-dir/shallow-routing/shallow-routing.test.ts
  // ("a component that suspends on data for the new URL", vercel/next.js#99612)
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/shallow-routing/shallow-routing.test.ts
  // The router applies the URL as a Transition, so React keeps showing the
  // current content until the new content is ready. If it showed the Suspense
  // fallback instead, the input would be hidden and lose focus.
  test.describe("a component that suspends on data for the new URL", () => {
    async function expectInputToKeepFocus(page: Page, value: string) {
      await expect(page.locator("#input")).toHaveValue(value);
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("input");
    }

    test("keeps showing the current content on replaceState", async ({ page }) => {
      await page.goto(`${BASE}/shallow-test/suspends-on-search-params`);
      await waitForAppRouterHydration(page);
      // Each keystroke writes the URL with replaceState.
      await page.locator("#input").pressSequentially("abc");
      await expect(page.locator("#loaded")).toHaveText("abc");
      await expectInputToKeepFocus(page, "abc");
    });

    test("keeps showing the current content on pushState", async ({ page }) => {
      await page.goto(`${BASE}/shallow-test/suspends-on-search-params`);
      await waitForAppRouterHydration(page);
      await page.locator("#input").click();
      // Enter writes the URL with pushState.
      await page.keyboard.press("Enter");
      await expect(page.locator("#loaded")).toHaveText("pushed");
      await expectInputToKeepFocus(page, "");
    });

    test("keeps showing the current content when a state-only write follows", async ({ page }) => {
      await page.goto(`${BASE}/shallow-test/suspends-on-search-params`);
      await waitForAppRouterHydration(page);
      await page.locator("#input").click();
      // A write with no URL changes nothing the router renders, so the URL
      // still rendering from the first write keeps rendering in its Transition.
      const showedFallback = await page.evaluate(async () => {
        let fallback = false;
        const observer = new MutationObserver(() => {
          if (document.body.textContent?.includes("Loading...")) fallback = true;
        });
        observer.observe(document.body, { characterData: true, childList: true, subtree: true });
        window.history.replaceState(null, "", "?q=slow");
        window.history.replaceState({ meta: true }, "");
        await new Promise((resolve) => setTimeout(resolve, 500));
        observer.disconnect();
        return fallback;
      });
      expect(showedFallback).toBe(false);
      await expect(page.locator("#loaded")).toHaveText("slow");
      await expectInputToKeepFocus(page, "");
    });

    test("keeps showing the current content when a hash-only navigation follows", async ({
      page,
    }) => {
      await page.goto(`${BASE}/shallow-test/suspends-on-search-params`);
      await waitForAppRouterHydration(page);
      await page.locator("#input").click();
      const showedFallback = await page.evaluate(async () => {
        const router = window.next?.router;
        if (!router) throw new Error("window.next.router is not installed");
        let fallback = false;
        const observer = new MutationObserver(() => {
          if (document.body.textContent?.includes("Loading...")) fallback = true;
        });
        observer.observe(document.body, { characterData: true, childList: true, subtree: true });
        window.history.replaceState(null, "", "?q=hash");
        // Changes only the hash, so the URL above keeps rendering.
        void router.push("#target", { scroll: false });
        await new Promise((resolve) => setTimeout(resolve, 500));
        observer.disconnect();
        return fallback;
      });
      expect(showedFallback).toBe(false);
      await expect(page.locator("#loaded")).toHaveText("hash");
      await expect(page).toHaveURL(`${BASE}/shallow-test/suspends-on-search-params?q=hash#target`);
      await expectInputToKeepFocus(page, "");
    });

    // Next.js' traverse() restores the entry's URL in a Transition started
    // during popstate, which React renders synchronously, so URL data that
    // hasn't loaded shows its fallback there. The traversal still lands on the
    // entry's URL and renders it.
    test("renders the entry's URL when a hash-only navigation is traversed back", async ({
      page,
    }) => {
      await page.goto(`${BASE}/shallow-test/suspends-on-search-params`);
      await waitForAppRouterHydration(page);
      await page.evaluate(() => {
        const router = window.next?.router;
        if (!router) throw new Error("window.next.router is not installed");
        // Still loading when the traversal below lands.
        window.history.replaceState(null, "", "?q=slow-back");
        void router.push("#target", { scroll: false });
        // Back to the entry the first write replaced: only the hash changes.
        window.history.back();
      });
      await expect(page).toHaveURL(`${BASE}/shallow-test/suspends-on-search-params?q=slow-back`);
      await expect(page.locator("#loaded")).toHaveText("slow-back");
    });

    test("renders the entry's URL when a traversal lands on an earlier write", async ({ page }) => {
      await page.goto(`${BASE}/shallow-test/suspends-on-search-params`);
      await waitForAppRouterHydration(page);
      await page.evaluate(() => {
        // Both still loading when the traversal lands on the first.
        window.history.pushState(null, "", "?q=slow-1");
        window.history.pushState(null, "", "?q=slow-2");
        window.history.back();
      });
      await expect(page).toHaveURL(`${BASE}/shallow-test/suspends-on-search-params?q=slow-1`);
      await expect(page.locator("#loaded")).toHaveText("slow-1");
    });

    test("keeps showing the current content when the write discards a pending navigation", async ({
      page,
    }) => {
      await page.goto(`${BASE}/shallow-test/suspends-on-search-params`);
      await waitForAppRouterHydration(page);
      await page.locator("#input").click();
      await page.evaluate(() => {
        const router = window.next?.router;
        if (!router) throw new Error("window.next.router is not installed");
        // Its render suspends for 3s.
        void router.push("/shallow-test/params/slow");
      });
      await page.waitForTimeout(500);
      const showedFallback = await page.evaluate(async () => {
        let fallback = false;
        const observer = new MutationObserver(() => {
          if (document.body.textContent?.includes("Loading...")) fallback = true;
        });
        observer.observe(document.body, { characterData: true, childList: true, subtree: true });
        window.history.replaceState(null, "", "?q=slow-discard");
        await new Promise((resolve) => setTimeout(resolve, 1500));
        observer.disconnect();
        return fallback;
      });
      expect(showedFallback).toBe(false);
      await expect(page.locator("#loaded")).toHaveText("slow-discard");
      await expect(page).toHaveURL(`${BASE}/shallow-test/suspends-on-search-params?q=slow-discard`);
      await expectInputToKeepFocus(page, "");
    });

    test("keeps showing the current content when a Server Action's commit runs a cleanup that writes the URL", async ({
      page,
    }) => {
      await page.goto(`${BASE}/shallow-test/action-cleanup`);
      await waitForAppRouterHydration(page);
      await expect(page.getByTestId("action-cleanup-writer")).toBeVisible();
      await page.evaluate(() => {
        const observer = new MutationObserver(() => {
          if (document.body.textContent?.includes("Loading...")) {
            (window as Window & { __showedFallback?: boolean }).__showedFallback = true;
          }
        });
        observer.observe(document.body, { characterData: true, childList: true, subtree: true });
      });
      await page.getByTestId("action-cleanup-submit").click();
      await expect(page).toHaveURL(`${BASE}/shallow-test/action-cleanup?q=cleanup`);
      await expect(page.getByTestId("action-cleanup-loaded")).toHaveText("cleanup");
      expect(
        await page.evaluate(
          () => (window as Window & { __showedFallback?: boolean }).__showedFallback === true,
        ),
      ).toBe(false);
    });

    test("keeps showing the current content when the previous page's cleanup writes the URL", async ({
      page,
    }) => {
      await page.goto(`${BASE}/shallow-test/cleanup-write`);
      await waitForAppRouterHydration(page);
      await page.evaluate(() => {
        const observer = new MutationObserver(() => {
          if (document.body.textContent?.includes("Loading...")) {
            (window as Window & { __showedFallback?: boolean }).__showedFallback = true;
          }
        });
        observer.observe(document.body, { characterData: true, childList: true, subtree: true });
      });
      // The page's layout effect cleanup writes `?q=cleanup` while the
      // navigation away from it commits.
      await page.getByTestId("cleanup-write-link").click();
      await expect(page).toHaveURL(`${BASE}/shallow-test/suspends-on-search-params?q=cleanup`);
      await expect(page.locator("#loaded")).toHaveText("cleanup");
      expect(
        await page.evaluate(
          () => (window as Window & { __showedFallback?: boolean }).__showedFallback === true,
        ),
      ).toBe(false);
    });
  });

  test("a shallow replaceState that discards a pending navigation keeps the visible params", async ({
    page,
  }) => {
    await page.goto(`${BASE}/shallow-test/params/a`);
    await waitForAppRouterHydration(page);
    // The navigation's render suspends for 3s on the destination's content.
    await page.getByTestId("params-slow").click();
    await page.waitForTimeout(500);
    await page.evaluate(() => {
      window.history.replaceState(null, "", "?x=1");
    });
    await expect(page).toHaveURL(`${BASE}/shallow-test/params/a?x=1`);
    // Past the point the discarded navigation would have committed.
    await page.waitForTimeout(3500);
    await expect(page.getByTestId("params-id")).toHaveText("id: a");
    const log = await page.evaluate(
      () => (window as Window & { __shallowParamsLog?: string[] }).__shallowParamsLog ?? [],
    );
    expect(log.length).toBeGreaterThan(1);
    for (const entry of log) expect(entry).toBe("a");
  });

  test("a shallow replaceState of the current URL keeps the searchParams object", async ({
    page,
  }) => {
    // Next.js memoizes useSearchParams() by the canonical URL, so a write that
    // keeps it keeps the object, and effects that depend on it don't run.
    await page.goto(`${BASE}/shallow-test/traversal-log`);
    await waitForAppRouterHydration(page);
    await page.getByTestId("traversal-push").click();
    await expect(page.getByTestId("traversal-search")).toHaveText("search: q=1");
    const readEffects = () =>
      page.evaluate(
        () =>
          (window as Window & { __shallowSearchParamsEffects?: number })
            .__shallowSearchParamsEffects ?? 0,
      );
    const effects = await readEffects();
    await page.evaluate(async () => {
      window.history.replaceState(null, "", window.location.href);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await page.getByTestId("traversal-rerender").click();
    await expect(page.getByTestId("traversal-rerender")).toHaveText("rerender 1");
    expect(await readEffects()).toBe(effects);
    await expect(page.getByTestId("traversal-search")).toHaveText("search: q=1");
  });

  test("a page re-rendered during a navigation after a traversal back past a shallow pushState reads its own URL", async ({
    page,
  }) => {
    await page.goto(`${BASE}/shallow-test/traversal-log`);
    await waitForAppRouterHydration(page);
    await page.getByTestId("traversal-push").click();
    await expect(page.getByTestId("traversal-search")).toHaveText("search: q=1");
    // Both entries show the same tree, so the traversal only changes the URL.
    await page.goBack();
    await expect(page).toHaveURL(`${BASE}/shallow-test/traversal-log`);
    await expect(page.getByTestId("traversal-search")).toHaveText("search: ");
    await page.evaluate(() => {
      (window as Window & { __shallowTraversalLog?: string[] }).__shallowTraversalLog = [];
    });
    // A navigation still rendering, then an urgent re-render of this page.
    await page.getByTestId("traversal-slow").click();
    await page.getByTestId("traversal-rerender").click();
    await expect(page.getByTestId("traversal-rerender")).toHaveText("rerender 1");
    const log = await page.evaluate(
      () => (window as Window & { __shallowTraversalLog?: string[] }).__shallowTraversalLog ?? [],
    );
    expect(log.length).toBeGreaterThan(0);
    for (const entry of log) expect(entry).toBe("|");
  });

  test("a traversal back past a shallow pushState renders the entry's own URL", async ({
    page,
  }) => {
    await page.goto(`${BASE}/shallow-test/traversal-log`);
    await waitForAppRouterHydration(page);
    await page.getByTestId("traversal-push").click();
    await expect(page.getByTestId("traversal-search")).toHaveText("search: q=1");
    await page.getByTestId("traversal-away").click();
    await expect(page).toHaveURL(`${BASE}/shallow-test`);
    await page.evaluate(() => {
      (window as Window & { __shallowTraversalLog?: string[] }).__shallowTraversalLog = [];
    });
    // Back past the pushed entry, to the one it was written over: both show
    // the same tree, but this entry has no query.
    await page.evaluate(() => window.history.go(-2));
    await expect(page).toHaveURL(`${BASE}/shallow-test/traversal-log`);
    await expect(page.getByTestId("traversal-search")).toHaveText("search: ");
    // Every commit of that traversal renders the URL the browser shows.
    const log = await page.evaluate(
      () => (window as Window & { __shallowTraversalLog?: string[] }).__shallowTraversalLog ?? [],
    );
    expect(log.length).toBeGreaterThan(0);
    for (const entry of log) expect(entry).toBe("|");
  });

  test("pushState updates useSearchParams", async ({ page }) => {
    await page.goto(`${BASE}/shallow-test`);

    await waitForAppRouterHydration(page);

    // Initially no search params
    await expect(page.locator('[data-testid="search"]')).toHaveText("search: ");

    // Click pushState button to set filter=active
    await page.locator('[data-testid="push-filter"]').click({ noWaitAfter: true });

    // useSearchParams should react to the URL change
    await expect(page.locator('[data-testid="search"]')).toHaveText("search: filter=active", {
      timeout: 10_000,
    });

    // URL should be updated
    await expect
      .poll(() => page.url(), { timeout: 10_000 })
      .toContain("/shallow-test?filter=active");
  });

  test("replaceState updates useSearchParams without adding history entry", async ({ page }) => {
    await page.goto(`${BASE}/shallow-test`);

    await waitForAppRouterHydration(page);

    // Replace with sort=name
    await page.locator('[data-testid="replace-sort"]').click({ noWaitAfter: true });

    await expect(page.locator('[data-testid="search"]')).toHaveText("search: sort=name", {
      timeout: 10_000,
    });

    // Going back should go to the page before /shallow-test (not to /shallow-test without params)
    // because replaceState replaces the current entry
    await expect.poll(() => page.url(), { timeout: 10_000 }).toContain("/shallow-test?sort=name");
  });

  test("pushState updates usePathname", async ({ page }) => {
    await page.goto(`${BASE}/shallow-test`);

    await waitForAppRouterHydration(page);

    // Initial pathname
    await expect(page.locator('[data-testid="pathname"]')).toHaveText("pathname: /shallow-test");

    // Push new path
    await page.locator('[data-testid="push-path"]').click({ noWaitAfter: true });

    // usePathname should update
    await expect(page.locator('[data-testid="pathname"]')).toHaveText(
      "pathname: /shallow-test/sub",
      { timeout: 10_000 },
    );
  });

  // Ported from Next.js:
  // test/e2e/app-dir/shallow-routing/shallow-routing.test.ts
  // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/shallow-routing/shallow-routing.test.ts
  test("pushState pathname is restored across back and forward", async ({ page }) => {
    await page.goto(`${BASE}/shallow-test`);
    await waitForAppRouterHydration(page);

    await page.locator('[data-testid="push-path"]').click({ noWaitAfter: true });
    await expect(page.locator('[data-testid="pathname"]')).toHaveText(
      "pathname: /shallow-test/sub",
    );

    await page.goBack();
    await expect(page.locator('[data-testid="pathname"]')).toHaveText("pathname: /shallow-test");

    await page.goForward();
    await expect(page.locator('[data-testid="pathname"]')).toHaveText(
      "pathname: /shallow-test/sub",
    );
  });

  test("pushState entry restores its copied tree after a later app navigation", async ({
    page,
  }) => {
    await page.goto(`${BASE}/shallow-test`);
    await waitForAppRouterHydration(page);

    await page.locator('[data-testid="push-path"]').click({ noWaitAfter: true });
    await page.evaluate(() => {
      const router = window.next?.router;
      if (!router) throw new Error("window.next.router is not installed");
      void router.push("/about");
    });
    await expect(page.getByRole("heading", { name: "About" })).toBeVisible();

    await page.goBack();
    await expect(page.getByRole("heading", { name: "Shallow Routing Test" })).toBeVisible();
    await expect(page.locator('[data-testid="pathname"]')).toHaveText(
      "pathname: /shallow-test/sub",
    );

    await page.goForward();
    await expect(page.getByRole("heading", { name: "About" })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("heading", { name: "Shallow Routing Test" })).toBeVisible();
    await expect(page.locator('[data-testid="pathname"]')).toHaveText(
      "pathname: /shallow-test/sub",
    );
  });

  test("pushState entry survives a same-index app replace", async ({ page }) => {
    await page.goto(`${BASE}/shallow-test`);
    await waitForAppRouterHydration(page);

    await page.locator('[data-testid="push-path"]').click({ noWaitAfter: true });
    await page.goBack();
    await page.evaluate(() => {
      const router = window.next?.router;
      if (!router) throw new Error("window.next.router is not installed");
      void router.replace("/about");
    });
    await expect(page.getByRole("heading", { name: "About" })).toBeVisible();

    await page.goForward();
    await expect(page.getByRole("heading", { name: "Shallow Routing Test" })).toBeVisible();
    await expect(page.locator('[data-testid="pathname"]')).toHaveText(
      "pathname: /shallow-test/sub",
    );
  });

  test("same-URL app replace detaches one shared pushState tree", async ({ page }) => {
    await page.goto(`${BASE}/shallow-test`);
    await waitForAppRouterHydration(page);

    await page.evaluate(() => {
      window.history.pushState(null, "", "/external-one");
      window.history.pushState(null, "", "/about");
      const router = window.next?.router;
      if (!router) throw new Error("window.next.router is not installed");
      void router.replace("/about");
    });
    await expect(page.getByRole("heading", { name: "About" })).toBeVisible();

    await page.goBack();
    await expect(page).toHaveURL(/\/external-one$/);
    await expect(page.getByRole("heading", { name: "Shallow Routing Test" })).toBeVisible();
    await expect(page.locator('[data-testid="pathname"]')).toHaveText("pathname: /external-one");
  });

  test("hash navigation retains a pushState entry's copied tree", async ({ page }) => {
    await page.goto(`${BASE}/shallow-test`);
    await waitForAppRouterHydration(page);

    await page.locator('[data-testid="push-path"]').click({ noWaitAfter: true });
    await page.evaluate(() => {
      const router = window.next?.router;
      if (!router) throw new Error("window.next.router is not installed");
      void router.push("#content");
    });
    await expect(page).toHaveURL(/\/shallow-test\/sub#content$/);
    await page.evaluate(() => {
      const router = window.next?.router;
      if (!router) throw new Error("window.next.router is not installed");
      void router.push("/about");
    });
    await expect(page.getByRole("heading", { name: "About" })).toBeVisible();

    await page.goBack();
    await expect(page.getByRole("heading", { name: "Shallow Routing Test" })).toBeVisible();
    await expect(page.locator('[data-testid="pathname"]')).toHaveText(
      "pathname: /shallow-test/sub",
    );
  });

  test("pushState restores the exact copied tree when BFCache identities are reused", async ({
    page,
  }) => {
    await page.goto(`${BASE}/search?q=one`);
    await waitForAppRouterHydration(page);
    await expect(page.locator("#search-result")).toHaveText("Results for: one");

    await page.evaluate(() => {
      window.history.pushState(null, "", "/external?q=ext");
    });
    await page.goBack();
    await page.evaluate(() => {
      const router = window.next?.router;
      if (!router) throw new Error("window.next.router is not installed");
      void router.replace("/search?q=two");
    });
    await expect(page.locator("#search-result")).toHaveText("Results for: two");

    await page.goForward();
    await expect(page).toHaveURL(/\/external\?q=ext$/);
    await expect(page.locator("#search-result")).toHaveText("Results for: one");
  });

  test("same-URL forward restores a different external copied tree", async ({ page }) => {
    await page.goto(`${BASE}/search?q=one`);
    await waitForAppRouterHydration(page);
    await expect(page.locator("#search-result")).toHaveText("Results for: one");

    await page.evaluate(() => {
      window.history.pushState(null, "", "/search?q=two");
    });
    await page.goBack();
    await page.evaluate(() => {
      const router = window.next?.router;
      if (!router) throw new Error("window.next.router is not installed");
      void router.replace("/search?q=two");
    });
    await expect(page.locator("#search-result")).toHaveText("Results for: two");

    await page.goForward();
    await expect(page).toHaveURL(/\/search\?q=two$/);
    await expect(page.locator("#search-result")).toHaveText("Results for: one");
  });

  // Ported and strengthened from Next.js:
  // test/e2e/app-dir/shallow-routing/shallow-routing.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/shallow-routing/shallow-routing.test.ts
  test("pushState branch after Back keeps usePathname synchronized", async ({ page }) => {
    await page.goto(`${BASE}/shallow-test`);
    await waitForAppRouterHydration(page);
    const pathname = page.locator('[data-testid="pathname"]');

    await page.evaluate(() => window.history.pushState(null, "", "/a"));
    await expect(pathname).toHaveText("pathname: /a");
    await page.evaluate(() => window.history.pushState(null, "", "/b"));
    await expect(pathname).toHaveText("pathname: /b");

    await page.goBack();
    await expect(pathname).toHaveText("pathname: /a");
    await page.evaluate(() => window.history.pushState(null, "", "/"));
    await expect(pathname).toHaveText("pathname: /");

    await page.goBack();
    await expect(pathname).toHaveText("pathname: /a");
    await page.goBack();
    await expect(pathname).toHaveText("pathname: /shallow-test");
    await page.goForward();
    await expect(pathname).toHaveText("pathname: /a");
  });

  test("multi-entry traversal restores a shallow tree at the same URL", async ({ page }) => {
    await page.goto(`${BASE}/shallow-test`);
    await waitForAppRouterHydration(page);

    // Keep the shallow-test tree under /about, then render /about normally via
    // an intermediate route. The traversal lands on the same visible URL but
    // must restore the older entry's shallow-test tree.
    await page.evaluate(() => window.history.pushState(null, "", "/about"));
    await expect(page.locator('[data-testid="pathname"]')).toHaveText("pathname: /about");
    await page.evaluate(() => {
      const router = window.next?.router;
      if (!router) throw new Error("window.next.router is not installed");
      void router.push("/");
    });
    await expect(page.getByRole("heading", { name: "Welcome to App Router" })).toBeVisible();
    await page.evaluate(() => {
      const router = window.next?.router;
      if (!router) throw new Error("window.next.router is not installed");
      void router.push("/about");
    });
    await expect(page.locator("h1#app-page")).toHaveText("About");

    await page.evaluate(() => window.history.go(-2));
    await expect(page).toHaveURL(/\/about$/);
    await expect(page.getByRole("heading", { name: "Shallow Routing Test" })).toBeVisible();
    await expect(page.locator('[data-testid="pathname"]')).toHaveText("pathname: /about");
  });

  test("replaceState entry renders its own page after a reload", async ({ page }) => {
    await page.goto(`${BASE}/shallow-test`);
    await waitForAppRouterHydration(page);

    // The entry's copied tree lived in the first document's memory. A new
    // document must render the entry's URL instead of its own current tree.
    await page.evaluate(() => window.history.replaceState(null, "", "/shallow-test?sort=name"));
    await page.evaluate(() => {
      const router = window.next?.router;
      if (!router) throw new Error("window.next.router is not installed");
      void router.push("/about");
    });
    await expect(page.locator("h1#app-page")).toHaveText("About");

    await page.reload();
    await waitForAppRouterHydration(page);
    await expect(page.locator("h1#app-page")).toHaveText("About");

    await page.goBack();
    await expect(page).toHaveURL(`${BASE}/shallow-test?sort=name`);
    await expect(page.getByRole("heading", { name: "Shallow Routing Test" })).toBeVisible();
    await expect(page.locator('[data-testid="search"]')).toHaveText("search: sort=name");
  });

  test("pushState entry keeps its copied tree across router refresh", async ({ page }) => {
    await page.goto(`${BASE}/nextjs-compat/refresh-test`);
    await waitForAppRouterHydration(page);
    const initialTime = await page.locator("#time").textContent();
    expect(initialTime).toBeTruthy();

    await page.evaluate(() => {
      window.history.pushState(null, "", "/external-refresh-copy");
    });
    await page.goBack();

    await page.evaluate(() => {
      const router = window.next?.router;
      if (!router || !("refresh" in router)) {
        throw new Error("window.next App Router is not installed");
      }
      router.refresh();
    });
    await expect(page.locator("#time")).not.toHaveText(initialTime!);
    const refreshedTime = await page.locator("#time").textContent();
    expect(refreshedTime).toBeTruthy();

    await page.goForward();
    await expect(page).toHaveURL(/\/external-refresh-copy$/);
    await expect(page.locator("#time")).toHaveText(refreshedTime!);
  });

  test("replaceState from a destination layout effect lands on the destination entry", async ({
    page,
  }) => {
    // Next.js writes the navigation URL in an insertion effect, before the
    // destination's layout effects, so their relative history writes resolve
    // against and replace the destination entry (verified against next@16.2.7).
    await page.goto(`${BASE}/shallow-test`);
    await waitForAppRouterHydration(page);
    const initialLength = await page.evaluate(() => window.history.length);

    await page.locator('[data-testid="on-mount-link"]').click();
    await expect(page.locator('[data-testid="on-mount-search"]')).toHaveText("search: x=1");
    await expect(page).toHaveURL(`${BASE}/shallow-test/on-mount?x=1`);
    expect(await page.evaluate(() => window.history.length)).toBe(initialLength + 1);

    await page.goBack();
    await expect(page).toHaveURL(`${BASE}/shallow-test`);
    await expect(page.locator('[data-testid="search"]')).toHaveText("search: ");
  });

  test.fixme("multiple pushState calls update search params correctly", async ({ page }) => {
    await page.goto(`${BASE}/shallow-test`);

    await page.waitForFunction(
      () => typeof (window as any).__VINEXT_RSC_ROOT__ !== "undefined",
      null,
      { timeout: 10000 },
    );

    // Push filter, then combined
    await page.locator('[data-testid="push-filter"]').click({ noWaitAfter: true });
    await expect(page.locator('[data-testid="search"]')).toHaveText("search: filter=active", {
      timeout: 10_000,
    });

    await page.locator('[data-testid="push-combined"]').click({ noWaitAfter: true });
    await expect(page.locator('[data-testid="search"]')).toHaveText("search: a=1&b=2", {
      timeout: 10_000,
    });

    // Go back should restore previous state
    await page.goBack();
    await expect(page.locator('[data-testid="search"]')).toHaveText("search: filter=active", {
      timeout: 10_000,
    });
  });
});
