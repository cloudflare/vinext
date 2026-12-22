import { fileURLToPath } from "node:url";
import MagicString from "magic-string";
import { toSlash } from "pathslash";
import type { Plugin } from "vite";
import { escapeRegExp } from "../utils/regex.js";
import {
  parseModuleRecord,
  scriptParserLanguage,
  TRIVIA_PATTERN,
  type ScriptParserLanguage,
} from "./ast-utils.js";
import { magicStringTransformResult, type MagicStringTransformResult } from "./transform-result.js";

/**
 * The alias target of a `false` entry of `turbopack.resolveAlias`,
 * `experimental.turbo.resolveAlias` or webpack `resolve.alias`: an empty
 * stylesheet. Vite resolves a stylesheet's `@import` with only its alias and
 * file resolvers, then reads the file, so a stylesheet imports this file.
 * Everywhere else the plugin resolves it to `EMPTY_ALIAS_MODULE_ID`. A `false`
 * alias matches only its exact key, as Turbopack's `AliasPattern::Exact` does,
 * so `key/sub` resolves as usual.
 */
export const EMPTY_ALIAS_TARGET = toSlash(
  fileURLToPath(new URL("./empty-alias-module.css", import.meta.url)),
);

// Turbopack's `URI_PATH` and `WINDOWS_PATH` (turbopack-core/src/resolve/parse.rs).
const URI_REQUEST_PATTERN = "[^/\\\\:]+:[^\\n]";
const URI_REQUEST_RE = new RegExp(`^${URI_REQUEST_PATTERN}`);
const WINDOWS_PATH_RE = /^[A-Za-z]:[/\\]|^\\\\/;

/**
 * The pattern of a `false` alias key, in a RegExp. Turbopack matches a key on
 * the request's path (`Request::request_pattern`,
 * turbopack-core/src/resolve/parse.rs). That is the whole request for a
 * package-internal (`#optional`) or URI (`node:fs`, `//host/x`, `data:…`)
 * request, so such a key matches only exactly, query and hash included
 * (except that a data URI matches on `data:` whatever its protocol:
 * `uriKeyPattern`).
 * So is a request that starts with `?` and isn't a URI, which has no module
 * name (`Request::Unknown`), and the empty request (`Request::Empty`, which the
 * empty key alone matches: `AliasMap::test_empty`,
 * turbopack-core/src/resolve/alias_map.rs). Otherwise it is the request up to its first `?` or `#`
 * (`split_off_query_fragment`), so the key matches with an optional query or
 * hash after it, unless that suffix makes the request a URI (`some-lib?a:b`),
 * and a key with a `?` or `#` of its own (`some-lib?raw`) matches nothing.
 */
function falseAliasKeyPattern(key: string): string {
  if (key === "" || key.startsWith("#") || key.startsWith("//")) return escapeRegExp(key);
  const isPath =
    key.startsWith("/") ||
    key.startsWith("./") ||
    key.startsWith("../") ||
    WINDOWS_PATH_RE.test(key);
  if (!isPath && URI_REQUEST_RE.test(key)) return uriKeyPattern(key);
  // Turbopack tries `URI_PATH` first, so this is a `?` request that isn't a URI.
  if (key.startsWith("?")) return escapeRegExp(key);
  if (/[?#]/.test(key)) return "(?!)";
  const suffix = "(?:[?#].*)?";
  return isPath
    ? `${escapeRegExp(key)}${suffix}`
    : `(?!${URI_REQUEST_PATTERN})${escapeRegExp(key)}${suffix}`;
}

/**
 * The pattern of a URI key (`protocol:remainder`). Turbopack parses a URI
 * request whose remainder matches `DATA_URI_REMAINDER` as `Request::DataUri`,
 * whose path is `data:` and that remainder whatever the request's protocol
 * (`request_pattern` and `stringify_data_uri`,
 * turbopack-core/src/resolve/parse.rs). So a `data:` key with such a
 * remainder matches the remainder under any protocol, and another protocol's
 * key with one matches nothing. Any other URI key matches only exactly.
 */
function uriKeyPattern(key: string): string {
  const remainder = dataUriKeyRemainder(key);
  if (remainder === null) return escapeRegExp(key);
  if (!key.startsWith("data:")) return "(?!)";
  // The request must parse as a URI too: not `#…` (`Request::PackageInternal`)
  // and not a Windows path (`C:/…`), which Turbopack checks first.
  const notWindowsPath = /^[/\\]/.test(remainder) ? "(?![A-Za-z]:)" : "";
  return `(?!#)${notWindowsPath}[^/\\\\:\\n]+:${escapeRegExp(remainder)}`;
}

// Turbopack's `DATA_URI_REMAINDER`. A URI request's remainder never holds a
// newline (`URI_PATH`).
const DATA_URI_REMAINDER_RE = /^[^;,\n]*(?:;[^,\n]+)?,[^\n]*$/;

/** The remainder of a URI key that Turbopack would parse as a data URI, or `null`. */
function dataUriKeyRemainder(key: string): string | null {
  const remainder = key.slice(key.indexOf(":") + 1);
  return DATA_URI_REMAINDER_RE.test(remainder) ? remainder : null;
}

/**
 * The transform's hint for a key: the key as written, or, for a `data:` key
 * that matches its remainder under any protocol, that remainder after a
 * protocol.
 */
function falseAliasHintPattern(key: string): string {
  const remainder = URI_REQUEST_RE.test(key) ? dataUriKeyRemainder(key) : null;
  return remainder !== null && key.startsWith("data:")
    ? `[^"'\`\\r\\n]*:${escapeRegExp(remainder)}`
    : escapeRegExp(key);
}

/**
 * The `resolve.alias` find of a `false` alias key. It matches only the exact
 * key, as Turbopack's `AliasPattern::Exact` does, where a string find would
 * also match `key/...`, and takes the query or hash Turbopack ignores with it,
 * so a stylesheet reads the target from disk.
 */
export function falseAliasFind(key: string): RegExp {
  return new RegExp(`^${falseAliasKeyPattern(key)}$`, "s");
}

/**
 * The `resolve.alias` entry of a `false` alias key. Vite applies a RegExp find
 * as `importee.replace(find, replacement)`, so the replacement escapes `$`:
 * the target is under vinext's install path, which may contain `$&`.
 */
export function falseAliasEntry(
  key: string,
  target: string = EMPTY_ALIAS_TARGET,
): { find: RegExp; replacement: string } {
  return { find: falseAliasFind(key), replacement: target.replaceAll("$", "$$$$") };
}

/** The empty ES module a script's import of `EMPTY_ALIAS_TARGET` loads. */
const EMPTY_ALIAS_MODULE_ID = "\0vinext:empty-alias-module";

const EMPTY_ALIAS_MODULE_ID_RE = new RegExp(`^${escapeRegExp(EMPTY_ALIAS_MODULE_ID)}$`);
// The alias replaces a request's query or hash along with the specifier
// (`some-lib?raw` becomes `<target>`), so the target never carries one.
const EMPTY_ALIAS_TARGET_RE = new RegExp(`^${escapeRegExp(EMPTY_ALIAS_TARGET)}$`);

const isEmptyAliasId = (id: string): boolean =>
  EMPTY_ALIAS_MODULE_ID_RE.test(id) || EMPTY_ALIAS_TARGET_RE.test(id);

/**
 * The specifier of an empty module that exports the names after the colon
 * (each base64url-encoded, which a dev URL's decoding leaves as it is, and
 * comma-separated) as `undefined`. Rewritten named and default imports of the
 * empty module point at one of these.
 */
const EMPTY_EXPORTS_SPECIFIER_PREFIX = "vinext:empty-alias-exports:";
const EMPTY_EXPORTS_ID_PREFIX = `\0${EMPTY_EXPORTS_SPECIFIER_PREFIX}`;

/**
 * Resolves imports of a module aliased to `false` to an empty module, as
 * Turbopack resolves `ImportMapping::Empty` to `ResolveResultItem::Empty`:
 * a namespace import and dynamic `import()` give `{}`, `require()` gives `{}`,
 * and named and default imports give `undefined`.
 *
 * The module is an ES module without exports. Rolldown rejects named and
 * default imports of an export it lacks (`MISSING_EXPORT`), and so does the
 * browser in dev, so a module's named and default imports of it, and its
 * `export { … } from` re-exports, are pointed at a module that exports exactly
 * those names as `var`s left `undefined`. A `var` export is initialized when
 * modules are linked, so it reads as `undefined` before any module body runs,
 * module cycles included, and the importer's binding stays a read-only import.
 * Namespace imports, `export *`, dynamic `import()` and `require()` keep the
 * empty module itself.
 *
 * Apps without a `false` alias don't get the plugin in any environment.
 */
export function createResolveAliasFalsePlugin(getAliases: () => Record<string, string>): Plugin {
  const pluginFor = (): Plugin | null =>
    createEmptyAliasModulePlugin(falseAliasSpecifiers(getAliases()));

  return {
    name: "vinext:resolve-alias-false",
    // The transform reads the module's imports, so it runs after the plugins
    // that compile other languages to JavaScript, such as a user MDX plugin
    // listed after vinext(). Plugins returned from `applyToEnvironment` take
    // this plugin's place. Its `resolveId` hook still runs first (`order: "pre"`).
    enforce: "post",
    configEnvironment() {
      const plugin = pluginFor();
      if (!plugin) return;
      // The dependency optimizer bundles with its own Rolldown pipeline, which
      // applies `resolve.alias` but no Vite plugins. Pre-bundled dependencies
      // that import an aliased specifier need the same module and rewrite.
      return { optimizeDeps: { rolldownOptions: { plugins: [plugin] } } };
    },
    applyToEnvironment() {
      return pluginFor() ?? false;
    },
  };
}

/**
 * The plugins for a worker bundle (`new Worker(new URL(...))`). Vite bundles
 * workers with a plugin container of their own, built from `worker.plugins`,
 * which inherits `resolve.alias` but not this plugin.
 */
export function createResolveAliasFalseWorkerPlugins(aliases: Record<string, string>): Plugin[] {
  const plugin = createEmptyAliasModulePlugin(falseAliasSpecifiers(aliases));
  return plugin ? [{ ...plugin, enforce: "post" }] : [];
}

function falseAliasSpecifiers(aliases: Record<string, string>): string[] {
  return Object.entries(aliases)
    .filter(([, target]) => target === EMPTY_ALIAS_TARGET)
    .map(([specifier]) => specifier);
}

/** The plugin, or `null` when nothing is aliased to `false`. */
function createEmptyAliasModulePlugin(specifiers: string[]): Plugin | null {
  if (specifiers.length === 0) return null;
  const specifierPattern = `(?:${specifiers.map(falseAliasHintPattern).join("|")})`;
  const specifierRe = new RegExp(`^(?:${specifiers.map(falseAliasKeyPattern).join("|")})$`, "s");
  // A quoted aliased specifier. A static import or
  // re-export source with an escape (`from "some\u002dlib"`) may spell one
  // differently, so modules with one are parsed too.
  const specifierHint = new RegExp(
    `["'\`]${specifierPattern}["'\`?#]|\\bfrom${TRIVIA_PATTERN}*["'][^"'\\r\\n]*\\\\`,
  );

  return {
    name: "vinext:resolve-alias-false",
    resolveId: {
      // Ahead of Vite's resolver, which would resolve the alias target to the
      // stylesheet on disk.
      order: "pre",
      filter: {
        id: {
          include: [
            EMPTY_ALIAS_MODULE_ID_RE,
            EMPTY_ALIAS_TARGET_RE,
            new RegExp(`^${escapeRegExp(EMPTY_EXPORTS_SPECIFIER_PREFIX)}`),
            specifierRe,
          ],
        },
      },
      async handler(id, importer) {
        if (isEmptyAliasId(id)) return EMPTY_ALIAS_MODULE_ID;
        if (id.startsWith(EMPTY_EXPORTS_SPECIFIER_PREFIX)) return `\0${id}`;
        // The aliased specifier itself reaches this hook ahead of the alias
        // resolver. Resolve it as Vite would, so an explicit user alias for it
        // still wins, and claim it only when it reaches the alias target.
        const resolution = await this.resolve(id, importer, { skipSelf: true });
        if (resolution && !isEmptyAliasId(resolution.id)) return resolution;
        return EMPTY_ALIAS_MODULE_ID;
      },
    },
    load: {
      filter: {
        id: {
          include: [
            EMPTY_ALIAS_MODULE_ID_RE,
            new RegExp(`^${escapeRegExp(EMPTY_EXPORTS_ID_PREFIX)}`),
          ],
        },
      },
      handler(id) {
        const code = id.startsWith(EMPTY_EXPORTS_ID_PREFIX)
          ? emptyExportsModule(id.slice(EMPTY_EXPORTS_ID_PREFIX.length))
          : "export {};";
        return { code, moduleSideEffects: false };
      },
    },
    transform: {
      filter: { code: specifierHint },
      async handler(code, id) {
        const resolved = new Map<string, Promise<boolean>>();
        const isEmptyAliasModule = (specifier: string): Promise<boolean> => {
          let result = resolved.get(specifier);
          if (!result) {
            // `this.resolve` skips the calling plugin by default, and the alias
            // target would then resolve to the stylesheet on disk, so let this
            // plugin answer with its own id.
            result = this.resolve(specifier, id, { skipSelf: false }).then(
              (resolution) => resolution?.id === EMPTY_ALIAS_MODULE_ID,
            );
            resolved.set(specifier, result);
          }
          return result;
        };
        return rewriteEmptyAliasImports(
          code,
          scriptParserLanguage(id) ?? "jsx",
          specifierRe,
          isEmptyAliasModule,
        );
      },
    },
  };
}

/** The code of the module that exports `encodedNames` as `undefined`. */
function emptyExportsModule(encodedNames: string): string {
  const names = encodedNames.split(",").map((name) => Buffer.from(name, "base64url").toString());
  const locals = names.map((_, index) => `_${index}`);
  return `var ${locals.join(", ")};export { ${names
    .map((name, index) => `${locals[index]} as ${moduleExportNameSource(name)}`)
    .join(", ")} };`;
}

/** The specifier of the module that exports `names` as `undefined`. */
function emptyExportsSpecifier(names: Iterable<string>): string {
  const sorted = [...new Set(names)].sort();
  return JSON.stringify(
    `${EMPTY_EXPORTS_SPECIFIER_PREFIX}${sorted.map((name) => Buffer.from(name).toString("base64url")).join(",")}`,
  );
}

/**
 * Points the named and default imports and the `export { … } from` re-exports
 * of the empty alias module at a module that exports those names as
 * `undefined`. Returns `null` when nothing changes.
 *
 * `import d, { a as b } from "x"` becomes
 * `import d, { a as b } from "vinext:empty-alias-exports:YQ,ZGVmYXVsdA"`
 * (`a` and `default`), and `import d, * as ns from "x"` becomes
 * `import * as ns from "x";import d from "vinext:empty-alias-exports:ZGVmYXVsdA"`.
 * `export { a as b } from "x"` becomes
 * `export { a as b } from "vinext:empty-alias-exports:YQ"`. Import attributes
 * stay where they were.
 */
async function rewriteEmptyAliasImports(
  code: string,
  lang: ScriptParserLanguage,
  specifierRe: RegExp,
  isEmptyAliasModule: (specifier: string) => Promise<boolean>,
): Promise<MagicStringTransformResult | null> {
  const record = parseModuleRecord(code, lang);
  if (!record) return null;

  // Only a request the `false` alias matches can resolve to the empty module
  // through it, so other imports are never resolved here.
  const mayBeAliased = (request: { value: string }): boolean => specifierRe.test(request.value);

  let output: MagicString | null = null;

  for (const statement of record.staticImports) {
    const request = statement.moduleRequest;
    const entries = statement.entries.filter((entry) => !entry.isType);
    // A source-phase import (`import source x from "…"`) is the statement's
    // only binding, and Rolldown links it to the module's `default` export, so
    // it is pointed at a module that exports `default`.
    if (entries.some((entry) => entry.importName.kind === "Source")) {
      if (!mayBeAliased(request) || !(await isEmptyAliasModule(request.value))) continue;
      output ??= new MagicString(code);
      output.overwrite(request.start, request.end, emptyExportsSpecifier(["default"]));
      continue;
    }
    const bindings = entries.filter((entry) => entry.importName.kind !== "NamespaceObject");
    if (bindings.length === 0 || !mayBeAliased(request)) continue;
    if (!(await isEmptyAliasModule(request.value))) continue;

    const names = bindings.map((entry) =>
      entry.importName.kind === "Default" ? "default" : (entry.importName.name ?? ""),
    );
    const defaultBinding = bindings.find((entry) => entry.importName.kind === "Default");
    const namedBindings = bindings.filter((entry) => entry.importName.kind === "Name");
    const clause = [
      ...(defaultBinding ? [defaultBinding.localName.value] : []),
      ...(namedBindings.length > 0
        ? [
            `{ ${namedBindings
              .map(
                (entry) =>
                  `${moduleExportNameSource(entry.importName.name ?? "")} as ${entry.localName.value}`,
              )
              .join(", ")} }`,
          ]
        : []),
    ].join(", ");
    const namespace = entries.find((entry) => entry.importName.kind === "NamespaceObject");
    output ??= new MagicString(code);
    output.overwrite(
      statement.start,
      request.end,
      `${
        namespace
          ? `import * as ${namespace.localName.value} from ${code.slice(request.start, request.end)};`
          : ""
      }import ${clause} from ${emptyExportsSpecifier(names)}`,
    );
  }

  for (const statement of record.staticExports) {
    // OXC also records `export { x }` of an imported `x` here, on the span of
    // the import statement, which the loop above handles.
    if (!code.startsWith("export", statement.start)) continue;
    const entries = statement.entries.filter((entry) => !entry.isType);
    const request = entries[0]?.moduleRequest;
    if (!request || !entries.every((entry) => entry.importName.kind === "Name")) continue;
    if (!mayBeAliased(request) || !(await isEmptyAliasModule(request.value))) continue;

    output ??= new MagicString(code);
    output.overwrite(
      request.start,
      request.end,
      emptyExportsSpecifier(entries.map((entry) => entry.importName.name ?? "")),
    );
  }

  return output ? magicStringTransformResult(output, { hires: true }) : null;
}

/** A module export name as source: an identifier, or a string literal otherwise. */
function moduleExportNameSource(name: string): string {
  return /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(name) ? name : JSON.stringify(name);
}
