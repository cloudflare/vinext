import MagicString from "magic-string";
import { readFile } from "node:fs/promises";
import path from "pathslash";
import { createIdResolver, type ESTree, type Plugin } from "vite";
import {
  collectBindingNames,
  forEachAstChild,
  isIdentifierNamed,
  parseModuleRecord,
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
import { magicStringTransformResult } from "./transform-result.js";
import { isPathInside, stripViteModuleQuery } from "../utils/path.js";
import { canNodeImport } from "./pages-node-externals.js";

const LITERAL_REQUIRE_RE = /\brequire\s*\(/;
const CONDITIONAL_REQUIRE_SCRIPT_ID_RE = /\.vinext-require\.(?:js|jsx|ts|tsx)$/i;
type LiteralRequire = {
  argument: ESTree.Node;
  specifier: string;
};

type SyntheticModuleType = "js" | "jsx" | "json" | "ts" | "tsx";

const MODULE_KEYWORD_RE = /\b(?:import|export)\b/;
const SAME_PACKAGE_SPECIFIER_RE = /^[./#]/;

type RequireContext = "module" | "evaluation" | "function" | "instance";

type ESMRequire = {
  call: ESTree.Node & { start: number; end: number };
  argument: ESTree.Node & { start: number; end: number };
  specifier: string;
  context: RequireContext;
  instanceInsertionPosition?: number;
};

function collectESMRequires(root: ESTree.Program): ESMRequire[] {
  const requires: ESMRequire[] = [];
  const rootScope = createAstScope(null);
  collectDirectScopeBindings(root, rootScope);
  collectVarScopeBindings(root, rootScope);

  function visit(
    node: ESTree.Node,
    parentScope: AstScope,
    context: RequireContext,
    parentInstanceInsertionPosition?: number,
    parentNode?: ESTree.Node,
    grandparentNode?: ESTree.Node,
  ): void {
    let scope = parentScope;
    const immediatelyInstantiatedClassExpression =
      node.type === "ClassExpression" &&
      (parentNode?.type === "NewExpression" ||
        (parentNode?.type === "ParenthesizedExpression" &&
          grandparentNode?.type === "NewExpression"));
    const topLevelVariableStatement =
      node.type === "ClassExpression" &&
      parentNode?.type === "VariableDeclarator" &&
      grandparentNode?.type === "VariableDeclaration" &&
      grandparentNode.declarations.length === 1
        ? root.body.find(
            (statement) =>
              statement === grandparentNode ||
              (statement.type === "ExportNamedDeclaration" &&
                statement.declaration === grandparentNode),
          )
        : undefined;
    const classHasDecorators =
      (node.type === "ClassDeclaration" || node.type === "ClassExpression") &&
      ((node as ESTree.Node & { decorators?: ESTree.Node[] }).decorators?.length ??
        0) > 0;
    const instanceInsertionPosition =
      context === "module" &&
      !classHasDecorators &&
      (node.type === "ClassDeclaration" ||
        topLevelVariableStatement !== undefined) &&
      typeof (topLevelVariableStatement?.end ?? node.end) === "number"
        ? (topLevelVariableStatement?.end ?? node.end)
        : immediatelyInstantiatedClassExpression
          ? undefined
          : parentInstanceInsertionPosition;

    if (isFunctionNode(node)) {
      const parameterScope = createAstScope(parentScope);
      if (node.type === "FunctionExpression") {
        collectBindingNames(node.id, parameterScope.bindings);
      }

      for (const parameter of node.params) {
        collectBindingNames(parameter, parameterScope.bindings);
        visit(parameter, parameterScope, "function", undefined, node, parentNode);
      }

      if (node.body === null) return;

      const bodyScope = createAstScope(parameterScope);
      collectDirectScopeBindings(node.body, bodyScope);
      collectVarScopeBindings(node.body, bodyScope);

      if (node.body.type === "BlockStatement") {
        for (const statement of node.body.body) {
          visit(statement, bodyScope, "function", undefined, node.body, node);
        }
      } else {
        visit(node.body, bodyScope, "function", undefined, node, parentNode);
      }
      return;
    }

    if (node.type === "SwitchStatement") {
      visit(
        node.discriminant,
        parentScope,
        context,
        instanceInsertionPosition,
        node,
        parentNode,
      );
      const switchScope = createAstScope(parentScope);
      collectSwitchScopeBindings(node, switchScope);
      for (const switchCase of node.cases) {
        visit(
          switchCase,
          switchScope,
          context,
          instanceInsertionPosition,
          node,
          parentNode,
        );
      }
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

    if (node.type === "CallExpression") {
      const callee = unwrapExpression(node.callee);
      const args = node.arguments;
      const argument = unwrapExpression(args[0]);
      const specifier = staticStringValue(argument);

      if (
        isIdentifierNamed(callee, "require") &&
        !hasAstBinding(scope, "require") &&
        args.length === 1 &&
        argument &&
        typeof argument.start === "number" &&
        typeof argument.end === "number" &&
        typeof node.start === "number" &&
        typeof node.end === "number" &&
        specifier !== null
      ) {
        requires.push({
          call: node as ESTree.CallExpression & { start: number; end: number },
          argument: argument as ESTree.Node & { start: number; end: number },
          specifier,
          context,
          ...(context === "instance" && instanceInsertionPosition !== undefined
            ? { instanceInsertionPosition }
            : {}),
        });
        return;
      }
    }

    // Instance field initializers run when an instance is constructed.
    if (node.type === "PropertyDefinition" && node.static !== true && node.value) {
      const value = node.value;
      const classHasEagerStaticInitialization =
        parentNode?.type === "ClassBody" &&
        parentNode.body.some(
          (element) =>
            element.type === "StaticBlock" ||
            (element.type === "PropertyDefinition" && element.static === true),
        );
      forEachAstChild(node, (child) =>
        visit(
          child,
          scope,
          child === value ? "instance" : context,
          classHasEagerStaticInitialization ? undefined : instanceInsertionPosition,
          node,
          parentNode,
        ),
      );
      return;
    }

    const childContext =
      context === "module" &&
      (node.type === "ClassBody" ||
        node.type === "TSModuleBlock" ||
        node.type === "TSEnumDeclaration")
        ? "evaluation"
        : context;

    forEachAstChild(node, (child) =>
      visit(
        child,
        scope,
        childContext,
        node.type === "StaticBlock" ? undefined : instanceInsertionPosition,
        node,
        parentNode,
      ),
    );
  }

  for (const statement of root.body) {
    visit(statement, rootScope, "module", undefined, root);
  }
  return requires;
}

function hoistPosition(code: string, program: ESTree.Program): number {
  const statement = program.body.find(
    (value) =>
      value.type !== "ExpressionStatement" ||
      typeof value.directive !== "string",
  );

  if (!statement || typeof statement.start !== "number") {
    return code.length;
  }

  const decorated = statement as ESTree.Node & {
    declaration?: ESTree.Node | null;
    decorators?: ESTree.Node[];
  };
  const declaration = decorated.declaration as
    | (ESTree.Node & { decorators?: ESTree.Node[] })
    | null
    | undefined;
  const decorators = declaration?.decorators ?? decorated.decorators ?? [];
  const starts = [statement.start];

  for (const decorator of decorators) {
    if (typeof decorator.start === "number") starts.push(decorator.start);
  }

  return Math.min(...starts);
}

function lowerESMRequires(
  code: string,
  program: ESTree.Program,
  requires: ESMRequire[],
  resolvedSpecifiers: Map<string, string> = new Map(),
): MagicString {
  let prefix = "__vinext_require_";
  while (code.includes(prefix)) prefix += "$";

  const interop = `${prefix}_`;
  const load = `${prefix}load__`;
  const output = new MagicString(code);

  const loadsLast = new Set(
    requires.flatMap(({ specifier }) =>
      SAME_PACKAGE_SPECIFIER_RE.test(specifier) ? [specifier] : [],
    ),
  );
  for (const { specifier, context } of requires) {
    if (context !== "instance") loadsLast.delete(specifier);
  }

  const hoisted = new Map<string, string>();
  const deferredByPosition = new Map<number, string>();
  let deferred = "";

  for (const { call, argument, specifier, context } of requires) {
    const resolvedSpecifier = resolvedSpecifiers.get(specifier);
    const target = resolvedSpecifier
      ? JSON.stringify(resolvedSpecifier)
      : code.slice(argument.start, argument.end);

    if (context === "module") {
      output.update(call.start, call.end, `${interop}(await import(${target}))`);
      continue;
    }

    let name = hoisted.get(specifier);
    if (!name) {
      name = `${prefix}${hoisted.size}__`;
      hoisted.set(specifier, name);
      const declaration = `const ${name} = await ${load}(import(${target}));`;

      if (loadsLast.has(specifier)) {
        const insertionPosition = requires.find(
          (require) =>
            require.specifier === specifier &&
            require.context === "instance" &&
            require.instanceInsertionPosition !== undefined,
        )?.instanceInsertionPosition;

        if (insertionPosition === undefined) {
          deferred += `\n${declaration}`;
        } else {
          deferredByPosition.set(
            insertionPosition,
            `${deferredByPosition.get(insertionPosition) ?? ""}\n${declaration}`,
          );
        }
      } else {
        output.appendLeft(hoistPosition(code, program), declaration);
      }
    }
    output.update(call.start, call.end, `${name}()`);
  }

  for (const [position, declarations] of deferredByPosition) {
    output.appendLeft(position, declarations);
  }

  output.append(
    deferred +
      `\nfunction ${interop}(m) { if ("module.exports" in m) return m["module.exports"]; return m.__cjs_module_runner_transform || ("default" in m && Object.keys(m).every((k) => k === "default" || m[k] === m.default?.[k])) ? m.default : m; }` +
      (hoisted.size > 0
        ? `\nfunction ${load}(load) { return load.then((m) => () => ${interop}(m), (error) => () => { throw error; }); }`
        : ""),
  );

  return output;
}

export function isConditionalRequireScriptModuleId(id: string): boolean {
  return CONDITIONAL_REQUIRE_SCRIPT_ID_RE.test(stripViteModuleQuery(id));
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

function collectLiteralRequires(code: string, id: string): LiteralRequire[] {
  let ast: ESTree.Program;
  try {
    ast = parseProgram(code, { lang: scriptParserLanguage(id) ?? "jsx" });
  } catch {
    return [];
  }

  const root = ast;
  const requires: LiteralRequire[] = [];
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
        requires.push({ argument, specifier });
        return;
      }
    }

    forEachAstChild(node, (child) => visit(child, scope));
  }

  for (const statement of root.body) visit(statement, rootScope);
  return requires;
}

/**
 * Resolve literal package `require()` calls while Vite still knows they are
 * CommonJS references. `vite-plugin-commonjs` subsequently hoists each call
 * into a static import; without this pre-resolution, Vite sees an
 * `import-statement` and selects the package's `import` export condition. Use
 * Vite's explicit `isRequire` resolver because the dev plugin container does
 * not preserve a synthetic `kind: "require-call"` passed through `this.resolve`.
 */
type IdResolverFactory = typeof createIdResolver;
type CommonJsTransformFilter = (id: string) => boolean | undefined;

export function createRequireConditionResolutionPlugin(
  createResolver: IdResolverFactory = createIdResolver,
  commonjsTransformFilter?: CommonJsTransformFilter,
): Plugin {
  // Vite reuses this plugin instance across its RSC, SSR, and client
  // environments, so the synthetic identity has to resolve in each graph.
  // Entries are keyed by the query-free resolved file path and are therefore
  // bounded by the distinct conditional package targets seen by the app.
  const virtualTargets = new Map<string, { file: string; moduleType: SyntheticModuleType }>();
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
      if (virtualTargets.has(source)) return source;
    },
    async load(id) {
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
        const commonjsDisposition = commonjsTransformFilter?.(cleanId);
        if (commonjsDisposition === false) return null;

        // The RSC module runner can execute ESM dependencies containing
        // literal require() calls. The CommonJS transform intentionally skips
        // these files, so lower those calls before they reach the runner.
        if (commonjsDisposition !== true && cleanId.includes("node_modules")) {
          if (
            this.environment.name !== "rsc" ||
            this.environment.mode !== "dev" ||
            this.environment.config.dev.moduleRunnerTransform !== true ||
            isPathInside(this.environment.config.cacheDir, cleanId) ||
            this.environment.config.plugins.some((plugin) => plugin.name.startsWith("vitest:")) ||
            /\.c[jt]s$/i.test(cleanId)
          ) {
            return null;
          }

          const lang = scriptParserLanguage(id) ?? "jsx";
          const hasModuleKeyword = MODULE_KEYWORD_RE.test(code);
          const moduleRecord = hasModuleKeyword ? parseModuleRecord(code, lang) : null;
          if (hasModuleKeyword && moduleRecord === null) return null;

          if (
            !moduleRecord?.hasModuleSyntax &&
            /\.js$/i.test(cleanId) &&
            !canNodeImport(cleanId)
          ) {
            return null;
          }

          let program: ESTree.Program;
          try {
            program = parseProgram(code, { lang, sourceType: "module" });
          } catch {
            return null;
          }

          const esmRequires = collectESMRequires(program);
          if (esmRequires.length === 0) return null;

          if (
            esmRequires.some(
              (require) =>
                require.context === "instance" &&
                require.instanceInsertionPosition === undefined,
            )
          ) {
            return null;
          }

          if (!resolveImport || !resolveRequire) return null;

          const resolvedSpecifiers = new Map<string, string>();
          for (const specifier of new Set(
            esmRequires
              .map(({ specifier }) => specifier)
              .filter(isPackageSpecifier),
          )) {
            const [requireResolution, importResolution] = await Promise.all([
              resolveRequire(this.environment, specifier, id),
              resolveImport(this.environment, specifier, id),
            ]);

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
            resolvedSpecifiers.set(specifier, virtualId);
          }

          return magicStringTransformResult(
            lowerESMRequires(code, program, esmRequires, resolvedSpecifiers),
            {
              hires: "boundary",
              source: id,
            },
          );
        }

        // Synthetic targets return true from the shared filter so their
        // nested conditional requires still recurse through this resolver.
        const requires = collectLiteralRequires(code, id);
        if (requires.length === 0 || !resolveImport || !resolveRequire) return null;

        const output = new MagicString(code);
        let changed = false;
        // Synthetic script modules intentionally pass through this transform
        // again so nested package require() calls retain their own conditions.
        for (const { argument, specifier } of requires) {
          const [requireResolution, importResolution] = await Promise.all([
            resolveRequire(this.environment, specifier, id),
            resolveImport(this.environment, specifier, id),
          ]);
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
