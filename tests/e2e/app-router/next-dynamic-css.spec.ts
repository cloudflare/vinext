import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { createBuilder } from "vite";
import {
  startChildProductionServer,
  stopChildProductionServer,
  type ChildProductionServer,
} from "../production-server";
import { waitForAppRouterHydration } from "../helpers";

// Ported from Next.js:
// test/e2e/app-dir/next-dynamic-css/next-dynamic-css.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/next-dynamic-css/next-dynamic-css.test.ts
// The fixture (tests/fixtures/app-next-dynamic-css) is the upstream app with
// the padding comments in the CSS modules removed, plus /a and /b for the
// vinext-specific checks at the end. Production build only: Next.js skips the
// inner2 ordering assertion in dev. Its "registered before the first commit"
// case is webpack-only (it targets webpack's runtime stylesheet list), so it
// is not ported.
const FIXTURE_DIR = path.resolve(process.cwd(), "tests/fixtures/app-next-dynamic-css");

let fixtureRoot = "";
let server: ChildProductionServer | undefined;
let baseUrl = "";

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  test.setTimeout(180_000);
  fixtureRoot = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "vinext-next-dynamic-css-e2e-")),
  );
  await fs.cp(FIXTURE_DIR, fixtureRoot, { recursive: true });
  await fs.symlink(
    path.resolve(process.cwd(), "node_modules"),
    path.join(fixtureRoot, "node_modules"),
    "junction",
  );

  const vinext = (await import("../../../packages/vinext/src/index.js")).default;
  const builder = await createBuilder({
    root: fixtureRoot,
    configFile: false,
    plugins: [vinext({ appDir: fixtureRoot })],
    logLevel: "silent",
    // A user chunk group that matches the `next/dynamic` module and the
    // layout, which import `global.css`. A group also takes its modules'
    // dependencies, so without the `stylesheet` group's priority it would take
    // `global.css` first and bundle it with each build's other CSS.
    build: {
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              { name: "user-route", test: /[\\/]app[\\/]page[\\/](component|layout)\.tsx$/ },
            ],
          },
        },
      },
    },
  });
  await builder.buildApp();

  server = await startChildProductionServer(fixtureRoot);
  baseUrl = `http://127.0.0.1:${server.port}`;
});

test.afterAll(async () => {
  if (server) await stopChildProductionServer(server);
  if (fixtureRoot) await fs.rm(fixtureRoot, { recursive: true, force: true });
});

test.describe("next-dynamic-css", () => {
  test("should have correct order of styles between global and css modules", async ({ page }) => {
    await page.goto(`${baseUrl}/page`);
    const server = page.locator("#server");
    await expect(server).toHaveText("Hello Server");
    await expect(server).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(server).toHaveCSS("color", "rgb(0, 0, 0)");
  });

  test("should have correct order of styles on client component that is sharing styles with next/dynamic", async ({
    page,
  }) => {
    await page.goto(`${baseUrl}/page`);
    const inner2 = page.locator("#inner2");
    await expect(inner2).toHaveText("Hello Inner 2");
    await expect(inner2).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(inner2).toHaveCSS("color", "rgb(0, 0, 0)");
  });

  test("should have correct order of styles on next/dynamic loaded component", async ({ page }) => {
    await page.goto(`${baseUrl}/page`);
    const component = page.locator("#component");
    await expect(component).toHaveText("Hello Component");
    await expect(component).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(component).toHaveCSS("color", "rgb(0, 0, 0)");
  });

  test("should have correct order of global styles between layout and pages", async ({ page }) => {
    await page.goto(`${baseUrl}/page`);
    const global = page.locator("#global");
    await expect(global).toHaveText("Hello Global");
    await expect(global).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(global).toHaveCSS("color", "rgb(0, 0, 0)");
    await expect(page.locator("body")).toHaveCSS("background-color", "rgb(255, 255, 255)");
  });
});

test.describe("next-dynamic-css (vinext)", () => {
  test("keeps the order after a client navigation", async ({ page }) => {
    await page.goto(`${baseUrl}/a`);
    await expect(page.locator("#a")).toHaveText("Hello A");
    await waitForAppRouterHydration(page);
    await page.click("#to-page");
    await expect(page.locator("#component")).toHaveText("Hello Component");
    for (const selector of ["#server", "#inner2", "#component"]) {
      await expect(page.locator(selector)).toHaveCSS("background-color", "rgb(0, 128, 0)");
    }
    await expect(page.locator("body")).toHaveCSS("background-color", "rgb(255, 255, 255)");
  });

  test("links a parallel slot's stylesheets where its layout renders it", async ({ page }) => {
    // /f's layout renders its slot before the page, so f-page.css comes after
    // f-slot.css, on the server-rendered document and after a client navigation.
    await page.goto(`${baseUrl}/f`);
    await expect(page.locator("#f-slot")).toHaveText("Hello F slot");
    await expect(page.locator("#f")).toHaveCSS("color", "rgb(0, 128, 0)");

    await page.goto(`${baseUrl}/a`);
    await expect(page.locator("#a")).toHaveText("Hello A");
    await waitForAppRouterHydration(page);
    await page.click("#to-f");
    await expect(page.locator("#f-slot")).toHaveText("Hello F slot");
    await expect(page.locator("#f")).toHaveCSS("color", "rgb(0, 128, 0)");
  });

  test("links a nested layout's stylesheets after a slot its parent renders first", async ({
    page,
  }) => {
    // /g's layout renders its slot before its children, a nested layout, so
    // g-nested.css comes after g-slot.css.
    await page.goto(`${baseUrl}/g/nested`);
    await expect(page.locator("#g-slot")).toHaveText("Hello G slot");
    await expect(page.locator("#g")).toHaveCSS("color", "rgb(0, 128, 0)");

    await page.goto(`${baseUrl}/a`);
    await expect(page.locator("#a")).toHaveText("Hello A");
    await waitForAppRouterHydration(page);
    await page.click("#to-g");
    await expect(page.locator("#g-slot")).toHaveText("Hello G slot");
    await expect(page.locator("#g")).toHaveCSS("color", "rgb(0, 128, 0)");
  });

  test("links no stylesheets for segments a layout doesn't render", async ({ page }) => {
    // /h's layout never renders its children, so h-nested.css doesn't apply.
    await page.goto(`${baseUrl}/h/nested`);
    await expect(page.locator("#h")).toHaveText("Hello H");
    await waitForAppRouterHydration(page);
    await expect(page.locator("#h")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

    await page.goto(`${baseUrl}/a`);
    await expect(page.locator("#a")).toHaveText("Hello A");
    await waitForAppRouterHydration(page);
    await page.click("#to-h");
    await expect(page.locator("#h")).toHaveText("Hello H");
    await expect(page.locator("#h")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  });

  test("loads a stylesheet that only a next/dynamic import brings to the route", async ({
    page,
  }) => {
    // /a links shared.css through its server components; /b's only source of
    // it is the next/dynamic chunk, which must still load it.
    await page.goto(`${baseUrl}/b`);
    await expect(page.locator("#b")).toHaveText("Hello B");
    await expect(page.locator("#b")).toHaveCSS("color", "rgb(0, 0, 255)");
  });

  test("keeps a global stylesheet imported between two CSS modules between them", async ({
    page,
  }) => {
    // Stylesheets apply in import order: c-global.css overrides c.module.css,
    // and c-after.module.css overrides c-global.css.
    await page.goto(`${baseUrl}/c`);
    await expect(page.locator("#c")).toHaveText("Hello C");
    await expect(page.locator("#c")).toHaveCSS("color", "rgb(255, 0, 0)");
    await expect(page.locator("#c")).toHaveCSS("background-color", "rgb(0, 128, 0)");
  });

  test("keeps a data URL stylesheet imported before a CSS module before it", async ({ page }) => {
    // The data URL stylesheet is a virtual module; the CSS module after it
    // overrides its background.
    await page.goto(`${baseUrl}/e`);
    await expect(page.locator("#e")).toHaveText("Hello E");
    await expect(page.locator("#e")).toHaveCSS("color", "rgb(255, 0, 0)");
    await expect(page.locator("#e")).toHaveCSS("background-color", "rgb(0, 128, 0)");
  });

  test("applies a prefetched route's stylesheets only once it renders", async ({ page }) => {
    const prefetched = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/d" && response.ok(),
    );
    await page.goto(`${baseUrl}/a`);
    await waitForAppRouterHydration(page);
    await (await prefetched).finished();
    await page.hover("#to-d");
    // Give a decoded prefetch time to touch the document.
    await page.waitForTimeout(500);
    await expect(page.locator("body")).not.toHaveCSS("background-color", "rgb(1, 2, 3)");

    await page.click("#to-d");
    await expect(page.locator("#d")).toHaveText("Hello D");
    await expect(page.locator("body")).toHaveCSS("background-color", "rgb(1, 2, 3)");
  });

  test("applies a route's stylesheets only once its navigation commits", async ({ page }) => {
    // /i's layout streams at once and its page 2 seconds later, so React
    // renders the layout while /a stays on screen.
    await page.goto(`${baseUrl}/a`);
    await expect(page.locator("#a")).toHaveText("Hello A");
    await waitForAppRouterHydration(page);
    const layoutStreamed = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/i" && response.ok(),
    );
    await page.click("#to-i");
    await layoutStreamed;
    await page.waitForTimeout(1000);
    const pending = await page.evaluate(() => ({
      onA: document.querySelector("#a") !== null,
      background: getComputedStyle(document.body).backgroundColor,
    }));
    expect(pending.onA).toBe(true);
    expect(pending.background).not.toBe("rgb(4, 5, 6)");

    await expect(page.locator("#i")).toHaveText("Hello I");
    await expect(page.locator("body")).toHaveCSS("background-color", "rgb(4, 5, 6)");
  });

  test("keeps the order in a layout rendered around a not-found fallback", async ({ page }) => {
    // /j's page calls notFound(). Its layout's CSS module overrides
    // j-global.css, which the layout's next/dynamic component also imports.
    await page.goto(`${baseUrl}/j`);
    await expect(page.locator("#j-component")).toHaveText("Hello J component");
    await expect(page.locator("#j-server")).toHaveCSS("background-color", "rgb(0, 128, 0)");

    await page.goto(`${baseUrl}/a`);
    await expect(page.locator("#a")).toHaveText("Hello A");
    await waitForAppRouterHydration(page);
    await page.click("#to-j");
    await expect(page.locator("#j-component")).toHaveText("Hello J component");
    await expect(page.locator("#j-server")).toHaveCSS("background-color", "rgb(0, 128, 0)");
  });

  test("keeps the order of stylesheets imported in a cycle", async ({ page }) => {
    // k-a (the next/dynamic target) imports k-b, which imports k-a back, and
    // then its own k-a.css: k-b.css runs first, so k-a.css wins.
    await page.goto(`${baseUrl}/k`);
    await expect(page.locator("#k")).toHaveText("Hello K");
    await expect(page.locator("#k")).toHaveCSS("color", "rgb(0, 128, 0)");
  });

  test("requests no missing assets", async ({ page }) => {
    const failed: string[] = [];
    page.on("response", (response) => {
      if (response.url().includes("/_next/static/") && response.status() >= 400) {
        failed.push(`${response.status()} ${response.url()}`);
      }
    });
    await page.goto(`${baseUrl}/page`);
    await expect(page.locator("#component")).toHaveText("Hello Component");
    await page.goto(`${baseUrl}/b`);
    await expect(page.locator("#b")).toHaveText("Hello B");
    expect(failed).toEqual([]);
  });
});
