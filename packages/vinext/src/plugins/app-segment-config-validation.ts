import path from "pathslash";
import type { ESTree, Plugin } from "vite";
import { readSegmentConfigExports } from "../build/report.js";
import { stripViteModuleQuery } from "../utils/path.js";
import { SCRIPT_MODULE_ID_RE, parseProgram, scriptParserLanguage } from "./ast-utils.js";

/**
 * The segment configs Turbopack must read from the module's own declaration:
 * an `export { name }` specifier, re-exported from another module or not,
 * gives it no value to read, which is a build error
 * (crates/next-core/src/segment_config.rs:623-633 for `config`, 752-948 for
 * the others, all "It mustn't be reexported."). Webpack builds only warn
 * (build/analysis/get-page-static-info.ts:314); vinext follows Turbopack,
 * Next.js 16's default bundler.
 */
const NON_REEXPORTABLE_SEGMENT_CONFIGS = new Set([
  "config",
  "dynamic",
  "dynamicParams",
  "revalidate",
  "fetchCache",
  "runtime",
  "preferredRegion",
]);

const NON_REEXPORTABLE_SEGMENT_CONFIG_RE =
  /\b(?:config|dynamic|dynamicParams|revalidate|fetchCache|runtime|preferredRegion)\b/;

/**
 * Throw Turbopack's error for each segment config a layout, page or default
 * module exports through an `export { ... }` specifier, in source order.
 * Ported from Next.js: crates/next-core/src/segment_config.rs
 * (parse_segment_config_from_source, ModuleDecl::ExportNamed).
 */
export function validateAppSegmentConfigReexports(code: string, id: string): void {
  if (!/\bexport\s*(?:type\s*)?\{/.test(code) || !NON_REEXPORTABLE_SEGMENT_CONFIG_RE.test(code)) {
    return;
  }
  const lang = scriptParserLanguage(id);
  if (!lang) return;
  let program: ESTree.Program;
  try {
    program = parseProgram(code, { lang });
  } catch {
    // A syntax error is reported by the transform that parses the module.
    return;
  }
  const messages: string[] = [];
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration" || statement.exportKind === "type") continue;
    for (const specifier of statement.specifiers) {
      if (specifier.exportKind === "type") continue;
      const exported = specifier.exported;
      const name = exported.type === "Identifier" ? exported.name : String(exported.value);
      if (!NON_REEXPORTABLE_SEGMENT_CONFIGS.has(name)) continue;
      messages.push(
        `Next.js can't recognize the exported \`${name}\` field in route. It mustn't be reexported.`,
      );
    }
  }
  if (messages.length > 0) throw new Error(messages.join("\n\n"));
}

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
 * Runs `validateAppSegmentConfigReexports` and `validateAppSegmentConfigExports`
 * on the app's layout, page and default modules as the server environment
 * loads them, so dev reports the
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
      filter: {
        id: SCRIPT_MODULE_ID_RE,
        code: [CACHE_COMPONENTS_SEGMENT_CONFIG_RE, /\bexport\s*(?:type\s*)?\{/],
      },
      handler(code, id) {
        const appDirs = options.getAppDirs();
        if (appDirs === null) return null;
        const filePath = stripViteModuleQuery(id);
        if (!options.isSegmentFile(filePath)) return null;
        const appDir = appDirs.find((dir) => filePath.startsWith(`${dir}/`));
        if (appDir === undefined) return null;
        validateAppSegmentConfigReexports(code, filePath);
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
