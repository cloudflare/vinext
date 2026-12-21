import path from "pathslash";
import type { Plugin } from "vite";

// Case-sensitive, like Vite's CSS_LANGS_RE and cssModuleRE and Next's
// webpack and Turbopack rules: Vite compiles `global.MODULE.css` as global CSS.
const STYLESHEET_PATH_RE = /\.(?:css|scss|sass)$/;
// Vite query modes that turn a stylesheet import into something other than a
// stylesheet added to the page (a string, a URL, a worker), so the import adds
// no global CSS. Unlike NON_INJECTING_STYLESHEET_QUERY_RE in
// server/pages-dev-stylesheets.ts, `direct` is not in the set: it only skips
// the stylesheet in Vite's dev server, and a build still emits it. Tested
// against the whole id, like Vite's own CSS plugins test SPECIAL_QUERY_RE and
// inlineRE: an id they skip (even `global&raw.css`) is never compiled as CSS.
const NON_STYLESHEET_QUERY_RE = /[?&](?:raw|url|worker|sharedworker|inline)\b/;
// Vite's build-only CSS query (its transformOnlyRE): a build loads a `?url`
// stylesheet's own import with it, and vite:css-post leaves its styles out of
// every chunk, so it emits no stylesheet. The dev server ignores the query and
// injects the stylesheet, so dev still checks it.
const BUILD_TRANSFORM_ONLY_QUERY_RE = /[?&]transform-only\b/;
const CSS_MODULE_RE = /\.module\.(?:css|scss|sass)$/;
// Every stylesheet language Vite compiles (its CSS_LANGS_RE).
const STYLESHEET_MODULE_RE = /\.(?:css|less|sass|scss|styl|stylus|pcss|postcss|sss)$/;
// `import.meta.hot.accept()` with a dependency (a string or an array of
// them), which Vite's dev import analysis resolves like an import, with no
// `kind`, though it neither loads nor injects it. Like Vite's import
// analysis, it reads the optional forms too (`import.meta.hot?.accept()`,
// `accept?.()`). React Refresh's own
// `import.meta.hot.accept((nextExports) => …)` has no dependency.
const HOT_ACCEPT_DEPENDENCY_RE = /\bimport\.meta\.hot\??\.accept\s*(?:\?\.\s*)?\(\s*["'`[]/;
// The environment vinext builds and serves the Pages client in.
const PAGES_CLIENT_ENVIRONMENT = "client";
const NODE_MODULES_RE = /(?:^|\/)node_modules\//;

type PagesGlobalCssImportsOptions = {
  /**
   * Whether the check applies: a Pages Router project with no `app/`
   * directory. Turbopack only validates Pages CSS imports when the project
   * has no App Router (crates/next-api/src/pages.rs).
   */
  isEnabled: () => boolean;
  /**
   * The resolved id of vinext's Pages client entry. The build checks the
   * client graph reachable from the page loaders of this entry: a build with
   * its own input, or a library build, leaves it out, and has no Pages graph.
   */
  pagesClientEntryId: string;
  /** The resolved custom `pages/_app.*` file, or null when there is none. */
  getAppFile: () => string | null;
  /** The resolved custom `pages/_error.*` file, or null when there is none. */
  getErrorFile: () => string | null;
  /**
   * The Pages routes the Pages client entry loads, from the route scanner. It
   * returns the same array until a page file is added or removed.
   */
  getPageRoutes: () => Promise<readonly { filePath: string }[]>;
  /**
   * The resolved `instrumentation-client.*` file, or null when there is none.
   * The Pages client entry imports it, so the dev graph starts there too.
   */
  getInstrumentationClientFile: () => string | null;
  /** Maps a path to its canonical (real, slash-separated) form. */
  canonicalize: (filePath: string) => string;
};

function stripQuery(id: string): string {
  const index = id.search(/[?#]/);
  return index === -1 ? id : id.slice(0, index);
}

function isStylesheetModule(id: string): boolean {
  return STYLESHEET_MODULE_RE.test(stripQuery(id));
}

function isInsideDir(filePath: string, dir: string): boolean {
  return filePath.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
}

/**
 * Whether a specifier is the absolute file-system path of a file inside the
 * project root, rather than a root-relative URL such as `/styles/global.css`.
 */
function isFileSystemPathInRoot(source: string, rootDirs: readonly string[]): boolean {
  const filePath = path.normalize(stripQuery(source));
  if (!path.isAbsolute(filePath)) return false;
  return rootDirs.some((dir) => isInsideDir(filePath, dir));
}

/**
 * Next.js's error for a first-party global stylesheet imported from a module
 * other than the custom `<App>`. Text from Turbopack's `CssGlobalImportIssue`
 * (crates/next-api/src/module_graph.rs) and webpack's `getGlobalImportError()`
 * (build/webpack/config/blocks/css/messages.ts).
 */
function formatGlobalCssImportError(location: string, importPath: string): string {
  return [
    "Global CSS cannot be imported from files other than your Custom <App>.",
    "Due to the Global nature of stylesheets, and to avoid conflicts, Please move all first-party global CSS imports to pages/_app.js. Or convert the import to Component-Level CSS (CSS Modules).",
    `Location: ${location}`,
    `Import path: ${importPath}`,
    "Read more: https://nextjs.org/docs/messages/css-global",
  ].join("\n");
}

/**
 * Returns the css-global error for an edge of the client module graph, from
 * the importer's id to the resolved id of what it imports, or null when
 * Next.js accepts the edge.
 */
function checkGlobalCssImport(
  options: PagesGlobalCssImportsOptions,
  root: string,
  importer: string,
  resolvedId: string,
): string | null {
  if (NON_STYLESHEET_QUERY_RE.test(resolvedId)) return null;
  const resolvedPath = stripQuery(resolvedId);
  if (!path.isAbsolute(resolvedPath)) return null;
  if (!STYLESHEET_PATH_RE.test(resolvedPath) || CSS_MODULE_RE.test(resolvedPath)) return null;
  // Stylesheets may import other stylesheets (`@import`, `composes`). Every
  // other importer is checked, whatever its file extension (a page compiled
  // from a custom `pageExtensions` file), like Turbopack's CSS-parent rule.
  if (isStylesheetModule(importer)) return null;

  const stylesheet = options.canonicalize(resolvedPath);
  if (NODE_MODULES_RE.test(resolvedPath) || NODE_MODULES_RE.test(stylesheet)) return null;
  const canonicalRoot = options.canonicalize(root);
  const relativeToRoot = path.relative(canonicalRoot, stylesheet);
  if (relativeToRoot.startsWith("../") || path.isAbsolute(relativeToRoot)) return null;

  const importerPath = options.canonicalize(stripQuery(importer));
  const appFile = options.getAppFile();
  if (appFile !== null && importerPath === options.canonicalize(appFile)) return null;

  return formatGlobalCssImportError(
    path.relative(canonicalRoot, importerPath),
    path.relative(path.dirname(importerPath), stylesheet),
  );
}

/**
 * Fails a Pages Router project's client build (and the dev request) when a
 * module other than `pages/_app` or a stylesheet imports a first-party global
 * stylesheet, like `next build` does with both bundlers.
 *
 * Ported from Turbopack's `validate_pages_css_imports` (an error for every
 * non-CSS module importing global CSS, unless it is the `_app` file, the
 * stylesheet is inside `node_modules`, or it is a `data:` URL), limited to
 * what webpack rejects too: webpack also accepts global CSS that lives outside
 * the project root, so that is allowed here.
 *
 * Like Turbopack, it checks resolved modules, so an import is checked whatever
 * its specifier looks like (an alias, a `package.json#imports` subpath), and
 * only on the graph reachable from the pages, as
 * `validate_pages_css_imports_individual` traverses from each page's client
 * module: a module that only another entry of the same graph reaches (a chunk
 * a plugin emits, a plugin's own dev entry) is not the Pages app's. The build
 * walks the client graph from the page loaders of vinext's Pages client entry
 * once it is complete, leaving out the entry's runtime imports (the
 * instrumentation-client file), as a Turbopack production build does. The dev
 * server has no complete graph: it checks each import as Vite resolves it,
 * from a module reached from the Pages roots (the page routes, `_app`,
 * `_error`, and the instrumentation-client file, which Turbopack's dev
 * traversal from the page's chunk-group entries reaches through the client
 * runtime) through the imports it resolved, as of each importer's last
 * transform, failing the importer's request. Dev leaves out require() calls
 * (and what only they reach), imports by an absolute file-system path (how
 * Vite resolves files other plugins add with `this.addWatchFile()`, such as a
 * `new URL()` asset), imports from a module that lists a dependency in
 * `import.meta.hot.accept()` (and what only they reach), imports from a
 * module transformed before any Pages module imported it, and imports that
 * another plugin's `pre` resolver, ordered ahead of this one, resolves first:
 * the build checks all of them.
 */
export function createPagesGlobalCssImportsPlugin(options: PagesGlobalCssImportsOptions): Plugin[] {
  // Client modules whose final code lists a dependency in
  // `import.meta.hot.accept()`, by id, as of their last transform.
  const hotAcceptImporters = new Set<string>();
  // Dev: the import edges of the Pages client graph, from each module the dev
  // hook resolved an import to, to the Pages graph modules that import it, and
  // back. An importer's edges are dropped when it is transformed again, as its
  // imports are then resolved again, and when its file is deleted.
  const pagesGraphImporters = new Map<string, Set<string>>();
  const pagesGraphImports = new Map<string, Set<string>>();
  // Dev: modules known to be reachable from a Pages root. Each edge the dev
  // hook adds comes from a reachable importer, so its target is reachable too;
  // the set only goes stale when edges are dropped or the roots change, which
  // clear it.
  const reachableModules = new Set<string>();
  // Dev: the paths (as given and canonical) of the modules that start the
  // Pages client graph, for the route set they were computed from, or
  // undefined until the next import computes them (after a file is added or
  // deleted).
  let pagesRootsRoutes: readonly { filePath: string }[] | undefined;
  let pagesRoots: Set<string> | undefined;
  // Dev: the project root, as given and canonical, so imports don't read the
  // file system for it.
  let rootDirs: { root: string; dirs: string[] } | undefined;

  function resetDevState(): void {
    hotAcceptImporters.clear();
    pagesGraphImporters.clear();
    pagesGraphImports.clear();
    reachableModules.clear();
    pagesRootsRoutes = undefined;
    pagesRoots = undefined;
    rootDirs = undefined;
  }

  function getRootDirs(root: string): string[] {
    if (rootDirs?.root !== root) {
      rootDirs = { root, dirs: [path.normalize(root), options.canonicalize(root)] };
    }
    return rootDirs.dirs;
  }

  // The modules the Pages client entry imports, which start the Pages client
  // graph: the page routes the scanner found (so a file it leaves out, such as
  // `pages/_app/index.js`, an API route or `_document`, is not one, and a
  // deleted page stops being one), the custom `_app` and `_error`, and the
  // instrumentation-client file. Rebuilt when the route set changes: adding
  // or removing a page file, `_app` and `_error` included, invalidates it.
  async function getPagesRoots(): Promise<Set<string>> {
    const routes = await options.getPageRoutes();
    if (routes !== pagesRootsRoutes || pagesRoots === undefined) {
      const files = routes.map((route) => route.filePath);
      for (const file of [
        options.getAppFile(),
        options.getErrorFile(),
        options.getInstrumentationClientFile(),
      ]) {
        if (file !== null) files.push(file);
      }
      pagesRoots = new Set(
        files.flatMap((file) => {
          const normalized = path.normalize(file);
          return [normalized, options.canonicalize(normalized)];
        }),
      );
      pagesRootsRoutes = routes;
      reachableModules.clear();
    }
    return pagesRoots;
  }

  // Whether a dev module is reachable from a Pages root through the import
  // edges of the Pages graph as they stand. A module the dev hook reached
  // through an import is answered from `reachableModules`; the walk up the
  // importers only runs for a module outside the graph (which has none) and
  // after an edit or a route change cleared the set.
  function isInPagesGraph(id: string, roots: Set<string>): boolean {
    if (reachableModules.has(id)) return true;
    const visited = new Set<string>();
    const pending = [id];
    for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
      if (visited.has(current)) continue;
      visited.add(current);
      if (reachableModules.has(current) || roots.has(stripQuery(current))) {
        reachableModules.add(id);
        return true;
      }
      const importers = pagesGraphImporters.get(current);
      if (importers) pending.push(...importers);
    }
    return false;
  }

  function addPagesGraphEdge(importer: string, id: string): void {
    let importers = pagesGraphImporters.get(id);
    if (!importers) pagesGraphImporters.set(id, (importers = new Set()));
    importers.add(importer);
    let imports = pagesGraphImports.get(importer);
    if (!imports) pagesGraphImports.set(importer, (imports = new Set()));
    imports.add(id);
    // Only called for an importer of the Pages graph.
    reachableModules.add(id);
  }

  function dropPagesGraphEdgesFrom(importer: string): void {
    const imports = pagesGraphImports.get(importer);
    if (!imports) return;
    pagesGraphImports.delete(importer);
    // What only these edges reached may have left the graph.
    reachableModules.clear();
    for (const id of imports) {
      const importers = pagesGraphImporters.get(id);
      importers?.delete(importer);
      if (importers?.size === 0) pagesGraphImporters.delete(id);
    }
  }

  return [
    {
      name: "vinext:pages-global-css-imports:dev",
      apply: "serve",
      enforce: "pre",
      // Vite reuses an inline or installed plugin object across
      // `server.restart()`, so each server starts with no dev graph.
      configureServer(server) {
        resetDevState();
        // Whether a file added or deleted changed the routes is read from the
        // route scanner on the next import, once its own watcher listener has
        // invalidated it.
        server.watcher.on("add", () => {
          pagesRoots = undefined;
        });
        server.watcher.on("unlink", (file) => {
          pagesRoots = undefined;
          // A deleted module is not transformed again, so its imports would
          // stay in the graph, and lead to it again once a file is recreated
          // at the same path (a page, or an editor that saves by unlink and
          // add) until that file is transformed. The file is gone, so only
          // its directory has a canonical path.
          const deleted = path.normalize(file);
          const candidates = [
            deleted,
            path.join(options.canonicalize(path.dirname(deleted)), path.basename(deleted)),
          ];
          for (const importer of pagesGraphImports.keys()) {
            if (candidates.includes(stripQuery(importer))) dropPagesGraphEdgesFrom(importer);
          }
        });
      },
      resolveId: {
        order: "pre",
        async handler(source, importer, resolveOptions) {
          if (!importer || source.startsWith("data:")) return null;
          // Only module imports load a stylesheet (Vite's dev import analysis
          // passes no kind for them). A resolution a resolver marks as a
          // `new URL()` or `hot.accept()` reference adds no CSS to the page.
          // A require() call is left out too: Vite's dev `this.resolve()`
          // drops `options.kind`, so the nested result can be a dependency's
          // `import` export where the outer pass picks its `require` export.
          // Neither this check nor the resolution may use it: require() calls
          // are checked by the build only.
          const kind = resolveOptions.kind;
          if (kind !== undefined && kind !== "import-statement" && kind !== "dynamic-import") {
            return null;
          }
          // Only vinext's Pages client environment: another environment with
          // a client consumer (a plugin's own entry) is not the Pages app's
          // graph, like a targeted or library build.
          if (this.environment.name !== PAGES_CLIENT_ENVIRONMENT) return null;
          if (isStylesheetModule(importer) || !options.isEnabled()) return null;
          // Only modules of the Pages graph: a module of the same environment
          // that no Pages module imports (a plugin's own entry) is not part of
          // the app Next.js checks.
          if (!isInPagesGraph(importer, pagesRoots ?? (await getPagesRoots()))) return null;
          // A file another plugin passed to `this.addWatchFile()` while
          // transforming the importer, which Vite's dev import analysis
          // resolves as an added import by its absolute path: such as the
          // stylesheet of `new URL("../styles/global.css", import.meta.url)`,
          // a URL asset that adds no CSS to the page. Source code imports a
          // project file by a relative, root-relative (`/styles/…`) or bare
          // specifier, not by its absolute file-system path.
          if (isFileSystemPathInRoot(source, getRootDirs(this.environment.config.root))) {
            return null;
          }
          // Vite resolves a dependency of `import.meta.hot.accept()` exactly
          // like an import, so imports from such a module can't be told
          // apart from it here, and are left to the build. Neither kind of
          // reference adds a module to the Pages graph.
          if (hotAcceptImporters.has(importer)) return null;

          const resolved = await this.resolve(source, importer, {
            ...resolveOptions,
            skipSelf: true,
          });
          if (!resolved || resolved.external) return resolved;
          addPagesGraphEdge(importer, resolved.id);

          const error = checkGlobalCssImport(
            options,
            this.environment.config.root,
            importer,
            resolved.id,
          );
          if (error !== null) this.error(error);
          return resolved;
        },
      },
    },
    {
      // After the other plugins' transforms, so it sees the code Vite's
      // import analysis reads, which then resolves the module's imports.
      name: "vinext:pages-global-css-imports:dev-transform",
      apply: "serve",
      enforce: "post",
      transform(code, id) {
        if (this.environment.name !== PAGES_CLIENT_ENVIRONMENT) return;
        // Its imports are about to be resolved again: an import the new code
        // no longer has (an HMR edit) leaves the Pages graph.
        dropPagesGraphEdgesFrom(id);
        if (HOT_ACCEPT_DEPENDENCY_RE.test(code)) hotAcceptImporters.add(id);
        else hotAcceptImporters.delete(id);
      },
    },
    {
      name: "vinext:pages-global-css-imports:build",
      apply: "build",
      buildEnd(buildError) {
        if (buildError) return;
        if (this.environment.config.consumer !== "client" || !options.isEnabled()) return;
        // A build with its own input, or a library build, leaves vinext's
        // Pages client entry out: it has no Pages graph to check.
        const entryInfo = this.getModuleInfo(options.pagesClientEntryId);
        if (!entryInfo) return;

        // Walk the static and dynamic imports reachable from the page loaders
        // of the Pages client entry (its dynamic imports of the pages, `_app`
        // and `_error`) and check each edge, like Turbopack's production
        // traversal from each page's client module, the page loader
        // (`validate_pages_css_imports_individual`). The entry's runtime
        // imports, such as the instrumentation-client file, are not page
        // modules, and a module only another entry reaches is not checked.
        const root = this.environment.config.root;
        const visited = new Set(entryInfo.dynamicallyImportedIds);
        const pending = [...visited];
        for (let importer = pending.pop(); importer !== undefined; importer = pending.pop()) {
          const info = this.getModuleInfo(importer);
          if (!info) continue;
          for (const id of [...info.importedIds, ...info.dynamicallyImportedIds]) {
            if (
              STYLESHEET_PATH_RE.test(stripQuery(id)) &&
              !BUILD_TRANSFORM_ONLY_QUERY_RE.test(id)
            ) {
              const error = checkGlobalCssImport(options, root, importer, id);
              if (error !== null) this.error(error);
            }
            if (!visited.has(id)) {
              visited.add(id);
              pending.push(id);
            }
          }
        }
      },
    },
  ];
}
