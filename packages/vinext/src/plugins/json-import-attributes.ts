import fs from "node:fs";
import MagicString from "magic-string";
import type { ESTree, Plugin } from "vite";
import { stripViteModuleQuery } from "../utils/path.js";
import { VIRTUAL_MODULE_ID_RE } from "../utils/virtual-module.js";
import { parseProgram, scriptParserLanguage, stringLiteralValue, walkAst } from "./ast-utils.js";
import { magicStringTransformResult } from "./transform-result.js";

/**
 * vinext:json-import-attributes — honor `with { type: "json" }` (and the
 * legacy `assert { type: "json" }`) on imports whose target has no `.json`
 * extension.
 *
 * webpack and Turbopack pick the JSON parser from the attribute, so Next.js
 * builds `import data from "../data" with { type: "json" }` where `data` is an
 * extensionless JSON file (test/e2e/import-attributes and
 * test/e2e/import-assertion). Vite's JSON plugin keys on the `.json`
 * extension and Rolldown chooses a module type from the extension too, so the
 * file was parsed as JavaScript and the build failed with a PARSE_ERROR
 * (cloudflare/vinext#3757).
 *
 * The transform tags such a specifier with `?vinext-json` and drops the
 * attribute clause. resolveId resolves the base specifier from the importer
 * and returns a virtual id, and load serves the file as a JSON module: a
 * single default export holding the parsed value, the shape the JSON modules
 * spec gives it. `.json` targets are left to Vite.
 *
 * Turbopack also reads `with { type: "text" }` (a string of the file's
 * contents) and, under `experimental.turbopackImportTypeBytes`,
 * `with { type: "bytes" }` (a Uint8Array of them), whatever the file's
 * extension and ahead of its `turbopack.rules`
 * (turbopack/crates/turbopack/src/module_options/mod.rs:411-436, the
 * TextSourceTransform and BytesSourceTransform rules;
 * test/e2e/turbopack-import-with-type). Those take the same path with
 * `?vinext-text` and `?vinext-bytes`, `.json` targets included.
 */

type ImportAttributeType = "json" | "text" | "bytes";

const QUERY_RE = /\?vinext-(json|text|bytes)$/;
// oxlint-disable-next-line no-control-regex -- null byte prefix is intentional (Vite virtual module convention)
const VIRTUAL_RE = /^\u0000vinext-(json|text|bytes):/;
// Ends the virtual id, so it never ends with the file's own extension: Vite's
// JSON plugin, and the JavaScript transforms, select their modules by it and
// would reprocess a `.json` or `.js` file the attribute serves as a string.
const VIRTUAL_SUFFIX = ":vinext-import-attribute";

/**
 * Cheap gate before parsing: a `type: "json"`, `"text"` or `"bytes"`
 * attribute inside a `with` or `assert` object, static
 * (`with { type: "json" }`) or dynamic (`import(x, { with: { type: "json" } })`).
 * Over-matching costs one parse.
 */
const IMPORT_ATTRIBUTE_PRESCAN =
  /\b(?:with|assert)\s*:?\s*\{[^}]*\btype["']?\s*:\s*["'](?:json|text|bytes)["']/;

function propertyKeyName(node: ESTree.Node | null | undefined): string | null {
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  return stringLiteralValue(node);
}

function typeAttributeValue(attributes: readonly ESTree.ImportAttribute[]): string | null {
  for (const attribute of attributes) {
    if (propertyKeyName(attribute.key) === "type") return stringLiteralValue(attribute.value);
  }
  return null;
}

/** The `type` of `{ with: { type } }` or `{ assert: { type } }`. */
function importOptionsType(options: ESTree.Node | null | undefined): string | null {
  if (!options || options.type !== "ObjectExpression") return null;
  for (const property of options.properties) {
    if (property.type !== "Property" || property.computed) continue;
    const key = propertyKeyName(property.key);
    if (key !== "with" && key !== "assert") continue;
    const value = property.value;
    if (value.type !== "ObjectExpression") continue;
    for (const inner of value.properties) {
      if (inner.type === "Property" && !inner.computed && propertyKeyName(inner.key) === "type") {
        return stringLiteralValue(inner.value);
      }
    }
  }
  return null;
}

/** A specifier Vite already loads by its extension. */
const JSON_EXTENSION_RE = /\.json5?$/i;

/**
 * Whether the specifier needs the plugin: `.json` targets of a JSON import
 * are Vite's, a text or bytes import always does.
 */
function needsLoader(specifier: string, type: ImportAttributeType): boolean {
  if (specifier.includes("?")) return false;
  return type !== "json" || !JSON_EXTENSION_RE.test(specifier);
}

export function createJsonImportAttributesPlugin(
  options: {
    /** `experimental.turbopackImportTypeBytes`. */
    isBytesImportEnabled?: () => boolean;
  } = {},
): Plugin {
  const handledType = (type: string | null): ImportAttributeType | null => {
    if (type === "json" || type === "text") return type;
    if (type === "bytes" && options.isBytesImportEnabled?.() === true) return type;
    return null;
  };
  return {
    name: "vinext:json-import-attributes",
    enforce: "pre",

    transform: {
      filter: {
        id: { exclude: VIRTUAL_MODULE_ID_RE },
        code: IMPORT_ATTRIBUTE_PRESCAN,
      },
      handler(code, id) {
        const lang = scriptParserLanguage(id);
        if (!lang) return null;
        let ast: ESTree.Program;
        try {
          ast = parseProgram(code, { lang });
        } catch {
          return null;
        }

        const s = new MagicString(code);
        let changed = false;
        const rewriteSource = (source: ESTree.Node, type: ImportAttributeType): boolean => {
          const specifier = stringLiteralValue(source);
          if (specifier === null || !needsLoader(specifier, type)) return false;
          s.overwrite(source.start, source.end, JSON.stringify(`${specifier}?vinext-${type}`));
          return true;
        };

        for (const node of ast.body) {
          if (
            node.type !== "ImportDeclaration" &&
            node.type !== "ExportNamedDeclaration" &&
            node.type !== "ExportAllDeclaration"
          ) {
            continue;
          }
          const attributes = node.attributes ?? [];
          const type = handledType(typeAttributeValue(attributes));
          if (!node.source || attributes.length === 0 || type === null) continue;
          if (!rewriteSource(node.source, type)) continue;
          // The loaded module is JavaScript, so the attribute must not reach
          // the browser (dev) or a runtime that would enforce a JSON MIME type.
          const closeBrace = code.indexOf("}", attributes[attributes.length - 1]!.end);
          if (closeBrace !== -1) s.remove(node.source.end, closeBrace + 1);
          changed = true;
        }

        walkAst(ast, (node) => {
          if (node.type !== "ImportExpression") return;
          const type = handledType(importOptionsType(node.options));
          if (type === null) return;
          if (!rewriteSource(node.source, type)) return;
          s.remove(node.source.end, node.options!.end);
          changed = true;
        });

        return changed ? magicStringTransformResult(s) : null;
      },
    },

    resolveId: {
      filter: { id: QUERY_RE },
      async handler(source, importer) {
        const match = QUERY_RE.exec(source)!;
        const resolved = await this.resolve(source.slice(0, match.index), importer, {
          skipSelf: true,
        });
        if (!resolved || resolved.external) return resolved;
        return `\0vinext-${match[1]}:${stripViteModuleQuery(resolved.id)}${VIRTUAL_SUFFIX}`;
      },
    },

    load: {
      filter: { id: VIRTUAL_RE },
      handler(id) {
        const match = VIRTUAL_RE.exec(id)!;
        const type = match[1] as ImportAttributeType;
        const filePath = id.slice(match[0].length, -VIRTUAL_SUFFIX.length);
        this.addWatchFile(filePath);
        if (type === "text") {
          return {
            code: `export default ${JSON.stringify(fs.readFileSync(filePath, "utf8"))};\n`,
            moduleType: "js",
          };
        }
        if (type === "bytes") {
          const base64 = fs.readFileSync(filePath).toString("base64");
          return {
            code: `export default Uint8Array.from(atob(${JSON.stringify(base64)}), (c) => c.charCodeAt(0));\n`,
            moduleType: "js",
          };
        }
        let value: unknown;
        try {
          value = JSON.parse(fs.readFileSync(filePath, "utf8"));
        } catch (error) {
          return this.error(
            `[vinext] Could not load ${filePath} as JSON (imported with type: "json"): ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
        return { code: `export default ${JSON.stringify(value)};\n`, moduleType: "js" };
      },
    },
  };
}
