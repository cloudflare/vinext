import path, { toSlash } from "pathslash";
import type { Plugin } from "vite";
import type { NextTsconfig } from "../config/tsconfig-paths.js";

type NextTsconfigWatchPluginOptions = {
  /** The config selected at startup, or null before vinext's config hook ran. */
  current: () => NextTsconfig | null;
  /** Select the config again from the files on disk. */
  load: () => NextTsconfig | null;
  /**
   * Re-read the `paths` aliases vinext materialized at startup (which resolve
   * against baseUrl) and report whether they changed.
   */
  pathAliasesChanged: () => boolean;
};

/**
 * Restart the dev server when the config Next.js reads compiler options from
 * changes in a way vinext only reads at startup: which file is selected (and
 * so passed as Vite's `tsconfig`), its `baseUrl`, its `paths` aliases, or the
 * compiler options Next.js's SWC transform reads (styled-jsx, emotion). Those
 * include `useDefineForClassFields`, which decides whether vinext passes the
 * generated `.vinext/tsconfig.json` (see resolveViteTsconfig); the restart
 * regenerates it.
 * Vite itself only reloads for files named `tsconfig.json`.
 */
export function createNextTsconfigWatchPlugin(options: NextTsconfigWatchPluginOptions): Plugin {
  return {
    name: "vinext:next-tsconfig-watch",
    apply: "serve",
    configureServer(server) {
      let loaded = options.current();
      const watched = new Set(loaded?.watchFiles);
      server.watcher.add([...watched]);
      // Chokidar reports paths relative to a configured `server.watch.cwd`.
      const watchCwd = server.config.server.watch?.cwd;
      const onConfigFileEvent = (file: string) => {
        const absoluteFile = watchCwd
          ? path.resolve(toSlash(watchCwd), toSlash(file))
          : toSlash(file);
        if (!watched.has(absoluteFile)) return;
        const next = options.load();
        const added = (next?.watchFiles ?? []).filter((watchFile) => !watched.has(watchFile));
        for (const watchFile of added) watched.add(watchFile);
        if (added.length > 0) server.watcher.add(added);
        const aliasesChanged = options.pathAliasesChanged();
        if (
          !aliasesChanged &&
          loaded?.configPath === next?.configPath &&
          loaded?.baseUrl === next?.baseUrl &&
          JSON.stringify(loaded?.swcCompilerOptions) === JSON.stringify(next?.swcCompilerOptions)
        ) {
          return;
        }
        loaded = next;
        server.config.logger.info(`${path.basename(file)} changed, restarting server...`, {
          clear: server.config.clearScreen,
          timestamp: true,
        });
        void server.restart();
      };
      server.watcher.on("add", onConfigFileEvent);
      server.watcher.on("change", onConfigFileEvent);
      server.watcher.on("unlink", onConfigFileEvent);
    },
  };
}
