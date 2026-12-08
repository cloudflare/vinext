import path from "pathslash";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
import { importExportWithCommonJsFallback } from "../utils/commonjs-loader.js";

async function loadPluginExport(resolvedPath: string): Promise<unknown> {
  return importExportWithCommonJsFallback(resolvedPath);
}

/**
 * PostCSS config file names to search for, in priority order.
 * Matches the same search order as postcss-load-config / lilconfig.
 */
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
];

/**
 * Config names postcss-load-config finds that POSTCSS_CONFIG_FILES leaves out,
 * because vinext never rewrites them. Any of them, like a `postcss` field in
 * package.json, means Vite loads a config and postcss.config.json is unused.
 */
const VITE_ONLY_POSTCSS_CONFIG_FILES = [
  ".config/postcssrc",
  ".config/postcssrc.json",
  ".config/postcssrc.yaml",
  ".config/postcssrc.yml",
  ".config/postcssrc.js",
  ".config/postcssrc.cjs",
  ".config/postcssrc.mjs",
  ".config/postcssrc.ts",
  ".config/postcssrc.cts",
  ".config/postcssrc.mts",
];

/**
 * Turbopack, Next.js 16's default bundler, also reads `postcss.config.json`,
 * last in its search order (turbopack-node/src/transforms/postcss.rs).
 * postcss-load-config does not look for it.
 */
export const TURBOPACK_JSON_POSTCSS_CONFIG_FILE = "postcss.config.json";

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
  if (!configPath) {
    return loadTurbopackJsonPostcssConfig(projectRoot);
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

  // Resolve string plugin names to actual plugin functions
  const req = createRequire(path.join(projectRoot, "package.json"));
  try {
    const resolved = await Promise.all(
      config.plugins.filter(Boolean).map(async (plugin: unknown) => {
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
    return { plugins: resolved };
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

function hasPackageJsonPostcssConfig(projectRoot: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf-8"));
    return pkg?.postcss != null && typeof pkg.postcss === "object";
  } catch {
    return false;
  }
}

/**
 * Parse a JSON5 document, as Turbopack's `JsonSource` does for
 * `postcss.config.json`. Plain JSON takes the fast path. JSON5 (comments,
 * unquoted keys, single quotes, trailing commas) is a subset of ES5
 * expression syntax, so the fallback evaluates the document as one
 * expression in an empty context. It is the project's own config file, which
 * a `postcss.config.js` would run anyway.
 */
function parseJson5(source: string, filename: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    return vm.runInNewContext(`(${source}\n)`, Object.create(null), { filename, timeout: 1000 });
  }
}

/**
 * Load `postcss.config.json` the way Turbopack's PostCSS transform does
 * (turbopack-node/js/src/transforms/postcss.ts), and hand the plugins to Vite
 * as `css.postcss`. Only when no config Vite would load sits at the root.
 *
 * - Object form: each entry whose options are truthy becomes
 *   `require(name)(options)`.
 * - Array form: a name is `[name, {}]`, a tuple is `[name, options]`.
 *
 * A config that fails to parse or names a plugin that fails to load throws
 * with the file named, as Next.js fails the CSS build, instead of leaving the
 * styles unprocessed without a word.
 */
async function loadTurbopackJsonPostcssConfig(
  projectRoot: string,
): Promise<{ plugins: unknown[] } | undefined> {
  const configPath = path.join(projectRoot, TURBOPACK_JSON_POSTCSS_CONFIG_FILE);
  if (!fs.existsSync(configPath)) return undefined;
  if (hasPackageJsonPostcssConfig(projectRoot)) return undefined;
  if (VITE_ONLY_POSTCSS_CONFIG_FILES.some((name) => fs.existsSync(path.join(projectRoot, name)))) {
    return undefined;
  }

  const source = fs.readFileSync(configPath, "utf-8");
  let config: unknown;
  try {
    config = parseJson5(source, configPath);
  } catch (error) {
    throw new Error(`[vinext] Failed to parse ${configPath}: ${(error as Error).message}`, {
      cause: error,
    });
  }
  const rawPlugins = (config as { plugins?: unknown } | null)?.plugins;
  let entries: Array<[unknown, unknown]>;
  if (Array.isArray(rawPlugins)) {
    entries = rawPlugins.map((plugin): [unknown, unknown] => {
      if (Array.isArray(plugin)) return [plugin[0], plugin[1]];
      if (typeof plugin === "string") return [plugin, {}];
      return [plugin, undefined];
    });
  } else if (rawPlugins && typeof rawPlugins === "object") {
    entries = Object.entries(rawPlugins).filter(([, options]) => options);
  } else {
    entries = [];
  }

  const req = createRequire(path.join(projectRoot, "package.json"));
  const plugins = await Promise.all(
    entries.map(async ([plugin, options]) => {
      if (typeof plugin !== "string") return plugin;
      let factory: unknown;
      try {
        factory = await loadPluginExport(req.resolve(plugin));
      } catch (error) {
        throw new Error(
          `[vinext] Failed to load PostCSS plugin "${plugin}" from ${configPath}: ${(error as Error).message}`,
          { cause: error },
        );
      }
      return typeof factory === "function" ? factory(options) : factory;
    }),
  );
  return { plugins };
}

/**
 * The config names Turbopack looks for in each directory, in its order
 * (turbopack-node/src/transforms/postcss.rs `postcss_configs`).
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
  TURBOPACK_JSON_POSTCSS_CONFIG_FILE,
];

/**
 * The PostCSS config nearest to `directory`: its own, else its parents' up
 * to the filesystem root, like Turbopack's `find_context_file_or_package_key`
 * (a `package.json` with a `postcss` key counts too).
 */
function findPostcssConfig(directory: string): string | null {
  for (let dir = directory; ;) {
    for (const name of TURBOPACK_POSTCSS_CONFIG_FILES) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
    const packageJson = path.join(dir, "package.json");
    if (fs.existsSync(packageJson) && hasPackageJsonPostcssConfig(dir)) return packageJson;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function readPostcssConfig(configPath: string): Promise<unknown> {
  const name = path.basename(configPath);
  if (name === "package.json") {
    return JSON.parse(fs.readFileSync(configPath, "utf-8")).postcss;
  }
  if (/\.ya?ml$/.test(name)) {
    throw new Error(
      `[vinext] ${configPath}: YAML PostCSS configs are not supported with experimental.turbopackLocalPostcssConfig`,
    );
  }
  if (name.endsWith(".json") || name === ".postcssrc" || name === "postcssrc") {
    return parseJson5(fs.readFileSync(configPath, "utf-8"), configPath);
  }
  return importExportWithCommonJsFallback(configPath);
}

/**
 * A config's plugins, as Turbopack's PostCSS transform builds its processor
 * (turbopack-node/js/src/transforms/postcss.ts `init`): a function config is
 * called with `{ env: "development" }`, array entries are plugins, names or
 * `[name, options]`, and object entries with truthy options are
 * `require(name)(options)`.
 */
async function loadPostcssConfigPlugins(configPath: string): Promise<unknown[]> {
  let config = await readPostcssConfig(configPath);
  if (typeof config === "function") config = await config({ env: "development" });
  if (config === undefined) {
    throw new Error(
      `[vinext] PostCSS config ${configPath} is undefined (make sure to export an function or object from config file)`,
    );
  }
  const rawPlugins = (config as { plugins?: unknown } | null)?.plugins;
  let entries: unknown[];
  if (Array.isArray(rawPlugins)) {
    entries = rawPlugins.map((plugin) => (typeof plugin === "string" ? [plugin, {}] : plugin));
  } else if (rawPlugins && typeof rawPlugins === "object") {
    entries = Object.entries(rawPlugins).filter(([, options]) => options);
  } else {
    entries = [];
  }
  const req = createRequire(configPath);
  return Promise.all(
    entries.map(async (entry) => {
      if (!Array.isArray(entry)) return entry;
      const [plugin, options] = entry as [unknown, unknown];
      let factory =
        typeof plugin === "string" ? await loadPluginExport(req.resolve(plugin)) : plugin;
      if (factory && typeof factory === "object" && "default" in factory) {
        factory = (factory as { default: unknown }).default;
      }
      if (typeof factory !== "function") {
        throw new Error(
          `[vinext] PostCSS plugin ${String(plugin)} in ${configPath} is not a function`,
        );
      }
      return factory(options);
    }),
  );
}

type PostcssHelpers = {
  result: {
    opts: { from?: string };
    messages: Array<Record<string, unknown>>;
  };
  postcss: (plugins: unknown[]) => {
    process(
      css: string,
      options: Record<string, unknown>,
    ): Promise<{
      root: { nodes: unknown[] };
      messages: Array<Record<string, unknown>>;
    }>;
  };
};

type PostcssRoot = {
  source?: { input?: { file?: string; map?: { text?: string } } };
  toString(): string;
  removeAll(): void;
  append(nodes: unknown[]): void;
};

/**
 * `experimental.turbopackLocalPostcssConfig` (Next.js 16.4.6
 * config-shared.ts; next-core next_client/context.rs and next_server/
 * context.rs pick `PostCssConfigLocation::LocalPathOrProjectPath`): each CSS
 * file is processed with the PostCSS config nearest to it, and only files
 * under node_modules keep the project root's.
 *
 * Vite loads one PostCSS config for every file, so vinext hands it this
 * single plugin as `css.postcss`, which runs the file's own config. It
 * comes first in Vite's chain, where the config's plugins would be.
 */
export function createLocalPostcssConfig(projectRoot: string): { plugins: unknown[] } {
  const pluginsByConfig = new Map<string, Promise<unknown[]>>();
  const plugin = {
    postcssPlugin: "vinext:local-postcss-config",
    async Once(root: PostcssRoot, helpers: PostcssHelpers) {
      const file = root.source?.input?.file ?? helpers.result.opts.from;
      if (!file) return;
      // Foreign code: the project root's config only (`PostCssConfigLocation::ProjectPath`).
      const configPath = NODE_MODULES_SEGMENT_RE.test(path.relative(projectRoot, file))
        ? findPostcssConfig(projectRoot)
        : findPostcssConfig(path.dirname(file));
      if (!configPath) return;
      let plugins = pluginsByConfig.get(configPath);
      if (!plugins) {
        plugins = loadPostcssConfigPlugins(configPath);
        pluginsByConfig.set(configPath, plugins);
      }
      const configPlugins = await plugins;
      helpers.result.messages.push({
        type: "dependency",
        plugin: "vinext:local-postcss-config",
        file: configPath,
        parent: file,
      });
      if (configPlugins.length === 0) return;
      // A separate run on the same source: the config's plugins see the whole
      // stylesheet, and its nodes replace the root's for the plugins after.
      const prev = root.source?.input?.map?.text;
      const processed = await helpers.postcss(configPlugins).process(root.toString(), {
        from: file,
        map: { prev, inline: false, annotation: false, sourcesContent: true },
      });
      root.removeAll();
      root.append(processed.root.nodes);
      helpers.result.messages.push(...processed.messages);
    },
  };
  return { plugins: [plugin] };
}

const NODE_MODULES_SEGMENT_RE = /(?:^|[\\/])node_modules(?:[\\/]|$)/;
