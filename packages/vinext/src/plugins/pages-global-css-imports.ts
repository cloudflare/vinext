/**
 * Next.js's rule that only the custom `<App>` imports first-party global CSS
 * in a Pages Router app.
 *
 * Turbopack checks every page's client module graph when the project has no
 * `app` directory (crates/next-api/src/pages.rs, `validate_pages_css_imports`)
 * and reports each edge from a module to a global stylesheet unless
 * (crates/next-api/src/module_graph.rs, `validate_pages_css_imports_individual`):
 * - the importer is `pages/_app` itself (only its direct imports),
 * - the importer is a stylesheet (CSS Modules may import global CSS),
 * - the stylesheet lives in `node_modules`, or is a `data:` URL.
 * webpack enforces the same rule with its `error-loader`
 * (build/webpack/config/blocks/css/index.ts). Vite has no such rule, so a page
 * importing global CSS built fine and leaked its styles into every page
 * (test/e2e/app-dir/scss/invalid-global and siblings).
 *
 * The check runs on the client build's module graph, which holds the pages and
 * `_app` but not `_document` or API routes, as Turbopack's client graph does.
 */
import path from "pathslash";
import type { Plugin } from "vite";
import { reportNextBuildError } from "../build/build-error-report.js";
import { NODE_MODULES_PATH_RE, stripViteModuleQuery } from "../utils/path.js";
import { LOCAL_FONTS_PLUGIN_NAME, type LocalFontsPluginApi } from "./fonts.js";

// Turbopack's `CssModule`: the stylesheet languages Next compiles as global CSS.
const GLOBAL_STYLESHEET_RE = /\.(?:css|scss|sass)$/i;
// `.module.*` stylesheets are CSS Modules (`EcmascriptCssModule`), not global.
const CSS_MODULE_RE = /\.module\.(?:css|scss|sass)$/i;
// Every stylesheet language Vite compiles; such an importer is exempt.
const STYLESHEET_RE = /\.(?:css|less|sass|scss|styl|stylus|pcss|postcss|sss)$/i;
// Vite loads these as JavaScript (a string, a URL or a worker), not as CSS.
const NON_STYLESHEET_QUERY_RE = /[?&](?:inline|raw|url|worker|sharedworker)\b/;

export type PagesGlobalCssGraph = {
  /** Every module of the build. */
  moduleIds: Iterable<string>;
  /** Static and dynamic imports of a module, or null for an unknown id. */
  getImports(id: string): readonly string[] | null;
};

export type PagesGlobalCssImport = {
  /** Importer, as a module id. */
  importer: string;
  /** Global stylesheet, as a module id. */
  stylesheet: string;
};

function isGlobalStylesheet(id: string): boolean {
  if (id.startsWith("\0") || id.startsWith("data:")) return false;
  if (NON_STYLESHEET_QUERY_RE.test(id)) return false;
  const file = stripViteModuleQuery(id);
  return GLOBAL_STYLESHEET_RE.test(file) && !CSS_MODULE_RE.test(file);
}

function isStylesheet(id: string): boolean {
  return !NON_STYLESHEET_QUERY_RE.test(id) && STYLESHEET_RE.test(stripViteModuleQuery(id));
}

/**
 * The imports of first-party global CSS that Next.js rejects, found by walking
 * the graph from the Pages Router roots (`roots`, canonical file paths of the
 * pages and `_app`). `appFile` is the canonical path of `pages/_app`, or null.
 * `isFontLoaderStylesheet` names the stylesheets next/font generated: Next.js's
 * font loader emits its CSS as a CSS module (next-font-loader), never as global
 * CSS, so a page that calls `localFont()` imports no global stylesheet.
 */
export function findPagesGlobalCssImports(
  graph: PagesGlobalCssGraph,
  roots: ReadonlySet<string>,
  appFile: string | null,
  isFontLoaderStylesheet: (id: string) => boolean = () => false,
): PagesGlobalCssImport[] {
  const pending: string[] = [];
  for (const id of graph.moduleIds) {
    if (roots.has(stripViteModuleQuery(id))) pending.push(id);
  }

  const visited = new Set<string>(pending);
  const found: PagesGlobalCssImport[] = [];
  while (pending.length > 0) {
    const importer = pending.pop()!;
    const importerIsExempt =
      isStylesheet(importer) || (appFile !== null && stripViteModuleQuery(importer) === appFile);
    for (const imported of graph.getImports(importer) ?? []) {
      if (
        !importerIsExempt &&
        isGlobalStylesheet(imported) &&
        !NODE_MODULES_PATH_RE.test(stripViteModuleQuery(imported)) &&
        !isFontLoaderStylesheet(imported)
      ) {
        found.push({ importer, stylesheet: imported });
      }
      if (visited.has(imported)) continue;
      visited.add(imported);
      pending.push(imported);
    }
  }
  return found;
}

/**
 * Turbopack's `CssGlobalImportIssue`: the importer as `./<path>`, the title,
 * the description with `Location` and `Import path`, then the docs link.
 */
export function pagesGlobalCssImportMessage(root: string, found: PagesGlobalCssImport): string {
  const importer = stripViteModuleQuery(found.importer);
  const stylesheet = stripViteModuleQuery(found.stylesheet);
  const location = path.relative(root, importer);
  let importPath = path.relative(path.dirname(importer), stylesheet);
  if (!importPath.startsWith(".")) importPath = `./${importPath}`;
  return (
    `./${location}\n` +
    "Global CSS cannot be imported from files other than your Custom <App>.\n" +
    "Due to the Global nature of stylesheets, and to avoid conflicts, Please move all " +
    "first-party global CSS imports to pages/_app.js. Or convert the import to " +
    "Component-Level CSS (CSS Modules).\n" +
    `Location: ${location}\n` +
    `Import path: ${importPath}\n` +
    "\nhttps://nextjs.org/docs/messages/css-global"
  );
}

export function createPagesGlobalCssImportsPlugin(options: {
  getRoot: () => string;
  /** Whether the rule applies: a Pages Router app without an `app` directory. */
  isEnabled: () => boolean;
  /** Canonical paths of the pages (not API routes) and the root files. */
  getPagesRoots: () => Promise<ReadonlySet<string>>;
  /** Canonical path of `pages/_app`, or null. */
  getAppFile: () => string | null;
}): Plugin {
  return {
    name: "vinext:pages-global-css-imports",
    apply: "build",
    async buildEnd(error) {
      if (error || !options.isEnabled()) return;
      if (this.environment?.config.consumer !== "client") return;
      const localFonts = this.environment.config.plugins.find(
        (plugin): plugin is Plugin<LocalFontsPluginApi> => plugin.name === LOCAL_FONTS_PLUGIN_NAME,
      );
      const found = findPagesGlobalCssImports(
        {
          moduleIds: this.getModuleIds(),
          getImports: (id) => {
            const info = this.getModuleInfo(id);
            return info ? [...info.importedIds, ...info.dynamicallyImportedIds] : null;
          },
        },
        await options.getPagesRoots(),
        options.getAppFile(),
        (id) => localFonts?.api?.isExtractedFontStylesheet(id) ?? false,
      );
      if (found.length === 0) return;
      const root = options.getRoot();
      // Printed unindented, as `next build` prints it: Vite's CLI indents the
      // error a plugin throws (build/build-error-report.ts).
      throw reportNextBuildError(
        new Error(found.map((item) => pagesGlobalCssImportMessage(root, item)).join("\n\n")),
      );
    },
  };
}
