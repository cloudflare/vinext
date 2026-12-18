import nodeModule from "node:module";
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { MessageChannel, type MessagePort } from "node:worker_threads";

/**
 * Query parameter the production server adds to a server entry's URL when it
 * imports the entry again after a rebuild to the same output path.
 */
export const REBUILD_IMPORT_PARAM = "vinext-rebuild";

/**
 * The output roots of each server entry imported in this process, one group
 * per entry: the file:// URLs, with a trailing slash, of the roots its modules
 * live in, each as given and canonical. A module belongs to the most specific
 * root that contains it.
 */
const outputRootGroups = new Map<string, readonly string[]>();
/**
 * For each group an entry import added that no import of it has loaded
 * successfully yet, how many such imports are still running.
 */
const unconfirmedGroups = new Map<string, number>();
let inThreadHooksRegistered = false;
/** The groups last given to the off-thread hook, once it is registered. */
let offThreadGroups: string | undefined;
/** The port the off-thread hook reads the groups from. */
let offThreadPort: MessagePort | undefined;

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

/** The scopes of an entry's output roots, as {@link outputRootGroups} keeps them. */
function outputScopes(outputRoots: readonly string[]): string[] {
  return [...new Set(outputRoots.flatMap(scopeHrefs))].sort();
}

/**
 * Record the output roots of a server entry the production server imports,
 * so that the rebuild of another entry's roots leaves the modules of these
 * alone. Returns the group's scopes.
 */
export function registerServerOutputRoots(...outputRoots: string[]): readonly string[] {
  const scopes = outputScopes(outputRoots);
  unconfirmedGroups.delete(JSON.stringify(scopes));
  return recordScopes(scopes);
}

function recordScopes(scopes: readonly string[]): readonly string[] {
  const key = JSON.stringify(scopes);
  const existing = outputRootGroups.get(key);
  if (existing) return existing;
  outputRootGroups.set(key, scopes);
  // The off-thread hook only knows the groups it was given, and a new group
  // can take modules over from one it knows.
  if (offThreadGroups !== undefined) refreshOffThreadRebuildScope();
  return scopes;
}

/**
 * Record the group of an entry import about to be loaded, and `load` it. A
 * group the import added is dropped again if the import fails, and every
 * other import of it that started meanwhile has failed too: otherwise a
 * failed nested entry would stay the owner of its modules, and an outer
 * entry's rebuild would neither scope nor evict them. A group already owned
 * before the import stays.
 */
function loadUnderScopes<T>(
  roots: readonly string[],
  load: (group: readonly string[]) => Promise<T>,
): Promise<T> {
  const key = JSON.stringify(roots);
  const claims = unconfirmedGroups.get(key);
  const owned = outputRootGroups.has(key) && claims === undefined;
  const group = recordScopes(roots);
  if (owned) return load(group);
  unconfirmedGroups.set(key, (claims ?? 0) + 1);
  const settle = (loaded: boolean) => {
    const left = unconfirmedGroups.get(key);
    // Another import of the group has loaded it.
    if (left === undefined) return;
    if (loaded) {
      unconfirmedGroups.delete(key);
    } else if (left > 1) {
      unconfirmedGroups.set(key, left - 1);
    } else {
      unconfirmedGroups.delete(key);
      outputRootGroups.delete(key);
      // The off-thread hook was given the group too.
      if (offThreadGroups !== undefined) refreshOffThreadRebuildScope();
    }
  };
  // Run in this tick, with a synchronous throw turned into a rejection.
  return new Promise<T>((resolve) => resolve(load(group))).then(
    (value) => {
      settle(true);
      return value;
    },
    (error: unknown) => {
      settle(false);
      throw error;
    },
  );
}

/**
 * The URL a module imported by `parentURL` should load under: a module of one
 * of a group's scopes imported by a rebuilt parent in a scope of the same
 * group is given the parent's rebuild token, so it gets an instance of its own
 * instead of the previous build's. A query or fragment the URL already has is
 * kept. The token crosses between the roots of one entry, an entry outside its
 * server directory and that directory, and never into another entry's roots:
 * each module belongs to the most specific scope that contains it, so the
 * output of an entry nested in another's root is that entry's own.
 *
 * Packages in a node_modules directory below the scope are left alone: a
 * dependency the output does not bundle is shared by every build, as it is in
 * production.
 *
 * A URL that already has a rebuild token is left as it is: the hook of
 * another loaded copy of this module, which knows other groups, may have
 * given it.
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
  const all = [...groups];
  const owner = (path: string) => {
    let best = "";
    for (const scopes of all) {
      for (const scope of scopes) {
        if (scope.length > best.length && path.startsWith(scope)) best = scope;
      }
    }
    return best;
  };
  const parentScope = owner(parent.path);
  const childScope = owner(child.path);
  if (parentScope === "" || childScope === "") return url;
  if (`/${child.path.slice(childScope.length)}`.includes("/node_modules/")) return url;
  const sameEntry = all.some(
    (scopes) => scopes.includes(parentScope) && scopes.includes(childScope),
  );
  if (!sameEntry) return url;
  const query = child.query ? `${child.query}&` : "";
  return `${child.path}?${query}${param}=${encodeURIComponent(token)}${child.hash}`;
}

/**
 * {@link propagateRebuildQueryWithin} for the output roots known in this
 * process. Exported for direct unit testing.
 */
export function propagateRebuildQuery(url: string, parentURL: string | undefined): string {
  return propagateRebuildQueryWithin(
    url,
    parentURL,
    outputRootGroups.values(),
    REBUILD_IMPORT_PARAM,
  );
}

/**
 * The resolve hook for Node releases without `module.registerHooks` (22.0 to
 * 22.14): an off-thread `module.register` hook, which `register` has
 * initialized by the time it returns. It runs in another thread, so it is
 * registered once and sent each new snapshot of the groups through a port. It
 * reads the port synchronously before each resolution, and `postMessage` has
 * queued a snapshot by the time it returns, so an import started after a
 * group is recorded is resolved with it.
 *
 * Each copy of this module registers a hook of its own: the loader thread
 * caches a hook module by URL, so the source carries an id, and another
 * copy's registration never initializes this one's hook with its port.
 */
function refreshOffThreadRebuildScope(): void {
  const groups = [...outputRootGroups.values()];
  const serialized = JSON.stringify(groups);
  if (serialized === offThreadGroups) return;
  if (offThreadPort) {
    offThreadPort.postMessage(groups);
    offThreadGroups = serialized;
    return;
  }
  const source = `
    // ${randomUUID()}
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
  nodeModule.register(`data:text/javascript,${encodeURIComponent(source)}`, {
    data: { port: port2, groups },
    transferList: [port2],
  });
  // Read synchronously by the hook, never listened to here.
  port1.unref();
  offThreadPort = port1;
  offThreadGroups = serialized;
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
 *
 * The scope covers `import` only. An output-local ES module that is loaded
 * through `require()` (Node 22.12+), by the entry-scoped `globalThis.require`
 * or by CommonJS, stays the instance the first `require()` of it loaded, on
 * every release: Node's CommonJS loader evaluates it under its bare file URL,
 * whatever URL a hook resolves it to, and keeps it in the ESM module map,
 * which evicting `require.cache` does not clear. For the same reason, an
 * `import()` that an output-local CommonJS module starts has the module's bare
 * file URL as its parent, so the module it imports is not scoped either, and
 * stays the instance an earlier build loaded.
 */
export function enableRebuildImportScope(...outputRoots: string[]): void {
  registerServerOutputRoots(...outputRoots);
  registerRebuildHook();
}

function registerRebuildHook(): void {
  const registerHooks = (nodeModule as Partial<typeof nodeModule>).registerHooks;
  if (typeof registerHooks !== "function") {
    if (process.permission && !process.permission.has("worker")) return;
    refreshOffThreadRebuildScope();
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
}

/**
 * Drop the CommonJS modules of an entry's output roots from the `require`
 * cache before a rebuild of it is imported. Node caches CommonJS by file
 * name, whatever query the ESM graph imports it under, so the rebuilt graph,
 * and the entry-scoped `require` the production server installs, would
 * otherwise get the previous build's exports. Packages in a node_modules
 * directory below a root stay cached, as dependencies the output does not
 * bundle, and so do the modules of another entry's root nested in one of
 * these: that entry still holds them.
 */
function evictRebuiltCommonJs(cache: NodeJS.Require["cache"], group: readonly string[]): void {
  const scopes = [...outputRootGroups.values()].flat();
  for (const filename of Object.keys(cache)) {
    const href = pathToFileURL(filename).href;
    let owner = "";
    for (const scope of scopes) {
      if (scope.length > owner.length && href.startsWith(scope)) owner = scope;
    }
    if (!group.includes(owner)) continue;
    if (`/${href.slice(owner.length)}`.includes("/node_modules/")) continue;
    delete cache[filename];
  }
}

/** The import of each rebuilt entry URL, so it is prepared and loaded once. */
const rebuiltEntryImports = new Map<string, Promise<unknown>>();
/** How many imports of each rebuilt entry URL have failed. */
const failedEntryImports = new Map<string, number>();

/**
 * The URL a rebuilt entry is loaded under: the entry's own, or, after an
 * import of it failed, one with a rebuild token of its own, so a retry gets a
 * fresh graph instead of modules the failed import cached.
 */
function rebuiltEntryAttemptUrl(entryUrl: string, failures: number): string {
  if (failures === 0) return entryUrl;
  const url = new URL(entryUrl);
  url.searchParams.set(
    REBUILD_IMPORT_PARAM,
    `${url.searchParams.get(REBUILD_IMPORT_PARAM)}-retry${failures}`,
  );
  return url.href;
}
/** An entry import, first or rebuilt, that has not settled yet. */
type PendingImport = {
  /**
   * The scopes of its output roots, as of the last time it was checked
   * against the other pending imports: once it is loaded, those it is
   * loaded under.
   */
  roots: readonly string[];
  /** Whether it drops CommonJS modules from the cache: a rebuilt import. */
  evicts: boolean;
  /** The pending imports it waits for before it is loaded. */
  after: Set<PendingImport>;
  /** Settled once the import has, and it has left {@link pendingImports}. */
  settled: Promise<void>;
};

const pendingImports = new Set<PendingImport>();

function waitsFor(pending: PendingImport, other: PendingImport): boolean {
  const seen = new Set<PendingImport>();
  const visit = (current: PendingImport): boolean => {
    if (seen.has(current)) return false;
    seen.add(current);
    for (const before of current.after) {
      if (before === other || visit(before)) return true;
    }
    return false;
  };
  return visit(pending);
}

/**
 * Track an entry import of `outputRoots` and `run` it with their scopes once
 * no other pending import overlaps them (the same root, or one nested in the
 * other) that must go first: any import for a rebuild, which evicts, and only
 * rebuilds for a first import. An import queued after this one, which waits
 * for it, never holds it up.
 *
 * The scopes are worked out again each time it is about to be run, and the
 * import is run in the same tick as the last check: an output symlink
 * retargeted while it waits makes it wait for the imports of the new target
 * too, and it is run, and its ownership recorded, under the scopes it was
 * last checked against.
 */
function trackImport<T>(
  outputRoots: readonly string[],
  evicts: boolean,
  run: (roots: readonly string[]) => Promise<T>,
): Promise<T> {
  const pending: PendingImport = {
    roots: outputScopes(outputRoots),
    evicts,
    after: new Set(),
    settled: Promise.resolve(),
  };
  const proceed = async (): Promise<T> => {
    for (;;) {
      const roots = outputScopes(outputRoots);
      pending.roots = roots;
      const ahead: Promise<void>[] = [];
      for (const other of pendingImports) {
        if (other === pending || (!evicts && !other.evicts)) continue;
        const overlaps = other.roots.some((scope) =>
          roots.some((root) => root.startsWith(scope) || scope.startsWith(root)),
        );
        if (!overlaps || waitsFor(other, pending)) continue;
        pending.after.add(other);
        ahead.push(other.settled);
      }
      if (ahead.length === 0) return run(roots);
      await Promise.allSettled(ahead);
    }
  };
  pendingImports.add(pending);
  const imported = proceed();
  const leave = () => {
    pendingImports.delete(pending);
    pending.after.clear();
  };
  pending.settled = imported.then(leave, leave);
  return imported;
}

/**
 * Import a server entry the first time, under its bare URL: record its output
 * roots, so that the rebuild of another entry's roots leaves its modules
 * alone. Only a rebuilt import evicts CommonJS modules, so a first import
 * waits for the pending rebuilds of overlapping roots, and a rebuild queued
 * after it waits for it in turn: an eviction never lands in the middle of its
 * evaluation. With no such rebuild, as in any production server, it is
 * loaded at once.
 *
 * Its roots are recorded when it is loaded, not while it waits: a rebuild it
 * waits for evicts and resolves against the owners modules had before this
 * import, so a module of these roots that the rebuilt entry's previous build
 * loaded is loaded again, for the rebuild and for this import alike.
 */
export function importFirstServerEntry<T>(
  outputRoots: readonly string[],
  load: () => Promise<T>,
): Promise<T> {
  return trackImport(outputRoots, false, (roots) => loadUnderScopes(roots, () => load()));
}

/**
 * Import an entry rebuilt to the same output path, under its cache-busted
 * `entryUrl`: enable the rebuild import scope of its output roots, drop their
 * CommonJS modules from `cache`, and `load` it.
 *
 * Done once per rebuilt entry URL: a later import of the same URL gets the
 * module already loaded, and leaves the CommonJS modules its graph loaded in
 * the cache, so the entry and a later `require()` share them. A failed import
 * is retried from scratch: Node keeps the modules it cached by their URLs, a
 * rejection or a module of a partly written output, so the retry is loaded
 * under a rebuild token of its own, after dropping the CommonJS modules
 * again. `load` imports the URL it is given. It waits for
 * every pending entry import, first or rebuilt, whose output roots overlap
 * its own (the same root, or one nested in the other), and every import of
 * an overlapping root queued after it waits for it, so an eviction never
 * lands in the middle of a graph's evaluation. Its roots are recorded when
 * it is loaded, not while it waits, for the same reason as a first import's.
 *
 * The token and the eviction belong to the entry: the production server
 * imports one entry per output root (the App Router RSC entry, which loads the
 * Pages SSR entry through its own graph, or the Pages Router server entry).
 */
export function importRebuiltServerEntry<T>(
  entryUrl: string,
  outputRoots: readonly string[],
  cache: NodeJS.Require["cache"],
  load: (url: string) => Promise<T>,
): Promise<T> {
  const existing = rebuiltEntryImports.get(entryUrl);
  if (existing) return existing as Promise<T>;
  const failures = failedEntryImports.get(entryUrl) ?? 0;
  const attemptUrl = rebuiltEntryAttemptUrl(entryUrl, failures);
  const imported = trackImport(outputRoots, true, (roots) =>
    loadUnderScopes(roots, (group) => {
      registerRebuildHook();
      evictRebuiltCommonJs(cache, group);
      return load(attemptUrl);
    }),
  );
  rebuiltEntryImports.set(entryUrl, imported);
  imported.then(
    () => failedEntryImports.delete(entryUrl),
    () => {
      rebuiltEntryImports.delete(entryUrl);
      failedEntryImports.set(entryUrl, failures + 1);
    },
  );
  return imported;
}
