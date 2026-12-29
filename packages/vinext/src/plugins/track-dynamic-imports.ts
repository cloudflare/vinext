import type { ESTree, Plugin } from "vite";
import MagicString from "magic-string";
import {
  DYNAMIC_IMPORT_PRESCAN,
  mayContainDynamicImport,
  parseProgram,
  walkAst,
} from "./ast-utils.js";
import { magicStringTransformResult, type MagicStringTransformResult } from "./transform-result.js";

const TRACK_SOURCE = "vinext/shims/internal/track-dynamic-import";

/**
 * A local name for the helper that no identifier of the module uses, decoded
 * (an escaped `\u0074` spells the same name) or as written, so it can't
 * collide with or be shadowed by any of the module's own bindings (Next.js
 * uses a private identifier).
 */
function uniqueTrackLocal(code: string, ast: ESTree.Program): string {
  const names = new Set<string>();
  walkAst(ast, (node) => {
    if (node.type === "Identifier") names.add(node.name);
  });
  let local = "__vinext_trackDynamicImport__";
  for (let suffix = 1; names.has(local) || code.includes(local); suffix++) {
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
export function transformTrackDynamicImports(
  code: string,
  lang?: "js" | "jsx",
): MagicStringTransformResult | null {
  if (!mayContainDynamicImport(code)) return null;

  let ast: ESTree.Program;
  try {
    // A script module arrives transformed to JavaScript; compiled MDX may
    // still hold JSX.
    ast = parseProgram(code, lang ? { lang } : undefined);
  } catch {
    return null;
  }

  const local = uniqueTrackLocal(code, ast);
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

// CommonJS modules by extension, which Rolldown rejects ESM syntax in, so the
// helper's import can't go into them.
const COMMONJS_MODULE_ID_RE = /\.c[jt]s(?:[?#].*)?$/i;
// Markdown compiled by an MDX compiler, such as `.md` pages with
// `pageExtensions: ["md"]`, arrives as `.md`.
const MDX_ID_RE = /\.mdx?(?:[?#].*)?$/i;
const TRACKED_MODULE_ID_RE = /\.(?:[cm]?[jt]s|[jt]sx|mdx?)(?:[?#].*)?$/i;

/**
 * Applies `transformTrackDynamicImports` to SSR modules of a `cacheComponents`
 * app, dependencies and compiled MDX included, as Next.js does. Other apps and
 * environments are never transformed.
 */
export function createTrackDynamicImportsPlugin(getCacheComponents: () => boolean): Plugin {
  return {
    name: "vinext:track-dynamic-imports",
    // `post`, after Vite's `vite:import-glob` and `vite:dynamic-import-vars`,
    // whose generated `import()` calls are tracked too, and after any MDX
    // compiler (vinext's own `pre` proxy, or an `@mdx-js/rollup` the app
    // registers anywhere in the plugin list).
    enforce: "post",
    // Resolved after the config hook has loaded next.config, so an app
    // without `cacheComponents` never runs the transform's filter.
    applyToEnvironment(environment) {
      return environment.name === "ssr" && getCacheComponents();
    },
    transform: {
      filter: {
        id: TRACKED_MODULE_ID_RE,
        code: DYNAMIC_IMPORT_PRESCAN,
      },
      handler(code, id) {
        if (id.startsWith("\0") || COMMONJS_MODULE_ID_RE.test(id)) return null;
        return transformTrackDynamicImports(code, MDX_ID_RE.test(id) ? "jsx" : undefined);
      },
    },
  };
}
