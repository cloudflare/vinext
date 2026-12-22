import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  addModuleExportsObjectKeys,
  commonJsEsmFacadeOptimizeDepsPlugin,
  stripEsmCommonJsExportFacade,
} from "../packages/vinext/src/plugins/commonjs-esm-facade.js";
import {
  originalPositionFor,
  type SourceMapPayload,
} from "../packages/vinext/src/server/dev-stack-sourcemap.js";

type CommonJsTransform = (code: string, id: string) => Promise<{ code: string } | null | undefined>;

const require = createRequire(path.join(import.meta.dirname, "../packages/vinext/package.json"));
const FIXTURES_DIR = path.join(import.meta.dirname, "fixtures");

/** The real vite-plugin-commonjs transform, with its filter accepting every id. */
function createCommonJsTransform(extensions = [".js"]): CommonJsTransform {
  const commonjs = require("vite-plugin-commonjs").default;
  const plugin = commonjs({ filter: () => true });
  plugin.configResolved({
    root: FIXTURES_DIR,
    resolve: { alias: [], extensions },
    optimizeDeps: {},
    logger: console,
    createResolver: () => async () => undefined,
  });
  return (code, id) => plugin.transform(code, id);
}

const transformCommonJs = createCommonJsTransform();
// Vite's default `resolve.extensions` include `.mjs` and `.mts`.
const transformEsmExtensions = createCommonJsTransform([".mjs", ".mts"]);
const id = path.join(FIXTURES_DIR, "module.js");

async function transformAndStrip(source: string) {
  const output = (await transformCommonJs(source, id))?.code;
  if (output === undefined) throw new Error("vite-plugin-commonjs left the module unchanged");
  return { output, stripped: stripEsmCommonJsExportFacade(output) };
}

describe("stripEsmCommonJsExportFacade", () => {
  it("drops the facade the plugin derives from inlined CommonJS wrappers", async () => {
    const source = [
      `var require_re = __commonJS({ "re.js"(exports, module) { exports.t = {}; module.exports.src = []; } });`,
      `const re = require_re();`,
      `const t = re.t;`,
      `const src = re.src;`,
      `export { src, t };`,
    ].join("\n");
    const { output, stripped } = await transformAndStrip(source);

    expect(output).toContain("__CJS__export_t__ as t");
    expect(stripped).toBeDefined();
    expect(stripped).not.toContain("__CJS__export_");
    expect(stripped).not.toContain("export-statement");
    expect(stripped).toContain("export { src, t };");
  });

  it("keeps require() conversion and the local exports polyfill in ESM", async () => {
    const source = [
      `const dep = require("./dep.js");`,
      `exports.named = "cjs";`,
      `const named = dep.value;`,
      `export { named };`,
    ].join("\n");
    const { stripped } = await transformAndStrip(source);

    expect(stripped).toContain(`import * as __CJS__import__0__ from "./dep.js"`);
    expect(stripped).toContain("var module = { exports: {} }; var exports = module.exports;");
    expect(stripped).not.toContain("__CJS__export_named__");
    expect(stripped?.match(/\bexport\s*\{/g)).toEqual(["export {"]);
  });

  it("keeps the facade of a CommonJS module", async () => {
    const { output, stripped } = await transformAndStrip(`exports.named = "cjs";`);

    expect(output).toContain("__CJS__export_named__ as named");
    expect(stripped).toBeUndefined();
  });

  it("keeps the facade when `export` appears only in strings and comments", async () => {
    const { stripped } = await transformAndStrip(
      `// export default nothing\nmodule.exports = "export { named }";`,
    );

    expect(stripped).toBeUndefined();
  });

  it("leaves output without a facade alone", () => {
    expect(stripEsmCommonJsExportFacade(`export const a = 1;`)).toBeUndefined();
  });

  it("keeps code appended after the facade", () => {
    const output = [
      `export const a = 1;`,
      `/* [vite-plugin-commonjs] export-statement-S */`,
      `export { x as default }`,
      `/* [vite-plugin-commonjs] export-statement-E */`,
      `function __matchRequireRuntime0__(path) {}`,
    ].join("\n");

    expect(stripEsmCommonJsExportFacade(output)).toBe(
      `export const a = 1;\n\nfunction __matchRequireRuntime0__(path) {}`,
    );
  });
});

describe("commonJsEsmFacadeOptimizeDepsPlugin", () => {
  type TransformHandler = (
    code: string,
    id: string,
  ) => { code: string; map: SourceMapPayload } | null;
  const transform = commonJsEsmFacadeOptimizeDepsPlugin.transform as { handler: TransformHandler };

  it("maps code appended after the removed facade to its loaded position", () => {
    const loaded = [
      `export const a = 1;`,
      `/* [vite-plugin-commonjs] export-statement-S */`,
      `export { x as default }`,
      `/* [vite-plugin-commonjs] export-statement-E */`,
      `function __matchRequireRuntime0__(path) {}`,
    ].join("\n");
    const result = transform.handler.call(undefined, loaded, "/project/module.js");

    expect(result?.code).toBe(`export const a = 1;\n\nfunction __matchRequireRuntime0__(path) {}`);
    expect(originalPositionFor(result!.map, 3, 1)).toEqual({
      source: "/project/module.js",
      line: 5,
      column: 1,
    });
  });

  it("leaves CommonJS output alone", () => {
    const loaded = [
      `exports.a = 1;`,
      `/* [vite-plugin-commonjs] export-statement-S */`,
      `export { x as default }`,
      `/* [vite-plugin-commonjs] export-statement-E */`,
    ].join("\n");

    expect(transform.handler.call(undefined, loaded, "/project/module.js")).toBeNull();
  });
});

describe("addModuleExportsObjectKeys", () => {
  async function transformAndAdd(source: string) {
    const transformed = await transformCommonJs(source, id);
    if (!transformed) throw new Error("vite-plugin-commonjs left the module unchanged");
    return {
      output: transformed.code,
      added: addModuleExportsObjectKeys(source, transformed.code, id),
    };
  }

  /** The module's exports, with `output` evaluated as the ES module it is. */
  async function exportedValues(output: string): Promise<Record<string, unknown>> {
    return import(`data:text/javascript;base64,${Buffer.from(output).toString("base64")}`);
  }

  it("exports each key of an object literal assigned to module.exports", async () => {
    const source = [
      `const shorthand = "shorthand";`,
      `module.exports = {`,
      `  foo: "foo",`,
      `  shorthand,`,
      `  "quoted": 1,`,
      `  ["computed"]: 2,`,
      `  method() { return "method"; },`,
      `};`,
    ].join("\n");
    const { output, added } = await transformAndAdd(source);

    expect(output).not.toContain(" as foo");
    expect(added).toBeDefined();
    const values = await exportedValues(added!);
    expect(values.foo).toBe("foo");
    expect(values.shorthand).toBe("shorthand");
    expect(values.quoted).toBe(1);
    expect(values.computed).toBe(2);
    expect((values.method as () => string)()).toBe("method");
    expect(values.default).toEqual(expect.objectContaining({ foo: "foo" }));
  });

  it("reads keys of an object literal assigned in a declaration", async () => {
    const { added } = await transformAndAdd(`const api = module.exports = { foo: 1 };`);

    expect(added).toBeDefined();
    expect((await exportedValues(added!)).foo).toBe(1);
  });

  it("reads keys when module.exports is spelled with comments", async () => {
    const { added } = await transformAndAdd(`module /* c */ . exports = { foo: 1 };`);

    expect(added).toBeDefined();
    expect((await exportedValues(added!)).foo).toBe(1);
  });

  it("leaves accessors alone, so the module runs no getter while it initializes", async () => {
    const source = [
      `module.exports = {`,
      `  foo: 1,`,
      `  get unused() { throw new Error("unused"); },`,
      `  set written(value) {},`,
      `};`,
    ].join("\n");
    const { added } = await transformAndAdd(source);

    expect(added).toBeDefined();
    expect(added).not.toMatch(/ as (?:unused|written)\b/);
    // Evaluating the module doesn't call the getter.
    expect((await exportedValues(added!)).foo).toBe(1);
  });

  it("leaves a key alone when an accessor in the same literal defines it", async () => {
    const source = `module.exports = { foo: 1, get foo() { throw new Error("getter ran"); } };`;
    const { added } = await transformAndAdd(source);

    expect(added).toBeUndefined();
  });

  it("leaves a key alone when an accessor in a later literal defines it", async () => {
    const source = [
      `module.exports = { foo: 1 };`,
      `module.exports = { bar: 2, get foo() { throw new Error("getter ran"); } };`,
    ].join("\n");
    const { added } = await transformAndAdd(source);

    expect(added).toBeDefined();
    expect(added).not.toMatch(/ as foo\b/);
    // Evaluating the module doesn't call the getter.
    expect((await exportedValues(added!)).bar).toBe(2);
  });

  it.each([
    [`Object.defineProperty(module.exports, "foo", { get() { throw new Error("getter ran"); } });`],
    [
      `Reflect.defineProperty(module.exports, "foo", { get() { throw new Error("getter ran"); } });`,
    ],
    [
      `Object.defineProperties(module.exports, { foo: { get() { throw new Error("getter ran"); } } });`,
    ],
    [
      `(() => { Object.defineProperty(exports, "foo", { get() { throw new Error("getter ran"); } }); })();`,
    ],
    [
      `Object["defineProperty"](module.exports, "foo", { get() { throw new Error("getter ran"); } });`,
    ],
    [
      `Reflect[\`defineProperty\`](module["exports"], "foo", { get() { throw new Error("getter ran"); } });`,
    ],
    [
      `Object['defineProperties'](module['exports'], { foo: { get() { throw new Error("getter ran"); } } });`,
    ],
  ])("leaves a key alone when the module redefines it: %s", async (redefinition) => {
    const source = [`exports = module.exports = { foo: 1, bar: 2 };`, redefinition].join("\n");
    const { added } = await transformAndAdd(source);

    expect(added).toBeDefined();
    expect(added).not.toMatch(/ as foo\b/);
    // Evaluating the module doesn't call the getter.
    expect((await exportedValues(added!)).bar).toBe(2);
  });

  it("leaves every key alone when the module redefines a key it doesn't name statically", async () => {
    const source = [
      `module.exports = { foo: 1, bar: 2 };`,
      `const key = "foo";`,
      `Object.defineProperty(module.exports, key, { get() { throw new Error("getter ran"); } });`,
    ].join("\n");
    const { added } = await transformAndAdd(source);

    expect(added).toBeUndefined();
  });

  it.each([
    [
      "a __proto__ setter",
      [
        `module.exports = {`,
        `  foo: 1,`,
        `  __proto__: { get __proto__() { throw new Error("getter ran"); } },`,
        `};`,
      ],
    ],
    [
      "a key a later literal may inherit",
      [
        `module.exports = { foo: 1 };`,
        `module.exports = {`,
        `  bar: 2,`,
        `  __proto__: { get foo() { throw new Error("inherited getter ran"); } },`,
        `};`,
      ],
    ],
    [
      "a deleted key the prototype defines",
      [
        `module.exports = { foo: 1, __proto__: { get foo() { throw new Error("eager"); } } };`,
        `delete module.exports.foo;`,
      ],
    ],
  ])("leaves every key alone when a literal sets its prototype: %s", async (_name, lines) => {
    const { added } = await transformAndAdd(lines.join("\n"));

    expect(added).toBeUndefined();
  });

  it.each([[`get [key]() { throw new Error("getter ran"); }`], [`set [key](value) {}`]])(
    "leaves every key alone when an accessor's name isn't static: %s",
    async (accessor) => {
      const source = [`const key = "foo";`, `module.exports = { foo: 1, ${accessor} };`].join("\n");
      const { added } = await transformAndAdd(source);

      expect(added).toBeUndefined();
    },
  );

  it.each([
    [
      `module.exports = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("trap ran"); } });`,
    ],
    [
      `module.exports = Object.create(null, { foo: { enumerable: true, get() { throw new Error("getter ran"); } } });`,
    ],
    [`(() => { module.exports = new Proxy({}, {}); })();`],
    [`module["exports"] ||= new Proxy({}, {});`],
    [`[module.exports] = [new Proxy({}, {})];`],
    [`Object.assign(module, { exports: new Proxy({}, {}) });`],
    [`const m = module; m.exports = new Proxy({}, {});`],
    [`eval("module.exports = new Proxy({}, {})");`],
    [
      `Object.defineProperty(module?.exports, "foo", { get() { throw new Error("getter ran"); } });`,
    ],
  ])(
    "leaves every key alone when module.exports may end up something else: %s",
    async (replacement) => {
      const source = [`module.exports = { foo: 1, bar: 2 };`, replacement].join("\n");
      const { added } = await transformAndAdd(source);

      expect(added).toBeUndefined();
    },
  );

  it.each([[`import "./dep.js";`], [`const url = import.meta.url;`], [`await Promise.resolve();`]])(
    "leaves every key alone in a module with ESM syntax: %s",
    async (esm) => {
      const source = [esm, `module.exports = { foo: 1 };`].join("\n");
      const { added } = await transformAndAdd(source);

      expect(added).toBeUndefined();
    },
  );

  it.each([["module.mjs"], ["module.mts"], ["module.mjs?v=1"]])(
    "leaves every key alone in a file with an ESM extension: %s",
    async (name) => {
      const source = `module.exports = { foo: 1 };`;
      const esmId = path.join(FIXTURES_DIR, name);
      const output = (await transformEsmExtensions(source, esmId))?.code;

      expect(output).toBeDefined();
      expect(addModuleExportsObjectKeys(source, output!, esmId)).toBeUndefined();
    },
  );

  it("still exports the keys of a .js file whose query ends in .mjs", async () => {
    const source = `module.exports = { foo: 1 };`;
    const queryId = `${id}?source=dep.mjs`;
    const output = (await transformCommonJs(source, queryId))?.code;

    expect(output).toBeDefined();
    const added = addModuleExportsObjectKeys(source, output!, queryId);
    expect(added).toBeDefined();
    expect(await exportedValues(added!)).toMatchObject({ foo: 1 });
  });

  it("still exports the keys when module.exports is only read, extended or checked", async () => {
    const source = [
      `module.exports = { foo: 1 };`,
      `module.exports.bar = 2;`,
      `const api = module.exports;`,
      `globalThis.hasModule = typeof module === "object" && api === module["exports"];`,
    ].join("\n");
    const { added } = await transformAndAdd(source);

    expect(added).toMatch(/ as foo\b/);
    expect((await exportedValues(added!)).foo).toBe(1);
  });

  it("reads the keys even when the module binds Object itself", async () => {
    const source = [`module.exports = { foo: 1 };`, `const Object = null;`].join("\n");
    const { added } = await transformAndAdd(source);

    expect(added).toMatch(/ as foo\b/);
    expect((await exportedValues(added!)).foo).toBe(1);
  });

  it("doesn't export then, which would make the namespace thenable", async () => {
    // A `then` that isn't a function: the test runner's own interop would
    // resolve the import through a callable one on the default export.
    const { added } = await transformAndAdd(`module.exports = { foo: 1, then: 2 };`);

    expect(added).toBeDefined();
    expect(added).not.toMatch(/ as then\b/);
    expect((await exportedValues(added!)).foo).toBe(1);
  });

  it("reads keys through an assignment chain and keeps the plugin's own exports once", async () => {
    const source = [
      `exports = module.exports = { foo: 1, member: 2 };`,
      `module.exports.member = 3;`,
    ].join("\n");
    const { added } = await transformAndAdd(source);

    expect(added).toBeDefined();
    expect(added!.match(/ as member\b/g)).toHaveLength(1);
    expect(await exportedValues(added!)).toEqual(expect.objectContaining({ foo: 1, member: 3 }));
  });

  it("leaves keys that aren't identifier names, spreads and default to the default export", async () => {
    const source = `module.exports = { "not-an-identifier": 1, ...other, default: 2 };\nvar other = {};`;
    const { added } = await transformAndAdd(source);

    expect(added).toBeUndefined();
  });

  it("leaves module.exports assigned anything but an object literal alone", async () => {
    const { added } = await transformAndAdd(`module.exports = makeExports();`);

    expect(added).toBeUndefined();
  });

  it("doesn't let a source identifier shadow the generated bindings", async () => {
    const source = `const __vinext_cjs_export_foo__ = "local";\nmodule.exports = { foo: "exported" };`;
    const { added } = await transformAndAdd(source);

    expect((await exportedValues(added!)).foo).toBe("exported");
  });

  it("doesn't let an escaped identifier spelling shadow the generated bindings", async () => {
    const source = `const \\u005f_vinext_cjs_export_foo__ = "local";\nmodule.exports = { foo: "exported" };`;
    const { added } = await transformAndAdd(source);

    expect((await exportedValues(added!)).foo).toBe("exported");
  });
});
