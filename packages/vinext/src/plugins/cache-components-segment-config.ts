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
 * Static `id.include` filter for the check's transform hooks: the basenames of
 * the App Router entries Next.js checks, with any extension, so other modules
 * are rejected before the hook is called. `createAppEntryFileRegex` then
 * applies the configured page extensions.
 */
export const APP_ENTRY_BASENAME_RE =
  /[\\/](?:page|layout|route|icon\d?|apple-icon\d?|opengraph-image\d?|twitter-image\d?|sitemap|robots|manifest)\.[^\\/?#]+(?:[?#].*)?$/;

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

/** Whether the entry is a script module, checked on its source. */
export function isScriptEntry(id: string): boolean {
  return scriptParserLanguage(id) !== null;
}

/**
 * Validates a script entry on its source, as Next.js checks the module before
 * TypeScript is stripped and before the RSC plugin replaces a "use client"
 * module's exports with client reference proxies: neither the exports those
 * synthesize nor the names they rename are the module's own.
 */
export function validateCacheComponentsSourceEntry(source: string, id: string): void {
  const lang = scriptParserLanguage(id);
  if (!lang) return;
  const ast = parse(source, { lang });
  if (ast) throwIfIncompatible(ast);
}

/**
 * Validates an entry that only becomes JavaScript when compiled, such as MDX,
 * on the compiled module.
 */
export function validateCacheComponentsCompiledEntry(source: string): void {
  const ast = parse(source, { lang: "jsx" });
  if (ast) throwIfIncompatible(ast);
}
