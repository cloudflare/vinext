/**
 * `resolveAlias: { "some-lib": false }`: the request resolves to an empty
 * module, like Turbopack's `ImportMapping::Empty` (next-core
 * next_import_map.rs). Vite's `resolve.alias` only maps to another request,
 * so vinext resolves these keys itself.
 *
 * Turbopack's empty module has no exports: a namespace import is `{}`, a
 * default or named import is `undefined`, `import()` gives `{}` and
 * `require()` gives `{}` (test/e2e/app-dir/turbopack-resolve-alias-false).
 * One module can't be both: a `require()` makes the bundler treat a module
 * as CommonJS, whose namespace then carries `default`. So a `require()` gets
 * the CommonJS empty module, and imports get an ES module that re-exports it
 * (`export *` from CommonJS makes its names dynamic, so importing any name
 * gives `undefined` instead of a missing-export error) with an `undefined`
 * default.
 */
import type { Plugin } from "vite";
import { escapeRegExp } from "../utils/regex.js";

const EMPTY_MODULE_ID = "\0vinext-empty-module";
const EMPTY_COMMONJS_MODULE_ID = "\0vinext-empty-module-commonjs";

/**
 * Whether `source` is an alias key: exact, or with a `*` matching any text,
 * like Turbopack's `AliasPattern` (turbopack-core resolve/alias_map.rs).
 */
function aliasKeyMatcher(keys: readonly string[]): (source: string) => boolean {
  const exact = new Set<string>();
  const patterns: RegExp[] = [];
  for (const key of keys) {
    const star = key.indexOf("*");
    if (star === -1) exact.add(key);
    else {
      patterns.push(
        new RegExp(`^${escapeRegExp(key.slice(0, star))}.*${escapeRegExp(key.slice(star + 1))}$`),
      );
    }
  }
  return (source) => exact.has(source) || patterns.some((pattern) => pattern.test(source));
}

export function createEmptyAliasPlugin(getKeys: () => readonly string[]): Plugin {
  // Rebuilt when the config (and so the key list) is reloaded.
  let matcherKeys: readonly string[] | undefined;
  let matches: (source: string) => boolean = () => false;
  return {
    name: "vinext:empty-alias",
    enforce: "pre",
    // The keys come from next.config, loaded in the config hook before Vite
    // resolves the environment plugins (a changed config restarts the server
    // and resolves them again). Without keys nothing resolves to the empty
    // modules, and every import would still call into JS.
    applyToEnvironment() {
      return getKeys().length > 0;
    },
    resolveId: {
      filter: { id: { exclude: /^\0(?!vinext-empty-module-commonjs$)/ } },
      handler(source, _importer, options) {
        // The ES empty module's re-export.
        if (source === EMPTY_COMMONJS_MODULE_ID) return source;
        const keys = getKeys();
        if (keys.length === 0) return null;
        if (keys !== matcherKeys) {
          matcherKeys = keys;
          matches = aliasKeyMatcher(keys);
        }
        if (!matches(source)) return null;
        const kind = (options as { kind?: string } | undefined)?.kind;
        return kind === "require-call" ? EMPTY_COMMONJS_MODULE_ID : EMPTY_MODULE_ID;
      },
    },
    load: {
      filter: {
        id: new RegExp(
          `^(?:${escapeRegExp(EMPTY_MODULE_ID)}|${escapeRegExp(EMPTY_COMMONJS_MODULE_ID)})$`,
        ),
      },
      handler(id) {
        if (id === EMPTY_MODULE_ID) {
          return {
            code: `export * from ${JSON.stringify(EMPTY_COMMONJS_MODULE_ID)};\nexport default undefined;\n`,
            moduleSideEffects: false,
          };
        }
        if (id === EMPTY_COMMONJS_MODULE_ID) {
          return { code: "module.exports = {};", moduleSideEffects: false };
        }
        return null;
      },
    },
  };
}
