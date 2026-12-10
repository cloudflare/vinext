import fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { format } from "node:util";
import path, { toSlash } from "pathslash";
import { transformWithOxc, type Environment, type Plugin, type Rollup } from "vite";
import type { TurbopackRule } from "../config/next-config.js";
import { loadCommonJsModule, shouldRetryAsCommonJs } from "../utils/commonjs-loader.js";
import { isForeignNodeModule } from "../utils/package-name.js";
import { escapeRegExp } from "../utils/regex.js";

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

type MatchInput = {
  /** Path relative to the project root, with `/` separators and no `./` prefix. */
  relativePath: string;
  query: string;
  content: () => string;
  builtins: ReadonlySet<string>;
};

const BUILTIN_CONDITIONS = new Set([
  "browser",
  "foreign",
  "development",
  "production",
  "node",
  "edge-light",
]);

// Turbopack's `ConfiguredModuleType::parse`.
const MODULE_TYPES = [
  "asset",
  "ecmascript",
  "typescript",
  "css",
  "css-module",
  "json",
  "wasm",
  "raw",
  "node",
  "bytes",
  "text",
];

// Vite's asset URL and worker wrappers, which vinext's own static image URLs
// use too. `?raw` goes through the rules: Turbopack has no built-in `?raw`, so
// rules match it like any other query.
const VITE_SPECIAL_QUERY_RE = /[?&](?:worker|sharedworker|url)\b/;
// Query parameters Vite adds to module ids, in the exact forms it adds them
// (valueless markers, a 13-digit HMR timestamp, an 8-hex dep version). They
// are not part of the request, unlike a user's own `?t=x` or `?import=x`.
const VITE_INTERNAL_QUERY_PARAM_RE = /^(?:import|direct|used|t=\d{13}|v=[0-9a-f]{8})$/;

const JS_LANGS: Record<string, "js" | "jsx" | "ts" | "tsx"> = {
  ".js": "jsx",
  ".jsx": "jsx",
  ".mjs": "js",
  ".cjs": "js",
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
};

/**
 * Runs `turbopack.rules` webpack loaders, like Next.js does with Turbopack:
 * a rule applies when its key glob and its `condition` match the module, its
 * loaders transform the module's source, and `as` renames the module so later
 * rules and the module type follow the new name. The plugin is only added
 * when the config has rules, and its load hook only sees ids ending in a
 * suffix one of the rule keys can match.
 */
export function createTurbopackLoadersPlugin(options: {
  getRoot: () => string;
  getRules: () => readonly TurbopackRule[];
  getTranspiledPackages: () => readonly string[];
  /** Registers a `type: "asset"` module's file for the client build to emit. */
  onAsset: (id: string, file: string) => void;
}): Plugin & { api: TurbopackLoadersApi } {
  // Modules a rule turned into another module type, by environment and id.
  const retypedModules = new Set<string>();
  return {
    name: "vinext:turbopack-loaders",
    enforce: "pre",
    api: {
      retypedModule: (environment, id) =>
        retypedModules.size > 0 && retypedModules.has(`${environment.name}\0${id}`),
    },
    applyToEnvironment() {
      const rules = options.getRules();
      if (rules.length === 0) return false;
      return createLoadPlugin(
        options.getRoot(),
        rules,
        options.getTranspiledPackages(),
        retypedModules,
        options.onAsset,
      );
    },
  };
}

export type TurbopackLoadersApi = {
  /**
   * Whether a rule's `as` made the module another type than its id's
   * extension says, so id-based transforms (MDX) must leave it alone.
   */
  retypedModule(environment: Environment, id: string): boolean;
};

function createLoadPlugin(
  root: string,
  rules: readonly TurbopackRule[],
  transpiledPackages: readonly string[],
  retypedModules: Set<string>,
  onAsset: (id: string, file: string) => void,
): Plugin {
  for (const rule of rules) {
    if (rule.type !== null && !MODULE_TYPES.includes(rule.type)) {
      throw new Error(
        `Unknown module type: ${JSON.stringify(rule.type)}. Valid types are: ${MODULE_TYPES.join(", ")}`,
      );
    }
  }
  const requireFromRoot = createRequire(path.join(root, "package.json"));
  const loaders = new Map<string, Promise<LoadedLoader>>();

  return {
    name: "vinext:turbopack-loaders",
    load: {
      filter: { id: { include: ruleIdFilter(rules), exclude: /^\0/ } },
      async handler(id) {
        const retypedKey = `${this.environment.name}\0${id}`;
        retypedModules.delete(retypedKey);
        if (VITE_SPECIAL_QUERY_RE.test(id)) return null;
        const queryIndex = id.search(/[?#]/);
        const file = queryIndex === -1 ? id : id.slice(0, queryIndex);
        if (!path.isAbsolute(file)) return null;
        const query = queryIndex === -1 ? "" : requestQuery(id.slice(queryIndex));

        let content: Buffer;
        try {
          content = await fs.promises.readFile(file);
        } catch {
          return null;
        }

        const environment = this.environment;
        const isBrowser = environment.config.consumer === "client";
        const mode = environment.mode === "dev" ? "development" : "production";
        const builtins = ruleBuiltins(environment, file, transpiledPackages);

        let relativePath = toSlash(path.relative(root, file));
        let map: Rollup.SourceMapInput | undefined;
        let ran = false;
        let moduleType: string | null = null;
        const processed = new Set<number>();

        // Turbopack's process_default: apply every matching rule in order. A
        // rule with `as` changes the module's ident, so the rules are matched
        // again against the new name, without the rules already applied.
        restart: for (;;) {
          const passContent = content;
          let passText: string | undefined;
          const input: MatchInput = {
            relativePath,
            query,
            content: () => (passText ??= passContent.toString("utf8")),
            builtins,
          };
          for (const [index, rule] of rules.entries()) {
            if (processed.has(index) || !matchesRule(rule, input)) continue;
            if (rule.loaders.length === 0 && !rule.type) continue;
            if (rule.loaders.length === 0) {
              // A module type ends the processing (Turbopack's ModuleType
              // effect, or a transform to a virtual source no rule matches).
              moduleType = rule.type;
              break restart;
            }
            const result = await runLoaders(this, {
              loaders: await Promise.all(
                rule.loaders.map((item) =>
                  loadLoader(loaders, requireFromRoot, root, item.loader, path.dirname(file)).then(
                    (loaded) => ({ ...loaded, options: item.options, data: {} }),
                  ),
                ),
              ),
              resourcePath: path.resolve(root, relativePath),
              query,
              content,
              root,
              target: isBrowser ? "web" : "node",
              mode,
              sourceMap: environment.mode === "dev" || Boolean(environment.config.build.sourcemap),
            });
            content = result.content;
            map = result.map ?? undefined;
            ran = true;
            // A rename restarts the matching first, so the rule's own `type`
            // never applies: the new name picks the module type.
            const renamed = rule.as?.replaceAll("*", relativePath);
            if (renamed && renamed !== relativePath) {
              relativePath = renamed;
              processed.add(index);
              continue restart;
            }
            if (rule.type) {
              moduleType = rule.type;
              break restart;
            }
          }
          break;
        }
        if (moduleType === "ecmascript" || moduleType === "typescript") {
          const result = await transformWithOxc(decodeUtf8(content, file), file, {
            lang: moduleType === "typescript" ? "ts" : "jsx",
            jsx: { runtime: "automatic" },
            sourcemap: true,
          });
          retypedModules.add(retypedKey);
          return { code: result.code, map: result.map, moduleType: "js" };
        }
        const typed = moduleType && typedModule(moduleType, content, file);
        if (typed) {
          retypedModules.add(retypedKey);
          if (moduleType === "asset") {
            if (ran) {
              this.warn(
                `[vinext] ${path.relative(root, file)}: a \`type: "asset"\` rule emits the file ` +
                  "on disk, not the output of the loaders before it.",
              );
            }
            onAsset(id, file);
          }
          return typed;
        }
        if (!ran) return null;

        const code = content.toString("utf8");
        const sourceExtension = path.extname(file);
        const extension = path.extname(relativePath);
        if (extension === sourceExtension || (isJsLike(extension) && isJsLike(sourceExtension))) {
          return { code, map };
        }

        // `as` gave the module another type than the id's extension, which
        // decides what Vite's own plugins do with it. Compile a script here.
        const lang = JS_LANGS[extension];
        if (lang) {
          const result = await transformWithOxc(code, path.resolve(root, relativePath), {
            lang,
            jsx: { runtime: "automatic" },
            sourcemap: true,
          });
          retypedModules.add(retypedKey);
          return { code: result.code, map: result.map, moduleType: "js" };
        }
        if (extension === ".json") {
          retypedModules.add(retypedKey);
          return jsonModule(code, relativePath);
        }
        return { code, map };
      },
    },
  };
}

function ruleBuiltins(
  environment: Environment,
  file: string,
  transpiledPackages: readonly string[],
): Set<string> {
  return new Set([
    environment.config.consumer === "client" ? "browser" : "node",
    environment.mode === "dev" ? "development" : "production",
    ...(isForeignNodeModule(file, transpiledPackages) ? ["foreign"] : []),
  ]);
}

/**
 * Whether a `turbopack.rules` rule applies to `file` as imported, so its
 * loaders, not vinext's built-in handling for the file type, produce the
 * module (Turbopack matches the loader rules before its static image rules).
 */
export function turbopackRuleApplies(
  rules: readonly TurbopackRule[],
  root: string,
  file: string,
  environment: Environment,
  transpiledPackages: readonly string[],
): boolean {
  if (rules.length === 0) return false;
  let text: string | undefined;
  const input: MatchInput = {
    relativePath: toSlash(path.relative(root, file)),
    query: "",
    content: () => (text ??= fs.readFileSync(file, "utf8")),
    builtins: ruleBuiltins(environment, file, transpiledPackages),
  };
  return rules.some(
    (rule) => (rule.loaders.length > 0 || rule.type !== null) && matchesRule(rule, input),
  );
}

/**
 * The module a rule's `type` makes of the (loader-processed) source, like
 * Turbopack's `ConfiguredModuleType`. `null` for the types vinext leaves to
 * Vite's handling of the file (`css`, `css-module`, `wasm`, `node`).
 * `ecmascript` and `typescript` are compiled by the caller.
 */
function typedModule(
  type: string,
  content: Buffer,
  file: string,
): { code: string; moduleType: "js" } | null {
  switch (type) {
    case "raw":
    case "text":
      return {
        code: `export default ${JSON.stringify(decodeUtf8(content, file))};`,
        moduleType: "js",
      };
    case "bytes":
      return {
        code:
          `export default Uint8Array.from(atob(${JSON.stringify(content.toString("base64"))}), ` +
          `(char) => char.charCodeAt(0));`,
        moduleType: "js",
      };
    case "json":
      return jsonModule(decodeUtf8(content, file), file);
    case "asset":
      // A URL the client build emits the file under, like a static image.
      return {
        code: `export { default } from ${JSON.stringify(`${file}?vinext-image-url`)};`,
        moduleType: "js",
      };
    default:
      return null;
  }
}

/** loader-runner's `request` for a loader given `{ loader, options }`. */
function loaderRequest(entry: LoaderEntry): string {
  const ident = entry.options.ident;
  const query = typeof ident === "string" ? `??${ident}` : `?${JSON.stringify(entry.options)}`;
  return `${entry.path}${query}`;
}

const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true });

/**
 * A module type's source as text. Like Turbopack's strict UTF-8 reads, invalid
 * UTF-8 fails the module instead of decoding to U+FFFD.
 */
function decodeUtf8(content: Buffer, file: string): string {
  try {
    return UTF8_STRICT.decode(content);
  } catch (error) {
    throw new Error(`[vinext] ${file} is not valid UTF-8`, { cause: error });
  }
}

const EXPORT_NAME_RE = /^[A-Za-z_$][\w$]*$/;

/**
 * A JSON source as a script exporting the parsed value. Vite's dev pipeline
 * keys its JSON transform on the id, not on a `moduleType: "json"` result.
 * Like Turbopack's webpack-compatible `module.exports = <json>`, an object's
 * top-level keys are also named exports.
 */
function jsonModule(code: string, name: string): { code: string; moduleType: "js" } {
  let value: unknown;
  try {
    value = JSON.parse(code);
  } catch (error) {
    throw new Error(`[vinext] ${name} is not valid JSON: ${(error as Error).message}`, {
      cause: error,
    });
  }
  let output = `const json = ${JSON.stringify(value)};\nexport default json;\n`;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value).filter((key) => key !== "default" && EXPORT_NAME_RE.test(key));
    for (const [index, key] of keys.entries()) {
      output += `const _${index} = json[${JSON.stringify(key)}];\n`;
    }
    if (keys.length > 0) {
      output += `export { ${keys.map((key, index) => `_${index} as ${key}`).join(", ")} };\n`;
    }
  }
  return { code: output, moduleType: "js" };
}

function isJsLike(extension: string): boolean {
  return (
    extension === ".js" || extension === ".jsx" || extension === ".mjs" || extension === ".cjs"
  );
}

/**
 * The part of an id every rule key could match: what follows the key's last
 * wildcard. Keys ending in a wildcard (`*`) can match any id.
 */
function ruleIdFilter(rules: readonly TurbopackRule[]): RegExp {
  const suffixes = new Set<string>();
  for (const rule of rules) {
    const suffix = /[^*?[\]{}]*$/.exec(rule.glob)?.[0] ?? "";
    if (suffix === "") return /^/;
    suffixes.add(escapeRegExp(suffix));
  }
  return new RegExp(`(?:${[...suffixes].join("|")})(?:[?#]|$)`);
}

/** The id's query without the parameters Vite adds, as Turbopack's `?…` query. */
function requestQuery(search: string): string {
  const hashIndex = search.indexOf("#");
  const query = (hashIndex === -1 ? search : search.slice(0, hashIndex)).replace(/^\?/, "");
  const params = query
    .split("&")
    .filter((param) => param !== "" && !VITE_INTERNAL_QUERY_PARAM_RE.test(param));
  return params.length === 0 ? "" : `?${params.join("&")}`;
}

function matchesRule(rule: TurbopackRule, input: MatchInput): boolean {
  if (!matchesGlob(rule.glob, input.relativePath)) return false;
  return rule.condition == null || matchesCondition(rule.condition, input);
}

// A glob with a `/` matches the project-relative path (Turbopack matches
// `./`-prefixed relative requests, so `./app/**` and `**/x` both work), any
// other glob the basename.
function matchesGlob(glob: string, relativePath: string): boolean {
  let regExp = GLOB_CACHE.get(glob);
  if (!regExp) {
    regExp = new RegExp(`^${globToRegExpSource(glob)}$`);
    GLOB_CACHE.set(glob, regExp);
  }
  if (!glob.includes("/")) return regExp.test(path.basename(relativePath));
  const request = relativePath.startsWith("../") ? relativePath : `./${relativePath}`;
  return regExp.test(glob.startsWith("./") || glob.startsWith("../") ? request : relativePath);
}

const GLOB_CACHE = new Map<string, RegExp>();

/**
 * Turbopack's glob syntax (turbo-tasks-fs globset.rs) as a regular
 * expression: `*` is `[^/]*` (dotfiles included), `?` is `[^/]`, `**` spans
 * directories, `[…]`/`[!…]` are classes and `{a,b}` alternatives.
 */
function globToRegExpSource(glob: string): string {
  let index = 0;
  const parse = (inAlternative: boolean): string => {
    let source = "";
    while (index < glob.length) {
      const char = glob[index]!;
      if (inAlternative && (char === "," || char === "}")) return source;
      if (char === "*" && glob[index + 1] === "*") {
        const atStart = index === 0 || glob[index - 1] === "/";
        const atEnd = index + 2 === glob.length || glob[index + 2] === "/";
        if (atStart && atEnd) {
          const hasPrefix = index > 0;
          const hasSuffix = index + 2 < glob.length;
          index += hasSuffix ? 3 : 2;
          if (hasPrefix) source = source.slice(0, -1);
          source += hasPrefix
            ? hasSuffix
              ? "(?:/|/.*/)"
              : "/.*"
            : hasSuffix
              ? "(?:/?|.*/)"
              : ".*";
          continue;
        }
      }
      index++;
      if (char === "*") source += "[^/]*";
      else if (char === "?") source += "[^/]";
      else if (char === "\\" && index < glob.length) source += escapeRegExp(glob[index++]!);
      else if (char === "[") {
        const end = glob.indexOf("]", index + 1);
        if (end === -1) {
          source += "\\[";
          continue;
        }
        const body = glob.slice(index, end).replace(/^!/, "^").replaceAll("\\", "\\\\");
        source += `[${body}]`;
        index = end + 1;
      } else if (char === "{") {
        const alternatives = [parse(true)];
        while (glob[index] === ",") {
          index++;
          alternatives.push(parse(true));
        }
        index++;
        source += `(?:${alternatives.join("|")})`;
      } else source += escapeRegExp(char);
    }
    return source;
  };
  return parse(false);
}

function testRegExp(regExp: RegExp, value: string): boolean {
  regExp.lastIndex = 0;
  return regExp.test(value);
}

// Turbopack's `rule_condition_from_webpack_condition`.
function matchesCondition(condition: unknown, input: MatchInput): boolean {
  if (typeof condition === "string") {
    if (!BUILTIN_CONDITIONS.has(condition)) {
      throw new Error(`[vinext] ${JSON.stringify(condition)} is not a valid built-in condition`);
    }
    return input.builtins.has(condition);
  }
  if (condition === null || typeof condition !== "object") return false;
  const item = condition as Record<string, unknown>;
  if ("all" in item) {
    return Array.isArray(item.all) && item.all.every((child) => matchesCondition(child, input));
  }
  if ("any" in item) {
    return Array.isArray(item.any) && item.any.some((child) => matchesCondition(child, input));
  }
  if ("not" in item) return !matchesCondition(item.not, input);

  if (item.path != null) {
    if (item.path instanceof RegExp) {
      if (!testRegExp(item.path, input.relativePath)) return false;
    } else if (typeof item.path !== "string" || !matchesGlob(item.path, input.relativePath)) {
      return false;
    }
  }
  if (item.query != null) {
    if (item.query instanceof RegExp) {
      if (!testRegExp(item.query, input.query)) return false;
    } else if (item.query !== input.query) {
      return false;
    }
  }
  // Only `data:` URL sources have a content type.
  if (item.contentType != null) return false;
  if (item.content instanceof RegExp && !testRegExp(item.content, input.content())) return false;
  return true;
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

type RunOptions = {
  loaders: LoaderEntry[];
  resourcePath: string;
  query: string;
  content: Buffer;
  root: string;
  target: "web" | "node";
  mode: "development" | "production";
  sourceMap: boolean;
};

/**
 * webpack's loader-runner, as Turbopack calls it: pitch the loaders left to
 * right, then run them right to left on the module's source, with the loader
 * context Turbopack provides.
 */
async function runLoaders(
  plugin: Rollup.PluginContext,
  options: RunOptions,
): Promise<{ content: Buffer; map: Rollup.SourceMapInput | null }> {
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
    getDependencies: () => [],
    getContextDependencies: () => [],
    getMissingDependencies: () => [],
    clearDependencies() {},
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
    emitWarning(warning: unknown) {
      plugin.warn(warning instanceof Error ? warning.message : String(warning));
    },
    emitError(error: unknown) {
      errors.push(error);
    },
    getLogger() {
      // Like Turbopack, a logged error fails the module and a logged warning
      // is a build warning.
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

// loader-runner's `runSyncOrAsync`.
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
