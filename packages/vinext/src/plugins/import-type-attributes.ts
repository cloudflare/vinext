import MagicString from "magic-string";
import fs from "node:fs";
import path from "pathslash";
import type { ESTree, Plugin } from "vite";
import {
  getAstName,
  parseProgram,
  SCRIPT_MODULE_ID_RE,
  scriptParserLanguage,
  staticStringValue,
  unwrapExpression,
  walkAst,
} from "./ast-utils.js";
import { magicStringTransformResult } from "./transform-result.js";
import { canonicalizeFilePath, stripViteModuleQuery } from "../utils/path.js";

type ImportType = "text" | "bytes";

const IMPORT_TYPE_PARAM = "vinext-import-type";
const IMPORT_TYPE_PARAM_RE = new RegExp(`[?&]${IMPORT_TYPE_PARAM}=(text|bytes)(?=&|$)`);
const VIRTUAL_PREFIX = "\0vinext-import-type:";
// The type goes last: an id that ends in the file's extension would be claimed
// by extension-based plugins (Vite's JSON plugin for `data.json` as text).
// oxlint-disable-next-line no-control-regex -- null byte prefix is intentional (Vite virtual module convention)
const VIRTUAL_ID_RE = /^\u0000vinext-import-type:(.+):(text|bytes)$/;
// Whitespace and comments, which may sit between any two tokens.
const TRIVIA = String.raw`(?:\s|/\*[\s\S]*?\*/|//[^\n]*)*`;
// Cheap gate, so only modules that match are parsed: a `with { ... }` clause
// (or a dynamic import's `with: { ... }` option) holding `type: "text"` or
// `type: "bytes"`. A bare `type: "text"` isn't enough: React DOM's server
// renderers have such object literals, and parsing them costs build time.
// The gate errs on the side of matching: the parser decides.
const IMPORT_TYPE_PRESCAN = new RegExp(
  String.raw`\bwith["']?${TRIVIA}:?${TRIVIA}\{(?:[^}/]|/\*[\s\S]*?\*/|//[^\n]*|/)*\btype["']?${TRIVIA}:${TRIVIA}["'\`](?:text|bytes)["'\`]`,
);
// Vite and Turbopack treat a module whose file name has no extension as
// JavaScript.
const EXTENSIONLESS_MODULE_ID_RE = /(?:^|\/)[^/.?#]+(?:[?#].*)?$/;

/**
 * vinext:import-type-attributes — `with { type: "text" }` and
 * `with { type: "bytes" }` imports.
 *
 * Turbopack gives `import t from "./file" with { type: "text" }` the file as a
 * string and, with `experimental.turbopackImportTypeBytes`,
 * `with { type: "bytes" }` the file as a `Uint8Array`, whatever the file's
 * extension. Its rules for these attributes come before every other module
 * rule, so the file is never parsed or executed as JavaScript.
 *
 * Vite and Rolldown pick a loader from the file extension and don't pass
 * import attributes to `resolveId`, so this pre-transform moves the attribute
 * into the specifier (`?vinext-import-type=text`) and drops the attribute
 * clause. `resolveId` then maps the specifier to a virtual id of its own,
 * one per file and type, so the same file imported with different
 * attributes yields distinct modules, and `load` reads the file.
 */
export function createImportTypeAttributesPlugin(isBytesEnabled: () => boolean): Plugin {
  return {
    name: "vinext:import-type-attributes",
    enforce: "pre",

    transform: {
      filter: { id: [SCRIPT_MODULE_ID_RE, EXTENSIONLESS_MODULE_ID_RE], code: IMPORT_TYPE_PRESCAN },
      handler(code, id) {
        const lang =
          scriptParserLanguage(id) ?? (EXTENSIONLESS_MODULE_ID_RE.test(id) ? "js" : null);
        if (!lang) return null;
        let program: ESTree.Program;
        try {
          program = parseProgram(code, { lang });
        } catch {
          // Invalid code fails with a better error in the module's own
          // transform; there is nothing to rewrite here.
          return null;
        }

        const bytesEnabled = isBytesEnabled();
        const supported = (type: string | null): type is ImportType =>
          type === "text" || (type === "bytes" && bytesEnabled);
        let output: MagicString | null = null;

        walkAst(program, (node) => {
          if (
            (node.type === "ImportDeclaration" ||
              node.type === "ExportNamedDeclaration" ||
              node.type === "ExportAllDeclaration") &&
            node.source
          ) {
            if (node.type === "ImportDeclaration" && node.importKind === "type") return false;
            if (node.type !== "ImportDeclaration" && node.exportKind === "type") return false;
            const type = staticAttributeType(node.attributes);
            if (!supported(type)) return false;
            // Only the attribute clause (and a semicolon) follows the source.
            output ??= new MagicString(code);
            output.overwrite(
              node.source.start,
              node.end,
              `${JSON.stringify(withImportTypeParam(node.source.value, type))};`,
            );
            return false;
          }

          if (node.type === "ImportExpression") {
            const specifier = staticStringValue(unwrapExpression(node.source));
            if (specifier === null || !node.options) return;
            const type = dynamicImportType(node.options);
            if (!supported(type)) return;
            output ??= new MagicString(code);
            output.overwrite(
              node.source.start,
              node.source.end,
              JSON.stringify(withImportTypeParam(specifier, type)),
            );
            // Drop the options argument: a runtime that sees an unknown
            // `type` attribute rejects the import.
            output.remove(node.source.end, node.end - 1);
            return false;
          }
        });

        return output ? magicStringTransformResult(output) : null;
      },
    },

    resolveId: {
      filter: { id: IMPORT_TYPE_PARAM_RE },
      async handler(source, importer, options) {
        const match = IMPORT_TYPE_PARAM_RE.exec(source);
        if (!match) return null;
        const type = match[1] as ImportType;
        const request = withoutImportTypeParam(source);

        // Turbopack resolves these requests without extensions
        // (`turbopack-resolve/src/ecmascript.rs` clears them for
        // `ImportWithType`), so `./payload` never finds `payload.js`, nor
        // `./dir` its index file. A relative request names the file itself.
        const importerPath = importer ? stripViteModuleQuery(importer) : "";
        if (/^\.\.?(?:\/|$)/.test(request) && path.isAbsolute(importerPath)) {
          const filePath = path.resolve(path.dirname(importerPath), stripViteModuleQuery(request));
          if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
            return this.error(
              `[vinext] Could not resolve "${request}" imported with { type: "${type}" } from "${importerPath}": no file at "${filePath}". Imports with a type attribute name the file exactly, extension included.`,
            );
          }
          return `${VIRTUAL_PREFIX}${canonicalizeFilePath(filePath)}:${type}`;
        }

        const resolved = await this.resolve(request, importer, { ...options, skipSelf: true });
        if (!resolved) return null;

        const filePath = stripViteModuleQuery(resolved.id);
        if (!path.isAbsolute(filePath) || !fs.existsSync(filePath)) {
          return this.error(
            `[vinext] Could not read "${request}" imported with { type: "${type}" }: it resolved to "${resolved.id}", which is not a file.`,
          );
        }
        return `${VIRTUAL_PREFIX}${filePath}:${type}`;
      },
    },

    load: {
      filter: { id: VIRTUAL_ID_RE },
      handler(id) {
        const match = VIRTUAL_ID_RE.exec(id);
        if (!match) return null;
        const filePath = match[1];
        const type = match[2] as ImportType;
        // Editing the file in dev invalidates its importers.
        this.addWatchFile(filePath);
        const bytes = fs.readFileSync(filePath);

        if (type === "text") {
          // Turbopack rejects invalid UTF-8 and keeps a byte order mark.
          const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
          return `export default ${JSON.stringify(text)};\n`;
        }
        // atob() exists in Node.js, browsers and workerd.
        return [
          `const base64 = ${JSON.stringify(bytes.toString("base64"))};`,
          `export default Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));`,
          "",
        ].join("\n");
      },
    },
  };
}

function staticAttributeType(attributes: readonly ESTree.ImportAttribute[]): string | null {
  for (const attribute of attributes) {
    if (getAstName(attribute.key) === "type") return attribute.value.value;
  }
  return null;
}

/** The `type` of `import(specifier, { with: { type: "..." } })`, when static. */
function dynamicImportType(options: ESTree.Expression): string | null {
  const optionsObject = unwrapExpression(options);
  if (optionsObject?.type !== "ObjectExpression") return null;
  const withObject = unwrapExpression(staticPropertyValue(optionsObject, "with"));
  if (withObject?.type !== "ObjectExpression") return null;
  return staticStringValue(unwrapExpression(staticPropertyValue(withObject, "type")));
}

function staticPropertyValue(object: ESTree.ObjectExpression, name: string): ESTree.Node | null {
  for (const property of object.properties) {
    if (property.type !== "Property" || property.computed) continue;
    if (getAstName(property.key) === name) return property.value;
  }
  return null;
}

function withImportTypeParam(specifier: string, type: ImportType): string {
  return `${specifier}${specifier.includes("?") ? "&" : "?"}${IMPORT_TYPE_PARAM}=${type}`;
}

function withoutImportTypeParam(specifier: string): string {
  const queryIndex = specifier.indexOf("?");
  if (queryIndex === -1) return specifier;
  const query = specifier
    .slice(queryIndex + 1)
    .split("&")
    .filter((part) => !part.startsWith(`${IMPORT_TYPE_PARAM}=`));
  const base = specifier.slice(0, queryIndex);
  return query.length > 0 ? `${base}?${query.join("&")}` : base;
}
