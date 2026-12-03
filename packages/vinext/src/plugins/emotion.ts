/**
 * `compiler.emotion` support, as Next.js applies it to every module it
 * compiles (packages/next/src/build/swc/options.ts):
 *
 * - Outside the React Server Components layer, JSX uses `@emotion/react`'s
 *   runtime (so the `css` prop works) unless tsconfig sets `jsxImportSource`.
 * - The emotion SWC transform (labels, source maps, `importMap`, component
 *   selectors) runs with the options `getEmotionOptions` derives.
 *
 * Like Next.js, both apply to app code and `transpilePackages`, not to other
 * dependencies, and neither applies in the React Server Components layer.
 *
 * Modules that import emotion (or an `importMap` package) go through Next.js's
 * own SWC transform with those options. Every other JSX module only needs the
 * JSX runtime, which a `@jsxImportSource` pragma selects for the compiler that
 * already handles it. The plugins apply to no environment when
 * `compiler.emotion` is off.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import MagicString from "magic-string";
import path, { toSlash } from "pathslash";
import { parseSync, type Plugin, type ResolvedConfig } from "vite";
import type { EmotionConfig } from "../config/next-config.js";
import { isForeignNodeModule, packageNameFromSpecifier } from "../utils/package-name.js";
import { isUnknownRecord } from "../utils/record.js";
import { escapeRegExp } from "../utils/regex.js";
import { stripViteModuleQuery } from "../utils/path.js";
import { SCRIPT_MODULE_ID_RE } from "./ast-utils.js";
import { nextSwcTransformOptions, type NextSwcLoader } from "./next-swc.js";
import { magicStringTransformResult } from "./transform-result.js";

const EMOTION_IMPORT_SOURCE = "@emotion/react";
const EMOTION_PACKAGE_RE = /["']@emotion\//;
const JSX_IMPORT_SOURCE_PRAGMA_RE = /@jsxImportSource\s/;
const TYPESCRIPT_ONLY_RE = /\.[cm]?ts$/i;
// `@next/mdx` compiles both `.md` and `.mdx` (its `extension` default).
const MDX_MODULE_ID_RE = /\.mdx?$/i;

/**
 * Next.js's `getEmotionOptions` (packages/next/src/build/swc/options.ts):
 * the `emotion` options its SWC transform receives.
 */
export function resolveEmotionSwcOptions(
  config: EmotionConfig | undefined,
  development: boolean,
): Record<string, unknown> | null {
  if (!config) return null;
  let autoLabel = development;
  if (typeof config === "object" && config.autoLabel) {
    if (config.autoLabel === "never") autoLabel = false;
    else if (config.autoLabel === "always") autoLabel = true;
  }
  return {
    enabled: true,
    autoLabel,
    sourcemap: development,
    ...(typeof config === "object" && {
      importMap: config.importMap,
      labelFormat: config.labelFormat,
      sourcemap: development && config.sourceMap,
    }),
  };
}

function importsEmotion(code: string, config: EmotionConfig): boolean {
  if (EMOTION_PACKAGE_RE.test(code)) return true;
  if (typeof config !== "object" || !isUnknownRecord(config.importMap)) return false;
  return Object.keys(config.importMap).some(
    (source) => code.includes(`"${source}"`) || code.includes(`'${source}'`),
  );
}

type EmotionPluginOptions = {
  loader: NextSwcLoader;
  getEmotion: () => EmotionConfig | undefined;
  /** `transpilePackages`, whose modules Next.js compiles as app code. */
  getTranspilePackages?: () => readonly string[];
};

type EmotionTransformContext = { root: string; development: boolean };

function configureContext(context: EmotionTransformContext, config: ResolvedConfig): void {
  context.development = config.command === "serve";
  context.root = config.root;
}

/** Next.js skips its app-code transforms for foreign dependencies. */
function isForeignModule(id: string, options: EmotionPluginOptions): boolean {
  return isForeignNodeModule(id, options.getTranspilePackages?.() ?? []);
}

/**
 * Next.js's SWC transform with the emotion options, for a module that imports
 * emotion. `importSource` is the JSX runtime Next.js selects without a
 * tsconfig `jsxImportSource`.
 */
async function transformWithNextSwc(
  code: string,
  id: string,
  options: EmotionPluginOptions,
  context: EmotionTransformContext,
  emotion: EmotionConfig,
  importSource: string | undefined,
) {
  const compiler = await options.loader.getCompiler("compiler.emotion");
  const result = await compiler.transform(
    code,
    nextSwcTransformOptions({
      id,
      development: context.development,
      compilerOptions: options.loader.getCompilerOptions(),
      importSource,
      emotion: resolveEmotionSwcOptions(emotion, context.development),
    }),
  );
  return { code: result.code, map: result.map ?? null };
}

/**
 * Whether a module sets its JSX runtime with a `@jsxImportSource` pragma in a
 * comment ahead of its first statement (directives may come before it), the
 * only place Vite's compiler (OXC) reads one. Only modules that mention the
 * pragma are parsed.
 */
function hasJsxImportSourcePragma(code: string, id: string): boolean {
  if (!JSX_IMPORT_SOURCE_PRAGMA_RE.test(code)) return false;
  const result = parseSync(path.basename(id), code, { lang: id.endsWith(".tsx") ? "tsx" : "jsx" });
  if (result.errors.length > 0) return false;
  const firstStatement = result.program.body.find(
    (statement) => !(statement.type === "ExpressionStatement" && statement.directive),
  );
  const prologueEnd = firstStatement?.start ?? code.length;
  return result.comments.some(
    (comment) => comment.end <= prologueEnd && JSX_IMPORT_SOURCE_PRAGMA_RE.test(comment.value),
  );
}

/**
 * Whether `compiler.emotion` has options Next.js's config schema rejects
 * (packages/next/src/server/config-schema.ts). Next.js only warns and passes
 * them to SWC, which then fails on every module it compiles.
 */
function hasInvalidEmotionOptions(config: EmotionConfig): boolean {
  if (typeof config !== "object") return false;
  const { labelFormat, sourceMap, importMap } = config;
  if (labelFormat !== undefined && typeof labelFormat !== "string") return true;
  if (sourceMap !== undefined && typeof sourceMap !== "boolean") return true;
  if (importMap === undefined) return false;
  if (!isUnknownRecord(importMap)) return true;
  return Object.values(importMap).some(
    (exports) =>
      !isUnknownRecord(exports) ||
      Object.values(exports).some(
        (mapping) =>
          !isUnknownRecord(mapping) ||
          [mapping.canonicalImport, mapping.styledBaseImport].some(
            (tuple) =>
              tuple !== undefined &&
              !(
                Array.isArray(tuple) &&
                tuple.length === 2 &&
                tuple.every((item) => typeof item === "string")
              ),
          ),
      ),
  );
}

/** The emotion JSX runtime and transform for an app or `transpilePackages` module. */
async function transformAppModule(
  code: string,
  id: string,
  options: EmotionPluginOptions,
  context: EmotionTransformContext,
) {
  const emotion = options.getEmotion();
  if (!emotion || isForeignModule(id, options)) return null;
  // Invalid options go to SWC too, which rejects them as under Next.js.
  if (importsEmotion(code, emotion) || hasInvalidEmotionOptions(emotion)) {
    // A tsconfig `jsxImportSource` takes precedence over this one.
    return transformWithNextSwc(code, id, options, context, emotion, EMOTION_IMPORT_SOURCE);
  }

  if (TYPESCRIPT_ONLY_RE.test(stripViteModuleQuery(id)) || !code.includes("<")) return null;
  if (hasJsxImportSourcePragma(code, stripViteModuleQuery(id))) return null;
  // tsconfig's `jsxImportSource` takes precedence. The pragma names it too:
  // Vite's compiler does not read a custom `typescript.tsconfigPath`.
  const importSource = options.loader.getCompilerOptions().jsxImportSource ?? EMOTION_IMPORT_SOURCE;
  // A hashbang must stay the first line; a module that is only one has no JSX.
  let start = 0;
  if (code.startsWith("#!")) {
    start = code.indexOf("\n") + 1;
    if (start === 0) return null;
  }
  const output = new MagicString(code);
  output.appendLeft(start, `/** @jsxImportSource ${importSource} */ `);
  return magicStringTransformResult(output);
}

/**
 * The same transform for `transpilePackages` the dependency optimizer
 * pre-bundles in dev: it runs its own Rolldown pipeline, outside Vite's plugin
 * container, so without this those packages would reach the browser untouched
 * while SSR transforms them.
 */
function createOptimizeDepsPlugin(
  transpilePackages: readonly string[],
  options: EmotionPluginOptions,
  context: EmotionTransformContext,
): Plugin {
  const packages = transpilePackages.map((name) => escapeRegExp(name).replace("/", "[\\\\/]"));
  return {
    // Vite keys pre-bundles by optimizer plugin names, so the name carries the
    // settings this transform depends on: changing them re-optimizes.
    name: `vinext:emotion-optimize-deps:${createHash("sha256")
      .update(
        JSON.stringify([
          transpilePackages,
          options.getEmotion(),
          options.loader.getCompilerOptions().jsxImportSource,
        ]),
      )
      .digest("hex")
      .slice(0, 16)}`,
    transform: {
      filter: { id: new RegExp(`[\\\\/]node_modules[\\\\/](?:${packages.join("|")})[\\\\/]`) },
      handler(code, id) {
        if (!SCRIPT_MODULE_ID_RE.test(id)) return null;
        return transformAppModule(code, id, options, context);
      },
    },
  };
}

function isPackageInstalled(root: string, name: string): boolean {
  for (let dir = root; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, "node_modules", name, "package.json"))) return true;
    if (path.dirname(dir) === dir) return false;
  }
}

export function createEmotionPlugin(options: EmotionPluginOptions): Plugin {
  const context: EmotionTransformContext = { root: "", development: false };
  return {
    name: "vinext:emotion",
    enforce: "pre",
    config(config) {
      // `configEnvironment` reads the tsconfig before `configResolved` runs,
      // so the shared loader needs the final root here.
      options.loader.setProjectRoot(path.resolve(config.root ?? toSlash(process.cwd())));
    },
    configResolved(config) {
      configureContext(context, config);
      const clientOptimizeDeps = config.environments.client?.optimizeDeps;
      if (!context.development || !clientOptimizeDeps || !options.getEmotion()) return;
      // The browser imports the JSX runtime the pragma selects (tsconfig's
      // `jsxImportSource`, else emotion's), which the dependency scan never
      // sees: it compiles JSX with the default runtime and does not read a
      // custom `typescript.tsconfigPath`. Without these includes the first
      // page load would find it and re-optimize, reloading the page.
      options.loader.setProjectRoot(context.root);
      const importSource =
        options.loader.getCompilerOptions().jsxImportSource ?? EMOTION_IMPORT_SOURCE;
      // Checks the package is installed rather than resolving the runtime with
      // Node's CommonJS conditions, which an ESM-only runtime does not export.
      const runtimePackage = packageNameFromSpecifier(importSource);
      if (!runtimePackage || !isPackageInstalled(context.root, runtimePackage)) return;
      for (const id of [`${importSource}/jsx-runtime`, `${importSource}/jsx-dev-runtime`]) {
        if (clientOptimizeDeps.include?.includes(id)) continue;
        (clientOptimizeDeps.include ??= []).push(id);
      }
    },
    configEnvironment(name, config) {
      const transpilePackages = options.getTranspilePackages?.() ?? [];
      if (name === "rsc" || !options.getEmotion() || transpilePackages.length === 0) return;
      config.optimizeDeps ??= {};
      config.optimizeDeps.rolldownOptions ??= {};
      const configuredPlugins = config.optimizeDeps.rolldownOptions.plugins;
      config.optimizeDeps.rolldownOptions.plugins = [
        ...(Array.isArray(configuredPlugins)
          ? configuredPlugins
          : configuredPlugins
            ? [configuredPlugins]
            : []),
        createOptimizeDepsPlugin(transpilePackages, options, context),
      ];
    },
    applyToEnvironment(environment) {
      // Next.js applies neither the transform nor the JSX runtime in the
      // React Server Components layer.
      return environment.name !== "rsc" && Boolean(options.getEmotion());
    },
    transform: {
      filter: { id: SCRIPT_MODULE_ID_RE },
      handler(code, id) {
        return transformAppModule(code, id, options, context);
      },
    },
  };
}

/**
 * The emotion transform for MDX modules, once an MDX plugin has compiled them
 * to JavaScript: Next.js's MDX rule runs its SWC transform after the MDX
 * loader. The MDX compiler chooses the JSX runtime itself, so only modules
 * that import emotion change.
 */
export function createEmotionMdxPlugin(options: EmotionPluginOptions): Plugin {
  const context: EmotionTransformContext = { root: "", development: false };
  return {
    name: "vinext:emotion-mdx",
    enforce: "post",
    configResolved(config) {
      configureContext(context, config);
    },
    applyToEnvironment(environment) {
      return environment.name !== "rsc" && Boolean(options.getEmotion());
    },
    transform: {
      filter: { id: MDX_MODULE_ID_RE },
      async handler(code, id) {
        const emotion = options.getEmotion();
        if (!emotion || isForeignModule(id, options) || !importsEmotion(code, emotion)) {
          return null;
        }
        return transformWithNextSwc(code, id, options, context, emotion, undefined);
      },
    },
  };
}
