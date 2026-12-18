// #1219: a "use client" component that tsc compiled to CommonJS, nested in a
// React library whose entry re-exports it, like @next/third-parties/google.
// The fixture lists the library in its package.json, so plugin-rsc keeps it
// out of rsc and ssr pre-bundling, and every environment loads the CommonJS
// file unbundled in `vp dev` with @cloudflare/vite-plugin.
//
// Next.js proxies every export of a CommonJS client module
// (packages/next/src/build/webpack/loaders/next-flight-loader/index.ts,
// `createProxy`), so the component server-renders and hydrates.
import path from "node:path";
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

let server: FixtureDevServer;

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

  test("hydrates the component and runs its next/script", async ({ page, consoleErrors }) => {
    await page.goto(`${server.baseUrl}/`);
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
    void consoleErrors;
  });
});
