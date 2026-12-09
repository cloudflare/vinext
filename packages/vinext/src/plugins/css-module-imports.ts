import type { Plugin } from "vite";
import MagicString from "magic-string";
import {
  hasImportAttributes,
  LEADING_TRIVIA_RE,
  parseModuleRecord,
  SCRIPT_MODULE_ID_RE,
  scriptParserLanguage,
  type ScriptParserLanguage,
} from "./ast-utils.js";
import { magicStringTransformResult } from "./transform-result.js";

const CSS_MODULE_RE = /\.module\.(?:css|scss|sass)$/i;
const CSS_MODULE_HINT_RE = /\.module\.(?:css|scss|sass)/i;
const MDX_RE = /\.mdx$/i;

export function rewriteCssModuleNamespaceImports(
  code: string,
  lang: ScriptParserLanguage = "js",
): {
  code: string;
  map: ReturnType<MagicString["generateMap"]>;
} | null {
  const record = parseModuleRecord(code, lang);
  if (!record) return null;

  let output: MagicString | null = null;
  for (const statement of record.staticImports) {
    if (!CSS_MODULE_RE.test(statement.moduleRequest.value)) continue;
    if (hasImportAttributes(code, statement.moduleRequest.end, statement.end)) continue;
    if (statement.entries.length !== 1) continue;

    const [entry] = statement.entries;
    if (entry.isType || entry.importName.kind !== "NamespaceObject") continue;

    // The record only spans the local name, so find the `*` after `import`.
    const afterImport = statement.start + "import".length;
    const starIndex =
      afterImport +
      (LEADING_TRIVIA_RE.exec(code.slice(afterImport, entry.localName.start))?.[0].length ?? 0);
    if (code[starIndex] !== "*") continue;

    output ??= new MagicString(code);
    output.overwrite(starIndex, entry.localName.end, entry.localName.value);
  }

  if (!output) return null;
  return magicStringTransformResult(output, { hires: true });
}

export function createCssModuleImportCompatibilityPlugin(
  options: { compiledMdx?: boolean } = {},
): Plugin {
  const idFilter = options.compiledMdx ? MDX_RE : SCRIPT_MODULE_ID_RE;
  return {
    name: options.compiledMdx
      ? "vinext:css-module-import-compatibility-mdx"
      : "vinext:css-module-import-compatibility",
    enforce: options.compiledMdx ? "post" : "pre",
    transform: {
      filter: { id: idFilter, code: CSS_MODULE_HINT_RE },
      handler(code, id) {
        return rewriteCssModuleNamespaceImports(
          code,
          options.compiledMdx ? "jsx" : (scriptParserLanguage(id) ?? "jsx"),
        );
      },
    },
  };
}

// A CSS Module request without a query, or with only Vite's internal
// `?used` / `?direct` markers. `?inline`, `?raw` and `?url` requests are
// strings, not stylesheets, so they keep Vite's tree-shakeable result.
const CSS_MODULE_STYLESHEET_ID_RE = /\.module\.(?:css|scss|sass)(?:\?(?:used|direct)\b.*)?$/i;
const CSS_MODULE_STRING_QUERY_RE = /[?&](?:inline|raw|url)(?:&|=|$)/;

/**
 * Keeps a CSS Module's stylesheet in the build when the module is imported
 * only for its side effect (`import "./x.module.css"`, or a module that does
 * that and is itself imported for its side effect).
 *
 * Next.js marks CSS Modules `sideEffects: true` in both the Pages layer and
 * the App layer (build/webpack/config/blocks/css/index.ts:263-264 and
 * 283-284), and all CSS on the server (index.ts:373-374), so webpack never
 * drops an unused CSS Module and its stylesheet is emitted and linked.
 * Vite's vite:css-post instead returns `moduleSideEffects: false` for a CSS
 * Module (only global CSS gets "no-treeshake"), so Rolldown tree-shakes an
 * unused CSS Module, vite:css-post never sees it in a rendered chunk, and the
 * stylesheet disappears from the build. This post transform runs after
 * vite:css-post and restores Next.js's "CSS Modules have side effects".
 */
export function createCssModuleSideEffectsPlugin(): Plugin {
  return {
    name: "vinext:css-module-side-effects",
    apply: "build",
    enforce: "post",
    transform: {
      filter: { id: CSS_MODULE_STYLESHEET_ID_RE },
      handler(code, id) {
        if (CSS_MODULE_STRING_QUERY_RE.test(id)) return null;
        return { code, map: null, moduleSideEffects: "no-treeshake" };
      },
    },
  };
}
