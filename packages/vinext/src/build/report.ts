/**
 * Build report — prints a Next.js-style route table after `vite build`.
 *
 * Classifies every discovered route as one of these types, printed with
 * Next.js's symbols (packages/next/src/build/utils.ts getTreeViewSymbol and
 * printTreeView's legend in 16.4.6):
 *   static   ○ (Static), or ● (SSG) when the prerender generated its paths
 *   isr      ○ / ● like static, with its revalidate interval
 *   ppr      ◐ (Partial Prerender): a Cache Components shell that postponed
 *   ssr      ƒ (Dynamic)
 *   api      ƒ (Dynamic): an API route or Route Handler
 *   unknown  ? (Unknown): vinext's own, with no explicit config and no
 *            prerender evidence; likely dynamic but not confirmed
 *
 * Classification uses AST-based static source analysis (no module execution).
 * Runtime/prerender results are still treated as stronger evidence where
 * available; AST analysis only reads top-level static exports.
 *
 * Limitation: without running the build, only direct request API usage in a
 * route's own page or layout modules is visible (see
 * `detectRequestTimeApiUsage`); calls made deeper in the module graph are not.
 * Routes with no explicit `export const dynamic` / `export const revalidate`
 * and no such usage are classified as "unknown" rather than "static" to avoid
 * false confidence. A static route the prerender generated paths for prints
 * as ● (SSG) with a preview of those paths, as in Next.js.
 */

import fs from "node:fs";
import { toSlash } from "pathslash";
import { parseSync } from "vite";
import type { ESTree } from "vite";
import type { Route } from "../routing/pages-router.js";
import type { AppRoute } from "../routing/app-router.js";
import { patternToNextFormat } from "../routing/route-validation.js";
import { findDir } from "../utils/project.js";
import type { PrerenderResult } from "./prerender.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export type RouteType = "static" | "isr" | "ppr" | "ssr" | "unknown" | "api";

export type RouteRow = {
  pattern: string;
  type: RouteType;
  /** Only set for `isr` routes. */
  revalidate?: number;
  /**
   * True when the route was classified as `static` by speculative prerender
   * (i.e. was `unknown` from static analysis but rendered successfully).
   * Used by `formatBuildReport` to add a note in the legend.
   */
  prerendered?: boolean;
  /**
   * Concrete paths the prerender generated for a dynamic route, in render
   * order (`/blog/a`, `/blog/b` for `/blog/:slug`). The formatter lists them
   * under the route, as Next.js's build output does.
   */
  prerenderedPaths?: string[];
};

type AppRouteRenderEntry = Pick<AppRoute, "pagePath" | "routePath" | "parallelSlots">;
type ArrowFunctionExpression = ESTree.ArrowFunctionExpression;
type BindingPattern = ESTree.BindingPattern;
type BlockStatement = ESTree.BlockStatement;
type Expression = ESTree.Expression;
type FunctionBody = ESTree.FunctionBody;
type FunctionLike = ESTree.Function | ArrowFunctionExpression;
type ModuleExportName = ESTree.ModuleExportName;
type ObjectExpression = ESTree.ObjectExpression;
type Program = ESTree.Program;
type PropertyKey = ESTree.PropertyKey;
type Statement = ESTree.Statement;
type VariableDeclarator = ESTree.VariableDeclarator;

type StaticMiddlewareMatcherObject = {
  source: string;
  locale?: false;
  has?: Array<Record<string, string>>;
  missing?: Array<Record<string, string>>;
};

export type StaticMiddlewareMatcher = string | Array<string | StaticMiddlewareMatcherObject>;

const UNSUPPORTED_STATIC_VALUE = Symbol("unsupported static value");

export function getAppRouteRenderEntryPath(route: AppRouteRenderEntry): string | null {
  if (route.pagePath) return route.pagePath;
  if (route.routePath) return null;

  for (const slot of route.parallelSlots) {
    if (slot.pagePath) return slot.pagePath;
  }

  for (const slot of route.parallelSlots) {
    if (slot.defaultPath) return slot.defaultPath;
  }

  return null;
}

// ─── Static export analysis ──────────────────────────────────────────────────

type StaticNumberValue = number | false;

function parseRouteModuleWithLang(code: string, lang: "ts" | "tsx"): Program | null {
  try {
    const result = parseSync(`vinext-route.${lang}`, code, {
      astType: "ts",
      lang,
      sourceType: "module",
    });

    return result.errors.some((error) => error.severity === "Error") ? null : result.program;
  } catch {
    return null;
  }
}

function parseRouteModule(code: string): Program | null {
  return parseRouteModuleWithLang(code, "tsx") ?? parseRouteModuleWithLang(code, "ts");
}

function moduleExportNameValue(name: ModuleExportName): string | null {
  if (name.type === "Identifier") return name.name;
  if (name.type === "Literal" && typeof name.value === "string") return name.value;
  return null;
}

function bindingName(pattern: BindingPattern): string | null {
  return pattern.type === "Identifier" ? pattern.name : null;
}

function declarationHasBindingName(declaration: Statement | null, name: string): boolean {
  if (declaration === null) return false;

  if (declaration.type === "FunctionDeclaration") {
    return declaration.id?.name === name;
  }

  if (declaration.type !== "VariableDeclaration") return false;

  return declaration.declarations.some((declaration) => bindingName(declaration.id) === name);
}

/**
 * Returns true if the source code contains an export declaration with the given name.
 * For re-export specifiers, this intentionally follows Next.js' static analyzer
 * and checks the local/original binding name.
 * Handles all three common export forms:
 *   export function foo() {}
 *   export const foo = ...
 *   export { foo }
 */
export function hasNamedExport(code: string, name: string): boolean {
  const program = parseRouteModule(code);
  if (!program) return false;
  return hasNamedExportInProgram(program, name);
}

/** Returns true when Next.js' analyzer recognizes the requested export name. */
export function hasExportedName(code: string, name: string): boolean {
  const program = parseRouteModule(code);
  if (!program) return false;

  for (const node of program.body) {
    if (node.type !== "ExportNamedDeclaration") continue;
    if (node.exportKind === "type") continue;
    if (declarationHasBindingName(node.declaration, name)) return true;
    for (const specifier of node.specifiers) {
      if (specifier.exportKind === "type") continue;
      if (moduleExportNameValue(specifier.local) === name) return true;
    }
  }
  return false;
}

/**
 * Whether the module's runtime value exports include the given name. Type-only
 * exports and re-export aliases under another name don't count.
 */
export function hasRuntimeExportedName(code: string, name: string): boolean {
  const program = parseRouteModule(code);
  return program !== null && hasRuntimeExportedNameInProgram(program, name);
}

function hasNamedExportInProgram(program: Program, name: string): boolean {
  for (const node of program.body) {
    if (node.type !== "ExportNamedDeclaration") continue;

    if (declarationHasBindingName(node.declaration, name)) return true;

    for (const specifier of node.specifiers) {
      if (moduleExportNameValue(specifier.local) === name) {
        return true;
      }
    }
  }
  return false;
}

function hasRuntimeExportedNameInProgram(program: Program, name: string): boolean {
  for (const node of program.body) {
    if (node.type !== "ExportNamedDeclaration" || node.exportKind === "type") continue;
    if (declarationHasBindingName(node.declaration, name)) return true;

    for (const specifier of node.specifiers) {
      if (specifier.exportKind === "type") continue;
      if (moduleExportNameValue(specifier.exported ?? specifier.local) === name) return true;
    }
  }
  return false;
}

function hasRuntimeExportAllInProgram(program: Program): boolean {
  return program.body.some(
    (node) => node.type === "ExportAllDeclaration" && node.exportKind !== "type",
  );
}

function unwrapStaticExpression(expression: Expression): Expression {
  let current = expression;
  while (
    current.type === "ParenthesizedExpression" ||
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSTypeAssertion" ||
    current.type === "TSNonNullExpression"
  ) {
    current = current.expression;
  }
  return current;
}

function findExportedConstInitializer(code: string, name: string): Expression | null {
  const program = parseRouteModule(code);
  if (!program) return null;
  return findExportedConstInitializerInProgram(program, name);
}

function findExportedConstInitializerInProgram(program: Program, name: string): Expression | null {
  for (const node of program.body) {
    if (node.type !== "ExportNamedDeclaration") continue;
    const declaration = node.declaration;
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue;

    for (const declarator of declaration.declarations) {
      if (bindingName(declarator.id) === name) {
        return declarator.init;
      }
    }
  }

  return null;
}

/**
 * Reads a segment's `export const unstable_instant` config: "runtime" when it
 * sets `prefetch: "runtime"`, "static" for any other object, and null when the
 * segment sets none.
 */
export function extractInstantPrefetchConfig(code: string): "runtime" | "static" | null {
  const initializer = findExportedConstInitializer(code, "unstable_instant");
  if (initializer === null) return null;
  const config = unwrapStaticExpression(initializer);
  if (config.type !== "ObjectExpression") return null;
  const prefetch = objectPropertyValue(config, "prefetch");
  return prefetch !== null && extractStringFromConstInitializer(prefetch) === "runtime"
    ? "runtime"
    : "static";
}

/**
 * Whether a segment opts into Partial Prefetching with
 * `export const prefetch = "partial"`, or Next.js's earlier
 * `export const unstable_prefetch = "partial"`.
 */
export function hasPartialPrefetchingConfig(code: string): boolean {
  return (
    extractExportConstString(code, "prefetch") === "partial" ||
    extractExportConstString(code, "unstable_prefetch") === "partial"
  );
}

/**
 * Which of `names` a segment module exports at runtime, the string value of
 * each one exported as a string literal, and whether the module is a
 * `"use client"` module, from one parse. Null when the source doesn't parse.
 */
export function readSegmentConfigExports(
  code: string,
  names: readonly string[],
): {
  exportedNames: string[];
  stringValues: ReadonlyMap<string, string>;
  isClientModule: boolean;
} | null {
  const program = parseRouteModule(code);
  if (program === null) return null;
  const exportedNames = names.filter((name) => hasRuntimeExportedNameInProgram(program, name));
  const stringValues = new Map<string, string>();
  for (const name of exportedNames) {
    const value = extractExportConstStringFromProgram(program, name);
    if (value !== null) stringValues.set(name, value);
  }
  let isClientModule = false;
  for (const node of program.body) {
    if (node.type !== "ExpressionStatement" || typeof node.directive !== "string") break;
    if (node.directive === "use client") isClientModule = true;
  }
  return { exportedNames, stringValues, isClientModule };
}

/**
 * Extracts the string value of `export const <name> = "value"`.
 * Handles TypeScript annotations/assertions and no-substitution template literals.
 * Returns null if the export is absent or not a string literal.
 */
export function extractExportConstString(code: string, name: string): string | null {
  const initializer = findExportedConstInitializer(code, name);
  return extractStringFromConstInitializer(initializer);
}

function extractExportConstStringFromProgram(program: Program, name: string): string | null {
  return extractStringFromConstInitializer(findExportedConstInitializerInProgram(program, name));
}

function extractStringFromConstInitializer(initializer: Expression | null): string | null {
  if (initializer === null) return null;

  const expression = unwrapStaticExpression(initializer);
  if (expression.type === "Literal" && typeof expression.value === "string") {
    return expression.value;
  }

  if (expression.type === "TemplateLiteral" && expression.expressions.length === 0) {
    return expression.quasis[0]?.value.cooked ?? expression.quasis[0]?.value.raw ?? null;
  }

  return null;
}

export function extractMiddlewareMatcherConfig(
  filePath: string,
): StaticMiddlewareMatcher | undefined {
  const value = extractMiddlewareMatcherConfigValue(filePath);
  return isStaticMiddlewareMatcher(value) ? value : undefined;
}

/**
 * Extract the statically analyzable `config.matcher` value without first
 * narrowing it to vinext's runtime matcher type. Build validation needs the
 * raw value so malformed matcher objects are rejected instead of disappearing
 * as though no matcher had been configured.
 */
export function extractMiddlewareMatcherConfigValue(filePath: string): unknown {
  let code: string;
  try {
    code = fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }

  const initializer = findExportedConstInitializer(code, "config");
  if (!initializer) return undefined;
  const config = unwrapStaticExpression(initializer);
  if (config.type !== "ObjectExpression") return undefined;

  const matcherExpression = objectPropertyValue(config, "matcher");
  if (!matcherExpression) return undefined;

  const value = extractStaticJsonValue(matcherExpression);
  return value === UNSUPPORTED_STATIC_VALUE ? undefined : value;
}

function objectPropertyValue(object: ObjectExpression, key: string): Expression | null {
  for (const property of object.properties) {
    if (property.type !== "Property" || property.computed) continue;
    if (propertyKeyName(property.key) !== key) continue;
    return property.value;
  }
  return null;
}

function propertyKeyName(key: PropertyKey): string | null {
  if (key.type === "Identifier") return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return null;
}

function extractStaticJsonValue(expression: Expression): unknown {
  const value = unwrapStaticExpression(expression);

  if (value.type === "Literal") {
    if (
      typeof value.value === "string" ||
      typeof value.value === "number" ||
      typeof value.value === "boolean" ||
      value.value === null
    ) {
      return value.value;
    }
    return UNSUPPORTED_STATIC_VALUE;
  }

  if (value.type === "TemplateLiteral" && value.expressions.length === 0) {
    return value.quasis[0]?.value.cooked ?? value.quasis[0]?.value.raw ?? "";
  }

  if (value.type === "ArrayExpression") {
    const items: unknown[] = [];
    for (const element of value.elements) {
      if (!element || element.type === "SpreadElement") return UNSUPPORTED_STATIC_VALUE;
      const item = extractStaticJsonValue(element);
      if (item === UNSUPPORTED_STATIC_VALUE) return UNSUPPORTED_STATIC_VALUE;
      items.push(item);
    }
    return items;
  }

  if (value.type === "ObjectExpression") {
    const object: Record<string, unknown> = {};
    for (const property of value.properties) {
      if (property.type !== "Property" || property.computed) return UNSUPPORTED_STATIC_VALUE;
      const key = propertyKeyName(property.key);
      if (!key) return UNSUPPORTED_STATIC_VALUE;
      const propertyValue = extractStaticJsonValue(property.value);
      if (propertyValue === UNSUPPORTED_STATIC_VALUE) return UNSUPPORTED_STATIC_VALUE;
      object[key] = propertyValue;
    }
    return object;
  }

  return UNSUPPORTED_STATIC_VALUE;
}

function isStaticMiddlewareMatcher(value: unknown): value is StaticMiddlewareMatcher {
  if (typeof value === "string") return true;
  if (!Array.isArray(value)) return false;
  return value.every((item) => typeof item === "string" || isStaticMiddlewareMatcherObject(item));
}

function isStaticMiddlewareMatcherObject(value: unknown): value is StaticMiddlewareMatcherObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.source !== "string") return false;
  if (record.locale !== undefined && record.locale !== false) return false;
  return isStaticMatcherConditions(record.has) && isStaticMatcherConditions(record.missing);
}

function isStaticMatcherConditions(value: unknown): value is Array<Record<string, string>> {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  return value.every((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    return Object.values(item).every((entry) => typeof entry === "string");
  });
}

/**
 * Extracts the value of `export const <name> = true` or `= false`.
 * Handles TypeScript annotations/assertions.
 * Returns null if the export is absent or not a boolean literal.
 */
export function extractExportConstBoolean(code: string, name: string): boolean | null {
  const initializer = findExportedConstInitializer(code, name);
  if (initializer === null) return null;
  const expression = unwrapStaticExpression(initializer);
  return expression.type === "Literal" && typeof expression.value === "boolean"
    ? expression.value
    : null;
}

/**
 * Extracts the numeric value of `export const <name> = <number|false>`.
 * Supports integers, decimals, negative values, `Infinity`, and `false`.
 * `false` is returned as `Infinity` because `export const revalidate = false`
 * means "cache indefinitely" in Next.js segment config.
 * Handles TypeScript annotations/assertions and JavaScript numeric separators.
 * Returns null if the export is absent or not a number/`false`.
 */
export function extractExportConstNumber(code: string, name: string): number | null {
  const initializer = findExportedConstInitializer(code, name);
  return extractNumberFromConstInitializer(initializer);
}

function extractExportConstNumberFromProgram(program: Program, name: string): number | null {
  return extractNumberFromConstInitializer(findExportedConstInitializerInProgram(program, name));
}

function extractNumberFromConstInitializer(initializer: Expression | null): number | null {
  if (initializer === null) return null;

  const value = extractStaticNumberValue(initializer);
  if (value === null) return null;
  return value === false ? Infinity : value;
}

/**
 * Extracts the `revalidate` value from inside a `getStaticProps` return object.
 * Looks for:  revalidate: <number>  or  revalidate: false  or  revalidate: Infinity
 *
 * Returns:
 *   number   — a positive revalidation interval (enables ISR)
 *   0        — treat as SSR (revalidate every request)
 *   false    — fully static (no revalidation)
 *   Infinity — fully static (treated same as false by Next.js)
 *   null     — no `revalidate` key found (fully static)
 */
export function extractGetStaticPropsRevalidate(code: string): number | false | null {
  const program = parseRouteModule(code);
  if (!program) return extractWrappedGetStaticPropsRevalidate(code);
  return extractGetStaticPropsRevalidateFromProgram(program, code);
}

function extractGetStaticPropsRevalidateFromProgram(
  program: Program,
  fallbackCode: string,
): number | false | null {
  const getStaticProps = findExportedGetStaticProps(program);
  if (getStaticProps === "external") return null;
  if (getStaticProps === null) return extractWrappedGetStaticPropsRevalidate(fallbackCode);

  return extractFunctionRevalidate(getStaticProps);
}

function extractStaticNumberValue(expression: Expression): StaticNumberValue | null {
  const unwrapped = unwrapStaticExpression(expression);

  if (unwrapped.type === "Literal") {
    if (typeof unwrapped.value === "number") return unwrapped.value;
    if (unwrapped.value === false) return false;
    return null;
  }

  if (unwrapped.type === "Identifier" && unwrapped.name === "Infinity") {
    return Infinity;
  }

  if (unwrapped.type === "UnaryExpression") {
    const argument = extractStaticNumberValue(unwrapped.argument);
    if (typeof argument !== "number") return null;
    if (unwrapped.operator === "-") return -argument;
    if (unwrapped.operator === "+") return argument;
    return null;
  }

  return null;
}

function findExportedGetStaticProps(program: Program): FunctionLike | "external" | null {
  let hasLocalGetStaticPropsExport = false;

  for (const node of program.body) {
    if (node.type !== "ExportNamedDeclaration") continue;

    const declaration = node.declaration;
    if (declaration?.type === "FunctionDeclaration" && declaration.id?.name === "getStaticProps") {
      return declaration;
    }

    if (declaration?.type === "VariableDeclaration") {
      const direct = findFunctionLikeVariable(declaration.declarations, "getStaticProps");
      if (direct) return direct;
    }

    for (const specifier of node.specifiers) {
      const localName = moduleExportNameValue(specifier.local);
      if (localName !== "getStaticProps") continue;
      if (node.source !== null) return "external";
      hasLocalGetStaticPropsExport = true;
    }
  }

  if (!hasLocalGetStaticPropsExport) return null;

  for (const node of program.body) {
    if (node.type === "FunctionDeclaration" && node.id?.name === "getStaticProps") {
      return node;
    }

    if (node.type === "VariableDeclaration") {
      const local = findFunctionLikeVariable(node.declarations, "getStaticProps");
      if (local) return local;
    }
  }

  return null;
}

function findFunctionLikeVariable(
  declarations: readonly VariableDeclarator[],
  name: string,
): FunctionLike | null {
  for (const declaration of declarations) {
    if (bindingName(declaration.id) !== name || declaration.init === null) continue;
    const initializer = unwrapStaticExpression(declaration.init);
    if (
      initializer.type === "FunctionExpression" ||
      initializer.type === "ArrowFunctionExpression"
    ) {
      return initializer;
    }
  }

  return null;
}

function extractWrappedGetStaticPropsRevalidate(code: string): number | false | null {
  // Exported helpers are also used by tests with bare `return { ... }` fragments,
  // which are not valid module source until wrapped in a synthetic function.
  const program = parseRouteModule(`function __vinextGetStaticProps() {\n${code}\n}`);
  if (!program) return null;

  for (const node of program.body) {
    if (node.type === "FunctionDeclaration" && node.id?.name === "__vinextGetStaticProps") {
      return extractFunctionRevalidate(node);
    }
  }

  return null;
}

function extractFunctionRevalidate(fn: FunctionLike): number | false | null {
  if (fn.type === "ArrowFunctionExpression" && fn.body.type !== "BlockStatement") {
    const expression = unwrapStaticExpression(fn.body);
    return expression.type === "ObjectExpression" ? extractObjectRevalidate(expression) : null;
  }

  if (!fn.body || fn.body.type !== "BlockStatement") return null;
  return extractBlockRevalidate(fn.body);
}

function extractBlockRevalidate(block: BlockStatement | FunctionBody): number | false | null {
  for (const statement of block.body) {
    const result = extractStatementRevalidate(statement);
    if (result !== null) return result;
  }

  return null;
}

function extractStatementRevalidate(statement: Statement): number | false | null {
  if (statement.type === "ReturnStatement") {
    if (!statement.argument) return null;
    const argument = unwrapStaticExpression(statement.argument);
    return argument.type === "ObjectExpression" ? extractObjectRevalidate(argument) : null;
  }

  if (statement.type === "BlockStatement") {
    return extractBlockRevalidate(statement);
  }

  if (statement.type === "IfStatement") {
    return (
      extractStatementRevalidate(statement.consequent) ??
      (statement.alternate ? extractStatementRevalidate(statement.alternate) : null)
    );
  }

  if (
    statement.type === "ForStatement" ||
    statement.type === "ForInStatement" ||
    statement.type === "ForOfStatement" ||
    statement.type === "WhileStatement" ||
    statement.type === "DoWhileStatement" ||
    statement.type === "WithStatement" ||
    statement.type === "LabeledStatement"
  ) {
    return extractStatementRevalidate(statement.body);
  }

  if (statement.type === "SwitchStatement") {
    for (const switchCase of statement.cases) {
      for (const consequent of switchCase.consequent) {
        const result = extractStatementRevalidate(consequent);
        if (result !== null) return result;
      }
    }
    return null;
  }

  if (statement.type === "TryStatement") {
    return (
      extractBlockRevalidate(statement.block) ??
      (statement.handler ? extractBlockRevalidate(statement.handler.body) : null) ??
      (statement.finalizer ? extractBlockRevalidate(statement.finalizer) : null)
    );
  }

  return null;
}

function extractObjectRevalidate(object: ObjectExpression): number | false | null {
  for (const property of object.properties) {
    if (
      property.type !== "Property" ||
      property.computed ||
      propertyName(property.key) !== "revalidate"
    ) {
      continue;
    }

    return extractStaticNumberValue(property.value);
  }

  return null;
}

function propertyName(key: PropertyKey): string | null {
  if (key.type === "Identifier") return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return null;
}

// ─── Route classification ─────────────────────────────────────────────────────

/**
 * Classifies a Pages Router page file by reading its source and examining
 * which data-fetching exports it contains.
 *
 * API routes (files under pages/api/) are always `api`.
 */
export function classifyPagesRoute(filePath: string): {
  hasStaticProps?: boolean;
  hasServerSideProps?: boolean;
  type: RouteType;
  revalidate?: number;
} {
  // API routes are identified by their path
  const normalized = toSlash(filePath);
  if (normalized.includes("/pages/api/")) {
    return { type: "api" };
  }

  let code: string;
  try {
    code = fs.readFileSync(filePath, "utf8");
  } catch {
    return { type: "unknown" };
  }

  const program = parseRouteModule(code);

  if (program && hasNamedExportInProgram(program, "getServerSideProps")) {
    return { hasServerSideProps: true, type: "ssr" };
  }

  if (program && hasNamedExportInProgram(program, "getStaticProps")) {
    const revalidate = extractGetStaticPropsRevalidateFromProgram(program, code);

    if (revalidate === null || revalidate === false || revalidate === Infinity) {
      return { hasStaticProps: true, type: "static" };
    }
    if (revalidate === 0) {
      return { type: "ssr" };
    }
    // Positive number → ISR
    return { hasStaticProps: true, type: "isr", revalidate };
  }

  return { type: "static" };
}

/**
 * Classifies an App Router route.
 *
 * @param pagePath   Absolute path to the page.tsx (null for API-only routes)
 * @param routePath  Absolute path to the route.ts handler (null for page routes)
 * @param isDynamic  Whether the URL pattern contains dynamic segments
 */
export function classifyAppRoute(
  pagePath: string | null,
  routePath: string | null,
  isDynamic: boolean,
): { type: RouteType; revalidate?: number } {
  // Route handlers with no page component → API
  if (routePath !== null && pagePath === null) {
    return { type: "api" };
  }

  const filePath = pagePath ?? routePath;
  if (!filePath) return { type: "unknown" };

  let code: string;
  try {
    code = fs.readFileSync(filePath, "utf8");
  } catch {
    return { type: "unknown" };
  }

  const program = parseRouteModule(code);

  // Check `export const dynamic`
  const dynamicValue = program ? extractExportConstStringFromProgram(program, "dynamic") : null;
  if (dynamicValue === "force-dynamic") {
    return { type: "ssr" };
  }
  if (dynamicValue === "force-static" || dynamicValue === "error") {
    // "error" enforces static rendering — it throws if dynamic APIs are used,
    // so the page is statically rendered (same as force-static for classification).
    return { type: "static" };
  }

  // Check `export const revalidate`
  const revalidateValue = program
    ? extractExportConstNumberFromProgram(program, "revalidate")
    : null;
  if (revalidateValue !== null) {
    if (revalidateValue === Infinity) return { type: "static" };
    if (revalidateValue === 0) return { type: "ssr" };
    if (revalidateValue > 0) return { type: "isr", revalidate: revalidateValue };
  }

  // Fall back to isDynamic flag (dynamic URL segments without explicit config)
  if (isDynamic) return { type: "ssr" };

  // No explicit config and no dynamic URL segments — we can't confirm static
  // without running the build (dynamic API calls like headers() are invisible
  // to static analysis). Report as unknown rather than falsely claiming static.
  return { type: "unknown" };
}

/**
 * Request-time APIs whose call during a prerender makes Next.js render the
 * route on demand instead: `cookies()`, `headers()` and `draftMode()` from
 * next/headers, `connection()` from next/server, `unstable_noStore()` from
 * next/cache.
 */
const REQUEST_TIME_API_IMPORTS = new Map<string, readonly string[]>([
  ["next/headers", ["cookies", "headers", "draftMode"]],
  ["next/server", ["connection"]],
  ["next/cache", ["unstable_noStore"]],
]);

/**
 * Whether a page or layout module visibly reads request-time data: it imports
 * one of the request-time APIs above, or its default export destructures
 * `searchParams` from its props.
 *
 * This is a report-only hint for routes the prerender pipeline didn't render.
 * It is deliberately kept out of `classifyAppRoute`, whose `ssr` result makes
 * the prerender skip a route: under Cache Components a page that reads
 * cookies inside a Suspense boundary still prerenders a static shell, so an
 * import alone must not stop the prerender from trying.
 */
export function detectRequestTimeApiUsage(filePath: string): boolean {
  let code: string;
  try {
    code = fs.readFileSync(filePath, "utf8");
  } catch {
    return false;
  }
  const program = parseRouteModule(code);
  if (!program) return false;
  return importsRequestTimeApi(program) || defaultExportReadsSearchParams(program);
}

function importsRequestTimeApi(program: Program): boolean {
  for (const node of program.body) {
    if (node.type !== "ImportDeclaration" || node.importKind === "type") continue;
    const names = REQUEST_TIME_API_IMPORTS.get(node.source.value);
    if (!names) continue;
    for (const specifier of node.specifiers) {
      if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") continue;
      const imported = moduleExportNameValue(specifier.imported);
      if (imported !== null && names.includes(imported)) return true;
    }
  }
  return false;
}

function findDefaultExportFunction(program: Program): FunctionLike | null {
  let localName: string | null = null;
  for (const node of program.body) {
    if (node.type === "ExportDefaultDeclaration") {
      const declaration = node.declaration;
      if (
        declaration.type === "FunctionDeclaration" ||
        declaration.type === "FunctionExpression" ||
        declaration.type === "ArrowFunctionExpression"
      ) {
        return declaration;
      }
      if (declaration.type === "Identifier") localName = declaration.name;
      break;
    }
    if (node.type === "ExportNamedDeclaration" && node.source === null) {
      for (const specifier of node.specifiers) {
        if (moduleExportNameValue(specifier.exported) === "default") {
          localName = moduleExportNameValue(specifier.local);
        }
      }
    }
  }
  if (localName === null) return null;

  for (const node of program.body) {
    const declaration =
      node.type === "ExportNamedDeclaration" && node.declaration ? node.declaration : node;
    if (declaration.type === "FunctionDeclaration" && declaration.id?.name === localName) {
      return declaration;
    }
    if (declaration.type === "VariableDeclaration") {
      const local = findFunctionLikeVariable(declaration.declarations, localName);
      if (local) return local;
    }
  }
  return null;
}

function defaultExportReadsSearchParams(program: Program): boolean {
  const component = findDefaultExportFunction(program);
  let props = component?.params[0];
  if (props?.type === "AssignmentPattern") props = props.left;
  if (props?.type !== "ObjectPattern") return false;
  return props.properties.some(
    (property) => property.type === "Property" && propertyName(property.key) === "searchParams",
  );
}

/**
 * Return whether a Route Handler has a GET contract that Next.js considers
 * eligible for static generation. This intentionally examines only the route
 * module's direct segment config; request-time dynamic usage is decided by the
 * staged Worker probe after the module has executed to completion.
 *
 * Ported from Next.js:
 * packages/next/src/server/route-modules/app-route/helpers/is-static-gen-enabled.ts
 */
export function classifyAppRouteHandler(filePath: string): {
  hasGet: boolean;
  staticGenerationEnabled: boolean;
} {
  let code: string;
  try {
    code = fs.readFileSync(filePath, "utf8");
  } catch {
    return { hasGet: false, staticGenerationEnabled: false };
  }

  const program = parseRouteModule(code);
  if (!program) return { hasGet: false, staticGenerationEnabled: false };

  const dynamicValue = extractExportConstStringFromProgram(program, "dynamic");
  const revalidateValue = extractExportConstNumberFromProgram(program, "revalidate");
  const hasGet = hasRuntimeExportedNameInProgram(program, "GET");
  const hasNonStaticMethod = ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"].some((method) =>
    hasRuntimeExportedNameInProgram(program, method),
  );
  // A value-bearing export star can contribute any HTTP method. Resolving it
  // would require walking and parsing the module graph, so fail closed instead
  // of incorrectly warming a module that may export a non-static method.
  const hasUnknownRuntimeExports = hasRuntimeExportAllInProgram(program);
  return {
    hasGet,
    staticGenerationEnabled:
      !hasNonStaticMethod &&
      !hasUnknownRuntimeExports &&
      (dynamicValue === "force-static" ||
        dynamicValue === "error" ||
        revalidateValue === Infinity ||
        (revalidateValue !== null && revalidateValue > 0) ||
        hasRuntimeExportedNameInProgram(program, "generateStaticParams")),
  };
}

// ─── Row building ─────────────────────────────────────────────────────────────

/**
 * Builds a sorted list of RouteRow objects from the discovered routes.
 * Routes are sorted alphabetically by path, matching filesystem order.
 *
 * When `prerenderResult` is provided, routes that were classified as `unknown`
 * by static analysis but were successfully rendered speculatively are upgraded
 * to `static` (confirmed by execution). The `prerendered` flag is set on those
 * rows so the formatter can add a legend note. A dynamic route the prerender
 * generated paths for carries them in `prerenderedPaths`, and a dynamic route
 * whose only `ssr` evidence was its dynamic URL is `static` once it has them.
 *
 * An App Router route that stays `unknown` (no prerender evidence) is reported
 * `ssr` when its page or one of its layouts visibly reads request-time data
 * (see `detectRequestTimeApiUsage`).
 */
export function buildReportRows(options: {
  pageRoutes?: Route[];
  apiRoutes?: Route[];
  appRoutes?: AppRoute[];
  prerenderResult?: PrerenderResult;
}): RouteRow[] {
  const rows: RouteRow[] = [];

  // Build a set of routes that were confirmed rendered by speculative prerender,
  // and the concrete paths generated for each dynamic route, per router.
  const renderedRoutes = new Set<string>();
  const generatedPaths = new Map<string, string[]>();
  // App routes whose Cache Components prerender stored a shell that postponed:
  // a fallback shell, or a static path's own partial shell. Next.js prints
  // these ◐ (Partial Prerender): with PPR, a route that postponed is partial,
  // and a dynamic route that didn't is ƒ (build/utils.ts getTreeViewSymbol).
  // A fallback shell always postpones, since its params are left to the
  // request.
  const partialRoutes = new Set<string>();
  if (options.prerenderResult) {
    for (const r of options.prerenderResult.routes) {
      if (r.status === "skipped" && r.postponedShell) partialRoutes.add(r.route);
      if (r.status === "rendered" && r.router === "app" && r.fallback) {
        partialRoutes.add(r.route);
      }
      if (r.status !== "rendered") continue;
      renderedRoutes.add(r.route);
      // A fallback shell isn't a generated path, and the not-found render
      // of a Pages route has no page to list.
      if (r.path === undefined || r.path === r.route || r.fallback || r.notFound) continue;
      const key = `${r.router}\0${r.route}`;
      const paths = generatedPaths.get(key);
      if (paths) {
        if (!paths.includes(r.path)) paths.push(r.path);
      } else {
        generatedPaths.set(key, [r.path]);
      }
    }
  }

  for (const route of options.pageRoutes ?? []) {
    const { type, revalidate } = classifyPagesRoute(route.filePath);
    const prerenderedPaths = generatedPaths.get(`pages\0${route.pattern}`);
    rows.push({
      pattern: route.pattern,
      type,
      revalidate,
      ...(prerenderedPaths ? { prerenderedPaths } : {}),
    });
  }

  for (const route of options.apiRoutes ?? []) {
    rows.push({ pattern: route.pattern, type: "api" });
  }

  for (const route of options.appRoutes ?? []) {
    const renderEntryPath = getAppRouteRenderEntryPath(route);
    const { type, revalidate } = classifyAppRoute(
      renderEntryPath,
      route.routePath,
      route.isDynamic,
    );
    const prerenderedPaths = generatedPaths.get(`app\0${route.pattern}`);
    if (partialRoutes.has(route.pattern)) {
      rows.push({
        pattern: route.pattern,
        type: "ppr",
        ...(prerenderedPaths ? { prerenderedPaths } : {}),
      });
    } else if (prerenderedPaths) {
      // `ssr` here can only come from the dynamic URL: explicit force-dynamic
      // or revalidate = 0 never reaches the prerender's rendered list.
      rows.push({
        pattern: route.pattern,
        type: type === "isr" ? "isr" : "static",
        revalidate,
        prerenderedPaths,
      });
    } else if (type === "unknown" && renderedRoutes.has(route.pattern)) {
      // Speculative prerender confirmed this route is static.
      rows.push({ pattern: route.pattern, type: "static", prerendered: true });
    } else if (
      type === "unknown" &&
      [...route.layouts, renderEntryPath].some(
        (filePath) => filePath !== null && detectRequestTimeApiUsage(filePath),
      )
    ) {
      rows.push({ pattern: route.pattern, type: "ssr" });
    } else {
      rows.push({ pattern: route.pattern, type, revalidate });
    }
  }

  // Sort purely by path — mirrors filesystem order, matching Next.js output style
  rows.sort((a, b) => a.pattern.localeCompare(b.pattern));

  return rows;
}

// ─── Formatting ───────────────────────────────────────────────────────────────

// Next.js's tree-view symbols (packages/next/src/build/utils.ts
// getTreeViewSymbol in 16.4.6): ○ static, ● SSG, ◐ partial prerender and ƒ
// for everything rendered on demand, API routes and Route Handlers included.
// ISR is ○ or ● there too; its interval is a column, here a suffix. `?` is
// vinext's own, for a route neither its config nor a prerender classified.
type ReportSymbol = "○" | "●" | "◐" | "ƒ" | "?";

/** Next.js previews 3 generated paths (4 when there are exactly 4). */
function previewPrerenderedPaths(paths: readonly string[]): string[] {
  const preview = paths.length === 4 ? 4 : Math.min(paths.length, 3);
  const shown = paths.slice(0, preview);
  if (paths.length > preview) shown.push(`[+${paths.length - preview} more paths]`);
  return shown;
}

function rowSymbol(row: RouteRow): ReportSymbol {
  switch (row.type) {
    case "ppr":
      return "◐";
    case "static":
    case "isr":
      // A route with generated paths is Next.js's ● (SSG) row.
      return row.prerenderedPaths?.length ? "●" : "○";
    case "ssr":
    case "api":
      return "ƒ";
    case "unknown":
      return "?";
  }
}

/**
 * The legend rows for the symbols in use, in Next.js's order and words
 * (packages/next/src/build/utils.ts printTreeView in 16.4.6), then vinext's
 * `?`. Like Next.js's `text-table`, each column but the last is padded to its
 * widest cell and columns are joined by two spaces.
 */
function formatLegend(usedSymbols: ReadonlySet<ReportSymbol>, routerLabel: string): string[] {
  const staticFunctionInfo = routerLabel === "pages" ? "getStaticProps" : "generateStaticParams";
  const entries: [ReportSymbol, string, string][] = [
    ["○", "(Static)", "prerendered as static content"],
    ["●", "(SSG)", `prerendered as static HTML (uses ${staticFunctionInfo})`],
    ["◐", "(Partial Prerender)", "prerendered as static HTML with dynamic server-streamed content"],
    ["ƒ", "(Dynamic)", "server-rendered on demand"],
    ["?", "(Unknown)", "not classified without a prerender, see below"],
  ];
  const rows = entries.filter(([symbol]) => usedSymbols.has(symbol));
  const labelWidth = Math.max(0, ...rows.map(([, label]) => label.length));
  return rows.map(
    ([symbol, label, description]) => `  ${symbol}  ${label.padEnd(labelWidth)}  ${description}`,
  );
}

/**
 * Formats a list of RouteRows into a Next.js-style build report string.
 * Routes print in Next.js's bracket form (`/blog/[slug]`).
 *
 * Example output:
 *   Route (pages)
 *   ┌ ○ /
 *   ├ ƒ /api/posts
 *   ├ ● /blog/[slug]
 *   │ ├ /blog/a
 *   │ ├ /blog/b
 *   │ └ [+3 more paths]
 *   ├ ○ /news  (60s)
 *   └ ƒ /dashboard
 *
 *   ○  (Static)   prerendered as static content
 *   ●  (SSG)      prerendered as static HTML (uses getStaticProps)
 *   ƒ  (Dynamic)  server-rendered on demand
 *
 * The generated-path preview mirrors Next.js's printTreeView
 * (packages/next/src/build/utils.ts).
 */
export function formatBuildReport(rows: RouteRow[], routerLabel = "app"): string {
  if (rows.length === 0) return "";

  const lines: string[] = [];
  lines.push(`  Route (${routerLabel})`);

  const displayPatterns = rows.map((row) => patternToNextFormat(row.pattern));
  // Determine padding width from the longest route
  const maxPatternLen = Math.max(...displayPatterns.map((pattern) => pattern.length));
  const usedSymbols = new Set<ReportSymbol>();

  rows.forEach((row, i) => {
    const isLast = i === rows.length - 1;
    const corner = rows.length === 1 ? "─" : i === 0 ? "┌" : isLast ? "└" : "├";
    const symbol = rowSymbol(row);
    usedSymbols.add(symbol);
    const pattern = displayPatterns[i];
    const suffix =
      row.type === "isr" && row.revalidate !== undefined ? `  (${row.revalidate}s)` : "";
    const padding = suffix ? " ".repeat(maxPatternLen - pattern.length) : "";
    lines.push(`  ${corner} ${symbol} ${pattern}${padding}${suffix}`);

    if (row.prerenderedPaths?.length) {
      const continuation = isLast ? " " : "│";
      const preview = previewPrerenderedPaths(row.prerenderedPaths);
      preview.forEach((generatedPath, index) => {
        const inner = index === preview.length - 1 ? "└" : "├";
        lines.push(`  ${continuation} ${inner} ${generatedPath}`);
      });
    }
  });

  lines.push("");
  lines.push(...formatLegend(usedSymbols, routerLabel));

  // Explanatory note — only shown when unknown routes are present
  if (rows.some((r) => r.type === "unknown")) {
    lines.push("");
    lines.push("  ? Some routes could not be classified. Without a prerender, vinext reads each");
    lines.push(
      "    route's source: it sees segment config and direct request API imports (cookies(),",
    );
    lines.push("    headers(), connection(), searchParams), not calls deeper in the module graph.");
    lines.push("    Automatic classification will be improved in a future release.");
  }

  // Speculative-render note — shown when any routes were confirmed static by prerender
  const hasPrerendered = rows.some((r) => r.prerendered);
  if (hasPrerendered) {
    lines.push("");
    lines.push(
      "  ○ Routes marked static were confirmed by speculative prerender (attempted render",
    );
    lines.push("    succeeded without dynamic API usage).");
  }

  return lines.join("\n");
}

// ─── Main entry point ─────────────────────────────────────────────────────────

/**
 * Scans the project at `root`, classifies all routes, and prints the
 * Next.js-style build report to stdout.
 */
export async function printBuildReport(options: {
  root: string;
  pageExtensions: string[];
  prerenderResult?: PrerenderResult;
}): Promise<void> {
  const { root } = options;

  const appDir = findDir(root, "app", "src/app");
  const pagesDir = findDir(root, "pages", "src/pages");

  if (!appDir && !pagesDir) return;

  if (appDir) {
    // Dynamic import to avoid loading routing code unless needed
    const { appRouter } = await import("../routing/app-router.js");
    const routes = await appRouter(appDir, options.pageExtensions);
    const rows = buildReportRows({ appRoutes: routes, prerenderResult: options.prerenderResult });
    if (rows.length > 0) {
      console.log("\n" + formatBuildReport(rows, "app"));
    }
  }

  if (pagesDir) {
    const { pagesRouter, apiRouter } = await import("../routing/pages-router.js");
    const [pageRoutes, apiRoutes] = await Promise.all([
      pagesRouter(pagesDir, options.pageExtensions),
      apiRouter(pagesDir, options.pageExtensions),
    ]);
    const rows = buildReportRows({
      pageRoutes,
      apiRoutes,
      prerenderResult: options.prerenderResult,
    });
    if (rows.length > 0) {
      console.log("\n" + formatBuildReport(rows, "pages"));
    }
  }
}
