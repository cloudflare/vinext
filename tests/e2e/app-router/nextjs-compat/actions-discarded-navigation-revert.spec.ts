/**
 * Next.js Compat E2E: actions-discarded-navigation-revert
 *
 * Source:
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/actions-discarded-navigation-revert/actions-discarded-navigation-revert.test.ts
 *
 * Navigating while a Server Action is in flight discards that action: its
 * result is never applied. These tests cover the window where the discarded
 * action's response arrives while the navigation is still pending. The
 * navigation must not be reverted, and later actions must not run until it
 * hands React its state: one that ran earlier would start from the page being
 * left and put it back (vinext issue #2897).
 *
 * Next.js drives the requests with its router-act helper. Here page.route
 * holds the Server Action and navigation responses until the test releases
 * them, and the order of the requests the page sent stands in for
 * router-act's 'no-requests' check.
 */

import { test, expect, type Page, type Request } from "@playwright/test";
import { disableDevErrorOverlay, waitForAppRouterHydration } from "../../helpers";

const BASE = "http://localhost:4174";
const ROOT = "/nextjs-compat/actions-discarded-navigation-revert";

type RouterRequest = { kind: "action" | "navigation"; pathname: string };

async function holdRouterRequests(page: Page) {
  const sent: RouterRequest[] = [];
  const held: Array<{ request: RouterRequest; release: () => void }> = [];
  let holding = true;

  function classify(request: Request): RouterRequest | null {
    const url = new URL(request.url());
    if (!url.pathname.startsWith(ROOT)) return null;
    const headers = request.headers();
    if (request.method() === "POST" && headers["next-action"] !== undefined) {
      return { kind: "action", pathname: url.pathname };
    }
    if (headers["rsc"] === "1") return { kind: "navigation", pathname: url.pathname };
    return null;
  }

  await page.route(`**${ROOT}**`, async (route) => {
    const request = classify(route.request());
    if (request === null) {
      await route.continue();
      return;
    }
    sent.push(request);
    const response = await route.fetch();
    if (holding) {
      await new Promise<void>((resolve) => {
        held.push({ request, release: resolve });
      });
    }
    await route.fulfill({ response });
  });

  return {
    sent,
    /** Waits until `count` requests are held. */
    async waitForHeld(count: number) {
      await expect.poll(() => held.length).toBe(count);
    },
    /** Releases the held responses in the order given, then stops holding. */
    releaseAll() {
      holding = false;
      for (const entry of held.splice(0)) entry.release();
    },
    releaseHeld(index: number) {
      held[index].release();
    },
    stopHolding() {
      holding = false;
    },
  };
}

async function openOrigin(page: Page) {
  const router = await holdRouterRequests(page);
  await page.goto(`${BASE}${ROOT}`);
  await expect(page.locator("#origin")).toHaveText("Origin page");
  await waitForAppRouterHydration(page);
  await disableDevErrorOverlay(page);
  const initialRender = await page.locator("#stamp").getAttribute("data-render");
  return { router, initialRender };
}

async function expectStayedOnDestination(page: Page) {
  await expect(page).toHaveURL(`${BASE}${ROOT}/dest`);
  await expect(page.locator("#dest")).toHaveText("Destination page");
}

async function interleave(page: Page, dispatchButton: string) {
  const { router, initialRender } = await openOrigin(page);

  // Start server action A. Its response is held, so it stays in flight.
  await page.click(`#${dispatchButton}`);
  await router.waitForHeld(1);

  // Start server action B. Actions run one at a time, so B waits for A.
  await page.click("#dispatch-b");

  // Navigate before A or B finished. This discards A. The navigation
  // response is held too, so the navigation is still pending when A's
  // response arrives.
  await page.click("#go-dest");
  await router.waitForHeld(2);
  // B sent nothing before the navigation did: it is queued.
  expect(router.sent.map((request) => request.kind)).toEqual(["action", "navigation"]);

  // Deliver A's response mid-navigation (the moment under test), then the
  // navigation's. Only then may B run.
  router.stopHolding();
  router.releaseHeld(0);
  await expect(page.locator("#status-a")).not.toHaveAttribute("data-status", "pending");
  router.releaseHeld(1);

  await expect(page.locator("#status-b")).toHaveAttribute("data-status", "b-result");
  // B ran after the navigation, from the destination. (A deferred refresh
  // may follow it.)
  expect(router.sent.slice(2).filter((request) => request.kind === "action")).toEqual([
    { kind: "action", pathname: `${ROOT}/dest` },
  ]);

  // If B had started from the page being left, running one more action
  // would make that visible: the URL would flip back to the origin.
  await page.click("#dispatch-c");
  await expect(page.locator("#status-c")).toHaveAttribute("data-status", "c-result");
  await expectStayedOnDestination(page);

  return { initialRender };
}

test.describe("Next.js compat: actions-discarded-navigation-revert", () => {
  test("keeps the navigation when the discarded action resolves", async ({ page }) => {
    const { initialRender } = await interleave(page, "dispatch-resolve");

    // The discarded action didn't revalidate anything, so there must be no
    // refresh.
    await expect(page.locator("#stamp")).toHaveAttribute("data-render", initialRender ?? "");
  });

  // Same scenario, but the discarded action fails. Failure is handled
  // separately from success, so cover both.
  test("keeps the navigation when the discarded action rejects", async ({ page }) => {
    const { initialRender } = await interleave(page, "dispatch-reject");

    await expect(page.locator("#status-a")).toHaveAttribute("data-status", "rejected");
    await expect(page.locator("#stamp")).toHaveAttribute("data-render", initialRender ?? "");
  });

  // An action can also be dispatched while the navigation is pending. It
  // must run once the navigation hands React its state.
  test("runs an action dispatched during the navigation once it finishes", async ({ page }) => {
    const { router } = await openOrigin(page);

    await page.click("#dispatch-resolve");
    await router.waitForHeld(1);

    await page.click("#go-dest");
    await router.waitForHeld(2);

    // Dispatch B while the navigation is pending. It waits for it.
    await page.click("#dispatch-b");
    await expect(page.locator("#status-b")).toHaveAttribute("data-status", "pending");
    expect(router.sent.map((request) => request.kind)).toEqual(["action", "navigation"]);

    router.releaseAll();

    await expect(page.locator("#status-b")).toHaveAttribute("data-status", "b-result");
    expect(router.sent.slice(2)).toEqual([{ kind: "action", pathname: `${ROOT}/dest` }]);
    await expectStayedOnDestination(page);
  });

  // An action queued behind the navigation runs after it, and the state it
  // produces must also render: B revalidates, so its settlement repaints the
  // layout stamp without any further interaction.
  test("renders the state produced by an action that settles after the navigation", async ({
    page,
  }) => {
    const { router, initialRender } = await openOrigin(page);

    await page.click("#dispatch-resolve");
    await router.waitForHeld(1);

    // B revalidates. It queues behind A.
    await page.click("#dispatch-b-revalidate");

    await page.click("#go-dest");
    await router.waitForHeld(2);
    expect(router.sent.map((request) => request.kind)).toEqual(["action", "navigation"]);

    router.releaseAll();

    await expect(page.locator("#status-b")).toHaveAttribute("data-status", "revalidated");
    await expect(page.locator("#stamp")).not.toHaveAttribute("data-render", initialRender ?? "");
    await expectStayedOnDestination(page);
  });

  test("defers the refresh from a discarded revalidating action until the queue drains", async ({
    page,
  }) => {
    const { initialRender } = await interleave(page, "dispatch-revalidate");

    // The discarded action revalidated, so a refresh must still happen,
    // after everything else and without undoing the navigation.
    await expect(page.locator("#stamp")).not.toHaveAttribute("data-render", initialRender ?? "");
    await expectStayedOnDestination(page);
  });
});
