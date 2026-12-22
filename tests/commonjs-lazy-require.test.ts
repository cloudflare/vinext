import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  functionScopedRequireCallees,
  hideFunctionScopedRequires,
  requirePlaceholder,
} from "../packages/vinext/src/plugins/commonjs-lazy-require.js";

// A require() inside a function runs only when the function is called, as in
// Next.js: test/e2e/app-dir/non-root-project-monorepo/apps/web/app/source-maps-rsc/page.tsx
// (see tests/app-lazy-require.test.ts for the build it keeps working).

const requireFromVinext = createRequire(
  path.join(import.meta.dirname, "../packages/vinext/package.json"),
);

/** The real vite-plugin-commonjs transform, with its filter accepting every id. */
function createCommonJsTransform(): (code: string, id: string) => Promise<{ code: string }> {
  const commonjs = requireFromVinext("vite-plugin-commonjs").default;
  const plugin = commonjs({ filter: () => true });
  plugin.configResolved({
    root: path.join(import.meta.dirname, "fixtures"),
    resolve: { alias: [], extensions: [".js"] },
    optimizeDeps: {},
    logger: console,
    createResolver: () => async () => undefined,
  });
  return (code, id) => plugin.transform(code, id);
}

// `require` spelled with a unicode escape.
const ESCAPED_REQUIRE = `req${"\\"}u0075ire`;

function calledSpecifiers(code: string, id = "/app/page.js"): string[] {
  return functionScopedRequireCallees(code, id).map(({ end }) => {
    const rest = code.slice(end).replace(/\/\*[^*]*\*+(?:[^*/][^*]*\*+)*\//g, "");
    return /^[\s)?.]*\(\s*["'`]([^"'`]*)/.exec(rest)?.[1] ?? "";
  });
}

describe("functionScopedRequireCallees", () => {
  it("finds literal require calls in function bodies and parameters only", () => {
    const code = [
      `const top = require("top");`,
      `if (top) require("top-branch");`,
      `function declared() { return require("declared"); }`,
      `const arrow = () => require("arrow");`,
      `const expression = function () { return require(\`template\`); };`,
      `class Service { method() { return (require)("method"); } }`,
      `function withDefault(value = require("parameter")) { return value; }`,
      `function outer() { return () => require("inner"); }`,
    ].join("\n");

    expect(calledSpecifiers(code)).toEqual([
      "declared",
      "arrow",
      "template",
      "method",
      "parameter",
      "inner",
    ]);
  });

  it("finds the commented and unicode-escaped spellings vite-plugin-commonjs hoists", () => {
    const code = [
      `function commented() { return require /* comment */ ("commented"); }`,
      `function parenthesized() { return ( (require /* c */ ) )("parenthesized"); }`,
      `function escaped() { return ${ESCAPED_REQUIRE}("escaped"); }`,
    ].join("\n");

    expect(calledSpecifiers(code)).toEqual(["commented", "parenthesized", "escaped"]);
    // The prescan lets a module through whose only call is escaped.
    expect(
      calledSpecifiers(`function escaped() { return ${ESCAPED_REQUIRE}("escaped"); }`),
    ).toEqual(["escaped"]);
  });

  it("finds optional calls, which webpack also bundles lazily", () => {
    expect(
      calledSpecifiers(
        `function load() { return require?.("optional") ?? (require) /* c */ ?.("commented"); }`,
      ),
    ).toEqual(["optional", "commented"]);
  });

  it("finds requires in instance field initializers, which run on instantiation", () => {
    const code = [
      `class Service {`,
      `  [require("computed-key")] = 1;`,
      `  @decorate(require("decorator")) field = require("instance");`,
      `  accessor wrapped = require("accessor");`,
      `  static shared = require("static");`,
      `  static { require("static-block"); }`,
      `  #secret = require("private");`,
      `}`,
      `function make() { return class { static shared = require("static-in-function"); }; }`,
    ].join("\n");

    expect(calledSpecifiers(code, "/app/page.ts")).toEqual([
      "instance",
      "accessor",
      "private",
      "static-in-function",
    ]);
  });

  it("skips requires with a non-literal argument, which vite-plugin-commonjs maps", () => {
    expect(
      calledSpecifiers(`function load(name) { return require("./locales/" + name); }`),
    ).toEqual([]);
  });

  it("parses TypeScript sources by their extension", () => {
    expect(
      calledSpecifiers(
        `function load(): unknown { return require("typed") as unknown; }`,
        "/app/page.ts",
      ),
    ).toEqual(["typed"]);
  });
});

describe("hideFunctionScopedRequires", () => {
  it("hides only the calls inside functions and restores them, keeping every offset", () => {
    const code = `const top = require("top");\nfunction load() { return require("lazy"); }\n`;
    const hidden = hideFunctionScopedRequires(code, "/app/page.js");

    expect(hidden).not.toBeNull();
    expect(hidden!.code).toHaveLength(code.length);
    expect(hidden!.code).toContain(`require("top")`);
    expect(hidden!.code).not.toContain(`require("lazy")`);
    expect(hidden!.code.match(/\brequire\b/g)).toHaveLength(1);
    expect(hidden!.restore(hidden!.code)).toBe(code);
  });

  it("returns null when no require call is inside a function", () => {
    expect(hideFunctionScopedRequires(`module.exports = require("top");`, "/app/a.js")).toBeNull();
  });

  it("hides an escaped callee at its own length and restores it as require", () => {
    const code = `function load() { return (${ESCAPED_REQUIRE})("lazy"); }`;
    const hidden = hideFunctionScopedRequires(code, "/app/page.js");

    expect(hidden).not.toBeNull();
    expect(hidden!.code).toHaveLength(code.length);
    expect(hidden!.code).not.toContain(ESCAPED_REQUIRE);
    expect(hidden!.restore(hidden!.code)).toBe(
      `function load() { return (require${" ".repeat(ESCAPED_REQUIRE.length - 7)})("lazy"); }`,
    );
  });

  it("hides an optional call as a plain call of the same length", () => {
    const code = `function load() { return require?.("a") ?? (require) /* ?. */ ?.("b"); }`;
    const hidden = hideFunctionScopedRequires(code, "/app/page.js");

    expect(hidden).not.toBeNull();
    expect(hidden!.code).toHaveLength(code.length);
    expect(hidden!.code).not.toMatch(/\brequire\b/);
    // Rolldown bundles a plain call, but keeps an optional one a runtime call.
    expect(hidden!.restore(hidden!.code)).toBe(
      `function load() { return require  ("a") ?? (require) /* ?. */   ("b"); }`,
    );
  });

  it("finds the `?.` after a line comment ended by any line terminator", () => {
    for (const terminator of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
      const code = `function load() { return require // c${terminator}?.("x"); }`;
      const hidden = hideFunctionScopedRequires(code, "/app/page.js");

      expect(hidden, JSON.stringify(terminator)).not.toBeNull();
      expect(hidden!.code).toHaveLength(code.length);
      expect(hidden!.restore(hidden!.code), JSON.stringify(terminator)).toBe(
        `function load() { return require // c${terminator}  ("x"); }`,
      );
    }
  });

  it("hides an optional call of a local require but keeps it optional", () => {
    // webpack (Next.js 16.2.7) keeps `require?.("x")` when `require` is a
    // parameter or a local: calling it with no function returns undefined.
    const code = [
      `function load(require) { return require?.("parameter"); }`,
      `function local() { const require = get(); return () => require?.("local"); }`,
      `function global() { return require?.("global"); }`,
    ].join("\n");
    const hidden = hideFunctionScopedRequires(code, "/app/page.js");

    expect(hidden).not.toBeNull();
    expect(hidden!.code).toHaveLength(code.length);
    expect(hidden!.code).not.toMatch(/\brequire\??\.?\("/);
    expect(hidden!.restore(hidden!.code)).toBe(
      [
        `function load(require) { return require?.("parameter"); }`,
        `function local() { const require = get(); return () => require?.("local"); }`,
        `function global() { return require  ("global"); }`,
      ].join("\n"),
    );
  });

  it("keeps optional calls when the module binds require at its top level", () => {
    const code = [
      `import { createRequire } from "node:module";`,
      `const require = createRequire(import.meta.url);`,
      `export function load() { return require?.("x"); }`,
    ].join("\n");
    const hidden = hideFunctionScopedRequires(code, "/app/page.js");

    expect(hidden).not.toBeNull();
    expect(hidden!.restore(hidden!.code)).toBe(code);
  });

  it("refuses to restore a placeholder the transform generated, and avoids it next time", () => {
    const code = `function load(name) { return require("./dir/" + name) ?? require("lazy"); }`;
    const hidden = hideFunctionScopedRequires(code, "/app/page.js");
    expect(hidden).not.toBeNull();
    // vite-plugin-commonjs generates an import of a file it found, named like
    // the placeholder.
    const generated = `import * as d from './dir/__vn000.js';\n${hidden!.code}`;
    expect(hidden!.restore(generated)).toBeNull();

    const retried = hideFunctionScopedRequires(code, "/app/page.js", generated);
    expect(retried).not.toBeNull();
    expect(retried!.code).not.toContain("__vn000");
    const output = `import * as d from './dir/__vn000.js';\n${retried!.code}`;
    expect(retried!.restore(output)).toBe(`import * as d from './dir/__vn000.js';\n${code}`);
  });

  it("refuses to restore when the transform deletes as many hidden callees as it generates", () => {
    const code = [
      `require("./side-effect", () => require("a"), () => require("b"), () => require("c"));`,
      `function load(name) { return require("./dynamic/" + name); }`,
    ].join("\n");
    const hidden = hideFunctionScopedRequires(code, "/app/page.js");
    expect(hidden).not.toBeNull();
    expect(hidden!.code.match(/__vn000/g)).toHaveLength(3);
    // vite-plugin-commonjs hoists the outer call, deleting its arguments and
    // the three hidden callees in them, and writes `dynamic/__vn000.js`
    // three times: as many occurrences as were hidden.
    const generated = [
      `import * as __CJS__import__0__ from "./side-effect";`,
      `import * as d from './dynamic/__vn000.js';`,
      `function __matchRequireRuntime0__(path) {`,
      `  switch(path) {`,
      `    case './dynamic/__vn000':`,
      `    case './dynamic/__vn000.js':`,
      `      return d;`,
      `  }`,
      `}`,
      `__CJS__import__0__;`,
      `function load(name) { return __matchRequireRuntime0__("./dynamic/" + name); }`,
    ].join("\n");
    expect(generated.match(/__vn000/g)).toHaveLength(3);
    expect(hidden!.restore(generated)).toBeNull();

    const retried = hideFunctionScopedRequires(code, "/app/page.js", generated);
    expect(retried).not.toBeNull();
    expect(retried!.code).not.toContain("__vn000");
    expect(retried!.restore(generated)).toBe(generated);
  });

  it("restores a module with a dynamic require() that the transform leaves as it is", () => {
    const code = `function load(name) { return require("./dir/" + name) ?? require?.("lazy"); }`;
    const hidden = hideFunctionScopedRequires(code, "/app/page.js");
    expect(hidden).not.toBeNull();
    expect(hidden!.restore(hidden!.code)).toBe(
      `function load(name) { return require("./dir/" + name) ?? require  ("lazy"); }`,
    );
  });

  it("picks a placeholder the module doesn't contain, and leaves its own text alone", () => {
    const code = `const __vn000 = "__vn001";\nfunction load() { return require("lazy"); }`;
    expect(requirePlaceholder(code)).toBe("__vn002");

    const hidden = hideFunctionScopedRequires(code, "/app/page.js");
    expect(hidden).not.toBeNull();
    expect(hidden!.code).not.toContain(`require("lazy")`);
    expect(hidden!.restore(hidden!.code)).toBe(code);
  });

  // vite-plugin-commonjs writes values the parser cooks into its output: a
  // hoisted call's specifier and an export's name. Escapes can spell the
  // placeholder there without the source containing it.
  it("leaves a placeholder spelled with escapes in a hoisted specifier alone", async () => {
    const id = path.join(import.meta.dirname, "fixtures/module.js");
    const code = [
      `const escaped = require("./dynamic/\\x5f\\x5fvn000.js");`,
      `export function load() { return require("lazy"); }`,
    ].join("\n");
    const hidden = hideFunctionScopedRequires(code, id);
    expect(hidden).not.toBeNull();
    const transformed = await createCommonJsTransform()(hidden!.code, id);
    const restored = hidden!.restore(transformed.code)!;
    expect(restored).toContain(`from "./dynamic/__vn000.js"`);
    expect(restored).toContain(`return require("lazy");`);
  });

  it("leaves a placeholder spelled with escapes in an export name alone", async () => {
    const id = path.join(import.meta.dirname, "fixtures/module.js");
    const code = [
      `exports.\\u005f\\u005fvn000 = 1;`,
      `exports._vn001 = function load() { return require("lazy"); };`,
    ].join("\n");
    const hidden = hideFunctionScopedRequires(code, id);
    expect(hidden).not.toBeNull();
    const transformed = await createCommonJsTransform()(hidden!.code, id);
    const restored = hidden!.restore(transformed.code)!;
    expect(restored).toContain(`__CJS__export___vn000__ as __vn000`);
    expect(restored).toContain(`__CJS__export__vn001__ as _vn001`);
    expect(restored).toContain(`return require("lazy");`);
  });
});
