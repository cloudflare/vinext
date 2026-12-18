/**
 * CSS imported by a next/dynamic component (and the ordering between global
 * CSS and CSS Modules around it), in dev and in production.
 *
 * Ported from Next.js:
 * https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/next-dynamic-css/next-dynamic-css.test.ts
 * Fixture: tests/fixtures/app-next-dynamic-css (the Next.js fixture without
 * its size padding).
 *
 * Issue #1515.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { createBuilder, createServer, type ViteDevServer } from "vite";
import {
  startChildProductionServer,
  stopChildProductionServer,
  type ChildProductionServer,
} from "../production-server";

const FIXTURE_DIR = path.resolve(process.cwd(), "tests/fixtures/app-next-dynamic-css");

async function copyFixture(prefix: string): Promise<string> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  await fs.cp(FIXTURE_DIR, root, { recursive: true });
  await fs.symlink(
    path.resolve(process.cwd(), "node_modules"),
    path.join(root, "node_modules"),
    "junction",
  );
  return root;
}

async function css(page: Page, selector: string, prop: string): Promise<string> {
  return page.locator(selector).evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);
}

for (const mode of ["dev", "prod"] as const) {
  test.describe(`next/dynamic CSS (${mode})`, () => {
    let fixtureRoot = "";
    let server: ChildProductionServer | undefined;
    let devServer: ViteDevServer | undefined;
    let baseUrl = "";

    test.beforeAll(async () => {
      test.setTimeout(180_000);
      fixtureRoot = await copyFixture(`vinext-next-dynamic-css-${mode}-`);
      const vinext = (await import("../../../packages/vinext/src/index.js")).default;
      if (mode === "prod") {
        const builder = await createBuilder({
          root: fixtureRoot,
          configFile: false,
          plugins: [vinext({ appDir: fixtureRoot })],
          logLevel: "silent",
        });
        await builder.buildApp();
        server = await startChildProductionServer(fixtureRoot);
        baseUrl = `http://127.0.0.1:${server.port}`;
      } else {
        devServer = await createServer({
          root: fixtureRoot,
          configFile: false,
          cacheDir: path.join(fixtureRoot, ".vite-cache"),
          plugins: [vinext({ appDir: fixtureRoot })],
          logLevel: "silent",
          server: {
            host: "127.0.0.1",
            port: 0,
            // vinext's own source lives in the checkout, outside the copy.
            fs: { allow: [fixtureRoot, process.cwd()] },
          },
        });
        await devServer.listen();
        const address = devServer.httpServer?.address();
        if (!address || typeof address === "string") throw new Error("no dev server port");
        baseUrl = `http://127.0.0.1:${address.port}`;
      }
    });

    test.afterAll(async () => {
      if (server) await stopChildProductionServer(server);
      if (devServer) await devServer.close();
      if (fixtureRoot) await fs.rm(fixtureRoot, { recursive: true, force: true });
    });

    test("orders global and CSS Module styles on a server component", async ({ page }) => {
      await page.goto(`${baseUrl}/page`);
      await expect(page.locator("#server")).toHaveText("Hello Server");
      expect(await css(page, "#server", "background-color")).toBe("rgb(0, 128, 0)");
      expect(await css(page, "#server", "color")).toBe("rgb(0, 0, 0)");
    });

    test("applies the CSS of a next/dynamic loaded component", async ({ page }) => {
      await page.goto(`${baseUrl}/page`);
      await expect(page.locator("#component")).toHaveText("Hello Component");
      expect(await css(page, "#component", "background-color")).toBe("rgb(0, 128, 0)");
      expect(await css(page, "#component", "color")).toBe("rgb(0, 0, 0)");
    });

    test("orders global styles between layout and page", async ({ page }) => {
      await page.goto(`${baseUrl}/page`);
      await expect(page.locator("#global")).toHaveText("Hello Global");
      expect(await css(page, "#global", "background-color")).toBe("rgba(0, 0, 0, 0)");
      expect(await css(page, "#global", "color")).toBe("rgb(0, 0, 0)");
      expect(await css(page, "body", "background-color")).toBe("rgb(255, 255, 255)");
    });

    if (mode === "prod") {
      // Next.js leaves this as a TODO in dev.
      test("orders styles on a client component sharing CSS with next/dynamic", async ({
        page,
      }) => {
        await page.goto(`${baseUrl}/page`);
        await expect(page.locator("#inner2")).toHaveText("Hello Inner 2");
        expect(await css(page, "#inner2", "background-color")).toBe("rgb(0, 128, 0)");
        expect(await css(page, "#inner2", "color")).toBe("rgb(0, 0, 0)");
      });
    }
  });
}
