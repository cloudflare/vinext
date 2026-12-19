/**
 * Whether an app has code that Next.js compiles for the edge runtime: a Pages
 * page or API route, or an App Router page or route handler, whose runtime is
 * `edge` (or `experimental-edge`), or a `middleware` file that doesn't select
 * `nodejs`. A `proxy` file always runs on Node.js.
 *
 * Ported from Next.js: `runDependingOnPageType` in build/entries.ts decides
 * which compiler a page goes to, from the runtime `getPageStaticInfo` reads in
 * build/analysis/get-page-static-info.ts (`runtime ?? config.runtime` for Pages
 * and middleware, `runtime` for App Router segments), and `isEdgeRuntime` in
 * lib/is-edge-runtime.ts. An App page inherits the runtime of the nearest
 * layout above it that sets one, unless it sets its own; a route handler uses
 * its own only (`getStaticInfoIncludingLayouts` in
 * build/get-static-info-including-layouts.ts, `reduceAppConfig` in
 * build/utils.ts).
 */
import fs from "node:fs";
import path from "pathslash";
import { extractExportConstObjectString, extractExportConstString } from "../build/report.js";
import { isProxyFile } from "../server/middleware.js";
import {
  findFileWithExts,
  findRouteFileWithExts,
  scanWithExtensionsSync,
  type ValidFileMatcher,
} from "./file-matcher.js";

export type EdgeRuntimeSourceKind = "pages" | "app" | "middleware";

// Pages entries `runDependingOnPageType` always sends to the Node.js server,
// whatever runtime they export.
const NODE_ONLY_PAGES_ENTRIES = new Set(["/_app", "/_document", "/_error", "/404", "/500"]);

/** `isEdgeRuntime` in Next.js's lib/is-edge-runtime.ts. */
function isEdgeRuntime(runtime: string | null): boolean {
  return runtime === "edge" || runtime === "experimental-edge";
}

/** The runtime a source file's static config names, or null. */
function staticRuntime(code: string, kind: EdgeRuntimeSourceKind): string | null {
  if (!code.includes("runtime")) return null;
  return (
    extractExportConstString(code, "runtime") ??
    (kind === "app" ? null : extractExportConstObjectString(code, "config", "runtime"))
  );
}

/** Whether a source file's static config makes Next.js compile it for the edge runtime. */
export function isEdgeRuntimeSource(code: string, kind: EdgeRuntimeSourceKind): boolean {
  const runtime = staticRuntime(code, kind);
  return kind === "middleware" ? runtime !== "nodejs" : isEdgeRuntime(runtime);
}

function readStaticRuntime(filePath: string, kind: EdgeRuntimeSourceKind): string | null {
  try {
    return staticRuntime(fs.readFileSync(filePath, "utf8"), kind);
  } catch {
    return null;
  }
}

/**
 * The source files under `dir`, as slash-separated relative paths, found as
 * route discovery finds them (`scanWithExtensions`): symlinked directories
 * aren't followed, and declaration files aren't page or route files when `ts`
 * is a page extension. Layouts resolve through `findFileWithExts`, which keeps
 * them.
 */
function listFiles(dir: string, fileMatcher: ValidFileMatcher): string[] {
  try {
    return scanWithExtensionsSync("**/*", dir, fileMatcher.extensions);
  } catch {
    return [];
  }
}

/**
 * The page a file under `pages/` defines: `getPageFromPath` in Next.js's
 * build/route-discovery.ts, which drops a trailing `/index`
 * (`_app/index.tsx` is `/_app`).
 */
function pagesEntryPage(entry: string, fileMatcher: ValidFileMatcher): string {
  const page = `/${fileMatcher.stripExtension(entry)}`.replace(/\/index$/, "");
  return page === "" ? "/" : page;
}

/**
 * The page or route files route discovery uses among `entries`: one per stem,
 * the first in `pageExtensions` order (`findRouteFileWithExts`), whatever order
 * the directory lists them in.
 */
function selectRouteFiles(
  baseDir: string,
  entries: string[],
  fileMatcher: ValidFileMatcher,
): Array<{ entry: string; filePath: string }> {
  const stems = new Set<string>();
  const selected: Array<{ entry: string; filePath: string }> = [];
  for (const entry of entries) {
    const stem = fileMatcher.stripExtension(entry);
    if (stems.has(stem)) continue;
    stems.add(stem);
    const filePath = findRouteFileWithExts(
      path.join(baseDir, path.dirname(stem)),
      path.basename(stem),
      fileMatcher,
    );
    if (filePath !== null) selected.push({ entry, filePath });
  }
  return selected;
}

function hasEdgePagesRoute(pagesDir: string, fileMatcher: ValidFileMatcher): boolean {
  const entries = listFiles(pagesDir, fileMatcher).filter((entry) => fileMatcher.isPageFile(entry));
  for (const { entry, filePath } of selectRouteFiles(pagesDir, entries, fileMatcher)) {
    if (NODE_ONLY_PAGES_ENTRIES.has(pagesEntryPage(entry, fileMatcher))) continue;
    if (isEdgeRuntime(readStaticRuntime(filePath, "pages"))) return true;
  }
  return false;
}

/** Whether `dir` is a parallel route slot (`@name`, other than `@children`). */
function isSlotDir(dir: string): boolean {
  const name = path.basename(dir);
  return name.startsWith("@") && name !== "@children";
}

function hasEdgeAppRoute(appDir: string, fileMatcher: ValidFileMatcher): boolean {
  // Route discovery leaves out private folders (`_name`).
  const entries = listFiles(appDir, fileMatcher).filter(
    (entry) => !entry.split("/").some((segment) => segment.startsWith("_")),
  );
  const layoutRuntimes = new Map<string, string | null>();
  const pages: Array<{ dir: string; runtime: string | null }> = [];
  for (const entry of entries) {
    const dir = path.dirname(entry);
    if (!fileMatcher.isAppLayoutFile(entry) || layoutRuntimes.has(dir)) continue;
    // The layout the route graph uses: the first in `pageExtensions` order,
    // whatever order the directory lists them in.
    const layout = findFileWithExts(path.join(appDir, dir), "layout", fileMatcher);
    layoutRuntimes.set(dir, layout === null ? null : readStaticRuntime(layout, "app"));
  }
  const routeEntries = entries.filter((entry) => fileMatcher.isAppRouterPage(entry));
  for (const { entry, filePath } of selectRouteFiles(appDir, routeEntries, fileMatcher)) {
    const runtime = readStaticRuntime(filePath, "app");
    if (fileMatcher.isAppRouterRoute(entry)) {
      if (isEdgeRuntime(runtime)) return true;
    } else {
      pages.push({ dir: path.dirname(entry), runtime });
    }
  }
  // Next.js merges the runtimes of a node's parallel branches first, and lets
  // the node's layout fill only an unset result
  // (`collectAppPageStaticGenerationRuntimes` in server/app-segment-config.ts).
  // So a slot page inherits layouts only inside its slot: one above the slot
  // applies to the route only when the main page leaves the runtime unset too,
  // and then the main page inherits it and is counted itself.
  for (const page of pages) {
    let runtime = page.runtime;
    for (let dir = page.dir; runtime === null; dir = path.dirname(dir)) {
      runtime = layoutRuntimes.get(dir) ?? null;
      if (dir === "." || isSlotDir(dir)) break;
    }
    if (isEdgeRuntime(runtime)) return true;
  }
  return false;
}

/** Whether the app has a route or middleware that Next.js compiles for the edge runtime. */
export function hasEdgeRuntimeRoutes(options: {
  pagesDir: string | null;
  appDir: string | null;
  middlewarePath: string | null;
  fileMatcher: ValidFileMatcher;
}): boolean {
  const { pagesDir, appDir, middlewarePath, fileMatcher } = options;
  if (middlewarePath !== null && !isProxyFile(middlewarePath)) {
    try {
      if (isEdgeRuntimeSource(fs.readFileSync(middlewarePath, "utf8"), "middleware")) return true;
    } catch {
      // A middleware file that can't be read is reported where it is loaded.
    }
  }
  return (
    (pagesDir !== null && hasEdgePagesRoute(pagesDir, fileMatcher)) ||
    (appDir !== null && hasEdgeAppRoute(appDir, fileMatcher))
  );
}
