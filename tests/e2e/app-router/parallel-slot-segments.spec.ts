// Expected values probed against Next.js 16.4.6 (`next build` + `next start`,
// with webpack and with Turbopack) on the same app tree. A slot's segments
// start at the slot directory's `(__SLOT__)` segment. A default.tsx in a slot's
// or the children's place is one `__DEFAULT__` segment, which
// useSelectedLayoutSegment() reports as null.

import { expect, test, type Page } from "@playwright/test";
import { waitForAppRouterHydration } from "../helpers";

const BASE = `${process.env.VINEXT_E2E_BASE_URL ?? "http://localhost:4174"}/parallel-slot-segments`;

async function expectSegments(page: Page, expected: Record<string, string>) {
  for (const [id, text] of Object.entries(expected)) {
    await expect(page.locator(`#${id}`)).toHaveText(text);
  }
}

test.describe("useSelectedLayoutSegments for named slots", () => {
  test("a slot's root page and a slot's default", async ({ page }) => {
    await page.goto(BASE);
    await waitForAppRouterHydration(page);
    await expectSegments(page, {
      "layout-children": "[] null",
      "layout-modal": '["__DEFAULT__"] null',
      "layout-side": '["(__SLOT__)"] "(__SLOT__)"',
      "side-layout-children": "[] null",
    });
  });

  test("a slot page inside a route group", async ({ page }) => {
    await page.goto(`${BASE}/grp`);
    await expectSegments(page, {
      "layout-children": '["grp"] "grp"',
      "layout-side": '["(__SLOT__)","(g)","grp"] "grp"',
      "side-layout-children": '["(g)","grp"] "(g)"',
    });
  });

  test("a slot's root page inside a route group, and the slot's layouts", async ({ page }) => {
    // @team/(a)/page.tsx: Next.js 16.4.6 (webpack and Turbopack) keeps the
    // group as the page's segment.
    // Each layout inside the slot sees only the segments below it.
    const groupBase = BASE.replace(/parallel-slot-segments$/, "parallel-slot-root-group");
    await page.goto(groupBase);
    await expect(page.locator("p", { hasText: "root-group-team" })).toBeVisible();
    await expectSegments(page, {
      "root-group-team": '["(__SLOT__)","(a)"] "(a)"',
      "team-layout-children": '["(a)"] "(a)"',
      "group-layout-children": "[] null",
    });
    await page.goto(`${groupBase}/sub`);
    await expect(page.locator("p", { hasText: "root-group-team-sub" })).toBeVisible();
    await expectSegments(page, {
      "root-group-team": '["(__SLOT__)","(a)","sub"] "sub"',
      "team-layout-children": '["(a)","sub"] "(a)"',
      "group-layout-children": '["sub"] "sub"',
    });
  });

  test("a slot catch-all page", async ({ page }) => {
    await page.goto(`${BASE}/cat/a/b`);
    await expectSegments(page, {
      "layout-children": '["cat","a/b"] "cat"',
      "layout-side": '["(__SLOT__)","cat","a/b"] "a/b"',
      "side-layout-children": '["cat","a/b"] "cat"',
    });
  });

  test("children rendering their default beside a slot page", async ({ page }) => {
    await page.goto(`${BASE}/onlyside`);
    await expectSegments(page, {
      "layout-children": '["__DEFAULT__"] null',
      "layout-modal": '["__DEFAULT__"] null',
      "layout-side": '["(__SLOT__)","onlyside"] "onlyside"',
      "side-layout-children": '["onlyside"] "onlyside"',
    });
  });

  test("retained children after a soft navigation to a slot-only URL", async ({ page }) => {
    await page.goto(BASE);
    await waitForAppRouterHydration(page);
    await page.click("#to-onlyside");
    await expect(page).toHaveURL(/\/onlyside$/);
    // The children page stays mounted, so its segments stay too.
    await expect(page.locator("p", { hasText: "children-page" })).toBeVisible();
    await expectSegments(page, {
      "layout-children": "[] null",
      "layout-side": '["(__SLOT__)","onlyside"] "onlyside"',
    });
  });

  test("retained children after going back to a slot-only URL", async ({ page }) => {
    // Next.js 16.4.6 (webpack and Turbopack) restores the kept children page
    // and its segments when history returns to /onlyside.
    await page.goto(BASE);
    await waitForAppRouterHydration(page);
    await page.click("#to-onlyside");
    await expect(page).toHaveURL(/\/onlyside$/);
    await page.click("#to-intercepted");
    await expect(page).toHaveURL(/\/foo\/1$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/onlyside$/);
    await expect(page.locator("p", { hasText: "children-page" })).toBeVisible();
    await expectSegments(page, {
      "layout-children": "[] null",
      "layout-side": '["(__SLOT__)","onlyside"] "onlyside"',
    });
  });

  test("retained children after going back past a page that replaced them", async ({ page }) => {
    // Next.js 16.4.6 (webpack and Turbopack) restores the kept children page
    // and the segments it rendered with, not those of /grp's children page.
    await page.goto(BASE);
    await waitForAppRouterHydration(page);
    await page.click("#to-onlyside");
    await expect(page).toHaveURL(/\/onlyside$/);
    await page.click("#to-grp");
    await expect(page).toHaveURL(/\/grp$/);
    await expectSegments(page, { "layout-children": '["grp"] "grp"' });
    await page.goBack();
    await expect(page).toHaveURL(/\/onlyside$/);
    await expect(page.locator("p", { hasText: "children-page" })).toBeVisible();
    await expectSegments(page, {
      "layout-children": "[] null",
      "layout-side": '["(__SLOT__)","onlyside"] "onlyside"',
    });
  });

  test("a retained named slot after going back past a page that replaced it", async ({ page }) => {
    // Next.js 16.4.6 (webpack and Turbopack) keeps the root side page on the
    // soft navigation to /childonly, and restores it and its segments after
    // /grp replaced it.
    await page.goto(BASE);
    await waitForAppRouterHydration(page);
    await page.click("#to-childonly");
    await expect(page).toHaveURL(/\/childonly$/);
    await expectSegments(page, { "layout-side": '["(__SLOT__)"] "(__SLOT__)"' });
    await page.click("#to-grp");
    await expect(page).toHaveURL(/\/grp$/);
    await expectSegments(page, { "layout-side": '["(__SLOT__)","(g)","grp"] "grp"' });
    await page.goBack();
    await expect(page).toHaveURL(/\/childonly$/);
    await expectSegments(page, {
      "layout-children": '["childonly"] "childonly"',
      "layout-side": '["(__SLOT__)"] "(__SLOT__)"',
    });
  });

  test("a retained named slot's own layout after a revisit by link", async ({ page }) => {
    // Next.js 16.4.6 (webpack and Turbopack) keeps /grp's side page on the
    // link back to /childonly, and the side layout keeps its segments.
    await page.goto(BASE);
    await waitForAppRouterHydration(page);
    await page.click("#to-childonly");
    await expect(page).toHaveURL(/\/childonly$/);
    await page.click("#to-grp");
    await expect(page).toHaveURL(/\/grp$/);
    await expectSegments(page, { "side-layout-children": '["(g)","grp"] "(g)"' });
    await page.click("#to-childonly");
    await expect(page).toHaveURL(/\/childonly$/);
    await expect(page.locator("p", { hasText: "side-grp" })).toBeVisible();
    await expectSegments(page, {
      "layout-children": '["childonly"] "childonly"',
      "layout-side": '["(__SLOT__)","(g)","grp"] "grp"',
      "side-layout-children": '["(g)","grp"] "(g)"',
    });
  });

  test("a hard load of a URL a slot only intercepts", async ({ page }) => {
    await page.goto(`${BASE}/foo/1`);
    await expectSegments(page, {
      "layout-children": '["foo","1"] "foo"',
      "layout-modal": '["__DEFAULT__"] null',
      "layout-side": '["__DEFAULT__"] null',
    });
  });

  test("an intercepted dynamic slot page after a soft navigation", async ({ page }) => {
    await page.goto(BASE);
    await waitForAppRouterHydration(page);
    await page.click("#to-intercepted");
    await expect(page.locator("p", { hasText: "modal-intercepted" })).toBeVisible();
    await expectSegments(page, {
      "layout-children": "[] null",
      "layout-modal": '["(__SLOT__)","foo","1"] "1"',
      "layout-side": '["(__SLOT__)"] "(__SLOT__)"',
    });
  });
});
