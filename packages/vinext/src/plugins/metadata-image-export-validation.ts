import { transformWithOxc } from "vite";
import { hasRuntimeExportedNameInProgram } from "../build/report.js";
import { createMetadataImageHandlerError } from "../server/metadata-image-route.js";
import { parseProgram, scriptParserLanguage } from "./ast-utils.js";

export async function validateMetadataImageDefaultExport(
  code: string,
  id: string,
  sourcePath: string,
): Promise<void> {
  const lang = scriptParserLanguage(id) ?? "jsx";
  let hasDefaultExport: boolean;
  try {
    const program = parseProgram(code, { lang, astType: "ts" });
    const isEsm =
      /\.m[jt]s$/i.test(id) ||
      program.body.some((node) => {
        if (node.type === "ImportDeclaration") {
          // Type-only imports can appear alongside CommonJS exports. An empty
          // import list still loads the dependency for its side effects.
          return (
            node.importKind !== "type" &&
            (node.specifiers.length === 0 ||
              node.specifiers.some(
                (specifier) =>
                  specifier.type !== "ImportSpecifier" || specifier.importKind !== "type",
              ))
          );
        }
        return (
          node.type === "ExportNamedDeclaration" ||
          node.type === "ExportDefaultDeclaration" ||
          node.type === "ExportAllDeclaration"
        );
      });
    // The default of a possible CommonJS module is checked at request time.
    if (!isEsm) return;

    hasDefaultExport = hasRuntimeExportedNameInProgram(program, "default");
    if (hasDefaultExport && (lang === "ts" || lang === "tsx")) {
      // An alias of a local type can look like a value export in the source AST.
      const { code: javascript } = await transformWithOxc(code, id, { lang, sourcemap: false });
      hasDefaultExport = hasRuntimeExportedNameInProgram(
        parseProgram(javascript, { lang: "jsx" }),
        "default",
      );
    }
  } catch {
    // Let the bundler or the module's transform report source syntax it handles.
    return;
  }

  if (!hasDefaultExport) {
    throw createMetadataImageHandlerError(sourcePath);
  }
}
