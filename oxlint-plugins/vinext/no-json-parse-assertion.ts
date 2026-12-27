/**
 * Oxlint rule: vinext/no-json-parse-assertion.
 *
 * Reports a type assertion on the result of `JSON.parse` (`JSON.parse(text) as
 * T`, `<T>JSON.parse(text)`), and a variable annotated with a type other than
 * `unknown` that is initialized from it (`const value: T = JSON.parse(text)`).
 * `JSON.parse` returns `any`, so either form claims a shape that nothing
 * checked: a hand-edited package.json, a truncated cache entry or a payload
 * from an older build then fails far from the parse, or not at all.
 *
 * Parse into `unknown` (`const value: unknown = JSON.parse(text)`, or
 * `JSON.parse(text) as unknown`) and narrow it with type guards before use.
 *
 * Only direct uses are reported. A `JSON.parse` result returned from a
 * function with a declared return type, or passed to a typed parameter, is
 * not.
 */
import { defineRule, type ESTree } from "vite-plus/lint/plugins";

const MESSAGE =
  "Don't assert a type on JSON.parse output. Parse into `unknown` and narrow it with type guards.";

type Expression = ESTree.Expression;

function unwrap(expression: Expression): Expression {
  let current = expression;
  while (
    current.type === "ParenthesizedExpression" ||
    current.type === "TSNonNullExpression" ||
    current.type === "TSAsExpression" ||
    current.type === "TSTypeAssertion"
  ) {
    current = current.expression;
  }
  return current;
}

/** Strips the wrappers that keep the value but not an assertion's type. */
function unwrapValue(expression: Expression): Expression {
  let current = expression;
  while (current.type === "ParenthesizedExpression" || current.type === "TSNonNullExpression") {
    current = current.expression;
  }
  return current;
}

export const noJsonParseAssertion = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow asserting a type on the result of JSON.parse.",
    },
  },
  createOnce(context) {
    // A call on the global `JSON`; a local binding named `JSON` isn't reported.
    function isJsonParseCall(expression: Expression): boolean {
      const call = unwrap(expression);
      if (call.type !== "CallExpression") return false;
      const callee = call.callee;
      if (
        callee.type !== "MemberExpression" ||
        callee.computed ||
        callee.object.type !== "Identifier" ||
        callee.object.name !== "JSON" ||
        callee.property.type !== "Identifier" ||
        callee.property.name !== "parse"
      ) {
        return false;
      }
      // The global is unresolved, or resolves to a variable with no
      // declaration in the file.
      const object = callee.object;
      const reference = context.sourceCode
        .getScope(object)
        .references.find((candidate) => candidate.identifier === object);
      return !reference?.resolved?.defs.length;
    }

    function checkAssertion(node: ESTree.TSAsExpression | ESTree.TSTypeAssertion): void {
      if (node.typeAnnotation.type === "TSUnknownKeyword") return;
      if (!isJsonParseCall(node.expression)) return;
      context.report({ node, message: MESSAGE });
    }

    return {
      TSAsExpression: checkAssertion,
      TSTypeAssertion: checkAssertion,
      VariableDeclarator(node) {
        if (node.init === null || node.id.type === "AssignmentPattern") return;
        // Identifiers and object or array patterns all carry the annotation.
        const annotation = node.id.typeAnnotation?.typeAnnotation;
        if (annotation === undefined || annotation.type === "TSUnknownKeyword") return;
        // `JSON.parse(text) as T` is reported by checkAssertion; only report the
        // annotation when the initializer is the bare (or `as unknown`) call.
        if (!isJsonParseCall(node.init)) return;
        const init = unwrapValue(node.init);
        if (
          (init.type === "TSAsExpression" || init.type === "TSTypeAssertion") &&
          init.typeAnnotation.type !== "TSUnknownKeyword"
        ) {
          return;
        }
        context.report({ node, message: MESSAGE });
      },
    };
  },
});
