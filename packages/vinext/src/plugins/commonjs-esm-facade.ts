import MagicString from "magic-string";
import type { ESTree, Plugin } from "vite";
import { parseModuleRecord, parseProgram, scriptParserLanguage } from "./ast-utils.js";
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

// An export name the facade can declare a `const` for and export by name.
const IDENTIFIER_NAME_RE = /^[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*$/u;
// A named export the plugin already put in its facade.
const FACADE_MEMBER_RE = /^\s*__CJS__export_\S+ as (\S+?),?$/gm;
// A path (without its query or hash) with an explicit ESM extension.
const ESM_EXTENSION_RE = /\.m[jt]s$/i;

/** Whether `node` is the member expression `module.exports`. */
function isModuleExports(node: ESTree.Node): boolean {
  return (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "Identifier" &&
    node.object.name === "module" &&
    node.property.type === "Identifier" &&
    node.property.name === "exports"
  );
}

/**
 * The keys of the object literals a module assigns to `module.exports` in a
 * top-level `module.exports = { … }` statement: its data properties and
 * methods, named by an identifier or a string.
 */
function moduleExportsObjectKeys(program: ESTree.Program): Set<string> {
  const keys = new Set<string>();
  for (const statement of program.body) {
    if (statement.type !== "ExpressionStatement") continue;
    const { expression } = statement;
    if (
      expression.type !== "AssignmentExpression" ||
      expression.operator !== "=" ||
      !isModuleExports(expression.left) ||
      expression.right.type !== "ObjectExpression"
    ) {
      continue;
    }
    for (const property of expression.right.properties) {
      if (property.type !== "Property" || property.kind !== "init" || property.computed) continue;
      if (property.key.type === "Identifier") keys.add(property.key.name);
      else if (property.key.type === "Literal" && typeof property.key.value === "string") {
        keys.add(property.key.value);
      }
    }
  }
  return keys;
}

/**
 * Adds a named export for each key of an object literal that a CommonJS module
 * assigns to `module.exports` (`module.exports = { foo, bar: 1 }`), to the
 * export facade vite-plugin-commonjs appended to `output` (the plugin's
 * transform of `source`). Returns `undefined` when there is nothing to add.
 *
 * The plugin exports only the names of `exports.x = …` and
 * `module.exports.x = …` assignments, so `import { foo } from "./cjs"` of a
 * module written `module.exports = { foo }` finds no `foo`: the build fails
 * with MISSING_EXPORT and dev gives `undefined`. Next.js's bundlers read any
 * named import of a CommonJS module from its `module.exports`. Each key becomes
 * an export that reads `module.exports` once the module has run, exactly as
 * the plugin's own exports do. A key that isn't an identifier name is left as
 * before.
 *
 * A `.mjs` / `.mts` file or a module with ESM syntax is ESM, so its
 * `module.exports` doesn't become its exports. The caller checks the package
 * scope's `"type"`, which needs the file system.
 *
 * The additions go at the end of the facade, after the module's code, so the
 * plugin's source map stays valid.
 */
export function addModuleExportsObjectKeys(
  source: string,
  output: string,
  id: string,
): string | undefined {
  if (ESM_EXTENSION_RE.test(id.split(/[?#]/, 1)[0])) return undefined;
  const start = output.lastIndexOf(EXPORT_FACADE_START);
  if (start === -1) return undefined;
  const end = output.indexOf(EXPORT_FACADE_END, start);
  if (end === -1) return undefined;

  const lang = scriptParserLanguage(id) ?? "js";
  let program: ESTree.Program;
  try {
    program = parseProgram(source, { lang });
  } catch {
    return undefined;
  }
  const exported = new Set(
    Array.from(output.slice(start, end).matchAll(FACADE_MEMBER_RE), (match) => match[1]),
  );
  const names = [...moduleExportsObjectKeys(program)].filter(
    (name) => !exported.has(name) && IDENTIFIER_NAME_RE.test(name),
  );
  if (names.length === 0) return undefined;
  if (parseModuleRecord(source, lang)?.hasModuleSyntax !== false) return undefined;

  // The same read as the plugin's own `__CJS__export_<name>__` bindings.
  const declarations = names.map(
    (name) =>
      `const __vinext_cjs_export_${name}__ = (module.exports == null ? {} : module.exports).${name};`,
  );
  const exports = names.map((name) => `__vinext_cjs_export_${name}__ as ${name}`);
  return `${output.slice(0, end)}${declarations.join("\n")}\nexport { ${exports.join(", ")} };\n${output.slice(end)}`;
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
