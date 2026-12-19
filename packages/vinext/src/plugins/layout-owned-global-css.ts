import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "pathslash";
import { createIdResolver, parseSync, type ESTree, type Plugin, type ResolvedConfig } from "vite";
import { normalizePageExtensions } from "../routing/file-matcher.js";
import { fnv1a64 } from "../utils/hash.js";

const STYLESHEET_RE = /\.(?:css|less|sass|scss|styl|stylus)$/i;
const CSS_MODULE_RE = /\.module\.(?:css|less|sass|scss|styl|stylus)$/i;
const EMPTY_LAYOUT_CSS_PREFIX = "\0vinext:layout-owned-global-css/";
const SOURCE_MODULE_RE = /\.(?:[cm]?[jt]sx?)$/i;
const MAX_EXTERNAL_GRAPH_MODULES_PER_ROOT = 10_000;
const MAX_PAGES_GRAPH_MODULES = 10_000;
const MAX_CLIENT_GRAPH_MODULES = 10_000;
// Files a dynamic import can glob that import no other module.
const LEAF_MODULE_RE =
  /\.(?:json|css|less|sass|scss|styl|stylus|svg|png|jpe?g|gif|webp|avif|ico|txt|wasm)$/i;
const NON_STYLESHEET_QUERY_RE = /[?&](?:inline|raw|url)\b/;
// The App Router files the generated entry loads for a route segment, all of
// which render inside the layouts of their directory and its parents.
// global-error and global-not-found render without them.
const ROUTE_SEGMENT_FILES = [
  "page",
  "layout",
  "template",
  "default",
  "loading",
  "error",
  "not-found",
  "forbidden",
  "unauthorized",
];

type LayoutOwnedGlobalCssOptions = {
  getPageExtensions?: () => string[];
  getMdxOptions?: () => {
    remarkPlugins?: unknown[];
    rehypePlugins?: unknown[];
    recmaPlugins?: unknown[];
  } | null;
  maxPagesGraphModules?: number;
  /**
   * The "use client" modules of the RSC build: where the client graph that
   * the RSC graph doesn't show starts.
   */
  getClientReferenceIds?: (
    config: ResolvedConfig | undefined,
  ) => Iterable<string> | undefined | Promise<Iterable<string> | undefined>;
  /** Other client modules the browser loads on every route (instrumentation-client). */
  getClientEntries?: () => ReadonlyArray<string | null>;
};

type ModuleSources = {
  imports: Array<{ source: string; isDynamic: boolean }>;
  /** A dynamic import or glob whose targets can't be read from the source. */
  hasUnknownImports: boolean;
};

type ResolveContext = {
  resolve(
    source: string,
    importer?: string,
    options?: { skipSelf?: boolean },
  ): Promise<{ id: string; external?: boolean | "absolute" | "relative" } | null>;
};

function cleanModuleId(id: string): string {
  const suffixIndex = id.search(/[?#]/);
  return suffixIndex === -1 ? id : id.slice(0, suffixIndex);
}

function graphModuleId(id: string): string {
  return STYLESHEET_RE.test(cleanModuleId(id)) ? id : cleanModuleId(id);
}

function hasNonStylesheetQuery(id: string): boolean {
  return NON_STYLESHEET_QUERY_RE.test(id);
}

function isNonStylesheetImport(source: string, resolvedId: string): boolean {
  return hasNonStylesheetQuery(source) || hasNonStylesheetQuery(resolvedId);
}

function isDescendantPath(filePath: string, directory: string): boolean {
  const relative = path.relative(directory, filePath);
  return (
    relative === "" ||
    (!relative.startsWith("../") && relative !== ".." && !path.isAbsolute(relative))
  );
}

function sourceModuleLang(modulePath: string): "js" | "jsx" | "ts" | "tsx" {
  if (/\.(?:mts|cts|ts)$/i.test(modulePath)) return "ts";
  if (/\.tsx$/i.test(modulePath)) return "tsx";
  if (/\.jsx$/i.test(modulePath)) return "jsx";
  return "js";
}

/**
 * Whether a dynamic import that isn't a plain string can load JavaScript
 * modules of the build. Vite bundles a template literal or a concatenation as
 * a glob of the files it can match. Data, styles and assets import nothing,
 * so a glob of them is ignored. Any other expression is imported at runtime,
 * outside the build.
 */
function mayGlobModules(node: ESTree.Expression): boolean {
  let suffix: string;
  if (node.type === "TemplateLiteral") {
    suffix = node.quasis.at(-1)?.value.cooked ?? "";
  } else if (node.type === "BinaryExpression" && node.operator === "+") {
    suffix =
      node.right.type === "Literal" && typeof node.right.value === "string" ? node.right.value : "";
  } else {
    return false;
  }
  return !LEAF_MODULE_RE.test(suffix);
}

/**
 * The imports of a module's source. With `commonJs`, a literal `require()`
 * call counts as a static import, as the build bundles it as one.
 */
function extractModuleSources(
  modulePath: string,
  source: string,
  { commonJs = false }: { commonJs?: boolean } = {},
): ModuleSources {
  const result = parseSync(modulePath, source, {
    astType: "ts",
    lang: sourceModuleLang(modulePath),
    sourceType: "module",
  });
  const parseError = result.errors.find((error) => error.severity === "Error");
  if (parseError) {
    throw new Error(
      `Unable to scan layout-owned CSS imports in ${modulePath}: ${parseError.message}`,
    );
  }

  const sources = new Map<string, boolean>();
  let hasUnknownImports = false;

  function visit(node: ESTree.Node | ESTree.Node[] | null | undefined): void {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }

    if (
      node.type === "ImportDeclaration" ||
      node.type === "ExportNamedDeclaration" ||
      node.type === "ExportAllDeclaration"
    ) {
      // Type-only imports and exports are erased, so they import nothing.
      const typeOnly =
        node.type === "ImportDeclaration" ? node.importKind === "type" : node.exportKind === "type";
      if (!typeOnly && node.source && typeof node.source.value === "string") {
        sources.set(node.source.value, false);
      }
    } else if (node.type === "ImportExpression") {
      if (node.source.type === "Literal" && typeof node.source.value === "string") {
        if (!sources.has(node.source.value)) sources.set(node.source.value, true);
      } else if (mayGlobModules(node.source)) {
        hasUnknownImports = true;
      }
    } else if (
      commonJs &&
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      node.callee.name === "require" &&
      node.arguments.length > 0
    ) {
      const [argument] = node.arguments;
      if (argument.type === "Literal" && typeof argument.value === "string") {
        sources.set(argument.value, false);
      } else if (argument.type !== "SpreadElement" && mayGlobModules(argument)) {
        hasUnknownImports = true;
      }
    } else if (
      node.type === "MemberExpression" &&
      node.object.type === "MetaProperty" &&
      node.property.type === "Identifier" &&
      (node.property.name === "glob" || node.property.name === "globEager")
    ) {
      hasUnknownImports = true;
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end" || key === "loc" || key === "parent") {
        continue;
      }
      if (value && typeof value === "object") {
        visit(value as ESTree.Node | ESTree.Node[]);
      }
    }
  }

  visit(result.program);
  return {
    imports: [...sources].map(([source, isDynamic]) => ({ source, isDynamic })),
    hasUnknownImports,
  };
}

function maskMdxHtmlComments(source: string): string {
  const maskedLines: string[] = [];
  let fence: { marker: "`" | "~"; length: number } | null = null;
  let inHtmlComment = false;

  for (const line of source.split(/\r?\n/)) {
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0] as "`" | "~";
      if (!fence) {
        fence = { marker, length: fenceMatch[1].length };
      } else if (
        marker === fence.marker &&
        fenceMatch[1].length >= fence.length &&
        fenceMatch[2].trim() === ""
      ) {
        fence = null;
      }
      maskedLines.push(line);
      continue;
    }

    if (fence || /^ {4}/.test(line)) {
      maskedLines.push(line);
      continue;
    }

    let maskedLine = "";
    let offset = 0;
    while (offset < line.length) {
      if (inHtmlComment) {
        const commentEnd = line.indexOf("-->", offset);
        if (commentEnd === -1) {
          maskedLine += " ".repeat(line.length - offset);
          offset = line.length;
        } else {
          maskedLine += " ".repeat(commentEnd + 3 - offset);
          offset = commentEnd + 3;
          inHtmlComment = false;
        }
        continue;
      }

      const commentStart = line.indexOf("<!--", offset);
      if (commentStart === -1 || line.slice(0, commentStart).trim() !== "") {
        maskedLine += line.slice(offset);
        break;
      }
      maskedLine += line.slice(offset, commentStart) + " ".repeat(4);
      offset = commentStart + 4;
      inHtmlComment = true;
    }
    maskedLines.push(maskedLine);
  }

  return maskedLines.join("\n");
}

async function extractMdxModuleSources(
  modulePath: string,
  source: string,
  options: LayoutOwnedGlobalCssOptions,
): Promise<ModuleSources> {
  const mdxRollup = await import("@mdx-js/rollup");
  const mdxFactory = mdxRollup.default as (options: Record<string, unknown>) => Plugin;
  const mdxOptions = options.getMdxOptions?.();
  const extension = path.extname(modulePath).toLowerCase();
  const transformPlugin = mdxFactory({
    ...mdxOptions,
    include: modulePath,
    ...(extension === ".md" || extension === ".mdx" ? {} : { mdxExtensions: [extension] }),
    jsx: true,
    outputFormat: "program",
  });
  const transformHook = transformPlugin.transform;
  if (!transformHook) return { imports: [], hasUnknownImports: false };
  const transform = typeof transformHook === "function" ? transformHook : transformHook.handler;
  const result = await transform.call(
    {} as never,
    maskMdxHtmlComments(source),
    modulePath,
    {} as never,
  );
  if (!result) return { imports: [], hasUnknownImports: false };

  const compiledSource = typeof result === "string" ? result : String(result.code ?? "");
  return extractModuleSources(`${modulePath}.jsx`, compiledSource);
}

export function createLayoutOwnedGlobalCssPlugin(
  getAppDir: () => string,
  getPagesDir: () => string | null = () => null,
  options: LayoutOwnedGlobalCssOptions = {},
): Plugin {
  // plugin-rsc builds RSC and server environments before the client environment.
  // Client deduplication depends on those earlier builds populating the ownership graph.
  const ownerDirectories = new Map<string, Set<string>>();
  const moduleOwners = new Map<string, Set<string>>();
  const moduleImports = new Map<string, Set<string>>();
  const moduleImporters = new Map<string, Set<string>>();
  const globalStylesheets = new Set<string>();
  const pagesConsumers = new Set<string>();
  const pagesImports = new Map<string, Set<string>>();
  let pagesConsumerScan: Promise<void> | null = null;
  let pagesConsumerScanState: "idle" | "scanning" | "complete" = "idle";
  // Set when part of a module graph couldn't be read, which disables the
  // deduplication: a consumer might be missing.
  let graphIsIncomplete = false;
  // RSC import targets, checked at the end of the RSC build for externals.
  const rscImportedIds = new Set<string>();
  let resolvedConfig: ResolvedConfig | undefined;
  let projectRoot: string | null = null;
  const moduleSourcesCache = new Map<string, Promise<ModuleSources | null>>();

  function isPagesServerEnvironment(environment: { name: string } | undefined): boolean {
    return environment !== undefined && environment.name !== "client" && environment.name !== "rsc";
  }

  function normalizedPageExtensions(): string[] {
    return (options.getPageExtensions?.() ?? ["tsx", "ts", "jsx", "js", "mts", "cts", "mjs", "cjs"])
      .map((extension) => extension.replace(/^\./, "").toLowerCase())
      .filter(Boolean);
  }

  // Route files match case-sensitively, as the App Router's file matcher
  // (routing/file-matcher.ts) does: `Layout.tsx` is an ordinary component.
  function isRouteFileNamed(modulePath: string, names: readonly string[]): boolean {
    const fileName = path.basename(cleanModuleId(modulePath));
    return normalizePageExtensions(options.getPageExtensions?.()).some((extension) =>
      names.some((name) => fileName === `${name}.${extension}`),
    );
  }

  function isAppSharedOwner(modulePath: string): boolean {
    return isRouteFileNamed(modulePath, ["layout", "template"]);
  }

  function isRouteSegmentFile(modulePath: string): boolean {
    return isRouteFileNamed(modulePath, ROUTE_SEGMENT_FILES);
  }

  // A virtual module, such as the generated App Router entry.
  function isGeneratedModule(id: string): boolean {
    return id.startsWith("\0") || !path.isAbsolute(cleanModuleId(id));
  }

  // The client graph is scanned in the project's own sources only, so the
  // importers recorded for a module inside a package, or outside the project,
  // can be incomplete.
  function isUnscannedModule(modulePath: string): boolean {
    return (
      modulePath.includes("/node_modules/") ||
      (projectRoot !== null && !isDescendantPath(modulePath, projectRoot))
    );
  }

  function configuredPageExtension(modulePath: string): string | undefined {
    const lowerPath = modulePath.toLowerCase();
    return normalizedPageExtensions().find((extension) => lowerPath.endsWith(`.${extension}`));
  }

  function isScannableModule(modulePath: string): boolean {
    return SOURCE_MODULE_RE.test(modulePath) || configuredPageExtension(modulePath) !== undefined;
  }

  // The imports of a source module, or null when they can't be read. The
  // project's own modules can use require(), which the build bundles. The
  // require() calls inside packages aren't followed, as their unreadable
  // imports aren't (see scanPagesGraph): that would walk whole CommonJS
  // dependency trees, with their optional and platform-specific requires.
  function readModuleSources(modulePath: string): Promise<ModuleSources | null> {
    let sources = moduleSourcesCache.get(modulePath);
    if (!sources) {
      sources = (async () => {
        try {
          const source = await fs.readFile(modulePath, "utf8");
          if (SOURCE_MODULE_RE.test(modulePath)) {
            return extractModuleSources(modulePath, source, {
              commonJs: !isUnscannedModule(path.resolve(modulePath)),
            });
          }
          if (configuredPageExtension(modulePath) !== undefined) {
            return await extractMdxModuleSources(modulePath, source, options);
          }
          return { imports: [], hasUnknownImports: false };
        } catch {
          return null;
        }
      })();
      moduleSourcesCache.set(modulePath, sources);
    }
    return sources;
  }

  // The files inside pages/api/, which vinext's apiRouter serves. A root
  // pages/api.<ext> is a page to vinext's pagesRouter, so it's scanned.
  function isPagesApiRoute(modulePath: string, pagesDir: string): boolean {
    return path.relative(pagesDir, modulePath).startsWith("api/");
  }

  function addOwners(moduleId: string, owners: Iterable<string>): void {
    moduleId = graphModuleId(moduleId);
    let moduleOwnerDirectories = moduleOwners.get(moduleId);
    if (!moduleOwnerDirectories) {
      moduleOwnerDirectories = new Set();
      moduleOwners.set(moduleId, moduleOwnerDirectories);
    }
    const addedOwners: string[] = [];
    for (const owner of owners) {
      if (moduleOwnerDirectories.has(owner)) continue;
      moduleOwnerDirectories.add(owner);
      addedOwners.push(owner);
    }
    if (addedOwners.length === 0) return;

    if (globalStylesheets.has(moduleId)) {
      let stylesheetOwners = ownerDirectories.get(moduleId);
      if (!stylesheetOwners) {
        stylesheetOwners = new Set();
        ownerDirectories.set(moduleId, stylesheetOwners);
      }
      for (const owner of addedOwners) stylesheetOwners.add(owner);
    }

    for (const importedId of moduleImports.get(moduleId) ?? []) {
      addOwners(importedId, addedOwners);
    }
  }

  function addImport(importer: string, importedId: string, propagateOwners = true): void {
    importer = graphModuleId(importer);
    importedId = graphModuleId(importedId);
    let imports = moduleImports.get(importer);
    if (!imports) {
      imports = new Set();
      moduleImports.set(importer, imports);
    }
    if (propagateOwners) imports.add(importedId);

    let importers = moduleImporters.get(importedId);
    if (!importers) {
      importers = new Set();
      moduleImporters.set(importedId, importers);
    }
    importers.add(importer);
  }

  function markPagesConsumer(moduleId: string): void {
    moduleId = graphModuleId(moduleId);
    if (pagesConsumers.has(moduleId)) return;
    pagesConsumers.add(moduleId);
    for (const importedId of pagesImports.get(moduleId) ?? []) {
      markPagesConsumer(importedId);
    }
  }

  function addPagesImport(importer: string, importedId: string): void {
    importer = graphModuleId(importer);
    importedId = graphModuleId(importedId);
    let imports = pagesImports.get(importer);
    if (!imports) {
      imports = new Set();
      pagesImports.set(importer, imports);
    }
    imports.add(importedId);
    addImport(importer, importedId, false);
    if (pagesConsumers.has(importer)) markPagesConsumer(importedId);
  }

  function recordRscModule(
    importer: string,
    importedIds: readonly string[],
    dynamicallyImportedIds: readonly string[],
  ): void {
    const importerPath = path.resolve(cleanModuleId(importer));
    if (
      isDescendantPath(importerPath, path.resolve(getAppDir())) &&
      isAppSharedOwner(importerPath)
    ) {
      addOwners(importer, [path.dirname(importerPath)]);
    }

    for (const importedId of importedIds) {
      if (importedId.startsWith("\0")) continue;
      const importedPath = cleanModuleId(importedId);
      if (!path.isAbsolute(importedPath)) continue;
      addImport(importer, importedId);
      if (
        STYLESHEET_RE.test(importedPath) &&
        !CSS_MODULE_RE.test(importedPath) &&
        !hasNonStylesheetQuery(importedId)
      ) {
        globalStylesheets.add(importedId);
      }
      addOwners(importedId, moduleOwners.get(graphModuleId(importer)) ?? []);
      rscImportedIds.add(importedId);
    }

    for (const importedId of dynamicallyImportedIds) {
      if (!importedId.startsWith("\0")) addImport(importer, importedId, false);
    }
  }

  // The cheap precondition of a client import being deduplicated: the
  // importer sits under, or is imported from, a directory whose layout or
  // template owns a global stylesheet.
  function mayInheritOwner(importerPath: string, importer: string): boolean {
    if ((moduleOwners.get(graphModuleId(importer))?.size ?? 0) > 0) return true;
    for (const owners of ownerDirectories.values()) {
      for (const owner of owners) {
        if (isDescendantPath(importerPath, owner)) return true;
      }
    }
    return false;
  }

  // Whether every module that imports `moduleId`, in the RSC and client
  // graphs, only renders under the layout or template in `owner`. A module
  // with no known importer can't be shown to, so it keeps its CSS.
  function allConsumersInheritOwner(moduleId: string, owner: string, appDir: string): boolean {
    if (graphIsIncomplete) return false;
    const visited = new Set<string>();

    function visit(currentId: string): boolean {
      currentId = graphModuleId(currentId);
      if (visited.has(currentId)) return true;
      visited.add(currentId);

      if (pagesConsumers.has(currentId)) return false;

      const currentPath = path.resolve(cleanModuleId(currentId));
      if (isAppSharedOwner(currentPath) && path.dirname(currentPath) === owner) return true;
      if (isUnscannedModule(currentPath)) return false;

      const importers = moduleImporters.get(currentId);
      if (!importers || importers.size === 0) return false;
      return [...importers].every((importer) =>
        isGeneratedModule(importer)
          ? // The generated entry loads each route file for its own segment.
            isRouteSegmentFile(currentPath) &&
            isDescendantPath(currentPath, appDir) &&
            isDescendantPath(currentPath, owner)
          : visit(importer),
      );
    }

    return visit(moduleId);
  }

  // Records the client graph the RSC graph doesn't show: what the "use client"
  // modules import in the browser, which the RSC build replaces with client
  // references. Modules inside packages or outside the project aren't scanned
  // (see isUnscannedModule).
  async function scanClientGraph(context: ResolveContext, roots: Iterable<string>): Promise<void> {
    const visited = new Set<string>();
    const pending = [...roots].filter((id) => !isGeneratedModule(id));

    while (pending.length > 0) {
      const moduleId = pending.pop()!;
      const modulePath = cleanModuleId(moduleId);
      if (visited.has(modulePath)) continue;
      visited.add(modulePath);
      if (visited.size > MAX_CLIENT_GRAPH_MODULES) {
        graphIsIncomplete = true;
        return;
      }
      if (isUnscannedModule(path.resolve(modulePath)) || !isScannableModule(modulePath)) continue;

      const sources = await readModuleSources(modulePath);
      if (!sources || sources.hasUnknownImports) {
        graphIsIncomplete = true;
        return;
      }

      for (const { source: importSource } of sources.imports) {
        // The build follows what the plugins' resolveId hooks resolve to,
        // which can differ from what the file system has.
        const pluginResolved = await context.resolve(importSource, modulePath, {
          skipSelf: true,
        });
        // An external import isn't bundled.
        if (pluginResolved?.external) continue;
        // A virtual module can import anything.
        if (pluginResolved && isGeneratedModule(pluginResolved.id)) {
          graphIsIncomplete = true;
          return;
        }
        const resolved =
          pluginResolved?.id ?? (await resolveFromFileSystem(importSource, modulePath));
        if (!resolved) {
          // A path always resolves, so missing one means the scan is wrong.
          if (importSource.startsWith(".") || importSource.startsWith("/")) {
            graphIsIncomplete = true;
            return;
          }
          // What nothing resolves isn't part of the build.
          continue;
        }
        addImport(modulePath, resolved, false);
        if (!STYLESHEET_RE.test(cleanModuleId(resolved))) pending.push(resolved);
      }
    }
  }

  async function resolveExternalImport(
    context: ResolveContext,
    source: string,
    importer: string,
  ): Promise<string | null> {
    const resolved = await context.resolve(source, cleanModuleId(importer), { skipSelf: true });
    if (resolved && !resolved.id.startsWith("\0") && path.isAbsolute(cleanModuleId(resolved.id))) {
      return resolved.id;
    }
    return resolveFromFileSystem(source, importer);
  }

  async function resolveFromFileSystem(source: string, importer: string): Promise<string | null> {
    if (source.startsWith(".")) {
      const relativePath = path.resolve(
        path.dirname(cleanModuleId(importer)),
        cleanModuleId(source),
      );
      try {
        if ((await fs.stat(relativePath)).isFile()) return relativePath;
      } catch {}
    }

    try {
      return createRequire(cleanModuleId(importer)).resolve(source);
    } catch {
      return null;
    }
  }

  async function resolvePagesImport(
    context: ResolveContext,
    source: string,
    importer: string,
  ): Promise<string | null> {
    return resolveExternalImport(context, source, importer);
  }

  async function scanExternalModule(context: ResolveContext, rootModuleId: string): Promise<void> {
    const rootPath = cleanModuleId(rootModuleId);
    if (!SOURCE_MODULE_RE.test(rootPath)) return;

    const visited = new Set<string>();
    const pending = [rootModuleId];
    const edges: Array<{
      importer: string;
      imported: string;
      globalStylesheet: boolean;
      isDynamic: boolean;
    }> = [];

    while (pending.length > 0) {
      const moduleId = pending.pop()!;
      const modulePath = cleanModuleId(moduleId);
      if (visited.has(modulePath) || !SOURCE_MODULE_RE.test(modulePath)) continue;
      visited.add(modulePath);
      if (visited.size > MAX_EXTERNAL_GRAPH_MODULES_PER_ROOT) {
        throw new Error(
          `Layout-owned CSS dependency graph from ${rootPath} exceeds ${MAX_EXTERNAL_GRAPH_MODULES_PER_ROOT.toLocaleString()} modules`,
        );
      }

      let source: string;
      try {
        source = await fs.readFile(modulePath, "utf8");
      } catch {
        continue;
      }

      for (const { source: importSource, isDynamic } of extractModuleSources(modulePath, source)
        .imports) {
        const importedPath = await resolveExternalImport(context, importSource, modulePath);
        if (!importedPath) continue;
        const globalStylesheet =
          STYLESHEET_RE.test(cleanModuleId(importedPath)) &&
          !CSS_MODULE_RE.test(cleanModuleId(importedPath)) &&
          !isNonStylesheetImport(importSource, importedPath);
        edges.push({
          importer: moduleId,
          imported: importedPath,
          globalStylesheet: globalStylesheet && !isDynamic,
          isDynamic,
        });
        if (!globalStylesheet && !isDynamic) pending.push(importedPath);
      }
    }

    for (const edge of edges) {
      addImport(edge.importer, edge.imported, !edge.isDynamic);
      if (edge.globalStylesheet) globalStylesheets.add(edge.imported);
      if (!edge.isDynamic) {
        addOwners(edge.imported, moduleOwners.get(graphModuleId(edge.importer)) ?? []);
      }
    }
  }

  // Marks every module a Pages Router page reaches as a Pages consumer. It runs
  // once with the Pages server environment's resolution and once with the
  // client's, since the browser build compiles the same pages and package
  // exports can resolve differently there.
  async function scanPagesGraph(context: ResolveContext): Promise<void> {
    const pagesDir = getPagesDir();
    if (!pagesDir) return;
    const maxModules = options.maxPagesGraphModules ?? MAX_PAGES_GRAPH_MODULES;
    const pending: string[] = [];
    const directoryEntries = await fs.readdir(pagesDir, {
      recursive: true,
      withFileTypes: true,
    });
    for (const entry of directoryEntries) {
      if (!entry.isFile() || configuredPageExtension(entry.name) === undefined) continue;
      const modulePath = path.join(entry.parentPath, entry.name);
      if (isPagesApiRoute(modulePath, pagesDir)) continue;
      markPagesConsumer(modulePath);
      pending.push(modulePath);
    }

    const visited = new Set<string>();
    while (pending.length > 0) {
      const modulePath = pending.pop()!;
      const cleanPath = cleanModuleId(modulePath);
      if (visited.has(cleanPath)) continue;
      visited.add(cleanPath);
      if (visited.size > maxModules) {
        graphIsIncomplete = true;
        return;
      }

      const sources = await readModuleSources(cleanPath);
      // A package can't import the project's own modules, so what its
      // unreadable imports load can't be an App Router module.
      if (!sources || (sources.hasUnknownImports && !isUnscannedModule(path.resolve(cleanPath)))) {
        graphIsIncomplete = true;
        return;
      }

      for (const { source: importSource } of sources.imports) {
        const resolved = await resolvePagesImport(context, importSource, cleanPath);
        if (!resolved) {
          graphIsIncomplete = true;
          return;
        }
        addPagesImport(cleanPath, resolved);
        if (isScannableModule(cleanModuleId(resolved))) pending.push(resolved);
      }
    }
  }

  async function scanPagesConsumers(context: ResolveContext): Promise<void> {
    if (!getPagesDir()) return;
    if (pagesConsumerScanState === "complete") return;
    if (pagesConsumerScan) return pagesConsumerScan;
    pagesConsumerScanState = "scanning";
    pagesConsumerScan = scanPagesGraph(context);

    try {
      await pagesConsumerScan;
      pagesConsumerScanState = "complete";
    } finally {
      pagesConsumerScan = null;
      if (pagesConsumerScanState === "scanning") pagesConsumerScanState = "idle";
    }
  }

  // Resolves as the current build environment does: through the plugins'
  // resolveId hooks first, since one can redirect an import that Vite's
  // resolver also resolves, then through Vite's resolver.
  function environmentResolveContext(context: {
    environment?: { name: string; config?: ResolvedConfig };
    resolve: ResolveContext["resolve"];
  }): ResolveContext {
    const environment = context.environment;
    const resolveId = environment?.config ? createIdResolver(environment.config) : null;
    return {
      async resolve(source, importer) {
        const resolved = await context.resolve(source, importer, { skipSelf: true });
        if (resolved || !resolveId) return resolved;
        const id = await resolveId(environment as never, source, importer);
        return id ? { id } : null;
      },
    };
  }

  return {
    name: "vinext:layout-owned-global-css",
    enforce: "pre",
    apply: "build",

    configResolved(config) {
      resolvedConfig = config;
      projectRoot = path.resolve(config.root);
    },

    async buildStart() {
      if (isPagesServerEnvironment(this.environment)) {
        await scanPagesConsumers(environmentResolveContext(this));
      } else if (this.environment?.name === "client") {
        if (getPagesDir() !== null && pagesConsumerScanState !== "complete") {
          graphIsIncomplete = true;
        }
        // Nothing can be deduplicated without a stylesheet a layout owns.
        if (graphIsIncomplete || ownerDirectories.size === 0) return;
        const context = environmentResolveContext(this);
        if (getPagesDir() !== null) await scanPagesGraph(context);
        const clientReferenceIds = (await options.getClientReferenceIds?.(resolvedConfig)) ?? [];
        const clientEntries = (options.getClientEntries?.() ?? []).filter(
          (entry): entry is string => entry !== null,
        );
        await scanClientGraph(context, [...clientReferenceIds, ...clientEntries]);
      }
    },

    moduleParsed(moduleInfo) {
      // The RSC graph comes from the ids Rolldown already resolved, so recording
      // it doesn't resolve every import a second time.
      if (this.environment?.name !== "rsc") return;
      recordRscModule(moduleInfo.id, moduleInfo.importedIds, moduleInfo.dynamicallyImportedIds);
    },

    async buildEnd() {
      if (this.environment?.name !== "rsc") return;
      // Every module is loaded by now, so an imported id without code is
      // external: scan its sources for the stylesheets it imports.
      for (const importedId of rscImportedIds) {
        const moduleInfo = this.getModuleInfo(importedId);
        if (moduleInfo && moduleInfo.code !== null) continue;
        try {
          await scanExternalModule(this, importedId);
        } catch {
          graphIsIncomplete = true;
        }
      }
      rscImportedIds.clear();
    },

    async resolveDynamicImport(source, importer) {
      if (typeof source !== "string" || !importer) return null;
      if (!isPagesServerEnvironment(this.environment)) return null;
      const resolved = await this.resolve(source, importer, { skipSelf: true });
      if (!resolved || resolved.id.startsWith("\0")) return null;
      const pagesDir = getPagesDir();
      if (!pagesDir) return resolved;
      const normalizedPagesDir = path.resolve(pagesDir);
      const importerId = graphModuleId(importer);
      if (isDescendantPath(path.resolve(cleanModuleId(importer)), normalizedPagesDir)) {
        markPagesConsumer(importer);
      }
      if (pagesConsumers.has(importerId)) addPagesImport(importer, resolved.id);
      return resolved;
    },

    async resolveId(source, importer) {
      if (!importer || source.startsWith(EMPTY_LAYOUT_CSS_PREFIX)) return null;

      const importerPath = path.resolve(cleanModuleId(importer));
      const normalizedAppDir = path.resolve(getAppDir());
      const pagesDir = getPagesDir();
      const normalizedPagesDir = pagesDir ? path.resolve(pagesDir) : null;

      if (isPagesServerEnvironment(this.environment) && normalizedPagesDir) {
        const importerId = graphModuleId(importer);
        const isPagesRoute = isDescendantPath(importerPath, normalizedPagesDir);
        if (!isPagesRoute && !pagesConsumers.has(importerId)) return null;
        const resolved = await this.resolve(source, importer, { skipSelf: true });
        if (!resolved || resolved.id.startsWith("\0")) return null;
        if (isPagesRoute) markPagesConsumer(importer);
        addPagesImport(importer, resolved.id);
        return null;
      }

      if (this.environment?.name !== "client") return null;
      if (pagesConsumerScanState === "scanning") return null;
      // Only a module under an owning layout or template, or one that a layout
      // or template imports, can lose a stylesheet. Any other import is left
      // to the rest of the resolver chain, so it isn't resolved twice.
      if (graphIsIncomplete || !mayInheritOwner(importerPath, importer)) return null;

      const resolved = await this.resolve(source, importer, { skipSelf: true });
      if (!resolved || resolved.external || resolved.id.startsWith("\0")) return null;
      if (isNonStylesheetImport(source, resolved.id)) return null;
      const resolvedPath = cleanModuleId(resolved.id);
      const isGlobalStylesheet =
        STYLESHEET_RE.test(resolvedPath) && !CSS_MODULE_RE.test(resolvedPath);
      if (!isGlobalStylesheet) return null;

      const owners = ownerDirectories.get(resolved.id);
      const importerOwners = moduleOwners.get(graphModuleId(importer));
      const isOwnedImport =
        owners &&
        [...owners].some(
          (owner) =>
            (isDescendantPath(importerPath, owner) || importerOwners?.has(owner) === true) &&
            allConsumersInheritOwner(importer, owner, normalizedAppDir),
        );
      if (!isOwnedImport) {
        return null;
      }

      return `${EMPTY_LAYOUT_CSS_PREFIX}${fnv1a64(resolved.id)}.css`;
    },

    load(id) {
      if (id.startsWith(EMPTY_LAYOUT_CSS_PREFIX)) return "";
      return null;
    },
  };
}
