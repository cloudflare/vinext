import MagicString from "magic-string";
import { readFile } from "node:fs/promises";
import path from "pathslash";
import {
  createIdResolver,
  type DevEnvironment,
  type Environment,
  type ESTree,
  type Plugin,
} from "vite";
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
import { isRuntimeModuleStatement } from "./commonjs-syntax.js";
import { magicStringTransformResult } from "./transform-result.js";
import { NODE_MODULES_PATH_RE, stripViteModuleQuery } from "../utils/path.js";

// A call of `require`, plain, parenthesized (`(require)(x)`) or optional
// (`require?.(x)`): the forms vinext:commonjs-module-runner converts.
const LITERAL_REQUIRE_RE = /\brequire\b[\s)]*(?:\?\.\s*)?\(/;
const CONDITIONAL_REQUIRE_SCRIPT_ID_RE = /\.vinext-require\.(?:js|jsx|ts|tsx)$/i;
// The `require` targets a module that `rewritesToRealTarget` names loads by
// their real path: the files Vite loads in the format Node gives them from
// their extension and package scope, as for any other dependency file. A
// target without an extension (`"require": "./main"`), or one Vite would
// compile (`.jsx`, `.ts`), keeps the import resolution.
// Lowercase only, as both converters match extensions.
const REAL_REQUIRE_TARGET_RE = /\.(?:[cm]?js|json)$/;
type LiteralRequire = {
  argument: ESTree.Node;
  /** The whole call expression. */
  call: ESTree.Node;
  specifier: string;
  /** Whether a local binding at the call shadows the global `name`. */
  shadows: (name: string) => boolean;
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
// It reports an exports or imports target Node rejects (one that doesn't
// start with "./", or leaves the package) with Node's own message, for which
// Node throws ERR_INVALID_PACKAGE_TARGET.
const INVALID_PACKAGE_TARGET_RE = /^Invalid "(?:exports|imports)" (?:main )?target /;

/** The Node error code for a `require` resolution failure Vite reported. */
function nodeResolutionErrorCode(message: string): string | undefined {
  if (PACKAGE_IMPORT_NOT_DEFINED_RE.test(message)) return "ERR_PACKAGE_IMPORT_NOT_DEFINED";
  if (PACKAGE_PATH_NOT_EXPORTED_RE.test(message)) return "ERR_PACKAGE_PATH_NOT_EXPORTED";
  if (INVALID_PACKAGE_TARGET_RE.test(message)) return "ERR_INVALID_PACKAGE_TARGET";
  return undefined;
}

// The intrinsic error classes, reached through syntax rather than a name a
// local binding could shadow (`Error`, `globalThis`): reading a property of
// `null` throws a TypeError, and Error is its constructor's prototype.
const INTRINSIC_TYPE_ERROR =
  "(() => { try { null.x; } catch (typeError) { return typeError.constructor; } })()";
const INTRINSIC_ERROR = `({}).constructor.getPrototypeOf(${INTRINSIC_TYPE_ERROR})`;

/**
 * Statements that create the error Node's `require` throws for a resolution
 * failure Vite reported, as `error`.
 */
function resolutionErrorStatements(
  message: string,
  code: string | undefined,
  // Where the statements go into an existing module, whether a local binding
  // there shadows a global, so the intrinsic error class is used instead.
  shadows: (name: string) => boolean = () => false,
): string {
  // Node throws ERR_PACKAGE_IMPORT_NOT_DEFINED as a TypeError, and
  // ERR_PACKAGE_PATH_NOT_EXPORTED as a plain Error.
  const errorClassName = code === "ERR_PACKAGE_IMPORT_NOT_DEFINED" ? "TypeError" : "Error";
  const errorClass = !shadows(errorClassName)
    ? errorClassName
    : `(${errorClassName === "TypeError" ? INTRINSIC_TYPE_ERROR : INTRINSIC_ERROR})`;
  const setCode = code ? ` error.code = ${JSON.stringify(code)};` : "";
  return `const error = new ${errorClass}(${JSON.stringify(message)});${setCode}`;
}

// A path vite-plugin-commonjs can't carry: it decodes a `require()`
// literal and writes the value back between double quotes unescaped, so a
// quote, a backslash or a line break would make its output invalid.
const UNQUOTABLE_PATH_RE = /["\\\n\r\u2028\u2029]/;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Vite's resolver adds the environment's dependency optimizer hash to a
// dependency's id in dev, as a `v` query; any other query, a `v` of another
// value included, names another module.
function withoutVersionQuery(id: string, browserHash: string | undefined): string {
  const queryStart = id.indexOf("?");
  if (queryStart === -1 || !browserHash) return id;
  const params = new URLSearchParams(id.slice(queryStart + 1));
  // Vite adds one `v`; another one besides it is a plugin's.
  const versions = params.getAll("v");
  if (versions.length !== 1 || versions[0] !== browserHash) return id;
  params.delete("v");
  const query = params.toString();
  return query ? `${id.slice(0, queryStart)}?${query}` : id.slice(0, queryStart);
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

/**
 * The literal package `require()` calls of an unbound (CommonJS) `require` in
 * `code`, skipping one a local binding shadows.
 */
export function collectLiteralRequires(code: string, id: string): LiteralRequire[] {
  return collectLiteralRequireSites(code, id).requires;
}

/**
 * {@link collectLiteralRequires}, with whether `code` has module syntax: an
 * import or export declaration, or `import.meta`.
 */
function collectLiteralRequireSites(
  code: string,
  id: string,
): { requires: LiteralRequire[]; hasModuleSyntax: boolean } {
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
      return { requires: [], hasModuleSyntax: false };
    }
  }

  const root = ast;
  const requires: LiteralRequire[] = [];
  // Import and export declarations are the module syntax by which Node's
  // syntax detection, and plugin-rsc's CommonJS transform (through
  // es-module-lexer), read a file without an explicit format as an ES module.
  // A type-only one (`import type`, `export { type X }`, `export default
  // interface`, ...) doesn't count: Vite's TypeScript transform erases it
  // before any CommonJS converter sees the file, as the CommonJS client
  // module classification also reads it. TypeScript's CommonJS forms
  // (`export =`, `import x = require()`, and `export as namespace`, which
  // is erased) don't count either: Vite lowers them to `module.exports` and
  // `require()`, so the file stays CommonJS.
  const typeScript = lang === "ts" || lang === "tsx";
  let hasModuleSyntax = root.body.some(
    (statement) =>
      statement.type !== "TSExportAssignment" &&
      statement.type !== "TSImportEqualsDeclaration" &&
      statement.type !== "TSNamespaceExportDeclaration" &&
      isRuntimeModuleStatement(statement, typeScript),
  );
  const rootScope = createAstScope(null);
  collectDirectScopeBindings(root, rootScope);
  collectVarScopeBindings(root, rootScope);

  function visit(node: ESTree.Node, parentScope: AstScope): void {
    let scope = parentScope;
    if (isFunctionNode(node)) {
      const parameterScope = createAstScope(parentScope);
      collectBindingNames(node.id, parameterScope.bindings);
      for (const parameter of node.params) {
        collectBindingNames(parameter, parameterScope.bindings);
        visit(parameter, parameterScope);
      }

      const body = node.body;
      if (body) {
        const bodyScope = createAstScope(parameterScope);
        collectDirectScopeBindings(body, bodyScope);
        collectVarScopeBindings(body, bodyScope);
        if (body.type === "BlockStatement") {
          for (const statement of body.body) visit(statement, bodyScope);
        } else {
          visit(body, bodyScope);
        }
      }
      return;
    }

    if (node.type === "SwitchStatement") {
      visit(node.discriminant, parentScope);
      const switchScope = createAstScope(parentScope);
      collectSwitchScopeBindings(node, switchScope);
      for (const switchCase of node.cases) visit(switchCase, switchScope);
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

    if (node.type === "MetaProperty" && node.meta.name === "import") hasModuleSyntax = true;

    if (node.type === "CallExpression") {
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
        requires.push({
          argument,
          call: node,
          specifier,
          shadows: (name) => hasAstBinding(scope, name),
        });
        return;
      }
    }

    forEachAstChild(node, (child) => visit(child, scope));
  }

  for (const statement of root.body) visit(statement, rootScope);
  return { requires, hasModuleSyntax };
}

/**
 * Resolve literal package `require()` calls while Vite still knows they are
 * CommonJS references. `vite-plugin-commonjs` subsequently hoists each call
 * into a static import (`vinext:commonjs-module-runner` into an `import()`);
 * without this pre-resolution, Vite sees an
 * `import-statement` and selects the package's `import` export condition. Use
 * Vite's explicit `isRequire` resolver because the dev plugin container does
 * not preserve a synthetic `kind: "require-call"` passed through `this.resolve`.
 */
type IdResolverFactory = typeof createIdResolver;
// Receives the module's current source and environment too: a CommonJS
// "use client" dependency module is converted only in some environments, and
// only its source shows that it is one.
type CommonJsTransformFilter = (
  id: string,
  code: string,
  environment: Environment,
) => boolean | undefined;
// Told when the transform rewrites a module's require specifiers, with the
// code the filter saw and the rewritten code the following plugins see.
type RequireConditionRewriteListener = (
  id: string,
  environment: Environment,
  code: string,
  rewritten: string,
) => void;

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
  onRewrite?: RequireConditionRewriteListener,
  // Modules whose `require()` calls a converter turns into imports of
  // ordinary module ids, which then load the target the way they load any
  // other dependency file: a `require` points at the real file of its
  // `require` target (see `REAL_REQUIRE_TARGET_RE`), and one that doesn't
  // resolve under the `require` conditions throws Node's error in its place.
  // A target of another kind of file, or with a path vite-plugin-commonjs
  // can't quote (`UNQUOTABLE_PATH_RE`), keeps its specifier in node_modules,
  // and gets a synthetic target in a linked module outside it.
  rewritesToRealTarget: (id: string, code: string, environment: Environment) => boolean = () =>
    false,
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
        return {
          code: `${resolutionErrorStatements(failure.message, failure.code)}\nthrow error;\n`,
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
        const commonjsDisposition = commonjsTransformFilter?.(cleanId, code, this.environment);
        // Only pre-resolve calls that the following CommonJS transforms
        // (vite-plugin-commonjs, vinext:commonjs-module-runner) will turn into
        // imports. Ordinary dependencies and project
        // .cjs/.cts files are left to Vite/Rolldown, which already preserves
        // require conditions. Synthetic targets and CommonJS client modules
        // from dependencies return true from the shared filter, so their
        // conditional requires keep the require branch.
        if (
          commonjsDisposition === false ||
          (commonjsDisposition !== true && cleanId.includes("node_modules"))
        ) {
          return null;
        }
        const { requires, hasModuleSyntax } = collectLiteralRequireSites(code, id);
        if (requires.length === 0 || !resolveImport || !resolveRequire) return null;

        let toRealTarget = rewritesToRealTarget(cleanId, code, this.environment);
        if (toRealTarget && hasModuleSyntax) {
          // A node_modules file with module syntax is an ES module to Node and
          // to plugin-rsc, which leaves its `require()` calls as they are.
          if (NODE_MODULES_PATH_RE.test(cleanId)) return null;
          // vite-plugin-commonjs converts a linked file's `require()` calls
          // next to module syntax too, and its synthetic targets keep the
          // `require` branch there, as before.
          toRealTarget = false;
        }
        const defersErrors = !toRealTarget && defersResolutionErrors(cleanId, this.environment);
        const toleratesErrors = toRealTarget || defersErrors;
        const output = new MagicString(code);
        let changed = false;
        // The resolver above runs only Vite's aliases and its own resolver,
        // while the converter's import of the specifier goes through every
        // plugin of the environment. Where one of them (a `pre` resolveId
        // ahead of Vite's resolver) resolves the specifier itself, its
        // resolution stands and the specifier stays. Where it can't be told
        // apart from Vite's own (a prebundled copy), the specifier stays too.
        const environment = this.environment;
        const depsOptimizer =
          environment.mode === "dev" ? (environment as DevEnvironment).depsOptimizer : undefined;
        const resolvedByPlugin = async (
          specifier: string,
          importResolution: string | undefined,
          importError: string | undefined,
        ) => {
          let resolved: Awaited<ReturnType<typeof this.resolve>>;
          try {
            resolved = await this.resolve(specifier, id);
          } catch (error) {
            // Vite's resolver failing with exactly the error the import
            // resolution above reported (an exports map with only a `require`
            // condition; the plugin container passes it on unchanged) isn't a
            // plugin's doing. Any other failure, a plugin's error that wraps
            // that message included, fails the transform, as it would have
            // failed the converter's import.
            if (importError !== undefined && errorMessage(error) === importError) {
              return false;
            }
            throw error;
          }
          if (!resolved) return false;
          // An external import (`resolve.external`) stays the external import
          // it was: Vite externalizes bare specifiers only.
          if (resolved.external) return true;
          // Only a plain resolution to the very file Vite resolved, give or
          // take the version query Vite adds, is Vite's own. Anything else
          // keeps the specifier, and the converter's import as before: a
          // result carrying a plugin's `meta`, or a prebundled copy, whose
          // source can't be told apart from a plugin's redirect.
          if (resolved.meta && Object.keys(resolved.meta).length > 0) return true;
          if (depsOptimizer?.isOptimizedDepFile(resolved.id)) return true;
          const browserHash = depsOptimizer?.metadata.browserHash;
          return !(
            importResolution !== undefined &&
            withoutVersionQuery(resolved.id, browserHash) ===
              withoutVersionQuery(importResolution, browserHash)
          );
        };
        // Synthetic script modules intentionally pass through this transform
        // again so nested package require() calls retain their own conditions.
        for (const { argument, call, specifier, shadows } of requires) {
          // Where errors are deferred, an import branch that doesn't resolve
          // is absent: an exports map with only a `require` condition throws
          // on the import side. A require-side error stays an error where the
          // `require()` runs, as Node's `require` throws, rather than falling
          // back to the import branch.
          let importError: string | undefined;
          const [requireResult, importResolution] = await Promise.all([
            toleratesErrors
              ? resolveRequire(this.environment, specifier, id).then(
                  (resolved) => ({ resolved }),
                  (error: unknown) => ({ error }),
                )
              : resolveRequire(this.environment, specifier, id).then((resolved) => ({ resolved })),
            toleratesErrors
              ? resolveImport(this.environment, specifier, id).catch((error: unknown) => {
                  importError = errorMessage(error);
                  return undefined;
                })
              : resolveImport(this.environment, specifier, id),
          ]);
          // The converter may hoist an import out of a `try` or a function,
          // where a module that throws would fail its importer as a whole, so
          // the call itself throws Node's error where it runs, and imports
          // nothing.
          if (toRealTarget && "error" in requireResult) {
            if (await resolvedByPlugin(specifier, importResolution, importError)) continue;
            const { error } = requireResult;
            const message = error instanceof Error ? error.message : String(error);
            const statements = resolutionErrorStatements(
              message,
              nodeResolutionErrorCode(message),
              shadows,
            );
            output.overwrite(call.start, call.end, `(() => { ${statements} throw error; })()`);
            changed = true;
            continue;
          }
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
          if (toRealTarget && (await resolvedByPlugin(specifier, importResolution, importError))) {
            continue;
          }
          if (
            toRealTarget &&
            REAL_REQUIRE_TARGET_RE.test(requirePath) &&
            !UNQUOTABLE_PATH_RE.test(requirePath)
          ) {
            output.overwrite(argument.start, argument.end, JSON.stringify(requirePath));
            changed = true;
            continue;
          }
          // plugin-rsc converts a node_modules module and leaves a synthetic
          // id unconverted, so a target that can't be imported by its real
          // path keeps its specifier there. A linked module outside
          // node_modules is converted by vite-plugin-commonjs, which converts
          // a synthetic target too: it keeps that, as before.
          if (toRealTarget && NODE_MODULES_PATH_RE.test(cleanId)) continue;

          const moduleType = syntheticModuleType(requirePath);
          const virtualId = `${requirePath}.vinext-require.${moduleType}`;
          virtualTargets.set(virtualId, { file: requirePath, moduleType });
          output.overwrite(argument.start, argument.end, JSON.stringify(virtualId));
          changed = true;
        }
        if (!changed) return null;
        const result = magicStringTransformResult(output, { hires: "boundary", source: id });
        onRewrite?.(cleanId, this.environment, code, result.code);
        return result;
      },
    },
  };
}
