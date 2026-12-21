import path from "pathslash";
import type { Plugin } from "vite";
import { SCRIPT_MODULE_ID_RE } from "./ast-utils.js";

// Specifiers that may name a global stylesheet, with or without a query: Vite
// compiles `global.css?theme=dark` as CSS like `global.css`. `.module.*` files
// are CSS Modules and are checked in the handler.
const STYLESHEET_SPECIFIER_RE = /\.(?:css|scss|sass)(?:$|[?#])/i;
const STYLESHEET_PATH_RE = /\.(?:css|scss|sass)$/i;
// Vite query modes that turn a stylesheet import into something other than a
// stylesheet added to the page (a string, a URL, a worker), so the import adds
// no global CSS. The same set as NON_INJECTING_STYLESHEET_QUERY_RE in
// server/pages-dev-stylesheets.ts.
const NON_STYLESHEET_QUERY_RE = /[?&](?:raw|url|worker|sharedworker|inline|direct)\b/;
const CSS_MODULE_RE = /\.module\.(?:css|scss|sass)$/i;
const MDX_RE = /\.mdx(?:[?#].*)?$/i;
const NODE_MODULES_RE = /(?:^|\/)node_modules\//;

type PagesGlobalCssImportsOptions = {
  /**
   * Whether the check applies: a Pages Router project with no `app/`
   * directory. Turbopack only validates Pages CSS imports when the project
   * has no App Router (crates/next-api/src/pages.rs).
   */
  isEnabled: () => boolean;
  /** The resolved custom `pages/_app.*` file, or null when there is none. */
  getAppFile: () => string | null;
  /** Maps a path to its canonical (real, slash-separated) form. */
  canonicalize: (filePath: string) => string;
};

function stripQuery(id: string): string {
  const index = id.search(/[?#]/);
  return index === -1 ? id : id.slice(0, index);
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
 * Fails a Pages Router project's client build (and the dev request) when a
 * JS/TS module other than `pages/_app` imports a first-party global
 * stylesheet, like `next build` does with both bundlers.
 *
 * Ported from Turbopack's `validate_pages_css_imports` (an error for every
 * non-CSS module importing global CSS, unless it is the `_app` file, the
 * stylesheet is inside `node_modules`, or it is a `data:` URL), limited to
 * what webpack rejects too: webpack also accepts global CSS that lives outside
 * the project root, so that is allowed here.
 */
export function createPagesGlobalCssImportsPlugin(options: PagesGlobalCssImportsOptions): Plugin {
  return {
    name: "vinext:pages-global-css-imports",
    enforce: "pre",
    resolveId: {
      order: "pre",
      filter: { id: STYLESHEET_SPECIFIER_RE },
      async handler(source, importer, resolveOptions) {
        if (!importer) return null;
        if (this.environment.config.consumer !== "client") return null;
        if (source.startsWith("data:") || NON_STYLESHEET_QUERY_RE.test(source)) return null;
        if (CSS_MODULE_RE.test(stripQuery(source))) return null;
        // Stylesheets may import other stylesheets (`@import`, `composes`):
        // only script modules are checked, like Turbopack's CSS-parent rule.
        if (!SCRIPT_MODULE_ID_RE.test(importer) && !MDX_RE.test(importer)) return null;
        if (!options.isEnabled()) return null;

        const resolved = await this.resolve(source, importer, {
          ...resolveOptions,
          skipSelf: true,
        });
        if (!resolved || resolved.external) return resolved;

        if (NON_STYLESHEET_QUERY_RE.test(resolved.id)) return resolved;
        const resolvedPath = stripQuery(resolved.id);
        if (!path.isAbsolute(resolvedPath)) return resolved;
        if (CSS_MODULE_RE.test(resolvedPath) || !STYLESHEET_PATH_RE.test(resolvedPath)) {
          return resolved;
        }

        const stylesheet = options.canonicalize(resolvedPath);
        if (NODE_MODULES_RE.test(resolvedPath) || NODE_MODULES_RE.test(stylesheet)) return resolved;
        const root = options.canonicalize(this.environment.config.root);
        const relativeToRoot = path.relative(root, stylesheet);
        if (relativeToRoot.startsWith("../") || path.isAbsolute(relativeToRoot)) return resolved;

        const importerPath = options.canonicalize(stripQuery(importer));
        const appFile = options.getAppFile();
        if (appFile !== null && importerPath === options.canonicalize(appFile)) return resolved;

        this.error(
          formatGlobalCssImportError(
            path.relative(root, importerPath),
            path.relative(path.dirname(importerPath), stylesheet),
          ),
        );
      },
    },
  };
}
