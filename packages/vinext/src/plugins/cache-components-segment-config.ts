import path from "pathslash";
import { escapeRegExp } from "../utils/regex.js";
import { getAstName, parseProgram, scriptParserLanguage } from "./ast-utils.js";

/**
 * The config an App Router entry's route segment config is checked against:
 * `cacheComponents` on, only `experimental.useCache` on, or neither.
 */
export type SegmentConfigCheckMode = "cacheComponents" | "useCache" | "neither";

function incompatibleWithCacheComponents(segment: string): string {
  return (
    `Route segment config "${segment}" is not compatible with \`nextConfig.cacheComponents\`. ` +
    "Please remove it. Read more: https://nextjs.org/docs/app/guides/migrating-to-cache-components"
  );
}

function incompatibleWithUseCache(segment: string): string {
  return (
    `Route segment config "${segment}" is not compatible with ` +
    "`nextConfig.experimental.useCache`. Please remove it."
  );
}

function requiresCacheComponents(segment: string): string {
  return `Route segment config "${segment}" requires \`nextConfig.cacheComponents\` to be enabled.`;
}

/**
 * The route segment config exports each mode rejects, with their messages.
 * Ported from Next.js's `assert_invalid_api` in
 * crates/next-custom-transforms/src/transforms/react_server_components.rs.
 */
const SEGMENT_CONFIG_RULES: Record<
  SegmentConfigCheckMode,
  ReadonlyMap<string, (segment: string) => string>
> = {
  cacheComponents: new Map(
    ["dynamic", "dynamicParams", "fetchCache", "revalidate", "experimental_ppr", "runtime"].map(
      (name) => [name, incompatibleWithCacheComponents],
    ),
  ),
  useCache: new Map([
    ["runtime", incompatibleWithUseCache],
    ["instant", requiresCacheComponents],
  ]),
  neither: new Map([["instant", requiresCacheComponents]]),
};

/**
 * Per mode, whether a module can export one of the names the mode rejects:
 * it mentions one, or has a Unicode escape, since an exported name can be
 * spelled with one. Others are not parsed.
 */
const SEGMENT_CONFIG_MODE_CANDIDATE_RE: Record<SegmentConfigCheckMode, RegExp> = {
  cacheComponents:
    /\b(?:dynamic|dynamicParams|fetchCache|revalidate|experimental_ppr|runtime)\b|\\u/,
  useCache: /\b(?:runtime|instant)\b|\\u/,
  neither: /\binstant\b|\\u/,
};

/**
 * Cheap `code` filter for the compiled-entry hook: only modules mentioning
 * one of the names a mode rejects are parsed.
 */
export const SEGMENT_CONFIG_CANDIDATE_RE =
  /\b(?:dynamic|dynamicParams|fetchCache|revalidate|experimental_ppr|runtime|instant)\b/;

/**
 * The same filter for the source hook, which also lets through modules with
 * a Unicode escape, since an exported name can be spelled with one.
 */
export const SEGMENT_CONFIG_SOURCE_CANDIDATE_RE =
  /\b(?:dynamic|dynamicParams|fetchCache|revalidate|experimental_ppr|runtime|instant)\b|\\u/;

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
 * Returns the route segment config names a module exports that the mode
 * rejects, in source order. Like Next.js, it reads exported function and
 * variable declarations and the local name of export specifiers.
 */
function findIncompatibleSegmentConfigExports(
  ast: Program,
  mode: SegmentConfigCheckMode,
): string[] {
  const rules = SEGMENT_CONFIG_RULES[mode];
  const found = new Set<string>();
  const collect = (name: string | null): void => {
    if (name && rules.has(name)) found.add(name);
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

/**
 * The path a route segment config error names its module by. Like both Next.js
 * bundlers, that is the `./`-prefixed path relative to the project directory
 * (`./app/blog/route.ts`). A vinext `appDir` option may point outside the root,
 * where Next.js has no equivalent: there the relative path would climb out of
 * the root (`../routes/app/page.tsx`), or, on Windows across drives, not be
 * relative at all (`D:/routes/app/page.tsx`), so the module's canonical
 * absolute path is named instead. `pathImpl` is the platform's `pathslash`, and
 * is a parameter only so both platforms can be tested.
 */
export function segmentConfigErrorModulePath(
  canonicalRoot: string,
  canonicalModulePath: string,
  pathImpl: Pick<typeof path, "relative" | "isAbsolute"> = path,
): string {
  const relative = pathImpl.relative(canonicalRoot, canonicalModulePath);
  if (pathImpl.isAbsolute(relative) || relative === ".." || relative.startsWith("../")) {
    return canonicalModulePath;
  }
  return `./${relative}`;
}

/**
 * Where a route segment config error names its module: `filePath` is the path
 * from `segmentConfigErrorModulePath`, and `build` is whether the check runs in
 * a build, rather than in dev.
 */
export type SegmentConfigErrorLocation = { filePath: string; build: boolean };

/**
 * Throws the messages for every rejected export. Both Next.js bundlers name the
 * module by `location.filePath` (`./app/blog/route.ts`), but in different places.
 * In dev, Next.js puts the path in the error's source location and keeps the
 * message to the incompatibility text, so the path goes on the error's `id`,
 * which Vite keeps for its overlay's file field. In a build, Rolldown replaces
 * that `id` with the absolute module id in its `[plugin …] <id>` header, so the
 * path leads the message, which is the only place the build log shows it.
 */
function throwIfIncompatible(
  ast: Program,
  mode: SegmentConfigCheckMode,
  location: SegmentConfigErrorLocation,
): void {
  const exports = findIncompatibleSegmentConfigExports(ast, mode);
  if (exports.length === 0) return;
  const messages = exports.map((name) => SEGMENT_CONFIG_RULES[mode].get(name)!(name));
  if (location.build) throw new Error([location.filePath, ...messages].join("\n"));
  throw Object.assign(new Error(messages.join("\n")), { id: location.filePath });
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
export function validateCacheComponentsSourceEntry(
  source: string,
  id: string,
  mode: SegmentConfigCheckMode,
  location: SegmentConfigErrorLocation,
): void {
  const lang = scriptParserLanguage(id);
  if (!lang || !SEGMENT_CONFIG_MODE_CANDIDATE_RE[mode].test(source)) return;
  const ast = parse(source, { lang });
  if (ast) throwIfIncompatible(ast, mode, location);
}

/**
 * Validates an entry that only becomes JavaScript when compiled, such as MDX,
 * on the compiled module.
 */
export function validateCacheComponentsCompiledEntry(
  source: string,
  mode: SegmentConfigCheckMode,
  location: SegmentConfigErrorLocation,
): void {
  if (!SEGMENT_CONFIG_MODE_CANDIDATE_RE[mode].test(source)) return;
  const ast = parse(source, { lang: "jsx" });
  if (ast) throwIfIncompatible(ast, mode, location);
}
