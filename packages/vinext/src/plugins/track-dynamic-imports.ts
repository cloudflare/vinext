import type { ESTree, Plugin } from "vite";
import MagicString from "magic-string";
import { parseProgram, walkAst } from "./ast-utils.js";
import {
  collectDynamicImportLocals,
  dynamicLoaderNode,
  visitDynamicCalls,
} from "./dynamic-preload-metadata.js";
import { magicStringTransformResult, type MagicStringTransformResult } from "./transform-result.js";

const TRACK_LOCAL = "__vinext_trackDynamicImport__";
const TRACK_IMPORT = `import { trackDynamicImport as ${TRACK_LOCAL} } from "vinext/shims/internal/track-dynamic-import";\n`;

/** Offset after the directive prologue (`"use client"`), where an import can go. */
function afterDirectivePrologue(ast: ESTree.Program): number {
  let end = 0;
  for (const statement of ast.body) {
    if (statement.type !== "ExpressionStatement" || typeof statement.directive !== "string") break;
    end = statement.end;
  }
  return end;
}

/**
 * Wraps each `import()` in a `next/dynamic()` loader in `trackDynamicImport`,
 * so a Cache Components client prerender waits for the module, and only the
 * module, before it aborts: the rest of the loader is app code, which may wait
 * on prerender I/O that only the abort ends.
 *
 * Next.js wraps every server `import()` (`track_dynamic_imports`) under
 * `cacheComponents`; vinext only needs the ones `next/dynamic()` loads.
 * https://github.com/vercel/next.js/blob/canary/crates/next-custom-transforms/src/transforms/track_dynamic_imports.rs
 */
export function transformTrackDynamicImports(code: string): MagicStringTransformResult | null {
  if (!code.includes("next/dynamic")) return null;

  let ast: ESTree.Program;
  try {
    // Plain JS only: like dynamic-preload-metadata, this runs after Vite's
    // JSX/TS strip.
    ast = parseProgram(code);
  } catch {
    return null;
  }

  const dynamicLocals = collectDynamicImportLocals(ast);
  if (dynamicLocals.size === 0) return null;

  const output = new MagicString(code);
  let changed = false;
  visitDynamicCalls(ast, dynamicLocals, (call) => {
    const loader = dynamicLoaderNode(call.arguments[0]);
    if (!loader) return;
    walkAst(loader, (node) => {
      if (node.type !== "ImportExpression") return;
      output.appendLeft(node.start, `${TRACK_LOCAL}(`);
      output.appendRight(node.end, ")");
      changed = true;
    });
  });

  if (!changed) return null;
  output.appendLeft(afterDirectivePrologue(ast), TRACK_IMPORT);
  return magicStringTransformResult(output);
}

/**
 * Applies `transformTrackDynamicImports` to SSR modules of a `cacheComponents`
 * app, dependencies included, as Next.js does. Other apps and environments are
 * never transformed.
 */
export function createTrackDynamicImportsPlugin(getCacheComponents: () => boolean): Plugin {
  return {
    name: "vinext:track-dynamic-imports",
    // Not `enforce: "pre"`: `parseProgram` needs the code after the JSX/TS strip.
    applyToEnvironment(environment) {
      return environment.name === "ssr";
    },
    transform: {
      filter: {
        id: /\.(tsx?|jsx?|mjs)$/,
        code: "next/dynamic",
      },
      handler(code, id) {
        if (id.startsWith("\0") || !getCacheComponents()) return null;
        return transformTrackDynamicImports(code);
      },
    },
  };
}
