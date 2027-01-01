/**
 * A dependency that loads a native addon through `bindings` must render in
 * `vinext dev` on Node, as it does in `next dev`, where Turbopack resolves
 * `bindings` itself (turbopack/crates/turbopack-ecmascript/src/utils.rs).
 *
 * Ported from Next.js: test/e2e/prerender-native-module.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/prerender-native-module.test.ts
 *
 * Vinext forces `noExternal: true` in dev, so without the fix the addon's
 * package is evaluated by Vite's module runner and `bindings` can't find the
 * package root from its caller's file name. The stand-in packages live in
 * `fixtures/dev-native-module/node_modules`, shared by both apps; the
 * "binaries" are JSON stubs. `native-addon` ships a `binding.gyp` and requires
 * `bindings` without declaring it, as in the Next.js fixture;
 * `loader-dependency-addon` ships no `binding.gyp` and declares `bindings`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import path from "node:path";
import type { ViteDevServer } from "vite-plus";
import { startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/dev-native-module");

const expectedUsers = [
  { id: 1, first_name: "john", last_name: "deux" },
  { id: 2, first_name: "zeit", last_name: "geist" },
];

function readProps(html: string): unknown {
  const match = html.match(/<p id="props">([^<]*)<\/p>/);
  if (!match) throw new Error(`no #props in ${html.slice(0, 2000)}`);
  return JSON.parse(match[1].replaceAll("&quot;", '"'));
}

for (const router of ["pages-router", "app-router"] as const) {
  describe(`vinext dev with a native addon loaded through bindings (${router})`, () => {
    let server: ViteDevServer;
    let baseUrl: string;

    beforeAll(async () => {
      ({ server, baseUrl } = await startFixtureServer(path.join(FIXTURE_DIR, router), {
        prependPlugins: [
          {
            // These packages require `import-only-package`, which has no
            // `require` condition. The client dependency optimizer would fail
            // to bundle them, as in tests/pages-cjs-dependency.test.ts; only
            // the server is under test here.
            name: "test:exclude-import-only-requirers",
            configEnvironment(name) {
              if (name !== "client") return;
              return {
                optimizeDeps: {
                  exclude: ["cjs-guarded-import-only-package", "cjs-require-import-only-package"],
                },
              };
            },
          },
          {
            // A `pre` resolveId plugin that resolves a package itself, for one
            // importer (app-router/app/plugin-resolved).
            name: "test:plugin-resolved-package",
            enforce: "pre",
            resolveId(source, importer) {
              if (
                source === "dual-exports-native-addon" &&
                importer?.includes("/plugin-resolved-wrapper/")
              ) {
                return "\0test:plugin-resolved-package";
              }
            },
            load(id) {
              if (id === "\0test:plugin-resolved-package") {
                return `export const LOADED_FROM_PACKAGE = "plugin";`;
              }
            },
          },
          {
            // An auxiliary server environment, which the auto-injected
            // @vitejs/plugin-rsc (and its CommonJS transform) doesn't apply to.
            name: "test:auxiliary-environment",
            config() {
              return { environments: { auxiliary: { consumer: "server" } } };
            },
          },
        ],
      }));
    }, 60_000);

    afterAll(async () => {
      await server?.close();
    });

    it("renders /blog/first with the addon's exports", async () => {
      const res = await fetch(`${baseUrl}/blog/first`);
      const html = await res.text();
      expect(html).not.toContain("bindings:");
      expect(res.status).toBe(200);
      expect(html).toContain('<p id="blog">blog page</p>');
      expect(readProps(html)).toEqual({
        params: { slug: "first" },
        blog: true,
        contextAware: true,
        users: expectedUsers,
      });
    });

    // A CommonJS dependency's require() selects the exports map's `require`
    // target, as Node's `require` and Next.js's bundlers do. In App Router dev,
    // plugin-rsc turns the require() into an import, which would select the
    // `import` target.
    it("renders a page whose addon is required through its exports map's require target", async () => {
      const res = await fetch(`${baseUrl}/dual-exports`);
      const html = await res.text();
      expect(html).not.toContain("bindings:");
      expect(res.status).toBe(200);
      expect(readProps(html)).toEqual({ loadedFromPackage: true });
    });

    if (router === "app-router") {
      it("selects the .cjs require target of a type: module package for a dependency's require()", async () => {
        const res = await fetch(`${baseUrl}/dual-exports-module-scope`);
        const html = await res.text();
        expect(res.status).toBe(200);
        expect(readProps(html)).toEqual({ target: "require", optionalDependency: "missing" });
      });

      // Vite lowers TypeScript's `export =` to `module.exports`, so the module
      // stays CommonJS and vite-plugin-commonjs turns its require() into an
      // import.
      it("keeps the require condition in a TypeScript CommonJS dependency that uses export =", async () => {
        const res = await fetch(`${baseUrl}/dual-exports-ts`);
        const html = await res.text();
        expect(res.status).toBe(200);
        expect(readProps(html)).toEqual({ loadedFromPackage: true, hasFilename: true });
      });

      // App Router counterpart of tests/pages-cjs-dependency.test.ts's linked
      // assertion: vite-plugin-commonjs converts a linked package's `.cjs`
      // file outside the root, and would import the `import` branch.
      it("keeps the require condition in a linked package's .cjs file outside the root", async () => {
        const res = await fetch(`${baseUrl}/linked-condition`);
        const html = await res.text();
        expect(res.status).toBe(200);
        expect(readProps(html)).toEqual({ linkedCondition: "require" });
      });

      // No CommonJS converter owns a node_modules dependency in an auxiliary
      // server environment, so its require() calls stay as they are there.
      it("leaves a dependency's require() alone in an auxiliary server environment", async () => {
        const wrapper = path.join(
          FIXTURE_DIR,
          "node_modules/cjs-guarded-import-only-package/index.js",
        );
        const result = await server.environments.auxiliary.transformRequest(wrapper);
        expect(result?.code).toContain('require("import-only-package")');
        expect(result?.code).not.toContain("ERR_PACKAGE_PATH_NOT_EXPORTED");
      });

      // The converter's import of the specifier goes through the environment's
      // plugins, so a plugin that resolves the package itself still does.
      it("keeps a package a resolveId plugin resolves for a dependency's require()", async () => {
        const res = await fetch(`${baseUrl}/plugin-resolved`);
        const html = await res.text();
        expect(res.status).toBe(200);
        expect(readProps(html)).toEqual({ loadedFromPackage: "plugin" });
      });

      // vite-plugin-commonjs converts a linked file's require() even next to
      // an export, so its synthetic target keeps the `require` target.
      it("keeps the require condition in a linked package's file that also has an export", async () => {
        const res = await fetch(`${baseUrl}/linked-mixed`);
        const html = await res.text();
        expect(html).not.toContain("bindings:");
        expect(res.status).toBe(200);
        expect(readProps(html)).toEqual({ loadedFromPackage: true });
      });

      // A `require` target without an extension can't be imported by its real
      // path; a linked package's `.js` file keeps the synthetic target, which
      // vite-plugin-commonjs converts.
      it("keeps an extensionless require target in a linked package's .js file outside the root", async () => {
        const res = await fetch(`${baseUrl}/linked-extensionless`);
        const html = await res.text();
        expect(html).not.toContain("bindings:");
        expect(res.status).toBe(200);
        expect(readProps(html)).toEqual({ loadedFromPackage: true });
      });

      // App Router counterparts of tests/pages-cjs-dependency.test.ts's
      // import-only tests: plugin-rsc would import the `import` branch.
      it("fails a dependency's require of a package with only an import condition, as Node does", async () => {
        const res = await fetch(`${baseUrl}/import-only`);
        expect(res.status).toBe(500);
        expect(await res.text()).not.toContain('<p id="import-only">');
      });

      it("lets a try around a dependency's require of an import-only package catch Node's error", async () => {
        const res = await fetch(`${baseUrl}/guarded-import-only`);
        const html = await res.text();
        expect(res.status).toBe(200);
        expect(readProps(html)).toEqual({
          value: "fallback",
          code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
          lazy: "lazy-fallback",
        });
      });
    }

    if (router === "pages-router") {
      it("renders a page whose addon is found by its declared loader dependency", async () => {
        const res = await fetch(`${baseUrl}/declared-loader`);
        const html = await res.text();
        expect(html).not.toContain("bindings:");
        expect(res.status).toBe(200);
        expect(readProps(html)).toEqual({ loadedFromPackage: true });
      });

      it("renders a page whose addon's CommonJS entry is a .jsx file", async () => {
        const res = await fetch(`${baseUrl}/jsx-entry`);
        const html = await res.text();
        expect(html).not.toContain("bindings:");
        expect(res.status).toBe(200);
        expect(readProps(html)).toEqual({ loadedFromPackage: true });
      });

      it("renders a page whose addon's package.json starts with a byte order mark", async () => {
        const res = await fetch(`${baseUrl}/bom-manifest`);
        const html = await res.text();
        expect(html).not.toContain("bindings:");
        expect(res.status).toBe(200);
        expect(readProps(html)).toEqual({ loadedFromPackage: true });
      });

      it("renders a page whose addon is required through an extensionless require target", async () => {
        const res = await fetch(`${baseUrl}/extensionless-require`);
        const html = await res.text();
        expect(html).not.toContain("bindings:");
        expect(res.status).toBe(200);
        expect(readProps(html)).toEqual({ loadedFromPackage: true });
      });
    }
  });
}
