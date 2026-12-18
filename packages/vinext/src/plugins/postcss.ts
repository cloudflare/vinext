import path from "pathslash";
import fs from "node:fs";
import { createRequire } from "node:module";
import { importExportWithCommonJsFallback } from "../utils/commonjs-loader.js";
import JSON5 from "json5";

async function loadPluginExport(resolvedPath: string): Promise<unknown> {
  return importExportWithCommonJsFallback(resolvedPath);
}

/**
 * PostCSS config file names to search for, in priority order.
 * Matches the same search order as postcss-load-config / lilconfig, plus
 * `postcss.config.json`, which Next.js also reads but postcss-load-config
 * never searches for. Turbopack searches it last
 * (turbopack/crates/turbopack-node/src/transforms/postcss.rs).
 */
const POSTCSS_CONFIG_JSON = "postcss.config.json";

export const POSTCSS_CONFIG_FILES = [
  "postcss.config.js",
  "postcss.config.cjs",
  "postcss.config.mjs",
  "postcss.config.ts",
  "postcss.config.cts",
  "postcss.config.mts",
  ".postcssrc",
  ".postcssrc.js",
  ".postcssrc.cjs",
  ".postcssrc.mjs",
  ".postcssrc.ts",
  ".postcssrc.cts",
  ".postcssrc.mts",
  ".postcssrc.json",
  ".postcssrc.yaml",
  ".postcssrc.yml",
  POSTCSS_CONFIG_JSON,
];

/**
 * Module-level cache for resolvePostcssStringPlugins — avoids re-scanning per Vite environment.
 * Stores the Promise itself so concurrent calls (RSC/SSR/Client config() hooks firing in
 * parallel) all await the same in-flight scan rather than each starting their own.
 */
export const postcssCache = new Map<string, Promise<{ plugins: unknown[] } | undefined>>();

/**
 * Resolve PostCSS string plugin names in a project's PostCSS config.
 *
 * Next.js (via postcss-load-config) resolves string plugin names in the
 * object form `{ plugins: { "pkg-name": opts } }` but NOT in the array form
 * `{ plugins: ["pkg-name"] }`. Since many Next.js projects use the array
 * form (particularly with Tailwind CSS v4), we detect this case and resolve
 * the string names to actual plugin functions so Vite can use them.
 *
 * It also loads `postcss.config.json`, which Next.js reads (webpack's
 * findConfig() and Turbopack both search for it) but Vite's postcss-load-config
 * never finds, in either plugin form.
 *
 * Returns the resolved PostCSS config object to inject into Vite's
 * `css.postcss`, or `undefined` if no resolution is needed.
 */
export function resolvePostcssStringPlugins(
  projectRoot: string,
): Promise<{ plugins: unknown[] } | undefined> {
  if (postcssCache.has(projectRoot)) return postcssCache.get(projectRoot)!;

  const promise = resolvePostcssStringPluginsUncached(projectRoot);
  postcssCache.set(projectRoot, promise);
  return promise;
}

async function resolvePostcssStringPluginsUncached(
  projectRoot: string,
): Promise<{ plugins: unknown[] } | undefined> {
  // Find the PostCSS config file
  let configPath: string | null = null;
  for (const name of POSTCSS_CONFIG_FILES) {
    const candidate = path.join(projectRoot, name);
    if (fs.existsSync(candidate)) {
      configPath = candidate;
      break;
    }
  }

  if (!configPath || path.basename(configPath) === POSTCSS_CONFIG_JSON) {
    const jsonPath = findPostcssConfigJson(projectRoot);
    return jsonPath ? loadPostcssConfigJson(jsonPath, projectRoot) : undefined;
  }

  // Load the config file
  // oxlint-disable-next-line typescript/no-explicit-any
  let config: any;
  try {
    if (
      configPath.endsWith(".json") ||
      configPath.endsWith(".yaml") ||
      configPath.endsWith(".yml")
    ) {
      // JSON/YAML configs use object form — postcss-load-config handles these fine
      return undefined;
    }
    // For .postcssrc without extension, check if it's JSON
    if (configPath.endsWith(".postcssrc")) {
      const content = fs.readFileSync(configPath, "utf-8").trim();
      if (content.startsWith("{")) {
        // JSON format — postcss-load-config handles object form
        return undefined;
      }
    }
    config = await importExportWithCommonJsFallback(configPath);
  } catch {
    // If we can't load the config, let Vite/postcss-load-config handle it
    return undefined;
  }

  // Only process array-form plugins that contain string entries
  // (either bare strings or tuple form ["plugin-name", { options }])
  if (!config || !Array.isArray(config.plugins)) {
    return undefined;
  }
  const hasStringPlugins = config.plugins.some(
    (p: unknown) => typeof p === "string" || (Array.isArray(p) && typeof p[0] === "string"),
  );
  if (!hasStringPlugins) {
    return undefined;
  }

  try {
    return { plugins: await loadPostcssPlugins(projectRoot, config.plugins) };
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
 * Load a plugin module, unwrapping a transpiled CommonJS module's `default`
 * export (`{ __esModule: true, default: factory }`), as postcss-load-config
 * and Turbopack's PostCSS transform do.
 */
async function loadPluginFactory(resolvedPath: string): Promise<unknown> {
  const mod = await loadPluginExport(resolvedPath);
  if (
    (typeof mod === "object" || typeof mod === "function") &&
    mod &&
    "default" in mod &&
    mod.default
  ) {
    return mod.default;
  }
  return mod;
}

/**
 * The config names Turbopack searches in each directory ahead of
 * `postcss.config.json`, which it searches last
 * (`postcss_configs()` in turbopack-node/src/transforms/postcss.rs).
 */
const POSTCSS_CONFIG_FILES_BEFORE_JSON = [
  ...POSTCSS_CONFIG_FILES.filter((name) => name !== POSTCSS_CONFIG_JSON),
  ...["", ".json", ".yaml", ".yml", ".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"].map(
    (extension) => `.config/postcssrc${extension}`,
  ),
];

/**
 * The `postcss.config.json` Next.js selects for `projectRoot`, or null when it
 * selects another config (which Vite's postcss-load-config loads) or none.
 *
 * As Turbopack's `find_context_file_or_package_key`: a `postcss` field in the
 * project's own package.json comes first, then each directory from the
 * project up is searched for the config names in order, and the nearest
 * directory with any of them wins.
 */
function findPostcssConfigJson(projectRoot: string): string | null {
  if (packageJsonHasPostcssField(projectRoot)) return null;
  for (let dir = projectRoot; ; dir = path.dirname(dir)) {
    if (POSTCSS_CONFIG_FILES_BEFORE_JSON.some((name) => fs.existsSync(path.join(dir, name)))) {
      return null;
    }
    const jsonPath = path.join(dir, POSTCSS_CONFIG_JSON);
    if (fs.existsSync(jsonPath)) return jsonPath;
    if (path.dirname(dir) === dir) return null;
  }
}

/**
 * Whether the directory's own package.json has a non-null `postcss` key, which
 * wins over every config file (`find_context_file_or_package_key` in
 * turbopack-core/src/resolve/mod.rs). A `null` value counts as absent, as
 * webpack's findConfig() skips it (packages/next/src/lib/find-config.ts) and
 * Vite's lilconfig does too; Turbopack would select it and then fail.
 */
function packageJsonHasPostcssField(dir: string): boolean {
  try {
    const pkg: unknown = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8"));
    return (
      typeof pkg === "object" &&
      pkg !== null &&
      "postcss" in pkg &&
      pkg.postcss !== null &&
      pkg.postcss !== undefined
    );
  } catch {
    return false;
  }
}

/**
 * Load array-form PostCSS plugins: a string name, a `[name, options]` tuple,
 * or an already-loaded plugin, which passes through. Names resolve from the
 * project root, as Next.js resolves them (`require.resolve(name, { paths: [dir] })`).
 */
async function loadPostcssPlugins(projectRoot: string, plugins: unknown[]): Promise<unknown[]> {
  const req = createRequire(path.join(projectRoot, "package.json"));
  return Promise.all(
    plugins.filter(Boolean).map(async (plugin: unknown) => {
      if (typeof plugin === "string") {
        const fn = await loadPluginFactory(req.resolve(plugin));
        // If the export is a function, call it to get the plugin instance
        return typeof fn === "function" ? fn() : fn;
      }
      // Array tuple form: ["plugin-name", { options }]
      if (Array.isArray(plugin) && typeof plugin[0] === "string") {
        const [name, options] = plugin;
        const fn = await loadPluginFactory(req.resolve(name));
        return typeof fn === "function" ? fn(options) : fn;
      }
      // Already a function or plugin object — pass through
      return plugin;
    }),
  );
}

/**
 * Load `postcss.config.json`. Vite never reads this file, so unlike the other
 * config files there is no fallback: a config that can't be loaded throws,
 * as it does in Next.js, rather than being silently ignored.
 *
 * Next.js parses it as JSON5 with both bundlers: webpack's findConfig() with
 * `next/dist/compiled/json5` (packages/next/src/lib/find-config.ts), and
 * Turbopack with `read_json5` (turbopack-node/src/transforms/postcss.rs).
 * A shape is rejected only when both bundlers reject it.
 */
async function loadPostcssConfigJson(
  configPath: string,
  projectRoot: string,
): Promise<{ plugins: unknown[] }> {
  let config: unknown;
  try {
    config = JSON5.parse(fs.readFileSync(configPath, "utf-8"));
  } catch (error) {
    throw new Error(
      `[vinext] Failed to parse ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  // As Turbopack's transform (turbopack-node/js/src/transforms/postcss.ts):
  // an array's bare names become `[name, {}]`, and an object's entries with
  // truthy options become `[name, options]` tuples (`true` included). A missing
  // `plugins` means none; `plugins: null` fails in both bundlers.
  const plugins =
    typeof config === "object" && config !== null
      ? (config as { plugins?: unknown }).plugins
      : undefined;
  let entries: unknown[];
  if (Array.isArray(plugins)) {
    // A `false`, `0` or `""` entry fails in both bundlers: webpack reports an
    // unknown PostCSS plugin (build/webpack/config/blocks/css/plugins.ts), and
    // PostCSS rejects it under Turbopack. webpack skips a `null` entry, so it
    // is skipped here too. The shared loader below would drop them all.
    const falsyIndex = plugins.findIndex((plugin) => !plugin && plugin !== null);
    if (falsyIndex !== -1) {
      throw new Error(
        `[vinext] ${configPath}: ${String(plugins[falsyIndex])} is not a PostCSS plugin.`,
      );
    }
    entries = plugins.map((plugin) => (typeof plugin === "string" ? [plugin, {}] : plugin));
  } else if (plugins === null) {
    throw new Error(`[vinext] ${configPath}: \`plugins\` must be an object or an array.`);
  } else if (typeof plugins === "object") {
    entries = Object.entries(plugins).filter(([, options]) => options);
  } else {
    entries = [];
  }

  // Plugins resolve from the project root, as Next.js resolves them with both
  // bundlers: webpack with `require.resolve(name, { paths: [dir] })`
  // (build/webpack/config/blocks/css/plugins.ts), and Turbopack's transform,
  // which runs with the project path as its cwd (turbopack-node/src/transforms/postcss.rs).
  try {
    return { plugins: await loadPostcssPlugins(projectRoot, entries) };
  } catch (error) {
    throw new Error(
      `[vinext] Failed to load a PostCSS plugin from ${configPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
}
