import MagicString from "magic-string";
import type { ESTree, Plugin } from "vite";
import { parseProgram, scriptParserLanguage } from "./ast-utils.js";
import { collectCommonJsExports } from "./cjs-use-client.js";
import {
  commonJsPrependedBlocksEnd,
  EXPORT_FACADE_END,
  EXPORT_FACADE_START,
} from "./commonjs-markers.js";

// The word `export`, but not the plugin's `export-runtime-S/E` marker comments.
const EXPORT_KEYWORD_RE = /\bexport\b(?!-)/;

/** Whether `code` has a top-level ESM export statement. */
function hasEsmExports(code: string): boolean {
  if (!EXPORT_KEYWORD_RE.test(code)) return false;
  let ast: ESTree.Program;
  try {
    ast = parseProgram(code);
  } catch {
    return false;
  }
  return ast.body.some(
    (statement) =>
      statement.type === "ExportNamedDeclaration" ||
      statement.type === "ExportDefaultDeclaration" ||
      statement.type === "ExportAllDeclaration",
  );
}

/**
 * Removes the export facade vite-plugin-commonjs appended to `output` when the
 * module it transformed is ESM. Returns `undefined` when there is nothing to
 * remove.
 *
 * Next.js treats a module with ESM syntax as ESM: `require()` still works, but
 * `module` / `exports` never become its exports. The plugin's analyzer is not
 * scope-aware, so for bundled ESM that inlines CommonJS wrappers
 * (`__commonJS((exports, module) => …)`) it exports the wrappers' assignments
 * too, which duplicates the module's own exports. Its `require()` rewrite and
 * its local `module` / `exports` polyfill stay, so free CommonJS assignments
 * still run without becoming exports.
 *
 * Besides the facade, the plugin only prepends imports and its polyfill and
 * rewrites `require()` calls, so the module's own top-level exports are still
 * in `output`. Classifying the output rather than rereading the source keeps
 * the decision tied to the exact code the plugin transformed.
 *
 * The facade is appended after the module's code (only dynamic-require
 * runtimes, which have no source mappings, may follow it), so removing it
 * leaves the plugin's source map valid.
 */
export function stripEsmCommonJsExportFacade(output: string): string | undefined {
  const facade = findEsmCommonJsExportFacade(output);
  return facade && output.slice(0, facade[0]) + output.slice(facade[1]);
}

/** The `[start, end)` range of the facade {@link stripEsmCommonJsExportFacade} removes. */
function findEsmCommonJsExportFacade(output: string): [number, number] | undefined {
  const start = output.lastIndexOf(EXPORT_FACADE_START);
  if (start === -1) return undefined;
  const end = output.indexOf(EXPORT_FACADE_END, start);
  if (end === -1) return undefined;
  const facadeEnd = end + EXPORT_FACADE_END.length;
  // The blocks the plugin prepends hold only imports and its polyfill, never
  // an export. Leaving them out keeps a hashbang behind them from making the
  // module unparsable before `commonJsProloguePlugin` moves them after it.
  return hasEsmExports(
    output.slice(commonJsPrependedBlocksEnd(output), start) + output.slice(facadeEnd),
  )
    ? [start, facadeEnd]
    : undefined;
}

const EXPORT_NAME_RE = /^[A-Za-z_$][\w$]*$/;

/**
 * Adds the named exports vite-plugin-commonjs leaves out of a CommonJS
 * module's export facade. Returns `undefined` when there is nothing to add.
 *
 * The plugin exports a name only for an `exports.x = …` assignment, so
 * `module.exports = { foo }` (or `module.exports.foo = …`) gives the module a
 * default export alone, and `import { foo } from "./cjs"` failed the build
 * with MISSING_EXPORT (Next.js's test/e2e/module-ids fixture). Next.js's
 * bundlers read any property of `module.exports` for a named import
 * (Turbopack's `interopEsm`), and Node finds these names with
 * cjs-module-lexer; {@link collectCommonJsExports} reads them the same way.
 * Each added export reads `module.exports` after the module ran, like the
 * plugin's own members. They go inside the facade, so a module
 * {@link stripEsmCommonJsExportFacade} treats as ESM loses them with it.
 *
 * `source` is the module the plugin transformed and `output` its result.
 */
export function addCommonJsNamedExports(
  source: string,
  output: string,
  id: string,
): string | undefined {
  const start = output.lastIndexOf(EXPORT_FACADE_START);
  if (start === -1) return undefined;
  const end = output.indexOf(EXPORT_FACADE_END, start);
  if (end === -1) return undefined;
  const facade = output.slice(start, end);

  let program: ESTree.Program;
  try {
    program = parseProgram(source, { lang: scriptParserLanguage(id) ?? "jsx" });
  } catch {
    return undefined;
  }
  const missing = [...collectCommonJsExports(program).names].filter(
    (name) =>
      name !== "default" &&
      EXPORT_NAME_RE.test(name) &&
      !facade.includes(`__CJS__export_${name}__`),
  );
  if (missing.length === 0) return undefined;

  const added = missing
    .map(
      (name) =>
        `const __CJS__export_${name}__ = (module.exports == null ? {} : module.exports).${name};\n` +
        `export { __CJS__export_${name}__ as ${name} };\n`,
    )
    .join("");
  // The facade's own `export { … }` may end the line: start on a new one.
  return `${output.slice(0, end)}\n${added}${output.slice(end)}`;
}

/**
 * Applies {@link stripEsmCommonJsExportFacade} in the client dependency
 * optimizer's Rolldown builds (scan and pre-bundle). vite-plugin-commonjs's
 * pre-bundle plugin loads and converts files there without vinext's transform
 * wrapper, so its output reaches this hook as the loaded code. That code is
 * the optimizer's source, so the removal needs its own map for anything the
 * plugin appended after the facade.
 */
export const commonJsEsmFacadeOptimizeDepsPlugin: Plugin = {
  name: "vinext:commonjs-esm-facade:optimize-deps",
  transform: {
    filter: { code: { include: EXPORT_FACADE_START } },
    handler(code, id) {
      const facade = findEsmCommonJsExportFacade(code);
      if (!facade) return null;
      const output = new MagicString(code).remove(facade[0], facade[1]);
      return {
        code: output.toString(),
        map: output.generateMap({ source: id, hires: "boundary" }),
      };
    },
  },
};
