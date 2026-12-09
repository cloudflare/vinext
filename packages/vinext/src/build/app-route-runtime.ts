/**
 * The runtime (`edge` or `nodejs`) each App Router route runs on, known at
 * build time so the RSC entry can load an Edge route's modules as their own
 * module graph (see plugins/app-route-runtime.ts).
 *
 * Ported from cloudflare/vinext#2935 (@james-elicx). The `runtime` export is
 * read by `readDeclaredRuntime`, the same reader the Edge package-condition
 * plugin (plugins/edge-runtime-conditions.ts) classifies its roots with, so
 * both agree on which files declare Edge.
 */
import fs from "node:fs";
import type { AppRoute } from "../routing/app-router.js";
import { readDeclaredRuntime } from "../plugins/edge-runtime-conditions.js";

export type AppRouteRuntime = "edge" | "nodejs";
type ReadSegmentRuntime = (filePath: string) => AppRouteRuntime | null;

/**
 * Keeps only the ESM of an MDX module (its `mdxjsEsm` nodes), as
 * `loadMdxEsmReader` (utils/mdx-scan.ts) returns it from the MDX parser.
 */
export type ReadMdxEsm = (source: string) => string;

function readSegmentRuntime(
  filePath: string,
  readMdxEsm: ReadMdxEsm | null | undefined,
): AppRouteRuntime | null {
  let source: string;
  try {
    source = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  if (filePath.toLowerCase().endsWith(".mdx")) {
    // Only the MDX parser knows which `export` lines are ESM: a fenced code
    // block, an indented one, or an HTML comment can hold the same text, and
    // an export object can span lines. Without the parser the runtime can't
    // be told, and guessing could put an Edge route in the Node graph.
    if (!readMdxEsm) {
      throw new Error(
        `vinext: reading the segment config of ${filePath} needs @mdx-js/mdx, ` +
          "the parser @mdx-js/rollup compiles MDX with. Install @mdx-js/rollup.",
      );
    }
    // The ESM nodes are plain JavaScript; read them as a `.jsx` module.
    return readDeclaredRuntime(readMdxEsm(source), `${filePath}.jsx`, false);
  }
  return readDeclaredRuntime(source, filePath, false);
}

function resolveAppRouteBuildRuntimeWithReader(
  route: AppRoute,
  readRuntime: ReadSegmentRuntime,
): AppRouteRuntime {
  // A route handler reads only its own exports, never a layout's
  // (cloudflare/vinext#4039), as the request stage dispatches it.
  if (route.routePath) {
    return readRuntime(route.routePath) ?? "nodejs";
  }

  // Outermost first, the last declared value wins: a page's `runtime` wins over
  // its layouts', as in resolveAppPageStaticGenerationRuntime
  // (server/app-segment-config.ts), which the request-time route uses.
  let primaryRuntime: AppRouteRuntime | null = null;
  for (const filePath of [...route.layouts, route.pagePath]) {
    if (!filePath) continue;
    primaryRuntime = readRuntime(filePath) ?? primaryRuntime;
  }
  if (primaryRuntime) return primaryRuntime;

  // Match resolveAppPageSegmentConfig: primary branch config is authoritative.
  // Slot-only config is considered in active branch order, from the slot
  // layout through nested config layouts to its active page/default module.
  for (const slot of route.parallelSlots) {
    const activePagePath = slot.pagePath ?? slot.defaultPath;
    for (const filePath of [slot.layoutPath, ...(slot.configLayoutPaths ?? []), activePagePath]) {
      if (!filePath) continue;
      const runtime = readRuntime(filePath);
      if (runtime) return runtime;
    }
  }

  return "nodejs";
}

/**
 * `readMdxEsm` is required when the route has `.mdx` segments: it is null when
 * page extensions don't include MDX, and `loadMdxEsmReader` otherwise.
 */
export function resolveAppRouteBuildRuntime(
  route: AppRoute,
  readMdxEsm?: ReadMdxEsm | null,
): AppRouteRuntime {
  return resolveAppRouteBuildRuntimeWithReader(route, (filePath) =>
    readSegmentRuntime(filePath, readMdxEsm),
  );
}

export function resolveAppRouteBuildRuntimes(
  routes: readonly AppRoute[],
  readMdxEsm?: ReadMdxEsm | null,
): readonly AppRouteRuntime[] {
  const runtimeByPath = new Map<string, AppRouteRuntime | null>();
  const readRuntime = (filePath: string): AppRouteRuntime | null => {
    if (runtimeByPath.has(filePath)) return runtimeByPath.get(filePath) ?? null;
    const runtime = readSegmentRuntime(filePath, readMdxEsm);
    runtimeByPath.set(filePath, runtime);
    return runtime;
  };
  return routes.map((route) => resolveAppRouteBuildRuntimeWithReader(route, readRuntime));
}

/**
 * Build a stable snapshot of the runtime-qualified route loader graph.
 *
 * The App Router dev entry bakes each route's effective runtime into its
 * generated imports. Route module HMR handles ordinary source edits, but a
 * runtime change needs the virtual entry itself to be regenerated.
 */
export function createAppRouteRuntimeFingerprint(
  routes: readonly AppRoute[],
  runtimes: readonly AppRouteRuntime[] = resolveAppRouteBuildRuntimes(routes),
): string {
  return JSON.stringify(
    routes.map((route, index) => [
      route.ids?.route ?? `${route.pattern}\0${route.pagePath ?? route.routePath ?? ""}`,
      runtimes[index],
    ]),
  );
}
