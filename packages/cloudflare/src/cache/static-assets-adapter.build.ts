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
  FULL_SEGMENT_REQUEST_KEY,
  isFullSegmentPayloadCopy,
} from "vinext/internal/server/app-segment-request-key";
import {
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
 * An `rsc` entry's segment files, read once: the ones a store keeps (each
 * with its bytes), and whether its `/_full` is the payload itself, which is
 * then served from the entry's own file. Or the key whose file is missing.
 */
type EntrySegments =
  | {
      payload: Buffer;
      kept: Array<[key: string, filePath: string, bytes: Buffer]>;
      fullIsPayload: boolean;
    }
  | { missing: string };

function readEntrySegments(
  payloadPath: string,
  segmentFiles: Array<[key: string, filePath: string]>,
): EntrySegments {
  const payload = fs.readFileSync(payloadPath);
  const kept: Array<[string, string, Buffer]> = [];
  let fullIsPayload = false;
  for (const [key, filePath] of segmentFiles) {
    if (!fs.existsSync(filePath)) return { missing: key };
    const bytes = fs.readFileSync(filePath);
    if (isFullSegmentPayloadCopy(key, bytes, payload)) fullIsPayload = true;
    else kept.push([key, filePath, bytes]);
  }
  return { payload, kept, fullIsPayload };
}

/**
 * A route's entry file with its segment responses packed after its payload,
 * behind a header saying where each lies ({@link PackedSegmentsHeader}). Null
 * when the file would pass the asset size limit.
 */
function packSegments(segments: Exclude<EntrySegments, { missing: string }>): Buffer | null {
  const { payload } = segments;
  const parts: Buffer[] = [payload];
  const ranges: Record<string, [number, number]> = {};
  // Next.js's `/_full` is the page's whole payload, already in the file.
  if (segments.fullIsPayload) ranges[FULL_SEGMENT_REQUEST_KEY] = [0, payload.byteLength];
  let offset = payload.byteLength;
  for (const [key, , bytes] of segments.kept) {
    ranges[key] = [offset, offset + bytes.byteLength];
    offset += bytes.byteLength;
    parts.push(bytes);
  }
  const header: PackedSegmentsHeader = { rscByteLength: payload.byteLength, ranges };
  const headerBytes = Buffer.from(JSON.stringify(header));
  const length = Buffer.alloc(PACKED_SEGMENTS_LENGTH_BYTES);
  length.writeUInt32BE(headerBytes.byteLength);
  const size = length.byteLength + headerBytes.byteLength + offset;
  if (size > WORKERS_STATIC_ASSET_MAX_BYTES) return null;
  return Buffer.concat([length, headerBytes, ...parts]);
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
    /**
     * Collects the entries with segments, which {@link storeSegmentsApart}
     * stores apart while there is room.
     */
    segmentEntries?: SegmentEntry[];
  },
): boolean {
  if (!fs.existsSync(sourcePath)) return false;
  // Without its segments the entry still serves its payload, and the segments
  // render on their first request.
  const segments =
    kind === "rsc" && extras?.segmentFiles && extras.segmentFiles.length > 0
      ? readEntrySegments(sourcePath, extras.segmentFiles)
      : null;
  if (segments && "missing" in segments) {
    console.warn(
      `[vinext] Static Assets cache: segment prefetch data for ${key} left out (its ${segments.missing} segment file is missing); its segments render on their first request.`,
    );
  }
  const readSegments = segments && !("missing" in segments) ? segments : null;
  // Past the asset size limit packed, the entry is written as its payload
  // alone, and its segments can still be stored apart (storeSegmentsApart).
  const packed = readSegments ? packSegments(readSegments) : null;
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
  if (packed) fs.writeFileSync(outputPath, packed);
  else if (contents === undefined) fs.copyFileSync(sourcePath, outputPath);
  else fs.writeFileSync(outputPath, contents);
  if (hasPostponed) fs.copyFileSync(postponedPath, path.join(outputDir, `${id}.postponed`));
  index[id] = metadata;
  if (readSegments) {
    // Only paths and sizes are kept: the bytes are copied file to file.
    extras?.segmentEntries?.push({
      key,
      id,
      sourcePath,
      kept: readSegments.kept.map(([segmentKey, filePath, bytes]) => [
        segmentKey,
        filePath,
        bytes.byteLength,
      ]),
      fullIsPayload: readSegments.fullIsPayload,
    });
  }
  return true;
}

type SegmentEntry = {
  key: string;
  id: string;
  sourcePath: string;
  /** The segments a store keeps, with their sizes: a `/_full` copy of the payload isn't one. */
  kept: Array<[segmentKey: string, filePath: string, byteLength: number]>;
  fullIsPayload: boolean;
};

/**
 * Store entries' segments as assets of their own, in the order the entries
 * were written, while the deploy's file limit leaves room for all of an
 * entry's: then reading the entry, or one segment, downloads only that. Past
 * the room, a packed entry stays packed, and one too large to pack loses its
 * segments, which render on their first request; one warning counts each.
 */
function storeSegmentsApart(
  outputDir: string,
  index: StaticAssetCacheIndex,
  entries: readonly SegmentEntry[],
  room: number,
  maxAssetFiles: number,
): void {
  let added = 0;
  let leftPacked = 0;
  let leftOut = 0;
  for (const entry of entries) {
    const metadata = index[entry.id];
    if (!metadata) continue;
    const fits =
      added + entry.kept.length <= room &&
      entry.kept.every(([, , byteLength]) => byteLength <= WORKERS_STATIC_ASSET_MAX_BYTES);
    if (!fits) {
      if (metadata.packedSegments) leftPacked++;
      else leftOut++;
      continue;
    }
    // A packed file becomes the payload alone; an unpacked one is it already.
    if (metadata.packedSegments) {
      fs.copyFileSync(entry.sourcePath, path.join(outputDir, `${entry.id}.${metadata.kind}`));
    }
    for (const [segmentKey, filePath] of entry.kept) {
      const segmentId = cacheAssetId(segmentAssetKey(entry.key, segmentKey));
      fs.copyFileSync(filePath, path.join(outputDir, `${segmentId}.segment`));
    }
    delete metadata.packedSegments;
    metadata.segmentsApart = true;
    if (entry.fullIsPayload) metadata.fullIsPayload = true;
    added += entry.kept.length;
  }
  if (leftPacked > 0) {
    console.warn(
      `[vinext] Static Assets cache: ${leftPacked} entr${leftPacked === 1 ? "y keeps its" : "ies keep their"} segment prefetch data packed to stay within ${maxAssetFiles} files per deploy, ` +
        "so each segment request reads the whole entry. " +
        "On the Workers Paid plan (100,000 files), raise the limit with staticAssetsAdapter({ maxAssetFiles }).",
    );
  }
  if (leftOut > 0) {
    console.warn(
      `[vinext] Static Assets cache: segment prefetch data for ${leftOut} entr${leftOut === 1 ? "y" : "ies"} left out: packed, the file would pass the 25 MiB asset limit, and there is no room within ${maxAssetFiles} files per deploy to store the segments apart. ` +
        "Their segments render on their first request.",
    );
  }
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
  const segmentEntries: SegmentEntry[] = [];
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
                segmentEntries,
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
        segmentEntries,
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
    segmentEntries,
    Math.max(0, maxAssetFiles - uploadedFiles),
    maxAssetFiles,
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
