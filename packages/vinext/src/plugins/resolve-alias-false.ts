import MagicString from "magic-string";
import type { ESTree, Plugin } from "vite";
import { escapeRegExp } from "../utils/regex.js";
import {
  forEachAstChild,
  parseModuleRecord,
  parseProgram,
  scriptParserLanguage,
  type ScriptParserLanguage,
} from "./ast-utils.js";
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
  // A quoted aliased specifier, or one of its subpaths. A static import or
  // re-export source with an escape (`from "some\u002dlib"`) may spell one
  // differently, so modules with one are parsed too.
  const specifierHint = new RegExp(
    `["'\`]${specifierPattern}["'\`/]|\\bfrom\\s*["'][^"'\\r\\n]*\\\\`,
  );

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
 * `import d, { a as b } from "x"` becomes `import "x";`, and
 * `import d, * as ns from "x"` becomes `import * as ns from "x";`, with
 * `const d = void 0, b = void 0;` at the start of the module body.
 * `export { a as b, default as c } from "x"` becomes
 * `export { _e as b, _e as c };`, with one `const _e = void 0;` there too. The
 * import that stays keeps the module in the graph, and import attributes stay
 * where they were.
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

  const importRewrites: { start: number; requestStart: number; replacement: string }[] = [];
  const undefinedBindings: string[] = [];
  for (const statement of record.staticImports) {
    const request = statement.moduleRequest;
    const entries = statement.entries.filter((entry) => !entry.isType);
    const bindings = entries.filter((entry) => entry.importName.kind !== "NamespaceObject");
    if (bindings.length === 0 || !mayBeAliased(request)) continue;
    if (!(await isEmptyAliasModule(request.value))) continue;

    const namespace = entries.find((entry) => entry.importName.kind === "NamespaceObject");
    importRewrites.push({
      start: statement.start,
      requestStart: request.start,
      replacement: namespace ? `import * as ${namespace.localName.value} from ` : "import ",
    });
    undefinedBindings.push(...bindings.map((entry) => entry.localName.value));
  }

  const reexports: { start: number; end: number; exportNames: string[] }[] = [];
  for (const statement of record.staticExports) {
    const entries = statement.entries.filter((entry) => !entry.isType);
    const request = entries[0]?.moduleRequest;
    if (!request || !entries.every((entry) => entry.importName.kind === "Name")) continue;
    if (!mayBeAliased(request) || !(await isEmptyAliasModule(request.value))) continue;
    reexports.push({
      start: statement.start,
      end: statement.end,
      exportNames: entries.map((entry) => entry.exportName.name ?? ""),
    });
  }

  if (importRewrites.length === 0 && reexports.length === 0) return null;

  // The module parsed for its record, so it parses again.
  const program = parseProgram(code, { lang });
  const output = new MagicString(code);

  for (const { start, requestStart, replacement } of importRewrites) {
    output.overwrite(start, requestStart, replacement);
  }

  if (reexports.length > 0) {
    // One binding for every re-export, named unlike any identifier in the
    // module, as parsed (escapes cooked) or as written.
    const identifiers = collectIdentifierNames(program);
    let binding = "__vinext_empty_alias_export";
    while (identifiers.has(binding) || code.includes(binding)) binding = `_${binding}`;
    undefinedBindings.push(binding);
    for (const { start, end, exportNames } of reexports) {
      output.overwrite(
        start,
        end,
        `export { ${exportNames.map((name) => `${binding} as ${exportNameSource(name)}`).join(", ")} };`,
      );
    }
  }

  // Imported bindings are initialized before the module body runs, wherever
  // the import is, so the constants come first in the body, after its
  // directives. `const` keeps them read-only: assigning to one throws.
  const declaration = `const ${undefinedBindings.map((name) => `${name} = void 0`).join(", ")};`;
  let lastDirective: ESTree.Node | undefined;
  for (const statement of program.body) {
    if (statement.type !== "ExpressionStatement" || typeof statement.directive !== "string") break;
    lastDirective = statement;
  }
  if (lastDirective) {
    output.appendLeft(lastDirective.end, `;${declaration}`);
  } else {
    output.appendLeft(program.body[0]?.start ?? 0, declaration);
  }

  return magicStringTransformResult(output, { hires: true });
}

/** Every identifier name in `program`, with escapes cooked. */
function collectIdentifierNames(program: ESTree.Program): Set<string> {
  const names = new Set<string>();
  const visit = (node: ESTree.Node): void => {
    if (node.type === "Identifier") names.add(node.name);
    forEachAstChild(node, visit);
  };
  visit(program);
  return names;
}

/** An export name as source: an identifier, or a string literal otherwise. */
function exportNameSource(name: string): string {
  return /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(name) ? name : JSON.stringify(name);
}
