import MagicString from "magic-string";
import { readFile } from "node:fs/promises";
import path from "pathslash";
import { createIdResolver, type Environment, type ESTree, type Plugin } from "vite";
import {
  collectBindingNames,
  forEachAstChild,
  isIdentifierNamed,
  parseProgram,
  SCRIPT_MODULE_ID_RE,
  scriptParserLanguage,
  staticStringValue,
  unwrapExpression,
} from "./ast-utils.js";
import {
  collectDirectScopeBindings,
  collectLoopScopeBindings,
  collectSwitchScopeBindings,
  collectVarScopeBindings,
  createAstScope,
  hasAstBinding,
  isFunctionNode,
  type AstScope,
} from "./ast-scope.js";
import {
  hoistsRequireArguments,
  isLazyRequireCall,
  lazyScopeOf,
  requirePlaceholder,
} from "./commonjs-lazy-require.js";
import { magicStringTransformResult } from "./transform-result.js";
import { stripViteModuleQuery } from "../utils/path.js";

// A call of `require`, plain, parenthesized (`(require)(x)`) or optional
// (`require?.(x)`): the forms vinext:commonjs-module-runner converts.
const LITERAL_REQUIRE_RE = /\brequire\b[\s)]*(?:\?\.\s*)?\(/;
const CONDITIONAL_REQUIRE_SCRIPT_ID_RE = /\.vinext-require\.(?:js|jsx|ts|tsx)$/i;
type LiteralRequire = {
  argument: ESTree.Node;
  specifier: string;
};

type SyntheticModuleType = "js" | "jsx" | "json" | "ts" | "tsx";

export function isConditionalRequireScriptModuleId(id: string): boolean {
  return CONDITIONAL_REQUIRE_SCRIPT_ID_RE.test(stripViteModuleQuery(id));
}

type ConditionalRequireTarget = { file: string; moduleType: SyntheticModuleType };

/**
 * The synthetic `require`-condition ids vinext:require-condition-resolution
 * creates, each with the file it loads. Shared with the plugins that need a
 * synthetic module's identity and format, so they recognise only ids this
 * registry handed out, never a real file whose name ends the same way.
 */
export type ConditionalRequireTargets = {
  get: (id: string) => ConditionalRequireTarget | undefined;
  set: (id: string, target: ConditionalRequireTarget) => void;
  /** The file a registered synthetic id loads, or undefined for any other id. */
  targetFile: (id: string) => string | undefined;
};

export function createConditionalRequireTargets(): ConditionalRequireTargets {
  // Keyed by the synthetic id, which is the query-free resolved file path plus
  // a suffix, so bounded by the distinct conditional package targets seen by
  // the app.
  const targets = new Map<string, ConditionalRequireTarget>();
  return {
    get: (id) => targets.get(id),
    set: (id, target) => void targets.set(id, target),
    targetFile: (id) => targets.get(stripViteModuleQuery(id))?.file,
  };
}

// Vite's resolver reports a package whose exports map doesn't export the
// subpath under the `require` conditions with one of these messages. Node's
// `require` throws ERR_PACKAGE_PATH_NOT_EXPORTED for it.
const PACKAGE_PATH_NOT_EXPORTED_RE =
  /\bis not exported under\b|^(?:Missing|No known conditions for) "/;
// It reports a `#` key its package's imports map doesn't define under the
// `require` conditions in the same form, naming the `#` key, for which Node
// throws ERR_PACKAGE_IMPORT_NOT_DEFINED. An imports entry that resolves to a
// package whose exports map then fails names that package's own subpath
// (`"."`, `"./x"`), an ERR_PACKAGE_PATH_NOT_EXPORTED.
const PACKAGE_IMPORT_NOT_DEFINED_RE = /^(?:Missing|No known conditions for) "#/;

/** The Node error code for a `require` resolution failure Vite reported. */
function nodeResolutionErrorCode(message: string): string | undefined {
  if (PACKAGE_IMPORT_NOT_DEFINED_RE.test(message)) return "ERR_PACKAGE_IMPORT_NOT_DEFINED";
  if (PACKAGE_PATH_NOT_EXPORTED_RE.test(message)) return "ERR_PACKAGE_PATH_NOT_EXPORTED";
  return undefined;
}

function syntheticModuleType(id: string): SyntheticModuleType {
  const extension = path.extname(stripViteModuleQuery(id)).toLowerCase();
  if (extension === ".json") return "json";
  if (extension === ".jsx") return "jsx";
  if (extension === ".tsx") return "tsx";
  if (extension === ".ts" || extension === ".mts" || extension === ".cts") return "ts";
  return "js";
}

function literalString(value: ESTree.Node | null | undefined): string | null {
  const node = unwrapExpression(value);
  return staticStringValue(node);
}

function isPackageSpecifier(specifier: string): boolean {
  return (
    specifier.startsWith("#") ||
    (!specifier.startsWith(".") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("\\") &&
      !/^[a-z][a-z\d+.-]*:/i.test(specifier))
  );
}

function collectLiteralRequires(
  code: string,
  id: string,
  skipFunctionScoped: boolean,
): LiteralRequire[] {
  const lang = scriptParserLanguage(id) ?? "jsx";
  let ast: ESTree.Program;
  try {
    ast = parseProgram(code, { lang });
  } catch {
    // CommonJS grammar admits what a CommonJS file may have and ESM may not,
    // such as a top-level `return`, as vinext:commonjs-module-runner parses it.
    try {
      ast = parseProgram(code, { lang, sourceType: "commonjs" });
    } catch {
      return [];
    }
  }

  const root = ast;
  const requires: LiteralRequire[] = [];
  // How many calls `hoistsRequireArguments` accepts enclose the node visited.
  let hoistedCallDepth = 0;
  const rootScope = createAstScope(null);
  collectDirectScopeBindings(root, rootScope);
  collectVarScopeBindings(root, rootScope);

  function visit(node: ESTree.Node, parentScope: AstScope, inFunction = false): void {
    let scope = parentScope;
    if (isFunctionNode(node)) {
      const parameterScope = createAstScope(parentScope);
      collectBindingNames(node.id, parameterScope.bindings);
      for (const parameter of node.params) {
        collectBindingNames(parameter, parameterScope.bindings);
        visit(parameter, parameterScope, true);
      }

      const body = node.body;
      if (body) {
        const bodyScope = createAstScope(parameterScope);
        collectDirectScopeBindings(body, bodyScope);
        collectVarScopeBindings(body, bodyScope);
        if (body.type === "BlockStatement") {
          for (const statement of body.body) visit(statement, bodyScope, true);
        } else {
          visit(body, bodyScope, true);
        }
      }
      return;
    }

    if (node.type === "SwitchStatement") {
      visit(node.discriminant, parentScope, inFunction);
      const switchScope = createAstScope(parentScope);
      collectSwitchScopeBindings(node, switchScope);
      for (const switchCase of node.cases) visit(switchCase, switchScope, inFunction);
      return;
    }

    if (
      node.type === "BlockStatement" ||
      node.type === "StaticBlock" ||
      node.type === "TSModuleBlock"
    ) {
      scope = createAstScope(parentScope);
      collectDirectScopeBindings(node, scope);
      if (node.type === "StaticBlock" || node.type === "TSModuleBlock") {
        collectVarScopeBindings(node, scope);
      }
    } else if (node.type === "CatchClause") {
      scope = createAstScope(parentScope);
      collectBindingNames(node.param, scope.bindings);
    } else if (
      node.type === "ForStatement" ||
      node.type === "ForInStatement" ||
      node.type === "ForOfStatement"
    ) {
      scope = createAstScope(parentScope);
      collectLoopScopeBindings(node, scope);
    } else if (node.type === "ClassExpression" && node.id) {
      scope = createAstScope(parentScope);
      collectBindingNames(node.id, scope.bindings);
    }

    if (node.type === "PropertyDefinition" || node.type === "AccessorProperty") {
      // An instance field's initializer runs on instantiation, like a function.
      const lazy = lazyScopeOf(node);
      forEachAstChild(node, (child) => visit(child, scope, inFunction || child === lazy));
      return;
    }

    if (node.type === "CallExpression") {
      // The CommonJS transform hides this call from its hoist, and the
      // bundler resolves it under the `require` conditions itself.
      if (skipFunctionScoped && hoistedCallDepth === 0 && inFunction && isLazyRequireCall(node)) {
        return;
      }
      // vite-plugin-commonjs hoists this call with every call in its
      // arguments, even in a function there, so the CommonJS transform
      // doesn't hide them.
      if (hoistsRequireArguments(node)) {
        hoistedCallDepth++;
        forEachAstChild(node, (child) => visit(child, scope, inFunction));
        hoistedCallDepth--;
        return;
      }
      const callee = unwrapExpression(node.callee);
      const args = node.arguments;
      const argument = unwrapExpression(args[0]);
      const specifier = literalString(argument);
      if (
        isIdentifierNamed(callee, "require") &&
        !hasAstBinding(scope, "require") &&
        args.length === 1 &&
        argument &&
        specifier !== null &&
        isPackageSpecifier(specifier)
      ) {
        requires.push({ argument, specifier });
        return;
      }
    }

    forEachAstChild(node, (child) => visit(child, scope, inFunction));
  }

  for (const statement of root.body) visit(statement, rootScope);
  return requires;
}

/**
 * Resolve literal package `require()` calls while Vite still knows they are
 * CommonJS references. `vite-plugin-commonjs` subsequently hoists each call
 * (in a build, each call outside a function) into a static import
 * (`vinext:commonjs-module-runner` into an `import()`);
 * without this pre-resolution, Vite sees an
 * `import-statement` and selects the package's `import` export condition. Use
 * Vite's explicit `isRequire` resolver because the dev plugin container does
 * not preserve a synthetic `kind: "require-call"` passed through `this.resolve`.
 */
type IdResolverFactory = typeof createIdResolver;
type CommonJsTransformFilter = (id: string, environment: Environment) => boolean | undefined;

export function createRequireConditionResolutionPlugin(
  createResolver: IdResolverFactory = createIdResolver,
  commonjsTransformFilter?: CommonJsTransformFilter,
  // Vite reuses this plugin instance across its RSC, SSR, and client
  // environments, so the synthetic identity has to resolve in each graph.
  virtualTargets: ConditionalRequireTargets = createConditionalRequireTargets(),
  // Modules whose failing `require()` resolutions are deferred to where the
  // call runs (see `failedRequires`). In any other module a resolution error
  // fails the transform.
  defersResolutionErrors: (id: string, environment: Environment) => boolean = () => false,
  // Modules whose `require()` calls inside functions the CommonJS transform
  // leaves to the bundler (see `hideFunctionScopedRequires`), which resolves
  // them under the `require` conditions itself.
  leavesFunctionScopedRequires: (id: string, environment: Environment) => boolean = () => false,
): Plugin {
  // A `require()` that Node would reject (an exports map without a `require`
  // condition) points at a module that throws the resolution error when it is
  // evaluated, so the error surfaces where the `require()` runs and a `try`
  // around it can catch it. The id is opaque and ends in `.js`, whatever the
  // specifier's extension, so the module is always evaluated as JavaScript
  // (a `.css` id would go through Vite's CSS pipeline instead). One per
  // importer and specifier, so bounded by the app's failing requires.
  const failedRequires = new Map<string, { message: string; code: string | undefined }>();
  const failedRequireIds = new Map<string, string>();
  let resolveImport: ReturnType<IdResolverFactory> | undefined;
  let resolveRequire: ReturnType<IdResolverFactory> | undefined;

  return {
    name: "vinext:require-condition-resolution",
    enforce: "pre",
    configResolved(config) {
      resolveImport = createResolver(config, { isRequire: false });
      resolveRequire = createResolver(config, { isRequire: true });
    },
    resolveId(source) {
      if (virtualTargets.get(source) || failedRequires.has(source)) return source;
    },
    async load(id) {
      const failure = failedRequires.get(id);
      if (failure) {
        const code = failure.code ? `error.code = ${JSON.stringify(failure.code)};\n` : "";
        // Node throws ERR_PACKAGE_IMPORT_NOT_DEFINED as a TypeError, and
        // ERR_PACKAGE_PATH_NOT_EXPORTED as a plain Error.
        const errorClass =
          failure.code === "ERR_PACKAGE_IMPORT_NOT_DEFINED" ? "TypeError" : "Error";
        return {
          code: `const error = new ${errorClass}(${JSON.stringify(failure.message)});\n${code}throw error;\n`,
          moduleType: "js",
        };
      }
      const target = virtualTargets.get(id);
      if (!target) return;
      this.addWatchFile(target.file);
      try {
        return {
          code: await readFile(target.file, "utf8"),
          moduleType: target.moduleType,
        };
      } catch (error) {
        const code =
          typeof error === "object" && error !== null && "code" in error
            ? Reflect.get(error, "code")
            : undefined;
        // Match Vite's filesystem loader: allow the normal load pipeline to
        // produce its contextual missing-file error for stale or proxy ids.
        if (code === "ENOENT" || code === "EISDIR") return;
        throw error;
      }
    },
    transform: {
      filter: { id: SCRIPT_MODULE_ID_RE, code: LITERAL_REQUIRE_RE },
      async handler(code, id) {
        const cleanId = stripViteModuleQuery(id);
        const commonjsDisposition = commonjsTransformFilter?.(cleanId, this.environment);
        // Only pre-resolve calls that the following CommonJS transforms
        // (vite-plugin-commonjs, vinext:commonjs-module-runner) will turn into
        // imports. Ordinary dependencies and project
        // .cjs/.cts files are left to Vite/Rolldown, which already preserves
        // require conditions. Synthetic targets return true from the shared
        // filter so their nested conditional requires still recurse.
        if (
          commonjsDisposition === false ||
          (commonjsDisposition !== true && cleanId.includes("node_modules"))
        ) {
          return null;
        }
        const requires = collectLiteralRequires(
          code,
          id,
          // `hideFunctionScopedRequires` hides exactly these calls, given a
          // free placeholder.
          leavesFunctionScopedRequires(cleanId, this.environment) &&
            requirePlaceholder(code) !== null,
        );
        if (requires.length === 0 || !resolveImport || !resolveRequire) return null;

        const defersErrors = defersResolutionErrors(cleanId, this.environment);
        const output = new MagicString(code);
        let changed = false;
        // Synthetic script modules intentionally pass through this transform
        // again so nested package require() calls retain their own conditions.
        for (const { argument, specifier } of requires) {
          // Where errors are deferred, an import branch that doesn't resolve
          // is absent: an exports map with only a `require` condition throws
          // on the import side. A require-side error stays an error where the
          // `require()` runs, as Node's `require` throws, rather than falling
          // back to the import branch.
          const [requireResult, importResolution] = await Promise.all([
            defersErrors
              ? resolveRequire(this.environment, specifier, id).then(
                  (resolved) => ({ resolved }),
                  (error: unknown) => ({ error }),
                )
              : resolveRequire(this.environment, specifier, id).then((resolved) => ({ resolved })),
            defersErrors
              ? resolveImport(this.environment, specifier, id).catch(() => undefined)
              : resolveImport(this.environment, specifier, id),
          ]);
          if ("error" in requireResult) {
            const { error } = requireResult;
            const failureKey = `${cleanId}\0${specifier}`;
            let failureId = failedRequireIds.get(failureKey);
            if (failureId === undefined) {
              failureId = `\0vinext-require-error:${failedRequireIds.size}.js`;
              failedRequireIds.set(failureKey, failureId);
            }
            const message = error instanceof Error ? error.message : String(error);
            failedRequires.set(failureId, { message, code: nodeResolutionErrorCode(message) });
            output.overwrite(argument.start, argument.end, JSON.stringify(failureId));
            changed = true;
            continue;
          }
          const requireResolution = requireResult.resolved;
          if (
            !requireResolution ||
            requireResolution === specifier ||
            !path.isAbsolute(stripViteModuleQuery(requireResolution))
          ) {
            continue;
          }
          const requirePath = stripViteModuleQuery(requireResolution);
          const importPath = importResolution
            ? stripViteModuleQuery(importResolution)
            : importResolution;
          if (requirePath === importPath) continue;

          const moduleType = syntheticModuleType(requirePath);
          const virtualId = `${requirePath}.vinext-require.${moduleType}`;
          virtualTargets.set(virtualId, { file: requirePath, moduleType });
          output.overwrite(argument.start, argument.end, JSON.stringify(virtualId));
          changed = true;
        }
        if (!changed) return null;
        return magicStringTransformResult(output, { hires: "boundary", source: id });
      },
    },
  };
}
