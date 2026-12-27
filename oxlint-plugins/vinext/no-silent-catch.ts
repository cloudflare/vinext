/**
 * Oxlint rule: vinext/no-silent-catch.
 *
 * Reports a `catch` clause that drops the error without a word: its block is
 * empty, or holds nothing but a bare `return;` (stray `;` empty statements
 * don't count), and has no comment. A silent
 * catch hides real failures (a typo, a permissions error, a broken build
 * artifact) behind the fallback path, and leaves the next reader guessing
 * whether ignoring the error was deliberate.
 *
 * Handle the error, rethrow it or log it. When ignoring it is correct, say why
 * in a comment inside the block; any comment there satisfies the rule.
 *
 * A block that does anything else (returns a fallback value, sets a flag,
 * calls a function) counts as handling the error, so the rule doesn't judge
 * whether that handling is adequate. Promise `.catch(() => {})` callbacks are
 * not covered.
 */
import { defineRule } from "vite-plus/lint/plugins";

export const noSilentCatch = defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description: "Disallow catch blocks that swallow the error without a comment saying why.",
    },
  },
  createOnce(context) {
    return {
      CatchClause(node) {
        const statements = node.body.body.filter(
          (statement) => statement.type !== "EmptyStatement",
        );
        const isSilent =
          statements.length === 0 ||
          (statements.length === 1 &&
            statements[0].type === "ReturnStatement" &&
            statements[0].argument === null);
        if (!isSilent) return;
        if (context.sourceCode.getCommentsInside(node.body).length > 0) return;
        context.report({
          node,
          message:
            "This catch block silently swallows the error. Handle, rethrow or log it, or add a comment inside the block explaining why ignoring it is safe.",
        });
      },
    };
  },
});
