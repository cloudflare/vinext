import { parseSync, type ESTree } from "vite";
import { scriptParserLanguage } from "./ast-utils.js";

// `require` as a whole identifier followed, through closing parentheses, by a
// call, an optional call, or a comment before either.
const COMMONJS_REQUIRE_CALL_RE = /(?<![\w$])require(?![\w$])[\s)]*(?:\/[*/]|\(|\?\.)/;

// `module` / `exports` as a whole identifier (not a property name after a
// single `.`, while a `...` spread still counts) followed, through closing
// parentheses, by a member access or a comment before one.
const COMMONJS_MEMBER_BASE_RE =
  /(?<![\w$]|(?<!\.)\.)(?:module|exports)(?![\w$])[\s)]*(?:\/[*/]|\??\.|\[)/;

/**
 * Conservative source-level superset of what vite-plugin-commonjs rewrites,
 * as a transform `filter.code.include` list (a module matches when any
 * pattern does; strings match as substrings).
 *
 * Its analyzer only acts on calls whose callee is the identifier `require` and
 * on assignments to a member of the identifiers `module` / `exports`, and the
 * transform returns nothing when neither is present. Text inside strings or
 * comments can produce false positives (the module is then analyzed as
 * before), and identifiers written with unicode escapes are never ruled out.
 */
export const COMMONJS_SYNTAX_CODE_FILTER = [
  COMMONJS_REQUIRE_CALL_RE,
  "\\u",
  COMMONJS_MEMBER_BASE_RE,
];

/** Whether `code` passes {@link COMMONJS_SYNTAX_CODE_FILTER}. */
export function mayContainCommonJsSyntax(code: string): boolean {
  return COMMONJS_SYNTAX_CODE_FILTER.some((pattern) =>
    typeof pattern === "string" ? code.includes(pattern) : pattern.test(code),
  );
}

/**
 * How a CommonJS client module is written: `"commonjs"` has no module syntax
 * at all, and `"erased-module-syntax"` is TypeScript whose only module syntax
 * is erased (`import type`, `export type`), which Vite's TypeScript transform
 * replaces with an empty `export {}`. That marker makes Rolldown read the
 * module as ESM, so it can't rely on Rolldown's own CommonJS interop.
 */
export type CommonJsClientModuleKind = "commonjs" | "erased-module-syntax";

/**
 * Classifies `code` as a `"use client"` module without runtime module syntax:
 * a CommonJS client module, such as tsc emits
 * (`"use strict"; 'use client'; exports.X = X`), when its file's format is
 * CommonJS too, which the caller checks from the id. Returns `null` for any
 * other module.
 *
 * The directive comes from the parser's directive prologue, as plugin-rsc
 * reads it, so comments and statement terminators between directives don't
 * hide it. A module with runtime `import` / `export` statements or
 * `import.meta` is ESM, and one that fails to parse is left alone. The
 * language comes from `id`: the require-condition pre-resolution calls this
 * before Vite strips TypeScript and compiles JSX in `.jsx`/`.tsx` files
 * (`vinext:jsx-in-js` has compiled it in a `.js` directive file by then).
 * JavaScript files therefore parse as JSX, a superset of script JavaScript.
 */
export function classifyCommonJsClientModule(
  code: string,
  id: string,
): CommonJsClientModuleKind | null {
  if (!code.includes("use client")) return null;
  const lang = scriptParserLanguage(id) ?? "jsx";
  const result = parseSync(`file.${lang}`, code, { lang });
  if (result.errors.length > 0) return null;
  const { hasModuleSyntax } = result.module;
  if (hasModuleSyntax) {
    if (result.module.importMetas.length > 0) return null;
    const typeScript = lang === "ts" || lang === "tsx";
    if (result.program.body.some((statement) => isRuntimeModuleStatement(statement, typeScript))) {
      return null;
    }
  }
  for (const statement of result.program.body) {
    if (statement.type !== "ExpressionStatement" || typeof statement.directive !== "string") {
      return null;
    }
    if (statement.directive === "use client") {
      return hasModuleSyntax ? "erased-module-syntax" : "commonjs";
    }
  }
  return null;
}

/**
 * Whether a top-level statement is module syntax that is still there at
 * runtime. TypeScript erases type-only imports and exports, and Vite's
 * TypeScript transform then marks the output with an empty `export {}`, which
 * the CommonJS conversion, after that transform, has to see through as well.
 * `import x = require()` and `export =` still count.
 */
function isRuntimeModuleStatement(
  statement: ESTree.Program["body"][number],
  typeScript: boolean,
): boolean {
  if (statement.type === "ImportDeclaration") {
    return !(
      statement.importKind === "type" ||
      (statement.specifiers.length > 0 &&
        statement.specifiers.every(
          (specifier) => specifier.type === "ImportSpecifier" && specifier.importKind === "type",
        ))
    );
  }
  if (statement.type === "ExportNamedDeclaration") {
    if (statement.exportKind === "type" || statement.declaration) {
      return statement.exportKind !== "type";
    }
    if (statement.specifiers.length === 0) return !typeScript || statement.source !== null;
    return !statement.specifiers.every((specifier) => specifier.exportKind === "type");
  }
  if (statement.type === "ExportAllDeclaration") return statement.exportKind !== "type";
  if (statement.type === "ExportDefaultDeclaration") {
    return statement.declaration.type !== "TSInterfaceDeclaration";
  }
  return (
    statement.type === "TSImportEqualsDeclaration" ||
    statement.type === "TSExportAssignment" ||
    statement.type === "TSNamespaceExportDeclaration"
  );
}
