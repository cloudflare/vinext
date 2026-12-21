import MagicString from "magic-string";
import fs from "node:fs";
import path from "pathslash";
import type { ESTree, Plugin } from "vite";
import {
  getAstName,
  parseProgram,
  SCRIPT_MODULE_ID_RE,
  scriptParserLanguage,
} from "./ast-utils.js";
import { magicStringTransformResult } from "./transform-result.js";
import { canonicalizeFilePath, stripViteModuleQuery } from "../utils/path.js";

type ImportType = "text" | "bytes";

const IMPORT_TYPE_PARAM = "vinext-import-type";
// The transform appends the marker last, so only a marker at the very end is
// one: a marker-like query earlier in the specifier is the specifier's own.
const IMPORT_TYPE_PARAM_RE = new RegExp(`[?&]${IMPORT_TYPE_PARAM}=(text|bytes)$`);
const VIRTUAL_PREFIX = "\0vinext-import-type:";
// The type goes last: an id that ends in the file's extension would be claimed
// by extension-based plugins (Vite's JSON plugin for `data.json` as text).
// oxlint-disable-next-line no-control-regex -- null byte prefix is intentional (Vite virtual module convention)
const VIRTUAL_ID_RE = /^\u0000vinext-import-type:(.+):(text|bytes)$/;
// A comment, written so that each comment matches one way only (no
// backtracking): `/* ... */` up to its first `*/`, or `//` up to the next
// ECMAScript line terminator (LF, CR, U+2028 or U+2029).
const COMMENT = String.raw`/\*[^*]*\*+(?:[^/*][^*]*\*+)*/|//[^\n\r\u2028\u2029]*[\n\r\u2028\u2029]`;
// Whitespace and comments, which may sit between any two tokens.
const TRIVIA = String.raw`(?:\s|${COMMENT})*`;
// A whole string literal, so a `}` inside one doesn't end the clause.
const STRING = String.raw`"(?:[^"\\\r\n]|\\[\s\S])*"|'(?:[^'\\\r\n]|\\[\s\S])*'`;
// Cheap gate, so only modules that match are parsed: a `with { ... }` clause
// holding a string literal that spells `text` or `bytes`, or holds an escape
// (`"te\u0078t"`, `"ty\u0070e"`), after any other attributes and comments. A
// bare `type: "text"` isn't enough: React DOM's server renderers have such
// object literals, and parsing them costs build time. The gate errs on the
// side of matching (it ignores which key a string belongs to): the parser,
// which cooks escapes, decides.
const IMPORT_TYPE_PRESCAN = new RegExp(
  String.raw`\bwith${TRIVIA}\{(?:[^}"'/]|${STRING}|${COMMENT})*?["'](?:text|bytes|[^"'\r\n]*\\)`,
);
// Vite and Turbopack treat a module whose file name has no extension as
// JavaScript. A dotfile (`.route`) has none either, as for `path.extname`.
const EXTENSIONLESS_MODULE_ID_RE = /(?:^|\/)\.?[^/.?#]+(?:[?#].*)?$/;
// Vite leaves `data:` specifiers to the runtime (its dev import analysis and
// module runner skip them), so a data URI imported with a type attribute
// becomes this prefix and the URI base64url-encoded, which only this plugin
// resolves. Encoded, the URI's own `?`, `&` and `%` escapes can't be taken
// for the marker, and they survive the dev server's URLs.
const DATA_URI_RE = /^\s*data:/i;
const DATA_URI_SPECIFIER_PREFIX = "vinext-import-type-data:";
const VIRTUAL_DATA_URI_PREFIX = "data:";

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

        // Import attributes only apply to static imports and re-exports, which
        // sit at the top level. Turbopack ignores them on dynamic `import()`
        // (`EsmAsyncAssetReference` resolves it as a plain `DynamicImport`).
        for (const node of program.body) {
          if (
            node.type !== "ImportDeclaration" &&
            node.type !== "ExportNamedDeclaration" &&
            node.type !== "ExportAllDeclaration"
          ) {
            continue;
          }
          if (!node.source) continue;
          if (node.type === "ImportDeclaration" && node.importKind === "type") continue;
          if (node.type !== "ImportDeclaration" && node.exportKind === "type") continue;
          const type = staticAttributeType(node.attributes);
          if (!supported(type)) continue;
          // Only the attribute clause (and a semicolon) follows the source.
          output ??= new MagicString(code);
          // Turbopack reads data URIs as sources (`parse_data_uris` in
          // `apply_esm_specific_options`), and the attribute applies to them.
          const specifier = DATA_URI_RE.test(node.source.value)
            ? `${DATA_URI_SPECIFIER_PREFIX}${Buffer.from(node.source.value.trim()).toString("base64url")}`
            : node.source.value;
          output.overwrite(
            node.source.start,
            node.end,
            `${JSON.stringify(withImportTypeParam(specifier, type))};`,
          );
        }

        return output ? magicStringTransformResult(output) : null;
      },
    },

    resolveId: {
      filter: { id: IMPORT_TYPE_PARAM_RE },
      async handler(source, importer, options) {
        const match = IMPORT_TYPE_PARAM_RE.exec(source);
        if (!match) return null;
        const type = match[1] as ImportType;
        const request = source.slice(0, match.index);

        if (request.startsWith(DATA_URI_SPECIFIER_PREFIX)) {
          const encoded = request.slice(DATA_URI_SPECIFIER_PREFIX.length);
          // Only a data URI is read this way: never a URL to fetch.
          if (!DATA_URI_RE.test(decodeBase64Url(encoded))) {
            return this.error(
              `[vinext] "${request}" imported with { type: "${type}" } is not an encoded data URI.`,
            );
          }
          return `${VIRTUAL_PREFIX}${VIRTUAL_DATA_URI_PREFIX}${encoded}:${type}`;
        }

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
      async handler(id) {
        const match = VIRTUAL_ID_RE.exec(id);
        if (!match) return null;
        const source = match[1];
        const type = match[2] as ImportType;
        let bytes: Buffer;
        if (source.startsWith(VIRTUAL_DATA_URI_PREFIX)) {
          const dataUri = decodeBase64Url(source.slice(VIRTUAL_DATA_URI_PREFIX.length));
          if (!DATA_URI_RE.test(dataUri)) {
            return this.error(`[vinext] "${id}" does not hold a data URI.`);
          }
          // fetch() decodes data URIs (base64 and percent-encoded).
          try {
            bytes = Buffer.from(await (await fetch(dataUri)).arrayBuffer());
          } catch (error) {
            return this.error(
              `[vinext] Could not read the data URI imported with { type: "${type}" }: ${String(error)}`,
            );
          }
        } else {
          // Editing the file in dev invalidates its importers.
          this.addWatchFile(source);
          bytes = fs.readFileSync(source);
        }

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

function withImportTypeParam(specifier: string, type: ImportType): string {
  return `${specifier}${specifier.includes("?") ? "&" : "?"}${IMPORT_TYPE_PARAM}=${type}`;
}

function decodeBase64Url(encoded: string): string {
  return Buffer.from(encoded, "base64url").toString();
}
