/**
 * Global CSS that a layout (or template) already loads isn't loaded a second
 * time by the client components under it, so the CSS Modules and page styles
 * that follow it keep winning. CSS that a client component needs elsewhere
 * (another route, a Pages Router page, an external package) still loads.
 *
 * The next/dynamic case of Next.js's test/e2e/app-dir/next-dynamic-css (see
 * next-dynamic-css.spec.ts), extended with the cases where the client copy has
 * to stay. Fixture: tests/fixtures/app-layout-owned-css.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { createBuilder, createServer, type ViteDevServer } from "vite";
import {
  startChildProductionServer,
  stopChildProductionServer,
  type ChildProductionServer,
} from "../production-server";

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

for (const mode of ["dev", "prod"] as const) {
  test.describe(`layout-owned global CSS (${mode})`, () => {
    let fixtureRoot = "";
    let server: ChildProductionServer | undefined;
    let devServer: ViteDevServer | undefined;
    let baseUrl = "";

    test.beforeAll(async () => {
      test.setTimeout(180_000);
      fixtureRoot = await copyFixture(`vinext-layout-owned-css-${mode}-`);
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

    test("keeps the layout's global CSS before the styles that override it", async ({ page }) => {
      await page.goto(`${baseUrl}/page`);

      // page-client.tsx, a client component of the page, imports the layout's
      // global.css too, which mustn't load again after server.module.css.
      await expect(page.locator("#dynamic-css-page-client")).toHaveText("Page client");
      const server = page.locator("#dynamic-css-server");
      await expect(server).toHaveText("Hello Server");
      await expect(server).toHaveCSS("background-color", "rgb(0, 128, 0)");
      await expect(server).toHaveCSS("color", "rgb(0, 0, 0)");

      if (mode === "prod") {
        // Next.js leaves this ordering as a TODO in dev.
        const inner = page.locator("#dynamic-css-inner2");
        await expect(inner).toHaveText("Hello Inner 2");
        await expect(inner).toHaveCSS("background-color", "rgb(0, 128, 0)");
        await expect(inner).toHaveCSS("color", "rgb(0, 0, 0)");
      }

      // Its global.css comes from the layout through a helper module, and its
      // template.css from the template through a helper module.
      const component = page.locator("#dynamic-css-component");
      await expect(component).toHaveText("Hello Component");
      await expect(component).toHaveCSS("background-color", "rgb(0, 128, 0)");
      if (mode === "prod") {
        // The dev server links the template's template.css (dark red text)
        // after the base.module.css the layout loads through
        // shared-dynamic-component, layout first as Next.js renders them,
        // while the production build orders those server stylesheets the
        // other way. Neither involves a client copy.
        await expect(component).toHaveCSS("color", "rgb(0, 0, 0)");
      }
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
      await expect(page.locator("#dynamic-css-layout-import")).toHaveCSS(
        "color",
        "rgb(255, 165, 0)",
      );
      await expect(page.locator("#dynamic-css-hybrid-shared")).toHaveCSS(
        "color",
        "rgb(0, 128, 128)",
      );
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
      await expect(page.locator("#dynamic-css-hybrid-shared")).toHaveCSS(
        "color",
        "rgb(0, 128, 128)",
      );
    });
  });
}
