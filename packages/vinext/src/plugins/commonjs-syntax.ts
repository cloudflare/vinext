import { parseSync } from "vite";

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
 * Whether `code` is a `"use client"` module without module syntax: a CommonJS
 * client module, such as tsc emits (`"use strict"; 'use client'; exports.X = X`),
 * when its file's format is CommonJS too, which the caller checks from the id.
 *
 * The directive comes from the parser's directive prologue, as plugin-rsc
 * reads it, so comments and statement terminators between directives don't
 * hide it. A module with `import` / `export` statements or `import.meta` is
 * ESM, and one that fails to parse is left alone. `lang: "js"` suits the
 * modules this sees: `vinext:jsx-in-js` is `enforce: "pre"`, so it has already
 * compiled raw JSX in directive files from node_modules (to
 * `require("react/jsx-runtime")` in a CommonJS module) before
 * vite-plugin-commonjs, a normal plugin, calls this.
 */
export function isCommonJsClientModule(code: string): boolean {
  if (!code.includes("use client")) return false;
  const result = parseSync("file.js", code, { lang: "js" });
  if (result.errors.length > 0 || result.module.hasModuleSyntax) return false;
  for (const statement of result.program.body) {
    if (statement.type !== "ExpressionStatement" || typeof statement.directive !== "string") {
      return false;
    }
    if (statement.directive === "use client") return true;
  }
  return false;
}
