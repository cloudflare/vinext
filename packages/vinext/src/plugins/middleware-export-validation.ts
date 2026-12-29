import type { Rollup } from "vite";
import {
  createMiddlewareMissingExportBuildError,
  createMiddlewareMissingExportError,
} from "../server/middleware-runtime.js";
import { getAstName, parseModuleRecord, parseProgram, scriptParserLanguage } from "./ast-utils.js";

export function hasValidMiddlewareModuleExport(
  source: string,
  id: string,
  isProxy: boolean,
): boolean {
  // Match Next.js's validateMiddlewareProxyExports static analysis: this
  // verifies that the expected export name exists, not that its value is
  // callable. The shared runtime validation remains authoritative for values
  // such as `export const proxy = 1` and re-exports from another module.
  const ast = parseProgram(source, { lang: scriptParserLanguage(id) ?? "jsx" });
  const expectedExport = isProxy ? "proxy" : "middleware";

  for (const statement of ast.body) {
    if (statement.type === "ExportDefaultDeclaration") return true;
    // A bare star can forward the named handler. Only the linked module
    // graph (build) or the loaded namespace (dev) can tell us if it does.
    if (
      statement.type === "ExportAllDeclaration" &&
      !statement.exported &&
      statement.exportKind !== "type"
    ) {
      return true;
    }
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
      const name = getAstName(specifier.exported);
      if (name === "default" || name === expectedExport) return true;
    }
  }

  return false;
}

// Turbopack expands star exports before reporting a missing handler.
// Only follow bare stars: neither regular imports nor a dependency's
// default export can supply the named handler through `export *`.
export async function validateMiddlewareStarExports(
  context: Rollup.PluginContext,
  id: string,
  filePath: string,
  isProxy: boolean,
): Promise<void> {
  const entry = context.getModuleInfo(id);
  const expected = isProxy ? "proxy" : "middleware";
  if (!entry?.exports.includes("*") || entry.exports.includes("default")) return;

  const pending = new Set([id]);
  for (const moduleId of pending) {
    const info = context.getModuleInfo(moduleId);
    // External and CommonJS exports are checked when the handler runs.
    if (!info || info.inputFormat === "cjs" || info.exports.includes(expected)) return;
    if (!info.exports.includes("*")) continue;
    if (info.code === null) return;
    const record = parseModuleRecord(info.code, scriptParserLanguage(moduleId) ?? "jsx");
    if (!record) return;
    for (const statement of record.staticExports) {
      const star = statement.entries[0];
      if (star?.importName.kind !== "AllButDefault" || star.isType || !star.moduleRequest) continue;
      const target = await context.resolve(star.moduleRequest.value, moduleId);
      if (!target || target.external) return;
      pending.add(target.id);
    }
  }
  throw createMiddlewareMissingExportBuildError(filePath, isProxy);
}

export function validateMiddlewareModuleExports(
  source: string,
  id: string,
  filePath: string,
  isProxy: boolean,
  isBuild = false,
): void {
  if (!hasValidMiddlewareModuleExport(source, id, isProxy)) {
    throw isBuild
      ? createMiddlewareMissingExportBuildError(filePath, isProxy)
      : createMiddlewareMissingExportError(filePath, isProxy);
  }
}
