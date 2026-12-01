import fs from "node:fs";
import path from "pathslash";
import type { AppRoute } from "../routing/app-router.js";
import type { ValidFileMatcher } from "../routing/file-matcher.js";
import { isEdgeRuntime } from "../server/app-segment-config.js";
import type { MetadataFileRoute } from "../server/metadata-routes.js";
import { extractExportConstString, hasExportedName, hasRuntimeExportedName } from "./report.js";

type EdgeStaticParamsExports = {
  /** Next.js' static analyzer sees it: the local name of a specifier counts. */
  analyzed: boolean;
  /** The module's runtime exports include it. */
  exported: boolean;
};

/**
 * Fail the build for an App source that exports both `runtime = "edge"` and
 * `generateStaticParams`, as Next.js does.
 *
 * Before compiling, Next.js analyzes every `page` and `route` file outside a
 * private `_` folder (collectAppFiles), the layouts in each page's folder
 * chain under every page extension (getStaticInfoIncludingLayouts, which
 * names the page) and every code-generated metadata file with a page
 * extension (createPagesMapping), and throws E42
 * (build/analysis/get-page-static-info.ts getAppPageStaticInfo). Its analyzer
 * reads a re-export specifier's local name.
 *
 * After compiling, it collects every module of each built route, defaults
 * included, and throws E502 for an edge module whose runtime exports include
 * `generateStaticParams` (build/segment-config/app/app-segments.ts attach).
 * The defaults are those vinext's route graph renders.
 *
 * A source MDX without the MDX parser has unknown exports, so it is skipped.
 */
export function assertNoEdgeRuntimeWithGenerateStaticParams(options: {
  appDir: string;
  fileMatcher: ValidFileMatcher;
  metadataRoutes: readonly MetadataFileRoute[];
  readMdxEsm: ((source: string) => string) | null;
  routes: readonly AppRoute[];
}): void {
  const { fileMatcher, readMdxEsm } = options;
  const appDir = path.resolve(options.appDir);
  const pageName = (filePath: string) =>
    `/${fileMatcher.stripExtension(path.relative(appDir, filePath))}`;

  // Each analyzed source with the page Next.js names for it.
  const analyzed = new Map<string, string>();
  const analyze = (filePath: string, page: string) => {
    if (!analyzed.has(filePath)) analyzed.set(filePath, page);
  };
  for (const filePath of collectAppPageAndRouteFiles(appDir, fileMatcher)) {
    const page = pageName(filePath);
    analyze(filePath, page);
    if (fileMatcher.isAppRouterRoute(filePath)) continue;
    for (let dir = path.dirname(filePath); ; dir = path.dirname(dir)) {
      for (const ext of fileMatcher.dottedExtensions) {
        const layoutPath = path.join(dir, `layout${ext}`);
        if (fs.existsSync(layoutPath)) analyze(layoutPath, page);
      }
      if (dir === appDir || path.dirname(dir) === dir) break;
    }
  }
  for (const route of options.metadataRoutes) {
    if (route.isDynamic && fileMatcher.isPageFile(route.filePath)) {
      analyze(route.filePath, pageName(route.filePath));
    }
  }

  const exportsByFile = new Map<string, EdgeStaticParamsExports | null>();
  const readExports = (filePath: string) => {
    let result = exportsByFile.get(filePath);
    if (result === undefined) {
      result = readEdgeStaticParamsExports(filePath, readMdxEsm);
      exportsByFile.set(filePath, result);
    }
    return result;
  };

  for (const [filePath, page] of analyzed) {
    if (readExports(filePath)?.analyzed) {
      throw new Error(
        `Page "${page}" cannot use both \`export const runtime = 'edge'\` and export \`generateStaticParams\`.`,
      );
    }
  }

  const collected = new Set(analyzed.keys());
  for (const route of options.routes) {
    if (route.pagePath && fileMatcher.isAppDefaultFile(route.pagePath)) {
      collected.add(route.pagePath);
    }
    for (const slot of route.parallelSlots) {
      if (!slot.pagePath && slot.defaultPath) collected.add(slot.defaultPath);
    }
  }
  for (const filePath of collected) {
    if (readExports(filePath)?.exported) {
      throw new Error("Edge runtime is not supported with `generateStaticParams`.");
    }
  }
}

/** Every `page` and `route` file below the app directory, outside `_` folders. */
function collectAppPageAndRouteFiles(appDir: string, fileMatcher: ValidFileMatcher): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name.startsWith("_")) continue;
      const filePath = path.join(dir, entry.name);
      const isDirectory =
        entry.isDirectory() || (entry.isSymbolicLink() && fs.statSync(filePath).isDirectory());
      if (isDirectory) walk(filePath);
      else if (fileMatcher.isAppRouterPage(filePath)) files.push(filePath);
    }
  };
  walk(appDir);
  return files;
}

function readEdgeStaticParamsExports(
  filePath: string,
  readMdxEsm: ((source: string) => string) | null,
): EdgeStaticParamsExports | null {
  let code = fs.readFileSync(filePath, "utf8");
  if (!code.includes("generateStaticParams") || !code.includes("runtime")) return null;
  if (filePath.toLowerCase().endsWith(".mdx")) {
    try {
      code = readMdxEsm?.(code) ?? "";
    } catch {
      // A source MDX can't parse can't build either.
      return null;
    }
  }
  if (!isEdgeRuntime(extractExportConstString(code, "runtime") ?? undefined)) return null;
  return {
    analyzed: hasExportedName(code, "generateStaticParams"),
    exported: hasRuntimeExportedName(code, "generateStaticParams"),
  };
}
