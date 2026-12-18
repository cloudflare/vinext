// #1219: a "use client" component that tsc compiled to CommonJS, nested in a
// React library whose entry re-exports it, like @next/third-parties/google.
// The fixture lists the library in its package.json, so plugin-rsc keeps it
// out of rsc and ssr pre-bundling, and every environment loads the CommonJS
// file unbundled in `vp dev` with @cloudflare/vite-plugin.
//
// Next.js proxies every export of a CommonJS client module
// (packages/next/src/build/webpack/loaders/next-flight-loader/index.ts,
// `createProxy`), so the component server-renders and hydrates. The built
// Worker covers Rolldown's production client and ssr bundles, including a
// TypeScript CommonJS client module whose only module syntax is erased.
import { execFileSync } from "node:child_process";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { linkIfMissing } from "../helpers";
import {
  FIXTURE_HOOK_TIMEOUT_MS,
  startFixtureDevServer,
  stopFixtureDevServer,
  type FixtureDevServer,
} from "../../fixture-dev-server.js";
import { packageBin } from "../../package-bin.js";

const FIXTURE_DIR = `${process.cwd()}/tests/e2e/cloudflare-workers/fixtures/cjs-use-client-package`;
const PORT = 4228;
const BUILD_PORT = 4229;

/** Both components hydrate, and the tsc one runs its effect and next/script. */
async function expectHydrated(page: Page, baseUrl: string): Promise<void> {
  await page.goto(`${baseUrl}/`);
  await expect(page.locator("#tsc-cjs-use-client")).toHaveText("tsc cjs client: ok");
  // Its effect calls the module's other named export, sendTscCjsEvent (once,
  // or twice under React's dev Strict Mode).
  await expect(page.locator("#tsc-cjs-use-client-hydrated")).toHaveText("hydrated");
  expect(
    await page.evaluate(() => (window as { tscCjsEvents?: number }).tscCjsEvents),
  ).toBeGreaterThan(0);
  // next/script, required through tsc's __importDefault, runs its inline script.
  await expect
    .poll(() => page.evaluate(() => (window as { tscCjsUseClient?: boolean }).tscCjsUseClient))
    .toBe(true);
  await expect(page.locator("#typed-cjs-use-client")).toHaveText("typed hydrated");
  // A client module whose only export is an `Object.defineProperty` getter.
  await expect(page.locator("#getter-reexported-cjs-use-client")).toHaveText(
    "getter reexport hydrated",
  );
}

let server: FixtureDevServer;
let buildServer: FixtureDevServer;

test.describe("CommonJS 'use client' package in Cloudflare dev", () => {
  test.beforeAll(async ({ browserName: _browserName }, testInfo) => {
    testInfo.setTimeout(FIXTURE_HOOK_TIMEOUT_MS);
    linkIfMissing(path.resolve("packages/vinext"), path.join(FIXTURE_DIR, "node_modules/vinext"));
    server = await startFixtureDevServer({
      name: "CommonJS use client package Cloudflare dev",
      root: FIXTURE_DIR,
      port: PORT,
      command: {
        bin: process.execPath,
        args: [
          packageBin(FIXTURE_DIR, "vite-plus", "vp"),
          "dev",
          "--port",
          String(PORT),
          "--strictPort",
        ],
      },
    });
  });

  test.afterAll(() => stopFixtureDevServer(server?.process));

  test("hydrates the components and runs its next/script", async ({ page, consoleErrors }) => {
    await expectHydrated(page, server.baseUrl);
    void consoleErrors;
  });
});

test.describe("CommonJS 'use client' package in a built Worker", () => {
  test.beforeAll(async ({ browserName: _browserName }, testInfo) => {
    testInfo.setTimeout(FIXTURE_HOOK_TIMEOUT_MS);
    linkIfMissing(path.resolve("packages/vinext"), path.join(FIXTURE_DIR, "node_modules/vinext"));
    execFileSync(process.execPath, [packageBin(FIXTURE_DIR, "vite-plus", "vp"), "build"], {
      cwd: FIXTURE_DIR,
      stdio: "inherit",
    });
    buildServer = await startFixtureDevServer({
      name: "CommonJS use client package Cloudflare Worker",
      root: FIXTURE_DIR,
      port: BUILD_PORT,
      command: {
        bin: process.execPath,
        args: [
          packageBin(path.resolve("tests/fixtures/cf-app-basic"), "wrangler"),
          "dev",
          "--config",
          "dist/server/wrangler.json",
          "--port",
          String(BUILD_PORT),
        ],
      },
    });
  });

  test.afterAll(() => stopFixtureDevServer(buildServer?.process));

  test("hydrates the components and runs its next/script", async ({ page, consoleErrors }) => {
    await expectHydrated(page, buildServer.baseUrl);
    void consoleErrors;
  });
});
