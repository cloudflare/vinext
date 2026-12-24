import type { ESTree, Plugin } from "vite";
import MagicString from "magic-string";
import {
  DYNAMIC_IMPORT_PRESCAN,
  SCRIPT_MODULE_ID_RE,
  mayContainDynamicImport,
  parseProgram,
  walkAst,
} from "./ast-utils.js";
import { magicStringTransformResult, type MagicStringTransformResult } from "./transform-result.js";

const TRACK_SOURCE = "vinext/shims/internal/track-dynamic-import";

/**
 * A local name for the helper that appears nowhere in `code`, so it can't
 * collide with or be shadowed by any of the module's own bindings (Next.js
 * uses a private identifier).
 */
function uniqueTrackLocal(code: string): string {
  let local = "__vinext_trackDynamicImport__";
  for (let suffix = 1; code.includes(local); suffix++) {
    local = `__vinext_trackDynamicImport${suffix}__`;
  }
  return local;
}

/**
 * Wraps each `import()` in `trackDynamicImport`, so a Cache Components client
 * prerender waits for the modules a render imports, such as a `next/dynamic()`
 * or `React.lazy()` component's, before it aborts what is still pending. Only
 * the import is tracked, never the code around it, which may wait on
 * prerender I/O that only the abort ends.
 *
 * Ported from Next.js, which wraps every server `import()` under
 * `cacheComponents` (`track_dynamic_imports`).
 * https://github.com/vercel/next.js/blob/canary/crates/next-custom-transforms/src/transforms/track_dynamic_imports.rs
 */
export function transformTrackDynamicImports(code: string): MagicStringTransformResult | null {
  if (!mayContainDynamicImport(code)) return null;

  let ast: ESTree.Program;
  try {
    // Plain JS only: this runs after Vite's JSX/TS strip.
    ast = parseProgram(code);
  } catch {
    return null;
  }

  const local = uniqueTrackLocal(code);
  const output = new MagicString(code);
  let changed = false;
  walkAst(ast, (node) => {
    if (node.type !== "ImportExpression") return;
    output.appendLeft(node.start, `${local}(`);
    output.appendRight(node.end, ")");
    changed = true;
  });
  if (!changed) return null;

  // After the hashbang and the directive prologue ("use client"), as Next.js
  // prepends its import.
  let insertAt = ast.hashbang?.end ?? 0;
  for (const statement of ast.body) {
    if (statement.type !== "ExpressionStatement" || typeof statement.directive !== "string") break;
    insertAt = statement.end;
  }
  const declaration = `import { trackDynamicImport as ${local} } from ${JSON.stringify(TRACK_SOURCE)};`;
  output.appendLeft(insertAt, insertAt === 0 ? `${declaration}\n` : `\n${declaration}\n`);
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
        id: SCRIPT_MODULE_ID_RE,
        code: DYNAMIC_IMPORT_PRESCAN,
      },
      handler(code, id) {
        if (id.startsWith("\0") || !getCacheComponents()) return null;
        return transformTrackDynamicImports(code);
      },
    },
  };
}
