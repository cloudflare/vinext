import MagicString from "magic-string";
import { parse, type DevEnvironment, type Environment, type ESTree, type Plugin } from "vite";
import type { ssrExportAllKey, ssrExportNameKey, ssrModuleExportsKey } from "vite/module-runner";
import { stripViteModuleQuery } from "../utils/path.js";
import { findAstBindingScope, isFunctionNode, walkAstScopes } from "./ast-scope.js";
import { forEachAstChild, staticStringValue } from "./ast-utils.js";
import { magicStringTransformResult } from "./transform-result.js";

// Ported from @vitejs/plugin-rsc's `cjs-module-runner-transform`
// (src/transforms/cjs.ts, MIT), which converts CommonJS dependencies for
// Vite's ESM module runner in App Router apps. Pages-only apps don't load
// plugin-rsc, so vinext runs the same conversion for them.

// The module object of every module converted here, in a registry private to
// vinext, keyed by the module's own namespace (the runner's exports object,
// which importers get, even in a cycle). An ES module can't add itself to it.
const CONVERTED_MODULE_REGISTRY = `globalThis[Symbol.for("vinext.commonjs-module-runner")]`;

// The exports object the module runner passes to every module it evaluates:
// the namespace its importers get. Typed by Vite's public constant without
// loading the runner here.
const SSR_MODULE_EXPORTS_KEY: typeof ssrModuleExportsKey = "__vite_ssr_exports__";

// The binding a converted module's `"module.exports"` export reads: its
// `module.exports`, set again once the module's code has run. Extended, like
// the other generated names, until the source doesn't contain it.
const MODULE_EXPORTS_BINDING = "__vinext_commonjs_module_exports";

// Picks what `require()` returns from an imported module's namespace, as
// Node's `require` does:
// - a module converted here returns its whole `module.exports`, as it is so
//   far in a cycle;
// - a namespace with a `"module.exports"` export returns that, as Node's
//   `require(esm)` does. Node's namespace of a CommonJS module has one, and
//   so does every module converted here, so an ES module that re-exports one
//   with `export *` returns its `module.exports`, as under Node;
// - the default of a namespace whose other exports all mirror it (an
//   optimized CommonJS module);
// - anything else returns the namespace.
const cjsInteropHelper = (name: string): string =>
  `function ${name}(m) { const r = ${CONVERTED_MODULE_REGISTRY}; if (r?.has(m)) return r.get(m).exports; if ("module.exports" in m) return m["module.exports"]; return "default" in m && m.default != null && Object.keys(m).every((k) => k === "default" || m[k] === m.default[k]) ? m.default : m; }`;

/**
 * The modules converted here, by environment and id, so the CommonJS
 * transforms after this one (vite-plugin-commonjs) skip them. Tracked by
 * what this plugin did, never by the module's text, which a project file can
 * mimic. Set or cleared on every transform of an id, so an edited file that
 * no longer converts is no longer listed; bounded by the modules transformed.
 */
export type ConvertedCommonJsModules = {
  has: (environment: Environment, id: string) => boolean;
  set: (environment: Environment, id: string, converted: boolean) => void;
};

export function createConvertedCommonJsModules(): ConvertedCommonJsModules {
  const converted = new WeakMap<Environment, Set<string>>();
  return {
    has: (environment, id) => converted.get(environment)?.has(id) === true,
    set(environment, id, isConverted) {
      let ids = converted.get(environment);
      if (!isConverted) {
        ids?.delete(id);
        return;
      }
      if (!ids) converted.set(environment, (ids = new Set()));
      ids.add(id);
    },
  };
}

// The module runner's `export *` helper, in scope of every module it
// evaluates. It re-exports each enumerable key (own or inherited) of an
// object, except `default`, `__esModule` and names already exported, and
// skips primitives, arrays and promises. Typed by Vite's public constant
// without loading the runner here.
const SSR_EXPORT_ALL_KEY: typeof ssrExportAllKey = "__vite_ssr_exportAll__";

// The module runner's named-export helper, in scope of every module it
// evaluates: it defines an export on the module's namespace as a getter.
const SSR_EXPORT_NAME_KEY: typeof ssrExportNameKey = "__vite_ssr_exportName__";

// A view of the own property names of `module.exports` that the helper
// enumerates, so a non-enumerable own property
// (`Object.defineProperty(exports, "x", { value })`) is a named export too,
// as in Node and Next.js. Each name reads through to `module.exports`. Empty
// for what the helper skips. A non-enumerable `then` is left out: the module
// runner resolves every namespace through a promise, so a `then` export would
// make it thenable and the import would resolve to whatever `then` gives.
const OWN_PROPERTY_NAMES_VIEW = `((e) => { const v = {}; if (((typeof e === "object" && e !== null) || typeof e === "function") && !Array.isArray(e) && !(e instanceof Promise)) for (const k of Object.getOwnPropertyNames(e)) if (k !== "then") Object.defineProperty(v, k, { enumerable: true, get: () => e[k] }); return v; })(module.exports)`;

// The default export, as Next.js's bundlers give it to a page's default
// import: `module.exports` itself, or its `default` when it is marked
// `__esModule` and has one (a Babel- or TypeScript-compiled module). Ported
// from Turbopack's `esmImport`, which calls `interopEsm(raw, ns,
// raw.__esModule)` (turbopack-ecmascript-runtime, shared/runtime/runtime-utils.ts):
// it keeps a `default` key, own or inherited, only for an `__esModule` module,
// through a getter (`createGetter(raw, key)`). So it is a getter here too, read
// only when an importer reads the default: a getter-backed `default` isn't
// invoked while the module initializes, or for a named-only import, and a
// later change to it shows through. Registered ahead of the module's code, so
// an ES module that imports it back while it runs (a cycle through `require`)
// reads the default set so far.
const DEFAULT_EXPORT = `((e) => ((typeof e === "object" && e !== null) || typeof e === "function") && e.__esModule && "default" in e ? e.default : e)(module.exports)`;

// The module also exports its whole `module.exports` under the name
// `"module.exports"`, as Node's own namespace of a CommonJS module has it.
// Node reserves that name, so a `module.exports` key of the same name isn't a
// named export there either; no other name is taken from the module's own
// exports.
const moduleRunnerFooter = (moduleExportsBinding: string): string => `
;${moduleExportsBinding} = module.exports;
${SSR_EXPORT_ALL_KEY}(module.exports);
${SSR_EXPORT_ALL_KEY}(${OWN_PROPERTY_NAMES_VIEW});
export { ${moduleExportsBinding} as "module.exports" };
`;

// The `require` a converted module sees, so feature detection
// (`typeof require === "function"`) takes the branch it takes under Node and
// Next.js. Every `require()` the transform can turn into an import no longer
// calls it. It throws only for one it can't (a non-literal specifier inside a
// function), which can't load a module synchronously.
const REQUIRE_FACADE = `function require(id) { throw new Error("Cannot require(" + JSON.stringify(id) + ") synchronously in Vite's module runner: vinext converts a require() inside a function to an import only when its specifier is a string literal."); }`;

// The module's code runs in a function, as Node's CommonJS wrapper runs it:
// its `exports`, `require` and `module` are parameters a `var` may redeclare
// (keeping their values), a top-level `return` is legal, and top-level `this`
// is the exports object. Async, so a top-level `require` can await its import
// in place.
const WRAPPER_START = "await (async function (exports, require, module) {\n";
const WRAPPER_END = `\n}).call(module.exports, module.exports, ${REQUIRE_FACADE}, module);`;

// A hashbang comment runs to the first line terminator.
const HASHBANG_RE = /^#![^\n\r\u2028\u2029]*/;

/**
 * Converts a CommonJS module to ESM for Vite's module runner.
 *
 * The module's code runs in a function with its own `module` and `exports`,
 * called with `this` as the exports object, as Node runs it. Every CommonJS
 * export form works (`module.exports = …`, `module.exports.x = …`,
 * `Object.defineProperty(exports, …)`, top-level `this.x = …`). The default
 * export is `module.exports` itself (its `default` when it is marked
 * `__esModule`, as Next.js's bundlers give it) and its keys, enumerable or
 * not, become named exports. `__filename` and `__dirname` are left to
 * `vinext:import-meta-url`.
 *
 * `require(x)` becomes `await import(x)` where it is evaluated outside any
 * nested function, class field initializer or static block, so it runs in place, in
 * order, inside any `try` around it. A `require("x")` inside one of those
 * can't await, so its import is hoisted to the top. A failed hoisted import
 * doesn't fail the module: its error is thrown where the `require` is called,
 * so a guarded optional `require` still falls back. A `require` inside a
 * function whose specifier isn't a static string can't be hoisted out of its
 * scope, so it is left as is and throws only if it runs. `require` itself is
 * a function, so `typeof require` is `"function"`, as under Node.
 */
function transformCommonJsForModuleRunner(code: string, ast: ESTree.Program): MagicString {
  const requireCalls = new Set<ESTree.Node>();
  walkAstScopes(ast, (node, scope) => {
    if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "require" &&
      node.arguments.length === 1 &&
      findAstBindingScope(scope, "require") === null
    ) {
      requireCalls.add(node);
    }
  });

  // Generated names that no identifier in the source can shadow: extended
  // until the source doesn't contain them at all.
  let unique = "";
  while (
    code.includes(`__cjs_interop__${unique}`) ||
    code.includes(`__cjs_to_esm_hoist${unique}_`) ||
    code.includes(`${MODULE_EXPORTS_BINDING}${unique}`)
  ) {
    unique += "$";
  }
  const interop = `__cjs_interop__${unique}`;
  const moduleExportsBinding = `${MODULE_EXPORTS_BINDING}${unique}`;

  const output = new MagicString(code);
  const hoisted: string[] = [];
  let changed = false;
  // `topLevel`: evaluated in the module's own scope, where the async wrapper
  // makes `await` legal. Functions, class field initializers and static
  // blocks are scopes of their own.
  const visit = (node: ESTree.Node, topLevel: boolean): void => {
    if (requireCalls.has(node)) {
      const call = node as ESTree.CallExpression;
      const argument = call.arguments[0];
      if (!topLevel && staticStringValue(argument) !== null) {
        const name = `__cjs_to_esm_hoist${unique}_${hoisted.length}`;
        const specifier = code.slice(argument.start, argument.end);
        hoisted.push(
          `const ${name} = await import(${specifier}).then((m) => () => ${interop}(m), (e) => () => { throw e; });\n`,
        );
        output.overwrite(call.start, call.end, `${name}()`);
        changed = true;
        return;
      }
      if (topLevel) {
        // Rewrite all of the call around its argument, so punctuation between
        // the callee and the argument (`(require)(x)`, `require?.(x)`, a
        // trailing comma) doesn't end up in the output.
        output.overwrite(call.start, argument.start, `(${interop}(await import(`);
        output.overwrite(argument.end, call.end, ")))");
        changed = true;
      }
      visit(argument, topLevel);
      return;
    }
    if (isFunctionNode(node) || node.type === "StaticBlock") {
      forEachAstChild(node, (child) => visit(child, false));
      return;
    }
    if (node.type === "PropertyDefinition" || node.type === "AccessorProperty") {
      forEachAstChild(node, (child) => visit(child, child === node.value ? false : topLevel));
      return;
    }
    forEachAstChild(node, (child) => visit(child, topLevel));
  };
  for (const statement of ast.body) visit(statement, true);

  let prelude = `const module = { exports: {} };\nvar ${moduleExportsBinding} = module.exports;\n(${CONVERTED_MODULE_REGISTRY} ??= new WeakMap()).set(${SSR_MODULE_EXPORTS_KEY}, module);\n${SSR_EXPORT_NAME_KEY}("default", () => ${DEFAULT_EXPORT});\n`;
  if (changed) prelude += `${cjsInteropHelper(interop)}\n${hoisted.join("")}`;
  prelude += WRAPPER_START;
  // Ahead of a hashbang, the prelude would make it a syntax error.
  const hashbangEnd = HASHBANG_RE.exec(code)?.[0].length ?? 0;
  if (hashbangEnd > 0) output.appendLeft(hashbangEnd, `\n${prelude}`);
  else output.prepend(prelude);
  output.append(WRAPPER_END + moduleRunnerFooter(moduleExportsBinding));
  return output;
}

/**
 * Whether `environment` is a server environment that runs on Vite's module
 * runner in dev, where `module`, `exports` and `require` don't exist.
 */
export function runsOnModuleRunner(environment: Pick<Environment, "config">): boolean {
  return environment.config.consumer === "server" && environment.config.dev.moduleRunnerTransform;
}

/**
 * Converts CommonJS dependency files in dev server environments that run on
 * Vite's module runner (see {@link runsOnModuleRunner}).
 *
 * `shouldConvert` decides which files may be: CommonJS dependencies by Node's
 * package-scope rules. Of those, a file is converted only when it parses as
 * CommonJS: an old-style `module` entry (ESM in a package without
 * `"type": "module"`) stays ESM, as Node's syntax detection treats it.
 */
export function createCommonJsModuleRunnerPlugin(options: {
  shouldConvert: (environment: Environment, id: string) => boolean;
  converted: ConvertedCommonJsModules;
}): Plugin {
  return {
    name: "vinext:commonjs-module-runner",
    apply: "serve",
    applyToEnvironment: runsOnModuleRunner,
    transform: {
      // Every module vite-plugin-commonjs may see after it
      // (COMMONJS_SYNTAX_CODE_FILTER) reaches the handler, so its entry in
      // `converted` is set or cleared on each transform: `\u` admits
      // identifiers written with unicode escapes (`\u006dodule.exports`).
      filter: { code: { include: [/\b(?:require|module|exports|this)\b/, "\\u"] } },
      async handler(code, id) {
        options.converted.set(this.environment, id, false);
        // The dependency optimizer's output is ESM already.
        if ((this.environment as DevEnvironment).depsOptimizer?.isOptimizedDepFile(id)) {
          return null;
        }
        if (!options.shouldConvert(this.environment, id)) return null;
        const lang = /\.[cm]?ts$/i.test(stripViteModuleQuery(id)) ? "ts" : "js";
        // CommonJS grammar: a top-level `return` parses, ESM syntax doesn't.
        const result = await parse("file.js", code, {
          lang,
          sourceType: "commonjs",
          preserveParens: false,
        });
        if (result.errors.length > 0) return null;
        options.converted.set(this.environment, id, true);
        return magicStringTransformResult(transformCommonJsForModuleRunner(code, result.program), {
          source: id,
          hires: "boundary",
        });
      },
    },
  };
}
