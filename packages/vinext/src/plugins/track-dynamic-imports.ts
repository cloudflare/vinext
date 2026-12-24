/**
 * Reports each dynamic `import()` of the SSR environment to the client
 * prerender, which ends only once the imports in flight have settled
 * (server/app-ssr-work-unit.ts). A Client Component that renders
 * `React.lazy(() => import("./x"))` is then in the static shell, as in Next.js.
 *
 * With Cache Components, Next.js wraps every `import()` of its server layers in
 * `trackDynamicImport(...)`, node_modules included, and its final client
 * prerender waits for them (`trackPendingModules`).
 *
 * Ported from Next.js:
 * packages/next/src/build/webpack/loaders/next-swc-loader.ts (`shouldTrackDynamicImports`)
 * packages/next/src/server/app-render/module-loading/track-dynamic-import.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/module-loading/track-dynamic-import.ts
 */
import MagicString from "magic-string";
import type { ESTree, Plugin } from "vite";
import {
  DYNAMIC_IMPORT_PRESCAN,
  parseProgram,
  SCRIPT_MODULE_ID_RE,
  scriptParserLanguage,
  walkAst,
} from "./ast-utils.js";
import { magicStringTransformResult, type MagicStringTransformResult } from "./transform-result.js";

const TRACK_HELPER = "__vinext_trackDynamicImport";

// A hoisted declaration, so it can go after the module's code, past any
// directive prologue. The key is the one server/app-ssr-work-unit.ts installs.
const TRACK_HELPER_DECLARATION = `\nfunction ${TRACK_HELPER}(load) { globalThis[Symbol.for("vinext.dynamicImportTracker")]?.track(load); return load; }\n`;

export function createTrackDynamicImportsPlugin(isCacheComponents: () => boolean): Plugin {
  return {
    name: "vinext:track-dynamic-imports",
    // After the transforms that write `import()` calls of their own (glob
    // imports, extensionless and variable dynamic imports).
    enforce: "post",
    applyToEnvironment(environment) {
      return environment.name === "ssr";
    },
    transform: {
      filter: {
        id: { include: SCRIPT_MODULE_ID_RE },
        code: DYNAMIC_IMPORT_PRESCAN,
      },
      handler(code, id) {
        if (!isCacheComponents()) return null;
        return trackDynamicImports(code, id);
      },
    },
  };
}

export function trackDynamicImports(code: string, id: string): MagicStringTransformResult | null {
  if (code.includes(TRACK_HELPER)) return null;
  let ast: ESTree.Program;
  try {
    ast = parseProgram(code, { lang: scriptParserLanguage(id) ?? "js" });
  } catch {
    return null;
  }
  const output = new MagicString(code);
  let tracked = false;
  walkAst(ast, (node) => {
    if (node.type !== "ImportExpression") return;
    output.appendLeft(node.start, `${TRACK_HELPER}(`);
    output.appendRight(node.end, ")");
    tracked = true;
  });
  if (!tracked) return null;
  output.append(TRACK_HELPER_DECLARATION);
  return magicStringTransformResult(output);
}
