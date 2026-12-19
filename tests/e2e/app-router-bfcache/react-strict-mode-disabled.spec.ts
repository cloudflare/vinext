import { expect, test } from "@playwright/test";

type StrictModeProbeWindow = Window & { __STRICT_MODE_EFFECT_SETUPS__?: number };

// The app-bfcache fixture sets `reactStrictMode: false`. Next.js then defines
// `__NEXT_STRICT_MODE_APP` as false (packages/next/src/build/define-env.ts) and
// `StrictModeIfEnabled` in packages/next/src/client/app-index.tsx renders a
// Fragment, so a component that mounts on client navigation runs its effect
// setup once. Probed on Next.js 16.2.7 `next dev` (Turbopack and webpack):
// `reactStrictMode: false` -> 1 effect setup; unset -> 2.
// The default (unset) case is covered by app-router/react-strict-mode.spec.ts.
// cacheComponents keeps the previous page as hidden Activity DOM, so the probe
// is matched by visibility.
test("App Router skips React StrictMode when reactStrictMode is false", async ({ page }) => {
  const probe = page.locator('[data-testid="strict-mode-probe"]:visible');
  await page.goto("/react-strict-mode");
  await expect(probe).toHaveText("hydrated");

  await page.evaluate(() => {
    (window as StrictModeProbeWindow).__STRICT_MODE_EFFECT_SETUPS__ = 0;
  });
  await page.getByTestId("strict-mode-link").click();
  await page.waitForURL(/\/react-strict-mode\/target$/);
  await expect(page.getByRole("heading", { name: "React Strict Mode target" })).toBeVisible();
  await expect(probe).toHaveText("hydrated");
  await page.waitForTimeout(300);

  const setupsAfterNavigation = await page.evaluate(
    () => (window as StrictModeProbeWindow).__STRICT_MODE_EFFECT_SETUPS__ ?? 0,
  );

  expect(setupsAfterNavigation).toBe(1);
});
