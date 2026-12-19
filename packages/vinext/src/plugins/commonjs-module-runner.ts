import MagicString from "magic-string";
import { parse, type DevEnvironment, type Environment, type ESTree, type Plugin } from "vite";
import type { ssrExportAllKey, ssrModuleExportsKey } from "vite/module-runner";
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
// which importers get, even in a cycle) and by its marker function. Nothing
// in it is ever called, and an ES module can't add itself to it.
const CONVERTED_MODULE_REGISTRY = `globalThis[Symbol.for("vinext.commonjs-module-runner")]`;

// The exports object the module runner passes to every module it evaluates:
// the namespace its importers get. Typed by Vite's public constant without
// loading the runner here.
const SSR_MODULE_EXPORTS_KEY: typeof ssrModuleExportsKey = "__vite_ssr_exports__";

// Picks what `require()` returns from an imported module's namespace, as
// Node's `require` does:
// - a module converted here returns its whole `module.exports`, as it is so
//   far in a cycle. Checked first: its named exports include every key of
//   `module.exports`, which may be `"module.exports"` itself;
// - a namespace with a `"module.exports"` export returns that, as Node's
//   `require(esm)` does and as Node's own namespace of a CommonJS module has
//   it;
// - an ES module that re-exports a converted module with `export *` (and
//   with it, its marker export) returns that module's `module.exports`, as under
//   Node, where `export *` re-exports the `"module.exports"` export of a
//   CommonJS module's namespace;
// - the default of a namespace whose other exports all mirror it (an
//   optimized CommonJS module);
// - anything else returns the namespace.
// Named with a string that isn't an identifier, as Node's own reserved
// `"module.exports"` export is, so no ordinary CommonJS export
// (`exports.name = …`, which the footer re-exports) can collide with it.
// `export *` still re-exports it.
const MARKER_EXPORT = "vinext:commonjs-module-runner";
const MARKER_FUNCTION = "__vinext_commonjs_module_runner_marker";

const cjsInteropHelper = (name: string): string =>
  `function ${name}(m) { const r = ${CONVERTED_MODULE_REGISTRY}; if (r?.has(m)) return r.get(m).exports; if ("module.exports" in m) return m["module.exports"]; const t = r?.get(m[${JSON.stringify(MARKER_EXPORT)}]); if (t) return t.exports; return "default" in m && m.default != null && Object.keys(m).every((k) => k === "default" || m[k] === m.default[k]) ? m.default : m; }`;

/**
 * The export every module converted here ends with; marks it as converted.
 * A function declaration, so it is hoisted: the prelude registers it, with
 * the module's namespace (see {@link CONVERTED_MODULE_REGISTRY}), before the
 * module's code runs. Its identity is all that matters; it is never called.
 */
export const COMMONJS_MODULE_RUNNER_MARKER = `function ${MARKER_FUNCTION}() {}\nexport { ${MARKER_FUNCTION} as ${JSON.stringify(MARKER_EXPORT)} };`;

// The module runner's `export *` helper, in scope of every module it
// evaluates. It re-exports each enumerable key (own or inherited) of an
// object, except `default`, `__esModule` and names already exported, and
// skips primitives, arrays and promises. Typed by Vite's public constant
// without loading the runner here.
const SSR_EXPORT_ALL_KEY: typeof ssrExportAllKey = "__vite_ssr_exportAll__";

// A view of the own property names of `module.exports` that the helper
// enumerates, so a non-enumerable own property
// (`Object.defineProperty(exports, "x", { value })`) is a named export too,
// as in Node and Next.js. Each name reads through to `module.exports`. Empty
// for what the helper skips. A non-enumerable `then` is left out: the module
// runner resolves every namespace through a promise, so a `then` export would
// make it thenable and the import would resolve to whatever `then` gives.
const OWN_PROPERTY_NAMES_VIEW = `((e) => { const v = {}; if (((typeof e === "object" && e !== null) || typeof e === "function") && !Array.isArray(e) && !(e instanceof Promise)) for (const k of Object.getOwnPropertyNames(e)) if (k !== "then") Object.defineProperty(v, k, { enumerable: true, get: () => e[k] }); return v; })(module.exports)`;

const MODULE_RUNNER_FOOTER = `
;${SSR_EXPORT_ALL_KEY}(module.exports);
${SSR_EXPORT_ALL_KEY}(${OWN_PROPERTY_NAMES_VIEW});
export default module.exports;
${COMMONJS_MODULE_RUNNER_MARKER}
`;

// The module's code runs in a function, as Node's CommonJS wrapper runs it:
// its `exports` and `module` are parameters a `var` may redeclare, a
// top-level `return` is legal, and top-level `this` is the exports object.
// Async, so a top-level `require` can await its import in place.
const WRAPPER_START = "await (async function (exports, module) {\n";
const WRAPPER_END = "\n}).call(module.exports, module.exports, module);";

// A hashbang comment runs to the first line terminator.
const HASHBANG_RE = /^#![^\n\r\u2028\u2029]*/;

/**
 * Converts a CommonJS module to ESM for Vite's module runner.
 *
 * The module's code runs in a function with its own `module` and `exports`,
 * called with `this` as the exports object, as Node runs it. Every CommonJS
 * export form works (`module.exports = …`, `module.exports.x = …`,
 * `Object.defineProperty(exports, …)`, top-level `this.x = …`). The default
 * export is `module.exports` itself and its keys, enumerable or not, become
 * named exports, as in Node. `__filename` and `__dirname` are left to
 * `vinext:import-meta-url`.
 *
 * `require(x)` becomes `await import(x)` where it is evaluated outside any
 * nested function, class field initializer or static block, so it runs in place, in
 * order, inside any `try` around it. A `require("x")` inside one of those
 * can't await, so its import is hoisted to the top. A failed hoisted import
 * doesn't fail the module: its error is thrown where the `require` is called,
 * so a guarded optional `require` still falls back. A `require` inside a
 * function whose specifier isn't a static string can't be hoisted out of its
 * scope, so it is left as is and throws `require is not defined` only if it
 * runs.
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
    code.includes(`__cjs_to_esm_hoist${unique}_`)
  ) {
    unique += "$";
  }
  const interop = `__cjs_interop__${unique}`;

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

  let prelude = `const module = { exports: {} };\n(${CONVERTED_MODULE_REGISTRY} ??= new WeakMap()).set(${SSR_MODULE_EXPORTS_KEY}, module).set(${MARKER_FUNCTION}, module);\n`;
  if (changed) prelude += `${cjsInteropHelper(interop)}\n${hoisted.join("")}`;
  prelude += WRAPPER_START;
  // Ahead of a hashbang, the prelude would make it a syntax error.
  const hashbangEnd = HASHBANG_RE.exec(code)?.[0].length ?? 0;
  if (hashbangEnd > 0) output.appendLeft(hashbangEnd, `\n${prelude}`);
  else output.prepend(prelude);
  output.append(WRAPPER_END + MODULE_RUNNER_FOOTER);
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
}): Plugin {
  return {
    name: "vinext:commonjs-module-runner",
    apply: "serve",
    applyToEnvironment: runsOnModuleRunner,
    transform: {
      filter: { code: /\b(?:require|module|exports|this)\b/ },
      async handler(code, id) {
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
        return magicStringTransformResult(transformCommonJsForModuleRunner(code, result.program), {
          source: id,
          hires: "boundary",
        });
      },
    },
  };
}
