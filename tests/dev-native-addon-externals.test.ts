/**
 * The dev plugin that loads a native-addon package with Node's `require`
 * (see tests/dev-native-module.test.ts) must leave packages the server
 * bundles (`transpilePackages`, `optimizePackageImports`) in Vite's pipeline,
 * as `mergeServerExternalPackages` keeps them out of the external defaults.
 */
import path from "node:path";
import { toSlash } from "pathslash";
import { describe, expect, it } from "vite-plus/test";
import { createDevNativeAddonExternalsPlugin } from "../packages/vinext/src/plugins/dev-native-addon-externals.js";

const FIXTURE_ROOT = path.resolve(import.meta.dirname, "fixtures/dev-native-module");
const NODE_MODULES = path.join(FIXTURE_ROOT, "node_modules");
const NATIVE_ADDON_ENTRY = toSlash(path.join(NODE_MODULES, "native-addon/index.js"));
const WRAPPER_ENTRY = toSlash(path.join(NODE_MODULES, "native-addon-wrapper/index.js"));

function load(id: string, bundledPackages: readonly string[] = []): unknown {
  const plugin = createDevNativeAddonExternalsPlugin({
    getRoot: () => FIXTURE_ROOT,
    isEnabled: () => true,
    getBundledPackages: () => new Set(bundledPackages),
    isCommonJsDependency: () => true,
  });
  const hook = plugin.load;
  if (!hook || typeof hook !== "object") throw new Error("expected a load hook object");
  return Reflect.apply(hook.handler, { environment: {} }, [id]);
}

describe("vinext:dev-native-addon-externals", () => {
  it("loads a native-addon package's CommonJS file with Node's require", () => {
    const literal = JSON.stringify(NATIVE_ADDON_ENTRY);
    expect(load(`${NATIVE_ADDON_ENTRY}?v=1234abcd`)).toBe(
      `module.exports = require("node:module").createRequire(${literal})(${literal});\n`,
    );
  });

  it("leaves a package without a native addon to the module runner", () => {
    expect(load(WRAPPER_ENTRY)).toBeNull();
  });

  it("leaves a native-addon package listed in transpilePackages to Vite's pipeline", () => {
    expect(load(NATIVE_ADDON_ENTRY, ["native-addon"])).toBeNull();
  });

  it("matches a transpilePackages alias by the package it resolves to", () => {
    // node_modules/aliased-native-addon links to native-addon, as a pnpm
    // `npm:` alias does; Vite loads the package under its real path.
    expect(load(NATIVE_ADDON_ENTRY, ["aliased-native-addon"])).toBeNull();
  });
});
