/**
 * A named import from a CommonJS `.js` project file written
 * `module.exports = { ... }`, as in Next.js's test/e2e/module-ids fixture.
 * https://github.com/vercel/next.js/blob/canary/test/e2e/module-ids/module-ids.test.ts
 *
 * With no "type" in package.json the file is CommonJS, and `next build`
 * (webpack and Turbopack) gives the named import its value. The client check
 * stands in for a browser, which the integration project doesn't have: a
 * browser fails to hydrate on a module without the export.
 */
import fs from "node:fs";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { fetchHtml, removeIsolatedFixtureSync, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/pages-cjs-js-named-import");
const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");
const EXPECTED_VALUE = '<p id="cjs-value">foo-from-project-cjs</p>';

const temporaryDirs: string[] = [];

afterAll(() => {
  for (const dir of temporaryDirs) removeIsolatedFixtureSync(dir);
});

describe("named imports from a CommonJS .js module", () => {
  it("dev renders the named import", async () => {
    const { server, baseUrl } = await startFixtureServer(FIXTURE_DIR);
    try {
      const { res, html } = await fetchHtml(baseUrl, "/");
      expect(res.status).toBe(200);
      expect(html).toContain(EXPECTED_VALUE);

      // The browser gets the file as ESM with its named export, so the page
      // hydrates.
      const client = await server.environments.client.transformRequest(
        path.join(FIXTURE_DIR, "module-with-long-name.js"),
      );
      expect(client?.code).toMatch(/\bas foo\b/);
    } finally {
      await server.close();
    }
  }, 60_000);

  it("production build succeeds and renders the named import", async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-cjs-js-named-import-"));
    temporaryDirs.push(outDir);
    const builder = await createBuilder({
      root: FIXTURE_DIR,
      cacheDir: path.join(outDir, ".vite"),
      configFile: false,
      plugins: [vinext({ appDir: FIXTURE_DIR })],
      build: { outDir },
      logLevel: "silent",
    });
    await builder.buildApp();
    // The server bundle leaves React external; resolve it from the workspace.
    fs.symlinkSync(ROOT_NODE_MODULES, path.join(outDir, "node_modules"), "junction");

    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const { server } = (await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir,
      noCompression: true,
      silent: true,
    })) as { server: Server };
    try {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const { res, html } = await fetchHtml(`http://127.0.0.1:${port}`, "/");
      expect(res.status).toBe(200);
      expect(html).toContain(EXPECTED_VALUE);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 120_000);
});
