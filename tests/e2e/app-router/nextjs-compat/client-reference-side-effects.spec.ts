import { test, expect, type Page } from "@playwright/test";
import { waitForAppRouterHydration } from "../../helpers";

// Ported from Next.js:
// test/e2e/app-dir/client-reference-side-effects/client-reference-side-effects.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/client-reference-side-effects/client-reference-side-effects.test.ts
// The Turbopack branch applies: a "use client" module imported only for its
// side effects never runs, because no rendered reference requires it. Runs
// against `vinext dev` and a production build, which groups each route's
// client references into one chunk.

const readGlobals = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    return {
      client: w.client,
      client_sideeffect_reexport: w.client_sideeffect_reexport,
      client_sideeffect_only: w.client_sideeffect_only,
      client_sideeffect_styles: w.client_sideeffect_styles,
    };
  });

test("side effect behavior when only importing", async ({ page }) => {
  await page.goto("/client-reference-side-effects/imported");
  await waitForAppRouterHydration(page);
  await expect(page.locator("body")).toContainText("Server");

  // No client references are rendered, so nothing is executed.
  expect(await readGlobals(page)).toEqual({
    client: undefined,
    client_sideeffect_reexport: undefined,
    client_sideeffect_only: undefined,
    client_sideeffect_styles: undefined,
  });
});

test("side effect behavior when rendering", async ({ page }) => {
  await page.goto("/client-reference-side-effects/rendered");
  await waitForAppRouterHydration(page);
  await expect(page.locator("body")).toContainText("Server");
  await expect(page.locator("body")).toContainText("client component");

  expect(await readGlobals(page)).toEqual({
    client: true,
    client_sideeffect_reexport: true,
    client_sideeffect_only: undefined,
    client_sideeffect_styles: undefined,
  });
});

// Not in the Next.js test: Turbopack lists the stylesheets of every client
// module a segment imports in the segment's entryCSSFiles, so a side-effect-only
// client module's CSS applies although its code never runs.
for (const route of ["imported", "rendered"]) {
  test(`applies a side-effect-only client module's stylesheet when ${route}`, async ({
    page,
  }, testInfo) => {
    test.fixme(
      testInfo.project.name === "app-router",
      "vinext dev links a client module's stylesheets only once it renders",
    );
    await page.goto(`/client-reference-side-effects/${route}`);
    await waitForAppRouterHydration(page);

    await expect(page.locator(".client-sideeffect-styled")).toHaveCSS("color", "rgb(1, 2, 3)");
  });
}

test("a client navigation runs only the rendered modules and applies the stylesheet", async ({
  page,
}, testInfo) => {
  await page.goto("/");
  await waitForAppRouterHydration(page);
  await page.evaluate(() => {
    (window as unknown as Record<string, unknown>).__softNavMarker = true;
    void window.next?.router?.push("/client-reference-side-effects/rendered");
  });
  await expect(page.locator("body")).toContainText("client component");
  expect(
    await page.evaluate(() => (window as unknown as Record<string, unknown>).__softNavMarker),
  ).toBe(true);

  expect(await readGlobals(page)).toEqual({
    client: true,
    client_sideeffect_reexport: true,
    client_sideeffect_only: undefined,
    client_sideeffect_styles: undefined,
  });
  test.fixme(
    testInfo.project.name === "app-router",
    "vinext dev links a client module's stylesheets only once it renders",
  );
  await expect(page.locator(".client-sideeffect-styled")).toHaveCSS("color", "rgb(1, 2, 3)");
});

// A side-effect-only client module imported after a rendered client component
// keeps its place in the cascade, so its stylesheet overrides the component's.
test("a side-effect-only client module's stylesheet keeps its import order", async ({
  page,
}, testInfo) => {
  test.fixme(
    testInfo.project.name === "app-router",
    "vinext dev links a client module's stylesheets only once it renders",
  );
  const ordered = page.locator(".client-sideeffect-ordered");
  await page.goto("/client-reference-side-effects/ordered");
  await waitForAppRouterHydration(page);
  await expect(ordered).toHaveCSS("color", "rgb(20, 20, 20)");

  await page.goto("/");
  await waitForAppRouterHydration(page);
  await page.evaluate(() => {
    void window.next?.router?.push("/client-reference-side-effects/ordered");
  });
  await expect(page.locator("body")).toContainText("ordered client component");
  await expect(ordered).toHaveCSS("color", "rgb(20, 20, 20)");
});

// A side-effect-only client module imported between two rendered client
// components keeps its place between their stylesheets: it overrides the
// first one's color, and the second one overrides its background color.
test("a side-effect-only client module's stylesheet keeps its place between two others", async ({
  page,
}, testInfo) => {
  test.fixme(
    testInfo.project.name === "app-router",
    "vinext dev links a client module's stylesheets only once it renders",
  );
  const between = page.locator(".client-sideeffect-between");
  const expectCascade = async () => {
    await expect(between).toHaveCSS("color", "rgb(40, 40, 40)");
    await expect(between).toHaveCSS("background-color", "rgb(50, 50, 50)");
  };
  await page.goto("/client-reference-side-effects/between");
  await waitForAppRouterHydration(page);
  await expectCascade();

  await page.goto("/");
  await waitForAppRouterHydration(page);
  await page.evaluate(() => {
    void window.next?.router?.push("/client-reference-side-effects/between");
  });
  await expect(page.locator("body")).toContainText("before client component");
  await expectCascade();
});
