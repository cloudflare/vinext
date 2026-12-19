import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test, type Page } from "@playwright/test";
import { waitForHydration } from "../helpers";

const BASE = process.env.VINEXT_E2E_BASE_URL ?? "http://localhost:4173";
const pagePath = path.resolve(process.cwd(), "tests/fixtures/pages-basic/pages/hmr-state.tsx");
const mdxPagePath = path.resolve(process.cwd(), "tests/fixtures/pages-basic/pages/hmr-mdx.mdx");
const fixtureRoot = path.resolve(process.cwd(), "tests/fixtures/pages-basic");
const beforeHydrationUrl = `${BASE}/hmr-before-hydration`;

// Vite's chokidar watcher drops a file's change event that lands within 50ms of
// the previous one and never emits a trailing event, so an edit saved right
// after the previous one rendered can be lost on Linux. Wait out that window
// (with headroom for a busy dev server) before every fixture edit.
// https://github.com/paulmillr/chokidar/blob/3.6.0/index.js
const WATCHER_CHANGE_SETTLE_MS = 200;

async function editFixture(filePath: string, content: string): Promise<void> {
  await sleep(WATCHER_CHANGE_SETTLE_MS);
  await writeFile(filePath, content);
}

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function openBeforeHydration(
  page: Page,
  holdOldPageModule = false,
  modulePath = "/pages/hmr-before-hydration.tsx",
) {
  const held = signal();
  const requested = signal();
  const connected = signal();
  const messages: { type: string; event?: string; data?: unknown }[] = [];
  page.on("websocket", (ws) => {
    ws.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string" || !payload.startsWith("{")) return;
      const message = JSON.parse(payload) as (typeof messages)[number];
      messages.push(message);
      if (message.type === "connected") connected.resolve();
    });
  });
  const route = (url: URL) => url.pathname === modulePath;
  await page.route(route, async (request) => {
    const response = holdOldPageModule ? await request.fetch() : undefined;
    requested.resolve();
    await held.promise;
    if (response) await request.fulfill({ response });
    else await request.continue();
  });
  return {
    messages,
    release: held.resolve,
    open: async (url = beforeHydrationUrl) => {
      await page.goto(url, { waitUntil: "commit" });
      await Promise.all([requested.promise, connected.promise]);
      expect(await page.evaluate(() => window.__NEXT_HYDRATED)).toBeFalsy();
    },
  };
}

// Ported from Next.js: test/development/hmr-data-change-before-hydration/hmr-data-change-before-hydration.test.ts
// https://github.com/vercel/next.js/blob/cbd0dff0e70d8e9d4e16a3ca78936cea1ddc7e5a/test/development/hmr-data-change-before-hydration/hmr-data-change-before-hydration.test.ts
test("Pages HMR refreshes server data once after hydration", async ({ page, request }) => {
  const file = path.join(fixtureRoot, "lib/hmr-server-data.ts");
  const original = await readFile(file, "utf8");
  // The dependency also exists in Vite's client graph for a different page.
  const peer = await page.context().newPage();
  try {
    await peer.goto(`${BASE}/hmr-shared-client-data`);
    await waitForHydration(peer);
  } finally {
    await peer.close();
  }
  const hydration = await openBeforeHydration(page);
  let refreshes = 0;
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (
      request.resourceType() === "fetch" &&
      (pathname === "/hmr-before-hydration" || pathname.endsWith("/hmr-before-hydration.json"))
    ) {
      refreshes++;
    }
  });

  try {
    await hydration.open(`${beforeHydrationUrl}#data`);
    await expect(page.getByTestId("server-data")).toHaveText("Server data one");
    for (const version of ["two", "three"]) {
      const value = `Server data ${version}`;
      await editFixture(file, original.replace("Server data one", value));
      await expect
        .poll(async () => (await request.get(beforeHydrationUrl)).text())
        .toContain(value);
    }
    await expect
      .poll(
        () => hydration.messages.filter(({ event }) => event === "vinext:pages-data-update").length,
      )
      .toBe(2);
    expect(await page.evaluate(() => window.__NEXT_HYDRATED)).toBeFalsy();
    expect(refreshes).toBe(0);
    hydration.release();

    await expect(page.getByTestId("server-data")).toHaveText("Server data three");
    expect(refreshes).toBe(1);
    await expect(page).toHaveURL(`${beforeHydrationUrl}#data`);
  } finally {
    hydration.release();
    await editFixture(file, original);
  }
});

test("Pages HMR distinguishes component edits from consecutive inline server-data edits", async ({
  page,
  request,
}) => {
  const file = path.join(fixtureRoot, "pages/hmr-before-hydration.tsx");
  const original = await readFile(file, "utf8");
  const hydration = await openBeforeHydration(page, true);
  const dataUpdates = () =>
    hydration.messages.filter(({ event }) => event === "vinext:pages-data-update").length;
  let documentRequests = 0;
  page.on("request", (request) => {
    if (request.isNavigationRequest()) documentRequests++;
  });

  try {
    await hydration.open();
    const componentEdit = original.replace("Client version one", "Client version two");
    await editFixture(file, componentEdit);
    await expect.poll(() => hydration.messages.some(({ type }) => type === "update")).toBe(true);
    expect(dataUpdates()).toBe(0);

    for (const version of [1, 2]) {
      await editFixture(
        file,
        componentEdit.replace(
          "props: { message,",
          `props: { message: message + " inline ${version}",`,
        ),
      );
      await expect.poll(() => dataUpdates()).toBe(version);
    }
    await expect(page.getByTestId("server-data")).toHaveText("Server data one");
    hydration.release();
    await expect(page.getByTestId("server-data")).toHaveText("Server data one inline 2");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Client version two");
    expect(documentRequests).toBe(1);
    expect(await (await request.get(beforeHydrationUrl)).text()).toContain(
      "Server data one inline 2",
    );
  } finally {
    hydration.release();
    await editFixture(file, original);
  }
});

test("Pages HMR refreshes a server-data helper referenced by a TypeScript type", async ({
  page,
  request,
}) => {
  const file = path.join(fixtureRoot, "pages/hmr-typed-server-data.tsx");
  const url = `${BASE}/hmr-typed-server-data`;
  const original = await readFile(file, "utf8");
  const hydration = await openBeforeHydration(page, true, "/pages/hmr-typed-server-data.tsx");
  const data = page.getByTestId("typed-server-data");

  try {
    await hydration.open(url);
    await editFixture(file, original.replace('"one"', '"two"'));
    await expect.poll(async () => (await request.get(url)).text()).toContain(">two</p>");
    await expect
      .poll(() =>
        hydration.messages.some(
          ({ event, data }) =>
            event === "vinext:pages-data-update" &&
            Array.isArray(data) &&
            data.includes("/hmr-typed-server-data"),
        ),
      )
      .toBe(true);
    await expect(data).toHaveText("one");
    hydration.release();
    await expect(data).toHaveText("two");
  } finally {
    hydration.release();
    await editFixture(file, original);
  }
});

test("Pages HMR refreshes JSON data after hydration", async ({ page, request }) => {
  const file = path.join(fixtureRoot, "lib/hmr-server-data.json");
  const original = await readFile(file, "utf8");
  const hydration = await openBeforeHydration(page, true);
  let documentRequests = 0;
  page.on("request", (request) => {
    if (request.isNavigationRequest()) documentRequests++;
  });

  try {
    await hydration.open();
    await editFixture(file, original.replace("JSON data one", "JSON data two"));
    await expect
      .poll(async () => (await request.get(beforeHydrationUrl)).text())
      .toContain("JSON data two");
    await expect
      .poll(() => hydration.messages.some(({ event }) => event === "vinext:pages-data-update"))
      .toBe(true);
    await expect(page.getByTestId("json-data")).toHaveText("JSON data one");
    hydration.release();
    await expect(page.getByTestId("json-data")).toHaveText("JSON data two");
    expect(documentRequests).toBe(1);
  } finally {
    hydration.release();
    await editFixture(file, original);
  }
});

test("Pages HMR replays a middleware reload after hydration", async ({ page, request }) => {
  const file = path.join(fixtureRoot, "middleware.ts");
  const original = await readFile(file, "utf8");
  const hydration = await openBeforeHydration(page);
  const unrelatedError = page.waitForEvent("pageerror", {
    predicate: (error) => error.message.includes("unrelated script error"),
  });
  await page.addInitScript(() => {
    window.addEventListener("beforeunload", () => {
      sessionStorage.setItem("hmr-hydrated-before-reload", String(Boolean(window.__NEXT_HYDRATED)));
    });
  });

  try {
    await hydration.open();
    await expect(page.getByTestId("middleware")).toHaveText("Middleware one");
    await editFixture(file, original.replace("Middleware one", "Middleware two"));
    await expect
      .poll(async () => (await request.get(beforeHydrationUrl)).text())
      .toContain("Middleware two");
    await expect
      .poll(() => hydration.messages.some(({ type }) => type === "full-reload"))
      .toBe(true);
    await page.evaluate(() => {
      window.setTimeout(() => {
        throw new Error("unrelated script error");
      }, 0);
    });
    await unrelatedError;
    await expect(page.getByTestId("middleware")).toHaveText("Middleware one");
    hydration.release();

    await expect(page.getByTestId("middleware")).toHaveText("Middleware two");
    expect(await page.evaluate(() => sessionStorage.getItem("hmr-hydrated-before-reload"))).toBe(
      "true",
    );
  } finally {
    hydration.release();
    await editFixture(file, original);
  }
});

test("Pages HMR waits for the router on a static URL with a query", async ({ page }) => {
  const file = path.join(fixtureRoot, "middleware.ts");
  const original = await readFile(file, "utf8");
  const hydration = await openBeforeHydration(page, true, "/pages/hmr-state.tsx");
  let clockPaused = false;
  await page.clock.install();
  await page.addInitScript(() => {
    window.addEventListener("beforeunload", () => {
      const router = window.next?.router;
      sessionStorage.setItem(
        "hmr-router-ready-before-reload",
        String(router && "isReady" in router && router.isReady),
      );
    });
  });

  try {
    await hydration.open(`${BASE}/hmr-state?source=hmr`);
    await editFixture(file, original.replace("Middleware one", "Middleware two"));
    await expect
      .poll(() => hydration.messages.some(({ type }) => type === "full-reload"))
      .toBe(true);
    await page.clock.pauseAt(new Date(Date.now() + 500));
    clockPaused = true;
    hydration.release();
    await expect.poll(() => page.evaluate(() => window.__NEXT_HYDRATED)).toBe(true);
    expect(
      await page.evaluate(() => {
        const router = window.next?.router;
        return router && "isReady" in router && router.isReady;
      }),
    ).toBe(false);
    expect(
      await page.evaluate(() => sessionStorage.getItem("hmr-router-ready-before-reload")),
    ).toBeNull();
    const reloaded = page.waitForEvent("framenavigated", (frame) => frame === page.mainFrame());
    await page.clock.resume();
    clockPaused = false;
    await reloaded;
    expect(
      await page.evaluate(() => sessionStorage.getItem("hmr-router-ready-before-reload")),
    ).toBe("true");
  } finally {
    hydration.release();
    if (clockPaused) await page.clock.resume();
    await editFixture(file, original);
  }
});

test("Pages HMR recovers from an initial render error", async ({ page }) => {
  const file = path.join(fixtureRoot, "pages/hmr-before-hydration.tsx");
  const original = await readFile(file, "utf8");
  try {
    await editFixture(
      file,
      original.replace(
        "  return (",
        '  if (typeof window !== "undefined") throw new Error("Initial client render failed");\n  return (',
      ),
    );
    const renderError = page.waitForEvent("pageerror", {
      predicate: (error) => error.message.includes("Initial client render failed"),
    });
    await page.goto(beforeHydrationUrl);
    await renderError;
    expect(await page.evaluate(() => window.__NEXT_HYDRATED)).toBeFalsy();

    await editFixture(file, original.replace("Client version one", "Client render recovered"));
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Client render recovered");
    await waitForHydration(page);
  } finally {
    await editFixture(file, original);
  }
});

test("Pages HMR remains available when the hydration entry fails to load", async ({ page }) => {
  const file = path.join(fixtureRoot, "middleware.ts");
  const original = await readFile(file, "utf8");
  await page.route(
    (url) => url.searchParams.has("html-proxy"),
    (route) => route.abort(),
    { times: 1 },
  );
  const entryError = page.waitForEvent("pageerror", {
    predicate: (error) => /Failed to fetch dynamically imported module/.test(error.message),
  });

  try {
    await page.goto(beforeHydrationUrl);
    await entryError;
    expect(await page.evaluate(() => window.__NEXT_HYDRATED)).toBeFalsy();

    await editFixture(file, original.replace("Middleware one", "Middleware recovered"));
    await expect(page.getByTestId("middleware")).toHaveText("Middleware recovered");
    await waitForHydration(page);
  } finally {
    await editFixture(file, original);
  }
});

test("Pages HMR applies a client update after hydration", async ({ page }) => {
  const file = path.join(fixtureRoot, "pages/hmr-before-hydration.tsx");
  const original = await readFile(file, "utf8");
  const hydration = await openBeforeHydration(page, true);

  try {
    await hydration.open();
    await editFixture(file, original.replace("Client version one", "Client version two"));
    await expect.poll(() => hydration.messages.some(({ type }) => type === "update")).toBe(true);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Client version one");
    expect(await page.evaluate(() => window.__NEXT_HYDRATED)).toBeFalsy();
    hydration.release();

    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Client version two");
    expect(hydration.messages.some(({ event }) => event === "vinext:pages-data-update")).toBe(
      false,
    );
  } finally {
    hydration.release();
    await editFixture(file, original);
  }
});

async function expectHmrHead(
  page: Page,
  content: string,
  title: string,
  position: "before-document" | "after-document",
): Promise<void> {
  const hmrHead = page.locator('meta[name="hmr-head"]');
  await expect(hmrHead).toHaveCount(1);
  await expect(hmrHead).toHaveAttribute("content", content);
  await expect(page.locator("title")).toHaveCount(1);
  await expect(page).toHaveTitle(title);

  const positions = await page.locator("head").evaluate((head) => {
    const children = [...head.children];
    return [
      'meta[charset="utf-8"]',
      'meta[name="viewport"]',
      "title",
      'meta[name="hmr-head"]',
      'meta[name="description"]',
    ].map((selector) => children.findIndex((child) => child.matches(selector)));
  });
  expect(positions.every((position) => position >= 0)).toBe(true);
  expect(positions[0]).toBeLessThan(positions[1]!);
  expect(positions[1]).toBeLessThan(positions[2]!);
  if (position === "before-document") {
    expect(positions[2]).toBeLessThan(positions[3]!);
    expect(positions[3]).toBeLessThan(positions[4]!);
  } else {
    // Next.js's head-manager appends genuinely changed tags after unmanaged
    // custom Document children during Fast Refresh.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/client/head-manager.ts
    expect(positions[2]).toBeLessThan(positions[4]!);
    expect(positions[4]).toBeLessThan(positions[3]!);
  }
}

async function getHmrEffectCount(page: Page): Promise<number> {
  return await page.evaluate(
    () => (window as typeof window & { __HMR_EFFECT_COUNT__?: number }).__HMR_EFFECT_COUNT__ ?? 0,
  );
}

async function waitForHmrEffectAfter(page: Page, previousCount: number): Promise<void> {
  await expect.poll(() => getHmrEffectCount(page)).toBeGreaterThan(previousCount);
}

// Ported from Next.js:
// test/development/pages-dir/custom-app-hmr/index.test.ts
// test/development/basic/hmr/run-error-recovery-hmr-test.util.ts
// https://github.com/vercel/next.js/tree/canary/test/development/pages-dir/custom-app-hmr
test("Pages Fast Refresh preserves state and recovers from syntax errors", async ({ page }) => {
  const original = await readFile(pagePath, "utf8");

  try {
    await page.goto(`${BASE}/hmr-state`);
    await waitForHydration(page);
    await expectHmrHead(page, "Head version one", "HMR title one", "before-document");
    await page.evaluate(() => {
      const target = window as typeof window & {
        __HMR_HEAD_NODE__?: Element | null;
        __HMR_TITLE_NODE__?: Element | null;
      };
      target.__HMR_HEAD_NODE__ = document.querySelector('meta[name="hmr-head"]');
      target.__HMR_TITLE_NODE__ = document.querySelector("title");
    });
    const clickEffectCount = await getHmrEffectCount(page);
    await page.getByTestId("increment").click();
    await expect(page.getByTestId("count")).toHaveText("Count: 1");
    await waitForHmrEffectAfter(page, clickEffectCount);
    await page.evaluate(() => {
      (window as unknown as { __HMR_MARKER__: true }).__HMR_MARKER__ = true;
    });

    const versionTwo = original.replace(">Version one</h1>", ">Version two</h1>");
    const bodyEffectCount = await getHmrEffectCount(page);
    await editFixture(pagePath, versionTwo);
    await expect(page.getByTestId("version")).toHaveText("Version two");
    await waitForHmrEffectAfter(page, bodyEffectCount);
    await expectHmrHead(page, "Head version one", "HMR title one", "before-document");
    await expect(page.getByTestId("count")).toHaveText("Count: 1");
    expect(
      await page.evaluate(() => (window as unknown as { __HMR_MARKER__?: true }).__HMR_MARKER__),
    ).toBe(true);

    const remounted = versionTwo
      .replace('key="head-instance-one"', 'key="head-instance-two"')
      .replace(">Version two</h1>", ">Version remounted</h1>");
    const remountEffectCount = await getHmrEffectCount(page);
    await editFixture(pagePath, remounted);
    await expect(page.getByTestId("version")).toHaveText("Version remounted");
    await waitForHmrEffectAfter(page, remountEffectCount);
    await expectHmrHead(page, "Head version one", "HMR title one", "before-document");
    expect(
      await page.evaluate(() => {
        const target = window as typeof window & {
          __HMR_HEAD_NODE__?: Element | null;
          __HMR_TITLE_NODE__?: Element | null;
        };
        return (
          target.__HMR_HEAD_NODE__ === document.querySelector('meta[name="hmr-head"]') &&
          target.__HMR_TITLE_NODE__ === document.querySelector("title")
        );
      }),
    ).toBe(true);

    const changedHead = remounted
      .replace('content="Head version one"', 'content="Head version two"')
      .replace("HMR title one", "HMR title two");
    await editFixture(pagePath, changedHead);
    await expectHmrHead(page, "Head version two", "HMR title two", "after-document");
    expect(
      await page.evaluate(() => {
        const target = window as typeof window & {
          __HMR_HEAD_NODE__?: Element | null;
          __HMR_TITLE_NODE__?: Element | null;
        };
        return {
          headReplaced:
            target.__HMR_HEAD_NODE__ !== document.querySelector('meta[name="hmr-head"]'),
          titlePreserved: target.__HMR_TITLE_NODE__ === document.querySelector("title"),
        };
      }),
    ).toEqual({ headReplaced: true, titlePreserved: true });
    await expect(page.getByTestId("count")).toHaveText("Count: 1");
    expect(
      await page.evaluate(() => (window as unknown as { __HMR_MARKER__?: true }).__HMR_MARKER__),
    ).toBe(true);

    await editFixture(pagePath, original.replace("return (", "return <<<BROKEN>>> ("));
    await page.waitForTimeout(1_000);

    await editFixture(
      pagePath,
      original
        .replace("Head version one", "Head version recovered")
        .replace("HMR title one", "HMR title recovered")
        .replace("Version one", "Version recovered"),
    );
    await expect(page.getByTestId("version")).toHaveText("Version recovered");
    await expectHmrHead(page, "Head version recovered", "HMR title recovered", "after-document");
    await expect(page.getByTestId("count")).toHaveText("Count: 1");
    expect(
      await page.evaluate(() => (window as unknown as { __HMR_MARKER__?: true }).__HMR_MARKER__),
    ).toBe(true);
  } finally {
    await editFixture(pagePath, original);
  }
});

// Ported from Next.js:
// test/development/acceptance/ReactRefreshRegression.test.ts
// https://github.com/vercel/next.js/blob/canary/test/development/acceptance/ReactRefreshRegression.test.ts
test("Pages Fast Refresh updates MDX routes without a full reload", async ({ page }) => {
  const original = await readFile(mdxPagePath, "utf8");

  try {
    await page.goto(`${BASE}/hmr-mdx`);
    await waitForHydration(page);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("MDX version one");
    await page.evaluate(() => {
      (window as unknown as { __HMR_MARKER__: true }).__HMR_MARKER__ = true;
    });

    await editFixture(mdxPagePath, original.replace("version one", "version two"));
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("MDX version two");
    expect(
      await page.evaluate(() => (window as unknown as { __HMR_MARKER__?: true }).__HMR_MARKER__),
    ).toBe(true);

    await editFixture(mdxPagePath, original.replace("version one", "version three"));
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("MDX version three");
    expect(
      await page.evaluate(() => (window as unknown as { __HMR_MARKER__?: true }).__HMR_MARKER__),
    ).toBe(true);
  } finally {
    await editFixture(mdxPagePath, original);
  }
});
