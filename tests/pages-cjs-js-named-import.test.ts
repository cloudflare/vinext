/**
 * Named imports from CommonJS `.js` files written `module.exports = { ... }`,
 * as in Next.js's test/e2e/module-ids fixture: one in the project, one in a
 * fixture-local node_modules directory without a package.json of its own.
 * https://github.com/vercel/next.js/blob/canary/test/e2e/module-ids/module-ids.test.ts
 *
 * With no "type" in package.json both files are CommonJS, and `next build`
 * (webpack and Turbopack) gives the named imports their values. `vinext init`
 * then adds "type": "module" without renaming them (the `after-init` app).
 * Both apps run in place, so the fixture's own node_modules file is there.
 * The client checks stand in for a browser, which the integration project
 * doesn't have: a browser fails to hydrate on a module without the export.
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
const AFTER_INIT_DIR = path.join(FIXTURE_DIR, "after-init");
const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");

const temporaryDirs: string[] = [];

afterAll(() => {
  for (const dir of temporaryDirs) removeIsolatedFixtureSync(dir);
});

function expectNamedImports(html: string): void {
  expect(html).toContain('<p id="cjs-value">foo-from-project-cjs</p>');
  expect(html).toContain('<p id="node-modules-cjs-value">bar-from-node-modules-cjs</p>');
}

describe.each([
  ["with no package type", FIXTURE_DIR],
  ['after vinext init adds "type": "module"', AFTER_INIT_DIR],
])("named imports from a CommonJS .js module (%s)", (_name, fixtureDir) => {
  it("fixture declares the expected package type", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(fixtureDir, "package.json"), "utf-8"));
    expect(pkg.type).toBe(fixtureDir === AFTER_INIT_DIR ? "module" : undefined);
  });

  it("dev renders the named imports", async () => {
    const { server, baseUrl } = await startFixtureServer(fixtureDir);
    try {
      const { res, html } = await fetchHtml(baseUrl, "/");
      expect(res.status).toBe(200);
      expectNamedImports(html);

      // The browser gets both files as ESM with their named exports, so the
      // page hydrates. No dependency pre-bundle covers the node_modules file.
      const client = await server.environments.client.transformRequest(
        path.join(fixtureDir, "module-with-long-name.js"),
      );
      expect(client?.code).toMatch(/\bas foo\b/);
      const nodeModulesClient = await server.environments.client.transformRequest(
        path.join(fixtureDir, "node_modules/external-module-with-long-name.js"),
      );
      expect(nodeModulesClient?.code).toMatch(/\bas bar\b/);
      expect(nodeModulesClient?.code).toMatch(/\bvar module = \{ exports: \{\} \}/);

      // Its require() calls become imports that keep the `require` condition,
      // also in a client file whose JSX is lowered before the conversion.
      for (const file of [
        "loose-commonjs-require-condition.js",
        "loose-commonjs-jsx-require-condition.js",
      ]) {
        const requireConditionClient = await server.environments.client.transformRequest(
          path.join(fixtureDir, "node_modules", file),
        );
        expect(requireConditionClient?.code).toContain("vite-plugin-commonjs");
        expect(requireConditionClient?.code).toContain("require-condition-pkg/require.cjs");
        expect(requireConditionClient?.code).not.toContain("require-condition-pkg/import.mjs");
      }
      // A package with only a `require` condition has no import branch: the
      // require() still loads its `require` entry.
      const requireOnlyClient = await server.environments.client.transformRequest(
        path.join(fixtureDir, "node_modules/loose-commonjs-require-only.js"),
      );
      expect(requireOnlyClient?.code).toContain("vite-plugin-commonjs");
      expect(requireOnlyClient?.code).toContain("require-only-pkg/index.js");

      // A loose `.mjs` file, or a loose `.js` file with ESM syntax (including
      // a top-level `const require` or `for await`), is ESM, so its
      // `require` stays a call. So does a local `require` that CommonJS
      // declares or assigns itself, which the conversion would turn into an
      // import.
      for (const file of [
        "loose-esm.mjs",
        "loose-esm-syntax.js",
        "loose-esm-lexical.js",
        "loose-esm-for-await.js",
        "loose-commonjs-local-require.js",
        "loose-commonjs-for-of-require.js",
      ]) {
        const looseEsmClient = await server.environments.client.transformRequest(
          path.join(fixtureDir, "node_modules", file),
        );
        expect(looseEsmClient?.code).toContain('require("not-a-module")');
        expect(looseEsmClient?.code).not.toContain("vite-plugin-commonjs");
      }
    } finally {
      await server.close();
    }
  }, 60_000);

  it("production build succeeds and renders the named imports", async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-cjs-js-named-import-"));
    temporaryDirs.push(outDir);
    const builder = await createBuilder({
      root: fixtureDir,
      cacheDir: path.join(outDir, ".vite"),
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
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
      expectNamedImports(html);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 120_000);
});
