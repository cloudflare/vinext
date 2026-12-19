import { escapeRegExp } from "../utils/regex.js";
import { getAstName, parseProgram, scriptParserLanguage } from "./ast-utils.js";

/**
 * Route segment config exports that `cacheComponents` replaces. Ported from
 * Next.js's `assert_invalid_api` in
 * crates/next-custom-transforms/src/transforms/react_server_components.rs.
 */
const INCOMPATIBLE_SEGMENT_CONFIG = new Set([
  "dynamic",
  "dynamicParams",
  "fetchCache",
  "revalidate",
  "experimental_ppr",
  "runtime",
]);

/**
 * Cheap pre-filter for the transform hook: only modules mentioning one of the
 * names are parsed.
 */
export const CACHE_COMPONENTS_SEGMENT_CONFIG_CANDIDATE_RE =
  /\b(?:dynamic|dynamicParams|fetchCache|revalidate|experimental_ppr|runtime)\b/;

/**
 * Matches the App Router entries Next.js checks: pages, layouts, route
 * handlers and the metadata convention files that compile to route handlers.
 */
export function createAppEntryFileRegex(pageExtensions: readonly string[]): RegExp {
  const extPattern = `(?:${pageExtensions.map(escapeRegExp).join("|")})`;
  return new RegExp(
    `[\\\\/](?:page|layout|route|icon\\d?|apple-icon\\d?|opengraph-image\\d?|twitter-image\\d?|sitemap|robots|manifest)\\.${extPattern}$`,
  );
}

function createIncompatibleSegmentConfigMessage(segment: string): string {
  return (
    `Route segment config "${segment}" is not compatible with \`nextConfig.cacheComponents\`. ` +
    "Please remove it. Read more: https://nextjs.org/docs/app/guides/migrating-to-cache-components"
  );
}

type Program = ReturnType<typeof parseProgram>;

function parse(source: string, lang: Parameters<typeof parseProgram>[1]): Program | null {
  try {
    return parseProgram(source, lang);
  } catch {
    // Syntax errors are reported by the plugins that compile the module.
    return null;
  }
}

/**
 * Returns the route segment config names a module exports that
 * `cacheComponents` rejects, in source order. Like Next.js, it reads exported
 * function and variable declarations and the local name of export specifiers.
 */
function findIncompatibleSegmentConfigExports(ast: Program): string[] {
  const found = new Set<string>();
  const collect = (name: string | null): void => {
    if (name && INCOMPATIBLE_SEGMENT_CONFIG.has(name)) found.add(name);
  };

  for (const statement of ast.body) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    // `next build --webpack` accepts type-only exports of these names.
    if (statement.exportKind === "type") continue;

    const declaration = statement.declaration;
    if (declaration?.type === "FunctionDeclaration") {
      collect(getAstName(declaration.id));
    } else if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations) {
        collect(getAstName(declarator.id));
      }
    }
    for (const specifier of statement.specifiers) {
      if (specifier.exportKind === "type") continue;
      collect(getAstName(specifier.local));
    }
  }

  return [...found];
}

function throwIfIncompatible(ast: Program): void {
  const exports = findIncompatibleSegmentConfigExports(ast);
  if (exports.length === 0) return;
  throw new Error(exports.map(createIncompatibleSegmentConfigMessage).join("\n"));
}

function hasUseClientDirective(ast: Program): boolean {
  for (const statement of ast.body) {
    if (statement.type !== "ExpressionStatement" || typeof statement.directive !== "string") {
      return false;
    }
    if (statement.directive === "use client") return true;
  }
  return false;
}

/**
 * Validates a `"use client"` entry on its source, before the RSC plugin turns
 * it into client reference proxies that rename its exports: Next.js checks the
 * client module itself. Returns whether the module is a `"use client"` entry,
 * which the check on compiled output then skips.
 */
export function validateCacheComponentsClientEntry(source: string, id: string): boolean {
  const lang = scriptParserLanguage(id);
  if (!lang) return false;
  const ast = parse(source, { lang });
  if (!ast || !hasUseClientDirective(ast)) return false;
  throwIfIncompatible(ast);
  return true;
}

/** Validates the compiled entry: MDX and other extensions arrive as JavaScript. */
export function validateCacheComponentsSegmentConfig(source: string, id: string): void {
  const ast = parse(source, { lang: scriptParserLanguage(id) ?? "jsx" });
  if (ast) throwIfIncompatible(ast);
}
