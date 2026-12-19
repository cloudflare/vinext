/**
 * Oxlint rule: vinext/no-shell-true.
 *
 * Reports `shell: true` in an object literal, the option that makes
 * `child_process` run a command through a shell. A shell parses the command
 * string, so any interpolated value can inject further commands, and the
 * result depends on which shell the platform provides. Pass the executable
 * and an argument array instead (`spawn(file, args)`, `execFileSync`).
 *
 * The rule matches the option by name and literal value only, looking
 * through parentheses and TypeScript wrappers (`true as const`,
 * `true satisfies boolean`, `<true>true`, `true!`). It does not
 * check that the object reaches `child_process`, so a `shell: true` that
 * means something else needs an inline disable with a reason, as does a
 * command that genuinely needs a shell.
 */
import { defineRule, type ESTree } from "vite-plus/lint/plugins";

function propertyKeyName(property: Pick<ESTree.ObjectProperty, "key" | "computed">): string | null {
  const key = property.key;
  if (!property.computed && key.type === "Identifier") return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return null;
}

// Looks through wrappers that leave the runtime value unchanged, so
// `shell: true as const` is still `shell: true`.
function unwrapExpression(node: ESTree.Node): ESTree.Node {
  let current = node;
  while (
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSTypeAssertion" ||
    current.type === "TSNonNullExpression" ||
    current.type === "ParenthesizedExpression"
  ) {
    current = current.expression;
  }
  return current;
}

export const noShellTrue = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow `shell: true` in child_process options.",
    },
  },
  createOnce(context) {
    return {
      Property(node) {
        if (node.parent.type !== "ObjectExpression") return;
        if (propertyKeyName(node) !== "shell") return;
        const value = unwrapExpression(node.value);
        if (value.type !== "Literal" || value.value !== true) return;
        context.report({
          node,
          message:
            "Do not run commands through a shell (`shell: true`). Pass the executable and an argument array instead.",
        });
      },
    };
  },
});
