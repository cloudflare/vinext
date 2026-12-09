import nodeModule from "node:module";
import { pathToFileURL } from "node:url";
import fs from "node:fs";

/**
 * Query parameter the production server adds to a server entry's URL when it
 * imports the entry again after a rebuild to the same output path.
 */
export const REBUILD_IMPORT_PARAM = "vinext-rebuild";

/** Canonical file:// URLs, with a trailing slash, of output roots served after a rebuild. */
const rebuildScopes = new Set<string>();
let hooksRegistered = false;

function scopeHref(outputRoot: string): string {
  let canonical: string;
  try {
    canonical = fs.realpathSync.native(outputRoot);
  } catch {
    canonical = outputRoot;
  }
  const href = pathToFileURL(canonical).href;
  return href.endsWith("/") ? href : `${href}/`;
}

/** The value of the rebuild parameter in a module URL, if it has one. */
function rebuildTokenOf(url: string | undefined): string | null {
  if (!url?.startsWith("file:")) return null;
  const queryStart = url.indexOf("?");
  if (queryStart === -1) return null;
  const hashStart = url.indexOf("#", queryStart);
  const query = url.slice(queryStart + 1, hashStart === -1 ? undefined : hashStart);
  return new URLSearchParams(query).get(REBUILD_IMPORT_PARAM);
}

/**
 * The URL a module imported by `parentURL` should load under: a module of the
 * same output root as a rebuilt parent is given the parent's rebuild query,
 * so it gets an instance of its own instead of the previous build's.
 *
 * Packages under node_modules are left alone, as are URLs that already have
 * a query: a dependency the output does not bundle is shared by every build,
 * as it is in production.
 *
 * Exported for direct unit testing.
 */
export function propagateRebuildQuery(url: string, parentURL: string | undefined): string {
  const token = rebuildTokenOf(parentURL);
  if (token === null || !url.startsWith("file:") || url.includes("?") || url.includes("#")) {
    return url;
  }
  if (url.includes("/node_modules/")) return url;
  for (const scope of rebuildScopes) {
    if (url.startsWith(scope) && parentURL!.startsWith(scope)) {
      return `${url}?${REBUILD_IMPORT_PARAM}=${encodeURIComponent(token)}`;
    }
  }
  return url;
}

/**
 * Give the modules of a server output that is imported again after a rebuild
 * a module graph of their own.
 *
 * Node keys its ESM cache on the full URL, so the cache-busted entry URL alone
 * would only re-evaluate the entry: the shared chunks and the fixed-name SSR
 * entry it imports by relative URL would resolve to the first build's
 * instances. Mixing the two builds breaks: React stays the first build's while
 * the RSC renderer bundled into the entry is evaluated again, which React
 * refuses ("only supports one RSC renderer at a time").
 *
 * The resolve hook gives each module a rebuilt module imports from the same
 * output root the importer's rebuild query, so the query spreads through the
 * whole rebuilt graph. It is registered on the first rebuild only, so a
 * process that imports each entry once (any production server) never runs it.
 *
 * Needs `module.registerHooks` (Node 22.15+), and returns false without it:
 * then only the entry is reloaded, and importServerEntryModule refreshes the
 * per-build values module the old graph reads.
 */
export function enableRebuildImportScope(outputRoot: string): boolean {
  if (!hooksRegistered) {
    const registerHooks = (nodeModule as Partial<typeof nodeModule>).registerHooks;
    if (typeof registerHooks !== "function") return false;
    registerHooks({
      resolve(specifier, context, nextResolve) {
        const result = nextResolve(specifier, context);
        const url = propagateRebuildQuery(result.url, context.parentURL);
        return url === result.url ? result : { ...result, url };
      },
    });
    hooksRegistered = true;
  }
  rebuildScopes.add(scopeHref(outputRoot));
  return true;
}
