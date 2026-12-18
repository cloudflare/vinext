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

export type CommonJsClientModule = {
  kind: CommonJsClientModuleKind;
  /** Where the directive prologue ends. */
  prologueEnd: number;
  /**
   * Names a top-level export getter defines, the form tsc emits for a
   * re-export (`export { X } from "./x"`):
   * `Object.defineProperty(exports, "X", { enumerable: true, get: function () { return x_1.X; } })`.
   */
  getterExports: string[];
};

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
): CommonJsClientModule | null {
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
  let useClient = false;
  let prologueEnd = 0;
  const getterExports: string[] = [];
  for (const statement of result.program.body) {
    if (statement.type === "ExpressionStatement" && typeof statement.directive === "string") {
      useClient ||= statement.directive === "use client";
      prologueEnd = statement.end;
      continue;
    }
    if (!useClient) return null;
    const name = commonJsGetterExportName(statement);
    if (name !== undefined) getterExports.push(name);
  }
  if (!useClient) return null;
  return {
    kind: hasModuleSyntax ? "erased-module-syntax" : "commonjs",
    prologueEnd,
    getterExports,
  };
}

/**
 * Adds tsc's own hoist, `exports.X = void 0;`, after the directive prologue for
 * each name a getter defines. vite-plugin-commonjs exports only names it sees
 * assigned (`exports.X =`), so a getter alone would leave the module with no
 * export of that name, and plugin-rsc's client reference with none either.
 * tsc writes the hoist for its re-exports itself; a second one is harmless.
 * The getter then redefines the property, and the export facade reads it at
 * the end of the module. Nothing is inserted on a line of its own, so the
 * source positions vite-plugin-commonjs maps from stay those of the file when
 * its prologue ends its line, as in compiled output.
 */
export function hoistCommonJsGetterExports(code: string, module: CommonJsClientModule): string {
  if (module.getterExports.length === 0) return code;
  const separator = code[module.prologueEnd - 1] === ";" ? "" : ";";
  const hoist = module.getterExports.map((name) => ` exports.${name} = void 0;`).join("");
  return code.slice(0, module.prologueEnd) + separator + hoist + code.slice(module.prologueEnd);
}

// An export name vite-plugin-commonjs can write as `exports.X`.
const EXPORT_IDENTIFIER_RE = /^[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*$/u;

/**
 * The name a top-level export getter defines, in the form Node's CommonJS
 * export detection (cjs-module-lexer) recognises:
 * `Object.defineProperty(exports, "X", { enumerable: true, get: function () { return a.b; } })`,
 * with `enumerable: true` optional, `module.exports` for `exports`, a method
 * `get() { … }`, and a return of an identifier, `a.b` or `a["b"]`.
 */
function commonJsGetterExportName(statement: ESTree.Program["body"][number]): string | undefined {
  if (statement.type !== "ExpressionStatement") return undefined;
  const call = statement.expression;
  if (
    call.type !== "CallExpression" ||
    call.arguments.length !== 3 ||
    !isStaticMember(call.callee, "Object", "defineProperty")
  ) {
    return undefined;
  }
  const [target, name, descriptor] = call.arguments;
  if (!isIdentifier(target, "exports") && !isStaticMember(target, "module", "exports")) {
    return undefined;
  }
  if (
    name.type !== "Literal" ||
    typeof name.value !== "string" ||
    !EXPORT_IDENTIFIER_RE.test(name.value) ||
    descriptor.type !== "ObjectExpression"
  ) {
    return undefined;
  }
  const properties = descriptor.properties;
  const enumerable = properties[0];
  const getterIndex =
    properties.length === 2 &&
    enumerable.type === "Property" &&
    enumerable.kind === "init" &&
    !enumerable.computed &&
    !enumerable.method &&
    isIdentifier(enumerable.key, "enumerable") &&
    enumerable.value.type === "Literal" &&
    enumerable.value.value === true
      ? 1
      : 0;
  if (properties.length !== getterIndex + 1) return undefined;
  const getter = properties[getterIndex];
  if (
    getter.type !== "Property" ||
    getter.kind !== "init" ||
    getter.computed ||
    !isIdentifier(getter.key, "get") ||
    getter.value.type !== "FunctionExpression" ||
    getter.value.async ||
    getter.value.generator ||
    getter.value.params.length !== 0
  ) {
    return undefined;
  }
  const body = getter.value.body?.body;
  if (body?.length !== 1 || body[0].type !== "ReturnStatement") return undefined;
  const returned = body[0].argument;
  if (returned?.type === "Identifier") return name.value;
  if (returned?.type !== "MemberExpression" || returned.object.type !== "Identifier") {
    return undefined;
  }
  const property = returned.property;
  const readsName = returned.computed
    ? property.type === "Literal" && typeof property.value === "string"
    : property.type === "Identifier";
  return readsName && !returned.optional ? name.value : undefined;
}

function isIdentifier(node: ESTree.Node, name: string): boolean {
  return node.type === "Identifier" && node.name === name;
}

function isStaticMember(node: ESTree.Node, object: string, property: string): boolean {
  return (
    node.type === "MemberExpression" &&
    !node.computed &&
    !node.optional &&
    isIdentifier(node.object, object) &&
    isIdentifier(node.property, property)
  );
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
