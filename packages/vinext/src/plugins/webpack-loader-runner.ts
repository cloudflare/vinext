/**
 * webpack's loader-runner, with the loader context Turbopack gives loaders
 * (turbopack/packages/turbopack-node/js/src/transforms/webpack-loaders.ts in
 * Next.js 16.4.6). `turbopack.rules` and the `webpack()` callback's
 * `module.rules` both run their loader chains through it.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { format } from "node:util";
import path, { toSlash } from "pathslash";
import type { Rollup } from "vite";
import { loadCommonJsModule, shouldRetryAsCommonJs } from "../utils/commonjs-loader.js";

/** A webpack loader and its options, as a rule lists it. */
export type WebpackLoaderItem = {
  loader: string;
  options: Record<string, unknown>;
};

type LoaderFunction = (this: LoaderContext, ...args: unknown[]) => unknown;

type LoadedLoader = {
  path: string;
  normal: LoaderFunction | undefined;
  pitch: LoaderFunction | undefined;
  raw: boolean;
};

type LoaderEntry = LoadedLoader & {
  options: Record<string, unknown>;
  data: Record<string, unknown>;
};

type LoaderContext = Record<string, unknown> & { loaderIndex: number };

type LoaderCallback = (error?: unknown, content?: unknown, map?: unknown, meta?: unknown) => void;

export type LoaderChainOptions = {
  items: readonly WebpackLoaderItem[];
  /** The module's path. A rule's `as` can make it differ from the file read. */
  resourcePath: string;
  /** The file read, when a rename made `resourcePath` differ from it. */
  resourceFile?: string;
  /** The directory of the file on disk, where loaders also resolve from. */
  resourceDir: string;
  /** The request's query with its `?`, or "". */
  query: string;
  content: Buffer;
  target: "web" | "node";
  mode: "development" | "production";
  sourceMap: boolean;
};

export type LoaderChainResult = { content: Buffer; map: Rollup.SourceMapInput | null };

/**
 * Resolves `request` from `lookupDir` and evaluates it (and its
 * dependencies) for a loader's `this.importModule()`: its exports, and every
 * file it evaluated. `issuer` is the file whose loaders asked, which the
 * evaluated modules can't import (a build cycle).
 */
export type ImportModuleEvaluator = (
  request: string,
  lookupDir: string,
  issuer: string,
) => Promise<{ exports: unknown; dependencies: string[] }>;

/** Resolves and runs loader chains for one project root, caching loaded loaders. */
export function createLoaderRunner(
  root: string,
  options: { evaluateModule?: ImportModuleEvaluator } = {},
): {
  run(plugin: Rollup.PluginContext, options: LoaderChainOptions): Promise<LoaderChainResult>;
} {
  const requireFromRoot = createRequire(path.join(root, "package.json"));
  const cache = new Map<string, Promise<LoadedLoader>>();
  const { evaluateModule } = options;
  return {
    async run(plugin, chainOptions) {
      const loaders = await Promise.all(
        chainOptions.items.map((item) =>
          loadLoader(cache, requireFromRoot, root, item.loader, chainOptions.resourceDir).then(
            (loaded): LoaderEntry => ({ ...loaded, options: item.options, data: {} }),
          ),
        ),
      );
      return runLoaders(plugin, { ...chainOptions, loaders, root, evaluateModule });
    },
  };
}

/** loader-runner's `request` for a loader given `{ loader, options }`. */
function loaderRequest(entry: LoaderEntry): string {
  const ident = entry.options.ident;
  const query = typeof ident === "string" ? `??${ident}` : `?${JSON.stringify(entry.options)}`;
  return `${entry.path}${query}`;
}

function loadLoader(
  cache: Map<string, Promise<LoadedLoader>>,
  requireFromRoot: NodeJS.Require,
  root: string,
  specifier: string,
  resourceDir: string,
): Promise<LoadedLoader> {
  // Turbopack resolves loaders from the project directory, then the module's.
  const loaderPath = requireFromRoot.resolve(specifier, { paths: [root, resourceDir] });
  let loaded = cache.get(loaderPath);
  if (!loaded) {
    loaded = importLoader(requireFromRoot, loaderPath);
    cache.set(loaderPath, loaded);
  }
  return loaded;
}

async function importLoader(
  requireFromRoot: NodeJS.Require,
  loaderPath: string,
): Promise<LoadedLoader> {
  let module: unknown;
  try {
    module = requireFromRoot(loaderPath);
  } catch (error) {
    // `vinext init` marks the project `"type": "module"`, which turns CommonJS
    // `.js` loaders into broken ES modules. Load those as CommonJS, like
    // next.config and the PostCSS config.
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "ERR_REQUIRE_ESM" || code === "ERR_REQUIRE_ASYNC_MODULE") {
      try {
        module = await import(pathToFileURL(loaderPath).href);
      } catch (importError) {
        if (!shouldRetryAsCommonJs(importError, loaderPath)) throw importError;
        module = loadCommonJsModule(loaderPath);
      }
    } else {
      if (!shouldRetryAsCommonJs(error, loaderPath)) throw error;
      module = loadCommonJsModule(loaderPath);
    }
  }
  const exports = module as { default?: unknown; pitch?: unknown; raw?: unknown };
  const normal =
    typeof module === "function"
      ? (module as LoaderFunction)
      : typeof exports.default === "function"
        ? (exports.default as LoaderFunction)
        : undefined;
  const source = (typeof module === "function" ? module : exports) as typeof exports;
  if (!normal && typeof source.pitch !== "function") {
    throw new Error(`[vinext] ${loaderPath} does not export a webpack loader`);
  }
  return {
    path: toSlash(loaderPath),
    normal,
    pitch: typeof source.pitch === "function" ? (source.pitch as LoaderFunction) : undefined,
    raw: Boolean(source.raw ?? (normal as { raw?: unknown } | undefined)?.raw),
  };
}

type RunOptions = LoaderChainOptions & {
  loaders: LoaderEntry[];
  root: string;
  evaluateModule: ImportModuleEvaluator | undefined;
};

/**
 * webpack's loader-runner, as Turbopack calls it: pitch the loaders left to
 * right, then run them right to left on the module's source, with the loader
 * context Turbopack provides.
 */
async function runLoaders(
  plugin: Rollup.PluginContext,
  options: RunOptions,
): Promise<LoaderChainResult> {
  const { loaders, resourcePath, query } = options;
  const resource = resourcePath + query;
  // loader-runner's request: the loader path and its options as a query.
  const requestOf = (entries: LoaderEntry[], withResource: boolean) =>
    [...entries.map(loaderRequest), ...(withResource ? [resource] : [])].join("!");
  const errors: unknown[] = [];

  const context: LoaderContext = {
    version: 2,
    _module: { __reserved: "TurbopackContext" },
    rootContext: options.root,
    context: path.dirname(resourcePath),
    resource,
    resourcePath,
    resourceQuery: query,
    resourceFragment: "",
    target: options.target,
    mode: options.mode,
    sourceMap: options.sourceMap,
    loaders,
    loaderIndex: 0,
    get request() {
      return requestOf(loaders, true);
    },
    get remainingRequest() {
      return requestOf(loaders.slice(context.loaderIndex + 1), true);
    },
    get currentRequest() {
      return requestOf(loaders.slice(context.loaderIndex), true);
    },
    get previousRequest() {
      return requestOf(loaders.slice(0, context.loaderIndex), false);
    },
    get query() {
      return loaders[context.loaderIndex]!.options;
    },
    get data() {
      return loaders[context.loaderIndex]!.data;
    },
    getOptions() {
      return loaders[context.loaderIndex]!.options;
    },
    cacheable() {},
    addDependency(file: string) {
      plugin.addWatchFile(file);
    },
    dependency(file: string) {
      plugin.addWatchFile(file);
    },
    addContextDependency(directory: string) {
      plugin.addWatchFile(directory);
    },
    addMissingDependency(file: string) {
      plugin.addWatchFile(file);
    },
    addBuildDependency(file: string) {
      plugin.addWatchFile(file);
    },
    // Dependencies are watched through Vite; loader-runner's introspection
    // getters are rarely used to decide output, so they stay empty.
    getDependencies: () => [],
    getContextDependencies: () => [],
    getMissingDependencies: () => [],
    clearDependencies() {},
    // Turbopack's loader `fs` only has a tracked `readFile` (no stat/readdir).
    fs: {
      readFile(file: string, ...args: unknown[]) {
        plugin.addWatchFile(file);
        (fs.readFile as (...readArgs: unknown[]) => void)(file, ...args);
      },
    },
    resolve(lookupPath: string, request: string, callback: LoaderCallback) {
      void resolveRequest(plugin, lookupPath, request).then(
        (result) => callback(null, result),
        (error: unknown) => callback(error),
      );
    },
    // Resolution goes through Vite's resolver, which has no per-call
    // `extensions`/`conditionNames` options, so `getResolve(options)` ignores them.
    getResolve() {
      return (lookupPath: string, request: string, callback?: LoaderCallback) => {
        const promise = resolveRequest(plugin, lookupPath, request);
        if (!callback) return promise;
        void promise.then(
          (result) => callback(null, result),
          (error: unknown) => callback(error),
        );
        return undefined;
      };
    },
    // webpack 5's `this.importModule(request, options?, callback?)`
    // (LoaderPlugin in Next.js 16.4.6 packages/next/src/compiled/webpack/
    // bundle5.js; Turbopack: turbopack-node/js/src/transforms/
    // webpack-loaders.ts:376): build the request at compile time and resolve
    // with its exports, or call back with them. The request resolves from the
    // resource's directory through the project's resolver (aliases
    // included), and every evaluated file becomes a dependency, so a change
    // to one re-runs the loader. webpack's `layer`/`publicPath`/`baseUri`
    // options name its own chunk layers and asset URLs, which vinext's
    // evaluation has no use for.
    importModule(request: string, optionsOrCallback?: unknown, maybeCallback?: unknown) {
      const callback = (
        typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback
      ) as ((error: unknown, exports?: unknown) => void) | undefined;
      const promise = importModuleFor(plugin, options, request);
      if (!callback) return promise;
      promise.then(
        (exports) => callback(null, exports),
        (error: unknown) => callback(error),
      );
      return undefined;
    },
    emitWarning(warning: unknown) {
      plugin.warn(warning instanceof Error ? warning.message : String(warning));
    },
    emitError(error: unknown) {
      errors.push(error);
    },
    getLogger() {
      // Like Turbopack (turbopack-node/src/transforms/webpack.rs), a logged
      // error fails the module and a logged warning is a build warning.
      const error = (...args: unknown[]) => {
        errors.push(new Error(format(...args)));
      };
      return {
        error,
        warn: (...args: unknown[]) => plugin.warn(format(...args)),
        info: console.info,
        log: console.log,
        debug: console.debug,
        trace: console.trace,
        group: console.group,
        groupCollapsed: console.groupCollapsed,
        groupEnd: console.groupEnd,
        status: console.info,
        clear() {},
        profile() {},
        profileEnd() {},
        time: console.time,
        timeLog: console.timeLog,
        timeEnd: console.timeEnd,
        timeAggregate() {},
        timeAggregateEnd() {},
        assert(condition: unknown, ...args: unknown[]) {
          if (!condition) error("Assertion failed", ...args);
        },
      };
    },
  };

  let args: unknown[] | undefined;
  let index = 0;
  try {
    for (; index < loaders.length; index++) {
      const pitch = loaders[index]!.pitch;
      if (!pitch) continue;
      context.loaderIndex = index;
      const result = await callLoader(pitch, context, [
        requestOf(loaders.slice(index + 1), true),
        requestOf(loaders.slice(0, index), false),
        loaders[index]!.data,
      ]);
      if (result.some((value) => value !== undefined)) {
        args = result;
        break;
      }
    }
    index = args ? index - 1 : loaders.length - 1;
    args ??= [options.content];
    for (; index >= 0; index--) {
      const loader = loaders[index]!;
      if (!loader.normal) continue;
      context.loaderIndex = index;
      args = await callLoader(loader.normal, context, convertContent(args, loader.raw));
    }
  } catch (error) {
    throw withLoaderPaths(error, loaders);
  }
  if (errors.length > 0) throw withLoaderPaths(errors[0], loaders);

  const [content, map] = args;
  if (typeof content !== "string" && !Buffer.isBuffer(content)) {
    throw withLoaderPaths(new Error("No result from loaders"), loaders);
  }
  return {
    content: Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8"),
    map:
      typeof map === "string"
        ? (JSON.parse(map) as Rollup.SourceMapInput)
        : map !== null && typeof map === "object"
          ? (map as Rollup.SourceMapInput)
          : null,
  };
}

// loader-runner's `runSyncOrAsync`: once a loader asks for `this.async()` or
// calls `this.callback()`, its return value is ignored.
function callLoader(
  fn: LoaderFunction,
  context: LoaderContext,
  args: unknown[],
): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    let isSync = true;
    let isDone = false;
    const done: LoaderCallback = (error, ...results) => {
      if (isDone) return;
      isDone = true;
      if (error) reject(error);
      else resolve(results);
    };
    context.async = () => {
      isSync = false;
      return done;
    };
    context.callback = (...callbackArgs: Parameters<LoaderCallback>) => {
      isSync = false;
      done(...callbackArgs);
    };
    try {
      const result = fn.apply(context, args);
      if (!isSync) return;
      if (
        result !== null &&
        typeof (result as { then?: unknown } | undefined)?.then === "function"
      ) {
        (result as Promise<unknown>).then((value) => done(null, value), done);
      } else if (result === undefined) {
        done(null);
      } else {
        done(null, result);
      }
    } catch (error) {
      done(error);
    }
  });
}

function convertContent(args: unknown[], raw: boolean): unknown[] {
  const [content, ...rest] = args;
  if (!raw && Buffer.isBuffer(content)) {
    const text = content.toString("utf8");
    return [text.charCodeAt(0) === 0xfeff ? text.slice(1) : text, ...rest];
  }
  if (raw && typeof content === "string") return [Buffer.from(content, "utf8"), ...rest];
  return args;
}

function withLoaderPaths(error: unknown, loaders: readonly LoaderEntry[]): Error {
  const loaderPaths = loaders.map((loader) => loader.path);
  if (!(error instanceof Error)) {
    return new Error(`${String(error)}\n  (from ${loaderPaths.join(", ")})`);
  }
  const stack = typeof error.stack === "string" ? error.stack : "";
  if (!loaderPaths.some((loaderPath) => stack.includes(loaderPath))) {
    error.message += `\n  (from ${loaderPaths.join(", ")})`;
  }
  return error;
}

async function importModuleFor(
  plugin: Rollup.PluginContext,
  options: RunOptions,
  request: string,
): Promise<unknown> {
  if (!options.evaluateModule) {
    throw new Error(`[vinext] this.importModule() is not available to this loader (${request})`);
  }
  // Turbopack resolves the request from the resource's directory in its
  // Node.js evaluation context (`lookupPath: resourceDir`), not in the
  // context of the module being transformed: the evaluator does the same.
  const { exports, dependencies } = await options.evaluateModule(
    request,
    options.resourceDir,
    options.resourceFile ?? options.resourcePath,
  );
  for (const dependency of new Set(dependencies)) {
    if (path.isAbsolute(dependency)) plugin.addWatchFile(dependency);
  }
  return exports;
}

async function resolveRequest(
  plugin: Rollup.PluginContext,
  lookupPath: string,
  request: string,
): Promise<string> {
  const resolved = await plugin.resolve(request, path.join(lookupPath, "_"), {
    skipSelf: false,
  });
  if (!resolved || resolved.external) {
    throw new Error(`Can't resolve '${request}' in '${lookupPath}'`);
  }
  return resolved.id;
}
