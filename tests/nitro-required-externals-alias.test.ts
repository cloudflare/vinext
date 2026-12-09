import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Plugin } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createNitroRequiredExternalsPlugin } from "../packages/vinext/src/plugins/nitro-required-externals.js";
import {
  installedPackageDir,
  isLinkedWorkspacePackage,
} from "../packages/vinext/src/utils/installed-package.js";

// A dependency installed under an alias (`"esm-package1": "file:./esm-package"`
// or `"npm:esm-package@2"`) realpaths to pnpm's store folder, which is named
// for the real package, not the alias. Whether it is installed is read from
// that path, as Turbopack does (crates/next-core/src/next_server/resolve.rs:228),
// never by matching `node_modules/<requested name>/`.

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

describe("installedPackageDir", () => {
  it("names the store folder of an aliased dependency", () => {
    expect(
      installedPackageDir(
        "/app/node_modules/.pnpm/esm-package@file+esm-package/node_modules/esm-package/index.js",
      ),
    ).toBe("/app/node_modules/.pnpm/esm-package@file+esm-package/node_modules/esm-package");
  });

  it("keeps a scope", () => {
    expect(installedPackageDir("/app/node_modules/@scope/pkg/dist/index.js")).toBe(
      "/app/node_modules/@scope/pkg",
    );
  });

  it("is null outside node_modules and for a path that is no package file", () => {
    expect(installedPackageDir("/app/vendor/linked-ext/index.js")).toBeNull();
    expect(installedPackageDir("/app/node_modules/pkg")).toBeNull();
    expect(installedPackageDir("/app/node_modules/@scope/pkg")).toBeNull();
  });
});

describe("aliased server externals", () => {
  let root = "";
  let storeDir = "";

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-nitro-alias-")));
    storeDir = path.join(
      root,
      "node_modules/.pnpm/esm-package@file+esm-package/node_modules/esm-package",
    );
    writeFile(
      path.join(storeDir, "package.json"),
      JSON.stringify({ name: "esm-package", main: "index.js" }),
    );
    writeFile(path.join(storeDir, "index.js"), `module.exports = { value: "esm-package" };\n`);
    fs.symlinkSync(storeDir, path.join(root, "node_modules/esm-package1"), "junction");

    writeFile(
      path.join(root, "vendor/linked-ext/package.json"),
      JSON.stringify({ name: "linked-ext", main: "index.js" }),
    );
    writeFile(path.join(root, "vendor/linked-ext/index.js"), `module.exports = {};\n`);
    fs.symlinkSync(
      path.join(root, "vendor/linked-ext"),
      path.join(root, "node_modules/linked-ext"),
      "junction",
    );
  });

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it("does not take an aliased dependency for a linked workspace package", () => {
    expect(isLinkedWorkspacePackage(root, "esm-package1")).toBe(false);
    expect(isLinkedWorkspacePackage(root, "linked-ext")).toBe(true);
    expect(isLinkedWorkspacePackage(root, "missing-ext")).toBe(false);
  });

  function nitroTransform(code: string, id: string): string | undefined {
    const setup = createNitroRequiredExternalsPlugin({
      isEnabled: () => true,
      getTracedExternals: () => ({
        packages: new Set(["esm-package1", "linked-ext"]),
        bundles: () => false,
      }),
      isNitroServiceOutput: () => false,
    });
    const applyToEnvironment = setup.applyToEnvironment as (environment: {
      name: string;
    }) => Plugin | false;
    const plugin = applyToEnvironment({ name: "nitro" });
    if (!plugin) throw new Error("The plugin did not apply to the nitro environment");
    const transform = plugin.transform as {
      handler: (code: string, id: string) => { code: string } | undefined;
    };
    return transform.handler(code, id)?.code;
  }

  it("marks a createRequire() of an aliased dependency for Nitro to trace", () => {
    const file = path.join(root, "lib/load.mjs");
    const code = `import { createRequire } from "node:module";
const load = createRequire(import.meta.url);
export const value = load("esm-package1").value;
`;
    writeFile(file, code);
    const output = nitroTransform(code, file);
    expect(output).toContain(encodeURIComponent(JSON.stringify(["esm-package1"])));
  });

  it("still leaves a linked workspace package unmarked", () => {
    const file = path.join(root, "lib/linked.mjs");
    const code = `import { createRequire } from "node:module";
const load = createRequire(import.meta.url);
export const value = load("linked-ext");
`;
    writeFile(file, code);
    expect(nitroTransform(code, file)).toBeUndefined();
  });
});
