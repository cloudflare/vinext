import fs from "node:fs";
import path from "pathslash";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { Plugin } from "vite";
import { relativeWithinRoot, tryRealpathSync } from "../build/ssr-manifest.js";

/**
 * vinext:babel-config — run the project's Babel config, as Next.js does.
 *
 * When the project root has a Babel config file, Next.js compiles project
 * files with babel-loader and that config instead of SWC
 * (build/get-babel-config-file.ts, webpack-config.ts; Turbopack runs
 * babel-loader the same way). vinext compiled every file with OXC only, so a
 * page using Flow types under `.babelrc` with `@babel/preset-flow` failed with
 * `Flow is not supported` (test/e2e/babel, cloudflare/vinext#1506).
 *
 * This plugin runs before vinext's JSX/TS transforms and hands every project
 * file (plus `transpilePackages`, and external sources with
 * `experimental.externalDir`) to the project's own `@babel/core`. Babel is
 * resolved from the project, then from an installed `next`'s compiled copy;
 * vinext never bundles it.
 *
 * `next/babel` in a JSON config is replaced with a syntax-only preset: vinext's
 * own pipeline already does what that preset does (JSX, TypeScript, SSG export
 * stripping, next/dynamic metadata, styled-jsx), so it only needs Babel to
 * parse JSX and TypeScript and print them back for the later transforms.
 * Running the real preset would apply styled-jsx and friends twice, and needs
 * the `next` package, which a vinext app does not have to install. A
 * JavaScript config can't be rewritten; Babel resolves its presets as written.
 *
 * Adapted from community PRs cloudflare/vinext#2360 (project Babel configs,
 * caller metadata, transpilePackages/externalDir/forceSwcTransforms) and
 * cloudflare/vinext#1870 (Flow pages, actionable error when Babel is missing).
 */

// Next.js's list and order: packages/next/src/build/get-babel-config-file.ts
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
];
const JSON_CONFIG_FILES = new Set([".babelrc", ".babelrc.json", "babel.config.json"]);
const VITE_SPECIAL_QUERY_RE = /[?&](?:worker|sharedworker|raw|url)\b/;
const TYPESCRIPT_FILE_RE = /\.[cm]?tsx?$/;
const TSX_FILE_RE = /\.tsx$/;

export function isViteSpecialQuery(id: string): boolean {
  return VITE_SPECIAL_QUERY_RE.test(id);
}

type BabelSourceMap = {
  version: number;
  mappings: string;
  names: string[];
  sources: string[];
  sourcesContent?: Array<string | null>;
  file?: string;
  sourceRoot?: string;
};

type BabelCore = {
  transformAsync(
    code: string,
    options: Record<string, unknown>,
  ): Promise<{ code?: string | null; map?: BabelSourceMap | null } | null>;
};

export type BabelConfigPluginOptions = {
  forceSwcTransforms: boolean;
  includeExternalDirs: boolean;
  serverTarget: "node" | "webworker";
  transpilePackages: string[];
};

/** The project's Babel config file, if any (Next.js's getBabelConfigFile). */
export function findBabelConfig(root: string): string | null {
  for (const file of BABEL_CONFIG_FILES) {
    const configPath = path.join(root, file);
    if (fs.existsSync(configPath)) return configPath;
  }
  return null;
}

function resolveBabelCore(root: string): string | null {
  const projectRequire = createRequire(path.join(root, "package.json"));
  try {
    return projectRequire.resolve("@babel/core");
  } catch {}
  try {
    const nextRequire = createRequire(projectRequire.resolve("next/package.json"));
    return nextRequire.resolve("next/dist/compiled/babel/core");
  } catch {}
  return null;
}

function resolveReactRefreshPlugin(root: string): string | null {
  const projectRequire = createRequire(path.join(root, "package.json"));
  try {
    const nextRequire = createRequire(projectRequire.resolve("next/package.json"));
    return nextRequire.resolve("next/dist/compiled/react-refresh/babel");
  } catch {
    return null;
  }
}

function isPathInPackage(filename: string, packageName: string): boolean {
  return filename.replaceAll("\\", "/").includes(`/node_modules/${packageName}/`);
}

function resolvePackageRoot(root: string, packageName: string): string | null {
  const projectRequire = createRequire(path.join(root, "package.json"));
  for (const searchPath of projectRequire.resolve.paths(packageName) ?? []) {
    const packageRoot = path.join(searchPath, packageName);
    try {
      const packageJson = JSON.parse(
        fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"),
      ) as { name?: unknown };
      if (packageJson.name === packageName) return tryRealpathSync(packageRoot) ?? packageRoot;
    } catch {}
  }
  return null;
}

type ParserPlugin = string | [string, unknown];

function parserPluginName(plugin: ParserPlugin): string {
  return Array.isArray(plugin) ? plugin[0] : plugin;
}

/**
 * Stand-in for `next/babel`: enables the JSX and TypeScript parser plugins
 * and transforms nothing, so Babel prints JSX and types back for vinext's own
 * transforms. Flow and TypeScript are mutually exclusive in Babel's parser,
 * and `@babel/preset-flow` enables Flow for every file, so TypeScript files
 * drop it. Presets apply last to first, so with the usual
 * `["next/babel", "@babel/preset-flow"]` this runs after Flow's syntax plugin.
 */
export function nextBabelSyntaxPreset(): { plugins: unknown[] } {
  return {
    plugins: [
      {
        name: "vinext:next-babel-syntax",
        manipulateOptions(
          options: { filename?: string | null },
          parserOptions: { plugins: ParserPlugin[] },
        ) {
          const filename = options.filename ?? "";
          const plugins = parserOptions.plugins;
          if (TYPESCRIPT_FILE_RE.test(filename)) {
            for (let index = plugins.length - 1; index >= 0; index--) {
              if (parserPluginName(plugins[index]!) === "flow") plugins.splice(index, 1);
            }
            if (!plugins.some((plugin) => parserPluginName(plugin) === "typescript")) {
              plugins.push("typescript");
            }
            if (TSX_FILE_RE.test(filename)) plugins.push("jsx");
          } else if (!plugins.some((plugin) => parserPluginName(plugin) === "jsx")) {
            plugins.push("jsx");
          }
        },
      },
    ],
  };
}

function isNextBabelPreset(item: unknown): boolean {
  const name = Array.isArray(item) ? item[0] : item;
  return name === "next/babel" || name === "next/babel.js";
}

/**
 * The Babel options of a JSON config with `next/babel` replaced, including
 * inside `env` and `overrides`. `changed` is false when the config doesn't
 * use it, so Babel can load the file itself.
 */
export function rewriteNextBabelPreset(config: Record<string, unknown>): {
  options: Record<string, unknown>;
  changed: boolean;
} {
  let changed = false;
  const rewrite = (value: Record<string, unknown>): Record<string, unknown> => {
    const next: Record<string, unknown> = { ...value };
    if (Array.isArray(value.presets)) {
      next.presets = value.presets.map((preset: unknown) => {
        if (!isNextBabelPreset(preset)) return preset;
        changed = true;
        return nextBabelSyntaxPreset;
      });
    }
    if (value.env && typeof value.env === "object") {
      next.env = Object.fromEntries(
        Object.entries(value.env as Record<string, Record<string, unknown>>).map(
          ([name, envOptions]) => [name, rewrite(envOptions)],
        ),
      );
    }
    if (Array.isArray(value.overrides)) {
      next.overrides = value.overrides.map((override: Record<string, unknown>) =>
        rewrite(override),
      );
    }
    return next;
  };
  const options = rewrite(config);
  return { options, changed };
}

type LoadedConfig =
  /** Babel loads the config file itself. */
  | { kind: "file"; configPath: string }
  /** A JSON config with next/babel replaced, passed as options. */
  | { kind: "options"; configPath: string; options: Record<string, unknown> };

function loadConfig(configPath: string): LoadedConfig {
  if (!JSON_CONFIG_FILES.has(path.basename(configPath))) return { kind: "file", configPath };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch (error) {
    throw new Error(
      `vinext: Could not parse the Babel config ${configPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "file", configPath };
  }
  const { options, changed } = rewriteNextBabelPreset(parsed as Record<string, unknown>);
  return changed ? { kind: "options", configPath, options } : { kind: "file", configPath };
}

export function createBabelConfigPlugin(getOptions: () => BabelConfigPluginOptions): Plugin {
  let root = process.cwd();
  let canonicalRoot = tryRealpathSync(root) ?? root;
  let babelCorePromise: Promise<BabelCore> | null = null;
  let reactRefreshPluginPath: string | null = null;
  let config: LoadedConfig | null = null;
  let srcDir = canonicalRoot;
  let pagesDir = path.join(canonicalRoot, "src", "pages");
  let transpilePackageRoots = new Map<string, string | null>();

  return {
    name: "vinext:babel-config",
    enforce: "pre",
    configResolved(resolvedConfig) {
      root = resolvedConfig.root;
      canonicalRoot = tryRealpathSync(root) ?? root;
      const configPath = findBabelConfig(canonicalRoot);
      config = configPath ? loadConfig(configPath) : null;
      reactRefreshPluginPath = config ? resolveReactRefreshPlugin(root) : null;
      transpilePackageRoots = new Map();
      srcDir = fs.existsSync(path.join(canonicalRoot, "src"))
        ? path.join(canonicalRoot, "src")
        : canonicalRoot;
      pagesDir = fs.existsSync(path.join(canonicalRoot, "pages"))
        ? path.join(canonicalRoot, "pages")
        : path.join(canonicalRoot, "src", "pages");
    },
    configureServer(server) {
      // Adding, editing or removing a Babel config changes how every file
      // compiles, which Next.js also only picks up on a restart.
      const configCandidates = BABEL_CONFIG_FILES.map((file) => path.join(canonicalRoot, file));
      server.watcher.add(configCandidates);
      let restartPending = false;
      const restartForBabelConfig = (changedPath: string) => {
        if (!configCandidates.includes(changedPath) || restartPending) return;
        restartPending = true;
        void server.restart().finally(() => {
          restartPending = false;
        });
      };
      server.watcher.on("add", restartForBabelConfig);
      server.watcher.on("change", restartForBabelConfig);
      server.watcher.on("unlink", restartForBabelConfig);
    },
    transform: {
      filter: { id: /\.[cm]?[jt]sx?(?:\?.*)?$/ },
      async handler(code, id) {
        if (!config || id.startsWith("\0") || isViteSpecialQuery(id)) return;
        const options = getOptions();
        if (options.forceSwcTransforms) return;

        const filename = id.replace(/\?.*$/, "");
        if (!path.isAbsolute(filename)) return;
        const canonicalFilename = tryRealpathSync(filename) ?? filename;
        const isProjectFile = relativeWithinRoot(canonicalRoot, canonicalFilename) !== null;
        const isTranspiledPackage = options.transpilePackages.some((packageName) => {
          if (isPathInPackage(filename, packageName)) return true;
          let packageRoot = transpilePackageRoots.get(packageName);
          if (packageRoot === undefined) {
            packageRoot = resolvePackageRoot(root, packageName);
            transpilePackageRoots.set(packageName, packageRoot);
          }
          return (
            packageRoot !== null && relativeWithinRoot(packageRoot, canonicalFilename) !== null
          );
        });
        // Next.js applies the config to app code, `transpilePackages` and, with
        // `experimental.externalDir`, sources outside the root, never to other
        // dependencies (webpack-config.ts babel-loader `exclude`).
        if (
          ((!isProjectFile && !options.includeExternalDirs) ||
            filename.replaceAll("\\", "/").includes("/node_modules/")) &&
          !isTranspiledPackage
        ) {
          return;
        }

        const environmentConfig = this.environment?.config;
        if (!environmentConfig) return;

        if (!babelCorePromise) {
          const babelCorePath = resolveBabelCore(root);
          if (!babelCorePath) {
            throw new Error(
              `vinext: The project has a Babel config (${path.basename(config.configPath)}), ` +
                "which Next.js compiles every file with, but @babel/core could not be " +
                "resolved. Install @babel/core in the project.",
            );
          }
          babelCorePromise = import(pathToFileURL(babelCorePath).href).then((module) => {
            const babelCore = (module.default ?? module) as BabelCore;
            if (typeof babelCore.transformAsync !== "function") {
              throw new Error("vinext: The loaded @babel/core does not export transformAsync().");
            }
            return babelCore;
          });
        }

        const babelCore = await babelCorePromise;
        const isServer = environmentConfig.consumer !== "client";
        const isDev = environmentConfig.command === "serve";
        // The real next/babel compiles JSX, so React Refresh registration has
        // to come from Babel too. The syntax-only stand-in leaves JSX to
        // @vitejs/plugin-react, which adds it.
        const refreshPlugins =
          config.kind === "file" && isDev && !isServer && reactRefreshPluginPath
            ? [[reactRefreshPluginPath, { skipEnvCheck: true }]]
            : [];
        const configOptions =
          config.kind === "options"
            ? {
                ...config.options,
                configFile: false,
                plugins: [
                  ...((config.options.plugins as unknown[] | undefined) ?? []),
                  ...refreshPlugins,
                ],
              }
            : {
                configFile: config.configPath,
                plugins: refreshPlugins.length > 0 ? refreshPlugins : undefined,
              };
        const result = await babelCore.transformAsync(code, {
          ...configOptions,
          filename: canonicalFilename,
          // Relative plugin and preset paths in the config resolve from here.
          cwd: canonicalRoot,
          root: canonicalRoot,
          babelrc: false,
          sourceType: "unambiguous",
          sourceMaps: true,
          sourceFileName: filename,
          // The caller Next.js's loader passes, so configs that branch on it
          // (`api.caller((caller) => caller.isServer)`) see the same values.
          caller: {
            name: "next-babel-turbo-loader",
            supportsStaticESM: true,
            supportsDynamicImport: true,
            supportsTopLevelAwait: true,
            supportsExportNamespaceFrom: true,
            target: isServer ? options.serverTarget : "web",
            isServer,
            isDev,
            srcDir,
            pagesDir,
            transformMode: "default",
            hasJsxRuntime: true,
          },
        });

        if (result?.code == null) return;
        return { code: result.code, map: result.map ?? undefined };
      },
    },
  };
}
