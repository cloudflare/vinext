import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { appIsrCacheKey, appIsrFallbackShellKey } from "vinext/internal/server/isr-cache";
import { collectPrerenderedPagesEntries } from "vinext/internal/server/prerendered-pages-entries";
import {
  isFallbackShellArtifactPath,
  readPrerenderManifest,
  type PrerenderManifestRoute,
} from "vinext/internal/server/prerender-manifest";
import { normalizePregeneratedPathname } from "vinext/internal/server/pregenerated-concrete-paths";
import {
  getAppRouteOutputPath,
  getOutputPath,
  getPostponedOutputPath,
  getRscOutputPath,
} from "vinext/internal/utils/prerender-output-paths";
import {
  STATIC_ASSET_CACHE_PATH,
  type StaticAssetCacheIndex,
  type StaticAssetCacheMetadata,
} from "./static-assets-adapter.shared.js";

// https://developers.cloudflare.com/workers/platform/limits/#static-assets
const WORKERS_STATIC_ASSET_MAX_BYTES = 25 * 1024 * 1024;

function cacheAssetId(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function cacheControl(route: PrerenderManifestRoute) {
  if (route.revalidate === undefined) return undefined;
  return {
    revalidate: route.revalidate,
    ...(route.expire === undefined ? {} : { expire: route.expire }),
    ...(route.stale === undefined ? {} : { stale: route.stale }),
  };
}

function writeCacheAsset(
  outputDir: string,
  index: StaticAssetCacheIndex,
  key: string,
  kind: StaticAssetCacheMetadata["kind"],
  sourcePath: string,
  route: PrerenderManifestRoute,
  contents?: string,
  postponedPath?: string,
): boolean {
  if (!fs.existsSync(sourcePath)) return false;
  const hasPostponed = postponedPath !== undefined && fs.existsSync(postponedPath);
  // An oversized sidecar would fail the whole deploy, and its shell can't
  // resume without it, so the route is left to render blocking on a miss.
  if (hasPostponed && fs.statSync(postponedPath).size > WORKERS_STATIC_ASSET_MAX_BYTES) {
    return false;
  }

  const id = cacheAssetId(key);
  const extension = kind;
  const policy = cacheControl(route);
  // A page's special error that escaped the shell keeps its status on the RSC
  // entry too, and a redirect its location, as runtime ISR stores it.
  const headers =
    kind !== "rsc"
      ? route.headers
      : route.responseStatus !== undefined && route.headers?.location !== undefined
        ? { location: route.headers.location }
        : undefined;
  const metadata: StaticAssetCacheMetadata = {
    kind,
    lastModified: fs.statSync(sourcePath).mtimeMs,
    ...(policy ? { cacheControl: policy } : {}),
    ...(headers ? { headers } : {}),
    ...(route.responseStatus !== undefined ? { status: route.responseStatus } : {}),
    ...(hasPostponed ? { postponed: true as const } : {}),
  };

  fs.mkdirSync(outputDir, { recursive: true });
  const outputPath = path.join(outputDir, `${id}.${extension}`);
  if (contents === undefined) fs.copyFileSync(sourcePath, outputPath);
  else fs.writeFileSync(outputPath, contents);
  if (hasPostponed) fs.copyFileSync(postponedPath, path.join(outputDir, `${id}.postponed`));
  index[id] = metadata;
  return true;
}

/** Package prerender output from both routers as immutable Workers Static Assets. */
export function finalizeStaticAssetsPrerenderOutput(
  root: string,
  options: { clientOutDir?: string; serverDir?: string } = {},
): number {
  const serverDir = options.serverDir ?? path.join(root, "dist", "server");
  const prerenderDir = path.join(serverDir, "prerendered-routes");
  const outputDir = path.join(
    options.clientOutDir ?? path.join(root, "dist", "client"),
    STATIC_ASSET_CACHE_PATH.replace(/^\//, ""),
  );
  fs.rmSync(outputDir, { recursive: true, force: true });

  const manifest = readPrerenderManifest(path.join(serverDir, "vinext-prerender.json"));
  if (!manifest?.buildId || !manifest.routes || !fs.existsSync(prerenderDir)) return 0;

  const index: StaticAssetCacheIndex = {};
  let count = 0;
  for (const route of manifest.routes) {
    if (route.status !== "rendered") continue;
    if (typeof route.revalidate === "number" && route.revalidate <= 0) continue;

    const pathname = route.path ?? route.route;
    const cachePathname = normalizePregeneratedPathname(pathname);
    if (route.router === "app") {
      const isFallbackShell = isFallbackShellArtifactPath(pathname, route);
      const appKey = isFallbackShell ? appIsrFallbackShellKey : appIsrCacheKey;
      count += Number(
        writeCacheAsset(
          outputDir,
          index,
          appKey(cachePathname, "html", manifest.buildId),
          "html",
          path.join(prerenderDir, getOutputPath(pathname, manifest.trailingSlash ?? false)),
          route,
          undefined,
          // Like seeding on Node, a fallback shell carries the resume data
          // cache its build render collected.
          isFallbackShell ? path.join(prerenderDir, getPostponedOutputPath(pathname)) : undefined,
        ),
      );
      count += Number(
        writeCacheAsset(
          outputDir,
          index,
          appKey(cachePathname, "rsc", manifest.buildId),
          "rsc",
          path.join(prerenderDir, getRscOutputPath(pathname)),
          route,
        ),
      );
    } else if (route.router === "metadata" || route.router === "route") {
      // A Route Handler's stored body is an APP_ROUTE entry, as a metadata
      // route's is.
      count += Number(
        writeCacheAsset(
          outputDir,
          index,
          appIsrCacheKey(cachePathname, "route", manifest.buildId),
          "route",
          path.join(prerenderDir, getAppRouteOutputPath(pathname)),
          route,
        ),
      );
    }
  }
  for (const entry of collectPrerenderedPagesEntries(manifest, prerenderDir)) {
    count += Number(
      writeCacheAsset(
        outputDir,
        index,
        entry.key,
        entry.kind,
        entry.sourcePath,
        entry.kind === "pages" ? { ...entry.route, responseStatus: entry.status } : entry.route,
        entry.kind === "pages"
          ? JSON.stringify({ html: entry.html, pageData: entry.pageData })
          : entry.kind === "redirect"
            ? JSON.stringify(entry.props)
            : "null",
      ),
    );
  }
  if (count > 0) fs.writeFileSync(path.join(outputDir, "index.json"), JSON.stringify(index));
  return count;
}
