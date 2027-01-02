import {
  createMiddlewareMissingExportBuildError,
  createMiddlewareMissingExportError,
} from "../server/middleware-runtime.js";
import { getAstName, parseProgram, scriptParserLanguage } from "./ast-utils.js";

export function hasValidMiddlewareModuleExport(
  source: string,
  id: string,
  isProxy: boolean,
): boolean {
  // Match Next.js's validateMiddlewareProxyExports static analysis: this
  // verifies that the expected export name exists, not that its value is
  // callable. The shared runtime validation remains authoritative for values
  // such as `export const proxy = 1` and re-exports from another module.
  // As there, a module that doesn't parse (syntax only a Babel config
  // understands, or a syntax error its own transform reports) isn't checked.
  let ast: ReturnType<typeof parseProgram>;
  try {
    ast = parseProgram(source, { lang: scriptParserLanguage(id) ?? "jsx" });
  } catch {
    return true;
  }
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
