/**
 * Test: default import of a CommonJS package flagged with `__esModule`
 * (use-media@1.5.0, react-player@2.16.1).
 *
 * The package sets `exports.__esModule = true` and puts the hook on
 * `exports.default`, as TypeScript and Babel emit. In Next.js with Turbopack,
 * `import useMedia from "use-media"` is the hook function in Server
 * Components, in SSR and in the browser, whether or not the app's
 * package.json has `"type": "module"` (which `vinext init` adds): Turbopack's
 * `esmImport` passes `raw.__esModule` to `interopEsm`, which then exposes
 * `exports.default` as the default export. Vite 8 follows Node in
 * `"type": "module"` packages and gives `module.exports` instead.
 *
 * vinext sets Vite's `legacy.inconsistentCjsInterop` for builds only. In a
 * build, Rolldown's `__toESM` then honours `__esModule`, and still falls back
 * to `module.exports` for a module without an own `default`
 * (`fake-named-only`), as Turbopack's `interopEsm` does. Vite's dev import
 * analysis has no such fallback, so dev keeps Node's interop, and the dev test
 * checks only that a module without an own default isn't undefined.
 *
 * Known limitation, not asserted here: in `vinext dev`, a default import of a
 * `fake-use-media`-shaped package still gives `module.exports`, in the browser
 * and in Server Components and SSR, where Turbopack gives `exports.default`.
 *
 * The fixture's packages live in `__test_packages__` and are copied into the
 * isolated fixture's node_modules, so they are resolved and pre-bundled like
 * installed dependencies.
 */

import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import vm from "node:vm";
import { createBuilder, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, fetchHtml, startFixtureServer } from "./helpers.js";

const FIXTURE_SOURCE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-cjs-esmodule-default");
const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");

/** Copies the fixture and installs its CommonJS test packages into node_modules. */
async function createFixtureWithCjsPackage(prefix: string): Promise<string> {
  const fixtureDir = await createIsolatedFixture(FIXTURE_SOURCE_DIR, prefix);
  const nodeModules = path.join(fixtureDir, "node_modules");
  fs.rmSync(nodeModules, { recursive: true, force: true });
  fs.mkdirSync(nodeModules);
  for (const entry of fs.readdirSync(ROOT_NODE_MODULES, { withFileTypes: true })) {
    const target = path.join(ROOT_NODE_MODULES, entry.name);
    // Windows junctions need a directory target; pnpm's top-level packages
    // are themselves links, so follow them to tell directories from files.
    const isDirectory = entry.isSymbolicLink()
      ? (fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() ?? false)
      : entry.isDirectory();
    fs.symlinkSync(target, path.join(nodeModules, entry.name), isDirectory ? "junction" : "file");
  }
  for (const name of ["fake-use-media", "fake-named-only"]) {
    fs.cpSync(
      path.join(FIXTURE_SOURCE_DIR, "__test_packages__", name),
      path.join(nodeModules, name),
      {
        recursive: true,
      },
    );
  }
  return fixtureDir;
}

describe('default import of an __esModule CommonJS package in a "type": "module" app', () => {
  describe("dev browser", () => {
    let fixtureDir: string;
    let server: ViteDevServer | undefined;

    beforeAll(async () => {
      fixtureDir = await createFixtureWithCjsPackage("vinext-cjs-esmodule-default-dev-");
      ({ server } = await startFixtureServer(fixtureDir, { appRouter: true, listen: false }));
    }, 120_000);

    afterAll(async () => {
      await server?.close();
      if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
    });

    it("gives module.exports for a package flagged __esModule without an own default", async () => {
      const result = await server!.environments.client.transformRequest(
        "/app/sidebar-provider.tsx",
      );
      const code = result?.code ?? "";
      // The import comes from the pre-bundled dependency, whose default
      // export is the package's module.exports.
      const optimizedImport = /import (\w+) from "[^"]*\/deps\/fake-named-only\.js/;
      expect(code).toMatch(optimizedImport);
      const cjsModule = optimizedImport.exec(code)![1];
      const binding = new RegExp(`const namedOnly = ([^;]+);`).exec(code);
      expect(binding).not.toBeNull();
      // Evaluate the binding Vite emits against the package's module.exports.
      // Turbopack's interopEsm falls back to module.exports when there is no
      // own default; Vite's legacy dev interop (`!m.__esModule ? m : m.default`)
      // would give undefined.
      const moduleExports = { __esModule: true, namedValue: "named-only" };
      expect(vm.runInNewContext(binding![1], { [cjsModule]: moduleExports })).toBe(moduleExports);
    }, 60_000);
  });

  describe("production", () => {
    let fixtureDir: string;
    let server: Server | undefined;
    let baseUrl: string;

    beforeAll(async () => {
      fixtureDir = await createFixtureWithCjsPackage("vinext-cjs-esmodule-default-prod-");
      const builder = await createBuilder({
        root: fixtureDir,
        configFile: false,
        plugins: [vinext({ appDir: fixtureDir })],
        logLevel: "silent",
        // Keeps Rolldown's interop helper names readable for the client check.
        build: { minify: false },
      });
      await builder.buildApp();
      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      ({ server } = await startProdServer({
        port: 0,
        host: "127.0.0.1",
        outDir: path.join(fixtureDir, "dist"),
        noCompression: true,
        silent: true,
      }));
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
    }, 180_000);

    afterAll(async () => {
      await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
      if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
    });

    it("resolves to the package's default export in RSC and SSR", async () => {
      const { res, html } = await fetchHtml(baseUrl, "/");
      // The Server Component sees the hook function, as in Next.js.
      expect(html).toContain("server default import: <!-- -->function");
      expect(html).toContain("server namespace default: <!-- -->function");
      // The Client Component calls it during SSR without throwing
      // "useMedia is not a function".
      expect(html).toContain('<div id="client">desktop</div>');
      // Without an own default, the default import is module.exports.
      expect(html).toContain("server named-only default: <!-- -->named-only");
      expect(html).toContain('<div id="client-named-only">named-only</div>');
      expect(res.status).toBe(200);
    }, 60_000);

    it("resolves to the package's default export in the client bundle", () => {
      // The client build inlines the package's CommonJS wrapper. Rolldown's
      // __toESM gives exports.default for __esModule modules only when its
      // Node mode argument is left out.
      const clientDir = path.join(fixtureDir, "dist", "client");
      const chunks = fs
        .readdirSync(clientDir, { recursive: true, encoding: "utf8" })
        .filter((file) => file.endsWith(".js"))
        .map((file) => fs.readFileSync(path.join(clientDir, file), "utf8"));
      const chunk = chunks.find((source) => source.includes("max-width: "));
      expect(chunk).toBeDefined();
      // `var import_lib = __toESM(require_lib())` up to the next binding.
      const start = chunk!.indexOf("var import_lib = ");
      expect(start).toBeGreaterThanOrEqual(0);
      const binding = chunk!.slice(start, chunk!.indexOf("\nvar ", start + 1)).trim();
      expect(binding).toContain("__toESM(");
      // Node mode would end the call with `(), 1);` and default to module.exports.
      expect(binding).toMatch(/\(\)\);$/);
      expect(chunk).toContain("(0, import_lib.default)({ maxWidth: 767 })");
    });
  });
});
