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
 * vinext runs the module in a Vite server environment with a module runner,
 * set up like Vite's own `runnerImport` (vite/src/node/ssr/runnerImport.ts),
 * with the project's aliases, its rules (through the plugins the caller
 * gives) and CommonJS support. Nothing it evaluates leaks into the app's own
 * module graph, and the runner's graph of evaluated modules gives the
 * dependencies. A Rolldown sub-build would need its chunks written somewhere
 * and imported.
 *
 * - In dev, every call gets a fresh environment, closed once the module has
 *   run: webpack's model, where every call builds and evaluates the module
 *   again, so a loader re-run sees edited dependencies without wiring
 *   invalidation to the app's file watcher.
 * - In a production build the files don't change, so one environment serves
 *   every call (and evaluates a module once, like one webpack compilation)
 *   until `close()`, at the end of each environment's build.
 *
 * A module whose build needs itself evaluated is a build cycle. webpack fails
 * it with BuildCycleError, "There is a circular build dependency, which makes
 * it impossible to create this module" (webpack lib/errors/BuildCycleError.js;
 * Next.js 16.4.6 packages/next/src/compiled/webpack/bundle5.js). Here it would
 * never finish: in the shared environment the evaluation would wait on the
 * pending transform of the module whose loader is waiting on it, and in dev
 * every evaluation would start another. So each call chain carries the files
 * whose loaders are waiting on it, and resolving one of them fails the call.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  createRunnableDevEnvironment,
  resolveConfig,
  type Alias,
  type Plugin,
  type RunnableDevEnvironment,
} from "vite";
import commonjs from "vite-plugin-commonjs";
import path, { toSlash } from "pathslash";
import { stripViteModuleQuery } from "../utils/path.js";
import { wasmFileOfModuleId } from "./wasm-module-import.js";
import type { ImportModuleEvaluator } from "./webpack-loader-runner.js";

// An entry module per request and lookup directory. Its id encodes both
// (URI-encoded, so it has no `?` or `#` a module id would split at).
const ENTRY_PREFIX = "virtual:vinext-import-module:";
const RESOLVED_ENTRY_PREFIX = `\0${ENTRY_PREFIX}`;

function parseEntry(id: string): [request: string, lookupDir: string] {
  return JSON.parse(decodeURIComponent(id.slice(RESOLVED_ENTRY_PREFIX.length))) as [
    string,
    string,
  ];
}

export type ImportModuleEvaluation = {
  evaluate: ImportModuleEvaluator;
  /** Closes the shared environment, once the calls running in it finish. */
  close(): Promise<void>;
};

type SharedEnvironment = {
  environment: Promise<RunnableDevEnvironment>;
  pending: number;
  closing: boolean;
};

export function createImportModuleEvaluator(options: {
  root: string;
  /** The project's aliases (next.config and tsconfig `paths`). */
  getAliases: () => Alias[];
  /** The loader rules, module types and empty aliases, as plugins. */
  getPlugins: () => Plugin[];
  /** The app's public base, so a served asset's URL matches the app's. */
  getBase?: () => string;
  /** Whether calls share one environment (a production build). */
  shouldReuse?: () => boolean;
}): ImportModuleEvaluation {
  // The files whose loaders are waiting on the current evaluation, outermost
  // first. Vite resolves the evaluated modules' imports in the async context
  // of the runner's import, so the resolve hook below sees its call's chain.
  const buildChain = new AsyncLocalStorage<readonly string[]>();
  const display = (id: string) =>
    id.startsWith(RESOLVED_ENTRY_PREFIX) ? null : path.relative(options.root, id) || id;
  const cycleGuardPlugin: Plugin = {
    name: "vinext:import-module-cycle",
    enforce: "pre",
    resolveId: {
      async handler(source, importer, resolveOptions) {
        const chain = buildChain.getStore();
        if (!chain || chain.length === 0) return null;
        const resolved = await this.resolve(source, importer, {
          ...resolveOptions,
          skipSelf: true,
        });
        if (!resolved || resolved.external) return resolved;
        const file = stripViteModuleQuery(resolved.id);
        const start = chain.indexOf(file);
        if (start === -1) return resolved;
        const cycle = [...chain.slice(start), importer && stripViteModuleQuery(importer), file]
          .map((id) => (id ? display(id) : null))
          .filter((id): id is string => id !== null);
        throw new Error(
          "[vinext] There is a circular build dependency, which makes it impossible to " +
            `create this module: ${cycle.join(" -> ")} (through this.importModule)`,
        );
      },
    },
  };

  // The request resolves from the lookup directory: the entry module imports
  // it, and its imports resolve as if it lived there.
  const entryPlugin: Plugin = {
    name: "vinext:import-module-entry",
    enforce: "pre",
    resolveId: {
      async handler(source, importer, resolveOptions) {
        if (source.startsWith(ENTRY_PREFIX)) return `\0${source}`;
        if (!importer?.startsWith(RESOLVED_ENTRY_PREFIX)) return null;
        return this.resolve(source, path.join(parseEntry(importer)[1], "_"), {
          ...resolveOptions,
          skipSelf: true,
        });
      },
    },
    load: {
      filter: { id: new RegExp(`^\\0${ENTRY_PREFIX}`) },
      handler(id) {
        const [request] = parseEntry(id);
        return `import * as namespace from ${JSON.stringify(request)};\nexport default namespace;\n`;
      },
    },
  };

  async function createEnvironment(): Promise<RunnableDevEnvironment> {
    // runnerImport's environment: a server consumer whose dependencies in
    // node_modules stay external, loaded by Node.js.
    const requireModule = (process.features as unknown as { require_module?: boolean }).require_module;
    const config = await resolveConfig(
      {
        root: options.root,
        base: options.getBase?.(),
        configFile: false,
        envDir: false,
        cacheDir: process.cwd(),
        logLevel: "error",
        clearScreen: false,
        resolve: { alias: options.getAliases() },
        plugins: [cycleGuardPlugin, entryPlugin, ...options.getPlugins(), commonjs()],
        environments: {
          inline: {
            consumer: "server",
            dev: { moduleRunnerTransform: true },
            resolve: {
              external: true,
              mainFields: [],
              conditions: ["node", ...(requireModule ? ["module-sync"] : [])],
            },
          },
        },
      },
      "serve",
    );
    const environment = createRunnableDevEnvironment("inline", config, {
      runnerOptions: { hmr: { logger: false } },
      hot: false,
    });
    await environment.init();
    return environment;
  }

  let shared: SharedEnvironment | undefined;
  const closeShared = async (entry: SharedEnvironment) => {
    const environment = await entry.environment.catch(() => undefined);
    await environment?.close();
  };

  async function evaluate(request: string, lookupDir: string, issuer: string) {
    const chain = [...(buildChain.getStore() ?? []), toSlash(issuer)];
    let entry: SharedEnvironment | undefined;
    let environment: RunnableDevEnvironment;
    if (options.shouldReuse?.()) {
      if (!shared) {
        const created: SharedEnvironment = {
          environment: createEnvironment(),
          pending: 0,
          closing: false,
        };
        // A failed setup isn't kept: the next call tries again.
        created.environment.catch(() => {
          if (shared === created) shared = undefined;
        });
        shared = created;
      }
      entry = shared;
      entry.pending++;
    }
    try {
      environment = entry ? await entry.environment : await createEnvironment();
    } catch (error) {
      if (entry) entry.pending--;
      throw error;
    }
    try {
      const entryId = `${ENTRY_PREFIX}${encodeURIComponent(JSON.stringify([request, lookupDir]))}`;
      const module = await buildChain.run(chain, () =>
        environment.runner.import<{ default: unknown }>(entryId),
      );
      return {
        exports: module.default,
        dependencies: evaluatedFiles(environment, `\0${entryId}`),
      };
    } finally {
      if (!entry) {
        await environment.close();
      } else if (--entry.pending === 0 && entry.closing) {
        await closeShared(entry);
      }
    }
  }

  return {
    evaluate,
    async close() {
      const entry = shared;
      shared = undefined;
      if (!entry) return;
      entry.closing = true;
      if (entry.pending === 0) await closeShared(entry);
    },
  };
}

/**
 * The files the entry module evaluated, through static and dynamic imports.
 * Virtual modules have no file, except a WebAssembly module's; external
 * modules are Node.js's.
 */
function evaluatedFiles(environment: RunnableDevEnvironment, entryId: string): string[] {
  const modules = environment.runner.evaluatedModules.idToModuleMap;
  const files = new Set<string>();
  const seen = new Set<string>();
  const queue = [entryId];
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const node = modules.get(id);
    if (!node?.meta || "externalize" in node.meta) continue;
    const file = typeof node.file === "string" ? node.file : "";
    if (path.isAbsolute(file)) files.add(file);
    else {
      const wasmFile = wasmFileOfModuleId(file);
      if (wasmFile) files.add(wasmFile);
    }
    queue.push(...node.imports);
  }
  return [...files];
}
