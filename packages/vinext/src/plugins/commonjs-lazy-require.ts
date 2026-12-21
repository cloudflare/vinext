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
import { mayContainRequireCall } from "./commonjs-syntax.js";

// Placeholders are `__vn` and three base-36 digits: the length of `require`,
// so hiding a callee keeps every offset (and the source map
// vite-plugin-commonjs generates) valid. Each module gets one that occurs
// nowhere in its code, so restoring touches only the hidden callees. None
// matches the plugin's `\b(require|module|exports)\b` CommonJS check, and the
// plugin generates no identifier like them.
const PLACEHOLDER_PREFIX = "__vn";
const PLACEHOLDER_COUNT = 36 ** 3;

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
 * A placeholder for the `require` callees of `code` that occurs nowhere in it,
 * or `null` when none is free.
 */
export function requirePlaceholder(code: string): string | null {
  for (let index = 0; index < PLACEHOLDER_COUNT; index++) {
    const placeholder = PLACEHOLDER_PREFIX + index.toString(36).padStart(3, "0");
    if (!code.includes(placeholder)) return placeholder;
  }
  return null;
}

/**
 * Whether a call inside a function is one the build leaves to Rolldown: a
 * call of `require` (plain, parenthesized, with comments or with unicode
 * escapes) whose first argument is a literal string. Rolldown bundles such a
 * call behind an initializer the call runs. An optional call
 * (`require?.("x")`) is left out, as Rolldown keeps it a runtime call that
 * fails without a global `require`; so is a non-literal argument, which
 * vite-plugin-commonjs maps to the files it may load and Rolldown can't.
 */
export function isLazyRequireCall(node: ESTree.CallExpression): boolean {
  return (
    !node.optional &&
    node.arguments.length > 0 &&
    isIdentifierNamed(unwrapExpression(node.callee), "require") &&
    staticStringValue(unwrapExpression(node.arguments[0])) !== null
  );
}

/**
 * The `require` callees of the calls inside a function (its body or its
 * parameters) that {@link isLazyRequireCall} accepts, which run only when the
 * function is called.
 */
export function functionScopedRequireCallees(code: string, id: string): Range[] {
  if (!mayContainRequireCall(code)) return [];
  const program = parse(code, id);
  if (!program) return [];

  const callees: Range[] = [];
  function visit(node: ESTree.Node, inFunction: boolean): void {
    const nested = inFunction || isFunctionNode(node);
    if (nested && node.type === "CallExpression" && isLazyRequireCall(node)) {
      const callee = unwrapExpression(node.callee)!;
      callees.push({ start: callee.start, end: callee.end });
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
 * `vinext:require-condition-resolution` skips the same calls when
 * {@link requirePlaceholder} finds a placeholder, so every call it skips is
 * hidden here.
 */
export function hideFunctionScopedRequires(
  code: string,
  id: string,
): { code: string; restore: (transformed: string) => string } | null {
  const placeholder = requirePlaceholder(code);
  if (!placeholder) return null;
  const callees = functionScopedRequireCallees(code, id);
  if (callees.length === 0) return null;

  let hidden = "";
  let last = 0;
  for (const { start, end } of callees) {
    // A callee spelled with unicode escapes is longer than the placeholder:
    // pad it with `_`, and restore the padding as spaces before the call.
    hidden += code.slice(last, start) + placeholder.padEnd(end - start, "_");
    last = end;
  }
  hidden += code.slice(last);
  const hiddenCallee = new RegExp(`${placeholder}(_*)`, "g");
  return {
    code: hidden,
    restore: (transformed) =>
      transformed.replace(hiddenCallee, (_match, padding: string) =>
        "require".padEnd(7 + padding.length, " "),
      ),
  };
}
