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
  FULL_SEGMENT_KEY,
  PACKED_SEGMENTS_LENGTH_BYTES,
  segmentAssetKey,
  STATIC_ASSET_CACHE_PATH,
  type PackedSegmentsHeader,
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
 * A route's entry file with its segment responses packed after its payload,
 * behind a header saying where each lies ({@link PackedSegmentsHeader}), or
 * why it can't be: a segment file is missing, or the file would pass the
 * asset size limit. The entry is then written without them.
 */
function packSegments(
  payloadPath: string,
  segmentFiles: Array<[key: string, filePath: string]>,
): { contents: Buffer } | { leftOut: string } {
  const payload = fs.readFileSync(payloadPath);
  const parts: Buffer[] = [payload];
  const ranges: Record<string, [number, number]> = {};
  let offset = payload.byteLength;
  for (const [key, filePath] of segmentFiles) {
    if (!fs.existsSync(filePath)) return { leftOut: `its ${key} segment file is missing` };
    const bytes = fs.readFileSync(filePath);
    // Next.js's `/_full` is the page's whole payload, already in the file.
    if (key === FULL_SEGMENT_KEY && bytes.equals(payload)) {
      ranges[key] = [0, payload.byteLength];
      continue;
    }
    ranges[key] = [offset, offset + bytes.byteLength];
    offset += bytes.byteLength;
    parts.push(bytes);
  }
  const header: PackedSegmentsHeader = { rscByteLength: payload.byteLength, ranges };
  const headerBytes = Buffer.from(JSON.stringify(header));
  const length = Buffer.alloc(PACKED_SEGMENTS_LENGTH_BYTES);
  length.writeUInt32BE(headerBytes.byteLength);
  const size = length.byteLength + headerBytes.byteLength + offset;
  if (size > WORKERS_STATIC_ASSET_MAX_BYTES) {
    return { leftOut: `packed, its file would pass the 25 MiB asset limit` };
  }
  return { contents: Buffer.concat([length, headerBytes, ...parts]) };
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
    /** Collects the entries written packed, which {@link storeSegmentsApart} may unpack. */
    packedEntries?: PackedEntry[];
  },
): boolean {
  if (!fs.existsSync(sourcePath)) return false;
  // Without its segments the entry still serves its payload, and the segments
  // render on their first request.
  const packResult =
    kind === "rsc" && extras?.segmentFiles && extras.segmentFiles.length > 0
      ? packSegments(sourcePath, extras.segmentFiles)
      : null;
  if (packResult && "leftOut" in packResult) {
    console.warn(
      `[vinext] Static Assets cache: segment prefetch data for ${key} left out (${packResult.leftOut}); its segments render on their first request.`,
    );
  }
  const packed = packResult && "contents" in packResult ? packResult : null;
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
    ...(packed ? { packedSegments: true as const } : {}),
  };

  fs.mkdirSync(outputDir, { recursive: true });
  const outputPath = path.join(outputDir, `${id}.${extension}`);
  if (packed) fs.writeFileSync(outputPath, packed.contents);
  else if (contents === undefined) fs.copyFileSync(sourcePath, outputPath);
  else fs.writeFileSync(outputPath, contents);
  if (hasPostponed) fs.copyFileSync(postponedPath, path.join(outputDir, `${id}.postponed`));
  index[id] = metadata;
  if (packed && extras?.segmentFiles) {
    extras.packedEntries?.push({ key, id, sourcePath, segmentFiles: extras.segmentFiles });
  }
  return true;
}

type PackedEntry = {
  key: string;
  id: string;
  sourcePath: string;
  segmentFiles: Array<[key: string, filePath: string]>;
};

/**
 * Store packed entries' segments as assets of their own, in the order the
 * entries were written, while the deploy's file limit leaves room for all of
 * an entry's: then reading the entry, or one segment, downloads only that.
 * The rest stay packed. Returns how many files it added.
 */
function storeSegmentsApart(
  outputDir: string,
  index: StaticAssetCacheIndex,
  packedEntries: readonly PackedEntry[],
  room: number,
): number {
  let added = 0;
  for (const entry of packedEntries) {
    const metadata = index[entry.id];
    if (!metadata?.packedSegments) continue;
    const payload = fs.readFileSync(entry.sourcePath);
    let fullIsPayload = false;
    const apart: Array<[segmentKey: string, bytes: Buffer]> = [];
    for (const [segmentKey, filePath] of entry.segmentFiles) {
      const bytes = fs.readFileSync(filePath);
      // Next.js's `/_full` is the page's whole payload: the entry file serves it.
      if (segmentKey === FULL_SEGMENT_KEY && bytes.equals(payload)) fullIsPayload = true;
      else apart.push([segmentKey, bytes]);
    }
    if (added + apart.length > room) continue;
    if (apart.some(([, bytes]) => bytes.byteLength > WORKERS_STATIC_ASSET_MAX_BYTES)) continue;
    fs.writeFileSync(path.join(outputDir, `${entry.id}.${metadata.kind}`), payload);
    for (const [segmentKey, bytes] of apart) {
      const segmentId = cacheAssetId(segmentAssetKey(entry.key, segmentKey));
      fs.writeFileSync(path.join(outputDir, `${segmentId}.segment`), bytes);
    }
    delete metadata.packedSegments;
    metadata.segmentsApart = true;
    if (fullIsPayload) metadata.fullIsPayload = true;
    added += apart.length;
  }
  return added;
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
  const packedEntries: PackedEntry[] = [];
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
            ? {
                segmentFiles: segmentFilesOf(prerenderDir, pathname, route.segments.keys),
                packedEntries,
              }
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

  // A Cache Components page's static shell entry, its segments packed in until
  // storeSegmentsApart below, is the one file per page segments need. Shells
  // are written only while the deploy stays within its file limit: past it,
  // they stay in the data cache (KV) the seed writes them to, or render on
  // their first request.
  const maxAssetFiles = options.maxAssetFiles ?? DEFAULT_MAX_ASSET_FILES;
  // The cache entries written so far are under clientOutDir already; only
  // index.json, written last, isn't yet.
  let uploadedFiles = countAssetFiles(clientOutDir) + 1;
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
        packedEntries,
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
  // Every entry is in; the room left goes to storing segments apart, so a
  // segment request reads only its own bytes. Past it they stay packed, and
  // cost no file.
  storeSegmentsApart(
    outputDir,
    index,
    packedEntries,
    Math.max(0, maxAssetFiles - uploadedFiles),
  );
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
