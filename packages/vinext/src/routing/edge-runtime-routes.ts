/**
 * Whether an app has code that Next.js compiles for the edge runtime: a Pages
 * page or API route, or an App Router segment, whose static config selects
 * `edge` (or `experimental-edge`), or a `middleware` file that doesn't select
 * `nodejs`. A `proxy` file always runs on Node.js.
 *
 * Ported from Next.js: `runDependingOnPageType` in build/entries.ts decides
 * which compiler a page goes to, from the runtime `getPageStaticInfo` reads in
 * build/analysis/get-page-static-info.ts (`runtime ?? config.runtime` for Pages
 * and middleware, `runtime` for App Router segments), and `isEdgeRuntime` in
 * lib/is-edge-runtime.ts.
 */
import fs from "node:fs";
import path from "pathslash";
import { extractExportConstObjectString, extractExportConstString } from "../build/report.js";
import { isProxyFile } from "../server/middleware.js";
import type { ValidFileMatcher } from "./file-matcher.js";

export type EdgeRuntimeSourceKind = "pages" | "app" | "middleware";

/** `isEdgeRuntime` in Next.js's lib/is-edge-runtime.ts. */
function isEdgeRuntime(runtime: string | null): boolean {
  return runtime === "edge" || runtime === "experimental-edge";
}

/** Whether a source file's static config makes Next.js compile it for the edge runtime. */
export function isEdgeRuntimeSource(code: string, kind: EdgeRuntimeSourceKind): boolean {
  if (!code.includes("runtime")) return kind === "middleware";
  const runtime =
    extractExportConstString(code, "runtime") ??
    (kind === "app" ? null : extractExportConstObjectString(code, "config", "runtime"));
  return kind === "middleware" ? runtime !== "nodejs" : isEdgeRuntime(runtime);
}

function hasEdgeRuntimeFileIn(
  dir: string | null,
  kind: EdgeRuntimeSourceKind,
  isRouteFile: (file: string) => boolean,
): boolean {
  if (dir === null) return false;
  let entries: string[];
  try {
    entries = fs.readdirSync(dir, { recursive: true, encoding: "utf8" });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!isRouteFile(entry) || entry.split(/[\\/]/).includes("node_modules")) continue;
    let code: string;
    try {
      code = fs.readFileSync(path.join(dir, entry), "utf8");
    } catch {
      continue;
    }
    // Cheap pre-filter: an edge runtime is a string literal naming "edge".
    if (code.includes("edge") && isEdgeRuntimeSource(code, kind)) return true;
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
  const { middlewarePath, fileMatcher } = options;
  if (middlewarePath !== null && !isProxyFile(middlewarePath)) {
    try {
      if (isEdgeRuntimeSource(fs.readFileSync(middlewarePath, "utf8"), "middleware")) return true;
    } catch {
      // A middleware file that can't be read is reported where it is loaded.
    }
  }
  // Every file under pages/ is a route. Under app/, Next.js reads segment
  // config only from the files of a segment, so a colocated helper doesn't
  // count; a layout's runtime applies to the routes below it.
  return (
    hasEdgeRuntimeFileIn(options.pagesDir, "pages", (file) => fileMatcher.isPageFile(file)) ||
    hasEdgeRuntimeFileIn(
      options.appDir,
      "app",
      (file) => fileMatcher.isAppRouterPage(file) || fileMatcher.isAppLayoutFile(file),
    )
  );
}
