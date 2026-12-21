import MagicString from "magic-string";
import type { Plugin } from "vite";
import { escapeRegExp } from "../utils/regex.js";
import { parseModuleRecord, scriptParserLanguage, type ScriptParserLanguage } from "./ast-utils.js";
import { magicStringTransformResult, type MagicStringTransformResult } from "./transform-result.js";

/**
 * The module a `false` entry of `turbopack.resolveAlias`,
 * `experimental.turbo.resolveAlias` or webpack `resolve.alias` resolves to.
 * Vite's string aliases also redirect subpaths, so `<id>/sub` is the same
 * module.
 */
export const EMPTY_ALIAS_MODULE_ID = "\0vinext:empty-alias-module";

const EMPTY_ALIAS_MODULE_ID_RE = new RegExp(`^${escapeRegExp(EMPTY_ALIAS_MODULE_ID)}(?:/.*)?$`);

/**
 * The specifier of an empty module that exports the names after the colon
 * (URI-encoded, comma-separated) as `undefined`. Rewritten named and default
 * imports of the empty module point at one of these.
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
  const specifiersOf = (): string[] => falseAliasSpecifiers(getAliases());

  return {
    name: "vinext:resolve-alias-false",
    configEnvironment() {
      const specifiers = specifiersOf();
      if (specifiers.length === 0) return;
      // The dependency optimizer bundles with its own Rolldown pipeline, which
      // applies `resolve.alias` but no Vite plugins. Pre-bundled dependencies
      // that import an aliased specifier need the same module and rewrite.
      return {
        optimizeDeps: { rolldownOptions: { plugins: [createEmptyAliasModulePlugin(specifiers)] } },
      };
    },
    applyToEnvironment() {
      const specifiers = specifiersOf();
      if (specifiers.length === 0) return false;
      return createEmptyAliasModulePlugin(specifiers);
    },
  };
}

/**
 * The plugins for a worker bundle (`new Worker(new URL(...))`). Vite bundles
 * workers with a plugin container of their own, built from `worker.plugins`,
 * which inherits `resolve.alias` but not this plugin.
 */
export function createResolveAliasFalseWorkerPlugins(aliases: Record<string, string>): Plugin[] {
  const specifiers = falseAliasSpecifiers(aliases);
  return specifiers.length === 0 ? [] : [createEmptyAliasModulePlugin(specifiers)];
}

function falseAliasSpecifiers(aliases: Record<string, string>): string[] {
  return Object.entries(aliases)
    .filter(([, target]) => target === EMPTY_ALIAS_MODULE_ID)
    .map(([specifier]) => specifier);
}

function createEmptyAliasModulePlugin(specifiers: string[]): Plugin {
  const specifierPattern = `(?:${specifiers.map(escapeRegExp).join("|")})`;
  const specifierRe = new RegExp(`^${specifierPattern}(?:/.*)?$`);
  // A quoted aliased specifier, or one of its subpaths. A static import or
  // re-export source with an escape (`from "some\u002dlib"`) may spell one
  // differently, so modules with one are parsed too.
  const specifierHint = new RegExp(
    `["'\`]${specifierPattern}["'\`/]|\\bfrom\\s*["'][^"'\\r\\n]*\\\\`,
  );

  return {
    name: "vinext:resolve-alias-false",
    resolveId: {
      filter: {
        id: {
          include: [
            EMPTY_ALIAS_MODULE_ID_RE,
            new RegExp(`^${escapeRegExp(EMPTY_EXPORTS_SPECIFIER_PREFIX)}`),
            specifierRe,
          ],
        },
      },
      async handler(id, importer) {
        if (EMPTY_ALIAS_MODULE_ID_RE.test(id)) return EMPTY_ALIAS_MODULE_ID;
        if (id.startsWith(EMPTY_EXPORTS_SPECIFIER_PREFIX)) return `\0${id}`;
        // Vite's alias plugin runs first and hands over the empty module's id,
        // so only the dependency optimizer's plugins, which run before its
        // alias-aware resolver, see the aliased specifier itself. Resolve it
        // as Vite would, so an explicit user alias for it still wins, and
        // claim it only when it reaches the empty module (the optimizer roots
        // that id under the working directory).
        const resolution = await this.resolve(id, importer, { skipSelf: true });
        if (resolution && !resolution.id.includes(EMPTY_ALIAS_MODULE_ID)) return resolution;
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
            // `this.resolve` skips the calling plugin by default. The dependency
            // optimizer's own resolver then returns the id rooted at the
            // working directory, so let this plugin answer with its own id.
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
          specifiers,
          isEmptyAliasModule,
        );
      },
    },
  };
}

/** The code of the module that exports `encodedNames` as `undefined`. */
function emptyExportsModule(encodedNames: string): string {
  const names = encodedNames.split(",").map((name) => decodeURIComponent(name));
  const locals = names.map((_, index) => `_${index}`);
  return `var ${locals.join(", ")};export { ${names
    .map((name, index) => `${locals[index]} as ${moduleExportNameSource(name)}`)
    .join(", ")} };`;
}

/** The specifier of the module that exports `names` as `undefined`. */
function emptyExportsSpecifier(names: Iterable<string>): string {
  const sorted = [...new Set(names)].sort();
  return JSON.stringify(
    `${EMPTY_EXPORTS_SPECIFIER_PREFIX}${sorted.map((name) => encodeURIComponent(name)).join(",")}`,
  );
}

/**
 * Points the named and default imports and the `export { … } from` re-exports
 * of the empty alias module at a module that exports those names as
 * `undefined`. Returns `null` when nothing changes.
 *
 * `import d, { a as b } from "x"` becomes
 * `import d, { a as b } from "vinext:empty-alias-exports:a,default"`, and
 * `import d, * as ns from "x"` becomes
 * `import * as ns from "x";import d from "vinext:empty-alias-exports:default"`.
 * `export { a as b } from "x"` becomes
 * `export { a as b } from "vinext:empty-alias-exports:a"`. Import attributes
 * stay where they were.
 */
async function rewriteEmptyAliasImports(
  code: string,
  lang: ScriptParserLanguage,
  specifiers: readonly string[],
  isEmptyAliasModule: (specifier: string) => Promise<boolean>,
): Promise<MagicStringTransformResult | null> {
  const record = parseModuleRecord(code, lang);
  if (!record) return null;

  // Only an aliased specifier or one of its subpaths can resolve to the empty
  // module through the alias, so other imports are never resolved here.
  const mayBeAliased = (request: { value: string }): boolean =>
    specifiers.some(
      (specifier) => request.value === specifier || request.value.startsWith(`${specifier}/`),
    );

  let output: MagicString | null = null;

  for (const statement of record.staticImports) {
    const request = statement.moduleRequest;
    const entries = statement.entries.filter((entry) => !entry.isType);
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
