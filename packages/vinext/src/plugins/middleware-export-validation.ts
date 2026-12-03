import type { ESTree } from "vite";
import {
  createMiddlewareMissingExportBuildError,
  createMiddlewareMissingExportError,
  middlewareDisplayPath,
} from "../server/middleware-runtime.js";
import {
  getAstName,
  parseProgram,
  scriptParserLanguage,
  staticStringValue,
  unwrapExpression,
} from "./ast-utils.js";

function parseMiddlewareModule(source: string, id: string): ESTree.Program {
  return parseProgram(source, { lang: scriptParserLanguage(id) ?? "jsx" });
}

function hasExpectedExport(ast: ESTree.Program, isProxy: boolean): boolean {
  // Match Next.js's validateMiddlewareProxyExports static analysis: this
  // verifies that the expected export name exists, not that its value is
  // callable. The shared runtime validation remains authoritative for values
  // such as `export const proxy = 1` and re-exports from another module.
  const expectedExport = isProxy ? "proxy" : "middleware";

  for (const statement of ast.body) {
    if (statement.type === "ExportDefaultDeclaration") return true;
    if (statement.type !== "ExportNamedDeclaration") continue;

    const declaration = statement.declaration;
    if (
      declaration?.type === "FunctionDeclaration" &&
      getAstName(declaration.id) === expectedExport
    ) {
      return true;
    }
    if (declaration?.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations) {
        if (getAstName(declarator.id) === expectedExport) return true;
      }
    }
    for (const specifier of statement.specifiers) {
      if (getAstName(specifier.exported) === expectedExport) return true;
    }
  }

  return false;
}

export function hasValidMiddlewareModuleExport(
  source: string,
  id: string,
  isProxy: boolean,
): boolean {
  return hasExpectedExport(parseMiddlewareModule(source, id), isProxy);
}

type ProxyRuntimeConfig = {
  /** `config` for `export const config = { runtime }`, else `runtime`. */
  exportName: "config" | "runtime";
  runtime: string;
  /** Offset of the exported binding's name. */
  start: number;
};

/**
 * Find a `runtime` segment config in a proxy file, as Next.js reads it in
 * getPagesPageStaticInfo (build/analysis/get-page-static-info.ts):
 * `export const runtime = "..."` or `export const config = { runtime: "..." }`
 * with a static string. Like Next's extractExportedConstValue, only `export
 * const` declarations count. Values Next can't read statically are left
 * alone: Next reports those with a different error, so skipping them can only
 * reject less than Next does.
 */
function findProxyRuntimeConfig(ast: ESTree.Program): ProxyRuntimeConfig | null {
  for (const statement of ast.body) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    const declaration = statement.declaration;
    if (declaration?.type !== "VariableDeclaration" || declaration.kind !== "const") continue;

    for (const declarator of declaration.declarations) {
      const name = getAstName(declarator.id);
      const init = unwrapExpression(declarator.init);
      if (name === "runtime") {
        const runtime = staticStringValue(init);
        if (runtime !== null) {
          return { exportName: "runtime", runtime, start: declarator.id.start };
        }
      }
      if (name === "config" && init?.type === "ObjectExpression") {
        for (const property of init.properties) {
          if (property.type !== "Property" || property.computed) continue;
          const key =
            property.key.type === "Identifier"
              ? property.key.name
              : staticStringValue(property.key);
          if (key !== "runtime") continue;
          const runtime = staticStringValue(unwrapExpression(property.value));
          if (runtime !== null) {
            return { exportName: "config", runtime, start: declarator.id.start };
          }
        }
      }
    }
  }
  return null;
}

function lineAndColumn(source: string, offset: number): string {
  const before = source.slice(0, offset);
  const line = before.split("\n").length;
  const column = offset - (before.lastIndexOf("\n") + 1) + 1;
  return `${line}:${column}`;
}

/**
 * The error `next build` raises for a `runtime` segment config in a proxy
 * file. Both bundlers reject every runtime value after compiling
 * (getPagesPageStaticInfo, called from build/index.ts), with the message
 * below. For `config = { runtime: "edge" }`, Turbopack, the default bundler,
 * fails earlier while compiling (`ParseSegmentMode::Proxy` in
 * crates/next-core/src/segment_config.rs) and prints its own issue: the file
 * and position, then the severity and title, then the description and docs
 * link.
 */
export function createProxyRuntimeConfigBuildError(
  source: string,
  filePath: string,
  config: ProxyRuntimeConfig,
): Error {
  const displayPath = middlewareDisplayPath(filePath);
  if (config.exportName === "config" && config.runtime === "edge") {
    return new Error(
      `${displayPath}:${lineAndColumn(source, config.start)}\n` +
        "Error: Next.js can't recognize the exported `config` field in route. Proxy does not support Edge runtime.\n" +
        "The exported configuration object in a source file needs to have a very specific format from which some properties can be statically parsed at compiled-time.\n" +
        "https://nextjs.org/docs/app/api-reference/file-conventions/route-segment-config",
    );
  }
  return new Error(
    `Route segment config is not allowed in Proxy file at "${displayPath}". Proxy always runs on Node.js runtime. Learn more: https://nextjs.org/docs/messages/middleware-to-proxy`,
  );
}

export function validateMiddlewareModuleExports(
  source: string,
  id: string,
  filePath: string,
  isProxy: boolean,
  isBuild = false,
): void {
  const ast = parseMiddlewareModule(source, id);
  if (!hasExpectedExport(ast, isProxy)) {
    throw isBuild
      ? createMiddlewareMissingExportBuildError(filePath, isProxy)
      : createMiddlewareMissingExportError(filePath, isProxy);
  }
  // `next dev` only logs this error and runs the proxy on Node.js, which is
  // what vinext always does, so only builds reject it.
  if (isProxy && isBuild) {
    const runtimeConfig = findProxyRuntimeConfig(ast);
    if (runtimeConfig) {
      throw createProxyRuntimeConfigBuildError(source, filePath, runtimeConfig);
    }
  }
}
