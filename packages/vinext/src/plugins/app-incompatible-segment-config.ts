import path, { toSlash } from "pathslash";
import type { ESTree, Plugin } from "vite";
import { stripViteModuleQuery } from "../utils/path.js";
import { escapeRegExp } from "../utils/regex.js";
import { SCRIPT_MODULE_ID_RE, parseProgram, scriptParserLanguage } from "./ast-utils.js";

/**
 * Route segment configs that Cache Components replaces (`dynamic`,
 * `dynamicParams`, `fetchCache`, `revalidate`, `experimental_ppr`, and
 * `runtime`), and the one `experimental.useCache` alone rejects (`runtime`).
 *
 * Ported from Next.js: crates/next-custom-transforms/src/transforms/
 * react_server_components.rs (`assert_invalid_api`, 905-1010, and the
 * `NextRscErrIncompatibleRouteSegmentConfig` message at 382-385).
 */
const INCOMPATIBLE_SEGMENT_CONFIG_RE =
  /\b(?:runtime|dynamicParams|dynamic|fetchCache|revalidate|experimental_ppr)\b/;

const CACHE_COMPONENTS_ONLY_SEGMENT_CONFIGS = new Set([
  "dynamicParams",
  "dynamic",
  "fetchCache",
  "revalidate",
  "experimental_ppr",
]);

export type IncompatibleSegmentConfigError = {
  /** Offset of the export's name in `code`. */
  start: number;
  /** 1-based line and column of the export's name. */
  line: number;
  column: number;
  message: string;
};

function incompatibleConfigMessage(segment: string, property: string): string {
  return `Route segment config "${segment}" is not compatible with \`nextConfig.${property}\`. Please remove it.`;
}

function lineAndColumn(code: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  for (let index = 0; index < offset; index++) {
    if (code.charCodeAt(index) === 10) {
      line++;
      lineStart = index + 1;
    }
  }
  return { line, column: offset - lineStart + 1 };
}

/**
 * The segment configs a page, layout, route or metadata route module exports
 * that the app's config doesn't allow. Like Next.js, only the module's own
 * `export const` / `export function` declarations and the local names of its
 * `export { ... }` specifiers count.
 */
export function findIncompatibleSegmentConfigExports(
  code: string,
  options: { cacheComponents: boolean; useCache: boolean; filePath: string },
): IncompatibleSegmentConfigError[] {
  if (!options.cacheComponents && !options.useCache) return [];
  if (!INCOMPATIBLE_SEGMENT_CONFIG_RE.test(code)) return [];
  const lang = scriptParserLanguage(options.filePath);
  if (!lang) return [];
  let program: ESTree.Program;
  try {
    program = parseProgram(code, { lang });
  } catch {
    // A syntax error is reported by the transform that parses the module.
    return [];
  }

  const errors = new Map<string, IncompatibleSegmentConfigError>();
  const collect = (name: string, start: number) => {
    let property: string | null = null;
    if (name === "runtime") {
      property = options.cacheComponents
        ? "cacheComponents"
        : options.useCache
          ? "experimental.useCache"
          : null;
    } else if (options.cacheComponents && CACHE_COMPONENTS_ONLY_SEGMENT_CONFIGS.has(name)) {
      property = "cacheComponents";
    }
    // Next.js keeps one entry per export name, the last one it collected.
    if (property !== null) {
      errors.set(name, {
        start,
        ...lineAndColumn(code, start),
        message: incompatibleConfigMessage(name, property),
      });
    }
  };

  for (const statement of program.body) {
    // Type-only exports are erased, so they export no runtime value.
    if (statement.type !== "ExportNamedDeclaration" || statement.exportKind === "type") continue;
    const declaration = statement.declaration;
    if (declaration?.type === "FunctionDeclaration" && declaration.id) {
      collect(declaration.id.name, declaration.id.start);
      continue;
    }
    if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations) {
        if (declarator.id.type === "Identifier") collect(declarator.id.name, declarator.id.start);
      }
      continue;
    }
    if (declaration) continue;
    for (const specifier of statement.specifiers) {
      if (specifier.exportKind === "type") continue;
      // Next.js reads the specifier's local name (`named.orig`).
      const local = specifier.local;
      if (local.type === "Identifier") collect(local.name, local.start);
    }
  }
  return [...errors.values()];
}

/**
 * Whether `filePath` is a module Next.js checks: a `page`, `layout` or
 * `route`, or a metadata route convention file, anywhere under the app dir.
 * Mirrors the regex in `assert_invalid_api`.
 */
export function createIncompatibleSegmentConfigFileMatcher(
  pageExtensions: readonly string[],
): (filePath: string) => boolean {
  const extensions = pageExtensions.map(escapeRegExp).join("|");
  const re = new RegExp(
    `[\\\\/](?:page|layout|route|icon\\d?|apple-icon\\d?|opengraph-image\\d?|twitter-image\\d?|sitemap|robots|manifest)\\.(?:${extensions})$`,
  );
  return (filePath) => re.test(filePath) && !/node_modules[\\/]/.test(filePath);
}

/**
 * Reports the route segment configs `cacheComponents` (or
 * `experimental.useCache`) doesn't allow. Dev throws for the module being
 * loaded, so the overlay shows it. A build collects every module's errors, as
 * Next.js's compiler does, and fails once with all of them, each location
 * listed once even when a module is compiled in more than one environment.
 */
export function createIncompatibleSegmentConfigPlugin(options: {
  getAppDirs: () => readonly string[] | null;
  getCacheComponents: () => boolean;
  getUseCache: () => boolean;
  getRoot: () => string;
  isCheckedFile: (filePath: string) => boolean;
}): Plugin {
  const buildErrors = new Map<string, string>();
  let isBuild = false;
  return {
    name: "vinext:app-incompatible-segment-config",
    enforce: "pre",
    configResolved(config) {
      isBuild = config.command === "build";
    },
    applyToEnvironment(environment) {
      return environment.config.consumer === "server";
    },
    transform: {
      filter: { id: SCRIPT_MODULE_ID_RE, code: INCOMPATIBLE_SEGMENT_CONFIG_RE },
      handler(code, id) {
        const appDirs = options.getAppDirs();
        if (appDirs === null) return null;
        const filePath = stripViteModuleQuery(id);
        if (!options.isCheckedFile(filePath)) return null;
        if (!appDirs.some((dir) => filePath.startsWith(`${dir}/`))) return null;
        const errors = findIncompatibleSegmentConfigExports(code, {
          cacheComponents: options.getCacheComponents(),
          useCache: options.getUseCache(),
          filePath,
        });
        if (errors.length === 0) return null;
        if (!isBuild) this.error(errors[0]!.message, errors[0]!.start);
        const relativePath = `./${toSlash(path.relative(options.getRoot(), filePath))}`;
        for (const error of errors) {
          const location = `${relativePath}:${error.line}:${error.column}`;
          buildErrors.set(`${location}\n${error.message}`, `${location}\nError: ${error.message}`);
        }
        return null;
      },
    },
    buildEnd(error) {
      if (error || buildErrors.size === 0) return;
      const entries = [...buildErrors.values()];
      buildErrors.clear();
      const failure = new Error(
        `Build failed with ${entries.length} error${entries.length === 1 ? "" : "s"}:\n${entries.join("\n\n")}`,
      );
      // The stack would only repeat the message above with framework frames,
      // so it is just the `Error: message` line. Rolldown drops exactly that
      // line from a plugin error's stack (`getErrorMessage`), so each location
      // is printed once; a stack of the bare message would print them twice.
      failure.stack = `${failure.name}: ${failure.message}`;
      throw failure;
    },
  };
}
