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
import { findAstBindingScope, walkAstScopes } from "./ast-scope.js";
import {
  parseProgram,
  scriptParserLanguage,
  walkAst,
  type ScriptParserLanguage,
} from "./ast-utils.js";

/**
 * The names the CommonJS interop adds to a config, before
 * {@link pickCjsHelperNames} makes them unique to it.
 */
const CJS_HELPER_BASE_NAMES = {
  /** Named export holding the wrapper `module` object a config's CommonJS exports land on. */
  exportsKey: "__vinext_cjs_exports",
  /** Named export holding the wrapper's initial `exports`, to tell whether the config touched it. */
  initialKey: "__vinext_cjs_initial_exports",
  /** Local binding of the wrapper's initial `exports`. */
  initialLocal: "__vinextInitialExports",
  /** Local binding of `node:module`'s `createRequire`. */
  createRequire: "__vinextCreateRequire",
} as const;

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
 * nor one the source binds itself, at its top level or in a nested scope.
 * A direct `eval(…)` call reads every global the source doesn't bind there.
 * `null` when the source doesn't parse: the runner reports its syntax error.
 */
export function readCjsGlobals(source: string, lang: ScriptParserLanguage): Set<string> | null {
  let program: ESTree.Program;
  try {
    program = parseProgram(source, { lang, sourceType: "module" });
  } catch {
    return null;
  }
  const notReads = new Set<ESTree.Node>();
  const reads = new Set<string>();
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
    } else if (node.type === "TSExportAssignment") {
      // TypeScript compiles `export = value` to `module.exports = value`.
      if (!findAstBindingScope(scope, "module")) reads.add("module");
    } else if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "eval"
    ) {
      // A direct eval sees the scope it's called in, so its code may read
      // any global no scope of the source binds there. A module can't bind
      // `eval` itself.
      for (const name of CJS_GLOBAL_NAMES) {
        if (!findAstBindingScope(scope, name)) reads.add(name);
      }
    } else if (
      node.type === "Identifier" &&
      CJS_GLOBAL_NAMES.has(node.name) &&
      !notReads.has(node) &&
      !findAstBindingScope(scope, node.name)
    ) {
      reads.add(node.name);
    }
  });
  return reads;
}

/**
 * Names for the CommonJS interop's helper bindings and sentinel exports that
 * the config's source uses nowhere: no identifier of its program (a binding,
 * a reference or an export name) and no string (an `export { x as "…" }`
 * name) has them, so the interop neither redeclares a binding of the config
 * nor reads one of its exports as a sentinel. Each base name takes the first
 * `_<n>` suffix that clears them all. Source that doesn't parse keeps the
 * base names: the runner reports its syntax error.
 */
export function pickCjsHelperNames(source: string, lang: ScriptParserLanguage): CjsHelperNames {
  const used = new Set<string>();
  try {
    walkAst(parseProgram(source, { lang, sourceType: "module" }), (node) => {
      if (node.type === "Identifier") used.add(node.name);
      else if (node.type === "Literal" && typeof node.value === "string") used.add(node.value);
    });
  } catch {
    // Keep the base names.
  }
  const bases = Object.values(CJS_HELPER_BASE_NAMES);
  let suffix = 0;
  const withSuffix = (base: string) => (suffix === 0 ? base : `${base}_${suffix}`);
  while (bases.some((base) => used.has(withSuffix(base)))) suffix++;
  return {
    exportsKey: withSuffix(CJS_HELPER_BASE_NAMES.exportsKey),
    initialKey: withSuffix(CJS_HELPER_BASE_NAMES.initialKey),
    initialLocal: withSuffix(CJS_HELPER_BASE_NAMES.initialLocal),
    createRequire: withSuffix(CJS_HELPER_BASE_NAMES.createRequire),
  };
}

/**
 * Prepends the CommonJS globals a CommonJS-flavoured TypeScript config reads
 * (`.ts`, `.cts`) to its source, as Turbopack's module pipeline gives such a
 * config a CommonJS module scope. `module` and `exports` share a wrapper
 * object exported under `names.exportsKey`, so every CommonJS export form
 * (`module.exports = …`, `exports.x = …`, `Object.assign(exports, …)`,
 * `Object.defineProperty(module.exports, …)`) lands on it.
 */
function cjsGlobalsInjectorPlugin(configPath: string, names: CjsHelperNames) {
  const normalizedTarget = safeRealpath(path.resolve(configPath));
  return {
    name: "vinext:postcss-config-cjs-globals",
    enforce: "pre" as const,
    transform(code: string, id: string) {
      const idPath = id.startsWith("file://") ? fileURLToPath(id) : id.split("?")[0];
      if (safeRealpath(path.resolve(idPath)) !== normalizedTarget) return null;
      if (!referencesCjsGlobals(code)) return null;
      // A config's own binding of a global's name, at any level, keeps it.
      const reads = readCjsGlobals(code, scriptParserLanguage(normalizedTarget) ?? "ts");
      if (!reads || reads.size === 0) return null;

      const dirname = path.dirname(normalizedTarget);
      const moduleLines =
        reads.has("module") || reads.has("exports")
          ? `const ${names.initialLocal} = {};\n` +
            `export const ${names.exportsKey} = { exports: ${names.initialLocal} };\n` +
            (reads.has("module") ? `const module = ${names.exportsKey};\n` : "") +
            // Writable, as in CommonJS: `exports = module.exports = …`.
            (reads.has("exports") ? `let exports = ${names.initialLocal};\n` : "") +
            `export const ${names.initialKey} = ${names.initialLocal};\n`
          : "";
      // The preamble runs after ESM imports are hoisted.
      const preamble =
        (reads.has("require")
          ? `import { createRequire as ${names.createRequire} } from "node:module";\n` +
            `const require = ${names.createRequire}(${JSON.stringify(path.join(dirname, "package.json"))});\n`
          : "") +
        (reads.has("__filename")
          ? `const __filename = ${JSON.stringify(normalizedTarget)};\n`
          : "") +
        (reads.has("__dirname") ? `const __dirname = ${JSON.stringify(dirname)};\n` : "") +
        moduleLines;
      // A hashbang is only valid at the start of the source.
      const hashbang = HASHBANG_RE.exec(code)?.[0] ?? "";
      return {
        code: hashbang ? `${hashbang}\n${preamble}${code.slice(hashbang.length)}` : preamble + code,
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
  // Read here, so the loader and the injector agree on the names. A config
  // that can't be read fails in the runner, with its own error.
  let configSource = "";
  try {
    configSource = fs.readFileSync(normalizedConfigPath, "utf8");
  } catch {
    // The runner reports it.
  }
  const helperNames = pickCjsHelperNames(
    configSource,
    scriptParserLanguage(normalizedConfigPath) ?? "ts",
  );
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
        },
        load(id: string) {
          if (id !== resolvedVirtualConfigId) return;
          return (
            `import * as configModule from ${JSON.stringify(configPath)};\n` +
            `const cjsModule = configModule[${JSON.stringify(helperNames.exportsKey)}];\n` +
            `const cjsInitial = configModule[${JSON.stringify(helperNames.initialKey)}];\n` +
            `const cjsTouched = cjsModule != null && (cjsModule.exports !== cjsInitial || Reflect.ownKeys(cjsInitial).length > 0);\n` +
            `const cjsExports = cjsTouched ? cjsModule.exports : undefined;\n` +
            `const cjsDefault = (typeof cjsExports === "object" || typeof cjsExports === "function") && cjsExports !== null && cjsExports.__esModule && "default" in cjsExports;\n` +
            `const value = cjsTouched ? (cjsDefault ? cjsExports.default : cjsExports) : "default" in configModule ? configModule.default : configModule;\n` +
            `export default typeof value === "function" ? await value(${options.callArgs}) : value;\n`
          );
        },
      },
      ...(options.injectCjsGlobals ? [cjsGlobalsInjectorPlugin(configPath, helperNames)] : []),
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
