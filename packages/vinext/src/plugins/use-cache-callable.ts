import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import path from "pathslash";
import { pathToFileURL } from "node:url";
import type { RscPluginManager } from "@vitejs/plugin-rsc";
import type {
  ModuleExportMeta,
  TransformHoistInlineDirectiveMeta,
} from "@vitejs/plugin-rsc/transforms";
import type { DevEnvironment, Environment, ESTree, Plugin } from "vite";
import {
  getServerActionsKeyCacheFsDeny,
  loadOrGenerateServerActionsEncryptionKey,
} from "../build/server-actions-encryption-key.js";
import { parseProgramAsync, walkAst } from "./ast-utils.js";
import { NODE_MODULES_PATH_RE } from "../utils/path.js";
import { magicStringTransformResult, serverReferenceProxyResult } from "./transform-result.js";

type RscTransforms = typeof import("@vitejs/plugin-rsc/transforms");
type Program = ESTree.Program;

type Options = {
  projectRoot: string;
  cacheRuntime: string;
  allowMissingRsc?: boolean;
  /**
   * The Server Actions encryption key vinext loaded for an auto-registered
   * @vitejs/plugin-rsc, so reference names derive from the same key.
   */
  getEncryptionKey?: () => string | undefined;
  /** Whether the app also has a Pages Router, read once config is resolved. */
  hasPagesRouter?: () => boolean;
};

type CacheWrapperOptions = {
  acceptsSecondArgument: boolean;
  argumentCount?: number;
  captureCount?: number;
  serverReferenceId?: string;
};

type BrowserTransformOptions = {
  reference: { referenceKey: string };
  secureExportName: (name: string) => string;
  createReference: (referenceId: string, name: string) => string;
};

type BrowserTransformOutput = NonNullable<
  ReturnType<RscTransforms["transformDirectiveProxyExport"]>
>;

export type UseCacheCallableApi = {
  /**
   * Compile a browser Web Worker module like the client environment does,
   * with the same reference ids, without claiming references.
   */
  transformWorkerModule(
    code: string,
    id: string,
    createReference: BrowserTransformOptions["createReference"],
  ): Promise<BrowserTransformOutput["output"] | undefined>;
  /**
   * Reject a browser Web Worker module's inline server functions where
   * Next.js would.
   */
  checkWorkerModule(ast: Program, id: string): void;
};

const PLUGIN_NAME = "vinext:server-function-directives";
export { PLUGIN_NAME as USE_CACHE_PLUGIN_NAME };
// Match every ES module JavaScript and TypeScript extension, `.mts` included.
// Next.js's server function transform skips `.mts` (webpack `codeCondition`,
// Turbopack `match_js_extension`), which leaves the directive unrecognised:
// uncached on the server, and the module body bundled into the browser for a
// Client Component import. CommonJS `.cjs` and `.cts` stay out: this
// transform emits ES module syntax, and Vite does not strip TypeScript from
// `.cts` before this hook.
const SOURCE_MODULE_ID_RE = /\.(?:m?[jt]s|[jt]sx)(?:\?.*)?$/;
const NODE_MODULES_SOURCE_MODULE_ID_RE = /[\\/]node_modules[\\/].*\.(?:m?[jt]s|[jt]sx)(?:\?.*)?$/;
const RESOLVED_VIRTUAL_MODULE_ID_RE = new RegExp(`^${String.fromCharCode(0)}`);
const USE_CACHE_DIRECTIVE = /^use cache(?:: ([^\s].*))?$/;
const USE_CACHE_DIRECTIVE_CANDIDATE = /^use cache.*$/;
const INLINE_SERVER_FUNCTION_DIRECTIVE = /^(?:use server|use cache.*)$/;
// The modules whose inline server functions Next.js never rejects, since its
// server function transform skips them (see SOURCE_MODULE_ID_RE).
const NEXT_UNCOMPILED_MODULE_ID_RE = /\.[cm]ts(?:\?.*)?$/;

function resolvePluginRscModule(projectRoot: string, specifier: string): string {
  try {
    return createRequire(path.join(projectRoot, "package.json")).resolve(specifier);
  } catch {
    // Not installed in the project; fall back to vinext's own copy.
  }

  try {
    return createRequire(import.meta.url).resolve(specifier);
  } catch {
    throw new Error(`vinext: Installed @vitejs/plugin-rsc does not expose ${specifier}.`);
  }
}

function matchUseCacheDirective(directive: string): RegExpMatchArray {
  const match = directive.match(USE_CACHE_DIRECTIVE);
  if (match) return match;

  const cacheKind = directive.includes(":")
    ? directive.slice(directive.indexOf(":") + 1).trim()
    : directive.slice("use cache".length).trim();
  const expected = cacheKind ? `use cache: ${cacheKind}` : "use cache";
  throw new Error(
    `Invalid cache directive ${JSON.stringify(directive)}. Did you mean ${JSON.stringify(expected)}?`,
  );
}

function findModuleUseCacheDirective(ast: Program): string | undefined {
  for (const statement of ast.body) {
    if (
      statement.type !== "ExpressionStatement" ||
      !("directive" in statement) ||
      typeof statement.directive !== "string"
    ) {
      break;
    }
    if (statement.directive.startsWith("use cache")) {
      return matchUseCacheDirective(statement.directive)[0];
    }
  }
}

function getArgumentCount(
  meta: Pick<ModuleExportMeta, "valueNode"> | TransformHoistInlineDirectiveMeta,
): number | undefined {
  const node = meta.valueNode;
  if (
    node?.type !== "FunctionDeclaration" &&
    node?.type !== "FunctionExpression" &&
    node?.type !== "ArrowFunctionExpression"
  ) {
    return;
  }
  return node.params.at(-1)?.type === "RestElement" ? undefined : node.params.length;
}

/**
 * `export { fn }` carries no value node, so find the exported binding's
 * `const` initializer, which records the function's parameters. Other
 * bindings, function declarations included, can be reassigned before the
 * module finishes evaluating, so their arity stays unknown.
 */
function getSpecifierExportValueNodes(ast: Program): Map<string, ModuleExportMeta["valueNode"]> {
  const locals = new Map<string, ModuleExportMeta["valueNode"]>();
  for (const statement of ast.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
    for (const declarator of declaration.declarations) {
      if (declarator.id.type === "Identifier" && declarator.init) {
        locals.set(declarator.id.name, declarator.init as ModuleExportMeta["valueNode"]);
      }
    }
  }
  const values = new Map<string, ModuleExportMeta["valueNode"]>();
  for (const statement of ast.body) {
    if (statement.type !== "ExportNamedDeclaration" || statement.declaration || statement.source) {
      continue;
    }
    for (const specifier of statement.specifiers) {
      if (specifier.local.type !== "Identifier" || specifier.exported.type !== "Identifier") {
        continue;
      }
      const value = locals.get(specifier.local.name);
      if (value) values.set(specifier.exported.name, value);
    }
  }
  return values;
}

function acceptsSecondArgument(
  meta: Pick<ModuleExportMeta, "valueNode"> | TransformHoistInlineDirectiveMeta,
): boolean {
  const node = meta.valueNode;
  if (
    node?.type !== "FunctionDeclaration" &&
    node?.type !== "FunctionExpression" &&
    node?.type !== "ArrowFunctionExpression"
  ) {
    return true;
  }
  return (
    node.params.length >= 2 || node.params.some((parameter) => parameter.type === "RestElement")
  );
}

function shouldTransformModuleExport(name: string, id: string, meta: ModuleExportMeta): boolean {
  if (
    meta.isFunction === false &&
    ((name !== "default" && meta.valueNode?.type === "Literal") ||
      meta.valueNode?.type === "ObjectExpression" ||
      meta.valueNode?.type === "ArrayExpression")
  ) {
    return false;
  }
  if (/\/(layout|template)\.(?:m?[jt]s|[jt]sx)$/.test(id) && name === "default") return false;
  return true;
}

function validateModuleExport(transforms: RscTransforms, meta: ModuleExportMeta): void {
  if (!meta.valueNode) return;
  if (
    meta.isFunction !== false &&
    (meta.valueNode.type === "ObjectExpression" || meta.valueNode.type === "ArrayExpression")
  ) {
    return;
  }
  transforms.validateNonAsyncFunction({ rejectNonAsyncFunction: true }, meta.valueNode);
}

function hasFunctionDirective(
  meta: Pick<ModuleExportMeta, "valueNode">,
  directive: string,
): boolean {
  const node = meta.valueNode;
  if (
    (node?.type !== "FunctionDeclaration" &&
      node?.type !== "FunctionExpression" &&
      node?.type !== "ArrowFunctionExpression") ||
    node.body.type !== "BlockStatement"
  ) {
    return false;
  }
  return node.body.body.some(
    (statement) =>
      statement.type === "ExpressionStatement" &&
      "directive" in statement &&
      statement.directive === directive,
  );
}

function getFunctionDirectiveExportNames(
  transforms: RscTransforms,
  ast: Program,
  directive: string,
): Set<string> {
  const names = new Set<string>();
  for (const group of transforms.scanModuleExports(ast)) {
    const entries =
      group.type === "declaration"
        ? [group.export]
        : group.type === "variable-declaration"
          ? group.declarators.flatMap((declarator) => declarator.exports)
          : group.type === "specifiers"
            ? group.exports
            : group.type === "default"
              ? [{ exportName: "default", meta: group.meta }]
              : [];
    for (const entry of entries) {
      if (hasFunctionDirective(entry.meta, directive)) names.add(entry.exportName);
    }
  }
  return names;
}

function getCacheWrapperOptions(
  meta: Pick<ModuleExportMeta, "valueNode"> | TransformHoistInlineDirectiveMeta,
): CacheWrapperOptions {
  const argumentCount = getArgumentCount(meta);
  // Like Next.js, a function that closes over values must receive exactly its
  // encrypted captures, bound to its own reference, as the first argument
  // (use-cache-wrapper.ts `boundArgsLength`, encryption.ts `actionId`).
  const captureCount = "bindVars" in meta ? meta.bindVars.length : 0;
  return {
    acceptsSecondArgument: acceptsSecondArgument(meta),
    ...(argumentCount === undefined ? {} : { argumentCount }),
    ...(captureCount === 0 ? {} : { captureCount }),
  };
}

/**
 * The first inline "use server" or "use cache" function directive Next.js
 * compiles. It ignores those in object literal getters and setters and in
 * class constructors, though not in functions nested inside them.
 */
function findInlineServerFunctionDirective(ast: Program): string | undefined {
  const ignoredFunctions = new Set<ESTree.Node>();
  let found: string | undefined;
  walkAst(ast, (node) => {
    if (found !== undefined) return false;
    if (
      (node.type === "Property" && node.kind !== "init") ||
      (node.type === "MethodDefinition" && node.kind === "constructor")
    ) {
      ignoredFunctions.add(node.value);
      return;
    }
    if (
      (node.type !== "FunctionDeclaration" &&
        node.type !== "FunctionExpression" &&
        node.type !== "ArrowFunctionExpression") ||
      node.body?.type !== "BlockStatement" ||
      ignoredFunctions.has(node)
    ) {
      return;
    }
    for (const statement of node.body.body) {
      if (
        statement.type !== "ExpressionStatement" ||
        !("directive" in statement) ||
        typeof statement.directive !== "string"
      ) {
        break;
      }
      if (INLINE_SERVER_FUNCTION_DIRECTIVE.test(statement.directive)) {
        found = statement.directive;
        return false;
      }
    }
  });
  return found;
}

/**
 * The error Next.js raises for an inline "use server" or "use cache" function
 * in a module of the App Router's browser graph, if the module has one. A
 * module-level "use server" or "use cache" directive turns the module's
 * exports into server references instead.
 */
function findInlineServerFunctionError(
  transforms: RscTransforms,
  ast: Program,
  id: string,
  environmentName: string,
): Error | undefined {
  if (NEXT_UNCOMPILED_MODULE_ID_RE.test(id)) return;
  if (transforms.hasDirective(ast.body, "use server") || findModuleUseCacheDirective(ast)) return;
  const directive = findInlineServerFunctionDirective(ast);
  if (directive === undefined) return;
  if (directive === "use server") {
    return new Error(
      'It is not allowed to define inline "use server" annotated Server Actions in Client Components.\nTo use Server Actions in a Client Component, you can either export them from a separate file with "use server" at the top, or pass them down through props from a Server Component.\n\nRead more: https://nextjs.org/docs/app/api-reference/directives/use-server#using-server-functions-in-a-client-component',
    );
  }
  try {
    matchUseCacheDirective(directive);
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  return new Error(
    `It is not allowed to define inline "use cache" annotated functions in Client Components. Export them from a separate file with a module-level "use cache" or "use server" directive, or pass them down through props from a Server Component. (${environmentName}: ${id})`,
  );
}

/**
 * Compile a module with a module-level cache directive for a browser graph:
 * its cache functions become server references. Returns undefined when the
 * module is unchanged.
 */
function transformBrowserModule(
  transforms: RscTransforms,
  code: string,
  ast: Program,
  id: string,
  moduleDirective: string,
  options: BrowserTransformOptions,
): { output: BrowserTransformOutput["output"]; referenceNames: string[] } | undefined {
  const useServerExportNames = getFunctionDirectiveExportNames(transforms, ast, "use server");
  const referenceName = (name: string) =>
    useServerExportNames.has(name) ? name : options.secureExportName(name);
  const result = transforms.transformDirectiveProxyExport(ast, {
    code,
    directive: moduleDirective,
    filter: (name, meta) => {
      if (!shouldTransformModuleExport(name, id, meta)) return false;
      validateModuleExport(transforms, meta);
      return true;
    },
    runtime: (name) =>
      options.createReference(`${options.reference.referenceKey}#${referenceName(name)}`, name),
  });
  if (!result?.output.hasChanged()) return;
  return { output: result.output, referenceNames: result.exportNames.map(referenceName) };
}

/**
 * Ported from Next.js: crates/next-custom-transforms/src/transforms/server_actions.rs
 * salts server-reference IDs with the encryption key (`serverReferenceHashSalt`
 * in packages/next/src/build/webpack-config.ts), so rebuilds of identical
 * source emit identical client chunks. See
 * loadOrGenerateServerActionsEncryptionKey for where the key comes from. The
 * secret is derived under a label rather than used directly so the reference
 * names reveal nothing about the key.
 */
function createReferenceSecret(encryptionKey: string): Buffer {
  return createHmac("sha256", encryptionKey).update("vinext use cache reference").digest();
}

export async function createUseCacheCallablePlugin(
  options: Options,
): Promise<[Plugin<UseCacheCallableApi>, Plugin]> {
  const rscModulePath = resolvePluginRscModule(options.projectRoot, "@vitejs/plugin-rsc");
  const transformsPath = resolvePluginRscModule(
    options.projectRoot,
    "@vitejs/plugin-rsc/transforms",
  );
  const rscModule: typeof import("@vitejs/plugin-rsc") = await import(
    pathToFileURL(rscModulePath).href
  );
  const transforms: RscTransforms = await import(pathToFileURL(transformsPath).href);
  // Cache functions use React's server-reference transport when they are passed
  // to Client Components or invoked by the Response Store. The upstream RSC
  // plugin's reference key is a public, deterministic module-path hash, so the
  // original export name must not also be the remotely addressable name. A
  // per-plugin secret keeps aliases stable across every environment/build pass
  // in one Vite build without making sibling exports derivable from each other.
  let referenceSecret: Buffer | undefined;
  let manager: RscPluginManager | undefined;
  // Next.js rejects inline server functions only in the App Router's browser
  // graph, and a Pages Router shares the client and SSR environments with it.
  // So when both routers exist, a build records the modules that have them,
  // by environment, and rejects those the App Router's graph reaches once it
  // is complete.
  const inlineServerFunctionErrors = new WeakMap<Environment, Map<string, Error>>();

  function isInAppBrowserGraph(
    manager: RscPluginManager,
    environment: DevEnvironment,
    id: string,
  ): boolean {
    const seen = new Set<string>();
    const queue = [id];
    for (let current = queue.pop(); current !== undefined; current = queue.pop()) {
      if (seen.has(current)) continue;
      seen.add(current);
      if (Object.hasOwn(manager.clientReferenceMetaMap, current)) return true;
      for (const importer of environment.moduleGraph.getModuleById(current)?.importers ?? []) {
        if (importer.id) queue.push(importer.id);
      }
    }
    return false;
  }

  function checkInlineServerFunctions(
    manager: RscPluginManager,
    environment: Environment,
    ast: Program,
    id: string,
  ): void {
    const error = findInlineServerFunctionError(transforms, ast, id, environment.name);
    if (!options.hasPagesRouter?.()) {
      if (error) throw error;
      return;
    }
    if (environment.mode === "dev") {
      // The importers known so far: a module the App Router's graph imports
      // only later is left unchecked, never one it doesn't import rejected.
      if (error && isInAppBrowserGraph(manager, environment as DevEnvironment, id)) throw error;
      return;
    }
    let errors = inlineServerFunctionErrors.get(environment);
    if (!errors) inlineServerFunctionErrors.set(environment, (errors = new Map()));
    if (error) errors.set(id, error);
    else errors.delete(id);
  }

  async function analyzeModule(
    manager: RscPluginManager,
    secret: Buffer,
    code: string,
    id: string,
  ) {
    const ast = await parseProgramAsync(code);
    const moduleDirective = findModuleUseCacheDirective(ast);
    const useServerBoundary = transforms.hasDirective(ast.body, "use server");
    if (moduleDirective && useServerBoundary) {
      throw new Error(
        `A module cannot contain both ${JSON.stringify(moduleDirective)} and "use server" directives.`,
      );
    }

    const reference = manager.serverReferences.resolve(id, "rsc");
    const relativeImportId = manager.toRelativeId(reference.importId);
    const secureExportName = (name: string) =>
      `$$vinext_cache_${createHmac("sha256", secret)
        .update(relativeImportId)
        .update("\0")
        .update(name)
        .digest("hex")}`;
    return { ast, moduleDirective, useServerBoundary, reference, secureExportName };
  }

  function checkWorkerModule(ast: Program, id: string): void {
    // A worker bundle doesn't show which graph started the worker, so only an
    // app without a Pages Router, whose browser modules all belong to the App
    // Router, has its worker modules checked.
    if (!manager || options.hasPagesRouter?.()) return;
    const error = findInlineServerFunctionError(transforms, ast, id, "worker");
    if (error) throw error;
  }

  async function transformDirectives(this: { environment: Environment }, code: string, id: string) {
    const secret = referenceSecret;
    if (!manager || !secret) return;
    if (!code.includes("use cache")) {
      manager.serverReferences.deleteClaim(PLUGIN_NAME, id);
      // Outside rsc, @vitejs/plugin-rsc compiles only module-level "use server".
      if (this.environment.name !== "rsc" && code.includes("use server")) {
        checkInlineServerFunctions(manager, this.environment, await parseProgramAsync(code), id);
      }
      return;
    }

    const { ast, moduleDirective, useServerBoundary, reference, secureExportName } =
      await analyzeModule(manager, secret, code, id);
    const isRsc = this.environment.name === "rsc";

    if (!isRsc) {
      if (useServerBoundary || !moduleDirective) {
        manager.serverReferences.deleteClaim(PLUGIN_NAME, id);
        if (!moduleDirective) checkInlineServerFunctions(manager, this.environment, ast, id);
        return;
      }
      const result = transformBrowserModule(transforms, code, ast, id, moduleDirective, {
        reference,
        secureExportName,
        createReference: (referenceId, name) =>
          `$$ReactClient.createServerReference(${JSON.stringify(referenceId)},$$ReactClient.callServer,undefined,${this.environment.mode === "dev" ? "$$ReactClient.findSourceMapURL" : "undefined"},${JSON.stringify(name)})`,
      });
      if (!result) {
        manager.serverReferences.deleteClaim(PLUGIN_NAME, id);
        return;
      }

      manager.serverReferences.replaceClaim(PLUGIN_NAME, id, {
        ...reference,
        exportNames: result.referenceNames,
      });
      const runtimeEnvironment = this.environment.name === "client" ? "browser" : "ssr";
      result.output.prepend(
        `import * as $$ReactClient from "@vitejs/plugin-rsc/react/${runtimeEnvironment}";\n`,
      );
      return serverReferenceProxyResult(this.environment, result.output, {
        hires: "boundary",
        source: id,
      });
    }

    // Page semantics (omitting searchParams) are not decided here: like
    // Next.js, the page and page metadata call sites pass `$$isPage` to a
    // cache function, wherever it is defined (see cache-runtime.ts).
    const secureExports = new Set<string>();
    const wrap = (
      value: string,
      name: string,
      directiveMatch: RegExpMatchArray,
      meta: Pick<ModuleExportMeta, "valueNode"> | TransformHoistInlineDirectiveMeta,
    ) => {
      const variant = directiveMatch[1] ?? "";
      const secureName = secureExportName(name);
      secureExports.add(secureName);
      const wrapperOptions = {
        ...getCacheWrapperOptions(meta),
        serverReferenceId: `${reference.referenceKey}#${secureName}`,
      };
      return `$$cacheRuntime.registerCachedFunction(${value}, ${JSON.stringify(`${id}:${name}`)}, ${JSON.stringify(variant)}, ${JSON.stringify(wrapperOptions)})`;
    };
    let needsReactServer = false;
    const runtime = (
      value: string,
      name: string,
      directiveMatch: RegExpMatchArray,
      meta: Pick<ModuleExportMeta, "valueNode"> | TransformHoistInlineDirectiveMeta,
    ) => {
      const cached = wrap(value, name, directiveMatch, meta);
      const secureName = secureExportName(name);
      needsReactServer = true;
      // plugin-rsc prefixes `/* #__PURE__ */` to this expression, so it must be
      // a call: before an assignment the annotation is invalid and Rolldown
      // warns INVALID_ANNOTATION. The registration must not be that call,
      // though: where plugin-rsc binds the result to a wrapper only the source
      // export reads (specifier and default exports), a bundle that reaches
      // the module only through its secure export drops the pure call and
      // keeps just its arguments' side effects. So the pure call is an
      // identity function, and the registration and the secure export's
      // binding stay in its argument. The function is inline: a name, whether
      // a global like `Object` or a helper vinext declares, could be one the
      // module declares itself.
      return `((value) => value)(${secureName} = $$VinextReactServer.registerServerReference(${cached}, ${JSON.stringify(reference.referenceKey)}, ${JSON.stringify(secureName)}))`;
    };

    const specifierValueNodes = moduleDirective ? getSpecifierExportValueNodes(ast) : undefined;
    const result = moduleDirective
      ? transforms.transformWrapExport(code, ast, {
          filter: (name, meta) => {
            if (
              hasFunctionDirective(meta, "use server") ||
              !shouldTransformModuleExport(name, id, meta)
            ) {
              return false;
            }
            validateModuleExport(transforms, meta);
            return true;
          },
          runtime: (value, name, meta) =>
            runtime(value, name, matchUseCacheDirective(moduleDirective), {
              ...meta,
              valueNode: meta.valueNode ?? specifierValueNodes?.get(name),
            }),
        })
      : transforms.transformHoistInlineDirective(code, ast, {
          directive: USE_CACHE_DIRECTIVE_CANDIDATE,
          rejectNonAsyncFunction: true,
          hoistRuntime: true,
          noExport: true,
          runtime: (value, name, meta) =>
            runtime(value, name, matchUseCacheDirective(meta.directiveMatch[0]), meta),
          encode: (value, name?: string) => {
            // Older plugin-rsc releases pass neither `name` nor `meta.bindVars`.
            if (name === undefined) {
              throw new Error(
                'vinext: inline "use cache" functions require @vitejs/plugin-rsc 0.5.37 or newer.',
              );
            }
            const referenceId = `${reference.referenceKey}#${secureExportName(name)}`;
            return `$$cacheRuntime.encryptCacheCaptures(${JSON.stringify(referenceId)}, ${value})`;
          },
          decode: (value) => value,
        });
    if (!result.output.hasChanged()) {
      manager.serverReferences.deleteClaim(PLUGIN_NAME, id);
      return;
    }

    manager.serverReferences.replaceClaim(PLUGIN_NAME, id, {
      ...reference,
      exportNames: [...secureExports],
    });
    const importPosition = ast.body.find((node) => !("directive" in node))?.start ?? code.length;
    result.output.prependLeft(
      importPosition,
      [
        `import * as $$cacheRuntime from ${JSON.stringify(options.cacheRuntime)};`,
        needsReactServer &&
          `import * as $$VinextReactServer from "@vitejs/plugin-rsc/react/rsc/server";`,
        secureExports.size > 0 && `let ${[...secureExports].join(",")};`,
      ]
        .filter(Boolean)
        .join("\n") + "\n",
    );
    if (secureExports.size > 0) {
      result.output.append(`\nexport { ${[...secureExports].join(",")} };\n`);
    }
    return magicStringTransformResult(result.output, { hires: "boundary", source: id });
  }

  const plugin: Plugin<UseCacheCallableApi> = {
    name: PLUGIN_NAME,
    api: {
      async transformWorkerModule(code, id, createReference) {
        if (!code.includes("use cache")) return;
        const secret = referenceSecret;
        if (!manager || !secret) {
          // Like the worker "use server" transform, fail rather than ship the
          // module body.
          if (findModuleUseCacheDirective(await parseProgramAsync(code))) {
            throw new Error(
              'vinext: cannot compile a "use cache" module in a Web Worker without @vitejs/plugin-rsc.',
            );
          }
          return;
        }
        const { ast, moduleDirective, useServerBoundary, reference, secureExportName } =
          await analyzeModule(manager, secret, code, id);
        if (useServerBoundary) return;
        if (!moduleDirective) {
          checkWorkerModule(ast, id);
          return;
        }
        return transformBrowserModule(transforms, code, ast, id, moduleDirective, {
          reference,
          secureExportName,
          createReference,
        })?.output;
      },
      checkWorkerModule,
    },
    config(config) {
      // mergeConfig appends this to a configured deny list.
      return { server: { fs: { deny: getServerActionsKeyCacheFsDeny(config.server?.fs?.deny) } } };
    },
    configResolved(config) {
      const pluginApi = rscModule.getPluginApi(config);
      const hasRscPlugin = config.plugins.some((plugin) => plugin.name === "rsc");
      if (!pluginApi && options.allowMissingRsc && !hasRscPlugin) return;
      // Read after vinext's config hook has loaded `.env` files.
      referenceSecret ??= createReferenceSecret(
        options.getEncryptionKey?.() ??
          loadOrGenerateServerActionsEncryptionKey({
            root: config.root,
            isBuild: config.command === "build",
          }),
      );
      if (!pluginApi?.manager.serverReferences) {
        throw new Error("vinext: callable use cache requires @vitejs/plugin-rsc 0.5.34 or newer.");
      }
      if (options.allowMissingRsc) {
        const useCacheIndex = config.plugins.findIndex((plugin) => plugin.name === PLUGIN_NAME);
        const useServerIndex = config.plugins.findIndex(
          (plugin) => plugin.name === "rsc:use-server",
        );
        if (useServerIndex !== -1 && useCacheIndex > useServerIndex) {
          throw new Error(
            "vinext: when configuring @vitejs/plugin-rsc manually, vinext({ rsc: false }) must appear before rsc() in the Vite plugins array.",
          );
        }
      }
      manager = pluginApi.manager;
    },
    buildEnd(error) {
      const errors = inlineServerFunctionErrors.get(this.environment);
      if (error || !manager || !errors?.size) return;
      // The App Router's browser graph: its client references and everything
      // they import.
      const graph = new Set<string>();
      const queue = Object.keys(manager.clientReferenceMetaMap);
      for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
        if (graph.has(id)) continue;
        graph.add(id);
        const info = this.getModuleInfo(id);
        if (info) queue.push(...info.importedIds, ...info.dynamicallyImportedIds);
      }
      for (const [id, inlineError] of errors) {
        if (graph.has(id)) this.error({ message: inlineError.message, id });
      }
    },
    transform: {
      filter: {
        id: {
          include: SOURCE_MODULE_ID_RE,
          exclude: [NODE_MODULES_PATH_RE, RESOLVED_VIRTUAL_MODULE_ID_RE],
        },
      },
      handler: transformDirectives,
    },
  };
  // Like Next.js, packages may ship their own "use cache" functions, and an
  // inline "use server" function in a package fails the build outside the RSC
  // graph like one in an app file. Package files don't change, so unlike app
  // files they need no claim cleanup when the directive is absent, and the
  // native code filter keeps the hook off the rest of node_modules.
  const nodeModulesPlugin: Plugin = {
    name: `${PLUGIN_NAME}:node-modules`,
    transform: {
      filter: {
        id: {
          include: NODE_MODULES_SOURCE_MODULE_ID_RE,
          exclude: RESOLVED_VIRTUAL_MODULE_ID_RE,
        },
        code: /use (?:cache|server)/,
      },
      handler: transformDirectives,
    },
  };
  return [plugin, nodeModulesPlugin];
}
