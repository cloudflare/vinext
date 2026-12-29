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
import {
  collectDirectScopeBindings,
  collectVarScopeBindings,
  createAstScope,
} from "./ast-scope.js";
import { magicStringTransformResult, type MagicStringTransformResult } from "./transform-result.js";

const TRACK_HELPER = "__vinext_trackDynamicImport";

// The `vinext:mdx` pre-plugin compiles `.mdx` modules to JSX under their own id,
// and an MDX expression or a recma plugin can write an `import()`.
const MDX_ID_RE = /\.mdx(?:[?#].*)?$/i;

// A hoisted declaration, so it can go after the module's code, past any
// directive prologue. The key is the one server/app-ssr-work-unit.ts installs.
// `globalThis` is the helper's only free name: the module can't shadow it
// (see `bindsGlobalThis`).
function trackHelperDeclaration(name: string): string {
  return `\nfunction ${name}(load) { globalThis.__vinext_dynamicImportTracker?.track(load); return load; }\n`;
}

// Whether the module declares its own `globalThis` in the scope the helper is
// declared in, where the helper can't reach the global object.
function bindsGlobalThis(program: ESTree.Program): boolean {
  const scope = createAstScope(null);
  collectDirectScopeBindings(program, scope);
  collectVarScopeBindings(program, scope);
  return scope.bindings.has("globalThis");
}

export function createTrackDynamicImportsPlugin(isCacheComponents: () => boolean): Plugin {
  return {
    name: "vinext:track-dynamic-imports",
    // After the transforms that write `import()` calls of their own (glob
    // imports, extensionless and variable dynamic imports), and after MDX is
    // compiled.
    enforce: "post",
    applyToEnvironment(environment) {
      return environment.name === "ssr";
    },
    transform: {
      filter: {
        id: { include: [SCRIPT_MODULE_ID_RE, MDX_ID_RE] },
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
  let ast: ESTree.Program;
  try {
    // Compiled MDX, which scriptParserLanguage doesn't know, is JSX.
    ast = parseProgram(code, { lang: scriptParserLanguage(id) ?? "jsx" });
  } catch {
    return null;
  }
  const output = new MagicString(code);
  const imports: ESTree.Node[] = [];
  // Every name the module writes, bound or free, so the helper shadows none.
  // The parser decodes escapes, so an identifier written `I` counts as `I`.
  const names = new Set<string>();
  walkAst(ast, (node) => {
    if (node.type === "Identifier" || node.type === "JSXIdentifier") names.add(node.name);
    else if (node.type === "ImportExpression") imports.push(node);
  });
  // A module with its own `globalThis` stays as it was, untracked.
  if (imports.length === 0 || bindsGlobalThis(ast)) return null;
  // Like Next.js's transform, which binds its helper to a fresh private name.
  let helper = TRACK_HELPER;
  for (let suffix = 1; names.has(helper); suffix++) helper = `${TRACK_HELPER}${suffix}`;
  for (const node of imports) {
    output.appendLeft(node.start, `${helper}(`);
    output.appendRight(node.end, ")");
  }
  output.append(trackHelperDeclaration(helper));
  return magicStringTransformResult(output);
}
