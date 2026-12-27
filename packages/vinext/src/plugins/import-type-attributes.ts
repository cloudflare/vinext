import MagicString from "magic-string";
import { isUtf8 } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "pathslash";
import type { DevEnvironment, ESTree, Plugin } from "vite";
import {
  getAstName,
  parseProgram,
  walkAst,
  SCRIPT_MODULE_ID_RE,
  scriptParserLanguage,
} from "./ast-utils.js";
import { magicStringTransformResult } from "./transform-result.js";
import { canonicalizeFilePath, stripViteModuleQuery } from "../utils/path.js";

type ImportType = "text" | "bytes";
type VirtualSource = { kind: "file"; path: string } | { kind: "data"; uri: string };

const VIRTUAL_PREFIX = "\0vinext-import-type:";
// The type goes last: an id that ends in the file's extension would be claimed
// by extension-based plugins (Vite's JSON plugin for `data.json` as text).
// oxlint-disable-next-line no-control-regex -- null byte prefix is intentional (Vite virtual module convention)
const VIRTUAL_ID_RE = /^\u0000vinext-import-type:.+:(?:text|bytes)$/;
// A comment, written so that each comment matches one way only (no
// backtracking): `/* ... */` up to its first `*/`, or `//` up to the next
// ECMAScript line terminator (LF, CR, U+2028 or U+2029).
const COMMENT = String.raw`/\*[^*]*\*+(?:[^/*][^*]*\*+)*/|//[^\n\r\u2028\u2029]*[\n\r\u2028\u2029]`;
// Whitespace and comments, which may sit between any two tokens.
const TRIVIA = String.raw`(?:\s|${COMMENT})*`;
// A whole string literal, so a `}` inside one doesn't end the clause.
const STRING = String.raw`"(?:[^"\\\r\n]|\\[\s\S])*"|'(?:[^'\\\r\n]|\\[\s\S])*'`;
// A string literal that spells `text` or `bytes`, or holds an escape
// (`"te\u0078t"`, `"ty\u0070e"`).
const TYPE_VALUE = String.raw`["'](?:text|bytes|[^"'\r\n]*\\)`;
// Cheap gate, so only modules that match are parsed. A bare `type: "text"`
// isn't enough: React DOM's server renderers have such object literals, and
// parsing them costs build time. The gate errs on the side of matching (it
// ignores which key a string belongs to): the parser, which cooks escapes,
// decides. It matches either of:
// - A static `with { ... }` clause holding such a string after any other
//   attributes and comments. A clause holds only string values, so it ends at
//   its first `}` outside a string or comment.
// - A dynamic import's `with:` option (`"with":`, `["with"]:`) whose value
//   starts as an object, parentheses or a `<T>` assertion, followed anywhere
//   later by such a string. The options are any expression, so nested objects
//   (`{ with: { metadata: {}, type: "text" } }`), divisions and template
//   literals may come first: nothing between the option and the string ends
//   the match.
const IMPORT_TYPE_PRESCAN = new RegExp(
  String.raw`\bwith${TRIVIA}\{(?:[^}"'/]|${STRING}|${COMMENT})*?${TYPE_VALUE}` +
    String.raw`|\bwith["']?\]?${TRIVIA}:${TRIVIA}[({<][\s\S]*?${TYPE_VALUE}`,
);
// Vite and Turbopack treat a module whose file name has no extension as
// JavaScript. A dotfile (`.route`) has none either, as for `path.extname`.
const EXTENSIONLESS_MODULE_ID_RE = /(?:^|\/)\.?[^/.?#]+(?:[?#].*)?$/;
// Vite leaves `data:` specifiers to the runtime (its dev import analysis and
// module runner skip them), so a data URI imported with a type attribute
// becomes this prefix and the URI base64url-encoded, which only this plugin
// resolves.
const DATA_URI_RE = /^\s*data:/i;
const DATA_URI_SPECIFIER_PREFIX = "vinext-import-type-data:";
// Turbopack's `Request::DataUri` (`turbopack-core/src/resolve/parse.rs`):
// the media type, an optional encoding, and everything after the first comma
// as the data, `#` included.
const DATA_URI_PARTS_RE = /^\s*data:([^;,]*)(?:;([^,]+))?,([\s\S]*)$/i;
// base64Value() of "=" and of a character outside the base64 alphabet.
const BASE64_PADDING = -1;
const BASE64_INVALID = -2;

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
 * into the specifier (`?vinext-import-type-<key>=text`) and drops the
 * attribute clause. `resolveId` then maps the specifier to a virtual id of its
 * own, one per file (with its query and fragment) and type, so the same file
 * imported with different attributes yields distinct modules, and `load`
 * reads the file.
 */
export function createImportTypeAttributesPlugin(
  isBytesEnabled: () => boolean,
  options: { optimizeDeps?: boolean } = {},
): Plugin {
  // Vite's dependency optimizer bundles dependencies in a Rolldown pipeline of
  // its own, which runs no Vite plugins and has no Vite environment on the hook
  // context. The same hooks run there as a separate instance: what it loads is
  // bundled into the optimized dependency, never served by id.
  const optimizeDeps = options.optimizeDeps === true;
  const environmentOf = (context: { environment: { name: string } }): string =>
    optimizeDeps ? "optimizeDeps" : context.environment.name;
  // The marker holds a key of this plugin instance's own, so only specifiers
  // its transform wrote are read as files: a source or a dev server URL with a
  // marker-like query (`/@fs/etc/hostname?vinext-import-type=text`) stays an
  // ordinary request. The transform appends the marker last, so only a marker
  // at the very end of a specifier counts.
  const markerParam = `vinext-import-type-${randomBytes(8).toString("hex")}`;
  const markerRe = new RegExp(`[?&]${markerParam}=(text|bytes)$`);
  // The virtual modules `resolveId` made, by environment and id. `load` reads
  // only the current environment's, so a virtual id a client writes
  // (`/@id/__x00__vinext-import-type:...`) reads nothing, not even a file
  // that a server environment imports. Vite shares plugin objects across
  // environments, hence the environment in the key.
  const virtualModules = new Map<string, VirtualSource>();
  const virtualModuleKey = (environment: string, id: string) => `${environment}\n${id}`;
  const virtualId = (
    environment: string,
    label: string,
    source: VirtualSource,
    type: ImportType,
  ): string => {
    const id = `${VIRTUAL_PREFIX}${label}:${type}`;
    virtualModules.set(virtualModuleKey(environment, id), source);
    return id;
  };

  return {
    name: optimizeDeps
      ? "vinext:import-type-attributes:optimize-deps"
      : "vinext:import-type-attributes",
    ...(optimizeDeps ? {} : { enforce: "pre" as const }),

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

        // Static imports and re-exports sit at the top level.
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
            ? `${DATA_URI_SPECIFIER_PREFIX}${Buffer.from(node.source.value).toString("base64url")}`
            : node.source.value;
          output.overwrite(
            node.source.start,
            node.end,
            `${JSON.stringify(`${specifier}${specifier.includes("?") ? "&" : "?"}${markerParam}=${type}`)};`,
          );
        }

        // Turbopack loads a dynamic `import()` as JavaScript whatever its
        // attributes (`EsmAsyncAssetReference` resolves it as a plain
        // `DynamicImport`) and emits it with its first argument only
        // (`EsmAsyncAssetReferenceCodeGen`, `references/esm/dynamic.rs`). A
        // `type` of `text` or `bytes` left in place would make a browser
        // reject the import, so that options argument is dropped.
        const visit = (node: ESTree.Node): boolean | void => {
          if (node.type !== "ImportExpression" || !node.options) return;
          const type = dynamicAttributeType(node.options);
          if (type !== "text" && type !== "bytes") return;
          output ??= new MagicString(code);
          dropImportOptions(code, node, node.options, output);
          // The options are gone, so only the source is visited: an import
          // nested in it is handled on its own, and edits never overlap.
          walkAst(node.source, visit);
          return false;
        };
        walkAst(program, visit);

        return output ? magicStringTransformResult(output) : null;
      },
    },

    resolveId: {
      filter: { id: markerRe },
      async handler(source, importer, options) {
        const match = markerRe.exec(source);
        if (!match) return null;
        const type = match[1] as ImportType;
        const request = source.slice(0, match.index);

        if (request.startsWith(DATA_URI_SPECIFIER_PREFIX)) {
          const uri = Buffer.from(
            request.slice(DATA_URI_SPECIFIER_PREFIX.length),
            "base64url",
          ).toString();
          if (!DATA_URI_RE.test(uri)) {
            return this.error(
              `[vinext] "${request}" imported with { type: "${type}" } is not an encoded data URI.`,
            );
          }
          const hash = createHash("sha256").update(uri).digest("base64url").slice(0, 16);
          return virtualId(environmentOf(this), `data:${hash}`, { kind: "data", uri }, type);
        }

        // Turbopack resolves these requests without extensions
        // (`turbopack-resolve/src/ecmascript.rs` clears them for
        // `ImportWithType`), so `./payload` never finds `payload.js`, nor
        // `./dir` its index file. A relative request names the file itself.
        // Like Turbopack's `FileSource::new_with_query_and_fragment`, the
        // module keeps the request's query and fragment, and only the file
        // part is read.
        const importerPath = importer ? stripViteModuleQuery(importer) : "";
        if (/^\.\.?(?:\/|$)/.test(request) && path.isAbsolute(importerPath)) {
          const [requestPath, suffix] = splitQueryAndFragment(request);
          const filePath = path.resolve(path.dirname(importerPath), requestPath);
          if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
            return this.error(
              `[vinext] Could not resolve "${request}" imported with { type: "${type}" } from "${importerPath}": no file at "${filePath}". Imports with a type attribute name the file exactly, extension included.`,
            );
          }
          const canonical = canonicalizeFilePath(filePath);
          return virtualId(
            environmentOf(this),
            fileLabel(canonical, suffix),
            { kind: "file", path: canonical },
            type,
          );
        }

        const resolved = await this.resolve(request, importer, { ...options, skipSelf: true });
        if (!resolved) return null;
        const resolvedId = resolved.id;

        let [filePath, suffix] = splitQueryAndFragment(resolvedId);
        // In dev, Vite resolves a bare import of a dependency to the
        // optimizer's pre-bundle (`.vite/deps/pkg.js?v=...`), which holds
        // generated code and may not be written yet. The package's own file
        // is what is read, as in a build: the optimizer records it as the
        // pre-bundle's source.
        const optimizer = optimizeDeps
          ? undefined
          : (this.environment as DevEnvironment).depsOptimizer;
        if (optimizer?.isOptimizedDepFile(filePath)) {
          const source = optimizer.metadata.depInfoList.find((info) => info.file === filePath)?.src;
          if (!source) {
            return this.error(
              `[vinext] Could not read "${request}" imported with { type: "${type}" }: it resolved to the dependency optimizer's "${resolvedId}", whose source is unknown.`,
            );
          }
          [filePath, suffix] = splitQueryAndFragment(source);
        }
        if (!path.isAbsolute(filePath) || !fs.existsSync(filePath)) {
          return this.error(
            `[vinext] Could not read "${request}" imported with { type: "${type}" }: it resolved to "${resolvedId}", which is not a file.`,
          );
        }
        return virtualId(
          environmentOf(this),
          fileLabel(filePath, suffix),
          { kind: "file", path: filePath },
          type,
        );
      },
    },

    load: {
      filter: { id: VIRTUAL_ID_RE },
      handler(id) {
        const source = virtualModules.get(virtualModuleKey(environmentOf(this), id));
        if (!source) {
          return this.error(
            `[vinext] Unknown module "${id}": modules imported with a type attribute are only loaded for imports in the app's code.`,
          );
        }
        const type: ImportType = id.endsWith(":bytes") ? "bytes" : "text";
        let bytes: Buffer;
        if (source.kind === "data") {
          try {
            bytes = decodeDataUri(source.uri);
          } catch (error) {
            return this.error(
              `[vinext] Could not read the data URI imported with { type: "${type}" }: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        } else {
          // Editing the file in dev invalidates its importers.
          this.addWatchFile(source.path);
          bytes = fs.readFileSync(source.path);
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

// The static `type` in a dynamic import's `{ with: { type } }` options.
// TypeScript wrappers (`{ ... } as ImportCallOptions`, `"text" as const`) are
// erased before Turbopack sees the code, so they are looked through.
function dynamicAttributeType(options: ESTree.Expression): string | null {
  const attributes = lastPropertyValue(unwrapTypeScript(options), "with");
  const value = attributes && lastPropertyValue(unwrapTypeScript(attributes), "type");
  if (!value) return null;
  const type = unwrapTypeScript(value);
  return type.type === "Literal" && typeof type.value === "string" ? type.value : null;
}

// The value of an object literal's `key`. The last property of that name
// wins, as in JavaScript, so the properties are read from the end. A spread
// or a computed key after it may set it too, so the value isn't known then.
function lastPropertyValue(object: ESTree.Node, key: string): ESTree.Node | null {
  if (object.type !== "ObjectExpression") return null;
  for (let i = object.properties.length - 1; i >= 0; i--) {
    const property = object.properties[i];
    if (property.type !== "Property") return null;
    if (property.computed && property.key.type !== "Literal") return null;
    if (getAstName(property.key) !== key) continue;
    return property.kind === "init" && !property.method ? property.value : null;
  }
  return null;
}

function unwrapTypeScript(node: ESTree.Node): ESTree.Node {
  let current = node;
  while (
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSNonNullExpression" ||
    current.type === "TSTypeAssertion" ||
    current.type === "ParenthesizedExpression"
  ) {
    current = current.expression;
  }
  return current;
}

// Whitespace, and comments, one at a time.
const TRIVIA_TOKEN_RE = /\s+|\/\*[\s\S]*?\*\/|\/\/[^\n\r\u2028\u2029]*/y;

// Removes a dynamic import's options argument, as Turbopack emits the call
// with its first argument only. The first argument stays as written: its
// comments (`/* @vite-ignore */`), its parentheses and a sequence's grouping.
// Comments between the arguments and after the options are kept too.
function dropImportOptions(
  code: string,
  node: ESTree.ImportExpression,
  options: ESTree.Expression,
  output: MagicString,
): void {
  // Between the source and the options sit only trivia, the source's closing
  // parentheses, the comma and the options' opening parentheses; after the
  // options, trivia, their closing parentheses and a trailing comma.
  const comments: string[] = [];
  const scan = (start: number, end: number, skip: RegExp): number => {
    let index = start;
    while (index < end) {
      TRIVIA_TOKEN_RE.lastIndex = index;
      const token = TRIVIA_TOKEN_RE.exec(code);
      if (token) {
        if (token[0].startsWith("/")) comments.push(token[0]);
        index += token[0].length;
      } else if (skip.test(code[index])) {
        index++;
      } else {
        break;
      }
    }
    return index;
  };
  const comma = scan(node.source.end, options.start, /\)/);
  if (code[comma] !== ",") throw new Error("Expected a comma after the dynamic import's source");
  // Comments before the comma stay in place, outside the removed range, so
  // only the ones from the comma on are written back.
  comments.length = 0;
  scan(comma + 1, options.start, /\(/);
  scan(options.end, node.end - 1, /[),]/);
  // `node.end - 1` is the call's own closing parenthesis.
  const kept = comments.map((comment) => (comment.startsWith("//") ? `${comment}\n` : comment));
  if (kept.length > 0) output.overwrite(comma, node.end - 1, ` ${kept.join(" ")}`);
  else output.remove(comma, node.end - 1);
}

function splitQueryAndFragment(request: string): [path: string, suffix: string] {
  const index = request.search(/[?#]/);
  return index === -1 ? [request, ""] : [request.slice(0, index), request.slice(index)];
}

// The query and fragment are base64url-encoded after a `~`, so their `?` and
// `#` don't end up in the dev server's URL for the module. base64url has no
// `~`, so the last `~` always splits the label the same way: two different
// files, or queries, never share a label.
function fileLabel(filePath: string, suffix: string): string {
  return `${filePath}~${Buffer.from(suffix).toString("base64url")}`;
}

// Turbopack's `DataUriSource` (`turbopack-core/src/data_uri_source.rs`):
// `base64` data is base64-decoded, data without an encoding is
// percent-decoded, and any other encoding is an error.
function decodeDataUri(uri: string): Buffer {
  const match = DATA_URI_PARTS_RE.exec(uri);
  if (!match) throw new Error("it has no comma before its data");
  const encoding = match[2] ?? "";
  const data = match[3];
  if (encoding === "base64") return decodeBase64(data);
  if (encoding === "") return percentDecode(data);
  throw new Error(`its encoding "${encoding}" is not supported`);
}

// `data_encoding::BASE64.decode`: padded 4-character blocks, which may be
// concatenated (`Zg==bw==`), each canonical (no non-zero trailing bits, so
// `Zh==` is invalid). One pass into one buffer: runs of blocks up to a padded
// block are decoded by Node in place.
function decodeBase64(data: string): Buffer {
  if (data.length % 4 !== 0) throw new Error("its base64 data is not padded");
  const out = Buffer.allocUnsafe((data.length / 4) * 3);
  let length = 0;
  let runStart = 0;
  for (let i = 0; i < data.length; i += 4) {
    const a = base64Value(data.charCodeAt(i));
    const b = base64Value(data.charCodeAt(i + 1));
    const c = base64Value(data.charCodeAt(i + 2));
    const d = base64Value(data.charCodeAt(i + 3));
    // "xxxx", "xxx=" or "xx==", the last two with zero trailing bits.
    const padded = d === BASE64_PADDING;
    const valid =
      a >= 0 &&
      b >= 0 &&
      (d >= 0
        ? c >= 0
        : padded && (c >= 0 ? (c & 0x03) === 0 : c === BASE64_PADDING && (b & 0x0f) === 0));
    if (!valid) throw new Error(`its base64 data is invalid at "${data.slice(i, i + 4)}"`);
    if (padded || i + 4 === data.length) {
      length += out.write(data.slice(runStart, i + 4), length, "base64");
      runStart = i + 4;
    }
  }
  return out.subarray(0, length);
}

function base64Value(code: number): number {
  if (code >= 0x41 && code <= 0x5a) return code - 0x41; // A-Z: 0-25
  if (code >= 0x61 && code <= 0x7a) return code - 0x47; // a-z: 26-51
  if (code >= 0x30 && code <= 0x39) return code + 4; // 0-9: 52-61
  if (code === 0x2b) return 62; // +
  if (code === 0x2f) return 63; // /
  return code === 0x3d ? BASE64_PADDING : BASE64_INVALID;
}

// `urlencoding::decode`: `%` and two hex digits is a byte, any other `%` is
// kept as is, and the result must be UTF-8. One pass into one buffer.
function percentDecode(data: string): Buffer {
  const out = Buffer.allocUnsafe(Buffer.byteLength(data));
  let length = 0;
  let start = 0;
  for (let i = data.indexOf("%"); i !== -1; i = data.indexOf("%", i + 1)) {
    const high = hexValue(data.charCodeAt(i + 1));
    const low = high === -1 ? -1 : hexValue(data.charCodeAt(i + 2));
    if (low === -1) continue;
    // `%` is never half of a surrogate pair, so this never splits a character.
    if (i > start) length += out.write(data.slice(start, i), length, "utf8");
    out[length++] = high * 16 + low;
    start = i + 3;
    i += 2;
  }
  if (start < data.length) length += out.write(data.slice(start), length, "utf8");
  const bytes = out.subarray(0, length);
  if (!isUtf8(bytes)) throw new Error("its percent-decoded data is not UTF-8");
  return bytes;
}

function hexValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
}
