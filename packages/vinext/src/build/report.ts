/**
 * Build report — prints the route table `next build` prints, as Next.js's
 * `printTreeView` does (packages/next/src/build/utils.ts in 16.4.6): its
 * symbols (○ Static, ● SSG, ◐ Partial Prerender, ƒ Dynamic), its Revalidate
 * and Expire columns, generated paths under their page, prerender times over
 * 300ms, the Proxy (Middleware) row and the legend, in its colors.
 *
 * Each route is classified from the build's prerender results, the data
 * Next.js's build classifies its pages from. A build without a prerender phase
 * has none, so routes are classified from their source then: segment config,
 * generateStaticParams, and request-time API use visible in the page or its
 * layouts (see `classifyAppRouteFromSource`).
 *
 * Pages Router pages are classified from the exports of their built modules
 * (`classifyPagesRouteFromBuild`), as Next.js's `isPageStatic` reads them,
 * with or without a prerender; their source only when no server could load
 * them.
 *
 * The classifiers here (`classifyAppRoute`, `classifyPagesRouteFromBuild`)
 * also decide what the prerender attempts; their `unknown` type is that
 * decision's, never a symbol in the report.
 */

import fs from "node:fs";
import { stripVTControlCharacters } from "node:util";
import path, { toSlash } from "pathslash";
import { parseSync } from "vite";
import type { ESTree } from "vite";
import type { Route } from "../routing/pages-router.js";
import type { AppRoute } from "../routing/app-router.js";
import { patternToNextFormat } from "../routing/route-validation.js";
import { findDir } from "../utils/project.js";
import { bold, cyan, green, red, underline, yellow } from "../utils/picocolors.js";
import type { PrerenderResult, PrerenderRouteResult } from "./prerender.js";
import type { PagesBuildInfo, PagesPageExports } from "../server/pages-build-info.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export type RouteType = "static" | "isr" | "ppr" | "ssr" | "unknown" | "api";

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

// Parsed route modules by source text. One route file is read by several
// helpers in a row (each segment-config export, the runtime export, the
// static-eligibility checks), and each used to parse it again; keyed by the
// text, an edited file parses anew. The programs are only read, never
// mutated, so callers can share one. Bounded so a long dev session over a
// large app doesn't keep every version of every file alive.
const PARSED_ROUTE_MODULE_LIMIT = 512;
const parsedRouteModules = new Map<string, Program | null>();

function parseRouteModule(code: string): Program | null {
  // A stored `null` (unparseable text) reads back as null, not undefined.
  const cached = parsedRouteModules.get(code);
  if (cached !== undefined) {
    // Map iteration order is insertion order: re-inserting keeps the most
    // recently used text last, so eviction drops the least recently used.
    parsedRouteModules.delete(code);
    parsedRouteModules.set(code, cached);
    return cached;
  }
  const program = parseRouteModuleWithLang(code, "tsx") ?? parseRouteModuleWithLang(code, "ts");
  parsedRouteModules.set(code, program);
  if (parsedRouteModules.size > PARSED_ROUTE_MODULE_LIMIT) {
    parsedRouteModules.delete(parsedRouteModules.keys().next().value!);
  }
  return program;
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

export type PagesRouteClassification = ReturnType<typeof classifyPagesRoute>;

/**
 * Classifies a Pages Router page from the exports its built module has, as
 * Next.js's `isPageStatic` reads them off the loaded module (build/utils.ts:
 * 1039-1104), so a page re-exported through a path alias, a package or a
 * wrapper is classified by what it really exports. Without the built module's
 * exports (`built` undefined), the source is read instead.
 *
 * getStaticProps's revalidate is what it returns, which only a render
 * learns; the literal its source shows is the estimate a build without a
 * prerender reports. A page whose getStaticProps returns `revalidate: 0`
 * stays static here and fails its render, as Next.js's build fails it
 * (server/render.tsx:998-1003).
 */
export function classifyPagesRouteFromBuild(
  filePath: string,
  built: PagesPageExports | undefined,
): PagesRouteClassification {
  if (!built || toSlash(filePath).includes("/pages/api/")) return classifyPagesRoute(filePath);
  if (built.getServerSideProps) return { hasServerSideProps: true, type: "ssr" };
  if (built.getStaticProps) {
    const code = readSource(filePath);
    const revalidate = code === null ? null : extractGetStaticPropsRevalidate(code);
    if (typeof revalidate === "number" && revalidate > 0 && revalidate !== Infinity) {
      return { hasStaticProps: true, type: "isr", revalidate };
    }
    return { hasStaticProps: true, type: "static" };
  }
  return { type: "static" };
}

/**
 * Classifies an App Router route.
 *
 * @param pagePath   Absolute path to the page.tsx (null for API-only routes)
 * @param routePath  Absolute path to the route.ts handler (null for page routes)
 * @param isDynamic  Whether the URL pattern contains dynamic segments
 * @param layoutPaths   The page's layouts, root first. Their segment config
 *   applies to the page as its own does.
 * @param parallelPaths The layouts, pages and defaults of the page's parallel
 *   slots, which render in the same tree.
 *
 * Next.js reads the config of every segment on the page's path, layouts
 * included, not the page's alone:
 * - `dynamic`: the nested-most value wins (build/utils.ts reduceAppConfig), but
 *   a `force-dynamic` segment anywhere makes the page dynamic, as static
 *   generation bails out when it renders that segment
 *   (server/app-render/create-component-tree.tsx:317-336, v16.4.6). A root
 *   layout's `force-dynamic` keeps every page under it out of the build.
 * - `revalidate`: the shortest interval of the path's segments (the
 *   prerender store's `revalidate` takes each segment's lower value,
 *   create-component-tree.tsx:347-357), and a segment's `revalidate = 0`
 *   bails out the same way unless a segment at or above it set
 *   `force-static` (create-component-tree.tsx:373-378).
 */
export function classifyAppRoute(
  pagePath: string | null,
  routePath: string | null,
  isDynamic: boolean,
  layoutPaths: readonly string[] = [],
  parallelPaths: readonly string[] = [],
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

  type SegmentConfig = { dynamic: string | null; revalidate: number | null };
  const readConfig = (program: ReturnType<typeof parseRouteModule>): SegmentConfig => ({
    dynamic: program ? extractExportConstStringFromProgram(program, "dynamic") : null,
    revalidate: program ? extractExportConstNumberFromProgram(program, "revalidate") : null,
  });
  // A layout that can't be read contributes no config.
  const readFileConfigs = (segmentPaths: readonly string[]): SegmentConfig[] => {
    const configs: SegmentConfig[] = [];
    for (const segmentPath of segmentPaths) {
      const source = readSource(segmentPath);
      if (source !== null) configs.push(readConfig(parseRouteModule(source)));
    }
    return configs;
  };
  // The page's path in render order: its layouts, root first, then the page.
  const pathConfigs = [...readFileConfigs(layoutPaths), readConfig(parseRouteModule(code))];
  const parallelConfigs = readFileConfigs(parallelPaths);

  let dynamicValue: string | null = null;
  let forceStatic = false;
  let revalidateValue: number | null = null;
  // Parallel slots render in the same tree. As the runtime resolves the
  // route's `dynamic` (server/app-segment-config.ts), theirs applies only
  // when the page's path sets none, except `force-dynamic`, which always does.
  const segments = [
    ...pathConfigs.map((config) => ({ config, parallel: false })),
    ...parallelConfigs.map((config) => ({ config, parallel: true })),
  ];
  for (const { config, parallel } of segments) {
    if (config.dynamic === "force-dynamic") return { type: "ssr" };
    // A segment's `dynamic` applies before its own `revalidate`, and the
    // nested-most one wins. `error` leaves `force-static` as it was.
    if (config.dynamic !== null && (!parallel || dynamicValue === null)) {
      dynamicValue = config.dynamic;
      if (config.dynamic !== "error") forceStatic = config.dynamic === "force-static";
    }
    if (config.revalidate !== null) {
      if (config.revalidate === 0 && !forceStatic) return { type: "ssr" };
      revalidateValue =
        revalidateValue === null ? config.revalidate : Math.min(revalidateValue, config.revalidate);
    }
  }

  if (dynamicValue === "force-static" || dynamicValue === "error") {
    // "error" enforces static rendering — it throws if dynamic APIs are used,
    // so the page is statically rendered (same as force-static for classification).
    return { type: "static" };
  }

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
 * `classifyAppRoute` for a scanned route: its page (or Route Handler) with the
 * segment config of its layouts and parallel slots. A Route Handler inherits
 * no layout config.
 */
export function classifyAppRouteWithSegments(
  route: Pick<AppRoute, "layouts" | "parallelSlots" | "routePath">,
  renderEntryPath: string | null,
  isDynamic: boolean,
): { type: RouteType; revalidate?: number } {
  // Without a render entry, a Route Handler classifies as "api" first.
  const parallelPaths = route.parallelSlots.flatMap((slot) =>
    [slot.layoutPath, ...(slot.configLayoutPaths ?? []), slot.pagePath ?? slot.defaultPath].filter(
      (filePath): filePath is string => typeof filePath === "string",
    ),
  );
  return classifyAppRoute(
    renderEntryPath,
    route.routePath,
    isDynamic,
    route.layouts,
    parallelPaths,
  );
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
 * A page's cache control as Next.js's tree view reads it
 * (packages/next/src/server/lib/cache-control.ts).
 */
export type ReportCacheControl = {
  revalidate: number | false;
  expire: number | undefined;
};

/**
 * The part of Next.js's `PageInfo` its tree view reads
 * (packages/next/src/build/utils.ts in 16.4.6).
 */
export type ReportPageInfo = {
  isStatic: boolean;
  isSSG: boolean;
  isRoutePPREnabled: boolean;
  isEdgeRuntime?: boolean;
  hasEmptyStaticShell?: boolean;
  hasPostponed?: boolean;
  isDynamicAppRoute?: boolean;
  initialCacheControl?: ReportCacheControl;
  /** The concrete paths the build generated for the page, in its order. */
  ssgPageRoutes: string[] | null;
  /** Milliseconds the page's own prerender took. */
  pageDuration?: number;
  /** Milliseconds each of `ssgPageRoutes` took to prerender, in its order. */
  ssgPageDurations?: number[];
};

export type RouteRow = {
  /** The page as Next.js lists it: `/blog/[slug]`, `/_not-found`, `/_app`. */
  page: string;
  info: ReportPageInfo;
  /** Each generated path's own info, which Next.js prefers over the page's. */
  pathInfos?: ReadonlyMap<string, ReportPageInfo>;
  /**
   * Next.js's `hasGSPAndRevalidateZero`: some of the page's generated paths
   * turned dynamic while others stayed static, so it prints an ƒ row first.
   */
  hasGSPAndRevalidateZero?: boolean;
};

type RenderedResult = Extract<PrerenderRouteResult, { status: "rendered" }>;
type SkippedResult = Extract<PrerenderRouteResult, { status: "skipped" }>;

/** A route's prerender results: what the build's prerender manifest records. */
type RouteResults = {
  /** Each generated path's render, in render order (`path` undefined for the route itself). */
  rendered: RenderedResult[];
  /** The fallback shell's render (Cache Components). */
  fallback: RenderedResult | null;
  skipped: SkippedResult[];
  errored: boolean;
};

/**
 * Next.js's `getCacheControl` (packages/next/src/build/index.ts): a page that
 * revalidates and has no expire of its own expires after `expireTime`.
 */
function toReportCacheControl(
  revalidate: number | false,
  expire: number | undefined,
  expireTime: number,
): ReportCacheControl {
  if (revalidate !== false && revalidate > 0 && expire === undefined) {
    return { revalidate, expire: expireTime };
  }
  return { revalidate, expire };
}

function groupPrerenderResults(
  prerenderResult: PrerenderResult | undefined,
): Map<string, RouteResults> {
  const grouped = new Map<string, RouteResults>();
  for (const result of prerenderResult?.routes ?? []) {
    const router =
      result.status === "rendered"
        ? result.router === "pages"
          ? "pages"
          : result.router === "metadata"
            ? null
            : "app"
        : null;
    // A skipped or failed route has no router: it is found under either.
    const keys = router
      ? [`${router}\0${result.route}`]
      : [`app\0${result.route}`, `pages\0${result.route}`];
    for (const key of keys) {
      let entry = grouped.get(key);
      if (!entry) {
        entry = { rendered: [], fallback: null, skipped: [], errored: false };
        grouped.set(key, entry);
      }
      if (result.status === "rendered") {
        // The not-found render of a Pages route has no page to list.
        if (result.notFound) continue;
        if (result.fallback) entry.fallback = result;
        else entry.rendered.push(result);
      } else if (result.status === "skipped") {
        entry.skipped.push(result);
      } else {
        entry.errored = true;
      }
    }
  }
  return grouped;
}

function readSource(filePath: string | null): string | null {
  if (filePath === null) return null;
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function isEdgeRuntimeSource(code: string | null): boolean {
  return code !== null && extractExportConstString(code, "runtime") === "edge";
}

function emptyPageInfo(isRoutePPREnabled: boolean): ReportPageInfo {
  return { isStatic: false, isSSG: false, isRoutePPREnabled, ssgPageRoutes: null };
}

/**
 * An App Router page or Route Handler classified from its prerender results,
 * as Next.js's build classifies it from its export results
 * (packages/next/src/build/index.ts, the `pageInfos` it sets after export).
 */
function classifyPrerenderedAppRoute(
  route: AppRoute,
  results: RouteResults,
  isRoutePPREnabled: boolean,
  expireTime: number,
): Omit<RouteRow, "page"> {
  const info = emptyPageInfo(isRoutePPREnabled);
  if (results.errored) return { info };

  if (!route.isDynamic) {
    const own = results.rendered[0];
    if (own) {
      info.isStatic = true;
      info.isSSG = isRoutePPREnabled;
      info.hasPostponed = isRoutePPREnabled ? false : undefined;
      info.initialCacheControl = toReportCacheControl(own.revalidate, own.expire, expireTime);
    } else if (isRoutePPREnabled) {
      // A Cache Components page is always prerendered: a shell that postponed
      // is partial, and one that didn't render any static content is empty.
      info.isStatic = true;
      info.isSSG = true;
      if (results.skipped.some((skipped) => skipped.postponedShell)) info.hasPostponed = true;
      else info.hasEmptyStaticShell = true;
    }
    return { info };
  }

  // A route with generateStaticParams lists its paths, empty or not. Under
  // Cache Components every page is prerendered.
  const generatesPaths =
    results.rendered.length > 0 ||
    results.fallback !== null ||
    results.skipped.some(
      (skipped) => skipped.path !== undefined || skipped.reason === "empty-static-params",
    );
  info.isSSG = generatesPaths || isRoutePPREnabled;
  info.isStatic = isRoutePPREnabled;

  const pathInfos = new Map<string, ReportPageInfo>();
  const ssgPageRoutes: string[] = [];
  const revalidateZeroPaths: string[] = [];
  for (const rendered of results.rendered) {
    if (rendered.path === undefined || rendered.path === route.pattern) continue;
    const initialCacheControl = toReportCacheControl(
      rendered.revalidate,
      rendered.expire,
      expireTime,
    );
    if (!ssgPageRoutes.includes(rendered.path)) ssgPageRoutes.push(rendered.path);
    pathInfos.set(rendered.path, {
      ...info,
      ssgPageRoutes: null,
      isDynamicAppRoute: false,
      hasPostponed: false,
      initialCacheControl,
    });
    info.initialCacheControl = initialCacheControl;
  }
  for (const skipped of results.skipped) {
    if (skipped.path === undefined) continue;
    if (skipped.postponedShell) {
      // A generated path whose own shell postponed is partial.
      if (!ssgPageRoutes.includes(skipped.path)) ssgPageRoutes.push(skipped.path);
      pathInfos.set(skipped.path, {
        ...info,
        ssgPageRoutes: null,
        isDynamicAppRoute: false,
        hasPostponed: true,
        initialCacheControl: { revalidate: false, expire: undefined },
      });
    } else if (isRoutePPREnabled) {
      // A path whose shell rendered nothing static is listed as dynamic.
      if (!ssgPageRoutes.includes(skipped.path)) ssgPageRoutes.push(skipped.path);
      pathInfos.set(skipped.path, {
        ...info,
        ssgPageRoutes: null,
        isDynamicAppRoute: false,
        hasEmptyStaticShell: true,
      });
    } else {
      // Next.js drops a generated path that turned dynamic (revalidate 0) from
      // the page's list.
      revalidateZeroPaths.push(skipped.path);
    }
  }
  if (results.fallback) {
    info.isDynamicAppRoute = true;
    info.hasPostponed = isRoutePPREnabled;
    info.initialCacheControl = toReportCacheControl(
      results.fallback.revalidate,
      results.fallback.expire,
      expireTime,
    );
  } else if (isRoutePPREnabled && ssgPageRoutes.length === 0) {
    // A Cache Components route with no shell at all renders on demand.
    info.hasEmptyStaticShell = true;
  }
  info.ssgPageRoutes = ssgPageRoutes;
  let hasGSPAndRevalidateZero = false;
  if (revalidateZeroPaths.length > 0) {
    if (ssgPageRoutes.length === 0) info.isSSG = false;
    else hasGSPAndRevalidateZero = true;
  }
  return {
    info,
    pathInfos,
    ...(hasGSPAndRevalidateZero ? { hasGSPAndRevalidateZero } : {}),
  };
}

/**
 * An App Router route classified without a prerender, from the segment config
 * and request-time API use its source shows. Next.js always prerenders, so this
 * stands in for the results a vinext build without a prerender phase lacks. A
 * page whose source shows neither is listed static, as Next.js lists a page
 * that didn't opt into dynamic rendering; a call deeper in its module graph
 * could still make it dynamic, which only a prerender tells.
 */
function classifyAppRouteFromSource(
  route: AppRoute,
  renderEntryPath: string | null,
  isRoutePPREnabled: boolean,
  expireTime: number,
): Omit<RouteRow, "page"> {
  const info = emptyPageInfo(isRoutePPREnabled);
  const code = readSource(renderEntryPath ?? route.routePath);
  if (isEdgeRuntimeSource(code)) {
    info.isEdgeRuntime = true;
    return { info };
  }
  if (route.routePath !== null && renderEntryPath === null) {
    const handler = classifyAppRouteHandler(route.routePath);
    info.isStatic = handler.hasGet && handler.staticGenerationEnabled && !route.isDynamic;
    info.isSSG = handler.hasGet && handler.staticGenerationEnabled && route.isDynamic;
    if (info.isSSG) info.ssgPageRoutes = [];
    return { info };
  }
  // Classified as if the URL had no dynamic segment, so `ssr` means the
  // segment config (force-dynamic, revalidate 0) and not the URL: a dynamic
  // route that generates its paths is still prerendered.
  const { type, revalidate } = classifyAppRouteWithSegments(route, renderEntryPath, false);
  const generatesPaths =
    code !== null && hasRuntimeExportedName(code, "generateStaticParams") && route.isDynamic;
  const readsRequest = [...route.layouts, renderEntryPath].some(
    (filePath) => filePath !== null && detectRequestTimeApiUsage(filePath),
  );
  const isDynamicByConfig = type === "ssr" || (type === "unknown" && readsRequest);
  if (isRoutePPREnabled) {
    // A Cache Components page always prerenders a shell, partial when the
    // page reads request data inside it.
    info.isStatic = true;
    info.isSSG = true;
    info.hasPostponed = isDynamicByConfig || route.isDynamic;
    info.isDynamicAppRoute = route.isDynamic;
    return { info };
  }
  if (isDynamicByConfig) return { info };
  info.initialCacheControl =
    type === "isr" && revalidate !== undefined
      ? toReportCacheControl(revalidate, undefined, expireTime)
      : { revalidate: false, expire: undefined };
  if (route.isDynamic) {
    info.isSSG = generatesPaths;
    if (generatesPaths) info.ssgPageRoutes = [];
  } else {
    info.isStatic = true;
  }
  return { info };
}

/**
 * Whether a Pages Router module's default export has a `getInitialProps` of
 * its own, which Next.js reads off the built module: a page with one isn't
 * statically optimized (build/utils.ts `isPageStatic`), and an `_app` or
 * `_error` with one makes every page dynamic (`hasCustomGetInitialProps`,
 * build/utils.ts:1211-1242, which compares it with the `origGetInitialProps`
 * that `next/app` and `next/error` define, so a component that only inherits
 * theirs has none of its own).
 *
 * The build reads the built page, `_app` and `_error` modules instead
 * (`PagesBuildInfo`); this is its fallback when no server could load them.
 *
 * Read from the source: a static `getInitialProps` on the exported class, an
 * assignment to the exported component's `getInitialProps`, or either in the
 * module a relative import or re-export of it comes from. A higher-order
 * component's call, like `appWithTranslation(MyApp)`, is followed to the
 * component it wraps, whose statics it hoists.
 */
export function definesOwnGetInitialProps(
  filePath: string,
  visited: Set<string> = new Set(),
): boolean {
  if (visited.has(filePath)) return false;
  visited.add(filePath);
  const code = readSource(filePath);
  const program = code === null ? null : parseRouteModule(code);
  if (!program) return false;

  const targets = collectDefaultExportTargets(program);
  if (targets.classes.some(classDefinesGetInitialProps)) return true;

  let found = false;
  forEachNode(program, (node) => {
    if (found) return;
    if (node.type === "AssignmentExpression") {
      const left = node.left;
      found =
        isLooseNode(left) &&
        left.type === "MemberExpression" &&
        memberPropertyName(left) === "getInitialProps" &&
        isLooseNode(left.object) &&
        left.object.type === "Identifier" &&
        typeof left.object.name === "string" &&
        targets.names.has(left.object.name);
    } else if (node.type === "ClassDeclaration") {
      found = targets.names.has(looseName(node.id) ?? "") && classDefinesGetInitialProps(node);
    } else if (node.type === "VariableDeclarator") {
      found =
        targets.names.has(looseName(node.id) ?? "") &&
        isLooseNode(node.init) &&
        node.init.type === "ClassExpression" &&
        classDefinesGetInitialProps(node.init);
    }
  });
  if (found) return true;

  const followed = [...targets.reexports];
  for (const node of program.body) {
    if (node.type !== "ImportDeclaration" || node.importKind === "type") continue;
    for (const specifier of node.specifiers) {
      if (specifier.type === "ImportDefaultSpecifier" && targets.names.has(specifier.local.name)) {
        followed.push(node.source.value);
      }
    }
  }
  return followed.some((specifier) => {
    const resolved = resolveRelativeModule(filePath, specifier);
    return resolved !== null && definesOwnGetInitialProps(resolved, visited);
  });
}

type LooseNode = { type: string; [key: string]: unknown };

function isLooseNode(value: unknown): value is LooseNode {
  return (
    typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
  );
}

/** Visits every node of an AST, depth first. */
function forEachNode(value: unknown, visit: (node: LooseNode) => void): void {
  if (Array.isArray(value)) {
    for (const child of value) forEachNode(child, visit);
    return;
  }
  if (!isLooseNode(value)) return;
  visit(value);
  for (const [key, child] of Object.entries(value)) {
    if (key !== "type" && typeof child === "object" && child !== null) forEachNode(child, visit);
  }
}

/** An Identifier's name, or a string Literal's value. */
function looseName(value: unknown): string | null {
  if (!isLooseNode(value)) return null;
  if (value.type === "Identifier" && typeof value.name === "string") return value.name;
  if (value.type === "Literal" && typeof value.value === "string") return value.value;
  return null;
}

/** `a.name` or `a["name"]`, never `a[name]`, whose name is a variable's. */
function memberPropertyName(member: LooseNode): string | null {
  const property = member.property;
  if (!isLooseNode(property)) return null;
  if (member.computed === true) return property.type === "Literal" ? looseName(property) : null;
  return property.type === "Identifier" ? looseName(property) : null;
}

function classDefinesGetInitialProps(classNode: LooseNode): boolean {
  const body = classNode.body;
  if (!isLooseNode(body) || !Array.isArray(body.body)) return false;
  return body.body.some(
    (member) =>
      isLooseNode(member) &&
      (member.type === "MethodDefinition" || member.type === "PropertyDefinition") &&
      member.static === true &&
      member.computed !== true &&
      looseName(member.key) === "getInitialProps",
  );
}

type DefaultExportTargets = {
  /** Local bindings the default export is, or wraps. */
  names: Set<string>;
  /** Classes declared in the default export itself. */
  classes: LooseNode[];
  /** Modules whose default export is re-exported as this one's. */
  reexports: string[];
};

function collectDefaultExportTargets(program: Program): DefaultExportTargets {
  const targets: DefaultExportTargets = { names: new Set(), classes: [], reexports: [] };
  const addExpression = (expression: unknown): void => {
    if (!isLooseNode(expression)) return;
    switch (expression.type) {
      case "Identifier":
        if (typeof expression.name === "string") targets.names.add(expression.name);
        return;
      case "ClassDeclaration":
      case "ClassExpression": {
        targets.classes.push(expression);
        const name = looseName(expression.id);
        if (name !== null) targets.names.add(name);
        return;
      }
      case "FunctionDeclaration":
      case "FunctionExpression": {
        const name = looseName(expression.id);
        if (name !== null) targets.names.add(name);
        return;
      }
      case "CallExpression":
        // A higher-order component hoists the statics of the one it wraps.
        if (Array.isArray(expression.arguments)) expression.arguments.forEach(addExpression);
        return;
      case "ParenthesizedExpression":
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
        addExpression(expression.expression);
        return;
    }
  };
  for (const node of program.body) {
    if (node.type === "ExportDefaultDeclaration") {
      addExpression(node.declaration);
    } else if (node.type === "ExportNamedDeclaration" && node.exportKind !== "type") {
      for (const specifier of node.specifiers) {
        if (moduleExportNameValue(specifier.exported) !== "default") continue;
        const local = moduleExportNameValue(specifier.local);
        if (node.source) {
          if (local === "default") targets.reexports.push(node.source.value);
        } else if (local !== null) {
          targets.names.add(local);
        }
      }
    }
  }
  return targets;
}

const MODULE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".mjs", ".mts", ".cjs", ".cts"];

/** A relative import's file, as the bundler resolves it; `null` for a package. */
function resolveRelativeModule(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base,
    ...MODULE_EXTENSIONS.map((extension) => base + extension),
    ...MODULE_EXTENSIONS.map((extension) => path.join(base, `index${extension}`)),
  ];
  return (
    candidates.find((candidate) => fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) ??
    null
  );
}

function classifyPagesReportRoute(
  route: Route,
  results: RouteResults | undefined,
  expireTime: number,
  customAppGetInitialProps: boolean,
  built: PagesPageExports | undefined,
): Omit<RouteRow, "page"> {
  const info = emptyPageInfo(false);
  const code = readSource(route.filePath);
  const classification = classifyPagesRouteFromBuild(route.filePath, built);
  // Next.js reads the runtime from the page's source config, statically
  // (build/analysis/get-page-static-info.ts), unlike its data exports.
  if (
    classification.type === "api" ||
    classification.type === "ssr" ||
    isEdgeRuntimeSource(code) ||
    (built ? built.getInitialProps : definesOwnGetInitialProps(route.filePath)) ||
    results?.errored === true
  ) {
    return { info };
  }
  // Each path's render time, which Next.js's export records by path
  // (build/index.ts:4324-4341 sets `pageDuration` and `ssgPageDurations`).
  const ownDuration = results?.rendered.find((rendered) => rendered.path === undefined)?.duration;
  if (!classification.hasStaticProps) {
    // An `_app` with getInitialProps opts every page without getStaticProps
    // out of Automatic Static Optimization (build/index.ts:2838-2844).
    if (customAppGetInitialProps) return { info };
    info.isStatic = true;
    info.pageDuration = ownDuration;
    return { info };
  }
  info.isSSG = true;
  const fallbackCacheControl =
    classification.revalidate !== undefined
      ? toReportCacheControl(classification.revalidate, undefined, expireTime)
      : { revalidate: false as const, expire: undefined };
  if (!route.isDynamic) {
    const own = results?.rendered[0];
    info.initialCacheControl = own
      ? toReportCacheControl(own.revalidate, own.expire, expireTime)
      : fallbackCacheControl;
    info.pageDuration = ownDuration;
    return { info };
  }
  const pathInfos = new Map<string, ReportPageInfo>();
  const ssgPageRoutes: string[] = [];
  const ssgPageDurations: number[] = [];
  for (const rendered of results?.rendered ?? []) {
    if (rendered.path === undefined || rendered.path === route.pattern) continue;
    if (ssgPageRoutes.includes(rendered.path)) continue;
    ssgPageRoutes.push(rendered.path);
    ssgPageDurations.push(rendered.duration ?? 0);
    const initialCacheControl = toReportCacheControl(
      rendered.revalidate,
      rendered.expire,
      expireTime,
    );
    pathInfos.set(rendered.path, { ...info, ssgPageRoutes: null, initialCacheControl });
    info.initialCacheControl = initialCacheControl;
  }
  info.initialCacheControl ??= fallbackCacheControl;
  info.ssgPageRoutes = ssgPageRoutes;
  if (ssgPageRoutes.length > 0) info.ssgPageDurations = ssgPageDurations;
  info.pageDuration = ownDuration;
  return { info, pathInfos };
}

/**
 * Builds the rows of one router's tree from the discovered routes, as
 * Next.js's build fills `pageInfos` (packages/next/src/build/index.ts).
 *
 * With a prerender, each route is classified from its results, the data the
 * build's prerender manifest records. Without one, from its source (see
 * `classifyAppRouteFromSource`). Next.js's built-in pages are listed too:
 * `/_not-found` in the App Router, `/404` in a Pages-only app, and a custom
 * `/_app`.
 */
export function buildReportRows(options: {
  pageRoutes?: Route[];
  apiRoutes?: Route[];
  appRoutes?: AppRoute[];
  prerenderResult?: PrerenderResult;
  /** Every App Router page is partially prerendered under Cache Components. */
  cacheComponents?: boolean;
  /** next.config `expireTime`, the expire of a page that revalidates. */
  expireTime?: number;
  /** The Pages Router has a custom `_app`, which Next.js lists. */
  hasCustomApp?: boolean;
  /** No App Router, so Next.js lists the Pages Router's `/404`. */
  listsPages404?: boolean;
  /** The custom `_app` has its own getInitialProps (`PagesBuildInfo`). */
  customAppGetInitialProps?: boolean;
  /** A custom `_error` with its own getInitialProps or getServerSideProps. */
  nonStaticErrorPage?: boolean;
  /**
   * Each page's exports read off its built module (`PagesBuildInfo.pages`);
   * a page missing here is classified from its source.
   */
  builtPages?: Readonly<Record<string, PagesPageExports>>;
}): RouteRow[] {
  const expireTime = options.expireTime ?? DEFAULT_EXPIRE_TIME;
  const grouped = groupPrerenderResults(options.prerenderResult);
  const hasPrerender = options.prerenderResult !== undefined;
  const rows: RouteRow[] = [];

  for (const route of options.pageRoutes ?? []) {
    rows.push({
      page: patternToNextFormat(route.pattern),
      ...classifyPagesReportRoute(
        route,
        grouped.get(`pages\0${route.pattern}`),
        expireTime,
        options.customAppGetInitialProps === true,
        options.builtPages?.[route.pattern],
      ),
    });
  }
  for (const route of options.apiRoutes ?? []) {
    rows.push({ page: patternToNextFormat(route.pattern), info: emptyPageInfo(false) });
  }
  for (const route of options.appRoutes ?? []) {
    const renderEntryPath = getAppRouteRenderEntryPath(route);
    const isRoutePPREnabled = options.cacheComponents === true && renderEntryPath !== null;
    const results = grouped.get(`app\0${route.pattern}`);
    const classified =
      hasPrerender && results && !isEdgeRuntimeSource(readSource(renderEntryPath))
        ? classifyPrerenderedAppRoute(route, results, isRoutePPREnabled, expireTime)
        : classifyAppRouteFromSource(route, renderEntryPath, isRoutePPREnabled, expireTime);
    rows.push({ page: patternToNextFormat(route.pattern), ...classified });
  }

  const listed = new Set(rows.map((row) => row.page));
  const staticBuiltIn = (page: string): RouteRow => ({
    page,
    info: { ...emptyPageInfo(false), isStatic: true },
  });
  if (options.appRoutes && !listed.has("/_not-found")) rows.push(staticBuiltIn("/_not-found"));
  if (options.listsPages404 && options.pageRoutes && !listed.has("/404")) {
    rows.push(staticBuiltIn("/404"));
  }
  if (options.hasCustomApp && options.pageRoutes) rows.push(staticBuiltIn("/_app"));
  if (options.pageRoutes) {
    // Next.js's tree view lists `/404` static only when the 404 page can be:
    // an `_app` with getInitialProps can wrap it, and an `_error` with one
    // renders it unless `pages/404` exists (build/index.ts:3079-3082
    // `useStaticPages404`, applied in build/utils.ts:533-536).
    const hasPages404 = options.pageRoutes.some((route) => route.pattern === "/404");
    const useStaticPages404 =
      options.customAppGetInitialProps !== true &&
      (options.nonStaticErrorPage !== true || hasPages404);
    for (const row of rows) {
      if (row.page === "/404") row.info = { ...row.info, isStatic: useStaticPages404 };
    }
  }

  // Next.js sorts each tree by page path (build/utils.ts filterAndSortList).
  rows.sort((a, b) => a.page.localeCompare(b.page));
  return rows;
}

// ─── Formatting ───────────────────────────────────────────────────────────────

/** next.config `expireTime`'s default, one year. */
const DEFAULT_EXPIRE_TIME = 31536000;

/**
 * Next.js's `getTreeViewSymbol` (packages/next/src/build/utils.ts in 16.4.6).
 */
function getTreeViewSymbol(page: string, info: ReportPageInfo | undefined): string {
  if (page === "/_app" || page === "/_app.server") return " ";
  if (info?.isEdgeRuntime) return "ƒ";
  if (info?.isRoutePPREnabled) {
    if (info.hasEmptyStaticShell || (info.isDynamicAppRoute && !info.hasPostponed)) return "ƒ";
    if (!info.hasPostponed) return "○";
    return "◐";
  }
  if (info?.isStatic) return "○";
  if (info?.isSSG) return "●";
  return "ƒ";
}

const TIME_UNITS = [
  { label: "y", seconds: 31536000 },
  { label: "w", seconds: 604800 },
  { label: "d", seconds: 86400 },
  { label: "h", seconds: 3600 },
  { label: "m", seconds: 60 },
  { label: "s", seconds: 1 },
];

/** Next.js's `humanReadableTimeRounded` (packages/next/src/build/output/format.ts). */
function humanReadableTimeRounded(seconds: number): string {
  let candidateIndex = TIME_UNITS.length - 1;
  for (let i = 0; i < TIME_UNITS.length; i++) {
    if (seconds >= TIME_UNITS[i].seconds) {
      candidateIndex = i;
      break;
    }
  }
  const candidate = TIME_UNITS[candidateIndex];
  const value = seconds / candidate.seconds;
  const isExact = Number.isInteger(value);
  // For days and weeks only, a smaller unit that's exact wins.
  if (!isExact && (candidate.label === "d" || candidate.label === "w")) {
    const nextUnit = TIME_UNITS[candidateIndex + 1];
    const nextValue = seconds / nextUnit.seconds;
    if (Number.isInteger(nextValue)) return `${nextValue}${nextUnit.label}`;
  }
  if (isExact) return `${value}${candidate.label}`;
  return `≈${Math.round(value)}${candidate.label}`;
}

function formatRevalidate(cacheControl: ReportCacheControl): string {
  return cacheControl.revalidate ? humanReadableTimeRounded(cacheControl.revalidate) : "";
}

function formatExpire(cacheControl: ReportCacheControl): string {
  return cacheControl.expire ? humanReadableTimeRounded(cacheControl.expire) : "";
}

/**
 * The `text-table` package Next.js prints its tables with: each column padded
 * to its widest cell (right-aligned columns on the left), cells joined by two
 * spaces, trailing whitespace trimmed. Like Next.js's call, a cell's width
 * leaves out its colors (`stringLength: (str) => stripAnsi(str).length`).
 */
function textTable(rows: readonly (readonly string[])[], align: readonly ("l" | "r")[]): string {
  const width = (cell: string): number => stripVTControlCharacters(cell).length;
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, index) => {
      if (widths[index] === undefined || width(cell) > widths[index]) widths[index] = width(cell);
    });
  }
  return rows
    .map((row) =>
      row
        .map((cell, index) => {
          const padding = " ".repeat(Math.max(widths[index] - width(cell), 0));
          return align[index] === "r" ? padding + cell : cell + padding;
        })
        .join("  ")
        .replace(/\s+$/, ""),
    )
    .join("\n");
}

/**
 * Next.js's `getPrettyDuration` (build/utils.ts:324-332 in 16.4.6): green up
 * to a second, yellow up to two, then bold red.
 */
function getPrettyDuration(milliseconds: number): string {
  const duration = `${milliseconds} ms`;
  if (milliseconds < 1000) return green(duration);
  if (milliseconds < 2000) return yellow(duration);
  return red(bold(duration));
}

/**
 * Formats the build report as Next.js's `printTreeView` prints it
 * (packages/next/src/build/utils.ts:296-600 in 16.4.6): one table with the
 * App Router tree, then the Pages Router tree, each with Revalidate and Expire
 * columns when a page has them, the Proxy (Middleware) row, and the legend of
 * the symbols in use, with Next.js's colors (`../lib/picocolors`, ported as
 * utils/picocolors.ts with its NO_COLOR, FORCE_COLOR and TTY rules).
 *
 * A page that took over 300ms to prerender prints its time, and its
 * generated paths are then previewed slowest first, 7 of them (8 when there
 * are exactly 8), with the average of the rest; otherwise 3 (4 when there are
 * exactly 4) in their order. `__NEXT_PRIVATE_DETERMINISTIC_BUILD_OUTPUT`
 * turns the times off, as in Next.js (build/utils.ts:319-322).
 */
export function formatBuildReport(
  trees: { app?: readonly RouteRow[]; pages?: readonly RouteRow[] },
  options: { hasMiddleware?: boolean } = {},
): string {
  const minDuration = process.env.__NEXT_PRIVATE_DETERMINISTIC_BUILD_OUTPUT ? Infinity : 300;
  const withDuration = (text: string, duration: number): string =>
    duration > minDuration ? `${text} (${getPrettyDuration(duration)})` : text;
  const usedSymbols = new Set<string>();
  const messages: string[][] = [];

  const printFileTree = (rows: readonly RouteRow[], routerType: "app" | "pages"): void => {
    const sorted = [...rows].sort((a, b) => a.page.localeCompare(b.page));
    if (sorted.length === 0) return;

    let showRevalidate = false;
    let showExpire = false;
    for (const row of sorted) {
      if (row.info.initialCacheControl?.revalidate) showRevalidate = true;
      if (row.info.initialCacheControl?.expire) showExpire = true;
    }
    messages.push(
      [
        routerType === "app" ? "Route (app)" : "Route (pages)",
        showRevalidate ? "Revalidate" : "",
        showExpire ? "Expire" : "",
      ]
        .filter((entry) => entry !== "")
        .map((entry) => underline(entry)),
    );

    const columns = (cacheControl: ReportCacheControl | undefined): [string, string] => [
      showRevalidate && cacheControl ? formatRevalidate(cacheControl) : "",
      showExpire && cacheControl ? formatExpire(cacheControl) : "",
    ];

    sorted.forEach((row, index, all) => {
      const border =
        index === 0 ? (all.length === 1 ? "─" : "┌") : index === all.length - 1 ? "└" : "├";
      const { info } = row;
      const totalDuration =
        (info.pageDuration || 0) +
        (info.ssgPageDurations?.reduce((sum, duration) => sum + (duration || 0), 0) || 0);
      const symbol = getTreeViewSymbol(row.page, info);
      const hasChildRoutes = Boolean(info.ssgPageRoutes?.length);

      if (row.hasGSPAndRevalidateZero) {
        usedSymbols.add("ƒ");
        messages.push([
          withDuration(`${border} ƒ ${row.page}`, totalDuration),
          ...columns(info.initialCacheControl),
        ]);
      }
      // A page with generated paths heads them; their rows carry the symbols.
      if (!hasChildRoutes) usedSymbols.add(symbol);
      messages.push([
        withDuration(`${border} ${hasChildRoutes ? " " : symbol} ${row.page}`, totalDuration),
        ...columns(info.initialCacheControl),
      ]);

      const ssgPageRoutes = info.ssgPageRoutes ?? [];
      if (ssgPageRoutes.length === 0) return;
      const continuation = index === all.length - 1 ? " " : "│";
      const total = ssgPageRoutes.length;
      let shown: { route: string; duration: number; avgDuration?: number }[];
      const ssgPageDurations = info.ssgPageDurations;
      if (ssgPageDurations?.some((duration) => duration > minDuration)) {
        const preview = total === 8 ? 8 : Math.min(total, 7);
        const byDuration = ssgPageRoutes
          .map((route, routeIndex) => ({ route, duration: ssgPageDurations[routeIndex] || 0 }))
          // Slowest first; times too small to print keep their order at the end.
          .sort(({ duration: a }, { duration: b }) =>
            a <= minDuration && b <= minDuration ? 0 : b - a,
          );
        shown = byDuration.slice(0, preview);
        const remaining = byDuration.slice(preview);
        if (remaining.length > 0) {
          shown.push({
            route: `[+${remaining.length} more paths]`,
            duration: 0,
            avgDuration: Math.round(
              remaining.reduce((sum, { duration }) => sum + duration, 0) / remaining.length,
            ),
          });
        }
      } else {
        const preview = total === 4 ? 4 : Math.min(total, 3);
        shown = ssgPageRoutes.slice(0, preview).map((route) => ({ route, duration: 0 }));
        if (total > preview) shown.push({ route: `[+${total - preview} more paths]`, duration: 0 });
      }
      shown.forEach(({ route, duration, avgDuration }, routeIndex) => {
        const inner = routeIndex === shown.length - 1 ? "└" : "├";
        const routeInfo = row.pathInfos?.get(route);
        const routeSymbol = getTreeViewSymbol(route, routeInfo ?? info);
        usedSymbols.add(routeSymbol);
        const average =
          avgDuration !== undefined && avgDuration > minDuration
            ? ` (avg ${getPrettyDuration(avgDuration)})`
            : "";
        messages.push([
          withDuration(`${continuation} ${inner} ${routeSymbol} ${route}`, duration) + average,
          ...columns(routeInfo?.initialCacheControl),
        ]);
      });
    });
  };

  if (trees.app) {
    printFileTree(trees.app, "app");
    messages.push(["", "", "", ""]);
  }
  if (trees.pages) printFileTree(trees.pages, "pages");
  if (options.hasMiddleware) {
    messages.push([]);
    messages.push(["ƒ Proxy (Middleware)"]);
  }

  const staticFunctionInfo = trees.app ? "generateStaticParams" : "getStaticProps";
  const legend = (
    [
      ["○", "(Static)", "prerendered as static content"],
      ["●", "(SSG)", `prerendered as static HTML (uses ${cyan(staticFunctionInfo)})`],
      [
        "◐",
        "(Partial Prerender)",
        "prerendered as static HTML with dynamic server-streamed content",
      ],
      ["ƒ", "(Dynamic)", "server-rendered on demand"],
    ] as const
  ).filter(([symbol]) => usedSymbols.has(symbol));

  return `${textTable(messages, ["l", "r", "r", "r"])}\n\n${textTable(legend, ["l", "l", "l"])}\n`;
}

// ─── Main entry point ─────────────────────────────────────────────────────────

/**
 * `PagesBuildInfo` read from the `_app` and `_error` source, for a build
 * whose built modules no server could load and answer for.
 * build/index.ts:2377-2387 and 2922-2924: an `_error` with its own
 * getInitialProps, or with getServerSideProps, isn't static.
 */
export function readPagesBuildInfoFromSource(
  customApp: string | null,
  customError: string | null,
): PagesBuildInfo {
  const customErrorCode = readSource(customError);
  return {
    customAppGetInitialProps: customApp !== null && definesOwnGetInitialProps(customApp),
    // No page's exports: each page is classified from its source.
    pages: {},
    nonStaticErrorPage:
      customError !== null &&
      (definesOwnGetInitialProps(customError) ||
        (customErrorCode !== null && hasNamedExport(customErrorCode, "getServerSideProps"))),
  };
}

/**
 * Scans the project at `root`, classifies all routes, and prints the
 * Next.js-style build report to stdout.
 */
export async function printBuildReport(options: {
  root: string;
  pageExtensions: string[];
  prerenderResult?: PrerenderResult;
  /** What the built `_app` and `_error` define, when a server loaded them. */
  pagesBuildInfo?: PagesBuildInfo;
  cacheComponents?: boolean;
  expireTime?: number;
  hasMiddleware?: boolean;
}): Promise<void> {
  const { root } = options;

  const appDir = findDir(root, "app", "src/app");
  const pagesDir = findDir(root, "pages", "src/pages");

  if (!appDir && !pagesDir) return;

  let appRows: RouteRow[] | undefined;
  if (appDir) {
    // Dynamic import to avoid loading routing code unless needed
    const { appRouter } = await import("../routing/app-router.js");
    const routes = await appRouter(appDir, options.pageExtensions);
    appRows = buildReportRows({
      appRoutes: routes,
      prerenderResult: options.prerenderResult,
      cacheComponents: options.cacheComponents,
      expireTime: options.expireTime,
    });
  }

  let pagesRows: RouteRow[] | undefined;
  if (pagesDir) {
    const { pagesRouter, apiRouter } = await import("../routing/pages-router.js");
    const [pageRoutes, apiRoutes] = await Promise.all([
      pagesRouter(pagesDir, options.pageExtensions),
      apiRouter(pagesDir, options.pageExtensions),
    ]);
    // Next.js finds `_app` and `_error` with the page extensions
    // (build/utils.ts:335-338 `findPageFile`).
    const specialPage = (name: string): string | null =>
      options.pageExtensions
        .map((extension) => path.join(pagesDir, `${name}.${extension}`))
        .find((filePath) => fs.existsSync(filePath)) ?? null;
    const customApp = specialPage("_app");
    const customError = specialPage("_error");
    // Next.js reads these off the built page, `_app` and `_error` modules,
    // which a local Pages server loaded and answered with. Only when it
    // couldn't is the source read instead.
    const { customAppGetInitialProps, nonStaticErrorPage, pages } =
      options.pagesBuildInfo ??
      options.prerenderResult?.pagesBuildInfo ??
      readPagesBuildInfoFromSource(customApp, customError);
    if (customAppGetInitialProps) {
      // Next.js's warning, as its build prints it (build/index.ts:2942-2951).
      console.warn(
        bold(yellow("Warning: ")) +
          yellow(
            "You have opted-out of Automatic Static Optimization due to `getInitialProps` in `pages/_app`. This does not opt-out pages with `getStaticProps`",
          ),
      );
      console.warn(
        "Read more: https://nextjs.org/docs/messages/opt-out-auto-static-optimization\n",
      );
    }
    pagesRows = buildReportRows({
      pageRoutes,
      apiRoutes,
      prerenderResult: options.prerenderResult,
      expireTime: options.expireTime,
      hasCustomApp: customApp !== null,
      listsPages404: !appDir,
      customAppGetInitialProps,
      nonStaticErrorPage,
      builtPages: pages,
    });
  }

  console.log(
    "\n" +
      formatBuildReport(
        { app: appRows, pages: pagesRows },
        { hasMiddleware: options.hasMiddleware },
      ),
  );
}
