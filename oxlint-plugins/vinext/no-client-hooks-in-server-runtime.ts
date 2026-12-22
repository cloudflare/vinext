/**
 * Oxlint rule: vinext/no-client-hooks-in-server-runtime.
 *
 * Reports client-only React hooks (state, effects, refs, transitions, external
 * stores, form state) in a server runtime module. These hooks throw in the
 * react-server build and do nothing useful in an SSR pass, so a server module
 * that reaches for one is in the wrong place: the hook belongs in a browser
 * module or a `"use client"` component.
 *
 * It reports named imports of those hooks from `react` and `react-dom`, and
 * member calls on a default or namespace import of either (`React.useState`),
 * resolved through the identifier's own reference, so a local value binding
 * that shadows the import isn't reported and a type-only declaration of the
 * same name doesn't hide it.
 * A module with a `"use client"` directive is exempt. Which files count as
 * server runtime is decided by the `files` globs in vite.config.ts.
 *
 * Hooks that do work on the server (`use`, `useId`, `useMemo`, `useCallback`,
 * `useDebugValue`) aren't reported, nor is `useContext`, which SSR supports.
 */
import { defineRule, type ESTree } from "vite-plus/lint/plugins";

const REACT_MODULES = new Set(["react", "react-dom"]);

const CLIENT_HOOKS = new Set([
  "useActionState",
  "useDeferredValue",
  "useEffect",
  "useEffectEvent",
  "useFormState",
  "useFormStatus",
  "useImperativeHandle",
  "useInsertionEffect",
  "useLayoutEffect",
  "useOptimistic",
  "useReducer",
  "useRef",
  "useState",
  "useSyncExternalStore",
  "useTransition",
]);

function moduleExportName(name: ESTree.ModuleExportName): string {
  return name.type === "Identifier" ? name.name : name.value;
}

function hasUseClientDirective(program: ESTree.Program): boolean {
  for (const statement of program.body) {
    if (statement.type !== "ExpressionStatement" || typeof statement.directive !== "string") {
      return false;
    }
    if (statement.directive === "use client") return true;
  }
  return false;
}

function message(hook: string): string {
  return `\`${hook}\` is a client-only React hook and can't run in a server runtime module. Move the code that needs it to a browser module or a "use client" component.`;
}

export const noClientHooksInServerRuntime = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow client-only React hooks in server runtime modules.",
    },
  },
  createOnce(context) {
    let exempt = false;
    // Local names bound to `import React from "react"` or `import * as React`,
    // and the specifier nodes that bind them.
    const reactNamespaces = new Set<string>();
    const reactNamespaceSpecifiers = new Set<unknown>();

    return {
      Program(node) {
        exempt = hasUseClientDirective(node);
        reactNamespaces.clear();
        reactNamespaceSpecifiers.clear();
      },
      ImportDeclaration(node) {
        if (exempt || node.importKind === "type") return;
        if (!REACT_MODULES.has(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportSpecifier" && specifier.importKind === "type") continue;
          // `import { default as React }` is a default import written as a
          // named specifier.
          const imported =
            specifier.type === "ImportSpecifier" ? moduleExportName(specifier.imported) : null;
          if (imported === null || imported === "default") {
            reactNamespaces.add(specifier.local.name);
            reactNamespaceSpecifiers.add(specifier);
            continue;
          }
          if (CLIENT_HOOKS.has(imported)) {
            context.report({ node: specifier, message: message(imported) });
          }
        }
      },
      MemberExpression(node) {
        if (exempt || node.computed) return;
        if (node.object.type !== "Identifier" || !reactNamespaces.has(node.object.name)) return;
        if (node.property.type !== "Identifier" || !CLIENT_HOOKS.has(node.property.name)) return;
        // Resolve this identifier's own reference: type-only declarations
        // don't bind values, and a value binding that shadows the import
        // resolves to that binding instead.
        const object = node.object;
        const reference = context.sourceCode
          .getScope(node)
          .references.find((candidate) => candidate.identifier === object);
        const binding = reference?.resolved;
        if (!binding?.defs.some((def) => reactNamespaceSpecifiers.has(def.node))) return;
        context.report({ node, message: message(node.property.name) });
      },
    };
  },
});
