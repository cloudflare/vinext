import type { ESTree } from "vite";
import { parseViteConfig } from "../init-cloudflare.js";

/**
 * Whether a Vite config's source calls `exportName` from the package `source`,
 * through any of the ways a config reaches it:
 *
 * - `import { cloudflare } from "pkg"` / `import { cloudflare as cf } from "pkg"`
 * - `import * as Pkg from "pkg"` (or a default import) and `Pkg.cloudflare()`
 * - `const { cloudflare } = require("pkg")`, `const Pkg = require("pkg")`
 * - `require("pkg").cloudflare()`
 *
 * It reads the config's AST (the parser `vinext init` uses to edit configs),
 * so comments, strings and type-only imports never count, and a local
 * function that only shares the export's name is not the plugin.
 */
export function viteConfigSourceCallsPluginExport(
  filePath: string,
  code: string,
  source: string,
  exportName: string,
): boolean {
  const program = parseViteConfig(filePath, code);
  const directBindings = new Set<string>();
  const namespaceBindings = new Set<string>();

  for (const statement of program.body) {
    if (
      statement.type === "ImportDeclaration" &&
      statement.importKind !== "type" &&
      statement.source.value === source
    ) {
      for (const specifier of statement.specifiers) {
        if (specifier.type === "ImportSpecifier") {
          if (specifier.importKind !== "type" && importedName(specifier) === exportName) {
            directBindings.add(specifier.local.name);
          }
        } else {
          namespaceBindings.add(specifier.local.name);
        }
      }
    }
  }

  const isRequireOfSource = (node: ESTree.Node | null | undefined): boolean =>
    node?.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "require" &&
    node.arguments[0]?.type === "Literal" &&
    node.arguments[0].value === source;

  const isExportMember = (node: ESTree.Node): node is ESTree.MemberExpression =>
    node.type === "MemberExpression" &&
    (node.computed
      ? node.property.type === "Literal" && node.property.value === exportName
      : node.property.type === "Identifier" && node.property.name === exportName);

  let calls = false;
  visit(program, (node) => {
    if (node.type === "VariableDeclarator" && isRequireOfSource(node.init)) {
      if (node.id.type === "Identifier") namespaceBindings.add(node.id.name);
      if (node.id.type === "ObjectPattern") {
        for (const property of node.id.properties) {
          if (
            property.type === "Property" &&
            !property.computed &&
            property.key.type === "Identifier" &&
            property.key.name === exportName &&
            property.value.type === "Identifier"
          ) {
            directBindings.add(property.value.name);
          }
        }
      }
    }
  });
  visit(program, (node) => {
    if (calls || node.type !== "CallExpression") return;
    const callee = node.callee;
    if (callee.type === "Identifier") {
      calls = directBindings.has(callee.name);
    } else if (isExportMember(callee)) {
      calls =
        (callee.object.type === "Identifier" && namespaceBindings.has(callee.object.name)) ||
        isRequireOfSource(callee.object);
    }
  });
  return calls;
}

function importedName(specifier: ESTree.ImportSpecifier): string {
  return specifier.imported.type === "Identifier"
    ? specifier.imported.name
    : String(specifier.imported.value);
}

function visit(node: unknown, callback: (node: ESTree.Node) => void): void {
  if (Array.isArray(node)) {
    for (const child of node) visit(child, callback);
    return;
  }
  if (!node || typeof node !== "object") return;
  if (typeof (node as { type?: unknown }).type === "string") callback(node as ESTree.Node);
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || !value || typeof value !== "object") continue;
    visit(value, callback);
  }
}
