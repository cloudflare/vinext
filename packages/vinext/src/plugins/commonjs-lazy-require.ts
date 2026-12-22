import type { ESTree } from "vite";
import {
  isIdentifierNamed,
  parseProgram,
  scriptParserLanguage,
  staticStringValue,
  unwrapExpression,
} from "./ast-utils.js";
import { hasAstBinding, isFunctionNode, walkAstScopes } from "./ast-scope.js";
import { mayContainRequireCall } from "./commonjs-syntax.js";

// Placeholders are `__vn` and three base-36 digits: the length of `require`,
// so hiding a callee keeps every offset (and the source map
// vite-plugin-commonjs generates) valid. Each module gets one that occurs
// nowhere in its code, so restoring touches only the hidden callees. None
// matches the plugin's `\b(require|module|exports)\b` CommonJS check, and the
// plugin generates no identifier like them.
const PLACEHOLDER_PREFIX = "__vn";
const PLACEHOLDER_COUNT = 36 ** 3;

// A `require` callee, and for an optional call of the unbound `require` the
// offset of its `?.`.
type Callee = { start: number; end: number; optionalToken?: number };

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
 * call of `require` (plain, parenthesized, optional, with comments or with
 * unicode escapes) whose first argument is a literal string. Rolldown bundles
 * such a call behind an initializer the call runs, as webpack does. A
 * non-literal argument is left out: vite-plugin-commonjs maps it to the files
 * it may load, and Rolldown can't.
 */
export function isLazyRequireCall(node: ESTree.CallExpression): boolean {
  return (
    node.arguments.length > 0 &&
    isIdentifierNamed(unwrapExpression(node.callee), "require") &&
    staticStringValue(unwrapExpression(node.arguments[0])) !== null
  );
}

const LINE_TERMINATOR_RE = /[\n\r\u2028\u2029]/;

// The offset of the `?.` that follows a callee ending at `from`, through
// closing parentheses, whitespace and comments.
function optionalCallToken(code: string, from: number): number | undefined {
  let index = from;
  while (index < code.length) {
    if (code.startsWith("?.", index)) return index;
    if (code.startsWith("/*", index)) {
      const end = code.indexOf("*/", index + 2);
      if (end === -1) return undefined;
      index = end + 2;
    } else if (code.startsWith("//", index)) {
      // A line comment ends at any ECMAScript line terminator.
      const end = code.slice(index + 2).search(LINE_TERMINATOR_RE);
      if (end === -1) return undefined;
      index += 2 + end + 1;
    } else if (/[\s)]/.test(code[index]!)) {
      index++;
    } else {
      return undefined;
    }
  }
  return undefined;
}

/**
 * The part of `node` that runs only when something calls it, after the module
 * has loaded: a function, or the initializer of an instance class field
 * (plain or `accessor`), which runs on each instantiation. A static field's
 * initializer and a static block run with the class, and a computed key or a
 * decorator with the class definition, so none of them is lazy.
 */
export function lazyScopeOf(node: ESTree.Node): ESTree.Node | null {
  if (isFunctionNode(node)) return node;
  if (
    (node.type === "PropertyDefinition" || node.type === "AccessorProperty") &&
    !node.static &&
    node.value
  ) {
    return node.value;
  }
  return null;
}

/**
 * The `require` callees of the calls in a lazy scope ({@link lazyScopeOf}: a
 * function's body or parameters, an instance field's initializer) that
 * {@link isLazyRequireCall} accepts, which run only when the scope does.
 */
export function functionScopedRequireCallees(code: string, id: string): Callee[] {
  if (!mayContainRequireCall(code)) return [];
  const program = parse(code, id);
  if (!program) return [];

  const callees: Callee[] = [];
  // The lazy scopes entered around the node being visited, innermost last:
  // the walk is pre-order, so a scope ending before a node no longer encloses
  // it. An instance field's key is visited after the field, but before its
  // initializer starts, so a node is in a scope only within its range.
  const enclosingLazyScopes: ESTree.Node[] = [];
  walkAstScopes(program, (node, scope) => {
    while (enclosingLazyScopes.length > 0 && enclosingLazyScopes.at(-1)!.end <= node.start) {
      enclosingLazyScopes.pop();
    }
    if (
      node.type === "CallExpression" &&
      enclosingLazyScopes.some((lazy) => lazy.start <= node.start && node.end <= lazy.end) &&
      isLazyRequireCall(node)
    ) {
      const callee = unwrapExpression(node.callee)!;
      callees.push({
        start: callee.start,
        end: callee.end,
        // Only the bundler's `require` is always defined. A local binding
        // (a parameter, a `createRequire` result) keeps its optional call,
        // as webpack keeps it.
        optionalToken:
          node.optional && !hasAstBinding(scope, "require")
            ? optionalCallToken(code, callee.end)
            : undefined,
      });
    }
    const lazy = lazyScopeOf(node);
    if (lazy) enclosingLazyScopes.push(lazy);
  });
  return callees.sort((a, b) => a.start - b.start);
}

/**
 * Hides the `require()` calls inside functions (and instance field
 * initializers) from vite-plugin-commonjs,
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
  // Text the placeholder must not occur in either: an earlier output of
  // vite-plugin-commonjs, which can generate it (see `restore`).
  avoid = "",
): { code: string; restore: (transformed: string) => string | null } | null {
  const placeholder = requirePlaceholder(avoid ? `${code}\n${avoid}` : code);
  if (!placeholder) return null;
  const callees = functionScopedRequireCallees(code, id);
  if (callees.length === 0) return null;

  let hidden = "";
  let last = 0;
  for (const { start, end, optionalToken } of callees) {
    // A callee spelled with unicode escapes is longer than the placeholder:
    // pad it with `_`, and restore the padding as spaces before the call.
    hidden += code.slice(last, start) + placeholder.padEnd(end - start, "_");
    last = end;
    if (optionalToken !== undefined) {
      // An unbound `require?.("x")` becomes `require  ("x")`: Rolldown keeps
      // an optional call a runtime call, which fails without a global
      // `require`, and bundles a plain one. In the bundle `require` is always
      // defined, as `__webpack_require__` is in webpack's output of the
      // optional call. An optional call of a local `require` keeps its `?.`.
      hidden += code.slice(last, optionalToken) + "  ";
      last = optionalToken + 2;
    }
  }
  hidden += code.slice(last);
  const hiddenCallee = new RegExp(`${placeholder}(_*)`, "g");
  return {
    code: hidden,
    // `null` when the output holds the placeholder more often than it was
    // hidden: vite-plugin-commonjs generated it, in a file name it found for a
    // dynamic require(). Hide again, avoiding that output, and transform again.
    restore: (transformed) =>
      (transformed.match(hiddenCallee)?.length ?? 0) > callees.length
        ? null
        : transformed.replace(hiddenCallee, (_match, padding: string) =>
            "require".padEnd(7 + padding.length, " "),
          ),
  };
}
