import type { Alias } from "vite";

/**
 * `customResolver`s of aliases that only resolve stylesheet importers and
 * return `null` for every other one. Vite keeps an alias's `customResolver`
 * by reference in the resolved `resolve.alias`, so the mark survives config
 * resolution.
 */
const stylesheetOnlyAliasResolvers = new WeakSet<object>();

/**
 * Mark `alias` as one that never changes how a script import resolves.
 *
 * @param alias - An alias whose `customResolver` returns `null` for every
 *   importer that isn't a stylesheet
 * @returns The same alias
 */
export function markStylesheetOnlyAlias<T extends Alias>(alias: T): T {
  if (alias.customResolver) stylesheetOnlyAliasResolvers.add(alias.customResolver);
  return alias;
}

/**
 * `aliases` without the ones marked by {@link markStylesheetOnlyAlias}, for
 * code that reasons about how a script's import specifier would be aliased.
 *
 * @param aliases - Resolved `resolve.alias` entries
 * @returns The entries that can apply to a script import
 */
export function scriptAliases(aliases: readonly Alias[]): readonly Alias[] {
  return aliases.filter(
    (alias) => !alias.customResolver || !stylesheetOnlyAliasResolvers.has(alias.customResolver),
  );
}
