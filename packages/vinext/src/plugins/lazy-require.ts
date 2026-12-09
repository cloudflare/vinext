/**
 * `require()` calls inside a function stay lazy in production builds.
 *
 * webpack and Turbopack evaluate a `require()` when the call runs, so a
 * module only some code path needs (or one that throws, like
 * test/e2e/app-dir/non-root-project-monorepo's `app/separate-file.ts`, which a
 * page requires from a function it calls in development only) is never
 * executed by importing its requirer.
 *
 * vite-plugin-commonjs (`generateImport` in its dist) turns every literal
 * `require("x")`, at any depth, into a hoisted `import * as __CJS__import__N__
 * from "x"`. Hoisting a call from a function body makes the module run when
 * its requirer is imported. In a build, Rolldown bundles `require()` itself
 * and keeps it lazy: a required module is wrapped and initialized on the first
 * call. So the build hides the calls inside functions from
 * vite-plugin-commonjs and gives them back to Rolldown afterwards. The dev
 * server has no bundler to do this, and keeps the hoisted imports.
 *
 * The callee is renamed to a placeholder of the same length as `require`, so
 * vite-plugin-commonjs's source map positions stay valid when it is renamed
 * back.
 */
import type { ESTree } from "vite";
import {
  forEachAstChild,
  isIdentifierNamed,
  parseProgram,
  scriptParserLanguage,
  staticStringValue,
  unwrapExpression,
} from "./ast-utils.js";
import { isFunctionNode } from "./ast-scope.js";

/** Seven characters, as `require`, and not an identifier source code uses. */
export const LAZY_REQUIRE_PLACEHOLDER = "$_lzrq$";

/**
 * The code with the callee of each literal `require()` call inside a function
 * renamed to {@link LAZY_REQUIRE_PLACEHOLDER}, or `null` when there is none
 * (or the code cannot be parsed, or already contains the placeholder).
 */
export function maskFunctionScopedRequires(code: string, id: string): string | null {
  if (!mayHaveFunctionScopedRequire(code) || code.includes(LAZY_REQUIRE_PLACEHOLDER)) return null;
  let ast: ESTree.Program;
  try {
    ast = parseProgram(code, { lang: scriptParserLanguage(id) ?? "jsx" });
  } catch {
    return null;
  }

  const callees: Array<{ start: number; end: number }> = [];
  function visit(node: ESTree.Node, inFunction: boolean): void {
    const nested = inFunction || isFunctionNode(node);
    if (nested && node.type === "CallExpression") {
      const callee = unwrapExpression(node.callee);
      if (
        callee &&
        isIdentifierNamed(callee, "require") &&
        node.arguments.length === 1 &&
        staticStringValue(unwrapExpression(node.arguments[0])) !== null &&
        callee.end - callee.start === LAZY_REQUIRE_PLACEHOLDER.length
      ) {
        callees.push({ start: callee.start, end: callee.end });
      }
    }
    forEachAstChild(node, (child) => visit(child, nested));
  }
  for (const statement of ast.body) visit(statement, false);
  if (callees.length === 0) return null;

  let masked = "";
  let cursor = 0;
  for (const { start, end } of callees.sort((a, b) => a.start - b.start)) {
    masked += code.slice(cursor, start) + LAZY_REQUIRE_PLACEHOLDER;
    cursor = end;
  }
  return masked + code.slice(cursor);
}

// A literal `require("x")` / `require('x')` / require(`x`) call.
const LITERAL_REQUIRE_CALL_RE = /\brequire\s*\(\s*["'`]/g;
// What opens a function body: `function`, an arrow, or `) {` (a method, and
// also an `if (…) {`, which only costs a parse).
const FUNCTION_START_RE = /\bfunction\b|=>|\)\s*\{/;

/**
 * Cheap string precheck that runs before any parse, on every module the
 * CommonJS transform sees in a build: a `require()` inside a function comes
 * after the start of that function, so there must be a literal require call
 * with a function start somewhere before it. Modules whose requires all
 * precede their first function (the usual CommonJS prologue) skip the parse.
 */
function mayHaveFunctionScopedRequire(code: string): boolean {
  if (!code.includes("require")) return false;
  let lastRequire = -1;
  LITERAL_REQUIRE_CALL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LITERAL_REQUIRE_CALL_RE.exec(code)) !== null) lastRequire = match.index;
  if (lastRequire <= 0) return false;
  const functionStart = FUNCTION_START_RE.exec(code);
  return functionStart !== null && functionStart.index < lastRequire;
}

/** Undo {@link maskFunctionScopedRequires} on the transformed code. */
export function restoreFunctionScopedRequires(code: string): string {
  return code.replaceAll(LAZY_REQUIRE_PLACEHOLDER, "require");
}
