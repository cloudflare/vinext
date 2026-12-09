import nodeModule from "node:module";
import { pathToFileURL } from "node:url";
import fs from "node:fs";

/**
 * Query parameter the production server adds to a server entry's URL when it
 * imports the entry again after a rebuild to the same output path.
 */
export const REBUILD_IMPORT_PARAM = "vinext-rebuild";

/**
 * The output roots served after a rebuild, one group per entry: the canonical
 * file:// URLs, with a trailing slash, of the roots its modules live in.
 */
const rebuildScopes = new Map<string, readonly string[]>();
let inThreadHooksRegistered = false;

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

/**
 * The URL a module imported by `parentURL` should load under: a module of one
 * of a group's scopes imported by a rebuilt parent in a scope of the same
 * group is given the parent's rebuild token, so it gets an instance of its own
 * instead of the previous build's. A query or fragment the URL already has is
 * kept. The token crosses between the roots of one entry, an entry outside its
 * server directory and that directory, and never into another entry's roots.
 *
 * Packages in a node_modules directory below the scope are left alone: a
 * dependency the output does not bundle is shared by every build, as it is in
 * production.
 *
 * Self-contained, without references to this module's bindings: the
 * off-thread hook embeds its source.
 */
function propagateRebuildQueryWithin(
  url: string,
  parentURL: string | undefined,
  groups: Iterable<readonly string[]>,
  param: string,
): string {
  const split = (href: string) => {
    const hashAt = href.indexOf("#");
    const beforeHash = hashAt === -1 ? href : href.slice(0, hashAt);
    const queryAt = beforeHash.indexOf("?");
    return {
      path: queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt),
      query: queryAt === -1 ? "" : beforeHash.slice(queryAt + 1),
      hash: hashAt === -1 ? "" : href.slice(hashAt),
    };
  };
  if (!parentURL?.startsWith("file:") || !url.startsWith("file:")) return url;
  const parent = split(parentURL);
  const token = new URLSearchParams(parent.query).get(param);
  if (token === null) return url;
  const child = split(url);
  if (new URLSearchParams(child.query).has(param)) return url;
  for (const scopes of groups) {
    if (!scopes.some((scope) => parent.path.startsWith(scope))) continue;
    for (const scope of scopes) {
      if (!child.path.startsWith(scope)) continue;
      // A package of this scope can still be the output of a scope nested in it.
      if (`/${child.path.slice(scope.length)}`.includes("/node_modules/")) continue;
      const rebuild = `${param}=${encodeURIComponent(token)}`;
      return `${child.path}?${child.query ? `${child.query}&` : ""}${rebuild}${child.hash}`;
    }
  }
  return url;
}

/**
 * {@link propagateRebuildQueryWithin} for the output roots enabled in this
 * process. Exported for direct unit testing.
 */
export function propagateRebuildQuery(url: string, parentURL: string | undefined): string {
  return propagateRebuildQueryWithin(url, parentURL, rebuildScopes.values(), REBUILD_IMPORT_PARAM);
}

/**
 * The resolve hook for Node releases without `module.registerHooks` (22.0 to
 * 22.14): an off-thread `module.register` hook, one per group of output roots,
 * which `register` has initialized by the time it returns.
 *
 * The group is part of the hook's source, so each group's hook has a URL of
 * its own: the loader thread caches a hook module by URL, and hooks sharing
 * one would share its scopes.
 *
 * An asynchronous hook only reaches `import`: an output-local ES module the
 * rebuilt entry loads through `require()` (Node 22.12+) stays the previous
 * build's on these releases.
 */
function registerOffThreadRebuildScope(scopes: readonly string[]): void {
  const source = `
    const propagate = ${propagateRebuildQueryWithin.toString()};
    const groups = [${JSON.stringify(scopes)}];
    const param = ${JSON.stringify(REBUILD_IMPORT_PARAM)};
    export async function resolve(specifier, context, nextResolve) {
      const result = await nextResolve(specifier, context);
      const url = propagate(result.url, context.parentURL, groups, param);
      return url === result.url ? result : { ...result, url };
    }
  `;
  nodeModule.register(`data:text/javascript,${encodeURIComponent(source)}`);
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
 * entry's `outputRoots` the importer's rebuild token, so the token spreads
 * through the whole rebuilt graph. It is registered on the first rebuild
 * only, so a process that imports each entry once (any production server)
 * never runs it. It runs in-thread through `module.registerHooks` (Node
 * 22.15+), and off the main thread through `module.register` before that.
 * Under Node's permission model without worker access, which that needs,
 * there is no hook on those releases, and only the entry is imported again.
 */
export function enableRebuildImportScope(...outputRoots: string[]): void {
  const scopes = [...new Set(outputRoots.map(scopeHref))].sort();
  const key = JSON.stringify(scopes);
  if (rebuildScopes.has(key)) return;
  const registerHooks = (nodeModule as Partial<typeof nodeModule>).registerHooks;
  if (typeof registerHooks !== "function") {
    if (process.permission && !process.permission.has("worker")) return;
    registerOffThreadRebuildScope(scopes);
  } else if (!inThreadHooksRegistered) {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        const result = nextResolve(specifier, context);
        const url = propagateRebuildQuery(result.url, context.parentURL);
        return url === result.url ? result : { ...result, url };
      },
    });
    inThreadHooksRegistered = true;
  }
  rebuildScopes.set(key, scopes);
}

/**
 * Drop the CommonJS modules of an output root from the `require` cache before
 * a rebuild of it is imported. Node caches CommonJS by file name, whatever
 * query the ESM graph imports it under, so the rebuilt graph, and the
 * entry-scoped `require` the production server installs, would otherwise get
 * the previous build's exports. Packages in a node_modules directory below
 * the root stay cached, as dependencies the output does not bundle.
 */
function evictRebuiltCommonJs(cache: NodeJS.Require["cache"], outputRoot: string): void {
  const scope = scopeHref(outputRoot);
  for (const filename of Object.keys(cache)) {
    const href = pathToFileURL(filename).href;
    if (!href.startsWith(scope)) continue;
    if (`/${href.slice(scope.length)}`.includes("/node_modules/")) continue;
    delete cache[filename];
  }
}

/** The import of each rebuilt entry URL, so it is prepared and loaded once. */
const rebuiltEntryImports = new Map<string, Promise<unknown>>();
/** The latest rebuilt entry import of each output root, by its scope href. */
const outputRootImports = new Map<string, Promise<unknown>>();

/**
 * Import an entry rebuilt to the same output path, under its cache-busted
 * `entryUrl`: enable the rebuild import scope of its output roots, drop their
 * CommonJS modules from `cache`, and `load` it.
 *
 * Done once per rebuilt entry URL: a later import of the same URL gets the
 * module already loaded, and leaves the CommonJS modules its graph loaded in
 * the cache, so the entry and a later `require()` share them. An import whose
 * output roots overlap another rebuilt entry's (the same root, or one nested
 * in the other) waits for it to settle first, so an eviction never lands in
 * the middle of a graph's evaluation.
 *
 * The token and the eviction belong to the entry: the production server
 * imports one entry per output root (the App Router RSC entry, which loads the
 * Pages SSR entry through its own graph, or the Pages Router server entry).
 */
export function importRebuiltServerEntry<T>(
  entryUrl: string,
  outputRoots: readonly string[],
  cache: NodeJS.Require["cache"],
  load: () => Promise<T>,
): Promise<T> {
  const existing = rebuiltEntryImports.get(entryUrl);
  if (existing) return existing as Promise<T>;
  const roots = [...new Set(outputRoots.map(scopeHref))];
  const previous = [...outputRootImports].flatMap(([other, pending]) =>
    roots.some((root) => root.startsWith(other) || other.startsWith(root)) ? [pending] : [],
  );
  const imported = Promise.allSettled(previous).then(() => {
    enableRebuildImportScope(...outputRoots);
    for (const root of outputRoots) evictRebuiltCommonJs(cache, root);
    return load();
  });
  rebuiltEntryImports.set(entryUrl, imported);
  // A failed import is prepared again when it is retried.
  imported.catch(() => {
    if (rebuiltEntryImports.get(entryUrl) === imported) rebuiltEntryImports.delete(entryUrl);
  });
  const settled = imported.then(
    () => undefined,
    () => undefined,
  );
  for (const root of roots) outputRootImports.set(root, settled);
  return imported;
}
