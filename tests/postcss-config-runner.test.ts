import { describe, expect, it } from "vite-plus/test";
import {
  pickCjsHelperNames,
  readCjsGlobals,
} from "../packages/vinext/src/plugins/postcss-config-runner.js";

describe("readCjsGlobals", () => {
  const reads = (source: string) => [...(readCjsGlobals(source, "ts") ?? [])].sort();

  it("finds free reads of each CommonJS global", () => {
    expect(reads(`module.exports = { foo: 1 };`)).toEqual(["module"]);
    expect(reads(`exports.plugins ??= [];`)).toEqual(["exports"]);
    expect(reads(`const x = require(path.join(__dirname, __filename));`)).toEqual([
      "__dirname",
      "__filename",
      "require",
    ]);
  });

  it("finds exports mutated without an assignment", () => {
    expect(reads(`Object.assign(exports, { plugins: [] });`)).toEqual(["exports"]);
    expect(reads(`Object.defineProperty(module.exports, "plugins", { value: [] });`)).toEqual([
      "module",
    ]);
  });

  it("ignores names in comments and strings", () => {
    expect(reads(`// const exports = {};\nexports.foo = 1;`)).toEqual(["exports"]);
    expect(reads(`const doc = "module.exports = legacy"; export default {};`)).toEqual([]);
  });

  it("ignores property names, keys, import and export names and labels", () => {
    expect(
      reads(
        `other.exports.foo = 1; const o = { module: 1, require() {} };\n` +
          `import { exports as b } from "./x"; export { b as module };\n` +
          `exports: for (;;) { break exports; }`,
      ),
    ).toEqual([]);
  });

  it("ignores the source's own bindings, at its top level or nested", () => {
    expect(reads(`const exports = {}; exports.foo = 1; module.exports = exports;`)).toEqual([
      "module",
    ]);
    expect(reads(`import { exports } from "./x"; exports.foo = 1;`)).toEqual([]);
    expect(reads(`import * as module from "./x"; module.exports.foo = 1;`)).toEqual([]);
    expect(reads(`const { exports } = globalThis; exports.foo = 1;`)).toEqual([]);
    expect(reads(`function f(module) { return module.exports; } exports.f = f;`)).toEqual([
      "exports",
    ]);
  });

  it("counts a TypeScript export assignment as a read of module", () => {
    expect(reads(`export = { foo: 1 };`)).toEqual(["module"]);
    expect(reads(`import * as module from "./x"; export = module;`)).toEqual([]);
  });

  it("counts every global the source doesn't bind as read by a direct eval", () => {
    expect(reads(`eval("module.exports = {}");`)).toEqual([
      "__dirname",
      "__filename",
      "exports",
      "module",
      "require",
    ]);
    expect(reads(`const module = { exports: {} }; eval("module.exports = {}");`)).toEqual([
      "__dirname",
      "__filename",
      "exports",
      "require",
    ]);
    // An indirect eval runs in the global scope.
    expect(reads(`(0, eval)("module.exports = {}"); globalThis.eval("x");`)).toEqual([]);
  });

  it("returns null for source that doesn't parse", () => {
    expect(readCjsGlobals(`module.exports = {`, "ts")).toBeNull();
  });
});

describe("pickCjsHelperNames", () => {
  const base = {
    exportsKey: "__vinext_cjs_exports",
    initialKey: "__vinext_cjs_initial_exports",
    initialLocal: "__vinextInitialExports",
    createRequire: "__vinextCreateRequire",
  };

  it("keeps the base names when the source uses none of them", () => {
    expect(pickCjsHelperNames(`module.exports = { plugins: [] };`, "ts")).toEqual(base);
  });

  it("moves every name past one the source binds, references or exports", () => {
    const suffixed = (n: number) =>
      Object.fromEntries(Object.entries(base).map(([key, name]) => [key, `${name}_${n}`]));
    expect(pickCjsHelperNames(`const __vinextInitialExports = 1;`, "ts")).toEqual(suffixed(1));
    expect(pickCjsHelperNames(`__vinextCreateRequire();`, "ts")).toEqual(suffixed(1));
    expect(pickCjsHelperNames(`export const __vinext_cjs_exports = {};`, "js")).toEqual(
      suffixed(1),
    );
    expect(
      pickCjsHelperNames(`const x = 1; export { x as "__vinext_cjs_initial_exports" };`, "js"),
    ).toEqual(suffixed(1));
    expect(
      pickCjsHelperNames(`const __vinext_cjs_exports = 1, __vinext_cjs_exports_1 = 2;`, "ts"),
    ).toEqual(suffixed(2));
  });

  it("decodes escaped identifiers", () => {
    expect(pickCjsHelperNames(`const \\u005f_vinextCreateRequire = 1;`, "ts").createRequire).toBe(
      "__vinextCreateRequire_1",
    );
  });

  it("keeps the base names for source that doesn't parse", () => {
    expect(pickCjsHelperNames(`const __vinextInitialExports = {`, "ts")).toEqual(base);
  });
});
