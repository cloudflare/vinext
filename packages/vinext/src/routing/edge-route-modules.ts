/**
 * Which route files are entries Next.js compiles for the edge runtime and
 * serves `new URL("<file>", import.meta.url)` in as an edge asset.
 *
 * Next.js turns that expression into a `blob:` URL its edge sandbox serves only
 * in the server-asset entries of an edge compilation: middleware, API routes,
 * App route handlers and metadata routes. Pages render it as the client static
 * media URL instead, also on the edge runtime (canary's test/e2e/url/url.test.ts,
 * under Turbopack; webpack's edge `blob:` result for pages is skipped there as
 * a bug). So `vinext:edge-asset-urls` asks, per module, whether the route graph
 * vinext already scanned names it as one of those entries, on the edge runtime.
 *
 * Runtimes are read the way Next.js decides an entry's compiler
 * (`runDependingOnPageType` in build/entries.ts):
 *   - a Pages API route by its own `runtime ?? config.runtime`;
 *   - middleware unless it sets `runtime = "nodejs"`; `proxy` never;
 *   - an App route handler or dynamic metadata route by its own `runtime`.
 */
import fs from "node:fs";
import path from "pathslash";
import { extractExportConstString, extractPagesRuntime } from "../build/report.js";
import type { MetadataFileRoute } from "../server/metadata-routes.js";
import { isEdgeApiRuntime } from "../server/edge-api-runtime.js";
import type { AppRoute } from "./app-router.js";
import type { Route } from "./pages-router.js";

/** The routes route discovery found, as the edge decision reads them. */
export type EdgeRouteGraphSources = {
  apiRoutes: readonly Route[];
  appRoutes: readonly AppRoute[];
  metadataRoutes: readonly MetadataFileRoute[];
  /** The `middleware` or `proxy` file. */
  middlewarePath: string | null;
};

type EdgeRouteEntry =
  | { kind: "pages-api"; filePath: string }
  | { kind: "middleware"; filePath: string }
  | { kind: "app-own"; filePath: string };

/** Each server-asset entry file, by path. */
export type EdgeRouteModuleIndex = ReadonlyMap<string, EdgeRouteEntry>;

/**
 * Index the entry files of `sources` by path, under both the path route
 * discovery gave and `canonicalize`'s, since module ids are canonical paths.
 */
export function createEdgeRouteModuleIndex(
  sources: EdgeRouteGraphSources,
  canonicalize: (filePath: string) => string,
): EdgeRouteModuleIndex {
  const index = new Map<string, EdgeRouteEntry>();
  const add = (entry: EdgeRouteEntry) => {
    index.set(path.normalize(entry.filePath), entry);
    index.set(canonicalize(entry.filePath), entry);
  };

  for (const route of sources.apiRoutes) add({ kind: "pages-api", filePath: route.filePath });
  if (sources.middlewarePath) add({ kind: "middleware", filePath: sources.middlewarePath });
  for (const route of sources.metadataRoutes) {
    if (route.isDynamic) add({ kind: "app-own", filePath: route.filePath });
  }
  for (const route of sources.appRoutes) {
    if (route.routePath) add({ kind: "app-own", filePath: route.routePath });
  }
  return index;
}

function readSource(filePath: string): string | null {
  if (filePath.toLowerCase().endsWith(".mdx")) return null;
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

/** Whether the entry runs on the edge runtime. */
export function isEdgeRouteEntry(entry: EdgeRouteEntry): boolean {
  const source = readSource(entry.filePath);
  switch (entry.kind) {
    case "pages-api":
      return isEdgeApiRuntime((source === null ? null : extractPagesRuntime(source)) ?? undefined);
    case "middleware":
      return (
        !/^proxy\.[^/]+$/.test(path.basename(entry.filePath)) &&
        (source === null ? null : extractPagesRuntime(source)) !== "nodejs"
      );
    case "app-own":
      return isEdgeApiRuntime(
        (source === null ? null : extractExportConstString(source, "runtime")) ?? undefined,
      );
  }
}
