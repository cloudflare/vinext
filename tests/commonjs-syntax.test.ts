import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vite-plus/test";
import { build, parseSync, transformWithOxc } from "vite-plus";
import {
  COMMONJS_SYNTAX_CODE_FILTER,
  classifyCommonJsClientModule,
  declareCommonJsGetterExports,
  mayContainCommonJsSyntax,
} from "../packages/vinext/src/plugins/commonjs-syntax.js";

type CommonJsTransform = (code: string, id: string) => Promise<{ code: string } | null | undefined>;

const require = createRequire(path.join(import.meta.dirname, "../packages/vinext/package.json"));
const FIXTURES_DIR = path.join(import.meta.dirname, "fixtures");
const EXTENSIONS = [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"];

/** The real vite-plugin-commonjs transform, with its filter accepting every id. */
function createCommonJsTransform(): CommonJsTransform {
  const commonjs = require("vite-plugin-commonjs").default;
  const plugin = commonjs({ filter: () => true });
  plugin.configResolved({
    root: FIXTURES_DIR,
    resolve: { alias: [], extensions: EXTENSIONS },
    optimizeDeps: {},
    logger: console,
    createResolver: () => async () => undefined,
  });
  return (code, id) => plugin.transform(code, id);
}

const transformCommonJs = createCommonJsTransform();

// Each case is rewritten by vite-plugin-commonjs.
const COMMONJS_SOURCES: [string, string][] = [
  ["require call", `const a = require("a");`],
  ["whitespace before the call", `require ("a");`],
  ["newline before the call", `require\n("a");`],
  ["block comment before the call", `require /* c */ ("a");`],
  ["line comment before the call", `require // c\n("a");`],
  ["parenthesized callee", `(require)("a");`],
  ["nested parenthesized callee", `( (require /* c */ ) )("a");`],
  ["optional call", `require?.("a");`],
  ["spread require call", `f(...require("a"));`],
  ["require inside a template", "`${require('a')}`;"],
  ["property access on a require call", `const b = require("a").b;`],
  ["template literal require", "const a = require(`./a`);"],
  ["unicode-escaped require", `const module = 1;\nreq\\u0075ire("a");`],
  ["exports member assignment", `exports.a = 1;`],
  ["computed exports assignment", `exports["a"] = 1;`],
  ["module.exports assignment", `module.exports = {};`],
  ["compound assignment", `exports.a += 1;`],
  ["logical assignment", `module.exports ??= {};`],
  ["newline before the member", `module\n.exports = {};`],
  ["comment before the member", `module /* c */ .exports = {};`],
  ["parenthesized object", `(\nmodule\n)\n.\nexports\n=\n{};`],
  ["nested assignment", `if (a) exports.a = 1;`],
  ["arrow body assignment", `const f = () => exports.a = 1;`],
  ["chained assignment", `const a = exports.a = 1;`],
  ["assignment inside a template", "`${exports.a = 1}`;"],
  ["spread call assignment", `f(...exports.a = 1);`],
  ["spread array assignment", `[...module.exports = {}];`],
  ["spread object assignment", `x = { ...exports.a = 1 };`],
  ["spread assignment after a comment", `f(.../* c */exports.a = 1);`],
  ["unicode-escaped module", `\\u006dodule.exports = {};`],
  ["unicode code point escape", `module;\n\\u{65}xports.a = 1;`],
];

// None of these contain syntax that vite-plugin-commonjs rewrites.
const ESM_SOURCES: [string, string][] = [
  ["plain ESM", `import a from "a";\nexport default a;`],
  [
    "require as a word in comments",
    `// require is unavailable\n/* no module exports */\nexport {};`,
  ],
  ["require without a call", `export const hasRequire = typeof require === "function";`],
  ["aliased require", `const r = require;\nr;`],
  ["require.resolve", `require.resolve("a");`],
  ["tagged template", "require`a`;"],
  ["identifier containing require", `requireAll("a"); _require("a"); $require("a");`],
  ["bare module and exports", `export default [module, exports];`],
  [
    "module and exports as properties",
    `a.module.exports = 1;\nb?.exports.c = 1;\nc\n.module.d = 1;`,
  ],
  ["identifiers containing module", `modules.a = 1;\nmyexports.a = 1;\nmodule_.a = 1;`],
  ["module as an object key", `export const a = { module: 1, exports: 2 };`],
];

function listFixtureSources(): string[] {
  return fs
    .globSync(`**/*{${EXTENSIONS.join(",")}}`, {
      cwd: FIXTURES_DIR,
      exclude: (name) =>
        ["node_modules", "dist", "out", ".vinext", ".next"].includes(path.basename(name)),
    })
    .map((file) => path.join(FIXTURES_DIR, file));
}

async function toJavaScript(file: string): Promise<string | null> {
  const code = fs.readFileSync(file, "utf8");
  const lang = path.extname(file).replace(/^\.[mc]?/, "");
  if (lang === "js") return code;
  // Vite's oxc plugin strips types and JSX before vite-plugin-commonjs runs.
  try {
    return (await transformWithOxc(code, file, { lang: lang as "jsx" | "ts" | "tsx" })).code;
  } catch {
    return null;
  }
}

/** Ids of the given modules that reach a transform filtered by the code filter in a build. */
async function transformedInBuild(sources: string[]): Promise<string[]> {
  const modules = new Map(sources.map((code, index) => [`\0module-${index}.js`, code]));
  const MODULE_ID_RE = /^\0module-/;
  const transformed: string[] = [];
  await build({
    configFile: false,
    logLevel: "silent",
    root: FIXTURES_DIR,
    build: { write: false, rolldownOptions: { input: [...modules.keys()] } },
    plugins: [
      {
        name: "test:modules",
        resolveId: (id) => (modules.has(id) ? id : null),
        load: (id) => modules.get(id),
      },
      {
        name: "test:commonjs-filter",
        enforce: "pre",
        transform: {
          filter: { id: MODULE_ID_RE, code: { include: COMMONJS_SYNTAX_CODE_FILTER } },
          handler(_code, id) {
            transformed.push(id);
          },
        },
      },
      {
        // Some sources are not valid modules on their own.
        name: "test:empty-modules",
        transform: { filter: { id: MODULE_ID_RE }, handler: () => "export {};" },
      },
    ],
  });
  return transformed.sort();
}

describe("COMMONJS_SYNTAX_CODE_FILTER", () => {
  it("selects the same modules as a native Rolldown hook filter", async () => {
    const sources = [...COMMONJS_SOURCES, ...ESM_SOURCES].map(([, code]) => code);
    const expected = sources
      .flatMap((code, index) => (mayContainCommonJsSyntax(code) ? [`\0module-${index}.js`] : []))
      .sort();

    expect(expected).toHaveLength(COMMONJS_SOURCES.length);
    expect(await transformedInBuild(sources)).toEqual(expected);
  });
});

describe("mayContainCommonJsSyntax", () => {
  it.each(COMMONJS_SOURCES)("keeps %s", async (_name, code) => {
    expect(await transformCommonJs(code, "/project/module.js")).toBeTruthy();
    expect(mayContainCommonJsSyntax(code)).toBe(true);
  });

  it.each(ESM_SOURCES)("skips %s", async (_name, code) => {
    expect(mayContainCommonJsSyntax(code)).toBe(false);
    expect(await transformCommonJs(code, "/project/module.js")).toBeFalsy();
  });

  // Runs oxc and the real plugin over every fixture module.
  it("keeps every fixture module vite-plugin-commonjs rewrites", { timeout: 30_000 }, async () => {
    const missed: string[] = [];
    let transformed = 0;
    let skipped = 0;
    for (const file of listFixtureSources()) {
      const code = await toJavaScript(file);
      if (code === null) continue;
      const kept = mayContainCommonJsSyntax(code);
      if (!kept) skipped++;
      // A module the plugin rejects (for example an unanalyzable dynamic
      // require) must reach it too, so a throw counts as a rewrite.
      const rewritten = await transformCommonJs(code, file).then(Boolean, () => true);
      if (rewritten && kept) transformed++;
      if (rewritten && !kept) missed.push(path.relative(FIXTURES_DIR, file));
    }

    expect(missed).toEqual([]);
    expect(transformed).toBeGreaterThan(0);
    expect(skipped).toBeGreaterThan(0);
  });
});

// #1219: vinext converts these node_modules client modules before plugin-rsc's
// `rsc:use-client`, which reads the directive from the parsed prologue and
// only ESM exports.
describe("classifyCommonJsClientModule", () => {
  it.each([
    ["tsc's output", `"use strict";\n'use client';\nexports.X = X;`],
    [
      "a comment before a directive's terminator",
      `"use strict" /* c */; "use client"; exports.X = X;`,
    ],
    ["module.exports", `'use client'\nmodule.exports = () => 1;`],
    // The require-condition pre-resolution sees `.jsx` files' JSX uncompiled.
    ["raw JSX", `'use client';\nexports.X = () => <p>{require("a").label}</p>;`],
  ])("matches %s", (_name, code) => {
    expect(classifyCommonJsClientModule(code, "/app/node_modules/pkg/client.js")?.kind).toBe(
      "commonjs",
    );
  });

  // The pre-resolution also sees TypeScript dependencies before Vite strips
  // their types, so the parser language follows the file.
  it.each([
    ["client.ts", `"use client"; type Kind = string; const a: Kind = require("a"); exports.a = a;`],
    ["client.cts", `"use client"; exports.a = require("a") as string;`],
    ["client.tsx", `"use client"; exports.X = (p: { a: string }) => <p>{p.a}</p>;`],
  ])("matches a TypeScript CommonJS client module in %s", (file, code) => {
    expect(classifyCommonJsClientModule(code, `/app/node_modules/pkg/${file}`)?.kind).toBe(
      "commonjs",
    );
  });

  // TypeScript erases type-only module syntax, and Vite's TypeScript transform
  // leaves an empty `export {}` in its place.
  it.each([
    [
      "client.ts",
      `"use client"; import type { Foo } from "types"; const X: Foo | string = "x"; exports.X = X;`,
    ],
    ["client.ts", `"use client"; import { type Foo } from "types"; exports.X = 1 as Foo;`],
    [
      "client.ts",
      `"use client"; export type Foo = string; export interface Bar {} export type { Baz } from "types"; exports.X = 1;`,
    ],
    ["client.ts", `"use client";\nexports.X = X;\nexport {};\n`],
    [
      "client.tsx",
      `"use client"; import type { FC } from "react"; exports.X = (() => <p />) as FC;`,
    ],
  ])(
    "matches a TypeScript CommonJS client module with erased module syntax in %s",
    (file, code) => {
      expect(classifyCommonJsClientModule(code, `/app/node_modules/pkg/${file}`)?.kind).toBe(
        "erased-module-syntax",
      );
    },
  );

  it.each([
    ["a side-effect import", `"use client"; import {} from "a"; exports.X = 1;`],
    [
      "an import beside a type import",
      `"use client"; import a, { type B } from "a"; exports.X = a;`,
    ],
    ["a value export", `"use client"; export const X = 1; export type Y = 1;`],
    ["an empty re-export", `"use client"; export {} from "a"; exports.X = 1;`],
  ])("skips a TypeScript module with %s", (_name, code) => {
    expect(classifyCommonJsClientModule(code, "/app/node_modules/pkg/client.ts")).toBeNull();
  });

  // An authored `export {}` reads like the marker of erased type imports, but
  // an ES module that declares CommonJS's bindings itself can't be converted:
  // vite-plugin-commonjs prepends `var module = …; var exports = module.exports;`.
  it.each([
    ["const exports", `"use client"; const exports = {}; exports.X = 1; export {};`],
    ["var exports", `"use client"; var exports = {}; exports.X = 1; export {};`],
    ["let module", `"use client"; let module = { exports: {} }; module.exports.X = 1; export {};`],
    [
      "a nested var module",
      `"use client"; if (a) { var module = { exports: {} }; } module.exports.X = 1; export {};`,
    ],
    [
      "function require",
      `"use client"; function require(x: string) { return x; } exports.X = require("a"); export {};`,
    ],
    ["class exports", `"use client"; class exports { static X = 1; } exports.X; export {};`],
  ])("skips an ES module declaring %s beside an empty export", (_name, code) => {
    expect(classifyCommonJsClientModule(code, "/app/node_modules/pkg/client.ts")).toBeNull();
  });

  // vite-plugin-commonjs rewrites these calls and members whatever their
  // scope, so a module whose only uses are its own bindings stays as it is.
  it.each([
    [
      "client.ts",
      `"use client"; import type { X } from "types"; function run(require: (id: string) => string) { return require("not-a-package"); } globalThis.result = run((id) => id);`,
    ],
    [
      "client.js",
      `"use client"; function run(require) { return require("not-a-package"); } globalThis.result = run((id) => id);`,
    ],
    [
      "client.ts",
      `"use client"; import type { X } from "types"; function f(exports: Record<string, number>, module: { id: number }) { exports.X = module.id; }`,
    ],
    ["client.js", `"use client"; try { run(); } catch (exports) { exports.message; }`],
    ["client.js", `"use client"; console.log("a side effect");`],
  ])("skips a module in %s that uses no free CommonJS binding", (file, code) => {
    expect(classifyCommonJsClientModule(code, `/app/node_modules/pkg/${file}`)).toBeNull();
  });

  it("would rewrite a parameter's call by converting such a module", async () => {
    const code = `"use client"; function run(require) { return require("not-a-package"); } globalThis.result = run((id) => id);`;
    const converted = (await transformCommonJs(code, "/app/node_modules/pkg/client.js"))!.code;
    expect(converted).toMatch(/import \* as \w+ from "not-a-package"/);
  });

  it.each([
    ["a require call", `"use client"; function f() { return require("a"); }`],
    ["a parenthesized require", `"use client"; (require)("a");`],
    ["an exports member beside a bound one", `"use client"; function f(exports) {} exports.X = 1;`],
    ["a module member", `"use client"; module.exports = {};`],
    [
      "exports passed to a call",
      `"use client"; Object.defineProperty(exports, "__esModule", { value: true });`,
    ],
  ])("matches a module with %s", (_name, code) => {
    expect(classifyCommonJsClientModule(code, "/app/node_modules/pkg/client.js")?.kind).toBe(
      "commonjs",
    );
  });

  it("would break such a module by converting it", async () => {
    const code = `"use client"; const exports = {}; exports.X = 1; export {};`;
    const converted = (await transformCommonJs(code, "/app/node_modules/pkg/client.js"))!.code;
    expect(converted).toContain("var exports = module.exports;");
    const { errors } = parseSync("client.js", converted, { showSemanticErrors: true });
    expect(errors.map((error) => error.message)).toContain(
      "Identifier `exports` has already been declared",
    );
  });

  // Declarations TypeScript erases, and bindings in an inner scope, don't
  // shadow CommonJS's module bindings.
  it.each([
    [
      "an ambient declaration",
      `"use client"; declare const module: { exports: Record<string, unknown> }; import type { A } from "a"; module.exports.X = 1;`,
    ],
    [
      "a binding in a function",
      `"use client"; import type { A } from "a"; function f() { const exports = {}; return exports; } exports.X = f;`,
    ],
  ])("still matches a module with %s", (_name, code) => {
    expect(classifyCommonJsClientModule(code, "/app/node_modules/pkg/client.ts")?.kind).toBe(
      "erased-module-syntax",
    );
  });

  it.each([
    [
      "an ESM client module with a local require",
      `"use client"; function require(x) { return { local: x }; } export const value = require("./dep").local;`,
    ],
    ["an import statement", `"use client"; import a from "a"; exports.x = a;`],
    ["import.meta", `"use client"; exports.url = import.meta.url;`],
    ["an empty export in JavaScript", `"use client"; exports.X = 1; export {};`],
    ["a directive after the prologue", `"use strict"; exports.X = 1; "use client";`],
    ["a commented-out directive", `// "use client"\nexports.X = 1;`],
    ["a syntax error", `"use client"; exports.X = ;`],
  ])("skips %s", (_name, code) => {
    expect(classifyCommonJsClientModule(code, "/app/node_modules/pkg/client.js")).toBeNull();
  });

  // vite-plugin-commonjs exports only names assigned with `exports.X =`. tsc
  // defines a re-export with a getter, the form Node's CommonJS export
  // detection (cjs-module-lexer) also reads.
  it.each([
    [
      "tsc's re-export",
      `Object.defineProperty(exports, "X", { enumerable: true, get: function () { return x_1.X; } });`,
    ],
    [
      "module.exports",
      `Object.defineProperty(module.exports, "X", { get: function () { return x.X; } });`,
    ],
    [
      "a named getter function",
      `Object.defineProperty(exports, "X", { get: function get() { return X; } });`,
    ],
    [
      "a getter method",
      `Object.defineProperty(exports, "X", { enumerable: true, get() { return x["X"]; } });`,
    ],
  ])("finds the export name of %s", (_name, getter) => {
    const module = classifyCommonJsClientModule(
      `"use strict";\n'use client';\nvar x_1 = require("./x");\n${getter}`,
      "/app/node_modules/pkg/client.js",
    );
    expect(module?.getterExports).toEqual(["X"]);
  });

  it.each([
    ["a value", `Object.defineProperty(exports, "X", { value: 1 });`],
    ["__esModule", `Object.defineProperty(exports, "__esModule", { value: true });`],
    ["an arrow getter", `Object.defineProperty(exports, "X", { get: () => x.X });`],
    [
      "a call in the getter",
      `Object.defineProperty(exports, "X", { get: function () { return f(x); } });`,
    ],
    [
      "a nested member",
      `Object.defineProperty(exports, "X", { get: function () { return a.b.c; } });`,
    ],
    [
      "another property",
      `Object.defineProperty(exports, "X", { configurable: true, get: function () { return x.X; } });`,
    ],
    ["another object", `Object.defineProperty(other, "X", { get: function () { return x.X; } });`],
    [
      "a name that isn't an identifier",
      `Object.defineProperty(exports, "a-b", { get: function () { return x.X; } });`,
    ],
  ])("finds no export name in %s", (_name, statement) => {
    const module = classifyCommonJsClientModule(
      `'use client';\nexports.Y = 1;\n${statement}`,
      "/app/node_modules/pkg/client.js",
    );
    expect(module?.getterExports).toEqual([]);
  });

  // cjs-module-lexer leaves a name out of Node's exports when any definition
  // of it is a getter it can't read, and declaring it would make the export
  // facade run the last getter on import.
  const GETTER = `Object.defineProperty(exports, "X", { enumerable: true, get: function () { return x.X; } });`;
  it.each([
    [
      "a later unsafe getter",
      `${GETTER}\nObject.defineProperty(exports, "X", { get: () => f() });`,
    ],
    [
      "an earlier unsafe getter",
      `Object.defineProperty(exports, "X", { get() { return f(); } });\n${GETTER}`,
    ],
    [
      "an unsafe getter in a function",
      `${GETTER}\nfunction later() { Object.defineProperty(module.exports, "X", { configurable: true, get: f }); }`,
    ],
    ["an unsafe descriptor", `${GETTER}\nObject.defineProperty(exports, "X", descriptor);`],
    ["a missing descriptor", `${GETTER}\nObject.defineProperty(exports, "X");`],
    [
      "an unsafe getter beside a getter spelled with a unicode escape",
      `${GETTER.replace("defineProperty", "def\\u0069neProperty")}\nObject.defineProperty(exports, "X", { get: () => f() });`,
    ],
  ])("leaves out a getter's name redefined by %s", (_name, statements) => {
    const module = classifyCommonJsClientModule(
      `'use client';\n${statements}\n${GETTER.replaceAll('"X"', '"Y"')}`,
      "/app/node_modules/pkg/client.js",
    );
    expect(module?.getterExports).toEqual(["Y"]);
  });

  it.each([
    ["the same getter", GETTER],
    ["a value", `Object.defineProperty(exports, "X", { enumerable: true, value: 1 });`],
    ["another name's unsafe getter", `Object.defineProperty(exports, "Z", { get: () => f() });`],
    ["another object's unsafe getter", `Object.defineProperty(other, "X", { get: () => f() });`],
  ])("keeps a getter's name beside %s", (_name, statement) => {
    const module = classifyCommonJsClientModule(
      `'use client';\n${GETTER}\n${statement}`,
      "/app/node_modules/pkg/client.js",
    );
    expect(module?.getterExports).toEqual(["X"]);
  });
});

describe("declareCommonJsGetterExports", () => {
  // A getter-only module whose dependency, as in a require cycle, looks at
  // `exports` before the getter is defined. The trailing line comment has no
  // line terminator after it.
  const code = `"use strict";\n'use client';\nObject.defineProperty(exports, "__esModule", { value: true });\nvar x_1 = require("./x");\nObject.defineProperty(exports, "X", { enumerable: true, get: function () { return x_1.X; } });\n// end`;

  it("appends an assignment of each name that never runs", async () => {
    const module = classifyCommonJsClientModule(code, "/app/node_modules/pkg/client.js")!;
    const declared = declareCommonJsGetterExports(code, module);
    // Every source position stays where it was.
    expect(declared.startsWith(code)).toBe(true);
    expect(declared.slice(code.length)).toBe("\nif (false) { exports.X = void 0; }\n");
    // vite-plugin-commonjs exports it, read from module.exports after the body.
    const converted = await transformCommonJs(declared, "/app/node_modules/pkg/client.js");
    expect(converted?.code).toContain("__CJS__export_X__ as X");
    expect((await transformCommonJs(code, "/app/node_modules/pkg/client.js"))?.code).not.toContain(
      " as X",
    );

    const exports: Record<string, unknown> = {};
    let definedWhenRequired: boolean | undefined;
    const require = () => {
      definedWhenRequired = Object.hasOwn(exports, "X");
      return { X: "x" };
    };
    vm.runInNewContext(declared, { exports, require, Object });
    expect(definedWhenRequired).toBe(false);
    expect(exports.X).toBe("x");
    // The directive stays a directive, so plugin-rsc still reads it.
    expect(
      classifyCommonJsClientModule(declared, "/app/node_modules/pkg/client.js"),
    ).not.toBeNull();
  });

  it("leaves a module without export getters as it is", () => {
    const plain = `"use strict";\n'use client';\nexports.X = X;`;
    const module = classifyCommonJsClientModule(plain, "/app/node_modules/pkg/client.js")!;
    expect(declareCommonJsGetterExports(plain, module)).toBe(plain);
  });
});
