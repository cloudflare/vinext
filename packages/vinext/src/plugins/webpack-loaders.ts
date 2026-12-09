/**
 * Runs the webpack loaders a next.config configures, like Next.js 16.4.6:
 *
 * - `turbopack.rules` (Turbopack, the default bundler): a rule applies when
 *   its key glob and its `condition` match the module, its loaders transform
 *   the module's source, `as` renames the module so later rules and the
 *   module type follow the new name, and `type` sets the module type.
 * - The `webpack()` callback's `module.rules` (`next build --webpack`): only
 *   when the config has no Turbopack config, since `next build` with
 *   Turbopack ignores the webpack config (and refuses to build when that is
 *   all the config has; packages/next/src/lib/turbopack-warning.ts).
 *
 * Both run their loader chains through one loader runner
 * (./webpack-loader-runner.ts). The plugin is only added to an environment
 * that has rules.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import MagicString from "magic-string";
import path, { toSlash } from "pathslash";
import { transformWithOxc, type Alias, type Environment, type Plugin, type Rollup } from "vite";
import type { TurbopackRule } from "../config/next-config.js";
import { isForeignNodeModule } from "../utils/package-name.js";
import { escapeRegExp } from "../utils/regex.js";
import {
  parseModuleRecord,
  quotedStringAt,
  SCRIPT_MODULE_ID_RE,
  scriptParserLanguage,
} from "./ast-utils.js";
import { createEmptyAliasPlugin } from "./empty-alias.js";
import { createWasmModuleImportPlugin } from "./wasm-module-import.js";
import {
  createImportModuleEvaluator,
  type ImportModuleEvaluation,
} from "./webpack-import-module.js";
import { createLoaderRunner, type ImportModuleEvaluator } from "./webpack-loader-runner.js";
import { matchWebpackRules, webpackRulesUseIssuer } from "./webpack-module-rules.js";

/** The `webpack()` callback's `module.rules`, from the client and server probes. */
export type WebpackLoaderRules = {
  client: readonly unknown[];
  server: readonly unknown[];
};

type MatchInput = {
  /** Path relative to the project root, with `/` separators and no `./` prefix. */
  relativePath: string;
  query: string;
  content: () => string;
  builtins: ReadonlySet<string>;
  /**
   * The media type of a `data:` URL source. Like Turbopack's
   * `AssetIdent::content_type`, files have none and a rename (`as`) clears it.
   */
  contentType?: string;
};

/**
 * A `data:` URL import as Turbopack makes it a source (turbopack-core
 * resolve/parse.rs `DATA_URI_REMAINDER`, data_uri_source.rs): media type,
 * then an optional `;encoding`, then the payload.
 */
const DATA_URI_RE = /^data:([^;,]*)(?:;([^,]+))?,(.*)$/;
const DATA_URI_ID_PREFIX = "\0vinext-data-uri:";

type DataUriModule = { content: Buffer; contentType: string };

const BUILTIN_CONDITIONS = new Set([
  "browser",
  "foreign",
  "development",
  "production",
  "node",
  "edge-light",
]);

// Turbopack's `ConfiguredModuleType::parse`
// (turbopack/crates/turbopack/src/module_options/module_rule.rs).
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
// use too. `?raw` goes through `turbopack.rules`: Turbopack has no built-in
// `?raw`, so rules match it like any other query.
const VITE_SPECIAL_QUERY_RE = /[?&](?:worker|sharedworker|url)\b/;
// Vite's own query transforms. A `webpack()` rule only takes them over when
// it asks for a query (`resourceQuery`); a bare `{ test: /\.svg$/ }` leaves
// `./icon.svg?raw` to Vite.
const VITE_QUERY_TRANSFORM_RE = /[?&](?:raw|inline|no-inline)\b/;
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

// Extensions Vite's own plugins compile from source, so a `webpack()` loader's
// output for them stays under its id. Any other file a loader produces is
// JavaScript (webpack's default `javascript/auto` module type).
const VITE_SOURCE_EXTENSIONS = new Set([
  ...Object.keys(JS_LANGS),
  ".json",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".styl",
  ".stylus",
  ".pcss",
  ".postcss",
  ".mdx",
]);

export type WebpackLoadersApi = {
  /**
   * Whether a rule made the module another type than its id's extension
   * says, so id-based transforms (MDX) must leave it alone.
   */
  retypedModule(environment: Environment, id: string): boolean;
  /**
   * Whether a rule applies to `file` as `importer` imports it, so its loaders
   * or module type, not vinext's static image import, produce the module
   * (Turbopack matches its loader rules before its static image rules).
   */
  ruleApplies(environment: Environment, file: string, importer: string): boolean;
};

export function createWebpackLoadersPlugin(options: {
  getRoot: () => string;
  getTurbopackRules: () => readonly TurbopackRule[];
  getWebpackRules: () => WebpackLoaderRules;
  getTranspiledPackages: () => readonly string[];
  /** Registers a `type: "asset"` module's file for the client build to emit. */
  onAsset: (id: string, file: string) => void;
  /**
   * The module of a `type: "asset"` module's public URL, as the app's dev
   * server (`"serve"`) or build serves the file.
   */
  loadAssetUrl: (file: string, command: "serve" | "build") => string;
  /**
   * Aliases set to `false` (`turbopack.resolveAlias`), for the modules a
   * loader's `this.importModule` runs.
   */
  getEmptyAliases: () => readonly string[];
}): Plugin & { api: WebpackLoadersApi } {
  // Modules a rule turned into another module type, by environment and id.
  const retypedModules = new Set<string>();
  // `this.importModule` evaluates its request with the same rules (Turbopack
  // runs it in the Node.js evaluation context with the project's module
  // options; webpack in a child compilation of the server compiler). The
  // evaluated modules' own loaders can import modules too, through the same
  // evaluator.
  let importModule: ImportModuleEvaluation | undefined;
  // The app's resolved aliases (next.config, tsconfig `paths`, the `next/*`
  // shims), so the evaluated module resolves its imports like the app does,
  // and its command and base, for asset URLs.
  let aliases: Alias[] = [];
  let command: "serve" | "build" = "serve";
  let base = "/";
  const getEvaluator = (): ImportModuleEvaluator =>
    (importModule ??= createImportModuleEvaluator({
      root: options.getRoot(),
      getAliases: () => aliases,
      getBase: () => base,
      // A build's files don't change: one evaluation environment serves it.
      shouldReuse: () => command === "build",
      getPlugins: () => {
        const root = options.getRoot();
        const turbopackRules = options.getTurbopackRules();
        const rulePlugin =
          turbopackRules.length > 0
            ? createTurbopackLoadPlugin(
                root,
                turbopackRules,
                options.getTranspiledPackages(),
                new Set(),
                // The asset URL plugin below registers the file.
                () => {},
                getEvaluator(),
              )
            : options.getWebpackRules().server.length > 0
              ? createWebpackLoadPlugin(
                  root,
                  options.getWebpackRules().server,
                  new Set(),
                  getEvaluator(),
                )
              : null;
        return [
          // Ahead of Vite's own plugins, as this plugin is in the app (a rule
          // takes a module from Vite's asset, JSON or CSS handling).
          ...(rulePlugin ? [{ ...rulePlugin, enforce: "pre" as const }] : []),
          createImportModuleAssetUrlPlugin(
            (file) => options.loadAssetUrl(file, command),
            options.onAsset,
          ),
          createWasmModuleImportPlugin(),
          createEmptyAliasPlugin(options.getEmptyAliases),
        ];
      },
    })).evaluate;
  // Closes a build's shared evaluation environment when the environment
  // that used it finishes building.
  const importModuleClosePlugin: Plugin = {
    name: "vinext:webpack-loaders:import-module-close",
    async buildEnd() {
      await importModule?.close();
    },
  };
  const webpackRulesFor = (environment: { config: { consumer: string } }) => {
    const rules = options.getWebpackRules();
    return environment.config.consumer === "client" ? rules.client : rules.server;
  };
  const hasRules = () => {
    const webpackRules = options.getWebpackRules();
    return (
      options.getTurbopackRules().length > 0 ||
      webpackRules.client.length > 0 ||
      webpackRules.server.length > 0
    );
  };
  return {
    name: "vinext:webpack-loaders",
    enforce: "pre",
    configResolved(config) {
      aliases = config.resolve.alias;
      command = config.command;
      base = config.base;
    },
    api: {
      retypedModule: (environment, id) =>
        retypedModules.size > 0 && retypedModules.has(`${environment.name}\0${id}`),
      ruleApplies(environment, file, importer) {
        // Called from the static image transform on every image import, and
        // by unit harnesses before the config (or an environment) exists:
        // check for rules before touching either.
        if (!hasRules() || !environment) return false;
        const turbopackRules = options.getTurbopackRules();
        const root = options.getRoot();
        if (turbopackRules.length > 0) {
          return turbopackRuleApplies(
            turbopackRules,
            root,
            file,
            environment,
            options.getTranspiledPackages(),
          );
        }
        const webpackRules = webpackRulesFor(environment);
        if (webpackRules.length === 0) return false;
        return (
          matchWebpackRules(webpackRules, {
            resourcePath: file,
            resourceQuery: "",
            issuers: [stripQuery(importer)],
          }) !== null
        );
      },
    },
    applyToEnvironment(environment) {
      const turbopackRules = options.getTurbopackRules();
      if (turbopackRules.length > 0) {
        return [
          createTurbopackLoadPlugin(
            options.getRoot(),
            turbopackRules,
            options.getTranspiledPackages(),
            retypedModules,
            options.onAsset,
            getEvaluator(),
          ),
          importModuleClosePlugin,
        ];
      }
      const webpackRules = webpackRulesFor(environment);
      if (webpackRules.length === 0) return false;
      return [
        createWebpackLoadPlugin(options.getRoot(), webpackRules, retypedModules, getEvaluator()),
        importModuleClosePlugin,
      ];
    },
  };
}

function createTurbopackLoadPlugin(
  root: string,
  rules: readonly TurbopackRule[],
  transpiledPackages: readonly string[],
  retypedModules: Set<string>,
  onAsset: (id: string, file: string) => void,
  evaluateModule: ImportModuleEvaluator,
): Plugin {
  for (const rule of rules) {
    if (rule.type !== null && !MODULE_TYPES.includes(rule.type)) {
      throw new Error(
        `Unknown module type: ${JSON.stringify(rule.type)}. Valid types are: ${MODULE_TYPES.join(", ")}`,
      );
    }
  }
  const runner = createLoaderRunner(root, { evaluateModule });
  // `data:` URL imports a rule applies to, by virtual id. Only rules with a
  // `contentType` condition can tell data URLs apart, so only they need it.
  const dataUris = rules.some((rule) => conditionUsesContentType(rule.condition))
    ? new Map<string, DataUriModule>()
    : null;

  return {
    name: "vinext:webpack-loaders:turbopack-rules",
    ...(dataUris && {
      // Turbopack resolves `import x from "data:text/plain,..."` to a source
      // named `data:<hash>` in the importer's directory, with the media type
      // as its content type, and runs it through the rules like a file
      // (turbopack-core resolve/mod.rs `Request::DataUri`). Vite leaves data
      // URL imports to the runtime (Node and browsers only run JavaScript
      // ones), so the specifiers a rule applies to are pointed at a virtual
      // module, which `load` runs the rules on.
      transform: {
        filter: { id: { include: SCRIPT_MODULE_ID_RE, exclude: /^\0/ }, code: "data:" },
        handler(code, id) {
          const lang = scriptParserLanguage(id);
          const record = lang && parseModuleRecord(code, lang);
          if (!record) return null;
          // Static sources carry their value; a dynamic import's is read
          // from its span (a literal, or nothing to rewrite).
          const spans: Array<{ start: number; end: number; value?: string }> = [
            ...record.staticImports.map((entry) => entry.moduleRequest),
            ...record.staticExports.flatMap((entry) =>
              entry.entries.flatMap((item) => (item.moduleRequest ? [item.moduleRequest] : [])),
            ),
            ...record.dynamicImports.map((entry) => entry.moduleRequest),
          ];
          const importerDir = path.dirname(stripQuery(id));
          const builtinsFor = (file: string) =>
            ruleBuiltins(this.environment, file, transpiledPackages);
          let output: MagicString | undefined;
          const seen = new Set<number>();
          for (const span of spans) {
            if (seen.has(span.start)) continue;
            seen.add(span.start);
            const specifier = span.value ?? quotedStringAt(code, span);
            if (specifier === null || !specifier.startsWith("data:")) continue;
            const parsed = DATA_URI_RE.exec(specifier);
            if (!parsed) continue;
            const [, mediaType = "", encoding = "", data = ""] = parsed;
            const file = path.join(
              importerDir,
              `data:${createHash("sha256").update(specifier).digest("hex").slice(0, 12)}`,
            );
            const contentType = mediaType.split(";")[0]!;
            // Decoded on demand: an import no rule applies to keeps its
            // runtime meaning, whatever its encoding.
            let decoded: Buffer | undefined;
            const content = () => (decoded ??= decodeDataUri(encoding, data, specifier));
            let text: string | undefined;
            const input: MatchInput = {
              relativePath: toSlash(path.relative(root, file)),
              query: "",
              content: () => (text ??= content().toString("utf8")),
              builtins: builtinsFor(file),
              contentType,
            };
            if (!rules.some((rule) => ruleHasEffect(rule) && matchesRule(rule, input))) continue;
            const virtualId = DATA_URI_ID_PREFIX + file;
            dataUris.set(virtualId, { content: content(), contentType });
            output ??= new MagicString(code);
            output.overwrite(span.start, span.end, JSON.stringify(virtualId));
          }
          if (!output) return null;
          return { code: output.toString(), map: output.generateMap({ hires: "boundary" }) };
        },
      },
      resolveId: {
        filter: { id: new RegExp(`^${escapeRegExp(DATA_URI_ID_PREFIX)}`) },
        handler: (id) => (dataUris.has(id) ? id : null),
      },
    }),
    load: {
      filter: {
        id: dataUris
          ? {
              include: [ruleIdFilter(rules), new RegExp(`^${escapeRegExp(DATA_URI_ID_PREFIX)}`)],
              exclude: new RegExp(`^\\0(?!${escapeRegExp(DATA_URI_ID_PREFIX.slice(1))})`),
            }
          : { include: ruleIdFilter(rules), exclude: /^\0/ },
      },
      async handler(id) {
        const retypedKey = `${this.environment.name}\0${id}`;
        retypedModules.delete(retypedKey);
        const dataUri = id.startsWith(DATA_URI_ID_PREFIX) ? dataUris?.get(id) : undefined;
        if (id.startsWith(DATA_URI_ID_PREFIX) && !dataUri) return null;
        if (VITE_SPECIAL_QUERY_RE.test(id)) return null;
        const sourceId = dataUri ? id.slice(DATA_URI_ID_PREFIX.length) : id;
        const queryIndex = dataUri ? -1 : sourceId.search(/[?#]/);
        const file = queryIndex === -1 ? sourceId : sourceId.slice(0, queryIndex);
        if (!path.isAbsolute(file)) return null;
        const query = queryIndex === -1 ? "" : requestQuery(sourceId.slice(queryIndex));

        let content: Buffer;
        if (dataUri) {
          content = dataUri.content;
        } else {
          try {
            content = await fs.promises.readFile(file);
          } catch (error) {
            if (isMissingFileError(error)) return null;
            throw error;
          }
        }

        const environment = this.environment;
        const isBrowser = environment.config.consumer === "client";
        const mode = environment.mode === "dev" ? "development" : "production";
        const builtins = ruleBuiltins(environment, file, transpiledPackages);

        let relativePath = toSlash(path.relative(root, file));
        let contentType = dataUri?.contentType;
        let map: Rollup.SourceMapInput | undefined;
        let ran = false;
        let moduleType: string | null = null;
        const processed = new Set<number>();

        // Turbopack's process_default (turbopack/crates/turbopack/src/lib.rs):
        // apply every matching rule in order. A rule with `as` changes the
        // module's ident, so the rules are matched again against the new
        // name, without the rules already applied.
        restart: for (;;) {
          const passContent = content;
          let passText: string | undefined;
          const input: MatchInput = {
            relativePath,
            query,
            content: () => (passText ??= passContent.toString("utf8")),
            builtins,
            contentType,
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
            const result = await runner.run(this, {
              items: rule.loaders,
              resourcePath: path.resolve(root, relativePath),
              resourceFile: file,
              resourceDir: path.dirname(file),
              query,
              content,
              target: isBrowser ? "web" : "node",
              mode,
              sourceMap: environment.mode === "dev" || Boolean(environment.config.build.sourcemap),
            });
            content = result.content;
            map = result.map ?? undefined;
            ran = true;
            // A rename restarts the matching first, so the rule's own `type`
            // never applies: the new name picks the module type. Turbopack's
            // `AssetIdent::rename_as` replaces every `*` unconditionally, so
            // `as: "*.css"` on `a.module.css` gives `a.module.css.css` there too.
            const renamed = rule.as?.replaceAll("*", relativePath);
            if (renamed && renamed !== relativePath) {
              relativePath = renamed;
              // `AssetIdent::rename_as` also drops the content type, so a
              // renamed data URL no longer matches `contentType` conditions.
              contentType = undefined;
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
        if (dataUri && moduleType === "asset") {
          // vinext emits assets from their file on disk (static image
          // pipeline); a data URL has none.
          throw new Error(
            `[vinext] a \`type: "asset"\` rule can't apply to a data: URL import (${path.relative(root, file)})`,
          );
        }
        const typed = moduleType && typedModule(moduleType, content, file);
        if (typed) {
          retypedModules.add(retypedKey);
          if (moduleType === "asset") {
            if (ran) {
              // Assets go through vinext's static image pipeline, which
              // emits the file on disk.
              this.warn(
                `[vinext] ${path.relative(root, file)}: a \`type: "asset"\` rule emits the file ` +
                  "on disk, not the output of the loaders before it.",
              );
            }
            onAsset(id, file);
          }
          return typed;
        }
        if (!ran) {
          if (!dataUri) return null;
          // The import was pointed here because a rule matched; the rule's
          // module type (`css`, `wasm`, `node`) has no data URL handoff.
          throw new Error(
            `[vinext] the \`type: ${JSON.stringify(moduleType)}\` rule matching ${path.relative(root, file)} ` +
              "is not supported for data: URL imports",
          );
        }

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
        // Known limitation: `as: "*.css"` from a non-style extension keeps the
        // original id, so Vite's CSS pipeline doesn't see the output.
        // Preprocessor ids (`.scss`, `.less`) are already CSS to Vite.
        return { code, map };
      },
    },
  };
}

const IMPORT_MODULE_ASSET_PREFIX = "\0vinext-import-module-asset:";
const IMAGE_URL_QUERY = "?vinext-image-url";

/**
 * `type: "asset"` modules inside a loader's `this.importModule`: their URL is
 * the one the app serves the file under (in a build, the file the client
 * build emits, registered through `onAsset`), as webpack's importModule makes
 * asset URLs with the compilation's `publicPath`/`baseUri`. The evaluation's
 * own environment serves nothing.
 */
function createImportModuleAssetUrlPlugin(
  loadAssetUrl: (file: string) => string,
  onAsset: (id: string, file: string) => void,
): Plugin {
  return {
    name: "vinext:import-module-asset-url",
    enforce: "pre",
    resolveId: {
      filter: { id: new RegExp(`${escapeRegExp(IMAGE_URL_QUERY)}$`) },
      handler(source) {
        return `${IMPORT_MODULE_ASSET_PREFIX}${source.slice(0, -IMAGE_URL_QUERY.length)}`;
      },
    },
    load: {
      filter: { id: new RegExp(`^${escapeRegExp(IMPORT_MODULE_ASSET_PREFIX)}`) },
      handler(id) {
        const file = id.slice(IMPORT_MODULE_ASSET_PREFIX.length);
        // Keyed by this module's id, which no app module shares.
        onAsset(id, file);
        return loadAssetUrl(file);
      },
    },
  };
}

/**
 * The `webpack()` callback's rules for one environment. They are matched by
 * absolute path, query and importer, and their loader output is the module.
 */
function createWebpackLoadPlugin(
  root: string,
  rules: readonly unknown[],
  retypedModules: Set<string>,
  evaluateModule: ImportModuleEvaluator,
): Plugin {
  const runner = createLoaderRunner(root, { evaluateModule });
  // Importers by module path, for `issuer` conditions. Only tracked when a
  // rule has one, since it needs a resolve per import.
  const importers = webpackRulesUseIssuer(rules) ? new Map<string, Set<string>>() : null;

  return {
    name: "vinext:webpack-loaders:webpack-rules",
    ...(importers && {
      resolveId: {
        async handler(source, importer, resolveOptions) {
          if (!importer || source.startsWith("\0")) return null;
          const resolved = await this.resolve(source, importer, {
            ...resolveOptions,
            skipSelf: true,
          });
          if (!resolved || resolved.external) return resolved;
          const file = stripQuery(resolved.id);
          let set = importers.get(file);
          if (!set) importers.set(file, (set = new Set()));
          set.add(stripQuery(importer));
          return resolved;
        },
      },
    }),
    load: {
      filter: { id: { exclude: /^\0/ } },
      async handler(id) {
        const retypedKey = `${this.environment.name}\0${id}`;
        retypedModules.delete(retypedKey);
        if (VITE_SPECIAL_QUERY_RE.test(id)) return null;
        const queryIndex = id.search(/[?#]/);
        const file = queryIndex === -1 ? id : id.slice(0, queryIndex);
        if (!path.isAbsolute(file)) return null;
        const query = queryIndex === -1 ? "" : requestQuery(id.slice(queryIndex));
        // Importers seen by resolveId, plus the ones the module graph already
        // has (an earlier plugin may have resolved the import).
        const issuers = importers
          ? [
              ...new Set([
                ...(importers.get(file) ?? []),
                ...(this.getModuleInfo(id)?.importers ?? []).map(stripQuery),
              ]),
            ]
          : [];
        const match = matchWebpackRules(rules, {
          resourcePath: file,
          resourceQuery: query,
          issuers,
        });
        if (!match) return null;
        if (VITE_QUERY_TRANSFORM_RE.test(query) && !match.matchedResourceQuery) return null;

        let content: Buffer;
        try {
          content = await fs.promises.readFile(file);
        } catch (error) {
          if (isMissingFileError(error)) return null;
          throw error;
        }
        const environment = this.environment;
        const result = await runner.run(this, {
          items: match.items,
          resourcePath: file,
          resourceDir: path.dirname(file),
          query,
          content,
          target: environment.config.consumer === "client" ? "web" : "node",
          mode: environment.mode === "dev" ? "development" : "production",
          sourceMap: environment.mode === "dev" || Boolean(environment.config.build.sourcemap),
        });
        const code = result.content.toString("utf8");
        const map = result.map ?? undefined;
        if (VITE_SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase())) return { code, map };
        // webpack makes any other loader output a JavaScript module (an SVG
        // through SVGR, a text file through a raw loader).
        const compiled = await transformWithOxc(code, file, {
          lang: "jsx",
          jsx: { runtime: "automatic" },
          sourcemap: true,
        });
        retypedModules.add(retypedKey);
        return { code: compiled.code, map: compiled.map, moduleType: "js" };
      },
    },
  };
}

// A missing file is not this plugin's to load: another plugin may serve the
// id, or Vite's own loader reports it. Any other read error is surfaced, so a
// file the rules match is never loaded without its loaders.
function isMissingFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR";
}

function ruleBuiltins(
  environment: Environment,
  file: string,
  transpiledPackages: readonly string[],
): Set<string> {
  // Edge routes share the Node server environment (vinext has no separate
  // edge bundle), so they get `node`, never `edge-light`.
  return new Set([
    environment.config.consumer === "client" ? "browser" : "node",
    environment.mode === "dev" ? "development" : "production",
    ...(isForeignNodeModule(file, transpiledPackages) ? ["foreign"] : []),
  ]);
}

function turbopackRuleApplies(
  rules: readonly TurbopackRule[],
  root: string,
  file: string,
  environment: Environment,
  transpiledPackages: readonly string[],
): boolean {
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
 * Turbopack's `ConfiguredModuleType::into_effect`. `ecmascript` and
 * `typescript` are compiled by the caller.
 *
 * Known limitation: `css`, `css-module`, `wasm` and `node` return null, so the
 * file keeps Vite's handling for its extension. Turbopack would make a CSS
 * (module), WebAssembly or native addon module of any file; vinext has no
 * virtual-id handoff into those Vite pipelines yet (`vinext check` says so).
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
      // turbopack-ecmascript/src/bytes_source_transform.rs: a Uint8Array.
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

function stripQuery(id: string): string {
  const queryIndex = id.search(/[?#]/);
  return queryIndex === -1 ? id : id.slice(0, queryIndex);
}

/**
 * The part of an id every rule key could match: what follows the key's last
 * wildcard. Keys ending in a wildcard (`*`) can match any id.
 */
function ruleIdFilter(rules: readonly TurbopackRule[]): RegExp {
  const suffixes = new Set<string>();
  for (const rule of rules) {
    // Only data URL sources have a content type; files never match.
    if (conditionRequiresContentType(rule.condition)) continue;
    const suffix = /[^*?[\]{}]*$/.exec(rule.glob)?.[0] ?? "";
    if (suffix === "") return /^/;
    suffixes.add(escapeRegExp(suffix));
  }
  if (suffixes.size === 0) return /(?!)/;
  return new RegExp(`(?:${[...suffixes].join("|")})(?:[?#]|$)`);
}

/** Whether a condition can only hold for a source with a content type. */
function conditionRequiresContentType(condition: unknown): boolean {
  if (condition === null || typeof condition !== "object") return false;
  const item = condition as Record<string, unknown>;
  if ("all" in item) {
    return Array.isArray(item.all) && item.all.some(conditionRequiresContentType);
  }
  if ("any" in item) {
    return (
      Array.isArray(item.any) && item.any.length > 0 && item.any.every(conditionRequiresContentType)
    );
  }
  if ("not" in item) return false;
  return item.contentType != null;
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
  const regExp = globRegExp(glob);
  if (!glob.includes("/")) return regExp.test(path.basename(relativePath));
  const request = relativePath.startsWith("../") ? relativePath : `./${relativePath}`;
  return regExp.test(glob.startsWith("./") || glob.startsWith("../") ? request : relativePath);
}

const GLOB_CACHE = new Map<string, RegExp>();

function globRegExp(glob: string): RegExp {
  let regExp = GLOB_CACHE.get(glob);
  if (!regExp) {
    regExp = new RegExp(`^${globToRegExpSource(glob)}$`);
    GLOB_CACHE.set(glob, regExp);
  }
  return regExp;
}

/** Whether a rule does anything to a module it matches. */
function ruleHasEffect(rule: TurbopackRule): boolean {
  return rule.loaders.length > 0 || rule.type !== null;
}

/** Whether a rule condition (or a nested one) tests the content type. */
function conditionUsesContentType(condition: unknown): boolean {
  if (condition === null || typeof condition !== "object") return false;
  const item = condition as Record<string, unknown>;
  if (item.contentType != null) return true;
  const children = [
    ...(Array.isArray(item.all) ? item.all : []),
    ...(Array.isArray(item.any) ? item.any : []),
    ...("not" in item ? [item.not] : []),
  ];
  return children.some(conditionUsesContentType);
}

/**
 * A data URL's payload, like `DataUriSource::content`: base64, or
 * percent-encoded text without an encoding. Any other encoding fails.
 */
function decodeDataUri(encoding: string, data: string, specifier: string): Buffer {
  if (encoding === "base64") return Buffer.from(data, "base64");
  if (encoding !== "") {
    throw new Error(`[vinext] Unsupported data URL encoding "${encoding}" in ${specifier}`);
  }
  try {
    return Buffer.from(decodeURIComponent(data), "utf8");
  } catch (error) {
    throw new Error(`[vinext] Malformed data URL ${specifier}`, { cause: error });
  }
}

/**
 * Turbopack's glob syntax (turbo-tasks-fs globset.rs) as a regular
 * expression: `*` is `[^/]*` (dotfiles included), `?` is `[^/]`, `**` spans
 * directories, `[…]`/`[!…]` are classes and `{a,b}` alternatives. Not
 * `path.matchesGlob`: it skips dotfiles and needs Node 22.5.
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

// Turbopack's `rule_condition_from_webpack_condition`
// (crates/next-core/src/next_shared/webpack_rules/mod.rs).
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
  // Only `data:` URL sources have a content type (rule_condition.rs
  // `ContentTypeGlob` / `ContentTypeEsRegex`); a file never matches.
  if (item.contentType != null) {
    if (input.contentType === undefined) return false;
    if (item.contentType instanceof RegExp) {
      if (!testRegExp(item.contentType, input.contentType)) return false;
    } else if (
      typeof item.contentType !== "string" ||
      !globRegExp(item.contentType).test(input.contentType)
    ) {
      return false;
    }
  }
  if (item.content instanceof RegExp && !testRegExp(item.content, input.content())) return false;
  return true;
}
