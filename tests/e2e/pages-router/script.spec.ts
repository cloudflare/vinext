import { test, expect } from "@playwright/test";

const BASE = "http://localhost:4173";

test.describe("next/script", () => {
  // Ported from Next.js: packages/next/src/client/script.tsx
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/client/script.tsx
  // Next.js keeps a ScriptCache for in-flight remote scripts so same-src
  // components mounted together only append one DOM script.
  test("deduplicates simultaneous same-src scripts before load completes", async ({ page }) => {
    await page.goto(`${BASE}/script-dedupe`);
    await expect(page.getByRole("heading", { name: "Script Dedupe" })).toBeVisible();

    await expect.poll(() => page.locator('script[src="/dedupe-script.js"]').count()).toBe(1);
    await expect
      .poll(() => page.evaluate(() => Reflect.get(window, "__vinextScriptDedupeExecutions")))
      .toBe(1);
  });

  // Ported from Next.js: test/e2e/script-loader/script-loader.test.ts
  // ("priority beforeInteractive", "priority afterInteractive",
  // "priority beforeInteractive with inline script should execute").
  test("emits page beforeInteractive scripts in <head> and loads afterInteractive ones after __NEXT_DATA__", async ({
    page,
    request,
  }) => {
    const rawHtml = await request
      .get(`${BASE}/script-page-before`)
      .then((response) => response.text());
    const headHtml = rawHtml.slice(0, rawHtml.indexOf("</head>"));
    expect(headHtml).toContain('id="page-before"');
    expect(headHtml).toContain('id="page-before-inline"');
    expect(headHtml).toContain('data-nscript="beforeInteractive"');

    await page.goto(`${BASE}/script-page-before`);
    await expect(page.getByRole("heading", { name: "Page Before Interactive" })).toBeVisible();

    const placement = await page.evaluate(() => {
      const pageScript = document.querySelector("script#page-before");
      return {
        pageInHead: pageScript?.parentElement === document.head,
        deferred: pageScript?.hasAttribute("defer") ?? false,
        bodyCopies: document.body.querySelectorAll("script#page-before").length,
      };
    });
    expect(placement).toEqual({ pageInHead: true, deferred: true, bodyCopies: 0 });
    await expect
      .poll(() => page.evaluate(() => Reflect.get(window, "__vinextPageBeforeExecutions")))
      .toBe(1);
    await expect
      .poll(() => page.evaluate(() => Reflect.get(window, "__vinextPageBeforeInlineExecutions")))
      .toBe(1);

    await expect(page.locator("#__NEXT_DATA__ ~ script#page-after")).toHaveCount(1);
    await expect(page.locator("script#page-after")).toHaveAttribute(
      "data-nscript",
      "afterInteractive",
    );

    // Remounting the component does not insert or run the script again.
    const toggle = page.getByRole("button", { name: "Toggle page script" });
    await toggle.click();
    await toggle.click();
    await expect(page.locator("script#page-before")).toHaveCount(1);
    expect(await page.evaluate(() => Reflect.get(window, "__vinextPageBeforeExecutions"))).toBe(1);
  });

  // Ported from Next.js: test/e2e/script-loader/script-loader.test.ts
  // ("onReady fires after load event and then on every subsequent re-mount").
  test("fires onReady for hydrated and remounted beforeInteractive scripts", async ({ page }) => {
    await page.goto(`${BASE}/script-before-ready`);
    await expect(page.getByRole("heading", { name: "Before Interactive Ready" })).toBeVisible();

    await expect
      .poll(() => page.evaluate(() => Reflect.get(window, "__vinextBeforeReadyCalls")))
      .toBe(1);

    const toggle = page.getByRole("button", { name: "Toggle script" });
    await toggle.click();
    await toggle.click();

    await expect
      .poll(() => page.evaluate(() => Reflect.get(window, "__vinextBeforeReadyCalls")))
      .toBe(2);
  });

  // Next.js loads a beforeInteractive script itself when its component first
  // mounts after hydration (`getIsSsr()` is false).
  test("executes a beforeInteractive script introduced by client navigation", async ({ page }) => {
    await page.goto(`${BASE}/script-page-before`);
    await page.getByRole("link", { name: "Navigate to script target" }).click();
    await expect(page.getByRole("heading", { name: "Script Navigation Target" })).toBeVisible();

    await expect
      .poll(() =>
        page.evaluate(() => Reflect.get(window, "__vinextPagesNavigationBeforeExecutions")),
      )
      .toBe(1);
    await expect(page.locator("script#pages-navigation-before")).toHaveCount(1);
    await expect(page.locator("script#pages-navigation-before")).toHaveAttribute(
      "data-nscript",
      "beforeInteractive",
    );
  });

  // Ported from Next.js: test/e2e/script-loader/script-loader.test.ts
  // ("priority afterInteractive", "priority lazyOnload")
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/script-loader/script-loader.test.ts
  // A custom Document's <NextScript /> renders its scripts without a wrapper,
  // so scripts loaded after hydration are siblings that follow __NEXT_DATA__.
  for (const id of ["placement-after-interactive", "placement-lazy-onload"]) {
    test(`appends ${id} after __NEXT_DATA__`, async ({ page }) => {
      await page.goto(`${BASE}/script-placement`);
      await expect(page.getByRole("heading", { name: "Script Placement" })).toBeVisible();

      await expect.poll(() => page.locator(`#__NEXT_DATA__ ~ script#${id}`).count()).toBe(1);
    });
  }
});
