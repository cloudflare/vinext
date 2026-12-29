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
 * `_app`, an `app/` directory) reloads every page's module. Vite links those
 * files to the module only once `load` returns, so `load` walks again when
 * one of them changes during the walk.
 */
import { toSlash } from "pathslash";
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
  // The files changed during each walk in flight.
  const walkChanges = new Set<Set<string>>();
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
      const recordChange = (file: string) => {
        for (const changes of walkChanges) changes.add(toSlash(file));
      };
      server.watcher.on("change", recordChange);
      server.watcher.on("add", recordChange);
      server.watcher.on("unlink", recordChange);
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
      for (;;) {
        const changes = new Set<string>();
        walkChanges.add(changes);
        let result: Awaited<ReturnType<typeof collectPagesDevGlobalCssImportError>>;
        try {
          result = await collectPagesDevGlobalCssImportError(
            devServer,
            [options.getAppFile(), file],
            options.check,
          );
        } finally {
          walkChanges.delete(changes);
        }
        const changedFiles = result.files.filter((watchedFile) => changes.has(watchedFile));
        if (changedFiles.length === 0) {
          for (const watchedFile of result.files) this.addWatchFile(watchedFile);
          return `export default ${JSON.stringify(result.error)};`;
        }
        // An edit the walk may have missed, which can't invalidate this module
        // before Vite links its files to it. Vite invalidates the file's
        // client modules only after its watcher handler awaits `watchChange`:
        // invalidate them now, so the next walk reads them again.
        const clientGraph = devServer.environments.client.moduleGraph;
        for (const changedFile of changedFiles) clientGraph.onFileChange(changedFile);
      }
    },
  };
}
