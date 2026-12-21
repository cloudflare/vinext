import path, { toSlash } from "pathslash";
import fs from "node:fs";
import { createRequire } from "node:module";
import { searchForWorkspaceRoot } from "vite";
import { importExportWithCommonJsFallback } from "../utils/commonjs-loader.js";
import { isForeignNodeModule } from "../utils/package-name.js";
import { isUnknownRecord } from "../utils/record.js";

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
    return undefined;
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

/**
 * Import a JavaScript or TypeScript PostCSS config and return its default
 * export.
 *
 * Node can't run every TypeScript config natively: strip-only type stripping
 * rejects syntax such as enums, and older Node 22 releases don't strip types
 * by default. Turbopack runs configs through its own module pipeline, so a
 * TypeScript config Node rejects is loaded through Vite's module runner
 * instead. A `.cts` config written with `module.exports` still loads natively.
 */
async function importPostcssConfigModule(configPath: string): Promise<unknown> {
  if (!/\.[cm]?ts$/.test(configPath)) return importExportWithCommonJsFallback(configPath);
  try {
    return await importExportWithCommonJsFallback(configPath);
  } catch {
    const { runnerImport } = await import("vite");
    const { module } = await runnerImport<Record<string, unknown>>(configPath, {
      root: path.dirname(configPath),
      logLevel: "error",
      clearScreen: false,
    });
    return module.default ?? module;
  }
}

/**
 * Load a PostCSS config file's plugins the way Turbopack does, or `null` when
 * vinext can't read the file's format.
 *
 * Ported from Next.js: turbopack/crates/turbopack-node/js/src/transforms/postcss.ts
 * (`init`): a function config is called with `{ env: "development" }`, array
 * entries are plugins, names or `[name, options]` tuples, object entries are
 * `name: options` pairs (falsy options skip the plugin), and each named
 * plugin's factory is called with its options. Names resolve from the config
 * file's directory. Falsy array entries are skipped, as postcss-load-config
 * does, rather than failing the build.
 */
async function loadPostcssConfigPlugins(configPath: string): Promise<unknown[] | null> {
  let config: unknown = isDataPostcssConfig(configPath)
    ? readDataPostcssConfig(configPath)
    : await importPostcssConfigModule(configPath);
  if (config === UNSUPPORTED_CONFIG) return null;
  if (typeof config === "function") config = await config({ env: "development" });
  if (config === undefined) {
    throw new Error(
      `PostCSS config is undefined (make sure to export an function or object from config file): ${configPath}`,
    );
  }

  const plugins = isUnknownRecord(config) ? config.plugins : undefined;
  let entries: unknown[];
  if (Array.isArray(plugins)) {
    entries = plugins
      .filter(Boolean)
      .map((plugin) => (typeof plugin === "string" ? [plugin, {}] : plugin));
  } else if (isUnknownRecord(plugins)) {
    entries = Object.entries(plugins).filter(([, options]) => options);
  } else {
    entries = [];
  }

  const req = createRequire(configPath);
  return Promise.all(
    entries.map(async (entry) => {
      if (!Array.isArray(entry)) return entry;
      const [arg, options] = entry;
      let factory: unknown =
        typeof arg === "string" ? await loadPluginExport(req.resolve(arg)) : arg;
      if (isUnknownRecord(factory) && factory.default) factory = factory.default;
      if (typeof factory !== "function") {
        throw new Error(`PostCSS plugin ${String(arg)} in ${configPath} is not a function`);
      }
      return factory(options);
    }),
  );
}

/** The parts of PostCSS's node API the per-file config plugin uses. */
type PostcssNode = { source?: { input?: { file?: string } } };
type PostcssContainer = { nodes: PostcssNode[]; append(nodes: PostcssNode[]): unknown };

/** The parts of PostCSS's plugin API the per-file config plugin uses. */
type PostcssHelpers = {
  result: { opts: { from?: string; to?: string }; messages: unknown[] };
  postcss: ((plugins: unknown[]) => {
    process(
      root: PostcssContainer,
      options: Record<string, unknown>,
    ): PromiseLike<{ messages: unknown[] }>;
  }) & { root(): PostcssContainer };
};

/** A config picked for a stylesheet, with its loaded plugins. */
type PostcssConfigSelection = { configPath: string; plugins: unknown[] };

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
 * When the project has a root config and the flag is off, every stylesheet
 * uses that config, so Vite keeps loading it. Otherwise the returned plugin
 * runs the selected config's plugins on each stylesheet.
 */
export function resolvePerFilePostcssConfig(
  projectRoot: string,
  localFirst: boolean,
  transpiledPackages: readonly string[],
): { plugins: unknown[] } | undefined {
  const stopDir = toSlash(searchForWorkspaceRoot(projectRoot));
  // Search as widely as Vite does, so a config Vite would load is never dropped.
  const projectConfig = findPostcssConfig(projectRoot, stopDir, { packageJsonInParents: true });
  if (projectConfig && (!localFirst || !isLoadablePostcssConfig(projectConfig))) return undefined;

  const loaded = new Map<string, Promise<unknown[] | null>>();
  const load = (configPath: string) => {
    let plugins = loaded.get(configPath);
    if (!plugins) {
      plugins = loadPostcssConfigPlugins(configPath).then((result) => {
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

  function* candidates(file: string): Generator<string | null> {
    if (isForeignNodeModule(file, transpiledPackages)) {
      yield projectConfig;
      return;
    }
    if (localFirst) yield findPostcssConfig(path.dirname(file), stopDir);
    yield projectConfig;
    if (!localFirst) yield findPostcssConfig(path.dirname(file), stopDir);
  }

  async function select(file: string): Promise<PostcssConfigSelection | null> {
    for (const configPath of candidates(file)) {
      if (!configPath) continue;
      const plugins = await load(configPath);
      // A config vinext can't read leaves the stylesheet to the next one.
      if (plugins) return { configPath, plugins };
    }
    return null;
  }

  return {
    plugins: [
      {
        postcssPlugin: "vinext:postcss-config",
        async Once(root: PostcssContainer, { result, postcss }: PostcssHelpers) {
          const from = result.opts.from;
          const file = from?.replace(/[?#].*$/, "");
          if (!from || !file || !path.isAbsolute(file)) return;

          const selections = new Map<string, Promise<PostcssConfigSelection | null>>();
          const selectFor = (nodeFile: string) => {
            let selection = selections.get(nodeFile);
            if (!selection) {
              selection = select(nodeFile);
              selections.set(nodeFile, selection);
            }
            return selection;
          };
          const transform = async (
            container: PostcssContainer,
            containerFrom: string,
            selection: PostcssConfigSelection | null,
          ) => {
            if (!selection || selection.plugins.length === 0) return;
            const { messages } = await postcss(selection.plugins).process(container, {
              from: containerFrom,
              to: result.opts.to,
              map: false,
            });
            result.messages.push(...messages);
          };

          // Vite's postcss-import runs before this plugin and has already
          // inlined each `@import`ed stylesheet into this root. Its nodes, and
          // the @media, @supports and @layer wrappers postcss-import adds
          // around them, keep their own file as `source.input.file`. Turbopack
          // transforms each file with its own config, so split the root into
          // runs of consecutive nodes whose files select the same config.
          const runs: {
            file: string;
            selection: PostcssConfigSelection | null;
            nodes: PostcssNode[];
          }[] = [];
          for (const node of root.nodes) {
            const nodeFile = node.source?.input?.file ?? file;
            const selection = await selectFor(nodeFile);
            const last = runs[runs.length - 1];
            if (last && last.selection?.configPath === selection?.configPath) {
              last.nodes.push(node);
            } else {
              runs.push({ file: nodeFile, selection, nodes: [node] });
            }
          }

          if (runs.length <= 1) {
            await transform(root, from, runs[0] ? runs[0].selection : await selectFor(file));
            return;
          }
          const parts = runs.map((run) => {
            const part = postcss.root();
            part.append(run.nodes);
            return { run, part };
          });
          for (const { run, part } of parts) {
            await transform(part, run.file === file ? from : run.file, run.selection);
            root.append([...part.nodes]);
          }
        },
      },
    ],
  };
}
