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
 * already handles it (or SWC, when that compiler uses the classic runtime).
 * The plugins apply to no environment when `compiler.emotion` is off.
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

type EmotionTransformContext = {
  root: string;
  development: boolean;
  /**
   * Whether Vite's compiler uses the classic JSX runtime (`react({ jsxRuntime:
   * "classic" })`), which ignores `@jsxImportSource`.
   */
  classicJsx?: boolean;
  /** The SWC check of an options object (see `checkEmotionOptions`). */
  optionsCheck?: { emotion: EmotionConfig; promise: Promise<unknown> };
};

function configureContext(context: EmotionTransformContext, config: ResolvedConfig): void {
  context.development = config.command === "serve";
  context.root = config.root;
  const jsx = config.oxc ? config.oxc.jsx : undefined;
  context.classicJsx = typeof jsx === "object" && jsx.runtime === "classic";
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
 * Next.js's SWC reads the emotion options for every module it compiles, so
 * options it rejects fail the build even without an emotion import. Next.js's
 * config schema only warns about them. Modules that skip SWC here wait on one
 * check of the options object by the same SWC.
 */
function checkEmotionOptions(
  options: EmotionPluginOptions,
  context: EmotionTransformContext,
  emotion: EmotionConfig,
): Promise<unknown> | null {
  if (typeof emotion !== "object") return null;
  if (context.optionsCheck?.emotion !== emotion) {
    context.optionsCheck = {
      emotion,
      promise: transformWithNextSwc(
        "",
        path.join(context.root, "emotion-options.js"),
        options,
        context,
        emotion,
        EMOTION_IMPORT_SOURCE,
      ),
    };
  }
  return context.optionsCheck.promise;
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
  if (importsEmotion(code, emotion)) {
    // A tsconfig `jsxImportSource` takes precedence over this one.
    return transformWithNextSwc(code, id, options, context, emotion, EMOTION_IMPORT_SOURCE);
  }
  await checkEmotionOptions(options, context, emotion);

  if (TYPESCRIPT_ONLY_RE.test(stripViteModuleQuery(id)) || !code.includes("<")) return null;
  // Next.js always compiles JSX with the automatic runtime, which a classic
  // runtime here could only get from a pragma it ignores.
  if (context.classicJsx) {
    return transformWithNextSwc(code, id, options, context, emotion, EMOTION_IMPORT_SOURCE);
  }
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
          options.loader.getCompilerOptions(),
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
      if (!context.development || !options.getEmotion()) return;
      // Modules import the JSX runtime the pragma selects (tsconfig's
      // `jsxImportSource`, else emotion's), which the dependency scan never
      // sees: it compiles JSX with the default runtime and does not read a
      // custom `typescript.tsconfigPath`. Without these includes the first
      // request would find it and re-optimize, reloading the page. Only
      // optimizers that discover dependencies get them (the browser's, a
      // Worker's), not Node SSR's, which loads dependencies as externals.
      const optimizers = Object.entries(config.environments)
        .filter(([name, environment]) => name !== "rsc" && !environment.optimizeDeps.noDiscovery)
        .map(([, environment]) => environment.optimizeDeps);
      if (optimizers.length === 0) return;
      options.loader.setProjectRoot(context.root);
      const importSource =
        options.loader.getCompilerOptions().jsxImportSource ?? EMOTION_IMPORT_SOURCE;
      // Checks the package is installed rather than resolving the runtime with
      // Node's CommonJS conditions, which an ESM-only runtime does not export.
      const runtimePackage = packageNameFromSpecifier(importSource);
      if (!runtimePackage || !isPackageInstalled(context.root, runtimePackage)) return;
      for (const optimizeDeps of optimizers) {
        for (const id of [`${importSource}/jsx-runtime`, `${importSource}/jsx-dev-runtime`]) {
          if (optimizeDeps.include?.includes(id)) continue;
          (optimizeDeps.include ??= []).push(id);
        }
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
