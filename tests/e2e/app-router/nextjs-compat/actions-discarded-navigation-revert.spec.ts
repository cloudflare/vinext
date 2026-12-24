/**
 * Next.js Compat E2E: actions-discarded-navigation-revert
 *
 * Ported from Next.js: test/e2e/app-dir/actions-discarded-navigation-revert/actions-discarded-navigation-revert.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/actions-discarded-navigation-revert/actions-discarded-navigation-revert.test.ts
 *
 * Server Actions run one at a time through the router's action queue. A
 * navigation discards the action in flight and takes its place, and actions
 * dispatched meanwhile wait until the navigation finishes. The upstream test
 * withholds responses with `router-act`; here `page.route` holds them, and an
 * "act(..., 'no-requests')" scope is a window in which no action request may
 * start.
 */

import { test, expect, type Page, type Request, type Route } from "@playwright/test";
import { isAppRouterRscRequestForPath, waitForAppRouterHydration } from "../../helpers";

const BASE = "http://localhost:4174";
const ORIGIN = "/nextjs-compat/action-queue";
const DEST = "/nextjs-compat/action-queue/dest";
// How long a "no-requests" scope waits for a request that must not start.
const NO_REQUEST_WINDOW_MS = 750;

function isServerActionRequest(request: Request): boolean {
  return request.method() === "POST" && request.headers()["next-action"] !== undefined;
}

type HeldRequest = { release(): void };

/**
 * Holds the next Server Action request, or the next RSC request for the
 * destination page, until it is released, and records every action request.
 */
async function createRequestGate(page: Page) {
  const actionRequests: Request[] = [];
  const waiters: Array<{
    matches(request: Request): boolean;
    resolve(held: HeldRequest): void;
  }> = [];

  await page.route(
    (url) => url.pathname.startsWith(ORIGIN),
    async (route: Route) => {
      const request = route.request();
      if (isServerActionRequest(request)) actionRequests.push(request);
      const waiterIndex = waiters.findIndex((waiter) => waiter.matches(request));
      if (waiterIndex === -1) return route.continue();
      const [waiter] = waiters.splice(waiterIndex, 1);
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      waiter.resolve({ release });
      await released;
      return route.continue();
    },
  );

  function hold(matches: (request: Request) => boolean): Promise<HeldRequest> {
    return new Promise((resolve) => waiters.push({ matches, resolve }));
  }

  return {
    actionRequests,
    holdNextAction: () => hold(isServerActionRequest),
    holdNextNavigation: () =>
      hold((request) => request.method() === "GET" && isAppRouterRscRequestForPath(request, DEST)),
  };
}

type RequestGate = Awaited<ReturnType<typeof createRequestGate>>;

async function openOrigin(page: Page): Promise<{ gate: RequestGate; initialRender: string }> {
  await page.goto(`${BASE}${ORIGIN}`);
  await expect(page.locator("#origin")).toHaveText("Origin page");
  await waitForAppRouterHydration(page);
  // data-render counts how many times the client received new data for the
  // layout. Navigations preserve the layout, so it only changes when the
  // router refreshes.
  await expect(page.locator("#stamp")).toHaveAttribute("data-render", "0");
  const initialRender = (await page.locator("#stamp").getAttribute("data-render")) ?? "";
  return { gate: await createRequestGate(page), initialRender };
}

async function expectNoNewActionRequest(page: Page, gate: RequestGate, run: () => Promise<void>) {
  const before = gate.actionRequests.length;
  await run();
  await page.waitForTimeout(NO_REQUEST_WINDOW_MS);
  expect(gate.actionRequests.length, "no action request may start in this scope").toBe(before);
}

async function expectOnDestination(page: Page) {
  expect(new URL(page.url()).pathname).toBe(DEST);
  await expect(page.locator("#dest")).toHaveText("Destination page");
}

test.describe("Next.js compat: discarded action settling while a navigation is pending (#86151)", () => {
  // Navigating while a server action is in flight discards that action: its
  // result is never applied. These tests cover the window where the discarded
  // action's response arrives while the navigation is still ongoing. The
  // navigation must not be reverted, and later actions must not run until it
  // finishes.
  async function interleave(page: Page, dispatchButton: string) {
    const { gate, initialRender } = await openOrigin(page);

    // Start server action A. Its request is withheld, so it stays in flight.
    const heldA = gate.holdNextAction();
    await page.click(`#${dispatchButton}`);
    const actionA = await heldA;
    await expect(page.locator("#status-a")).toHaveAttribute("data-status", "pending");

    // Start server action B. Actions run one at a time, so B waits for A and
    // no request is issued yet.
    await expectNoNewActionRequest(page, gate, async () => {
      await page.click("#dispatch-b");
      await expect(page.locator("#status-b")).toHaveAttribute("data-status", "pending");
    });

    // Navigate before A or B finished. This discards A. The navigation
    // response is withheld too, so the navigation is still ongoing when A's
    // response arrives below.
    const heldNavigation = gate.holdNextNavigation();
    await page.click("#go-dest");
    const navigation = await heldNavigation;

    // Deliver A's response mid-navigation (the moment under test), then the
    // navigation's. Only then may B run.
    actionA.release();
    await expect(page.locator("#status-a")).not.toHaveAttribute("data-status", "pending");
    expect(gate.actionRequests).toHaveLength(1);
    navigation.release();

    // B completing means all three operations have settled.
    await expect(page.locator("#status-b")).toHaveAttribute("data-status", "b-result");

    // If B ran too early, it saw the pre-navigation page. Running one more
    // action makes that visible: the URL would flip back to the origin here.
    await page.click("#dispatch-c");
    await expect(page.locator("#status-c")).toHaveAttribute("data-status", "c-result");

    await expectOnDestination(page);
    return { initialRender };
  }

  test("keeps the navigation when the discarded action resolves", async ({ page }) => {
    const { initialRender } = await interleave(page, "dispatch-resolve");

    // The discarded action didn't revalidate anything, so there must be no
    // refresh.
    await page.waitForTimeout(NO_REQUEST_WINDOW_MS);
    await expect(page.locator("#stamp")).toHaveAttribute("data-render", initialRender);
  });

  // Same scenario, but the discarded action fails.
  test("keeps the navigation when the discarded action rejects", async ({ page }) => {
    const { initialRender } = await interleave(page, "dispatch-reject");

    await expect(page.locator("#status-a")).toHaveAttribute("data-status", "rejected");
    await page.waitForTimeout(NO_REQUEST_WINDOW_MS);
    await expect(page.locator("#stamp")).toHaveAttribute("data-render", initialRender);
  });

  // An action can also be dispatched while the navigation is ongoing. It must
  // run once the navigation finishes.
  test("runs an action dispatched during the navigation once it finishes", async ({ page }) => {
    const { gate } = await openOrigin(page);

    const heldA = gate.holdNextAction();
    await page.click("#dispatch-resolve");
    const actionA = await heldA;

    // Navigate before A finished. This discards A. The navigation response is
    // withheld, so the navigation is still ongoing when B is dispatched.
    const heldNavigation = gate.holdNextNavigation();
    await page.click("#go-dest");
    const navigation = await heldNavigation;

    // Dispatch server action B while the navigation is ongoing. It must wait
    // for the navigation, so no request is issued yet.
    await expectNoNewActionRequest(page, gate, async () => {
      await page.click("#dispatch-b");
      await expect(page.locator("#status-b")).toHaveAttribute("data-status", "pending");
    });

    actionA.release();
    await expect(page.locator("#status-a")).toHaveAttribute("data-status", "a-result");
    expect(gate.actionRequests).toHaveLength(1);
    navigation.release();

    // B ran once the withheld responses were delivered.
    await expect(page.locator("#status-b")).toHaveAttribute("data-status", "b-result");
    await expectOnDestination(page);
  });

  // An action queued behind the navigation runs after it, and the state it
  // produces must also render: B revalidates here, so its settlement must
  // repaint the layout stamp without any further interaction.
  test("renders the state produced by an action that settles after the navigation", async ({
    page,
  }) => {
    const { gate, initialRender } = await openOrigin(page);

    const heldA = gate.holdNextAction();
    await page.click("#dispatch-resolve");
    const actionA = await heldA;

    // Start server action B, which revalidates. It queues behind A.
    await expectNoNewActionRequest(page, gate, async () => {
      await page.click("#dispatch-b-revalidate");
      await expect(page.locator("#status-b")).toHaveAttribute("data-status", "pending");
    });

    // Navigate before A or B finished. This discards A.
    const heldNavigation = gate.holdNextNavigation();
    await page.click("#go-dest");
    const navigation = await heldNavigation;

    actionA.release();
    await expect(page.locator("#status-a")).toHaveAttribute("data-status", "a-result");
    navigation.release();

    // B ran after the navigation and returned its result.
    await expect(page.locator("#status-b")).toHaveAttribute("data-status", "revalidated");

    // B revalidated, so the layout stamp it produced must render.
    await expect(page.locator("#stamp")).not.toHaveAttribute("data-render", initialRender);
    await expectOnDestination(page);
  });

  test("defers the refresh from a discarded revalidating action until the queue drains", async ({
    page,
  }) => {
    const { initialRender } = await interleave(page, "dispatch-revalidate");

    // The discarded action revalidated, so a refresh must still happen, after
    // everything else and without undoing the navigation.
    await expect(page.locator("#stamp")).not.toHaveAttribute("data-render", initialRender);
    await expectOnDestination(page);
  });
});

test.describe("Server Action queue", () => {
  // Not in the upstream suite, which only queues actions behind one a
  // navigation discards: without a navigation, B starts once A settles.
  test("a second action waits until the first one settles, then runs", async ({ page }) => {
    const { gate, initialRender } = await openOrigin(page);

    const heldA = gate.holdNextAction();
    await page.click("#dispatch-resolve");
    const actionA = await heldA;

    await expectNoNewActionRequest(page, gate, async () => {
      await page.click("#dispatch-b");
      await expect(page.locator("#status-b")).toHaveAttribute("data-status", "pending");
    });

    actionA.release();
    await expect(page.locator("#status-a")).toHaveAttribute("data-status", "a-result");
    await expect(page.locator("#status-b")).toHaveAttribute("data-status", "b-result");
    expect(gate.actionRequests).toHaveLength(2);
    expect(new URL(page.url()).pathname).toBe(ORIGIN);
    await expect(page.locator("#stamp")).toHaveAttribute("data-render", initialRender);
  });
  // Like Next.js, whose redirecting action keeps the head of the queue until
  // its reducer returns the redirect's state, B runs from the redirect
  // target, though A's caller already rejected.
  test("an action queued behind a redirecting action runs from the redirect target", async ({
    page,
  }) => {
    const { gate } = await openOrigin(page);

    const heldA = gate.holdNextAction();
    await page.click("#dispatch-redirect");
    const actionA = await heldA;

    await expectNoNewActionRequest(page, gate, async () => {
      await page.click("#dispatch-b");
      await expect(page.locator("#status-b")).toHaveAttribute("data-status", "pending");
    });

    actionA.release();
    await expect(page.locator("#status-a")).toHaveAttribute("data-status", "redirected");
    await expect(page.locator("#status-b")).toHaveAttribute("data-status", "b-result");
    expect(gate.actionRequests).toHaveLength(2);
    expect(new URL(gate.actionRequests[1].url()).pathname).toBe(DEST);
    await expectOnDestination(page);
  });

  // A raw history.pushState dispatches ACTION_RESTORE in Next.js, which
  // discards the action in flight: the state its reducer returns, here the
  // redirect's, is dropped. The caller still gets the redirect error.
  test("a shallow history.pushState discards the action in flight", async ({ page }) => {
    const { gate } = await openOrigin(page);

    const heldA = gate.holdNextAction();
    await page.click("#dispatch-redirect");
    const actionA = await heldA;

    await page.click("#shallow-push");
    await expect(page.locator("#search")).toHaveText("shallow=1");

    actionA.release();
    await expect(page.locator("#status-a")).toHaveAttribute("data-status", "redirected");
    await page.waitForTimeout(NO_REQUEST_WINDOW_MS);
    await expect(page.locator("#origin")).toHaveText("Origin page");
    const url = new URL(page.url());
    expect(url.pathname).toBe(ORIGIN);
    expect(url.search).toBe("?shallow=1");
  });
  // Next.js checks the discarded flag before applying any reducer result, a
  // document load for an external redirect included.
  test("a shallow history.pushState keeps a discarded action from loading a document", async ({
    page,
  }) => {
    const externalLoads: string[] = [];
    await page.route("https://external.invalid/**", (route) => {
      externalLoads.push(route.request().url());
      return route.fulfill({ status: 200, contentType: "text/html", body: "<h1>external</h1>" });
    });
    const { gate } = await openOrigin(page);

    const heldA = gate.holdNextAction();
    await page.click("#dispatch-redirect-external");
    const actionA = await heldA;

    await page.click("#shallow-push");
    await expect(page.locator("#search")).toHaveText("shallow=1");

    actionA.release();
    await expect(page.locator("#status-a")).toHaveAttribute("data-status", "redirected");
    await page.waitForTimeout(NO_REQUEST_WINDOW_MS);
    expect(externalLoads).toEqual([]);
    await expect(page.locator("#origin")).toHaveText("Origin page");
    expect(new URL(page.url()).search).toBe("?shallow=1");
  });

  // A router.push to an external URL is an ACTION_NAVIGATE in Next.js: it
  // discards the action in flight, and the queued action runs once its MPA
  // state is returned. The discarded redirect is not followed.
  test("an external router.push discards the action in flight", async ({ page }) => {
    let abortExternal!: () => void;
    const externalAborted = new Promise<void>((resolve) => {
      abortExternal = resolve;
    });
    let externalLoads = 0;
    // The document request is held, then answered with a 204, which leaves
    // the page in place to be checked. Until then the page can't be read:
    // Playwright waits for the pending navigation.
    await page.route("https://external.invalid/**", async (route) => {
      externalLoads += 1;
      await externalAborted;
      return route.fulfill({ status: 204 });
    });
    const { gate } = await openOrigin(page);

    const heldA = gate.holdNextAction();
    await page.click("#dispatch-redirect");
    const actionA = await heldA;
    await expectNoNewActionRequest(page, gate, async () => {
      await page.click("#dispatch-b");
      await expect(page.locator("#status-b")).toHaveAttribute("data-status", "pending");
    });

    await page.click("#go-external", { noWaitAfter: true });
    await expect.poll(() => externalLoads).toBe(1);
    // B starts while A is still held: A no longer holds the queue.
    await expect.poll(() => gate.actionRequests.length).toBe(2);

    actionA.release();
    await new Promise((resolve) => setTimeout(resolve, NO_REQUEST_WINDOW_MS));
    abortExternal();
    await expect(page.locator("#status-a")).toHaveAttribute("data-status", "redirected");
    await expect(page.locator("#status-b")).toHaveAttribute("data-status", "b-result");
    await page.waitForTimeout(NO_REQUEST_WINDOW_MS);
    expect(new URL(page.url()).pathname).toBe(ORIGIN);
    await expect(page.locator("#origin")).toHaveText("Origin page");
  });

  // A raw history write during a pending navigation dispatches ACTION_RESTORE,
  // which replaces the navigation node and keeps its queued actions: the
  // first one runs, undiscarded, and the next still waits for it.
  test("a shallow history.pushState discarding a navigation runs the queued actions in order", async ({
    page,
  }) => {
    const { gate } = await openOrigin(page);

    const heldNavigation = gate.holdNextNavigation();
    await page.click("#go-dest");
    const navigation = await heldNavigation;
    await expectNoNewActionRequest(page, gate, async () => {
      await page.click("#dispatch-b");
      await page.click("#dispatch-c");
      await expect(page.locator("#status-c")).toHaveAttribute("data-status", "pending");
    });

    const heldB = gate.holdNextAction();
    await page.click("#shallow-push");
    const actionB = await heldB;
    await expect(page.locator("#search")).toHaveText("shallow=1");
    await expectNoNewActionRequest(page, gate, async () => {});
    expect(gate.actionRequests).toHaveLength(1);

    actionB.release();
    await expect(page.locator("#status-b")).toHaveAttribute("data-status", "b-result");
    await expect(page.locator("#status-c")).toHaveAttribute("data-status", "c-result");
    expect(gate.actionRequests).toHaveLength(2);
    navigation.release();
    await page.waitForTimeout(NO_REQUEST_WINDOW_MS);
    const url = new URL(page.url());
    expect(url.pathname).toBe(ORIGIN);
    expect(url.search).toBe("?shallow=1");
  });

  // needsRefresh is set for any discarded action that revalidated, a
  // redirecting one included: the page left showing refreshes.
  test("a discarded revalidating redirect refreshes the page left showing", async ({ page }) => {
    const { gate, initialRender } = await openOrigin(page);

    const heldA = gate.holdNextAction();
    await page.click("#dispatch-revalidate-redirect");
    const actionA = await heldA;

    await page.click("#shallow-push");
    await expect(page.locator("#search")).toHaveText("shallow=1");

    actionA.release();
    await expect(page.locator("#status-a")).toHaveAttribute("data-status", "redirected");
    await expect(page.locator("#stamp")).not.toHaveAttribute("data-render", initialRender);
    await expect(page.locator("#origin")).toHaveText("Origin page");
    const url = new URL(page.url());
    expect(url.pathname).toBe(ORIGIN);
    expect(url.search).toBe("?shallow=1");
  });

  // Next.js' reducer sets didRevalidate before it handles an external
  // redirect: a discarded one loads no document, but still refreshes.
  test("a discarded revalidating external redirect refreshes the page left showing", async ({
    page,
  }) => {
    const externalLoads: string[] = [];
    await page.route("https://external.invalid/**", (route) => {
      externalLoads.push(route.request().url());
      return route.fulfill({ status: 200, contentType: "text/html", body: "<h1>external</h1>" });
    });
    const { gate, initialRender } = await openOrigin(page);

    const heldA = gate.holdNextAction();
    await page.click("#dispatch-revalidate-redirect-external");
    const actionA = await heldA;

    await page.click("#shallow-push");
    await expect(page.locator("#search")).toHaveText("shallow=1");

    actionA.release();
    await expect(page.locator("#status-a")).toHaveAttribute("data-status", "redirected");
    await expect(page.locator("#stamp")).not.toHaveAttribute("data-render", initialRender);
    expect(externalLoads).toEqual([]);
    await expect(page.locator("#origin")).toHaveText("Origin page");
    const url = new URL(page.url());
    expect(url.pathname).toBe(ORIGIN);
    expect(url.search).toBe("?shallow=1");
  });
});
