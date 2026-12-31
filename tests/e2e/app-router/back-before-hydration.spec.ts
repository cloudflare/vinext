import { expect, test, type Page } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

// Ported from Next.js: test/e2e/app-dir/back-before-hydration/back-before-hydration.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/back-before-hydration/back-before-hydration.test.ts
//
// Navigate client-side so both history entries are same-document pushState
// entries, then reload with every script stalled. Chromium keeps the
// same-document association across the reload, so a Back pressed before the
// new document hydrates is an instant same-document traversal whose popstate
// nobody hears. Once hydration completes, the router must replay the missed
// traversal and render the entry the URL now points at. History changes before
// hydration that are not missed traversals must be adopted as they are.
//
// Every scenario runs with and without a Suspense boundary above the page:
// without one, a suspended traversal holds the transition until its data is
// ready; with one, it can commit the boundary's fallback first.

const BASE = "http://localhost:4174";

type StayedWindow = Window & { __stayed?: boolean };

// Stalls every script so a committed document cannot start hydrating until
// released. (Routing a pattern also disables the browser HTTP cache for it,
// so cached scripts are stalled too.)
async function stallScripts(page: Page): Promise<() => void> {
  let stalling = true;
  const stalled: Array<() => void> = [];
  await page.route("**/*", async (route) => {
    if (stalling && route.request().resourceType() === "script") {
      await new Promise<void>((resolve) => stalled.push(resolve));
    }
    await route.continue();
  });
  return () => {
    stalling = false;
    for (const release of stalled) release();
  };
}

function markStayed(page: Page): Promise<void> {
  return page.evaluate(() => {
    (window as StayedWindow).__stayed = true;
  });
}

function readStayed(page: Page): Promise<boolean | undefined> {
  return page.evaluate(() => (window as StayedWindow).__stayed);
}

function waitForPage(page: Page, headingSelector: string): Promise<void> {
  return expect(page.locator(headingSelector)).toBeVisible({ timeout: 10_000 });
}

function currentUrl(page: Page): URL {
  return new URL(page.url());
}

// Holds bootstrap on the dev error overlay, which the entry imports after its
// runtime (and the History API patch) has loaded.
async function stallDevErrorOverlay(page: Page): Promise<() => void> {
  let release = () => {};
  const stalled = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/dev-error-overlay/, async (route) => {
    await stalled;
    await route.continue();
  });
  return release;
}

type HistoryWrapperWindow = Window & { __historyWrapperNextWrite?: "noop" | "throw" };

// Installs a History API wrapper before any page script, so vinext's patch
// takes it as the original method. The next write after
// armPreBootHistoryWrapper() is dropped ("noop"), or made and then followed by
// a throw ("throw"); every other write passes through.
async function installPreBootHistoryWrapper(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const wrapperWindow = window as HistoryWrapperWindow;
    for (const method of ["pushState", "replaceState"] as const) {
      const native = window.history[method].bind(window.history);
      window.history[method] = function (data, unused, url) {
        const mode = wrapperWindow.__historyWrapperNextWrite;
        delete wrapperWindow.__historyWrapperNextWrite;
        if (mode === "noop") return;
        native(data, unused, url);
        if (mode === "throw") throw new Error("history wrapper failed after writing");
      };
    }
  });
}

function armPreBootHistoryWrapper(page: Page, mode: "noop" | "throw"): Promise<void> {
  return page.evaluate((nextMode) => {
    (window as HistoryWrapperWindow).__historyWrapperNextWrite = nextMode;
  }, mode);
}

// Waits until hydration finished and no traversal it started is pending, so a
// check that the page stayed put can't pass before a wrong replay commits. The
// replay starts in the root's effect before __NEXT_HYDRATED is set.
async function waitForHydrationToSettle(page: Page): Promise<void> {
  await page.waitForFunction(
    () => window.__NEXT_HYDRATED === true && window.__VINEXT_RSC_PENDING__ == null,
    null,
    { timeout: 10_000 },
  );
  // Let a traversal that just resolved commit.
  await page.waitForTimeout(500);
}

// Navigates client-side (creating a same-document sibling entry), then reloads
// with scripts stalled, returning as soon as the new document has parsed.
async function clickThenReloadStalled(
  page: Page,
  startPath: string,
  linkId: string,
  headingSelectorAfterClick: string,
): Promise<() => void> {
  await page.goto(`${BASE}${startPath}`);
  await waitForAppRouterHydration(page);

  await page.click(`#${linkId}`);
  await waitForPage(page, headingSelectorAfterClick);

  const releaseScripts = await stallScripts(page);
  await page.reload({ waitUntil: "commit" });
  await page.waitForSelector(headingSelectorAfterClick);
  await markStayed(page);
  return releaseScripts;
}

// Loads a path directly with scripts stalled from the start, so the initial
// document is parsed but not hydrated until released.
async function loadStalled(page: Page, path: string, readySelector: string): Promise<() => void> {
  const releaseScripts = await stallScripts(page);
  await page.goto(`${BASE}${path}`, { waitUntil: "commit" });
  await page.waitForSelector(readySelector);
  await markStayed(page);
  return releaseScripts;
}

for (const { label, prefix } of [
  { label: "no Suspense boundary above the page", prefix: "/back-before-hydration" },
  { label: "Suspense boundary above the page", prefix: "/back-before-hydration/suspense" },
]) {
  test.describe(`back navigation before hydration after reload (${label})`, () => {
    const homePath = prefix;
    const postPath = `${prefix}/post`;
    const searchPath = `${prefix}/search`;

    test("reconciles the URL with the rendered content once hydration completes", async ({
      page,
    }) => {
      const releaseScripts = await clickThenReloadStalled(page, homePath, "to-post", "#post");

      // Back while the reloaded document is not hydrated: an instant
      // same-document traversal handled by nobody.
      await page.goBack({ waitUntil: "commit" });
      expect(currentUrl(page).pathname).toBe(homePath);

      releaseScripts();

      // We traversed back, so once the router is up it must render the home
      // page, without falling back to a document load.
      await waitForPage(page, "#home");
      expect(currentUrl(page).pathname).toBe(homePath);
      expect(await readStayed(page)).toBe(true);

      // History traversal must still work after recovery.
      await page.goForward();
      await waitForPage(page, "#post");
      expect(currentUrl(page).pathname).toBe(postPath);

      await page.goBack();
      await waitForPage(page, "#home");
      expect(currentUrl(page).pathname).toBe(homePath);
    });

    // Not ported from Next.js. Next.js checks for a missed traversal right
    // before its first history write, at commit; vinext checks at bootstrap
    // and again at commit. A traversal between the two must leave the
    // traversed-to entry's state alone, as one before bootstrap does.
    test("replays a traversal made after bootstrap, before hydration commits", async ({ page }) => {
      const releaseScripts = await clickThenReloadStalled(page, homePath, "to-post", "#post");
      await page.evaluate(() => {
        (window as Window & { __armHydrationHold?: boolean }).__armHydrationHold = true;
      });
      releaseScripts();
      // The hydration render is held, after bootstrap's history write.
      await page.waitForFunction(
        () =>
          typeof (window as Window & { __releaseHydrationHold?: () => void })
            .__releaseHydrationHold === "function",
        null,
        { timeout: 10_000 },
      );
      const postHistoryIndex = await page.evaluate(
        () => (window.history.state as { __vinext_historyIndex?: number }).__vinext_historyIndex,
      );

      await page.goBack({ waitUntil: "commit" });
      expect(currentUrl(page).pathname).toBe(homePath);
      const homeHistoryIndex = await page.evaluate(
        () => (window.history.state as { __vinext_historyIndex?: number }).__vinext_historyIndex,
      );
      expect(homeHistoryIndex).not.toBe(postHistoryIndex);

      await page.evaluate(() => {
        (window as Window & { __releaseHydrationHold?: () => void }).__releaseHydrationHold?.();
      });

      await waitForPage(page, "#home");
      expect(currentUrl(page).pathname).toBe(homePath);
      expect(await readStayed(page)).toBe(true);
      // The hydration commit didn't stamp the post entry's metadata onto it.
      expect(
        await page.evaluate(
          () => (window.history.state as { __vinext_historyIndex?: number }).__vinext_historyIndex,
        ),
      ).toBe(homeHistoryIndex);

      await page.goForward();
      await waitForPage(page, "#post");
      expect(currentUrl(page).pathname).toBe(postPath);
      expect(
        await page.evaluate(
          () => (window.history.state as { __vinext_historyIndex?: number }).__vinext_historyIndex,
        ),
      ).toBe(postHistoryIndex);

      await page.goBack();
      await waitForPage(page, "#home");
      expect(currentUrl(page).pathname).toBe(homePath);
    });

    test("reconciles when the traversed entry differs only in search params", async ({ page }) => {
      const releaseScripts = await clickThenReloadStalled(
        page,
        `${searchPath}?page=1`,
        "to-page-2",
        "#page-2",
      );

      await page.goBack({ waitUntil: "commit" });
      expect(currentUrl(page).search).toBe("?page=1");

      releaseScripts();

      await waitForPage(page, "#page-1");
      expect(currentUrl(page).search).toBe("?page=1");
      expect(await readStayed(page)).toBe(true);

      await page.goForward();
      await waitForPage(page, "#page-2");
      expect(currentUrl(page).search).toBe("?page=2");
    });

    // Not ported from Next.js. Once the router is up, Next.js's patched
    // pushState copies the current entry's __NA and tree onto a raw entry, so
    // a traversal back onto that entry is replayed too.
    test("reconciles when the traversed entry was written by a raw pushState after hydration", async ({
      page,
    }) => {
      await page.goto(`${BASE}${homePath}`);
      await waitForAppRouterHydration(page);
      await page.evaluate((href) => window.history.pushState(null, "", href), `${homePath}?tp=1`);
      expect(currentUrl(page).search).toBe("?tp=1");

      await page.click("#to-post");
      await waitForPage(page, "#post");

      const releaseScripts = await stallScripts(page);
      await page.reload({ waitUntil: "commit" });
      await page.waitForSelector("#post");
      await markStayed(page);

      await page.goBack({ waitUntil: "commit" });
      expect(currentUrl(page).pathname).toBe(homePath);
      expect(currentUrl(page).search).toBe("?tp=1");

      releaseScripts();

      await waitForPage(page, "#home");
      expect(currentUrl(page).search).toBe("?tp=1");
      expect(await readStayed(page)).toBe(true);

      await page.goForward();
      await waitForPage(page, "#post");
      expect(currentUrl(page).pathname).toBe(postPath);

      await page.goBack();
      await waitForPage(page, "#home");
      expect(currentUrl(page).search).toBe("?tp=1");
    });

    // Not ported from Next.js. In Next.js, the Router effect replays the missed
    // traversal synchronously, so a router navigation that a descendant queued
    // in a microtask during hydration starts after the replay and wins.
    test("lets a router navigation queued in a microtask during hydration win over the replay", async ({
      page,
    }) => {
      const releaseScripts = await clickThenReloadStalled(page, homePath, "to-post", "#post");

      await page.goBack({ waitUntil: "commit" });
      expect(currentUrl(page).pathname).toBe(homePath);

      // Arms an effect in the fixture that queues router.push() in a microtask.
      await page.evaluate((href) => {
        (window as Window & { __injectMicrotaskRouterPush?: string }).__injectMicrotaskRouterPush =
          href;
      }, `${searchPath}?page=7`);
      releaseScripts();

      await waitForPage(page, "#page-7");
      await expect(async () => {
        expect(await readStayed(page)).toBe(true);
        expect(currentUrl(page).pathname).toBe(searchPath);
        expect(currentUrl(page).search).toBe("?page=7");
        expect(await page.locator("h1").textContent()).toBe("Page 7");
      }).toPass();
    });

    // History changes before hydration that are NOT missed traversals must
    // not trigger any recovery: the router adopts the current entry on its
    // first history write, and in particular never causes a full reload.
    test.describe("other history changes before hydration", () => {
      test("adopts a third-party pushState", async ({ page }) => {
        const releaseScripts = await loadStalled(page, postPath, "#post");

        // e.g. analytics/consent tooling running before the framework.
        await page.evaluate((path) => {
          window.history.pushState({ thirdParty: true }, "", `${path}?tp=1`);
        }, postPath);
        releaseScripts();
        await waitForAppRouterHydration(page);

        await expect(async () => {
          expect(await readStayed(page)).toBe(true);
          expect(await page.locator("h1").textContent()).toBe("Post");
          expect(currentUrl(page).search).toBe("?tp=1");
        }).toPass();

        // The router still navigates.
        await page.click("#to-home");
        await waitForPage(page, "#home");
      });

      test("keeps an in-page anchor jump on a fresh load", async ({ page }) => {
        const releaseScripts = await loadStalled(page, postPath, "#post");

        await page.click("#hash-link");
        expect(currentUrl(page).hash).toBe("#section");
        releaseScripts();
        await waitForAppRouterHydration(page);

        await expect(async () => {
          expect(await readStayed(page)).toBe(true);
          expect(await page.locator("h1").textContent()).toBe("Post");
          expect(currentUrl(page).hash).toBe("#section");
        }).toPass();

        // Hash traversals keep behaving like same-page jumps.
        await page.goBack();
        await expect(async () => {
          expect(currentUrl(page).hash).toBe("");
          expect(await page.locator("h1").textContent()).toBe("Post");
        }).toPass();
        await page.goForward();
        await expect(async () => {
          expect(currentUrl(page).hash).toBe("#section");
          expect(await page.locator("h1").textContent()).toBe("Post");
        }).toPass();
      });

      test("keeps an in-page anchor jump between a reload and hydration", async ({ page }) => {
        const releaseScripts = await clickThenReloadStalled(page, homePath, "to-post", "#post");

        await page.click("#hash-link");
        expect(currentUrl(page).hash).toBe("#section");
        releaseScripts();
        await waitForAppRouterHydration(page);

        await expect(async () => {
          expect(await readStayed(page)).toBe(true);
          expect(await page.locator("h1").textContent()).toBe("Post");
          expect(currentUrl(page).hash).toBe("#section");
        }).toPass();

        // Traversing over the hash entry and the pushState entry still works.
        await page.goBack(); // -> post
        await page.goBack(); // -> home
        await waitForPage(page, "#home");
        expect(currentUrl(page).pathname).toBe(homePath);
      });

      test("handles a pushState followed by back", async ({ page }) => {
        const releaseScripts = await loadStalled(page, postPath, "#post");

        await page.evaluate((path) => {
          window.history.pushState({ thirdParty: true }, "", `${path}?tp=1`);
        }, postPath);
        await page.evaluate(() => window.history.back());
        await expect(() => expect(currentUrl(page).search).toBe("")).toPass();
        releaseScripts();
        await waitForAppRouterHydration(page);

        await expect(async () => {
          expect(await readStayed(page)).toBe(true);
          expect(await page.locator("h1").textContent()).toBe("Post");
        }).toPass();

        await page.click("#to-home");
        await waitForPage(page, "#home");
      });

      test("leaves the traversal unhandled when a third-party write lands before the replay", async ({
        page,
      }) => {
        const releaseScripts = await clickThenReloadStalled(page, homePath, "to-post", "#post");

        await page.goBack({ waitUntil: "commit" });
        expect(currentUrl(page).pathname).toBe(homePath);

        // Arms an effect in the fixture that pushes a third-party history
        // entry between the router's traversal detection and its replay.
        await page.evaluate(() => {
          (window as Window & { __injectThirdPartyPush?: boolean }).__injectThirdPartyPush = true;
        });
        releaseScripts();

        // __NEXT_HYDRATED is set by the root's effect, which runs after every
        // descendant effect, including the fixture's push and the router's
        // replay check.
        await page.waitForFunction(() => window.__NEXT_HYDRATED === true, null, {
          timeout: 10_000,
        });

        await expect(async () => {
          // The traversal cannot be replayed onto the third-party entry. The
          // content stays on the reloaded page, and in particular the router
          // must not reload a page that just loaded.
          expect(await readStayed(page)).toBe(true);
          expect(currentUrl(page).search).toBe("?tp=1");
          expect(await page.locator("h1").textContent()).toBe("Post");
        }).toPass();
        await page.click("#to-home");
        await waitForPage(page, "#home");
      });

      // Not ported from Next.js, which patches the History API only in the
      // effect that replays a missed traversal: a write before it is a plain
      // entry, adopted as is. vinext patches it when its runtime loads, so this
      // write lands after the patch and before hydration starts.
      test("adopts a raw pushState made after the History API patch loads, before bootstrap", async ({
        page,
      }) => {
        await page.goto(`${BASE}${homePath}`);
        await waitForAppRouterHydration(page);
        await page.click("#to-post");
        await waitForPage(page, "#post");

        const releaseOverlay = await stallDevErrorOverlay(page);
        await page.reload({ waitUntil: "commit" });
        await page.waitForSelector("#post");
        await page.waitForFunction(() => window.history.pushState.name === "patchedPushState");
        await markStayed(page);

        await page.evaluate((href) => window.history.pushState(null, "", href), `${homePath}?tp=1`);
        releaseOverlay();
        await waitForHydrationToSettle(page);
        // A shallow entry: the URL moves, the reloaded page stays.
        expect(await readStayed(page)).toBe(true);
        expect(currentUrl(page).pathname).toBe(homePath);
        expect(currentUrl(page).search).toBe("?tp=1");
        expect(await page.locator("h1").textContent()).toBe("Post");
      });

      // Not ported from Next.js. Next.js checks only the entry the browser is
      // on: a raw write before its History API patch drops `__NA` from that
      // entry alone, so a later traversal onto an App Router entry is still
      // replayed.
      test("replays a traversal onto an App Router entry after a raw write before bootstrap", async ({
        page,
      }) => {
        await page.goto(`${BASE}${homePath}`);
        await waitForAppRouterHydration(page);
        await page.click("#to-post");
        await waitForPage(page, "#post");

        const releaseOverlay = await stallDevErrorOverlay(page);
        await page.reload({ waitUntil: "commit" });
        await page.waitForSelector("#post");
        await page.waitForFunction(
          () => window.history.replaceState.name === "patchedReplaceState",
        );
        await markStayed(page);

        await page.evaluate(() => window.history.replaceState(null, "", window.location.href));
        await page.goBack({ waitUntil: "commit" });
        expect(currentUrl(page).pathname).toBe(homePath);
        releaseOverlay();

        await waitForPage(page, "#home");
        expect(currentUrl(page).pathname).toBe(homePath);
        expect(await readStayed(page)).toBe(true);
      });

      // Not ported from Next.js. vinext only tracks the entries a raw write
      // really landed on: a wrapper installed before boot can drop a write, or
      // make it and then throw.
      test("replays a traversal when a pre-boot wrapper drops a raw write before bootstrap", async ({
        page,
      }) => {
        await installPreBootHistoryWrapper(page);
        await page.goto(`${BASE}${homePath}`);
        await waitForAppRouterHydration(page);
        await page.click("#to-post");
        await waitForPage(page, "#post");

        const releaseOverlay = await stallDevErrorOverlay(page);
        await page.reload({ waitUntil: "commit" });
        await page.waitForSelector("#post");
        await page.waitForFunction(
          () => window.history.replaceState.name === "patchedReplaceState",
        );
        await markStayed(page);

        await page.goBack({ waitUntil: "commit" });
        expect(currentUrl(page).pathname).toBe(homePath);
        // Dropped by the wrapper: the traversed-to entry is untouched.
        await armPreBootHistoryWrapper(page, "noop");
        await page.evaluate(() =>
          window.history.replaceState(null, "", `${window.location.pathname}?tp=1`),
        );
        expect(currentUrl(page).search).toBe("");
        releaseOverlay();

        await waitForPage(page, "#home");
        expect(currentUrl(page).pathname).toBe(homePath);
        expect(await readStayed(page)).toBe(true);
      });

      test("adopts a raw pushState a pre-boot wrapper makes and then throws on, before bootstrap", async ({
        page,
      }) => {
        await installPreBootHistoryWrapper(page);
        await page.goto(`${BASE}${homePath}`);
        await waitForAppRouterHydration(page);
        await page.click("#to-post");
        await waitForPage(page, "#post");

        const releaseOverlay = await stallDevErrorOverlay(page);
        await page.reload({ waitUntil: "commit" });
        await page.waitForSelector("#post");
        await page.waitForFunction(() => window.history.pushState.name === "patchedPushState");
        await markStayed(page);

        await armPreBootHistoryWrapper(page, "throw");
        const threw = await page.evaluate((href) => {
          try {
            window.history.pushState(null, "", href);
            return false;
          } catch {
            return true;
          }
        }, `${homePath}?tp=1`);
        expect(threw).toBe(true);
        releaseOverlay();
        await waitForHydrationToSettle(page);
        // The write landed: a shallow entry, so the reloaded page stays.
        expect(await readStayed(page)).toBe(true);
        expect(currentUrl(page).pathname).toBe(homePath);
        expect(currentUrl(page).search).toBe("?tp=1");
        expect(await page.locator("h1").textContent()).toBe("Post");
      });

      // Not ported from Next.js. Once the replay is declined, the entry the
      // browser is on keeps its traversal index, so a later traversal back
      // onto it before hydration is still detected.
      test("keeps the traversal index when a third-party replace lands before the replay", async ({
        page,
      }) => {
        const releaseScripts = await clickThenReloadStalled(page, homePath, "to-post", "#post");

        await page.goBack({ waitUntil: "commit" });
        expect(currentUrl(page).pathname).toBe(homePath);

        await page.evaluate(() => {
          (window as Window & { __injectThirdPartyReplace?: boolean }).__injectThirdPartyReplace =
            true;
        });
        releaseScripts();
        await waitForHydrationToSettle(page);
        // The replay is declined: the reloaded page stays.
        expect(currentUrl(page).search).toBe("?tr=1");
        expect(await page.locator("h1").textContent()).toBe("Post");

        await page.evaluate((href) => {
          void (
            window as Window & { next: { router: { replace(href: string): void } } }
          ).next.router.replace(href);
        }, `${homePath}?tr=2`);
        await waitForPage(page, "#home");
        expect(currentUrl(page).search).toBe("?tr=2");

        await page.click("#to-post");
        await waitForPage(page, "#post");

        const releaseAgain = await stallScripts(page);
        await page.reload({ waitUntil: "commit" });
        await page.waitForSelector("#post");
        await markStayed(page);

        await page.goBack({ waitUntil: "commit" });
        expect(currentUrl(page).search).toBe("?tr=2");
        releaseAgain();

        await waitForPage(page, "#home");
        expect(currentUrl(page).search).toBe("?tr=2");
        expect(await readStayed(page)).toBe(true);
      });

      // Not ported from Next.js. A replace onto a raw entry with a captured App
      // Router state makes it an App Router entry again (Next.js's `__NA`
      // passthrough), so a missed traversal onto it is replayed.
      test("replays onto an entry an App Router state replaced after a raw write, before bootstrap", async ({
        page,
      }) => {
        await page.goto(`${BASE}${homePath}`);
        await waitForAppRouterHydration(page);
        await page.click("#to-post");
        await waitForPage(page, "#post");

        const releaseOverlay = await stallDevErrorOverlay(page);
        await page.reload({ waitUntil: "commit" });
        await page.waitForSelector("#post");
        await page.waitForFunction(
          () => window.history.replaceState.name === "patchedReplaceState",
        );
        await markStayed(page);

        await page.goBack({ waitUntil: "commit" });
        expect(currentUrl(page).pathname).toBe(homePath);
        await page.evaluate(() => {
          const appRouterState = window.history.state;
          window.history.replaceState(null, "", window.location.href);
          window.history.replaceState(appRouterState, "", window.location.href);
        });
        releaseOverlay();

        await waitForPage(page, "#home");
        expect(currentUrl(page).pathname).toBe(homePath);
        expect(await readStayed(page)).toBe(true);
      });

      test("handles a traversal onto a third-party entry", async ({ page }) => {
        const releaseScripts = await loadStalled(page, postPath, "#post");

        await page.evaluate((path) => {
          window.history.pushState({ a: 1 }, "", `${path}?tp=1`);
          window.history.pushState({ b: 2 }, "", `${path}?tp=2`);
        }, postPath);
        await page.evaluate(() => window.history.back());
        await expect(() => expect(currentUrl(page).search).toBe("?tp=1")).toPass();
        releaseScripts();
        await waitForAppRouterHydration(page);

        await expect(async () => {
          expect(await readStayed(page)).toBe(true);
          expect(await page.locator("h1").textContent()).toBe("Post");
        }).toPass();
      });
    });
  });
}
