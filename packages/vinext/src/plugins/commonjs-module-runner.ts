import MagicString from "magic-string";
import { parse, type DevEnvironment, type ESTree, type Plugin } from "vite";
import type { ssrExportAllKey } from "vite/module-runner";
import { stripViteModuleQuery } from "../utils/path.js";
import { findAstBindingScope, isFunctionNode, walkAstScopes } from "./ast-scope.js";
import { forEachAstChild } from "./ast-utils.js";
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

/**
 * Converts a CommonJS module to ESM for Vite's module runner.
 *
 * The module gets its own `module` and `exports` bindings, so every CommonJS
 * export form works (`module.exports = …`, `module.exports.x = …`,
 * `Object.defineProperty(exports, …)`). The default export is `module.exports`
 * itself and its keys become named exports, as in Node. `require(x)` becomes
 * `await import(x)`, hoisted to the top when it is inside a function.
 * `__filename` and `__dirname` are left to `vinext:import-meta-url`.
 */
export function transformCommonJsForModuleRunner(code: string, ast: ESTree.Program): MagicString {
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
  const visit = (node: ESTree.Node, inFunction: boolean): void => {
    if (requireCalls.has(node)) {
      const call = node as ESTree.CallExpression;
      if (inFunction) {
        const name = `__cjs_to_esm_hoist_${hoisted.length}`;
        const specifier = code.slice(call.arguments[0].start, call.arguments[0].end);
        hoisted.push(`const ${name} = __cjs_interop__(await import(${specifier}));\n`);
        output.overwrite(call.start, call.end, name);
      } else {
        output.overwrite(call.start, call.callee.end, "(__cjs_interop__(await import");
        output.appendRight(call.end, "))");
      }
      return;
    }
    const nested = inFunction || isFunctionNode(node);
    forEachAstChild(node, (child) => visit(child, nested));
  };
  for (const statement of ast.body) visit(statement, false);

  if (requireCalls.size > 0) output.prepend(`${CJS_INTEROP_HELPER}\n${hoisted.join("")}`);
  output.prepend("let exports = {}; const module = { exports };\n");
  output.append(MODULE_RUNNER_FOOTER);
  return output;
}

/**
 * Converts CommonJS dependency files in dev server environments that run on
 * Vite's module runner, where `module`, `exports` and `require` don't exist.
 *
 * A file qualifies when it is CommonJS by Node's package-scope rules and has
 * no ESM syntax: an old-style `module` entry (ESM in a package without
 * `"type": "module"`) stays ESM, as Node's syntax detection treats it.
 */
export function createCommonJsModuleRunnerPlugin(options: {
  /** Whether the app needs it (App Router apps get plugin-rsc's). */
  isEnabled: () => boolean;
  /** Whether `id` is a dependency file Node loads as CommonJS. */
  isCommonJsDependencyId: (id: string) => boolean;
}): Plugin {
  return {
    name: "vinext:commonjs-module-runner",
    apply: "serve",
    applyToEnvironment: (environment) =>
      environment.config.consumer === "server" && environment.config.dev.moduleRunnerTransform,
    transform: {
      filter: { code: /\b(?:require|module|exports)\b/ },
      async handler(code, id) {
        if (!options.isEnabled()) return null;
        // The dependency optimizer's output is ESM already.
        if ((this.environment as DevEnvironment).depsOptimizer?.isOptimizedDepFile(id)) {
          return null;
        }
        if (!options.isCommonJsDependencyId(id)) return null;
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
