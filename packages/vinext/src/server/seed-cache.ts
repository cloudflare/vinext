/**
 * Seed the memory cache from pre-rendered build output.
 *
 * Reads `vinext-prerender.json` and the corresponding HTML/RSC files from
 * `dist/server/prerendered-routes/`, then populates the active CacheHandler
 * so pre-rendered pages are served as cache HITs on the very first request
 * instead of triggering a full re-render.
 *
 * This is only useful for the MemoryCacheHandler (the default for Node.js
 * production). Persistent backends like KV already retain entries across
 * deploys and can be pre-populated from prerendered artifacts.
 *
 * Consistency model:
 * - The manifest is authoritative for which routes were pre-rendered and their
 *   revalidation config. The HTML/RSC files on disk are the source of truth
 *   for content. Both are produced by the same build and are immutable after
 *   the build completes.
 * - Cache keys include the buildId, so entries from a previous build are never
 *   matched by a new server process (new build = new buildId = new keys).
 * - Seeded entries are indistinguishable from entries created by the ISR
 *   render path: same cache value shape, same revalidate duration tracking,
 *   same cache key construction. The serving path does not know or care
 *   whether an entry was seeded or rendered.
 *
 * Concurrency model:
 * - This function runs at startup before the HTTP server begins accepting
 *   requests, so there are no concurrent readers during seeding. All I/O is
 *   synchronous (readFileSync) which is appropriate for a startup-only path
 *   that runs once before the event loop serves traffic.
 */

import fs from "node:fs";
import path from "pathslash";
import type {
  CachedAppPageValue,
  CachedPagesValue,
  CachedRedirectValue,
  CachedRouteValue,
} from "vinext/shims/cache-handler";
import type { AppPageSegmentData } from "vinext/shims/cache-handler";
import {
  appIsrCacheKey,
  appIsrFallbackShellKey,
  appIsrStaticShellRscKey,
  isrCacheControl,
  isrSet,
  isrSetPrerenderedAppPage,
  isrSetPrerenderedFallbackShell,
  type IsrWritePolicy,
} from "./isr-cache.js";
import { buildAppPageCacheTags, buildAppRouteCacheTags } from "./app-page-cache.js";
import {
  getAppRouteOutputPath,
  getOutputPath,
  getPostponedOutputPath,
  getRscOutputPath,
  getSegmentOutputPath,
  getStaticShellRscOutputPath,
} from "../utils/prerender-output-paths.js";
import {
  addPregeneratedConcretePath,
  addPregeneratedRoute,
  clearPregeneratedConcretePaths,
  normalizePregeneratedPathname,
  setPrerenderedAppRoutePatterns,
} from "./pregenerated-concrete-paths.js";
import {
  readPrerenderManifest,
  getPrerenderedAppRoutePatterns,
  getRenderedAppRoutes,
  getRenderedMetadataRoutes,
  getRenderedRouteHandlerRoutes,
  isFallbackShellArtifactPath,
} from "./prerender-manifest.js";
import { collectPrerenderedPagesEntries } from "./prerendered-pages-entries.js";
import { setSeededPrerenderedPages } from "./seeded-prerendered-pages.js";
import { readPrerenderText, type PrerenderFiles } from "./prerender-files.js";
import { FULL_SEGMENT_REQUEST_KEY } from "./app-segment-request-key.js";
import type {
  PrerenderManifest,
  PrerenderManifestPostponedShell,
  PrerenderManifestRoute,
} from "./prerender-manifest.js";

function createFsPrerenderFiles(serverDir: string): PrerenderFiles {
  return {
    read(relativePath) {
      const filePath = path.join(serverDir, relativePath);
      return fs.existsSync(filePath) ? fs.readFileSync(filePath) : null;
    },
  };
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function readPrerenderManifestFile(files: PrerenderFiles): PrerenderManifest | null {
  const source = readPrerenderText(files, "vinext-prerender.json");
  if (source === null) return null;
  try {
    return JSON.parse(source) as PrerenderManifest;
  } catch (error) {
    console.warn("[vinext] Failed to read prerender manifest vinext-prerender.json:", error);
    return null;
  }
}

type PrerenderCacheSeedMetadata = {
  expireSeconds?: number;
  revalidateSeconds?: number;
  /** Client reuse bound resolved by the prerender, replayed on cache hits. */
  staleSeconds?: number;
  /**
   * Path-derived implicit tags (`/foo`, `_N_T_/foo`, `_N_T_/foo/page`, ...)
   * required for `revalidatePath()` to invalidate the seeded entry. See #1486.
   */
  tags?: string[];
};

type PrerenderCacheSeedOptions = {
  buildAppPageHtmlKey?: (pathname: string) => string;
  buildAppPageFallbackShellKey?: (pathname: string, suffix: "html" | "rsc") => string;
  buildAppPageRscKey?: (pathname: string) => string;
  buildAppPageStaticShellKey?: (pathname: string) => string;
  buildAppRouteKey?: (pathname: string) => string;
  writeAppPageEntry?: (
    key: string,
    data: CachedAppPageValue,
    metadata: PrerenderCacheSeedMetadata,
  ) => Promise<void>;
  /** Fallback shells live in the data cache on every backend. */
  writeAppPageFallbackShellEntry?: (
    key: string,
    data: CachedAppPageValue,
    metadata: PrerenderCacheSeedMetadata,
  ) => Promise<void>;
  writeAppRouteEntry?: (
    key: string,
    data: CachedRouteValue,
    policy: IsrWritePolicy,
  ) => Promise<void>;
  /**
   * A Pages Router entry, written where the Pages handler's `isrSet` writes:
   * a page, a getStaticProps redirect, or `null` for a getStaticProps
   * `notFound`.
   */
  writePagesEntry?: (
    key: string,
    data: CachedPagesValue | CachedRedirectValue | null,
    policy: IsrWritePolicy,
  ) => Promise<void>;
};

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Read pre-rendered routes from disk and seed the active CacheHandler.
 *
 * Call this during production server startup, before any requests are served.
 * If the manifest doesn't exist (no prerender phase was run), this is a no-op.
 *
 * @param source - Path to `dist/server/` (where vinext-prerender.json lives),
 *   or the prerender output's files when they aren't on a filesystem (a Nitro
 *   Worker preset bundles them as server assets).
 * @returns The number of routes seeded (0 if no manifest or no renderable routes).
 */
export async function seedMemoryCacheFromPrerender(
  source: string | PrerenderFiles,
  options?: PrerenderCacheSeedOptions,
): Promise<number> {
  // Clear any pre-existing concrete paths from a previous build BEFORE checking
  // whether the manifest exists. This ensures that a missing or corrupt manifest
  // in a new build still fails closed to an empty set — the stale paths from a
  // previous build are never visible to the new server process.
  clearPregeneratedConcretePaths();
  setSeededPrerenderedPages(false);
  setPrerenderedAppRoutePatterns(null);

  const files = typeof source === "string" ? createFsPrerenderFiles(source) : source;
  const manifest =
    typeof source === "string"
      ? readPrerenderManifest(path.join(source, "vinext-prerender.json"))
      : readPrerenderManifestFile(source);
  if (!manifest) return 0;

  const { buildId, routes } = manifest;
  if (!buildId || !Array.isArray(routes)) return 0;
  // A MISS of a route the build generated statically is buffered, as Next.js
  // reads its prerender manifest for `isSSG` (app-page-render.ts).
  setPrerenderedAppRoutePatterns(getPrerenderedAppRoutePatterns(manifest));

  const trailingSlash = manifest.trailingSlash ?? false;
  // Relative to the directory holding the manifest, which `files` reads from.
  const prerenderDir = "prerendered-routes";
  const writeConcreteAppPageEntry = options?.writeAppPageEntry ?? isrSetPrerenderedAppPage;
  const writeAppPageFallbackShellEntry =
    options?.writeAppPageFallbackShellEntry ?? isrSetPrerenderedFallbackShell;
  const writeAppRouteEntry = options?.writeAppRouteEntry ?? isrSet;
  const writePagesEntry = options?.writePagesEntry ?? isrSet;
  let seeded = 0;

  for (const route of routes) {
    if (route.status === "skipped" && route.reason === "empty-static-params") {
      addPregeneratedRoute(route.route);
    }
  }

  const appRoutes = getRenderedAppRoutes(routes);

  for (const route of appRoutes) {
    const concretePathname = route.path ?? route.route;
    const isFallbackShell = isFallbackShellArtifactPath(concretePathname, route);
    if (!isFallbackShell) {
      addPregeneratedConcretePath(route.route, concretePathname);
    }
    const writeAppPageEntry = isFallbackShell
      ? writeAppPageFallbackShellEntry
      : writeConcreteAppPageEntry;

    const artifactPathname = route.path ?? route.route;
    const cachePathname = normalizePregeneratedPathname(artifactPathname);
    // Default keys support older generated entries that do not export their
    // runtime key builders. Current App Router entries inject buildAppPage*Key
    // so seeded keys match process.env.__VINEXT_BUILD_ID exactly.
    const htmlKey = isFallbackShell
      ? (options?.buildAppPageFallbackShellKey?.(cachePathname, "html") ??
        appIsrFallbackShellKey(cachePathname, "html", buildId))
      : (options?.buildAppPageHtmlKey?.(cachePathname) ??
        appIsrCacheKey(cachePathname, "html", buildId));
    const rscKey = isFallbackShell
      ? (options?.buildAppPageFallbackShellKey?.(cachePathname, "rsc") ??
        appIsrFallbackShellKey(cachePathname, "rsc", buildId))
      : (options?.buildAppPageRscKey?.(cachePathname) ??
        appIsrCacheKey(cachePathname, "rsc", buildId));
    const revalidateSeconds = typeof route.revalidate === "number" ? route.revalidate : undefined;
    const expireSeconds = typeof route.expire === "number" ? route.expire : undefined;
    const staleSeconds =
      typeof route.stale === "number" && route.stale >= 0 ? route.stale : undefined;

    // Preserve both path-derived implicit tags and user tags collected during
    // prerender so revalidatePath()/revalidateTag() can invalidate the seeded
    // page artifact, not only its nested data-cache entries (#1486).
    const tags = buildAppPageCacheTags(cachePathname, route.tags ?? []);
    // A page's special error that escaped the shell is seeded with its status
    // on both entries, and a redirect with its location, as runtime ISR stores it.
    const status = route.responseStatus;
    const location = route.headers?.location;
    const rscHeaders = status !== undefined && location !== undefined ? { location } : undefined;

    if (
      await seedHtml(
        writeAppPageEntry,
        files,
        prerenderDir,
        htmlKey,
        artifactPathname,
        trailingSlash,
        route.headers,
        status,
        revalidateSeconds,
        expireSeconds,
        staleSeconds,
        tags,
        isFallbackShell,
      )
    ) {
      await seedRsc(
        writeAppPageEntry,
        files,
        prerenderDir,
        rscKey,
        artifactPathname,
        rscHeaders,
        status,
        revalidateSeconds,
        expireSeconds,
        staleSeconds,
        tags,
        route.segments?.entry === "rsc"
          ? readSegmentData(files, prerenderDir, artifactPathname, route.segments.keys, () =>
              files.read(path.join(prerenderDir, getRscOutputPath(artifactPathname))),
            )
          : undefined,
      );
      seeded++;
    }
  }

  // A Cache Components page's static shell, with its segments, is stored
  // whether or not the page itself is: a dynamic page still has one. It lives
  // where the static shell prefetch reads it (`isrGetFallbackShell`, the data
  // cache on every backend).
  for (const route of routes) {
    if (route.segments?.entry !== "static-shell") continue;
    const seededShell = await seedStaticShell(
      route,
      files,
      prerenderDir,
      buildId,
      options,
      writeAppPageFallbackShellEntry,
    );
    if (seededShell) seeded++;
  }

  // A dynamic Cache Components path's own shell, its HTML up to the holes and
  // the state a request resumes them from, is stored under the path's own key,
  // where a request reads a path's own shell (`isrGetFallbackShell`), as one
  // produced after a dynamic render is.
  for (const route of routes) {
    if (!route.postponedShell) continue;
    const seededShell = await seedPostponedShell(
      route,
      route.postponedShell,
      files,
      prerenderDir,
      trailingSlash,
      buildId,
      options,
      writeAppPageFallbackShellEntry,
    );
    if (seededShell) seeded++;
  }

  // Route Handlers and metadata routes are both stored as APP_ROUTE entries;
  // a metadata entry carries its marker header in the manifest. A Route
  // Handler path is also recorded, so a Cache Components handler, which has
  // no config to say it is static, reads its entry.
  for (const route of getRenderedRouteHandlerRoutes(routes)) {
    addPregeneratedConcretePath(route.route, route.path ?? route.route);
  }
  for (const route of [
    ...getRenderedMetadataRoutes(routes),
    ...getRenderedRouteHandlerRoutes(routes),
  ]) {
    const artifactPathname = route.path ?? route.route;
    const cachePathname = normalizePregeneratedPathname(artifactPathname);
    if (typeof route.revalidate === "number" && route.revalidate <= 0) continue;
    const body = files.read(path.join(prerenderDir, getAppRouteOutputPath(artifactPathname)));
    if (body === null) continue;

    const data: CachedRouteValue = {
      kind: "APP_ROUTE",
      body: toArrayBuffer(body),
      headers: route.headers ?? {},
      status: route.responseStatus ?? 200,
    };
    const key =
      options?.buildAppRouteKey?.(cachePathname) ?? appIsrCacheKey(cachePathname, "route", buildId);
    await writeAppRouteEntry(key, data, {
      cacheControl: {
        revalidate: typeof route.revalidate === "number" ? route.revalidate : false,
        ...(typeof route.expire === "number" ? { expire: route.expire } : {}),
        ...(typeof route.stale === "number" && Number.isFinite(route.stale) && route.stale >= 0
          ? { stale: route.stale }
          : {}),
      },
      tags: buildAppRouteCacheTags(cachePathname, route.tags ?? [], route.routeSegments ?? []),
    });
    seeded++;
  }

  // Pages Router routes, keyed and shaped as the Pages handler stores them
  // after a render, so their first request is a HIT too (#4389). Like that
  // handler's writes, they carry the route's lifetime and no tags.
  // Seeded into the active CDN adapter (the default writer), they let the
  // handler serve automatically static pages from the cache as well.
  let seededPagesDocuments = false;
  for (const entry of collectPrerenderedPagesEntries(manifest, prerenderDir, (filePath) =>
    readPrerenderText(files, filePath),
  )) {
    const data: CachedPagesValue | CachedRedirectValue | null =
      entry.kind === "pages"
        ? {
            kind: "PAGES",
            html: entry.html,
            pageData: entry.pageData,
            headers: entry.route.headers,
            status: entry.status,
          }
        : entry.kind === "redirect"
          ? { kind: "REDIRECT", props: entry.props }
          : null;
    await writePagesEntry(entry.key, data, {
      cacheControl: isrCacheControl(entry.route.revalidate ?? false, {
        expireSeconds: typeof entry.route.expire === "number" ? entry.route.expire : undefined,
      }),
    });
    if (entry.kind === "pages") seededPagesDocuments = true;
    seeded++;
  }
  setSeededPrerenderedPages(seededPagesDocuments && !options?.writePagesEntry);

  return seeded;
}

// ─── Internals ────────────────────────────────────────────────────────────────

/**
 * Seed the HTML cache entry for a single route.
 * Returns true if the file existed and was seeded.
 */
async function seedHtml(
  writeAppPageEntry: NonNullable<PrerenderCacheSeedOptions["writeAppPageEntry"]>,
  files: PrerenderFiles,
  prerenderDir: string,
  key: string,
  pathname: string,
  trailingSlash: boolean,
  headers: Record<string, string | string[]> | undefined,
  status: number | undefined,
  revalidateSeconds: number | undefined,
  expireSeconds: number | undefined,
  staleSeconds: number | undefined,
  tags: string[] | undefined,
  isFallbackShell: boolean,
): Promise<boolean> {
  const html = readPrerenderText(files, path.join(prerenderDir, getOutputPath(pathname, trailingSlash)));
  if (html === null) return false;

  // A fallback shell's resume data cache, which a request resuming it reads.
  const postponed = isFallbackShell
    ? readPrerenderText(files, path.join(prerenderDir, getPostponedOutputPath(pathname)))
    : null;
  const htmlValue: CachedAppPageValue = {
    kind: "APP_PAGE",
    html,
    rscData: undefined,
    headers,
    postponed: postponed ?? undefined,
    // A build prerender that reads the query is skipped as dynamic, so this
    // entry serves every query, as Next.js serves its static output, without
    // the render observation a runtime write proves that with.
    prerendered: true,
    status,
  };

  await writeAppPageEntry(key, htmlValue, { expireSeconds, revalidateSeconds, staleSeconds, tags });

  return true;
}

/**
 * Seed the RSC cache entry for a single route.
 * No-op if the .rsc file doesn't exist on disk.
 */
async function seedRsc(
  writeAppPageEntry: NonNullable<PrerenderCacheSeedOptions["writeAppPageEntry"]>,
  files: PrerenderFiles,
  prerenderDir: string,
  key: string,
  pathname: string,
  headers: Record<string, string | string[]> | undefined,
  status: number | undefined,
  revalidateSeconds: number | undefined,
  expireSeconds: number | undefined,
  staleSeconds: number | undefined,
  tags: string[] | undefined,
  segmentData: AppPageSegmentData | undefined,
): Promise<void> {
  const rscBuffer = files.read(path.join(prerenderDir, getRscOutputPath(pathname)));
  if (rscBuffer === null) return;

  const rscValue: CachedAppPageValue = {
    kind: "APP_PAGE",
    html: "",
    rscData: toArrayBuffer(rscBuffer),
    headers,
    postponed: undefined,
    ...(segmentData ? { segmentData } : {}),
    // Serves every query, as the seeded document does.
    prerendered: true,
    status,
  };

  await writeAppPageEntry(key, rscValue, { expireSeconds, revalidateSeconds, staleSeconds, tags });
}

/**
 * Read the per-segment prefetch responses the build listed for a path. All of
 * them or none: a page served with part of its segments would leave the client
 * fetching the rest from a different render.
 */
function readSegmentData(
  files: PrerenderFiles,
  prerenderDir: string,
  pathname: string,
  keys: readonly string[],
  /** The entry's payload, which a `/_full` file left out repeats. */
  readPayload: () => Uint8Array | null,
): AppPageSegmentData | undefined {
  const segmentData: Record<string, ArrayBuffer> = {};
  for (const key of keys) {
    let relativePath: string;
    try {
      relativePath = getSegmentOutputPath(pathname, key);
    } catch {
      return undefined;
    }
    // Nitro's bundle leaves out a `/_full` that is the payload byte for byte
    // (build/nitro-prerender-output.ts isPayloadCopy).
    const bytes =
      files.read(path.join(prerenderDir, relativePath)) ??
      (key === FULL_SEGMENT_REQUEST_KEY ? readPayload() : null);
    if (bytes === null) return undefined;
    segmentData[key] = toArrayBuffer(bytes);
  }
  return keys.length > 0 ? segmentData : undefined;
}

/**
 * Seed a dynamic Cache Components path's own shell, as a request produces it
 * after a dynamic render (server/app-ppr-fallback-shell-production.ts): the
 * marked shell HTML and its `postponed` state under the path's HTML key, with
 * the status of a special error it renders. Returns true when it was seeded.
 */
async function seedPostponedShell(
  route: PrerenderManifestRoute,
  shell: PrerenderManifestPostponedShell,
  files: PrerenderFiles,
  prerenderDir: string,
  trailingSlash: boolean,
  buildId: string,
  options: PrerenderCacheSeedOptions | undefined,
  writeEntry: NonNullable<PrerenderCacheSeedOptions["writeAppPageFallbackShellEntry"]>,
): Promise<boolean> {
  const artifactPathname = route.path ?? route.route;
  const html = readPrerenderText(
    files,
    path.join(prerenderDir, getOutputPath(artifactPathname, trailingSlash)),
  );
  const postponed = readPrerenderText(
    files,
    path.join(prerenderDir, getPostponedOutputPath(artifactPathname)),
  );
  if (html === null || postponed === null) return false;
  const cachePathname = normalizePregeneratedPathname(artifactPathname);
  const key =
    options?.buildAppPageHtmlKey?.(cachePathname) ?? appIsrCacheKey(cachePathname, "html", buildId);
  const value: CachedAppPageValue = {
    kind: "APP_PAGE",
    html,
    rscData: undefined,
    headers: shell.headers,
    postponed,
    status: shell.responseStatus,
  };
  await writeEntry(key, value, {
    revalidateSeconds: typeof shell.revalidate === "number" ? shell.revalidate : undefined,
    expireSeconds: shell.expire,
    staleSeconds: typeof shell.stale === "number" && shell.stale >= 0 ? shell.stale : undefined,
    tags: buildAppPageCacheTags(cachePathname, shell.tags ?? []),
  });
  return true;
}

/**
 * Seed a Cache Components page's static shell entry, its payload and its
 * segments, as the static shell prefetch stores it after a request
 * (server/app-page-static-shell-prefetch.ts). Returns true when it was seeded.
 */
async function seedStaticShell(
  route: PrerenderManifestRoute,
  files: PrerenderFiles,
  prerenderDir: string,
  buildId: string,
  options: PrerenderCacheSeedOptions | undefined,
  writeEntry: NonNullable<PrerenderCacheSeedOptions["writeAppPageFallbackShellEntry"]>,
): Promise<boolean> {
  const segments = route.segments;
  if (segments?.entry !== "static-shell") return false;
  const artifactPathname = route.path ?? route.route;
  const rscData = files.read(
    path.join(prerenderDir, getStaticShellRscOutputPath(artifactPathname)),
  );
  const segmentData = readSegmentData(
    files,
    prerenderDir,
    artifactPathname,
    segments.keys,
    () => rscData,
  );
  if (rscData === null || segmentData === undefined) return false;

  const cachePathname = normalizePregeneratedPathname(artifactPathname);
  const key =
    options?.buildAppPageStaticShellKey?.(cachePathname) ??
    appIsrStaticShellRscKey(cachePathname, buildId);
  const value: CachedAppPageValue = {
    kind: "APP_PAGE",
    html: "",
    rscData: toArrayBuffer(rscData),
    headers: segments.headers,
    postponed: undefined,
    segmentData,
    prerendered: true,
    status: undefined,
  };
  await writeEntry(key, value, {
    revalidateSeconds: typeof segments.revalidate === "number" ? segments.revalidate : undefined,
    expireSeconds: segments.expire,
    staleSeconds:
      typeof segments.stale === "number" && segments.stale >= 0 ? segments.stale : undefined,
    tags: buildAppPageCacheTags(cachePathname, segments.tags ?? []),
  });
  return true;
}
