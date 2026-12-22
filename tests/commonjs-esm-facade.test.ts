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
    expect((values.method as () => string)()).toBe("method");
    expect(values.default).toEqual(expect.objectContaining({ foo: "foo" }));
  });

  it("keeps the plugin's own exports once", async () => {
    const source = [`module.exports = { foo: 1, member: 2 };`, `module.exports.member = 3;`].join(
      "\n",
    );
    const { added } = await transformAndAdd(source);

    expect(added).toBeDefined();
    expect(added!.match(/ as member\b/g)).toHaveLength(1);
    expect(await exportedValues(added!)).toEqual(expect.objectContaining({ foo: 1, member: 3 }));
  });

  it("leaves accessors, computed keys, spreads, default and non-identifier keys alone", async () => {
    const source = [
      `const key = "computed";`,
      `var other = {};`,
      `module.exports = {`,
      `  "not-an-identifier": 1,`,
      `  [key]: 2,`,
      `  ...other,`,
      `  default: 3,`,
      `  get getter() { return 4; },`,
      `};`,
    ].join("\n");
    const { added } = await transformAndAdd(source);

    expect(added).toBeUndefined();
  });

  it("leaves module.exports assigned anything but an object literal alone", async () => {
    const { added } = await transformAndAdd(`module.exports = makeExports();`);

    expect(added).toBeUndefined();
  });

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
});
