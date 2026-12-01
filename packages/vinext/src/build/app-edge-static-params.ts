import fs from "node:fs";
import path from "pathslash";
import type { AppRoute } from "../routing/app-router.js";
import { findFileWithExts, type ValidFileMatcher } from "../routing/file-matcher.js";
import { isEdgeRuntime } from "../server/app-segment-config.js";
import type { MetadataFileRoute } from "../server/metadata-routes.js";
import { extractExportConstString, hasRuntimeExportedName } from "./report.js";

/**
 * Fail the build for an App source that exports both `runtime = "edge"` and
 * `generateStaticParams`, as Next.js does before compiling it
 * (build/analysis/get-page-static-info.ts getAppPageStaticInfo, error E42).
 *
 * Next.js reads every page and route file, the layouts in each page's folder
 * chain (getStaticInfoIncludingLayouts, which names the page), and every
 * code-generated metadata file (createPagesMapping). A source MDX without the
 * MDX parser has unknown exports, so it is skipped.
 */
export function assertNoEdgeRuntimeWithGenerateStaticParams(options: {
  appDir: string;
  fileMatcher: ValidFileMatcher;
  metadataRoutes: readonly MetadataFileRoute[];
  readMdxEsm: ((source: string) => string) | null;
  routes: readonly AppRoute[];
}): void {
  const { appDir, fileMatcher, readMdxEsm } = options;
  const checked = new Set<string>();
  const check = (filePath: string, pageFilePath: string) => {
    if (checked.has(filePath)) return;
    checked.add(filePath);
    if (!exportsEdgeRuntimeWithGenerateStaticParams(filePath, readMdxEsm)) return;
    const relative = path.relative(appDir, pageFilePath);
    const page = `/${relative.slice(0, relative.length - path.extname(relative).length)}`;
    throw new Error(
      `Page "${page}" cannot use both \`export const runtime = 'edge'\` and export \`generateStaticParams\`.`,
    );
  };
  const layoutsByDir = new Map<string, string | null>();
  const checkPage = (pagePath: string) => {
    check(pagePath, pagePath);
    for (let dir = path.dirname(pagePath); isInside(appDir, dir); dir = path.dirname(dir)) {
      let layoutPath = layoutsByDir.get(dir);
      if (layoutPath === undefined) {
        layoutPath = findFileWithExts(dir, "layout", fileMatcher);
        layoutsByDir.set(dir, layoutPath);
      }
      if (layoutPath) check(layoutPath, pagePath);
      if (dir === appDir) break;
    }
  };

  for (const route of options.routes) {
    if (route.pagePath) checkPage(route.pagePath);
    if (route.routePath) check(route.routePath, route.routePath);
    for (const slot of route.parallelSlots) {
      if (slot.pagePath) checkPage(slot.pagePath);
      for (const intercept of slot.interceptingRoutes) checkPage(intercept.pagePath);
    }
    for (const intercept of route.siblingIntercepts) checkPage(intercept.pagePath);
  }
  for (const route of options.metadataRoutes) {
    if (route.isDynamic) check(route.filePath, route.filePath);
  }
}

function isInside(root: string, dir: string): boolean {
  const relative = path.relative(root, dir);
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

function exportsEdgeRuntimeWithGenerateStaticParams(
  filePath: string,
  readMdxEsm: ((source: string) => string) | null,
): boolean {
  let code = fs.readFileSync(filePath, "utf8");
  if (!code.includes("generateStaticParams") || !code.includes("runtime")) return false;
  if (filePath.toLowerCase().endsWith(".mdx")) {
    try {
      code = readMdxEsm?.(code) ?? "";
    } catch {
      // A source MDX can't parse can't build either.
      return false;
    }
  }
  return (
    isEdgeRuntime(extractExportConstString(code, "runtime") ?? undefined) &&
    hasRuntimeExportedName(code, "generateStaticParams")
  );
}
