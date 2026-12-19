/**
 * Dev: global CSS that a layout (or template) already links isn't applied a
 * second time by the client components under it, so the CSS Modules and page
 * styles that follow it keep winning. CSS that a client component needs
 * elsewhere (another route, a Pages Router page, an external package) still
 * applies.
 *
 * /next-dynamic-css is Next.js's test/e2e/app-dir/next-dynamic-css fixture
 * (https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/next-dynamic-css/next-dynamic-css.test.ts),
 * with its checks. /page extends the same cases (a helper module, a template,
 * a component outside app/), and the other routes hold the cases where the
 * client copy has to stay. Issue #1515.
 * Fixture: tests/fixtures/app-layout-owned-css.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";

const FIXTURE_DIR = path.resolve(process.cwd(), "tests/fixtures/app-layout-owned-css");

async function copyFixture(prefix: string): Promise<string> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  await fs.cp(FIXTURE_DIR, root, { recursive: true });
  // The fixture checks in its external package. Everything else resolves from
  // the repository's node_modules.
  const nodeModules = path.join(root, "node_modules");
  const repoNodeModules = path.resolve(process.cwd(), "node_modules");
  for (const entry of await fs.readdir(repoNodeModules)) {
    if (entry === ".vite" || entry === ".vite-temp") continue;
    const target = path.join(nodeModules, entry);
    try {
      await fs.symlink(path.join(repoNodeModules, entry), target, "junction");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  return root;
}

test.describe("layout-owned global CSS (dev)", () => {
  let fixtureRoot = "";
  let devServer: ViteDevServer | undefined;
  let baseUrl = "";

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    fixtureRoot = await copyFixture("vinext-layout-owned-css-dev-");
    const vinext = (await import("../../../packages/vinext/src/index.js")).default;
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
  });

  test.afterAll(async () => {
    if (devServer) await devServer.close();
    if (fixtureRoot) await fs.rm(fixtureRoot, { recursive: true, force: true });
  });

  // Next.js's own fixture and checks, unchanged: app/next-dynamic-css is its
  // app/page. The #inner2 check is an it.todo in Next.js's dev mode.
  test("orders styles as Next.js's next-dynamic-css test checks", async ({ page }) => {
    await page.goto(`${baseUrl}/next-dynamic-css`);

    const server = page.locator("#server");
    await expect(server).toHaveText("Hello Server");
    await expect(server).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(server).toHaveCSS("color", "rgb(0, 0, 0)");

    const component = page.locator("#component");
    await expect(component).toHaveText("Hello Component");
    await expect(component).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(component).toHaveCSS("color", "rgb(0, 0, 0)");

    await expect(page.locator("#global")).toHaveText("Hello Global");
    await expect(page.locator("#global")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(page.locator("#global")).toHaveCSS("color", "rgb(0, 0, 0)");
    await expect(page.locator("body")).toHaveCSS("background-color", "rgb(255, 255, 255)");
  });

  test("keeps the layout's global CSS before the styles that override it", async ({ page }) => {
    await page.goto(`${baseUrl}/page`);

    // page-client.tsx, a client component of the page, imports the layout's
    // global.css too, which mustn't apply again after server.module.css.
    await expect(page.locator("#dynamic-css-page-client")).toHaveText("Page client");
    const server = page.locator("#dynamic-css-server");
    await expect(server).toHaveText("Hello Server");
    await expect(server).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(server).toHaveCSS("color", "rgb(0, 0, 0)");

    // Its global.css comes from the layout through a helper module, and its
    // template.css from the template through a helper module. Its text colour
    // isn't asserted: the dev server links the template's template.css (dark
    // red text) after the base.module.css the layout loads through
    // shared-dynamic-component, which is the server's own stylesheet order,
    // with no client copy involved.
    const component = page.locator("#dynamic-css-component");
    await expect(component).toHaveText("Hello Component");
    await expect(component).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(component).toHaveCSS("border-top-color", "rgb(255, 0, 0)");

    // Outside app/, imported by the layout and by a next/dynamic loader.
    const shared = page.locator("#dynamic-css-shared-component");
    await expect(shared).toHaveText("Hello Shared Component");
    await expect(shared).toHaveCSS("background-color", "rgb(0, 128, 0)");
    await expect(shared).toHaveCSS("color", "rgb(0, 0, 0)");
    await expect(shared).toHaveCSS("border-top-color", "rgb(255, 0, 0)");

    await expect(page.locator("#dynamic-css-global")).toHaveCSS(
      "background-color",
      "rgba(0, 0, 0, 0)",
    );
    await expect(page.locator("#dynamic-css-global")).toHaveCSS("color", "rgb(0, 0, 0)");
    await expect(page.locator("body")).toHaveCSS("background-color", "rgb(255, 255, 255)");
  });

  test("keeps client CSS the layout doesn't load", async ({ page }) => {
    await page.goto(`${baseUrl}/page`);
    await expect(page.locator("#dynamic-css-external-package")).toHaveCSS(
      "color",
      "rgb(0, 0, 255)",
    );
    await expect(page.locator("#dynamic-css-cross-route")).toHaveCSS("color", "rgb(128, 0, 128)");
    await expect(page.locator("#dynamic-css-layout-import")).toHaveCSS("color", "rgb(255, 165, 0)");
    await expect(page.locator("#dynamic-css-hybrid-shared")).toHaveCSS("color", "rgb(0, 128, 128)");
  });

  test("keeps client CSS on a route outside the owning layout", async ({ page }) => {
    await page.goto(`${baseUrl}/marketing`);
    await expect(page.locator("#dynamic-css-cross-route")).toHaveText("Cross route");
    await expect(page.locator("#dynamic-css-cross-route")).toHaveCSS("color", "rgb(128, 0, 128)");
    // A client component of this route imports nested-global.tsx from under
    // app/page, whose layout also loads its global.css.
    await expect(page.locator("#dynamic-css-nested-global")).toHaveText("Nested global");
    await expect(page.locator("#dynamic-css-nested-global")).toHaveCSS(
      "background-color",
      "rgb(139, 0, 0)",
    );
    await expect(page.locator("#dynamic-css-external-package")).toHaveCSS(
      "color",
      "rgb(0, 0, 255)",
    );
  });

  test("keeps client CSS shared with a Pages Router page", async ({ page }) => {
    await page.goto(`${baseUrl}/shared`);
    await expect(page.locator("#dynamic-css-hybrid-shared")).toHaveText("Hybrid shared");
    await expect(page.locator("#dynamic-css-hybrid-shared")).toHaveCSS("color", "rgb(0, 128, 128)");
  });
});
