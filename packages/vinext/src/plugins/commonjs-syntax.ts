import { parseSync, type ESTree } from "vite";
import {
  collectDirectScopeBindings,
  collectVarScopeBindings,
  createAstScope,
  hasAstBinding,
  walkAstScopes,
} from "./ast-scope.js";
import { scriptParserLanguage, unwrapExpression, walkAst } from "./ast-utils.js";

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
type CommonJsClientModuleKind = "commonjs" | "erased-module-syntax";

export type CommonJsClientModule = {
  kind: CommonJsClientModuleKind;
  /**
   * Names a top-level export getter defines, the form tsc emits for a
   * re-export (`export { X } from "./x"`):
   * `Object.defineProperty(exports, "X", { enumerable: true, get: function () { return x_1.X; } })`.
   * A name the module also defines with another getter, anywhere, is left
   * out, as cjs-module-lexer leaves it out of Node's exports.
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
    // An empty `export {}` the module's author wrote reads the same as the
    // one Vite's TypeScript transform leaves for erased type imports. An ES
    // module that declares its own `exports`, `module` or `require` is not
    // relying on CommonJS's, and the conversion's `var module`/`var exports`
    // prologue would clash with that declaration.
    if (declaresCommonJsBinding(result.program)) return null;
  }
  let useClient = false;
  let getterExports: string[] = [];
  for (const statement of result.program.body) {
    if (statement.type === "ExpressionStatement" && typeof statement.directive === "string") {
      useClient ||= statement.directive === "use client";
      continue;
    }
    if (!useClient) return null;
    const definition =
      statement.type === "ExpressionStatement"
        ? commonJsExportDefinition(statement.expression)
        : undefined;
    if (
      definition?.kind === "getter" &&
      EXPORT_IDENTIFIER_RE.test(definition.name) &&
      !getterExports.includes(definition.name)
    ) {
      getterExports.push(definition.name);
    }
  }
  if (!useClient) return null;
  // vite-plugin-commonjs rewrites `require` calls and `exports`/`module`
  // members whatever their scope. A module that uses none of CommonJS's own
  // bindings (a side-effect script whose `require` is a parameter) gains
  // nothing from the conversion and would have its own calls rewritten.
  if (!usesFreeCommonJsBinding(result.program)) return null;
  // Always scan the AST: counting `defineProperty` in the source would miss
  // an identifier spelled with a unicode escape.
  if (getterExports.length > 0) {
    const unsafe = unsafeCommonJsExportDefinitions(result.program);
    getterExports = getterExports.filter((name) => !unsafe.has(name));
  }
  return {
    kind: hasModuleSyntax ? "erased-module-syntax" : "commonjs",
    getterExports,
  };
}

/**
 * Declares each name a getter defines to vite-plugin-commonjs, which exports
 * only names it sees assigned (`exports.X =`, anywhere in the module): a
 * getter alone would leave the module with no export of that name, and
 * plugin-rsc's client reference with none either. The assignment is appended
 * in a branch that never runs, so `exports` changes only as the module's own
 * code changes it (a module in a require cycle sees no `X` until the getter
 * is defined), and the export facade, after it, reads the getter. Appending
 * keeps every source position vite-plugin-commonjs maps from.
 */
export function declareCommonJsGetterExports(code: string, module: CommonJsClientModule): string {
  if (module.getterExports.length === 0) return code;
  const assignments = module.getterExports.map((name) => ` exports.${name} = void 0;`).join("");
  return `${code}\nif (false) {${assignments} }\n`;
}

// An export name vite-plugin-commonjs can write as `exports.X`.
const EXPORT_IDENTIFIER_RE = /^[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*$/u;

/**
 * Names that cjs-module-lexer reads as unsafe getter definitions anywhere in
 * the module: `Object.defineProperty(exports, "X", …)` in neither form it
 * accepts. It leaves such a name out of Node's exports even beside a getter it
 * accepts, and the export facade vite-plugin-commonjs emits would read the
 * last getter defined (running its code) as soon as the module is imported.
 */
function unsafeCommonJsExportDefinitions(program: ESTree.Program): Set<string> {
  const unsafe = new Set<string>();
  walkAst(program, (node) => {
    const definition = commonJsExportDefinition(node);
    if (definition?.kind === "unsafe") unsafe.add(definition.name);
  });
  return unsafe;
}

type CommonJsExportDefinition = { name: string; kind: "getter" | "value" | "unsafe" };

/**
 * An `Object.defineProperty(exports, "X", descriptor)` call, by how Node's
 * CommonJS export detection (cjs-module-lexer) reads it: `"getter"` for
 * `{ enumerable: true, get: function () { return a.b; } }`, with
 * `enumerable: true` optional, a method `get() { … }`, and a return of an
 * identifier, `a.b` or `a["b"]`; `"value"` for a `value:` descriptor; and
 * `"unsafe"` for any other descriptor. `module.exports` counts as `exports`.
 */
function commonJsExportDefinition(node: ESTree.Node): CommonJsExportDefinition | undefined {
  if (
    node.type !== "CallExpression" ||
    node.arguments.length < 2 ||
    !isStaticMember(node.callee, "Object", "defineProperty")
  ) {
    return undefined;
  }
  const [target, nameNode, descriptor] = node.arguments;
  if (!isIdentifier(target, "exports") && !isStaticMember(target, "module", "exports")) {
    return undefined;
  }
  if (nameNode.type !== "Literal" || typeof nameNode.value !== "string") return undefined;
  const name = nameNode.value;
  if (descriptor?.type !== "ObjectExpression") return { name, kind: "unsafe" };
  const properties = descriptor.properties;
  const enumerable = properties[0];
  const first =
    enumerable?.type === "Property" &&
    enumerable.kind === "init" &&
    !enumerable.computed &&
    !enumerable.method &&
    isIdentifier(enumerable.key, "enumerable") &&
    enumerable.value.type === "Literal" &&
    enumerable.value.value === true
      ? 1
      : 0;
  const property = properties[first];
  if (
    property?.type === "Property" &&
    property.kind === "init" &&
    !property.computed &&
    !property.method &&
    !property.shorthand &&
    isIdentifier(property.key, "value")
  ) {
    return { name, kind: "value" };
  }
  return node.arguments.length === 3 && properties.length === first + 1 && isSafeGetter(property)
    ? { name, kind: "getter" }
    : { name, kind: "unsafe" };
}

function isSafeGetter(getter: ESTree.ObjectExpression["properties"][number] | undefined): boolean {
  if (
    getter?.type !== "Property" ||
    getter.kind !== "init" ||
    getter.computed ||
    !isIdentifier(getter.key, "get") ||
    getter.value.type !== "FunctionExpression" ||
    getter.value.async ||
    getter.value.generator ||
    getter.value.params.length !== 0
  ) {
    return false;
  }
  const body = getter.value.body?.body;
  if (body?.length !== 1 || body[0].type !== "ReturnStatement") return false;
  const returned = body[0].argument;
  if (returned?.type === "Identifier") return true;
  if (returned?.type !== "MemberExpression" || returned.object.type !== "Identifier") {
    return false;
  }
  const property = returned.property;
  const readsName = returned.computed
    ? property.type === "Literal" && typeof property.value === "string"
    : property.type === "Identifier";
  return readsName && !returned.optional;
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

const COMMONJS_BINDINGS = ["exports", "module", "require"];

/**
 * Whether the module uses one of CommonJS's module bindings where no
 * declaration of its own shadows it: a `require(…)` call, a member of
 * `exports` or `module`, or `exports` passed to a call
 * (`Object.defineProperty(exports, …)`).
 */
function usesFreeCommonJsBinding(program: ESTree.Program): boolean {
  let found = false;
  walkAstScopes(program, (node, scope) => {
    if (found) return;
    let identifier: ESTree.Node | null = null;
    if (node.type === "CallExpression") {
      const callee = unwrapExpression(node.callee);
      if (callee && isIdentifier(callee, "require")) identifier = callee;
      else
        identifier = node.arguments.find((argument) => isIdentifier(argument, "exports")) ?? null;
    } else if (node.type === "MemberExpression") {
      const object = unwrapExpression(node.object);
      if (object && (isIdentifier(object, "exports") || isIdentifier(object, "module"))) {
        identifier = object;
      }
    }
    if (identifier?.type === "Identifier" && !hasAstBinding(scope, identifier.name)) found = true;
  });
  return found;
}

/** Whether the module scope declares one of CommonJS's module bindings. */
function declaresCommonJsBinding(program: ESTree.Program): boolean {
  const scope = createAstScope(null);
  collectDirectScopeBindings(program, scope);
  collectVarScopeBindings(program, scope);
  return COMMONJS_BINDINGS.some((name) => scope.bindings.has(name));
}

/**
 * Whether a top-level statement is module syntax that is still there at
 * runtime. TypeScript erases type-only imports and exports, and Vite's
 * TypeScript transform then marks the output with an empty `export {}`, which
 * the CommonJS conversion, after that transform, has to see through as well.
 * `import x = require()` and `export =` still count.
 */
export function isRuntimeModuleStatement(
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
