import MagicString from "magic-string";
import { parse, type DevEnvironment, type Environment, type ESTree, type Plugin } from "vite";
import type { ssrExportAllKey } from "vite/module-runner";
import { stripViteModuleQuery } from "../utils/path.js";
import { findAstBindingScope, isFunctionNode, walkAstScopes } from "./ast-scope.js";
import { forEachAstChild, staticStringValue } from "./ast-utils.js";
import { magicStringTransformResult } from "./transform-result.js";

// Ported from @vitejs/plugin-rsc's `cjs-module-runner-transform`
// (src/transforms/cjs.ts, MIT), which converts CommonJS dependencies for
// Vite's ESM module runner in App Router apps. Pages-only apps don't load
// plugin-rsc, so vinext runs the same conversion for them.

// Picks what `require()` returns from an imported module's namespace: a module
// converted here returns its `module.exports` (its default export), and so
// does a namespace whose named exports all mirror its default (an optimized or
// externalized CommonJS module). Anything else returns the namespace, as
// `require(esm)` does.
const CJS_INTEROP_HELPER =
  'function __cjs_interop__(m) { return m.__cjs_module_runner_transform || "default" in m && Object.keys(m).every((k) => k === "default" || m[k] === m.default[k]) ? m.default : m; }';

/** The export every module converted here ends with; marks it as converted. */
export const COMMONJS_MODULE_RUNNER_MARKER = "export const __cjs_module_runner_transform = true;";

// The module runner's `export *` helper, in scope of every module it
// evaluates. It re-exports each enumerable key of `module.exports` except
// `default` and names already exported. Typed by Vite's public constant
// without loading the runner here.
const SSR_EXPORT_ALL_KEY: typeof ssrExportAllKey = "__vite_ssr_exportAll__";

const MODULE_RUNNER_FOOTER = `
;${SSR_EXPORT_ALL_KEY}(module.exports);
export default module.exports;
${COMMONJS_MODULE_RUNNER_MARKER}
`;

// What top-level `this` becomes: the exports object Node binds it to. A
// binding of its own, so a local named `exports` can't shadow it.
const MODULE_THIS = "__cjs_module_this__";

// A hashbang comment runs to the first line terminator.
const HASHBANG_RE = /^#![^\n\r\u2028\u2029]*/;

/**
 * Converts a CommonJS module to ESM for Vite's module runner.
 *
 * The module gets its own `module` and `exports` bindings, so every CommonJS
 * export form works (`module.exports = …`, `module.exports.x = …`,
 * `Object.defineProperty(exports, …)`). The default export is `module.exports`
 * itself and its keys become named exports, as in Node. `__filename` and
 * `__dirname` are left to `vinext:import-meta-url`.
 *
 * Top-level `this` (also inside arrow functions) is the initial `exports`
 * object, as Node binds it.
 *
 * `require(x)` becomes `await import(x)` where it is evaluated outside any
 * function, class field initializer or static block, so it runs in place, in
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

  const output = new MagicString(code);
  const hoisted: string[] = [];
  let changed = false;
  let rewroteThis = false;
  // `topLevel`: evaluated in the module's own scope, where `await` is legal.
  // `thisIsExports`: `this` is the module's, the exports object. Functions,
  // class field initializers and static blocks are scopes of their own for
  // both, except that an arrow function keeps the `this` around it.
  const visit = (node: ESTree.Node, topLevel: boolean, thisIsExports: boolean): void => {
    if (requireCalls.has(node)) {
      const call = node as ESTree.CallExpression;
      const argument = call.arguments[0];
      if (!topLevel && staticStringValue(argument) !== null) {
        const name = `__cjs_to_esm_hoist_${hoisted.length}`;
        const specifier = code.slice(argument.start, argument.end);
        hoisted.push(
          `const ${name} = await import(${specifier}).then((m) => () => __cjs_interop__(m), (e) => () => { throw e; });\n`,
        );
        output.overwrite(call.start, call.end, `${name}()`);
        changed = true;
        return;
      }
      if (topLevel) {
        output.overwrite(call.start, call.callee.end, "(__cjs_interop__(await import");
        output.appendRight(call.end, "))");
        changed = true;
      }
      visit(argument, topLevel, thisIsExports);
      return;
    }
    if (node.type === "ThisExpression") {
      if (thisIsExports) {
        output.overwrite(node.start, node.end, MODULE_THIS);
        rewroteThis = true;
      }
      return;
    }
    if (isFunctionNode(node)) {
      const arrow = node.type === "ArrowFunctionExpression";
      forEachAstChild(node, (child) => visit(child, false, arrow && thisIsExports));
      return;
    }
    if (node.type === "StaticBlock") {
      forEachAstChild(node, (child) => visit(child, false, false));
      return;
    }
    if (node.type === "PropertyDefinition" || node.type === "AccessorProperty") {
      forEachAstChild(node, (child) =>
        child === node.value ? visit(child, false, false) : visit(child, topLevel, thisIsExports),
      );
      return;
    }
    forEachAstChild(node, (child) => visit(child, topLevel, thisIsExports));
  };
  for (const statement of ast.body) visit(statement, true, true);

  let prelude = "let exports = {}; const module = { exports };\n";
  if (rewroteThis) prelude += `const ${MODULE_THIS} = exports;\n`;
  if (changed) prelude += `${CJS_INTEROP_HELPER}\n${hoisted.join("")}`;
  // Ahead of a hashbang, the prelude would make it a syntax error.
  const hashbangEnd = HASHBANG_RE.exec(code)?.[0].length ?? 0;
  if (hashbangEnd > 0) output.appendLeft(hashbangEnd, `\n${prelude}`);
  else output.prepend(prelude);
  output.append(MODULE_RUNNER_FOOTER);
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
 * package-scope rules. Of those, a file is converted only when it has no ESM
 * syntax: an old-style `module` entry (ESM in a package without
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
        const result = await parse("file.js", code, { lang, preserveParens: false });
        if (result.errors.length > 0 || result.module.hasModuleSyntax) return null;
        return magicStringTransformResult(transformCommonJsForModuleRunner(code, result.program), {
          source: id,
          hires: "boundary",
        });
      },
    },
  };
}
