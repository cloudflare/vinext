import path from "pathslash";
import fs from "node:fs";
import { createRequire } from "node:module";
import { importExportWithCommonJsFallback } from "../utils/commonjs-loader.js";
import { parseProgram } from "./ast-utils.js";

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
  // Checked first: a package.json key wins over every config file in Turbopack.
  const hasPackageKey = packageJsonHasPostcssField(projectRoot);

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
    const jsonPath = findPostcssConfigJson(projectRoot, hasPackageKey);
    return jsonPath ? loadPostcssConfigJson(jsonPath) : undefined;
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
function findPostcssConfigJson(projectRoot: string, hasPackageKey: boolean): string | null {
  if (hasPackageKey) return null;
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
 * Whether the directory's own package.json has a `postcss` key. Turbopack selects
 * package.json when the key is present at all (`json.get("postcss").is_some()` in
 * turbopack-core/src/resolve/mod.rs), whatever its value, ahead of every config file.
 */
function packageJsonHasPostcssField(dir: string): boolean {
  let pkg: unknown;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8"));
  } catch {
    return false;
  }
  if (typeof pkg !== "object" || pkg === null || !("postcss" in pkg)) return false;
  // Turbopack's PostCSS transform then reads `config.plugins`, which throws
  // for `null` (turbopack-node/js/src/transforms/postcss.ts). Vite's lilconfig
  // skips a null value instead, so fail here, as Next.js does.
  if (pkg.postcss === null) {
    throw new Error(
      `[vinext] ${path.join(dir, "package.json")}: the \`postcss\` key is null. ` +
        "Remove it, or set it to a PostCSS config object.",
    );
  }
  return true;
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
 * Next.js parses it as JSON5, with webpack (findConfig()) and Turbopack
 * (`read_json5` in turbopack-node/src/transforms/postcss.rs). Object-form plugins
 * (`{ "name": options }`) skip entries whose options are falsy, as Turbopack's
 * PostCSS transform does (turbopack/crates/turbopack-node/js/src/transforms/postcss.ts).
 */
async function loadPostcssConfigJson(configPath: string): Promise<{ plugins: unknown[] }> {
  const config = parseJson5Object(fs.readFileSync(configPath, "utf-8"));
  if (!config) {
    throw new Error(`[vinext] Failed to parse ${configPath}: expected a JSON5 object.`);
  }

  // As Turbopack's transform: an array's bare names become `[name, {}]`, an object's entries with
  // truthy options become `[name, options]` tuples (`true` included), and
  // `null` fails, where Turbopack's `Object.entries(null)` throws.
  const { plugins } = config;
  let entries: unknown[];
  if (Array.isArray(plugins)) {
    // Turbopack keeps a falsy entry, and PostCSS then rejects it
    // (`false is not a PostCSS plugin`), where the shared loader below would
    // drop it as postcss-load-config does.
    const falsyIndex = plugins.findIndex((plugin) => !plugin);
    if (falsyIndex !== -1) {
      throw new Error(
        `[vinext] ${configPath}: ${String(plugins[falsyIndex])} is not a PostCSS plugin.`,
      );
    }
    // A bare name becomes `[name, {}]`, so its factory is called with `{}`.
    entries = plugins.map((plugin) => (typeof plugin === "string" ? [plugin, {}] : plugin));
  } else if (plugins === null) {
    throw new Error(`[vinext] ${configPath}: \`plugins\` must be an object or an array.`);
  } else if (typeof plugins === "object") {
    entries = Object.entries(plugins).filter(([, options]) => options);
  } else {
    entries = [];
  }

  // Plugins resolve from the config's directory, as Turbopack evaluates the
  // config there.
  try {
    return { plugins: await loadPostcssPlugins(path.dirname(configPath), entries) };
  } catch (error) {
    throw new Error(
      `[vinext] Failed to load a PostCSS plugin from ${configPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
}

/**
 * Parse a JSON5 document whose top-level value is an object. JSON5 is a subset
 * of JavaScript expression syntax, so the source is parsed as an expression and
 * only the node types JSON5 allows are accepted: string, number, boolean and
 * null literals, `+`/`-` numbers, `Infinity`, `NaN`, arrays, and objects with
 * identifier or string keys. The source of each sign, string, identifier and
 * number is also checked against JSON5's lexical grammar, which is narrower
 * than JavaScript's. Returns null for anything else.
 */
function parseJson5Object(source: string): Record<string, unknown> | null {
  const text = `(${source}\n)`;
  let program;
  try {
    // Parentheses are kept so that only the wrapper added here is accepted.
    program = parseProgram(text, { preserveParens: true });
  } catch {
    return null;
  }
  const statement = program.body.length === 1 ? program.body[0] : undefined;
  if (statement?.type !== "ExpressionStatement") return null;
  const wrapper = statement.expression;
  if (wrapper.type !== "ParenthesizedExpression") return null;
  if (wrapper.expression.type !== "ObjectExpression") return null;
  const value = json5Value(wrapper.expression, text);
  return value === undefined ? null : (value as Record<string, unknown>);
}

/** A JSON5 number without its sign: hex, or decimal with optional fraction and exponent. */
const JSON5_NUMBER_RE =
  /^(?:0[xX][0-9a-fA-F]+|(?:(?:0|[1-9]\d*)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/;

/**
 * A JSON5 escape: `\0` not before a digit, `\xHH`, `\uHHHH`, a line
 * continuation, or any other character but a digit, `x` or `u`. JavaScript
 * also allows `\u{...}`, `\1`-`\9` and legacy octal escapes, which JSON5 rejects.
 */
const JSON5_ESCAPE = String.raw`\\(?:0(?![0-9])|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|\r\n|[^0-9xu])`;
const JSON5_STRING_RE = new RegExp(
  String.raw`^(?:"(?:[^"\\\n\r]|${JSON5_ESCAPE})*"|'(?:[^'\\\n\r]|${JSON5_ESCAPE})*')$`,
);

/** A JSON5 (ES5) identifier, whose only escape is `\uHHHH`. */
const JSON5_IDENTIFIER_RE =
  /^(?:[$_\p{L}\p{Nl}]|\\u[0-9a-fA-F]{4})(?:[$_\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}\u200C\u200D]|\\u[0-9a-fA-F]{4})*$/u;

// oxlint-disable-next-line typescript/no-explicit-any
function json5Value(node: any, text: string): unknown {
  const raw: string = text.slice(node.start, node.end);
  switch (node.type) {
    case "Literal":
      if (typeof node.value === "number") {
        // OXC also accepts JavaScript-only spellings (0b10, 0o10, 1_000, 010)
        // that JSON5 rejects.
        return JSON5_NUMBER_RE.test(raw) ? node.value : undefined;
      }
      if (typeof node.value === "string") {
        return JSON5_STRING_RE.test(raw) ? node.value : undefined;
      }
      return typeof node.value === "bigint" || node.regex ? undefined : node.value;
    case "Identifier":
      // Spelled out: JSON5 has no escapes in `Infinity` or `NaN`.
      if (raw === "Infinity") return Infinity;
      if (raw === "NaN") return NaN;
      return undefined;
    case "UnaryExpression": {
      if (node.operator !== "-" && node.operator !== "+") return undefined;
      const argument = node.argument;
      // JSON5's sign is part of the number token: nothing may come between them.
      if (argument.start !== node.start + 1) return undefined;
      const isNumber =
        (argument.type === "Literal" && typeof argument.value === "number") ||
        argument.type === "Identifier";
      if (!isNumber) return undefined;
      const number = json5Value(argument, text);
      if (typeof number !== "number") return undefined;
      return node.operator === "-" ? -number : number;
    }
    case "ArrayExpression": {
      const values: unknown[] = [];
      for (const element of node.elements) {
        if (!element) return undefined;
        const value = json5Value(element, text);
        if (value === undefined) return undefined;
        values.push(value);
      }
      return values;
    }
    case "ObjectExpression": {
      const object: Record<string, unknown> = {};
      for (const property of node.properties) {
        if (property.type !== "Property" || property.computed || property.kind !== "init") {
          return undefined;
        }
        if (property.method || property.shorthand) return undefined;
        const keyRaw = text.slice(property.key.start, property.key.end);
        let key: string;
        if (property.key.type === "Identifier" && JSON5_IDENTIFIER_RE.test(keyRaw)) {
          key = property.key.name;
        } else if (
          property.key.type === "Literal" &&
          typeof property.key.value === "string" &&
          JSON5_STRING_RE.test(keyRaw)
        ) {
          key = property.key.value;
        } else return undefined;
        const value = json5Value(property.value, text);
        if (value === undefined) return undefined;
        // An own property even for "__proto__", as the JSON5 parser defines it.
        Object.defineProperty(object, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return object;
    }
    default:
      return undefined;
  }
}
