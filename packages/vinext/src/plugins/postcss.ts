import path, { toSlash } from "pathslash";
import fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { searchForWorkspaceRoot } from "vite";
import {
  evictCommonJsModule,
  importExportWithCommonJsFallback,
  loadCommonJsModule,
  shouldRetryAsCommonJs,
} from "../utils/commonjs-loader.js";
import { isForeignNodeModule } from "../utils/package-name.js";
import { importPostcssConfigThroughRunner } from "./postcss-config-runner.js";
import { isUnknownRecord } from "../utils/record.js";

/**
 * Exports of `.cjs` configs that only loaded through vinext's CommonJS
 * fallback. A later load finds such a config in Node's require cache without
 * calling `onFallback` again, so this keeps it handed to Vite as before.
 */
const fallbackConfigExports = new WeakSet<object>();

function isObjectLike(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

async function loadPluginExport(resolvedPath: string): Promise<unknown> {
  return importExportWithCommonJsFallback(resolvedPath);
}

/**
 * PostCSS config file names to search for, in priority order: the search
 * order of postcss-load-config 6, as Vite bundles it. It checks a `postcss`
 * field in `package.json` before all of them.
 */
export const POSTCSS_CONFIG_FILES = [
  ".postcssrc",
  ".postcssrc.json",
  ".postcssrc.yaml",
  ".postcssrc.yml",
  ".postcssrc.ts",
  ".postcssrc.cts",
  ".postcssrc.mts",
  ".postcssrc.js",
  ".postcssrc.cjs",
  ".postcssrc.mjs",
  "postcss.config.ts",
  "postcss.config.cts",
  "postcss.config.mts",
  "postcss.config.js",
  "postcss.config.cjs",
  "postcss.config.mjs",
];

/**
 * The PostCSS config file Vite would load, or `null` when there is none or it
 * comes from `package.json#postcss`. Like Vite's `resolvePostcssConfig`, the
 * search starts at `searchPath` and goes up through its parents to `stopDir`
 * (the workspace root), stopping in the first directory with a config, as
 * postcss-load-config's lilconfig search does.
 */
function findPostcssConfigFile(searchPath: string, stopDir: string): string | null {
  const found = findVitePostcssConfig(searchPath, stopDir);
  return found && path.basename(found) === "package.json" ? null : found;
}

/**
 * The PostCSS config Vite would load, as {@link findPostcssConfigFile} finds
 * it, but a `package.json` with a `postcss` field is returned too.
 */
function findVitePostcssConfig(searchPath: string, stopDir: string): string | null {
  let dir = searchPath;
  while (true) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8"));
      // Like the loader, a falsy `postcss` field doesn't count.
      if (pkg?.postcss) return path.join(dir, "package.json");
    } catch {
      // No package.json, or one the loader can't read either.
    }
    for (const name of POSTCSS_CONFIG_FILES) {
      const candidate = path.join(dir, name);
      if (!fs.existsSync(candidate)) continue;
      // Like the loader, skip blank config files.
      if (fs.readFileSync(candidate, "utf-8").trim() !== "") return candidate;
    }
    const parent = path.dirname(dir);
    if (dir === stopDir || parent === dir) return null;
    dir = parent;
  }
}

/**
 * A PostCSS config in the shape Vite takes inline as `css.postcss`: the
 * plugins, plus any process options (`parser`, `syntax`, `map`, ...).
 */
export type PostcssConfigOverride = { plugins: unknown[]; [option: string]: unknown };

/**
 * Module-level cache for resolvePostcssStringPlugins — avoids re-scanning per Vite environment.
 * Stores the Promise itself so concurrent calls (RSC/SSR/Client config() hooks firing in
 * parallel) all await the same in-flight scan rather than each starting their own.
 */
export const postcssCache = new Map<string, Promise<PostcssConfigOverride | undefined>>();

/** The context Vite's postcss-load-config passes to a config. */
type PostcssConfigContext = { cwd: string; env: string | undefined };

/**
 * Resolve a project's PostCSS config for Vite when Vite can't load it itself.
 *
 * Two cases need this:
 *
 * - String plugin names in the array form. Next.js (via postcss-load-config)
 *   resolves string plugin names in the object form
 *   `{ plugins: { "pkg-name": opts } }` but NOT in the array form
 *   `{ plugins: ["pkg-name"] }`. Since many Next.js projects use the array
 *   form (particularly with Tailwind CSS v4), we resolve the string names to
 *   actual plugin functions so Vite can use them.
 * - CommonJS that `"type": "module"` (as `vinext init` sets it) makes Node
 *   load as ESM: a CommonJS `postcss.config.js`, or a `postcss.config.cjs`
 *   that `require()`s a local CommonJS `.js` file. Vite's postcss-load-config
 *   loads the file with Node's native loader and fails, so vinext loads it
 *   with its CommonJS fallback and hands Vite the whole loaded config.
 *
 * `postcssSearchPath` is the user's `css.postcss` when it is a string: Vite
 * searches for the config from there instead of from the project root. Like
 * Vite, an empty string searches from the working directory.
 *
 * Returns the PostCSS config object to inject into Vite's `css.postcss`, or
 * `undefined` if Vite can load the config file itself. Rejects when only the
 * CommonJS fallback loads the config and it, or a plugin, parser or syntax in
 * it, then fails, since Vite would report the wrong error.
 */
export function resolvePostcssStringPlugins(
  projectRoot: string,
  postcssSearchPath?: string,
): Promise<PostcssConfigOverride | undefined> {
  // postcss-load-config resolves a search path against the working
  // directory, and an empty one to the working directory itself.
  const searchPath =
    postcssSearchPath === undefined ? projectRoot : path.resolve(postcssSearchPath);
  // Vite calls postcss-load-config with an empty context, which it fills in
  // with these. A config only the fallback loads is processed with them, so
  // they are part of the cache key.
  const ctx: PostcssConfigContext = { cwd: process.cwd(), env: process.env.NODE_ENV };
  const cacheKey = JSON.stringify([projectRoot, searchPath, ctx.cwd, ctx.env ?? null]);
  if (postcssCache.has(cacheKey)) return postcssCache.get(cacheKey)!;

  const promise = resolvePostcssStringPluginsUncached(projectRoot, searchPath, ctx);
  postcssCache.set(cacheKey, promise);
  // Don't keep a failure: the next Vite config resolves it again. Node's
  // module cache still holds the modules it loaded, as it does when Vite
  // loads a `.cjs` config itself, so edits to those need a new process.
  promise.catch(() => {
    if (postcssCache.get(cacheKey) === promise) postcssCache.delete(cacheKey);
  });
  return promise;
}

async function resolvePostcssStringPluginsUncached(
  projectRoot: string,
  searchPath: string,
  ctx: PostcssConfigContext,
): Promise<PostcssConfigOverride | undefined> {
  // Find the PostCSS config file Vite's postcss-load-config would load
  const configPath = findPostcssConfigFile(
    searchPath,
    toSlash(searchForWorkspaceRoot(projectRoot)),
  );
  if (!configPath) {
    return undefined;
  }

  if (configPath.endsWith(".json") || configPath.endsWith(".yaml") || configPath.endsWith(".yml")) {
    // JSON/YAML configs use object form — postcss-load-config handles these fine
    return undefined;
  }
  // For .postcssrc without extension, check if it's JSON
  if (
    configPath.endsWith(".postcssrc") &&
    fs.readFileSync(configPath, "utf-8").trim().startsWith("{")
  ) {
    // JSON format — postcss-load-config handles object form
    return undefined;
  }

  // Load the config file
  // oxlint-disable-next-line typescript/no-explicit-any
  let config: any;
  if (configPath.endsWith(".cjs")) {
    // A `.cjs` config is CommonJS itself, but a local `.js` file it
    // `require()`s is loaded as ESM under `"type": "module"`. vinext's
    // CommonJS loader requires like Node does and compiles only such a file
    // as CommonJS, so the config runs once: Vite's own import of a `.cjs`
    // file reuses the module from Node's require cache.
    let usedFallback = false;
    let loadError: unknown;
    let loadFailed = false;
    try {
      config = loadCommonJsModule(configPath, () => {
        usedFallback = true;
      });
    } catch (error) {
      loadError = error;
      loadFailed = true;
    }
    if (!loadFailed && isObjectLike(config)) {
      if (usedFallback) fallbackConfigExports.add(config);
      else usedFallback = fallbackConfigExports.has(config);
    }
    if (usedFallback) {
      return processFallbackConfig(
        () => {
          if (loadFailed) throw loadError;
          return config;
        },
        configPath,
        projectRoot,
        ctx,
      );
    }
    // The config's own error: let Vite/postcss-load-config load the config
    // and report it, as it did before.
    if (loadFailed) return undefined;
  } else {
    try {
      const mod = await import(pathToFileURL(configPath).href);
      config = mod.default ?? mod;
    } catch (error) {
      // A CommonJS `.js` config that `"type": "module"` makes Node load as
      // ESM. Any other error is the config's own: Vite reports it.
      if (!shouldRetryAsCommonJs(error, configPath)) return undefined;
      return processFallbackConfig(
        () => loadCommonJsModule(configPath),
        configPath,
        projectRoot,
        ctx,
      );
    }
  }

  // Only process array-form plugins that contain string entries
  // (either bare strings or tuple form ["plugin-name", { options }])
  if (!config || !Array.isArray(config.plugins) || !hasStringPlugins(config.plugins)) {
    return undefined;
  }

  // Resolve string plugin names to actual plugin functions
  try {
    return { plugins: await resolveArrayPlugins(config.plugins, projectRoot) };
  } catch {
    // A plugin name failed to resolve or load (e.g. it isn't installed at
    // `projectRoot`, or resolves differently than postcss-load-config would).
    // Don't crash the whole build (every Vite environment runs this config
    // hook, so a throw here aborts the RSC/SSR/client builds with an opaque
    // error). Fall back to `undefined` so Vite's own postcss-load-config
    // loads and resolves the config relative to the config file instead.
    //
    // Note: a single unresolvable entry makes us defer the *entire* config to
    // Vite (not a per-plugin skip) — the resolved list is only useful if it's
    // complete, and Vite re-loads the whole config anyway. If the failure was a
    // genuine plugin-factory error rather than a resolution miss, Vite's loader
    // re-surfaces it with a clearer message than this opaque build abort.
    return undefined;
  }
}

/**
 * Hand Vite the whole config only vinext's CommonJS fallback can load: Vite's
 * postcss-load-config would load the file natively and fail.
 */
async function processFallbackConfig(
  load: () => unknown,
  configPath: string,
  projectRoot: string,
  ctx: PostcssConfigContext,
): Promise<PostcssConfigOverride> {
  try {
    return await processPostcssConfig(load(), configPath, projectRoot, ctx);
  } catch (error) {
    // The config itself, or a plugin, parser or syntax in it, failed to
    // evaluate, resolve or load. Vite can't load this config itself, so it
    // would only report the CommonJS loading error: surface this one instead.
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to load PostCSS config (${configPath}): ${message}`, {
      cause: error,
    });
  }
}

function hasStringPlugins(plugins: unknown[]): boolean {
  return plugins.some(
    (p: unknown) => typeof p === "string" || (Array.isArray(p) && typeof p[0] === "string"),
  );
}

/** Resolve string entries of an array-form `plugins` list to plugin instances. */
async function resolveArrayPlugins(plugins: unknown[], projectRoot: string): Promise<unknown[]> {
  const req = createRequire(path.join(projectRoot, "package.json"));
  return Promise.all(
    plugins.filter(Boolean).map(async (plugin: unknown) => {
      if (typeof plugin === "string") {
        const resolved = req.resolve(plugin);
        const fn = await loadPluginExport(resolved);
        // If the export is a function, call it to get the plugin instance
        return typeof fn === "function" ? fn() : fn;
      }
      // Array tuple form: ["plugin-name", { options }]
      if (Array.isArray(plugin) && typeof plugin[0] === "string") {
        const [name, options] = plugin;
        const resolved = req.resolve(name);
        const fn = await loadPluginExport(resolved);
        return typeof fn === "function" ? fn(options) : fn;
      }
      // Already a function or plugin object — pass through
      return plugin;
    }),
  );
}

/**
 * Turn a loaded config module into Vite's inline `css.postcss` shape, as
 * postcss-load-config 6 (`processResult`, `options`, `plugins`) does when Vite
 * loads the file itself: a function config is called with the context Vite
 * passes, an object config gets that context merged in, string `parser`,
 * `syntax` and `stringifier` options and object-form plugin names load
 * relative to the config file. Array-form string plugins resolve as
 * `resolveArrayPlugins` does for configs Vite loads.
 */
async function processPostcssConfig(
  loaded: unknown,
  configPath: string,
  projectRoot: string,
  ctx: PostcssConfigContext,
): Promise<PostcssConfigOverride> {
  // oxlint-disable-next-line typescript/no-explicit-any
  const mod = loaded as any;
  // oxlint-disable-next-line typescript/no-explicit-any
  let config: any = (mod && mod.__esModule ? mod.default : mod) || {};
  config = typeof config === "function" ? config(ctx) : { ...config, ...ctx };
  if (!config.plugins) config.plugins = [];

  const requireFromConfig = createRequire(configPath);
  // oxlint-disable-next-line typescript/no-explicit-any
  const req = (name: string): Promise<any> => loadPluginExport(requireFromConfig.resolve(name));

  const { plugins, ...options } = config;
  for (const key of ["parser", "syntax", "stringifier"]) {
    if (options[key] && typeof options[key] === "string") options[key] = await req(options[key]);
  }

  let resolvedPlugins: unknown[];
  if (Array.isArray(plugins)) {
    resolvedPlugins = await resolveArrayPlugins(plugins, projectRoot);
  } else {
    resolvedPlugins = await Promise.all(
      Object.entries(plugins)
        .filter(([, pluginOptions]) => pluginOptions !== false)
        .map(async ([name, pluginOptions]) => {
          const plugin = await req(name);
          return pluginOptions === null ||
            pluginOptions === undefined ||
            Object.keys(pluginOptions).length === 0
            ? plugin
            : plugin(pluginOptions);
        }),
    );
  }
  return { ...options, plugins: resolvedPlugins };
}

/**
 * Config file names Turbopack looks for in each directory, in order.
 * Ported from Next.js: turbopack/crates/turbopack-node/src/transforms/postcss.rs
 * (`postcss_configs`). A superset of `POSTCSS_CONFIG_FILES`.
 */
const TURBOPACK_POSTCSS_CONFIG_FILES = [
  ".postcssrc",
  ".postcssrc.json",
  ".postcssrc.yaml",
  ".postcssrc.yml",
  ".postcssrc.js",
  ".postcssrc.mjs",
  ".postcssrc.cjs",
  ".postcssrc.ts",
  ".postcssrc.mts",
  ".postcssrc.cts",
  ".config/postcssrc",
  ".config/postcssrc.json",
  ".config/postcssrc.yaml",
  ".config/postcssrc.yml",
  ".config/postcssrc.js",
  ".config/postcssrc.mjs",
  ".config/postcssrc.cjs",
  ".config/postcssrc.ts",
  ".config/postcssrc.mts",
  ".config/postcssrc.cts",
  "postcss.config.js",
  "postcss.config.mjs",
  "postcss.config.cjs",
  "postcss.config.ts",
  "postcss.config.mts",
  "postcss.config.cts",
  "postcss.config.json",
];

/**
 * Whether Vite's postcss-load-config would find a config file of this name.
 * Its search list has neither `.config/postcssrc*` nor `postcss.config.json`.
 */
function isFoundByVite(configPath: string): boolean {
  const name = path.basename(configPath);
  if (name === "postcss.config.json") return false;
  return !(name.startsWith("postcssrc") && path.basename(path.dirname(configPath)) === ".config");
}

function realpath(filePath: string): string {
  return toSlash(fs.realpathSync(filePath));
}

function isFile(filePath: string): boolean {
  return fs.statSync(filePath, { throwIfNoEntry: false })?.isFile() === true;
}

function readPackageJsonPostcssKey(packageJsonPath: string): unknown {
  if (!isFile(packageJsonPath)) return undefined;
  try {
    const json: unknown = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8"));
    return isUnknownRecord(json) ? json.postcss : undefined;
  } catch {
    // An unreadable package.json holds no PostCSS config, as for Turbopack.
    return undefined;
  }
}

/**
 * Find the PostCSS config that applies from `dir`: a `package.json` with a
 * `postcss` key in `dir`, then the config file names in `dir` and each parent
 * directory, up to `stopDir` (or the filesystem root when `dir` is outside it).
 *
 * Port of Turbopack's `find_context_file_or_package_key`. With
 * `packageJsonInParents`, parents' `package.json` files are checked too, as
 * postcss-load-config (Vite's loader) does.
 */
function findPostcssConfig(
  dir: string,
  stopDir: string,
  options: { packageJsonInParents?: boolean } = {},
): string | null {
  let current = dir;
  let first = true;
  for (;;) {
    if (first || options.packageJsonInParents) {
      const packageJsonPath = path.join(current, "package.json");
      if (readPackageJsonPostcssKey(packageJsonPath) !== undefined) return packageJsonPath;
    }
    for (const name of TURBOPACK_POSTCSS_CONFIG_FILES) {
      const candidate = path.join(current, name);
      if (isFile(candidate)) return candidate;
    }
    const parent = path.dirname(current);
    if (current === stopDir || parent === current) return null;
    current = parent;
    first = false;
  }
}

const UNSUPPORTED_CONFIG = Symbol("unsupported PostCSS config");

function isDataPostcssConfig(configPath: string): boolean {
  const name = path.basename(configPath);
  return (
    name === "package.json" ||
    name === ".postcssrc" ||
    name === "postcssrc" ||
    /\.(json|ya?ml)$/.test(name)
  );
}

/**
 * Read a data-file PostCSS config. YAML configs, and `.postcssrc` files that
 * aren't JSON, are `UNSUPPORTED_CONFIG`: vinext has no YAML or JSON5 parser.
 */
function readDataPostcssConfig(configPath: string): unknown {
  if (path.basename(configPath) === "package.json") return readPackageJsonPostcssKey(configPath);
  if (/\.ya?ml$/.test(configPath)) return UNSUPPORTED_CONFIG;
  try {
    return JSON.parse(fs.readFileSync(configPath, "utf-8"));
  } catch {
    // YAML or JSON5 content, which vinext can't read.
    return UNSUPPORTED_CONFIG;
  }
}

function isLoadablePostcssConfig(configPath: string): boolean {
  return (
    !isDataPostcssConfig(configPath) || readDataPostcssConfig(configPath) !== UNSUPPORTED_CONFIG
  );
}

/** What Turbopack passes a function PostCSS config. */
const POSTCSS_CONFIG_CONTEXT = { env: "development" };

/**
 * Import a JavaScript or TypeScript PostCSS config and return its value, with
 * a function config already called with `{ env: "development" }`.
 *
 * Turbopack imports a `.js` config natively and runs every other config
 * (`.mjs`, `.cjs`, TypeScript) through its module pipeline
 * (turbopack-node/src/transforms/postcss.rs, `config_loader_source`). Node
 * can't run every such config or what it imports: strip-only type stripping
 * rejects syntax such as enums, older Node 22 releases don't strip types by
 * default, and TypeScript imports need explicit extensions. So `.mjs` and
 * TypeScript configs are loaded through Vite's module runner, as vinext loads
 * `next.config.ts`; `.ts` and `.cts` configs get its CommonJS interop for
 * `module.exports`, `exports` and `require`, and `.mjs` and `.mts` configs
 * stay ES modules. The runner stays open, because the config's plugins may import
 * modules through it while PostCSS runs them; `onRunnerKeptOpen` gets the
 * function that closes it. A `.cjs` config only `require()`s, so it loads
 * through vinext's CommonJS loader, which also loads a local CommonJS `.js`
 * file that `"type": "module"` makes Node classify as ESM, as the root config
 * does when Vite loads it. `.js` configs load natively, with the same
 * fallback.
 */
async function importPostcssConfigValue(
  configPath: string,
  generation: number,
  onRunnerKeptOpen: (close: () => Promise<void>) => void,
): Promise<unknown> {
  if (configPath.endsWith(".cjs")) {
    let config = loadCommonJsModule(configPath);
    // Turbopack's default import of a CommonJS module marked `__esModule` is
    // its `default`, as for a runner-loaded `.cts` config.
    if (
      (typeof config === "object" || typeof config === "function") &&
      config !== null &&
      (config as { __esModule?: unknown }).__esModule &&
      "default" in config
    ) {
      config = config.default;
    }
    return typeof config === "function" ? config({ ...POSTCSS_CONFIG_CONTEXT }) : config;
  }
  if (!configPath.endsWith(".js")) {
    return importPostcssConfigThroughRunner(configPath, {
      callArgs: JSON.stringify(POSTCSS_CONFIG_CONTEXT),
      // `.mjs` and `.mts` are ES modules, as in Turbopack: no CommonJS
      // globals.
      injectCjsGlobals: !/\.m[jt]s$/.test(configPath),
      onRunnerKeptOpen,
    });
  }
  // Node caches a native import by its URL, and a CommonJS file also in its
  // require cache, which the caller clears: a new generation's URL reloads it.
  let config: unknown;
  try {
    const mod = await import(`${pathToFileURL(configPath).href}?t=${generation}`);
    // As Turbopack's loader for a `.js` config (`config_loader_source`:
    // `export default mod.default ?? mod`), a nullish default falls back to
    // the module namespace.
    config = mod.default ?? mod;
  } catch (error) {
    if (!shouldRetryAsCommonJs(error, configPath)) throw error;
    config = loadCommonJsModule(configPath);
  }
  return typeof config === "function" ? config({ ...POSTCSS_CONFIG_CONTEXT }) : config;
}

/**
 * Bumped for each set of per-file configs and when one is closed, so `.js`
 * configs load anew.
 */
let configGeneration = 0;

/**
 * Load a PostCSS config file's plugins the way Turbopack does, or `null` when
 * vinext can't read the file's format.
 *
 * Ported from Next.js: turbopack/crates/turbopack-node/js/src/transforms/postcss.ts
 * (`init`): a function config is called with `{ env: "development" }`, array
 * entries are plugins, names or `[name, options]` tuples, object entries are
 * `name: options` pairs (falsy options skip the plugin), and each named
 * plugin's factory is called with its options. Names resolve from the config
 * file's directory. A null config, or null `plugins`, throws, as there.
 * Array entries are kept as they are, so PostCSS rejects a
 * falsy one (`false is not a PostCSS plugin`), as it does under Turbopack.
 */
async function loadPostcssConfigPlugins(
  configPath: string,
  generation: number,
  onRunnerKeptOpen: (close: () => Promise<void>) => void,
): Promise<unknown[] | null> {
  const config: unknown = isDataPostcssConfig(configPath)
    ? readDataPostcssConfig(configPath)
    : await importPostcssConfigValue(configPath, generation, onRunnerKeptOpen);
  if (config === UNSUPPORTED_CONFIG) return null;
  if (config === undefined) {
    throw new Error(
      `PostCSS config is undefined (make sure to export an function or object from config file): ${configPath}`,
    );
  }
  // Turbopack's loader reads `config.plugins`, and `Object.entries` of an
  // object-typed one, so both throw on null.
  if (config === null) throw new Error(`PostCSS config is null: ${configPath}`);

  const plugins = isUnknownRecord(config) ? config.plugins : undefined;
  if (plugins === null) throw new Error(`PostCSS config plugins are null: ${configPath}`);
  let entries: unknown[];
  if (Array.isArray(plugins)) {
    entries = plugins.map((plugin) => (typeof plugin === "string" ? [plugin, {}] : plugin));
  } else if (isUnknownRecord(plugins)) {
    entries = Object.entries(plugins).filter(([, options]) => options);
  } else {
    entries = [];
  }

  const req = createRequire(configPath);
  // As in Turbopack's loader, each entry's module loads and its factory runs
  // before the next entry's module loads. Factories are called synchronously,
  // so what one returns reaches PostCSS as it is: a Promise is `not a PostCSS
  // plugin`.
  const loaded: unknown[] = [];
  for (const entry of entries) {
    if (!Array.isArray(entry)) {
      loaded.push(entry);
      continue;
    }
    const [arg, options] = entry;
    let factory: unknown = arg;
    if (typeof arg === "string") {
      const pluginModule = requirePluginModule(req.resolve(arg));
      factory = (pluginModule instanceof Promise ? await pluginModule : pluginModule).exports;
    }
    // As in Turbopack's loader, a truthy `default` wins, even on a function.
    const factoryDefault =
      typeof factory === "function" || isUnknownRecord(factory)
        ? (factory as { default?: unknown }).default
        : undefined;
    if (factoryDefault) factory = factoryDefault;
    if (typeof factory !== "function") {
      throw new Error(`PostCSS plugin ${String(arg)} in ${configPath} is not a function`);
    }
    loaded.push(factory(options));
  }
  return loaded;
}

/**
 * Load a plugin a per-directory config names, as the `require()` Turbopack's
 * loader resolves it with returns it: a CommonJS module's exports, or an ES
 * module's namespace, whose `default` the loader then picks once. The value
 * comes wrapped, so an async return doesn't resolve a thenable export. Only an
 * ES module `require()` can't load comes back as a Promise; a CommonJS one
 * loads synchronously, so its factory runs in the same turn, as in Turbopack.
 */
function requirePluginModule(
  resolvedPath: string,
): { exports: unknown } | Promise<{ exports: unknown }> {
  try {
    return { exports: createRequire(resolvedPath)(resolvedPath) };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    // An ES module `require()` can't load synchronously.
    if (code !== "ERR_REQUIRE_ESM" && code !== "ERR_REQUIRE_ASYNC_MODULE") {
      if (!shouldRetryAsCommonJs(error, resolvedPath)) throw error;
      return { exports: loadCommonJsModule(resolvedPath) };
    }
  }
  return importPluginModule(resolvedPath);
}

async function importPluginModule(resolvedPath: string): Promise<{ exports: unknown }> {
  try {
    return { exports: await import(pathToFileURL(resolvedPath).href) };
  } catch (error) {
    if (!shouldRetryAsCommonJs(error, resolvedPath)) throw error;
    return { exports: loadCommonJsModule(resolvedPath) };
  }
}

/** The parts of PostCSS's plugin API the per-file config plugin uses. */
type PostcssHelpers = {
  result: { opts: { from?: string; to?: string; map?: unknown }; messages: unknown[] };
  postcss: (plugins: unknown[]) => {
    process(root: unknown, options: Record<string, unknown>): PromiseLike<{ messages: unknown[] }>;
  };
};

/** The parts of a PostCSS root or at-rule the per-file config plugin reads. */
type PostcssContainer = {
  source?: { input?: { file?: string } };
  nodes?: Array<PostcssContainer & { type: string }>;
};

/** A stylesheet's absolute file path, without its query, or `null` when it isn't a file. */
function stylesheetFile(from: string | undefined): string | null {
  const file = from?.replace(/[?#].*$/, "");
  return file && path.isAbsolute(file) ? toSlash(file) : null;
}

/**
 * Add the files a stylesheet's top-level nodes came from to `files`. Vite's
 * postcss-import puts an imported file's nodes where its `@import` was, at the
 * top level or inside the at-rules its import conditions make.
 */
function collectSourceFiles(container: PostcssContainer, files: Set<string>): void {
  for (const node of container.nodes ?? []) {
    const file = stylesheetFile(node.source?.input?.file);
    if (file) files.add(file);
    if (node.type === "atrule") collectSourceFiles(node, files);
  }
}

/** A config picked for a stylesheet, with its loaded plugins. */
type PostcssConfigSelection = { configPath: string; plugins: unknown[] };

/** What `resolvePerFilePostcssConfig` returns, when it applies. */
export type PerFilePostcssConfig = {
  config: { plugins: unknown[] };
  close: () => Promise<void>;
  deactivate: () => void;
  isUnchanged: (value: unknown) => boolean;
};

/**
 * Where the per-stylesheet plugin holds its `PerFilePostcssConfig`. A global
 * symbol, so another copy of this module finds it too.
 */
const PER_FILE_POSTCSS_CONFIG = Symbol.for("vinext.perFilePostcssConfig");

/**
 * The `PerFilePostcssConfig` whose plugin is in a resolved `css.postcss`, if
 * any. Vite may run a config hook on one plugin instance and `configResolved`
 * on another (a shared-plugins build), so the resolved config is what tells
 * which per-stylesheet config it holds.
 */
export function findPerFilePostcssConfig(postcss: unknown): PerFilePostcssConfig | undefined {
  const plugins = isUnknownRecord(postcss) ? postcss.plugins : undefined;
  if (!Array.isArray(plugins)) return undefined;
  for (const plugin of plugins) {
    if (!isUnknownRecord(plugin)) continue;
    const perFile = (plugin as { [PER_FILE_POSTCSS_CONFIG]?: PerFilePostcssConfig })[
      PER_FILE_POSTCSS_CONFIG
    ];
    if (perFile) return perFile;
  }
  return undefined;
}

/**
 * Pick each stylesheet's PostCSS config the way Turbopack does. Returns one
 * `css.postcss` config for Vite, or `undefined` to leave PostCSS config
 * loading to Vite.
 *
 * Turbopack searches per stylesheet (turbopack-node/src/transforms/postcss.rs,
 * `PostCssConfigLocation`, chosen in next-core's client and server contexts):
 * - by default (`ProjectPathOrLocalPath`), the project root's config, then
 *   the stylesheet directory's when the root has none;
 * - with `experimental.turbopackLocalPostcssConfig` (`LocalPathOrProjectPath`),
 *   the stylesheet directory's config first, then the project root's;
 * - for foreign code (`ProjectPath`), the project root's only. Foreign code is
 *   next-core's `foreign_code_context_condition`: stylesheets in `node_modules`,
 *   except packages in `transpilePackages` (with Next.js's default transpiled
 *   packages), which count as app code.
 *
 * When the project has a root config Vite finds and the flag is off, every
 * stylesheet uses that config, so Vite keeps loading it. Otherwise the returned
 * `config`'s plugin runs the selected config's plugins on each stylesheet.
 * `close` closes the module runners TypeScript configs were loaded through,
 * once no more CSS is compiled with `config`; configs load again after it.
 * `deactivate` makes the plugin leave every stylesheet alone. `isUnchanged`
 * tells whether a value is still `config` as it was returned, with no option
 * or plugin added, removed or replaced in place.
 */
export function resolvePerFilePostcssConfig(
  projectRoot: string,
  localFirst: boolean,
  transpiledPackages: readonly string[],
): PerFilePostcssConfig | undefined {
  const stopDir = toSlash(searchForWorkspaceRoot(projectRoot));
  // Search as widely as Vite does, so a config Vite would load is never dropped.
  const projectConfig = findPostcssConfig(projectRoot, stopDir, { packageJsonInParents: true });
  // Turbopack's project config, which reads the `postcss` key of the project
  // root's package.json only.
  const turbopackProjectConfig = findPostcssConfig(projectRoot, stopDir);
  if (
    projectConfig &&
    isFoundByVite(projectConfig) &&
    (!localFirst || !isLoadablePostcssConfig(projectConfig))
  ) {
    return undefined;
  }

  let active = true;
  const loaded = new Map<string, Promise<unknown[] | null>>();
  const runnerClosers: Array<() => Promise<void>> = [];
  // Each server or build reads configs from their files as they are when it
  // first loads them, even when an earlier one in the same process failed
  // before it could close.
  let generation = ++configGeneration;
  const close = async () => {
    // Configs load again after this, from their files as they are then.
    generation = ++configGeneration;
    loaded.clear();
    await Promise.all(runnerClosers.splice(0).map((closeRunner) => closeRunner()));
  };
  const load = (configPath: string) => {
    let plugins = loaded.get(configPath);
    if (!plugins) {
      evictCommonJsModule(configPath);
      plugins = loadPostcssConfigPlugins(configPath, generation, (closeRunner) => {
        runnerClosers.push(closeRunner);
      }).then((result) => {
        if (!result) {
          console.warn(
            `[vinext] PostCSS config ${configPath} is ignored: vinext reads per-directory ` +
              "PostCSS configs written as JavaScript, TypeScript or JSON, not YAML or JSON5.",
          );
        }
        return result;
      });
      loaded.set(configPath, plugins);
    }
    return plugins;
  };

  function* candidates(file: string | null): Generator<string | null> {
    // A stylesheet that isn't a file (a virtual module) gets the project's
    // config, as in Turbopack, where it has no directory of its own.
    if (!file || isForeignNodeModule(file, transpiledPackages)) {
      yield turbopackProjectConfig;
      return;
    }
    if (localFirst) yield findPostcssConfig(path.dirname(file), stopDir);
    yield turbopackProjectConfig;
    if (!localFirst) yield findPostcssConfig(path.dirname(file), stopDir);
  }

  async function select(file: string | null): Promise<PostcssConfigSelection | null> {
    for (const candidate of candidates(file)) {
      const selection = candidate ? await selectConfig(candidate) : null;
      // A config vinext can't read leaves the stylesheet to the next one.
      if (selection) return selection;
    }
    return null;
  }

  async function selectConfig(candidate: string): Promise<PostcssConfigSelection | null> {
    // Turbopack returns a found config through its real path
    // (`realpath_with_links`), so a symlinked config loads, and resolves
    // its plugins, from its target's directory.
    const configPath = realpath(candidate);
    const plugins = await load(configPath);
    return plugins ? { configPath, plugins } : null;
  }

  // The config Vite applied to every stylesheet before per-file selection,
  // found with Vite's own search list and order, which differ from Turbopack's.
  const viteConfig = findVitePostcssConfig(projectRoot, stopDir);
  const warnedMixedImports = new Set<string>();

  const plugin = {
    postcssPlugin: "vinext:postcss-config",
    async Once(root: PostcssContainer, { result, postcss }: PostcssHelpers) {
      if (!active) return;
      const { from, to, map } = result.opts;
      const file = stylesheetFile(from);
      let selection = await select(file);
      // Vite's postcss-import has already inlined the stylesheet's `@import`s,
      // so one config runs over them all. When an imported file selects a
      // different config, no single config matches Turbopack, which
      // transforms each file with its own: keep the config Vite applied
      // before, and warn.
      const importedFiles = new Set<string>();
      collectSourceFiles(root, importedFiles);
      // The stylesheet's own nodes, by the path PostCSS gave its source.
      const ownFile = stylesheetFile(root.source?.input?.file);
      if (ownFile) importedFiles.delete(ownFile);
      if (file) importedFiles.delete(file);
      for (const importedFile of importedFiles) {
        if ((await select(importedFile))?.configPath === selection?.configPath) continue;
        selection = viteConfig ? await selectConfig(viteConfig) : null;
        if (file && !warnedMixedImports.has(file)) {
          warnedMixedImports.add(file);
          console.warn(
            `[vinext] ${file} @imports ${importedFile}, which uses a different PostCSS config. ` +
              (viteConfig
                ? `Both go through the project's PostCSS config (${viteConfig}).`
                : "Neither goes through a PostCSS config.") +
              " Next.js applies each file's own config to it.",
          );
        }
        break;
      }
      if (!selection || selection.plugins.length === 0) return;
      // The selected plugins see the source map option Vite's own pass
      // has, as Turbopack passes its `sourceMap` flag.
      const { messages } = await postcss(selection.plugins).process(root, { from, to, map });
      result.messages.push(...messages);
    },
  };
  const plugins = [plugin];
  const config = { plugins };
  const perFile: PerFilePostcssConfig = {
    config,
    close,
    deactivate: () => {
      active = false;
    },
    isUnchanged: (value) =>
      value === config &&
      Object.keys(config).length === 1 &&
      config.plugins === plugins &&
      plugins.length === 1 &&
      plugins[0] === plugin,
  };
  Object.defineProperty(plugin, PER_FILE_POSTCSS_CONFIG, { value: perFile });
  return perFile;
}
