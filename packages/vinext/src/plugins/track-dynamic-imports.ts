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
  forEachAstChild,
  parseProgram,
  scriptParserLanguage,
  walkAst,
} from "./ast-utils.js";
import {
  collectDirectScopeBindings,
  collectVarScopeBindings,
  createAstScope,
  isFunctionNode,
} from "./ast-scope.js";
import { magicStringTransformResult, type MagicStringTransformResult } from "./transform-result.js";

const TRACK_HELPER = "__vinext_trackDynamicImport";

// The virtual modules vinext generates (`\0virtual:vinext-…`, `\0vinext:…`,
// `\0vinext-…`) and those of the RSC plugin it drives (`\0virtual:vite-rsc/…`),
// whose client reference loaders the client prerender waits for on its own.
// Every other module is tracked, an app's or a plugin's virtual module
// included: it is JavaScript by the time this `post` transform sees it,
// whatever its extension (`.mdx`, a custom page extension such as `.md` that
// the app's MDX plugin compiles, a framework file). Like Next.js, which tracks
// the `import()`s of every ECMAScript module (Turbopack) and of the MDX
// loader's output (webpack).
const FRAMEWORK_VIRTUAL_MODULE_ID_RE = /^\0(?:virtual:vinext-|vinext[:-]|virtual:vite-rsc\/)/;

// `import(`, with any comment before its parenthesis (DYNAMIC_IMPORT_PRESCAN),
// and the phased `import.source(` and `import.defer(`, which Next.js's
// transform wraps too (any `Callee::Import`). A comment may sit on either side
// of the dot (`import./*x*/source(`), so a slash there is admitted too, and
// the parse decides. `import.meta` doesn't match.
const TRACKED_IMPORT_PRESCAN = new RegExp(
  `${DYNAMIC_IMPORT_PRESCAN.source}|\\bimport\\s*\\.\\s*(?:\\/|(?:source|defer)\\b)`,
);

// A hoisted declaration, so it can go after the module's code, past any
// directive prologue. The key is the one server/app-ssr-work-unit.ts installs.
// `globalThis` is the helper's only free name: the module can't shadow it
// (see `bindsGlobalThis`).
function trackHelperDeclaration(name: string): string {
  return `\nfunction ${name}(load) { globalThis.__vinext_dynamicImportTracker?.track(load); return load; }\n`;
}

// Whether the module declares its own `globalThis` in the scope the helper is
// declared in, where the helper can't reach the global object.
function bindsGlobalThis(program: ESTree.Program, id: string): boolean {
  const scope = createAstScope(null);
  collectDirectScopeBindings(program, scope);
  collectVarScopeBindings(program, scope);
  if (scope.bindings.has("globalThis")) return true;
  return mayBeSloppy(program, id) && hoistsGlobalThisFunction(program);
}

const STRICT_MODULE_ID_RE = /\.m[jt]s(?:$|\?)/;

// Whether the module may run as sloppy code, such as a CommonJS module. An ES
// module (import or export syntax, an `.mjs` or `.mts` file) is strict, as is
// a script whose directive prologue says "use strict".
function mayBeSloppy(program: ESTree.Program, id: string): boolean {
  if (STRICT_MODULE_ID_RE.test(id)) return false;
  for (const statement of program.body) {
    if (
      statement.type === "ImportDeclaration" ||
      statement.type === "ExportNamedDeclaration" ||
      statement.type === "ExportDefaultDeclaration" ||
      statement.type === "ExportAllDeclaration"
    ) {
      return false;
    }
  }
  for (const statement of program.body) {
    if (statement.type !== "ExpressionStatement" || typeof statement.directive !== "string") break;
    if (statement.directive === "use strict") return false;
  }
  return true;
}

// Whether a block of the module's own scope declares `function globalThis`.
// In sloppy code, a CommonJS module's, Annex B (B.3.3) also binds it in the
// enclosing function's scope, `undefined` until the block runs. Strict code
// keeps it in its block, so only sloppy code is scanned (see `mayBeSloppy`).
function hoistsGlobalThisFunction(node: ESTree.Node, root = true): boolean {
  if (node.type === "FunctionDeclaration" && node.id?.name === "globalThis") return true;
  if (
    !root &&
    (isFunctionNode(node) || node.type === "StaticBlock" || node.type === "TSModuleBlock")
  ) {
    return false;
  }
  let found = false;
  forEachAstChild(node, (child) => {
    found ||= hoistsGlobalThisFunction(child, false);
  });
  return found;
}

export function createTrackDynamicImportsPlugin(isCacheComponents: () => boolean): Plugin {
  return {
    name: "vinext:track-dynamic-imports",
    // After the transforms that write `import()` calls of their own (glob
    // imports, extensionless and variable dynamic imports, a plugin's
    // generated Client Component), and after MDX is compiled. `enforce`
    // only places the plugin in the post group; the hook's `order` runs it
    // after every transform without one, a plugin registered after vinext's
    // included. A later plugin's `order: "post"` transform still runs after it.
    enforce: "post",
    applyToEnvironment(environment) {
      return environment.name === "ssr";
    },
    transform: {
      order: "post",
      filter: {
        id: { exclude: FRAMEWORK_VIRTUAL_MODULE_ID_RE },
        code: TRACKED_IMPORT_PRESCAN,
      },
      handler(code, id) {
        if (!isCacheComponents()) return null;
        return trackDynamicImports(code, id);
      },
    },
  };
}

export function trackDynamicImports(code: string, id: string): MagicStringTransformResult | null {
  // A module scriptParserLanguage doesn't know (compiled MDX or Markdown, a
  // framework file) is parsed as JSX; one that doesn't parse is left alone.
  const lang = scriptParserLanguage(id) ?? "jsx";
  let ast: ESTree.Program;
  try {
    ast = parseProgram(code, { lang });
  } catch {
    // A project-local CommonJS module reaches this transform before Rolldown's
    // CommonJS pass in a production build. CommonJS grammar admits what it may
    // have and ESM may not, such as a top-level `return`. The helper is a
    // hoisted declaration, so it is defined even past such a `return`.
    try {
      ast = parseProgram(code, { lang, sourceType: "commonjs" });
    } catch {
      return null;
    }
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
  if (imports.length === 0 || bindsGlobalThis(ast, id)) return null;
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
