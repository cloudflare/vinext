import fs from "node:fs";
import path from "pathslash";
import type { AppRoute } from "./app-route-graph.js";
import { findFileWithExts, type ValidFileMatcher } from "./file-matcher.js";
import { isCatchAllSegment, isOptionalCatchAllSegment } from "./utils.js";

type MissingDefault = { fullSegmentPath: string; slotName: string };

/**
 * Next.js's `MissingDefaultParallelRouteError`
 * (`shared/lib/errors/missing-default-parallel-route-error.ts`). Next.js
 * reports one per page entry that hits it; this carries every slot at once.
 */
class MissingDefaultParallelRouteError extends Error {
  constructor(missing: readonly MissingDefault[]) {
    super(
      missing
        .map(
          ({ fullSegmentPath, slotName }) =>
            `Missing required default.js file for parallel route at ${fullSegmentPath}\n` +
            `The parallel route slot "${slotName}" is missing a default.js file. When using parallel routes, each slot must have a default.js file to serve as a fallback.\n\n` +
            `Create a default.js file at: ${fullSegmentPath}/default.js` +
            "\n\nLearn more: https://nextjs.org/docs/messages/slot-missing-default",
        )
        .join("\n\n"),
    );
    this.name = "MissingDefaultParallelRouteError";
    // Like Next.js's UsageError: the stack points at vinext, not the app.
    this.stack = undefined;
  }
}

function isRouteGroupSegment(segment: string): boolean {
  return segment.startsWith("(") && segment.endsWith(")");
}

function subdirectoryNames(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * Turbopack's `has_child_routes`: a directory has an ordinary child segment,
 * directly or inside a route group. Named slots are not child routes.
 */
function hasChildRoutes(dir: string): boolean {
  for (const name of subdirectoryNames(dir)) {
    if (name.startsWith("@")) continue;
    if (!isRouteGroupSegment(name) || hasChildRoutes(path.join(dir, name))) return true;
  }
  return false;
}

/**
 * Throw Next.js's legacy (loose route matching) build error for a named slot
 * that a page leaves unmatched and that has no `default` file.
 *
 * Ports the check in `next-app-loader` (Next.js 16.4.6, webpack) and
 * `directory_tree_to_loader_tree` (Turbopack), which both run it only with
 * loose matching, and reports a slot only where both bundlers do. Like both,
 * it reads every `@slot` directory on disk at each segment of a page's path,
 * so a slot with only a layout counts. A slot is exempt when its owner
 * segment is inside a catch-all, when the page's own branch ends at the owner
 * segment (a leaf, webpack's `hasChildRoutesForSegment`), or when the slot has
 * child routes of its own (Turbopack's `slot_has_children`). Only ordinary
 * pages are checked: a route minted from a slot's page starts below the owner
 * with an `@slot` segment, which Next.js also treats as a leaf.
 */
export function assertParallelRouteDefaults(
  routes: readonly AppRoute[],
  appDir: string,
  matcher: ValidFileMatcher,
): void {
  const missing = new Map<string, MissingDefault>();
  for (const route of routes) {
    if (!route.pagePath || route.childrenSlot?.synthetic) continue;
    const pageSegments = path
      .relative(appDir, path.dirname(route.pagePath))
      .split("/")
      .filter(Boolean);

    for (let depth = 0; depth < pageSegments.length; depth++) {
      const ownerSegments = pageSegments.slice(0, depth);
      if (ownerSegments.some((s) => isCatchAllSegment(s) || isOptionalCatchAllSegment(s))) break;
      const routeSegments = pageSegments.slice(depth).filter((s) => !isRouteGroupSegment(s));
      if (routeSegments.length === 0) break;
      if (routeSegments[0].startsWith("@")) continue;

      const ownerDir = path.join(appDir, ...ownerSegments);
      for (const slotName of subdirectoryNames(ownerDir)) {
        if (!slotName.startsWith("@") || slotName === "@children") continue;
        const slotDir = path.join(ownerDir, slotName);
        if (findFileWithExts(slotDir, "default", matcher) || hasChildRoutes(slotDir)) continue;

        const fullSegmentPath = ["app", ...ownerSegments, slotName].join("/");
        missing.set(fullSegmentPath, { fullSegmentPath, slotName });
      }
    }
  }
  if (missing.size > 0) throw new MissingDefaultParallelRouteError([...missing.values()]);
}
