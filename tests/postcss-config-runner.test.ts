import { describe, expect, it } from "vite-plus/test";
import { parseProgram } from "../packages/vinext/src/plugins/ast-utils.js";
import {
  freeThisSpans,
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
    cjsModule: "__vinextCjsModule",
    initialExports: "__vinextInitialExports",
    createRequire: "__vinextCreateRequire",
  };
  const pick = (source: string) => pickCjsHelperNames(parseProgram(source, { lang: "ts" }));
  const suffixed = (n: number) =>
    Object.fromEntries(Object.entries(base).map(([key, name]) => [key, `${name}_${n}`]));

  it("keeps the base names when the source uses none of them", () => {
    expect(pick(`module.exports = { plugins: [] };`)).toEqual(base);
  });

  it("moves every name past one the source binds or references", () => {
    expect(pick(`const __vinextInitialExports = 1;`)).toEqual(suffixed(1));
    expect(pick(`__vinextCreateRequire();`)).toEqual(suffixed(1));
    expect(pick(`function f(__vinextCjsModule) {}`)).toEqual(suffixed(1));
    expect(pick(`const __vinextCjsModule = 1, __vinextCjsModule_1 = 2;`)).toEqual(suffixed(2));
  });

  it("decodes escaped identifiers", () => {
    expect(pick(`const \\u005f_vinextCreateRequire = 1;`).createRequire).toBe(
      "__vinextCreateRequire_1",
    );
  });
});

describe("freeThisSpans", () => {
  const spans = (source: string, specifiedCommonJs = false) =>
    freeThisSpans(parseProgram(source, { lang: "ts" }), specifiedCommonJs).map(({ start, end }) =>
      source.slice(start, end),
    );
  const count = (source: string, specifiedCommonJs = false) =>
    freeThisSpans(parseProgram(source, { lang: "ts" }), specifiedCommonJs).length;

  it("finds a CommonJS program's top-level this, arrow functions included", () => {
    expect(spans(`this.a = 1; const f = () => this;`)).toEqual(["this", "this"]);
  });

  it("skips this that a function, class field, static block or namespace rebinds", () => {
    expect(
      count(
        `function f() { this; } const g = function () { this; };
         class C { x = this; static { this; } m() { this; } [this.k] = 1; }
         namespace N { this; }`,
      ),
    ).toBe(1);
  });

  it("finds none in a program Turbopack treats as an ES module", () => {
    expect(count(`export const a = 1; this;`)).toBe(0);
    expect(count(`export default {}; this;`, true)).toBe(0);
    expect(count(`import x from "x"; this;`)).toBe(0);
    expect(count(`await 0; this;`)).toBe(0);
  });

  it("counts a .cts file's imports and top-level await as CommonJS", () => {
    expect(count(`import x from "x"; this;`, true)).toBe(1);
    expect(count(`await 0; this;`, true)).toBe(1);
  });

  it("ignores type-only imports and exports, and export assignments", () => {
    expect(count(`import type { A } from "a"; import { type B } from "b"; this;`)).toBe(1);
    expect(count(`export type T = 1; export interface I {} export declare const d: 1; this;`)).toBe(
      1,
    );
    expect(count(`export = this;`)).toBe(1);
  });

  it("doesn't count await inside a function as top-level", () => {
    expect(count(`const f = async () => { await 0; }; this;`)).toBe(1);
  });
});
