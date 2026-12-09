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
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "pathslash";
import zlib from "node:zlib";
import { resolveClientBuildFile } from "./client-build-files.js";
import { BUILD_VALUES_EXPORT, BUILD_VALUES_MODULE } from "./build-values.js";
import {
  StaticFileCache,
  contentTypeForPath,
  etagFromFilenameHash,
  staticFileCacheControl,
} from "./static-file-cache.js";
import { signalFromNodeResponse } from "./node-response-signal.js";
import { fetchRemoteImage, RemoteImageError } from "./node-remote-image.js";
import { toFetchRequestMethod } from "./fetch-forbidden-method.js";
import {
  NodeImageCache,
  optimizeNodeImage,
  resolveNodeImageOptimizer,
  type NodeImageOptimizerSource,
} from "./node-image-optimization.js";
import {
  getImageOptimizer,
  getImageOptimizerRevision,
  handleImageOptimization,
  imageSourceErrorResponse,
  internalImageUpstreamResponse,
  isImageOptimizationPath,
  IMAGE_CONTENT_SECURITY_POLICY,
  IMAGE_RESPONSE_CACHE_STATE,
  INVALID_IMAGE_SOURCE_MESSAGE,
  INVALID_INTERNAL_IMAGE_RESPONSE_MESSAGE,
  internalImageSourceErrorStatus,
  parseImageParams,
  isImageSourceBodyStatus,
  IMAGE_TYPE_NOT_ALLOWED_MESSAGE,
  isSafeImageContentType,
  detectImageContentType,
  IMAGE_DETECTION_LENGTH,
  imageSourceLimit,
  sourceImageCacheControl,
  readImageOptimizationSignal,
  readInternalImageSource,
  DEFAULT_DEVICE_SIZES,
  DEFAULT_IMAGE_SIZES,
  type ImageConfig,
  type ImageOptimizationSignal,
  type ImageOptimizer,
} from "./image-optimization.js";
import { normalizePath } from "./normalize-path.js";
import {
  closeServerOnTerminationSignals,
  createProdServerClose,
  drainBackgroundWorkOnClose,
  trackBackgroundWork,
} from "./prod-server-shutdown.js";
import { registerPrerenderCloudflareLoader } from "../build/prerender-cloudflare-loader.js";
import {
  basePathRootRedirect,
  canonicalizeRequestPathname,
  filterInternalHeaders,
  getRepeatedSlashRedirect,
  isOpenRedirectShaped,
  sendRepeatedSlashRedirect,
} from "./request-pipeline.js";
import { notFoundResponse } from "./http-error-responses.js";
import {
  isServableFilesystemRoute,
  pagesImageSourceStatus,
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
  buildNextDataNotFoundResponse,
  encodeUrlParserIgnoredCharacters,
  urlParserCreatesPagesDataPath,
} from "./pages-data-route.js";
import { hasBasePath, stripBasePath } from "../utils/base-path.js";
import {
  ASSET_PREFIX_URL_DIR,
  assetPrefixPathname,
  isAbsoluteAssetPrefix,
} from "../utils/asset-prefix.js";
import { SERVICE_WORKER_URL_DIR } from "../utils/service-worker.js";
import { computeClientRuntimeMetadata } from "../utils/client-runtime-metadata.js";
import { setPagesClientAssets, type AssetCrossOrigin } from "./pages-client-assets.js";
import { normalizePathnameForRouteMatchStrict } from "../routing/utils.js";
import { isUnknownRecord } from "../utils/record.js";
import type {
  ExecutionContextLike,
  PrerenderSpecialErrorMarker,
} from "vinext/shims/request-context";
import { collectInlineCssManifest } from "../build/inline-css.js";
import {
  readPrerenderSecret,
  readServerCompress,
  readServerGenerateEtags,
} from "../build/server-manifest.js";
import {
  isMiddlewareSetCookieHeader,
  VINEXT_PRERENDER_LINK_HEADER,
  VINEXT_PRERENDER_NOT_FOUND_PATH,
  VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH,
  VINEXT_PRERENDER_ROUTE_PARAMS_HEADER,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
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
import { evaluateStaticPreconditions } from "./http-conditional.js";
import { parseHttpDate } from "./http-date.js";
import type { NextI18nConfig } from "../config/next-config.js";
import { seedCompiledConfigSources } from "../config/config-source.js";
import { readTrustedRevalidationHostname } from "./revalidation-host.js";
import { readStaticFileSignal } from "./static-file-signal.js";
import { getRequestReceivedTime, traceFrameworkRequest } from "./request-tracing.js";
import { shouldRestoreLocaleRootTrailingSlash } from "./pages-i18n.js";
import { staticPathsToJson } from "./prerender-static-params-json.js";
import { stripInheritedResponseStageCookies } from "./response-stage-policy.js";
import { registerExternalNextShimsFromDirs } from "./external-next-shims.js";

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
 * A `?t=<mtime>` query string is appended only when the same path is
 * imported again after a rebuild (different mtime) — e.g. test suites that
 * rebuild a fixture to the same output path within one process — where the
 * bare URL's cache entry would return the stale previous build. Note this
 * rebuild branch trades the single-instance guarantee back: chunks that
 * import the entry by bare path still resolve to the FIRST build's cache
 * entry, so freshness and single-instance only hold together on the first
 * import of a path. Production processes import each entry path exactly
 * once and always get both. {@link importServerEntryModule} refreshes the
 * fixed-name per-build values module itself.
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
    return bare.mtime === mtime ? href : `${href}?t=${mtime}`;
  }
  return `${href}?t=${mtime}-${buildValuesVersion}`;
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

/**
 * The process globals a built entry installs as it evaluates: plugin-rsc's
 * module loaders (the RSC entry sets the server and internal ones, the SSR
 * entry the client one as the first render imports it) and the webpack names
 * React's Flight client and vinext's client-reference loader read. Two
 * servers started in one process would otherwise share them, and the server
 * started last would resolve the other's client references against its own
 * build ("client reference not found"). Next.js keeps its equivalents,
 * `__next_require__` and `__next_chunk_load__`, to the render that uses them
 * by installing them again at the start of every render
 * (server/app-render/app-render.tsx); here each server entry keeps its own
 * values, read and written through the entry scope its requests run in.
 */
const SERVER_ENTRY_SCOPED_GLOBALS = [
  "__vite_rsc_require__",
  "__vite_rsc_client_require__",
  "__vite_rsc_server_require__",
  "__webpack_chunk_load__",
  "__webpack_require__",
] as const;

type ServerEntryGlobals = Map<string, unknown>;

// What code outside any server entry scope (the embedding, a dev server in the
// same process) sees and sets, and what an entry falls back to for a global it
// never set itself.
const unscopedGlobals: ServerEntryGlobals = new Map();
// One record per built entry file, shared by every resolver created for it.
const serverEntryGlobalsByPath = new Map<string, ServerEntryGlobals>();
const serverEntryGlobals = new WeakMap<ServerEntryRequire, ServerEntryGlobals>();
// The value set last, per global, from any scope: what code outside every
// entry scope reads. An embedding that imported a built entry and calls its
// fetch handler itself still needs the loaders that entry installed as it
// evaluated in scope; before the globals were scoped it read them straight off
// globalThis, where the last write won. An older unscoped value (an earlier
// build imported directly in the same process) must not shadow a later
// entry's loaders, or the call resolves modules against that older build.
const latestServerEntryGlobals: ServerEntryGlobals = new Map();
const scopedGlobalGetters = new Map<string, () => unknown>();

function activeServerEntryGlobals(): ServerEntryGlobals {
  const entryRequire = serverEntryRequireStorage.getStore();
  return (entryRequire && serverEntryGlobals.get(entryRequire)) ?? unscopedGlobals;
}

function installServerEntryScopedGlobals(): void {
  for (const key of SERVER_ENTRY_SCOPED_GLOBALS) {
    let get = scopedGlobalGetters.get(key);
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    if (get && descriptor?.get === get) continue;
    if (descriptor && !descriptor.configurable) continue;
    if (!get) {
      get = () => {
        const scoped = activeServerEntryGlobals();
        if (scoped !== unscopedGlobals) {
          return scoped.has(key) ? scoped.get(key) : unscopedGlobals.get(key);
        }
        return latestServerEntryGlobals.get(key);
      };
      scopedGlobalGetters.set(key, get);
    }
    // A value set before the accessor went in (or after something deleted it)
    // belongs to whoever set it outside an entry scope, and is the latest write.
    if (descriptor) {
      const value = "value" in descriptor ? descriptor.value : descriptor.get?.call(globalThis);
      unscopedGlobals.set(key, value);
      latestServerEntryGlobals.set(key, value);
    } else {
      unscopedGlobals.delete(key);
      latestServerEntryGlobals.delete(key);
    }
    Object.defineProperty(globalThis, key, {
      configurable: true,
      enumerable: false,
      get,
      set(value: unknown) {
        activeServerEntryGlobals().set(key, value);
        latestServerEntryGlobals.set(key, value);
      },
    });
  }
}

function runWithServerEntryRequire<T>(entryRequire: ServerEntryRequire, callback: () => T): T {
  // Keep one process-global dispatcher installed for the lifetime of the Node
  // adapter. The resolver itself is entry-scoped through AsyncLocalStorage;
  // calls made by the embedding outside an entry context use the inherited
  // resolver captured above, or intentionally throw the adapter-specific
  // error from activeServerEntryRequire when no resolver existed.
  globalThis.require = serverEntryRequireDispatcher;
  // Installed again on every entry, like the dispatcher above, in case
  // something replaced or deleted the accessors in between.
  installServerEntryScopedGlobals();
  return serverEntryRequireStorage.run(entryRequire, callback);
}

function createServerEntryRequire(entryPath: string): ServerEntryRequire {
  const entryRequire = createRequire(pathToFileURL(entryPath));
  const resolvedPath = path.resolve(entryPath);
  let globals = serverEntryGlobalsByPath.get(resolvedPath);
  if (!globals) {
    globals = new Map();
    serverEntryGlobalsByPath.set(resolvedPath, globals);
  }
  serverEntryGlobals.set(entryRequire, globals);
  return entryRequire;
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
  // Before the entry links its static imports: a server external it imports
  // that imports `next/image` must already resolve to the shim. The build
  // records the mapped specifiers next to each server environment's output
  // (the App Router SSR one in ./ssr). See server/external-next-shims.ts.
  const entryDir = path.dirname(entryPath);
  registerExternalNextShimsFromDirs([entryDir, path.join(entryDir, "ssr")]);
  const entryRequire = createServerEntryRequire(entryPath);
  const buildValuesVersion = await refreshBuildValuesModule(outputRoot);
  const entryUrl = resolveServerEntryImportUrl(entryPath, buildValuesVersion);
  return runWithServerEntryRequire(entryRequire, () => import(entryUrl));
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
  /**
   * Client build output, served as static files and read for client
   * manifests. Defaults to `<outDir>/client`. A host can move it: Nitro
   * writes the client build to its public directory (`.output/public`).
   */
  clientDir?: string;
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
  const merged: Record<string, string | string[]> = {};
  // `x-middleware-set-cookie` is middleware's internal cookie copy for this
  // render; the client only receives Set-Cookie (Next.js send-response).
  for (const [k, v] of Object.entries(middlewareHeaders)) {
    if (!isMiddlewareSetCookieHeader(k)) merged[k] = v;
  }

  // Copy all non-Set-Cookie headers from the response (response wins on conflict)
  // Headers.forEach() always yields lowercase keys
  response.headers.forEach((v, k) => {
    if (k === "set-cookie" || isMiddlewareSetCookieHeader(k)) return;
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
const OMIT_BODY_HEADERS: ReadonlySet<string> = new Set([
  "content-length",
  "content-type",
  "x-middleware-set-cookie",
]);
const OMIT_STATIC_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "content-encoding",
  "content-length",
  "content-range",
  "content-type",
  "x-middleware-set-cookie",
  // Only a page's recorded special error carries it; see markPrerenderSpecialError.
  VINEXT_PRERENDER_SPECIAL_ERROR_HEADER,
]);

// Signal headers an image endpoint error keeps but its image replaces.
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

const ETAG_HEADER: ReadonlySet<string> = new Set(["etag"]);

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
 * Answer a local image source the application served no file for, as
 * Next.js' fetchInternalImage does: the source's error status, a success with
 * a body being no image. A null status is a source that was never routed.
 */
function sendImageSourceError(
  status: number | null,
  send: (status: number, body: string) => void,
): void {
  if (status === null || isImageSourceBodyStatus(status)) {
    send(400, INVALID_IMAGE_SOURCE_MESSAGE);
    return;
  }
  send(internalImageSourceErrorStatus(status), INVALID_INTERNAL_IMAGE_RESPONSE_MESSAGE);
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

/**
 * Install middleware cookies on a Pages handler's `res`, as Next.js does, so
 * its `setHeader("Set-Cookie")` keeps them first and dedupes against them.
 */
function withMiddlewareSetCookies(
  headers: Headers | undefined,
  cookies: readonly string[],
): Headers | undefined {
  if (cookies.length === 0) return headers;
  const seeded = new Headers(headers);
  for (const cookie of cookies) seeded.append("Set-Cookie", cookie);
  return seeded;
}

/** Drop the installed middleware cookies; the pipeline merges them again. */
function stripMiddlewareSetCookies(response: Response, cookies: readonly string[]): Response {
  if (cookies.length === 0) return response;
  const inherited = withMiddlewareSetCookies(undefined, cookies)!;
  const stripped = stripInheritedResponseStageCookies(response, inherited) as Response &
    ResponseWithVinextStreamingMetadata;
  if (stripped === response) return response;
  if (isVinextStreamedHtmlResponse(response)) stripped.__vinextStreamedHtmlResponse = true;
  if (isVinextStreamedApiResponse(response)) stripped.__vinextStreamedApiResponse = true;
  return stripped;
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

/**
 * Give a Node image passthrough Next.js's image Cache-Control instead of the
 * public-file default: a build asset keeps its immutable default, and a public
 * file, whatever its path, is revalidated after `images.minimumCacheTTL`, or
 * after the max-age a direct request for it gets (from middleware or
 * `headers()`, else the public-file default) when that is longer.
 */
function withImageSourceCacheControl(
  headers: Record<string, string>,
  publicFileCacheControl: string | null | undefined,
  config: ImageConfig | undefined,
): Record<string, string> {
  if (publicFileCacheControl === undefined) return headers;
  return {
    ...headers,
    "Cache-Control": sourceImageCacheControl(
      false,
      publicFileCacheControl ?? staticFileCacheControl(false),
      config,
    ),
  };
}

/**
 * The most bytes the image endpoint reads of a source requested with `method`.
 * Next.js requests a source with the endpoint's own method, so one other than
 * GET or HEAD gets the static file's 405 rather than a 413.
 */
function imageSourceReadLimit(method: string | undefined, config?: ImageConfig): number {
  return method === "GET" || method === "HEAD" ? imageSourceLimit(config) : Infinity;
}

/**
 * The file the static cache serves for an image source: past `limit`, or its
 * type from its first bytes, as the image endpoint types every source rather
 * than by its name. Undefined when the cache has no such file.
 */
async function staticImageSource(
  cache: StaticFileCache,
  pathname: string,
  limit: number,
): Promise<{ tooLarge: true } | { tooLarge: false; contentType: string | null } | undefined> {
  const lookupPath = staticCacheLookupPath(pathname);
  const entry = lookupPath === null ? undefined : cache.lookup(lookupPath);
  if (!entry) return undefined;
  const { buffer, headers, path, size } = entry.original;
  // Next.js answers 413 for a source past the limit before typing it
  // (fetchInternalImage in packages/next/src/server/image-optimizer.ts).
  if (size > limit) return { tooLarge: true };
  const label = headers["Content-Type"] ?? null;
  if (buffer) {
    const bytes = buffer.subarray(0, IMAGE_DETECTION_LENGTH);
    return { tooLarge: false, contentType: detectImageContentType(bytes, label, size) };
  }
  const file = await fsp.open(path, "r");
  try {
    const bytes = new Uint8Array(IMAGE_DETECTION_LENGTH);
    // A read can return fewer bytes than asked for before the end of the file.
    let bytesRead = 0;
    while (bytesRead < IMAGE_DETECTION_LENGTH) {
      const read = await file.read(bytes, bytesRead, IMAGE_DETECTION_LENGTH - bytesRead, bytesRead);
      if (read.bytesRead === 0) break;
      bytesRead += read.bytesRead;
    }
    const contentType = detectImageContentType(bytes.subarray(0, bytesRead), label, size);
    return { tooLarge: false, contentType };
  } finally {
    await file.close();
  }
}

/**
 * The image backend a Node server keeps: the one its build's `images.optimizer`
 * creates, inside the entry's require scope so a CommonJS adapter resolves
 * beside the built entry, else the process-wide registration it started with.
 * A `setImageOptimizer` call after startup overrides it, `null` included, so
 * another build started in the same process never reuses or replaces this
 * server's backend. Workers register theirs on the first request instead.
 */
function createServerImageOptimizerGetter(
  entry: { __createConfiguredImageOptimizer?: () => ImageOptimizer | null },
  entryRequire: ServerEntryRequire,
): () => ImageOptimizer | null {
  const configuredOptimizer = runWithServerEntryRequire(entryRequire, () =>
    entry.__createConfiguredImageOptimizer?.(),
  );
  const revision = getImageOptimizerRevision();
  const initialOptimizer = configuredOptimizer ?? getImageOptimizer();
  return () => (getImageOptimizerRevision() === revision ? initialOptimizer : getImageOptimizer());
}

/**
 * Answer an image request for a file in the static cache through the Node
 * optimizer (the configured backend, else the application's `sharp`), as
 * Next.js does. False when there is no optimizer, so the file is served as-is.
 * A public file passes the Cache-Control a direct request gets, or null; a
 * build asset passes undefined.
 */
async function serveNodeOptimizedImage(
  req: IncomingMessage,
  res: ServerResponse,
  imageRequest: Request,
  cache: StaticFileCache,
  sourcePath: string,
  contentType: string,
  publicFileCacheControl: string | null | undefined,
  allowedWidths: number[],
  imageConfig: ImageConfig | undefined,
  optimizerSource: NodeImageOptimizerSource,
  imageCache: NodeImageCache,
): Promise<boolean> {
  // Next.js requests the source with the endpoint's own method, so a method
  // other than GET or HEAD gets the static file's 405, never an image.
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const lookupPath = staticCacheLookupPath(sourcePath);
  const file = lookupPath === null ? undefined : cache.lookup(lookupPath)?.original;
  if (!file) return false;
  const optimizer = await resolveNodeImageOptimizer(optimizerSource);
  if (!optimizer) return false;
  const response = await imageCache.handle(imageRequest, imageConfig, () =>
    optimizeNodeImage(
      imageRequest,
      {
        buffer: file.buffer,
        path: file.path,
        contentType,
        isBuildAsset: publicFileCacheControl === undefined,
        cacheControl: publicFileCacheControl ?? staticFileCacheControl(false),
      },
      optimizer,
      allowedWidths,
      imageConfig,
    ),
  );
  if (imageRequest.signal.aborted) {
    cancelResponseBody(response, imageRequest.signal.reason);
    return true;
  }
  await sendWebResponse(response, req, res, false);
  return true;
}

function isRemoteImageSource(imageUrl: string): boolean {
  return /^https?:\/\//i.test(imageUrl);
}

/**
 * Answer an image request for a remote source images.remotePatterns allows,
 * fetched with the address checks and DNS pinning of Next.js'
 * fetchExternalImage and optimized like a local file.
 */
async function serveNodeRemoteImage(
  req: IncomingMessage,
  res: ServerResponse,
  imageRequest: Request,
  sourceHref: string,
  allowedWidths: number[],
  imageConfig: ImageConfig | undefined,
  optimizerSource: NodeImageOptimizerSource,
  imageCache: NodeImageCache,
): Promise<void> {
  const optimizer = await resolveNodeImageOptimizer(optimizerSource);
  const response = await imageCache.handle(imageRequest, imageConfig, () =>
    handleImageOptimization(
      imageRequest,
      {
        allowRemote: true,
        fetchAsset: async () => {
          try {
            const image = await fetchRemoteImage(sourceHref, {
              dangerouslyAllowLocalIP: imageConfig?.dangerouslyAllowLocalIP === true,
              maximumResponseBody: imageConfig?.maximumResponseBody ?? 50_000_000,
              maximumRedirects: imageConfig?.maximumRedirects ?? 3,
            });
            const headers = new Headers();
            if (image.contentType) headers.set("Content-Type", image.contentType);
            if (image.cacheControl) headers.set("Cache-Control", image.cacheControl);
            return new Response(new Uint8Array(image.buffer), { headers });
          } catch (error) {
            if (error instanceof RemoteImageError) {
              return imageSourceErrorResponse(error.statusCode, error.message);
            }
            console.error("[vinext] Failed to fetch remote image", sourceHref, error);
            return imageSourceErrorResponse(
              500,
              '"url" parameter is valid but upstream response is invalid',
            );
          }
        },
        transformImage: optimizer
          ? (body, options) => optimizer.transformImage(body, options)
          : undefined,
      },
      allowedWidths,
      imageConfig,
    ),
  );
  if (imageRequest.signal.aborted) {
    cancelResponseBody(response, imageRequest.signal.reason);
    return;
  }
  await sendWebResponse(response, req, res, false);
}

/**
 * Answer an image request for a local source the application answered itself
 * with a 2xx body instead of a public file: an external rewrite's proxied
 * response, a route handler's or API route's image, or middleware's own
 * response. Next.js' fetchInternalImage (packages/next/src/server/image-optimizer.ts)
 * runs the whole router for a local source and optimizes whatever 2xx body it
 * answers, read whole up to `images.maximumResponseBody`, with its
 * Content-Type and Cache-Control. A source that fails to read (too large, or
 * empty) goes to `sendError`, with the status Next.js answers.
 */
async function serveNodeInternalImage(
  req: IncomingMessage,
  res: ServerResponse,
  imageRequest: Request,
  sourceResponse: Response,
  allowedWidths: number[],
  imageConfig: ImageConfig | undefined,
  optimizerSource: NodeImageOptimizerSource,
  imageCache: NodeImageCache,
  sendError: (status: number, body: string) => void,
): Promise<void> {
  // Read before the image cache answers, so a cached variant never leaves
  // the source unread and a background revalidation replays these bytes.
  const upstream = await readInternalImageSource(
    sourceResponse,
    imageConfig?.maximumResponseBody ?? 50_000_000,
  );
  if (imageRequest.signal.aborted) return;
  if (upstream instanceof Response) {
    sendError(upstream.status, await upstream.text());
    return;
  }
  const optimizer = await resolveNodeImageOptimizer(optimizerSource);
  const response = await imageCache.handle(imageRequest, imageConfig, () =>
    handleImageOptimization(
      imageRequest,
      {
        fetchAsset: async () => internalImageUpstreamResponse(upstream),
        transformImage: optimizer
          ? (body, options) => optimizer.transformImage(body, options)
          : undefined,
      },
      allowedWidths,
      imageConfig,
    ),
  );
  if (imageRequest.signal.aborted) {
    cancelResponseBody(response, imageRequest.signal.reason);
    return;
  }
  if (response.status >= 400) {
    // Like the endpoint's other errors, keep the staged Content-Type.
    sendError(response.status, await response.text());
    return;
  }
  await sendWebResponse(response, req, res, false);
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
 * Without `generateEtags`, the file has no ETag, as next.config
 * `generateEtags: false` gives `next start`'s static files none.
 */
async function tryServeStatic(
  req: IncomingMessage,
  res: ServerResponse,
  clientDir: string,
  pathname: string,
  compress: boolean,
  generateEtags: boolean,
  cache?: StaticFileCache,
  stagedHeaders?: Record<string, string | string[]>,
  statusCode?: number,
  representationHeaders?: Record<string, string>,
): Promise<boolean> {
  if (pathname === "/") return false;
  // A Cache-Control from middleware or config headers replaces the file's
  // default, as Next.js's `send` only sets one when none is present. Staged
  // names arrive lowercased, so match the default's casing for the spreads.
  const extraHeaders = stagedHeaders && withHeaderName(stagedHeaders, "Cache-Control");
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
      sendStaticMethodNotAllowed(res, extraHeaders);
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
    const fileHeaders = (headers: Record<string, string | string[]>) =>
      generateEtags ? headers : omitHeadersCaseInsensitive(headers, ETAG_HEADER);
    const notModifiedBaseHeaders = fileHeaders(
      encodingAllowed
        ? entry.notModifiedHeaders
        : omitVaryToken(entry.notModifiedHeaders, "Accept-Encoding"),
    );
    const originalHeaders = fileHeaders(
      encodingAllowed
        ? entry.original.headers
        : omitVaryToken(entry.original.headers, "Accept-Encoding"),
    );
    const variantHeaders =
      variant === entry.original ? originalHeaders : fileHeaders(variant.headers);

    const entryEtag = generateEtags ? entry.etag : undefined;
    const validators = extraHeaders
      ? resolveStaticValidators(entryEtag, entry.mtimeMs, extraHeaders)
      : undefined;
    const effectiveEtag = validators ? validators.etag : entryEtag;
    const effectiveMtimeMs = validators ? validators.mtimeMs : entry.mtimeMs;

    const preconditionResult =
      responseStatus === 200
        ? evaluateRequestPreconditions(req, effectiveEtag, effectiveMtimeMs)
        : "proceed";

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

    if (preconditionResult === "not-modified") {
      const notModifiedHeaders = variesByEncoding
        ? mergeVaryHeader({ ...notModifiedBaseHeaders, ...extraHeaders }, "Accept-Encoding")
        : { ...notModifiedBaseHeaders, ...extraHeaders };
      if (selected !== "identity") notModifiedHeaders["Content-Encoding"] = selected;
      res.writeHead(304, notModifiedHeaders);
      res.end();
      return true;
    }

    const range = resolveRequestedRange(
      requestRange,
      ifRange,
      entry.original.size,
      effectiveEtag,
      effectiveMtimeMs,
      responseStatus,
    );

    if (range.kind === "unsatisfiable") {
      res.writeHead(416, {
        ...notModifiedBaseHeaders,
        ...extraHeaders,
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
        ...extraHeaders,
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
      variesByEncoding ? mergeVaryHeader(responseHeaders, "Accept-Encoding") : responseHeaders,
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
    sendStaticMethodNotAllowed(res, extraHeaders);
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
  const etag = generateEtags
    ? (isHashed && etagFromFilenameHash(resolved.path, ext)) ||
      `W/"${resolved.size}-${Math.floor(resolved.mtimeMs / 1000)}"`
    : undefined;
  const baseHeaders: Record<string, string | string[]> = {
    "Content-Type": ct,
    "Cache-Control": cacheControl,
    ...(etag ? { ETag: etag } : {}),
    "Last-Modified": new Date(resolved.mtimeMs).toUTCString(),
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
    responseStatus === 200
      ? evaluateRequestPreconditions(req, effectiveEtag, effectiveMtimeMs)
      : "proceed";

  if (preconditionResult === "precondition-failed") {
    res.writeHead(412, baseHeaders);
    res.end();
    return true;
  }

  if (preconditionResult === "not-modified") {
    const notModifiedBaseHeaders: Record<string, string | string[]> = {
      "Cache-Control": cacheControl,
      ...(etag ? { ETag: etag } : {}),
      "Last-Modified": new Date(resolved.mtimeMs).toUTCString(),
      ...extraHeaders,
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
    effectiveEtag,
    effectiveMtimeMs,
    responseStatus,
  );

  if (range.kind === "unsatisfiable") {
    res.writeHead(416, {
      ...baseHeaders,
      "Content-Range": `bytes */${resolved.size}`,
    });
    res.end();
    return true;
  }

  if (range.kind === "range") {
    const length = range.end - range.start + 1;
    const rangeHeaders = {
      ...baseHeaders,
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
      mergeVaryHeader(
        { ...baseHeaders, ...representationHeaders, "Content-Encoding": encoding },
        "Accept-Encoding",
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
    isCompressible ? mergeVaryHeader(identityHeaders, "Accept-Encoding") : identityHeaders,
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
  etag: string | undefined,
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
  etag: string | undefined,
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
    if (isMiddlewareSetCookieHeader(key)) return;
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
/**
 * Explain why `vinext start` found nothing to serve. A Cloudflare build emits
 * the Worker to `<outDir>/<worker-name>/` beside a `wrangler.json`, which the
 * Node server cannot run: it must run on workerd, so point at the commands that
 * do that instead of asking for a build that already happened.
 */
export function describeMissingBuildOutput(resolvedOutDir: string, outDir: string): string[] {
  let workerConfig: string | undefined;
  try {
    for (const entry of fs.readdirSync(resolvedOutDir, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        fs.existsSync(path.join(resolvedOutDir, entry.name, "wrangler.json"))
      ) {
        workerConfig = path.join(outDir, entry.name, "wrangler.json");
        break;
      }
    }
  } catch {
    // No outDir at all: fall through to the plain message.
  }
  if (!workerConfig) {
    return [`[vinext] No build output found in ${outDir}`, "Run `vite build` first."];
  }
  return [
    `[vinext] ${outDir} holds a Cloudflare Workers build (${workerConfig}).`,
    "`vinext start` runs the Node.js server and cannot serve it. Run the Worker on workerd instead:",
    "  vite preview",
    `  or: wrangler dev --config ${workerConfig}`,
  ];
}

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
    clientDir: explicitClientDir,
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
  const clientDir = explicitClientDir
    ? path.resolve(explicitClientDir)
    : path.join(resolvedOutDir, "client");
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
    for (const line of describeMissingBuildOutput(resolvedOutDir, outDir)) console.error(line);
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
  // Stops the server, lets in-flight requests finish, then settles their
  // waitUntil and after() work, as Next.js's `nextServer.close()` does. The
  // server's own close(callback) waits the same way.
  drainBackgroundWorkOnClose(started.server);
  const close = createProdServerClose(started.server);
  if (!silent) logProdServerStarted(host, started.port, purpose);
  return { ...started, close };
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
 * reach, and drops one they set. Also drops the public Link a page answer
 * carries beside the build's own copy of it.
 */
function markPrerenderSpecialError(
  response: Response,
  marker: PrerenderSpecialErrorMarker | undefined,
): Response {
  const trusted = marker !== undefined && marker.status === response.status;
  // The build stores only the renderer's own Link (VINEXT_PRERENDER_LINK_HEADER,
  // cloudflare/vinext#4596) and never reads the public one. Sending both
  // doubles the page's preload list on the wire: a page at
  // `reactMaxHeadersLength` 10000 then passes undici's 16 KiB response header
  // limit, and the build's fetch fails with UND_ERR_HEADERS_OVERFLOW. Next.js
  // renders in-process with no such limit (export/routes/app-page.ts).
  const duplicatedLink =
    response.headers.has(VINEXT_PRERENDER_LINK_HEADER) && response.headers.has("link");
  if (!trusted && !duplicatedLink && !response.headers.has(VINEXT_PRERENDER_SPECIAL_ERROR_HEADER)) {
    return response;
  }
  const headers = new Headers(response.headers);
  if (duplicatedLink) headers.delete("link");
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

/**
 * Service workers are served below `basePath` whatever the `assetPrefix`, as a
 * worker must be same-origin. The client build writes them to the matching
 * path, so the request pathname is the lookup path. Resolved before the asset
 * prefix, which can strip `basePath` when its pathname matches it.
 */
export function resolveServiceWorkerAssetPath(pathname: string, basePath: string): string | null {
  return pathname.startsWith(`${basePath}/${SERVICE_WORKER_URL_DIR}/`) ? pathname : null;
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
  // next.config `generateEtags: false` gives static files no ETag.
  const generateEtags = readServerGenerateEtags(serverDir);

  // Import the RSC handler. importServerEntryModule uses the bare file://
  // URL so lazy chunks that import the entry back resolve to the same module
  // instance, and only cache-busts when this function runs again after a
  // rebuild to the same path (e.g. across test describe blocks).
  const rscModule = await importServerEntryModule(rscEntryPath, serverDir);
  const rscEntryRequire = createServerEntryRequire(rscEntryPath);
  const getServerImageOptimizer = createServerImageOptimizerGetter(rscModule, rscEntryRequire);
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
  const staticCache = await StaticFileCache.create(clientDir, { basePath: appRouterBasePath });
  // Like `next`, which lists `sharp` as an optional dependency, the app owns it.
  const imageOptimizerSource: NodeImageOptimizerSource = {
    configured: getServerImageOptimizer,
    roots: [serverDir, process.cwd()],
  };
  // Like Next.js' `.next/cache/images`, beside the build output.
  const imageCache = new NodeImageCache(
    path.join(path.dirname(clientDir), "cache", "images"),
    imageConfig?.maximumDiskCacheSize,
  );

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
      remote: { remotePatterns: imageConfig?.remotePatterns, domains: imageConfig?.domains },
    });
    if (!params) {
      sendBadRequest("Bad Request");
      return;
    }
    // The endpoint request middleware and rewrites produced, for the optimizer.
    const imageRequestUrl = new URL(request.url);
    imageRequestUrl.search = signal.search;
    const imageRequest = new Request(imageRequestUrl, {
      headers: signal.requestHeaders ?? request.headers,
      signal: request.signal,
    });
    if (isRemoteImageSource(params.imageUrl)) {
      await serveNodeRemoteImage(
        req,
        res,
        imageRequest,
        params.imageUrl,
        appImageAllowedWidths,
        imageConfig,
        imageOptimizerSource,
        imageCache,
      );
      return;
    }
    // Block SVG and other unsafe content types by checking the file extension
    // of the file actually served, not the `url` text, whose query or hash
    // could carry an image extension. SVG is only allowed when
    // dangerouslyAllowSVG is enabled in next.config.js.
    const sendUnsafeContentType = () => {
      sendBadRequest(IMAGE_TYPE_NOT_ALLOWED_MESSAGE);
    };
    const isSafeSourcePath = (sourcePath: string) =>
      isSafeImageContentType(contentTypeForPath(sourcePath), imageConfig?.dangerouslyAllowSVG);
    const hasStaticFile = (sourcePath: string) => {
      const lookupPath = staticCacheLookupPath(sourcePath);
      return lookupPath !== null && staticCache.lookup(lookupPath) !== undefined;
    };
    // Serve the original image with CSP and security headers
    const imageSecurityHeaders: Record<string, string> = {
      "Content-Security-Policy":
        imageConfig?.contentSecurityPolicy ?? IMAGE_CONTENT_SECURITY_POLICY,
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition":
        imageConfig?.contentDispositionType === "attachment" ? "attachment" : "inline",
    };
    // A public file passes the Cache-Control its pipeline staged, or null; a
    // build asset passes undefined. Past the extension check above, the file's
    // bytes decide the type served, as Next.js types every source.
    const serveSource = async (
      sourcePath: string,
      publicFileCacheControl?: string | null,
    ): Promise<boolean> => {
      const staticSource = await staticImageSource(
        staticCache,
        sourcePath,
        imageSourceReadLimit(req.method, imageConfig),
      );
      if (staticSource === undefined) return false;
      if (staticSource.tooLarge) {
        sendImageError(413, INVALID_INTERNAL_IMAGE_RESPONSE_MESSAGE);
        return true;
      }
      const { contentType } = staticSource;
      if (contentType === null) {
        sendBadRequest(INVALID_IMAGE_SOURCE_MESSAGE);
        return true;
      }
      if (!isSafeImageContentType(contentType, imageConfig?.dangerouslyAllowSVG)) {
        sendUnsafeContentType();
        return true;
      }
      if (
        await serveNodeOptimizedImage(
          req,
          res,
          imageRequest,
          staticCache,
          sourcePath,
          contentType,
          publicFileCacheControl,
          appImageAllowedWidths,
          imageConfig,
          imageOptimizerSource,
          imageCache,
        )
      ) {
        return true;
      }
      return tryServeStatic(
        req,
        res,
        clientDir,
        sourcePath,
        false,
        // Next.js's image optimizer always sends an ETag.
        true,
        staticCache,
        withImageSourceCacheControl(imageSecurityHeaders, publicFileCacheControl, imageConfig),
        undefined,
        { ...IMAGE_REPRESENTATION_HEADERS, "Content-Type": contentType },
      );
    };

    // Serve the source only as an anonymous direct request would receive it.
    // Build assets bypass middleware there too.
    const sourceUrl = new URL(params.imageUrl, request.url);
    let sourcePathname: string | null = null;
    try {
      sourcePathname = normalizePath(normalizePathnameForRouteMatchStrict(sourceUrl.pathname));
    } catch {
      // A malformed source is never served.
    }
    // A file is checked by its name before its bytes. A source the
    // application answers itself (an external rewrite, a route handler such
    // as `/api/og`) names no file, so only its bytes decide, as Next.js
    // types every source by its bytes.
    if (sourcePathname === null && !isSafeSourcePath(params.imageUrl)) {
      sendUnsafeContentType();
      return;
    }
    const assetLookupPath =
      sourcePathname !== null
        ? resolveAppRouterAssetPath(sourcePathname, appAssetPathPrefix, appRouterAssetPrefix)
        : null;
    if (assetLookupPath !== null && hasStaticFile(assetLookupPath)) {
      if (!isSafeSourcePath(sourcePathname ?? params.imageUrl)) {
        sendUnsafeContentType();
        return;
      }
      if (await serveSource(assetLookupPath)) return;
    }

    // Any other source goes through the application pipeline as a GET without
    // the caller's headers, like Next.js' fetchInternalImage, so middleware
    // admits it. A public file that pipeline selects is served from the
    // static cache; any other 2xx body it answers is the source itself.
    let sourceStatus: number | null = null;
    if (sourcePathname !== null) {
      const sourceResponse = await rscHandler(
        new Request(sourceUrl, { signal: request.signal }),
        createNodeExecutionContext(resolveTrustedNodeRevalidateOrigin(req, host, port), {
          middlewareOrigin: resolveNodeMiddlewareOrigin(req, request.url, host, port),
        }),
      );
      const sourceSignal = isImageSourceBodyStatus(sourceResponse.status)
        ? readStaticFileSignal(sourceResponse)
        : null;
      if (
        sourceSignal === null &&
        isImageSourceBodyStatus(sourceResponse.status) &&
        sourceResponse.body !== null &&
        !request.signal.aborted
      ) {
        await serveNodeInternalImage(
          req,
          res,
          imageRequest,
          sourceResponse,
          appImageAllowedWidths,
          imageConfig,
          imageOptimizerSource,
          imageCache,
          sendImageError,
        );
        return;
      }
      cancelResponseBody(sourceResponse, request.signal.reason);
      if (request.signal.aborted) return;
      sourceStatus = sourceResponse.status;
      if (sourceSignal !== null) {
        // Middleware can rewrite the source to a file of another type.
        if (!isSafeSourcePath(staticCacheLookupPath(sourceSignal) ?? sourceSignal)) {
          sendUnsafeContentType();
          return;
        }
        // The signal is the file's URL pathname, which tryServeStatic decodes.
        if (await serveSource(sourceSignal, sourceResponse.headers.get("Cache-Control"))) return;
      }
    }
    sendImageSourceError(sourceStatus, sendImageError);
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
      pathname === "/__vinext/prerender/param-matching" ||
      pathname === "/__vinext/prerender/pages-static-paths" ||
      pathname === VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH ||
      pathname === "/__vinext/prerender/prefetch-hints" ||
      pathname === "/__vinext/prerender/segment-data" ||
      pathname === "/__vinext/prerender/metadata-routes" ||
      // Only the prerender serves it; at runtime it is an ordinary request.
      (pathname === VINEXT_PRERENDER_NOT_FOUND_PATH && process.env.VINEXT_PRERENDER === "1")
    ) {
      const secret = req.headers[VINEXT_PRERENDER_SECRET_HEADER];
      if (!prerenderSecret || secret !== prerenderSecret) {
        // Marked so the build fails on a 404 page it couldn't render, unlike
        // a 403 the page answers itself.
        if (pathname === VINEXT_PRERENDER_NOT_FOUND_PATH) {
          res.setHeader(VINEXT_PRERENDER_RENDER_ERROR_HEADER, "1");
        }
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
      const assetLookupPath =
        resolveServiceWorkerAssetPath(pathname, appRouterBasePath) ??
        resolveAppRouterAssetPath(pathname, appAssetPathPrefix, appRouterAssetPrefix);
      if (assetLookupPath) {
        if (
          await tryServeStatic(
            req,
            res,
            clientDir,
            assetLookupPath,
            compress,
            generateEtags,
            staticCache,
          )
        ) {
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
        (await tryServeStatic(
          req,
          res,
          clientDir,
          clientBuildFile,
          compress,
          generateEtags,
          staticCache,
        ))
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
      const recorded: { marker?: PrerenderSpecialErrorMarker } = {};
      if (purpose === "prerender") {
        ctx.isBuildPrerender = true;
        ctx.recordPrerenderSpecialError = (marker) => {
          recorded.marker = marker;
        };
      }
      const response = await rscHandler(request, ctx);
      if (request.signal.aborted) {
        cancelResponseBody(response, request.signal.reason);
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
          generateEtags,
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
    const receivedAt = getRequestReceivedTime();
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
      receivedAt,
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
  compress: boolean;
  purpose?: ProdServerOptions["purpose"];
};

type PagesServerEntryPageRoute = {
  pattern: string;
  module?: {
    getStaticPaths?: (opts: { locales: string[]; defaultLocale: string }) => Promise<unknown>;
  };
};

function isPagesServerEntryPageRoute(value: unknown): value is PagesServerEntryPageRoute {
  if (!value || typeof value !== "object" || !("pattern" in value)) return false;
  if (typeof value.pattern !== "string") return false;

  if (!("module" in value) || value.module === undefined) return true;
  const pageModule = value.module;
  if (pageModule === null) return true;
  if (typeof pageModule !== "object") return false;

  return !("getStaticPaths" in pageModule) || typeof pageModule.getStaticPaths === "function";
}

function readPagesServerEntryPageRoutes(value: unknown): PagesServerEntryPageRoute[] | undefined {
  return Array.isArray(value) && value.every(isPagesServerEntryPageRoute) ? value : undefined;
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
    compress: false,
  });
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
  // The image endpoint needs the backend before any page renders.
  const getServerImageOptimizer = createServerImageOptimizerGetter(serverEntry, serverEntryRequire);
  const {
    renderPage,
    handleApiRoute: handleApi,
    authorizeOnDemandRevalidate,
    runMiddleware,
    vinextConfig,
    buildId: pagesBuildId,
  } = serverEntry;
  // The entry compiled the config sources at build time; this server matches
  // with its own copy of the matchers, so seed that cache too (#389).
  seedCompiledConfigSources(
    Array.isArray(serverEntry.__precompiledConfigSources)
      ? serverEntry.__precompiledConfigSources
      : null,
  );
  // Like the App Router server, answer the first request for a prerendered
  // route from the build's output instead of rendering it again (#4389).
  const seededRoutes = await runWithServerEntryRequire(serverEntryRequire, () =>
    seedMemoryCacheFromPrerenderFallback(serverDir),
  );
  if (seededRoutes > 0) {
    console.log(
      `[vinext] Seeded ${seededRoutes} pre-rendered route${seededRoutes !== 1 ? "s" : ""} into memory cache`,
    );
  }
  const matchPageRoute =
    typeof serverEntry.matchPageRoute === "function" ? serverEntry.matchPageRoute : undefined;
  const matchApiRoute =
    typeof serverEntry.matchApiRoute === "function" ? serverEntry.matchApiRoute : undefined;
  const ensureInstrumentation =
    typeof serverEntry.__ensureInstrumentation === "function"
      ? () => serverEntry.__ensureInstrumentation()
      : () => undefined;
  const hasMiddleware = serverEntry.hasMiddleware === true;
  const pageRoutes = readPagesServerEntryPageRoutes(serverEntry.pageRoutes);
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
  // next.config `generateEtags: false` gives static files no ETag.
  const generateEtags = readServerGenerateEtags(serverDir);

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
        formats: vinextConfig.images.formats,
        remotePatterns: vinextConfig.images.remotePatterns,
        domains: vinextConfig.images.domains,
        maximumRedirects: vinextConfig.images.maximumRedirects,
        maximumDiskCacheSize: vinextConfig.images.maximumDiskCacheSize,
        localPatterns: vinextConfig.images.localPatterns,
        contentDispositionType: vinextConfig.images.contentDispositionType,
        contentSecurityPolicy: vinextConfig.images.contentSecurityPolicy,
        minimumCacheTTL: vinextConfig.images.minimumCacheTTL,
        maximumResponseBody: vinextConfig.images.maximumResponseBody,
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

  // Build the static file metadata cache at startup (same as App Router).
  const staticCache = await StaticFileCache.create(clientDir, { basePath });
  // Like `next`, which lists `sharp` as an optional dependency, the app owns it.
  const imageOptimizerSource: NodeImageOptimizerSource = {
    configured: getServerImageOptimizer,
    roots: [serverDir, process.cwd()],
  };
  // Like Next.js' `.next/cache/images`, beside the build output.
  const imageCache = new NodeImageCache(
    path.join(path.dirname(clientDir), "cache", "images"),
    pagesImageConfig?.maximumDiskCacheSize,
  );

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    stripNodeRequestUrlFragment(req);
    const receivedAt = getRequestReceivedTime();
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
      receivedAt,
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
      const parsedUrl = new URL(rawUrl, "http://localhost");
      const pattern = parsedUrl.searchParams.get("pattern") ?? "";
      const localesRaw = parsedUrl.searchParams.get("locales");
      const locales: string[] = localesRaw ? JSON.parse(localesRaw) : [];
      const defaultLocale = parsedUrl.searchParams.get("defaultLocale") ?? "";
      const route = pageRoutes?.find((r) => r.pattern === pattern);
      const fn = route?.module?.getStaticPaths;
      if (typeof fn !== "function") {
        res.writeHead(204);
        res.end();
        return;
      }
      try {
        const result = await fn({ locales, defaultLocale });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(staticPathsToJson(result)));
      } catch (e) {
        res.writeHead(500);
        res.end((e as Error).message);
      }
      return;
    }

    // Internal prerender endpoint: what the built _app and _error define, read
    // from the modules this server imported, for the build report.
    if (pathname === VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH) {
      const secret = req.headers[VINEXT_PRERENDER_SECRET_HEADER];
      if (!prerenderSecret || secret !== prerenderSecret) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      if (typeof serverEntry.__pagesBuildInfo !== "function") {
        res.writeHead(404);
        res.end("This page could not be found");
        return;
      }
      try {
        const info = await serverEntry.__pagesBuildInfo();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(info));
      } catch (e) {
        res.writeHead(500);
        res.end((e as Error).message);
      }
      return;
    }

    // Like `next build` prerendering `/404` from `pages/404` or `_error`,
    // render the build's 404 page on its own, never through redirects,
    // middleware, rewrites or a route that would answer a nonexistent path.
    // Only the prerender serves it; at runtime it is an ordinary request.
    if (pathname === VINEXT_PRERENDER_NOT_FOUND_PATH && process.env.VINEXT_PRERENDER === "1") {
      const secret = req.headers[VINEXT_PRERENDER_SECRET_HEADER];
      if (!prerenderSecret || secret !== prerenderSecret) {
        // Marked so the build fails on a 404 page it couldn't render, unlike
        // a 403 the page answers itself.
        res.setHeader(VINEXT_PRERENDER_RENDER_ERROR_HEADER, "1");
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      if (typeof renderPage !== "function") {
        res.writeHead(404);
        res.end("This page could not be found");
        return;
      }
      const { renderPagesPrerenderNotFound } = await import("./pages-prerender-not-found.js");
      const response = await renderPagesPrerenderNotFound(
        new Request(new URL(rawUrl, `http://${resolveHost(req, `${host}:${port}`)}`), {
          headers: filterInternalHeaders(nodeHeadersToWebHeaders(req.headers)),
        }),
        i18nConfig,
        (renderRequest, renderPath) =>
          renderPage(renderRequest, renderPath, ssrManifest, undefined, undefined, {
            notFoundPage: true,
            originalUrl: renderPath,
          }),
      );
      await sendWebResponse(response, req, res, compress);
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
    const pagesAssetLookup =
      resolveServiceWorkerAssetPath(pathname, basePath) ??
      resolveAppRouterAssetPath(pathname, pagesAssetPathPrefix, assetPrefix);
    if (pagesAssetLookup) {
      if (
        await tryServeStatic(
          req,
          res,
          clientDir,
          pagesAssetLookup,
          compress,
          generateEtags,
          staticCache,
        )
      ) {
        return;
      }
    }
    if (req.method === "GET" || req.method === "HEAD") {
      const clientBuildFile = resolveClientBuildFile(rawPagesPathname, basePath, clientBuildFiles);
      if (
        clientBuildFile &&
        (await tryServeStatic(
          req,
          res,
          clientDir,
          clientBuildFile,
          compress,
          generateEtags,
          staticCache,
        ))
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
      // Checked once the Web Request's host is known (below).
      const basePathRootPathname = requestPathname;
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
          isDataReq = true;
          dataNotFoundResponse = buildNextDataNotFoundResponse();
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
      const basePathRootResponse = basePathRootRedirect(
        basePathRootPathname,
        basePath,
        trailingSlash,
        rawQs,
        {
          i18n: i18nConfig,
          hostname: new URL(webRequest.url).hostname,
          skipProxyUrlNormalize,
        },
      );
      if (basePathRootResponse) {
        await sendWebResponse(basePathRootResponse, req, res, compress);
        return;
      }
      const middlewareRequest =
        isDataReq && skipProxyUrlNormalize
          ? new Request(new URL(originalRenderUrl, webRequest.url), webRequest)
          : undefined;
      const middlewareCtx = createNodeExecutionContext(undefined, {
        middlewareOrigin: resolveNodeMiddlewareOrigin(req, webRequest.url, host, port),
      });
      // The prerender server renders filesystem paths for the build. Like
      // Next.js static generation, that runs no middleware; middleware decides
      // at request time which URL serves the prerendered page.
      const runNodeMiddleware: PagesPipelineDeps["runMiddleware"] =
        typeof runMiddleware === "function" && purpose !== "prerender"
          ? (request, _ctx, opts) => runMiddleware(request, middlewareCtx, opts)
          : null;

      // What the pipeline answers an anonymous GET of an image source with:
      // the public file it serves, with the Cache-Control staged for it; its
      // own 2xx response with a body (an external rewrite, an API route, or
      // middleware's response), which Next.js' fetchInternalImage optimizes
      // like a file; the status a direct request receives; or null.
      const resolvePublicImageSource = async (
        sourceUrl: URL,
      ): Promise<
        | { path: string; cacheControl: string | null }
        | { response: Response }
        | { status: number | null }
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
        let source: { path: string; cacheControl: string | null } | null = null;
        const result = await runPagesRequest(
          new Request(new URL(strippedSourcePathname + sourceUrl.search, sourceUrl), {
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
            // A page renders no image, so it answers its status below. An
            // API route runs, as Next.js runs whatever route owns the source.
            renderPage: null,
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
                path: candidate,
                cacheControl: readHeaderCaseInsensitive(stagedHeaders, "cache-control") ?? null,
              };
              // An empty response lets the pipeline apply middleware's status.
              return new Response(null);
            },
          },
        );
        if (result.type === "response") {
          if (
            source === null &&
            isImageSourceBodyStatus(result.response.status) &&
            result.response.body !== null
          ) {
            return { response: result.response };
          }
          cancelResponseBody(result.response);
          if (isImageSourceBodyStatus(result.response.status) && source !== null) return source;
        }
        // The status a direct request receives, such as middleware's denial
        // or a missing page's 404.
        return {
          status: pagesImageSourceStatus(
            result,
            (pathname) => matchPageRoute?.(pathname, webRequest) != null,
          ),
        };
      };

      // ── Delegate steps 3–11 to the shared Pages Router pipeline ──
      const deps: PagesPipelineDeps = {
        assetPrefix,
        basePath,
        trailingSlash,
        skipTrailingSlashRedirect,
        i18nConfig,
        configRedirects,
        configRewrites,
        configHeaders,
        hadBasePath,
        isDataReq,
        isDataRequest,
        hasMiddleware,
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
        renderPage:
          typeof renderPage === "function"
            ? async (
                request: Request,
                resolvedUrl: string,
                options?: PagesRenderOptions,
                stagedHeaders?: Headers,
                middlewareSetCookies: readonly string[] = [],
              ) => {
                // Like Next.js, every render's `res` starts with middleware's
                // cookies, also a forced /404 or /_error. Pages ISR entries
                // never store `res` headers.
                const response = await renderPage(
                  request,
                  resolvedUrl,
                  ssrManifest,
                  // Background ISR work goes to its waitUntil, which a
                  // graceful shutdown waits for.
                  createNodeExecutionContext(),
                  stagedHeaders,
                  {
                    ...options,
                    originalUrl: originalRenderUrl,
                    middlewareSetCookies,
                  },
                  withMiddlewareSetCookies(
                    stagedHeaders?.has("Cache-Control")
                      ? new Headers({ "Cache-Control": stagedHeaders.get("Cache-Control")! })
                      : undefined,
                    middlewareSetCookies,
                  ),
                );
                return stripMiddlewareSetCookies(response, middlewareSetCookies);
              }
            : null,
        handleApi:
          typeof handleApi === "function"
            ? (
                request: Request,
                apiUrl: string,
                _ctx: unknown,
                stagedHeaders: Headers,
                middlewareSetCookies: readonly string[],
              ) => {
                // Next.js writes the routing response headers to `res` before the
                // API route runs, so the handler can read and replace them, and
                // its setHeader("Set-Cookie") keeps middleware's cookies first.
                // A staged Content-Length describes no API body.
                stagedHeaders.delete("Content-Length");
                return handleApi(
                  request,
                  apiUrl,
                  createNodeExecutionContext(),
                  resolveTrustedNodeRevalidateOrigin(req, host, port),
                  "node",
                  stagedHeaders,
                  undefined,
                  middlewareSetCookies,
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
            // The image determines its own representation headers, so a staged
            // Content-Length or Content-Encoding never frames its bytes. As in
            // the App Router endpoint, only an image replaces a staged
            // Content-Type and Content-Encoding, and an error keeps them.
            for (const [name, value] of Object.entries(
              omitHeadersCaseInsensitive(stagedHeaders, OMIT_STATIC_RESPONSE_HEADERS),
            )) {
              res.setHeader(name, value);
            }
            const sendImageError = (status: number, body: string) => {
              for (const [name, value] of Object.entries(stagedHeaders)) {
                if (IMAGE_ERROR_SIGNAL_HEADERS.some((signal) => signal === name.toLowerCase())) {
                  res.setHeader(name, value);
                }
              }
              res.writeHead(status);
              res.end(body);
            };
            const parsedUrl = new URL(resolvedUrl, "http://localhost");
            const params = parseImageParams(
              parsedUrl,
              allowedImageWidths,
              pagesImageConfig?.qualities,
              {
                localPatterns: pagesImageConfig?.localPatterns,
                remote: {
                  remotePatterns: pagesImageConfig?.remotePatterns,
                  domains: pagesImageConfig?.domains,
                },
              },
            );
            if (!params) {
              sendImageError(400, "Bad Request");
              return true;
            }
            if (isRemoteImageSource(params.imageUrl)) {
              await serveNodeRemoteImage(
                req,
                res,
                new Request(new URL(resolvedUrl, webRequest.url), {
                  headers: filesystemRequest.headers,
                  signal: webRequest.signal,
                }),
                params.imageUrl,
                allowedImageWidths,
                pagesImageConfig,
                imageOptimizerSource,
                imageCache,
              );
              return true;
            }
            // Check the extension of the file actually served, not the `url`
            // text, whose query or hash could carry an image extension.
            const sendUnsafeContentType = () => {
              sendImageError(400, IMAGE_TYPE_NOT_ALLOWED_MESSAGE);
            };
            const isSafeSourcePath = (sourcePath: string) =>
              isSafeImageContentType(
                contentTypeForPath(sourcePath),
                pagesImageConfig?.dangerouslyAllowSVG,
              );
            const imageSecurityHeaders: Record<string, string> = {
              "Content-Security-Policy":
                pagesImageConfig?.contentSecurityPolicy ?? IMAGE_CONTENT_SECURITY_POLICY,
              "X-Content-Type-Options": "nosniff",
              "Content-Disposition":
                pagesImageConfig?.contentDispositionType === "attachment" ? "attachment" : "inline",
            };
            // A public file passes the Cache-Control its pipeline staged, or
            // null; a build asset passes undefined. Past the extension check
            // above, the file's bytes decide the type served, as Next.js types
            // every source.
            const serveSource = async (
              sourcePath: string,
              publicFileCacheControl?: string | null,
            ): Promise<boolean> => {
              const staticSource = await staticImageSource(
                staticCache,
                sourcePath,
                imageSourceReadLimit(req.method, pagesImageConfig),
              );
              if (staticSource === undefined) return false;
              if (staticSource.tooLarge) {
                sendImageError(413, INVALID_INTERNAL_IMAGE_RESPONSE_MESSAGE);
                return true;
              }
              const { contentType } = staticSource;
              if (contentType === null) {
                sendImageError(400, INVALID_IMAGE_SOURCE_MESSAGE);
                return true;
              }
              if (!isSafeImageContentType(contentType, pagesImageConfig?.dangerouslyAllowSVG)) {
                sendUnsafeContentType();
                return true;
              }
              if (
                await serveNodeOptimizedImage(
                  req,
                  res,
                  new Request(new URL(resolvedUrl, webRequest.url), {
                    headers: filesystemRequest.headers,
                    signal: webRequest.signal,
                  }),
                  staticCache,
                  sourcePath,
                  contentType,
                  publicFileCacheControl,
                  allowedImageWidths,
                  pagesImageConfig,
                  imageOptimizerSource,
                  imageCache,
                )
              ) {
                return true;
              }
              return tryServeStatic(
                req,
                res,
                clientDir,
                sourcePath,
                false,
                // Next.js's image optimizer always sends an ETag.
                true,
                staticCache,
                withImageSourceCacheControl(
                  imageSecurityHeaders,
                  publicFileCacheControl,
                  pagesImageConfig,
                ),
                undefined,
                { ...IMAGE_REPRESENTATION_HEADERS, "Content-Type": contentType },
              );
            };

            // Serve the source only as an anonymous direct request would
            // receive it. Build assets bypass middleware there too.
            const sourceUrl = new URL(params.imageUrl, webRequest.url);
            let sourcePathname: string | null = null;
            try {
              sourcePathname = normalizePath(
                normalizePathnameForRouteMatchStrict(sourceUrl.pathname),
              );
            } catch {
              // A malformed source is never served.
            }
            // A file is checked by its name before its bytes. A source the
            // application answers itself (an external rewrite, an API route
            // such as `/api/og`) names no file, so only its bytes decide, as
            // Next.js types every source by its bytes.
            if (sourcePathname === null && !isSafeSourcePath(params.imageUrl)) {
              sendUnsafeContentType();
              return true;
            }
            const assetLookupPath =
              sourcePathname !== null
                ? (resolveAppRouterAssetPath(sourcePathname, pagesAssetPathPrefix, assetPrefix) ??
                  resolveClientBuildFile(sourceUrl.pathname, basePath, clientBuildFiles))
                : null;
            const assetLookupKey =
              assetLookupPath === null ? null : staticCacheLookupPath(assetLookupPath);
            if (
              assetLookupPath !== null &&
              assetLookupKey !== null &&
              staticCache.lookup(assetLookupKey) !== undefined
            ) {
              if (!isSafeSourcePath(sourcePathname ?? params.imageUrl)) {
                sendUnsafeContentType();
                return true;
              }
              if (await serveSource(assetLookupPath)) return true;
            }

            // Any other source goes through the pipeline as a GET without the
            // caller's headers, like Next.js' fetchInternalImage, so middleware
            // admits it. A public file that pipeline selects is served from
            // the static cache; any other 2xx body it answers is the source.
            const source =
              sourcePathname !== null ? await resolvePublicImageSource(sourceUrl) : null;
            if (webRequest.signal.aborted) {
              if (source !== null && "response" in source) {
                cancelResponseBody(source.response, webRequest.signal.reason);
              }
              return true;
            }
            if (source !== null && "response" in source) {
              await serveNodeInternalImage(
                req,
                res,
                new Request(new URL(resolvedUrl, webRequest.url), {
                  headers: filesystemRequest.headers,
                  signal: webRequest.signal,
                }),
                source.response,
                allowedImageWidths,
                pagesImageConfig,
                imageOptimizerSource,
                imageCache,
                sendImageError,
              );
              return true;
            }
            if (source !== null && "path" in source) {
              // Middleware can rewrite the source to a file of another type.
              if (!isSafeSourcePath(staticCacheLookupPath(source.path) ?? source.path)) {
                sendUnsafeContentType();
                return true;
              }
              if (await serveSource(source.path, source.cacheControl)) return true;
            }
            sendImageSourceError(
              source !== null && "status" in source ? source.status : null,
              sendImageError,
            );
            return true;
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
            generateEtags,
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
          if (k === "set-cookie" || isMiddlewareSetCookieHeader(k)) return;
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
