import path from "pathslash";
import { parseSync, type ESTree } from "vite";
import MagicString from "magic-string";
import {
  booleanLiteralValue,
  collectBindingNames,
  DYNAMIC_IMPORT_PRESCAN,
  forEachAstChild,
  isIdentifierNamed,
  stringLiteralValue,
  unwrapExpression,
} from "./ast-utils.js";
import {
  collectDirectScopeBindings,
  collectLoopScopeBindings,
  collectSwitchScopeBindings,
  collectVarScopeBindings,
  createAstScope,
  hasAstBinding,
  isFunctionNode,
  type AstScope,
} from "./ast-scope.js";
import { magicStringTransformResult } from "./transform-result.js";
import { stripViteModuleQuery } from "../utils/path.js";

type WindowType = "object" | "undefined";

const sourceEscapePattern = /\\(?:\r\n|[\n\r\u2028\u2029]|[^\n\r\u2028\u2029])/;
const identifierEscapePattern = /\\(?:u(?:[\da-fA-F]{4}|\{[\da-fA-F]+\})|x[\da-fA-F]{2})/;

// Match the local member syntax instead of bridging arbitrary source between
// `process` and `browser`. The latter restarts at every token and is quadratic.
// A comment after `process` or member punctuation is enough to admit the file;
// the scope-aware AST pass below remains the precise gate.
export const consumerEnvironmentConditionFilter = new RegExp(
  String.raw`\btypeof\s+window\b|${identifierEscapePattern.source}|\bprocess\b[\s)]*(?:(?:\?\.|\.)\s*(?:browser\b|\/[/*])|(?:\?\.\s*)?\[[\s(]*(?:["']browser["']|["'][^"'\\\n\r]*\\|\/[/*])|\/[/*])`,
);

// An import-scan build reduces every module to its import specifiers, and
// static import declarations cannot sit inside a foldable branch. Folding can
// therefore only change the scanned graph by pruning a dynamic `import()`, a
// phase import (`import.source()` / `import.defer()`), or an `import.meta`
// expression such as `import.meta.glob(...)`. Only those follow `import.`, so
// the dot alone admits them, including when a comment precedes the property.
const SCANNED_IMPORT_FOLD_PRESCAN = new RegExp(
  String.raw`${DYNAMIC_IMPORT_PRESCAN.source}|\bimport\s*\.`,
);
// `import.meta.url` and `import.meta.env` reads never name another module.
const NON_IMPORTING_IMPORT_META_RE = /\s*\.\s*(?:url|env)\b/y;

export type ConsumerEnvironmentReplacements = {
  typeofWindow?: WindowType;
  processBrowser?: boolean;
  /**
   * Compile-time `process.env.NEXT_RUNTIME` value (`""` for client bundles,
   * `"nodejs"` for server bundles). Folding its comparisons before
   * vite-plugin-commonjs hoists `require()` calls keeps requires in dead
   * runtime branches out of the module graph, as webpack's DefinePlugin does.
   */
  nextRuntime?: string;
  /**
   * Compile-time `import.meta.env` values by key, as Vite inlines them for the
   * environment. Turbopack folds the same keys during graph analysis, so a
   * `require()` under `if (!import.meta.env.SSR)` is never resolved on the
   * server. Keys left out are not folded.
   */
  importMetaEnv?: Readonly<Record<string, string | boolean>>;
  /**
   * `importMetaEnv` keys folded only when read as `import.meta.env.KEY` or
   * `import.meta.env?.KEY`, not as `import.meta.env["KEY"]`.
   */
  importMetaEnvPropertyOnly?: ReadonlySet<string>;
  pruneUnreachableImports?: boolean;
  /**
   * Like `pruneUnreachableImports`, but only in `if` and ternary tests, where
   * just the truthiness is observed: `x && <false>` is falsy and `x || <true>`
   * truthy whichever side the environment value is on, as in Turbopack's
   * analyzer. `x` is kept for its side effects.
   */
  pruneUnreachableTests?: boolean;
  /**
   * Return null without walking the AST when folding cannot change the module's
   * scanned imports. Only valid for import-scan builds.
   */
  onlyIfScannedImportsChange?: boolean;
};

type EnvironmentLike = {
  config: {
    consumer: "client" | "server";
  };
};

type ImportMetaEnvEnvironment = {
  config: {
    consumer: "client" | "server";
    env: Record<string, unknown>;
    define?: Record<string, unknown>;
    isBundled?: boolean;
  };
};

/** Matches source that may read `import.meta.env` or `import.meta?.env`. */
export const IMPORT_META_ENV_RE = /\bimport\s*\.\s*meta\s*(?:\?\s*)?\.\s*env\b/;

// The keys Turbopack's analyzer folds (turbopack-ecmascript
// analyzer/well_known/mod.rs, `WellKnownObjectKind::ImportMetaEnv`). Other
// keys stay unfolded: Vite also exposes `VITE_*` and user env keys there.
const FOLDED_IMPORT_META_ENV_KEYS = ["DEV", "PROD", "MODE", "BASE_URL", "SSR"] as const;

/**
 * The `import.meta.env` values Vite inlines for `environment`: `DEV`, `PROD`,
 * `MODE` and `BASE_URL` from the resolved `env`, and `SSR` from the consumer.
 * They follow Vite's define plugin (`plugins/define.ts`) and, in unbundled
 * environments, the `import.meta.env` object `vite:import-analysis` injects:
 *
 * - A key the user's `define` overrides is left out.
 * - A user-defined `SSR` is still the consumer's value as
 *   `import.meta.env.SSR`, which the define plugin sets after the user's
 *   defines, except on an unbundled client, which the define plugin skips.
 *   `import.meta.env["SSR"]` reads the env object, where the user's value wins,
 *   so a user-defined `SSR` is only folded in its property forms.
 * - In an unbundled environment, a user define of the whole `import.meta.env`
 *   object replaces every read, so nothing is folded. Bundled builds overwrite
 *   that define with their own object. A define of `import.meta` itself turns
 *   the fold off everywhere.
 */
export function getImportMetaEnvReplacement(
  environment: ImportMetaEnvEnvironment,
): Pick<ConsumerEnvironmentReplacements, "importMetaEnv" | "importMetaEnvPropertyOnly"> {
  const { consumer, env, define = {}, isBundled = false } = environment.config;
  // A define of `import.meta` itself can replace every read too.
  if (Object.hasOwn(define, "import.meta")) return {};
  if (!isBundled && Object.hasOwn(define, "import.meta.env")) return {};
  const values: Record<string, string | boolean> = {};
  for (const key of FOLDED_IMPORT_META_ENV_KEYS) {
    if (key === "SSR") continue;
    const value = env[key];
    if (typeof value !== "string" && typeof value !== "boolean") continue;
    if (Object.hasOwn(define, `import.meta.env.${key}`)) continue;
    values[key] = value;
  }
  if (!Object.hasOwn(define, "import.meta.env.SSR")) {
    values.SSR = consumer === "server";
    return { importMetaEnv: values };
  }
  if (!isBundled && consumer === "client") return { importMetaEnv: values };
  values.SSR = consumer === "server";
  return { importMetaEnv: values, importMetaEnvPropertyOnly: new Set(["SSR"]) };
}

function createChildScope(node: ESTree.Node, parent: AstScope): AstScope | null {
  if (
    node.type !== "Program" &&
    node.type !== "BlockStatement" &&
    node.type !== "StaticBlock" &&
    node.type !== "TSModuleBlock" &&
    node.type !== "CatchClause" &&
    node.type !== "ForStatement" &&
    node.type !== "ForInStatement" &&
    node.type !== "ForOfStatement" &&
    node.type !== "ClassDeclaration" &&
    node.type !== "ClassExpression"
  ) {
    return null;
  }

  const scope = createAstScope(parent);
  if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
    collectBindingNames(node.id, scope.bindings);
  } else if (node.type === "CatchClause") {
    collectBindingNames(node.param, scope.bindings);
  }
  collectDirectScopeBindings(node, scope);
  if (node.type === "StaticBlock" || node.type === "TSModuleBlock") {
    collectVarScopeBindings(node, scope);
  }
  if (
    node.type === "ForStatement" ||
    node.type === "ForInStatement" ||
    node.type === "ForOfStatement"
  ) {
    collectLoopScopeBindings(node, scope);
  }
  return scope;
}

export function getTypeofWindowReplacement(environment: EnvironmentLike): WindowType {
  return environment.config.consumer === "client" ? "object" : "undefined";
}

function evaluateTypeofWindowComparison(
  node: ESTree.Node,
  replacement: WindowType,
  scope: AstScope,
): boolean | null {
  if (node.type !== "BinaryExpression") return null;
  if (!["==", "===", "!=", "!=="].includes(String(node.operator))) return null;

  const { left, right } = node;
  const leftIsTypeofWindow =
    left?.type === "UnaryExpression" &&
    left.operator === "typeof" &&
    isIdentifierNamed(left.argument, "window") &&
    !hasAstBinding(scope, "window");
  const rightIsTypeofWindow =
    right?.type === "UnaryExpression" &&
    right.operator === "typeof" &&
    isIdentifierNamed(right.argument, "window") &&
    !hasAstBinding(scope, "window");

  const comparedValue = leftIsTypeofWindow
    ? stringLiteralValue(right)
    : rightIsTypeofWindow
      ? stringLiteralValue(left)
      : null;
  if (comparedValue === null) return null;

  const equal = replacement === comparedValue;
  return node.operator === "==" || node.operator === "===" ? equal : !equal;
}

function isProcessBrowserMember(node: ESTree.Node, scope: AstScope): boolean {
  const candidate = node.type === "ChainExpression" ? node.expression : node;
  if (candidate.type !== "MemberExpression") {
    return false;
  }
  return (
    isIdentifierNamed(candidate.object, "process") &&
    (candidate.computed
      ? stringLiteralValue(candidate.property) === "browser"
      : isIdentifierNamed(candidate.property, "browser")) &&
    !hasAstBinding(scope, "process")
  );
}

function evaluateProcessBrowserCondition(
  node: ESTree.Node,
  replacement: boolean,
  scope: AstScope,
): boolean | null {
  if (isProcessBrowserMember(node, scope)) return replacement;
  if (node.type === "UnaryExpression" && node.operator === "!") {
    const value = evaluateProcessBrowserCondition(node.argument, replacement, scope);
    return value === null ? null : !value;
  }
  if (node.type !== "BinaryExpression") return null;
  if (!["==", "===", "!=", "!=="].includes(String(node.operator))) return null;

  const leftIsProcessBrowser = isProcessBrowserMember(node.left, scope);
  const rightIsProcessBrowser = isProcessBrowserMember(node.right, scope);
  const comparedValue = leftIsProcessBrowser
    ? booleanLiteralValue(node.right)
    : rightIsProcessBrowser
      ? booleanLiteralValue(node.left)
      : null;
  if (comparedValue === null) return null;

  const equal = replacement === comparedValue;
  return node.operator === "==" || node.operator === "===" ? equal : !equal;
}

function isNextRuntimeMember(node: ESTree.Node, scope: AstScope): boolean {
  const candidate = node.type === "ChainExpression" ? node.expression : node;
  if (candidate.type !== "MemberExpression") return false;
  const env =
    candidate.object.type === "ChainExpression" ? candidate.object.expression : candidate.object;
  if (env.type !== "MemberExpression") return false;
  return (
    (candidate.computed
      ? stringLiteralValue(candidate.property) === "NEXT_RUNTIME"
      : isIdentifierNamed(candidate.property, "NEXT_RUNTIME")) &&
    (env.computed
      ? stringLiteralValue(env.property) === "env"
      : isIdentifierNamed(env.property, "env")) &&
    isIdentifierNamed(env.object, "process") &&
    !hasAstBinding(scope, "process")
  );
}

function evaluateNextRuntimeComparison(
  node: ESTree.Node,
  replacement: string,
  scope: AstScope,
  isTest: boolean,
): boolean | null {
  // A bare read is truthy unless the inlined value is "" (the client). Only
  // a test observes just its truthiness; elsewhere it yields the string.
  if (isNextRuntimeMember(node, scope)) return isTest ? replacement !== "" : null;
  if (node.type === "UnaryExpression" && node.operator === "!") {
    const value = evaluateNextRuntimeComparison(node.argument, replacement, scope, true);
    return value === null ? null : !value;
  }
  if (node.type !== "BinaryExpression") return null;
  if (!["==", "===", "!=", "!=="].includes(String(node.operator))) return null;

  const comparedValue = isNextRuntimeMember(node.left, scope)
    ? stringLiteralValue(node.right)
    : isNextRuntimeMember(node.right, scope)
      ? stringLiteralValue(node.left)
      : null;
  if (comparedValue === null) return null;

  const equal = replacement === comparedValue;
  return node.operator === "==" || node.operator === "===" ? equal : !equal;
}

/**
 * `importMetaEnvPropertyOnly` keys, with the module source to check their
 * spelling against.
 */
type PropertyOnlyKeys = { keys: ReadonlySet<string>; source: string };

/**
 * The key of an `import.meta.env.KEY` or `import.meta.env["KEY"]` read, or
 * null. A key in `propertyOnly` is only matched when spelled directly
 * (`import.meta.env.KEY`, with optional `?.`), the spellings Vite's define
 * plugin matches textually before it replaces them.
 */
function importMetaEnvKey(node: ESTree.Node, propertyOnly?: PropertyOnlyKeys): string | null {
  const candidate = node.type === "ChainExpression" ? node.expression : node;
  if (candidate.type !== "MemberExpression") return null;
  const env =
    candidate.object.type === "ChainExpression" ? candidate.object.expression : candidate.object;
  if (env.type !== "MemberExpression" || env.computed || !isIdentifierNamed(env.property, "env")) {
    return null;
  }
  const meta = env.object;
  if (
    meta.type !== "MetaProperty" ||
    !isIdentifierNamed(meta.meta, "import") ||
    !isIdentifierNamed(meta.property, "meta")
  ) {
    return null;
  }
  if (candidate.computed) {
    const key = stringLiteralValue(candidate.property);
    return key !== null && propertyOnly?.keys.has(key) ? null : key;
  }
  if (candidate.property.type !== "Identifier") return null;
  const key = candidate.property.name;
  if (!propertyOnly?.keys.has(key)) return key;
  const spelling = propertyOnly.source.slice(candidate.start, candidate.end);
  return DIRECT_IMPORT_META_ENV_READ_RE.exec(spelling)?.[1] === key ? key : null;
}

// Vite's define plugin prefilters modules with each key's dots made optional
// chains (`import\??\.meta\??\.env\??\.KEY`), so only these spellings are
// certain to be replaced.
const DIRECT_IMPORT_META_ENV_READ_RE = /^import\??\.meta\??\.env\??\.([A-Za-z_$][\w$]*)$/;

function evaluateImportMetaEnvCondition(
  node: ESTree.Node,
  replacement: Readonly<Record<string, string | boolean>>,
  propertyOnly: PropertyOnlyKeys | undefined,
  isTest: boolean,
): boolean | null {
  const key = importMetaEnvKey(node, propertyOnly);
  if (key !== null) {
    if (!Object.hasOwn(replacement, key)) return null;
    const value = replacement[key];
    // A boolean read is its own value. A string read is only folded where
    // just its truthiness is observed.
    if (typeof value === "boolean") return value;
    return isTest ? value !== "" : null;
  }
  if (node.type === "UnaryExpression" && node.operator === "!") {
    const value = evaluateImportMetaEnvCondition(node.argument, replacement, propertyOnly, true);
    return value === null ? null : !value;
  }
  if (node.type !== "BinaryExpression") return null;
  if (!["==", "===", "!=", "!=="].includes(String(node.operator))) return null;

  const leftKey = importMetaEnvKey(node.left, propertyOnly);
  const rightKey = leftKey === null ? importMetaEnvKey(node.right, propertyOnly) : null;
  const memberKey = leftKey ?? rightKey;
  if (memberKey === null || !Object.hasOwn(replacement, memberKey)) return null;
  const value = replacement[memberKey];
  const other = leftKey !== null ? node.right : node.left;
  // Only a literal of the value's own type, so loose equality can't coerce.
  const comparedValue =
    typeof value === "boolean" ? booleanLiteralValue(other) : stringLiteralValue(other);
  if (comparedValue === null) return null;

  const equal = value === comparedValue;
  return node.operator === "==" || node.operator === "===" ? equal : !equal;
}

type EvaluatedCondition = {
  value: boolean;
  effects: ESTree.Node[];
  /** Whether an environment condition decided the value, not only literals. */
  environment: boolean;
};

function combineConditions(
  left: EvaluatedCondition,
  right: EvaluatedCondition,
): EvaluatedCondition {
  return {
    value: right.value,
    effects: [...left.effects, ...right.effects],
    environment: left.environment || right.environment,
  };
}

/**
 * Whether `node` evaluates to a reference (a binding or a property), or is an
 * anonymous function, arrow or class that a binding would name, through
 * syntax-only wrappers such as `as` and `!` that type erasure removes.
 */
function isReferenceOrAnonymousDefinition(node: ESTree.Node): boolean {
  const expression = unwrapExpression(node);
  if (!expression) return false;
  if (
    expression.type === "Identifier" ||
    expression.type === "MemberExpression" ||
    expression.type === "ArrowFunctionExpression"
  ) {
    return true;
  }
  return (
    (expression.type === "FunctionExpression" || expression.type === "ClassExpression") &&
    expression.id === null
  );
}

/** The replacements, with the source of the module being folded. */
type EvaluationReplacements = ConsumerEnvironmentReplacements & { source: string };

/**
 * Evaluates `node` when the consumer environment decides it. `isTest` is true
 * where only the result's truthiness is observed (an `if` or ternary test,
 * and the `&&`/`||` operands within one).
 */
function evaluateConsumerCondition(
  node: ESTree.Node,
  replacements: EvaluationReplacements,
  scope: AstScope,
  isTest: boolean,
): EvaluatedCondition | null {
  if (node.type === "LogicalExpression") {
    const pruneUnknownLeft =
      replacements.pruneUnreachableImports || (isTest && replacements.pruneUnreachableTests);
    const left = evaluateConsumerCondition(node.left, replacements, scope, isTest);
    if (node.operator === "&&") {
      if (left?.value === false) return left;
      if (left?.value === true) {
        const right = evaluateConsumerCondition(node.right, replacements, scope, isTest);
        return right ? combineConditions(left, right) : null;
      }
      const right = evaluateConsumerCondition(node.right, replacements, scope, isTest);
      if (
        pruneUnknownLeft &&
        right?.value === false &&
        right.environment &&
        right.effects.length === 0
      ) {
        return { value: false, effects: [node.left], environment: true };
      }
    } else if (node.operator === "||") {
      if (left?.value === true) return left;
      if (left?.value === false) {
        const right = evaluateConsumerCondition(node.right, replacements, scope, isTest);
        return right ? combineConditions(left, right) : null;
      }
      const right = evaluateConsumerCondition(node.right, replacements, scope, isTest);
      if (
        pruneUnknownLeft &&
        right?.value === true &&
        right.environment &&
        right.effects.length === 0
      ) {
        return { value: true, effects: [node.left], environment: true };
      }
    } else if (node.operator === "??" && left !== null && left.effects.length === 0) {
      // A left side that keeps an operand, such as `x && false`, is nullish
      // when `x` is, so `??` may still select its right side.
      return left;
    }
    return null;
  }
  if (node.type === "Literal" && typeof node.value === "boolean") {
    return { value: node.value, effects: [], environment: false };
  }
  if (replacements.typeofWindow !== undefined) {
    const result = evaluateTypeofWindowComparison(node, replacements.typeofWindow, scope);
    if (result !== null) return { value: result, effects: [], environment: true };
  }
  if (replacements.nextRuntime !== undefined) {
    const result = evaluateNextRuntimeComparison(node, replacements.nextRuntime, scope, isTest);
    if (result !== null) return { value: result, effects: [], environment: true };
  }
  if (replacements.importMetaEnv !== undefined) {
    const result = evaluateImportMetaEnvCondition(
      node,
      replacements.importMetaEnv,
      replacements.importMetaEnvPropertyOnly
        ? { keys: replacements.importMetaEnvPropertyOnly, source: replacements.source }
        : undefined,
      isTest,
    );
    if (result !== null) return { value: result, effects: [], environment: true };
  }
  if (replacements.processBrowser === undefined) return null;
  const result = evaluateProcessBrowserCondition(node, replacements.processBrowser, scope);
  return result === null ? null : { value: result, effects: [], environment: true };
}

/** A `var` declaration of the bindings a discarded branch hoists, or "". */
function hoistedVarDeclaration(discarded: ESTree.Node | null | undefined): string {
  if (!discarded) return "";
  const scope = createAstScope(null);
  collectVarScopeBindings(discarded, scope, false);
  return scope.bindings.size === 0 ? "" : `var ${[...scope.bindings].join(", ")}; `;
}

/** Like {@link evaluateConsumerCondition}, but only results the environment decided. */
function evaluateEnvironmentCondition(
  node: ESTree.Node,
  replacements: EvaluationReplacements,
  scope: AstScope,
  isTest: boolean,
): EvaluatedCondition | null {
  const result = evaluateConsumerCondition(node, replacements, scope, isTest);
  return result?.environment ? result : null;
}

/**
 * Cheap pre-parse gate for import-scan builds. Over-inclusive by design; the
 * parser's module record in {@link moduleRecordHasScannedFoldTargets} is exact.
 */
export function mayFoldChangeScannedImports(code: string): boolean {
  return SCANNED_IMPORT_FOLD_PRESCAN.test(code);
}

/**
 * Whether folding may change a scanned import: any dynamic or phase import, or
 * an `import.meta` expression other than a `.url`/`.env` read. Reads the parser's native module record, so no
 * ESTree is materialized.
 */
function moduleRecordHasScannedFoldTargets(
  code: string,
  module: ReturnType<typeof parseSync>["module"],
  lang: "js" | "jsx" | "ts" | "tsx",
): boolean {
  // The module record omits TypeScript `import("x")` types, which the scan's
  // lexer still sees when no earlier plugin stripped them.
  if ((lang === "ts" || lang === "tsx") && DYNAMIC_IMPORT_PRESCAN.test(code)) return true;
  // Any dynamic or phase import counts: besides static specifiers, folding can
  // turn a request such as `import(typeof window)` into a literal.
  if (module.dynamicImports.length > 0) return true;
  for (const importMeta of module.importMetas) {
    NON_IMPORTING_IMPORT_META_RE.lastIndex = importMeta.end;
    if (!NON_IMPORTING_IMPORT_META_RE.test(code)) return true;
  }
  return false;
}

export function replaceTypeofWindow(code: string, replacement: WindowType, id = "file.js") {
  return replaceConsumerEnvironmentConditions(code, { typeofWindow: replacement }, id);
}

export function replaceConsumerEnvironmentConditions(
  code: string,
  replacements: ConsumerEnvironmentReplacements,
  id = "file.js",
) {
  const mayContainTypeofWindow =
    replacements.typeofWindow !== undefined && /typeof\s+window/.test(code);
  const mayContainProcessBrowser =
    replacements.processBrowser !== undefined &&
    ((/\bprocess\b/.test(code) && /\bbrowser\b/.test(code)) || sourceEscapePattern.test(code));
  const mayContainNextRuntime =
    replacements.nextRuntime !== undefined && /\bNEXT_RUNTIME\b/.test(code);
  const mayContainImportMetaEnv =
    replacements.importMetaEnv !== undefined && IMPORT_META_ENV_RE.test(code);
  if (
    !mayContainTypeofWindow &&
    !mayContainProcessBrowser &&
    !mayContainNextRuntime &&
    !mayContainImportMetaEnv
  ) {
    return null;
  }

  const extension = path.extname(stripViteModuleQuery(id));
  let lang: "ts" | "tsx" | "jsx" | "js" =
    extension === ".ts" || extension === ".mts" || extension === ".cts"
      ? "ts"
      : extension === ".tsx"
        ? "tsx"
        : extension === ".jsx"
          ? "jsx"
          : "js";
  let parsed = parseSync(id, code, { lang, preserveParens: false });
  if (parsed.errors.length > 0 && lang === "js") {
    // This runs before `vinext:jsx-in-js`, and `.js` files may contain JSX.
    lang = "jsx";
    parsed = parseSync(id, code, { lang, preserveParens: false });
  }
  if (parsed.errors.length > 0) return null;
  if (
    replacements.onlyIfScannedImportsChange &&
    !moduleRecordHasScannedFoldTargets(code, parsed.module, lang)
  ) {
    return null;
  }
  const ast = parsed.program;
  const evaluation: EvaluationReplacements = { ...replacements, source: code };

  const output = new MagicString(code);
  let changed = false;

  // Folds compose: a node's own edits are made before its parent's, and each
  // fold edits only the gaps around the nodes it keeps. An empty gap's text is
  // attached to the kept node it touches, so a parent's overwrite of its own
  // gap next to that node cannot drop it.
  function overwriteGap(start: number, end: number, content: string): void {
    if (start === end) {
      output.appendLeft(start, content);
    } else {
      output.overwrite(start, end, content);
    }
  }

  /** Like {@link overwriteGap}, for the gap before a kept node starting at `end`. */
  function overwriteOpeningGap(start: number, end: number, content: string): void {
    if (start === end) {
      output.prependRight(end, content);
    } else {
      output.overwrite(start, end, content);
    }
  }

  const rootScope = createAstScope(null);
  collectDirectScopeBindings(ast, rootScope);
  collectVarScopeBindings(ast, rootScope);

  function visit(node: ESTree.Node, parentScope: AstScope): void {
    if (isFunctionNode(node)) {
      const parameterScope = createAstScope(parentScope);
      collectBindingNames(node.id, parameterScope.bindings);
      for (const parameter of node.params) {
        collectBindingNames(parameter, parameterScope.bindings);
        visit(parameter, parameterScope);
      }

      if (!node.body) return;
      if (node.body.type === "BlockStatement") {
        const bodyScope = createAstScope(parameterScope);
        collectDirectScopeBindings(node.body, bodyScope);
        collectVarScopeBindings(node.body, bodyScope);
        visit(node.body, bodyScope);
      } else {
        visit(node.body, parameterScope);
      }
      return;
    }

    if (node.type === "SwitchStatement") {
      visit(node.discriminant, parentScope);
      const switchScope = createAstScope(parentScope);
      collectSwitchScopeBindings(node, switchScope);
      for (const switchCase of node.cases) visit(switchCase, switchScope);
      return;
    }

    const scope = createChildScope(node, parentScope) ?? parentScope;

    if (node.type === "IfStatement") {
      const result = evaluateEnvironmentCondition(node.test, evaluation, scope, true);
      if (result !== null) {
        const selected = result.value ? node.consequent : node.alternate;
        // A discarded branch's `var` bindings are hoisted out of it, so they
        // stay declared.
        const hoisted = hoistedVarDeclaration(result.value ? node.alternate : node.consequent);
        if (result.effects.length > 0) {
          const effects = result.effects;
          for (const effect of effects) visit(effect, scope);
          if (selected) visit(selected, scope);
          overwriteGap(node.start, effects[0].start, `{ ${hoisted}(`);
          for (let index = 1; index < effects.length; index++) {
            overwriteGap(effects[index - 1].end, effects[index].start, "); (");
          }
          const lastEffect = effects.at(-1)!;
          if (selected) {
            overwriteGap(lastEffect.end, selected.start, "); ");
            overwriteGap(selected.end, node.end, " }");
          } else {
            overwriteGap(lastEffect.end, node.end, "); }");
          }
        } else if (selected?.type === "BlockStatement" && hoisted === "") {
          output.remove(node.start, selected.start);
          output.remove(selected.end, node.end);
          visit(selected, scope);
        } else if (selected) {
          // A block keeps a selected statement such as a string expression
          // out of its parent's directive prologue. The selected branch is
          // folded first, so the closing brace outlasts its own edits.
          visit(selected, scope);
          overwriteGap(node.start, selected.start, `{ ${hoisted}`);
          overwriteGap(selected.end, node.end, " }");
        } else {
          output.overwrite(node.start, node.end, hoisted === "" ? ";" : hoisted.trimEnd());
        }
        changed = true;
        return;
      }
    }

    if (node.type === "ConditionalExpression") {
      const result = evaluateEnvironmentCondition(node.test, evaluation, scope, true);
      const selected = result?.value ? node.consequent : node.alternate;
      if (result !== null) {
        if (result.effects.length > 0) {
          const effects = result.effects;
          for (const effect of effects) visit(effect, scope);
          visit(selected, scope);
          overwriteOpeningGap(node.start, effects[0].start, "((");
          for (let index = 1; index < effects.length; index++) {
            overwriteGap(effects[index - 1].end, effects[index].start, "), (");
          }
          overwriteGap(effects.at(-1)!.end, selected.start, "), (");
          overwriteGap(selected.end, node.end, "))");
        } else {
          // Fold the selected arm first: a nested ternary that ends where this
          // one does would otherwise overwrite the `)` appended below.
          visit(selected, scope);
          // A conditional yields the value of its arm, never a reference, so
          // `delete (c ? obj.x : 0)` must not delete and
          // `(c ? obj.method : f)()` must not bind `obj`. Nor is it an
          // anonymous function definition, so `const f = c ? () => {} : 0`
          // leaves `f.name` empty.
          output.overwrite(
            node.start,
            selected.start,
            isReferenceOrAnonymousDefinition(selected) ? "(0, " : "(",
          );
          if (selected.end < node.end) {
            output.overwrite(selected.end, node.end, ")");
          } else {
            output.appendLeft(selected.end, ")");
          }
        }
        changed = true;
        return;
      }
    }

    if (node.type === "LogicalExpression") {
      const result = evaluateEnvironmentCondition(node, evaluation, scope, false);
      if (result !== null) {
        const effects = result.effects;
        if (effects.length > 0) {
          for (const effect of effects) visit(effect, scope);
          overwriteOpeningGap(node.start, effects[0].start, "((");
          for (let index = 1; index < effects.length; index++) {
            overwriteGap(effects[index - 1].end, effects[index].start, "), (");
          }
          overwriteGap(effects.at(-1)!.end, node.end, `), ${String(result.value)})`);
        } else {
          output.overwrite(node.start, node.end, String(result.value));
        }
        changed = true;
        return;
      }
    }

    if (
      node.type === "UnaryExpression" &&
      node.operator === "typeof" &&
      isIdentifierNamed(node.argument, "window") &&
      replacements.typeofWindow !== undefined &&
      !hasAstBinding(scope, "window")
    ) {
      output.overwrite(node.start, node.end, JSON.stringify(replacements.typeofWindow));
      changed = true;
      return;
    }

    if (replacements.processBrowser !== undefined && isProcessBrowserMember(node, scope)) {
      output.overwrite(node.start, node.end, String(replacements.processBrowser));
      changed = true;
      return;
    }

    forEachAstChild(node, (child) => visit(child, scope));
  }

  for (const node of ast.body) visit(node, rootScope);
  if (!changed) return null;

  return magicStringTransformResult(output);
}
