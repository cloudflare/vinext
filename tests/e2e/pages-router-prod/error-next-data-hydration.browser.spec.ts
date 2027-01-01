import fs from "node:fs/promises";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test as base } from "../fixtures";
import { waitForHydration } from "../helpers";

// Next.js client/index.tsx hydrates _app with the error page's
// __NEXT_DATA__.err as its `err` prop (`initialErr = initialData.err`, passed
// to the first render and to `wrapApp`). In production that is the generic
// error render.tsx `serializeError(false, err)` writes.
const PROD_ERR = {
  name: "Internal Server Error.",
  message: "500 - Internal Server Error.",
  statusCode: 500,
};

type ProductionApp = { baseUrl: string };

async function closeServer(server: Server): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();
  server.closeAllConnections();
  await closed;
}

async function buildAndServeFixture(): Promise<{
  fixtureRoot: string;
  server: Server;
  app: ProductionApp;
}> {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-pages-prod-error-browser-"));
  const sourceRoot = path.resolve(process.cwd(), "tests/fixtures/pages-prod-error-next-data");
  await fs.cp(sourceRoot, fixtureRoot, { recursive: true });
  await fs.symlink(
    path.resolve(process.cwd(), "node_modules"),
    path.join(fixtureRoot, "node_modules"),
    "junction",
  );

  const { createBuilder } = await import("vite");
  const { default: vinext } = await import(
    pathToFileURL(path.resolve(process.cwd(), "packages/vinext/src/index.ts")).href
  );
  const builder = await createBuilder({
    root: fixtureRoot,
    configFile: false,
    logLevel: "silent",
    plugins: [vinext({ disableAppRouter: true })],
  });
  await builder.buildApp();

  const { startProdServer } = await import("../../../packages/vinext/src/server/prod-server.js");
  const started = await startProdServer({
    host: "127.0.0.1",
    port: 0,
    outDir: path.join(fixtureRoot, "dist"),
    noCompression: true,
  });
  return {
    fixtureRoot,
    server: started.server,
    app: { baseUrl: `http://127.0.0.1:${started.port}` },
  };
}

/* oxlint-disable eslint-plugin-react-hooks/rules-of-hooks -- Playwright fixture `use`, not React */
const test = base.extend<{ productionApp: ProductionApp }>({
  productionApp: async ({ page }, use) => {
    const { fixtureRoot, server, app } = await buildAndServeFixture();
    try {
      await use(app);
    } finally {
      await page.close();
      await closeServer(server);
      await fs.rm(fixtureRoot, { recursive: true, force: true });
    }
  },
});
/* oxlint-enable eslint-plugin-react-hooks/rules-of-hooks */

test.setTimeout(60_000);

test("hydrates _app with __NEXT_DATA__.err as its err prop", async ({ page, productionApp }) => {
  const response = await page.goto(`${productionApp.baseUrl}/gssp-throw`, { waitUntil: "load" });
  expect(response?.status()).toBe(500);
  await waitForHydration(page);
  await expect(page.locator("#app-err")).toHaveText(JSON.stringify(PROD_ERR));
  await expect(page.locator("#error-page")).toBeVisible();
});

test("passes the hydrated __NEXT_DATA__.err to the AppTree of a client navigation", async ({
  page,
  productionApp,
}) => {
  const response = await page.goto(`${productionApp.baseUrl}/gssp-throw`, { waitUntil: "load" });
  expect(response?.status()).toBe(500);
  await waitForHydration(page);
  await expect(page.locator("#app-tree-err")).toHaveText("not rendered");

  await page.click("#to-plain");
  await expect(page.locator("#plain-page")).toBeVisible();
  await expect(page).toHaveURL(`${productionApp.baseUrl}/plain`);
  await expect(page.locator("#app-tree-err")).toHaveText(JSON.stringify(PROD_ERR));
});
