import path from "pathslash";
import type { Rollup } from "vite";
import { stripViteModuleQuery } from "../utils/path.js";
import { createAppRouteGraphInterceptionId } from "../routing/app-route-ids.js";
import { actionOwnerRouteEntryIds } from "./action-owner-manifest.js";
import { collectNestedParallelSlotFiles, type AppRoute } from "../routing/app-route-graph.js";

type FontOwnerRoute = Parameters<typeof actionOwnerRouteEntryIds>[0] &
  Partial<Pick<AppRoute, "layoutTreePositions" | "templateTreePositions">>;

type ModuleGraphInfo = Pick<Rollup.ModuleInfo, "dynamicallyImportedIds" | "importedIds">;

/**
 * Which fonts each App Router render carries. A font is owned by the module
 * that calls its loader (see `vinext:font-owner` in `plugins/fonts.ts`), and a
 * render carries the fonts of the owners its files reach. Mirrors Next.js'
 * `next-font-manifest`, which lists each app entry's fonts.
 */
export type FontOwnerManifest = {
  /** Owner keys of each route's documents, by route pattern. A route that is missing has none. */
  routes: Record<string, string[]>;
  /** Owner keys of a render without a matched route, such as a route-miss 404. */
  routeless: string[];
  /**
   * The server-module owners whose font rules each route's RSC payload carries
   * for a client navigation, by route pattern: the route's own, and those of
   * intercepting route it renders for a soft navigation, by interception ID
   * (the `interceptionId` the request matched). Client
   * components load their fonts in the browser themselves, so they are left
   * out. A route that is missing has none.
   */
  navigation: Record<string, FontNavigationOwners>;
  /**
   * Owner keys of the standalone `app/global-not-found` render of a route-miss
   * 404, which skips the root layouts (Next.js' `/_global-not-found` entry).
   */
  globalNotFound: string[];
  /**
   * The hrefs of each server owner's font stylesheet, its CSS module (see
   * `plugins/font-css.ts`), by owner key. A render links those of the owners
   * it carries, whatever modules the server has run.
   */
  stylesheets?: Record<string, string[]>;
};

type FontNavigationOwners = { route?: string[]; intercepts?: Record<string, string[]> };

/** The key a font owner module is recorded under: its path relative to the root. */
export function fontOwnerKey(root: string, id: string): string {
  return path.relative(root, stripViteModuleQuery(id));
}

/**
 * The files of a route's own document render: its page, layouts, templates,
 * boundaries and parallel slots. A slot renders its page in its layout, or,
 * when it has no page, its default without that layout. Intercepting routes are left out. They render only on
 * a soft navigation, as entries of their own in Next.js.
 *
 * The files come in the order the route renders them, which is the order their
 * fonts' CSS is linked in: its layouts and templates from the root down, each
 * layout around the template of its segment, then its page, then each slot's
 * layouts and page (or default), then its nested slots' files.
 */
export function fontRouteFiles(route: FontOwnerRoute): string[] {
  const wrappers = [
    ...route.layouts.map((file, index) => ({
      file,
      position: route.layoutTreePositions?.[index] ?? index,
      template: 0,
    })),
    ...route.templates.map((file, index) => ({
      file,
      position: route.templateTreePositions?.[index] ?? Number.MAX_SAFE_INTEGER,
      template: 1,
    })),
  ].sort((a, b) => a.position - b.position || a.template - b.template);
  return inRenderOrder(
    [
      ...wrappers.map(({ file }) => file),
      route.pagePath,
      ...route.parallelSlots.flatMap((slot) =>
        slot.pagePath
          ? [
              slot.layoutPath,
              ...(slot.configLayoutPaths ?? []),
              slot.pagePath,
              ...collectNestedParallelSlotFiles(slot.nestedSlots),
            ]
          : slot.nestedSlots?.length
            ? [
                slot.layoutPath,
                slot.defaultPath,
                ...collectNestedParallelSlotFiles(slot.nestedSlots),
              ]
            : [slot.defaultPath],
      ),
    ],
    actionOwnerRouteEntryIds({
      ...route,
      parallelSlots: route.parallelSlots.map((slot) => ({
        ...slot,
        defaultPath: slot.pagePath ? null : slot.defaultPath,
        // The renderer wraps a slot's page in its layout, and its default only
        // when one of that layout's own slots matches (see
        // findNestedParallelSlots, which leaves `nestedSlots` empty otherwise).
        layoutPath: slot.pagePath || slot.nestedSlots?.length ? slot.layoutPath : null,
        interceptingRoutes: [],
      })),
      siblingIntercepts: [],
    }),
  );
}

/** `files` with those of `order` first, in its order. */
function inRenderOrder(
  order: readonly (string | null | undefined)[],
  files: readonly string[],
): string[] {
  const present = new Set(files);
  return [
    ...new Set([
      ...order.filter((file): file is string => typeof file === "string" && present.has(file)),
      ...files,
    ]),
  ];
}

/**
 * The files of each intercepting route a route renders for a soft navigation,
 * by the interception ID the request matcher gives it
 * (`server/app-rsc-route-matching.ts`).
 */
export function fontInterceptFiles(route: FontOwnerRoute): Map<string, string[]> {
  const own = new Set(fontRouteFiles(route));
  // The entries of the route with only this intercept left in it.
  const filesOf = (only: { layoutPaths: readonly (string | null)[]; pagePath: string | null }) =>
    inRenderOrder(
      [...only.layoutPaths, only.pagePath],
      actionOwnerRouteEntryIds({
        ...route,
        parallelSlots: route.parallelSlots.map((slot) => ({
          ...slot,
          interceptingRoutes: slot.interceptingRoutes.filter((intercept) => intercept === only),
        })),
        siblingIntercepts: route.siblingIntercepts.filter((intercept) => intercept === only),
      }).filter((file) => !own.has(file)),
    );
  const files = new Map<string, string[]>();
  for (const slot of route.parallelSlots) {
    if (typeof slot.id !== "string") continue;
    for (const intercept of slot.interceptingRoutes) {
      const id = createAppRouteGraphInterceptionId(
        slot.id,
        intercept.sourceMatchPattern,
        intercept.targetPattern,
      );
      files.set(id, filesOf(intercept));
    }
  }
  for (const intercept of route.siblingIntercepts) {
    if (typeof intercept.id === "string") files.set(intercept.id, filesOf(intercept));
  }
  return files;
}

/** The modules a module imports, each kind in source order. */
type ModuleImports = {
  readonly imported: readonly string[];
  readonly dynamic: readonly string[];
};

/** Each module of a build's graph with the modules it imports, statically or dynamically. */
export type ModuleGraphSnapshot = ReadonlyMap<string, ModuleImports>;

export function snapshotModuleGraph(
  ids: Iterable<string>,
  getModuleInfo: (id: string) => ModuleGraphInfo | null,
): ModuleGraphSnapshot {
  const graph = new Map<string, ModuleImports>();
  for (const id of ids) {
    const info = getModuleInfo(id);
    if (info) {
      graph.set(id, { imported: [...info.importedIds], dynamic: [...info.dynamicallyImportedIds] });
    }
  }
  return graph;
}

function importersOf(graph: ModuleGraphSnapshot): Map<string, string[]> {
  const importers = new Map<string, string[]>();
  for (const [importer, { imported, dynamic }] of graph) {
    for (const id of [...imported, ...dynamic]) {
      let list = importers.get(id);
      if (!list) importers.set(id, (list = []));
      list.push(importer);
    }
  }
  return importers;
}

/**
 * The modules that reach `target` through imports, `target` included. A
 * boundary module is reached but its imports are not walked, so nothing above
 * it reaches `target` through it.
 */
function modulesReaching(
  importers: ReadonlyMap<string, readonly string[]>,
  target: string,
  isBoundary: (id: string) => boolean = () => false,
): Set<string> {
  const reached = new Set([target]);
  const stack = [target];
  while (stack.length > 0) {
    for (const importer of importers.get(stack.pop()!) ?? []) {
      if (reached.has(importer) || isBoundary(importer)) continue;
      reached.add(importer);
      stack.push(importer);
    }
  }
  return reached;
}

/**
 * Build the route font manifest from a build's RSC and SSR graphs. Each owner
 * is walked up to the route files that import it, so the cost follows the
 * number of modules that load fonts, not the number of routes. A client
 * reference reaches the owners its SSR graph imports.
 */
export function buildFontOwnerManifest(options: {
  rsc: ModuleGraphSnapshot;
  ssr: ModuleGraphSnapshot;
  /** RSC client reference module ids, with the SSR module each resolves to. */
  clientReferences: ReadonlyMap<string, string>;
  isOwner: (id: string) => boolean;
  ownerKey: (id: string) => string;
  /**
   * Whether a module is a `next/font` loader. An owner's fonts take the
   * place of its first import of one among its imports.
   */
  isFontLoader?: (id: string) => boolean;
  /**
   * The canonical root files of each route's documents, and of each
   * intercepting route it renders (by interception ID), by route pattern.
   */
  routes: ReadonlyMap<
    string,
    { files: readonly string[]; interceptFiles: ReadonlyMap<string, readonly string[]> }
  >;
  routelessFiles: readonly string[];
  globalNotFoundFiles: readonly string[];
}): FontOwnerManifest {
  // The owner keys each RSC module brings in: its own (a server owner), or,
  // for a client reference, those its SSR graph reaches.
  const ownersByRscModule = new Map<string, Set<string>>();
  const serverOwnersByRscModule = new Map<string, Set<string>>();
  const addOwner = (owners: Map<string, Set<string>>, id: string, key: string) => {
    let keys = owners.get(id);
    if (!keys) owners.set(id, (keys = new Set()));
    keys.add(key);
  };

  const referencesBySsrModule = new Map<string, string[]>();
  for (const [rscId, ssrId] of options.clientReferences) {
    let references = referencesBySsrModule.get(ssrId);
    if (!references) referencesBySsrModule.set(ssrId, (references = []));
    references.push(rscId);
  }
  const ssrImporters = importersOf(options.ssr);
  for (const id of options.ssr.keys()) {
    if (!options.isOwner(id)) continue;
    const key = options.ownerKey(id);
    for (const reaching of modulesReaching(ssrImporters, id)) {
      for (const reference of referencesBySsrModule.get(reaching) ?? []) {
        addOwner(ownersByRscModule, reference, key);
      }
    }
  }
  // A client reference's RSC module is a proxy: its fonts load in the SSR graph.
  for (const id of options.rsc.keys()) {
    if (options.isOwner(id) && !options.clientReferences.has(id)) {
      const key = options.ownerKey(id);
      addOwner(ownersByRscModule, id, key);
      addOwner(serverOwnersByRscModule, id, key);
    }
  }

  const rootFiles = new Set([
    ...[...options.routes.values()].flatMap(({ files, interceptFiles }) => [
      ...files,
      ...[...interceptFiles.values()].flat(),
    ]),
    ...options.routelessFiles,
    ...options.globalNotFoundFiles,
  ]);
  const rscImporters = importersOf(options.rsc);
  const isClientReference = (id: string) => options.clientReferences.has(id);
  const reachingRoots = new Map<string, string[]>();
  const rootsReaching = (id: string) => {
    let roots = reachingRoots.get(id);
    if (!roots) {
      roots = [...modulesReaching(rscImporters, id, isClientReference)].filter((reaching) =>
        rootFiles.has(reaching),
      );
      reachingRoots.set(id, roots);
    }
    return roots;
  };
  // The modules a server owner is reached from, through server modules.
  const reachesServerOwner = new Set<string>();
  for (const id of serverOwnersByRscModule.keys()) {
    for (const reaching of modulesReaching(rscImporters, id, isClientReference)) {
      reachesServerOwner.add(reaching);
    }
  }
  // The server owners `files` reach, in the order their font CSS is imported:
  // depth first in import order, each owner's own at its first `next/font`
  // import, where Next.js' font transform puts the CSS imports of its calls
  // (or after its imports, when the graph has no such import). The files'
  // static graphs all load before a render, which then loads the dynamic
  // imports, so those come once every file's static graph has, in the order
  // their importers evaluate. Their stylesheets are linked in this order, as
  // Next.js orders the CSS a route's modules import, so a later font's rule
  // still wins the cascade.
  const isFontLoader = options.isFontLoader ?? (() => false);
  const evaluationOrder = (files: readonly string[]) => {
    const order = new Map<string, number>();
    const visited = new Set<string>();
    const frames: { id: string; next: number }[] = [];
    const pending: string[] = [];
    const placeOwn = (id: string) => {
      for (const key of serverOwnersByRscModule.get(id) ?? []) {
        if (!order.has(key)) order.set(key, order.size);
      }
    };
    const enter = (id: string) => {
      if (visited.has(id) || !reachesServerOwner.has(id)) return;
      visited.add(id);
      frames.push({ id, next: 0 });
    };
    const walk = (root: string) => {
      enter(root);
      while (frames.length > 0) {
        const frame = frames[frames.length - 1]!;
        const imported = options.rsc.get(frame.id)?.imported ?? [];
        if (frame.next < imported.length) {
          const id = imported[frame.next++]!;
          if (isFontLoader(id)) placeOwn(frame.id);
          enter(id);
          continue;
        }
        frames.pop();
        placeOwn(frame.id);
        pending.push(...(options.rsc.get(frame.id)?.dynamic ?? []));
      }
    };
    for (const file of files) walk(file);
    for (let index = 0; index < pending.length; index++) walk(pending[index]!);
    return order;
  };
  const ownersByFile = (ownersByModule: ReadonlyMap<string, ReadonlySet<string>>) => {
    const byFile = new Map<string, Set<string>>();
    for (const [id, keys] of ownersByModule) {
      for (const root of rootsReaching(id)) {
        for (const key of keys) addOwner(byFile, root, key);
      }
    }
    return (files: readonly string[]) => {
      const owners = [...new Set(files.flatMap((file) => [...(byFile.get(file) ?? [])]))].sort();
      if (owners.length < 2) return owners;
      // Server owners in evaluation order, then client ones, which link no
      // stylesheet, by key.
      const order = evaluationOrder(files);
      const rank = (key: string) => order.get(key) ?? order.size;
      return owners.sort((a, b) => rank(a) - rank(b));
    };
  };
  const ownersOf = ownersByFile(ownersByRscModule);
  const serverOwnersOf = ownersByFile(serverOwnersByRscModule);

  const manifest: FontOwnerManifest = {
    routes: {},
    routeless: ownersOf(options.routelessFiles),
    globalNotFound: ownersOf(options.globalNotFoundFiles),
    navigation: {},
  };
  // Most routes load no font of their own; leave them out.
  for (const [pattern, { files, interceptFiles }] of options.routes) {
    const owners = ownersOf(files);
    if (owners.length > 0) manifest.routes[pattern] = owners;
    const navigation: FontNavigationOwners = {};
    const routeOwners = serverOwnersOf(files);
    if (routeOwners.length > 0) navigation.route = routeOwners;
    for (const [id, filesOfIntercept] of interceptFiles) {
      const interceptOwners = serverOwnersOf(filesOfIntercept);
      if (interceptOwners.length > 0) (navigation.intercepts ??= {})[id] = interceptOwners;
    }
    if (navigation.route || navigation.intercepts) manifest.navigation[pattern] = navigation;
  }
  return manifest;
}
