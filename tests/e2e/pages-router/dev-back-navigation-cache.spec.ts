import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "@playwright/test";

// Ported from Next.js: test/development/dev-cache-control/dev-cache-control.test.ts
// ("serves an edited page after a back navigation")
// https://github.com/vercel/next.js/blob/canary/test/development/dev-cache-control/dev-cache-control.test.ts
//
// A browser reuses a stored document for a history navigation without
// revalidating it, so development documents carry `Cache-Control: no-store`:
// going back must show the page as it is after the latest edit.
// Chromium already revalidated the previous `no-cache, must-revalidate`
// Pages document on a back navigation, so tests/dev-cache-control.test.ts is
// what pins the header itself.

const BASE = process.env.VINEXT_E2E_BASE_URL ?? "http://localhost:4173";
const ROUTE = "/dev-back-navigation-cache";
const BEFORE = "Value A";
const AFTER = "Value B";
const pagePath = path.resolve(
  process.cwd(),
  "tests/fixtures/pages-basic/pages/dev-back-navigation-cache.tsx",
);

// Vite's chokidar watcher drops a change event that lands within 50ms of the
// previous one, so wait out that window before every fixture edit.
const WATCHER_CHANGE_SETTLE_MS = 200;

async function serves(value: string): Promise<void> {
  await expect
    .poll(async () => (await fetch(`${BASE}${ROUTE}`)).text(), { timeout: 15_000 })
    .toContain(value);
}

test("serves an edited page after a back navigation", async ({ page }) => {
  // Restore a known state, so an interrupted earlier run can't leave its edit
  // behind as this run's baseline.
  const original = (await fs.readFile(pagePath, "utf8")).replace(AFTER, BEFORE);
  await fs.writeFile(pagePath, original);
  await serves(BEFORE);

  try {
    await page.goto(`${BASE}${ROUTE}`);
    await expect(page.getByTestId("dev-back-navigation-value")).toHaveText(BEFORE);

    await page.getByTestId("dev-back-navigation-away").click();
    await expect(page.locator("h1")).toHaveText("About");

    await sleep(WATCHER_CHANGE_SETTLE_MS);
    await fs.writeFile(pagePath, original.replace(BEFORE, AFTER));
    // The dev server serves the edit before going back, so a stale page can
    // only come from the browser.
    await serves(AFTER);

    await page.goBack({ waitUntil: "commit" });
    await expect(page.getByTestId("dev-back-navigation-value")).toHaveText(AFTER);
  } finally {
    await sleep(WATCHER_CHANGE_SETTLE_MS);
    await fs.writeFile(pagePath, original);
    await serves(BEFORE);
  }
});
