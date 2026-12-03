import path from "pathslash";
import type { ESTree } from "vite";
import {
  getAstName,
  parseProgram,
  scriptParserLanguage,
  staticStringValue,
  unwrapExpression,
} from "./ast-utils.js";

/** Cheap gate for the transform hook: only modules that mention `revalidate`. */
export const REVALIDATE_EXPORT_CANDIDATE_RE = /\brevalidate\b/;

const APP_SEGMENT_CONFIG_FILE_STEMS = new Set(["layout", "page", "route"]);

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

function staticNumberValue(node: ESTree.Node | null): number | null {
  if (node?.type === "Literal" && typeof node.value === "number") return node.value;
  if (node?.type === "UnaryExpression" && (node.operator === "-" || node.operator === "+")) {
    const argument = staticNumberValue(unwrapExpression(node.argument));
    if (argument === null) return null;
    return node.operator === "-" ? -argument : argument;
  }
  return null;
}

/**
 * Find an `export const revalidate` whose statically known value Next.js
 * rejects. Next validates segment config with
 * `z.union([z.number().int().nonnegative(), z.literal(false)])`
 * (build/segment-config/app/app-segment-config.ts) while collecting page data,
 * and again while rendering with `validateRevalidate()`
 * (server/lib/patch-fetch.ts). This only reports values both reject: strings,
 * `true`, `null`, negative numbers and `NaN`. Values read from other bindings
 * or expressions, `Infinity` and fractional numbers are left alone.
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

  const initializer = unwrapExpression(findExportedConstInitializer(program, "revalidate"));
  if (!initializer) return null;

  const stringValue = staticStringValue(initializer);
  if (stringValue !== null) return { value: stringValue };

  if (initializer.type === "Literal") {
    if (initializer.value === true || initializer.value === null) {
      return { value: initializer.value };
    }
  }

  if (initializer.type === "Identifier" && initializer.name === "NaN") {
    return { value: NaN };
  }

  const numberValue = staticNumberValue(initializer);
  if (numberValue !== null && numberValue < 0) return { value: numberValue };

  return null;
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

/** Whether `filePath` is an app layout, page or route module inside `appDir`. */
export function isAppSegmentConfigFile(appDir: string, filePath: string): boolean {
  const relative = path.relative(appDir, filePath);
  if (relative === "" || relative.startsWith("../") || path.isAbsolute(relative)) return false;
  const base = path.basename(filePath);
  const stem = base.slice(0, base.indexOf(".") === -1 ? base.length : base.indexOf("."));
  return APP_SEGMENT_CONFIG_FILE_STEMS.has(stem) && scriptParserLanguage(filePath) !== null;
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
