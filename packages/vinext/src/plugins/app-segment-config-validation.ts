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
 * The route segment configs Next.js allows only in a Server Component module,
 * in the order it checks them. Ported from getAppPageStaticInfo in
 * packages/next/src/build/analysis/get-page-static-info.ts, and
 * server_only_route_configs in crates/next-core/src/segment_config.rs.
 */
const SERVER_ONLY_SEGMENT_CONFIGS = ["instant", "prefetch", "ensureStatic"] as const;

/**
 * Cheap pre-parse gate: only modules that mention one of the server-only
 * segment configs, or hold a `\u` escape that may spell one
 * (`pre\u0066etch`), can export it.
 * Usable as a Rolldown `transform.filter.code` regex.
 */
export const APP_SEGMENT_CONFIG_CANDIDATE_RE = /\b(?:instant|prefetch|ensureStatic)\b|\\u/;

function isAppSegmentPrefetch(value: unknown): value is AppSegmentPrefetch {
  return (APP_SEGMENT_PREFETCH_VALUES as readonly unknown[]).includes(value);
}

/**
 * The keys of Next.js's strict InstantConfigObjectSchema
 * (packages/next/src/build/segment-config/app/app-segment-config.ts).
 */
const INSTANT_CONFIG_KEYS = new Set([
  "level",
  "unstable_samples",
  "unstable_from",
  "unstable_disableValidation",
  "unstable_disableDevValidation",
  "unstable_disableBuildValidation",
]);

/**
 * Whether an `instant` value has the shape Next.js's InstantConfigSchema
 * accepts: `true`, `false`, or an object with only the schema's keys. The
 * object's property values are not checked.
 */
function hasInstantConfigShape(value: unknown): boolean {
  if (value === true || value === false) return true;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (value instanceof RegExp) return false;
  return Object.keys(value).every((key) => INSTANT_CONFIG_KEYS.has(key));
}

const SCRIPT_SOURCE_RE = /\.(?:js|jsx|ts|tsx)$/;

/**
 * Whether Next.js statically analyses a module's segment config. Turbopack
 * returns the default config for any other extension (MDX included), and
 * webpack's parse of a raw MDX source fails and is ignored. Ported from
 * Turbopack's parse_segment_config_from_source in
 * crates/next-core/src/segment_config.rs.
 */
export function isAppSegmentScriptSource(id: string): boolean {
  return SCRIPT_SOURCE_RE.test(id) && !id.endsWith(".d.ts");
}

type StaticLiteral = { value: unknown };

/**
 * The value of a literal initializer, as Next.js's `extractExportedConstValue`
 * reads it (packages/next/src/build/analysis/extract-const-value.ts), arrays
 * and objects of literals included. Anything else (an identifier, a call, an
 * interpolated template, a spread) is not statically known, and Next.js leaves
 * the export out of its config.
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
  if (expression.type === "ArrayExpression") {
    const array: unknown[] = [];
    for (const element of expression.elements) {
      // A hole reads as undefined; a spread is unsupported.
      if (element === null) {
        array.push(undefined);
        continue;
      }
      if (element.type === "SpreadElement") return null;
      const item = staticLiteral(element);
      if (item === null) return null;
      array.push(item.value);
    }
    return { value: array };
  }
  if (expression.type === "ObjectExpression") {
    const object: Record<string, unknown> = {};
    for (const property of expression.properties) {
      // Only `key: value` pairs with an identifier or string key: no spread,
      // shorthand, method, accessor or computed key.
      if (
        property.type !== "Property" ||
        property.kind !== "init" ||
        property.method ||
        property.shorthand ||
        property.computed
      ) {
        return null;
      }
      const { key } = property;
      let name: string;
      if (key.type === "Identifier") name = key.name;
      else if (key.type === "Literal" && typeof key.value === "string") name = key.value;
      else return null;
      const item = staticLiteral(property.value);
      if (item === null) return null;
      object[name] = item.value;
    }
    return { value: object };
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

/** `export const <name> = <literal>`, the only form Next.js reads statically. */
function findExportedConst(program: ESTree.Program, name: string): StaticLiteral | null {
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    const declaration = statement.declaration;
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
    for (const declarator of declaration.declarations) {
      if (getAstName(declarator.id) !== name || !declarator.init) continue;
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
  /**
   * Whether `cacheComponents` counts as enabled for this module: false for a
   * dynamic metadata file, which Next.js analyses with an empty next.config.
   */
  cacheComponents: boolean;
  /**
   * Whether the RSC transform's segment config check rejects an `instant`
   * export in this module itself: the app's cacheComponents is off, and the
   * module is one of the App entries that check covers (not the root
   * not-found).
   */
  instantRejectedByRscTransform: boolean;
  /** The module's path, as named in the "use client" diagnostic. */
  filePath: string;
  /** The module id, used to choose the parser language. */
  id: string;
  /**
   * The segment file's App path without its extension, such as
   * `/dashboard/page` or `/(shop)/layout`.
   */
  page: string;
  /**
   * Check only the value, as a Next.js build does when it parses the loaded
   * module's exports (collectSegments): for a default rendered in place of a
   * page, and for a source Next.js doesn't statically analyse (MDX). That
   * pass skips Client Components, and has no "use client" or
   * `cacheComponents` check.
   */
  valueOnly?: boolean;
};

/**
 * Validate the server-only route segment configs (`instant`, `prefetch`,
 * `ensureStatic`) of an App Router page or layout module, as Next.js does
 * when it statically analyses the module: the `prefetch` value, that the
 * module is a Server Component, and that cacheComponents is enabled.
 *
 * Ported from Next.js: getAppPageStaticInfo in
 * packages/next/src/build/analysis/get-page-static-info.ts, and the
 * `prefetch` message of parseAppSegmentConfig in
 * packages/next/src/build/segment-config/app/app-segment-config.ts
 */
export function validateAppSegmentConfig(code: string, options: ValidateAppSegmentConfigOptions) {
  if (!APP_SEGMENT_CONFIG_CANDIDATE_RE.test(code)) return;
  const valueOnly = options.valueOnly === true || !isAppSegmentScriptSource(options.id);

  let program: ESTree.Program;
  try {
    program = parseProgram(code, { lang: scriptParserLanguage(options.id) ?? "tsx" });
  } catch {
    // Syntax errors are reported by the module's own transform.
    return;
  }

  const exported = new Map<(typeof SERVER_ONLY_SEGMENT_CONFIGS)[number], StaticLiteral>();
  for (const exportName of SERVER_ONLY_SEGMENT_CONFIGS) {
    const value = findExportedConst(program, exportName);
    if (value !== null) exported.set(exportName, value);
  }
  if (exported.size === 0) return;

  const { page } = options;
  const route = normalizeAppPath(page);

  // The value checks run only for a module exporting `prefetch`.
  const prefetch = exported.get("prefetch");
  if (prefetch !== undefined) {
    // collectSegments parses only Server Component modules (attach in
    // packages/next/src/build/segment-config/app/app-segments.ts).
    if (valueOnly && hasUseClientDirective(program)) return;

    // parseAppSegmentConfig checks every value first, `instant` before
    // `prefetch`, and reports every invalid one. Each schema entry is
    // optional, so `undefined` passes it, but the export still counts for the
    // checks below, as in Next.js.
    const instant = exported.get("instant");
    const issues: string[] = [];
    if (
      instant !== undefined &&
      instant.value !== undefined &&
      !hasInstantConfigShape(instant.value)
    ) {
      issues.push(
        `Invalid instant value ${JSON.stringify(instant.value)} on "${route}", must be \`true\`, \`false\`, or an object. Read more at https://nextjs.org/docs/messages/invalid-instant-configuration at "instant"`,
      );
    }
    if (prefetch.value !== undefined && !isAppSegmentPrefetch(prefetch.value)) {
      issues.push(
        `Invalid prefetch value ${JSON.stringify(prefetch.value)} on "${route}", must be "auto", "partial", or "force-disabled". at "prefetch"`,
      );
    }
    if (issues.length > 0) {
      throw new Error(
        `Invalid segment configuration options detected for "${route}". Read more at https://nextjs.org/docs/app/api-reference/file-conventions/route-segment-config: ` +
          issues.join("; "),
      );
    }
  }
  if (valueOnly) return;

  // Next.js runs these checks in SERVER_ONLY_SEGMENT_CONFIGS order, so a
  // module exporting several reports the first.
  for (const exportName of exported.keys()) {
    if (hasUseClientDirective(program)) {
      throw new Error(
        `"${exportName}" is a route segment config and can only be used when the segment is a Server Component module. Remove the "use client" directive from "${options.filePath}" to use this API.`,
      );
    }

    if (!options.cacheComponents) {
      // A Server Component exporting only `instant` is left to the RSC
      // transform's "requires `nextConfig.cacheComponents`" check, where
      // that check covers the module.
      if (exported.size === 1 && exportName === "instant" && options.instantRejectedByRscTransform)
        return;
      throw new Error(
        `Route "${page}" cannot use \`export const ${exportName} = ...\` without enabling \`cacheComponents\`.`,
      );
    }
  }
}
