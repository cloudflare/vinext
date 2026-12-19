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
 * still finds a root `babel.config.*` on its own, as it does under Next.
 *
 * Next.js bundles Babel. vinext loads the project's `@babel/core` (an optional
 * peer dependency), and asks for it when a config is found without it.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path, { toSlash } from "pathslash";
import type { Plugin } from "vite";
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

// Turbopack's rule glob: `*.{js,jsx,ts,tsx,cjs,mjs,mts,cts}`.
const BABEL_SOURCE_RE = /\.(?:[cm]?[jt]s|[jt]sx)(?:[?#]|$)/;

// get-config.ts: the config files Next's loader can read, and how.
const JSON_CONFIG_RE = /\.(json|babelrc)$/;
const JS_CONFIG_RE = /\.js$/;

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
  if (customConfig?.presets !== undefined) options.presets = customConfig.presets;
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
 * Reads the config file as Next's loader does (get-config.ts
 * `getCustomBabelConfig`): JSON5 for `.babelrc` and `.json`, `require` for
 * `.js`. JSON5 is the parser `@babel/core` itself reads `.babelrc` with.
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

export function createBabelConfigPlugin(options: BabelConfigPluginOptions): Plugin {
  const resolveBabelCore = options.resolveBabelCore ?? resolveProjectBabelCore;
  let root = "";
  let configFile: string | null = null;
  let babelCorePath: string | null = null;
  let babelCore: Promise<BabelCore> | null = null;
  let transpilePackages: readonly string[] = [];
  let customConfig: { mtimeMs: number; options: Record<string, unknown> } | null = null;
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

  function loadStandaloneOptions(file: string): Record<string, unknown> {
    const { mtimeMs } = fs.statSync(file);
    if (customConfig?.mtimeMs !== mtimeMs) {
      customConfig = {
        mtimeMs,
        options: standaloneOptions(readCustomBabelConfig(file, babelCorePath!)),
      };
    }
    return customConfig.options;
  }

  /** Whether a module gets the project's Babel config. */
  function isEligible(filename: string): boolean {
    if (!path.isAbsolute(filename)) return false;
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
      const babel = await loadBabelCore();
      const result = await babel.transformAsync(code, {
        ...loadStandaloneOptions(currentConfigFile),
        babelrc: false,
        cwd: root,
        root,
        filename,
        sourceFileName: filename,
        sourceMaps: true,
        cloneInputAst: false,
        caller: babelCaller(target),
      });
      // Null when a root babel.config.*'s `ignore`/`only` leaves the file out.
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

  let configRoot = "";

  return {
    name: "vinext:babel",
    enforce: "pre",
    // `vite preview` serves a finished build and transforms nothing.
    apply: (_config, env) => env.isPreview !== true,

    config(config) {
      configRoot = path.resolve(config.root ?? process.cwd());
    },

    configEnvironment(name, config) {
      if (!willUseBabel(configRoot)) return;
      // Dev prebundles dependencies in its own Rolldown pipeline, outside
      // Vite's plugins: give `transpilePackages` the same Babel pass there.
      const target = environmentTarget({ name, config: { consumer: config.consumer } });
      config.optimizeDeps ??= {};
      config.optimizeDeps.rolldownOptions ??= {};
      const configuredPlugins = config.optimizeDeps.rolldownOptions.plugins;
      config.optimizeDeps.rolldownOptions.plugins = [
        ...(Array.isArray(configuredPlugins)
          ? configuredPlugins
          : configuredPlugins
            ? [configuredPlugins]
            : []),
        {
          name: "vinext:babel-optimize-deps",
          transform: {
            filter: { id: { include: BABEL_SOURCE_RE, exclude: /^\0/ } },
            handler(code: string, id: string) {
              if (!configFile) return null;
              const filename = toSlash(stripViteModuleQuery(id));
              // Only `transpilePackages` here: the optimizer bundles nothing else
              // Turbopack would run Babel over.
              if (!filename.includes("/node_modules/") || !isEligible(filename)) return null;
              return transformWithBabel(code, filename, target);
            },
          },
        },
      ];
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

      const found = findBabelConfigFile(root);
      if (!found) return;
      if (!JSON_CONFIG_RE.test(found) && !JS_CONFIG_RE.test(found)) {
        // Next's loader fails every module with this config (get-config.ts).
        throw new Error(
          `[vinext] Found a Babel config at ${path.basename(found)}, but the Next.js Babel loader ` +
            "does not support .mjs or .cjs config files.",
        );
      }

      babelCorePath = resolveBabelCore(root);
      if (!babelCorePath) {
        throw new Error(
          `[vinext] Found a Babel config at ${path.basename(found)}, but @babel/core is not installed.\n` +
            `Next.js runs this config over your app's files. To do the same, run: ` +
            `${detectPackageManager(root)} @babel/core\n` +
            "To build without it, set `experimental.turbopackUseBuiltinBabel: false` in your next.config.",
        );
      }
      configFile = found;
      config.logger.info(`[vinext] Using external babel configuration from ${configFile}`);
    },

    transform: {
      filter: { id: { include: BABEL_SOURCE_RE, exclude: /^\0/ } },
      async handler(code, id) {
        if (!configFile) return null;
        const filename = toSlash(stripViteModuleQuery(id));
        if (!isEligible(filename)) return null;
        this.addWatchFile(configFile);
        return transformWithBabel(code, filename, environmentTarget(this.environment));
      },
    },
  };
}
