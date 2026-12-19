import type { ESTree } from "vite";
import { getAstName, parseProgram, scriptParserLanguage, unwrapExpression } from "./ast-utils.js";

/**
 * The values Next.js accepts for the `prefetch` route segment config.
 *
 * Ported from Next.js: PrefetchSchema in
 * packages/next/src/build/segment-config/app/app-segment-config.ts
 */
const APP_SEGMENT_PREFETCH_VALUES = ["auto", "partial", "force-disabled"] as const;

export type AppSegmentPrefetch = (typeof APP_SEGMENT_PREFETCH_VALUES)[number];

/**
 * Cheap pre-parse gate: only modules that mention `prefetch`, or hold a
 * `\u` escape that may spell it (`pre\u0066etch`), can export it.
 * Usable as a Rolldown `transform.filter.code` regex.
 */
export const APP_SEGMENT_PREFETCH_CANDIDATE_RE = /\bprefetch\b|\\u/;

function isAppSegmentPrefetch(value: unknown): value is AppSegmentPrefetch {
  return (APP_SEGMENT_PREFETCH_VALUES as readonly unknown[]).includes(value);
}

const SCRIPT_SOURCE_RE = /\.(?:js|jsx|ts|tsx)$/;

type StaticLiteral = { value: unknown };

/**
 * The value of a literal initializer, as Next.js's `extractExportedConstValue`
 * reads it. Anything else (an identifier, a call, an interpolated template)
 * is not statically known, and Next.js leaves the export out of its config.
 */
function staticLiteral(node: ESTree.Node | null | undefined): StaticLiteral | null {
  const expression = unwrapExpression(node);
  if (!expression) return null;
  if (expression.type === "Literal") {
    // Next.js extracts a RegExp literal (and so rejects it as a value), but
    // not a BigInt literal, which it leaves out of its config.
    if ("regex" in expression && expression.regex) {
      const { pattern, flags } = expression.regex;
      try {
        return { value: new RegExp(pattern, flags) };
      } catch {
        // Flags this runtime doesn't know: still an invalid value.
        return { value: {} };
      }
    }
    if (typeof expression.value === "bigint") return null;
    return { value: expression.value };
  }
  if (
    expression.type === "TemplateLiteral" &&
    expression.expressions.length === 0 &&
    expression.quasis.length === 1
  ) {
    return { value: expression.quasis[0]?.value.cooked ?? expression.quasis[0]?.value.raw };
  }
  if (expression.type === "Identifier" && expression.name === "undefined") {
    return { value: undefined };
  }
  return null;
}

/**
 * Whether the directive prologue holds "use client". Only real prologue
 * entries count: the parser sets `directive` on those, and not on a string
 * wrapped in parentheses, which is an ordinary expression statement.
 */
function hasUseClientDirective(program: ESTree.Program): boolean {
  for (const statement of program.body) {
    if (statement.type !== "ExpressionStatement" || typeof statement.directive !== "string") {
      return false;
    }
    const expression = statement.expression;
    if (expression.type === "Literal" && expression.value === "use client") return true;
  }
  return false;
}

/** `export const prefetch = <literal>`, the only form Next.js reads statically. */
function findExportedPrefetch(program: ESTree.Program): StaticLiteral | null {
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    const declaration = statement.declaration;
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
    for (const declarator of declaration.declarations) {
      if (getAstName(declarator.id) !== "prefetch" || !declarator.init) continue;
      return staticLiteral(declarator.init);
    }
  }
  return null;
}

/**
 * Next.js's `normalizeAppPath`: drops route groups, parallel slots and the
 * trailing `page`/`route` segment.
 */
function normalizeAppPath(page: string): string {
  const segments = page.split("/").filter((segment, index, all) => {
    if (segment === "") return false;
    if (segment.startsWith("(") && segment.endsWith(")")) return false;
    if (segment.startsWith("@")) return false;
    const isLast = index === all.length - 1;
    return !(isLast && (segment === "page" || segment === "route"));
  });
  return `/${segments.join("/")}`;
}

export type ValidateAppSegmentConfigOptions = {
  /** Whether `cacheComponents` is enabled in next.config. */
  cacheComponents: boolean;
  /** The module's path, as named in the "use client" diagnostic. */
  filePath: string;
  /** The module id, used to choose the parser language. */
  id: string;
  /**
   * The segment file's App path without its extension, such as
   * `/dashboard/page` or `/(shop)/layout`.
   */
  page: string;
};

/**
 * Validate the `prefetch` route segment config of an App Router page or
 * layout module, as Next.js does when it statically analyses the module.
 *
 * Ported from Next.js: getAppPageStaticInfo in
 * packages/next/src/build/analysis/get-page-static-info.ts, and the
 * `prefetch` message of parseAppSegmentConfig in
 * packages/next/src/build/segment-config/app/app-segment-config.ts
 */
export function validateAppSegmentConfig(code: string, options: ValidateAppSegmentConfigOptions) {
  // Next.js reads segment config only from script sources. Turbopack returns
  // the default config for any other extension (MDX included), and webpack's
  // parse of a raw MDX source fails and is ignored. Ported from Turbopack's
  // parse_segment_config_from_source in crates/next-core/src/segment_config.rs.
  if (!SCRIPT_SOURCE_RE.test(options.id) || options.id.endsWith(".d.ts")) return;
  if (!APP_SEGMENT_PREFETCH_CANDIDATE_RE.test(code)) return;

  let program: ESTree.Program;
  try {
    program = parseProgram(code, { lang: scriptParserLanguage(options.id) ?? "tsx" });
  } catch {
    // Syntax errors are reported by the module's own transform.
    return;
  }

  const prefetch = findExportedPrefetch(program);
  if (prefetch === null) return;

  const { page } = options;
  const route = normalizeAppPath(page);

  // The schema's `prefetch` is optional, so `undefined` passes it, but the
  // export still counts for the checks below, as in Next.js.
  if (prefetch.value !== undefined && !isAppSegmentPrefetch(prefetch.value)) {
    throw new Error(
      `Invalid segment configuration options detected for "${route}". Read more at https://nextjs.org/docs/app/api-reference/file-conventions/route-segment-config: ` +
        `Invalid prefetch value ${JSON.stringify(prefetch.value)} on "${route}", must be "auto", "partial", or "force-disabled". at "prefetch"`,
    );
  }

  if (hasUseClientDirective(program)) {
    throw new Error(
      `"prefetch" is a route segment config and can only be used when the segment is a Server Component module. Remove the "use client" directive from "${options.filePath}" to use this API.`,
    );
  }

  if (!options.cacheComponents) {
    throw new Error(
      `Route "${page}" cannot use \`export const prefetch = ...\` without enabling \`cacheComponents\`.`,
    );
  }
}
