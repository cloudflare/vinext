import path from "pathslash";
import { fileURLToPath } from "node:url";
import MagicString from "magic-string";
import type { ESTree, Plugin } from "vite";
import {
  collectBindingNames,
  DYNAMIC_IMPORT_PRESCAN,
  forEachAstChild,
  isIdentifierNamed,
  mayContainDynamicImport,
  parseProgram,
  SCRIPT_MODULE_ID_RE,
  scriptParserLanguage,
  stringLiteralValue,
  unwrapExpression,
} from "./ast-utils.js";
import { createTransformCache } from "./transform-cache.js";
import { runPureTransform, type PureTransformOutput } from "./transform-offload.js";
import {
  buildDiscardsSourcemap,
  magicStringTransformResult,
  omitUnusedBuildSourcemap,
} from "./transform-result.js";
import {
  collectDirectScopeBindings,
  collectLoopScopeBindings,
  collectSwitchScopeBindings,
  collectVarScopeBindings,
  hasAstBinding,
  isFunctionNode,
  type AstScope,
} from "./ast-scope.js";
import { isForeignNodeModule } from "../utils/package-name.js";
import { stripViteModuleQuery } from "../utils/path.js";
import { mapMaybePromise } from "../utils/promise.js";
import { DYNAMIC_REQUEST_ERROR } from "../utils/dynamic-request-error.js";

const REQUIRE_PRESCAN =
  /(?:\brequire\b|(?:r|\\u(?:0072|\{0*72\}))(?:e|\\u(?:0065|\{0*65\}))(?:q|\\u(?:0071|\{0*71\}))(?:u|\\u(?:0075|\{0*75\}))(?:i|\\u(?:0069|\{0*69\}))(?:r|\\u(?:0072|\{0*72\}))(?:e|\\u(?:0065|\{0*65\})))/i;
const DYNAMIC_REQUEST_PRESCAN = new RegExp(
  String.raw`(?:${REQUIRE_PRESCAN.source}|${DYNAMIC_IMPORT_PRESCAN.source})`,
  "i",
);
const MAX_CONSTANT_BINDING_DEPTH = 1_500;
const REQUIRE_OR_IMPORT_OCCURRENCE = new RegExp(
  String.raw`${REQUIRE_PRESCAN.source}|\bimport\b`,
  "gi",
);
const IDENTIFIER_CHAR = /[\w$]/;
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;
const WHITESPACE_CHAR = /\s/;
// A single-line string literal argument other than "/". The transform keeps
// these requests unchanged, so they never need the AST pass.
const UNCHANGED_STRING_ARGUMENT = String.raw`\s*\(\s*(?:"(?!\/")[^"\\\r\n]*"|'(?!\/')[^'\\\r\n]*')\s*`;
const UNCHANGED_REQUIRE_CALL = new RegExp(String.raw`${UNCHANGED_STRING_ARGUMENT}\)`, "y");
const UNCHANGED_IMPORT_CALL = new RegExp(String.raw`${UNCHANGED_STRING_ARGUMENT}[,)]`, "y");
// A call, comment (including HTML-like `<!--` and `-->`), optional call, or
// TypeScript wrapper after `require`.
// Both follower checks conservatively include HTML's `--!>` spelling too;
// the AST parser, not this prescan, decides whether the JavaScript is valid.
const POSSIBLE_REQUIRE_CALLEE_FOLLOWER = /\s*(?:[(/<]|--!?>|\?\.|!(?!=)|as\b|satisfies\b)/y;
const CLOSING_PAREN_FOLLOWER = /\s*\)/y;
// `import(...)`, `import /* comment */ (...)` (HTML-like comments included),
// and phase imports such as `import.source(...)`. `import.meta` is the only
// other `import.` form.
const POSSIBLE_IMPORT_EXPRESSION_FOLLOWER = /\s*(?:[(/<]|--!?>|\.(?!\s*meta\b))/y;
const VINEXT_SOURCE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_RSC_PATH =
  /[\\/]node_modules[\\/](?:\.pnpm[\\/][^/\\]+[\\/]node_modules[\\/])?@vitejs[\\/]plugin-rsc[\\/]/;
type Scope = {
  parent: Scope | null;
  bindings: AstScope["bindings"];
  constants: Map<string, ConstantBinding>;
};

type ConstantBinding = {
  initializer: ESTree.Node;
  scope: Scope;
};

type ConstantResolution = {
  active: Set<ConstantBinding>;
  steps: number;
};

type EnvironmentLike = {
  config: {
    consumer: "client" | "server";
  };
};

function stringFromCharCodeValue(value: ESTree.Node, scope: Scope): string | null {
  const node = unwrapExpression(value);
  if (node?.type !== "CallExpression") return null;
  const callee = unwrapExpression(node.callee);
  const object = callee?.type === "MemberExpression" ? unwrapExpression(callee.object) : null;
  const property = callee?.type === "MemberExpression" ? unwrapExpression(callee.property) : null;
  if (
    callee?.type !== "MemberExpression" ||
    callee.computed === true ||
    !isIdentifierNamed(object, "String") ||
    hasAstBinding(scope, "String") ||
    !isIdentifierNamed(property, "fromCharCode")
  ) {
    return null;
  }

  let resolved = "";
  for (const argument of node.arguments) {
    const argumentNode = unwrapExpression(argument);
    if (
      argumentNode?.type !== "Literal" ||
      typeof argumentNode.value !== "number" ||
      !Number.isInteger(argumentNode.value) ||
      argumentNode.value < 0 ||
      argumentNode.value > 0xffff
    ) {
      return null;
    }
    resolved += String.fromCharCode(argumentNode.value);
  }
  return resolved;
}

function isUnboundNumericGlobal(node: ESTree.Node, scope: Scope): boolean {
  return (
    node.type === "Identifier" &&
    !hasAstBinding(scope, node.name) &&
    (isIdentifierNamed(node, "NaN") || isIdentifierNamed(node, "Infinity"))
  );
}

function evaluateStaticString(
  value: ESTree.Node | null | undefined,
  scope: Scope,
  resolution: ConstantResolution,
): string | null {
  const node = unwrapExpression(value);
  if (!node) return null;
  const valueString = stringLiteralValue(node);
  if (valueString !== null) return valueString;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    const { cooked, raw } = node.quasis[0]?.value ?? {};
    return typeof cooked === "string" ? cooked : typeof raw === "string" ? raw : null;
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = evaluateStaticString(node.left, scope, resolution);
    const right = evaluateStaticString(node.right, scope, resolution);
    return left === null || right === null ? null : left + right;
  }
  if (node.type === "ConditionalExpression") {
    const truthiness = staticTruthiness(node.test, scope, resolution);
    if (truthiness !== null) {
      return evaluateStaticString(truthiness ? node.consequent : node.alternate, scope, resolution);
    }
    const consequent = evaluateStaticString(node.consequent, scope, resolution);
    const alternate = evaluateStaticString(node.alternate, scope, resolution);
    return consequent !== null && consequent === alternate ? consequent : null;
  }
  if (node.type === "SequenceExpression") {
    return evaluateStaticString(node.expressions.at(-1), scope, resolution);
  }
  if (node.type === "Identifier") {
    return resolveConstantBinding(scope, node.name, resolution, null, evaluateStaticString);
  }
  return null;
}

function hasSignificantPathPart(value: string): boolean {
  const normalized = value.replaceAll("\\", "/");
  return normalized !== "" && normalized !== "/";
}

function templateElementValue(quasi: ESTree.TemplateElement | undefined, raw: boolean): string {
  const value = quasi?.value;
  if (typeof value !== "object" || value === null) return "";
  const elementValue = Reflect.get(value, raw ? "raw" : "cooked");
  return typeof elementValue === "string" ? elementValue : "";
}

function isUnboundStringRawTag(value: ESTree.Node, scope: Scope): boolean {
  const tag = unwrapExpression(value);
  const object = tag?.type === "MemberExpression" ? unwrapExpression(tag.object) : null;
  const property = tag?.type === "MemberExpression" ? unwrapExpression(tag.property) : null;
  return (
    tag?.type === "MemberExpression" &&
    tag.computed !== true &&
    isIdentifierNamed(object, "String") &&
    !hasAstBinding(scope, "String") &&
    isIdentifierNamed(property, "raw")
  );
}

function hasDynamicRequestIgnoreDirective(
  code: string,
  requestNode: ESTree.CallExpression | ESTree.ImportExpression,
  argumentNode: ESTree.Node,
): boolean {
  const comments: string[] = [];
  const callee = requestNode.type === "CallExpression" ? requestNode.callee : null;
  let index = callee
    ? callee.end
    : requestNode.type === "ImportExpression"
      ? requestNode.start + "import".length
      : requestNode.start;

  while (index < argumentNode.start) {
    if (/\s/.test(code[index])) {
      index++;
      continue;
    }
    if (code.startsWith("/*", index)) {
      const end = code.indexOf("*/", index + 2);
      if (end === -1 || end + 2 > argumentNode.start) return false;
      index = end + 2;
      continue;
    }
    if (code.startsWith("//", index)) {
      while (index < argumentNode.start && code[index] !== "\n" && code[index] !== "\r") index++;
      continue;
    }
    break;
  }
  if (code[index] !== "(") return false;
  index++;

  while (index < argumentNode.start) {
    if (/\s/.test(code[index])) {
      index++;
      continue;
    }
    if (code.startsWith("/*", index)) {
      const end = code.indexOf("*/", index + 2);
      if (end === -1 || end + 2 > argumentNode.start) return false;
      comments.push(code.slice(index + 2, end));
      index = end + 2;
      continue;
    }
    if (code.startsWith("//", index)) {
      let end = index + 2;
      while (end < argumentNode.start && code[end] !== "\n" && code[end] !== "\r") end++;
      comments.push(code.slice(index + 2, end));
      index = end;
      continue;
    }
    return false;
  }

  let ignore: boolean | undefined;
  for (const comment of comments) {
    const text = comment.trim();
    if (text === "@vite-ignore" && requestNode.type === "ImportExpression") {
      ignore = true;
      continue;
    }
    const separator = text.indexOf(":");
    if (separator === -1) continue;
    const directive = text.slice(0, separator).trim();
    if (directive !== "webpackIgnore" && directive !== "turbopackIgnore") continue;
    const value = text.slice(separator + 1).trim();
    if (value === "true") ignore = true;
    else if (value === "false") ignore = false;
  }
  return ignore === true;
}

function templateHasStaticPart(
  node: ESTree.TemplateLiteral,
  scope: Scope,
  resolution: ConstantResolution,
  useRaw = false,
): boolean {
  const quasis = node.quasis;
  if (node.expressions.length === 0) {
    return templateElementValue(quasis[0], useRaw).replaceAll("\\", "/") !== "/";
  }
  if (quasis.some((quasi) => hasSignificantPathPart(templateElementValue(quasi, useRaw)))) {
    return true;
  }

  return node.expressions.some((expression) => {
    const expressionNode = unwrapExpression(expression);
    if (!expressionNode) return false;
    return requestHasStaticPart(expressionNode, scope, resolution);
  });
}

function stringRawTemplateHasStaticPart(
  node: ESTree.TaggedTemplateExpression,
  scope: Scope,
  resolution: ConstantResolution,
): boolean | null {
  if (node.type !== "TaggedTemplateExpression") return null;
  if (!isUnboundStringRawTag(node.tag, scope)) return null;
  return templateHasStaticPart(node.quasi, scope, resolution, true);
}

function isLiteralExpression(value: ESTree.Node | null | undefined): boolean {
  const node = unwrapExpression(value);
  return node?.type === "Literal";
}

function isNegativeNumericLiteral(value: ESTree.Node | null | undefined): boolean {
  const node = unwrapExpression(value);
  if (node?.type !== "UnaryExpression" || node.operator !== "-") return false;
  const argument = unwrapExpression(node.argument);
  return argument?.type === "Literal" && typeof argument.value === "number";
}

function templateTruthiness(
  node: ESTree.TemplateLiteral,
  scope: Scope,
  resolution: ConstantResolution,
  useRaw = false,
): boolean | null {
  const quasis = node.quasis;
  if (quasis.some((quasi) => templateElementValue(quasi, useRaw) !== "")) return true;

  let hasUnknownExpression = false;
  for (const expression of node.expressions) {
    const string = evaluateStaticString(expression, scope, resolution);
    if (string !== null) {
      if (string !== "") return true;
      continue;
    }
    const expressionNode = unwrapExpression(expression);
    if (
      isNegativeNumericLiteral(expressionNode) ||
      staticTruthiness(expressionNode, scope, resolution) !== null
    ) {
      return true;
    }
    hasUnknownExpression = true;
  }
  return hasUnknownExpression ? null : false;
}

function staticTruthiness(
  value: ESTree.Node | null | undefined,
  scope: Scope,
  resolution = createConstantResolution(),
): boolean | null {
  const node = unwrapExpression(value);
  if (!node) return null;
  if (node.type === "Literal") return Boolean(node.value);
  if (isUnboundNumericGlobal(node, scope)) return true;
  if (node.type === "TemplateLiteral") {
    return templateTruthiness(node, scope, resolution);
  }
  if (node.type === "TaggedTemplateExpression" && isUnboundStringRawTag(node.tag, scope)) {
    return templateTruthiness(node.quasi, scope, resolution, true);
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const string = evaluateStaticString(node, scope, resolution);
    return string === null ? null : Boolean(string);
  }
  if (isIdentifierNamed(node, "undefined") && !hasAstBinding(scope, "undefined")) return false;
  if (node.type === "Identifier") {
    return resolveConstantBinding(scope, node.name, resolution, null, staticTruthiness);
  }
  if (node.type === "UnaryExpression") {
    if (node.operator === "void") {
      return isLiteralExpression(node.argument) ? false : null;
    }
    if (node.operator === "!") {
      const argumentTruthiness = staticTruthiness(node.argument, scope, resolution);
      return argumentTruthiness === null ? null : !argumentTruthiness;
    }
  }
  if (
    node.type === "ArrayExpression" ||
    node.type === "ObjectExpression" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression" ||
    node.type === "ClassExpression"
  ) {
    return true;
  }
  return null;
}

function staticNullishness(
  value: ESTree.Node | null | undefined,
  scope: Scope,
  resolution = createConstantResolution(),
): boolean | null {
  const node = unwrapExpression(value);
  if (!node) return null;
  if (node.type === "Literal") return node.value === null;
  if (isUnboundNumericGlobal(node, scope)) return false;
  if (isIdentifierNamed(node, "undefined") && !hasAstBinding(scope, "undefined")) return true;
  if (node.type === "Identifier") {
    return resolveConstantBinding(scope, node.name, resolution, null, staticNullishness);
  }
  if (node.type === "UnaryExpression") {
    return node.operator === "void" && isLiteralExpression(node.argument) ? true : null;
  }
  if (
    node.type === "ArrayExpression" ||
    node.type === "ObjectExpression" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression" ||
    node.type === "ClassExpression" ||
    node.type === "TemplateLiteral"
  ) {
    return false;
  }
  return null;
}

function findConstantBinding(scope: Scope, name: string): ConstantBinding | null {
  for (let current: Scope | null = scope; current; current = current.parent) {
    if (!current.bindings.has(name)) continue;
    return current.constants.get(name) ?? null;
  }
  return null;
}

function createConstantResolution(): ConstantResolution {
  return { active: new Set(), steps: 0 };
}

function resolveConstantBinding<T>(
  scope: Scope,
  name: string,
  resolution: ConstantResolution,
  fallback: T,
  evaluate: (value: ESTree.Node, scope: Scope, resolution: ConstantResolution) => T,
): T {
  const binding = findConstantBinding(scope, name);
  if (
    !binding ||
    resolution.steps >= MAX_CONSTANT_BINDING_DEPTH ||
    resolution.active.has(binding)
  ) {
    return fallback;
  }
  resolution.steps++;
  resolution.active.add(binding);
  try {
    return evaluate(binding.initializer, binding.scope, resolution);
  } finally {
    resolution.active.delete(binding);
  }
}

function stringConcatHasStaticPart(
  node: ESTree.Node,
  scope: Scope,
  resolution: ConstantResolution,
): boolean | null {
  if (node.type !== "CallExpression") return null;
  const callee = unwrapExpression(node.callee);
  const property = callee?.type === "MemberExpression" ? unwrapExpression(callee.property) : null;
  if (
    callee?.type !== "MemberExpression" ||
    (callee.computed === true
      ? property === null || evaluateStaticString(property, scope, resolution) !== "concat"
      : !isIdentifierNamed(property, "concat"))
  ) {
    return null;
  }

  const receiver = unwrapExpression(callee.object);
  if (!receiver || !isStaticStringExpression(receiver, scope, resolution)) return null;
  if (requestHasStaticPart(receiver, scope, resolution)) return true;

  return node.arguments.some((argument) => {
    const argumentNode = unwrapExpression(argument);
    return argumentNode ? requestHasStaticPart(argumentNode, scope, resolution) : false;
  });
}

function isStaticStringExpression(
  value: ESTree.Node | null | undefined,
  scope: Scope,
  resolution: ConstantResolution,
): boolean {
  const node = unwrapExpression(value);
  if (!node) return false;
  if (stringLiteralValue(node) !== null || node.type === "TemplateLiteral") return true;
  if (node.type === "Identifier") {
    return resolveConstantBinding(scope, node.name, resolution, false, isStaticStringExpression);
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    return additionContainsString(node, scope, resolution);
  }
  if (node.type === "ConditionalExpression") {
    return (
      isStaticStringExpression(node.consequent, scope, resolution) &&
      isStaticStringExpression(node.alternate, scope, resolution)
    );
  }
  if (node.type === "SequenceExpression") {
    return isStaticStringExpression(node.expressions.at(-1), scope, resolution);
  }
  if (node.type === "CallExpression") {
    return stringConcatHasStaticPart(node, scope, resolution) !== null;
  }
  return false;
}

function additionContainsString(
  value: ESTree.Node | null | undefined,
  scope: Scope,
  resolution: ConstantResolution,
): boolean {
  const node = unwrapExpression(value);
  if (!node) return false;
  if (stringLiteralValue(node) !== null || node.type === "TemplateLiteral") return true;
  if (node.type === "Identifier") {
    return resolveConstantBinding(scope, node.name, resolution, false, additionContainsString);
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    return (
      additionContainsString(node.left, scope, resolution) ||
      additionContainsString(node.right, scope, resolution)
    );
  }
  if (node.type === "ConditionalExpression") {
    return (
      additionContainsString(node.consequent, scope, resolution) &&
      additionContainsString(node.alternate, scope, resolution)
    );
  }
  if (node.type === "SequenceExpression") {
    return additionContainsString(node.expressions.at(-1), scope, resolution);
  }
  return stringConcatHasStaticPart(node, scope, resolution) !== null;
}

function requestHasStaticPart(
  value: ESTree.Node | null | undefined,
  scope: Scope,
  resolution = createConstantResolution(),
): boolean {
  const node = unwrapExpression(value);
  if (!node) return false;

  const constantString = stringLiteralValue(node);
  if (constantString !== null) return constantString.replaceAll("\\", "/") !== "/";
  if (node.type === "Literal") return true;
  if (isUnboundNumericGlobal(node, scope)) return true;
  if (node.type === "TemplateLiteral") {
    return templateHasStaticPart(node, scope, resolution);
  }
  const stringRawHasStaticPart =
    node.type === "TaggedTemplateExpression"
      ? stringRawTemplateHasStaticPart(node, scope, resolution)
      : null;
  if (stringRawHasStaticPart !== null) return stringRawHasStaticPart;
  const concatHasStaticPart = stringConcatHasStaticPart(node, scope, resolution);
  if (concatHasStaticPart !== null) return concatHasStaticPart;
  if (isIdentifierNamed(node, "undefined") && !hasAstBinding(scope, "undefined")) return true;
  if (node.type === "Identifier") {
    return resolveConstantBinding(scope, node.name, resolution, false, requestHasStaticPart);
  }
  if (node.type === "UnaryExpression") {
    if (node.operator === "void") {
      return isLiteralExpression(node.argument);
    }
    if (isNegativeNumericLiteral(node)) return true;
    return staticTruthiness(node, scope, resolution) !== null;
  }

  if (node.type === "BinaryExpression" && node.operator === "+") {
    if (!additionContainsString(node, scope, resolution)) return false;
    const left = unwrapExpression(node.left);
    const right = unwrapExpression(node.right);
    const leftString = left ? stringLiteralValue(left) : null;
    const rightString = right ? stringLiteralValue(right) : null;
    return (
      (leftString !== null && hasSignificantPathPart(leftString)) ||
      (rightString !== null && hasSignificantPathPart(rightString)) ||
      (leftString === null && requestHasStaticPart(left, scope, resolution)) ||
      (rightString === null && requestHasStaticPart(right, scope, resolution))
    );
  }

  if (node.type === "ConditionalExpression") {
    const truthiness = staticTruthiness(node.test, scope, resolution);
    return truthiness === null
      ? requestHasStaticPart(node.consequent, scope, resolution) ||
          requestHasStaticPart(node.alternate, scope, resolution)
      : requestHasStaticPart(truthiness ? node.consequent : node.alternate, scope, resolution);
  }
  if (node.type === "LogicalExpression") {
    const truthiness = staticTruthiness(node.left, scope, resolution);
    if (node.operator === "&&" && truthiness !== null) {
      return requestHasStaticPart(truthiness ? node.right : node.left, scope, resolution);
    }
    if (node.operator === "||" && truthiness !== null) {
      return requestHasStaticPart(truthiness ? node.left : node.right, scope, resolution);
    }
    if (node.operator === "??") {
      const nullishness = staticNullishness(node.left, scope, resolution);
      if (nullishness !== null) {
        return requestHasStaticPart(nullishness ? node.right : node.left, scope, resolution);
      }
    }
    return (
      requestHasStaticPart(node.left, scope, resolution) ||
      requestHasStaticPart(node.right, scope, resolution)
    );
  }
  if (node.type === "SequenceExpression") {
    const expressions = node.expressions;
    if (expressions.length === 0) return false;
    return (
      expressions
        .slice(0, -1)
        .every((expression) => !expressionMayHaveSideEffects(expression, scope)) &&
      requestHasStaticPart(expressions.at(-1), scope, resolution)
    );
  }

  return false;
}

function expressionMayHaveSideEffects(
  value: ESTree.Node | null | undefined,
  scope: Scope,
): boolean {
  const node = unwrapExpression(value);
  if (!node) return false;
  if (
    node.type === "Literal" ||
    node.type === "Identifier" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  ) {
    return false;
  }
  if (node.type === "TemplateLiteral") {
    return node.expressions.some((expression) => expressionMayHaveSideEffects(expression, scope));
  }
  if (node.type === "UnaryExpression") {
    return node.operator === "delete" || expressionMayHaveSideEffects(node.argument, scope);
  }
  if (node.type === "AwaitExpression") {
    return expressionMayHaveSideEffects(node.argument, scope);
  }
  if (node.type === "BinaryExpression" || node.type === "LogicalExpression") {
    return (
      expressionMayHaveSideEffects(node.left, scope) ||
      expressionMayHaveSideEffects(node.right, scope)
    );
  }
  if (node.type === "ConditionalExpression") {
    return (
      expressionMayHaveSideEffects(node.test, scope) ||
      expressionMayHaveSideEffects(node.consequent, scope) ||
      expressionMayHaveSideEffects(node.alternate, scope)
    );
  }
  if (node.type === "SequenceExpression") {
    return node.expressions.some((expression) => expressionMayHaveSideEffects(expression, scope));
  }
  if (node.type === "ArrayExpression") {
    return node.elements.some(
      (element) =>
        element?.type === "SpreadElement" || expressionMayHaveSideEffects(element, scope),
    );
  }
  if (node.type === "ObjectExpression") {
    return node.properties.some((property) => {
      if (property.type === "SpreadElement") {
        return expressionMayHaveSideEffects(property.argument, scope);
      }
      if (property.type !== "Property" || property.kind !== "init" || property.method === true) {
        return true;
      }
      return (
        expressionMayHaveSideEffects(property.computed ? property.key : null, scope) ||
        expressionMayHaveSideEffects(property.value, scope)
      );
    });
  }
  if (node.type === "MemberExpression") {
    return (
      expressionMayHaveSideEffects(node.object, scope) ||
      expressionMayHaveSideEffects(node.computed ? node.property : null, scope)
    );
  }
  if (node.type === "TaggedTemplateExpression") {
    if (isUnboundStringRawTag(node.tag, scope)) {
      return node.quasi.expressions.some((expression) =>
        expressionMayHaveSideEffects(expression, scope),
      );
    }
    return true;
  }
  if (node.type === "MetaProperty") return false;
  return true;
}

function collectConstantBinding(
  declaration: ESTree.VariableDeclaration,
  declarator: ESTree.VariableDeclarator,
  scope: Scope,
): void {
  const identifier = declarator.id;
  const initializer = declarator.init;
  if (declaration.kind === "const" && identifier?.type === "Identifier" && initializer) {
    scope.constants.set(identifier.name, { initializer, scope });
  }
}

function collectDirectBindings(node: ESTree.Node, scope: Scope): void {
  collectDirectScopeBindings(node, scope, (declaration, declarator) =>
    collectConstantBinding(declaration, declarator, scope),
  );

  if (node.type === "SwitchStatement") {
    collectSwitchScopeBindings(node, scope, (declaration, declarator) =>
      collectConstantBinding(declaration, declarator, scope),
    );
  }
}

function dynamicRequireReplacement(): string {
  return `(() => { const error = new Error(${JSON.stringify(DYNAMIC_REQUEST_ERROR)}); error.code = "MODULE_NOT_FOUND"; throw error; })()`;
}

function dynamicImportReplacement(): string {
  return `Promise.resolve().then(() => { const error = new Error(${JSON.stringify(DYNAMIC_REQUEST_ERROR)}); error.code = "MODULE_NOT_FOUND"; throw error; })`;
}

function matchesAt(pattern: RegExp, code: string, index: number): boolean {
  pattern.lastIndex = index;
  return pattern.test(code);
}

// `require` followed by `)` can still be a callee when wrapped in parentheses
// or a TypeScript `<T>` assertion: `(require)(x)`, `(/* c */ require)(x)`.
function mayBeWrappedCallee(code: string, start: number): boolean {
  let index = start - 1;
  while (index >= 0 && WHITESPACE_CHAR.test(code[index])) {
    // A preceding line comment can end in any character.
    if (LINE_TERMINATOR.test(code[index])) return true;
    index--;
  }
  return index < 0 || code[index] === "(" || code[index] === ">" || code[index] === "/";
}

/**
 * Cheap, conservative check run before parsing: whether any `require` or
 * `import` occurrence could be a request this transform rewrites. Occurrences
 * that are part of a longer identifier, member properties, static imports,
 * non-callee positions (`typeof require`, `require,`), and calls with a
 * single-line string literal argument other than "/" are left unchanged, so a
 * module containing only those is skipped. Anything else, including escaped
 * identifiers, falls through to the AST pass.
 */
function mayContainVeryDynamicRequest(code: string): boolean {
  REQUIRE_OR_IMPORT_OCCURRENCE.lastIndex = 0;
  for (let match; (match = REQUIRE_OR_IMPORT_OCCURRENCE.exec(code));) {
    const text = match[0];
    const start = match.index;
    const end = start + text.length;
    if (text.includes("\\")) return true;
    if (text !== "require" && text !== "import") continue;
    if (IDENTIFIER_CHAR.test(code[start - 1] ?? "") || IDENTIFIER_CHAR.test(code[end] ?? "")) {
      continue;
    }
    if (code[start - 1] === "." && code[start - 2] !== ".") continue;
    if (text === "import") {
      if (
        matchesAt(POSSIBLE_IMPORT_EXPRESSION_FOLLOWER, code, end) &&
        !matchesAt(UNCHANGED_IMPORT_CALL, code, end)
      ) {
        return true;
      }
    } else if (matchesAt(POSSIBLE_REQUIRE_CALLEE_FOLLOWER, code, end)) {
      if (!matchesAt(UNCHANGED_REQUIRE_CALL, code, end)) return true;
    } else if (matchesAt(CLOSING_PAREN_FOLLOWER, code, end) && mayBeWrappedCallee(code, start)) {
      return true;
    }
  }
  return false;
}

/**
 * Pre-parse gate for `transformVeryDynamicRequests`: `false` means the
 * transform returns `null` without parsing. The plugin runs it on the main
 * thread before the transform may be offloaded to a worker.
 */
function mayTransformVeryDynamicRequests(code: string): boolean {
  // `require` stays a broad substring check (it also covers aliasing and
  // comment-separated `require/* … */(`), but the `import` side is narrowed to
  // dynamic-call syntax via the shared `mayContainDynamicImport`: bare `import`
  // (static ESM) otherwise matched ~every module, so this plugin parsed the
  // whole graph. See DYNAMIC_IMPORT_PRESCAN for the rationale.
  if (!REQUIRE_PRESCAN.test(code) && !mayContainDynamicImport(code)) return false;
  // Most modules that pass that gate only contain `require("literal")`,
  // `__require`, or static imports, which this transform never changes.
  return mayContainVeryDynamicRequest(code);
}

// Exported for the transform-offload worker registry and tests.
export function transformVeryDynamicRequests(code: string, id: string) {
  if (!mayTransformVeryDynamicRequests(code)) return null;

  const lang = scriptParserLanguage(id) ?? "js";
  let ast: ESTree.Program;
  try {
    ast = parseProgram(code, { lang });
  } catch {
    return null;
  }

  const output = new MagicString(code);
  let changed = false;
  const root = ast;
  const rootScope: Scope = { parent: null, bindings: new Set(), constants: new Map() };
  collectDirectBindings(root, rootScope);
  collectVarScopeBindings(root, rootScope);

  function visit(node: ESTree.Node, parentScope: Scope): void {
    let scope = parentScope;
    if (isFunctionNode(node)) {
      const parameterScope: Scope = {
        parent: parentScope,
        bindings: new Set(),
        constants: new Map(),
      };
      collectBindingNames(node.id, parameterScope.bindings);
      for (const parameter of node.params) collectBindingNames(parameter, parameterScope.bindings);

      for (const parameter of node.params) visit(parameter, parameterScope);

      const body = node.body;
      if (body) {
        const bodyScope: Scope = {
          parent: parameterScope,
          bindings: new Set(),
          constants: new Map(),
        };
        collectDirectBindings(body, bodyScope);
        collectVarScopeBindings(body, bodyScope);
        if (body.type === "BlockStatement") {
          for (const statement of body.body) visit(statement, bodyScope);
        } else {
          visit(body, bodyScope);
        }
      }
      return;
    } else if (node.type === "SwitchStatement") {
      visit(node.discriminant, parentScope);
      const switchScope: Scope = {
        parent: parentScope,
        bindings: new Set(),
        constants: new Map(),
      };
      collectDirectBindings(node, switchScope);
      for (const switchCase of node.cases) visit(switchCase, switchScope);
      return;
    } else if (
      node.type === "BlockStatement" ||
      node.type === "StaticBlock" ||
      node.type === "TSModuleBlock"
    ) {
      scope = { parent: parentScope, bindings: new Set(), constants: new Map() };
      collectDirectBindings(node, scope);
      if (node.type === "StaticBlock" || node.type === "TSModuleBlock") {
        collectVarScopeBindings(node, scope);
      }
    } else if (node.type === "CatchClause") {
      scope = { parent: parentScope, bindings: new Set(), constants: new Map() };
      collectBindingNames(node.param, scope.bindings);
    } else if (
      node.type === "ForStatement" ||
      node.type === "ForInStatement" ||
      node.type === "ForOfStatement"
    ) {
      scope = { parent: parentScope, bindings: new Set(), constants: new Map() };
      collectLoopScopeBindings(node, scope, (declaration, declarator) =>
        collectConstantBinding(declaration, declarator, scope),
      );
    } else if (node.type === "ClassExpression" && node.id) {
      scope = { parent: parentScope, bindings: new Set(), constants: new Map() };
      collectBindingNames(node.id, scope.bindings);
    }

    if (node.type === "CallExpression") {
      const callee = unwrapExpression(node.callee);
      const argumentsList = node.arguments;
      const argument = argumentsList[0];
      if (
        isIdentifierNamed(callee, "require") &&
        !hasAstBinding(scope, "require") &&
        argumentsList.length === 1 &&
        argument &&
        argument.type !== "SpreadElement" &&
        !hasDynamicRequestIgnoreDirective(code, node, argument)
      ) {
        const resolvedRequest = stringFromCharCodeValue(argument, scope);
        if (resolvedRequest !== null && resolvedRequest.replaceAll("\\", "/") !== "/") {
          output.overwrite(argument.start, argument.end, JSON.stringify(resolvedRequest));
          changed = true;
          return;
        }
        if (!requestHasStaticPart(argument, scope)) {
          output.overwrite(node.start, node.end, dynamicRequireReplacement());
          changed = true;
          return;
        }
      }
    }

    if (
      node.type === "ImportExpression" &&
      !hasDynamicRequestIgnoreDirective(code, node, node.source) &&
      !requestHasStaticPart(node.source, scope)
    ) {
      output.overwrite(node.start, node.end, dynamicImportReplacement());
      changed = true;
      return;
    }

    forEachAstChild(node, (child) => visit(child, scope));
  }

  for (const statement of root.body) visit(statement, rootScope);

  if (!changed) return null;
  return magicStringTransformResult(output, { hires: "boundary", source: id });
}

export function createIgnoreDynamicRequestsPlugin(
  getTranspiledPackages: () => readonly string[] = () => [],
): Plugin {
  const cached = createTransformCache<undefined, PureTransformOutput>();

  return {
    name: "vinext:ignore-dynamic-requests",
    enforce: "pre",
    transform: {
      filter: {
        id: {
          include: SCRIPT_MODULE_ID_RE,
        },
        code: DYNAMIC_REQUEST_PRESCAN,
      },
      handler(code, id) {
        const cleanId = stripViteModuleQuery(id);
        if (scriptParserLanguage(cleanId) === null) return null;
        if (
          !shouldTransformVeryDynamicRequests(
            this.environment as EnvironmentLike,
            cleanId,
            getTranspiledPackages(),
          )
        ) {
          return null;
        }
        const absoluteId = path.resolve(cleanId);
        if (
          absoluteId === VINEXT_SOURCE_ROOT ||
          absoluteId.startsWith(`${VINEXT_SOURCE_ROOT}/`) ||
          PLUGIN_RSC_PATH.test(absoluteId)
        ) {
          return null;
        }
        // Gate on the main thread so only modules that will be parsed can be
        // sent to a worker.
        if (!mayTransformVeryDynamicRequests(code)) return null;
        const environment = this.environment;
        return mapMaybePromise(
          cached(id, code, undefined, () =>
            runPureTransform("ignore-dynamic-requests", transformVeryDynamicRequests, [code, id], {
              sourcemap: !buildDiscardsSourcemap(environment),
            }),
          ),
          (result) => omitUnusedBuildSourcemap(environment, result),
        );
      },
    },
  };
}

function shouldTransformVeryDynamicRequests(
  environment: EnvironmentLike,
  id: string,
  transpiledPackages: readonly string[],
): boolean {
  if (environment.config.consumer === "server") return true;
  return isForeignNodeModule(id, transpiledPackages);
}

export const _mayContainVeryDynamicRequest = mayContainVeryDynamicRequest;
