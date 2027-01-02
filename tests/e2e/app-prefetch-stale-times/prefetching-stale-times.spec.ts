/**
 * Ported from Next.js: test/e2e/app-dir/app-prefetch/prefetching.stale-times.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-prefetch/prefetching.stale-times.test.ts
 *
 * "should fetch again when the initially visited static page is visited after
 * the stale time has passed" (L180-L230). The fixture's root has both
 * app/page and app/loading, and next.config sets
 * experimental.staleTimes { static: 30, dynamic: 5 }.
 */
import { expect, test, type Page, type Request } from "@playwright/test";

type ActConfig = { includes: string } | "no-requests";

function isRscRequest(request: Request): boolean {
  return request.headers().rsc === "1" || new URL(request.url()).searchParams.has("_rsc");
}

/**
 * A small stand-in for Next.js's router-act helper: records the RSC requests
 * started while `scope` runs, waits until the page is quiescent, then checks
 * them.
 *
 * Like upstream, quiescence means an idle callback ran with no request in
 * flight and no new request since the previous idle callback. Every request
 * counts towards it, not only RSC ones, so a prefetch still loading its
 * modules keeps the batch open.
 */
function createRouterAct(page: Page) {
  return async function act<T>(scope: () => Promise<T>, config: ActConfig): Promise<T> {
    const requests: Request[] = [];
    const pending = new Set<Request>();
    let started = 0;
    let onSettled: (() => void) | null = null;
    const onRequest = (request: Request) => {
      started++;
      pending.add(request);
      if (isRscRequest(request)) requests.push(request);
    };
    const onRequestDone = (request: Request) => {
      pending.delete(request);
      if (pending.size === 0 && onSettled) {
        onSettled();
        onSettled = null;
      }
    };
    // Upstream passes the same `timeout`: without it, Chromium can leave the
    // idle callback backgrounded indefinitely. It doesn't delay the callback
    // when the page is idle.
    const waitForIdle = () =>
      page.evaluate(
        () =>
          new Promise<void>((resolve) => requestIdleCallback(() => resolve(), { timeout: 100 })),
      );
    const waitForPending = () =>
      pending.size === 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            onSettled = resolve;
          });

    page.on("request", onRequest);
    page.on("requestfinished", onRequestDone);
    page.on("requestfailed", onRequestDone);
    let result: T;
    try {
      result = await scope();
      let startedAtLastIdle = -1;
      for (;;) {
        await waitForPending();
        await waitForIdle();
        if (pending.size === 0 && started === startedAtLastIdle) break;
        startedAtLastIdle = started;
      }
    } finally {
      page.off("request", onRequest);
      page.off("requestfinished", onRequestDone);
      page.off("requestfailed", onRequestDone);
    }
    const bodies = await Promise.all(
      requests.map(async (request) => {
        const response = await request.response();
        return {
          url: request.url(),
          headers: request.headers(),
          body: (await response?.text()) ?? "",
        };
      }),
    );
    if (config === "no-requests") {
      expect(bodies.map((entry) => entry.url)).toEqual([]);
    } else {
      expect(
        bodies.some((entry) => entry.body.includes(config.includes)),
        `Expected a response containing the given string:\n\n${config.includes}\n\nRSC requests seen:\n${bodies
          .map((entry) => `${entry.url} ${JSON.stringify(entry.headers)}`)
          .join("\n")}`,
      ).toBe(true);
    }
    return result;
  };
}

/**
 * Ported from Next.js: test/e2e/app-dir/app-prefetch/test-utils.ts. Freezes
 * `Date` and replaces the timer functions with ones that only fire when the
 * test advances the clock.
 */
function createTimeController() {
  const fixedTime = Date.now();
  return {
    install: (page: Page) =>
      page.evaluate(`
        (() => {
          const OriginalDate = Date;
          let fixedTime = ${fixedTime};
          let timerIdCounter = 1;
          const timers = new Map();

          globalThis.Date = class extends OriginalDate {
            constructor(...args) {
              if (args.length === 0) {
                super(fixedTime);
              } else {
                super(...args);
              }
            }

            static now() {
              return fixedTime;
            }
          };
          Object.setPrototypeOf(globalThis.Date, OriginalDate);

          globalThis.setTimeout = function (callback, delay, ...args) {
            const id = timerIdCounter++;
            timers.set(id, { callback, args, fireTime: fixedTime + (delay || 0), interval: false });
            return id;
          };
          globalThis.setInterval = function (callback, delay, ...args) {
            const id = timerIdCounter++;
            timers.set(id, {
              callback,
              args,
              fireTime: fixedTime + (delay || 0),
              interval: true,
              delay: delay || 0,
            });
            return id;
          };
          globalThis.clearTimeout = function (id) {
            timers.delete(id);
          };
          globalThis.clearInterval = function (id) {
            timers.delete(id);
          };

          globalThis.__advanceTime = (ms) => {
            fixedTime += ms;
            const toFire = [];
            for (const [id, timer] of timers.entries()) {
              if (timer.fireTime <= fixedTime) toFire.push({ id, timer });
            }
            for (const { id, timer } of toFire) {
              try {
                timer.callback(...timer.args);
              } catch (e) {
                console.error("Timer callback error:", e);
              }
              if (timer.interval) {
                timer.fireTime = fixedTime + timer.delay;
              } else {
                timers.delete(id);
              }
            }
          };
        })();
      `),
    advance: (page: Page, ms: number) => page.evaluate(`globalThis.__advanceTime(${ms})`),
  };
}

test.describe("app dir - prefetching (custom staleTime)", () => {
  test("should fetch again when the initially visited static page is visited after the stale time has passed", async ({
    page,
  }) => {
    const act = createRouterAct(page);
    const timeController = createTimeController();
    await page.goto("/static-page-no-prefetch");

    // Install time controller
    await timeController.install(page);

    // Wait for the page to load (initial navigation request happened during browser load)
    await page.locator("#static-page-no-prefetch").waitFor();

    // Reveal the home link and wait for prefetch to complete, then navigate
    await act(
      async () => {
        await page.locator("#accordion-to-home").click();
        await page.locator("#to-home").waitFor();
      },
      { includes: "Home Page [prefetch-sentinel]" },
    );

    // Navigate to home - no additional requests since we just prefetched.
    // Next.js doesn't wrap this click in act; this port checks it too, since
    // the prefetch above already holds the whole static home page.
    await act(async () => {
      await page.locator("#to-home").click();
      await page.locator("#accordion-to-static-page").waitFor();
    }, "no-requests");

    // Advance time past the stale time
    await timeController.advance(page, 31000);

    // Reveal the link to static-page-no-prefetch and wait for prefetch
    await act(
      async () => {
        await page.locator("#accordion-to-static-page-no-prefetch").click();
        await page.locator("#to-static-page-no-prefetch").waitFor();
      },
      { includes: "Static Page No Prefetch [prefetch-sentinel]" },
    );

    // Navigate back to static-page-no-prefetch - should use the fresh prefetch data
    const staticPageText = await act(async () => {
      await page.locator("#to-static-page-no-prefetch").click();
      return page.locator("#static-page-no-prefetch").textContent();
    }, "no-requests");
    expect(staticPageText).toBe("Static Page No Prefetch [prefetch-sentinel]");
  });
});
