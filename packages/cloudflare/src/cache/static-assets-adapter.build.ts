import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  appIsrCacheKey,
  appIsrFallbackShellKey,
  appIsrStaticShellRscKey,
} from "vinext/internal/server/isr-cache";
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
  getSegmentOutputPath,
  getStaticShellRscOutputPath,
} from "vinext/internal/utils/prerender-output-paths";
import {
  STATIC_ASSET_CACHE_PATH,
  type StaticAssetCacheIndex,
  type StaticAssetCacheMetadata,
} from "./static-assets-adapter.shared.js";

// https://developers.cloudflare.com/workers/platform/limits/#static-assets
const WORKERS_STATIC_ASSET_MAX_BYTES = 25 * 1024 * 1024;
/**
 * Files per Worker version on the Workers Free plan; Paid allows 100,000
 * (https://developers.cloudflare.com/workers/platform/limits/#static-assets).
 * The default lets any account deploy; `staticAssetsAdapter({ maxAssetFiles })`
 * raises it.
 */
export const DEFAULT_MAX_ASSET_FILES = 20_000;
/** Read by Wrangler as configuration, not uploaded as assets. */
const NON_ASSET_FILES = new Set([".assetsignore", "_headers", "_redirects"]);

/**
 * The files a deploy uploads from `dir`. It counts files `.assetsignore`
 * leaves out as well, so the count can only overstate what Cloudflare sees.
 */
function countAssetFiles(dir: string, isRoot = true): number {
  if (!fs.existsSync(dir)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) count += countAssetFiles(path.join(dir, entry.name), false);
    else if (entry.isFile() && !(isRoot && NON_ASSET_FILES.has(entry.name))) count++;
  }
  return count;
}

/**
 * A route's segment responses, packed after its payload in the entry's own
 * file, or null when one is missing or the packed file would pass the asset
 * size limit (the entry is then written without them).
 */
function packSegments(
  payloadPath: string,
  segmentFiles: Array<[key: string, filePath: string]>,
): { contents: Buffer; segments: NonNullable<StaticAssetCacheMetadata["segments"]> } | null {
  const payload = fs.readFileSync(payloadPath);
  const parts: Buffer[] = [payload];
  const ranges: Record<string, [number, number]> = {};
  let offset = payload.byteLength;
  for (const [key, filePath] of segmentFiles) {
    if (!fs.existsSync(filePath)) return null;
    const bytes = fs.readFileSync(filePath);
    ranges[key] = [offset, offset + bytes.byteLength];
    offset += bytes.byteLength;
    parts.push(bytes);
  }
  if (offset > WORKERS_STATIC_ASSET_MAX_BYTES) return null;
  return {
    contents: Buffer.concat(parts),
    segments: { rscByteLength: payload.byteLength, ranges },
  };
}

function segmentFilesOf(
  prerenderDir: string,
  pathname: string,
  keys: readonly string[],
): Array<[string, string]> {
  return keys.map((key) => [key, path.join(prerenderDir, getSegmentOutputPath(pathname, key))]);
}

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
  extras?: {
    /** An `rsc` entry's segment responses, packed into its file. */
    segmentFiles?: Array<[key: string, filePath: string]>;
    /** Headers the entry keeps, for an `rsc` entry that isn't a page's own payload. */
    headers?: Record<string, string | string[]>;
  },
): boolean {
  if (!fs.existsSync(sourcePath)) return false;
  // Without its segments the entry still serves its payload, and the segments
  // render on their first request.
  const packed =
    kind === "rsc" && extras?.segmentFiles && extras.segmentFiles.length > 0
      ? packSegments(sourcePath, extras.segmentFiles)
      : null;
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
    extras?.headers ??
    (kind !== "rsc"
      ? route.headers
      : route.responseStatus !== undefined && route.headers?.location !== undefined
        ? { location: route.headers.location }
        : undefined);
  const metadata: StaticAssetCacheMetadata = {
    kind,
    lastModified: fs.statSync(sourcePath).mtimeMs,
    ...(policy ? { cacheControl: policy } : {}),
    ...(headers ? { headers } : {}),
    ...(route.responseStatus !== undefined ? { status: route.responseStatus } : {}),
    ...(hasPostponed ? { postponed: true as const } : {}),
    ...(packed ? { segments: packed.segments } : {}),
  };

  fs.mkdirSync(outputDir, { recursive: true });
  const outputPath = path.join(outputDir, `${id}.${extension}`);
  if (packed) fs.writeFileSync(outputPath, packed.contents);
  else if (contents === undefined) fs.copyFileSync(sourcePath, outputPath);
  else fs.writeFileSync(outputPath, contents);
  if (hasPostponed) fs.copyFileSync(postponedPath, path.join(outputDir, `${id}.postponed`));
  index[id] = metadata;
  return true;
}

/** Package prerender output from both routers as immutable Workers Static Assets. */
export function finalizeStaticAssetsPrerenderOutput(
  root: string,
  options: { clientOutDir?: string; serverDir?: string; maxAssetFiles?: number } = {},
): number {
  const serverDir = options.serverDir ?? path.join(root, "dist", "server");
  const prerenderDir = path.join(serverDir, "prerendered-routes");
  const clientOutDir = options.clientOutDir ?? path.join(root, "dist", "client");
  const outputDir = path.join(clientOutDir, STATIC_ASSET_CACHE_PATH.replace(/^\//, ""));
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
          undefined,
          undefined,
          route.segments?.entry === "rsc"
            ? { segmentFiles: segmentFilesOf(prerenderDir, pathname, route.segments.keys) }
            : undefined,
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

  // A Cache Components page's static shell entry, its segments packed in, is
  // the one file per page segments add. Shells are written only while the
  // deploy stays within its file limit: past it, they stay in the data cache
  // (KV) the seed writes them to, or render on their first request.
  const maxAssetFiles = options.maxAssetFiles ?? DEFAULT_MAX_ASSET_FILES;
  const writtenFiles = () =>
    Object.values(index).reduce((files, metadata) => files + (metadata.postponed ? 2 : 1), 0) +
    1; // index.json
  let uploadedFiles = countAssetFiles(clientOutDir) + writtenFiles();
  let shellsLeftOut = 0;
  for (const route of manifest.routes) {
    const segments = route.segments;
    if (segments?.entry !== "static-shell") continue;
    if (typeof segments.revalidate === "number" && segments.revalidate <= 0) continue;
    if (uploadedFiles + 1 > maxAssetFiles) {
      shellsLeftOut++;
      continue;
    }
    const pathname = route.path ?? route.route;
    const written = writeCacheAsset(
      outputDir,
      index,
      appIsrStaticShellRscKey(normalizePregeneratedPathname(pathname), manifest.buildId),
      "rsc",
      path.join(prerenderDir, getStaticShellRscOutputPath(pathname)),
      {
        route: route.route,
        revalidate: segments.revalidate,
        ...(segments.expire === undefined ? {} : { expire: segments.expire }),
        ...(segments.stale === undefined ? {} : { stale: segments.stale }),
      },
      undefined,
      undefined,
      {
        segmentFiles: segmentFilesOf(prerenderDir, pathname, segments.keys),
        ...(segments.headers ? { headers: segments.headers } : {}),
      },
    );
    if (written) {
      count++;
      uploadedFiles++;
    }
  }
  // A dynamic Cache Components path's own shell, its HTML up to the holes and
  // the state a request resumes them from, packaged under the page's own key
  // with its status, where a request reads it, as seeding on Node stores it.
  // Like Next.js, a notFound(), forbidden() or unauthorized() page whose UI has
  // holes keeps its error shell and status (app-render.tsx). It takes two
  // files, its HTML and its postponed state.
  let ownShellsLeftOut = 0;
  for (const route of manifest.routes) {
    const shell = route.postponedShell;
    if (!shell) continue;
    if (typeof shell.revalidate === "number" && shell.revalidate <= 0) continue;
    const pathname = route.path ?? route.route;
    const postponedPath = path.join(prerenderDir, getPostponedOutputPath(pathname));
    // Without its state the shell can't resume, so it isn't packaged.
    if (!fs.existsSync(postponedPath)) continue;
    if (uploadedFiles + 2 > maxAssetFiles) {
      ownShellsLeftOut++;
      continue;
    }
    const written = writeCacheAsset(
      outputDir,
      index,
      appIsrCacheKey(normalizePregeneratedPathname(pathname), "html", manifest.buildId),
      "html",
      path.join(prerenderDir, getOutputPath(pathname, manifest.trailingSlash ?? false)),
      {
        route: route.route,
        revalidate: shell.revalidate,
        ...(shell.expire === undefined ? {} : { expire: shell.expire }),
        ...(shell.stale === undefined ? {} : { stale: shell.stale }),
        ...(shell.headers ? { headers: shell.headers } : {}),
        ...(shell.responseStatus === undefined ? {} : { responseStatus: shell.responseStatus }),
      },
      undefined,
      postponedPath,
    );
    if (written) {
      count++;
      uploadedFiles += 2;
    }
  }
  if (ownShellsLeftOut > 0) {
    console.warn(
      `[vinext] Static Assets cache: ${ownShellsLeftOut} partially prerendered page shell${ownShellsLeftOut === 1 ? "" : "s"} left out to stay within ${maxAssetFiles} files per deploy. ` +
        "They are served from the data cache or rendered on their first request. " +
        "On the Workers Paid plan (100,000 files), raise the limit with staticAssetsAdapter({ maxAssetFiles }).",
    );
  }
  if (shellsLeftOut > 0) {
    console.warn(
      `[vinext] Static Assets cache: ${shellsLeftOut} static shell${shellsLeftOut === 1 ? "" : "s"} with segment prefetch data left out to stay within ${maxAssetFiles} files per deploy. ` +
        "They are served from the data cache or rendered on their first request. " +
        "On the Workers Paid plan (100,000 files), raise the limit with staticAssetsAdapter({ maxAssetFiles }).",
    );
  }

  if (count > 0) fs.writeFileSync(path.join(outputDir, "index.json"), JSON.stringify(index));
  return count;
}
