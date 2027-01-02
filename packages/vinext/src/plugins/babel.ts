/**
 * Runs a project's Babel config over the app's own source files, before
 * Vite's transforms, the way Next.js does with Turbopack.
 *
 * Ported from Next.js: crates/next-core/src/next_shared/webpack_rules/babel.rs
 * https://github.com/vercel/next.js/blob/canary/crates/next-core/src/next_shared/webpack_rules/babel.rs
 * and packages/next/src/build/babel/loader/get-config.ts.
 *
 * Turbopack looks for a Babel config file in the project root only, and when
 * it finds one, runs Babel over every JS/TS module that isn't foreign code
 * (`node_modules`, less `transpilePackages`). Babel runs in "standalone"
 * mode: Next's `next/babel` preset then only enables syntax plugins, and SWC
 * still does the JSX, TypeScript, downleveling and Next.js transforms after
 * it. Here, Vite's own pipeline plays SWC's part, and in dev the dependency
 * optimizer gets the same pass for `transpilePackages`.
 * `experimental.turbopackUseBuiltinBabel: false` turns it off.
 *
 * Like Next's loader, this reads the config file itself and hands Babel only
 * its `plugins`, `presets`, `env` and `target` (get-config.ts
 * `getCustomBabelConfig` and `getFreshConfig`), with `babelrc: false`. Babel
 * still finds a root `babel.config.*` on its own, as it does under Next, and
 * as there the options are resolved once per file extension, against the
 * placeholder file name `basename.<ext>`, before each file is transformed
 * with its real name (`updateBabelConfigWithFileDetails`).
 *
 * Next.js bundles Babel. vinext loads the project's `@babel/core` (an optional
 * peer dependency), and asks for it when a config is found without it.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path, { toSlash } from "pathslash";
import type { DevEnvironment, Plugin } from "vite";
import { canAnalyzeRouteSource } from "../build/report.js";
import type { ResolvedNextConfig } from "../config/next-config.js";
import { isForeignNodeModule } from "../utils/package-name.js";
import { isPathInside, stripViteModuleQuery } from "../utils/path.js";
import { detectPackageManager } from "../utils/project.js";
import { isServerEnvironment } from "./environment.js";
import { createTransformCache } from "./transform-cache.js";

/**
 * The files Turbopack checks, in its order (babel.rs `BABEL_CONFIG_FILES`).
 * A `babel` key in package.json isn't read, as in Turbopack.
 */
const BABEL_CONFIG_FILES = [
  ".babelrc",
  ".babelrc.json",
  ".babelrc.js",
  ".babelrc.mjs",
  ".babelrc.cjs",
  "babel.config.js",
  "babel.config.json",
  "babel.config.mjs",
  "babel.config.cjs",
] as const;

// Turbopack's rule glob: `*.{js,jsx,ts,tsx,cjs,mjs,mts,cts}`, on the path
// before the first `?` or `#` (where `stripViteModuleQuery` cuts), so a query
// value like `style.css?tag=.js` doesn't make a stylesheet a script.
const BABEL_SOURCE_RE = /^[^?#]*\.(?:[cm]?[jt]s|[jt]sx)(?:[?#]|$)/;

// `?raw`, `?url` and worker imports load as wrappers Vite generates: leave
// them to Vite. Only the bare flags, as vite:asset (`rawRE`, `urlRE`) and
// vite:worker (`workerOrSharedWorkerRE`) match them: `?raw=false` loads the
// module itself.
const SPECIAL_QUERY_RE = /[?&](?:worker|sharedworker|raw|url)(?:&|$)/;

// get-config.ts: the config files Next's loader can read, and how. `.cjs` is
// read too, since `vinext init` renames a CommonJS `.js` config to it when it
// adds `"type": "module"`, which Next never does.
const JSON_CONFIG_RE = /\.(json|babelrc)$/;
const JS_CONFIG_RE = /\.c?js$/;

/**
 * The loader target Turbopack gives Babel (webpack_rules/mod.rs): `node` for
 * Node.js server code, `web` otherwise.
 */
type BabelTarget = "node" | "web";

/**
 * The caller Next.js's Babel loader passes in standalone mode
 * (get-config.ts `baseCaller`), so presets and config functions that ask
 * `api.caller()` see the same values. `next/babel` reads `transformMode`.
 */
function babelCaller(target: BabelTarget) {
  return {
    name: "next-babel-turbo-loader",
    supportsStaticESM: true,
    supportsDynamicImport: true,
    target,
    supportsTopLevelAwait: true,
    transformMode: "standalone",
  };
}

function environmentTarget(environment: Parameters<typeof isServerEnvironment>[0]): BabelTarget {
  return isServerEnvironment(environment) ? "node" : "web";
}

type CustomBabelConfig = {
  plugins?: unknown;
  presets?: unknown;
  env?: unknown;
  target?: unknown;
};

/** The options Next's standalone loader builds from a custom config. */
function standaloneOptions(customConfig: CustomBabelConfig | undefined): Record<string, unknown> {
  const options: Record<string, unknown> = {
    plugins: customConfig?.plugins || [],
  };
  // Babel rejects keys set to undefined.
  if (customConfig?.target !== undefined) options.target = customConfig.target;
  if (customConfig?.env !== undefined) options.env = customConfig.env;
  // Next forwards presets only when truthy (`if (customConfig?.presets)`).
  if (customConfig?.presets) options.presets = customConfig.presets;
  return options;
}

type BabelSourceMap = {
  version: number;
  file?: string;
  sources: string[];
  sourcesContent?: string[];
  names: string[];
  mappings: string;
};

type BabelTransformResult = { code?: string | null; map?: BabelSourceMap | null } | null;

type BabelPluginResult = { code: string; map: BabelSourceMap | null } | null;

type BabelCore = {
  loadOptions(options: Record<string, unknown>): Record<string, unknown> | null;
  transformAsync(code: string, options: Record<string, unknown>): Promise<BabelTransformResult>;
};

type Json5 = { parse(text: string): unknown };

type BabelConfigPluginOptions = {
  getNextConfig: () =>
    | Pick<ResolvedNextConfig, "turbopackUseBuiltinBabel" | "turbopackTranspilePackages">
    | undefined;
  /** vinext's own compiled runtime, which is never handed to the app's Babel config. */
  vinextRuntimeDir?: string;
  /** Resolves `@babel/core` from the project root; returns null when it isn't installed. */
  resolveBabelCore?: (root: string) => string | null;
  /**
   * Whether vinext reads this file's exports or segment config from its
   * source (pages, App Router page/layout/default/route files, middleware).
   */
  isRouteFile?: (filename: string) => boolean | Promise<boolean>;
};

/** The project's Babel config file, as Turbopack finds it: in the root only. */
export function findBabelConfigFile(root: string): string | null {
  for (const name of BABEL_CONFIG_FILES) {
    const file = path.join(root, name);
    try {
      if (fs.statSync(file).isFile()) return toSlash(file);
    } catch {
      // Not there: try the next name.
    }
  }
  return null;
}

/**
 * A hash of what the dev optimizer's Babel pass depends on, the Babel config
 * files in the root, `transpilePackages` and the env name Babel picks a
 * config's `env` block by, for its cache key: Vite hashes only the names of
 * `optimizeDeps` plugins into it.
 */
function optimizerPassHash(root: string, transpilePackages: readonly string[]): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify([...transpilePackages].sort())).update("\0");
  // Babel's default `envName` (@babel/core `getEnv`), as no `envName` is passed.
  hash.update(process.env.BABEL_ENV || process.env.NODE_ENV || "development").update("\0");
  for (const name of BABEL_CONFIG_FILES) {
    try {
      const content = fs.readFileSync(path.join(root, name));
      hash.update(`${name}\0`).update(content).update("\0");
    } catch {
      // Not there.
    }
  }
  return hash.digest("hex").slice(0, 16);
}

/**
 * Reads the config file as Next's loader does (get-config.ts
 * `getCustomBabelConfig`): JSON5 for `.babelrc` and `.json`, `require` for
 * `.js` (and `.cjs`). JSON5 is the parser `@babel/core` itself reads `.babelrc` with.
 */
function readCustomBabelConfig(configFile: string, babelCorePath: string): CustomBabelConfig {
  if (JSON_CONFIG_RE.test(configFile)) {
    const json5 = createRequire(babelCorePath)("json5") as Json5;
    return json5.parse(fs.readFileSync(configFile, "utf8")) as CustomBabelConfig;
  }
  const requireConfig = createRequire(configFile);
  const resolved = requireConfig.resolve(configFile);
  // Pick up edits in dev, as Babel does for the config files it loads.
  delete requireConfig.cache[resolved];
  return requireConfig(resolved) as CustomBabelConfig;
}

function resolveProjectBabelCore(root: string): string | null {
  try {
    return createRequire(path.join(root, "package.json")).resolve("@babel/core");
  } catch {
    return null;
  }
}

export type BabelConfigPluginApi = {
  /** Whether the project's Babel config transforms the app's files. */
  isActive(): boolean;
  /**
   * The same Babel pass for a production worker bundle, which Vite builds
   * with its own plugin container from `worker.plugins`.
   */
  createWorkerPlugin(): Plugin;
};

export function createBabelConfigPlugin(
  options: BabelConfigPluginOptions,
): Plugin<BabelConfigPluginApi> {
  const resolveBabelCore = options.resolveBabelCore ?? resolveProjectBabelCore;
  let root = "";
  let configFile: string | null = null;
  let babelCorePath: string | null = null;
  let babelCore: Promise<BabelCore> | null = null;
  let transpilePackages: readonly string[] = [];
  // The options resolved from the config file, per file extension and target,
  // as Next's loader caches them (get-config.ts `getCacheKey`).
  let customConfig: {
    mtimeMs: number;
    options: Record<string, unknown>;
    resolved: Map<string, Promise<Record<string, unknown> | null>>;
  } | null = null;
  // A build feeds the same module through the transforms of several passes
  // and environments; Babel's output only depends on the source and target.
  let buildCache: ReturnType<
    typeof createTransformCache<BabelTarget, Promise<BabelPluginResult>>
  > | null = null;

  function loadBabelCore(): Promise<BabelCore> {
    babelCore ??= import(pathToFileURL(babelCorePath!).href).then(
      (mod: { default?: BabelCore } & BabelCore) => mod.default ?? mod,
    );
    return babelCore;
  }

  /**
   * The Babel options for files with this extension and target, resolved
   * against `basename.<ext>` as in get-config.ts `getFreshConfig`, so a root
   * `babel.config.*`'s `ignore`, `only` and `overrides` see that placeholder,
   * not each file's own path. Null when they leave the placeholder out.
   */
  function loadResolvedOptions(
    file: string,
    fileExt: string,
    target: BabelTarget,
  ): Promise<Record<string, unknown> | null> {
    const { mtimeMs } = fs.statSync(file);
    if (customConfig?.mtimeMs !== mtimeMs) {
      customConfig = {
        mtimeMs,
        options: standaloneOptions(readCustomBabelConfig(file, babelCorePath!)),
        resolved: new Map(),
      };
    }
    const key = `${fileExt}\0${target}`;
    const cache = customConfig.resolved;
    let resolved = cache.get(key);
    if (!resolved) {
      const placeholder = `basename.${fileExt}`;
      const standalone = customConfig.options;
      // Synchronously, as get-config.ts calls `loadOptions`: a root
      // babel.config.* that only loads asynchronously (top-level await, or
      // ESM without require(esm)) fails as it does under Next.
      const loading = loadBabelCore().then((babel) =>
        babel.loadOptions({
          ...standalone,
          babelrc: false,
          cloneInputAst: false,
          cwd: root,
          root,
          filename: placeholder,
          sourceFileName: placeholder,
          sourceMaps: true,
          caller: babelCaller(target),
        }),
      );
      // Don't keep a failed load: the next transform reports it again.
      loading.catch(() => {
        if (cache.get(key) === loading) cache.delete(key);
      });
      cache.set(key, loading);
      resolved = loading;
    }
    return resolved;
  }

  /** Whether a module gets the project's Babel config. */
  function isEligible(filename: string): boolean {
    if (!path.isAbsolute(filename)) return false;
    // Next's loader never processes declaration files (loader/index.ts).
    if (filename.endsWith(".d.ts")) return false;
    // Turbopack never runs Babel over foreign code.
    if (isForeignNodeModule(filename, transpilePackages)) return false;
    // Workspace links resolve vinext's runtime outside node_modules.
    return !(options.vinextRuntimeDir && isPathInside(options.vinextRuntimeDir, filename));
  }

  function transformWithBabel(
    code: string,
    filename: string,
    target: BabelTarget,
  ): Promise<BabelPluginResult> {
    const currentConfigFile = configFile!;
    const run = async (): Promise<BabelPluginResult> => {
      const fileExt = path.extname(filename).slice(1) || "unknown";
      const resolved = await loadResolvedOptions(currentConfigFile, fileExt, target);
      // A root babel.config.*'s `ignore`/`only` left the placeholder out.
      if (!resolved) return null;
      const babel = await loadBabelCore();
      // The resolved options carry `configFile: false`, so Babel doesn't look
      // up the root config again for the real file name.
      const result = await babel.transformAsync(code, {
        ...resolved,
        filename,
        sourceFileName: filename,
      });
      if (result?.code == null) return null;
      return { code: result.code, map: result.map ?? null };
    };
    return buildCache ? buildCache(filename, code, target, run) : run();
  }

  /** Whether a Babel config will be used, before `configResolved` has run. */
  function willUseBabel(configRoot: string): boolean {
    if (options.getNextConfig()?.turbopackUseBuiltinBabel === false) return false;
    return findBabelConfigFile(configRoot) !== null;
  }

  /**
   * The config file Turbopack would pick in the root, checked as Next's loader
   * checks it, or null when there is none.
   */
  function selectConfigFile(): string | null {
    const found = findBabelConfigFile(root);
    if (!found) return null;
    if (!JSON_CONFIG_RE.test(found) && !JS_CONFIG_RE.test(found)) {
      // Next's loader fails every module with an .mjs config (get-config.ts).
      throw new Error(
        `[vinext] Found a Babel config at ${path.basename(found)}, but the Next.js Babel loader ` +
          "does not support .mjs config files.",
      );
    }

    babelCorePath = resolveBabelCore(root);
    if (!babelCorePath) {
      throw new Error(
        `[vinext] Found a Babel config at ${path.basename(found)}, but @babel/core is not installed.\n` +
          `Next.js runs this config over your app's files. To do the same, run: ` +
          `${detectPackageManager(root)} "@babel/core@^7.22.0"\n` +
          "To build without it, set `experimental.turbopackUseBuiltinBabel: false` in your next.config.",
      );
    }
    return found;
  }

  let configRoot = "";

  return {
    name: "vinext:babel",
    enforce: "pre",
    api: {
      isActive: () => configFile !== null,
      createWorkerPlugin: () => ({
        name: "vinext:babel-worker",
        enforce: "pre",
        transform: {
          filter: { id: { include: BABEL_SOURCE_RE, exclude: [/^\0/, SPECIAL_QUERY_RE] } },
          handler(code, id) {
            if (!configFile) return null;
            const filename = toSlash(stripViteModuleQuery(id));
            if (!isEligible(filename)) return null;
            // Vite reuses a worker bundle in build --watch until one of its
            // watch files changes.
            this.addWatchFile(configFile);
            // Workers run in the browser.
            return transformWithBabel(code, filename, "web");
          },
        },
      }),
    },
    // `vite preview` serves a finished build and transforms nothing.
    apply: (_config, env) => env.isPreview !== true,

    // After every other plugin's config hook, so a root a later plugin sets
    // is the one the optimizer pass looks for a Babel config in.
    config: {
      order: "post",
      handler(config) {
        configRoot = path.resolve(config.root ?? process.cwd());
      },
    },

    // After every other plugin's configEnvironment hook, so the optimizer
    // pass gets the caller target of the environment's final consumer.
    configEnvironment: {
      order: "post",
      handler(name, config) {
        if (!willUseBabel(configRoot)) return;
        // Dev prebundles dependencies in its own Rolldown pipeline, outside
        // Vite's plugins: give `transpilePackages` the same Babel pass there.
        const target = environmentTarget({ name, config: { consumer: config.consumer } });
        const passHash = optimizerPassHash(
          configRoot,
          options.getNextConfig()?.turbopackTranspilePackages ?? [],
        );
        config.optimizeDeps ??= {};
        config.optimizeDeps.rolldownOptions ??= {};
        const configuredPlugins = config.optimizeDeps.rolldownOptions.plugins;
        config.optimizeDeps.rolldownOptions.plugins = [
          // Babel is the first syntax transform here too, as `enforce: "pre"`
          // makes it in Vite's pipeline: ahead of the configured optimizer
          // plugins, by its place and `order: "pre"`.
          {
            // The hash in the name makes Vite prebundle again when the config
            // or `transpilePackages` change.
            name: `vinext:babel-optimize-deps:${passHash}`,
            transform: {
              order: "pre",
              filter: { id: { include: BABEL_SOURCE_RE, exclude: /^\0/ } },
              handler(code: string, id: string) {
                if (!configFile) return null;
                const filename = toSlash(stripViteModuleQuery(id));
                // `transpilePackages` and linked packages, whose real path is
                // outside node_modules: the same files as Vite's own pipeline.
                if (!isEligible(filename)) return null;
                return transformWithBabel(code, filename, target);
              },
            },
          },
          ...(Array.isArray(configuredPlugins)
            ? configuredPlugins
            : configuredPlugins
              ? [configuredPlugins]
              : []),
        ];
      },
    },

    configResolved(config) {
      root = toSlash(config.root);
      configFile = null;
      babelCore = null;
      customConfig = null;
      buildCache = config.command === "build" ? createTransformCache() : null;

      const nextConfig = options.getNextConfig();
      if (nextConfig?.turbopackUseBuiltinBabel === false) return;
      transpilePackages = nextConfig?.turbopackTranspilePackages ?? [];

      configFile = selectConfigFile();
      if (configFile) {
        config.logger.info(`[vinext] Using external babel configuration from ${configFile}`);
      }
    },

    watchChange(id, change) {
      if (!configFile || toSlash(id) !== configFile) return;
      // `build --watch` keeps the build cache across rebuilds: drop the output
      // of the old config.
      if (buildCache) buildCache = createTransformCache();
      // Read the config again on its next use, whatever its mtime says.
      customConfig = null;
      // A deleted config no longer applies, but one it took precedence over
      // still does. Adding one needs a restart.
      if (change.event === "delete") configFile = selectConfigFile();
    },

    transform: {
      filter: { id: { include: BABEL_SOURCE_RE, exclude: [/^\0/, SPECIAL_QUERY_RE] } },
      async handler(code, id) {
        if (!configFile) return null;
        // Prebundled dependencies had the optimizer's Babel pass already, and
        // may hold foreign code: a cacheDir outside node_modules isn't foreign.
        if ((this.environment as DevEnvironment).depsOptimizer?.isOptimizedDepFile(id)) {
          return null;
        }
        const filename = toSlash(stripViteModuleQuery(id));
        if (!isEligible(filename)) return null;
        this.addWatchFile(configFile);
        // vinext reads route files' exports from their source before Babel
        // runs. Stop, as a build without the Babel config would, rather than
        // miss a `getServerSideProps` or segment config it can't parse.
        if ((await options.isRouteFile?.(filename)) && !canAnalyzeRouteSource(code)) {
          throw new Error(
            `[vinext] Can't read the exports of ${path.relative(root, filename)}: it uses syntax ` +
              "that only your Babel config can parse, and vinext reads the exports and segment " +
              "config of route files before Babel runs. Keep Babel-only syntax, such as Flow's " +
              "exact object types, out of pages, App Router page, layout, default and route " +
              "files and middleware, for example in a module they import.",
          );
        }
        return transformWithBabel(code, filename, environmentTarget(this.environment));
      },
    },
  };
}
