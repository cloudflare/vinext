import { test, expect, type Page } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { isAppRouterRscRequestForPath, waitForAppRouterHydration } from "../helpers";

const BASE = "http://localhost:4174";
const SERVER_HMR_TOGGLE_FILE = path.join(
  process.cwd(),
  "tests/fixtures/app-basic/app/dev-overlay-hmr-toggle/server-hmr-toggle.tsx",
);
const LAYOUT_HMR_TOGGLE_FILE = path.join(
  process.cwd(),
  "tests/fixtures/app-basic/app/dev-overlay-layout-hmr-toggle/layout-hmr-toggle.tsx",
);
const CLIENT_HMR_TOGGLE_FILE = path.join(
  process.cwd(),
  "tests/fixtures/app-basic/app/dev-overlay-client-hmr-toggle/client-hmr-toggle.tsx",
);
const ATTRIBUTE_MISMATCH_FILE = path.join(
  process.cwd(),
  "tests/fixtures/app-basic/app/dev-overlay-attribute-hydration/attribute-mismatch.tsx",
);
const ATTRIBUTE_MISMATCH_BROKEN = `"use client";

// Attribute-only hydration mismatch: the server renders aria-label="auto" and
// the browser "light". React 19 reports it through console.error alone and
// keeps the server's attribute.
const isClient = typeof window !== "undefined";

export function AttributeMismatch() {
  return (
    <button
      data-testid="attribute-mismatch-button"
      aria-label={isClient ? "light" : "auto"}
      aria-live="polite"
    >
      Theme
    </button>
  );
}
`;
const ATTRIBUTE_MISMATCH_FIXED = `"use client";

export function AttributeMismatch() {
  return (
    <button data-testid="attribute-mismatch-button" aria-label="auto" aria-live="polite">
      Theme fixed
    </button>
  );
}
`;
const SERVER_HMR_TOGGLE_CLEAN = `export function ServerHmrToggle() {
  return <p data-testid="server-hmr-toggle">server hmr clean</p>;
}
`;
const SERVER_HMR_TOGGLE_BROKEN = `export function ServerHmrToggle() {
  throw new Error("server hmr toggle failure");
  return <p data-testid="server-hmr-toggle">server hmr clean</p>;
}
`;
const SERVER_HMR_TOGGLE_BUILD_ERROR = `export function ServerHmrToggle() {
  return <p data-testid="server-hmr-toggle" className="broken>server hmr clean</p>;
}
`;
const LAYOUT_HMR_TOGGLE_CLEAN = `export function LayoutHmrToggle() {
  return <p data-testid="layout-hmr-toggle">layout hmr clean</p>;
}
`;
const LAYOUT_HMR_TOGGLE_BROKEN = `export function LayoutHmrToggle() {
  throw new Error("layout hmr toggle failure");
  return <p data-testid="layout-hmr-toggle">layout hmr clean</p>;
}
`;
const CLIENT_HMR_TOGGLE_CLEAN = `"use client";

export function ClientHmrToggle() {
  return <p data-testid="client-hmr-toggle">client hmr clean</p>;
}
`;
const CLIENT_HMR_TOGGLE_BROKEN = `"use client";

export function ClientHmrToggle() {
  throw new Error("client hmr toggle failure");
  return <p data-testid="client-hmr-toggle">client hmr clean</p>;
}
`;
const CLIENT_HMR_TOGGLE_BROKEN_UPDATED = `"use client";

export function ClientHmrToggle() {
  throw new Error("client hmr updated failure");
  return <p data-testid="client-hmr-toggle">client hmr clean</p>;
}
`;
const CLIENT_HMR_TOGGLE_BUILD_ERROR = `"use client";

export function ClientHmrToggle() {
  return <p data-testid="client-hmr-toggle" className="broken>client hmr clean</p>;
}
`;

async function restoreHmrToggleFiles(): Promise<void> {
  await writeFileIfChanged(SERVER_HMR_TOGGLE_FILE, SERVER_HMR_TOGGLE_CLEAN);
  await writeFileIfChanged(LAYOUT_HMR_TOGGLE_FILE, LAYOUT_HMR_TOGGLE_CLEAN);
  await writeFileIfChanged(CLIENT_HMR_TOGGLE_FILE, CLIENT_HMR_TOGGLE_CLEAN);
  await writeFileIfChanged(ATTRIBUTE_MISMATCH_FILE, ATTRIBUTE_MISMATCH_BROKEN);
}

async function writeFileIfChanged(file: string, content: string): Promise<void> {
  const current = await readFile(file, "utf8");
  if (current !== content) {
    await writeHmrToggleFile(file, content);
  }
}

// Vite's file watcher (chokidar) drops a change event for a file that comes
// within 50 ms of the previous one for that file, and never reports it later.
// An error can reach the overlay faster than that, so a test that writes the
// fix as soon as the error shows can have its write dropped: Vite keeps the
// previous module and the overlay stays up. Space writes to the same file well
// past that window.
const HMR_TOGGLE_WRITE_GAP_MS = 200;
const lastHmrToggleWrite = new Map<string, number>();

async function writeHmrToggleFile(file: string, content: string): Promise<void> {
  const last = lastHmrToggleWrite.get(file);
  const wait = last === undefined ? 0 : last + HMR_TOGGLE_WRITE_GAP_MS - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  await writeFile(file, content);
  lastHmrToggleWrite.set(file, Date.now());
}

// React doesn't attach onClick until hydration completes. The click can land
// before that, so retry until the overlay (or its minimized indicator) shows
// up — matches the hydration-aware polling in error-interactive.spec.ts.
async function clickUntilOverlay(page: Page, triggerTestId: string): Promise<void> {
  const trigger = page.getByTestId(triggerTestId);
  const dialog = page.getByTestId("vinext-dev-error-overlay");
  const indicator = page.getByTestId("vinext-dev-error-indicator");
  // Either the dialog or the corner indicator means the click landed.
  const visibleSurface = dialog.or(indicator);

  await expect(trigger).toBeVisible({ timeout: 10_000 });
  await expect(async () => {
    await trigger.click({ noWaitAfter: true });
    await expect(visibleSurface.first()).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });

  // Caught errors start minimized; expand so callers can assert against the
  // full dialog content. Dialog-already-visible cases (window-error,
  // unhandled-rejection, etc.) are no-ops here.
  if ((await indicator.count()) > 0 && (await dialog.count()) === 0) {
    await indicator.click();
    await expect(dialog).toBeVisible({ timeout: 2_000 });
  }
}

test.describe("Dev error overlay", () => {
  test("surfaces React render errors with no error.tsx boundary", async ({ page }) => {
    await page.goto(`${BASE}/dev-overlay-test`);
    await expect(page.getByTestId("dev-overlay-content")).toBeVisible();

    await clickUntilOverlay(page, "trigger-render-error");

    // Title may be "Runtime Error" (caught by NotFoundBoundary's
    // getDerivedStateFromError before it rethrows) or "Unhandled Runtime Error"
    // depending on which React error callback fires last. Either is fine — the
    // point is that the developer sees the error.
    await expect(page.getByTestId("vinext-dev-error-title")).toContainText("Runtime Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
      "DropZone is not defined",
    );
  });

  test("surfaces an error that only the HTML render throws", async ({ page }) => {
    // The shell error sends the `__next_error__` document, and the browser
    // renders the page without the error, so only the document carries it.
    const response = await page.goto(`${BASE}/dev-overlay-ssr-only-throw`);
    expect(response?.status()).toBe(500);
    await expect(page.getByTestId("ssr-only-throw-content")).toBeVisible();

    const dialog = page.getByTestId("vinext-dev-error-overlay");
    const indicator = page.getByTestId("vinext-dev-error-indicator");
    await expect(dialog.or(indicator).first()).toBeVisible({ timeout: 10_000 });
    if ((await dialog.count()) === 0) await indicator.click();
    await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
      "ssr-only render failure",
    );

    // Client-rendering the error document clears the body, which detaches the
    // host of an overlay mounted before it commits. Removing the host stands
    // in for that: the next error attaches it again.
    await page.evaluate(() => {
      document.getElementById("__vinext_dev_error_overlay_root")?.remove();
      setTimeout(() => {
        throw new Error("error after the body was cleared");
      });
    });
    await expect(page.locator("#__vinext_dev_error_overlay_root")).toBeAttached();
    await expect(page.getByTestId("vinext-dev-error-pagination")).toBeVisible();
  });

  test("reports an error the browser's render throws again once", async ({ page }) => {
    // The client page throws in the HTML render and again in the browser,
    // where global-error.tsx catches it.
    const response = await page.goto(`${BASE}/nextjs-compat/global-error-ssr`);
    expect(response?.status()).toBe(500);
    await page.waitForLoadState("networkidle");
    await expect(page.locator('[data-testid="global-error-message"]')).toHaveText(
      "client page error",
    );

    const dialog = page.getByTestId("vinext-dev-error-overlay");
    const indicator = page.getByTestId("vinext-dev-error-indicator");
    await expect(dialog.or(indicator).first()).toBeVisible({ timeout: 10_000 });
    if ((await dialog.count()) === 0) await indicator.click();
    // A root-level boundary caught the browser's error, so the replay drops
    // the document's copy and the overlay shows only the browser's report.
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as Window & { __VINEXT_INITIAL_DEV_ERRORS__?: unknown[] })
              .__VINEXT_INITIAL_DEV_ERRORS__?.length,
        ),
      )
      .toBe(0);
    await expect(page.getByTestId("vinext-dev-error-title")).toContainText("Runtime Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toContainText("client page error");
    await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();
  });

  test("replays no HTML render error once global-error.tsx catches the browser's", async ({
    page,
  }) => {
    // The browser's render throws again with a different message, and
    // global-error.tsx catches it.
    const response = await page.goto(`${BASE}/dev-overlay-root-rethrow`);
    expect(response?.status()).toBe(500);
    await page.waitForLoadState("networkidle");
    await expect(page.getByTestId("global-error-message")).toHaveText(
      "root rethrow in the browser",
    );

    const dialog = page.getByTestId("vinext-dev-error-overlay");
    const indicator = page.getByTestId("vinext-dev-error-indicator");
    await expect(dialog.or(indicator).first()).toBeVisible({ timeout: 10_000 });
    if ((await dialog.count()) === 0) await indicator.click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as Window & { __VINEXT_INITIAL_DEV_ERRORS__?: unknown[] })
              .__VINEXT_INITIAL_DEV_ERRORS__?.length,
        ),
      )
      .toBe(0);
    await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
      "root rethrow in the browser",
    );
    await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();
  });

  test("replays the HTML render error when global-error.tsx throws in the browser", async ({
    page,
  }) => {
    // React reports only global-error.tsx's throw, which the default global
    // error catches, so the replay still reports the page's error.
    const response = await page.goto(`${BASE}/dev-overlay-root-rethrow/global-error-throws`);
    expect(response?.status()).toBe(500);
    await page.waitForLoadState("networkidle");

    const dialog = page.getByTestId("vinext-dev-error-overlay");
    const indicator = page.getByTestId("vinext-dev-error-indicator");
    await expect(dialog.or(indicator).first()).toBeVisible({ timeout: 10_000 });
    if ((await dialog.count()) === 0) await indicator.click();
    await expect(page.getByTestId("vinext-dev-error-counter")).toHaveText("2 of 2");
    await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
      "root rethrow on the server",
    );
    await page.getByTestId("vinext-dev-error-prev").click();
    await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
      "global error threw in the browser",
    );
  });

  // Ported from Next.js: test/development/acceptance-app/hydration-error.test.ts
  // "should show correct hydration error when extra attributes set on server"
  // https://github.com/vercel/next.js/blob/canary/test/development/acceptance-app/hydration-error.test.ts
  test("surfaces an attribute-only hydration mismatch as a collapsed Console Error", async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto(`${BASE}/dev-overlay-attribute-hydration`);
    await waitForAppRouterHydration(page);

    // React still logs the mismatch to the browser console...
    await expect
      .poll(() => consoleErrors.filter((t) => t.includes("didn't match the client properties")))
      .toHaveLength(1);
    // ...and keeps the server's attribute: React doesn't patch it up, so this
    // is not a recoverable error that regenerates the tree.
    await expect(page.getByTestId("attribute-mismatch-button")).toHaveAttribute(
      "aria-label",
      "auto",
    );

    // Next.js shows console errors collapsed (toDisplayCollapsedRedbox).
    const dialog = page.getByTestId("vinext-dev-error-overlay");
    const indicator = page.getByTestId("vinext-dev-error-indicator");
    await expect(indicator).toBeVisible({ timeout: 10_000 });
    await expect(dialog).toBeHidden();
    await expect(page.getByTestId("vinext-dev-error-indicator-count")).toHaveText("1");

    await indicator.click();
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Console Error");
    const message = page.getByTestId("vinext-dev-error-message");
    await expect(message).toContainText(
      "A tree hydrated but some attributes of the server rendered HTML didn't match the client properties. This won't be patched up.",
    );
    await expect(message).toContainText("https://react.dev/link/hydration-mismatch");
    await expect(message).toContainText('+ aria-label="light"');
    await expect(message).toContainText('- aria-label="auto"');
    // The owner stack maps to the component that rendered the button.
    await expect(page.getByTestId("vinext-dev-error-code-frame")).toContainText(
      "attribute-mismatch.tsx",
    );
    // One entry: the overlay's own handling doesn't report it twice.
    await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();
  });

  // Ported from Next.js:
  // test/development/app-dir/capture-console-error-owner-stack/capture-console-error-owner-stack.test.ts
  // "should capture browser console error and format the error message"
  test("surfaces a browser console.error with its format arguments applied", async ({ page }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    await page.goto(`${BASE}/dev-overlay-test`);
    await expect(page.getByTestId("dev-overlay-content")).toBeVisible();

    await clickUntilOverlay(page, "trigger-console-error");

    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Console Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText(
      "trigger an console <error>",
    );
    // A browser console.error carries no environment label.
    await expect(page.getByTestId("vinext-dev-error-environment")).toHaveCount(0);
    await expect(page.getByTestId("vinext-dev-error-code-frame")).toContainText(
      "dev-overlay-triggers.tsx",
    );
    // The browser console still receives the call (Playwright's msg.text()
    // doesn't apply format arguments).
    expect(consoleErrors).toContain("trigger an console <%s> error");
  });

  // Ported from Next.js:
  // test/development/app-dir/capture-console-error-owner-stack/capture-console-error-owner-stack.test.ts
  // "should capture browser console error in render and dedupe when multi same errors logged"
  test("shows a console.error logged on every render once", async ({ page }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    await page.goto(`${BASE}/dev-overlay-console-error-render`);
    await waitForAppRouterHydration(page);
    await expect(page.getByTestId("console-error-render-count")).toHaveText("3");
    // Each render logged it to the browser console...
    expect(
      consoleErrors.filter((t) => t.includes("trigger an console.error in render")).length,
    ).toBeGreaterThanOrEqual(3);

    // ...and the overlay holds one entry for it.
    const indicator = page.getByTestId("vinext-dev-error-indicator");
    await expect(indicator).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("vinext-dev-error-indicator-count")).toHaveText("1");
    await indicator.click();
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Console Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText(
      "trigger an console.error in render",
    );
    await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();
  });

  // Ported from Next.js:
  // test/development/app-dir/capture-console-error-owner-stack/capture-console-error-owner-stack.test.ts
  // "should be able to capture rsc logged error"
  test("labels a console.error React replays from a server component", async ({ page }) => {
    await page.goto(`${BASE}/dev-overlay-rsc-console-error`);
    await waitForAppRouterHydration(page);

    const indicator = page.getByTestId("vinext-dev-error-indicator");
    await expect(indicator).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("vinext-dev-error-indicator-count")).toHaveText("1");
    await indicator.click();
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Console Error");
    await expect(page.getByTestId("vinext-dev-error-environment")).toHaveText("Server");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText("rsc console boom");
  });

  test("keeps a logged Error that is then thrown as one Console Error", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${BASE}/dev-overlay-test`);
    await expect(page.getByTestId("dev-overlay-content")).toBeVisible();

    await clickUntilOverlay(page, "trigger-console-error-then-throw");
    // The throw reached window.onerror too...
    await expect.poll(() => pageErrors).toContain("logged then thrown");
    // ...and the overlay still holds the one Console Error entry.
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Console Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText("logged then thrown");
    await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();
  });

  test("keeps a thrown Error deduplicated with a logged one as one Console Error", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${BASE}/dev-overlay-test`);
    await expect(page.getByTestId("dev-overlay-content")).toBeVisible();

    await clickUntilOverlay(page, "trigger-console-error-twins-then-throw");
    await expect.poll(() => pageErrors).toContain("one call site");
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Console Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText("one call site");
    await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();
  });

  test("keeps a logged error-like value that is then rejected as one Console Error", async ({
    page,
  }) => {
    await page.goto(`${BASE}/dev-overlay-test`);
    await expect(page.getByTestId("dev-overlay-content")).toBeVisible();

    await clickUntilOverlay(page, "trigger-console-error-like-then-reject");
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Console Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText(
      "error-like logged then rejected",
    );
    // Let the rejection from the timer land before counting entries.
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
    await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Console Error");
    // The value has no stack, so the entry shows none, as in Next.js.
    await expect(page.getByTestId("vinext-dev-error-stack-container")).toHaveCount(0);
    await expect(page.getByTestId("vinext-dev-error-code-frame")).toHaveCount(0);
  });

  test("keeps an unlogged Error equal to a logged one, then thrown, as one Console Error", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${BASE}/dev-overlay-test`);
    await expect(page.getByTestId("dev-overlay-content")).toBeVisible();

    await clickUntilOverlay(page, "trigger-console-error-then-throw-twin");
    await expect.poll(() => pageErrors).toContain("only the first one logged");
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Console Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText(
      "only the first one logged",
    );
    await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();
  });

  test("keeps an Error logged after an equal one was thrown, then thrown too, as one entry", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${BASE}/dev-overlay-test`);
    await expect(page.getByTestId("dev-overlay-content")).toBeVisible();

    await clickUntilOverlay(page, "trigger-throw-then-console-error-twin-then-throw");
    // Both Errors were thrown...
    await expect
      .poll(() => pageErrors.filter((m) => m === "thrown, then an equal one logged").length)
      .toBe(2);
    // ...and the overlay holds the one entry the first throw added.
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Unhandled Script Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText(
      "thrown, then an equal one logged",
    );
    await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();
  });

  test("keeps an Error logged and then thrown in the same render as one Console Error", async ({
    page,
  }) => {
    await page.goto(`${BASE}/dev-overlay-console-value`);
    await waitForAppRouterHydration(page);

    await page.getByTestId("trigger-console-error-then-throw-in-render").click();
    await expect(page.getByTestId("console-value-error-boundary")).toBeVisible();
    // React reports the throw before the console report's microtask runs; as
    // in Next.js, where every report is queued in order, the Console Error is
    // the one entry. React's retry of the render logs a second, equal Error,
    // which is the same entry too.
    const indicator = page.getByTestId("vinext-dev-error-indicator");
    await expect(indicator).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("vinext-dev-error-indicator-count")).toHaveText("1");
    await indicator.click();
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Console Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText(
      "logged then thrown in render",
    );
    await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();
  });

  test("keeps an Error logged and then an equal one thrown in the same task as one Console Error", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${BASE}/dev-overlay-test`);
    await waitForAppRouterHydration(page);

    await page.getByTestId("trigger-console-error-then-throw-twin-sync").click();
    // React reports the throw to the window before the console report's
    // microtask runs; the earlier, collapsed Console Error still wins.
    await expect.poll(() => pageErrors).toContain("logged, then an equal one thrown");
    const indicator = page.getByTestId("vinext-dev-error-indicator");
    await expect(indicator).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("vinext-dev-error-overlay")).toBeHidden();
    await expect(page.getByTestId("vinext-dev-error-indicator-count")).toHaveText("1");
    await indicator.click();
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Console Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText(
      "logged, then an equal one thrown",
    );
  });

  test("keeps a caught Error that is logged and then thrown again as one entry", async ({
    page,
  }) => {
    await page.goto(`${BASE}/dev-overlay-console-value`);
    await waitForAppRouterHydration(page);

    await page.getByTestId("trigger-throw-log-rethrow").click();
    const dialog = page.getByTestId("vinext-dev-error-overlay");
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Runtime Error");

    // The dialog covers the page, so click the boundary's button directly.
    await page.getByTestId("log-then-rethrow").dispatchEvent("click");
    // The thrower rendered again and the boundary caught it again.
    await expect(page.getByTestId("log-then-rethrow")).toBeVisible();
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText(
      "thrown, logged, thrown again",
    );
    await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();
  });

  test("logs and shows an Error whose stack is not a string", async ({ page }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${BASE}/dev-overlay-test`);
    await waitForAppRouterHydration(page);

    await page.getByTestId("trigger-console-error-non-string-stack").click();
    const indicator = page.getByTestId("vinext-dev-error-indicator");
    await expect(indicator).toBeVisible({ timeout: 10_000 });
    await indicator.click();
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Console Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText(
      "logged with a non-string stack",
    );
    await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();
    // The browser console still got the call, and nothing threw.
    expect(consoleErrors.some((text) => text.includes("logged with a non-string stack"))).toBe(
      true,
    );
    expect(pageErrors).toEqual([]);
  });

  test("keeps a caught Error logged in componentDidCatch behind a queued log as one entry", async ({
    page,
  }) => {
    await page.goto(`${BASE}/dev-overlay-console-value`);
    await waitForAppRouterHydration(page);

    await page.getByTestId("trigger-did-catch-logger").click();
    const dialog = page.getByTestId("vinext-dev-error-overlay");
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("vinext-dev-error-counter")).toHaveText(/of 2$/);

    // The dialog covers the page, so click the boundary's button directly.
    await page.getByTestId("did-catch-retry").dispatchEvent("click");
    // The thrower rendered again and the boundary caught it again.
    await expect(page.getByTestId("did-catch-retry")).toBeVisible();
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
    // Still the logged Error's Console Error and the caught Error's entry.
    await expect(page.getByTestId("vinext-dev-error-counter")).toHaveText(/of 2$/);
  });

  test("shows the same logged Error again once the overlay is dismissed", async ({ page }) => {
    await page.goto(`${BASE}/dev-overlay-test`);
    await expect(page.getByTestId("dev-overlay-content")).toBeVisible();

    await clickUntilOverlay(page, "trigger-console-error-same-object");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText(
      "logged again after dismissal",
    );
    await page.getByTestId("vinext-dev-error-close").click();
    await expect(page.getByTestId("vinext-dev-error-overlay")).toBeHidden();
    await expect(page.getByTestId("vinext-dev-error-indicator")).toBeHidden();

    await page.getByTestId("trigger-console-error-same-object").click();
    await expect(page.getByTestId("vinext-dev-error-indicator")).toBeVisible();
    await expect(page.getByTestId("vinext-dev-error-indicator-count")).toHaveText("1");
  });

  test("reports a thrown plain value that was only logged as a console.error argument", async ({
    page,
  }) => {
    await page.goto(`${BASE}/dev-overlay-console-value`);
    await waitForAppRouterHydration(page);

    await page.getByTestId("trigger-console-value-then-throw").click();
    await expect(page.getByTestId("console-value-error-boundary")).toBeVisible();
    // Two entries: the formatted console message, and error.tsx's catch of
    // the thrown value.
    await expect(page.getByTestId("vinext-dev-error-overlay")).toBeVisible();
    await expect(page.getByTestId("vinext-dev-error-counter")).toHaveText(/of 2$/);
    const titles: string[] = [];
    for (let i = 0; i < 2; i++) {
      titles.push((await page.getByTestId("vinext-dev-error-title").textContent()) ?? "");
      await page.keyboard.press("ArrowLeft");
    }
    expect(titles.sort()).toEqual(["Console Error", "Runtime Error"]);
  });

  test("surfaces a console.error logged during startup, before hydration", async ({ page }) => {
    // The route manifest import starts as soon as the App Router boots; when
    // it fails, the runtime logs it through console.error.
    await page.route(/vinext-app-route-manifest/, (route) => route.abort());
    await page.goto(`${BASE}/dev-overlay-test`);
    await expect(page.getByTestId("dev-overlay-content")).toBeVisible();

    const indicator = page.getByTestId("vinext-dev-error-indicator");
    await expect(indicator).toBeVisible({ timeout: 10_000 });
    await indicator.click();
    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Console Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
      "vinext-app-route-manifest",
    );
  });

  test("surfaces global script errors via window.onerror", async ({ page }) => {
    await page.goto(`${BASE}/dev-overlay-test`);
    await expect(page.getByTestId("dev-overlay-content")).toBeVisible();

    await clickUntilOverlay(page, "trigger-window-error");

    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Unhandled Script Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
      "uncaught timer error",
    );
  });

  // Next.js only reports window "error" events that carry an `error` value:
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/next-devtools/userspace/app/errors/use-error-handler.ts
  test("ignores window error events without an error value (ResizeObserver loop)", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const messages: string[] = [];
      (window as unknown as { __nullErrorMessages: string[] }).__nullErrorMessages = messages;
      window.addEventListener("error", (event) => {
        if (event.error === null) messages.push(event.message);
      });
    });
    await page.goto(`${BASE}/dev-overlay-test`);
    await waitForAppRouterHydration(page);

    await page.getByTestId("trigger-resize-observer-loop").click();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __nullErrorMessages: string[] }).__nullErrorMessages,
        ),
      )
      .toContainEqual(expect.stringContaining("ResizeObserver loop"));

    // The browser event has already been dispatched to every listener. A real
    // error reported afterwards must be the only entry in the overlay.
    await page.evaluate(() => {
      setTimeout(() => {
        throw new Error("real error after resize loop");
      }, 0);
    });
    await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
      "real error after resize loop",
    );
    await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();
  });

  // Next.js coerces non-Error values before reporting uncaught errors in dev:
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/client/react-client-callbacks/error-boundary-callbacks.ts
  test("surfaces a falsy value that reaches the implicit root error boundary", async ({ page }) => {
    await page.goto(`${BASE}/dev-overlay-global-error-throw-undefined`);
    await waitForAppRouterHydration(page);

    await page.getByTestId("trigger-global-error-throw-undefined").click();

    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Unhandled Script Error");
    await expect(page.getByTestId("vinext-dev-error-message")).toHaveText("undefined");
  });

  test("surfaces unhandled promise rejections", async ({ page }) => {
    await page.goto(`${BASE}/dev-overlay-test`);
    await expect(page.getByTestId("dev-overlay-content")).toBeVisible();

    await clickUntilOverlay(page, "trigger-unhandled-rejection");

    await expect(page.getByTestId("vinext-dev-error-title")).toHaveText(
      "Unhandled Promise Rejection",
    );
    await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
      "unhandled rejection from button",
    );
  });

  test("dismiss button hides the overlay", async ({ page }) => {
    await page.goto(`${BASE}/dev-overlay-test`);
    await clickUntilOverlay(page, "trigger-window-error");

    await page.getByTestId("vinext-dev-error-close").click();
    await expect(page.getByTestId("vinext-dev-error-overlay")).toBeHidden();
  });

  test("subsequent errors update the overlay and expose pagination", async ({ page }) => {
    await page.goto(`${BASE}/dev-overlay-test`);
    await clickUntilOverlay(page, "trigger-window-error");
    // With a single error, pagination is not rendered.
    await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();

    // The dialog covers the page; minimize so the next trigger is reachable.
    await page.keyboard.press("Escape");
    await page.getByTestId("trigger-unhandled-rejection").click();
    // A non-caught error re-expands the dialog automatically.
    await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
      "unhandled rejection from button",
    );
    await expect(page.getByTestId("vinext-dev-error-counter")).toHaveText("2 of 2");
  });

  test("prev/next pagination switches between reported errors", async ({ page }) => {
    await page.goto(`${BASE}/dev-overlay-test`);
    await clickUntilOverlay(page, "trigger-window-error");
    await page.keyboard.press("Escape");
    await page.getByTestId("trigger-unhandled-rejection").click();
    await expect(page.getByTestId("vinext-dev-error-counter")).toHaveText("2 of 2");

    await page.getByTestId("vinext-dev-error-prev").click();
    await expect(page.getByTestId("vinext-dev-error-counter")).toHaveText("1 of 2");
    await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
      "uncaught timer error",
    );

    await page.getByTestId("vinext-dev-error-next").click();
    await expect(page.getByTestId("vinext-dev-error-counter")).toHaveText("2 of 2");
    await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
      "unhandled rejection from button",
    );
  });

  // Next.js keeps pagination mounted when the active error changes:
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/next-devtools/dev-overlay/components/errors/error-overlay-pagination/error-overlay-pagination.tsx
  test("keyboard pagination preserves focus and resets ignored frames", async ({ page }) => {
    await page.route("**/__vinext_original-stack-trace", async (route) => {
      const { stack } = route.request().postDataJSON() as { stack: string };
      await route.fulfill({ json: { stack, ignoredFrames: [false, true] } });
    });
    await page.goto(`${BASE}/dev-overlay-test`);
    await waitForAppRouterHydration(page);
    await page.evaluate(() => {
      for (let index = 1; index <= 3; index++) {
        const error = new Error(`pagination error ${index}`);
        error.stack = `${error.name}: ${error.message}\n    at userFrame (/app/page.tsx:1:1)\n    at ignoredFrame (/node_modules/framework/index.js:2:1)`;
        window.dispatchEvent(new ErrorEvent("error", { error, message: error.message }));
      }
    });

    const counter = page.getByTestId("vinext-dev-error-counter");
    const previous = page.getByRole("button", { name: "Previous error" });
    const next = page.getByRole("button", { name: "Next error" });
    const toggle = page.getByTestId("vinext-dev-error-ignored-frames-toggle");
    const frames = page.getByTestId("vinext-dev-error-stack").locator("li");

    await expect(counter).toHaveText("3 of 3");
    await expect(frames).toHaveCount(1);
    await toggle.click();
    await expect(frames).toHaveCount(2);

    await previous.focus();
    await page.keyboard.press("Enter");
    await expect(counter).toHaveText("2 of 3");
    await expect(previous).toBeFocused();
    await expect(toggle).toHaveAttribute("data-vinext-ignored-frames-open", "false");
    await expect(frames).toHaveCount(1);
    // Do not focus the button again: the second Enter must use retained focus.
    await page.keyboard.press("Enter");
    await expect(counter).toHaveText("1 of 3");

    await toggle.click();
    await expect(frames).toHaveCount(2);
    await next.focus();
    await page.keyboard.press("Enter");
    await expect(counter).toHaveText("2 of 3");
    await expect(next).toBeFocused();
    await expect(toggle).toHaveAttribute("data-vinext-ignored-frames-open", "false");
    await expect(frames).toHaveCount(1);
    await page.keyboard.press("Enter");
    await expect(counter).toHaveText("3 of 3");
    // Returning to an error must not restore its previously expanded frames.
    await expect(toggle).toHaveAttribute("data-vinext-ignored-frames-open", "false");
    await expect(frames).toHaveCount(1);
  });

  test("renders a parsed stack when one is available", async ({ page }) => {
    await page.goto(`${BASE}/dev-overlay-test`);
    await clickUntilOverlay(page, "trigger-window-error");

    const stack = page.getByTestId("vinext-dev-error-stack");
    await expect(stack).toBeVisible();
    // Each frame is its own <li>; we should see at least one.
    await expect(stack.locator("li")).not.toHaveCount(0);
  });

  // A soft-nav to a route whose render throws should still move the URL to
  // that route, so the dev overlay surfaces which page is broken and HMR's
  // rsc:update — which fetches RSC for window.location.pathname — targets
  // the route the developer is actually editing.
  test("soft-nav to a broken route still updates the URL", async ({ page }) => {
    await page.goto(`${BASE}/dev-overlay-test`);
    await expect(page.getByTestId("dev-overlay-content")).toBeVisible();
    await expect(page.getByTestId("link-to-broken")).toBeVisible();
    // Wait for the Link's onClick handler to attach so the click drives a soft
    // RSC navigation (with historyUpdateMode = "push") instead of a full reload.
    // The navigation runtime publishes `functions.navigate` before React commits
    // the hydrated tree, so waiting on it alone lets a click land on an anchor
    // with no listener yet — the browser then follows the href and the reload
    // canary below is lost. `waitForAppRouterHydration` additionally requires
    // `__VINEXT_HYDRATED_AT`, which App Router writes from a post-commit effect.
    await waitForAppRouterHydration(page);
    await page.evaluate(() => {
      (window as unknown as { __vinextReloadCanary?: boolean }).__vinextReloadCanary = true;
    });

    await page.getByTestId("link-to-broken").click();

    // The error is caught by the user's global-error.tsx, so it surfaces as a
    // minimized indicator rather than a full dialog. Expand it to inspect the
    // message.
    const indicator = page.getByTestId("vinext-dev-error-indicator");
    const dialog = page.getByTestId("vinext-dev-error-overlay");
    await expect(indicator.or(dialog).first()).toBeVisible({ timeout: 10_000 });
    if ((await indicator.count()) > 0 && (await dialog.count()) === 0) {
      await indicator.click();
    }
    await expect(dialog).toBeVisible({ timeout: 2_000 });
    await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
      "dev-overlay-broken: client render failure",
    );

    // URL has moved to the navigation target rather than being stuck on the
    // previous page.
    await expect(page).toHaveURL(`${BASE}/dev-overlay-broken`, { timeout: 10_000 });

    // No full reload happened — the canary set before the navigation is still
    // there.
    const canary = await page.evaluate(
      () => (window as unknown as { __vinextReloadCanary?: boolean }).__vinextReloadCanary,
    );
    expect(canary).toBe(true);
  });

  // The dev recovery boundary should keep BrowserRoot mounted when a render
  // error fires, so navigating away resets the boundary and lands on a fresh
  // page without a full document reload. The window-level canary survives
  // soft navigation but not a full reload.
  test("render error does not trigger a full page reload", async ({ page }) => {
    await page.goto(`${BASE}/dev-overlay-test`);
    await page.evaluate(() => {
      (window as unknown as { __vinextReloadCanary?: boolean }).__vinextReloadCanary = true;
    });

    await clickUntilOverlay(page, "trigger-render-error");

    const canaryAfterError = await page.evaluate(
      () => (window as unknown as { __vinextReloadCanary?: boolean }).__vinextReloadCanary,
    );
    expect(canaryAfterError).toBe(true);

    // The boundary itself rendered null, so any in-page link inside the route
    // tree is gone. Drive a soft RSC navigation programmatically through the
    // navigation runtime the framework installs — the dispatched tree bumps
    // renderId, the boundary resets, and the home page renders without a
    // document reload.
    await page.evaluate(() => {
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
      if (!navigate) throw new Error("App Router navigation runtime is not installed");
      navigate("/");
    });
    await expect(page.locator("h1")).toHaveText("Welcome to App Router");

    const canaryAfterNav = await page.evaluate(
      () => (window as unknown as { __vinextReloadCanary?: boolean }).__vinextReloadCanary,
    );
    expect(canaryAfterNav).toBe(true);
  });

  test("clicking the backdrop minimizes the dialog to a corner indicator", async ({ page }) => {
    await page.goto(`${BASE}/dev-overlay-test`);
    await clickUntilOverlay(page, "trigger-window-error");

    // Click the backdrop (an area outside the dialog rectangle) — proper
    // modal behavior: dismisses the overlay without reaching the page
    // underneath.
    await page.getByTestId("vinext-dev-error-backdrop").click({ position: { x: 5, y: 5 } });

    await expect(page.getByTestId("vinext-dev-error-overlay")).toBeHidden();
    const indicator = page.getByTestId("vinext-dev-error-indicator");
    await expect(indicator).toBeVisible();
    await expect(page.getByTestId("vinext-dev-error-indicator-count")).toHaveText("1");

    // Clicking the indicator restores the full dialog.
    await indicator.click();
    await expect(page.getByTestId("vinext-dev-error-overlay")).toBeVisible();
    await expect(indicator).toBeHidden();
  });

  test.describe("HMR updates", () => {
    test.describe.configure({ mode: "serial" });

    test.beforeEach(restoreHmrToggleFiles);
    test.afterEach(restoreHmrToggleFiles);

    test("server component HMR updates the overlay when a throw is toggled", async ({ page }) => {
      // Mirrors Next.js redbox recovery coverage:
      // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/error-on-next-codemod-comment/error-on-next-codemod-comment.test.ts
      await page.goto(`${BASE}/dev-overlay-hmr-toggle`);
      await expect(page.getByTestId("server-hmr-toggle")).toHaveText("server hmr clean");
      await expect(page.getByTestId("vinext-dev-error-overlay")).toBeHidden();
      await waitForAppRouterHydration(page);

      const waitForBrokenRsc = page.waitForResponse(
        (response) => isAppRouterRscRequestForPath(response.request(), "/dev-overlay-hmr-toggle"),
        { timeout: 10_000 },
      );
      await writeHmrToggleFile(SERVER_HMR_TOGGLE_FILE, SERVER_HMR_TOGGLE_BROKEN);
      await waitForBrokenRsc;
      await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
        "server hmr toggle failure",
        { timeout: 10_000 },
      );

      const waitForCleanRsc = page.waitForResponse(
        (response) => isAppRouterRscRequestForPath(response.request(), "/dev-overlay-hmr-toggle"),
        { timeout: 10_000 },
      );
      await writeHmrToggleFile(SERVER_HMR_TOGGLE_FILE, SERVER_HMR_TOGGLE_CLEAN);
      await waitForCleanRsc;
      await expect(page.getByTestId("vinext-dev-error-overlay")).toBeHidden({ timeout: 10_000 });
    });

    test("server component HMR surfaces Vite build errors after a clean load", async ({ page }) => {
      // Next.js dev redbox labels build-time failures as "Build Error":
      // https://github.com/vercel/next.js/blob/canary/test/e2e/swc-plugins/index.test.ts
      await page.goto(`${BASE}/dev-overlay-hmr-toggle`);
      await expect(page.getByTestId("server-hmr-toggle")).toHaveText("server hmr clean");
      await expect(page.getByTestId("vinext-dev-error-overlay")).toBeHidden();
      await waitForAppRouterHydration(page);

      await writeHmrToggleFile(SERVER_HMR_TOGGLE_FILE, SERVER_HMR_TOGGLE_BUILD_ERROR);
      await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Build Error", {
        timeout: 10_000,
      });
      await expect(page.getByTestId("vinext-dev-error-build-message")).toBeVisible();
      await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
        "Transform failed with 1 error",
      );
      await expect(page.getByTestId("vinext-dev-error-build-message")).toContainText(
        "server-hmr-toggle.tsx",
      );
      await expect(page.getByTestId("vinext-dev-error-code-frame")).toBeHidden();
      await expect(page.getByTestId("vinext-dev-error-stack-container")).toBeHidden();
      await expect(page.locator("vite-error-overlay")).toHaveCount(0);

      const waitForCleanRsc = page.waitForResponse(
        (response) => isAppRouterRscRequestForPath(response.request(), "/dev-overlay-hmr-toggle"),
        { timeout: 10_000 },
      );
      await writeHmrToggleFile(SERVER_HMR_TOGGLE_FILE, SERVER_HMR_TOGGLE_CLEAN);
      await waitForCleanRsc;
      await expect(page.getByTestId("vinext-dev-error-overlay")).toBeHidden({ timeout: 10_000 });
    });

    test("layout server component HMR updates the overlay when a throw is toggled", async ({
      page,
    }) => {
      // Mirrors Next.js redbox recovery coverage:
      // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/error-on-next-codemod-comment/error-on-next-codemod-comment.test.ts
      await page.goto(`${BASE}/dev-overlay-layout-hmr-toggle`);
      await expect(page.getByTestId("layout-hmr-toggle")).toHaveText("layout hmr clean");
      await expect(page.getByTestId("vinext-dev-error-overlay")).toBeHidden();
      await waitForAppRouterHydration(page);

      const waitForBrokenRsc = page.waitForResponse(
        (response) =>
          isAppRouterRscRequestForPath(response.request(), "/dev-overlay-layout-hmr-toggle"),
        { timeout: 10_000 },
      );
      await writeHmrToggleFile(LAYOUT_HMR_TOGGLE_FILE, LAYOUT_HMR_TOGGLE_BROKEN);
      await waitForBrokenRsc;
      await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
        "layout hmr toggle failure",
        { timeout: 10_000 },
      );

      const waitForCleanRsc = page.waitForResponse(
        (response) =>
          isAppRouterRscRequestForPath(response.request(), "/dev-overlay-layout-hmr-toggle"),
        { timeout: 10_000 },
      );
      await writeHmrToggleFile(LAYOUT_HMR_TOGGLE_FILE, LAYOUT_HMR_TOGGLE_CLEAN);
      await waitForCleanRsc;
      await expect(page.getByTestId("vinext-dev-error-overlay")).toBeHidden({ timeout: 10_000 });
    });

    test("client component Fast Refresh updates the overlay when a throw is toggled", async ({
      page,
    }) => {
      await page.goto(`${BASE}/dev-overlay-client-hmr-toggle`);
      await expect(page.getByTestId("client-hmr-toggle")).toHaveText("client hmr clean");
      await expect(page.getByTestId("vinext-dev-error-overlay")).toBeHidden();
      await waitForAppRouterHydration(page);

      await writeHmrToggleFile(CLIENT_HMR_TOGGLE_FILE, CLIENT_HMR_TOGGLE_BROKEN);
      await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
        "client hmr toggle failure",
        { timeout: 10_000 },
      );

      await writeHmrToggleFile(CLIENT_HMR_TOGGLE_FILE, CLIENT_HMR_TOGGLE_CLEAN);
      await expect(page.getByTestId("client-hmr-toggle")).toHaveText("client hmr clean", {
        timeout: 10_000,
      });
      await expect(page.getByTestId("vinext-dev-error-overlay")).toBeHidden({ timeout: 10_000 });
    });

    test("client component Fast Refresh replaces a previous runtime error", async ({ page }) => {
      await page.goto(`${BASE}/dev-overlay-client-hmr-toggle`);
      await expect(page.getByTestId("client-hmr-toggle")).toHaveText("client hmr clean");
      await expect(page.getByTestId("vinext-dev-error-overlay")).toBeHidden();
      await waitForAppRouterHydration(page);

      await writeHmrToggleFile(CLIENT_HMR_TOGGLE_FILE, CLIENT_HMR_TOGGLE_BROKEN);
      await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
        "client hmr toggle failure",
        { timeout: 10_000 },
      );

      await writeHmrToggleFile(CLIENT_HMR_TOGGLE_FILE, CLIENT_HMR_TOGGLE_BROKEN_UPDATED);
      await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
        "client hmr updated failure",
        { timeout: 10_000 },
      );
      await expect(page.getByTestId("vinext-dev-error-message")).not.toContainText(
        "client hmr toggle failure",
      );
      await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();
    });

    test("Fast Refresh clears a fixed attribute hydration mismatch", async ({ page }) => {
      await page.goto(`${BASE}/dev-overlay-attribute-hydration`);
      await waitForAppRouterHydration(page);
      await expect(page.getByTestId("vinext-dev-error-indicator")).toBeVisible({
        timeout: 10_000,
      });

      await writeHmrToggleFile(ATTRIBUTE_MISMATCH_FILE, ATTRIBUTE_MISMATCH_FIXED);
      await expect(page.getByTestId("attribute-mismatch-button")).toHaveText("Theme fixed", {
        timeout: 10_000,
      });
      await expect(page.getByTestId("vinext-dev-error-indicator")).toBeHidden({
        timeout: 10_000,
      });
      await expect(page.getByTestId("vinext-dev-error-overlay")).toBeHidden();
    });

    test("client component build errors replace a previous runtime error", async ({ page }) => {
      await page.goto(`${BASE}/dev-overlay-client-hmr-toggle`);
      await expect(page.getByTestId("client-hmr-toggle")).toHaveText("client hmr clean");
      await expect(page.getByTestId("vinext-dev-error-overlay")).toBeHidden();
      await waitForAppRouterHydration(page);

      await writeHmrToggleFile(CLIENT_HMR_TOGGLE_FILE, CLIENT_HMR_TOGGLE_BROKEN);
      await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
        "client hmr toggle failure",
        { timeout: 10_000 },
      );

      await writeHmrToggleFile(CLIENT_HMR_TOGGLE_FILE, CLIENT_HMR_TOGGLE_BUILD_ERROR);
      await expect(page.getByTestId("vinext-dev-error-title")).toHaveText("Build Error", {
        timeout: 10_000,
      });
      await expect(page.getByTestId("vinext-dev-error-message")).toContainText(
        "Transform failed with 1 error",
      );
      await expect(page.getByTestId("vinext-dev-error-message")).not.toContainText(
        "client hmr toggle failure",
      );
      await expect(page.getByTestId("vinext-dev-error-pagination")).toBeHidden();
    });
  });
});
