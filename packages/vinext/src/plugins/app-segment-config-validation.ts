import path from "pathslash";
import type { Plugin } from "vite";
import { readSegmentConfigExports } from "../build/report.js";
import { stripViteModuleQuery } from "../utils/path.js";
import { SCRIPT_MODULE_ID_RE } from "./ast-utils.js";

/**
 * The Cache Components segment configs Next.js validates when it reads a
 * segment module (`getAppPageStaticInfo`), and the earlier `unstable_`
 * spellings vinext still reads for them.
 */
const CACHE_COMPONENTS_SEGMENT_CONFIGS = [
  "instant",
  "prefetch",
  "ensureStatic",
  "unstable_instant",
  "unstable_prefetch",
  "unstable_ensureStatic",
] as const;

const CACHE_COMPONENTS_SEGMENT_CONFIG_RE = /\b(?:unstable_)?(?:instant|prefetch|ensureStatic)\b/;

const PREFETCH_VALUES = new Set(["auto", "partial", "force-disabled"]);

/**
 * Validate a layout, page or default module's Cache Components segment
 * config as Next.js does while reading the segment: `prefetch` takes "auto",
 * "partial" or "force-disabled", and `instant`, `prefetch` and `ensureStatic`
 * only work in a Server Component module of an app with `cacheComponents`.
 *
 * `page` is the segment's app path without its extension, as Next.js names
 * it in these errors (`/blog/[slug]/page`).
 *
 * Ported from Next.js: packages/next/src/build/analysis/get-page-static-info.ts
 * and packages/next/src/build/segment-config/app/app-segment-config.ts
 */
export function validateAppSegmentConfigExports(
  code: string,
  options: { cacheComponents: boolean; filePath: string; page: string },
): void {
  if (!CACHE_COMPONENTS_SEGMENT_CONFIG_RE.test(code)) return;
  const exports = readSegmentConfigExports(code, CACHE_COMPONENTS_SEGMENT_CONFIGS);
  if (exports === null || exports.exportedNames.length === 0) return;

  // Like Next.js's static read, only a literal value is known here.
  const prefetch = exports.stringValues.get("prefetch");
  if (prefetch !== undefined && !PREFETCH_VALUES.has(prefetch)) {
    throw new Error(
      `Invalid prefetch value ${JSON.stringify(prefetch)} on "${options.page}", must be "auto", "partial", or "force-disabled".`,
    );
  }

  for (const exportName of exports.exportedNames) {
    if (exports.isClientModule) {
      throw new Error(
        `"${exportName}" is a route segment config and can only be used when the segment is a Server Component module. Remove the "use client" directive from "${options.filePath}" to use this API.`,
      );
    }
    if (!options.cacheComponents) {
      throw new Error(
        `Route "${options.page}" cannot use \`export const ${exportName} = ...\` without enabling \`cacheComponents\`.`,
      );
    }
  }
}

/**
 * Runs `validateAppSegmentConfigExports` on the app's layout, page and
 * default modules as the server environment loads them, so dev reports the
 * error for the route being rendered and the build fails on it, as in
 * Next.js. Runs before other transforms, which may replace a `"use client"`
 * module with client references.
 */
export function createAppSegmentConfigValidationPlugin(options: {
  getAppDirs: () => readonly string[] | null;
  getCacheComponents: () => boolean;
  isSegmentFile: (filePath: string) => boolean;
  stripExtension: (filePath: string) => string;
}): Plugin {
  return {
    name: "vinext:app-segment-config-validation",
    enforce: "pre",
    applyToEnvironment(environment) {
      return environment.config.consumer === "server";
    },
    transform: {
      filter: { id: SCRIPT_MODULE_ID_RE, code: CACHE_COMPONENTS_SEGMENT_CONFIG_RE },
      handler(code, id) {
        const appDirs = options.getAppDirs();
        if (appDirs === null) return null;
        const filePath = stripViteModuleQuery(id);
        if (!options.isSegmentFile(filePath)) return null;
        const appDir = appDirs.find((dir) => filePath.startsWith(`${dir}/`));
        if (appDir === undefined) return null;
        validateAppSegmentConfigExports(code, {
          cacheComponents: options.getCacheComponents(),
          filePath,
          page: `/${options.stripExtension(path.relative(appDir, filePath))}`,
        });
        return null;
      },
    },
  };
}
