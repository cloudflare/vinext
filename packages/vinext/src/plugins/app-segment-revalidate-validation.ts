import path from "pathslash";
import type { ESTree } from "vite";
import {
  getAstName,
  parseProgram,
  scriptParserLanguage,
  staticStringValue,
  unwrapExpression,
} from "./ast-utils.js";
import type { ValidFileMatcher } from "../routing/file-matcher.js";

/** Cheap gate for the transform hook: only modules that mention `revalidate`. */
export const REVALIDATE_EXPORT_CANDIDATE_RE = /\brevalidate\b/;

type InvalidRevalidateValue = { value: unknown };

function findExportedConstInitializer(
  program: ESTree.Program,
  name: string,
): ESTree.Expression | null {
  for (const statement of program.body) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    const declaration = statement.declaration;
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
    for (const declarator of declaration.declarations) {
      if (getAstName(declarator.id) === name) return declarator.init ?? null;
    }
  }
  return null;
}

const NOT_STATIC = Symbol("not static");

/**
 * The value of a literal expression: strings, numbers, booleans, `null`,
 * `NaN`, regular expressions, and arrays or objects made only of these.
 * Anything that depends on another binding or a computation isn't static.
 */
function staticLiteralValue(input: ESTree.Node | null): unknown {
  const node = unwrapExpression(input);
  if (!node) return NOT_STATIC;

  const stringValue = staticStringValue(node);
  if (stringValue !== null) return stringValue;

  if (node.type === "Literal") {
    // JSON.stringify, which Next uses in the message, prints a RegExp as {}.
    if ("regex" in node && node.regex) return {};
    if (typeof node.value === "bigint") return NOT_STATIC;
    return node.value;
  }
  if (node.type === "Identifier" && node.name === "NaN") return NaN;
  if (node.type === "Identifier" && node.name === "Infinity") return Infinity;
  if (node.type === "UnaryExpression" && (node.operator === "-" || node.operator === "+")) {
    const argument = staticLiteralValue(node.argument);
    if (typeof argument !== "number") return NOT_STATIC;
    return node.operator === "-" ? -argument : argument;
  }
  if (node.type === "ArrayExpression") {
    const values: unknown[] = [];
    for (const element of node.elements) {
      if (!element || element.type === "SpreadElement") return NOT_STATIC;
      const value = staticLiteralValue(element);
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
      const propertyValue = staticLiteralValue(property.value);
      if (propertyValue === NOT_STATIC) return NOT_STATIC;
      value[key] = propertyValue;
    }
    return value;
  }
  return NOT_STATIC;
}

/**
 * Find an `export const revalidate` whose statically known value Next.js
 * rejects. Next validates segment config with
 * `z.union([z.number().int().nonnegative(), z.literal(false)])`
 * (build/segment-config/app/app-segment-config.ts) while collecting page data,
 * and again while rendering with `validateRevalidate()`
 * (server/lib/patch-fetch.ts). This only reports values both reject: strings,
 * `true`, `null`, arrays, objects, regular expressions, `NaN` and numbers of
 * -1 or less. Values read from other bindings or expressions, `Infinity`,
 * fractional numbers and numbers between -1 and 0 are left alone.
 */
export function findInvalidRevalidateValue(
  code: string,
  id: string,
): InvalidRevalidateValue | null {
  const lang = scriptParserLanguage(id);
  if (!lang) return null;

  let program: ESTree.Program;
  try {
    program = parseProgram(code, { lang });
  } catch {
    // Syntax errors are reported by the normal transform pipeline.
    return null;
  }

  const initializer = findExportedConstInitializer(program, "revalidate");
  if (!initializer) return null;

  const value = staticLiteralValue(initializer);
  if (value === NOT_STATIC || value === false) return null;
  if (typeof value === "number") {
    // validateRevalidate() accepts any number above -1 and Infinity.
    return Number.isNaN(value) || value <= -1 ? { value } : null;
  }
  return { value };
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
  return fileMatcher.isAppRouterPage(filePath) || fileMatcher.isAppLayoutFile(filePath);
}

export function validateAppSegmentRevalidate(code: string, appDir: string, filePath: string): void {
  const invalid = findInvalidRevalidateValue(code, filePath);
  if (!invalid) return;
  throw new Error(
    `Invalid revalidate value ${JSON.stringify(invalid.value)} on "${appSegmentRoute(
      appDir,
      filePath,
    )}", must be a non-negative number or false`,
  );
}
