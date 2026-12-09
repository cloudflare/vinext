import type { RscPluginManager } from "@vitejs/plugin-rsc";
import type { Rollup } from "vite";
import type { AppRoute } from "../routing/app-route-graph.js";
import { interceptLayoutSlotModulePaths } from "../routing/app-route-graph.js";
import { memoizeByKey } from "../utils/memoize-by-key.js";

type ActionOwnerRoute = Pick<
  AppRoute,
  | "errorPath"
  | "errorPaths"
  | "forbiddenPath"
  | "forbiddenPaths"
  | "layoutErrorPaths"
  | "layouts"
  | "loadingPath"
  | "loadingPaths"
  | "notFoundPath"
  | "notFoundPaths"
  | "pagePath"
  | "parallelSlots"
  | "pattern"
  | "segmentForbiddenPaths"
  | "segmentNotFoundPaths"
  | "segmentUnauthorizedPaths"
  | "siblingIntercepts"
  | "templates"
  | "unauthorizedPath"
  | "unauthorizedPaths"
>;

export type ActionOwnerRouteReachability = Map<
  string,
  {
    clientReferenceImportIds: Set<string>;
    serverReferenceIds: Set<string>;
  }
>;

type ActionOwnerModuleInfo = Pick<Rollup.ModuleInfo, "dynamicallyImportedIds" | "importedIds">;

type ActionOwnerReferenceMaps = {
  clientReferenceMetaMap: RscPluginManager["clientReferenceMetaMap"];
  serverReferenceMetaMap: RscPluginManager["serverReferences"]["metaMap"];
};

export function actionOwnerRouteEntryIds(route: ActionOwnerRoute): string[] {
  return [
    route.pagePath,
    ...route.layouts,
    ...route.templates,
    route.loadingPath,
    ...(route.loadingPaths ?? []),
    route.errorPath,
    ...(route.layoutErrorPaths ?? []),
    ...(route.errorPaths ?? []),
    route.notFoundPath,
    ...(route.notFoundPaths ?? []),
    route.forbiddenPath,
    ...(route.forbiddenPaths ?? []),
    route.unauthorizedPath,
    ...(route.unauthorizedPaths ?? []),
    ...(route.segmentNotFoundPaths ?? []),
    ...(route.segmentForbiddenPaths ?? []),
    ...(route.segmentUnauthorizedPaths ?? []),
    ...route.parallelSlots.flatMap((slot) => [
      slot.pagePath,
      slot.defaultPath,
      slot.layoutPath,
      ...(slot.configLayoutPaths ?? []),
      ...interceptLayoutSlotModulePaths({ layoutSlots: slot.configLayoutSlots }),
      slot.loadingPath,
      ...(slot.loadingPaths ?? []),
      slot.errorPath,
      ...(slot.errorPaths ?? []),
      slot.notFoundPath,
      ...(slot.notFoundPaths ?? []),
      ...slot.interceptingRoutes.flatMap((intercept) => [
        intercept.pagePath,
        intercept.ownerDefaultPath,
        ...intercept.layoutPaths,
        ...(intercept.loadingPaths ?? []),
        intercept.notFoundPath,
        intercept.forbiddenPath,
        intercept.unauthorizedPath,
        ...(intercept.notFoundPaths ?? []),
        ...(intercept.forbiddenPaths ?? []),
        ...(intercept.unauthorizedPaths ?? []),
        ...(intercept.errorPaths ?? []),
        ...interceptLayoutSlotModulePaths(intercept),
      ]),
    ]),
    ...route.siblingIntercepts.flatMap((intercept) => [
      intercept.pagePath,
      ...intercept.layoutPaths,
      ...(intercept.loadingPaths ?? []),
      intercept.notFoundPath,
      intercept.forbiddenPath,
      intercept.unauthorizedPath,
      ...(intercept.notFoundPaths ?? []),
      ...(intercept.forbiddenPaths ?? []),
      ...(intercept.unauthorizedPaths ?? []),
      ...(intercept.errorPaths ?? []),
      ...interceptLayoutSlotModulePaths(intercept),
    ]),
  ].filter((value): value is string => typeof value === "string");
}

// Every route walks the same module graph, and each Rolldown getModuleInfo()
// call crosses into native code, so look each module up once per build pass.
function memoizeModuleInfo(
  getModuleInfo: (id: string) => ActionOwnerModuleInfo | null,
): (id: string) => ActionOwnerModuleInfo | null {
  const cache = new Map<string, ActionOwnerModuleInfo | null>();
  return (id) => {
    let info = cache.get(id);
    if (info === undefined) {
      info = getModuleInfo(id);
      cache.set(id, info);
    }
    return info;
  };
}

export function collectReachableActionReferences(
  options: {
    canonicalizeModuleId?: (id: string) => string;
    getModuleInfo: (id: string) => ActionOwnerModuleInfo | null;
    roots: readonly string[];
  } & ActionOwnerReferenceMaps,
): {
  clientReferenceImportIds: Set<string>;
  serverReferenceIds: Set<string>;
} {
  const canonicalizeModuleId = options.canonicalizeModuleId ?? ((id: string) => id);
  const clientReferenceImportIds = new Set<string>();
  const serverReferenceIds = new Set<string>();
  const visited = new Set<string>();
  const queue = options.roots.map(canonicalizeModuleId);

  for (let index = 0; index < queue.length; index++) {
    const id = queue[index]!;
    if (visited.has(id)) continue;
    visited.add(id);

    const clientReference = options.clientReferenceMetaMap[id];
    if (clientReference) {
      clientReferenceImportIds.add(clientReference.importId);
    }

    const serverReference = options.serverReferenceMetaMap.get(id);
    if (serverReference) {
      for (const exportName of serverReference.exportNames) {
        serverReferenceIds.add(`${serverReference.referenceKey}#${exportName}`);
      }
    }

    const info = options.getModuleInfo(id);
    for (const importedId of [
      ...(info?.importedIds ?? []),
      ...(info?.dynamicallyImportedIds ?? []),
    ]) {
      if (!visited.has(importedId)) queue.push(importedId);
    }
  }

  return { clientReferenceImportIds, serverReferenceIds };
}

export function collectRscActionReachability(
  options: {
    canonicalizeModuleId?: (id: string) => string;
    getModuleInfo: (id: string) => ActionOwnerModuleInfo | null;
    /**
     * The module ids a route entry file can have in the RSC graph. An Edge
     * route's files are built as their own runtime-qualified copies
     * (plugins/app-route-runtime.ts), so the bare file id is not in its graph.
     */
    routeModuleIds?: (id: string) => readonly string[];
    routes: readonly ActionOwnerRoute[];
    sharedRoots?: readonly string[];
  } & ActionOwnerReferenceMaps,
): ActionOwnerRouteReachability {
  const getModuleInfo = memoizeModuleInfo(options.getModuleInfo);
  // Canonicalizing is a realpath call, and every route lists the shared
  // layouts and boundaries again: once per path for the whole pass.
  const canonicalizeModuleId = options.canonicalizeModuleId
    ? memoizeByKey(options.canonicalizeModuleId)
    : (id: string) => id;
  const routeModuleIds = options.routeModuleIds ?? ((id: string) => [id]);
  const routeReachability: ActionOwnerRouteReachability = new Map(
    options.routes.map((route) => [
      route.pattern,
      collectReachableActionReferences({
        canonicalizeModuleId,
        clientReferenceMetaMap: options.clientReferenceMetaMap,
        getModuleInfo,
        roots: actionOwnerRouteEntryIds(route).flatMap((id) =>
          routeModuleIds(canonicalizeModuleId(id)),
        ),
        serverReferenceMetaMap: options.serverReferenceMetaMap,
      }),
    ]),
  );
  if (options.sharedRoots?.length) {
    routeReachability.set(
      "*",
      collectReachableActionReferences({
        canonicalizeModuleId,
        clientReferenceMetaMap: options.clientReferenceMetaMap,
        getModuleInfo,
        roots: options.sharedRoots,
        serverReferenceMetaMap: options.serverReferenceMetaMap,
      }),
    );
  }
  return routeReachability;
}

export async function resolveClientReferenceImportIds(options: {
  canonicalizeModuleId?: (id: string) => string;
  resolveId: (id: string) => Promise<string | null>;
  routeReachability: ActionOwnerRouteReachability;
}): Promise<void> {
  const canonicalizeModuleId = options.canonicalizeModuleId ?? ((id: string) => id);
  const resolvedIdsByImportId = new Map<string, string>();
  for (const reachability of options.routeReachability.values()) {
    const resolvedImportIds = new Set<string>();
    for (const importId of reachability.clientReferenceImportIds) {
      let resolvedId = resolvedIdsByImportId.get(importId);
      if (resolvedId === undefined) {
        resolvedId = canonicalizeModuleId((await options.resolveId(importId)) ?? importId);
        resolvedIdsByImportId.set(importId, resolvedId);
      }
      resolvedImportIds.add(resolvedId);
    }
    reachability.clientReferenceImportIds = resolvedImportIds;
  }
}

export function addClientActionReachability(
  options: {
    canonicalizeModuleId?: (id: string) => string;
    getModuleInfo: (id: string) => ActionOwnerModuleInfo | null;
    routeReachability: ActionOwnerRouteReachability;
  } & ActionOwnerReferenceMaps,
): void {
  const getModuleInfo = memoizeModuleInfo(options.getModuleInfo);
  for (const reachability of options.routeReachability.values()) {
    const clientReachability = collectReachableActionReferences({
      canonicalizeModuleId: options.canonicalizeModuleId,
      clientReferenceMetaMap: options.clientReferenceMetaMap,
      getModuleInfo,
      roots: [...reachability.clientReferenceImportIds],
      serverReferenceMetaMap: options.serverReferenceMetaMap,
    });
    for (const actionId of clientReachability.serverReferenceIds) {
      reachability.serverReferenceIds.add(actionId);
    }
  }
}

export function buildActionOwnerManifest(
  routeReachability: ActionOwnerRouteReachability,
): Record<string, string[]> {
  const manifest: Record<string, string[]> = {};
  for (const [pattern, reachability] of routeReachability) {
    for (const actionId of reachability.serverReferenceIds) {
      (manifest[actionId] ??= []).push(pattern);
    }
  }
  return manifest;
}
