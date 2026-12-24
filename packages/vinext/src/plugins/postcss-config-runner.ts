/**
 * Loads PostCSS config files Node can't import natively (`.mjs`, `.ts`,
 * `.mts`, `.cts`) through Vite's module runner, as Turbopack runs every
 * config but a `.js` one through its module pipeline (`config_loader_source`).
 *
 * The runner setup follows `next.config.*` loading in `config/next-config.ts`:
 * the same TypeScript transpilation, extensions and `vite-plugin-commonjs`
 * conversion of CommonJS dependencies. PostCSS configs differ in three ways:
 * the runner stays open, since a config's plugins may import modules through
 * it when PostCSS runs them; a nullish export is the config's value, so it
 * reaches validation; and CommonJS globals are provided by reading which of
 * them the config uses (see {@link readCjsGlobals}).
 */
import path, { toSlash } from "pathslash";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { ESTree, InlineConfig } from "vite";
import commonjs from "vite-plugin-commonjs";
import { referencesCjsGlobals } from "../config/next-config.js";
import {
  collectDirectScopeBindings,
  createAstScope,
  findAstBindingScope,
  walkAstScopes,
  type AstScope,
} from "./ast-scope.js";
import {
  parseProgram,
  scriptParserLanguage,
  walkAst,
  type ScriptParserLanguage,
} from "./ast-utils.js";
import { isUnknownRecord } from "../utils/record.js";

/**
 * The local bindings the CommonJS interop adds to a config, before
 * {@link pickCjsHelperNames} makes them unique to it.
 */
const CJS_HELPER_BASE_NAMES = {
  /** The wrapper `module` object a config's CommonJS exports land on. */
  cjsModule: "__vinextCjsModule",
  /** The wrapper's initial `exports`, also a CommonJS config's top-level `this`. */
  initialExports: "__vinextInitialExports",
  /** `node:module`'s `createRequire`. */
  createRequire: "__vinextCreateRequire",
} as const;

/**
 * The module holding a config's wrapper `module` object. The config imports
 * it when the interop gives it `module`, `exports` or `this`, and the loader
 * reads the wrapper from it, never from the config's own exports, which a
 * config can name as it likes (`export *` included).
 */
const CJS_MODULE_ID = "virtual:vinext-postcss-config-cjs-module";

export type CjsHelperNames = Record<keyof typeof CJS_HELPER_BASE_NAMES, string>;

/** A hashbang comment, which runs to the first line terminator. */
const HASHBANG_RE = /^#![^\n\r\u2028\u2029]*/;

/** The CommonJS globals {@link cjsGlobalsInjectorPlugin} can provide. */
const CJS_GLOBAL_NAMES = new Set(["__filename", "__dirname", "require", "module", "exports"]);

/**
 * Resolve a path through filesystem symlinks, falling back to the original
 * path when the file does not exist (virtual or query-suffixed ids).
 */
function safeRealpath(p: string): string {
  try {
    return toSlash(fs.realpathSync(p));
  } catch {
    return p;
  }
}

/**
 * Which CommonJS globals (`__filename`, `__dirname`, `require`, `module`,
 * `exports`) the source reads as free variables: an identifier that no scope
 * of the source binds, so it would be the CommonJS module scope's under
 * Node's `Module._compile`. Property names, object keys, import and export
 * names and labels aren't reads; neither is a name in a comment or a string,
 * nor one the source binds itself, at its top level or in a nested scope,
 * except with a module-scope `var`, which redeclares the wrapper's parameter.
 * `import x = require(…)` reads `require`. A direct `eval(…)` call reads
 * every global the source doesn't bind there.
 * `null` when the source doesn't parse: the runner reports its syntax error.
 */
export function readCjsGlobals(source: string, lang: ScriptParserLanguage): Set<string> | null {
  let program: ESTree.Program;
  try {
    program = parseProgram(source, { lang, sourceType: "module" });
  } catch {
    return null;
  }
  return readCjsGlobalsOfProgram(program);
}

function readCjsGlobalsOfProgram(program: ESTree.Program): Set<string> {
  const notReads = new Set<ESTree.Node>();
  const reads = new Set<string>();
  // A `var` of the module scope redeclares the CommonJS wrapper's parameter
  // of the same name, which keeps its value, so it binds nothing new; a
  // `let`, `const`, function, class or import of that name does.
  const lexical = createAstScope(null);
  collectDirectScopeBindings(program, lexical);
  const isBound = (scope: AstScope, name: string) => {
    const bindingScope = findAstBindingScope(scope, name);
    return bindingScope !== null && (bindingScope.parent !== null || lexical.bindings.has(name));
  };
  walkAstScopes(program, (node, scope) => {
    if (node.type === "MemberExpression" && !node.computed) {
      notReads.add(node.property);
    } else if (
      (node.type === "Property" && !node.computed && !node.shorthand) ||
      ((node.type === "MethodDefinition" || node.type === "PropertyDefinition") && !node.computed)
    ) {
      notReads.add(node.key);
    } else if (node.type === "ImportSpecifier") {
      notReads.add(node.imported);
    } else if (node.type === "ExportSpecifier") {
      notReads.add(node.exported);
    } else if (
      node.type === "LabeledStatement" ||
      node.type === "BreakStatement" ||
      node.type === "ContinueStatement"
    ) {
      if (node.label) notReads.add(node.label);
    } else if (
      node.type === "TSImportEqualsDeclaration" &&
      node.importKind !== "type" &&
      node.moduleReference.type === "TSExternalModuleReference"
    ) {
      // TypeScript compiles `import x = require("y")` to
      // `const x = require("y")`.
      if (!isBound(scope, "require")) reads.add("require");
    } else if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "eval"
    ) {
      // A direct eval sees the scope it's called in, so its code may read
      // any global no scope of the source binds there. A module can't bind
      // `eval` itself.
      for (const name of CJS_GLOBAL_NAMES) {
        if (!isBound(scope, name)) reads.add(name);
      }
    } else if (
      node.type === "Identifier" &&
      CJS_GLOBAL_NAMES.has(node.name) &&
      !notReads.has(node) &&
      !isBound(scope, node.name)
    ) {
      reads.add(node.name);
    }
  });
  return reads;
}

/**
 * Names for the CommonJS interop's local bindings that the config's program
 * uses nowhere: no identifier of it (a binding or a reference) has them, so
 * the interop never redeclares or shadows one of the config's names. Each
 * base name takes the first `_<n>` suffix that clears them all.
 */
export function pickCjsHelperNames(program: ESTree.Program): CjsHelperNames {
  const used = new Set<string>();
  walkAst(program, (node) => {
    if (node.type === "Identifier") used.add(node.name);
  });
  const bases = Object.values(CJS_HELPER_BASE_NAMES);
  let suffix = 0;
  const withSuffix = (base: string) => (suffix === 0 ? base : `${base}_${suffix}`);
  while (bases.some((base) => used.has(withSuffix(base)))) suffix++;
  return {
    cjsModule: withSuffix(CJS_HELPER_BASE_NAMES.cjsModule),
    initialExports: withSuffix(CJS_HELPER_BASE_NAMES.initialExports),
    createRequire: withSuffix(CJS_HELPER_BASE_NAMES.createRequire),
  };
}

/**
 * The module kind a file's extension or nearest `package.json` specifies, as
 * Turbopack's `SpecifiedModuleType`: `.cts` is CommonJS and `.mts` an ES
 * module (`module_options/mod.rs`); for any other file, the nearest
 * `package.json`'s `"type"` decides, and a missing or other `"type"` leaves it
 * to the source (`determine_module_type_for_directory` in
 * `turbopack-ecmascript/src/lib.rs`).
 */
export type SpecifiedModuleType = "commonjs" | "module" | "automatic";

function specifiedModuleType(file: string): SpecifiedModuleType {
  if (/\.c[jt]s$/.test(file)) return "commonjs";
  if (/\.m[jt]s$/.test(file)) return "module";
  for (let dir = path.dirname(file); ;) {
    const packageJsonPath = path.join(dir, "package.json");
    if (fs.existsSync(packageJsonPath)) {
      let packageJson: unknown;
      try {
        packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8"));
      } catch {
        return "automatic";
      }
      const type = isUnknownRecord(packageJson) ? packageJson.type : undefined;
      return type === "module" ? "module" : type === "commonjs" ? "commonjs" : "automatic";
    }
    const parent = path.dirname(dir);
    if (parent === dir) return "automatic";
    dir = parent;
  }
}

/**
 * Whether Turbopack evaluates the program as an ES module
 * (`ImportMap::is_esm` in `turbopack-ecmascript/src/analyzer/imports.rs`):
 * when it exports anything, else as its specified module type says, and
 * when that is automatic, when it imports or awaits at its top level. Its
 * analysis runs after TypeScript's types are stripped, so type-only imports
 * and exports don't count; a literal `export {}` does.
 */
function isEsmProgram(program: ESTree.Program, moduleType: SpecifiedModuleType): boolean {
  let hasImports = false;
  for (const statement of program.body) {
    if (statement.type === "ExportNamedDeclaration" || statement.type === "ExportAllDeclaration") {
      if (statement.exportKind === "type") continue;
      if (
        statement.type === "ExportNamedDeclaration" &&
        !statement.declaration &&
        statement.specifiers.length > 0 &&
        statement.specifiers.every((specifier) => specifier.exportKind === "type")
      ) {
        continue;
      }
      return true;
    } else if (statement.type === "ExportDefaultDeclaration") {
      if (statement.declaration.type !== "TSInterfaceDeclaration") return true;
    } else if (
      statement.type === "ImportDeclaration" &&
      statement.importKind !== "type" &&
      !(
        statement.specifiers.length > 0 &&
        statement.specifiers.every(
          (specifier) => specifier.type === "ImportSpecifier" && specifier.importKind === "type",
        )
      )
    ) {
      hasImports = true;
    }
  }
  if (moduleType !== "automatic") return moduleType === "module";
  return hasImports || hasTopLevelAwait(program);
}

/** Whether the program awaits outside any function (`await …`, `for await`). */
function hasTopLevelAwait(program: ESTree.Program): boolean {
  let found = false;
  walkAst(program, (node) => {
    if (found || isFunctionLike(node)) return false;
    if (node.type === "AwaitExpression" || (node.type === "ForOfStatement" && node.await)) {
      found = true;
      return false;
    }
  });
  return found;
}

function isFunctionLike(node: ESTree.Node): boolean {
  return (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression" ||
    node.type === "TSDeclareFunction"
  );
}

/**
 * The spans of a CommonJS program's top-level `this`: every `this` that no
 * non-arrow function, class field, static block or namespace rebinds, nor an
 * enum, whose members TypeScript initializes in a function. Turbopack
 * replaces each with the module's exports object (the `this` free variable in
 * `turbopack-ecmascript/src/references/mod.rs`), as Node's CommonJS wrapper
 * calls a module with `this` set to its initial `exports`. An ES module's
 * top-level `this` stays `undefined`, so it has none.
 */
export function freeThisSpans(
  program: ESTree.Program,
  moduleType: SpecifiedModuleType,
): Array<{ start: number; end: number }> {
  if (isEsmProgram(program, moduleType)) return [];
  const spans: Array<{ start: number; end: number }> = [];
  collectFreeThis(program, spans);
  return spans.sort((a, b) => a.start - b.start);
}

function collectFreeThis(root: ESTree.Node, spans: Array<{ start: number; end: number }>): void {
  walkAst(root, (node) => {
    if (node.type === "ThisExpression") {
      spans.push({ start: node.start, end: node.end });
      return false;
    }
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "TSDeclareFunction" ||
      node.type === "StaticBlock" ||
      node.type === "TSModuleDeclaration" ||
      node.type === "TSEnumDeclaration" ||
      node.type === "TSTypeAnnotation" ||
      node.type === "TSTypeAliasDeclaration" ||
      node.type === "TSInterfaceDeclaration"
    ) {
      return false;
    }
    if (node.type === "PropertyDefinition" || node.type === "AccessorProperty") {
      // A field's initializer sees the instance (or class); a computed key
      // sees the enclosing `this`.
      if (node.computed) collectFreeThis(node.key, spans);
      return false;
    }
  });
}

/**
 * The spans of the `export =` keyword and operator of each TypeScript export
 * assignment, from the statement's start to its value's. SWC, which Turbopack
 * compiles TypeScript with, lowers `export = value` to an assignment to the
 * CommonJS module's `module.exports`, renaming a binding of the config's own
 * named `module` out of the way; {@link cjsGlobalsInjectorPlugin} rewrites
 * each to assign the wrapper's `exports`, so a config's own `module` binding
 * never catches it.
 */
export function exportAssignmentSpans(
  program: ESTree.Program,
): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  for (const statement of program.body) {
    if (statement.type === "TSExportAssignment") {
      spans.push({ start: statement.start, end: statement.expression.start });
    }
  }
  return spans;
}

/**
 * Prepends the CommonJS globals a CommonJS-flavoured TypeScript config reads
 * (`.ts`, `.cts`) to its source, as Turbopack's module pipeline gives such a
 * config a CommonJS module scope. Each is a `var`, as the parameters of
 * Node's CommonJS wrapper are writable, and a config's own module-scope `var`
 * of the same name redeclares it without clearing its value, as it
 * redeclares the wrapper's parameter. `module` and `exports` start as the
 * wrapper object of {@link CJS_MODULE_ID} and its `exports`, so every
 * CommonJS export form (`module.exports = …`, `exports.x = …`,
 * `Object.assign(exports, …)`, `Object.defineProperty(module.exports, …)`)
 * lands on it. A CommonJS config's top-level `this` becomes the wrapper's
 * initial `exports` (see {@link freeThisSpans}), and its `export =` an
 * assignment to the wrapper's `exports` (see {@link exportAssignmentSpans}).
 */
function cjsGlobalsInjectorPlugin(configPath: string) {
  const normalizedTarget = safeRealpath(path.resolve(configPath));
  return {
    name: "vinext:postcss-config-cjs-globals",
    enforce: "pre" as const,
    transform(code: string, id: string) {
      const idPath = id.startsWith("file://") ? fileURLToPath(id) : id.split("?")[0];
      if (safeRealpath(path.resolve(idPath)) !== normalizedTarget) return null;
      // `export =` assigns the wrapper's `exports` (see exportAssignmentSpans).
      if (!referencesCjsGlobals(code) && !/\bthis\b|\bexport\s*=/.test(code)) return null;
      let program: ESTree.Program;
      try {
        program = parseProgram(code, {
          lang: scriptParserLanguage(normalizedTarget) ?? "ts",
          sourceType: "module",
        });
      } catch {
        // The runner reports the syntax error.
        return null;
      }
      // A config's own binding of a global's name, at any level but a
      // module-scope `var`, keeps it.
      const reads = readCjsGlobalsOfProgram(program);
      const thisSpans = freeThisSpans(program, specifiedModuleType(normalizedTarget));
      const assignSpans = exportAssignmentSpans(program);
      if (reads.size === 0 && thisSpans.length === 0 && assignSpans.length === 0) return null;

      const names = pickCjsHelperNames(program);
      const dirname = path.dirname(normalizedTarget);
      const imported = [
        ...(reads.has("module") || assignSpans.length > 0
          ? [`cjsModule as ${names.cjsModule}`]
          : []),
        ...(reads.has("exports") || thisSpans.length > 0
          ? [`cjsInitialExports as ${names.initialExports}`]
          : []),
      ];
      // The preamble runs after ESM imports are hoisted.
      const preamble =
        (reads.has("require")
          ? `import { createRequire as ${names.createRequire} } from "node:module";\n` +
            `var require = ${names.createRequire}(${JSON.stringify(path.join(dirname, "package.json"))});\n`
          : "") +
        (reads.has("__filename") ? `var __filename = ${JSON.stringify(normalizedTarget)};\n` : "") +
        (reads.has("__dirname") ? `var __dirname = ${JSON.stringify(dirname)};\n` : "") +
        (imported.length > 0
          ? `import { ${imported.join(", ")} } from ${JSON.stringify(CJS_MODULE_ID)};\n`
          : "") +
        (reads.has("module") ? `var module = ${names.cjsModule};\n` : "") +
        (reads.has("exports") ? `var exports = ${names.initialExports};\n` : "");
      // An `export =` span ends where its value starts, so it never holds a
      // `this` span; applying them last to first keeps earlier offsets valid.
      const edits = [
        ...thisSpans.map((span) => ({ ...span, text: names.initialExports })),
        ...assignSpans.map((span) => ({ ...span, text: `${names.cjsModule}.exports = ` })),
      ].sort((a, b) => b.start - a.start);
      let body = code;
      for (const { start, end, text } of edits) {
        body = body.slice(0, start) + text + body.slice(end);
      }
      // A hashbang is only valid at the start of the source.
      const hashbang = HASHBANG_RE.exec(body)?.[0] ?? "";
      return {
        code: hashbang ? `${hashbang}\n${preamble}${body.slice(hashbang.length)}` : preamble + body,
        map: null,
      };
    },
  };
}

/**
 * Import a PostCSS config file through Vite's module runner and return its
 * value: its `module.exports` when the file replaced or extended it (its
 * `default` when marked `__esModule`, as Turbopack's default import of a
 * CommonJS module gives), else its default export when present, else its
 * namespace; a nullish one included. A function value is called with
 * `callArgs` (JavaScript source of the arguments) inside the runner.
 *
 * The runner stays open after the import, for modules the config's plugins
 * import when PostCSS runs them; `onRunnerKeptOpen` receives the function
 * that closes it. `injectCjsGlobals` gives the config file itself the
 * CommonJS globals it reads.
 */
export async function importPostcssConfigThroughRunner(
  configPath: string,
  options: {
    callArgs: string;
    injectCjsGlobals: boolean;
    onRunnerKeptOpen: (close: () => Promise<void>) => void;
  },
): Promise<unknown> {
  const normalizedConfigPath = safeRealpath(path.resolve(configPath));
  const virtualConfigId = "virtual:vinext-resolved-postcss-config";
  const resolvedVirtualConfigId = `\0${virtualConfigId}`;
  const resolvedCjsModuleId = `\0${CJS_MODULE_ID}`;
  const inlineConfig: InlineConfig = {
    root: path.dirname(configPath),
    logLevel: "error",
    clearScreen: false,
    // The runner compiles no CSS. An inline PostCSS config stops Vite from
    // searching `root` for one and loading the config this is loading.
    css: { postcss: {} },
    // Vite transpiles `.ts` and `.mts` by default; `.cts` configs and their
    // `.cts` imports are TypeScript too.
    oxc: { include: /\.(?:[cm]?ts|[jt]sx)$/ },
    resolve: {
      // `.cjs` and `.cts`, so `vite-plugin-commonjs` converts those imports.
      extensions: [".mjs", ".js", ".cjs", ".mts", ".ts", ".cts", ".jsx", ".tsx", ".json"],
    },
    plugins: [
      {
        name: "vinext:resolve-postcss-config-value",
        resolveId(id: string) {
          if (id === virtualConfigId) return resolvedVirtualConfigId;
          if (id === CJS_MODULE_ID) return resolvedCjsModuleId;
        },
        load(id: string) {
          if (id === resolvedCjsModuleId) {
            return (
              `export const cjsInitialExports = {};\n` +
              `export const cjsModule = { exports: cjsInitialExports };\n`
            );
          }
          if (id !== resolvedVirtualConfigId) return;
          // The config evaluates first, and with it the wrapper module when it
          // imports it; only a config given `module`, `exports` or `this` can
          // touch the wrapper.
          return (
            `import * as configModule from ${JSON.stringify(configPath)};\n` +
            `import { cjsModule, cjsInitialExports as cjsInitial } from ${JSON.stringify(CJS_MODULE_ID)};\n` +
            `const cjsTouched = cjsModule.exports !== cjsInitial || Reflect.ownKeys(cjsInitial).length > 0 || Object.getPrototypeOf(cjsInitial) !== Object.prototype;\n` +
            `const cjsExports = cjsTouched ? cjsModule.exports : undefined;\n` +
            `const cjsDefault = (typeof cjsExports === "object" || typeof cjsExports === "function") && cjsExports !== null && cjsExports.__esModule && "default" in cjsExports;\n` +
            `const value = cjsTouched ? (cjsDefault ? cjsExports.default : cjsExports) : "default" in configModule ? configModule.default : configModule;\n` +
            `export default typeof value === "function" ? await value(${options.callArgs}) : value;\n`
          );
        },
      },
      ...(options.injectCjsGlobals ? [cjsGlobalsInjectorPlugin(configPath)] : []),
      // The config file itself goes through the injector instead: both would
      // declare `module`.
      commonjs({
        filter: (id: string) => {
          const idPath = id.startsWith("file://") ? fileURLToPath(id) : id.split("?")[0];
          if (safeRealpath(path.resolve(idPath)) === normalizedConfigPath) return false;
          return id.includes("node_modules") ? true : undefined;
        },
      }),
    ],
  };
  // `runnerImport` closes its runner once the import settles. This is its
  // environment, left open, with its conditions: it adds `module-sync` where
  // Node matches it (where `require()` loads ES modules).
  const { createRunnableDevEnvironment, mergeConfig, resolveConfig } = await import("vite");
  const conditions = ["node", ...(process.features.require_module ? ["module-sync"] : [])];
  const environment = createRunnableDevEnvironment(
    "inline",
    await resolveConfig(
      mergeConfig(inlineConfig, {
        configFile: false,
        envDir: false,
        environments: {
          inline: {
            consumer: "server",
            dev: { moduleRunnerTransform: true },
            resolve: { external: true, mainFields: [], conditions },
          },
        },
      }),
      "serve",
    ),
    { runnerOptions: { hmr: { logger: false } }, hot: false },
  );
  await environment.init();
  let mod: { default: unknown };
  try {
    mod = await environment.runner.import(virtualConfigId);
  } catch (error) {
    await environment.close();
    throw error;
  }
  options.onRunnerKeptOpen(() => environment.close());
  return mod.default;
}
