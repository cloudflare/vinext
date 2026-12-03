import path from "pathslash";
import type { ESTree } from "vite";
import {
  collectBindingNames,
  getAstName,
  parseProgram,
  scriptParserLanguage,
  staticStringValue,
  unwrapExpression,
  type ScriptParserLanguage,
} from "./ast-utils.js";
import type { ValidFileMatcher } from "../routing/file-matcher.js";

/** Cheap gate for the transform hook: only modules that mention `revalidate`. */
export const REVALIDATE_EXPORT_CANDIDATE_RE = /\brevalidate\b/;

/** MDX pages are checked once an MDX plugin has compiled them to JavaScript. */
export const MDX_MODULE_ID_RE = /\.mdx$/i;

/**
 * Which Next.js check to mirror:
 * - `build`: `next build` parses the evaluated exports with
 *   `z.union([z.number().int().nonnegative(), z.literal(false)])` in
 *   `parseAppSegmentConfig` (build/segment-config/app/app-segment-config.ts)
 *   while collecting page data.
 * - `dev`: the dev server checks the value when the segment renders, with
 *   `validateRevalidate()` (server/lib/patch-fetch.ts, called from
 *   create-component-tree.tsx), which also accepts `Infinity`, fractions and
 *   numbers above -1.
 */
export type RevalidateCheck = "build" | "dev";

type InvalidRevalidateValue = { value: unknown };

/**
 * Top-level bindings by name. A `const` declared with a plain identifier maps
 * to its initializer; every other binding (imports, functions, classes, `let`,
 * `var`, destructuring) maps to `null` because its value isn't known here.
 */
type TopLevelBindings = Map<string, ESTree.Expression | null>;

function collectTopLevelBindings(program: ESTree.Program): TopLevelBindings {
  const bindings: TopLevelBindings = new Map();
  const addUnknown = (node: ESTree.Node | null | undefined) => {
    const names = new Set<string>();
    collectBindingNames(node, names);
    for (const name of names) bindings.set(name, null);
  };

  for (const statement of program.body) {
    if (statement.type === "ImportDeclaration") {
      for (const specifier of statement.specifiers) bindings.set(specifier.local.name, null);
      continue;
    }
    const declaration =
      statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
        ? statement.declaration
        : statement;
    if (!declaration) continue;
    if (declaration.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations) {
        if (declaration.kind === "const" && declarator.id.type === "Identifier") {
          bindings.set(declarator.id.name, declarator.init ?? null);
        } else {
          addUnknown(declarator.id);
        }
      }
      continue;
    }
    if (
      declaration.type === "FunctionDeclaration" ||
      declaration.type === "ClassDeclaration" ||
      declaration.type === "TSEnumDeclaration" ||
      declaration.type === "TSModuleDeclaration"
    ) {
      const name = getAstName(declaration.id);
      if (name) bindings.set(name, null);
    }
  }
  return bindings;
}

/**
 * The initializer of the module's `revalidate` export: `export const
 * revalidate = ...`, or `export { name as revalidate }` naming a top-level
 * `const`. Other export forms aren't followed.
 */
function findRevalidateExportInitializer(
  program: ESTree.Program,
  bindings: TopLevelBindings,
): ESTree.Expression | null {
  for (const statement of program.body) {
    // Type-only exports are erased, so they export no runtime value.
    if (statement.type !== "ExportNamedDeclaration" || statement.exportKind === "type") continue;
    const declaration = statement.declaration;
    if (declaration?.type === "VariableDeclaration") {
      if (declaration.kind !== "const") continue;
      for (const declarator of declaration.declarations) {
        if (getAstName(declarator.id) === "revalidate") return declarator.init ?? null;
      }
      continue;
    }
    if (statement.source) continue;
    for (const specifier of statement.specifiers) {
      if (specifier.exportKind === "type" || getAstName(specifier.exported) !== "revalidate") {
        continue;
      }
      const local = getAstName(specifier.local);
      return local ? (bindings.get(local) ?? null) : null;
    }
  }
  return null;
}

const NOT_STATIC = Symbol("not static");

/**
 * The value of a literal expression: strings, numbers, booleans, `null`,
 * `NaN`, `Infinity`, regular expressions, top-level `const` references to
 * these, and arrays or objects made only of them. Anything that depends on
 * another kind of binding or on a computation isn't static.
 */
function staticLiteralValue(
  input: ESTree.Node | null,
  bindings: TopLevelBindings,
  resolving: Set<string> = new Set(),
): unknown {
  const node = unwrapExpression(input);
  if (!node) return NOT_STATIC;

  const stringValue = staticStringValue(node);
  if (stringValue !== null) return stringValue;

  if (node.type === "Literal") {
    if ("regex" in node && node.regex) {
      try {
        return new RegExp(node.regex.pattern, node.regex.flags);
      } catch {
        return NOT_STATIC;
      }
    }
    if (typeof node.value === "bigint") return NOT_STATIC;
    return node.value;
  }
  if (node.type === "Identifier") {
    if (bindings.has(node.name)) {
      const initializer = bindings.get(node.name);
      if (!initializer || resolving.has(node.name)) return NOT_STATIC;
      resolving.add(node.name);
      const value = staticLiteralValue(initializer, bindings, resolving);
      resolving.delete(node.name);
      return value;
    }
    if (node.name === "NaN") return NaN;
    if (node.name === "Infinity") return Infinity;
    return NOT_STATIC;
  }
  if (node.type === "UnaryExpression" && (node.operator === "-" || node.operator === "+")) {
    const argument = staticLiteralValue(node.argument, bindings, resolving);
    if (typeof argument !== "number") return NOT_STATIC;
    return node.operator === "-" ? -argument : argument;
  }
  if (node.type === "ArrayExpression") {
    const values: unknown[] = [];
    for (const element of node.elements) {
      if (!element || element.type === "SpreadElement") return NOT_STATIC;
      const value = staticLiteralValue(element, bindings, resolving);
      if (value === NOT_STATIC) return NOT_STATIC;
      values.push(value);
    }
    return values;
  }
  if (node.type === "ObjectExpression") {
    const value: Record<string, unknown> = {};
    for (const property of node.properties) {
      if (property.type !== "Property" || property.kind !== "init" || property.computed) {
        return NOT_STATIC;
      }
      if (property.method || property.shorthand) return NOT_STATIC;
      const key =
        property.key.type === "Identifier"
          ? property.key.name
          : property.key.type === "Literal" &&
              (typeof property.key.value === "string" || typeof property.key.value === "number")
            ? String(property.key.value)
            : null;
      if (key === null) return NOT_STATIC;
      const propertyValue = staticLiteralValue(property.value, bindings, resolving);
      if (propertyValue === NOT_STATIC) return NOT_STATIC;
      value[key] = propertyValue;
    }
    return value;
  }
  return NOT_STATIC;
}

function isValidRevalidate(value: unknown, check: RevalidateCheck): boolean {
  if (value === false) return true;
  if (typeof value !== "number") return false;
  if (check === "build") return Number.isInteger(value) && value >= 0;
  return value === Infinity || (!Number.isNaN(value) && value > -1);
}

function parserLanguage(id: string): ScriptParserLanguage | null {
  return scriptParserLanguage(id) ?? (MDX_MODULE_ID_RE.test(id.split(/[?#]/, 1)[0]) ? "jsx" : null);
}

/**
 * Find an `export const revalidate` whose statically known value the given
 * Next.js check rejects. Values that depend on other expressions are left
 * alone. MDX ids are parsed as the JavaScript an MDX plugin compiled them to.
 */
export function findInvalidRevalidateValue(
  code: string,
  id: string,
  check: RevalidateCheck,
): InvalidRevalidateValue | null {
  const lang = parserLanguage(id);
  if (!lang) return null;

  let program: ESTree.Program;
  try {
    program = parseProgram(code, { lang });
  } catch {
    // Syntax errors are reported by the normal transform pipeline.
    return null;
  }

  const bindings = collectTopLevelBindings(program);
  const initializer = findRevalidateExportInitializer(program, bindings);
  if (!initializer) return null;

  const value = staticLiteralValue(initializer, bindings);
  if (value === NOT_STATIC || isValidRevalidate(value, check)) return null;
  return { value };
}

/** Next's message for an invalid `revalidate`, for the given check. */
export function invalidRevalidateMessage(
  value: unknown,
  route: string,
  check: RevalidateCheck,
): string {
  if (check === "dev") {
    return `Invalid revalidate value "${String(value)}" on "${route}", must be a non-negative number or false`;
  }
  // formatZodError joins one line per zod issue. A number fails `int()` and
  // `nonnegative()` separately, so -0.5 reports two issues.
  const issue = `Invalid revalidate value ${JSON.stringify(
    value,
  )} on "${route}", must be a non-negative number or false at "revalidate"`;
  const issueCount =
    typeof value === "number" && !Number.isNaN(value)
      ? Number(!Number.isInteger(value)) + Number(value < 0)
      : 1;
  return `Invalid segment configuration options detected for "${route}". Read more at https://nextjs.org/docs/app/api-reference/file-conventions/route-segment-config: ${Array.from(
    { length: issueCount },
    () => issue,
  ).join("; ")}`;
}

/**
 * The route Next.js names in the error: the segment's app path with route
 * groups and parallel slots removed (`normalizeAppPath`).
 */
export function appSegmentRoute(appDir: string, filePath: string): string {
  const relativeDir = path.relative(appDir, path.dirname(filePath));
  const segments = relativeDir
    .split("/")
    .filter(
      (segment) =>
        segment !== "" &&
        segment !== "." &&
        !(segment.startsWith("(") && segment.endsWith(")")) &&
        !segment.startsWith("@"),
    );
  return `/${segments.join("/")}`;
}

/**
 * Whether `filePath` is an app layout, page or route module inside `appDir`,
 * named with a configured page extension.
 */
export function isAppSegmentConfigFile(
  appDir: string,
  filePath: string,
  fileMatcher: ValidFileMatcher,
): boolean {
  const relative = path.relative(appDir, filePath);
  if (relative === "" || relative.startsWith("../") || path.isAbsolute(relative)) return false;
  // Like Next's collectAppFiles() (`ignorePartFilter`), a file under a
  // private `_folder` isn't a route segment.
  if (relative.split("/").some((part) => part.startsWith("_"))) return false;
  return fileMatcher.isAppRouterPage(filePath) || fileMatcher.isAppLayoutFile(filePath);
}

type AppDefaultRoute = {
  pagePath: string | null;
  parallelSlots: readonly {
    pagePath: string | null;
    defaultPath: string | null;
    interceptingRoutes: readonly { ownerDefaultPath?: string | null }[];
  }[];
};

/**
 * The `default` files a route renders as a fallback. Next's
 * collectAppPageSegments() loads a `default` only on a `__DEFAULT__` branch of
 * the loader tree, so any other file named `default` (a component a page
 * imports, say) isn't a segment. The fallbacks are:
 * - a route's own page when it's a `default` (a layout-only directory's
 *   default, or the children default of a slot sub-route);
 * - the default of a slot the route doesn't match;
 * - while a slot intercepts, the owner's default in its children and the
 *   other slots' defaults.
 */
export function collectAppDefaultSegmentPaths(
  routes: readonly AppDefaultRoute[],
  isDefaultFile: (filePath: string) => boolean,
): Set<string> {
  const paths = new Set<string>();
  for (const route of routes) {
    if (route.pagePath && isDefaultFile(route.pagePath)) paths.add(route.pagePath);
    for (const slot of route.parallelSlots) {
      if (slot.defaultPath && !slot.pagePath) paths.add(slot.defaultPath);
      if (slot.interceptingRoutes.length === 0) continue;
      for (const intercept of slot.interceptingRoutes) {
        if (intercept.ownerDefaultPath) paths.add(intercept.ownerDefaultPath);
      }
      for (const other of route.parallelSlots) {
        if (other !== slot && other.defaultPath) paths.add(other.defaultPath);
      }
    }
  }
  return paths;
}

/**
 * Throws Next's error for an invalid static `revalidate`. `route` defaults to
 * the segment's app route; a dynamic metadata route passes its pathname, as
 * Next's collectAppRouteSegments() does (`definition.pathname`).
 */
export function validateAppSegmentRevalidate(
  code: string,
  appDir: string,
  filePath: string,
  check: RevalidateCheck,
  route = appSegmentRoute(appDir, filePath),
): void {
  const invalid = findInvalidRevalidateValue(code, filePath, check);
  if (!invalid) return;
  throw new Error(invalidRevalidateMessage(invalid.value, route, check));
}
