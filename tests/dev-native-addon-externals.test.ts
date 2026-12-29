/**
 * The dev plugin that loads a native-addon package with Node's `require`
 * (see tests/dev-native-module.test.ts) must leave packages the server
 * bundles (`transpilePackages`, `optimizePackageImports`) in Vite's pipeline,
 * as `mergeServerExternalPackages` keeps them out of the external defaults,
 * and must leave an ES module in a package without a `type` field to the
 * module runner, as vinext:commonjs-module-runner does.
 */
import path from "node:path";
import { toSlash } from "pathslash";
import { describe, expect, it } from "vite-plus/test";
import { createDevNativeAddonExternalsPlugin } from "../packages/vinext/src/plugins/dev-native-addon-externals.js";

const FIXTURE_ROOT = path.resolve(import.meta.dirname, "fixtures/dev-native-module");
const NODE_MODULES = path.join(FIXTURE_ROOT, "node_modules");
const NATIVE_ADDON_ENTRY = toSlash(path.join(NODE_MODULES, "native-addon/index.js"));
const WRAPPER_ENTRY = toSlash(path.join(NODE_MODULES, "native-addon-wrapper/index.js"));
const ESM_ENTRY = toSlash(path.join(NODE_MODULES, "esm-entry-native-addon/index.js"));
const JSX_ENTRY = toSlash(path.join(NODE_MODULES, "jsx-entry-native-addon/index.jsx"));
const JSX_SYNTAX_FILE = toSlash(path.join(NODE_MODULES, "jsx-entry-native-addon/component.jsx"));
const BOM_MANIFEST_ENTRY = toSlash(path.join(NODE_MODULES, "bom-manifest-native-addon/index.js"));
const TYPESCRIPT_FILE = toSlash(path.join(NODE_MODULES, "native-addon/typed.cts"));
const DUAL_REQUIRE_TARGET = toSlash(path.join(NODE_MODULES, "dual-exports-native-addon/index.cjs"));
// The id vinext:require-condition-resolution gives the exports map's
// `require` target.
const DUAL_SYNTHETIC_ID = `${DUAL_REQUIRE_TARGET}.vinext-require.js`;
// An exports map's `require` target without an extension (`"./main"`).
const EXTENSIONLESS_REQUIRE_TARGET = toSlash(
  path.join(NODE_MODULES, "extensionless-native-addon/main"),
);
const EXTENSIONLESS_SYNTHETIC_ID = `${EXTENSIONLESS_REQUIRE_TARGET}.vinext-require.js`;
const SYNTHETIC_TARGETS = new Map([
  [DUAL_SYNTHETIC_ID, DUAL_REQUIRE_TARGET],
  [EXTENSIONLESS_SYNTHETIC_ID, EXTENSIONLESS_REQUIRE_TARGET],
]);

async function load(id: string, bundledPackages: readonly string[] = []): Promise<unknown> {
  const plugin = createDevNativeAddonExternalsPlugin({
    getRoot: () => FIXTURE_ROOT,
    isEnabled: () => true,
    getBundledPackages: () => new Set(bundledPackages),
    isCommonJsDependency: () => true,
    conditionalRequireTargetFile: (id) => SYNTHETIC_TARGETS.get(id),
  });
  const hook = plugin.load;
  if (!hook || typeof hook !== "object") throw new Error("expected a load hook object");
  // Vite runs the handler only for ids its native filter matches.
  const filter = hook.filter?.id;
  if (!(filter instanceof RegExp)) throw new Error("expected a load filter regex");
  if (!filter.test(id)) return null;
  return await Reflect.apply(hook.handler, { environment: {} }, [id]);
}

describe("vinext:dev-native-addon-externals", () => {
  it("loads a native-addon package's CommonJS file with Node's require", async () => {
    const literal = JSON.stringify(NATIVE_ADDON_ENTRY);
    expect(await load(`${NATIVE_ADDON_ENTRY}?v=1234abcd`)).toBe(
      `module.exports = require("node:module").createRequire(${literal})(${literal});\n`,
    );
  });

  it("loads the real file behind a synthetic require-condition id", async () => {
    const literal = JSON.stringify(DUAL_REQUIRE_TARGET);
    expect(await load(DUAL_SYNTHETIC_ID)).toBe(
      `module.exports = require("node:module").createRequire(${literal})(${literal});\n`,
    );
  });

  it("loads an extensionless file behind a synthetic require-condition id", async () => {
    // Node loads a `require` target without an extension as CommonJS.
    const literal = JSON.stringify(EXTENSIONLESS_REQUIRE_TARGET);
    expect(await load(EXTENSIONLESS_SYNTHETIC_ID)).toBe(
      `module.exports = require("node:module").createRequire(${literal})(${literal});\n`,
    );
  });

  it("loads a native-addon package's CommonJS .jsx file with Node's require", async () => {
    // Node's require loads a file with any other extension as `.js`.
    const literal = JSON.stringify(JSX_ENTRY);
    expect(await load(JSX_ENTRY)).toBe(
      `module.exports = require("node:module").createRequire(${literal})(${literal});\n`,
    );
  });

  it("leaves a native-addon package's .jsx file with JSX syntax to Vite's pipeline", async () => {
    // Node's require can't parse JSX.
    expect(await load(JSX_SYNTAX_FILE)).toBeNull();
  });

  it("detects a declared loader in a package.json that starts with a byte order mark", async () => {
    const literal = JSON.stringify(BOM_MANIFEST_ENTRY);
    expect(await load(BOM_MANIFEST_ENTRY)).toBe(
      `module.exports = require("node:module").createRequire(${literal})(${literal});\n`,
    );
  });

  it("leaves a package without a native addon to the module runner", async () => {
    expect(await load(WRAPPER_ENTRY)).toBeNull();
  });

  it("leaves an ESM file in a package without a type field to the module runner", async () => {
    // Package scope alone would call it CommonJS (no `"type": "module"`).
    expect(await load(ESM_ENTRY)).toBeNull();
  });

  it("leaves a native-addon package's TypeScript file to Vite's pipeline", async () => {
    // Node refuses to strip types in node_modules, so `require` can't load it.
    expect(await load(TYPESCRIPT_FILE)).toBeNull();
  });

  it("leaves a native-addon package listed in transpilePackages to Vite's pipeline", async () => {
    expect(await load(NATIVE_ADDON_ENTRY, ["native-addon"])).toBeNull();
  });

  it("matches a transpilePackages alias by the package it resolves to", async () => {
    // node_modules/aliased-native-addon links to native-addon, as a pnpm
    // `npm:` alias does; Vite loads the package under its real path.
    expect(await load(NATIVE_ADDON_ENTRY, ["aliased-native-addon"])).toBeNull();
  });
});
