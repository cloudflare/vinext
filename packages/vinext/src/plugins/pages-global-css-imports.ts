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
// every chunk, so it emits no stylesheet.
const BUILD_TRANSFORM_ONLY_QUERY_RE = /[?&]transform-only\b/;
const CSS_MODULE_RE = /\.module\.(?:css|scss|sass)$/;
// Every stylesheet language Vite compiles (its CSS_LANGS_RE).
const STYLESHEET_MODULE_RE = /\.(?:css|less|sass|scss|styl|stylus|pcss|postcss|sss)$/;
// Turbopack's `is_in_node_modules`: a whole path segment.
const NODE_MODULES_RE = /(?:^|\/)node_modules\//;
// Webpack's `/node_modules/` rule condition: anywhere in the path.
const WEBPACK_NODE_MODULES_RE = /node_modules/;

export type PagesGlobalCssImportsOptions = {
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
  /** Maps a path to its canonical (real, slash-separated) form. */
  canonicalize: (filePath: string) => string;
  /**
   * Whether webpack accepts global CSS outside the project root from any
   * importer (`transpilePackages` or `experimental.craCompat` set), not only
   * from first-party modules inside the root.
   */
  includeExternalCssImports: () => boolean;
};

function stripQuery(id: string): string {
  const index = id.search(/[?#]/);
  return index === -1 ? id : id.slice(0, index);
}

function isStylesheetModule(id: string): boolean {
  return STYLESHEET_MODULE_RE.test(stripQuery(id));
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
  // Turbopack accepts a stylesheet inside a `node_modules` path segment
  // (`is_in_node_modules`) from any importer.
  if (NODE_MODULES_RE.test(resolvedPath) || NODE_MODULES_RE.test(stylesheet)) return null;
  const canonicalRoot = options.canonicalize(root);
  const importerPath = options.canonicalize(stripQuery(importer));
  // Webpack accepts global CSS whose path matches `allowedPagesGlobalCSSPath`
  // from an issuer that matches `allowedPagesGlobalCSSIssuer`; the issuer
  // condition is lifted by `transpilePackages` or `experimental.craCompat`.
  // Ported as webpack tests them: `/node_modules/` anywhere in the path (not
  // only as a segment), and the root as a string condition, a path prefix.
  // Anything else is rejected by both bundlers.
  const webpackAllowsPath =
    WEBPACK_NODE_MODULES_RE.test(resolvedPath) ||
    WEBPACK_NODE_MODULES_RE.test(stylesheet) ||
    !stylesheet.startsWith(canonicalRoot);
  const webpackAllowsIssuer =
    options.includeExternalCssImports() ||
    (importerPath.startsWith(canonicalRoot) &&
      !WEBPACK_NODE_MODULES_RE.test(stripQuery(importer)) &&
      !WEBPACK_NODE_MODULES_RE.test(importerPath));
  if (webpackAllowsPath && webpackAllowsIssuer) return null;

  const appFile = options.getAppFile();
  if (appFile !== null && importerPath === options.canonicalize(appFile)) return null;

  return formatGlobalCssImportError(
    path.relative(canonicalRoot, importerPath),
    path.relative(path.dirname(importerPath), stylesheet),
  );
}

/**
 * Fails a Pages Router project's client build when a module other than
 * `pages/_app` or a stylesheet imports a first-party global stylesheet, like
 * `next build` does with both bundlers.
 *
 * Ported from Turbopack's `validate_pages_css_imports` (an error for every
 * non-CSS module importing global CSS, unless it is the `_app` file, the
 * stylesheet is inside `node_modules`, or it is a `data:` URL), limited to
 * what webpack rejects too: webpack also accepts global CSS that lives outside
 * the project root when a first-party module inside the root imports it (from
 * any module, with `transpilePackages` or `experimental.craCompat`), so that
 * is allowed here.
 *
 * Like Turbopack, it checks resolved modules, so an import is checked whatever
 * its specifier looks like (an alias, a `package.json#imports` subpath), and
 * only on the graph reachable from the pages, as
 * `validate_pages_css_imports_individual` traverses from each page's client
 * module in a production build: a module that only another entry of the same
 * graph reaches (a chunk a plugin emits) is not the Pages app's. It walks the
 * client graph from the page loaders of vinext's Pages client entry once it is
 * complete, leaving out the entry's runtime imports (the instrumentation-client
 * file), as a Turbopack production build does.
 *
 * The dev server checks each page's graph as it renders the page instead (see
 * {@link createPagesDevGlobalCssImportCheck}): checking each import as Vite
 * resolves it costs dev cold start on large apps.
 */
export function createPagesGlobalCssImportsPlugin(options: PagesGlobalCssImportsOptions): Plugin {
  return {
    name: "vinext:pages-global-css-imports",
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
          if (STYLESHEET_PATH_RE.test(stripQuery(id)) && !BUILD_TRANSFORM_ONLY_QUERY_RE.test(id)) {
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
  };
}

/**
 * The css-global check for vinext dev, which `next dev` runs on the client
 * graph of the page it compiles with both bundlers (Turbopack:
 * `validate_pages_css_imports_individual` over the page's chunk group, in
 * crates/next-api/src/module_graph.rs; webpack: the css rule's issuer
 * condition). The dev Pages server applies it to the edges of the client graph
 * it walks from `_app`, the page and {@link runtimeModules} (server/
 * pages-dev-stylesheets.ts), so an ordinary import costs nothing.
 */
export type PagesDevGlobalCssImportCheck = {
  /**
   * Returns the css-global error for an edge, from the importer's id to the
   * resolved id of a stylesheet it imports, or null when Next.js accepts it.
   * It doesn't read the project layout: an error only applies while
   * {@link isEnabled} holds.
   */
  check: (root: string, importer: string, resolvedId: string) => string | null;
  /**
   * Whether the check applies now (a Pages-only project, no `app/`). Read when
   * an error is reported, not when a walk is cached: creating or removing an
   * empty `app/` directory changes no module.
   */
  isEnabled: () => boolean;
  /**
   * The ids of the client modules every page loads besides `_app` and the
   * page: the client instrumentation (the instrumentation-client file, or the
   * module composing it with `instrumentationClientInject`). Turbopack's dev
   * traversal starts from every module of the page's chunk group, the client
   * runtime among them.
   */
  runtimeModules: () => readonly string[];
};

export function createPagesDevGlobalCssImportCheck(
  options: PagesGlobalCssImportsOptions,
  getInstrumentationClientModule: () => string | null,
): PagesDevGlobalCssImportCheck {
  return {
    // The dev check skips what the build skips, and no more. Vite's dev
    // server injects a `?transform-only` stylesheet, which only its build
    // leaves out of the page, so the dev check doesn't skip it. It doesn't
    // skip `?direct` either: the dev server injects no stylesheet for it but
    // can't render the page (its SSR fails to parse the stylesheet), and the
    // build rejects it, so dev reports the build's error.
    check: (root, importer, resolvedId) =>
      checkGlobalCssImport(options, root, importer, resolvedId),
    isEnabled: () => options.isEnabled(),
    runtimeModules: () => {
      const moduleId = getInstrumentationClientModule();
      return moduleId === null ? [] : [moduleId];
    },
  };
}
