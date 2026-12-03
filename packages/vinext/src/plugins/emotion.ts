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
import { createRequire } from "node:module";
import MagicString from "magic-string";
import path from "pathslash";
import type { Plugin, ResolvedConfig } from "vite";
import type { EmotionConfig } from "../config/next-config.js";
import { loadTsconfigResolutionForRoot } from "../config/tsconfig-paths.js";
import { isForeignNodeModule } from "../utils/package-name.js";
import { stripViteModuleQuery } from "../utils/path.js";
import { SCRIPT_MODULE_ID_RE } from "./ast-utils.js";
import { nextSwcTransformOptions, type NextSwcLoader } from "./next-swc.js";
import { magicStringTransformResult } from "./transform-result.js";

const EMOTION_IMPORT_SOURCE = "@emotion/react";
const EMOTION_JSX_RUNTIME_IDS = [
  `${EMOTION_IMPORT_SOURCE}/jsx-runtime`,
  `${EMOTION_IMPORT_SOURCE}/jsx-dev-runtime`,
];
const EMOTION_PACKAGE_RE = /["']@emotion\//;
const JSX_IMPORT_SOURCE_PRAGMA_RE = /@jsxImportSource\s/;
const TYPESCRIPT_ONLY_RE = /\.[cm]?ts$/i;
const MDX_MODULE_ID_RE = /\.mdx$/i;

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
  if (typeof config !== "object" || !config.importMap) return false;
  return Object.keys(config.importMap).some(
    (source) => code.includes(`"${source}"`) || code.includes(`'${source}'`),
  );
}

type EmotionPluginOptions = {
  loader: NextSwcLoader;
  getEmotion: () => EmotionConfig | undefined;
  /** Next.js `typescript.tsconfigPath`. */
  getTsconfigPath?: () => string | undefined;
  /** `transpilePackages`, whose modules Next.js compiles as app code. */
  getTranspilePackages?: () => readonly string[];
};

type EmotionTransformContext = {
  root: string;
  development: boolean;
  /** tsconfig/jsconfig `compilerOptions.jsxImportSource`. */
  getTsconfigImportSource(): string | null;
};

function createEmotionTransformContext(options: EmotionPluginOptions) {
  // Read on first use.
  let tsconfigImportSource: string | null | undefined;
  const context: EmotionTransformContext & { configure(config: ResolvedConfig): void } = {
    root: "",
    development: false,
    getTsconfigImportSource() {
      tsconfigImportSource ??= loadTsconfigResolutionForRoot(
        context.root,
        options.getTsconfigPath?.(),
      ).jsxImportSource;
      return tsconfigImportSource;
    },
    configure(config) {
      context.development = config.command === "serve";
      context.root = config.root;
      tsconfigImportSource = undefined;
    },
  };
  return context;
}

/** Next.js skips its app-code transforms for foreign dependencies. */
function isForeignModule(id: string, options: EmotionPluginOptions): boolean {
  return isForeignNodeModule(id, options.getTranspilePackages?.() ?? []);
}

/**
 * Next.js's SWC transform with the emotion options, for a module that imports
 * emotion. `importSource` is the JSX runtime Next.js would select.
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
      importSource,
      emotion: resolveEmotionSwcOptions(emotion, context.development),
    }),
  );
  return { code: result.code, map: result.map ?? null };
}

export function createEmotionPlugin(options: EmotionPluginOptions): Plugin {
  const context = createEmotionTransformContext(options);
  return {
    name: "vinext:emotion",
    enforce: "pre",
    configResolved(config) {
      context.configure(config);
      const clientOptimizeDeps = config.environments.client?.optimizeDeps;
      if (!context.development || !clientOptimizeDeps || !options.getEmotion()) return;
      // The browser imports the JSX runtime the pragma selects, which the
      // dependency scan (it compiles JSX with the default runtime) never
      // sees. Without these includes the first page load would find it and
      // re-optimize, reloading the page.
      const requireFromRoot = createRequire(path.join(context.root, "package.json"));
      for (const id of EMOTION_JSX_RUNTIME_IDS) {
        if (clientOptimizeDeps.include?.includes(id)) continue;
        try {
          requireFromRoot.resolve(id);
        } catch {
          continue;
        }
        (clientOptimizeDeps.include ??= []).push(id);
      }
    },
    applyToEnvironment(environment) {
      // Next.js applies neither the transform nor the JSX runtime in the
      // React Server Components layer.
      return environment.name !== "rsc" && Boolean(options.getEmotion());
    },
    transform: {
      filter: { id: SCRIPT_MODULE_ID_RE },
      async handler(code, id) {
        const emotion = options.getEmotion();
        if (!emotion || isForeignModule(id, options)) return null;
        const tsconfigImportSource = context.getTsconfigImportSource();

        if (importsEmotion(code, emotion)) {
          return transformWithNextSwc(
            code,
            id,
            options,
            context,
            emotion,
            tsconfigImportSource ?? EMOTION_IMPORT_SOURCE,
          );
        }

        // tsconfig's `jsxImportSource` takes precedence, and the compiler
        // that handles the module applies it already.
        if (tsconfigImportSource) return null;
        if (TYPESCRIPT_ONLY_RE.test(stripViteModuleQuery(id)) || !code.includes("<")) return null;
        if (JSX_IMPORT_SOURCE_PRAGMA_RE.test(code)) return null;
        const output = new MagicString(code);
        output.prepend(`/** @jsxImportSource ${EMOTION_IMPORT_SOURCE} */ `);
        return magicStringTransformResult(output);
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
  const context = createEmotionTransformContext(options);
  return {
    name: "vinext:emotion-mdx",
    enforce: "post",
    configResolved(config) {
      context.configure(config);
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
