/**
 * Production server for vinext.
 *
 * Serves the built output from `vite build`. Handles:
 * - Static asset serving from client build output
 * - Pages Router: SSR rendering + API route handling
 * - App Router: RSC/SSR rendering, route handlers, server actions
 * - Zstd/Brotli/Gzip compression for text-based responses
 * - Streaming SSR for App Router
 *
 * Build output for Pages Router:
 * - dist/client/  — static assets (JS, CSS, images) + .vite/ssr-manifest.json
 * - dist/server/entry.js — SSR entry point (virtual:vinext-server-entry)
 *
 * Build output for App Router:
 * - dist/client/  — static assets (JS, CSS, images)
 * - dist/server/index.js — RSC entry (default export: handler(Request) → Response)
 * - dist/server/ssr/index.js — SSR entry (imported by RSC entry at runtime)
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import { Readable, pipeline } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "pathslash";
import zlib from "node:zlib";
import { resolveClientBuildFile } from "./client-build-files.js";
import { BUILD_VALUES_EXPORT, BUILD_VALUES_MODULE } from "./build-values.js";
import { REBUILD_IMPORT_PARAM } from "./rebuild-import-param.js";
import {
  StaticFileCache,
  contentTypeForPath,
  etagFromFilenameHash,
  staticFileCacheControl,
} from "./static-file-cache.js";
import { signalFromNodeResponse } from "./node-response-signal.js";
import { toFetchRequestMethod } from "./fetch-forbidden-method.js";
import {
  handleImageOptimization,
  isImageOptimizationPath,
  IMAGE_CONTENT_SECURITY_POLICY,
  IMAGE_OPTIMIZATION_PATH,
  imageSourceMethod,
  IMAGE_RESPONSE_CACHE_STATE,
  markImageStaticSource,
  INTERNAL_RESPONSE_INVALID_MESSAGE,
  INVALID_IMAGE_SOURCE_MESSAGE,
  internalResponseErrorStatus,
  parseImageParams,
  isImageSourceBodyStatus,
  isRouteImageSourceStatus,
  refusedImageSourceMessage,
  refusedImageSourceMessageForBytes,
  REFUSED_IMAGE_SOURCE_PROBE_LENGTH,
  isSafeImageContentType,
  sourceImageCacheControl,
  isStaticImageSource,
  readImageOptimizationSignal,
  routeResponseImageSource,
  DEFAULT_DEVICE_SIZES,
  DEFAULT_IMAGE_SIZES,
  DEFAULT_MAXIMUM_REDIRECTS,
  resolveImageSourceRedirect,
  encodeUpstreamEtag,
  type ImageConfig,
  type ImageOptimizationSignal,
} from "./image-optimization.js";
import { normalizePath } from "./normalize-path.js";
import { closeServerOnTerminationSignals, trackBackgroundWork } from "./prod-server-shutdown.js";
import { registerPrerenderCloudflareLoader } from "../build/prerender-cloudflare-loader.js";
import {
  canonicalizeRequestPathname,
  filterInternalHeaders,
  getRepeatedSlashRedirect,
  isOpenRedirectShaped,
  sendRepeatedSlashRedirect,
} from "./request-pipeline.js";
import { notFoundResponse } from "./http-error-responses.js";
import {
  isServableFilesystemRoute,
  runPagesRequest,
  wrapMiddlewareWithBasePath,
  type PagesPipelineDeps,
  type PagesRenderOptions,
} from "./pages-request-pipeline.js";
import { mergeHeaders } from "./worker-utils.js";
import {
  normalizeNextDataPagePathname,
  isNextDataPathname,
  parseNextDataPathname,
  shouldAddTrailingSlashToPagesDataPath,
  buildStaleNextDataNotFoundResponse,
  encodeUrlParserIgnoredCharacters,
  urlParserCreatesPagesDataPath,
} from "./pages-data-route.js";
import { hasBasePath, stripBasePath } from "../utils/base-path.js";
import {
  ASSET_PREFIX_URL_DIR,
  assetPrefixPathname,
  isAbsoluteAssetPrefix,
} from "../utils/asset-prefix.js";
import { computeClientRuntimeMetadata } from "../utils/client-runtime-metadata.js";
import { setPagesClientAssets, type AssetCrossOrigin } from "./pages-client-assets.js";
import { normalizePathnameForRouteMatchStrict } from "../routing/utils.js";
import { isUnknownRecord } from "../utils/record.js";
import type {
  ExecutionContextLike,
  PrerenderRouteHandlerMarker,
  PrerenderSpecialErrorMarker,
} from "vinext/shims/request-context";
import { createPrerenderRouteHandlerEnvelopeResponse } from "./prerender-route-handler-marker.js";
import { collectInlineCssManifest } from "../build/inline-css.js";
import { readPrerenderSecret, readServerCompress } from "../build/server-manifest.js";
import {
  VINEXT_PRERENDER_ROUTE_PARAMS_HEADER,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
  VINEXT_PRERENDER_ROUTE_HANDLER_HEADER,
  VINEXT_PRERENDER_SECRET_HEADER,
  VINEXT_PRERENDER_SPECIAL_ERROR_HEADER,
  VINEXT_PRERENDER_SPECULATIVE_HEADER,
} from "./headers.js";
import { buildCacheStateHeaders } from "./cache-headers.js";
import {
  readTrustedPrerenderRouteParamsFromHeaders,
  serializePrerenderRouteParamsHeader,
} from "./prerender-route-params.js";
import { installSocketErrorBackstop } from "./socket-error-backstop.js";
import {
  trustProxy,
  trustedHosts,
  resolveRequestProtocol,
  resolveRequestHost as resolveHost,
  resolveTrustedForwardedHost,
} from "./proxy-trust.js";
import {
  negotiateEncoding,
  parseAcceptedEncodings,
  selectContentEncoding,
} from "./accept-encoding.js";
import {
  COMPRESS_THRESHOLD,
  hasNoTransform,
  isCompressibleContentType,
  parseContentLengthHeader,
  resolveResponseCompression,
} from "./response-compression.js";
import { ifRangeAllowsRange, parseByteRange, type ByteRange } from "./http-range.js";
import { evaluateStaticPreconditions, isFreshForEtag } from "./http-conditional.js";
import { parseHttpDate } from "./http-date.js";
import type { NextI18nConfig } from "../config/next-config.js";
import { readTrustedRevalidationHostname } from "./revalidation-host.js";
import { readStaticFileSignal, type NodeStaticFileHost } from "./static-file-signal.js";
import { traceFrameworkRequest } from "./request-tracing.js";
import { shouldRestoreLocaleRootTrailingSlash } from "./pages-i18n.js";

/**
 * The build each bare (query-less) server-entry URL was first imported from
 * in this process: the entry's mtime, and the content version of the
 * per-build values module at its output root. Node's ESM cache pins a bare URL to that
 * build forever, so rebuilds to the same path must be detected and loaded
 * through a cache-busted URL instead.
 */
const bareServerEntryBuilds = new Map<string, { mtime: number; buildValuesVersion?: string }>();

function resolveCanonicalServerEntry(entryPath: string): { href: string; mtime: number } {
  // The catch only covers realpathSync.native failing on filesystems that
  // don't support it; it does not make a missing entry path "work" — that
  // still throws at the statSync below, same as before this helper existed.
  let canonicalEntryPath: string;
  try {
    canonicalEntryPath = fs.realpathSync.native(entryPath);
  } catch {
    canonicalEntryPath = entryPath;
  }
  return {
    href: pathToFileURL(canonicalEntryPath).href,
    mtime: fs.statSync(canonicalEntryPath).mtimeMs,
  };
}

/**
 * Import a built server entry module (App Router RSC entry or Pages Router
 * server entry) by absolute file path.
 *
 * The first import of a given path uses the plain file:// URL with NO query
 * string. This is load-bearing: code-split builds emit lazy chunks that
 * import the entry back by bare specifier (default Vite/Rolldown builds hoist
 * modules shared between the entry's static graph and lazy route chunks into
 * the entry chunk, which the chunks then import as e.g. "../../index.js").
 * Node keys its ESM cache on the full URL including the query string, so if
 * the server imported the entry as `index.js?t=<mtime>`, a chunk's bare
 * back-import would evaluate the entire server bundle a second time and
 * module-level singletons (db pools, service registries) would silently
 * diverge between the two copies. See
 * https://github.com/cloudflare/vinext/issues/1923.
 *
 * A `?vinext-rebuild=<mtime>` query string is appended only when the same
 * path is imported again after a rebuild (different mtime) — e.g. test suites
 * that rebuild a fixture to the same output path within one process — where
 * the bare URL's cache entry would return the stale previous build.
 * {@link importServerEntryModule} then passes the query on to every module
 * the entry loads from its output roots (see enableRebuildImportScope), so
 * the rebuilt entry, its chunks and the fixed-name SSR entry form a module
 * graph of their own, and chunks importing the entry back resolve to the
 * rebuilt instance, and drops the output's CommonJS modules from the
 * `require` cache. Production processes import each entry path exactly once
 * and never take this branch. {@link importServerEntryModule} also refreshes
 * the fixed-name per-build values module itself, for loaders that bypass
 * Node's resolve hooks (the Vitest module runner), where only the entry is
 * reloaded.
 *
 * The entry is imported via its canonical real path: the bundler
 * canonicalizes module ids with fs.realpathSync.native, so chunks evaluate
 * under realpath-based URLs and their relative imports resolve to realpath
 * URLs too. Importing the entry through a symlinked path (macOS /var/...
 * tmpdirs, symlinked deploy directories) would otherwise create a second
 * instance keyed on the symlinked URL.
 *
 * Exported for direct unit testing of the URL choice.
 */
export function resolveServerEntryImportUrl(
  entryPath: string,
  /**
   * Content version of the per-build values module the entry reads. A
   * rebuild can change only that module, and the entry's top-level reads of
   * its values must then run again too.
   */
  buildValuesVersion?: string,
): string {
  const { href, mtime } = resolveCanonicalServerEntry(entryPath);
  const bare = bareServerEntryBuilds.get(href);
  if (bare === undefined) {
    bareServerEntryBuilds.set(href, { mtime, buildValuesVersion });
    return href;
  }
  bare.buildValuesVersion ??= buildValuesVersion;
  if (bare.buildValuesVersion === buildValuesVersion || buildValuesVersion === undefined) {
    return bare.mtime === mtime ? href : `${href}?${REBUILD_IMPORT_PARAM}=${mtime}`;
  }
  return `${href}?${REBUILD_IMPORT_PARAM}=${mtime}-${buildValuesVersion}`;
}

export function rememberCurrentServerEntryImportMtime(entryPath: string): void {
  const { href, mtime } = resolveCanonicalServerEntry(entryPath);
  const bare = bareServerEntryBuilds.get(href);
  if (bare) bare.mtime = mtime;
  else bareServerEntryBuilds.set(href, { mtime });
}

type ServerEntryRequire = ReturnType<typeof createRequire>;

const serverEntryRequireStorage = new AsyncLocalStorage<ServerEntryRequire>();
const inheritedGlobalRequire =
  typeof globalThis.require === "function" ? globalThis.require : undefined;

function activeServerEntryRequire(): ServerEntryRequire {
  const activeRequire = serverEntryRequireStorage.getStore() ?? inheritedGlobalRequire;
  if (activeRequire) return activeRequire;
  throw new Error("require() was called outside a Node production server entry context");
}

const serverEntryRequireDispatcher = new Proxy(
  ((request: string) => activeServerEntryRequire()(request)) as ServerEntryRequire,
  {
    apply(_target, thisArg, argumentsList) {
      return Reflect.apply(activeServerEntryRequire(), thisArg, argumentsList);
    },
    get(_target, property) {
      return Reflect.get(activeServerEntryRequire(), property);
    },
    set(_target, property, value) {
      return Reflect.set(activeServerEntryRequire(), property, value);
    },
  },
);

function runWithServerEntryRequire<T>(entryRequire: ServerEntryRequire, callback: () => T): T {
  // Keep one process-global dispatcher installed for the lifetime of the Node
  // adapter. The resolver itself is entry-scoped through AsyncLocalStorage;
  // calls made by the embedding outside an entry context use the inherited
  // resolver captured above, or intentionally throw the adapter-specific
  // error from activeServerEntryRequire when no resolver existed.
  globalThis.require = serverEntryRequireDispatcher;
  return serverEntryRequireStorage.run(entryRequire, callback);
}

function createServerEntryRequire(entryPath: string): ServerEntryRequire {
  return createRequire(pathToFileURL(entryPath));
}

/** Content version of the per-build values module each leaf URL was last loaded from. */
const loadedBuildValuesVersions = new Map<string, string>();
/** The latest refresh of each leaf URL, so concurrent imports run one at a time. */
const buildValuesRefreshes = new Map<string, Promise<string>>();

/**
 * A rebuild keeps the per-build values module's fixed file name, so the
 * process keeps the module instance it loaded for the previous build, whether
 * or not the entry itself changed. When the leaf's contents changed since it
 * was last loaded, load the rebuilt file under a query of their hash and copy
 * its values into that instance before the entry reads them. The build emits
 * it at the output root, which a manifest-resolved entry can sit below.
 *
 * The version is derived from the contents, not the mtime, which a copy can
 * keep or a filesystem's timestamp resolution can repeat.
 *
 * Returns the leaf's content version, or undefined when the output has no leaf.
 */
async function refreshBuildValuesModule(outputRoot: string): Promise<string | undefined> {
  const leafPath = path.join(outputRoot, BUILD_VALUES_MODULE);
  if (!fs.existsSync(leafPath)) return undefined;
  // Chunks link the leaf by its real path, as they do the entry.
  const canonicalLeafPath = fs.realpathSync.native(leafPath);
  const href = pathToFileURL(canonicalLeafPath).href;
  const previous = buildValuesRefreshes.get(href);
  const refresh = (previous ?? Promise.resolve(""))
    .catch(() => "")
    .then(() => syncBuildValuesModule(href, canonicalLeafPath));
  buildValuesRefreshes.set(href, refresh);
  return refresh;
}

async function syncBuildValuesModule(href: string, leafPath: string): Promise<string> {
  const version = createHash("sha256").update(fs.readFileSync(leafPath)).digest("hex").slice(0, 16);
  const loadedVersion = loadedBuildValuesVersions.get(href);
  // On first load the entry links the leaf's current file through its bare URL.
  if (loadedVersion !== undefined && loadedVersion !== version) {
    const current = await import(href);
    const rebuilt = await import(`${href}?vinext-build-values=${version}`);
    const target: Record<string, unknown> = current[BUILD_VALUES_EXPORT];
    const source: Record<string, unknown> = rebuilt[BUILD_VALUES_EXPORT];
    if (target !== source) {
      for (const key of Object.keys(target)) delete target[key];
      Object.assign(target, source);
    }
  }
  // Published only once the values are in place, so a failed refresh retries.
  loadedBuildValuesVersions.set(href, version);
  return version;
}

export async function importServerEntryModule(
  entryPath: string,
  /** The server output root the entry was built into. */
  outputRoot: string = path.dirname(entryPath),
  // oxlint-disable-next-line typescript/no-explicit-any -- built entry modules are untyped, matching the previous inline `await import(...)`
): Promise<any> {
  const entryRequire = createServerEntryRequire(entryPath);
  const buildValuesVersion = await refreshBuildValuesModule(outputRoot);
  const entryUrl = resolveServerEntryImportUrl(entryPath, buildValuesVersion);
  const load = () => runWithServerEntryRequire(entryRequire, () => import(entryUrl));
  if (!entryUrl.includes(`?${REBUILD_IMPORT_PARAM}=`)) return load();
  // The entry is imported under its real path, whose directory a symlinked
  // entry file does not share.
  const outputRoots = [outputRoot, path.dirname(entryPath), fileURLToPath(new URL(".", entryUrl))];
  // Loaded only for a same-path rebuild, so a server that imports each entry
  // once never loads the hook or `node:worker_threads`.
  const { importRebuiltServerEntry } = await import("./rebuild-import-scope.js");
  return importRebuiltServerEntry(entryUrl, outputRoots, entryRequire.cache, load);
}

// After the response finishes, at most this much of a request body waits
// unread before it is discarded. Next.js holds as much for its middleware copy
// (`body-streams.ts` `DEFAULT_BODY_CLONE_SIZE_LIMIT`).
const MAX_UNREAD_REQUEST_BODY_AFTER_RESPONSE = 10 * 1024 * 1024;

/** Convert a Node.js IncomingMessage into a ReadableStream for Web Request body. */
export function readNodeStream(
  req: IncomingMessage,
  res?: ServerResponse,
): ReadableStream<Uint8Array> {
  let cancelled = false;
  let responseFinished = false;
  // Bytes enqueued since the queue was last empty (pull runs when it empties).
  let unreadBytes = 0;
  let cleanup = () => {};

  const stream: ReadableStream<Uint8Array> = new ReadableStream<Uint8Array>({
    start(controller) {
      cleanup = () => {
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("error", onError);
        res?.off("finish", onResponseFinish);
      };
      // Drop the rest of the body the way Node does for one nothing consumes:
      // the request keeps flowing with no listener left to keep its data.
      const discard = () => {
        cancelled = true;
        cleanup();
        controller.error(new Error("The request body was discarded after the response finished"));
        req.resume();
      };
      const onData = (chunk: Buffer) => {
        if (cancelled) return;
        unreadBytes += chunk.byteLength;
        if (responseFinished && unreadBytes > MAX_UNREAD_REQUEST_BODY_AFTER_RESPONSE) {
          discard();
          return;
        }
        controller.enqueue(new Uint8Array(chunk));
        if (!responseFinished && (controller.desiredSize ?? 0) <= 0) req.pause();
      };
      const onEnd = () => {
        cleanup();
        if (!cancelled) controller.close();
      };
      const onError = (error: Error) => {
        cleanup();
        if (!cancelled) controller.error(error);
      };
      // Node discards a body nothing consumes once the response finishes
      // (`req._dump()`), but these listeners count as a consumer, so a body
      // still paused for backpressure would hold back the next request on a
      // keep-alive connection. Discard it when no one holds the stream, as
      // Node does. Otherwise read the rest in flowing mode, as Next.js feeds
      // its middleware copy: a reader that keeps up (an early-responding API
      // route, middleware `waitUntil()` work) still gets all of it, and a
      // branch no one pulls is discarded once its unread bytes pass the limit.
      const onResponseFinish = () => {
        if (cancelled || req.readableEnded) return;
        if (!stream.locked) {
          discard();
          return;
        }
        responseFinished = true;
        req.resume();
      };

      req.on("data", onData);
      req.on("end", onEnd);
      req.on("error", onError);
      res?.once("finish", onResponseFinish);
      req.pause();
    },
    pull() {
      unreadBytes = 0;
      if (!cancelled) req.resume();
    },
    cancel() {
      cancelled = true;
      cleanup();
      req.resume();
    },
  });
  return stream;
}

export type ProdServerOptions = {
  /** Port to listen on */
  port?: number;
  /** Host to bind to */
  host?: string;
  /** Path to the build output directory */
  outDir?: string;
  /** Explicit App Router RSC entry path. Defaults to `<outDir>/server/index.js`. */
  rscEntryPath?: string;
  /** Directory containing server manifests, sidecars, and prerender artifacts. */
  serverDir?: string;
  /** Explicit Pages Router server entry path. Defaults to `<outDir>/server/entry.js`. */
  serverEntryPath?: string;
  /** Disable compression (default: false) */
  noCompression?: boolean;
  /**
   * Narrow startup context for callers that need a more precise log line.
   * Omitted for normal `vinext start` so the existing production-server output
   * remains stable.
   */
  purpose?: "prerender";
  /** Suppress the startup log for internal child-process servers. */
  silent?: boolean;
};

/**
 * Create a compression stream for the given encoding.
 */
function createCompressor(
  encoding: "zstd" | "br" | "gzip" | "deflate",
  mode: "default" | "streaming" = "default",
): zlib.ZstdCompress | zlib.BrotliCompress | zlib.Gzip | zlib.Deflate {
  switch (encoding) {
    case "zstd":
      return zlib.createZstdCompress({
        ...(mode === "streaming" ? { flush: zlib.constants.ZSTD_e_flush } : {}),
        params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 }, // Fast for on-the-fly
      });
    case "br":
      return zlib.createBrotliCompress({
        ...(mode === "streaming" ? { flush: zlib.constants.BROTLI_OPERATION_FLUSH } : {}),
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 4, // Fast compression (1-11, 4 is a good balance)
        },
      });
    case "gzip":
      return zlib.createGzip({
        level: 6,
        ...(mode === "streaming" ? { flush: zlib.constants.Z_SYNC_FLUSH } : {}),
      }); // Default level, good balance
    case "deflate":
      return zlib.createDeflate({
        level: 6,
        ...(mode === "streaming" ? { flush: zlib.constants.Z_SYNC_FLUSH } : {}),
      });
  }
}

/**
 * Merge middleware headers and a Web Response's headers into a single
 * record suitable for Node.js `res.writeHead()`. Uses `getSetCookie()`
 * to preserve multiple Set-Cookie values instead of flattening them.
 */
function mergeResponseHeaders(
  middlewareHeaders: Record<string, string | string[]>,
  response: Response,
): Record<string, string | string[]> {
  const merged: Record<string, string | string[]> = { ...middlewareHeaders };

  // Copy all non-Set-Cookie headers from the response (response wins on conflict)
  // Headers.forEach() always yields lowercase keys
  response.headers.forEach((v, k) => {
    if (k === "set-cookie") return;
    merged[k] = v;
  });

  // Preserve multiple Set-Cookie headers using getSetCookie()
  const responseCookies = response.headers.getSetCookie?.() ?? [];
  if (responseCookies.length > 0) {
    const existing = merged["set-cookie"];
    const mwCookies = existing ? (Array.isArray(existing) ? existing : [existing]) : [];
    merged["set-cookie"] = [...mwCookies, ...responseCookies];
  }

  return merged;
}

function toWebHeaders(headersRecord: Record<string, string | string[]>): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(headersRecord)) {
    appendWebHeader(headers, key, value);
  }
  return headers;
}

function appendWebHeader(
  headers: Headers,
  key: string,
  value: string | string[] | undefined,
): void {
  if (value === undefined) return;
  // HTTP/2 requests expose RFC 7540 §8.1.2.1 pseudo-headers (`:method`,
  // `:authority`, `:path`, `:scheme`) on `req.headers`. WHATWG `Headers`
  // rejects any name containing `:`, so they must be dropped before building
  // a `Headers` object. See: https://github.com/cloudflare/vinext/issues/2013
  if (key.startsWith(":")) return;
  if (Array.isArray(value)) {
    for (const item of value) headers.append(key, item);
    return;
  }
  headers.set(key, value);
}

function nodeHeadersToWebHeaders(headersRecord: IncomingMessage["headers"]): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(headersRecord)) {
    appendWebHeader(headers, key, value);
  }
  return headers;
}

// `resolveRequestProtocol` is now imported from `./proxy-trust.js` so the
// same trust policy applies in api-handler.ts (dev edge API bridge).

const NO_BODY_RESPONSE_STATUSES = new Set([204, 205, 304]);

// The Node server passes `/_next/image` sources through unoptimized and keeps
// no image cache, so every image it sends is a fresh response. Sent only with
// the image bytes: a 304 carries no `x-nextjs-cache` (as in Next.js) or `x-vinext-cache`.
const IMAGE_REPRESENTATION_HEADERS = buildCacheStateHeaders(IMAGE_RESPONSE_CACHE_STATE);

// Constant header-name sets for `omitHeadersCaseInsensitive`. Hoisted to module
// scope so the Set allocation happens once at module load instead of per response.
// All entries must be lowercase.
const OMIT_BODY_HEADERS: ReadonlySet<string> = new Set(["content-length", "content-type"]);
// A configured Content-Range is kept: Next.js copies routing headers onto the
// response, and its `send` only replaces or removes Content-Range for 206, 416
// and 304 responses (see `omitContentRange`).
const OMIT_STATIC_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "content-encoding",
  "content-length",
  "content-type",
  // Only a page's recorded special error carries it; see markPrerenderSpecialError.
  VINEXT_PRERENDER_SPECIAL_ERROR_HEADER,
]);

// Signal headers an App Router image endpoint 400 keeps but its image replaces.
const IMAGE_ERROR_SIGNAL_HEADERS = ["content-type", "content-encoding"] as const;

function omitHeadersCaseInsensitive(
  headersRecord: Record<string, string | string[]>,
  targets: ReadonlySet<string>,
): Record<string, string | string[]> {
  const filtered: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headersRecord)) {
    if (targets.has(key.toLowerCase())) continue;
    filtered[key] = value;
  }
  return filtered;
}

const OMIT_CONTENT_RANGE_HEADERS: ReadonlySet<string> = new Set(["content-range"]);

/**
 * Drop an application Content-Range from a static file's 206, 416 or 304
 * response, which Next.js's `send` replaces with the file's own range (206,
 * 416) or removes (304).
 */
function omitContentRange(
  headersRecord: Record<string, string | string[]> | undefined,
): Record<string, string | string[]> | undefined {
  return headersRecord && omitHeadersCaseInsensitive(headersRecord, OMIT_CONTENT_RANGE_HEADERS);
}

function readHeaderCaseInsensitive(
  headersRecord: Record<string, string | string[]>,
  name: string,
): string | undefined {
  const key = Object.keys(headersRecord).find((entry) => entry.toLowerCase() === name);
  if (key === undefined) return undefined;
  const value = headersRecord[key];
  return Array.isArray(value) ? value.join(", ") : value;
}

/** Spell a header's name as `name`, so spreading the record replaces that key. */
function withHeaderName(
  headersRecord: Record<string, string | string[]>,
  name: string,
): Record<string, string | string[]> {
  const lowerName = name.toLowerCase();
  const key = Object.keys(headersRecord).find(
    (entry) => entry !== name && entry.toLowerCase() === lowerName,
  );
  if (key === undefined) return headersRecord;
  const { [key]: value, ...rest } = headersRecord;
  const existing = rest[name];
  rest[name] = existing === undefined ? value : [existing, value].flat();
  return rest;
}

/** Remove one field name from a Vary header, dropping the header if it empties. */
function omitVaryToken(
  headers: Record<string, string | string[]>,
  token: string,
): Record<string, string | string[]> {
  const varyKey = Object.keys(headers).find((key) => key.toLowerCase() === "vary");
  if (varyKey === undefined) return headers;
  const rawVary = headers[varyKey];
  const remaining = (Array.isArray(rawVary) ? rawVary.join(",") : rawVary)
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && entry.toLowerCase() !== token.toLowerCase());
  const result = { ...headers };
  delete result[varyKey];
  if (remaining.length > 0) result[varyKey] = remaining.join(", ");
  return result;
}

function mergeVaryHeader(
  headers: Record<string, string | string[]>,
  value: string,
): Record<string, string | string[]> {
  const merged = { ...headers };
  const existingKey = Object.keys(merged).find((key) => key.toLowerCase() === "vary");
  if (!existingKey) {
    merged.Vary = value;
    return merged;
  }

  const rawVary = merged[existingKey];
  const existingVary = Array.isArray(rawVary) ? rawVary.join(", ") : rawVary;
  if (existingVary.trim().length === 0) {
    merged[existingKey] = value;
    return merged;
  }
  const values = existingVary.split(",").map((entry) => entry.trim().toLowerCase());
  if (!values.includes("*") && !values.includes(value.toLowerCase())) {
    merged[existingKey] = `${existingVary}, ${value}`;
  }
  return merged;
}

const OMIT_METHOD_NOT_ALLOWED_HEADERS: ReadonlySet<string> = new Set([
  "allow",
  "content-encoding",
  "content-length",
  "content-range",
  "content-type",
  "transfer-encoding",
]);

function installClientBuildManifestGlobals(
  clientDir: string,
  assetBase: string,
  assetPrefix: string,
  crossOrigin: AssetCrossOrigin,
): void {
  const metadata = computeClientRuntimeMetadata({ clientDir, assetBase, assetPrefix });
  setPagesClientAssets({
    appBootstrapPreinitModules: metadata.appBootstrapPreinitModules,
    appBootstrapPreloadModules: metadata.appBootstrapPreloadModules,
    appRouteManifestModule: metadata.appRouteManifestModule,
    lazyChunks: metadata.lazyChunks,
    dynamicPreloads: metadata.dynamicPreloads,
    crossOrigin,
  });
}
function isNoBodyResponseStatus(status: number): boolean {
  return NO_BODY_RESPONSE_STATUSES.has(status);
}

/**
 * Discard a response body nobody will read. When the client is gone, pass the
 * request signal's reason: React reports a reasonless cancel of a pending
 * render as a server error, but recognizes `ResponseAborted` as a disconnect.
 */
function cancelResponseBody(response: Response, reason?: unknown): void {
  const body = response.body;
  if (!body || body.locked) return;
  void body.cancel(reason).catch(() => {
    /* ignore cancellation failures on discarded bodies */
  });
}

/**
 * Buffer a response body, cancelling it if the client disconnects first so a
 * stalled stream does not outlive the connection. Resolves null when aborted.
 */
async function bufferResponseBodyUntilAborted(
  response: Response,
  signal: AbortSignal,
): Promise<Buffer | null> {
  const body = response.body;
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const cancel = () => {
    reader.cancel(signal.reason).catch(() => {
      /* ignore cancellation failures on discarded bodies */
    });
  };
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      chunks.push(result.value);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  return signal.aborted ? null : Buffer.concat(chunks);
}

type ResponseWithVinextStreamingMetadata = Response & {
  __vinextStreamedHtmlResponse?: boolean;
  __vinextStreamedApiResponse?: boolean;
};

function isVinextStreamedHtmlResponse(response: Response): boolean {
  return (response as ResponseWithVinextStreamingMetadata).__vinextStreamedHtmlResponse === true;
}

// Set by the Pages API bridge (pages-node-compat.ts) when the Response was
// resolved while the handler was still writing (streaming/piping). Buffering
// such a body would defer delivery until the source closes and hold the whole
// stream in memory.
function isVinextStreamedApiResponse(response: Response): boolean {
  return (response as ResponseWithVinextStreamingMetadata).__vinextStreamedApiResponse === true;
}

// The build fetches pages from the prerender server over pooled keep-alive
// sockets. If a render blocks the event loop past keepAliveTimeout, the server
// can close an idle socket just as the client reuses it, and the request fails
// with ECONNRESET. Only the client expires idle sockets on this server. #4118
function disablePrerenderKeepAliveTimeout(server: Server, purpose: ProdServerOptions["purpose"]) {
  if (purpose === "prerender") server.keepAliveTimeout = 0;
}

// Resolves with the bound port, or rejects with the listen error (e.g.
// EADDRINUSE). Without an "error" listener the failure escapes to the
// socket-error backstop, which logs and absorbs it on a running server, so
// startup never settles and `vinext start` exits 0 instead of failing.
function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : port);
    });
  });
}

function logProdServerStarted(host: string, port: number, purpose: ProdServerOptions["purpose"]) {
  const url = `http://${host}:${port}`;
  if (purpose === "prerender") {
    console.log(`[vinext] Production server for prerendering running at ${url}`);
    return;
  }

  console.log(`[vinext] Production server running at ${url}`);
}

/**
 * Merge middleware/config headers and an optional status override into a new
 * Web Response while preserving the original body stream when allowed.
 *
 * This is the canonical {@link mergeHeaders} (server/worker-utils.ts) with the
 * arguments in (headers, response) order. The request path now calls
 * `runPagesRequest`, which uses `mergeHeaders` directly; this wrapper is retained
 * only for its existing tests and any external callers, so there is a single
 * implementation to keep in sync. The init-owned Cloudflare Worker template delegates here.
 */
function mergeWebResponse(
  middlewareHeaders: Record<string, string | string[]>,
  response: Response,
  statusOverride?: number,
): Response {
  return mergeHeaders(response, middlewareHeaders, statusOverride);
}

/**
 * Send a compressed response if the content type is compressible and the
 * client supports compression. Otherwise send uncompressed.
 */
function sendCompressed(
  req: IncomingMessage,
  res: ServerResponse,
  body: string | Buffer,
  contentType: string | undefined,
  statusCode: number,
  extraHeaders: Record<string, string | string[]> = {},
  compress: boolean = true,
  statusText?: string,
): void {
  const buf = typeof body === "string" ? Buffer.from(body) : body;
  const headersWithoutBodyHeaders = omitHeadersCaseInsensitive(extraHeaders, OMIT_BODY_HEADERS);
  const { varyAcceptEncoding: varyByEncoding, encoding } = resolveResponseCompression(
    req,
    compress,
    {
      contentType,
      cacheControl: readHeaderCaseInsensitive(extraHeaders, "cache-control"),
      contentEncoding: readHeaderCaseInsensitive(extraHeaders, "content-encoding"),
      contentLength: buf.length,
    },
  );

  const writeHead = (
    headers: Record<string, string | string[]>,
    responseStatus = statusCode,
    responseStatusText = statusText,
  ) => {
    if (responseStatusText) {
      res.writeHead(responseStatus, responseStatusText, headers);
    } else {
      res.writeHead(responseStatus, headers);
    }
  };

  if (encoding !== "identity") {
    // HEAD responses are never compressed (see resolveResponseCompression).
    writeHead(
      mergeVaryHeader(
        {
          ...headersWithoutBodyHeaders,
          ...(contentType !== undefined && { "Content-Type": contentType }),
          "Content-Encoding": encoding,
        },
        "Accept-Encoding",
      ),
    );
    const compressor = createCompressor(encoding);
    compressor.end(buf);
    pipeline(compressor, res, () => {
      /* ignore pipeline errors on closed connections */
    });
  } else {
    const identityHeaders = {
      ...headersWithoutBodyHeaders,
      ...(contentType !== undefined && { "Content-Type": contentType }),
      "Content-Length": String(buf.length),
    };
    writeHead(
      varyByEncoding ? mergeVaryHeader(identityHeaders, "Accept-Encoding") : identityHeaders,
    );
    // HEAD (RFC 9110): emit headers only, no body. Mirrors sendWebResponse.
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(buf);
  }
}

/** The StaticFileCache key for a request pathname, or null when it is never served. */
function staticCacheLookupPath(pathname: string): string | null {
  // Decode only when needed (hashed /assets/ URLs never have %)
  let lookupPath = pathname;
  if (pathname.includes("%")) {
    try {
      lookupPath = decodeURIComponent(pathname);
    } catch {
      return null;
    }
  }
  // Block .vite/ access, also encoded (e.g. /%2Evite/manifest.json)
  if (lookupPath.startsWith("/.vite/") || lookupPath === "/.vite") return null;
  return lookupPath;
}

/** Whether tryServeStatic, given this cache, finds a file for the pathname. */
function hasStaticFile(cache: StaticFileCache, pathname: string): boolean {
  if (pathname === "/") return false;
  const lookupPath = staticCacheLookupPath(pathname);
  return lookupPath !== null && cache.lookup(lookupPath) !== undefined;
}

/**
 * The 400 body `/_next/image` sends for a file it refuses by its extension.
 * Next.js types a source by its bytes, so a file the cache holds is typed by
 * its first bytes, which only this error path reads: an SVG named `.txt` is a
 * type not allowed, and a text file named `.svg` is not a valid image. A file
 * the cache doesn't hold, or can't be read, is typed by its extension.
 */
async function refusedStaticImageSourceMessage(
  cache: StaticFileCache,
  pathname: string | null,
  extensionContentType: string,
): Promise<string> {
  const lookupPath = pathname === null ? null : staticCacheLookupPath(pathname);
  const file = lookupPath === null ? undefined : cache.lookup(lookupPath)?.original;
  if (!file) return refusedImageSourceMessage(extensionContentType);
  const length = Math.min(file.size, REFUSED_IMAGE_SOURCE_PROBE_LENGTH);
  let head: Uint8Array;
  if (file.buffer) {
    head = file.buffer.subarray(0, length);
  } else {
    try {
      const handle = await fsp.open(file.path, "r");
      try {
        const buffer = Buffer.alloc(length);
        // A read may return fewer bytes than asked before EOF, so read on
        // until the probe is full or the file ends.
        let filled = 0;
        while (filled < length) {
          const { bytesRead } = await handle.read(buffer, filled, length - filled, filled);
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        head = buffer.subarray(0, filled);
      } finally {
        await handle.close().catch(() => {});
      }
    } catch {
      return refusedImageSourceMessage(extensionContentType);
    }
  }
  return refusedImageSourceMessageForBytes(head, file.size);
}

/**
 * A file `/_next/image` serves as-is. `etag` is the ETag the source's pipeline
 * staged (middleware or `headers()`), which replaces the file's own as `send`
 * keeps a preset ETag; `requestHeaders` are the image request's headers after
 * middleware's overrides.
 */
type ImageSourceFile = { etag: string | null; requestHeaders: Headers };

const OMIT_LAST_MODIFIED_HEADERS: ReadonlySet<string> = new Set(["last-modified"]);

/** A file's headers without Last-Modified when `/_next/image` serves it, as Next.js sends none. */
function withoutImageLastModified(
  headersRecord: Record<string, string | string[]>,
  imageSource: ImageSourceFile | undefined,
): Record<string, string | string[]> {
  return imageSource
    ? omitHeadersCaseInsensitive(headersRecord, OMIT_LAST_MODIFIED_HEADERS)
    : headersRecord;
}

/**
 * Give a Node image passthrough Next.js's image Cache-Control instead of the
 * file's default. A source whose requested href Next.js classifies as static
 * (`isStatic`, read before any rewrite or redirect) is immutable for ten
 * years, whatever file is served for it. Any other source is revalidated after
 * `images.minimumCacheTTL`, or after the max-age a direct request for it gets
 * when that is longer: for build output (`publicFileCacheControl` undefined),
 * the file's default, also when a redirect reached it; for a public file,
 * whatever its path, the Cache-Control from middleware or `headers()`, else
 * the public-file default.
 */
function withImageSourceCacheControl(
  headers: Record<string, string>,
  sourcePath: string,
  publicFileCacheControl: string | null | undefined,
  isStaticHref: boolean,
  config: ImageConfig | undefined,
): Record<string, string> {
  const isBuildAsset = publicFileCacheControl === undefined;
  return {
    ...headers,
    "Cache-Control": sourceImageCacheControl(
      isStaticHref,
      isBuildAsset
        ? staticFileCacheControl(sourcePath.includes(`/${ASSET_PREFIX_URL_DIR}/`))
        : (publicFileCacheControl ?? staticFileCacheControl(false)),
      config,
    ),
  };
}

/**
 * Serve the 2xx response a Route Handler, API route or page sent for a local
 * image source, as Next.js' optimizer serves the body its internal request
 * receives. The Node server has no optimizer, so handleImageOptimization
 * reads the body once, within `images.maximumResponseBody`, and passes it
 * through, typed by its bytes, with the checks and headers a Worker without an
 * optimizer applies. Like Next.js' sendEtagResponse, a request whose
 * If-None-Match holds the image's ETag gets a 304. `requestHeaders` are the
 * image request's headers after middleware's overrides, which Next.js' image
 * handler reads. Anything else it answers goes to `sendError`.
 */
async function serveRouteImageSource(
  req: IncomingMessage,
  res: ServerResponse,
  sourceResponse: Response,
  imageRequestUrl: URL,
  requestHeaders: Headers,
  allowedWidths: number[],
  imageConfig: ImageConfig | undefined,
  signal: AbortSignal,
  sendError: (status: number, body: string) => void,
  isStatic = false,
): Promise<void> {
  const source = routeResponseImageSource(sourceResponse);
  // A route a static media URL reaches is served immutably, as Next.js reads
  // `isStatic` from the requested URL.
  if (isStatic) markImageStaticSource(source);
  // Only the headers Next.js' ETag check reads, so the response is the one a
  // Worker without an optimizer sends.
  const conditionalHeaders = new Headers();
  for (const name of ["cache-control", "if-modified-since", "if-none-match"]) {
    const value = requestHeaders.get(name);
    if (value !== null) conditionalHeaders.set(name, value);
  }
  // The client's disconnect cancels the source while it is read.
  const response = await handleImageOptimization(
    new Request(imageRequestUrl, { headers: conditionalHeaders, signal }),
    { fetchAsset: async () => source },
    allowedWidths,
    imageConfig,
  );
  // handleImageOptimization reads the source unless it rejects the query.
  cancelResponseBody(source, signal.reason);
  if (signal.aborted) {
    cancelResponseBody(response);
    return;
  }
  if (response.status === 304) {
    res.writeHead(304, Object.fromEntries(response.headers));
    res.end();
    return;
  }
  if (response.status !== 200) {
    sendError(response.status, await response.text());
    return;
  }
  await sendWebResponse(response, req, res, false);
}

/**
 * Node frames a 204 or 205 with whatever Content-Length it is given, but the
 * file's length doesn't apply to them: a 204 carries none and a 205 an empty
 * body (RFC 9110, sections 15.3.5 and 15.3.6). Other statuses are unchanged.
 */
function withNoBodyStatusFraming(
  status: number,
  headers: Record<string, string | string[]>,
): Record<string, string | string[]> {
  if (status !== 204 && status !== 205) return headers;
  const framed: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== "content-length") framed[name] = value;
  }
  if (status === 205) framed["Content-Length"] = "0";
  return framed;
}

/**
 * Try to serve a static file from the client build directory.
 *
 * When a `StaticFileCache` is provided, lookups are pure in-memory Map.get()
 * with zero filesystem calls. Precompressed .br/.gz/.zst variants (generated at
 * build time) are served directly — no per-request compression needed for
 * hashed assets.
 *
 * Without a cache, falls back to async filesystem probing (still non-blocking,
 * unlike the old sync existsSync/statSync approach).
 *
 * `stagedHeaders` go on every response for the file. `representationHeaders` go
 * only on responses that carry the file's bytes (200 and 206), never on a 304,
 * 412, 416 or 405.
 *
 * `imageSource` serves the file as Next.js's image optimizer serves a source
 * as-is: with the source's ETag base64url-encoded (`extractEtag`), no
 * Last-Modified, and a 304 decided as `sendEtagResponse` decides it (see
 * `imageSourcePrecondition`).
 */
async function tryServeStatic(
  req: IncomingMessage,
  res: ServerResponse,
  clientDir: string,
  pathname: string,
  compress: boolean,
  cache?: StaticFileCache,
  stagedHeaders?: Record<string, string | string[]>,
  statusCode?: number,
  representationHeaders?: Record<string, string>,
  imageSource?: ImageSourceFile,
): Promise<boolean> {
  if (pathname === "/") return false;
  // A Cache-Control from middleware or config headers replaces the file's
  // default, as Next.js's `send` only sets one when none is present. Staged
  // names arrive lowercased, so match the default's casing for the spreads.
  let extraHeaders = stagedHeaders && withHeaderName(stagedHeaders, "Cache-Control");
  const responseStatus = statusCode ?? 200;
  const omitBody = isNoBodyResponseStatus(responseStatus);
  // Match Next.js's `send` behavior: HEAD evaluates Range like GET, then omits
  // the selected representation body.
  const requestRange =
    req.method === "GET" || req.method === "HEAD" ? req.headers.range : undefined;
  const rawIfRange = req.headers["if-range"];
  const ifRange = typeof rawIfRange === "string" ? rawIfRange : undefined;

  // ── Fast path: pre-computed headers, minimal per-request work ──
  // When a cache is provided, all path validation happened at startup.
  // The only per-request work: Map.get(), string compare, pipe.
  if (cache) {
    const lookupPath = staticCacheLookupPath(pathname);
    if (lookupPath === null) return false;
    const entry = cache.lookup(lookupPath);
    if (!entry) return false;
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendStaticMethodNotAllowed(res, methodNotAllowedHeaders(extraHeaders, imageSource));
      return true;
    }

    // Pick the best precompressed variant: zstd → br → gzip → original.
    // Each variant has pre-computed headers — zero string building.
    // Encoding tokens are case-insensitive per RFC 9110, and we honor q=0
    // refusals via parseAcceptedEncodings (e.g. `gzip, br;q=0` won't pick br).
    // NOTE: compress=false skips precompressed variants too, not just on-the-fly
    // compression. This is correct for current callers (image optimization passes
    // compress=false, and images are never precompressed). If a future caller
    // needs precompressed variants without on-the-fly compression, split the flag.
    // NOTE: HAS_ZSTD is intentionally not checked here — we're serving a
    // pre-existing .zst file from disk, not calling zstdCompress() at runtime.
    // The HAS_ZSTD guard only matters for the slow-path's on-the-fly compression.
    // An effective `Cache-Control: no-transform` (configured headers first)
    // forbids content codings, so it disables variant selection like
    // compress=false does.
    const encodingAllowed =
      compress &&
      !hasNoTransform(
        (extraHeaders && readHeaderCaseInsensitive(extraHeaders, "cache-control")) ??
          entry.original.headers["Cache-Control"],
      );
    const rawAe = encodingAllowed ? req.headers["accept-encoding"] : undefined;
    const parsed = typeof rawAe === "string" ? parseAcceptedEncodings(rawAe) : undefined;
    const availableVariants: Array<"zstd" | "br" | "gzip"> = [
      ...(entry.zst ? (["zstd"] as const) : []),
      ...(entry.br ? (["br"] as const) : []),
      ...(entry.gz ? (["gzip"] as const) : []),
    ];
    const variesByEncoding = encodingAllowed && availableVariants.length > 0;
    const selected = parsed ? selectContentEncoding(parsed, availableVariants) : "identity";
    const variant =
      selected === "zstd"
        ? entry.zst!
        : selected === "br"
          ? entry.br!
          : selected === "gzip"
            ? entry.gz!
            : entry.original;
    // The cache adds `Vary: Accept-Encoding` to the identity and 304 headers
    // whenever a precompressed sidecar exists. With compression disabled no
    // representation varies by Accept-Encoding, so drop that token.
    const notModifiedBaseHeaders = withoutImageLastModified(
      encodingAllowed
        ? entry.notModifiedHeaders
        : omitVaryToken(entry.notModifiedHeaders, "Accept-Encoding"),
      imageSource,
    );
    const originalHeaders = withoutImageLastModified(
      encodingAllowed
        ? entry.original.headers
        : omitVaryToken(entry.original.headers, "Accept-Encoding"),
      imageSource,
    );
    const variantHeaders =
      variant === entry.original
        ? originalHeaders
        : withoutImageLastModified(variant.headers, imageSource);

    if (imageSource) {
      extraHeaders = {
        ...extraHeaders,
        ETag: encodeUpstreamEtag(imageSource.etag || entry.etag),
      };
    }
    const validators = extraHeaders
      ? resolveStaticValidators(entry.etag, entry.mtimeMs, extraHeaders)
      : undefined;
    const effectiveEtag = validators ? validators.etag : entry.etag;
    const effectiveMtimeMs = validators ? validators.mtimeMs : entry.mtimeMs;

    const preconditionResult =
      responseStatus !== 200
        ? "proceed"
        : imageSource
          ? imageSourcePrecondition(imageSource.requestHeaders, effectiveEtag)
          : evaluateRequestPreconditions(req, effectiveEtag, effectiveMtimeMs);

    if (preconditionResult === "precondition-failed") {
      res.writeHead(412, {
        ...notModifiedBaseHeaders,
        ...extraHeaders,
        "Content-Type": entry.original.headers["Content-Type"],
        "Accept-Ranges": "bytes",
      });
      res.end();
      return true;
    }

    if (preconditionResult === "not-modified" && imageSource) {
      res.writeHead(
        304,
        imageSourceNotModifiedHeaders(
          readHeaderCaseInsensitive(
            { ...notModifiedBaseHeaders, ...extraHeaders },
            "cache-control",
          ),
          effectiveEtag,
        ),
      );
      res.end();
      return true;
    }

    if (preconditionResult === "not-modified") {
      const notModifiedExtraHeaders = omitContentRange(extraHeaders);
      const notModifiedHeaders = variesByEncoding
        ? mergeVaryHeader(
            { ...notModifiedBaseHeaders, ...notModifiedExtraHeaders },
            "Accept-Encoding",
          )
        : { ...notModifiedBaseHeaders, ...notModifiedExtraHeaders };
      if (selected !== "identity") notModifiedHeaders["Content-Encoding"] = selected;
      res.writeHead(304, notModifiedHeaders);
      res.end();
      return true;
    }

    const range = resolveRequestedRange(
      requestRange,
      ifRange,
      entry.original.size,
      effectiveEtag ?? "",
      effectiveMtimeMs,
      responseStatus,
    );

    if (range.kind === "unsatisfiable") {
      res.writeHead(416, {
        ...notModifiedBaseHeaders,
        ...omitContentRange(extraHeaders),
        "Content-Type": entry.original.headers["Content-Type"],
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes */${entry.original.size}`,
      });
      res.end();
      return true;
    }

    if (range.kind === "range") {
      // Byte ranges always address the identity representation, regardless of
      // the content encoding negotiated for a full response.
      const length = range.end - range.start + 1;
      const rangeHeaders = {
        ...originalHeaders,
        ...omitContentRange(extraHeaders),
        ...representationHeaders,
        "Accept-Ranges": "bytes",
        "Content-Length": String(length),
        "Content-Range": `bytes ${range.start}-${range.end}/${entry.original.size}`,
      };
      res.writeHead(
        206,
        variesByEncoding ? mergeVaryHeader(rangeHeaders, "Accept-Encoding") : rangeHeaders,
      );
      if (req.method === "HEAD") {
        res.end();
        return true;
      }
      if (entry.original.buffer) {
        res.end(entry.original.buffer.subarray(range.start, range.end + 1));
      } else {
        pipeStaticFileRange(entry.original.path, range, res);
      }
      return true;
    }

    const responseHeaders = {
      ...variantHeaders,
      ...extraHeaders,
      ...representationHeaders,
      "Accept-Ranges": "bytes",
    };
    res.writeHead(
      responseStatus,
      withNoBodyStatusFraming(
        responseStatus,
        variesByEncoding ? mergeVaryHeader(responseHeaders, "Accept-Encoding") : responseHeaders,
      ),
    );

    if (omitBody || req.method === "HEAD") {
      res.end();
      return true;
    }

    // Small files: serve from in-memory buffer (no fd open/close overhead).
    // Large files: stream from disk to avoid holding them in the heap.
    if (variant.buffer) {
      res.end(variant.buffer);
    } else {
      pipeline(fs.createReadStream(variant.path), res, (err) => {
        if (err) {
          // Headers already sent — can't write a 500. Destroy the connection
          // so the client sees a reset instead of a truncated response.
          console.warn(`[vinext] Static file stream error for ${variant.path}:`, err.message);
          res.destroy(err);
        }
      });
    }
    return true;
  }

  // ── Slow path: async filesystem probe (no cache) ───────────────
  const resolvedClient = path.resolve(clientDir);
  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (decodedPathname.startsWith("/.vite/") || decodedPathname === "/.vite") return false;
  const staticFile = path.resolve(clientDir, "." + decodedPathname);
  if (!staticFile.startsWith(resolvedClient + path.sep) && staticFile !== resolvedClient) {
    return false;
  }

  const resolved = await resolveStaticFile(staticFile);
  if (!resolved) return false;
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendStaticMethodNotAllowed(res, methodNotAllowedHeaders(extraHeaders, imageSource));
    return true;
  }

  const ext = path.extname(resolved.path);
  const ct = contentTypeForPath(resolved.path);
  // Mirror the StaticFileCache's `isHashed` rule: assets under Vite's
  // `assetsDir` carry a content hash. `pathname` always has a leading `/`,
  // so a single `includes` covers both the root-level `/<ASSET_PREFIX_URL_DIR>/...`
  // case and any `/<prefix>/<ASSET_PREFIX_URL_DIR>/...` assetPrefix layout.
  const isHashed = pathname.includes(`/${ASSET_PREFIX_URL_DIR}/`);
  const cacheControl = staticFileCacheControl(isHashed);
  // Use a filename-hash ETag for hashed assets (matches the fast-path cache
  // behaviour and survives deploys). Use resolved.path (not the encoded
  // pathname) so that ext and the hash extraction both come from the file.
  // Fall back to mtime for non-hashed files.
  const etag =
    (isHashed && etagFromFilenameHash(resolved.path, ext)) ||
    `W/"${resolved.size}-${Math.floor(resolved.mtimeMs / 1000)}"`;
  if (imageSource) {
    extraHeaders = { ...extraHeaders, ETag: encodeUpstreamEtag(imageSource.etag || etag) };
  }
  // Next.js's image response carries no Last-Modified.
  const lastModifiedHeader: Record<string, string> = imageSource
    ? {}
    : { "Last-Modified": new Date(resolved.mtimeMs).toUTCString() };
  const baseHeaders: Record<string, string | string[]> = {
    "Content-Type": ct,
    "Cache-Control": cacheControl,
    ETag: etag,
    ...lastModifiedHeader,
    "Accept-Ranges": "bytes",
    ...extraHeaders,
  };

  const { varyAcceptEncoding: isCompressible, encoding } = resolveResponseCompression(
    req,
    compress,
    {
      contentType: ct,
      cacheControl:
        (extraHeaders && readHeaderCaseInsensitive(extraHeaders, "cache-control")) ?? cacheControl,
      contentEncoding: extraHeaders && readHeaderCaseInsensitive(extraHeaders, "content-encoding"),
      contentLength: resolved.size,
    },
  );
  const validators = extraHeaders
    ? resolveStaticValidators(etag, resolved.mtimeMs, extraHeaders)
    : undefined;
  const effectiveEtag = validators ? validators.etag : etag;
  const effectiveMtimeMs = validators ? validators.mtimeMs : resolved.mtimeMs;
  const preconditionResult =
    responseStatus !== 200
      ? "proceed"
      : imageSource
        ? imageSourcePrecondition(imageSource.requestHeaders, effectiveEtag)
        : evaluateRequestPreconditions(req, effectiveEtag, effectiveMtimeMs);

  if (preconditionResult === "precondition-failed") {
    res.writeHead(412, baseHeaders);
    res.end();
    return true;
  }

  if (preconditionResult === "not-modified" && imageSource) {
    res.writeHead(
      304,
      imageSourceNotModifiedHeaders(
        readHeaderCaseInsensitive(baseHeaders, "cache-control"),
        effectiveEtag,
      ),
    );
    res.end();
    return true;
  }

  if (preconditionResult === "not-modified") {
    const notModifiedBaseHeaders: Record<string, string | string[]> = {
      "Cache-Control": cacheControl,
      ETag: etag,
      ...lastModifiedHeader,
      ...omitContentRange(extraHeaders),
    };
    const notModifiedHeaders = isCompressible
      ? mergeVaryHeader(notModifiedBaseHeaders, "Accept-Encoding")
      : notModifiedBaseHeaders;
    if (encoding !== "identity") notModifiedHeaders["Content-Encoding"] = encoding;
    res.writeHead(304, notModifiedHeaders);
    res.end();
    return true;
  }

  const range = resolveRequestedRange(
    requestRange,
    ifRange,
    resolved.size,
    effectiveEtag ?? "",
    effectiveMtimeMs,
    responseStatus,
  );

  if (range.kind === "unsatisfiable") {
    res.writeHead(416, {
      ...omitContentRange(baseHeaders),
      "Content-Range": `bytes */${resolved.size}`,
    });
    res.end();
    return true;
  }

  if (range.kind === "range") {
    const length = range.end - range.start + 1;
    const rangeHeaders = {
      ...omitContentRange(baseHeaders),
      ...representationHeaders,
      "Content-Length": String(length),
      "Content-Range": `bytes ${range.start}-${range.end}/${resolved.size}`,
    };
    res.writeHead(
      206,
      isCompressible ? mergeVaryHeader(rangeHeaders, "Accept-Encoding") : rangeHeaders,
    );
    if (req.method === "HEAD") {
      res.end();
      return true;
    }
    pipeStaticFileRange(resolved.path, range, res);
    return true;
  }

  if (isCompressible && encoding !== "identity") {
    // Content-Length omitted intentionally: compressed size isn't known
    // ahead of time, so Node.js uses chunked transfer encoding.
    res.writeHead(
      responseStatus,
      withNoBodyStatusFraming(
        responseStatus,
        mergeVaryHeader(
          { ...baseHeaders, ...representationHeaders, "Content-Encoding": encoding },
          "Accept-Encoding",
        ),
      ),
    );
    if (omitBody || req.method === "HEAD") {
      res.end();
      return true;
    }
    const compressor = createCompressor(encoding);
    pipeline(fs.createReadStream(resolved.path), compressor, res, (err) => {
      if (err) {
        // Headers already sent — can't write a 500. Destroy the connection
        // so the client sees a reset instead of a truncated response.
        console.warn(`[vinext] Static file stream error for ${resolved.path}:`, err.message);
        res.destroy(err);
      }
    });
    return true;
  }

  const identityHeaders = {
    ...baseHeaders,
    ...representationHeaders,
    "Content-Length": String(resolved.size),
  };
  res.writeHead(
    responseStatus,
    withNoBodyStatusFraming(
      responseStatus,
      isCompressible ? mergeVaryHeader(identityHeaders, "Accept-Encoding") : identityHeaders,
    ),
  );
  if (omitBody || req.method === "HEAD") {
    res.end();
    return true;
  }
  pipeline(fs.createReadStream(resolved.path), res, (err) => {
    if (err) {
      // Headers already sent — can't write a 500. Destroy the connection
      // so the client sees a reset instead of a truncated response.
      console.warn(`[vinext] Static file stream error for ${resolved.path}:`, err.message);
      res.destroy(err);
    }
  });
  return true;
}

const OMIT_CACHE_CONTROL_HEADERS: ReadonlySet<string> = new Set(["cache-control"]);

/**
 * The staged headers of a 405 for a file. An image source's carry no image
 * Cache-Control: Next.js answers the failed source as an ImageError, before it
 * sets the image's headers.
 */
function methodNotAllowedHeaders(
  extraHeaders: Record<string, string | string[]> | undefined,
  imageSource: ImageSourceFile | undefined,
): Record<string, string | string[]> | undefined {
  return imageSource && extraHeaders
    ? omitHeadersCaseInsensitive(extraHeaders, OMIT_CACHE_CONTROL_HEADERS)
    : extraHeaders;
}

function sendStaticMethodNotAllowed(
  res: ServerResponse,
  extraHeaders?: Record<string, string | string[]>,
): void {
  const body = "Method Not Allowed";
  res.writeHead(405, {
    ...omitHeadersCaseInsensitive(extraHeaders ?? {}, OMIT_METHOD_NOT_ALLOWED_HEADERS),
    Allow: "GET, HEAD",
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body)),
  });
  res.end(body);
}

function resolveStaticValidators(
  etag: string,
  mtimeMs: number,
  extraHeaders: Record<string, string | string[]>,
): { etag: string | undefined; mtimeMs: number } {
  let effectiveEtag: string | undefined = etag;
  let effectiveMtimeMs = mtimeMs;
  for (const [name, value] of Object.entries(extraHeaders)) {
    const lowerName = name.toLowerCase();
    if (lowerName === "etag") {
      effectiveEtag = typeof value === "string" ? value : undefined;
    } else if (lowerName === "last-modified") {
      effectiveMtimeMs = typeof value === "string" ? parseHttpDate(value) : Number.NaN;
    }
  }
  return { etag: effectiveEtag, mtimeMs: effectiveMtimeMs };
}

/**
 * Next.js's `sendEtagResponse` for an image its optimizer serves:
 * `fresh(req.headers, { etag })` picks a 304 or the image, with no If-Match or
 * If-Unmodified-Since check and no Last-Modified, so If-Modified-Since never
 * matches (isFreshForEtag). `requestHeaders` are the image request's headers
 * after middleware's overrides, which Next.js's image handler reads.
 */
function imageSourcePrecondition(
  requestHeaders: Headers,
  etag: string | undefined,
): "proceed" | "not-modified" {
  return etag !== undefined &&
    isFreshForEtag(
      {
        cacheControl: requestHeaders.get("cache-control") ?? undefined,
        ifModifiedSince: requestHeaders.get("if-modified-since") ?? undefined,
        ifNoneMatch: requestHeaders.get("if-none-match") ?? undefined,
      },
      etag,
    )
    ? "not-modified"
    : "proceed";
}

/**
 * The headers of an image source's 304: only the Vary, Cache-Control and ETag
 * Next.js's image optimizer sets before sendEtagResponse ends the response.
 */
function imageSourceNotModifiedHeaders(
  cacheControl: string | undefined,
  etag: string | undefined,
): Record<string, string> {
  const headers: Record<string, string> = { Vary: "Accept" };
  if (cacheControl !== undefined) headers["Cache-Control"] = cacheControl;
  if (etag !== undefined) headers.ETag = etag;
  return headers;
}

function evaluateRequestPreconditions(
  req: IncomingMessage,
  etag: string | undefined,
  mtimeMs: number,
) {
  const headers = req.headers;
  if (
    headers["if-match"] === undefined &&
    headers["if-unmodified-since"] === undefined &&
    headers["if-none-match"] === undefined &&
    headers["if-modified-since"] === undefined
  ) {
    return "proceed";
  }

  return evaluateStaticPreconditions(
    {
      cacheControl: headers["cache-control"],
      ifMatch: headers["if-match"],
      ifUnmodifiedSince: headers["if-unmodified-since"],
      ifNoneMatch: headers["if-none-match"],
      ifModifiedSince: headers["if-modified-since"],
    },
    req.method,
    etag,
    mtimeMs,
  );
}

function resolveRequestedRange(
  rangeHeader: string | undefined,
  ifRangeHeader: string | undefined,
  size: number,
  etag: string,
  mtimeMs: number,
  responseStatus: number,
): ByteRange {
  if (responseStatus !== 200 || !ifRangeAllowsRange(ifRangeHeader, etag, mtimeMs)) {
    return { kind: "ignore" };
  }
  return parseByteRange(rangeHeader, size);
}

function pipeStaticFileRange(
  filePath: string,
  range: Extract<ByteRange, { kind: "range" }>,
  res: ServerResponse,
): void {
  pipeline(fs.createReadStream(filePath, { start: range.start, end: range.end }), res, (err) => {
    if (err) {
      console.warn(`[vinext] Static file range stream error for ${filePath}:`, err.message);
      res.destroy(err);
    }
  });
}

type ResolvedFile = {
  path: string;
  size: number;
  mtimeMs: number;
};

/** Returns the file's path + size + mtime, or null if it is not a regular file. */
async function resolveStaticFile(staticFile: string): Promise<ResolvedFile | null> {
  const stat = await statIfFile(staticFile);
  return stat ? { path: staticFile, size: stat.size, mtimeMs: stat.mtimeMs } : null;
}

async function statIfFile(filePath: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    const stat = await fsp.stat(filePath);
    return stat.isFile() ? { size: stat.size, mtimeMs: stat.mtimeMs } : null;
  } catch {
    return null;
  }
}

/**
 * Node's parser keeps a `#fragment` sent on the request line in `req.url`.
 * Next.js rebuilds request URLs from pathname + search, so neither routing,
 * middleware nor handlers observe one; drop it before anything reads the URL.
 */
function stripNodeRequestUrlFragment(req: IncomingMessage): void {
  const hashIndex = req.url?.indexOf("#") ?? -1;
  if (hashIndex !== -1) req.url = req.url?.slice(0, hashIndex);
}

// `resolveHost`, `trustedHosts`, and `trustProxy` are now imported from
// `./proxy-trust.js` so the same trust policy applies in api-handler.ts
// (the dev edge API bridge) and any future server code path that needs
// to gate `X-Forwarded-*` headers.

/**
 * Convert a Node.js IncomingMessage to a Web Request object.
 *
 * When `urlOverride` is provided, it is used as the path + query string
 * instead of `req.url`.
 */
function nodeToWebRequest(
  req: IncomingMessage,
  urlOverride?: string,
  prerenderSecret?: string,
  i18nConfig?: NextI18nConfig | null,
  authorizeOnDemandRevalidate?: (headerValue: string | null) => boolean,
  signal?: AbortSignal,
  res?: ServerResponse,
): Request {
  const proto = resolveRequestProtocol(req);
  const rawHeaders = nodeHeadersToWebHeaders(req.headers);
  const revalidationHostname = readTrustedRevalidationHostname(
    rawHeaders,
    i18nConfig,
    authorizeOnDemandRevalidate,
  );
  const host = revalidationHostname ?? resolveHost(req, "localhost");
  const origin = `${proto}://${host}`;
  const url = new URL(urlOverride ?? req.url ?? "/", origin);

  const prerenderRouteParamsPayload = prerenderSecret
    ? readTrustedPrerenderRouteParamsFromHeaders(rawHeaders, prerenderSecret)
    : null;
  const isTrustedSpeculativePrerender =
    process.env.VINEXT_PRERENDER === "1" &&
    Boolean(prerenderSecret) &&
    rawHeaders.get(VINEXT_PRERENDER_SECRET_HEADER) === prerenderSecret &&
    rawHeaders.get(VINEXT_PRERENDER_SPECULATIVE_HEADER) === "1";
  // Strip internal headers that should not be honored from external requests.
  const headers = filterInternalHeaders(rawHeaders);
  if (revalidationHostname) headers.set("host", revalidationHostname);
  const prerenderRouteParamsHeader = serializePrerenderRouteParamsHeader(
    prerenderRouteParamsPayload,
  );
  if (prerenderRouteParamsHeader !== null) {
    headers.set(VINEXT_PRERENDER_ROUTE_PARAMS_HEADER, prerenderRouteParamsHeader);
  }
  if (isTrustedSpeculativePrerender) {
    headers.set(VINEXT_PRERENDER_SPECULATIVE_HEADER, "1");
  }

  // Fetch forbids TRACE, TRACK and CONNECT; carry them under a stand-in that
  // route handler dispatch answers with 405.
  const method = toFetchRequestMethod(req.method) ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";

  const init: RequestInit & { duplex?: string } = {
    method,
    headers,
    signal,
  };

  // Match Next.js: a request that is already aborted carries no body, since
  // its stream may never settle.
  if (hasBody && !signal?.aborted) {
    init.body = readNodeStream(req, res);
    init.duplex = "half"; // Required for streaming request bodies
  }

  const request = new Request(url, init);
  return request;
}

/**
 * Stream a Web Response back to a Node.js ServerResponse.
 * Supports streaming compression for SSR responses.
 */
async function sendWebResponse(
  webResponse: Response,
  req: IncomingMessage,
  res: ServerResponse,
  compress: boolean,
): Promise<void> {
  const status = webResponse.status;
  const statusText = webResponse.statusText || undefined;
  const writeHead = (headers: Record<string, string | string[]>) => {
    if (statusText) {
      res.writeHead(status, statusText, headers);
    } else {
      res.writeHead(status, headers);
    }
  };

  // Collect headers, handling multi-value headers (e.g. Set-Cookie)
  const nodeHeaders: Record<string, string | string[]> = {};
  webResponse.headers.forEach((value, key) => {
    const existing = nodeHeaders[key];
    if (existing !== undefined) {
      nodeHeaders[key] = Array.isArray(existing) ? [...existing, value] : [existing, value];
    } else {
      nodeHeaders[key] = value;
    }
  });

  // Decide compression before writing headers. Streamed bodies of unknown
  // length are compressed regardless of size; an empty body never is.
  const { varyAcceptEncoding: varyByEncoding, encoding } = resolveResponseCompression(
    req,
    compress,
    {
      contentType: webResponse.headers.get("content-type"),
      cacheControl: webResponse.headers.get("cache-control"),
      contentEncoding: webResponse.headers.get("content-encoding"),
      contentLength: webResponse.body
        ? parseContentLengthHeader(webResponse.headers.get("content-length"))
        : 0,
    },
  );
  const shouldCompress = encoding !== "identity";

  if (shouldCompress) {
    delete nodeHeaders["content-length"];
    delete nodeHeaders["content-encoding"];
    nodeHeaders["Content-Encoding"] = encoding;
  }

  writeHead(varyByEncoding ? mergeVaryHeader(nodeHeaders, "Accept-Encoding") : nodeHeaders);

  if (!webResponse.body) {
    res.end();
    return;
  }

  // HEAD requests: send headers only, skip the body
  if (req.method === "HEAD") {
    cancelResponseBody(webResponse);
    res.end();
    return;
  }

  // Convert Web ReadableStream to Node.js Readable and pipe to response.
  // Readable.fromWeb() is available since Node.js 17.
  const nodeStream = Readable.fromWeb(webResponse.body as import("node:stream/web").ReadableStream);

  if (shouldCompress) {
    // Use streaming flush modes so progressive HTML remains decodable before the
    // full response completes.
    const compressor = createCompressor(encoding, "streaming");
    await new Promise<void>((resolve) => {
      pipeline(nodeStream, compressor, res, () => {
        // A closed connection terminates the request just as a completed body
        // does, so retain the existing best-effort error handling.
        resolve();
      });
    });
  } else {
    await new Promise<void>((resolve) => {
      pipeline(nodeStream, res, () => {
        // A closed connection terminates the request just as a completed body
        // does, so retain the existing best-effort error handling.
        resolve();
      });
    });
  }
}

function waitForNodeResponseCompletion(res: ServerResponse): Promise<void> {
  if (res.writableFinished || res.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      res.off("finish", done);
      res.off("close", done);
      res.off("error", done);
      resolve();
    };
    res.once("finish", done);
    res.once("close", done);
    res.once("error", done);
  });
}

/**
 * Start the production server.
 *
 * Automatically detects whether the build is App Router (dist/server/index.js) or
 * Pages Router (dist/server/entry.js) and configures the appropriate handler.
 */
export async function startProdServer(options: ProdServerOptions = {}) {
  // Process-level error backstop. Listener install is idempotent via the
  // Symbol.for guard inside installSocketErrorBackstop, so index.ts may
  // already have installed it. A real production server opts into
  // Next.js's log-and-keep-serving handling of uncaught errors
  // (router-server.ts). Build-time prerender servers get the prerender
  // handling, which `VINEXT_PRERENDER` selects, and must not set the
  // sticky flag when they run inside the build process.
  installSocketErrorBackstop({ runningServer: options.purpose !== "prerender" });

  // Like `vinext start` and `next start`, default to production so React and
  // the other packages the server bundles import load their production
  // builds. Custom entries, including the generated standalone server.js,
  // call this directly. Build-time servers run inside the build, which has
  // already chosen NODE_ENV.
  if (options.purpose !== "prerender" && !process.env.NODE_ENV) {
    Reflect.set(process.env, "NODE_ENV", "production");
  }

  const {
    port = process.env.PORT ? parseInt(process.env.PORT) : 3000,
    host = "0.0.0.0",
    outDir = path.resolve("dist"),
    rscEntryPath: explicitRscEntryPath,
    serverDir: explicitServerDir,
    serverEntryPath: explicitServerEntryPath,
    noCompression = false,
    purpose,
    silent = false,
  } = options;

  if (purpose === "prerender") {
    // Build-time servers (prerendering and path discovery) import the built
    // Worker graph in Node, which may reference workerd-native modules.
    registerPrerenderCloudflareLoader();
  }

  const compress = !noCompression;
  // Always resolve outDir to absolute to ensure dynamic import() works
  const resolvedOutDir = path.resolve(outDir);
  const clientDir = path.join(resolvedOutDir, "client");
  const serverDir = explicitServerDir
    ? path.resolve(explicitServerDir)
    : path.join(resolvedOutDir, "server");

  // Detect build type
  // A host-owned Worker entry (Cloudflare) is index.mjs when the project's
  // package.json isn't `"type": "module"`.
  const rscEntryPath = explicitRscEntryPath
    ? path.resolve(explicitRscEntryPath)
    : (["index.js", "index.mjs"]
        .map((name) => path.join(serverDir, name))
        .find((entryPath) => fs.existsSync(entryPath)) ?? path.join(serverDir, "index.js"));
  const serverEntryPath = explicitServerEntryPath
    ? path.resolve(explicitServerEntryPath)
    : path.join(serverDir, "entry.js");
  const isAppRouter = fs.existsSync(rscEntryPath);

  if (!isAppRouter && !fs.existsSync(serverEntryPath)) {
    console.error(`[vinext] No build output found in ${outDir}`);
    console.error("Run `vite build` first.");
    process.exit(1);
  }

  const started = isAppRouter
    ? await startAppRouterServer({
        port,
        host,
        clientDir,
        serverDir,
        rscEntryPath,
        compress,
        purpose,
      })
    : await startPagesRouterServer({
        port,
        host,
        clientDir,
        serverDir,
        serverEntryPath,
        compress,
        purpose,
      });
  // Build-time servers run inside the build process, which owns its signals.
  // Register before announcing readiness, so a supervisor that signals as
  // soon as it sees the server up still gets a graceful shutdown.
  if (purpose !== "prerender") closeServerOnTerminationSignals(started.server);
  if (!silent) logProdServerStarted(host, started.port, purpose);
  return started;
}

// ─── App Router Production Server ─────────────────────────────────────────────

type AppRouterServerOptions = {
  port: number;
  host: string;
  clientDir: string;
  serverDir: string;
  rscEntryPath: string;
  compress: boolean;
  purpose?: ProdServerOptions["purpose"];
};

type WorkerAppRouterEntry = {
  __ensureInstrumentation?(): void | Promise<void>;
  fetch(request: Request, env?: unknown, ctx?: ExecutionContextLike): Promise<Response> | Response;
};

function createNodeExecutionContext(
  trustedRevalidateOrigin?: string,
  {
    middlewareOrigin,
    requestSignal,
  }: { middlewareOrigin?: string; requestSignal?: AbortSignal } = {},
): ExecutionContextLike {
  return {
    hostRuntime: "node",
    skipsPagesApiHandlerWaitUntil: true,
    requestSignal,
    waitUntil(promise: Promise<unknown>) {
      // Node has no Workers lifecycle. The work runs on its own; tracking it
      // lets a graceful shutdown wait for it, as `next start` does.
      trackBackgroundWork(promise);
    },
    passThroughOnException() {},
    trustedRevalidateOrigin,
    middlewareOrigin,
  };
}

/**
 * Sets the prerender special-error marker only from the page's recorded
 * special error, which middleware, route handlers and external rewrites can't
 * reach, and drops one they set.
 */
function markPrerenderSpecialError(
  response: Response,
  marker: PrerenderSpecialErrorMarker | undefined,
): Response {
  const trusted = marker !== undefined && marker.status === response.status;
  if (!trusted && !response.headers.has(VINEXT_PRERENDER_SPECIAL_ERROR_HEADER)) return response;
  const headers = new Headers(response.headers);
  headers.delete(VINEXT_PRERENDER_SPECIAL_ERROR_HEADER);
  if (trusted) headers.set(VINEXT_PRERENDER_SPECIAL_ERROR_HEADER, JSON.stringify(marker.headers));
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function resolveTrustedNodeRevalidateOrigin(
  req: IncomingMessage,
  configuredHost: string,
  configuredPort: number,
): string {
  return `http://${resolveNodeServerHost(req, configuredHost, configuredPort)}`;
}

/**
 * The origin middleware runs against. The Host header is client-controlled,
 * so, like Next.js, which builds the middleware URL from its own hostname and
 * port, it never counts as the server's origin. Otherwise a client could send
 * the host of an external middleware rewrite target and turn that rewrite into
 * an internal one, skipping middleware's checks for the target path. A trusted
 * `X-Forwarded-Host` is operator-approved, so it keeps the request origin, and
 * rewrites to that host stay internal.
 */
function resolveNodeMiddlewareOrigin(
  req: IncomingMessage,
  requestUrl: string,
  configuredHost: string,
  configuredPort: number,
): string {
  const url = new URL(requestUrl);
  if (resolveTrustedForwardedHost(req) !== undefined) return url.origin;
  return `${url.protocol}//${resolveNodeServerHost(req, configuredHost, configuredPort)}`;
}

/** The `host:port` this server is reachable at locally. */
function resolveNodeServerHost(
  req: IncomingMessage,
  configuredHost: string,
  configuredPort: number,
): string {
  const port = req.socket.localPort ?? configuredPort;
  return `${normalizeInternalFetchHost(configuredHost)}:${port}`;
}

function normalizeInternalFetchHost(host: string): string {
  if (!host || host === "0.0.0.0" || host === "::") {
    return "localhost";
  }
  if (host.includes(":") && !host.startsWith("[")) {
    return `[${host}]`;
  }
  return host;
}

function resolveAppRouterHandler(
  entry: unknown,
): (request: Request, ctx: ExecutionContextLike) => Promise<Response> {
  if (typeof entry === "function") {
    const handler = entry as (
      request: Request,
      ctx?: ExecutionContextLike,
    ) => Promise<Response> | Response;
    return (request, ctx) => Promise.resolve(handler(request, ctx));
  }

  if (entry && typeof entry === "object" && "fetch" in entry) {
    const workerEntry = entry as WorkerAppRouterEntry;
    if (typeof workerEntry.fetch === "function") {
      return (request, ctx) => Promise.resolve(workerEntry.fetch(request, process.env, ctx));
    }
  }

  console.error(
    "[vinext] App Router entry must export either a default handler function or a Worker-style default export with fetch()",
  );
  process.exit(1);
}

/**
 * Serve prerendered Pages Router routes from `prerendered-routes` on a memory
 * cache miss, as `next start` reads `.next/server/pages`. Skipped for the
 * prerender's own server, which must render the pages it writes.
 */
async function installPrerenderedPagesReader(
  serverDir: string,
  purpose: ProdServerOptions["purpose"],
): Promise<void> {
  // Loaded on demand for the same reason as seed-cache below.
  const { installPrerenderedPagesReader: install } = await import("./prerendered-pages.js");
  install(purpose === "prerender" ? null : serverDir);
}

type AppRouterPrerenderSeeder = (serverDir: string) => Promise<number>;

// Loaded on demand: seed-cache imports React, which picks its development or
// production build when first loaded, so it must not load before
// startProdServer has chosen NODE_ENV.
async function seedMemoryCacheFromPrerenderFallback(serverDir: string): Promise<number> {
  const { seedMemoryCacheFromPrerender } = await import("./seed-cache.js");
  return seedMemoryCacheFromPrerender(serverDir);
}
type AppRouterPrerenderSeederExport = (serverDir: string) => unknown;

function isAppRouterPrerenderSeederExport(value: unknown): value is AppRouterPrerenderSeederExport {
  return typeof value === "function";
}

export function resolveAppRouterPrerenderSeeder(entryModule: unknown): AppRouterPrerenderSeeder {
  if (typeof entryModule !== "object" || entryModule === null) {
    return seedMemoryCacheFromPrerenderFallback;
  }

  const seedExport: unknown = Object.getOwnPropertyDescriptor(
    entryModule,
    "seedMemoryCacheFromPrerender",
  )?.value;
  if (!isAppRouterPrerenderSeederExport(seedExport)) {
    if (process.env.NEXT_PRIVATE_DEBUG_CACHE) {
      console.debug("[vinext] ISR: using fallback prerender cache seeder");
    }
    return seedMemoryCacheFromPrerenderFallback;
  }

  if (process.env.NEXT_PRIVATE_DEBUG_CACHE) {
    console.debug("[vinext] ISR: using App Router entry prerender cache seeder");
  }

  return async (serverDir) => {
    const result = await Promise.resolve(seedExport(serverDir));
    return typeof result === "number" ? result : 0;
  };
}

/**
 * Resolve a request pathname to a static-asset lookup path inside `clientDir`.
 *
 * Returns `null` when the request is not for a built asset, in which case
 * the caller should let the request fall through to the RSC handler.
 *
 * Three URL shapes are recognised:
 *
 *  - `/_next/static/...` — the default layout. Files land on disk at
 *    `dist/client/_next/static/...`, so the pathname maps 1:1. Also covers
 *    absolute-URL `assetPrefix` with no path component (same on-disk and
 *    URL shape).
 *  - `<assetPathPrefix>/_next/static/...` — when `assetPrefix` is a path
 *    prefix (e.g. `/custom-asset-prefix`). The on-disk layout is
 *    `dist/client/<prefix>/_next/static/...`, so the pathname maps 1:1.
 *  - `<absoluteURLPathname>/_next/static/...` — when `assetPrefix` is an
 *    absolute URL with a non-empty pathname (e.g. `https://cdn/sub`).
 *    Files are written to `dist/client/_next/static/...` but emitted URLs
 *    prepend the full URL. Requests do not normally arrive here — they go
 *    to the CDN — but we accept them so a same-origin reverse proxy can
 *    route through; the on-disk path is just `_next/static/...`.
 */
export function resolveAppRouterAssetPath(
  pathname: string,
  assetPathPrefix: string,
  assetPrefix: string,
): string | null {
  const nextStaticDir = `/${ASSET_PREFIX_URL_DIR}/`;

  if (assetPathPrefix) {
    // Path prefix (or absolute URL with a path component). Strip the prefix
    // and verify the rest lives under `_next/static/`.
    if (pathname === assetPathPrefix || pathname.startsWith(assetPathPrefix + "/")) {
      const rest = pathname.slice(assetPathPrefix.length) || "/";
      if (rest.startsWith(nextStaticDir)) {
        // For path-prefix assetPrefix: on-disk path mirrors the URL, so the
        // request path is already the lookup path.
        if (!isAbsoluteAssetPrefix(assetPrefix)) {
          return pathname;
        }
        // For absolute-URL assetPrefix with a path component: on-disk path
        // is just `_next/static/...` (no extra prefix dir on disk).
        return rest;
      }
    }
    return null;
  }

  // No `assetPrefix` (default layout), or absolute-URL `assetPrefix` with no
  // path component — both land files on disk at `dist/client/_next/static/...`
  // and emit URLs starting `/_next/static/...`.
  if (pathname.startsWith(nextStaticDir)) return pathname;

  return null;
}

type PagesClientEntryLookup = "any-client-entry" | "pages-client-entry";

function isSsrManifest(value: unknown): value is Record<string, string[]> {
  if (!isUnknownRecord(value)) return false;
  return Object.values(value).every(
    (files) =>
      Array.isArray(files) && files.every((file): file is string => typeof file === "string"),
  );
}

function readSsrManifest(clientDir: string): Record<string, string[]> {
  const manifestPath = path.join(clientDir, ".vite", "ssr-manifest.json");
  if (!fs.existsSync(manifestPath)) return {};

  // A malformed manifest degrades to "no SSR manifest" (modulepreload hints are
  // skipped) rather than aborting server startup — matching the previous
  // tolerant behavior. The build is the source of truth; a corrupt file here is
  // a build problem, not a reason to take the whole server down.
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  } catch (error) {
    console.warn(`[vinext] Ignoring unparseable SSR manifest at ${manifestPath}:`, error);
    return {};
  }

  if (!isSsrManifest(parsed)) {
    console.warn(`[vinext] Ignoring SSR manifest with unexpected shape at ${manifestPath}`);
    return {};
  }
  return parsed;
}

function installPagesClientAssets(options: {
  clientDir: string;
  assetPrefix: string;
  assetBase: string;
  clientEntryLookup: PagesClientEntryLookup;
  crossOrigin?: AssetCrossOrigin;
}): Record<string, string[]> {
  const ssrManifest = readSsrManifest(options.clientDir);
  const metadata = computeClientRuntimeMetadata({
    clientDir: options.clientDir,
    assetBase: options.assetBase,
    assetPrefix: options.assetPrefix,
    includeClientEntry:
      options.clientEntryLookup === "pages-client-entry" ? "pages-client-entry" : true,
  });

  setPagesClientAssets({
    clientEntry: metadata.clientEntryFile,
    appBootstrapPreinitModules: metadata.appBootstrapPreinitModules,
    appBootstrapPreloadModules: metadata.appBootstrapPreloadModules,
    appRouteManifestModule: metadata.appRouteManifestModule,
    ssrManifest: Object.keys(ssrManifest).length > 0 ? ssrManifest : undefined,
    sharedChunks: metadata.sharedChunks,
    cssGraph: metadata.cssGraph,
    lazyChunks: metadata.lazyChunks,
    dynamicPreloads: metadata.dynamicPreloads,
    crossOrigin: options.crossOrigin,
  });

  return ssrManifest;
}

/**
 * Start the App Router production server.
 *
 * The App Router entry (dist/server/index.js) can export either:
 *   - a default handler function: handler(request: Request) → Promise<Response>
 *   - a Worker-style object: { fetch(request, env, ctx) → Promise<Response> }
 *
 * This handler already does everything: route matching, RSC rendering,
 * SSR HTML generation (via import("./ssr/index.js")), route handlers,
 * server actions, ISR caching, 404s, redirects, etc.
 *
 * The production server's job is simply to:
 * 1. Serve static assets from dist/client/
 * 2. Convert Node.js IncomingMessage → Web Request
 * 3. Call the RSC handler
 * 4. Stream the Web Response back (with optional compression)
 */
async function startAppRouterServer(options: AppRouterServerOptions) {
  const {
    port,
    host,
    clientDir,
    serverDir,
    rscEntryPath,
    compress: compressOption,
    purpose,
  } = options;

  // Load prerender secret written at build time by vinext:server-manifest plugin.
  // Used to authenticate internal /__vinext/prerender/* HTTP endpoints.
  const prerenderSecret = readPrerenderSecret(serverDir);
  // next.config `compress: false` turns compression off, as in `next start`.
  const compress = compressOption && readServerCompress(serverDir);

  // Import the RSC handler. importServerEntryModule uses the bare file://
  // URL so lazy chunks that import the entry back resolve to the same module
  // instance, and only cache-busts when this function runs again after a
  // rebuild to the same path (e.g. across test describe blocks).
  const rscModule = await importServerEntryModule(rscEntryPath, serverDir);
  const rscEntryRequire = createServerEntryRequire(rscEntryPath);
  const rscHandler = resolveAppRouterHandler(rscModule.default);
  const workerEntry =
    rscModule.default && typeof rscModule.default === "object"
      ? (rscModule.default as WorkerAppRouterEntry)
      : undefined;
  const ensureInstrumentation =
    typeof workerEntry?.__ensureInstrumentation === "function"
      ? () => workerEntry.__ensureInstrumentation!()
      : typeof rscModule.__ensureInstrumentation === "function"
        ? () => rscModule.__ensureInstrumentation()
        : () => undefined;

  // `assetPrefix` is embedded as a compile-time constant in the generated
  // RSC entry (see `entries/app-rsc-entry.ts`'s `export const __assetPrefix`),
  // mirroring how `__basePath` is inlined there and how the Pages Router
  // entry exposes `vinextConfig.assetPrefix`. Default to "" so older builds
  // (and the rare case where the entry doesn't re-export this constant)
  // continue to work with the historical asset layout.
  const appRouterAssetPrefix: string =
    typeof rscModule.__assetPrefix === "string" ? rscModule.__assetPrefix : "";
  const appRouterCrossOrigin: AssetCrossOrigin =
    rscModule.__crossOrigin === "anonymous" || rscModule.__crossOrigin === "use-credentials"
      ? rscModule.__crossOrigin
      : "";
  const appRouterBasePath: string =
    typeof rscModule.__basePath === "string" ? rscModule.__basePath : "";
  const appRouterInlineCss = rscModule.__inlineCss === true;
  const appRouterHasPagesDir = rscModule.__hasPagesDir === true;
  const appRouterI18nConfig: NextI18nConfig | null = rscModule.__i18nConfig ?? null;
  const appRouterAuthorizeOnDemandRevalidate =
    typeof rscModule.authorizeOnDemandRevalidate === "function"
      ? rscModule.authorizeOnDemandRevalidate
      : undefined;
  const appImageAllowedWidths: number[] = Array.isArray(rscModule.__imageAllowedWidths)
    ? rscModule.__imageAllowedWidths
    : [...DEFAULT_DEVICE_SIZES, ...DEFAULT_IMAGE_SIZES];
  let imageConfig: ImageConfig | undefined =
    typeof rscModule.__imageConfig === "object" && rscModule.__imageConfig !== null
      ? (rscModule.__imageConfig as ImageConfig)
      : undefined;
  if (imageConfig === undefined) {
    const imageConfigPath = path.join(serverDir, "image-config.json");
    if (fs.existsSync(imageConfigPath)) {
      try {
        imageConfig = JSON.parse(fs.readFileSync(imageConfigPath, "utf-8"));
      } catch {
        /* Older or malformed build sidecar: fall back to defaults. */
      }
    }
  }
  globalThis.__VINEXT_INLINE_CSS__ = appRouterInlineCss
    ? collectInlineCssManifest(clientDir, appRouterAssetPrefix)
    : undefined;
  // Path portion of the assetPrefix to match incoming asset requests against
  // (empty when the prefix is an absolute URL with no path component, or when
  // no prefix is configured). The URL prefix the prod-server needs to strip
  // before locating files on disk includes this path plus `_next/static/`.
  const appAssetPathPrefix = assetPrefixPathname(appRouterAssetPrefix);
  const appAssetBase = appRouterBasePath ? `${appRouterBasePath}/` : "/";
  if (appRouterHasPagesDir) {
    installPagesClientAssets({
      clientDir,
      assetPrefix: appRouterAssetPrefix,
      assetBase: appAssetBase,
      clientEntryLookup: "pages-client-entry",
      crossOrigin: appRouterCrossOrigin,
    });
  } else {
    installClientBuildManifestGlobals(
      clientDir,
      appAssetBase,
      appRouterAssetPrefix,
      appRouterCrossOrigin,
    );
  }

  // Seed the memory cache with pre-rendered routes so the first request to
  // any pre-rendered page is a cache HIT instead of a full re-render.
  if (appRouterHasPagesDir) await installPrerenderedPagesReader(serverDir, purpose);
  const seedPrerenderedRoutes = resolveAppRouterPrerenderSeeder(rscModule);
  const seededRoutes = await runWithServerEntryRequire(rscEntryRequire, () =>
    seedPrerenderedRoutes(serverDir),
  );
  if (seededRoutes > 0) {
    console.log(
      `[vinext] Seeded ${seededRoutes} pre-rendered route${seededRoutes !== 1 ? "s" : ""} into memory cache`,
    );
  }

  // Build the static file metadata cache at startup. Eliminates per-request
  // stat() calls — all lookups are pure in-memory Map.get(). Precompressed
  // .br/.gz/.zst variants (generated at build time) are detected automatically.
  const staticCache = await StaticFileCache.create(clientDir);

  // Image optimization passthrough (Node.js prod server has no Images binding;
  // serves the original file with cache headers and security headers). Runs
  // only after the RSC handler admitted the endpoint through middleware and
  // rewrites. Next.js also sends config and middleware headers with the image.
  const serveImageOptimization = async (
    req: IncomingMessage,
    res: ServerResponse,
    request: Request,
    signal: ImageOptimizationSignal,
  ): Promise<void> => {
    const signalHeaders = mergeResponseHeaders(
      {},
      new Response(null, { headers: signal.middlewareHeaders }),
    );
    const stagedHeaders = omitHeadersCaseInsensitive(signalHeaders, OMIT_STATIC_RESPONSE_HEADERS);
    for (const [name, value] of Object.entries(stagedHeaders)) {
      res.setHeader(name, value);
    }
    // Next.js sets config and middleware headers before the image handler, so
    // only an image replaces their Content-Type and Content-Encoding.
    const sendImageError = (status: number, body: string) => {
      for (const name of IMAGE_ERROR_SIGNAL_HEADERS) {
        const value = signalHeaders[name];
        if (value !== undefined) res.setHeader(name, value);
      }
      res.writeHead(status);
      res.end(body);
    };
    const sendBadRequest = (body: string) => sendImageError(400, body);
    // The query middleware and rewrites selected, which the handler validated.
    const parsedUrl = new URL(`/${signal.search}`, "http://localhost");
    const params = parseImageParams(parsedUrl, appImageAllowedWidths, imageConfig?.qualities, {
      localPatterns: imageConfig?.localPatterns,
    });
    if (!params) {
      sendBadRequest("Bad Request");
      return;
    }
    // Block SVG and other unsafe content types by checking the file extension
    // of the file actually served, not the `url` text, whose query or hash
    // could carry an image extension. SVG is only allowed when
    // dangerouslyAllowSVG is enabled in next.config.js.
    // A refused file is answered as its bytes are typed: a file that is no
    // image, such as `/robots.txt`, is not a valid image. `filePath` is the
    // pathname the file is served at, or null when none is.
    const admitSourcePath = async (
      sourcePath: string,
      filePath: string | null,
    ): Promise<boolean> => {
      const contentType = contentTypeForPath(sourcePath);
      if (isSafeImageContentType(contentType, imageConfig?.dangerouslyAllowSVG)) return true;
      sendBadRequest(await refusedStaticImageSourceMessage(staticCache, filePath, contentType));
      return false;
    };
    // Serve the original image with CSP and security headers
    const imageSecurityHeaders: Record<string, string> = {
      "Content-Security-Policy":
        imageConfig?.contentSecurityPolicy ?? IMAGE_CONTENT_SECURITY_POLICY,
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition":
        imageConfig?.contentDispositionType === "attachment" ? "attachment" : "inline",
    };
    // Like Next.js' `isStatic`, read from the requested URL: a source under the
    // build's media output keeps the image immutable wherever it is rewritten
    // or redirected to.
    const requestedStatic = isStaticImageSource(params.imageUrl, appRouterBasePath);
    // A public file passes the Cache-Control and ETag its pipeline staged, or
    // null; a build asset passes undefined.
    const serveSource = (
      sourcePath: string,
      publicFileCacheControl?: string | null,
      stagedEtag: string | null = null,
    ): Promise<boolean> =>
      tryServeStatic(
        req,
        res,
        clientDir,
        sourcePath,
        false,
        staticCache,
        withImageSourceCacheControl(
          imageSecurityHeaders,
          sourcePath,
          publicFileCacheControl,
          requestedStatic,
          imageConfig,
        ),
        undefined,
        IMAGE_REPRESENTATION_HEADERS,
        // Middleware's request header overrides, as the Worker host applies them.
        { etag: stagedEtag, requestHeaders: signal.requestHeaders ?? request.headers },
      );

    // Serve the source only as an anonymous direct request would receive it.
    // Build assets bypass middleware there too. A redirect the source answers
    // with is followed, as Next.js' fetchInternalImage does.
    let sourceHref = params.imageUrl;
    let remainingRedirects = imageConfig?.maximumRedirects ?? DEFAULT_MAXIMUM_REDIRECTS;
    for (;;) {
      const sourceUrl = new URL(sourceHref, request.url);
      let sourcePathname: string | null = null;
      try {
        sourcePathname = normalizePath(normalizePathnameForRouteMatchStrict(sourceUrl.pathname));
      } catch {
        // A malformed source is never served.
      }
      if (sourcePathname === null) {
        if (await admitSourcePath(sourceHref, null)) sendBadRequest(INVALID_IMAGE_SOURCE_MESSAGE);
        return;
      }
      // Only the file served is checked for its type: a route-shaped source,
      // such as one that redirects, is routed first, as in Next.js.
      const assetLookupPath = resolveAppRouterAssetPath(
        sourcePathname,
        appAssetPathPrefix,
        appRouterAssetPrefix,
      );
      // A missing build asset goes through the pipeline, which answers its
      // 404 before any type check, as in Next.js.
      if (assetLookupPath !== null && hasStaticFile(staticCache, assetLookupPath)) {
        // Next.js serves a static file to GET and HEAD only (router-server.ts
        // answers any other method with 405), and fetchInternalImage keeps
        // that status.
        if (imageSourceMethod(request) !== "GET") {
          sendImageError(405, INTERNAL_RESPONSE_INVALID_MESSAGE);
          return;
        }
        if (!(await admitSourcePath(assetLookupPath, assetLookupPath))) return;
        if (await serveSource(assetLookupPath)) return;
      }

      // Any other source goes through the application pipeline as a GET
      // without the caller's headers, like Next.js' fetchInternalImage, so
      // middleware admits it. A public file the pipeline selects is served
      // from disk, and anything else it serves with a 2xx outcome (a Route
      // Handler or a page) is the image source.
      const sourceResponse = await rscHandler(
        // Next.js keeps the image request's method, but runs HEAD as GET.
        new Request(sourceUrl, { method: imageSourceMethod(request), signal: request.signal }),
        createNodeExecutionContext(resolveTrustedNodeRevalidateOrigin(req, host, port), {
          middlewareOrigin: resolveNodeMiddlewareOrigin(req, request.url, host, port),
        }),
      );
      const isSourceSuccess = isRouteImageSourceStatus(sourceResponse.status);
      const sourceSignal = isSourceSuccess ? readStaticFileSignal(sourceResponse) : null;
      // A route's 2xx response is the source, and an empty one is refused as
      // an invalid internal response, as Next.js does.
      if (isSourceSuccess && sourceSignal === null && !request.signal.aborted) {
        await serveRouteImageSource(
          req,
          res,
          sourceResponse,
          new URL(`${IMAGE_OPTIMIZATION_PATH}${signal.search}`, request.url),
          // Middleware's request header overrides, as the Worker host applies them.
          signal.requestHeaders ?? request.headers,
          appImageAllowedWidths,
          imageConfig,
          request.signal,
          sendImageError,
          requestedStatic,
        );
        return;
      }
      cancelResponseBody(sourceResponse, request.signal.reason);
      if (request.signal.aborted) return;
      if (!sourceResponse.ok) {
        const redirect = resolveImageSourceRedirect(
          sourceResponse.status,
          sourceResponse.headers.get("Location"),
          remainingRedirects,
        );
        if (redirect !== null && "url" in redirect) {
          sourceHref = redirect.url;
          remainingRedirects--;
          continue;
        }
        if (redirect !== null) {
          sendImageError(redirect.status, redirect.message);
          return;
        }
        sendImageError(
          internalResponseErrorStatus(sourceResponse.status),
          INTERNAL_RESPONSE_INVALID_MESSAGE,
        );
        return;
      }
      if (sourceSignal !== null && isImageSourceBodyStatus(sourceResponse.status)) {
        // Middleware can rewrite the source to a file of another type.
        if (
          !(await admitSourcePath(
            staticCacheLookupPath(sourceSignal) ?? sourceSignal,
            sourceSignal,
          ))
        ) {
          return;
        }
        // The signal is the file's URL pathname, which tryServeStatic decodes.
        if (
          await serveSource(
            sourceSignal,
            sourceResponse.headers.get("Cache-Control"),
            sourceResponse.headers.get("ETag"),
          )
        ) {
          return;
        }
      }
      sendBadRequest(INVALID_IMAGE_SOURCE_MESSAGE);
      return;
    }
  };

  // Files the client build emits outside `_next/static`, for example a
  // Module Federation host's `remoteEntry.js`. Workers Static Assets serves
  // them before the Worker runs, and so does this server, before routing.
  const clientBuildFiles: ReadonlySet<string> = new Set(
    Array.isArray(rscModule.__clientBuildFiles) ? rscModule.__clientBuildFiles : [],
  );

  const handleRequestImpl = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rawUrl = req.url ?? "/";
    const rawPathname = rawUrl.split("?")[0];

    // Redirect repeated slashes / backslashes like Next.js (`//evil.com` →
    // `/evil.com`), then guard against encoded protocol-relative shapes.
    // Run BEFORE decoding so both literal (`//`, `/\`) and encoded (`%5C`, `%2F`)
    // variants are handled — the encoded forms survive segment-wise decoding
    // below and would otherwise reach the trailing-slash redirect emitter.
    if (sendRepeatedSlashRedirect(rawUrl, res)) return;
    if (isOpenRedirectShaped(rawPathname)) {
      res.writeHead(404);
      res.end("This page could not be found");
      return;
    }

    // Normalize backslashes (browsers treat /\ as //), then decode and normalize path.
    const normalizedRawPathname = rawPathname.replaceAll("\\", "/");
    let pathname: string;
    try {
      pathname = normalizePath(normalizePathnameForRouteMatchStrict(normalizedRawPathname));
    } catch {
      // Malformed percent-encoding (e.g. /%E0%A4%A) — return 400 instead of crashing.
      res.writeHead(400);
      res.end("Bad Request");
      return;
    }

    // Internal prerender endpoint — only reachable with the correct build-time secret.
    // Used by the prerender phase to fetch generateStaticParams results via HTTP.
    // We authenticate the request here and then forward to the RSC handler so that
    // the handler's in-process generateStaticParamsMap (not a named module export)
    // is used. This is required for Cloudflare Workers builds where the named export
    // is not preserved in the bundle output format.
    if (
      pathname === "/__vinext/prerender/static-params" ||
      pathname === "/__vinext/prerender/pages-static-paths" ||
      pathname === "/__vinext/prerender/metadata-routes"
    ) {
      const secret = req.headers[VINEXT_PRERENDER_SECRET_HEADER];
      if (!prerenderSecret || secret !== prerenderSecret) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      // Forward to RSC handler — the endpoint is implemented there and has
      // access to the in-process map. VINEXT_PRERENDER=1 must be set (it is,
      // since this server is only started during the prerender phase).
      // Fall through to the RSC handler below.
    }

    // Serve hashed build assets (Vite output in /_next/static/) directly.
    // Public directory files fall through to the RSC handler, which runs
    // middleware before serving them.
    //
    // The on-disk layout under `dist/client` mirrors the URL path:
    //   - default                 → `_next/static/...`
    //   - path-prefix assetPrefix → `<prefix>/_next/static/...`
    //   - absolute-URL prefix     → `_next/static/...`
    // Cloudflare's ASSETS binding serves these directly in Workers; this
    // branch is the Node fallback.
    //
    // Existing build assets bypass middleware. Missing asset-shaped requests
    // must still reach middleware so it can rewrite or respond. The shared
    // router classifies unmatched static paths after resolving rewrites.
    {
      const assetLookupPath = resolveAppRouterAssetPath(
        pathname,
        appAssetPathPrefix,
        appRouterAssetPrefix,
      );
      if (assetLookupPath) {
        if (await tryServeStatic(req, res, clientDir, assetLookupPath, compress, staticCache)) {
          return;
        }
      }
    }

    if (req.method === "GET" || req.method === "HEAD") {
      const clientBuildFile = resolveClientBuildFile(
        normalizedRawPathname,
        appRouterBasePath,
        clientBuildFiles,
      );
      if (
        clientBuildFile &&
        (await tryServeStatic(req, res, clientDir, clientBuildFile, compress, staticCache))
      ) {
        return;
      }
    }

    try {
      // Static-asset checks above use the normalized pathname, but the RSC
      // handler must receive the original URL so its request boundary decodes
      // each segment exactly once. Passing `pathname` here would make encoded
      // percent signs eligible for a second decode inside normalizeRscRequest.
      const signal = signalFromNodeResponse(res);
      const request = nodeToWebRequest(
        req,
        rawUrl,
        prerenderSecret,
        appRouterI18nConfig,
        appRouterAuthorizeOnDemandRevalidate,
        signal,
        res,
      );
      const ctx = createNodeExecutionContext(resolveTrustedNodeRevalidateOrigin(req, host, port), {
        middlewareOrigin: resolveNodeMiddlewareOrigin(req, request.url, host, port),
        requestSignal: signal,
      });
      const recorded: {
        marker?: PrerenderSpecialErrorMarker;
        routeHandler?: PrerenderRouteHandlerMarker;
        routeHandlerThrew?: boolean;
      } = {};
      if (purpose === "prerender") {
        ctx.recordPrerenderSpecialError = (marker) => {
          recorded.marker = marker;
        };
        ctx.recordPrerenderRouteHandler = (marker) => {
          recorded.routeHandler = marker;
        };
        ctx.recordPrerenderRouteHandlerError = () => {
          recorded.routeHandlerThrew = true;
        };
        // The build's own render requests carry the secret. Next.js's export
        // worker renders their pages without running the proxy, so a proxy
        // that redirects or blocks the concrete path can't fail them.
        if (prerenderSecret && req.headers[VINEXT_PRERENDER_SECRET_HEADER] === prerenderSecret) {
          ctx.isBuildPrerender = true;
          // A Worker entry drops the secret header before rendering, so the
          // page and params the build names for a getStaticPaths path travel
          // on this server-owned context, verified against the secret.
          const prerenderRouteParams = readTrustedPrerenderRouteParamsFromHeaders(
            nodeHeadersToWebHeaders(req.headers),
            prerenderSecret,
          );
          if (prerenderRouteParams) ctx.prerenderRouteParams = prerenderRouteParams;
        }
      }
      const response = await rscHandler(request, ctx);
      if (request.signal.aborted) {
        cancelResponseBody(response, request.signal.reason);
        return;
      }

      // The build's own Route Handler request gets what execution recorded,
      // as the response body: no response header the handler sends reaches it.
      if (
        purpose === "prerender" &&
        ctx.isBuildPrerender === true &&
        req.headers[VINEXT_PRERENDER_ROUTE_HANDLER_HEADER] === "1"
      ) {
        await sendWebResponse(
          await createPrerenderRouteHandlerEnvelopeResponse(response, {
            entry: recorded.routeHandler,
            threw: recorded.routeHandlerThrew,
          }),
          req,
          res,
          compress,
        );
        return;
      }

      const imageSignal = readImageOptimizationSignal(response);
      if (imageSignal) {
        cancelResponseBody(response);
        await serveImageOptimization(req, res, request, imageSignal);
        return;
      }

      const staticFileSignal = readStaticFileSignal(response);
      if (staticFileSignal) {
        const staticResponseHeaders = omitHeadersCaseInsensitive(
          mergeResponseHeaders({}, response),
          OMIT_STATIC_RESPONSE_HEADERS,
        );

        const served = await tryServeStatic(
          req,
          res,
          clientDir,
          // The signal is the file's URL pathname, which tryServeStatic decodes.
          staticFileSignal,
          compress,
          staticCache,
          staticResponseHeaders,
          response.status,
        );
        cancelResponseBody(response);
        if (served) {
          return;
        }
        await sendWebResponse(
          notFoundResponse({ headers: toWebHeaders(staticResponseHeaders) }),
          req,
          res,
          compress,
        );
        return;
      }

      // Stream the Web Response back to the Node.js response
      await sendWebResponse(
        // A page's special error is never a public-file signal, which a
        // reconstructed response would lose.
        purpose === "prerender" ? markPrerenderSpecialError(response, recorded.marker) : response,
        req,
        res,
        compress,
      );
    } catch (e) {
      console.error("[vinext] Server error:", e);
      if (!res.headersSent) {
        if (purpose === "prerender") {
          res.setHeader(VINEXT_PRERENDER_RENDER_ERROR_HEADER, "1");
        }
        res.writeHead(500);
        res.end("Internal Server Error");
      }
    }
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    stripNodeRequestUrlFragment(req);
    try {
      await ensureInstrumentation();
    } catch (error) {
      console.error("[vinext] Instrumentation error:", error);
      if (!res.headersSent) {
        if (purpose === "prerender") {
          res.setHeader(VINEXT_PRERENDER_RENDER_ERROR_HEADER, "1");
        }
        res.writeHead(500);
        res.end("Internal Server Error");
      }
      return;
    }
    const target = req.url ?? "/";
    const headers = nodeHeadersToWebHeaders(req.headers);
    return traceFrameworkRequest({
      callback: async () => {
        await handleRequestImpl(req, res);
        await waitForNodeResponseCompletion(res);
      },
      getStatus: () => res.statusCode,
      headers,
      isRsc: headers.get("RSC") === "1",
      method: req.method ?? "GET",
      target,
    });
  };

  const server = createServer((req, res) => {
    void runWithServerEntryRequire(rscEntryRequire, () => handleRequest(req, res));
  });
  disablePrerenderKeepAliveTimeout(server, purpose);

  const actualPort = await listen(server, port, host);
  return { server, port: actualPort };
}

// ─── Pages Router Production Server ───────────────────────────────────────────

type PagesRouterServerOptions = {
  port: number;
  host: string;
  clientDir: string;
  serverDir: string;
  serverEntryPath: string;
  /**
   * Where the prerender wrote `vinext-prerender.json` and `prerendered-routes`
   * (`<build.outDir>/server`). Defaults to `serverDir`.
   */
  prerenderServerDir?: string;
  compress: boolean;
  purpose?: ProdServerOptions["purpose"];
};

// The staged headers a page's `res` starts from: its cache policy, and a data
// request's matched path, which Next.js sets on `res` before the page renders.
const INITIAL_PAGE_RESPONSE_HEADERS = ["Cache-Control", "x-nextjs-matched-path"] as const;

function initialPageResponseHeaders(stagedHeaders: Headers | undefined): Headers | undefined {
  let headers: Headers | undefined;
  for (const name of INITIAL_PAGE_RESPONSE_HEADERS) {
    const value = stagedHeaders?.get(name);
    if (value === null || value === undefined) continue;
    headers ??= new Headers();
    headers.set(name, value);
  }
  return headers;
}

/**
 * Start the Pages Router production server.
 *
 * Uses the server entry (dist/server/entry.js) which exports:
 * - renderPage(request, url, manifest, ctx?, middlewareHeaders?) — SSR rendering (Web Request → Response)
 * - handleApiRoute(request, url, ctx?, trustedRevalidateOrigin?) — API route handling
 *   (ctx optional; pass for ctx.waitUntil() on Workers)
 * - authorizeOnDemandRevalidate(header) — validates against the bundled build secret
 * - runMiddleware(request, ctx?) — middleware execution (ctx optional; pass for ctx.waitUntil() on Workers)
 * - vinextConfig — embedded next.config.js settings
 */
async function startPagesRouterServer(options: PagesRouterServerOptions) {
  const { port, host, purpose } = options;
  const handler = await createPagesRouterRequestHandler(options);
  const server = createServer(handler);
  disablePrerenderKeepAliveTimeout(server, purpose);

  const actualPort = await listen(server, port, host);
  return { server, port: actualPort };
}

/**
 * Create the Pages Router request handler for `vite preview`. Vite's preview
 * middleware (proxy, compression, `base`, static files) runs first, so this
 * handles only the requests Vite doesn't serve and leaves compression to Vite.
 * Resolves to null when the build has no Pages Router server entry.
 */
export async function createPagesPreviewHandler(options: {
  clientDir: string;
  serverDir: string;
  /** Where the prerender wrote its manifest and pages, when not `serverDir`. */
  prerenderServerDir?: string;
  host: string;
  port: number;
}): Promise<((req: IncomingMessage, res: ServerResponse) => void) | null> {
  const clientDir = path.resolve(options.clientDir);
  const serverDir = path.resolve(options.serverDir);
  const serverEntryPath = path.join(serverDir, "entry.js");
  if (!fs.existsSync(serverEntryPath)) return null;
  return createPagesRouterRequestHandler({
    port: options.port,
    host: options.host,
    clientDir,
    serverDir,
    serverEntryPath,
    prerenderServerDir: options.prerenderServerDir && path.resolve(options.prerenderServerDir),
    compress: false,
  });
}

/**
 * Serve the public files that static-file signals name from `dir`, as
 * `vinext start` serves them. @vitejs/plugin-rsc's dev and preview handlers
 * write the App entry's response as is, so the Vite dev server (with public/)
 * and `vite preview` (with the client build output, which doesn't change, so
 * `cache` reads it once) attach this to each request. Compression is left to
 * Vite, as in the Pages preview handler.
 */
export async function createNodeStaticFileHost(
  dir: string,
  { cache = false }: { cache?: boolean } = {},
): Promise<NodeStaticFileHost> {
  const resolvedDir = path.resolve(dir);
  const staticCache = cache ? await StaticFileCache.create(resolvedDir) : undefined;
  return async (req, res, file) => {
    const originalRequestHeaders = req.headers;
    // Middleware's request-header overrides replace the request's headers,
    // as in the Workers asset fetch.
    if (file.requestHeaders) req.headers = toIncomingHttpHeaders(file.requestHeaders);
    let served: boolean;
    try {
      served = await tryServeStatic(
        req,
        res,
        resolvedDir,
        // The signal is the file's URL pathname, which tryServeStatic decodes.
        file.urlPathname,
        false,
        staticCache,
        omitHeadersCaseInsensitive(
          mergeResponseHeaders({}, new Response(null, { headers: file.headers })),
          OMIT_STATIC_RESPONSE_HEADERS,
        ),
        file.status,
      );
    } finally {
      req.headers = originalRequestHeaders;
    }
    // tryServeStatic resolves once a stream starts; the caller ends the
    // response when this resolves.
    if (served) await waitForNodeResponseCompletion(res);
    return served;
  };
}

function toIncomingHttpHeaders(headers: Headers): IncomingMessage["headers"] {
  const incoming: IncomingMessage["headers"] = {};
  for (const [name, value] of headers) incoming[name] = value;
  return incoming;
}

async function createPagesRouterRequestHandler(
  options: Omit<PagesRouterServerOptions, "silent">,
): Promise<(req: IncomingMessage, res: ServerResponse) => void> {
  const {
    port,
    host,
    clientDir,
    serverDir,
    serverEntryPath,
    compress: compressOption,
    purpose,
  } = options;

  // Import the server entry module. importServerEntryModule uses the bare
  // file:// URL so lazy chunks that import the entry back resolve to the same
  // module instance, and only cache-busts when this function runs again after
  // a rebuild to the same output path.
  const serverEntry = await importServerEntryModule(serverEntryPath, serverDir);
  const serverEntryRequire = createServerEntryRequire(serverEntryPath);
  const {
    renderPage,
    handleApiRoute: handleApi,
    authorizeOnDemandRevalidate,
    runMiddleware,
    vinextConfig,
    buildId: pagesBuildId,
  } = serverEntry;
  const matchPageRoute =
    typeof serverEntry.matchPageRoute === "function" ? serverEntry.matchPageRoute : undefined;
  const matchApiRoute =
    typeof serverEntry.matchApiRoute === "function" ? serverEntry.matchApiRoute : undefined;
  const ensureInstrumentation =
    typeof serverEntry.__ensureInstrumentation === "function"
      ? () => serverEntry.__ensureInstrumentation()
      : () => undefined;
  const hasMiddleware = serverEntry.hasMiddleware === true;
  // The public/ files recorded at build time. The client directory also holds
  // build metadata, so only these and build assets are served from it.
  const publicFiles: ReadonlySet<string> =
    serverEntry.publicFiles instanceof Set ? serverEntry.publicFiles : new Set();
  // Files the client build emits outside `_next/static`, for example a
  // Module Federation host's `remoteEntry.js`. Workers Static Assets serves
  // them before the Worker runs, and so does this server, before routing.
  const clientBuildFiles: ReadonlySet<string> =
    serverEntry.clientBuildFiles instanceof Set ? serverEntry.clientBuildFiles : new Set();

  // Load prerender secret written at build time by vinext:server-manifest plugin.
  // Used to authenticate internal /__vinext/prerender/* HTTP endpoints.
  const prerenderSecret = readPrerenderSecret(path.dirname(serverEntryPath));

  // next.config `compress: false` turns compression off, as in `next start`.
  const compress = compressOption && readServerCompress(serverDir);

  // Extract config values (embedded at build time in the server entry)
  const basePath: string = vinextConfig?.basePath ?? "";
  const assetPrefix: string = vinextConfig?.assetPrefix ?? "";
  // Path component of `assetPrefix` against which incoming requests are
  // matched (empty when absent or when the prefix is an absolute URL with
  // no path component).
  const pagesAssetPathPrefix = assetPrefixPathname(assetPrefix);
  const assetBase = basePath ? `${basePath}/` : "/";
  const trailingSlash: boolean = vinextConfig?.trailingSlash ?? false;
  const skipTrailingSlashRedirect: boolean = vinextConfig?.skipTrailingSlashRedirect ?? false;
  const skipProxyUrlNormalize: boolean = vinextConfig?.skipProxyUrlNormalize ?? false;
  const i18nConfig = vinextConfig?.i18n ?? null;
  const configRedirects = vinextConfig?.redirects ?? [];
  const configRewrites = vinextConfig?.rewrites ?? {
    beforeFiles: [],
    afterFiles: [],
    fallback: [],
  };
  const configHeaders = vinextConfig?.headers ?? [];
  // Compute allowed image widths from config (union of deviceSizes + imageSizes)
  const allowedImageWidths: number[] = [
    ...(vinextConfig?.images?.deviceSizes ?? DEFAULT_DEVICE_SIZES),
    ...(vinextConfig?.images?.imageSizes ?? DEFAULT_IMAGE_SIZES),
  ];
  // Extract image security config for SVG handling and security headers
  const pagesImageConfig: ImageConfig | undefined = vinextConfig?.images
    ? {
        dangerouslyAllowSVG: vinextConfig.images.dangerouslyAllowSVG,
        dangerouslyAllowLocalIP: vinextConfig.images.dangerouslyAllowLocalIP,
        qualities: vinextConfig.images.qualities,
        localPatterns: vinextConfig.images.localPatterns,
        contentDispositionType: vinextConfig.images.contentDispositionType,
        contentSecurityPolicy: vinextConfig.images.contentSecurityPolicy,
        minimumCacheTTL: vinextConfig.images.minimumCacheTTL,
        maximumResponseBody: vinextConfig.images.maximumResponseBody,
        maximumRedirects: vinextConfig.images.maximumRedirects,
      }
    : undefined;

  // Load client asset metadata used by the Pages renderer. Prerendered HTML is
  // rendered through this Node server too, so it needs the same globals that
  // Cloudflare builds inject into the Worker entry at build time.
  const ssrManifest = installPagesClientAssets({
    clientDir,
    assetPrefix,
    assetBase,
    clientEntryLookup: "any-client-entry",
    crossOrigin: vinextConfig?.crossOrigin ?? "",
  });

  await installPrerenderedPagesReader(options.prerenderServerDir ?? serverDir, purpose);

  // Build the static file metadata cache at startup (same as App Router).
  const staticCache = await StaticFileCache.create(clientDir);

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    stripNodeRequestUrlFragment(req);
    try {
      await ensureInstrumentation();
    } catch (error) {
      console.error("[vinext] Instrumentation error:", error);
      if (!res.headersSent) {
        if (purpose === "prerender") {
          res.setHeader(VINEXT_PRERENDER_RENDER_ERROR_HEADER, "1");
        }
        res.writeHead(500);
        res.end("Internal Server Error");
      }
      return;
    }
    return traceFrameworkRequest({
      callback: async () => {
        await handleRequestImpl(req, res);
        await waitForNodeResponseCompletion(res);
      },
      getStatus: () => res.statusCode,
      headers: nodeHeadersToWebHeaders(req.headers),
      method: req.method ?? "GET",
      target: req.url ?? "/",
    });
  };

  const handleRequestImpl = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rawUrl = req.url ?? "/";
    const rawPagesPathnameBeforeNormalize = rawUrl.split("?")[0];

    // Redirect repeated slashes / backslashes like Next.js (`//evil.com` →
    // `/evil.com`), then guard against encoded protocol-relative shapes.
    // Run BEFORE decoding so both literal (`//`, `/\`) and encoded (`%5C`, `%2F`)
    // variants are handled — the encoded forms survive segment-wise decoding
    // below and would otherwise reach the trailing-slash redirect emitter.
    if (sendRepeatedSlashRedirect(rawUrl, res)) return;
    if (isOpenRedirectShaped(rawPagesPathnameBeforeNormalize)) {
      res.writeHead(404);
      res.end("This page could not be found");
      return;
    }

    // Normalize backslashes (browsers treat /\ as //), then validate and
    // normalize the decoded path for adapter-owned asset/internal checks.
    // Request routing keeps a separate raw encoded pathname: static filesystem
    // identity is compared before decoding, while dynamic captures decode once.
    const rawPagesPathname = canonicalizeRequestPathname(
      rawPagesPathnameBeforeNormalize.replaceAll("\\", "/"),
    );
    const rawQs = rawUrl.includes("?") ? rawUrl.slice(rawUrl.indexOf("?")) : "";
    let requestPathname = normalizePath(rawPagesPathname);
    let pathname: string;
    try {
      pathname = normalizePath(normalizePathnameForRouteMatchStrict(rawPagesPathname));
    } catch {
      // Malformed percent-encoding (e.g. /%E0%A4%A) — return 400 instead of crashing.
      res.writeHead(400);
      res.end("Bad Request");
      return;
    }
    let url = requestPathname + rawQs;

    // Internal prerender endpoint — only reachable with the correct build-time secret.
    // Used by the prerender phase to fetch getStaticPaths results via HTTP.
    if (pathname === "/__vinext/prerender/pages-static-paths") {
      const secret = req.headers[VINEXT_PRERENDER_SECRET_HEADER];
      if (!prerenderSecret || secret !== prerenderSecret) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      // The same handler answers it in App, hybrid and Workers builds.
      const { handleAppPrerenderEndpoint } = await import("./app-prerender-endpoints.js");
      const response = await handleAppPrerenderEndpoint(nodeToWebRequest(req, rawUrl), {
        isPrerenderEnabled: () => true,
        loadPagesRoutes: async () => serverEntry.pageRoutes,
        loadPagesAppComponent: async () =>
          typeof serverEntry.getPagesAppComponent === "function"
            ? serverEntry.getPagesAppComponent()
            : null,
        loadPagesErrorPageRoute: async () =>
          typeof serverEntry.getPagesErrorPageRoute === "function"
            ? serverEntry.getPagesErrorPageRoute()
            : undefined,
        pathname,
        staticParamsMap: {},
      });
      await sendWebResponse(response ?? notFoundResponse(), req, res, false);
      return;
    }

    // ── 1. Hashed build assets ─────────────────────────────────────
    // Serve Vite build output (hashed JS/CSS bundles in /_next/static/)
    // before middleware. These are always public and don't need protection.
    // Public directory files (e.g. /favicon.ico, /robots.txt) are served
    // after middleware (step 5b) so middleware can intercept them.
    //
    // On disk the layout under `dist/client` mirrors the URL:
    //   - default                 → `_next/static/...`
    //   - path-prefix assetPrefix → `<prefix>/_next/static/...`
    //   - absolute-URL prefix     → `_next/static/...`
    // (see `resolveAppRouterAssetPath` for the full table).
    //
    // Match the App Router's behaviour (above) and use the UN-stripped
    // `pathname` here, not `staticLookupPath`. Emitted asset URLs already
    // carry the assetPrefix verbatim (which equals `basePath` when the
    // Next.js parity fallback fires — packages/next/src/server/config.ts:528-531),
    // so stripping `basePath` first would make `resolveAppRouterAssetPath`'s
    // path-prefix branch miss the match and return null → 404.
    // Existing build assets bypass middleware. Missing asset-shaped requests
    // must still reach middleware so it can rewrite or respond. The shared
    // router classifies unmatched static paths after resolving rewrites.
    const pagesAssetLookup = resolveAppRouterAssetPath(pathname, pagesAssetPathPrefix, assetPrefix);
    if (pagesAssetLookup) {
      if (await tryServeStatic(req, res, clientDir, pagesAssetLookup, compress, staticCache)) {
        return;
      }
    }
    if (req.method === "GET" || req.method === "HEAD") {
      const clientBuildFile = resolveClientBuildFile(rawPagesPathname, basePath, clientBuildFiles);
      if (
        clientBuildFile &&
        (await tryServeStatic(req, res, clientDir, clientBuildFile, compress, staticCache))
      ) {
        return;
      }
    }

    try {
      // ── 2. Strip basePath ─────────────────────────────────────────
      // Track whether the original request was under basePath. This drives
      // the basePath gating of rewrites/redirects/headers below — Next.js
      // only applies default rules to requests inside basePath, and only
      // applies `basePath: false` rules to requests outside it.
      const hadBasePath = !basePath || hasBasePath(requestPathname, basePath);
      const restoreLocaleRootTrailingSlash = shouldRestoreLocaleRootTrailingSlash(requestPathname, {
        trailingSlash,
        skipProxyUrlNormalize,
      });
      let configMatchPathname = stripBasePath(requestPathname, basePath);
      {
        const strippedPathname = stripBasePath(pathname, basePath);
        const strippedRequestPathname = stripBasePath(requestPathname, basePath);
        pathname = strippedPathname;
        if (strippedRequestPathname !== requestPathname) {
          requestPathname = strippedRequestPathname;
          url = requestPathname + rawQs;
        }
      }
      // WHATWG URL parsing removes TAB, LF, and CR. Do not let that transform
      // an otherwise ordinary path into the internal Pages data namespace.
      if (urlParserCreatesPagesDataPath(pathname)) {
        res.writeHead(404);
        res.end("This page could not be found");
        return;
      }
      // Preserve parser-ignored bytes until route param decoding. Keep using
      // the raw request pathname here so unrelated escapes retain their route
      // identity and dynamic captures are decoded exactly once.
      requestPathname = encodeUrlParserIgnoredCharacters(requestPathname);
      {
        const qs = url.includes("?") ? url.slice(url.indexOf("?")) : "";
        url = requestPathname + qs;
      }
      // ── 3b. `_next/data` normalization ────────────────────────────
      // Pages Router client-side navigations fetch
      // `/_next/data/<buildId>/<page>.json`. Route matching uses the normalized
      // page path, while skipProxyUrlNormalize preserves the original URL for
      // middleware. A stale build ID is deferred until middleware continues.
      let isDataReq = false;
      let dataNotFoundResponse: Response | null = null;
      const originalRenderUrl = url;
      if (isNextDataPathname(requestPathname)) {
        const dataMatch = pagesBuildId
          ? parseNextDataPathname(requestPathname, pagesBuildId)
          : null;
        if (!dataMatch) {
          // Wrong buildId (or malformed) — surface a JSON 404 so the client
          // hard-navigates instead of silently rendering an empty page.
          const notFound = buildStaleNextDataNotFoundResponse(
            req.method,
            req.headers["sec-fetch-dest"],
          );
          if (!skipProxyUrlNormalize) {
            await sendWebResponse(notFound, req, res, compress);
            return;
          }
          isDataReq = true;
          dataNotFoundResponse = notFound;
        } else {
          isDataReq = true;
          const qs = url.includes("?") ? url.slice(url.indexOf("?")) : "";
          const pagePathname = normalizeNextDataPagePathname(
            dataMatch.pagePathname,
            shouldAddTrailingSlashToPagesDataPath(
              hasMiddleware,
              trailingSlash,
              skipProxyUrlNormalize,
            ),
          );
          url = pagePathname + qs;
          requestPathname = pagePathname;
          pathname = pagePathname;
          configMatchPathname = pagePathname;
        }
      }

      // Convert Node.js req to Web Request for the server entry
      const protocol = resolveRequestProtocol(req);
      const hostHeader = resolveHost(req, `${host}:${port}`);
      const rawReqHeaders = nodeHeadersToWebHeaders(req.headers);
      const revalidationHostname = readTrustedRevalidationHostname(
        rawReqHeaders,
        i18nConfig,
        typeof authorizeOnDemandRevalidate === "function" ? authorizeOnDemandRevalidate : undefined,
      );
      // Only a recognized `/_next/data/...json` URL is a data request. The
      // inbound x-nextjs-data header is internal and must not let callers opt
      // normal URLs into the data redirect protocol.
      const isDataRequest = isDataReq;
      // Strip internal headers from inbound requests before any handler or
      // middleware sees them.
      const reqHeaders = filterInternalHeaders(rawReqHeaders);
      if (revalidationHostname) reqHeaders.set("host", revalidationHostname);
      // The build's own render requests carry the secret. Next.js's export
      // worker renders their pages without running middleware.
      const isBuildPrerender =
        purpose === "prerender" &&
        !!prerenderSecret &&
        req.headers[VINEXT_PRERENDER_SECRET_HEADER] === prerenderSecret;
      // Only such a request keeps the page and params of the getStaticPaths
      // path it renders, re-serialized once verified, as nodeToWebRequest does.
      const prerenderRouteParamsHeader = isBuildPrerender
        ? serializePrerenderRouteParamsHeader(
            readTrustedPrerenderRouteParamsFromHeaders(rawReqHeaders, prerenderSecret),
          )
        : null;
      if (prerenderRouteParamsHeader !== null) {
        reqHeaders.set(VINEXT_PRERENDER_ROUTE_PARAMS_HEADER, prerenderRouteParamsHeader);
      }
      // Fetch forbids TRACE, TRACK and CONNECT; carry them under a stand-in
      // that Pages code maps back to the real method.
      const method = toFetchRequestMethod(req.method) ?? "GET";
      const signal = signalFromNodeResponse(res);
      // Match Next.js: an already-aborted request carries no body.
      const hasBody = method !== "GET" && method !== "HEAD" && !signal.aborted;
      // Resolve the path against the origin so a Host carrying `?`, `#` or `/`
      // can only change the origin, never the pathname middleware matches.
      const requestOrigin = `${protocol}://${revalidationHostname ?? hostHeader}`;
      const webRequest = new Request(new URL(url, requestOrigin), {
        method,
        headers: reqHeaders,
        signal,
        body: hasBody ? readNodeStream(req, res) : undefined,
        // @ts-expect-error — duplex needed for streaming request bodies
        duplex: hasBody ? "half" : undefined,
      });
      const middlewareRequest =
        isDataReq && skipProxyUrlNormalize
          ? new Request(new URL(originalRenderUrl, webRequest.url), webRequest)
          : undefined;
      const middlewareCtx = createNodeExecutionContext(undefined, {
        middlewareOrigin: resolveNodeMiddlewareOrigin(req, webRequest.url, host, port),
      });
      const runNodeMiddleware: PagesPipelineDeps["runMiddleware"] =
        typeof runMiddleware === "function"
          ? (request, _ctx, opts) => runMiddleware(request, middlewareCtx, opts)
          : null;

      // Render a page for the request whose URL, before routing, was `originalUrl`.
      const createNodeRenderPage = (originalUrl: string): PagesPipelineDeps["renderPage"] =>
        typeof renderPage === "function"
          ? (
              request: Request,
              resolvedUrl: string,
              options?: PagesRenderOptions,
              stagedHeaders?: Headers,
            ) =>
              renderPage(
                request,
                resolvedUrl,
                ssrManifest,
                // Background ISR work goes to its waitUntil, which a
                // graceful shutdown waits for.
                createNodeExecutionContext(),
                stagedHeaders,
                {
                  ...options,
                  originalUrl,
                },
                initialPageResponseHeaders(stagedHeaders),
              )
          : null;

      // What the pipeline serves for an anonymous GET of an image source: with
      // a 2xx outcome, the public file it selects, with the Cache-Control and
      // ETag staged for it, or what an API route or page sends; the status (and
      // a redirect's Location) the source answers with when that is outside
      // 200-299, a page or API route it reaches included, as Next.js'
      // fetchInternalImage keeps it. Null when it serves nothing usable.
      const resolvePipelineImageSource = async (
        sourceUrl: URL,
      ): Promise<
        | { kind: "file"; path: string; cacheControl: string | null; etag: string | null }
        | { kind: "route"; response: Response }
        | { kind: "status"; status: number; location: string | null }
        | null
      > => {
        const rawSourcePathname = sourceUrl.pathname;
        if (
          getRepeatedSlashRedirect(rawSourcePathname) ||
          isOpenRedirectShaped(rawSourcePathname)
        ) {
          return null;
        }
        // Canonicalized like a direct request, so the pipeline's middleware and
        // config rules see `/%61dmin.png` as the `/admin.png` it resolves.
        const sourceRequestPathname = normalizePath(canonicalizeRequestPathname(rawSourcePathname));
        const sourceHadBasePath = !basePath || hasBasePath(sourceRequestPathname, basePath);
        const strippedSourcePathname = stripBasePath(sourceRequestPathname, basePath);
        if (isNextDataPathname(strippedSourcePathname)) return null;
        let source: {
          kind: "file";
          path: string;
          cacheControl: string | null;
          etag: string | null;
        } | null = null;
        const result = await runPagesRequest(
          // Next.js keeps the image request's method, but runs HEAD as GET.
          new Request(new URL(strippedSourcePathname + sourceUrl.search, sourceUrl), {
            method: imageSourceMethod(webRequest),
            signal: webRequest.signal,
          }),
          {
            ...deps,
            hadBasePath: sourceHadBasePath,
            isDataReq: false,
            isDataRequest: false,
            middlewareRequest: undefined,
            dataNotFoundResponse: null,
            recordCacheability: false,
            rawSearch: sourceUrl.search,
            configMatchPathname: strippedSourcePathname,
            restoreLocaleRootTrailingSlash: shouldRestoreLocaleRootTrailingSlash(
              sourceRequestPathname,
              { trailingSlash, skipProxyUrlNormalize },
            ),
            runMiddleware: runNodeMiddleware
              ? wrapMiddlewareWithBasePath(runNodeMiddleware, basePath, sourceHadBasePath)
              : null,
            // An API route or page renders the source as it would a direct
            // request for it, as Next.js' fetchInternalImage runs it.
            renderPage: createNodeRenderPage(strippedSourcePathname + sourceUrl.search),
            handleApi: deps.handleApi,
            serveFilesystemRoute: async (
              candidate,
              stagedHeaders,
              phase,
              _resolvedUrl,
              sourceRequest,
              candidateHasBasePath,
            ) => {
              if (
                isImageOptimizationPath(candidate) ||
                !isServableFilesystemRoute(
                  candidate,
                  phase,
                  sourceRequest.method,
                  publicFiles,
                  basePath,
                  pagesAssetPathPrefix,
                  candidateHasBasePath,
                )
              ) {
                return false;
              }
              const lookupPath = staticCacheLookupPath(candidate);
              if (lookupPath === null || lookupPath === "/" || !staticCache.lookup(lookupPath)) {
                return false;
              }
              source = {
                kind: "file",
                path: candidate,
                cacheControl: readHeaderCaseInsensitive(stagedHeaders, "cache-control") ?? null,
                etag: readHeaderCaseInsensitive(stagedHeaders, "etag") ?? null,
              };
              // An empty response lets the pipeline apply middleware's status.
              return new Response(null);
            },
          },
        );
        // With every callback supplied, the pipeline answers with a response.
        if (result.type !== "response") return null;
        // What an API route or page sends with any 2xx is the source, and an
        // empty one is refused as an invalid internal response, as Next.js does.
        if (isRouteImageSourceStatus(result.response.status) && source === null) {
          return { kind: "route", response: result.response };
        }
        cancelResponseBody(result.response);
        const { status } = result.response;
        if (status < 200 || status > 299) {
          return { kind: "status", status, location: result.response.headers.get("Location") };
        }
        return isImageSourceBodyStatus(status) ? source : null;
      };

      // ── Delegate steps 3–11 to the shared Pages Router pipeline ──
      const deps: PagesPipelineDeps = {
        assetPrefix,
        basePath,
        trailingSlash,
        skipTrailingSlashRedirect,
        skipProxyUrlNormalize,
        i18nConfig,
        configRedirects,
        configRewrites,
        configHeaders,
        hadBasePath,
        isDataReq,
        isDataRequest,
        hasMiddleware,
        isBuildPrerender,
        isStaticExport: vinextConfig?.output === "export",
        middlewareRequest,
        dataNotFoundResponse,
        ctx: undefined, // Node has no platform ExecutionContext; each handler below creates its own
        // Raw query from req.url so redirect Locations aren't re-encoded by URL parsing.
        rawSearch: rawQs,
        authorizeOnDemandRevalidate:
          typeof authorizeOnDemandRevalidate === "function"
            ? authorizeOnDemandRevalidate
            : undefined,
        configMatchPathname,
        restoreLocaleRootTrailingSlash,
        matchPageRoute: matchPageRoute ?? null,
        matchApiRoute: matchApiRoute ?? null,
        // Pass the original (pre-basePath-stripping) URL to middleware so that
        // request.nextUrl.basePath reflects whether the URL actually had the
        // basePath prefix (see wrapMiddlewareWithBasePath).
        runMiddleware: runNodeMiddleware
          ? wrapMiddlewareWithBasePath(runNodeMiddleware, basePath, hadBasePath)
          : null,
        renderPage: createNodeRenderPage(originalRenderUrl),
        handleApi:
          typeof handleApi === "function"
            ? (request: Request, apiUrl: string, _ctx: unknown, stagedHeaders: Headers) => {
                // Next.js writes the routing response headers to `res` before the
                // API route runs, so the handler can read and replace them.
                // A staged Content-Length describes no API body.
                stagedHeaders.delete("Content-Length");
                return handleApi(
                  request,
                  apiUrl,
                  createNodeExecutionContext(),
                  resolveTrustedNodeRevalidateOrigin(req, host, port),
                  "node",
                  stagedHeaders,
                );
              }
            : null,
        handleApiAppliesStagedHeaders: true,
        // ── 5b. Serve public-directory static files (post-middleware) ──
        // Public files (favicon.ico, robots.txt, anything under public/) are served
        // after middleware so middleware can intercept or redirect them, and before
        // rewrites so a real public file wins over a fallback rewrite. Build assets
        // (/_next/static/*) were already served above. Middleware response headers
        // (including next.config headers staged by the pipeline) are passed through so
        // Set-Cookie / security headers from middleware are included in the response.
        serveFilesystemRoute: async (
          requestPathname,
          stagedHeaders,
          phase,
          resolvedUrl,
          filesystemRequest,
          resolvedPathnameHasBasePath,
        ) => {
          // Next.js resolves middleware and beforeFiles rewrites before
          // dispatching the built-in image endpoint, which it serves only
          // under the basePath, including when a rewrite targets it there.
          if (resolvedPathnameHasBasePath && isImageOptimizationPath(requestPathname)) {
            for (const [name, value] of Object.entries(stagedHeaders)) {
              res.setHeader(name, value);
            }
            const parsedUrl = new URL(resolvedUrl, "http://localhost");
            const params = parseImageParams(
              parsedUrl,
              allowedImageWidths,
              pagesImageConfig?.qualities,
              { localPatterns: pagesImageConfig?.localPatterns },
            );
            if (!params) {
              res.writeHead(400);
              res.end("Bad Request");
              return true;
            }
            // Check the extension of the file actually served, not the `url`
            // text, whose query or hash could carry an image extension. A
            // refused file is answered as its bytes are typed: a file that is
            // no image, such as `/robots.txt`, is not a valid image. `filePath`
            // is the pathname the file is served at, or null when none is.
            const admitSourcePath = async (
              sourcePath: string,
              filePath: string | null,
            ): Promise<boolean> => {
              const contentType = contentTypeForPath(sourcePath);
              if (isSafeImageContentType(contentType, pagesImageConfig?.dangerouslyAllowSVG)) {
                return true;
              }
              const message = await refusedStaticImageSourceMessage(
                staticCache,
                filePath,
                contentType,
              );
              res.writeHead(400);
              res.end(message);
              return false;
            };
            const imageSecurityHeaders: Record<string, string> = {
              "Content-Security-Policy":
                pagesImageConfig?.contentSecurityPolicy ?? IMAGE_CONTENT_SECURITY_POLICY,
              "X-Content-Type-Options": "nosniff",
              "Content-Disposition":
                pagesImageConfig?.contentDispositionType === "attachment" ? "attachment" : "inline",
            };
            // Like Next.js' `isStatic`, read from the requested URL: a source
            // under the build's media output keeps the image immutable
            // wherever it is rewritten or redirected to.
            const requestedStatic = isStaticImageSource(params.imageUrl, basePath);
            // A public file passes the Cache-Control and ETag its pipeline
            // staged, or null; a build asset passes undefined.
            const serveSource = (
              sourcePath: string,
              publicFileCacheControl?: string | null,
              stagedEtag: string | null = null,
            ): Promise<boolean> =>
              tryServeStatic(
                req,
                res,
                clientDir,
                sourcePath,
                false,
                staticCache,
                withImageSourceCacheControl(
                  imageSecurityHeaders,
                  sourcePath,
                  publicFileCacheControl,
                  requestedStatic,
                  pagesImageConfig,
                ),
                undefined,
                IMAGE_REPRESENTATION_HEADERS,
                // The request headers after middleware's overrides.
                { etag: stagedEtag, requestHeaders: filesystemRequest.headers },
              );

            // Serve the source only as an anonymous direct request would
            // receive it. Build assets bypass middleware there too. A redirect
            // the source answers with is followed, as Next.js'
            // fetchInternalImage does.
            let sourceHref = params.imageUrl;
            let remainingRedirects =
              pagesImageConfig?.maximumRedirects ?? DEFAULT_MAXIMUM_REDIRECTS;
            for (;;) {
              const sourceUrl = new URL(sourceHref, webRequest.url);
              let sourcePathname: string | null = null;
              try {
                sourcePathname = normalizePath(
                  normalizePathnameForRouteMatchStrict(sourceUrl.pathname),
                );
              } catch {
                // A malformed source is never served.
              }
              if (sourcePathname === null) {
                if (await admitSourcePath(sourceHref, null)) {
                  res.writeHead(400);
                  res.end(INVALID_IMAGE_SOURCE_MESSAGE);
                }
                return true;
              }
              // Only the file served is checked for its type: a route-shaped
              // source, such as one that redirects, is routed first, as in
              // Next.js.
              const assetLookupPath =
                resolveAppRouterAssetPath(sourcePathname, pagesAssetPathPrefix, assetPrefix) ??
                resolveClientBuildFile(sourceUrl.pathname, basePath, clientBuildFiles);
              // A missing build asset goes through the pipeline, which answers
              // its 404 before any type check, as in Next.js.
              if (assetLookupPath !== null && hasStaticFile(staticCache, assetLookupPath)) {
                // Next.js serves a static file to GET and HEAD only
                // (router-server.ts answers any other method with 405), and
                // fetchInternalImage keeps that status.
                if (imageSourceMethod(webRequest) !== "GET") {
                  res.writeHead(405);
                  res.end(INTERNAL_RESPONSE_INVALID_MESSAGE);
                  return true;
                }
                if (!(await admitSourcePath(assetLookupPath, assetLookupPath))) return true;
                if (await serveSource(assetLookupPath)) return true;
              }

              // Any other source goes through the pipeline as a GET without
              // the caller's headers, like Next.js' fetchInternalImage, so
              // middleware admits it. A public file the pipeline selects is
              // served from disk, and what an API route or page sends is the
              // image source.
              const source = await resolvePipelineImageSource(sourceUrl);
              if (webRequest.signal.aborted) {
                if (source?.kind === "route") {
                  cancelResponseBody(source.response, webRequest.signal.reason);
                }
                return true;
              }
              if (source?.kind === "route") {
                await serveRouteImageSource(
                  req,
                  res,
                  source.response,
                  parsedUrl,
                  // The request headers after middleware's overrides.
                  filesystemRequest.headers,
                  allowedImageWidths,
                  pagesImageConfig,
                  webRequest.signal,
                  (status, body) => {
                    res.writeHead(status);
                    res.end(body);
                  },
                  requestedStatic,
                );
                return true;
              }
              if (source?.kind === "status") {
                const redirect = resolveImageSourceRedirect(
                  source.status,
                  source.location,
                  remainingRedirects,
                );
                if (redirect !== null && "url" in redirect) {
                  sourceHref = redirect.url;
                  remainingRedirects--;
                  continue;
                }
                if (redirect !== null) {
                  res.writeHead(redirect.status);
                  res.end(redirect.message);
                  return true;
                }
                res.writeHead(internalResponseErrorStatus(source.status));
                res.end(INTERNAL_RESPONSE_INVALID_MESSAGE);
                return true;
              }
              if (source !== null) {
                // Middleware can rewrite the source to a file of another type.
                if (
                  !(await admitSourcePath(
                    staticCacheLookupPath(source.path) ?? source.path,
                    source.path,
                  ))
                ) {
                  return true;
                }
                if (await serveSource(source.path, source.cacheControl, source.etag)) {
                  return true;
                }
              }
              res.writeHead(400);
              res.end(INVALID_IMAGE_SOURCE_MESSAGE);
              return true;
            }
          }
          if (
            !isServableFilesystemRoute(
              requestPathname,
              phase,
              filesystemRequest.method,
              publicFiles,
              basePath,
              pagesAssetPathPrefix,
              resolvedPathnameHasBasePath,
            )
          ) {
            return false;
          }
          return tryServeStatic(
            req,
            res,
            clientDir,
            requestPathname,
            compress,
            staticCache,
            stagedHeaders,
          );
        },
      };

      const result = await runPagesRequest(webRequest, deps);

      if (result.type === "handled") {
        // serveFilesystemRoute already wrote the response to `res`.
        return;
      }

      if (result.type === "response") {
        const { response } = result;
        if (webRequest.signal.aborted) {
          cancelResponseBody(response, webRequest.signal.reason);
          return;
        }
        const streamedApi = isVinextStreamedApiResponse(response);
        const shouldStream = isVinextStreamedHtmlResponse(response) || streamedApi;
        // Passthrough responses (middleware short-circuits, external proxies, redirects)
        // carry no defaultContentType — send them verbatim without injecting a
        // Content-Type, matching the pre-refactor behavior. Buffered render/api
        // responses below apply a Content-Type fallback; streamed API responses
        // apply the same fallback here since they skip the buffered path. Live
        // API bodies also cannot use the buffered path's size threshold without
        // defeating streaming, so sendWebResponse chooses compression up front.
        if (shouldStream || !response.body || result.defaultContentType === undefined) {
          if (
            streamedApi &&
            result.defaultContentType !== undefined &&
            !response.headers.has("content-type")
          ) {
            response.headers.set("content-type", result.defaultContentType);
          }
          await sendWebResponse(response, req, res, compress);
          return;
        }

        const responseBody = await bufferResponseBodyUntilAborted(response, webRequest.signal);
        if (!responseBody) return;
        // render → text/html, api → application/octet-stream (set by the pipeline).
        // An empty body (`res.end()`, `res.send(null)`) gets none, like Next.js.
        const ct =
          response.headers.get("content-type") ??
          (responseBody.length > 0 ? result.defaultContentType : undefined);
        const responseHeaders: Record<string, string | string[]> = {};
        response.headers.forEach((v, k) => {
          if (k === "set-cookie") return;
          responseHeaders[k] = v;
        });
        const setCookies = response.headers.getSetCookie?.() ?? [];
        if (setCookies.length > 0) responseHeaders["set-cookie"] = setCookies;
        const finalStatusText = response.statusText || undefined;

        sendCompressed(
          req,
          res,
          responseBody,
          ct,
          response.status,
          responseHeaders,
          compress,
          finalStatusText,
        );
        return;
      }

      // type "render", "api", "next" should not happen when we supply all callbacks,
      // but guard anyway to keep the adapter correct if callbacks are absent.
      res.writeHead(404);
      res.end("This page could not be found");
    } catch (e) {
      console.error("[vinext] Server error:", e);
      if (!res.headersSent) {
        if (purpose === "prerender") {
          res.setHeader(VINEXT_PRERENDER_RENDER_ERROR_HEADER, "1");
        }
        res.writeHead(500);
        res.end("Internal Server Error");
      }
    }
  };

  return (req, res) => {
    void runWithServerEntryRequire(serverEntryRequire, () => handleRequest(req, res));
  };
}

// Export helpers for testing
export {
  sendCompressed,
  sendWebResponse,
  waitForNodeResponseCompletion,
  negotiateEncoding,
  isCompressibleContentType,
  COMPRESS_THRESHOLD,
  resolveHost,
  trustedHosts,
  trustProxy,
  nodeToWebRequest,
  mergeResponseHeaders,
  mergeWebResponse,
  tryServeStatic,
};
