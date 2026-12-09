/**
 * Resolves packages imported by Edge-runtime code with the Edge runtime's
 * export conditions (cloudflare/vinext#1356).
 *
 * Next.js compiles Edge code (middleware, and routes that set
 * `runtime = "edge"`) in its own bundle, whose resolver uses the conditions
 * `edge-light`, `browser`, `module` and `development`/`production`, plus
 * `react-server` in the server layer (Turbopack's
 * `next_edge/context.rs`: `NextRuntime::Edge.custom_resolve_conditions()`
 * with `browser: true` and `module: true`). Node.js routes resolve with `node`.
 * A package whose `exports` map has an `edge-light` or `browser` entry before
 * `node` therefore gives Edge code a different file than Node code.
 *
 * vinext builds every route into the same server environment, which resolves
 * with that environment's conditions: on a Node.js server, Edge code got the
 * `node` file. This plugin keeps one module graph and changes only how a bare
 * package specifier resolves when its importer is Edge-only:
 *
 * - The Edge roots are the middleware (`middleware.*` unless its `config`
 *   says `runtime: "nodejs"`; `proxy.*` always runs on Node.js), App Router
 *   pages whose own `runtime` or nearest layout's is `edge`/`experimental-edge`,
 *   route handlers and layouts that set it themselves, and Pages Router pages
 *   and API routes that set it. A route handler reads only its own exports,
 *   never a layout's (cloudflare/vinext#4039): that is how the request stage
 *   dispatches it, and how Next.js's webpack build treats it.
 * - A project file is Edge-only when Edge roots import it and no Node root
 *   (any other route-convention file, the instrumentation file, Node
 *   middleware) does. A file both import keeps the environment's conditions:
 *   Next.js would bundle it twice, vinext has one copy, and Node routes must
 *   not change.
 * - A package file reached only because an Edge-only importer resolved to it
 *   (the `edge-light.js` an `exports` map picked) resolves its own imports the
 *   same way.
 *
 * - A module the RSC entry loaded for an Edge App Router route carries the
 *   `?__vinext_app_runtime=edge` qualifier (plugins/app-route-runtime.ts):
 *   it is that route's own copy, as Next.js bundles a shared file once per
 *   runtime, so it resolves with the Edge conditions even when Node routes
 *   import the same file. The resolved id keeps the qualifier.
 *
 * It does nothing in environments that already resolve for an Edge runtime
 * (`workerd`, `worker` or `edge-light` conditions, as under the Cloudflare
 * plugin), or in the client environment.
 */
import fs from "node:fs";
import path from "pathslash";
import {
  createIdResolver,
  type DevEnvironment,
  type Environment,
  type Plugin,
  type ResolvedConfig,
  type ViteDevServer,
  type ESTree,
} from "vite";
import {
  parseModuleRecord,
  parseProgram,
  quotedStringAt,
  scriptParserLanguage,
  staticStringValue,
  unwrapExpression,
} from "./ast-utils.js";
import { optimizedDependencySource, type DepsOptimizerLike } from "./cjs-default-import-interop.js";
import { runtimeFromId, withAppRouteRuntime, withoutAppRouteRuntime } from "./app-route-runtime.js";
import { isPagesExternalCandidate } from "./pages-node-externals.js";
import { packageNameFromSpecifier } from "../utils/package-name.js";

const NO_BUNDLED_PACKAGES: ReadonlySet<string> = new Set();

export type EdgeRuntimeProject = {
  root: string;
  appDir: string | null;
  pagesDir: string | null;
  middlewarePath: string | null;
  instrumentationPath: string | null;
  /** The configured page extensions, as `fileMatcher.extensionRegex`. */
  extensionRegex: RegExp;
};

type Runtime = "edge" | "nodejs";

/** The conditions Next.js resolves Edge code with, in the server layer or not. */
export function edgeResolveConditions(reactServer: boolean): string[] {
  return [
    ...(reactServer ? ["react-server"] : []),
    "edge-light",
    "browser",
    "module",
    "development|production",
  ];
}

const EDGE_ENVIRONMENT_CONDITIONS = new Set(["workerd", "worker", "edge-light"]);

/** App Router files that are routes or wrap one. */
const APP_CONVENTION_NAMES = new Set([
  "page",
  "route",
  "layout",
  "template",
  "default",
  "loading",
  "error",
  "global-error",
  "not-found",
  "global-not-found",
  "forbidden",
  "unauthorized",
  "opengraph-image",
  "twitter-image",
  "icon",
  "apple-icon",
  "sitemap",
  "robots",
  "manifest",
]);

const NODE_MODULES_RE = /[\\/]node_modules[\\/]/;

function cleanId(id: string): string {
  return id.split(/[?#]/, 1)[0]!;
}

function isBareSpecifier(id: string): boolean {
  return (
    !id.startsWith(".") &&
    !id.startsWith("/") &&
    !id.startsWith("\0") &&
    !id.startsWith("#") &&
    !path.isAbsolute(id) &&
    !/^[a-z][a-z0-9+.-]*:/i.test(id)
  );
}

function findExportedConst(program: ESTree.Program, name: string): ESTree.Node | null {
  for (const node of program.body) {
    if (node.type !== "ExportNamedDeclaration") continue;
    const declaration = node.declaration;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const declarator of declaration.declarations) {
      if (declarator.id.type === "Identifier" && declarator.id.name === name) {
        return unwrapExpression(declarator.init);
      }
    }
  }
  return null;
}

function runtimeOf(value: string | null): Runtime | null {
  if (value === "edge" || value === "experimental-edge") return "edge";
  if (value === "nodejs") return "nodejs";
  return null;
}

function configRuntime(program: ESTree.Program): Runtime | null {
  const config = findExportedConst(program, "config");
  if (config?.type !== "ObjectExpression") return null;
  for (const property of config.properties) {
    if (property.type !== "Property" || property.computed) continue;
    const key =
      property.key.type === "Identifier" ? property.key.name : staticStringValue(property.key);
    if (key === "runtime") return runtimeOf(staticStringValue(unwrapExpression(property.value)));
  }
  return null;
}

/**
 * The runtime a module declares for itself: `export const runtime`, or for
 * Pages Router modules and middleware, `export const config = { runtime }`
 * (a bare `runtime` export wins, as in Next.js).
 */
export function readDeclaredRuntime(
  code: string,
  file: string,
  readConfig: boolean,
): Runtime | null {
  if (!code.includes("runtime")) return null;
  const lang = scriptParserLanguage(file);
  if (!lang) return null;
  let program: ESTree.Program;
  try {
    program = parseProgram(code, { lang });
  } catch {
    return null;
  }
  const own = runtimeOf(staticStringValue(findExportedConst(program, "runtime")));
  if (own !== null || !readConfig) return own;
  return configRuntime(program);
}

function listFiles(dir: string, extensionRegex: RegExp, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, extensionRegex, out);
    else if (entry.isFile() && extensionRegex.test(entry.name)) out.push(full);
  }
  return out;
}

function readFile(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * The Edge and Node.js entry files of a project. `read` lets a caller that
 * goes on to walk the roots read each file once.
 */
export function collectRuntimeRoots(
  project: EdgeRuntimeProject,
  read: (file: string) => string | null = readFile,
): {
  edge: string[];
  node: string[];
  /** The Edge middleware, which Next.js always compiles in the server layer. */
  middleware: string | null;
} {
  let middleware: string | null = null;
  const edge: string[] = [];
  const node: string[] = [];
  const conventionName = (file: string) => path.basename(file).replace(project.extensionRegex, "");

  if (project.appDir) {
    const files = listFiles(project.appDir, project.extensionRegex).filter((file) =>
      APP_CONVENTION_NAMES.has(conventionName(file)),
    );
    const declared = new Map<string, Runtime | null>();
    for (const file of files) {
      const code = read(file);
      declared.set(file, code === null ? null : readDeclaredRuntime(code, file, false));
    }
    // The runtime each folder's layout declares (the first such layout, in
    // listing order), so a page's lookup walks its ancestors instead of
    // scanning every convention file at each level.
    const layoutRuntimeByDir = new Map<string, Runtime>();
    for (const [file, runtime] of declared) {
      if (runtime === null || conventionName(file) !== "layout") continue;
      const dir = path.dirname(file);
      if (!layoutRuntimeByDir.has(dir)) layoutRuntimeByDir.set(dir, runtime);
    }
    const layoutRuntime = (dir: string): Runtime | null => {
      for (let current = dir; ; current = path.dirname(current)) {
        const runtime = layoutRuntimeByDir.get(current);
        if (runtime !== undefined) return runtime;
        if (current === project.appDir || path.dirname(current) === current) return null;
      }
    };
    for (const file of files) {
      const name = conventionName(file);
      let runtime = declared.get(file) ?? null;
      if (runtime === null && name === "page") {
        runtime = layoutRuntime(path.dirname(file));
      }
      (runtime === "edge" ? edge : node).push(file);
    }
  }

  if (project.pagesDir) {
    for (const file of listFiles(project.pagesDir, project.extensionRegex)) {
      const code = read(file);
      const runtime = code === null ? null : readDeclaredRuntime(code, file, true);
      (runtime === "edge" ? edge : node).push(file);
    }
  }

  if (project.middlewarePath) {
    const isProxy = path.basename(project.middlewarePath).startsWith("proxy.");
    const code = isProxy ? null : read(project.middlewarePath);
    const runtime =
      code === null
        ? "nodejs"
        : (readDeclaredRuntime(code, project.middlewarePath, true) ?? "edge");
    if (runtime === "edge") middleware = project.middlewarePath;
    else node.push(project.middlewarePath);
  }

  if (project.instrumentationPath) node.push(project.instrumentationPath);
  return { edge, node, middleware };
}

type ResolveSpecifier = (specifier: string, importer: string) => Promise<string | undefined>;

// The import specifiers of each project file, by the text they were read
// from. The node, Edge and middleware walks share most files, and a refresh
// after a file event walks the whole graph again, so without it every file was
// parsed up to three times per walk and again on each refresh. Keyed by the
// full text, an edited file is parsed again; comparing the text costs far
// less than parsing it.
const importSpecifiersByFile = new Map<string, { code: string; specifiers: readonly string[] }>();

function cachedImportSpecifiers(code: string, file: string): readonly string[] {
  const cached = importSpecifiersByFile.get(file);
  if (cached && cached.code === code) return cached.specifiers;
  const specifiers = importSpecifiers(code, file);
  importSpecifiersByFile.set(file, { code, specifiers });
  return specifiers;
}

/** The import specifiers of a source file: static, re-exported and literal dynamic. */
function importSpecifiers(code: string, file: string): string[] {
  const lang = scriptParserLanguage(file);
  if (!lang) return [];
  const record = parseModuleRecord(code, lang);
  if (!record) return [];
  const specifiers = new Set<string>();
  for (const entry of record.staticImports) specifiers.add(entry.moduleRequest.value);
  for (const entry of record.staticExports) {
    for (const item of entry.entries) {
      if (item.moduleRequest) specifiers.add(item.moduleRequest.value);
    }
  }
  for (const entry of record.dynamicImports) {
    const value = quotedStringAt(code, entry.moduleRequest);
    if (value !== null) specifiers.add(value);
  }
  return [...specifiers];
}

/**
 * `resolve` answering each (specifier, importer) pair once: the three walks of
 * one collection share most imports, and the project's files don't change
 * resolution within one collection. A rejected resolution stays rejected.
 */
function memoizeResolve(resolve: ResolveSpecifier): ResolveSpecifier {
  const resolved = new Map<string, Promise<string | undefined>>();
  return (specifier, importer) => {
    const key = `${importer}\0${specifier}`;
    let pending = resolved.get(key);
    if (!pending) {
      pending = resolve(specifier, importer);
      resolved.set(key, pending);
    }
    return pending;
  };
}

/** Every project source file (outside node_modules) the roots import, roots included. */
async function reachableProjectFiles(
  roots: readonly string[],
  resolve: ResolveSpecifier,
  read: (file: string) => string | null,
): Promise<Set<string>> {
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const code = read(file);
    if (code === null) continue;
    for (const specifier of cachedImportSpecifiers(code, file)) {
      let resolved: string | undefined;
      try {
        resolved = await resolve(specifier, file);
      } catch {
        continue;
      }
      if (!resolved || resolved.startsWith("\0")) continue;
      const target = cleanId(resolved);
      if (!path.isAbsolute(target) || NODE_MODULES_RE.test(target) || seen.has(target)) continue;
      if (!scriptParserLanguage(target)) continue;
      queue.push(target);
    }
  }
  return seen;
}

/**
 * The project files only Edge code imports. `true` marks the ones only the
 * middleware imports: Next.js compiles middleware in the server layer, so they
 * resolve with `react-server` in every environment.
 */
export async function collectEdgeOnlyFiles(
  project: EdgeRuntimeProject,
  resolve: ResolveSpecifier,
): Promise<Map<string, boolean>> {
  // The root scan and the three walks share most files, which don't change
  // within one collection (the assumption memoizeResolve makes too): each is
  // read once.
  const texts = new Map<string, string | null>();
  const read = (file: string): string | null => {
    let code = texts.get(file);
    if (code === undefined) {
      code = readFile(file);
      texts.set(file, code);
    }
    return code;
  };
  const roots = collectRuntimeRoots(project, read);
  const result = new Map<string, boolean>();
  if (roots.edge.length === 0 && !roots.middleware) return result;
  resolve = memoizeResolve(resolve);
  const node = await reachableProjectFiles(roots.node, resolve, read);
  const routes = await reachableProjectFiles(roots.edge, resolve, read);
  const middleware = roots.middleware
    ? await reachableProjectFiles([roots.middleware], resolve, read)
    : new Set<string>();
  for (const file of routes) if (!node.has(file)) result.set(file, false);
  for (const file of middleware) {
    if (!node.has(file) && !routes.has(file)) result.set(file, true);
  }
  return result;
}

export function createEdgeRuntimeConditionsPlugin(
  getProject: () => EdgeRuntimeProject | null,
): Plugin {
  let config: ResolvedConfig;
  let projectResolver: ReturnType<typeof createIdResolver> | undefined;
  const edgeResolvers = new Map<boolean, ReturnType<typeof createIdResolver>>();
  let edgeOnly: Promise<Map<string, boolean>> | null = null;
  // Package files an Edge-only importer resolved to with the Edge conditions.
  const edgePackageFiles = new Map<string, boolean>();
  let server: ViteDevServer | undefined;

  function appliesTo(environment: Environment): boolean {
    if (environment.config.consumer !== "server") return false;
    return !environment.config.resolve.conditions.some((condition) =>
      EDGE_ENVIRONMENT_CONDITIONS.has(condition),
    );
  }

  function edgeOnlyFiles(environment: Environment): Promise<Map<string, boolean>> {
    if (!edgeOnly) {
      const project = getProject();
      if (!project) {
        edgeOnly = Promise.resolve(new Map());
      } else {
        projectResolver ??= createIdResolver(config);
        const resolver = projectResolver;
        edgeOnly = collectEdgeOnlyFiles(project, (specifier, importer) =>
          resolver(environment, specifier, importer),
        );
      }
    }
    return edgeOnly;
  }

  async function refresh(): Promise<void> {
    if (!edgeOnly || !server) return;
    const previous = await edgeOnly.catch(() => new Map<string, boolean>());
    edgeOnly = null;
    const environment = Object.values(server.environments).find(appliesTo);
    if (!environment) return;
    const next = await edgeOnlyFiles(environment);
    const changed = new Set<string>();
    for (const [file, layer] of previous) if (next.get(file) !== layer) changed.add(file);
    for (const [file, layer] of next) if (previous.get(file) !== layer) changed.add(file);
    if (changed.size === 0) return;
    edgePackageFiles.clear();
    for (const devEnvironment of Object.values(server.environments) as DevEnvironment[]) {
      if (!appliesTo(devEnvironment)) continue;
      for (const file of changed) {
        for (const module of devEnvironment.moduleGraph.getModulesByFile(file) ?? []) {
          devEnvironment.moduleGraph.invalidateModule(module);
        }
      }
    }
  }

  return {
    name: "vinext:edge-runtime-conditions",
    enforce: "pre",
    configResolved(resolvedConfig) {
      config = resolvedConfig;
    },
    configureServer(devServer) {
      server = devServer;
      const onChange = (file: string) => {
        if (!scriptParserLanguage(file) || NODE_MODULES_RE.test(file)) return;
        void refresh();
      };
      devServer.watcher.on("add", onChange);
      devServer.watcher.on("change", onChange);
      devServer.watcher.on("unlink", onChange);
    },
    buildStart() {
      if (!server) {
        edgeOnly = null;
        edgePackageFiles.clear();
      }
    },
    resolveId: {
      order: "pre",
      // Bare specifiers only (`isBareSpecifier` decides): without a filter the
      // hook runs in JS for every resolution of the build.
      filter: { id: /^(?![./\0#]|[a-z][a-z0-9+.-]*:)/i },
      async handler(id, importer, options) {
        if (!importer || !isBareSpecifier(id) || !appliesTo(this.environment)) return null;
        const importerFile = cleanId(importer);
        // An Edge route's own module copy (cloudflare/vinext#2935).
        const routeRuntimeCopy = runtimeFromId(importer) === "edge";
        let middlewareLayer = routeRuntimeCopy ? false : edgePackageFiles.get(importerFile);
        if (middlewareLayer === undefined) {
          middlewareLayer = (await edgeOnlyFiles(this.environment)).get(importerFile);
          if (middlewareLayer === undefined) return null;
        }

        const resolved = await this.resolve(id, importer, { ...options, skipSelf: true });
        if (!resolved || resolved.id.startsWith("\0")) return resolved;
        // A Pages production build leaves a Pages file's packages external
        // (plugins/pages-node-externals.ts), and Node then loads them with
        // its `node` condition. Next.js externalizes only Node.js Pages code:
        // an Edge API route or page compiles in the Edge bundle, where every
        // package is bundled with the Edge conditions (webpack's
        // handleExternals runs for the server compiler only,
        // build/webpack-config.ts; Turbopack's edge context installs no
        // ExternalCjsModulesResolvePlugin, crates/next-core/src/next_edge/context.rs).
        // So an Edge-only importer bundles the file the Edge conditions pick.
        // An App Router route copy keeps the externals its graph decided, and
        // React, `next` and vinext stay external: the Edge route shares the
        // renderer's single copy, as Next.js's Edge bundle shares its own.
        // Dev keeps Vite's externals: its module runner loads an external
        // CommonJS package natively, and can't evaluate one it inlines.
        if (resolved.external) {
          const packageName = packageNameFromSpecifier(id);
          if (
            config.command !== "build" ||
            routeRuntimeCopy ||
            !packageName ||
            !isPagesExternalCandidate(packageName, NO_BUNDLED_PACKAGES)
          ) {
            return resolved;
          }
        }
        const reactServer =
          middlewareLayer || this.environment.config.resolve.conditions.includes("react-server");
        let edgeResolver = edgeResolvers.get(reactServer);
        if (!edgeResolver) {
          edgeResolver = createIdResolver(config, {
            conditions: edgeResolveConditions(reactServer),
          });
          edgeResolvers.set(reactServer, edgeResolver);
        }
        const edgeId = await edgeResolver(
          this.environment,
          id,
          routeRuntimeCopy ? withoutAppRouteRuntime(importer) : importer,
        );
        if (!edgeId || !path.isAbsolute(cleanId(edgeId))) return resolved;
        if (resolved.external) {
          edgePackageFiles.set(cleanId(edgeId), middlewareLayer);
          return { id: edgeId };
        }
        // vinext:app-route-runtime left this import canonical on purpose: a
        // framework package or a "use client" boundary keeps one identity.
        if (routeRuntimeCopy && runtimeFromId(resolved.id) !== "edge") return resolved;

        let resolvedFile = cleanId(resolved.id);
        const depsOptimizer = (this.environment as { depsOptimizer?: DepsOptimizerLike })
          .depsOptimizer;
        if (depsOptimizer)
          resolvedFile = optimizedDependencySource(depsOptimizer, resolvedFile) ?? resolvedFile;
        if (path.resolve(resolvedFile) === path.resolve(cleanId(edgeId))) return resolved;

        if (routeRuntimeCopy) return { id: withAppRouteRuntime(edgeId, "edge") };
        edgePackageFiles.set(cleanId(edgeId), middlewareLayer);
        return { id: edgeId };
      },
    },
  };
}
