// Ported from Next.js: test/e2e/app-dir/client-module-with-package-type/index.test.ts
// https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/client-module-with-package-type/index.test.ts
import { execFileSync } from "node:child_process";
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

const FIXTURE_DIR = `${process.cwd()}/tests/e2e/cloudflare-workers/fixtures/client-module-with-package-type`;
const PORT = 4203;

let server: FixtureDevServer;

test.describe("esm-client-module-without-exports", () => {
  test.beforeAll(async ({ browserName: _browserName }, testInfo) => {
    testInfo.setTimeout(FIXTURE_HOOK_TIMEOUT_MS);
    linkIfMissing(path.resolve("packages/vinext"), path.join(FIXTURE_DIR, "node_modules/vinext"));
    execFileSync(process.execPath, [packageBin(FIXTURE_DIR, "vite-plus", "vp"), "build"], {
      cwd: FIXTURE_DIR,
      stdio: "inherit",
    });
    server = await startFixtureDevServer({
      name: "client module package type Cloudflare Worker",
      root: FIXTURE_DIR,
      port: PORT,
      command: {
        bin: process.execPath,
        args: [
          packageBin(path.resolve("tests/fixtures/cf-app-basic"), "wrangler"),
          "dev",
          "--config",
          "dist/server/wrangler.json",
          "--port",
          String(PORT),
        ],
      },
    });
  });

  test.afterAll(() => stopFixtureDevServer(server?.process));

  test.describe('"type": "commonjs" in package.json', () => {
    test("should render without errors: import cjs", async ({ page, consoleErrors }) => {
      await page.goto(`${server.baseUrl}/import-cjs`);
      await expect(page.locator("p")).toContainText("lib-cjs: esm");
      void consoleErrors;
    });

    test("should render without errors: require cjs", async ({ page, consoleErrors }) => {
      await page.goto(`${server.baseUrl}/require-cjs`);
      await expect(page.locator("p")).toContainText("lib-cjs: cjs");
      void consoleErrors;
    });
  });

  test.describe('"type": "module" in package.json', () => {
    test("should render without errors: import esm", async ({ page, consoleErrors }) => {
      await page.goto(`${server.baseUrl}/import-esm`);
      await expect(page.locator("p")).toContainText("lib-esm: esm");
      void consoleErrors;
    });

    test("should render without errors: require esm", async ({ page, consoleErrors }) => {
      await page.goto(`${server.baseUrl}/require-esm`);
      await expect(page.locator("p")).toContainText("lib-esm: cjs");
      void consoleErrors;
    });
  });
});
