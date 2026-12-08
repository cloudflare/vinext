/**
 * The evaluation behind a webpack loader's `this.importModule()`.
 *
 * Turbopack builds the request in a Node.js evaluation context with the
 * project's resolve aliases and loader rules, runs it, and hands the loader
 * its exports (turbopack-node/src/transforms/webpack.rs
 * `RequestMessage::ImportModule`; js/src/transforms/webpack-loaders.ts:376).
 * webpack does the same with a child compilation (LoaderPlugin in Next.js
 * 16.4.6 packages/next/src/compiled/webpack/bundle5.js).
 *
 * vinext runs the module with Vite's `runnerImport`: a fresh server
 * environment and module runner per call, with the project's aliases, its
 * rules (through the plugins the caller gives) and CommonJS support, closed
 * once the module has run. That is webpack's model: every call builds and
 * evaluates the module again, so a loader re-run sees edited dependencies,
 * and nothing it evaluates leaks into the app's own module graph. A Rolldown
 * sub-build would need the chunks written somewhere and imported, and a
 * long-lived module runner would need invalidation wired to the app's file
 * watcher; the runner's own list of evaluated files gives the dependencies.
 */
import { runnerImport, type Alias, type Plugin } from "vite";
import commonjs from "vite-plugin-commonjs";
import path from "pathslash";
import { wasmFileOfModuleId } from "./wasm-module-import.js";
import type { ImportModuleEvaluator } from "./webpack-loader-runner.js";

const ENTRY_ID = "virtual:vinext-import-module";
const RESOLVED_ENTRY_ID = `\0${ENTRY_ID}`;

export function createImportModuleEvaluator(options: {
  root: string;
  /** The project's aliases (next.config and tsconfig `paths`). */
  getAliases: () => Alias[];
  /** The loader rules, module types and empty aliases, as plugins. */
  getPlugins: () => Plugin[];
}): ImportModuleEvaluator {
  return async (request, lookupDir) => {
    // The request resolves from `lookupDir`: an entry module imports it, and
    // its imports resolve as if it lived there.
    const entryPlugin: Plugin = {
      name: "vinext:import-module-entry",
      enforce: "pre",
      resolveId: {
        async handler(source, importer, resolveOptions) {
          if (source === ENTRY_ID) return RESOLVED_ENTRY_ID;
          if (importer !== RESOLVED_ENTRY_ID) return null;
          return this.resolve(source, path.join(lookupDir, "_"), {
            ...resolveOptions,
            skipSelf: true,
          });
        },
      },
      load: {
        handler(id) {
          if (id !== RESOLVED_ENTRY_ID) return null;
          return `import * as namespace from ${JSON.stringify(request)};\nexport default namespace;\n`;
        },
      },
    };
    const { module, dependencies } = await runnerImport<{ default: unknown }>(ENTRY_ID, {
      root: options.root,
      logLevel: "error",
      clearScreen: false,
      resolve: { alias: options.getAliases() },
      plugins: [entryPlugin, ...options.getPlugins(), commonjs()],
    });
    return {
      exports: module.default,
      // Virtual modules have no file, except a WebAssembly module's.
      dependencies: dependencies.flatMap((file) => {
        if (typeof file !== "string") return [];
        if (path.isAbsolute(file)) return [file];
        const wasmFile = wasmFileOfModuleId(file);
        return wasmFile ? [wasmFile] : [];
      }),
    };
  };
}
