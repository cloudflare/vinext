import type {
  DevEnvironment,
  EnvironmentModuleGraph,
  EnvironmentModuleNode,
  TransformResult,
  ViteDevServer,
} from "vite";
import {
  parseModuleRecord,
  quotedStringAt,
  runtimeStaticDependencySpecifiers,
} from "../plugins/ast-utils.js";
import type { PagesDevGlobalCssImportCheck } from "../plugins/pages-global-css-imports.js";
import type { ModuleImporter } from "./instrumentation.js";
import { escapeHtmlAttr } from "./html.js";
import { getManifestFilesForModule } from "./pages-asset-tags.js";
import { createPagesDevAssetUrl, createPagesDevModuleUrl } from "./pages-dev-module-url.js";

const DEV_STYLESHEET_ASSET_RE = /\.(?:css|scss|sass)$/i;
// Case-sensitive, like Vite's CSS_LANGS_RE: Vite serves `theme.CSS` as
// JavaScript, so the walk follows its imports.
const DEV_STYLESHEET_MODULE_RE = /\.(?:css|scss|sass)(?:$|[?#])/;
// These Vite query modes replace the imported module instead of executing it
// in the current document. `inline` and `direct` only have that meaning for
// stylesheets; plain JavaScript carrying those queries still executes. Vite's
// asset and worker loader matchers require bare flags. Its broader
// SPECIAL_QUERY_RE uses `\b` only to filter unrelated plugin hooks; it does
// not define loader behavior. Thus `?raw=false` still executes as JavaScript.
const NON_EXECUTING_MODULE_QUERY_RE = /[?&](?:raw|url|worker|sharedworker)(?:&|$)/;
const NON_INJECTING_STYLESHEET_QUERY_RE = /[?&](?:raw|url|worker|sharedworker|inline|direct)\b/;

type PagesClientAssetsModule = {
  default?: {
    ssrManifest?: Record<string, string[]>;
  };
};

type PagesDevStylesheetAsset = {
  href: string;
  viteDevId: string | null;
};

export function isViteStylesheetGraphTraversalBoundary(
  moduleNode: Pick<EnvironmentModuleNode, "url">,
): boolean {
  return (
    NON_EXECUTING_MODULE_QUERY_RE.test(moduleNode.url) ||
    (DEV_STYLESHEET_MODULE_RE.test(moduleNode.url) &&
      NON_INJECTING_STYLESHEET_QUERY_RE.test(moduleNode.url))
  );
}

export function isViteInjectedStylesheetModule(
  moduleNode: Pick<EnvironmentModuleNode, "type" | "url">,
): boolean {
  return (
    !isViteStylesheetGraphTraversalBoundary(moduleNode) &&
    (moduleNode.type === "css" || DEV_STYLESHEET_MODULE_RE.test(moduleNode.url))
  );
}

type TransformedStylesheetAssets = {
  assets: readonly PagesDevStylesheetAsset[];
  /**
   * The css-global error for the walked graph, or null when it has none. It
   * applies only while the check is enabled, which the caller reads.
   */
  globalCssImportError: string | null;
  /** Each module the walk read, with the transform result it read. */
  visited: readonly (readonly [EnvironmentModuleNode, TransformResult | null])[];
  /** The file of each module the walk read or failed to transform. */
  files: readonly string[];
};

const transformedStylesheetAssetsCache = new WeakMap<
  ViteDevServer,
  Map<string, TransformedStylesheetAssets>
>();
const transformedStylesheetAssetsWatchers = new WeakSet<ViteDevServer>();

function adoptableViteDevId(id: string | null | undefined): string | null {
  // Vite passes its resolved transform id, including any query, straight to
  // updateStyle(). A null byte cannot survive HTML parsing, so virtual ids
  // using Rollup's \0 convention cannot be adopted by a server-rendered tag.
  return id && !id.includes("\0") ? id : null;
}

/** Resolve the exact id Vite's CSS transform passes to updateStyle(). */
export async function resolvePagesDevStylesheetId(
  moduleGraph: Pick<EnvironmentModuleGraph, "resolveUrl">,
  url: string,
  resolvedId?: string | null,
): Promise<string | null> {
  const knownId = adoptableViteDevId(resolvedId);
  if (knownId) return knownId;
  if (resolvedId?.includes("\0")) return null;

  try {
    // Vite's transform middleware decodes the request URL before handing it
    // to the module graph. Do the same for manifest-only assets that have not
    // passed through transformRequest yet.
    const [, id] = await moduleGraph.resolveUrl(decodeURI(url));
    return adoptableViteDevId(id);
  } catch {
    return null;
  }
}

async function collectManifestStylesheetAssets(
  server: ViteDevServer,
  runner: ModuleImporter,
  moduleIds: (string | null | undefined)[],
): Promise<PagesDevStylesheetAsset[]> {
  let ssrManifest: Record<string, string[]> | undefined;
  try {
    const pagesClientAssets = (await runner.import(
      "virtual:vinext-pages-client-assets",
    )) as PagesClientAssetsModule;
    ssrManifest = pagesClientAssets.default?.ssrManifest;
  } catch {
    return [];
  }
  if (!ssrManifest || moduleIds.length === 0) return [];

  const moduleGraph = server.environments.client?.moduleGraph;
  const seen = new Set<string>();
  const assets: PagesDevStylesheetAsset[] = [];
  for (const moduleId of moduleIds) {
    const files = getManifestFilesForModule(ssrManifest, moduleId);
    if (!files) continue;
    for (const file of files) {
      if (!DEV_STYLESHEET_ASSET_RE.test(file) || seen.has(file)) continue;
      seen.add(file);
      const href = createPagesDevAssetUrl(file);
      assets.push({
        href,
        viteDevId: moduleGraph ? await resolvePagesDevStylesheetId(moduleGraph, href) : null,
      });
    }
  }
  return assets;
}

/**
 * Whether the transformed code of `importer` imports `dependency`, statically
 * or with `import()`. Vite also records the files a plugin adds with
 * `addWatchFile()` as imported modules, such as the asset of a
 * `new URL("./global.css", import.meta.url)` reference, which the page never
 * loads as a module.
 */
async function importsModule(
  environment: DevEnvironment,
  importer: EnvironmentModuleNode,
  dependency: EnvironmentModuleNode,
): Promise<boolean> {
  const code = importer.transformResult?.code;
  if (code === undefined) return false;
  const record = parseModuleRecord(code, "js");
  if (!record) return false;
  const specifiers = [
    ...runtimeStaticDependencySpecifiers(code, record, "js"),
    ...record.dynamicImports.flatMap(
      (dynamicImport) => quotedStringAt(code, dynamicImport.moduleRequest) ?? [],
    ),
  ];
  // Vite's import analysis prefixes the browser URLs it writes with `base`.
  const base = environment.config.base;
  for (const specifier of specifiers) {
    let url =
      base !== "/" && specifier.startsWith(base) ? specifier.slice(base.length - 1) : specifier;
    if (!url.startsWith("/")) continue;
    // Vite's unwrapId(), as its transform middleware applies it.
    if (url.startsWith("/@id/")) url = url.slice("/@id/".length).replace("__x00__", "\0");
    if ((await environment.moduleGraph.getModuleByUrl(url)) === dependency) return true;
  }
  return false;
}

function isCurrent(walk: TransformedStylesheetAssets): boolean {
  // Vite clears a module's transform result when it invalidates the module,
  // which can happen after this module's watcher cleared the cache: a walk
  // whose modules have since been invalidated or transformed again is stale.
  return walk.visited.every(
    ([moduleNode, transformResult]) => moduleNode.transformResult === transformResult,
  );
}

async function collectTransformedStylesheetAssets(
  server: ViteDevServer,
  moduleIds: (string | null | undefined)[],
  globalCssCheck?: PagesDevGlobalCssImportCheck,
): Promise<TransformedStylesheetAssets> {
  const clientEnvironment = server.environments.client;
  if (!clientEnvironment) {
    return { assets: [], globalCssImportError: null, visited: [], files: [] };
  }

  const cachedServerAssets = transformedStylesheetAssetsCache.get(server);
  const cache = cachedServerAssets ?? new Map<string, TransformedStylesheetAssets>();
  if (!cachedServerAssets) transformedStylesheetAssetsCache.set(server, cache);
  if (!transformedStylesheetAssetsWatchers.has(server)) {
    transformedStylesheetAssetsWatchers.add(server);
    const clearCache = () => cache.clear();
    server.watcher.on("add", clearCache);
    server.watcher.on("change", clearCache);
    server.watcher.on("unlink", clearCache);
  }

  const rootIds = moduleIds.filter((moduleId): moduleId is string => Boolean(moduleId));
  // Modules the walk only checks: their stylesheets are not the page's.
  const checkedIds = globalCssCheck?.runtimeModules() ?? [];
  const cacheKey = globalCssCheck
    ? `${rootIds.join("\0")}\0\0${checkedIds.join("\0")}`
    : rootIds.join("\0");
  const cachedAssets = cache.get(cacheKey);
  if (cachedAssets && isCurrent(cachedAssets)) return cachedAssets;

  const assets: PagesDevStylesheetAsset[] = [];
  const assetKeyIndexes = new Map<string, number>();
  const seenModules = new Set<string>();
  const visited: [EnvironmentModuleNode, TransformResult | null][] = [];
  const files = new Set<string>();
  // A module that failed to transform, or whose result Vite didn't install,
  // has no result to compare in isCurrent().
  let incomplete = false;
  // Each edge to a stylesheet that fails the check, and each JavaScript edge
  // the walk followed, to confirm a failing edge's path against the
  // importers' code: only for a failing edge, after the walk.
  const failingEdges: {
    importer: EnvironmentModuleNode;
    stylesheet: EnvironmentModuleNode;
    error: string;
  }[] = [];
  const roots = new Set<EnvironmentModuleNode>();
  const importersOf = new Map<EnvironmentModuleNode, Set<EnvironmentModuleNode>>();
  async function addStylesheet(moduleNode: EnvironmentModuleNode): Promise<void> {
    const href = createViteStylesheetHref(moduleNode.url);
    const viteDevId = await resolvePagesDevStylesheetId(
      clientEnvironment.moduleGraph,
      moduleNode.url,
      moduleNode.id,
    );
    appendStylesheetAsset(assets, assetKeyIndexes, {
      href,
      viteDevId,
    });
  }
  async function visitModule(moduleUrl: string, collect: boolean, isRoot: boolean): Promise<void> {
    if (seenModules.has(moduleUrl)) {
      // An earlier root's walk can reach a root through an edge that isn't a
      // real import (a watched file): it is still a root.
      if (isRoot) {
        const moduleNode = await clientEnvironment.moduleGraph.getModuleByUrl(moduleUrl);
        if (moduleNode) roots.add(moduleNode);
      }
      return;
    }
    seenModules.add(moduleUrl);
    try {
      const transformResult = await clientEnvironment.transformRequest(moduleUrl);
      const moduleNode = await clientEnvironment.moduleGraph.getModuleByUrl(moduleUrl);
      if (!moduleNode) return;
      if (isRoot) roots.add(moduleNode);
      // Vite doesn't install a result it computed while the module was
      // invalidated: the module keeps no result to compare in isCurrent().
      if (transformResult === null || moduleNode.transformResult !== transformResult) {
        incomplete = true;
      }
      visited.push([moduleNode, moduleNode.transformResult]);
      if (moduleNode.file) files.add(moduleNode.file);
      for (const importedModule of moduleNode.importedModules) {
        // Like `next dev`, check each edge of the page's client graph to a
        // stylesheet, including the edges this walk doesn't follow: the
        // check itself skips the queries that add no global CSS.
        if (
          globalCssCheck &&
          moduleNode.id &&
          importedModule.id &&
          DEV_STYLESHEET_MODULE_RE.test(importedModule.url)
        ) {
          const error = globalCssCheck.check(server.config.root, moduleNode.id, importedModule.id);
          if (error !== null) {
            failingEdges.push({ importer: moduleNode, stylesheet: importedModule, error });
          }
        }
        // Vite can retain the underlying CSS file as a graph dependency of a
        // special-query wrapper (for example, `style.css?raw` points at
        // `style.css`). The browser does not execute that file as a stylesheet,
        // so the wrapper is also a traversal boundary.
        if (isViteStylesheetGraphTraversalBoundary(importedModule)) continue;
        if (isViteInjectedStylesheetModule(importedModule)) {
          if (collect && !importedModule.url.startsWith("//")) await addStylesheet(importedModule);
        } else if (importedModule.type === "js") {
          if (globalCssCheck) {
            let importers = importersOf.get(importedModule);
            if (!importers) importersOf.set(importedModule, (importers = new Set()));
            importers.add(moduleNode);
          }
          await visitModule(importedModule.url, collect, false);
        }
      }
    } catch {
      // Preserve the source-manifest fallback when a third-party client
      // transform fails while the server render itself remains valid.
      incomplete = true;
      const moduleNode = await clientEnvironment.moduleGraph.getModuleByUrl(moduleUrl);
      if (moduleNode?.file) files.add(moduleNode.file);
    }
  }

  // The page's own graph first, so a module it shares with a checked-only
  // root still contributes its stylesheets.
  for (const moduleId of rootIds) {
    await visitModule(createPagesDevModuleUrl(server.config.root, moduleId, "/"), true, true);
  }
  for (const moduleId of checkedIds) {
    // Vite's module graph keeps a virtual module under its id, the URL its
    // transform middleware gets once it unwraps `/@id/__x00__`.
    const moduleUrl = moduleId.startsWith("\0")
      ? moduleId
      : createPagesDevModuleUrl(server.config.root, moduleId, "/");
    await visitModule(moduleUrl, false, true);
  }

  // A failing edge counts only when the importer's code imports the
  // stylesheet, and a chain of real imports leads to the importer from a root.
  const confirmedEdges = new Map<string, boolean>();
  async function importsConfirmed(
    importer: EnvironmentModuleNode,
    dependency: EnvironmentModuleNode,
  ): Promise<boolean> {
    const key = `${importer.url}\0${dependency.url}`;
    let confirmed = confirmedEdges.get(key);
    if (confirmed === undefined) {
      confirmed = await importsModule(clientEnvironment, importer, dependency);
      confirmedEdges.set(key, confirmed);
    }
    return confirmed;
  }
  async function isImportedFromRoot(moduleNode: EnvironmentModuleNode): Promise<boolean> {
    const reached = new Set([moduleNode]);
    const pending = [moduleNode];
    for (let current = pending.pop(); current; current = pending.pop()) {
      if (roots.has(current)) return true;
      for (const importer of importersOf.get(current) ?? []) {
        if (reached.has(importer) || !(await importsConfirmed(importer, current))) continue;
        reached.add(importer);
        pending.push(importer);
      }
    }
    return false;
  }
  let globalCssImportError: string | null = null;
  for (const { importer, stylesheet, error } of failingEdges) {
    if ((await importsConfirmed(importer, stylesheet)) && (await isImportedFromRoot(importer))) {
      globalCssImportError = error;
      break;
    }
  }
  const result = { assets, globalCssImportError, visited, files: [...files] };
  // Vite can invalidate such a module after this walk, with nothing left in
  // `visited` to show it: walk again on the next request.
  if (!incomplete) cache.set(cacheKey, result);
  return result;
}

/**
 * A css-global error: a compilation error of the page, which `next dev`
 * reports without calling `instrumentation.onRequestError`.
 */
export class PagesDevGlobalCssImportError extends Error {}

/**
 * Throws the css-global error for the client graph of `_app`, the page (or
 * error page) and the client runtime modules, as `next dev` fails the page's
 * compilation before any of its code runs.
 */
export async function assertPagesDevGlobalCssImports(
  server: ViteDevServer,
  moduleIds: (string | null | undefined)[],
  globalCssCheck: PagesDevGlobalCssImportCheck,
): Promise<void> {
  const { error } = await collectPagesDevGlobalCssImportError(server, moduleIds, globalCssCheck);
  if (error !== null) throw new PagesDevGlobalCssImportError(error);
}

/**
 * The css-global error for the client graph of `_app`, the page (or error
 * page) and the client runtime modules, or null, with the file of each module
 * the walk read: editing one can change the result.
 */
export async function collectPagesDevGlobalCssImportError(
  server: ViteDevServer,
  moduleIds: (string | null | undefined)[],
  globalCssCheck: PagesDevGlobalCssImportCheck,
): Promise<{ error: string | null; files: readonly string[] }> {
  const { globalCssImportError, files } = await collectTransformedStylesheetAssets(
    server,
    moduleIds,
    globalCssCheck,
  );
  // Read the project layout only when the graph has an error, and on every
  // request: the cached walk stays valid when `app/` comes or goes.
  return {
    error:
      globalCssImportError !== null && globalCssCheck.isEnabled() ? globalCssImportError : null,
    files,
  };
}

function createViteStylesheetHref(moduleUrl: string): string {
  if (moduleUrl.startsWith("/")) return moduleUrl;

  // This mirrors Vite's wrapId(). Custom and null-byte virtual ids are not
  // browser URLs, so request their CSS through /@id/ in direct mode. Null-byte
  // ids still cannot be adopted because HTML parsing cannot preserve the id;
  // the link nevertheless provides the initial server-rendered stylesheet.
  const wrappedId = `/@id/${moduleUrl.replace("\0", "__x00__")}`;
  return `${wrappedId}${moduleUrl.includes("?") ? "&" : "?"}direct`;
}

function canonicalStylesheetUrl(url: string): string {
  try {
    // decodeURI normalizes spaces while preserving encoded path separators.
    return decodeURI(url);
  } catch {
    return url;
  }
}

function stylesheetAssetKeys(asset: PagesDevStylesheetAsset): string[] {
  const keys = [`url:${canonicalStylesheetUrl(asset.href)}`];
  if (asset.viteDevId) keys.unshift(`id:${asset.viteDevId}`);
  return keys;
}

function appendStylesheetAsset(
  assets: PagesDevStylesheetAsset[],
  keyIndexes: Map<string, number>,
  asset: PagesDevStylesheetAsset,
): void {
  const keys = stylesheetAssetKeys(asset);
  const existingIndex = keys
    .map((key) => keyIndexes.get(key))
    .find((index): index is number => index !== undefined);

  if (existingIndex !== undefined) {
    // A manifest-only resolution can fail before transforming the client
    // graph. Prefer the later graph asset so Vite can adopt the emitted link.
    if (!assets[existingIndex].viteDevId && asset.viteDevId) {
      assets[existingIndex] = asset;
    }
    for (const key of keys) keyIndexes.set(key, existingIndex);
    return;
  }

  const index = assets.length;
  assets.push(asset);
  for (const key of keys) keyIndexes.set(key, index);
}

export async function collectPagesDevInitialStylesheetHeadHTML(
  server: ViteDevServer,
  runner: ModuleImporter,
  moduleIds: (string | null | undefined)[],
  nonceAttr: string,
  /** The same check {@link assertPagesDevGlobalCssImports} ran, to share its walk. */
  globalCssCheck?: PagesDevGlobalCssImportCheck,
): Promise<string> {
  const manifestAssets = await collectManifestStylesheetAssets(server, runner, moduleIds);
  const { assets: transformedAssets } = await collectTransformedStylesheetAssets(
    server,
    moduleIds,
    globalCssCheck,
  );
  const assets: PagesDevStylesheetAsset[] = [];
  const assetKeyIndexes = new Map<string, number>();
  for (const asset of [...manifestAssets, ...transformedAssets]) {
    appendStylesheetAsset(assets, assetKeyIndexes, asset);
  }

  let html = "";
  for (const { href, viteDevId } of assets) {
    const viteDevIdAttr = viteDevId ? ` data-vite-dev-id="${escapeHtmlAttr(viteDevId)}"` : "";
    html += `<link rel="stylesheet"${nonceAttr}${viteDevIdAttr} href="${escapeHtmlAttr(href)}" />\n  `;
  }
  return html;
}
