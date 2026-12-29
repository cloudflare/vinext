/**
 * The css-global check for a dev server that renders Pages through the
 * generated server entry instead of vinext's Node handler: the Cloudflare
 * plugin's Worker. The entry can't walk Vite's client graph from the Worker,
 * so it imports `virtual:vinext-pages-global-css-error?file=<page file>`,
 * whose `load` runs the same walk and check as the Node handler (server/
 * pages-dev-stylesheets.ts) on the client graph of `_app` and that page, and
 * exports the css-global error, or null.
 *
 * The module watches every file the walk read, so editing one makes Vite
 * reload it, as for any module. An added or removed file or directory (a new
 * `_app`, an `app/` directory) reloads every page's module.
 */
import type { Plugin, ViteDevServer } from "vite";
import { collectPagesDevGlobalCssImportError } from "../server/pages-dev-stylesheets.js";
import type { PagesDevGlobalCssImportCheck } from "./pages-global-css-imports.js";

export const DEV_PAGES_GLOBAL_CSS_ERROR_ID = "virtual:vinext-pages-global-css-error";

const RESOLVED_DEV_PAGES_GLOBAL_CSS_ERROR_PREFIX = `\0${DEV_PAGES_GLOBAL_CSS_ERROR_ID}?`;

export function createPagesDevGlobalCssErrorModulePlugin(options: {
  check: PagesDevGlobalCssImportCheck;
  getAppFile: () => string | null;
  /** Whether `file` is a page file: the module only checks pages. */
  isPageFile: (file: string) => boolean;
}): Plugin {
  let devServer: ViteDevServer | null = null;
  return {
    name: "vinext:pages-dev-global-css-error",
    apply: "serve",
    configureServer(server) {
      devServer = server;
      const invalidate = () => {
        for (const environment of Object.values(server.environments)) {
          const graph = environment.moduleGraph;
          for (const [id, module] of graph.idToModuleMap) {
            if (id.startsWith(RESOLVED_DEV_PAGES_GLOBAL_CSS_ERROR_PREFIX)) {
              graph.invalidateModule(module);
            }
          }
        }
      };
      server.watcher.on("add", invalidate);
      server.watcher.on("unlink", invalidate);
      server.watcher.on("addDir", invalidate);
      server.watcher.on("unlinkDir", invalidate);
    },
    resolveId(source) {
      if (source.startsWith(`${DEV_PAGES_GLOBAL_CSS_ERROR_ID}?`)) return `\0${source}`;
    },
    async load(id) {
      if (!id.startsWith(RESOLVED_DEV_PAGES_GLOBAL_CSS_ERROR_PREFIX)) return;
      // The project layout decides first, so a project the check doesn't
      // apply to pays for no walk.
      if (!devServer || !options.check.isEnabled()) return "export default null;";
      // An empty file is the built-in error page: only `_app` is checked.
      const file =
        new URLSearchParams(id.slice(RESOLVED_DEV_PAGES_GLOBAL_CSS_ERROR_PREFIX.length)).get(
          "file",
        ) || null;
      if (file !== null && !options.isPageFile(file)) return "export default null;";
      const { error, files } = await collectPagesDevGlobalCssImportError(
        devServer,
        [options.getAppFile(), file],
        options.check,
      );
      for (const watchedFile of files) this.addWatchFile(watchedFile);
      return `export default ${JSON.stringify(error)};`;
    },
  };
}
