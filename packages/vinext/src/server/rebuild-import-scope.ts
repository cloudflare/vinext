import nodeModule from "node:module";
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import { MessageChannel, type MessagePort } from "node:worker_threads";

/**
 * Query parameter the production server adds to a server entry's URL when it
 * imports the entry again after a rebuild to the same output path.
 */
export const REBUILD_IMPORT_PARAM = "vinext-rebuild";

/**
 * The output roots of each server entry imported again after a rebuild, one
 * group per entry: the file:// URLs, with a trailing slash, of the roots its
 * modules live in, each as given and canonical.
 */
const outputRootGroups = new Map<string, readonly string[]>();
let inThreadHooksRegistered = false;
/** The port the off-thread hook reads the groups from, once it is registered. */
let offThreadPort: MessagePort | undefined;
/** Whether Node's permission model refused to register the off-thread hook. */
let offThreadHookRefused = false;

function withTrailingSlash(href: string): string {
  return href.endsWith("/") ? href : `${href}/`;
}

/**
 * A root's URL as given and canonical: Node keys modules by the path they were
 * loaded through under `--preserve-symlinks`, and by the real path otherwise.
 */
function scopeHrefs(outputRoot: string): string[] {
  const lexical = withTrailingSlash(pathToFileURL(outputRoot).href);
  let canonical = lexical;
  try {
    canonical = withTrailingSlash(pathToFileURL(fs.realpathSync.native(outputRoot)).href);
  } catch {
    // A root that does not exist yet has no other path.
  }
  return canonical === lexical ? [lexical] : [lexical, canonical];
}

/**
 * The URL a module imported by `parentURL` should load under: a module in one
 * of a group's scopes imported by a rebuilt parent in a scope of the same
 * group is given the parent's rebuild token, so it gets an instance of its own
 * instead of the previous build's. The token crosses between the roots of one
 * entry, such as an entry outside its server directory and that directory. A
 * query or fragment the URL already has is kept, and a URL that already has a
 * rebuild token is left as it is.
 *
 * Packages in a node_modules directory below the root are left alone: a
 * dependency the output does not bundle is shared by every build, as it is in
 * production.
 *
 * Self-contained, without references to this module's bindings: the
 * off-thread hook embeds its source. Exported for direct unit testing.
 */
export function propagateRebuildQueryWithin(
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
    let root = "";
    for (const scope of scopes) {
      if (scope.length > root.length && child.path.startsWith(scope)) root = scope;
    }
    if (root === "") continue;
    if (`/${child.path.slice(root.length)}`.includes("/node_modules/")) return url;
    const query = child.query ? `${child.query}&` : "";
    return `${child.path}?${query}${param}=${encodeURIComponent(token)}${child.hash}`;
  }
  return url;
}

function propagateRebuildQuery(url: string, parentURL: string | undefined): string {
  return propagateRebuildQueryWithin(
    url,
    parentURL,
    outputRootGroups.values(),
    REBUILD_IMPORT_PARAM,
  );
}

/**
 * Register the resolve hook once: in-thread through `module.registerHooks`
 * (Node 22.15+), or off the main thread through `module.register` on Node
 * 22.0 to 22.14. The off-thread hook runs in another thread, so
 * {@link enableRebuildImportScope} sends it each new snapshot of the groups
 * through a port, which it reads
 * synchronously before each resolution: `postMessage` has queued a snapshot
 * by the time it returns, so an import started after a group is recorded is
 * resolved with it.
 *
 * Returns false when Node's permission model refuses `module.register`
 * (`--permission` without `--allow-worker`), so there is no hook.
 */
function registerRebuildHook(): boolean {
  const registerHooks = (nodeModule as Partial<typeof nodeModule>).registerHooks;
  if (typeof registerHooks === "function") {
    if (inThreadHooksRegistered) return true;
    registerHooks({
      resolve(specifier, context, nextResolve) {
        const result = nextResolve(specifier, context);
        const url = propagateRebuildQuery(result.url, context.parentURL);
        return url === result.url ? result : { ...result, url };
      },
    });
    inThreadHooksRegistered = true;
    return true;
  }
  if (offThreadPort) return true;
  if (offThreadHookRefused) return false;
  const source = `
    import { receiveMessageOnPort } from "node:worker_threads";
    const propagate = ${propagateRebuildQueryWithin.toString()};
    const param = ${JSON.stringify(REBUILD_IMPORT_PARAM)};
    let port;
    let groups;
    export function initialize(data) {
      ({ port, groups } = data);
    }
    export async function resolve(specifier, context, nextResolve) {
      for (let received; (received = receiveMessageOnPort(port)); ) groups = received.message;
      const result = await nextResolve(specifier, context);
      const url = propagate(result.url, context.parentURL, groups, param);
      return url === result.url ? result : { ...result, url };
    }
  `;
  const { port1, port2 } = new MessageChannel();
  try {
    nodeModule.register(`data:text/javascript,${encodeURIComponent(source)}`, {
      data: { port: port2, groups: [...outputRootGroups.values()] },
      transferList: [port2],
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_ACCESS_DENIED") throw error;
    port1.close();
    offThreadHookRefused = true;
    return false;
  }
  // Read synchronously by the hook, never listened to here.
  port1.unref();
  offThreadPort = port1;
  return true;
}

/**
 * Give the modules of a server output that is imported again after a rebuild
 * a module graph of their own. Returns the scopes of its roots.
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
 * never runs it.
 *
 * The scope covers `import` only. An output-local ES module that is loaded
 * through `require()` (Node 22.12+), by the entry-scoped `globalThis.require`
 * or by CommonJS, stays the instance the first `require()` of it loaded:
 * Node's CommonJS loader evaluates it under its bare file URL, whatever URL a
 * hook resolves it to, and keeps it in the ESM module map, which evicting
 * `require.cache` does not clear. For the same reason, an `import()` that an
 * output-local CommonJS module starts is not scoped either.
 */
function enableRebuildImportScope(...outputRoots: string[]): readonly string[] | undefined {
  const scopes = [...new Set(outputRoots.flatMap(scopeHrefs))].sort();
  const key = JSON.stringify(scopes);
  if (!outputRootGroups.has(key)) {
    outputRootGroups.set(key, scopes);
    offThreadPort?.postMessage([...outputRootGroups.values()]);
  }
  return registerRebuildHook() ? scopes : undefined;
}

/**
 * Drop the CommonJS modules of an entry's output roots from the `require`
 * cache before a rebuild of it is imported. Node caches CommonJS by file
 * name, whatever query the ESM graph imports it under, so the rebuilt graph,
 * and the entry-scoped `require` the production server installs, would
 * otherwise get the previous build's exports. Packages in a node_modules
 * directory below a root stay cached, as dependencies the output does not
 * bundle.
 */
function evictRebuiltCommonJs(cache: NodeJS.Require["cache"], scopes: readonly string[]): void {
  for (const filename of Object.keys(cache)) {
    const href = pathToFileURL(filename).href;
    let root = "";
    for (const scope of scopes) {
      if (scope.length > root.length && href.startsWith(scope)) root = scope;
    }
    if (root === "") continue;
    if (`/${href.slice(root.length)}`.includes("/node_modules/")) continue;
    delete cache[filename];
  }
}

/** The import of each rebuilt entry URL, so it is prepared and loaded once. */
const rebuiltEntryImports = new Map<string, Promise<unknown>>();

/**
 * Import an entry rebuilt to the same output path, under its cache-busted
 * `entryUrl`: enable the rebuild import scope of its output roots, drop their
 * CommonJS modules from `cache`, and `load` it.
 *
 * Done once per rebuilt entry URL: a later import of the same URL gets the
 * same module, and leaves the CommonJS modules its graph loaded in the cache,
 * so the entry and a later `require()` share them.
 *
 * When Node's permission model refuses the hook (Node 22.0 to 22.14 under
 * `--permission` without `--allow-worker`), the entry is only loaded, as it
 * was before the scope existed: under its cache-busted URL, with the previous
 * build's other modules and CommonJS.
 */
export function importRebuiltServerEntry<T>(
  entryUrl: string,
  outputRoots: readonly string[],
  cache: NodeJS.Require["cache"],
  load: () => Promise<T>,
): Promise<T> {
  const existing = rebuiltEntryImports.get(entryUrl);
  if (existing) return existing as Promise<T>;
  const scopes = enableRebuildImportScope(...outputRoots);
  if (!scopes) return load();
  evictRebuiltCommonJs(cache, scopes);
  const imported = load();
  rebuiltEntryImports.set(entryUrl, imported);
  return imported;
}
