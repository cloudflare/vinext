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
 */

const JSON_QUERY = "?vinext-json";
const JSON_QUERY_RE = /\?vinext-json$/;
const VIRTUAL_PREFIX = "\0vinext-json:";
// oxlint-disable-next-line no-control-regex -- null byte prefix is intentional (Vite virtual module convention)
const VIRTUAL_RE = /^\u0000vinext-json:/;

/**
 * Cheap gate before parsing: a `type: "json"` attribute inside a `with` or
 * `assert` object, static (`with { type: "json" }`) or dynamic
 * (`import(x, { with: { type: "json" } })`). Over-matching costs one parse.
 */
const JSON_ATTRIBUTE_PRESCAN = /\b(?:with|assert)\s*:?\s*\{[^}]*\btype["']?\s*:\s*["']json["']/;

function propertyKeyName(node: ESTree.Node | null | undefined): string | null {
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  return stringLiteralValue(node);
}

function isJsonTypeAttribute(attributes: readonly ESTree.ImportAttribute[]): boolean {
  return attributes.some(
    (attribute) =>
      propertyKeyName(attribute.key) === "type" && stringLiteralValue(attribute.value) === "json",
  );
}

/** `{ with: { type: "json" } }` or `{ assert: { type: "json" } }`. */
function isJsonImportOptions(options: ESTree.Node | null | undefined): boolean {
  if (!options || options.type !== "ObjectExpression") return false;
  return options.properties.some((property) => {
    if (property.type !== "Property" || property.computed) return false;
    const key = propertyKeyName(property.key);
    if (key !== "with" && key !== "assert") return false;
    const value = property.value;
    if (value.type !== "ObjectExpression") return false;
    return value.properties.some(
      (inner) =>
        inner.type === "Property" &&
        !inner.computed &&
        propertyKeyName(inner.key) === "type" &&
        stringLiteralValue(inner.value) === "json",
    );
  });
}

/** A specifier Vite already loads by its extension. */
const JSON_EXTENSION_RE = /\.json5?$/i;

/** Whether the specifier needs the plugin: `.json` targets are Vite's. */
function needsJsonLoader(specifier: string): boolean {
  return !specifier.includes("?") && !JSON_EXTENSION_RE.test(specifier);
}

export function createJsonImportAttributesPlugin(): Plugin {
  return {
    name: "vinext:json-import-attributes",
    enforce: "pre",

    transform: {
      filter: {
        id: { exclude: VIRTUAL_MODULE_ID_RE },
        code: JSON_ATTRIBUTE_PRESCAN,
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
        const rewriteSource = (source: ESTree.Node): boolean => {
          const specifier = stringLiteralValue(source);
          if (specifier === null || !needsJsonLoader(specifier)) return false;
          s.overwrite(source.start, source.end, JSON.stringify(specifier + JSON_QUERY));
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
          if (!node.source || attributes.length === 0 || !isJsonTypeAttribute(attributes)) {
            continue;
          }
          if (!rewriteSource(node.source)) continue;
          // The loaded module is JavaScript, so the attribute must not reach
          // the browser (dev) or a runtime that would enforce a JSON MIME type.
          const closeBrace = code.indexOf("}", attributes[attributes.length - 1]!.end);
          if (closeBrace !== -1) s.remove(node.source.end, closeBrace + 1);
          changed = true;
        }

        walkAst(ast, (node) => {
          if (node.type !== "ImportExpression") return;
          if (!isJsonImportOptions(node.options)) return;
          if (!rewriteSource(node.source)) return;
          s.remove(node.source.end, node.options!.end);
          changed = true;
        });

        return changed ? magicStringTransformResult(s) : null;
      },
    },

    resolveId: {
      filter: { id: JSON_QUERY_RE },
      async handler(source, importer) {
        const resolved = await this.resolve(source.slice(0, -JSON_QUERY.length), importer, {
          skipSelf: true,
        });
        if (!resolved || resolved.external) return resolved;
        return VIRTUAL_PREFIX + stripViteModuleQuery(resolved.id);
      },
    },

    load: {
      filter: { id: VIRTUAL_RE },
      handler(id) {
        const filePath = id.slice(VIRTUAL_PREFIX.length);
        this.addWatchFile(filePath);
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
