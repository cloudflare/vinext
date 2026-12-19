import { expect, test, type Page } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

// Issue #5244: in Next.js an app's capturing popstate listener on window runs
// while the page being left is still mounted, so an unsaved-changes guard can
// still act before the previous page renders.
test("a capturing popstate listener runs before the router renders the previous page", async ({
  page,
  baseURL,
}) => {
  await page.goto(`${baseURL}/popstate-capture-guard`);
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
  await page.waitForFunction(() =>
    Array.isArray((window as unknown as { __popstateCaptureSeen?: unknown }).__popstateCaptureSeen),
  );
  await page.getByRole("link", { name: "Go to B" }).click();
  await expect(page.getByRole("heading", { name: "Page B" })).toBeVisible();
  await page.getByLabel("Draft").fill("unsaved");
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { __popstateCaptureSeen?: boolean[] }).__popstateCaptureSeen,
      ),
    )
    .toEqual([true]);
});

// The router's popstate listener is added late, so a Back/Forward press before
// it is replayed (Next.js's hasMissedTraversal()), and the hydration commit's
// history writes are skipped meanwhile. A pushState made before hydration also
// leaves the activation entry, but it isn't a traversal: the entry gets the
// hydration commit's history state, and the page it was made on stays.
test("a pushState made before hydration keeps the hydration commit's history state", async ({
  page,
  baseURL,
}) => {
  let releaseModules!: () => void;
  const modulesReleased = new Promise<void>((resolve) => {
    releaseModules = resolve;
  });
  // Hold the client modules so the push lands before the app hydrates.
  await page.route(/\/@(?:id|vite|fs)\/|\.[cm]?[jt]sx?(?:\?|$)/, async (route) => {
    await modulesReleased;
    await route.continue();
  });

  await page.goto(`${baseURL}/popstate-capture-guard`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
  await page.evaluate(() => history.pushState(null, "", "/popstate-capture-guard/b"));
  releaseModules();
  await waitForAppRouterHydration(page);

  await expect
    .poll(() =>
      page.evaluate(
        () =>
          typeof (window.history.state as Record<string, unknown> | null)?.__vinext_treeSnapshotId,
      ),
    )
    .toBe("string");
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/popstate-capture-guard/b");
});

// Navigates Home -> B (or C) on the client, then reloads that page with its
// client modules held, so history changes land before the reloaded document
// hydrates. Chrome keeps both entries same-document across the reload (as in
// Next.js's back-before-hydration test).
async function reloadPageBHoldingClientModules(
  page: Page,
  baseURL: string | undefined,
  {
    homeSearch = "",
    linkName = "Go to B",
    heading = "Page B",
    beforeNavigate,
  }: {
    homeSearch?: string;
    linkName?: string;
    heading?: string;
    beforeNavigate?: () => Promise<void>;
  } = {},
) {
  await page.goto(`${baseURL}/popstate-capture-guard${homeSearch}`);
  await waitForAppRouterHydration(page);
  await beforeNavigate?.();
  await page.getByRole("link", { name: linkName }).click();
  await expect(page.getByRole("heading", { name: heading })).toBeVisible();

  let holding = true;
  const held: Array<() => void> = [];
  await page.route(/\/@(?:id|vite|fs)\/|\.[cm]?[jt]sx?(?:\?|$)/, async (route) => {
    if (holding) await new Promise<void>((resolve) => held.push(resolve));
    await route.continue();
  });
  await page.reload({ waitUntil: "commit" });
  await expect(page.getByRole("heading", { name: heading })).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __stayed: boolean }).__stayed = true;
  });
  return () => {
    holding = false;
    for (const release of held) release();
  };
}

// Ported from Next.js's test/e2e/app-dir/back-before-hydration ("reconciles the
// URL with the rendered content once hydration completes").
test("Back before a reloaded page hydrates renders the traversed-to page", async ({
  page,
  baseURL,
}) => {
  const releaseModules = await reloadPageBHoldingClientModules(page, baseURL);
  await page.goBack({ waitUntil: "commit" });
  expect(new URL(page.url()).pathname).toBe("/popstate-capture-guard");
  releaseModules();
  await waitForAppRouterHydration(page);

  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/popstate-capture-guard");
  expect(await page.evaluate(() => (window as unknown as { __stayed?: boolean }).__stayed)).toBe(
    true,
  );

  await page.goForward();
  await expect(page.getByRole("heading", { name: "Page B" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
});

// Next.js's patched pushState copies __NA onto an app's shallow-history entry,
// so hasMissedTraversal() replays a Back to it as to any App Router entry.
test("Back to a shallow-history entry before a reloaded page hydrates renders it", async ({
  page,
  baseURL,
}) => {
  const releaseModules = await reloadPageBHoldingClientModules(page, baseURL, {
    beforeNavigate: async () => {
      await page.evaluate(() =>
        window.history.pushState({ shallow: true }, "", "/popstate-capture-guard?shallow=1"),
      );
      expect(page.url()).toBe(`${baseURL}/popstate-capture-guard?shallow=1`);
    },
  });
  await page.goBack({ waitUntil: "commit" });
  expect(page.url()).toBe(`${baseURL}/popstate-capture-guard?shallow=1`);
  releaseModules();
  await waitForAppRouterHydration(page);

  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
  expect(page.url()).toBe(`${baseURL}/popstate-capture-guard?shallow=1`);
  expect(await page.evaluate(() => (window as unknown as { __stayed?: boolean }).__stayed)).toBe(
    true,
  );

  await page.goForward();
  await expect(page.getByRole("heading", { name: "Page B" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
  expect(page.url()).toBe(`${baseURL}/popstate-capture-guard?shallow=1`);
});

// Ported from Next.js's test/e2e/app-dir/back-before-hydration ("leaves the
// traversal unhandled when a third-party write lands before the replay"). The
// app's push from a hydration effect copies the traversed-to entry's App Router
// state, but this document wrote it: it isn't replayed, and the reloaded page
// stays rendered under it.
test("an app's push between a missed traversal and its replay is left alone", async ({
  page,
  baseURL,
}) => {
  const releaseModules = await reloadPageBHoldingClientModules(page, baseURL);
  await page.goBack({ waitUntil: "commit" });
  expect(page.url()).toBe(`${baseURL}/popstate-capture-guard`);
  await page.evaluate(() => {
    (window as unknown as { __injectThirdPartyPush: boolean }).__injectThirdPartyPush = true;
  });
  releaseModules();
  await waitForAppRouterHydration(page);
  // BrowserRoot's replay check ran in the hydration commit's passive effects.
  await page.waitForFunction(() => !window.__VINEXT_RSC_PENDING__);

  expect(page.url()).toBe(`${baseURL}/popstate-capture-guard?tp=1`);
  await expect(page.getByRole("heading", { name: "Page B" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Home" })).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __stayed?: boolean }).__stayed)).toBe(
    true,
  );
});

// Ported from Next.js's test/e2e/app-dir/back-before-hydration ("handles a
// traversal onto a third-party entry"). The app's writes go through vinext's
// history patch, installed before hydration, so they copy App Router state,
// as Next.js's raw writes before its patch don't: neither of them, nor a
// traversal between them, is replayed.
test("a traversal onto an app's own entry before the replay is left alone", async ({
  page,
  baseURL,
}, testInfo) => {
  test.skip(testInfo.project.name !== "app-router", "holds the dev server's module URLs");
  let releaseModules!: () => void;
  const modulesReleased = new Promise<void>((resolve) => {
    releaseModules = resolve;
  });
  // Hold only the page's client components: the browser entry, its history
  // patch and the bootstrap history write run, and hydration waits for them.
  await page.route(/\/popstate-capture-guard\/.*\.tsx(?:\?|$)/, async (route) => {
    await modulesReleased;
    await route.continue();
  });
  await page.goto(`${baseURL}/popstate-capture-guard/b`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => {
    const runtime = Reflect.get(window, Symbol.for("vinext.navigationRuntime")) as
      | { functions?: Record<string, unknown> }
      | undefined;
    const state = window.history.state as Record<string, unknown> | null;
    return (
      typeof runtime?.functions?.noteExternalHistoryWrite === "function" &&
      typeof state?.__vinext_historyIndex === "number"
    );
  });
  expect(await page.getByRole("heading", { name: "Page B" }).count()).toBe(1);
  expect(await page.evaluate(() => window.__VINEXT_HYDRATED_AT)).toBeUndefined();
  await page.evaluate(() => {
    (window as unknown as { __stayed: boolean }).__stayed = true;
    window.history.pushState({ a: 1 }, "", "/popstate-capture-guard?tp=1");
    window.history.pushState({ b: 2 }, "", "/popstate-capture-guard?tp=2");
  });
  await page.evaluate(() => window.history.back());
  await expect.poll(() => page.url()).toBe(`${baseURL}/popstate-capture-guard?tp=1`);
  releaseModules();
  await waitForAppRouterHydration(page);
  await page.waitForFunction(() => !window.__VINEXT_RSC_PENDING__);

  await expect(page.getByRole("heading", { name: "Page B" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Home" })).toHaveCount(0);
  expect(page.url()).toBe(`${baseURL}/popstate-capture-guard?tp=1`);
  expect(await page.evaluate(() => (window as unknown as { __stayed?: boolean }).__stayed)).toBe(
    true,
  );
});

// An app's push before the replay that reuses the traversed-to shallow entry's
// state carries its App Router state, as a raw push of an __NA state does
// before Next.js patches history, so the traversal is still replayed.
test("an app's push of a shallow entry's state before the replay is replayed", async ({
  page,
  baseURL,
}) => {
  const releaseModules = await reloadPageBHoldingClientModules(page, baseURL, {
    beforeNavigate: async () => {
      await page.evaluate(() =>
        window.history.pushState({ shallow: true }, "", "/popstate-capture-guard?shallow=1"),
      );
    },
  });
  await page.goBack({ waitUntil: "commit" });
  expect(page.url()).toBe(`${baseURL}/popstate-capture-guard?shallow=1`);
  await page.evaluate(() => {
    (window as unknown as { __injectThirdPartyPush: string }).__injectThirdPartyPush = "copy";
  });
  releaseModules();
  await waitForAppRouterHydration(page);

  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
  expect(page.url()).toBe(`${baseURL}/popstate-capture-guard?tp=1`);
  expect(await page.evaluate(() => (window as unknown as { __stayed?: boolean }).__stayed)).toBe(
    true,
  );
});

// Next.js publishes __NEXT_HYDRATED from Root, which wraps AppRouter, so its
// callback runs after the router's replay check: a history write from it
// doesn't stand in for the traversal.
test("a history write from __NEXT_HYDRATED_CB doesn't suppress the replay", async ({
  page,
  baseURL,
}) => {
  const releaseModules = await reloadPageBHoldingClientModules(page, baseURL);
  await page.goBack({ waitUntil: "commit" });
  expect(page.url()).toBe(`${baseURL}/popstate-capture-guard`);
  await page.evaluate(() => {
    (window as unknown as { __NEXT_HYDRATED_CB: () => void }).__NEXT_HYDRATED_CB = () =>
      window.history.pushState({ hydratedCallback: true }, "");
  });
  releaseModules();
  await waitForAppRouterHydration(page);

  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
  expect(page.url()).toBe(`${baseURL}/popstate-capture-guard`);
  expect(await page.evaluate(() => (window as unknown as { __stayed?: boolean }).__stayed)).toBe(
    true,
  );
});

// A push before hydration that copies the entry's App Router state is replayed
// as a traversal to the new entry, which then holds this document's history
// state, not the copied state of the document before the reload.
test("a pushState of copied App Router state before hydration gets fresh history state", async ({
  page,
  baseURL,
}) => {
  const releaseModules = await reloadPageBHoldingClientModules(page, baseURL);
  const copiedTreeSnapshotId = await page.evaluate(() => {
    const state = window.history.state as Record<string, unknown>;
    window.history.pushState(state, "", "/popstate-capture-guard/b?copied=1");
    return state.__vinext_treeSnapshotId;
  });
  expect(typeof copiedTreeSnapshotId).toBe("string");
  releaseModules();
  await waitForAppRouterHydration(page);

  await expect
    .poll(() =>
      page.evaluate(
        () => (window.history.state as Record<string, unknown> | null)?.__vinext_treeSnapshotId,
      ),
    )
    .not.toBe(copiedTreeSnapshotId);
  expect(
    await page.evaluate(
      () => typeof (window.history.state as Record<string, unknown>).__vinext_treeSnapshotId,
    ),
  ).toBe("string");
  await expect(page.getByRole("heading", { name: "Page B" })).toBeVisible();
  expect(page.url()).toBe(`${baseURL}/popstate-capture-guard/b?copied=1`);
  expect(await page.evaluate(() => (window as unknown as { __stayed?: boolean }).__stayed)).toBe(
    true,
  );
});

// The traversal moves window.location before the reloaded document hydrates,
// but the payload, and the query its client page hydrates with, are still the
// document's. Page C is stored in production, so its document hides the query
// and the browser supplies it. The replay then renders the traversed-to entry.
test("Back before a reloaded client page hydrates hydrates the page with its own query", async ({
  page,
  baseURL,
}) => {
  const hydrationErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" && /hydrat/i.test(message.text())) {
      hydrationErrors.push(message.text());
    }
  });
  const releaseModules = await reloadPageBHoldingClientModules(page, baseURL, {
    homeSearch: "?q=home",
    linkName: "C with a query",
    heading: "Page C",
  });
  expect(page.url()).toBe(`${baseURL}/popstate-capture-guard/c?q=c`);
  await page.goBack({ waitUntil: "commit" });
  expect(page.url()).toBe(`${baseURL}/popstate-capture-guard?q=home`);
  releaseModules();
  await waitForAppRouterHydration(page);

  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
  expect(page.url()).toBe(`${baseURL}/popstate-capture-guard?q=home`);
  expect(
    await page.evaluate(
      () =>
        (window as unknown as { __popstateCaptureQueries?: Array<string | undefined> })
          .__popstateCaptureQueries,
    ),
  ).toEqual(["c"]);
  expect(hydrationErrors).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { __stayed?: boolean }).__stayed)).toBe(
    true,
  );
});
