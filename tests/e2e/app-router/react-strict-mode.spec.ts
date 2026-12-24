import { expect, test } from "@playwright/test";

type StrictModeProbeWindow = Window & { __STRICT_MODE_EFFECT_SETUPS__?: number };

const BASE = "http://localhost:4174";

// Next.js wraps the App Router client root in <React.StrictMode> when
// `reactStrictMode` is unset or true (packages/next/src/build/define-env.ts:
// `__NEXT_STRICT_MODE_APP: config.reactStrictMode === null ? true : ...`, read
// by `StrictModeIfEnabled` in packages/next/src/client/app-index.tsx). The
// app-basic fixture does not set `reactStrictMode`, so in dev React must
// double-invoke effect setup for components that mount on client navigation
// (React does not double-invoke effects of hydrated components).
//
// Probed on Next.js 16.2.7 `next dev` (Turbopack and webpack) with this page:
// default config -> 2 effect setups after navigation;
// `reactStrictMode: false` -> 1.
test("App Router applies React StrictMode by default in dev", async ({ page }) => {
  await page.goto(`${BASE}/react-strict-mode`);
  await expect(page.getByTestId("strict-mode-probe")).toHaveText("hydrated");

  await page.evaluate(() => {
    (window as StrictModeProbeWindow).__STRICT_MODE_EFFECT_SETUPS__ = 0;
  });
  await page.getByTestId("strict-mode-link").click();
  await page.waitForURL(/\/react-strict-mode\/target$/);
  await expect(page.getByTestId("strict-mode-probe")).toHaveText("hydrated");
  await page.waitForTimeout(300);

  const setupsAfterNavigation = await page.evaluate(
    () => (window as StrictModeProbeWindow).__STRICT_MODE_EFFECT_SETUPS__ ?? 0,
  );

  expect(setupsAfterNavigation).toBe(2);
});
