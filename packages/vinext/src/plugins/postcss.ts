import path, { toSlash } from "pathslash";
import fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { searchForWorkspaceRoot } from "vite";
import {
  importExportWithCommonJsFallback,
  loadCommonJsModule,
  shouldRetryAsCommonJs,
} from "../utils/commonjs-loader.js";

/** Node's CommonJS module cache, which vinext's CommonJS loader shares. */
const requireCache = createRequire(import.meta.url).cache;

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
  let dir = searchPath;
  while (true) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8"));
      // Like the loader, a falsy `postcss` field doesn't count.
      if (pkg?.postcss) return null;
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
  // Don't keep a failure: a restarted server loads the fixed config again.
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
    const cacheBefore = new Set(Object.keys(requireCache));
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
        cacheBefore,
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
        new Set(Object.keys(requireCache)),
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
 *
 * `cacheBefore` lists Node's require cache entries from before the config was
 * loaded. On failure, the entries installed since (the config and the modules
 * it, or its plugins, loaded) are evicted, so a retry reads the fixed files
 * instead of the cached exports.
 */
async function processFallbackConfig(
  load: () => unknown,
  configPath: string,
  projectRoot: string,
  ctx: PostcssConfigContext,
  cacheBefore: Set<string>,
): Promise<PostcssConfigOverride> {
  try {
    return await processPostcssConfig(load(), configPath, projectRoot, ctx);
  } catch (error) {
    for (const key of Object.keys(requireCache)) {
      if (!cacheBefore.has(key)) delete requireCache[key];
    }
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
