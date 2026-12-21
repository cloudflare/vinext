import path, { toSlash } from "pathslash";
import fs from "node:fs";
import { createRequire } from "node:module";
import { searchForWorkspaceRoot } from "vite";
import { importExportWithCommonJsFallback } from "../utils/commonjs-loader.js";
import { isForeignNodeModule } from "../utils/package-name.js";
import { importConfigValueThroughRunner } from "../config/next-config.js";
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

/**
 * Whether Vite's postcss-load-config would find a config file of this name.
 * Its search list has neither `.config/postcssrc*` nor `postcss.config.json`.
 */
function isFoundByVite(configPath: string): boolean {
  const name = path.basename(configPath);
  if (name === "postcss.config.json") return false;
  return !(name.startsWith("postcssrc") && path.basename(path.dirname(configPath)) === ".config");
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
 * Turbopack runs configs through its own module pipeline. Node can't run every
 * TypeScript config: strip-only type stripping rejects syntax such as enums,
 * older Node 22 releases don't strip types by default, and TypeScript imports
 * need explicit extensions. So TypeScript configs are loaded only through
 * Vite's module runner, as vinext loads `next.config.ts`, with CommonJS interop
 * for `module.exports` and `require`. The runner stays open, because the
 * config's plugins may import modules through it while PostCSS runs them;
 * `onRunnerKeptOpen` gets the function that closes it. JavaScript configs load
 * natively.
 */
async function importPostcssConfigValue(
  configPath: string,
  onRunnerKeptOpen: (close: () => Promise<void>) => void,
): Promise<unknown> {
  if (/\.[cm]?ts$/.test(configPath)) {
    return importConfigValueThroughRunner(configPath, {
      root: path.dirname(configPath),
      virtualId: "virtual:vinext-resolved-postcss-config",
      callArgs: JSON.stringify(POSTCSS_CONFIG_CONTEXT),
      injectCjsGlobals: true,
      onRunnerKeptOpen,
    });
  }
  const config = await importExportWithCommonJsFallback(configPath);
  return typeof config === "function" ? config({ ...POSTCSS_CONFIG_CONTEXT }) : config;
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
async function loadPostcssConfigPlugins(
  configPath: string,
  onRunnerKeptOpen: (close: () => Promise<void>) => void,
): Promise<unknown[] | null> {
  const config: unknown = isDataPostcssConfig(configPath)
    ? readDataPostcssConfig(configPath)
    : await importPostcssConfigValue(configPath, onRunnerKeptOpen);
  if (config === UNSUPPORTED_CONFIG) return null;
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
type PostcssSource = { input?: { file?: string } };
type PostcssNode = {
  type?: string;
  name?: string;
  text?: string;
  raws?: { afterName?: string };
  source?: PostcssSource;
  nodes?: PostcssNode[];
};
type PostcssContainer = {
  nodes: PostcssNode[];
  source?: PostcssSource;
  append(nodes: PostcssNode[]): unknown;
  removeAll(): unknown;
};

/** The parts of PostCSS's plugin API the per-file config plugin uses. */
type PostcssHelpers = {
  result: { opts: { from?: string; to?: string }; messages: unknown[] };
  postcss: ((plugins: unknown[]) => {
    process(
      root: PostcssContainer,
      options: Record<string, unknown>,
    ): PromiseLike<{ messages: unknown[] }>;
  }) & {
    root(defaults?: { source?: PostcssSource }): PostcssContainer;
    parse(css: string, options: { from: string }): PostcssContainer;
    comment(defaults: { text: string; raws?: Record<string, string> }): PostcssNode;
  };
};

/**
 * Whether CSS allows `node` before `@import` rules: comments, `@charset`,
 * `@layer` statements, and `@import` rules postcss-import left in place
 * (external URLs).
 */
function mayPrecedeImport(node: PostcssNode): boolean {
  if (node.type === "comment") return true;
  if (node.type !== "atrule") return false;
  return (
    node.name === "charset" || node.name === "import" || (node.name === "layer" && !node.nodes)
  );
}

/**
 * Text of the placeholder comments that stand for nested stylesheets while a
 * stylesheet's config runs. The leading `!` marks them as important comments,
 * which comment-removing plugins such as cssnano's keep by default.
 */
const PLACEHOLDER_PREFIX = "!vinext:postcss-config:";

function placeholderIndex(node: PostcssNode): number | null {
  if (node.type !== "comment" || !node.text?.startsWith(PLACEHOLDER_PREFIX)) return null;
  const index = Number(node.text.slice(PLACEHOLDER_PREFIX.length));
  return Number.isInteger(index) ? index : null;
}

const IMPORT_CONDITION_AT_RULES = new Set(["media", "supports", "layer"]);

/**
 * Whether `node` is a wrapper that postcss-import added around an imported
 * stylesheet's nodes for the import's conditions (`@import "a.css" screen`).
 *
 * postcss-import builds these with `atRule()`, so they have no `afterName` raw,
 * which PostCSS's parser sets on every at-rule it parses.
 */
function isImportConditionWrapper(
  node: PostcssNode | undefined,
): node is PostcssNode & PostcssContainer {
  return (
    node?.type === "atrule" &&
    IMPORT_CONDITION_AT_RULES.has(node.name ?? "") &&
    node.raws?.afterName === undefined &&
    Array.isArray(node.nodes)
  );
}

/**
 * The innermost of the condition wrappers postcss-import nested around an
 * imported stylesheet's nodes (`@media screen { @supports (…) { … } }`), or
 * `null` when `node` isn't one.
 */
function importConditionContents(node: PostcssNode): PostcssContainer | null {
  if (!isImportConditionWrapper(node)) return null;
  let inner: PostcssNode & PostcssContainer = node;
  while (inner.nodes.length === 1 && isImportConditionWrapper(inner.nodes[0])) {
    inner = inner.nodes[0];
  }
  return inner;
}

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
 * When the project has a root config Vite finds and the flag is off, every
 * stylesheet uses that config, so Vite keeps loading it. Otherwise the returned
 * `config`'s plugin runs the selected config's plugins on each stylesheet.
 * `close` closes the module runners TypeScript configs were loaded through,
 * once no more CSS is compiled with `config`; configs load again after it.
 */
export function resolvePerFilePostcssConfig(
  projectRoot: string,
  localFirst: boolean,
  transpiledPackages: readonly string[],
): { config: { plugins: unknown[] }; close: () => Promise<void> } | undefined {
  const stopDir = toSlash(searchForWorkspaceRoot(projectRoot));
  // Search as widely as Vite does, so a config Vite would load is never dropped.
  const projectConfig = findPostcssConfig(projectRoot, stopDir, { packageJsonInParents: true });
  if (
    projectConfig &&
    isFoundByVite(projectConfig) &&
    (!localFirst || !isLoadablePostcssConfig(projectConfig))
  ) {
    return undefined;
  }

  const loaded = new Map<string, Promise<unknown[] | null>>();
  const runnerClosers: Array<() => Promise<void>> = [];
  const close = async () => {
    loaded.clear();
    await Promise.all(runnerClosers.splice(0).map((closeRunner) => closeRunner()));
  };
  const load = (configPath: string) => {
    let plugins = loaded.get(configPath);
    if (!plugins) {
      plugins = loadPostcssConfigPlugins(configPath, (closeRunner) => {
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

  const config = {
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
            containerTo: string | undefined,
            selection: PostcssConfigSelection | null,
          ) => {
            if (!selection || selection.plugins.length === 0) return;
            const { messages } = await postcss(selection.plugins).process(container, {
              from: containerFrom,
              to: containerTo,
              map: false,
            });
            result.messages.push(...messages);
          };

          // Vite's postcss-import runs before this plugin and has already
          // inlined each `@import`ed stylesheet into this root. Its nodes, and
          // the @media, @supports and @layer wrappers postcss-import adds
          // around them for the import's conditions, keep their own file as
          // `source.input.file`. Turbopack transforms each file once, with its
          // own config, before it handles imports. So the root is split into
          // units, one per stylesheet whose config differs from the one it is
          // imported into, and each unit is transformed once.
          //
          // postcss-import puts an imported file's nodes where its @import
          // was, so a file's own nodes can come before and after its imports
          // (comments, `@charset` and `@layer` statements may precede them),
          // and a file that starts with an @import has its imports' nodes
          // before any of its own. A stack of open files follows that nesting,
          // with each file's importer from postcss-import's `dependency`
          // messages. In a unit's part, a placeholder comment stands for each
          // unit imported into it, and is replaced by that unit's transformed
          // nodes afterwards.
          //
          // An imported file whose config is the same as its importer's stays
          // in the importer's unit, as in Vite: plugins that read the whole
          // tree, like Tailwind CSS, still see `@import "tailwindcss"` as one
          // tree. A wrapped stylesheet's unit holds the nodes inside its
          // wrappers, so what its plugins add stays inside the conditions.
          type Unit = {
            file: string;
            selection: PostcssConfigSelection | null;
            // The part's nodes, with placeholders for the units nested in it.
            nodes: PostcssNode[];
            // The unit this one is nested in, and its placeholder there.
            parent?: Unit;
            placeholder?: PostcssNode;
            // A wrapped stylesheet's outermost and innermost wrappers.
            wrapper?: PostcssNode;
            contents?: PostcssContainer;
            output?: PostcssNode[];
          };
          const rootUnit: Unit = { file, selection: await selectFor(file), nodes: [] };
          const units: Unit[] = [rootUnit];
          const nest = (parent: Unit, unit: Unit) => {
            const index = units.push(unit) - 1;
            unit.parent = parent;
            unit.placeholder = postcss.comment({
              text: `${PLACEHOLDER_PREFIX}${index}`,
              raws: { left: "", right: "" },
            });
            parent.nodes.push(unit.placeholder);
          };
          // Each imported file's importer, as postcss-import reports it.
          const importers = new Map<string, string>();
          for (const message of result.messages) {
            if (!isUnknownRecord(message) || message.plugin !== "postcss-import") continue;
            const { type, file: imported, parent } = message;
            if (type !== "dependency" || typeof imported !== "string") continue;
            if (typeof parent === "string" && !importers.has(imported)) {
              importers.set(imported, parent);
            }
          }
          // The files whose imports are being read, outermost first. A file's
          // imports all come before its first node that can't precede
          // `@import`; after that node, a new file can't be one of its imports.
          type OpenFile = { file: string; unit: Unit; importsDone: boolean };
          const open: OpenFile[] = [{ file, unit: rootUnit, importsDone: false }];
          const openFile = async (openedFile: string): Promise<OpenFile> => {
            const importer = open[open.length - 1];
            const selection = await selectFor(openedFile);
            let unit = importer.unit;
            if (selection?.configPath !== importer.unit.selection?.configPath) {
              unit = { file: openedFile, selection, nodes: [] };
              nest(importer.unit, unit);
            }
            const entry = { file: openedFile, unit, importsDone: false };
            open.push(entry);
            return entry;
          };
          for (const node of root.nodes) {
            const nodeFile = node.source?.input?.file ?? file;
            const openFiles = open.map((entry) => entry.file);
            const depth = openFiles.lastIndexOf(nodeFile);
            let current = depth >= 0 ? open[depth] : undefined;
            if (current) {
              open.length = depth + 1;
            } else {
              const contents = importConditionContents(node);
              // The importers of `nodeFile` that aren't open, innermost first,
              // up to the nearest open one.
              const unopened: string[] = [];
              let importerDepth = -1;
              for (
                let importer = importers.get(nodeFile);
                importer !== undefined && !unopened.includes(importer);
                importer = importers.get(importer)
              ) {
                importerDepth = openFiles.lastIndexOf(importer);
                if (importerDepth >= 0) break;
                unopened.push(importer);
              }
              if (importerDepth >= 0) {
                open.length = importerDepth + 1;
                // Every file imported into a wrapped stylesheet is wrapped,
                // in wrappers of its own, so only unwrapped importers open.
                if (!contents) {
                  for (const importer of unopened.reverse()) await openFile(importer);
                }
              } else {
                while (open.length > 1 && open[open.length - 1].importsDone) open.pop();
              }
              if (contents) {
                // A wrapper holds all of its file's nodes.
                const importer = open[open.length - 1];
                const selection = await selectFor(nodeFile);
                if (selection?.configPath === importer.unit.selection?.configPath) {
                  importer.unit.nodes.push(node);
                } else {
                  const nodes = [...contents.nodes];
                  nest(importer.unit, {
                    file: nodeFile,
                    selection,
                    nodes,
                    wrapper: node,
                    contents,
                  });
                }
                continue;
              }
              current = await openFile(nodeFile);
            }
            current.unit.nodes.push(node);
            if (!mayPrecedeImport(node)) current.importsDone = true;
          }

          if (units.length === 1) {
            await transform(root, from, result.opts.to, rootUnit.selection);
            return;
          }
          for (const unit of units) {
            // Each unit is processed as its own file, as Turbopack does: its
            // root has that file's source, and `from` and `to` are that file.
            const own = unit.file === file;
            // A stylesheet that only imports others has only placeholders,
            // which have no source: it gets an empty one of its own file.
            const source = own
              ? root.source
              : (unit.contents?.source ??
                unit.nodes.find((node) => node.source?.input)?.source ??
                postcss.parse("", { from: unit.file }).source);
            const part = postcss.root({ source });
            part.append(unit.nodes);
            await transform(
              part,
              own ? from : unit.file,
              own ? result.opts.to : unit.file,
              unit.selection,
            );
            unit.output = [...part.nodes];
          }

          const placed = new Set<Unit>([rootUnit]);
          const unitOf = (node: PostcssNode): Unit | undefined => {
            const nested = placeholderIndex(node);
            return nested === null ? undefined : units[nested];
          };
          const expand = (outer: Unit): PostcssNode[] => {
            const output = outer.output ?? [];
            const kept = new Set<PostcssNode | Unit>(output.map((node) => unitOf(node) ?? node));
            // A plugin may remove a placeholder, as comment-removing plugins
            // can. Its unit then goes after the nearest node or unit before
            // its placeholder that's still there, where its @import was, or
            // first when there's none.
            const after = new Map<PostcssNode | Unit | undefined, Unit[]>();
            for (const unit of units) {
              if (unit.parent !== outer || kept.has(unit)) continue;
              let anchor: PostcssNode | Unit | undefined;
              for (let i = outer.nodes.indexOf(unit.placeholder!) - 1; i >= 0; i--) {
                const candidate = unitOf(outer.nodes[i]) ?? outer.nodes[i];
                if (kept.has(candidate)) {
                  anchor = candidate;
                  break;
                }
              }
              after.set(anchor, [...(after.get(anchor) ?? []), unit]);
            }
            const nodes: PostcssNode[] = [];
            const placeAfter = (anchor: PostcssNode | Unit | undefined) => {
              for (const unit of after.get(anchor) ?? []) {
                if (!placed.has(unit)) nodes.push(...place(unit));
              }
            };
            placeAfter(undefined);
            for (const node of output) {
              const unit = unitOf(node);
              if (!unit) nodes.push(node);
              else if (!placed.has(unit)) nodes.push(...place(unit));
              placeAfter(unit ?? node);
            }
            return nodes;
          };
          const place = (unit: Unit): PostcssNode[] => {
            placed.add(unit);
            const nodes = expand(unit);
            if (!unit.wrapper || !unit.contents) return nodes;
            unit.contents.append(nodes);
            return [unit.wrapper];
          };
          // Each unit is nested in another, and placed with it, so expanding
          // the root unit places them all.
          const nodes = expand(rootUnit);
          root.removeAll();
          root.append(nodes);
        },
      },
    ],
  };
  return { config, close };
}
