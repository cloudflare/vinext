/**
 * webpack's Node parser follows `createRequire(import.meta.url)` and treats the
 * returned function's static calls as the module's own `require()`
 * (CommonJsImportsParserPlugin; `javascript.createRequire` defaults to `isNode`
 * in applyJavascriptParserOptionsDefaults), so `next build` resolves and
 * bundles them. These tests pin vinext's equivalent for Node server builds.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Plugin } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  createCreateRequireCallsPlugin,
  createRequireModuleSource,
  findCreateRequireCalls,
  isBundleableRequireTarget,
  isFileOfExternalPackage,
  packageShipsNativeBinary,
  staysExternal,
} from "../packages/vinext/src/plugins/create-require-calls.js";

const ID = "/app/node_modules/esm-lib/index.js";

function specifiers(code: string, id = ID): string[] | null {
  return findCreateRequireCalls(code, id)?.calls.map((call) => call.specifier) ?? null;
}

describe("findCreateRequireCalls", () => {
  it("finds static calls on a createRequire(import.meta.url) binding and inline", () => {
    expect(
      specifiers(`import { createRequire } from "node:module";
const load = createRequire(import.meta.url);
export const a = load("nested-ext");
export const b = createRequire(import.meta.url)("other-ext");
`),
    ).toEqual(["nested-ext", "other-ext"]);
  });

  it("follows an aliased createRequire import and a binding named require", () => {
    expect(
      specifiers(`import { createRequire as makeRequire } from "module";
const require = makeRequire(import.meta.url);
let nested = "missing";
try {
  nested = require("nested-ext").value;
} catch {}
export { nested };
`),
    ).toEqual(["nested-ext"]);
  });

  it("follows module.createRequire from a default or namespace import", () => {
    expect(
      specifiers(`import module from "node:module";
const load = module.createRequire(import.meta.url);
export default load("a");
`),
    ).toEqual(["a"]);
    expect(
      specifiers(`import * as mod from "node:module";
export default mod.createRequire(import.meta.url)("b");
`),
    ).toEqual(["b"]);
  });

  it("leaves dynamic specifiers, resolve calls and other arguments alone", () => {
    expect(
      specifiers(`import { createRequire } from "node:module";
const load = createRequire(import.meta.url);
const other = createRequire("/somewhere/else.js");
export const dynamic = (name) => load(name);
export const templated = (name) => load(\`pkg-\${name}\`);
export const resolved = load.resolve("resolved-ext");
export const elsewhere = other("elsewhere-ext");
`),
    ).toEqual([]);
  });

  it("skips a binding another declaration shadows", () => {
    expect(
      specifiers(`import { createRequire } from "node:module";
const load = createRequire(import.meta.url);
function viaParam(createRequire) {
  return createRequire()("shadowed-ext");
}
function viaLocal(load) {
  return load("shadowed-load-ext");
}
export default [viaParam, viaLocal];
`),
    ).toEqual([]);
  });

  it("ignores modules that don't import createRequire", () => {
    expect(
      specifiers(`const { createRequire } = require("node:module");
module.exports = createRequire(__filename)("x");
`),
    ).toBeNull();
  });

  it("ignores a module that imports createRequire but never reads import.meta", () => {
    expect(
      specifiers(`import { createRequire } from "node:module";
export const load = createRequire(process.cwd() + "/")("x");
`),
    ).toBeNull();
  });

  it("finds a call through a binding declared later in the source", () => {
    expect(
      specifiers(`import { createRequire } from "node:module";
export function early() {
  return load("late-ext");
}
export const inline = createRequire(import.meta.url)("inline-ext");
const load = createRequire(import.meta.url);
`),
    ).toEqual(["late-ext", "inline-ext"]);
  });

  it("inserts after the directive prologue", () => {
    const code = `"use server";
import { createRequire } from "node:module";
export const a = createRequire(import.meta.url)("x");
`;
    expect(findCreateRequireCalls(code, "/app/actions.js")?.insertAt).toBe(code.indexOf(";") + 1);
  });
});

type Resolved = { id: string; external: boolean | "absolute" } | null;

function transformWith(
  plugin: Plugin,
  code: string,
  resolutions: Record<string, Resolved>,
  external: true | string[] = [],
  environmentName = "ssr",
) {
  const resolveCalls: Array<{ source: string; importer: string; kind?: string }> = [];
  const context = {
    environment: { name: environmentName, config: { resolve: { external } } },
    async resolve(source: string, importer: string, options?: { kind?: string }) {
      resolveCalls.push({ source, importer, kind: options?.kind });
      return resolutions[source] ?? null;
    },
  };
  const transform = plugin.transform as {
    handler: (this: typeof context, code: string, id: string) => Promise<{ code: string } | null>;
  };
  return {
    result: transform.handler.call(context, code, ID),
    resolveCalls,
  };
}

function loadVirtual(plugin: Plugin, id: string): string | null {
  const load = plugin.load as { handler: (id: string) => string | null };
  return load.handler(id);
}

describe("createCreateRequireCallsPlugin", () => {
  const code = `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
export const nested = require("nested-ext");
export const external = require("root-ext");
export const missing = (() => { try { return require("missing-ext"); } catch { return null; } })();
export const dynamic = (name) => require(name);
`;

  it("bundles a call that resolves to a module, from the importing file", async () => {
    const plugin = createCreateRequireCallsPlugin({
      isNodeServerEnvironment: () => true,
      getRoot: () => "/app",
    });
    const { result, resolveCalls } = transformWith(plugin, code, {
      "nested-ext": {
        id: "/app/node_modules/esm-lib/node_modules/nested-ext/index.js",
        external: false,
      },
      "root-ext": { id: "root-ext", external: true },
    });
    const output = (await result)!.code;

    expect(resolveCalls).toEqual([
      { source: "nested-ext", importer: ID, kind: "require-call" },
      { source: "root-ext", importer: ID, kind: "require-call" },
      { source: "missing-ext", importer: ID, kind: "require-call" },
    ]);
    expect(output).toContain(
      'import __vinext_create_require_0 from "virtual:vinext-create-require/ssr/0";',
    );
    expect(output).toContain("export const nested = __vinext_create_require_0();");
    // Externals and unresolved specifiers keep their runtime require.
    expect(output).toContain('export const external = require("root-ext");');
    expect(output).toContain('return require("missing-ext");');
    expect(output).toContain("export const dynamic = (name) => require(name);");

    // The virtual module requires the file the original call resolved to.
    expect(loadVirtual(plugin, "\0virtual:vinext-create-require/ssr/0")).toBe(
      createRequireModuleSource("/app/node_modules/esm-lib/node_modules/nested-ext/index.js"),
    );
    expect(createRequireModuleSource("/x/index.js")).toContain('return require("/x/index.js");');
  });

  it("changes nothing when every call stays external", async () => {
    const plugin = createCreateRequireCallsPlugin({
      isNodeServerEnvironment: () => true,
      getRoot: () => "/app",
    });
    const { result } = transformWith(plugin, code, {
      "nested-ext": { id: "nested-ext", external: "absolute" },
      "root-ext": { id: "root-ext", external: true },
    });
    expect(await result).toBeNull();
  });

  it("applies only to the environments its predicate accepts", () => {
    const plugin = createCreateRequireCallsPlugin({
      isNodeServerEnvironment: (environment) => environment.name === "ssr",
      getRoot: () => "/app",
    });
    const apply = plugin.applyToEnvironment as (environment: { name: string }) => boolean;
    expect(apply({ name: "ssr" })).toBe(true);
    expect(apply({ name: "client" })).toBe(false);
    expect(plugin.apply).toBe("build");
  });
});

// Next never bundles a native addon or a server external: `next build`
// externalizes the packages that ship binaries (sharp is in its default
// server-external-packages list) and every `serverExternalPackages` entry the
// project root resolves to the same copy (build/handle-externals.ts).
describe("calls that stay runtime requires", () => {
  let root = "";
  let nestedFile = "";
  let rootFile = "";
  let addonFile = "";

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-create-require-")));
    const write = (relative: string, content: string) => {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      return file;
    };
    write("package.json", "{}");
    write("node_modules/root-ext/package.json", JSON.stringify({ name: "root-ext" }));
    rootFile = write("node_modules/root-ext/index.js", "module.exports = 1;\n");
    write(
      "node_modules/esm-lib/node_modules/nested-ext/package.json",
      JSON.stringify({ name: "nested-ext" }),
    );
    nestedFile = write(
      "node_modules/esm-lib/node_modules/nested-ext/index.js",
      "module.exports = 2;\n",
    );
    addonFile = write("node_modules/addon/build/addon.node", "");
  });

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it("only bundles script and JSON targets, never a native addon or WASM", () => {
    expect(isBundleableRequireTarget("/app/node_modules/x/index.cjs")).toBe(true);
    expect(isBundleableRequireTarget("/app/node_modules/x/data.json")).toBe(true);
    expect(isBundleableRequireTarget("/app/node_modules/x/addon.node")).toBe(false);
    expect(isBundleableRequireTarget("/app/node_modules/x/module.wasm")).toBe(false);
  });

  it("keeps a listed external the root resolves to the same copy", () => {
    expect(
      staysExternal({ specifier: "root-ext", resolvedId: rootFile, external: ["root-ext"], root }),
    ).toBe(true);
    expect(
      staysExternal({ specifier: "root-ext", resolvedId: rootFile, external: true, root }),
    ).toBe(true);
    // Not listed: bundled like any dependency.
    expect(staysExternal({ specifier: "root-ext", resolvedId: rootFile, external: [], root })).toBe(
      false,
    );
    // Listed, but only the importing package resolves this copy: bundled.
    expect(
      staysExternal({
        specifier: "nested-ext",
        resolvedId: nestedFile,
        external: ["nested-ext"],
        root,
      }),
    ).toBe(false);
  });

  it("leaves a .node target and a listed external as runtime requires", async () => {
    const plugin = createCreateRequireCallsPlugin({
      isNodeServerEnvironment: () => true,
      getRoot: () => root,
    });
    const source = `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
export const addon = require("./build/addon.node");
export const sharp = require("root-ext");
export const nested = require("nested-ext");
`;
    const { result } = transformWith(
      plugin,
      source,
      {
        "./build/addon.node": { id: addonFile, external: false },
        "root-ext": { id: rootFile, external: false },
        "nested-ext": { id: nestedFile, external: false },
      },
      ["root-ext", "nested-ext"],
    );
    const output = (await result)!.code;
    expect(output).toContain('export const addon = require("./build/addon.node");');
    expect(output).toContain('export const sharp = require("root-ext");');
    expect(output).toContain("export const nested = __vinext_create_require_0();");
  });
});

// The app-basic build regression: sharp's own dist/sharp.mjs calls
// `createRequire(import.meta.url)("@img/sharp-linux-x64/sharp.node")`, whose
// exports map lands on an index.cjs that requires the platform `.node` file.
describe("external packages and native binaries", () => {
  let root = "";
  let sharpFile = "";
  let platformDir = "";
  let plainDir = "";

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-create-require-native-")));
    const write = (relative: string, content: string) => {
      const file = path.join(root, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      return file;
    };
    write("node_modules/sharp/package.json", JSON.stringify({ name: "sharp" }));
    sharpFile = write("node_modules/sharp/dist/sharp.mjs", "export {};\n");
    platformDir = path.join(root, "node_modules/@img/sharp-linux-x64");
    write(
      "node_modules/@img/sharp-linux-x64/package.json",
      JSON.stringify({ name: "@img/sharp-linux-x64" }),
    );
    write(
      "node_modules/@img/sharp-linux-x64/index.cjs",
      'module.exports = require("./lib/sharp-linux-x64.node");\n',
    );
    write("node_modules/@img/sharp-linux-x64/lib/sharp-linux-x64.node", "");
    plainDir = path.join(root, "node_modules/plain");
    write("node_modules/plain/package.json", JSON.stringify({ name: "plain" }));
    write("node_modules/plain/index.js", "module.exports = 1;\n");
    write("node_modules/plain/node_modules/dep/addon.node", "");
  });

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it("recognizes a file of a package the environment lists as external", () => {
    expect(isFileOfExternalPackage(sharpFile, ["sharp"])).toBe(true);
    expect(isFileOfExternalPackage(sharpFile, true)).toBe(true);
    expect(isFileOfExternalPackage(sharpFile, ["other"])).toBe(false);
    expect(isFileOfExternalPackage(path.join(root, "app/page.js"), ["sharp"])).toBe(false);
  });

  it("finds a native binary a package ships, not one of its dependencies", () => {
    expect(packageShipsNativeBinary(platformDir)).toBe(true);
    expect(packageShipsNativeBinary(plainDir)).toBe(false);
  });

  it("leaves every call in an external package's file alone", async () => {
    const plugin = createCreateRequireCallsPlugin({
      isNodeServerEnvironment: () => true,
      getRoot: () => root,
    });
    const context = {
      environment: { name: "rsc", config: { resolve: { external: ["sharp"] } } },
      async resolve() {
        return { id: path.join(platformDir, "index.cjs"), external: false };
      },
    };
    // The fake context carries only what the hook reads, not the whole
    // TransformPluginContext, so the hook type is reached through `unknown`.
    const transform = plugin.transform as unknown as {
      handler: (this: typeof context, code: string, id: string) => Promise<unknown>;
    };
    const source = `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
export const binding = require("@img/sharp-linux-x64/sharp.node");
`;
    expect(await transform.handler.call(context, source, sharpFile)).toBeNull();
  });

  it("leaves a call that reaches a native package alone", async () => {
    const plugin = createCreateRequireCallsPlugin({
      isNodeServerEnvironment: () => true,
      getRoot: () => root,
    });
    const context = {
      environment: { name: "rsc", config: { resolve: { external: [] as string[] } } },
      async resolve() {
        return { id: path.join(platformDir, "index.cjs"), external: false };
      },
    };
    // The fake context carries only what the hook reads, not the whole
    // TransformPluginContext, so the hook type is reached through `unknown`.
    const transform = plugin.transform as unknown as {
      handler: (this: typeof context, code: string, id: string) => Promise<unknown>;
    };
    const source = `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
export const binding = require("@img/sharp-linux-x64");
`;
    expect(
      await transform.handler.call(context, source, path.join(root, "lib/load.mjs")),
    ).toBeNull();
  });
});
