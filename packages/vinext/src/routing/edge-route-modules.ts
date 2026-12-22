/**
 * Which route files belong to a route Next.js compiles for the edge runtime.
 *
 * Next.js compiles each edge route (and edge middleware) in its own edge
 * compilation, and only that compilation turns `new URL("<file>",
 * import.meta.url)` into an emitted asset (webpack-config.ts, the `url`
 * dependency rule under `isEdgeServer`). vinext compiles every route into one
 * server graph, where a module is transformed once for every route that loads
 * it, so `vinext:edge-asset-urls` asks, per module, whether the route graph
 * vinext already scanned names it only as a file of edge routes. A file that
 * an edge route shares with a Node.js route (a layout of edge and Node.js
 * sibling pages, the root `not-found` of a Node.js page's tree) keeps its
 * `file:` URL, as the Node.js route's compilation would give it.
 *
 * Runtimes are read the way Next.js decides an entry's compiler
 * (`runDependingOnPageType` in build/entries.ts):
 *   - a Pages page or API route by its own `runtime ?? config.runtime`, except
 *     `/404` and `/500`, which always run on Node.js;
 *   - middleware unless it sets `runtime = "nodejs"`; `proxy` never;
 *   - an App route handler or dynamic metadata route by its own `runtime`;
 *   - an App page route by the runtime its layouts, page and slots resolve to,
 *     for every file of its tree;
 *   - the root `not-found` (Next.js's `/_not-found/page` entry) by its own
 *     runtime, else the root layout's.
 */
import fs from "node:fs";
import path from "pathslash";
import { resolveAppPageRouteRuntime } from "../build/app-page-static-eligibility.js";
import { extractExportConstString, extractPagesRuntime } from "../build/report.js";
import type { MetadataFileRoute } from "../server/metadata-routes.js";
import { isEdgeApiRuntime } from "../server/edge-api-runtime.js";
import { resolveAppPageStaticGenerationRuntime } from "../server/app-segment-config.js";
import type { AppRoute } from "./app-router.js";
import type { Route } from "./pages-router.js";

/** The routes route discovery found, as the edge decision reads them. */
export type EdgeRouteGraphSources = {
  pageRoutes: readonly Route[];
  apiRoutes: readonly Route[];
  appRoutes: readonly AppRoute[];
  metadataRoutes: readonly MetadataFileRoute[];
  /** The root `app/not-found` file. */
  appNotFoundPath: string | null;
  /** The root `app/layout` file. */
  appRootLayoutPath: string | null;
  /** The `middleware` or `proxy` file. */
  middlewarePath: string | null;
};

type EdgeRouteEntry =
  | { kind: "pages"; filePath: string }
  | { kind: "middleware"; filePath: string }
  | { kind: "app-own"; filePath: string }
  | { kind: "app-page"; route: AppRoute }
  | { kind: "app-not-found"; layoutPath: string | null; notFoundPath: string };

/** Each route file, by path, with the routes it belongs to. */
export type EdgeRouteModuleIndex = ReadonlyMap<string, readonly EdgeRouteEntry[]>;

const NODE_ONLY_PAGES = new Set(["/404", "/500"]);

/**
 * The files of an App page route's tree: its layouts, page, boundaries (also
 * those of segments without a layout) and the branch each slot renders.
 */
function appPageRouteFiles(route: AppRoute): (string | null | undefined)[] {
  return [
    route.pagePath,
    ...route.layouts,
    ...route.templates,
    route.loadingPath,
    ...(route.loadingPaths ?? []),
    route.errorPath,
    ...(route.errorPaths ?? []),
    ...route.layoutErrorPaths,
    route.notFoundPath,
    ...route.notFoundPaths,
    route.forbiddenPath,
    ...route.forbiddenPaths,
    route.unauthorizedPath,
    ...route.unauthorizedPaths,
    ...(route.segmentNotFoundPaths ?? []),
    ...(route.segmentForbiddenPaths ?? []),
    ...(route.segmentUnauthorizedPaths ?? []),
    // A slot renders its page in the slot's layouts, with its branch's error
    // and not-found boundaries, or else its default, which carries none of
    // them (as fontRouteFiles, resolveAppPageRouteRuntime and the renderer in
    // server/app-page-route-wiring.tsx read it). Its loading files and root
    // error boundary wrap either.
    ...route.parallelSlots.flatMap((slot) => [
      ...(slot.pagePath
        ? [
            slot.pagePath,
            slot.layoutPath,
            ...(slot.configLayoutPaths ?? []),
            ...(slot.errorPaths ?? []),
            slot.notFoundPath,
            ...(slot.notFoundPaths ?? []),
          ]
        : [slot.defaultPath]),
      slot.loadingPath,
      ...(slot.loadingPaths ?? []),
      slot.errorPath,
    ]),
  ];
}

/**
 * Index the route files of `sources` by path, under both the path route
 * discovery gave and `canonicalize`'s, since module ids are canonical paths.
 */
export function createEdgeRouteModuleIndex(
  sources: EdgeRouteGraphSources,
  canonicalize: (filePath: string) => string,
): EdgeRouteModuleIndex {
  const index = new Map<string, EdgeRouteEntry[]>();
  const add = (filePath: string | null | undefined, entry: EdgeRouteEntry) => {
    if (!filePath) return;
    const keys = new Set([path.normalize(filePath), canonicalize(filePath)]);
    for (const key of keys) {
      const entries = index.get(key);
      if (!entries) index.set(key, [entry]);
      else if (!entries.includes(entry)) entries.push(entry);
    }
  };

  for (const route of [...sources.pageRoutes, ...sources.apiRoutes]) {
    if (NODE_ONLY_PAGES.has(route.pattern)) continue;
    add(route.filePath, { kind: "pages", filePath: route.filePath });
  }
  if (sources.middlewarePath) {
    add(sources.middlewarePath, { kind: "middleware", filePath: sources.middlewarePath });
  }
  for (const route of sources.metadataRoutes) {
    if (route.isDynamic) add(route.filePath, { kind: "app-own", filePath: route.filePath });
  }
  for (const route of sources.appRoutes) {
    if (route.routePath) add(route.routePath, { kind: "app-own", filePath: route.routePath });
    // A page route, also one only parallel-slot pages render (no `pagePath`).
    if (!route.pagePath && route.routePath) continue;
    const entry: EdgeRouteEntry = { kind: "app-page", route };
    for (const filePath of appPageRouteFiles(route)) add(filePath, entry);
  }
  if (sources.appNotFoundPath) {
    const entry: EdgeRouteEntry = {
      kind: "app-not-found",
      layoutPath: sources.appRootLayoutPath,
      notFoundPath: sources.appNotFoundPath,
    };
    add(sources.appNotFoundPath, entry);
    add(sources.appRootLayoutPath, entry);
  }
  return index;
}

function isMdx(filePath: string): boolean {
  return filePath.toLowerCase().endsWith(".mdx");
}

/**
 * Whether every route `entries` names runs on the edge runtime, so the one
 * transform of their shared file is the edge compilation's for all of them.
 * Reads the sources it needs, once each.
 */
export function isEdgeRouteEntryList(entries: readonly EdgeRouteEntry[]): boolean {
  const sources = new Map<string, string | null>();
  const readSource = (filePath: string): string | null => {
    let source = sources.get(filePath);
    if (source === undefined) {
      try {
        source = isMdx(filePath) ? null : fs.readFileSync(filePath, "utf8");
      } catch {
        source = null;
      }
      sources.set(filePath, source);
    }
    return source;
  };
  const ownRuntime = (filePath: string | null): string | undefined => {
    const source = filePath ? readSource(filePath) : null;
    return (source === null ? null : extractExportConstString(source, "runtime")) ?? undefined;
  };
  const pagesRuntime = (filePath: string): string | null => {
    const source = readSource(filePath);
    return source === null ? null : extractPagesRuntime(source);
  };

  return entries.every((entry) => {
    switch (entry.kind) {
      case "pages":
        return isEdgeApiRuntime(pagesRuntime(entry.filePath) ?? undefined);
      case "middleware":
        return (
          !/^proxy\.[^/]+$/.test(path.basename(entry.filePath)) &&
          pagesRuntime(entry.filePath) !== "nodejs"
        );
      case "app-own":
        return isEdgeApiRuntime(ownRuntime(entry.filePath));
      case "app-page":
        return isEdgeApiRuntime(resolveAppPageRouteRuntime(entry.route, readSource));
      case "app-not-found":
        return isEdgeApiRuntime(
          resolveAppPageStaticGenerationRuntime([
            ownRuntime(entry.layoutPath),
            ownRuntime(entry.notFoundPath),
          ]),
        );
    }
  });
}
