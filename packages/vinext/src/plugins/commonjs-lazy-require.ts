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

// A call of `require`, plain or parenthesized: the forms vite-plugin-commonjs
// hoists. Cheap prescan before parsing.
const REQUIRE_CALL_RE = /\brequire\b[\s)]*\(/;

// Same length as `require`, so hiding a callee keeps every offset (and the
// source map vite-plugin-commonjs generates) valid. Not matched by the
// plugin's `\b(require|module|exports)\b` CommonJS check, and the plugin
// generates no identifier like it.
const HIDDEN_REQUIRE = "__vnxr_";

type Range = { start: number; end: number };

function parse(code: string, id: string): ESTree.Program | null {
  const lang = scriptParserLanguage(id) ?? "jsx";
  try {
    return parseProgram(code, { lang });
  } catch {
    try {
      return parseProgram(code, { lang, sourceType: "commonjs" });
    } catch {
      return null;
    }
  }
}

/**
 * The `require` callees of the literal `require()` calls inside a function
 * (its body or its parameters), which run only when the function is called.
 * A call with a non-literal argument is left out: vite-plugin-commonjs maps it
 * to the files it may load, which Rolldown can't do.
 */
export function functionScopedRequireCallees(code: string, id: string): Range[] {
  if (!REQUIRE_CALL_RE.test(code)) return [];
  const program = parse(code, id);
  if (!program) return [];

  const callees: Range[] = [];
  function visit(node: ESTree.Node, inFunction: boolean): void {
    const nested = inFunction || isFunctionNode(node);
    if (nested && node.type === "CallExpression" && node.arguments.length > 0) {
      const callee = unwrapExpression(node.callee);
      if (
        callee &&
        isIdentifierNamed(callee, "require") &&
        // Spelled out, not with escapes, so the placeholder fits its range.
        callee.end - callee.start === HIDDEN_REQUIRE.length &&
        staticStringValue(unwrapExpression(node.arguments[0])) !== null
      ) {
        callees.push({ start: callee.start, end: callee.end });
      }
    }
    forEachAstChild(node, (child) => visit(child, nested));
  }
  visit(program, false);
  return callees.sort((a, b) => a.start - b.start);
}

/**
 * Hides the `require()` calls inside functions from vite-plugin-commonjs,
 * which would hoist each one into a top-level import and so evaluate the
 * required module when this module loads. Next.js (webpack and Turbopack)
 * keeps such a call lazy, and so does Rolldown, which bundles the required
 * module behind an initializer the call runs. Only for builds: dev has no
 * bundler to load a module synchronously where the call runs.
 *
 * Returns the code to hand to vite-plugin-commonjs and a function that puts
 * the calls back in its output, or `null` when there is nothing to hide.
 */
export function hideFunctionScopedRequires(
  code: string,
  id: string,
): { code: string; restore: (transformed: string) => string } | null {
  // A module that already uses the placeholder keeps the previous behaviour.
  if (code.includes(HIDDEN_REQUIRE)) return null;
  const callees = functionScopedRequireCallees(code, id);
  if (callees.length === 0) return null;

  let hidden = "";
  let last = 0;
  for (const { start, end } of callees) {
    hidden += code.slice(last, start) + HIDDEN_REQUIRE;
    last = end;
  }
  hidden += code.slice(last);
  return {
    code: hidden,
    restore: (transformed) => transformed.split(HIDDEN_REQUIRE).join("require"),
  };
}
