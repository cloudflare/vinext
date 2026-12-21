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
 * Resolves imports of a module aliased to `false` to an empty module, as
 * Turbopack resolves `ImportMapping::Empty` to `ResolveResultItem::Empty`:
 * a namespace import and dynamic `import()` give `{}`, `require()` gives `{}`,
 * and named and default imports give `undefined`.
 *
 * The module is an ES module without exports. Rolldown rejects named and
 * default imports of an export it lacks (`MISSING_EXPORT`), and so does the
 * browser in dev, so modules that import the aliased specifier get those
 * bindings as `undefined` constants instead. Namespace imports, `export *`,
 * dynamic `import()` and `require()` need no rewrite.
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
  // A quoted aliased specifier, or one of its subpaths.
  const specifierHint = new RegExp(`["'\`]${specifierPattern}["'\`/]`);

  return {
    name: "vinext:resolve-alias-false",
    resolveId: {
      // Vite's alias plugin runs first and hands over the empty module's id.
      // The dependency optimizer's plugins see the aliased specifier itself.
      filter: {
        id: { include: [EMPTY_ALIAS_MODULE_ID_RE, new RegExp(`^${specifierPattern}(?:/.*)?$`)] },
      },
      handler() {
        return EMPTY_ALIAS_MODULE_ID;
      },
    },
    load: {
      filter: { id: EMPTY_ALIAS_MODULE_ID_RE },
      handler() {
        return { code: "export {};", moduleSideEffects: false };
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

/**
 * Replaces the named and default bindings that static imports and re-exports
 * take from the empty alias module with `undefined` constants. Returns `null`
 * when nothing changes.
 *
 * `import d, { a as b } from "x"` becomes
 * `import "x";const d = void 0, b = void 0;`, and `import d, * as ns from "x"`
 * becomes `import * as ns from "x";const d = void 0;`.
 * `export { a as b, default as c } from "x"` becomes
 * `const _e = void 0;export { _e as b, _e as c };`. The import that stays keeps the module
 * in the graph, and import attributes stay where they were.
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

    const namespace = entries.find((entry) => entry.importName.kind === "NamespaceObject");
    output ??= new MagicString(code);
    output.overwrite(
      statement.start,
      request.start,
      namespace ? `import * as ${namespace.localName.value} from ` : "import ",
    );
    // `const` keeps imported bindings read-only: assigning to one throws.
    output.appendLeft(
      statement.end,
      `${code[statement.end - 1] === ";" ? "" : ";"}const ${bindings
        .map((entry) => `${entry.localName.value} = void 0`)
        .join(", ")};`,
    );
  }

  let emptyBinding: string | null = null;
  for (const statement of record.staticExports) {
    const entries = statement.entries.filter((entry) => !entry.isType);
    const request = entries[0]?.moduleRequest;
    if (!request || !entries.every((entry) => entry.importName.kind === "Name")) continue;
    if (!mayBeAliased(request) || !(await isEmptyAliasModule(request.value))) continue;

    if (!emptyBinding) {
      emptyBinding = "__vinext_empty_alias_export";
      while (code.includes(emptyBinding)) emptyBinding = `_${emptyBinding}`;
    }
    const binding = emptyBinding;
    output ??= new MagicString(code);
    output.overwrite(
      statement.start,
      statement.end,
      `const ${binding} = void 0;export { ${entries
        .map((entry) => `${binding} as ${exportNameSource(entry.exportName.name ?? "")}`)
        .join(", ")} };`,
    );
  }

  return output ? magicStringTransformResult(output, { hires: true }) : null;
}

/** An export name as source: an identifier, or a string literal otherwise. */
function exportNameSource(name: string): string {
  return /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(name) ? name : JSON.stringify(name);
}
