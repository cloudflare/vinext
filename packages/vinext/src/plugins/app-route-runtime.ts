/**
 * Gives each App Router route's module graph the runtime the route runs on
 * (cloudflare/vinext#2935, ported from the PR by @james-elicx).
 *
 * Next.js compiles Edge routes and Node.js routes into separate bundles, each
 * stamped with its own `process.env.NEXT_RUNTIME` (build/define-env.ts). A
 * module both import, like test/e2e/app-dir/next-after-app-deploy's
 * `path-prefix.js` (`'/' + process.env.NEXT_RUNTIME`), therefore evaluates once
 * per runtime. vinext builds every route into one server environment, so the
 * shared module saw "nodejs" from an Edge route too, and an Edge route's
 * `after()` revalidated `/nodejs/...` instead of `/edge/...`.
 *
 * The cause chain this plugin breaks:
 * 1. The RSC entry imports an Edge route's modules with an internal
 *    `?__vinext_app_runtime=edge` query (entries/app-rsc-manifest.ts).
 * 2. `resolveId` carries that query to every user module the route imports,
 *    so Vite keeps a second instance of each, as Next.js keeps a second copy.
 * 3. `transform` stamps `process.env.NEXT_RUNTIME` in those copies with the
 *    route's runtime, after `vinext:next-runtime-fold` folded comparisons on it.
 * 4. Server actions a client boundary of an Edge route imports get an
 *    Edge-qualified plugin-rsc reference, and the action dispatch maps the
 *    canonical action id to it (server/app-server-action-runtime.ts).
 *
 * Framework packages (React, plugin-rsc, next, vinext) and `"use client"`
 * boundaries keep one identity: they own shared state, as Next.js route bundles
 * share one framework runtime. Package export conditions for the Edge copies
 * come from plugins/edge-runtime-conditions.ts, which treats an importer with
 * the Edge qualifier as Edge-only.
 */
import { readFile } from "node:fs/promises";
import MagicString from "magic-string";
import path, { toSlash } from "pathslash";
import type { ESTree, Plugin, ResolvedConfig } from "vite";
import type { PluginApi } from "@vitejs/plugin-rsc";
import type { AppRouteRuntime } from "../build/app-route-runtime.js";
import { resolveVinextPackageRoot } from "../utils/vinext-root.js";
import { isIdentifierNamed, parseProgram, scriptParserLanguage, walkAst } from "./ast-utils.js";
import { withoutPluginHooks } from "./environment.js";

const APP_ROUTE_RUNTIME_QUERY = "__vinext_app_runtime";

/**
 * Hook filter for project JS/TS modules, including an Edge route's own copy
 * (`page.tsx?__vinext_app_runtime=edge`). Transforms that apply to source
 * modules must admit the qualifier, or the Edge copy skips them.
 */
export const APP_ROUTE_SCRIPT_MODULE_ID_RE =
  /\.(?:tsx?|jsx?|mjs)(?:\?(?:[^#]+&)?__vinext_app_runtime=(?:edge|nodejs)(?:&[^#]*)?)?$/;
const APP_ROUTE_RUNTIME_REFERENCE_OWNER = "vinext:app-route-runtime";
const VITE_RSC_ENCRYPTION_KEY_ID = "\0virtual:vite-rsc/encryption-key";

const SCRIPT_EXTENSION_RE = /\.(?:[cm]?[jt]sx?)$/i;
const NON_SCRIPT_EXTENSION_RE =
  /\.(?:avif|bmp|css|csv|eot|gif|html?|ico|jpe?g|json|md|mp3|mp4|ogg|otf|pdf|png|svg|tiff?|txt|wav|webm|webp|woff2?|wasm|xml|ya?ml)$/i;
const NON_EXECUTABLE_SCRIPT_QUERY_KEYS = new Set([
  "inline",
  "no-inline",
  "raw",
  "sharedworker",
  "url",
  "worker",
]);
const VINEXT_PACKAGE_ROOT = resolveVinextPackageRoot();
const FRAMEWORK_RUNTIME_SINGLETON_PATH_RE =
  /(?:^|\/)node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(?:@vinext\/[^/]+|@vitejs\/plugin-rsc|next|react|react-dom|react-server-dom-webpack|scheduler|vinext)(?:\/|$)/;
const FRAMEWORK_RUNTIME_SINGLETONS = [
  "@vitejs/plugin-rsc",
  "next",
  "react",
  "react-dom",
  "react-server-dom-webpack",
  "scheduler",
  "vinext",
] as const;

function isFrameworkRuntimeSingleton(source: string, resolvedId: string): boolean {
  const isFrameworkSpecifier =
    source.startsWith("@vinext/") ||
    FRAMEWORK_RUNTIME_SINGLETONS.some(
      (specifier) => source === specifier || source.startsWith(`${specifier}/`),
    );
  if (isFrameworkSpecifier) return true;

  const resolvedPathname = toSlash(splitId(resolvedId).pathname);
  if (
    resolvedPathname.startsWith("\0vinext-") ||
    resolvedPathname.startsWith("\0virtual:vinext-") ||
    resolvedPathname.startsWith("virtual:vinext-")
  ) {
    return true;
  }
  if (FRAMEWORK_RUNTIME_SINGLETON_PATH_RE.test(resolvedPathname)) return true;
  if (!path.isAbsolute(resolvedPathname)) return false;

  const relativeToVinext = path.relative(VINEXT_PACKAGE_ROOT, resolvedPathname);
  return (
    relativeToVinext === "" || (!relativeToVinext.startsWith("../") && relativeToVinext !== "..")
  );
}

/**
 * Whether a resolved module is framework runtime (React, plugin-rsc, next,
 * vinext and its virtual modules) that keeps one identity in every runtime.
 */
export function isAppRouteRuntimeSharedModule(resolvedId: string): boolean {
  return isFrameworkRuntimeSingleton("", resolvedId);
}

function splitId(id: string): { pathname: string; query: string; search: URLSearchParams } {
  const queryIndex = id.indexOf("?");
  const query = queryIndex === -1 ? "" : id.slice(queryIndex + 1);
  return {
    pathname: queryIndex === -1 ? id : id.slice(0, queryIndex),
    query,
    search: new URLSearchParams(query),
  };
}

/** The module id without vinext's internal route-runtime qualifier. */
export function withoutAppRouteRuntime(id: string): string {
  const { pathname, query } = splitId(id);
  const remainingQuery = query
    .split("&")
    .filter((part) => part.split("=", 1)[0] !== APP_ROUTE_RUNTIME_QUERY)
    .join("&");
  return remainingQuery ? `${pathname}?${remainingQuery}` : pathname;
}

/** The route runtime an internal module id was qualified with, if any. */
export function runtimeFromId(id: string): AppRouteRuntime | null {
  const runtime = splitId(id).search.get(APP_ROUTE_RUNTIME_QUERY);
  return runtime === "edge" || runtime === "nodejs" ? runtime : null;
}

export function withAppRouteRuntime(id: string, runtime: AppRouteRuntime): string {
  const idWithoutRuntime = withoutAppRouteRuntime(id);
  return `${idWithoutRuntime}${idWithoutRuntime.includes("?") ? "&" : "?"}${APP_ROUTE_RUNTIME_QUERY}=${runtime}`;
}

type ServerReferenceStore = Pick<
  PluginApi["manager"]["serverReferences"],
  "metaMap" | "replaceClaim" | "resolve"
>;

type CreateAppRouteRuntimePluginOptions = {
  onEdgeServerReference?: (importId: string, config: ResolvedConfig) => Promise<void> | void;
};

/**
 * Allow plugin-rsc's dev reference validator to admit the edge-qualified id.
 * Loading the action immediately afterward runs plugin-rsc's normal transform,
 * which replaces this placeholder with the discovered export metadata.
 */
export function registerAppRouteRuntimeDevServerReference(
  serverReferences: ServerReferenceStore,
  canonicalImportId: string,
): void {
  const edgeImportId = withAppRouteRuntime(canonicalImportId, "edge");
  if (serverReferences.metaMap.has(edgeImportId)) return;

  serverReferences.replaceClaim(APP_ROUTE_RUNTIME_REFERENCE_OWNER, edgeImportId, {
    ...serverReferences.resolve(edgeImportId, "rsc"),
    exportNames: [],
  });
}

/**
 * Register edge-qualified loaders before plugin-rsc generates its production
 * server-reference module. Client boundaries stay canonical, so an action
 * imported only by client code is otherwise absent from the edge graph.
 */
export function registerAppRouteRuntimeServerReferences(
  serverReferences: ServerReferenceStore,
  edgeServerReferenceImportIds: Iterable<string>,
): void {
  const byImportId = new Map(
    [...serverReferences.metaMap.values()].map((meta) => [meta.importId, meta]),
  );

  for (const canonicalImportId of edgeServerReferenceImportIds) {
    const canonicalMeta = byImportId.get(canonicalImportId);
    if (!canonicalMeta) continue;

    const edgeImportId = withAppRouteRuntime(canonicalMeta.importId, "edge");
    if (serverReferences.metaMap.has(edgeImportId)) continue;

    serverReferences.replaceClaim(APP_ROUTE_RUNTIME_REFERENCE_OWNER, edgeImportId, {
      ...serverReferences.resolve(edgeImportId, "rsc"),
      exportNames: canonicalMeta.exportNames,
    });
  }
}

export function createAppRouteRuntimeServerReferenceMap(
  serverReferences: Pick<ServerReferenceStore, "metaMap">,
): Record<string, string> {
  const metas = [...serverReferences.metaMap.values()];
  const byImportId = new Map(metas.map((meta) => [meta.importId, meta]));
  const runtimeMap: Record<string, string> = {};

  for (const edgeMeta of metas) {
    if (runtimeFromId(edgeMeta.importId) !== "edge") continue;
    const canonicalMeta = byImportId.get(withoutAppRouteRuntime(edgeMeta.importId));
    if (!canonicalMeta || canonicalMeta.referenceKey === edgeMeta.referenceKey) continue;
    runtimeMap[canonicalMeta.referenceKey] = edgeMeta.referenceKey;
  }

  return runtimeMap;
}

function canLoadAsScriptModule(id: string): boolean {
  const { pathname, search } = splitId(id);
  if (pathname === VITE_RSC_ENCRYPTION_KEY_ID) return false;
  if ([...search.keys()].some((key) => NON_EXECUTABLE_SCRIPT_QUERY_KEYS.has(key))) return false;
  if (pathname.toLowerCase().endsWith(".mdx")) {
    // Plain MDX is executable source after vinext's MDX transform. Preserve
    // query imports such as ?raw/?url as assets; only vinext's own runtime
    // qualifier is allowed to remain on a script-classified MDX module.
    return [...search.keys()].every((key) => key === APP_ROUTE_RUNTIME_QUERY);
  }
  return (
    pathname.startsWith("\0") ||
    pathname.startsWith("virtual:") ||
    SCRIPT_EXTENSION_RE.test(pathname) ||
    !NON_SCRIPT_EXTENSION_RE.test(pathname)
  );
}

type ModuleDirectives = { useClient: boolean; useServer: boolean };
const NO_MODULE_DIRECTIVES: ModuleDirectives = { useClient: false, useServer: false };

async function readModuleDirectives(id: string): Promise<ModuleDirectives> {
  const pathname = splitId(id).pathname;
  if (!path.isAbsolute(pathname) || pathname.startsWith("\0")) return NO_MODULE_DIRECTIVES;

  let code: string;
  try {
    code = await readFile(pathname, "utf8");
  } catch {
    return NO_MODULE_DIRECTIVES;
  }

  try {
    const ast = parseProgram(code, { lang: scriptParserLanguage(pathname) ?? "jsx" });
    let useClient = false;
    let useServer = false;
    for (const statement of ast.body) {
      if (statement.type !== "ExpressionStatement" || typeof statement.directive !== "string") {
        break;
      }
      if (statement.directive === "use client") useClient = true;
      if (statement.directive === "use server") useServer = true;
    }
    return { useClient, useServer };
  } catch {
    return NO_MODULE_DIRECTIVES;
  }
}

function replaceNextRuntime(code: string, id: string, runtime: AppRouteRuntime) {
  let ast: ESTree.Program;
  try {
    ast = parseProgram(code, { lang: scriptParserLanguage(splitId(id).pathname) ?? "jsx" });
  } catch {
    return null;
  }

  const output = new MagicString(code);
  let changed = false;
  walkAst(ast, (node) => {
    // Only the static member chain `process.env.NEXT_RUNTIME`, as Next.js's
    // DefinePlugin replaces it.
    if (node.type !== "MemberExpression" || node.computed) return;
    const object = node.object;
    if (
      !isIdentifierNamed(node.property, "NEXT_RUNTIME") ||
      object.type !== "MemberExpression" ||
      object.computed ||
      !isIdentifierNamed(object.property, "env") ||
      !isIdentifierNamed(object.object, "process")
    ) {
      return;
    }
    output.overwrite(node.start, node.end, JSON.stringify(runtime));
    changed = true;
    return false;
  });
  if (!changed) return null;
  return {
    code: output.toString(),
    map: output.generateMap({ hires: "boundary", includeContent: true, source: id }),
  };
}

export function createAppRouteRuntimePlugin(
  pluginOptions: CreateAppRouteRuntimePluginOptions = {},
): Plugin {
  const edgeClientModules = new Set<string>();
  const moduleDirectives = new Map<string, Promise<ModuleDirectives>>();

  function getModuleDirectives(id: string): Promise<ModuleDirectives> {
    const pathname = toSlash(splitId(id).pathname);
    const cached = moduleDirectives.get(pathname);
    if (cached) return cached;
    const directives = readModuleDirectives(pathname);
    moduleDirectives.set(pathname, directives);
    return directives;
  }

  const plugin: Plugin = {
    name: "vinext:app-route-runtime",
    enforce: "pre",
    // The browser build only strips the qualifier from a request that carries
    // it, which has a query, and its transform never applies. Rolldown skips
    // the call for every other import natively instead of calling into JS.
    applyToEnvironment(environment) {
      const resolveId = plugin.resolveId;
      if (environment.name !== "client" || typeof resolveId !== "function") return true;
      return {
        ...withoutPluginHooks(plugin, ["resolveId", "transform"]),
        resolveId: { filter: { id: /\?/ }, handler: resolveId },
      };
    },
    watchChange(id) {
      moduleDirectives.delete(toSlash(splitId(id).pathname));
    },
    async resolveId(source, importer, options) {
      if (this.environment?.name === "client") {
        if (!runtimeFromId(source)) return null;
        return this.resolve(withoutAppRouteRuntime(source), importer, {
          ...options,
          skipSelf: true,
        });
      }

      if (!importer || options?.isEntry) return null;
      const runtime = runtimeFromId(importer);
      const canonicalImporter = withoutAppRouteRuntime(importer);
      const isEdgeClientImport = edgeClientModules.has(canonicalImporter);
      if (!runtime && !isEdgeClientImport) return null;

      const resolved = await this.resolve(source, withoutAppRouteRuntime(importer), {
        ...options,
        skipSelf: true,
      });
      if (!resolved || resolved.external || !canLoadAsScriptModule(resolved.id)) {
        return resolved;
      }

      // These packages own shared React/RSC/framework state. Giving them a
      // second query-qualified identity splits dispatchers, request contexts,
      // asset transforms, and plugin-rsc registries. The matched user route
      // graph still receives the runtime qualifier, but stops at this runtime
      // boundary just as separate Next.js route bundles share their framework
      // runtime.
      if (isFrameworkRuntimeSingleton(source, resolved.id)) return resolved;

      const canonicalResolvedId = withoutAppRouteRuntime(resolved.id);
      const directives = await getModuleDirectives(resolved.id);
      // The RSC scan stops at a canonical client boundary. Remember that the
      // boundary belongs to an edge route so the following SSR reference scan
      // can carry that reachability through client imports to `use server`.
      if (runtime === "edge" && directives.useClient) {
        edgeClientModules.add(canonicalResolvedId);
      }
      if (isEdgeClientImport) {
        if (directives.useServer) {
          await pluginOptions.onEdgeServerReference?.(canonicalResolvedId, this.environment.config);
        } else {
          edgeClientModules.add(canonicalResolvedId);
        }
      }

      if (!runtime || directives.useClient) return resolved;
      return {
        ...resolved,
        id: withAppRouteRuntime(resolved.id, runtime),
      };
    },
    transform: {
      filter: { id: /[?&]__vinext_app_runtime=(?:edge|nodejs)(?:&|$)/ },
      handler(code, id) {
        if (this.environment?.name === "client") return null;
        const runtime = runtimeFromId(id);
        if (!runtime || !code.includes("process.env.NEXT_RUNTIME")) return null;
        return replaceNextRuntime(code, id, runtime);
      },
    },
  };
  return plugin;
}
