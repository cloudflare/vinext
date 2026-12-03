/**
 * `compiler.emotion` support, as Next.js applies it to every module it
 * compiles (packages/next/src/build/swc/options.ts):
 *
 * - Outside the React Server Components layer, JSX uses `@emotion/react`'s
 *   runtime (so the `css` prop works) unless tsconfig sets `jsxImportSource`.
 * - The emotion SWC transform (labels, source maps, `importMap`, component
 *   selectors) runs with the options `getEmotionOptions` derives.
 *
 * Modules that import emotion (or an `importMap` package) go through Next.js's
 * own SWC transform with those options. Every other JSX module only needs the
 * JSX runtime, which a `@jsxImportSource` pragma selects for the compiler that
 * already handles it. The plugin applies to no environment when
 * `compiler.emotion` is off.
 */
import { createRequire } from "node:module";
import MagicString from "magic-string";
import path from "pathslash";
import type { Plugin } from "vite";
import type { EmotionConfig } from "../config/next-config.js";
import { loadTsconfigResolutionForRoot } from "../config/tsconfig-paths.js";
import { NODE_MODULES_PATH_RE, stripViteModuleQuery } from "../utils/path.js";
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

export function createEmotionPlugin(options: {
  loader: NextSwcLoader;
  getEmotion: () => EmotionConfig | undefined;
}): Plugin {
  let development = false;
  let root = "";
  // `compilerOptions.jsxImportSource` from tsconfig/jsconfig, read on first use.
  let tsconfigJsxImportSource: string | null | undefined;
  return {
    name: "vinext:emotion",
    enforce: "pre",
    configResolved(config) {
      development = config.command === "serve";
      root = config.root;
      tsconfigJsxImportSource = undefined;
      const clientOptimizeDeps = config.environments.client?.optimizeDeps;
      if (!development || !clientOptimizeDeps || !options.getEmotion()) return;
      // The browser imports the JSX runtime the pragma selects, which the
      // dependency scan (it compiles JSX with the default runtime) never
      // sees. Without these includes the first page load would find it and
      // re-optimize, reloading the page.
      const requireFromRoot = createRequire(path.join(root, "package.json"));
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
    applyToEnvironment() {
      return Boolean(options.getEmotion());
    },
    transform: {
      filter: {
        id: {
          include: SCRIPT_MODULE_ID_RE,
          exclude: NODE_MODULES_PATH_RE,
        },
      },
      async handler(code, id) {
        const emotion = options.getEmotion();
        if (!emotion) return null;
        const reactServer = this.environment.name === "rsc";
        tsconfigJsxImportSource ??= loadTsconfigResolutionForRoot(root).jsxImportSource;
        const tsconfigImportSource = tsconfigJsxImportSource;

        if (importsEmotion(code, emotion)) {
          const compiler = await options.loader.getCompiler("compiler.emotion");
          const result = await compiler.transform(
            code,
            nextSwcTransformOptions({
              id,
              development,
              importSource:
                tsconfigImportSource ?? (reactServer ? undefined : EMOTION_IMPORT_SOURCE),
              emotion: resolveEmotionSwcOptions(emotion, development),
            }),
          );
          return { code: result.code, map: result.map ?? null };
        }

        // tsconfig's `jsxImportSource` takes precedence, and the compiler
        // that handles the module applies it already.
        if (reactServer || tsconfigImportSource) return null;
        if (TYPESCRIPT_ONLY_RE.test(stripViteModuleQuery(id)) || !code.includes("<")) return null;
        if (JSX_IMPORT_SOURCE_PRAGMA_RE.test(code)) return null;
        const output = new MagicString(code);
        output.prepend(`/** @jsxImportSource ${EMOTION_IMPORT_SOURCE} */ `);
        return magicStringTransformResult(output);
      },
    },
  };
}
