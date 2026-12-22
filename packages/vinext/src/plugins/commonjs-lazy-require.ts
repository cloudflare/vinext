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
// nowhere in its code, nor in a value the parser cooks from it (see
// `analyzeRequireCalls`), so restoring touches only the hidden callees. None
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

// A call of `require` (plain, parenthesized, optional, with comments or with
// unicode escapes) whose first argument is a literal string.
function isLiteralRequireCall(node: ESTree.CallExpression): boolean {
  return (
    node.arguments.length > 0 &&
    isIdentifierNamed(unwrapExpression(node.callee), "require") &&
    staticStringValue(unwrapExpression(node.arguments[0])) !== null
  );
}

/**
 * Whether a call inside a function is one the build leaves to Rolldown: a
 * literal `require()` call with exactly one argument, the only form webpack's
 * CommonJS parser bundles (it skips any call whose `arguments.length !== 1`).
 * Rolldown bundles such a call behind an initializer the call runs, as
 * webpack does; it lowers a call with more arguments to its first one,
 * dropping the others. A non-literal argument is left out:
 * vite-plugin-commonjs maps it to the files it may load, and Rolldown can't.
 */
export function isLazyRequireCall(node: ESTree.CallExpression): boolean {
  return node.arguments.length === 1 && isLiteralRequireCall(node);
}

/**
 * Whether vite-plugin-commonjs hoists `node` and replaces the whole call, its
 * extra arguments included: a literal `require()` call with more than one
 * argument. A call in those arguments must stay where the plugin finds it,
 * which hoists it too, as before: hidden, the plugin would delete it.
 */
export function hoistsRequireArguments(node: ESTree.CallExpression): boolean {
  return node.arguments.length > 1 && isLiteralRequireCall(node);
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
  return analyzeRequireCalls(code, id).callees;
}

// The function-scoped callees of `code`; whether it has a `require()` call
// whose argument isn't a literal string, anywhere: vite-plugin-commonjs
// writes the file names it finds for such a call into its output; and the
// cooked values the plugin may also write there that could hold a
// placeholder the code doesn't: a hoisted call's specifier (a string value)
// and an export's name (an identifier's), each of which escapes can spell.
// An export name follows `_` in the names the plugin generates for it
// (`__CJS__export_${name}__`), so each value is kept after a `_`.
function analyzeRequireCalls(
  code: string,
  id: string,
): { callees: Callee[]; hasDynamicRequire: boolean; cooked: string[] } {
  const none = { callees: [], hasDynamicRequire: false, cooked: [] };
  if (!mayContainRequireCall(code)) return none;
  const program = parse(code, id);
  if (!program) return none;

  const callees: Callee[] = [];
  const cooked: string[] = [];
  let hasDynamicRequire = false;
  // The calls the plugin replaces with their arguments
  // ({@link hoistsRequireArguments}) around the node being visited.
  const enclosingHoistedCalls: ESTree.Node[] = [];
  // The lazy scopes entered around the node being visited, innermost last:
  // the walk is pre-order, so a scope ending before a node no longer encloses
  // it. An instance field's key is visited after the field, but before its
  // initializer starts, so a node is in a scope only within its range.
  const enclosingLazyScopes: ESTree.Node[] = [];
  walkAstScopes(program, (node, scope) => {
    while (enclosingLazyScopes.length > 0 && enclosingLazyScopes.at(-1)!.end <= node.start) {
      enclosingLazyScopes.pop();
    }
    while (enclosingHoistedCalls.length > 0 && enclosingHoistedCalls.at(-1)!.end <= node.start) {
      enclosingHoistedCalls.pop();
    }
    if (node.type === "CallExpression" && hoistsRequireArguments(node)) {
      enclosingHoistedCalls.push(node);
    } else if (node.type === "CallExpression" && !isLazyRequireCall(node)) {
      hasDynamicRequire ||= isIdentifierNamed(unwrapExpression(node.callee), "require");
    } else if (
      node.type === "CallExpression" &&
      enclosingHoistedCalls.length === 0 &&
      enclosingLazyScopes.some((lazy) => lazy.start <= node.start && node.end <= lazy.end)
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
    // Every placeholder holds `vn`, so a value without it can't spell one.
    const value =
      node.type === "Identifier"
        ? node.name
        : node.type === "Literal"
          ? node.value
          : node.type === "TemplateElement"
            ? node.value.cooked
            : null;
    if (typeof value === "string" && value.includes("vn")) cooked.push(`_${value}`);
  });
  return { callees: callees.sort((a, b) => a.start - b.start), hasDynamicRequire, cooked };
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
  // vite-plugin-commonjs for this module, which holds every file name it
  // generates (see `restore`).
  avoid = "",
): { code: string; restore: (transformed: string) => string | null } | null {
  const { callees, hasDynamicRequire, cooked } = analyzeRequireCalls(code, id);
  if (callees.length === 0) return null;
  const placeholder = requirePlaceholder([code, avoid, ...cooked].join("\n"));
  if (!placeholder) return null;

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
    // `null` when the output may hold a placeholder vite-plugin-commonjs
    // generated: for a dynamic require() it writes the names of the files it
    // finds, and one may contain the placeholder, where nothing tells it from
    // a hidden callee. The names don't depend on the placeholder, so the
    // caller hides again with one absent from this output (`avoid`), and
    // every occurrence of it is a callee. The hidden code itself, left as is,
    // generated nothing.
    restore: (transformed) =>
      hasDynamicRequire && !avoid && transformed !== hidden && transformed.includes(placeholder)
        ? null
        : transformed.replace(hiddenCallee, (_match, padding: string) =>
            "require".padEnd(7 + padding.length, " "),
          ),
  };
}
