/**
 * Prerendering phase for vite build.
 *
 * Classifies every route, renders static and ISR routes to HTML/JSON/RSC files,
 * and writes a `vinext-prerender.json` build index.
 *
 * Two public functions:
 *   prerenderPages()  — Pages Router
 *   prerenderApp()    — App Router
 *
 * Both return a `PrerenderResult` with one entry per route. The caller
 * (cli.ts) can merge these into the build report.
 *
 * Modes:
 *   'default'  — skips SSR routes (served at request time); ISR routes rendered
 *   'export'   — SSR routes are build errors; ISR treated as static (no revalidate)
 */

import path from "pathslash";
import fs from "node:fs";
import { escapePathDelimiters } from "../utils/escape-path-delimiters.js";
import type { Route } from "../routing/pages-router.js";
import { appRouteLayoutStaticParamsGroups, type AppRoute } from "../routing/app-router.js";
import type { ResolvedNextConfig } from "../config/next-config.js";
import { buildPregeneratedConcretePathTable } from "../server/prerender-manifest.js";
import { readPrerenderRenderErrorDetail } from "../server/prerender-render-error.js";
import {
  paramsToJson,
  staticParamsFromJson,
  staticPathsFromJson,
} from "../server/prerender-static-params-json.js";
import { BLOCKED_PAGES } from "vinext/shims/constants";
import {
  classifyAppRouteWithSegments,
  classifyPagesRouteFromBuild,
  definesOwnGetInitialProps,
  getAppRouteRenderEntryPath,
  readPagesBuildInfoFromSource,
} from "./report.js";
import {
  collectAppPageDynamicParamsFalseSegments,
  createDynamicParamsFalseMissingParamError,
  isAppPageRouteAllowedToBlock,
  isAppPageRouteEnsureStaticNavigation,
} from "./app-page-static-eligibility.js";
import { createDynamicOrRuntimeBodyError } from "../server/app-blocking-route-errors.js";
import {
  createEmptyStaticParamsError,
  createIncompleteStaticParamsErrorInStaticRoute,
  createMissingGspErrorInStaticRoute,
  createNonPrerenderableBodyErrorInStaticRoute,
  findMissingStaticParamNames,
} from "../server/app-ensure-static.js";
import { patternToNextFormat } from "../routing/route-validation.js";
import {
  concatUint8Arrays,
  decodeRscEmbeddedChunk,
  RSC_EMBEDDED_BINARY_CHUNK,
  type RscEmbeddedChunk,
} from "../server/app-rsc-embedded-chunks.js";
import { NoOpCacheHandler, setCacheHandler, getCacheHandler } from "vinext/shims/cache-handler";
import { _consumeRequestScopedCacheLife } from "vinext/shims/cache-request-state";
import { runWithHeadersContext, headersContextFromRequest } from "vinext/shims/headers";
import { createValidFileMatcher, findRouteFileWithExts } from "../routing/file-matcher.js";
import {
  interceptionMarkerPatternParam,
  normalizeStaticPathname,
  normalizeStaticPathsEntry,
  patternToNextRoute,
  type StaticPathsEntry,
} from "../routing/route-pattern.js";
import { extractLocaleFromUrl } from "../server/pages-i18n.js";
import { isUnknownRecord } from "../utils/record.js";
import { navigationRuntimeRscBootstrapExpression } from "../server/app-ssr-stream.js";
import { createRscRequestUrl } from "../server/app-rsc-cache-busting.js";
import {
  VINEXT_CACHE_HEADER,
  VINEXT_METADATA_ROUTE_CACHE_HEADER,
  VINEXT_PRERENDER_REWRITTEN_HEADER,
  VINEXT_PRERENDER_METADATA_ROUTES_PATH,
  VINEXT_PRERENDER_PARAM_MATCHING_PATH,
  VINEXT_PRERENDER_NOT_FOUND_PATH,
  VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH,
  VINEXT_PRERENDER_PREFETCH_HINTS_PATH,
  VINEXT_PRERENDER_SEGMENT_DATA_PATH,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
  VINEXT_PRERENDER_SPECIAL_ERROR_HEADER,
  VINEXT_PRERENDER_ROUTE_CACHE_CONTROL_HEADER,
  VINEXT_PRERENDER_ROUTE_PARAMS_HEADER,
  VINEXT_PRERENDER_SECRET_HEADER,
  VINEXT_PRERENDER_SPECULATIVE_HEADER,
} from "../server/headers.js";
import {
  PREFETCH_HINT_SHOULD_ATTEMPT_STATIC_PREFETCH,
  PREFETCH_HINT_SHOULD_ATTEMPT_STATIC_SHELL,
  withUniformPrefetchHints,
  type TreePrefetch,
} from "../server/app-route-tree-prefetch.js";
import {
  encodePrerenderRouteParams,
  serializePrerenderRouteParamsHeader,
  type PrerenderRouteParamsPayload,
} from "../server/prerender-route-params.js";
import {
  prerenderPoolAvailable,
  startPrerenderProdServer,
  startPrerenderServerPool,
  type PrerenderProdServer,
  type PrerenderServerPool,
} from "./prerender-server-pool.js";
import {
  createStaticGenerationRetry,
  resolvePrerenderConcurrency,
  resolvePrerenderPoolSize,
} from "./static-generation-schedule.js";
import { readPrerenderSecret } from "./server-manifest.js";
import { parsePagesBuildInfo, type PagesBuildInfo } from "../server/pages-build-info.js";
import { assertPagesBuildInfoValid, SERVER_PROPS_EXPORT_ERROR } from "./pages-build-validation.js";
import {
  assertNormalizedPagePath,
  getAppRouteOutputPath,
  getOutputPath,
  getPostponedOutputPath,
  getRscOutputPath,
  getSegmentOutputPath,
  getStaticExportSegmentOutputPath,
  getStaticShellRscOutputPath,
  PagePathMismatchError,
} from "../utils/prerender-output-paths.js";
import type {
  PrerenderManifestPostponedShell,
  PrerenderManifestSegments,
} from "../server/prerender-manifest.js";
import { parseSegmentPrefetchHeader } from "../server/app-segment-request-key.js";
import { resolveClientStaleTimeSeconds } from "../utils/cache-control-metadata.js";
import type { MetadataFileRoute } from "../server/metadata-routes.js";
import type { PrerenderableMetadataRoute } from "../server/metadata-route-response.js";
import {
  createAppPprFallbackShells,
  formatAppPprShellState,
  hasAppPprFallbackShellPrelude,
  markAppPprDynamicFallbackShellHtml,
  parseAppPprShellState,
  splitAppPprFallbackShellState,
} from "../server/app-ppr-fallback-shell.js";
import { enterPrerenderPhase } from "./prerender-phase.js";
import {
  collectGeneratedParamNames,
  isParamMatchingFallbackShellAllowed,
  validateParamMatchingParams,
  type ParamMatching,
} from "../server/app-param-matching.js";
import { buildAppRouteCacheValue } from "../server/app-route-handler-response.js";
import {
  readPrerenderCacheLifeHeader,
  readPrerenderCacheTagsHeader,
  readPrerenderLinkHeader,
  resolveRenderedCacheControl,
} from "../server/prerender-cache-life-header.js";
export { readPrerenderSecret } from "./server-manifest.js";

function getErrorMessageWithStack(err: Error): string {
  // Include the full stack trace for sourcemap-aware error reporting during
  // prerender. When Node.js has sourcemaps enabled via process.setSourceMapsEnabled(true)
  // and the server bundle includes sourcemaps, this resolves bundled stack frames to
  // original source files, matching Next.js's enablePrerenderSourceMaps behavior.
  return err.stack || err.message;
}

async function startOptionalPrerenderServerPool(
  outDir: string,
  poolSize: number,
  rscEntryPath?: string,
  serverDir?: string,
  clientDir?: string,
): Promise<PrerenderServerPool | null> {
  try {
    return await startPrerenderServerPool(outDir, poolSize, {
      rscEntryPath,
      serverDir,
      clientDir,
    });
  } catch (e) {
    // The pool is a performance optimization layered over the already-running
    // single prerender server. Startup failure is still before any route has
    // rendered, so degrade; render-time worker failures remain fatal later.
    console.warn(
      `[vinext] prerender render pool failed to start; falling back to single-server render: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
    return null;
  }
}

// A user's generateStaticParams/getStaticPaths threw, surfaced by the prerender
// endpoint as a 500. Distinct from transport/`fetch` failures (a crashed prod
// server, connection reset) so only genuine user-function errors are marked
// fatal to the build. Refs cloudflare/vinext#1982
class PrerenderUserFunctionError extends Error {}

// A generateStaticParams/getStaticPaths result that breaks the route's param
// contract (a non-string single segment, a non-array catch-all, a dot
// segment). Next.js throws from build/static-paths/app.ts validateParams,
// which fails `next build` in every mode, so prerenderApp marks it fatal too.
class InvalidStaticParamsError extends Error {}

// A Pages render or getStaticProps that threw, which fails `next build`. It's
// thrown, so the route's error carries a stack like any other with
// enablePrerenderSourceMaps.
class PrerenderRenderError extends Error {}

// A path's segment data collection failed: the server answered its endpoint
// with something other than its JSON, or with segment keys that can't be
// files. It isn't the page's render turning dynamic, so it fails the path even
// when its render was speculative, as Next.js's prerender rethrows every error
// but a dynamic usage one, segment collection included
// (export/routes/app-page.ts:286-289, v16.4.6).
class PrerenderSegmentDataError extends Error {}

// Next.js's message for a page whose prerender reported an error.
const PRERENDER_RENDER_ERROR_MESSAGE = "Error occurred prerendering page";

/**
 * Headers every page render the build requests from its prerender server
 * starts from. Next.js's export renders a page with a mocked request that has
 * no headers (export/routes/app-page.ts, pages.ts), so no User-Agent: Node's
 * fetch would otherwise send `user-agent: node`, which an `htmlLimitedBots`
 * pattern matching every agent (`.*`) takes for an HTML-limited bot. The
 * build then renders blocking metadata, and a page whose `generateMetadata()`
 * reads request data fails to prerender, where Next.js streams it
 * (export/worker.ts, `serveStreamingMetadata: true`).
 */
export const PRERENDER_PAGE_REQUEST_HEADERS: Readonly<Record<string, string>> = {
  "user-agent": "",
};

/**
 * A page whose prerender reported an error. Given the failure, it prints what
 * Next.js's export worker does: the path's line, then the error the render
 * carried (export/worker.ts:625-641 in 16.4.6).
 */
function prerenderRenderErrorResult(
  route: string,
  failure?: { path: string; headers: Headers },
): PrerenderRouteResult {
  if (failure) {
    const detail = readPrerenderRenderErrorDetail(failure.headers);
    // One write, so a concurrent route's output can't land between the two.
    console.error(
      `${PRERENDER_RENDER_ERROR_MESSAGE} "${failure.path}". Read more: https://nextjs.org/docs/messages/prerender-error` +
        (detail ? `\n${detail}` : ""),
    );
  }
  return { route, status: "error", error: PRERENDER_RENDER_ERROR_MESSAGE, fatal: true };
}

// The 404 page rendered without routing failed, or the prerender server's
// secret gate refused to render it with a 403 marked `1`; the page's own
// errors are marked `not-found`.
function notFoundRenderErrorResult(response: Response): PrerenderRouteResult {
  if (
    response.status !== 403 ||
    response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER) !== "1"
  ) {
    return prerenderRenderErrorResult("/404");
  }
  return {
    route: "/404",
    status: "error",
    error:
      "The prerender server refused to render the 404 page. Its prerender secret is missing or stale; run `vite build` to regenerate it.",
    fatal: true,
  };
}

// The prerender static-params / static-paths endpoints return the real error
// thrown by a user's generateStaticParams/getStaticPaths as `{ error }` in a 500
// body (app-prerender-endpoints.ts). Extract that message. For our JSON envelope
// with a missing/empty/non-string `error`, return a generic message rather than
// echoing the raw `{"error":""}` back; for a non-JSON body, use the raw text.
// Refs cloudflare/vinext#1982
function parsePrerenderEndpointError(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    if (parsed && typeof parsed === "object" && "error" in parsed) {
      return typeof parsed.error === "string" && parsed.error.length > 0
        ? parsed.error
        : "Unknown prerender endpoint error";
    }
  } catch {
    // Non-JSON body — fall through to the raw text.
  }
  return text || "Unknown prerender endpoint error";
}

/**
 * The Pages server's answer at VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH, or
 * undefined when it has none, so pages are classified from their source.
 */
export async function fetchPagesBuildInfo(
  baseUrl: string,
  secretHeaders: Record<string, string>,
): Promise<PagesBuildInfo | undefined> {
  const endpoint = VINEXT_PRERENDER_PAGES_BUILD_INFO_PATH;
  let problem: string;
  try {
    const res = await fetch(`${baseUrl}${endpoint}`, { headers: secretHeaders });
    const text = await res.text();
    if (res.ok) {
      const info = parsePagesBuildInfo(JSON.parse(text));
      if (info) return info;
      problem = "answered with something other than the build info";
    } else {
      // A 500 carries the error a page, _app or _error module threw as it
      // loaded; a 403 or 404, a stale secret or a server without the endpoint.
      problem = `returned ${res.status}${res.status === 500 && text ? `: ${text}` : ""}`;
    }
  } catch (error) {
    problem = `failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  // A module that fails to load fails its page's render too, with its own
  // error; the source still classifies the rest, so this alone doesn't fail
  // the build.
  console.warn(
    `[vinext] Warning: ${endpoint} ${problem}. ` +
      "Pages are classified from their source instead.",
  );
  return undefined;
}

// ─── Public Types ─────────────────────────────────────────────────────────────

export type PrerenderResult = {
  /** One entry per route (including skipped/error routes). */
  routes: PrerenderRouteResult[];
  /** Additional generated files that are not represented as route entries. */
  outputFiles?: string[];
  /**
   * What the built page, `_app` and `_error` modules export, read by the
   * Pages server from the modules it loaded. Absent when it couldn't answer.
   */
  pagesBuildInfo?: PagesBuildInfo;
};

export type PrerenderAppResult = PrerenderResult & {
  /**
   * Whether the not-found render wrote 404.html. An ordinary `app/404` page
   * also records a rendered `/404`, so the routes can't tell.
   */
  notFoundWritten: boolean;
};

export type PrerenderRouteResult =
  | {
      /** The route's file-system pattern, e.g. `/blog/:slug`. */
      route: string;
      status: "rendered";
      outputFiles: string[];
      revalidate: number | false;
      expire?: number;
      /** Client-router reuse bound resolved from the prerender's `cacheLife`. */
      stale?: number;
      /**
       * The concrete prerendered URL path, e.g. `/blog/hello-world`.
       * Only present when the route is dynamic and `path` differs from `route`.
       * Omitted for non-dynamic routes where pattern === path.
       */
      path?: string;
      /**
       * Which router produced this route. Used by cache seeding. `route` is
       * an App Route Handler.
       */
      router: "app" | "pages" | "metadata" | "route";
      /** Response headers that must be replayed with the prerendered artifact. */
      headers?: Record<string, string | string[]>;
      /** Original HTTP status for prerendered route responses. */
      responseStatus?: number;
      /** Pages source returned notFound, distinct from the custom 404 document. */
      notFound?: true;
      /** Original Pages redirect props, including client navigation semantics. */
      redirectProps?: object;
      /** Pages locale rendered for this public pathname. */
      locale?: string;
      /** Cache tags collected while rendering this route. */
      tags?: string[];
      /** Raw app-tree segments used to derive App Route implicit tags. */
      routeSegments?: string[];
      /** Set to true when this is a PPR fallback shell. */
      fallback?: boolean;
      /**
       * Milliseconds this path took to render and write, which the build
       * report prints as Next.js does (export/worker.ts times each page from
       * before its render to after its files are written).
       */
      duration?: number;
      /** Build-time segment prefetch hints (the route's first measured path wins). */
      prefetchHints?: TreePrefetch;
      /** The per-segment prefetch responses written for this path. */
      segments?: PrerenderManifestSegments;
    }
  | {
      route: string;
      status: "skipped";
      reason: "ssr" | "dynamic" | "no-static-params" | "empty-static-params" | "api" | "internal";
      /** Hints measured from a dynamic Cache Components render that is not stored. */
      prefetchHints?: TreePrefetch;
      /**
       * A dynamic Cache Components page's static shell segments, which are
       * stored though the page isn't; `path` names the concrete path.
       */
      segments?: PrerenderManifestSegments;
      path?: string;
      /** The partial page a dynamic Cache Components path's own shell stored. */
      postponedShell?: PrerenderManifestPostponedShell;
    }
  | {
      route: string;
      status: "error";
      error: string;
      /**
       * Set when the error must fail the build in ALL modes (default included),
       * not just `output: 'export'`. Used for a thrown generateStaticParams /
       * getStaticPaths or a render error, which Next.js treats as a fatal build
       * error rather than a silently-skipped route. Refs cloudflare/vinext#1982
       */
      fatal?: true;
    };

/** Called after each route is resolved (rendered, skipped, or error). */
type PrerenderProgressCallback = (update: {
  /** Routes completed so far (rendered + skipped + error). */
  completed: number;
  /** Total routes queued for rendering. */
  total: number;
  /** The route URL that just finished. */
  route: string;
  /** Its final status. */
  status: PrerenderRouteResult["status"];
}) => void;

type PrerenderOptions = {
  /**
   * 'default' — prerender static/ISR routes; skip SSR routes
   * 'export'  — same as default but SSR routes are errors
   */
  mode: "default" | "export";
  /** Output directory for generated HTML/RSC files. */
  outDir: string;
  /**
   * Directory where `vinext-prerender.json` is written.
   * Defaults to `outDir` when omitted.
   * Set this when the manifest should land in a different location than the
   * generated HTML/RSC files (e.g. `dist/server/` while HTML goes to `dist/server/prerendered-routes/`).
   */
  manifestDir?: string;
  /** Resolved next.config.js. */
  config: ResolvedNextConfig;
  /**
   * Maximum number of routes rendered in parallel, in total.
   * Defaults to Next.js's schedule: each render server renders
   * `experimental.staticGenerationMaxConcurrency` routes at once.
   */
  concurrency?: number;
  /**
   * Called after each route finishes rendering.
   * Use this to display a progress bar in the CLI.
   */
  onProgress?: PrerenderProgressCallback;
  /**
   * When true, skip writing `vinext-prerender.json` at the end of this phase.
   * Use this when the caller (e.g. `runPrerender`) will merge results from
   * multiple phases and write a single unified manifest itself.
   */
  skipManifest?: boolean;
  /**
   * Client build output the local prerender server reads client manifests
   * and stylesheets from. Defaults to `<build output>/client`; Nitro writes
   * the client build to its public directory instead.
   */
  clientDir?: string;
};

type PrerenderPagesOptions = {
  /** Discovered page routes (non-API). */
  routes: Route[];
  /** Discovered API routes. */
  apiRoutes: Route[];
  /** Pages directory path. */
  pagesDir: string;
  /**
   * Absolute path to the pre-built Pages Router server bundle
   * (e.g. `dist/server/entry.js`).
   *
   * Required when not passing `_prodServer`. For hybrid builds,
   * `runPrerender` passes a shared `_prodServer` instead.
   */
  pagesBundlePath?: string;
} & PrerenderOptions;

type PrerenderAppOptions = {
  /** Discovered app routes. */
  routes: AppRoute[];
  /** Discovered file-based metadata routes. Used by static export. */
  metadataRoutes?: readonly MetadataFileRoute[];
  /**
   * Absolute path to the pre-built RSC handler bundle (e.g. `dist/server/index.js`).
   */
  rscBundlePath: string;
  /**
   * Root directory for build metadata and sibling server artifacts. Defaults
   * to the RSC entry's directory for compatibility with standalone callers.
   */
  serverDir?: string;
  /**
   * Root of the complete production build passed to the local prerender
   * server. Defaults to the parent of `serverDir` for standalone callers.
   */
  buildOutDir?: string;
  /**
   * Keeps only the ESM of an MDX segment, so its `instant` export decides
   * whether the route may block (utils/mdx-scan.ts `loadMdxEsmReader`).
   * Without one, an MDX segment exports none.
   */
  readMdxEsm?: ((source: string) => string) | null;
  /**
   * The project directory, which a build error names a segment's file
   * relative to, as Next.js names it relative to its `dir`. Defaults to the
   * working directory.
   */
  root?: string;
} & PrerenderOptions;

// ─── Internal option extensions ───────────────────────────────────────────────
// These types extend the public option interfaces with an internal `_prodServer`
// field used by `runPrerender` to share a single prod server across both prerender
// phases in a hybrid build.

/** Health checks are optional so tests can pass a plain in-process server. */
type SharedPrerenderProdServer = Pick<PrerenderProdServer, "port"> &
  Partial<Pick<PrerenderProdServer, "assertHealthy" | "recordRenderError">>;

type PrerenderPagesOptionsInternal = PrerenderPagesOptions & {
  _prodServer?: SharedPrerenderProdServer;
  /**
   * Prerender secret to use when `_prodServer` is provided and `pagesBundlePath`
   * is absent (hybrid builds). Read from `vinext-server.json` by `runPrerender`
   * and passed here so `prerenderPages` does not need to locate the manifest itself.
   */
  _prerenderSecret?: string;
  /**
   * Set by `runPrerender` in hybrid builds whose App Router phase wrote the
   * not-found page to 404.html: the Pages Router's 404 page is then rendered
   * only so its own render error fails the build, and isn't written.
   */
  _appWroteNotFound?: boolean;
};

type PrerenderAppOptionsInternal = PrerenderAppOptions & {
  _prodServer?: SharedPrerenderProdServer;
};

// ─── Concurrency helpers ──────────────────────────────────────────────────────

const RSC_LEGACY_CHUNK_SCRIPT_PREFIX = "self.__VINEXT_RSC_CHUNKS__=self.__VINEXT_RSC_CHUNKS__||[];";
const RSC_LEGACY_DONE_SCRIPT = "self.__VINEXT_RSC_DONE__=true";
// Full literals that createRscEmbedTransform concatenates before the chunk
// argument in packages/vinext/src/server/app-ssr-stream.ts.
const RSC_LEGACY_CHUNK_FULL_PREFIX = `${RSC_LEGACY_CHUNK_SCRIPT_PREFIX}self.__VINEXT_RSC_CHUNKS__.push(`;
const RSC_RUNTIME_BOOTSTRAP_EXPRESSION = navigationRuntimeRscBootstrapExpression();
const RSC_RUNTIME_CHUNK_FULL_PREFIX = `${RSC_RUNTIME_BOOTSTRAP_EXPRESSION}.rsc.push(`;
const RSC_RUNTIME_DONE_SCRIPT = `${RSC_RUNTIME_BOOTSTRAP_EXPRESSION}.done=true`;

/**
 * Reconstruct the RSC payload from a prerender HTML response by parsing the
 * inline bootstrap chunk scripts emitted by createRscEmbedTransform.
 *
 * Returns null when the HTML contains no chunk scripts at all — the caller
 * should fall back to a second handler invocation. This is reachable for a
 * 200 HTML response that never went through createRscEmbedTransform.
 *
 * Throws on partial or malformed embeds (chunks present but no done marker,
 * tampered chunk JSON, etc.) — those are real vinext-internal regressions.
 *
 * Safe regex usage: scriptSafeJsonStringify (used by createRscEmbedTransform)
 * escapes every '<' that begins "</script" (case-insensitive) in the embedded
 * JSON, preventing false </script> matches.
 */
export function extractRscPayloadFromPrerenderedHtml(html: string): Uint8Array | null {
  const scriptPattern = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi;
  const chunks: Uint8Array[] = [];
  let sawDone = false;
  let match: RegExpExecArray | null;

  while ((match = scriptPattern.exec(html)) !== null) {
    const script = (match[1] ?? "").trim().replace(/;$/, "");

    if (
      script === RSC_RUNTIME_DONE_SCRIPT ||
      script === RSC_LEGACY_DONE_SCRIPT ||
      script.endsWith(`;${RSC_RUNTIME_DONE_SCRIPT}`)
    ) {
      sawDone = true;
      continue;
    }

    if (script.startsWith(RSC_RUNTIME_CHUNK_FULL_PREFIX)) {
      chunks.push(
        decodeRscEmbeddedChunk(parseRscChunkPushArgument(script, RSC_RUNTIME_CHUNK_FULL_PREFIX)),
      );
      continue;
    }

    if (script.startsWith(RSC_LEGACY_CHUNK_SCRIPT_PREFIX)) {
      chunks.push(
        decodeRscEmbeddedChunk(parseRscChunkPushArgument(script, RSC_LEGACY_CHUNK_FULL_PREFIX)),
      );
    }
  }

  // No chunks AND no done marker → the response never went through the embed
  // transform. Caller falls back to a second invocation with `RSC: 1`.
  if (chunks.length === 0 && !sawDone) {
    return null;
  }
  if (chunks.length === 0) {
    throw new Error(
      "[vinext] Malformed prerender RSC embed: done marker present without chunk scripts",
    );
  }
  if (!sawDone) {
    throw new Error("[vinext] Malformed prerender RSC embed: missing RSC done marker");
  }

  return concatUint8Arrays(chunks);
}

/**
 * Parse the JSON argument of a single chunk-push script. The script
 * shape is exactly `<prefix>(<safeJsonStringify(chunk)>)` because the writer
 * concatenates those literals — so the body always starts with the full
 * prefix and ends with `)`. JSON.parse on the slice catches any tampering or
 * trailing code.
 */
function parseRscChunkPushArgument(script: string, chunkPrefix: string): RscEmbeddedChunk {
  if (!script.startsWith(chunkPrefix) || !script.endsWith(")")) {
    throw new Error("[vinext] Malformed prerender RSC embed: unexpected chunk script shape");
  }
  const jsonSource = script.slice(chunkPrefix.length, -1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonSource);
  } catch {
    throw new Error("[vinext] Malformed prerender RSC embed: invalid chunk JSON");
  }
  if (typeof parsed === "string") {
    return parsed;
  }
  if (
    Array.isArray(parsed) &&
    parsed.length === 2 &&
    parsed[0] === RSC_EMBEDDED_BINARY_CHUNK &&
    typeof parsed[1] === "string"
  ) {
    return [parsed[0], parsed[1]];
  }
  throw new Error("[vinext] Malformed prerender RSC embed: unsupported chunk payload");
}

/**
 * Run an array of async tasks with bounded concurrency.
 * Results are returned in the same order as `items`.
 */
async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const i = nextIndex++;
      results[i] = await fn(items[i], i);
    }
  }

  if (items.length === 0) return results;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, worker);
  await Promise.all(workers);
  return results;
}

// ─── Helpers (shared with static-export.ts) ───────────────────────────────────

/**
 * Build a URL path from a route pattern and params.
 * "/posts/:id" + { id: "42" } → "/posts/42"
 * "/docs/:slug+" + { slug: ["a", "b"] } → "/docs/a/b"
 *
 * Throws a descriptive error rather than a cryptic `Cannot read properties of
 * undefined` if `params` itself is missing or required keys are absent — the
 * caller (prerenderPages / prerenderApp) catches this and surfaces it as a
 * per-route error result.
 */
export function buildUrlFromParams(
  pattern: string,
  params: Record<string, string | string[]> | undefined | null,
): string {
  if (params === undefined || params === null) {
    throw new Error(
      `[vinext] buildUrlFromParams: params is ${params === null ? "null" : "undefined"} for pattern "${pattern}". ` +
        `Check that getStaticPaths / generateStaticParams returned an object with a "params" key, ` +
        `or pass a string path (see https://nextjs.org/docs/pages/api-reference/functions/get-static-paths).`,
    );
  }

  const parts = pattern.split("/").filter(Boolean);
  const result: string[] = [];

  for (const part of parts) {
    // A marker-prefixed segment, `(.):id`, keeps its marker before the value.
    const markerParam = interceptionMarkerPatternParam(part);
    if (part.endsWith("+") || part.endsWith("*")) {
      const paramName = part.slice(1, -1);
      const value = params[paramName];
      if (Array.isArray(value)) {
        result.push(...value.map((s) => encodeURIComponent(s)));
      } else if (value) {
        result.push(encodeURIComponent(String(value)));
      }
    } else if (markerParam || part.startsWith(":")) {
      const paramName = markerParam?.name ?? part.slice(1);
      const value = params[paramName];
      if (value === undefined || value === null) {
        throw new Error(
          `[vinext] buildUrlFromParams: required param "${paramName}" is missing for pattern "${pattern}". ` +
            `Check that generateStaticParams (or getStaticPaths) returns an object with a "${paramName}" key.`,
        );
      }
      result.push(`${markerParam?.marker ?? ""}${encodeURIComponent(String(value))}`);
    } else {
      result.push(part);
    }
  }

  return "/" + result.join("/");
}

function metadataOutputPath(servedUrl: string): string | null {
  const pathname = servedUrl.split("?", 1)[0];
  if (!pathname || !pathname.startsWith("/")) return null;

  const segments = pathname.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) {
    return null;
  }

  return segments.join("/");
}

function emitStaticMetadataFiles(
  metadataRoutes: readonly MetadataFileRoute[],
  outDir: string,
  basePath = "",
): string[] {
  const outputFiles: string[] = [];
  const outputPrefix = basePath.replace(/^\//, "").replace(/\/$/, "");
  for (const route of metadataRoutes) {
    if (route.isDynamic) continue;

    const outputPath = metadataOutputPath(route.servedUrl);
    // scanMetadataFiles controls servedUrl; this remains defensive against malformed route data.
    if (!outputPath) continue;

    const namespacedOutputPath = outputPrefix ? `${outputPrefix}/${outputPath}` : outputPath;
    const fullPath = path.join(outDir, ...namespacedOutputPath.split("/"));
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.copyFileSync(route.filePath, fullPath);
    outputFiles.push(namespacedOutputPath);
  }
  return outputFiles;
}

/**
 * Resolve a prerender artifact's relative output path under `outDir`, and
 * refuse one that would land outside it. Output paths come from encoded URLs,
 * whose dot segments already fail the build, so this guards the file system
 * itself, as Next.js's incremental cache does before every read and write.
 * Ported from Next.js 16.4.6:
 * packages/next/src/server/lib/incremental-cache/file-system-cache.ts (getFilePath)
 */
export function resolvePrerenderOutputFile(outDir: string, relativePath: string): string {
  const rootDir = path.resolve(outDir);
  const filePath = path.resolve(rootDir, relativePath);
  if (!(filePath.startsWith(rootDir + path.sep) || filePath === rootDir)) {
    throw new Error(`Invalid file path: ${filePath}`);
  }
  return filePath;
}

function emitStatic404Files(outDir: string, html: string, trailingSlash: boolean): string[] {
  const outputFiles = ["404.html"];
  if (trailingSlash) outputFiles.push("404/index.html");

  for (const outputFile of outputFiles) {
    const fullPath = path.join(outDir, ...outputFile.split("/"));
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, html, "utf-8");
  }

  return outputFiles;
}

/** Map of route patterns to generateStaticParams functions (or null/undefined). */
export type StaticParamsMap = Record<
  string,
  | ((opts: {
      params: Record<string, string | string[]>;
      /** The route being built, for a shared layout's key; root param errors name it. */
      route?: string;
    }) => Promise<unknown>)
  | null
  | undefined
>;

/**
 * Next.js fails `output: "export"` on any generateStaticParams call that
 * returns no params (build/static-paths/app.ts callGenerateStaticParams).
 */
function emptyStaticExportParamsError(pattern: string): Error {
  return new Error(
    `Page "${pattern}" returned an empty array from "generateStaticParams()". ` +
      `With "output: export", at least one route must be generated. ` +
      `See more info here: https://nextjs.org/docs/messages/generate-static-params`,
  );
}

/**
 * Resolve the params a route's layouts above its own pattern generate.
 * Handles top-down generateStaticParams resolution for nested dynamic routes.
 *
 * Uses the `staticParamsMap` (pattern → generateStaticParams) exported from
 * the production bundle. As in Next.js, which walks every segment of the
 * route's own loader tree top-down and passes each parent param set to the
 * next generateStaticParams (build/static-paths/app.ts
 * generateRouteStaticParams), every layout of the route contributes, including
 * one at the last dynamic segment when static segments follow it. The layouts
 * at the route's full pattern compose with its page under
 * `staticParamsMap[route.pattern]`, so they're left to the caller. A page or a
 * route group's layout at the same prefix belongs to a sibling route and never
 * supplies params.
 *
 * An App Route handler inherits no layouts: Next.js builds its segments from
 * the route module alone (build/segment-config/app/app-segments.ts
 * collectAppRouteSegments), so it has no parent params. A layout that returns
 * no params passes each parent set through unchanged, as Next.js does outside
 * Cache Components, except under `output: "export"`, where Next.js rejects any
 * generateStaticParams that returns no params (build/static-paths/app.ts
 * callGenerateStaticParams).
 */
export async function resolveParentParams(
  childRoute: AppRoute,
  staticParamsMap: StaticParamsMap,
  options: { staticExport?: boolean } = {},
): Promise<Record<string, string | string[]>[]> {
  type GenerateStaticParamsFn = (opts: {
    params: Record<string, string | string[]>;
    route: string;
  }) => Promise<unknown>;

  if (childRoute.routePath && !childRoute.pagePath) return [];

  const parentSegments: GenerateStaticParamsFn[] = [];
  for (const group of appRouteLayoutStaticParamsGroups(childRoute)) {
    if (group.pattern === childRoute.pattern) continue;
    const fn = staticParamsMap[group.key];
    if (typeof fn === "function") {
      parentSegments.push(fn);
    }
  }

  if (parentSegments.length === 0) return [];

  let currentParams: Record<string, string | string[]>[] = [];

  for (const generateStaticParams of parentSegments) {
    const nextParams: Record<string, string | string[]>[] = [];
    let resolvedThisParent = false;
    // With no parent sets yet (no earlier provider, or every earlier one
    // returned []), Next.js calls the next generateStaticParams once with `{}`
    // (build/static-paths/app.ts generateRouteStaticParams).
    const hasParentSets = currentParams.length > 0;

    for (const parentParams of hasParentSets ? currentParams : [{}]) {
      const results = await generateStaticParams({
        params: parentParams,
        route: childRoute.pattern,
      });
      // `null` is the CF Workers Proxy sentinel: the proxy has no
      // generateStaticParams for this pattern. Skip and let later providers run.
      if (results === null) continue;
      if (!Array.isArray(results)) return [];
      if (options.staticExport && results.length === 0) {
        throw emptyStaticExportParamsError(childRoute.pattern);
      }

      resolvedThisParent = true;
      if (results.length === 0 && hasParentSets) {
        nextParams.push(parentParams);
        continue;
      }
      for (const result of results) {
        nextParams.push({ ...parentParams, ...result });
      }
    }

    if (resolvedThisParent) {
      currentParams = nextParams;
    }
  }

  return currentParams;
}

type DynamicPatternParam = { name: string; optional: boolean; repeat: boolean };

function getDynamicPatternParams(pattern: string): DynamicPatternParam[] {
  return pattern
    .split("/")
    .map((segment) => {
      const markerParam = interceptionMarkerPatternParam(segment);
      return markerParam ? `:${markerParam.name}` : segment;
    })
    .filter((segment) => segment.startsWith(":"))
    .map((segment) => ({
      name: segment.slice(1, segment.endsWith("+") || segment.endsWith("*") ? -1 : undefined),
      optional: segment.endsWith("*"),
      repeat: segment.endsWith("+") || segment.endsWith("*"),
    }));
}

/** The Next.js page path for a route pattern: `/blog/:slug*` → `/blog/[[...slug]]`. */
function patternToNextPage(pattern: string): string {
  return pattern
    .split("/")
    .map((segment) => {
      const markerParam = interceptionMarkerPatternParam(segment);
      if (markerParam) return `${markerParam.marker}[${markerParam.name}]`;
      if (!segment.startsWith(":")) return segment;
      if (segment.endsWith("*")) return `[[...${segment.slice(1, -1)}]]`;
      if (segment.endsWith("+")) return `[...${segment.slice(1, -1)}]`;
      return `[${segment.slice(1)}]`;
    })
    .join("/");
}

export function validateDiscoveredParams(
  value: unknown,
  pattern: string,
  source: "generateStaticParams" | "getStaticPaths",
  options: { partialPrerender?: boolean } = {},
): Record<string, string | string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InvalidStaticParamsError(`${source} must return parameter objects for ${pattern}.`);
  }

  const params = { ...(value as Record<string, unknown>) };
  for (const { name, optional, repeat } of getDynamicPatternParams(pattern)) {
    const hasValue = Object.prototype.hasOwnProperty.call(params, name);
    let paramValue = params[name];
    if (
      optional &&
      hasValue &&
      (paramValue === null || paramValue === undefined || paramValue === false)
    ) {
      paramValue = [];
      params[name] = paramValue;
    }
    // Under partial prerendering the params after a missing one are left to
    // a fallback shell, so Next.js checks only those before it.
    if (!paramValue && options.partialPrerender) break;
    if (repeat ? !Array.isArray(paramValue) : typeof paramValue !== "string") {
      // Next.js's message (build/static-paths/app.ts and pages.ts validateParams).
      throw new InvalidStaticParamsError(
        `A required parameter (${name}) was not provided as ${repeat ? "an array" : "a string"} received ${typeof paramValue} in ${source} for ${patternToNextPage(pattern)}`,
      );
    }
    if (Array.isArray(paramValue) && !paramValue.every((entry) => typeof entry === "string")) {
      throw new InvalidStaticParamsError(
        `Parameter ${name} from ${source} for ${pattern} must be an array of strings.`,
      );
    }
    const values = Array.isArray(paramValue) ? paramValue : [paramValue];
    if (values.some((entry) => entry === "." || entry === "..")) {
      throw new InvalidStaticParamsError(
        `Parameter ${name} from ${source} for ${pattern} must not contain dot path segments.`,
      );
    }
  }
  return params as Record<string, string | string[]>;
}

/**
 * The param sets of an App route that become concrete paths, following
 * Next.js's buildAppStaticPaths (build/static-paths/app.ts). Unless every set
 * names every pathname param (hadAllParamsGenerated), none is prerendered.
 * Otherwise every set is checked against the route's pathname params
 * (validateParams), and, outside a partial prerender, a set with an empty
 * required value is skipped rather than built into a path with an empty
 * segment. An array, including an optional catch-all's empty one, is never
 * empty in that sense. Under `output: "export"` incomplete sets fail the
 * build instead, as Next.js requires every export path to be generated.
 */
export function routeStaticParamSets(
  route: Pick<AppRoute, "pattern">,
  paramSets: readonly unknown[],
  options: {
    ensureStaticNavigation?: boolean;
    partialPrerender?: boolean;
    staticExport?: boolean;
  } = {},
): Record<string, string | string[]>[] {
  const patternParams = getDynamicPatternParams(route.pattern);
  const objects = paramSets.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new InvalidStaticParamsError(
        `generateStaticParams must return parameter objects for ${route.pattern}.`,
      );
    }
    return value;
  });
  const missingParamNames = patternParams
    .filter(({ name }) => objects.some((params) => !(name in params)))
    .map(({ name }) => name);
  if (missingParamNames.length > 0) {
    // Like an export, an `ensureStatic = "navigation"` page has no fallback
    // shell to render the params generateStaticParams leaves out.
    if (options.ensureStaticNavigation && objects.length > 0) {
      throw new InvalidStaticParamsError(
        createIncompleteStaticParamsErrorInStaticRoute(
          patternToNextFormat(route.pattern),
          missingParamNames,
        ).message,
      );
    }
    if (options.staticExport && objects.length > 0) {
      throw new InvalidStaticParamsError(
        `Page "${route.pattern}" returned incomplete params from "generateStaticParams()". With "output: export", every params object must include all dynamic route parameters. Missing: ${missingParamNames.map((name) => `"${name}"`).join(", ")}. See more info here: https://nextjs.org/docs/messages/generate-static-params`,
      );
    }
    // Under partial prerendering Next.js still validates each set up to its
    // first missing param (build/static-paths/app.ts buildAppStaticPaths).
    if (options.partialPrerender) {
      for (const value of objects) {
        validateDiscoveredParams(value, route.pattern, "generateStaticParams", {
          partialPrerender: true,
        });
      }
    }
    return [];
  }

  const materializable: Record<string, string | string[]>[] = [];
  for (const value of objects) {
    const params = validateDiscoveredParams(value, route.pattern, "generateStaticParams", {
      partialPrerender: options.partialPrerender,
    });
    // A set with an empty value (an empty string, or under partial
    // prerendering any falsy one) names no concrete path.
    if (patternParams.some(({ name }) => !params[name])) continue;
    materializable.push(params);
  }
  return materializable;
}

/**
 * Under partial prerendering a route's root params have no fallback shell, so
 * its generateStaticParams must give every root param at least one value.
 * `paramSets` are the sets the route's generators composed, before any is
 * dropped as incomplete; a route without generators passes none.
 *
 * Ported from Next.js: packages/next/src/build/static-paths/app.ts
 * (validateParams, v16.4.6 lines 342-363).
 */
export function createMissingRootParamsError(
  page: string,
  rootParamNames: readonly string[],
  paramSets: readonly Record<string, unknown>[],
): Error | null {
  if (rootParamNames.length === 0) return null;
  if (
    paramSets.length > 0 &&
    rootParamNames.every((name) => paramSets.every((params) => name in params))
  ) {
    return null;
  }
  if (rootParamNames.length === 1) {
    return new Error(
      `A required root parameter (${rootParamNames[0]}) was not provided in generateStaticParams for ${page}, please provide at least one value.`,
    );
  }
  return new Error(
    `Required root params (${rootParamNames.join(", ")}) were not provided in generateStaticParams for ${page}, please provide at least one value for each.`,
  );
}

/**
 * The param sets a route's layouts generate, standing in for the route's own
 * when none of the segments at its full pattern has generateStaticParams.
 * Next.js prerenders none of a route's paths unless every set fills every
 * pathname param (build/static-paths/app.ts hadAllParamsGenerated), so
 * incomplete sets leave the route without static params (`null`). Complete
 * sets still go through routeStaticParamSets.
 */
export function layoutOnlyParamSets(
  route: Pick<AppRoute, "params" | "pattern">,
  parentParamSets: Record<string, string | string[]>[],
): Record<string, string | string[]>[] | null {
  const complete =
    parentParamSets.length > 0 &&
    parentParamSets.every((params) => route.params.every((name) => name in params));
  return complete ? parentParamSets : null;
}

// ─── Pages Router Prerender ───────────────────────────────────────────────────

export function localizePagesPath(
  pathname: string,
  locale: string | undefined,
  i18n: ResolvedNextConfig["i18n"],
): string {
  if (!i18n || !locale) return pathname;
  if (locale === i18n.defaultLocale) {
    // Keep the canonical public URL unless its first segment names a locale:
    // /fr is French home, whereas /en/fr is the English page named fr.
    const firstSegment = pathname.split("/")[1]?.toLowerCase();
    if (!i18n.locales.some((candidate) => candidate.toLowerCase() === firstSegment)) {
      return pathname;
    }
  }
  return pathname === "/" ? `/${locale}` : `/${locale}${pathname}`;
}

/**
 * Run the prerender phase for Pages Router.
 *
 * Rendering is done via HTTP through a locally-spawned production server.
 * Works for both plain Node and Cloudflare Workers builds.
 * Routes are classified by the exports of the modules that server loaded
 * (classifyPagesRouteFromBuild), or their source when it can't answer;
 * getStaticPaths is fetched via a dedicated
 * `/__vinext/prerender/pages-static-paths?pattern=…` endpoint on the server.
 *
 * Returns structured results for every route (rendered, skipped, or error).
 * Writes HTML files to `outDir`. If `manifestDir` is set, writes
 * `vinext-prerender.json` there; otherwise writes it to `outDir`.
 */
export async function prerenderPages({
  routes,
  apiRoutes,
  pagesDir,
  outDir,
  config,
  mode,
  ...options
}: PrerenderPagesOptionsInternal): Promise<PrerenderResult> {
  const pagesBundlePath = options.pagesBundlePath;
  const manifestDir = options.manifestDir ?? outDir;
  const onProgress = options.onProgress;
  const skipManifest = options.skipManifest ?? false;
  const fileMatcher = createValidFileMatcher(config.pageExtensions);
  const results: PrerenderRouteResult[] = [];

  if (!pagesBundlePath && !options._prodServer) {
    throw new Error(
      "[vinext] prerenderPages: either pagesBundlePath or _prodServer must be provided.",
    );
  }

  fs.mkdirSync(outDir, { recursive: true });

  // ── API routes: always skipped ────────────────────────────────────────────
  for (const apiRoute of apiRoutes) {
    results.push({ route: apiRoute.pattern, status: "skipped", reason: "api" });
  }

  const previousHandler = getCacheHandler();
  setCacheHandler(new NoOpCacheHandler());
  const restorePrerenderPhase = enterPrerenderPhase();
  // ownedProdServerHandle: a prod server we started ourselves and must close in finally.
  // When the caller passes options._prodServer we use that and do NOT close it.
  let ownedProdServerHandle = null as PrerenderProdServer | null;
  // Forked render-server pool (declared out here so the finally can close it).
  let renderPool: PrerenderServerPool | null = null;
  const recordRenderError = (err: unknown): void => {
    renderPool?.recordRenderError(err);
    (ownedProdServerHandle ?? options._prodServer)?.recordRenderError?.(err);
  };
  const assertRenderServersHealthy = (): void => {
    renderPool?.assertHealthy();
    (ownedProdServerHandle ?? options._prodServer)?.assertHealthy?.();
  };
  try {
    // Read the prerender secret written at build time by vinext:server-manifest.
    // When _prerenderSecret is provided by the caller (hybrid builds where
    // pagesBundlePath is absent), use it directly. Otherwise derive serverDir
    // from pagesBundlePath and read the manifest from disk.
    let prerenderSecret: string | undefined = options._prerenderSecret;
    if (!prerenderSecret && pagesBundlePath) {
      prerenderSecret = readPrerenderSecret(path.dirname(pagesBundlePath));
    }
    if (!prerenderSecret) {
      console.warn(
        "[vinext] Warning: prerender secret not found. " +
          "/__vinext/prerender/* endpoints will return 403, so dynamic routes will produce no paths " +
          "and the 404 page will fail the build. " +
          "Run `vite build` to regenerate the secret.",
      );
    }

    // Use caller-provided prod server if available; otherwise start our own.
    // Assigned in this function body (not a nested closure) so the finally
    // sees ownedProdServerHandle as possibly set rather than narrowed to null.
    let prodServer: SharedPrerenderProdServer;
    if (options._prodServer) {
      prodServer = options._prodServer;
    } else {
      // pagesBundlePath is guaranteed non-null: the guard above ensures
      // either _prodServer or pagesBundlePath is provided.
      ownedProdServerHandle = await startPrerenderProdServer(
        path.dirname(path.dirname(pagesBundlePath!)),
        {
          serverDir: path.dirname(pagesBundlePath!),
          serverEntryPath: pagesBundlePath,
          clientDir: options.clientDir,
        },
      );
      prodServer = ownedProdServerHandle;
    }

    const baseUrl = `http://127.0.0.1:${prodServer.port}`;
    const secretHeaders: Record<string, string> = prerenderSecret
      ? { [VINEXT_PRERENDER_SECRET_HEADER]: prerenderSecret }
      : {};

    // Next.js classifies pages by the exports of the loaded page, `_app` and
    // `_error` modules, not their source (build/utils.ts isPageStatic), so one
    // re-exported through a path alias, a package or a wrapper counts. The
    // Pages server loaded the built modules, so ask it, once, when the first
    // page needs classifying; when it can't answer, the source is read. An
    // app with nothing to classify asks nothing, and its report reads `_app`
    // and `_error` from their source.
    const customAppFile = findRouteFileWithExts(pagesDir, "_app", fileMatcher);
    const customErrorFile = findRouteFileWithExts(pagesDir, "_error", fileMatcher);
    const pagesBuildInfoRequest: {
      answer: Promise<PagesBuildInfo | undefined> | null;
      classification: Promise<PagesBuildInfo> | null;
    } = { answer: null, classification: null };
    const pagesClassificationInfo = (): Promise<PagesBuildInfo> => {
      pagesBuildInfoRequest.classification ??= (async () => {
        pagesBuildInfoRequest.answer ??= fetchPagesBuildInfo(baseUrl, secretHeaders);
        return (
          (await pagesBuildInfoRequest.answer) ??
          readPagesBuildInfoFromSource(customAppFile, customErrorFile)
        );
      })();
      return pagesBuildInfoRequest.classification;
    };

    // Next.js allows `paths` to be either a list of strings or a list of
    // { params, locale? } objects. The `StaticPathsEntry` type and the
    // `normalizeStaticPathsEntry` helper live in `../routing/route-pattern.ts`
    // — see that file's doc comments for the Next.js references.
    type BundleRoute = {
      pattern: string;
      isDynamic: boolean;
      params: Record<string, string>;
      module: {
        getStaticPaths?: (opts: { locales: string[]; defaultLocale: string }) => Promise<{
          paths: Array<StaticPathsEntry>;
          fallback: unknown;
        }>;
        getStaticProps?: unknown;
        getServerSideProps?: unknown;
      };
      filePath: string;
    };

    // Render servers the per-route fetches are load-balanced across. Starts as
    // the single prerender server (`baseUrl`); when there are enough routes
    // (and we started our own server, i.e. not a hybrid shared server) we fork
    // a pool of production servers below and repoint these ports at them so
    // rendering — which is CPU-bound and otherwise serialized on one core —
    // spreads across cores. getStaticPaths/secret endpoints keep using
    // `baseUrl` (the single prerender server).
    let renderPorts: number[] = [prodServer.port];
    let renderRoundRobin = 0;
    const renderPage = (urlPath: string) => {
      const port = renderPorts[renderRoundRobin++ % renderPorts.length];
      // The manual redirect mode below is needed to export redirects returned
      // by getStaticProps. Avoid confusing the framework's own canonical 308
      // with one of those application redirects by requesting the configured
      // trailing-slash form up front, as Next.js's export worker does.
      const routeRequestPath =
        config.trailingSlash && !urlPath.endsWith("/") ? `${urlPath}/` : urlPath;
      const requestPath =
        config.basePath && routeRequestPath === "/" && !config.trailingSlash
          ? config.basePath
          : `${config.basePath ?? ""}${routeRequestPath}`;
      return fetch(`http://127.0.0.1:${port}${requestPath}`, {
        headers: { ...PRERENDER_PAGE_REQUEST_HEADERS, ...secretHeaders },
        redirect: "manual",
      });
    };

    // Build the bundlePageRoutes list from static file analysis + route info.
    // getStaticPaths is fetched from the prod server via a prerender endpoint.
    const bundlePageRoutes: BundleRoute[] = routes.map((r) => ({
      pattern: r.pattern,
      isDynamic: r.isDynamic ?? false,
      params: {},
      filePath: r.filePath,
      module: {
        getStaticPaths: r.isDynamic
          ? async ({ locales, defaultLocale }: { locales: string[]; defaultLocale: string }) => {
              const search = new URLSearchParams({ pattern: r.pattern });
              if (locales.length > 0) search.set("locales", JSON.stringify(locales));
              if (defaultLocale) search.set("defaultLocale", defaultLocale);
              const res = await fetch(
                `${baseUrl}/__vinext/prerender/pages-static-paths?${search}`,
                { headers: secretHeaders },
              );
              const text = await res.text();
              if (!res.ok) {
                // A 500 carries the real error thrown by the user's getStaticPaths
                // in the JSON body (app-prerender-endpoints.ts). Surface it so the
                // route fails with the genuine message, matching Next.js — rather
                // than swallowing it into a misleading no-static-params skip. Other
                // statuses (e.g. 404 = disabled/stale secret) keep the warn-and-skip
                // behavior. Refs cloudflare/vinext#1982
                if (res.status === 500) {
                  throw new PrerenderUserFunctionError(parsePrerenderEndpointError(text));
                }
                console.warn(
                  `[vinext] Warning: /__vinext/prerender/pages-static-paths returned ${res.status} for ${r.pattern}. ` +
                    `Dynamic paths will be skipped. This may indicate a stale or missing prerender secret.`,
                );
                return { paths: [], fallback: false };
              }
              if (res.status === 204 || text === "null") return { paths: [], fallback: false };
              return staticPathsFromJson(JSON.parse(text)) as {
                paths: Array<StaticPathsEntry>;
                fallback: unknown;
              };
            }
          : undefined,
      },
    }));

    // ── Gather pages to render ──────────────────────────────────────────────
    type PageToRender = {
      route: BundleRoute;
      urlPath: string;
      params: Record<string, string | string[]>;
      revalidate: number | false;
      hasStaticProps: boolean;
      locale?: string;
    };
    const pagesToRender: PageToRender[] = [];

    // `next build` collects every page's data before it renders any, and a
    // page that asks for its data two ways, or a `pages/404` or `pages/500`
    // that depends on the request, fails the build there. The loop below
    // asks for the build info for every page but `/404`, so asking first
    // costs nothing more and covers an app whose only page is `/404`.
    if (bundlePageRoutes.some((route) => !BLOCKED_PAGES.includes(route.pattern))) {
      assertPagesBuildInfoValid(await pagesClassificationInfo());
    }

    for (const route of bundlePageRoutes) {
      // Skip Next.js special pages (_app, _document, _error)
      if (BLOCKED_PAGES.includes(route.pattern)) continue;
      // `/404` is rendered by the dedicated 404 block below. Production serves
      // it with a 404 status, so the generic static-page loop must not treat
      // that non-2xx response as a prerender failure.
      if (route.pattern === "/404") continue;

      const classificationInfo = await pagesClassificationInfo();
      const builtExports = classificationInfo.pages[route.pattern];
      const {
        type,
        revalidate: classifiedRevalidate,
        hasStaticProps = false,
      } = classifyPagesRouteFromBuild(route.filePath, builtExports);
      const effectiveType = type;

      if (effectiveType === "ssr") {
        if (mode === "export") {
          results.push({
            route: route.pattern,
            status: "error",
            // export/routes/pages.ts:50-52
            error: `Error for page ${patternToNextFormat(route.pattern)}: ${SERVER_PROPS_EXPORT_ERROR}`,
          });
        } else {
          results.push({ route: route.pattern, status: "skipped", reason: "ssr" });
        }
        continue;
      }

      // `next build` prerenders only the pages isPageStatic finds static, and
      // the pages with getStaticProps: one whose component has getInitialProps
      // isn't static (build/utils.ts:1092-1095), and an `_app` with its own
      // getInitialProps keeps every page without getStaticProps out of
      // staticPages (build/index.ts:2838-2844). They render on demand. Its
      // static export renders every page instead, getInitialProps included,
      // without a warning (build/index.ts writeFullyStaticExport and
      // export/routes/pages.ts), so `output: 'export'` keeps them.
      if (
        mode === "default" &&
        !hasStaticProps &&
        (classificationInfo.customAppGetInitialProps ||
          (builtExports ? builtExports.getInitialProps : definesOwnGetInitialProps(route.filePath)))
      ) {
        results.push({ route: route.pattern, status: "skipped", reason: "ssr" });
        continue;
      }

      const revalidate: number | false =
        mode === "export"
          ? false
          : typeof classifiedRevalidate === "number"
            ? classifiedRevalidate
            : false;

      if (route.isDynamic) {
        if (typeof route.module.getStaticPaths !== "function") {
          if (mode === "export") {
            results.push({
              route: route.pattern,
              status: "error",
              error: `Dynamic route requires getStaticPaths with output: 'export'`,
            });
          } else {
            results.push({ route: route.pattern, status: "skipped", reason: "no-static-params" });
          }
          continue;
        }

        // A throwing getStaticPaths (surfaced as a 500 by the proxy above)
        // becomes a per-route 'error' with the real message instead of crashing
        // the whole prerender, matching Next.js. Refs cloudflare/vinext#1982
        let pathsResult: { paths?: Array<StaticPathsEntry>; fallback?: unknown } | undefined;
        try {
          pathsResult = await route.module.getStaticPaths({
            locales: [...(config.i18n?.locales ?? [])],
            defaultLocale: config.i18n?.defaultLocale ?? "",
          });
        } catch (e) {
          recordRenderError(e);
          results.push({
            route: route.pattern,
            status: "error",
            error: `Failed to call getStaticPaths(): ${(e as Error).message}`,
            // Only a thrown user getStaticPaths (a 500 from the endpoint) is fatal
            // to the build; transport/fetch failures stay non-fatal. #1982
            ...(e instanceof PrerenderUserFunctionError ? { fatal: true as const } : {}),
          });
          continue;
        }
        const fallback = pathsResult?.fallback ?? false;

        if (mode === "export" && fallback !== false) {
          results.push({
            route: route.pattern,
            status: "error",
            error: `getStaticPaths must return fallback: false with output: 'export' (got: ${JSON.stringify(fallback)})`,
          });
          continue;
        }

        // `paths` may be `Array<string | { params, locale? }>` — normalize
        // each entry into a params object via the shared helper, surfacing any
        // per-entry problem as a per-route error result instead of crashing
        // the whole prerender.
        const paths: Array<StaticPathsEntry> = pathsResult?.paths ?? [];
        let entryError: string | null = null;
        let entryFatal = false;
        const seenPaths = new Set<string>();
        for (const item of paths) {
          let locale = config.i18n?.defaultLocale;
          let pathEntry = item;
          if (config.i18n && typeof item === "string") {
            const localized = extractLocaleFromUrl(item, config.i18n);
            locale = localized.locale;
            pathEntry = localized.url;
          } else if (item && typeof item === "object" && item.locale !== undefined) {
            locale = item.locale;
          }
          try {
            // A string path is already encoded, so `%2E%2E` is a `..` segment
            // too. Next.js fails the build on one even when it matches no route.
            // Like its escapePathDelimiters, a decoded `/`, `\`, `#` or `?`
            // stays in its segment: a decoded `\` is a separator on Windows.
            // Ported from Next.js 16.4.6: packages/next/src/build/static-paths/pages.ts
            if (typeof pathEntry === "string") {
              assertNormalizedPagePath(
                normalizeStaticPathname(pathEntry)
                  .split("/")
                  // A malformed escape throws, failing the build as in Next.js.
                  .map((segment) => escapePathDelimiters(decodeURIComponent(segment), true))
                  .join("/"),
              );
            }
            const normalized = normalizeStaticPathsEntry(pathEntry, route.pattern);
            if ("error" in normalized) throw new Error(normalized.error);
            if (locale !== undefined && !config.i18n?.locales.includes(locale)) {
              throw new Error(
                `Invalid locale returned from getStaticPaths for ${route.pattern}: ${locale}`,
              );
            }
            const { params } = normalized;
            const urlPath = localizePagesPath(
              buildUrlFromParams(route.pattern, params),
              locale,
              config.i18n,
            );
            // A `.` or `..` param resolves this page to another path, and `..`
            // can climb out of the output directory. Next.js's normalizePagePath
            // fails the build on it.
            assertNormalizedPagePath(urlPath);
            if (!seenPaths.has(urlPath)) {
              seenPaths.add(urlPath);
              pagesToRender.push({ route, urlPath, params, revalidate, hasStaticProps, locale });
            }
          } catch (e) {
            entryError = (e as Error).message;
            // A string path Next.js can't decode fails `next build` too.
            entryFatal = e instanceof PagePathMismatchError || e instanceof URIError;
            break;
          }
        }
        if (entryError) {
          results.push({
            route: route.pattern,
            status: "error",
            error: entryError,
            ...(entryFatal ? { fatal: true as const } : {}),
          });
          continue;
        }
      } else {
        for (const locale of config.i18n?.locales ?? [undefined]) {
          pagesToRender.push({
            route,
            urlPath: localizePagesPath(route.pattern, locale, config.i18n),
            params: {},
            revalidate,
            hasStaticProps,
            locale,
          });
        }
      }
    }

    // ── Spread rendering across a pool of production servers ──────────────
    // Only when we own the server (not a hybrid shared server) and there are
    // enough routes to outweigh the fork/startup cost. The main thread keeps
    // doing the per-route fetch + file write; the forked servers do the
    // CPU-bound rendering on their own cores.
    if (!options._prodServer && pagesBundlePath && prerenderPoolAvailable()) {
      const poolSize = resolvePrerenderPoolSize(
        pagesToRender.length,
        config.staticGeneration,
        options.concurrency,
      );
      if (poolSize > 1) {
        const poolOutDir = path.dirname(path.dirname(pagesBundlePath));
        renderPool = await startOptionalPrerenderServerPool(
          poolOutDir,
          poolSize,
          undefined,
          path.dirname(pagesBundlePath),
          options.clientDir,
        );
        if (renderPool) renderPorts = renderPool.ports;
      }
    }

    // ── Render each page ──────────────────────────────────────────────────
    // Each render server takes `staticGenerationMaxConcurrency` routes at a
    // time, as a Next.js static worker does (export/worker.ts), and a failed
    // route is attempted `staticGenerationRetryCount` times.
    let completed = 0;
    const retryPageRoute = createStaticGenerationRetry<PageToRender, PrerenderRouteResult>({
      maxAttempts: config.staticGeneration.retryCount,
      label: ({ route, urlPath }) =>
        route.pattern !== urlPath ? `${route.pattern}: ${urlPath}` : urlPath,
      onResult: ({ urlPath }, result) => {
        onProgress?.({
          completed: ++completed,
          total: pagesToRender.length,
          route: urlPath,
          status: result.status,
        });
      },
    });
    const pageResults = await runWithConcurrency(
      pagesToRender,
      resolvePrerenderConcurrency(renderPorts.length, config.staticGeneration, options.concurrency),
      retryPageRoute(async ({ route, urlPath, revalidate, hasStaticProps, locale }) => {
        let result: PrerenderRouteResult;
        // Next.js's export worker times each page from before its render to
        // after its files are written (export/worker.ts, `Date.now() - start`).
        const start = Date.now();
        try {
          const response = await renderPage(urlPath);
          // Only the page render for this exact URL confirms "0". Rewrites to other
          // pages, files, API routes, or proxies may be request-conditional, so
          // leave those paths to runtime rather than freezing the build result.
          if (
            mode === "default" &&
            response.headers.get(VINEXT_PRERENDER_REWRITTEN_HEADER) !== "0"
          ) {
            void response.body?.cancel().catch(() => {});
            const skipped: PrerenderRouteResult = {
              route: route.pattern,
              status: "skipped",
              reason: "dynamic",
            };
            return skipped;
          }
          if (response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER) === "1") {
            void response.body?.cancel().catch(() => {});
            throw new PrerenderRenderError(PRERENDER_RENDER_ERROR_MESSAGE);
          }
          const contentType = response.headers.get("content-type");
          // getStaticProps terminal responses carry the framework's MISS marker.
          // A config/_app early response must not become a snapshot.
          const isStaticPropsResponse =
            mode === "default" &&
            hasStaticProps &&
            response.headers.get(VINEXT_CACHE_HEADER) === "MISS";
          const notFound = isStaticPropsResponse && response.status === 404;
          const redirect =
            isStaticPropsResponse && [301, 302, 303, 307, 308].includes(response.status);
          // A custom `/500` answers with status 500, like Next.js, but is still
          // a rendered page. A marked render error means `/500` itself failed.
          const renderedOk =
            response.ok ||
            (route.pattern === "/500" &&
              response.status === 500 &&
              response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER) !== "1");
          let redirectProps: object | undefined;
          if (redirect) {
            const props: unknown = await response.json();
            if (
              !isUnknownRecord(props) ||
              !isUnknownRecord(props.pageProps) ||
              typeof props.pageProps.__N_REDIRECT !== "string" ||
              props.pageProps.__N_REDIRECT_STATUS !== response.status ||
              (props.pageProps.__N_REDIRECT_BASE_PATH !== undefined &&
                typeof props.pageProps.__N_REDIRECT_BASE_PATH !== "boolean")
            ) {
              throw new Error(`Invalid prerendered Pages redirect props for ${urlPath}`);
            }
            redirectProps = props;
          }
          const outputFiles: string[] = [];
          const htmlOutputPath = getOutputPath(
            urlPath,
            config.trailingSlash,
            mode === "export" ? config.basePath : "",
          );
          const htmlFullPath = resolvePrerenderOutputFile(outDir, htmlOutputPath);

          if (response.status >= 300 && response.status < 400) {
            // getStaticProps returned a redirect — emit a meta-refresh HTML page
            // so the static export can represent the redirect without a server.
            const dest = response.headers.get("location") ?? "/";
            const escapedDest = dest
              .replace(/&/g, "&amp;")
              .replace(/"/g, "&quot;")
              .replace(/</g, "&lt;")
              .replace(/>/g, "&gt;");
            const html = `<!DOCTYPE html><html><head><meta http-equiv="refresh" content="0;url=${escapedDest}" /></head><body></body></html>`;
            fs.mkdirSync(path.dirname(htmlFullPath), { recursive: true });
            fs.writeFileSync(htmlFullPath, html, "utf-8");
            outputFiles.push(htmlOutputPath);
          } else {
            if (!renderedOk && !notFound) {
              throw new Error(`renderPage returned ${response.status} for ${urlPath}`);
            }
            const html = await response.text();
            fs.mkdirSync(path.dirname(htmlFullPath), { recursive: true });
            fs.writeFileSync(htmlFullPath, html, "utf-8");
            outputFiles.push(htmlOutputPath);
          }

          // A getStaticProps render reports the revalidate it returned; no
          // report means `false`. Other responses keep the source classification.
          const renderedRevalidate = isStaticPropsResponse
            ? (readPrerenderCacheLifeHeader(response.headers)?.revalidate ?? false)
            : revalidate;

          result = {
            route: route.pattern,
            status: "rendered",
            outputFiles,
            revalidate: renderedRevalidate,
            // Pages Router cache metadata comes only from getStaticProps.revalidate;
            // Next.js applies expireTime as the fallback when no route expire exists.
            ...(typeof renderedRevalidate === "number" ? { expire: config.expireTime } : {}),
            router: "pages",
            ...(urlPath !== route.pattern ? { path: urlPath } : {}),
            ...(locale ? { locale } : {}),
            ...(renderedOk ? { responseStatus: response.status } : {}),
            ...(renderedOk && contentType ? { headers: { "content-type": contentType } } : {}),
            ...(notFound ? { notFound: true, responseStatus: 404 } : {}),
            ...(redirect
              ? {
                  responseStatus: response.status,
                  redirectProps,
                  headers: { location: response.headers.get("location") ?? "/" },
                }
              : {}),
            duration: Date.now() - start,
          };
        } catch (e) {
          recordRenderError(e);
          const err = e as Error;
          result = {
            route: route.pattern,
            status: "error",
            error: config.enablePrerenderSourceMaps ? getErrorMessageWithStack(err) : err.message,
            ...(e instanceof PrerenderRenderError ? { fatal: true as const } : {}),
          };
        }
        return result;
      }),
    );
    results.push(...pageResults);

    // A worker that crashed mid-render makes its routes fail with connection
    // errors that are otherwise recorded as non-fatal — fail the build loudly
    // instead of shipping partial output.
    assertRenderServersHealthy();

    // ── Render 404 page ───────────────────────────────────────────────────
    const hasCustom404 = findRouteFileWithExts(pagesDir, "404", fileMatcher) !== null;
    const hasErrorPage = findRouteFileWithExts(pagesDir, "_error", fileMatcher) !== null;
    // Like `next build`, which prerenders `/404` from `pages/404` or `_error`
    // on its own, the prerender endpoint renders it without routing, so no
    // route, redirect, middleware or rewrite can answer for it (a root
    // `[slug]` page that would accept the path, or a rewrite of every path).
    // `router=pages` selects it over the App Router's not-found page in a
    // hybrid build. Every server shape answers it: the Node Pages server, a
    // Worker's request stage and a hybrid build's App handler.
    // Ported from Next.js 16.4.6: packages/next/src/build/index.ts and
    // packages/next/src/export/index.ts
    //
    // `next build` exports that static 404 only while no `_app` getInitialProps
    // can wrap it and no `_error` that isn't static renders it in place of a
    // `pages/404` (build/index.ts:3079-3082 `useStaticPages404`); otherwise
    // it renders on demand. Its static export always writes 404.html
    // (export/index.ts:568-583).
    const useStaticPages404 =
      mode === "export" ||
      (!hasCustom404 && !hasErrorPage) ||
      (customAppFile === null && (customErrorFile === null || hasCustom404)) ||
      (await pagesClassificationInfo().then(
        (info) => !info.customAppGetInitialProps && (!info.nonStaticErrorPage || hasCustom404),
      ));
    for (const locale of config.i18n?.locales ?? [undefined]) {
      if (!hasCustom404 && !hasErrorPage) break;
      if (!useStaticPages404) break;
      try {
        const search = new URLSearchParams({ router: "pages" });
        if (locale) search.set("locale", locale);
        const port = renderPorts[renderRoundRobin++ % renderPorts.length];
        const notFoundRes = await fetch(
          `http://127.0.0.1:${port}${VINEXT_PRERENDER_NOT_FOUND_PATH}?${search}`,
          { headers: secretHeaders, redirect: "manual" },
        );
        // Rendered without routing, any error is the 404 page's own, including
        // the marked 403 of a build missing its prerender secret. Unmarked, any
        // other status is one the page answered itself.
        if (notFoundRes.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER) !== null) {
          void notFoundRes.body?.cancel().catch(() => {});
          results.push(notFoundRenderErrorResult(notFoundRes));
          continue;
        }
        // In a hybrid build `next build` still prerenders the Pages Router's
        // `/404`, so its error fails the build above, but its export writes the
        // App Router's not-found page to 404.html over it, which the App Router
        // phase already wrote.
        // Ported from Next.js 16.4.6: packages/next/src/build/index.ts
        // (moveExportedAppNotFoundTo404)
        if (options._appWroteNotFound) {
          void notFoundRes.body?.cancel().catch(() => {});
          continue;
        }
        const contentType = notFoundRes.headers.get("content-type") ?? "";
        if (notFoundRes.status === 404 && contentType.includes("text/html")) {
          const html404 = await notFoundRes.text();
          const pathname = localizePagesPath("/404", locale, config.i18n);
          let outputFiles: string[];
          if (pathname === "/404") {
            outputFiles = emitStatic404Files(outDir, html404, config.trailingSlash);
          } else {
            const outputPath = getOutputPath(pathname, config.trailingSlash);
            const fullPath = resolvePrerenderOutputFile(outDir, outputPath);
            fs.mkdirSync(path.dirname(fullPath), { recursive: true });
            fs.writeFileSync(fullPath, html404, "utf8");
            outputFiles = [outputPath];
          }
          results.push({
            route: "/404",
            status: "rendered",
            outputFiles,
            revalidate: false,
            router: "pages",
            headers: { "content-type": contentType },
            ...(pathname !== "/404" ? { path: pathname } : {}),
            ...(locale ? { locale } : {}),
          });
        }
      } catch (e) {
        // No custom 404. When the render-worker pool is active, a transport
        // failure here is still captured by assertHealthy() below so a crashed
        // worker cannot silently skip an existing custom 404.
        recordRenderError(e);
      }
    }
    // Close the workers before the final check, so one that exited on its own
    // after the last response, before its exit was observed, still fails the
    // build. A shared server is checked after close by its owner.
    await renderPool?.close();
    await ownedProdServerHandle?.close();
    assertRenderServersHealthy();

    // ── Write vinext-prerender.json ───────────────────────────────────────────
    if (!skipManifest)
      writePrerenderIndex(results, manifestDir, {
        buildId: config.buildId,
        trailingSlash: config.trailingSlash,
      });

    const pagesBuildInfo = (await pagesBuildInfoRequest.answer) ?? undefined;
    return pagesBuildInfo ? { routes: results, pagesBuildInfo } : { routes: results };
  } finally {
    try {
      if (renderPool) await renderPool.close();
      setCacheHandler(previousHandler);
      if (ownedProdServerHandle) await ownedProdServerHandle.close();
    } finally {
      restorePrerenderPhase();
    }
  }
}

/**
 * Run the prerender phase for App Router.
 *
 * Starts a local production server and fetches every static/ISR route via HTTP.
 * Works for both plain Node and Cloudflare Workers builds — the CF Workers bundle
 * (`dist/server/index.js`) is a standard Node-compatible server entry, so no
 * wrangler/miniflare is needed. Writes HTML files, Flight payloads, and
 * `vinext-prerender.json` to `outDir`.
 *
 * If the bundle does not exist, an error is thrown directing the user to run
 * `vite build` first.
 *
 * Speculative static rendering: routes classified as 'unknown' (no explicit
 * config, non-dynamic URL) are attempted with an empty headers/cookies context.
 * If they succeed, they are marked as rendered. If they throw a DynamicUsageError
 * or fail, they are marked as skipped with reason 'dynamic'.
 */
export async function prerenderApp({
  routes,
  metadataRoutes = [],
  outDir,
  config,
  mode,
  rscBundlePath,
  serverDir = path.dirname(rscBundlePath),
  buildOutDir = path.dirname(serverDir),
  root = process.cwd(),
  ...options
}: PrerenderAppOptionsInternal): Promise<PrerenderAppResult> {
  const manifestDir = options.manifestDir ?? outDir;
  const onProgress = options.onProgress;
  const skipManifest = options.skipManifest ?? false;
  const results: PrerenderRouteResult[] = [];

  fs.mkdirSync(outDir, { recursive: true });

  const previousHandler = getCacheHandler();
  setCacheHandler(new NoOpCacheHandler());
  // VINEXT_PRERENDER=1 tells the prod server to skip instrumentation.register()
  // and enable prerender-only endpoints (/__vinext/prerender/*), while
  // NEXT_PHASE matches Next's static-worker contract for application code.
  // The scope is nest-safe because run-prerender.ts also enters it around a
  // shared hybrid server.
  const restorePrerenderPhase = enterPrerenderPhase();

  let rscHandler: (request: Request) => Promise<Response>;
  let staticParamsMap: StaticParamsMap = {};
  // Set for each route before its generators run (the route loop is
  // sequential): under Cache Components, Next.js fails an App Page whose
  // generateStaticParams, its own or a layout's, returns no params
  // (build/static-paths/app.ts:794-813, v16.4.6). A Route Handler has no
  // partial prerendering, so it may return none.
  let rejectEmptyStaticParams = false;
  // ownedProdServer: a prod server we started ourselves and must close in finally.
  // When the caller passes options._prodServer we use that and do NOT close it.
  let ownedProdServerHandle = null as PrerenderProdServer | null;
  // Forked render-server pool (declared out here so the finally can close it).
  let renderPool: PrerenderServerPool | null = null;
  const recordRenderError = (err: unknown): void => {
    renderPool?.recordRenderError(err);
    (ownedProdServerHandle ?? options._prodServer)?.recordRenderError?.(err);
  };
  const assertRenderServersHealthy = (): void => {
    renderPool?.assertHealthy();
    (ownedProdServerHandle ?? options._prodServer)?.assertHealthy?.();
  };
  // Render servers the per-route fetches are load-balanced across. Starts as the
  // single prerender server; repointed at the forked pool below for large apps.
  let renderPorts: number[] = [];
  let renderRoundRobin = 0;

  try {
    // Start a local prod server and fetch via HTTP.
    // This works for both plain Node and Cloudflare Workers builds — the CF
    // Workers bundle outputs dist/server/index.js which is a standard Node
    // server entry. No wrangler/miniflare needed.

    // Read the prerender secret written at build time by vinext:server-manifest.
    const prerenderSecret = readPrerenderSecret(serverDir);
    if (!prerenderSecret) {
      console.warn(
        "[vinext] Warning: prerender secret not found. " +
          "/__vinext/prerender/* endpoints will return 403, so generateStaticParams will not be called " +
          "and the 404 page will fail the build. " +
          "Run `vite build` to regenerate the secret.",
      );
    }

    // Use caller-provided prod server if available; otherwise start our own.
    // Assigned in this function body (not a nested closure) so the finally
    // sees ownedProdServerHandle as possibly set rather than narrowed to null.
    let prodServer: SharedPrerenderProdServer;
    if (options._prodServer) {
      prodServer = options._prodServer;
    } else {
      ownedProdServerHandle = await startPrerenderProdServer(buildOutDir, {
        rscEntryPath: rscBundlePath,
        serverDir,
        clientDir: options.clientDir,
      });
      prodServer = ownedProdServerHandle;
    }

    const baseUrl = `http://127.0.0.1:${prodServer.port}`;
    renderPorts = [prodServer.port];
    const secretHeaders: Record<string, string> = prerenderSecret
      ? { [VINEXT_PRERENDER_SECRET_HEADER]: prerenderSecret }
      : {};

    rscHandler = async (req: Request) => {
      // Forward the request to a prod server (round-robin across the render
      // pool when one was forked; otherwise the single prerender server).
      // `redirect: "manual"` ensures pages that call `redirect()` surface as
      // their original 3xx response — otherwise fetch follows the Location
      // header server-side, the prerender harness sees a 200 for the
      // destination page, and that destination HTML gets written under the
      // redirecting route's filename. At runtime the prod server then serves
      // the cached HTML with status 200 instead of emitting a 307 for the
      // document load. Mirrors the pages-prerender `renderPage` helper above.
      // See: https://github.com/cloudflare/vinext/issues/1530
      const parsed = new URL(req.url);
      const port = renderPorts[renderRoundRobin++ % renderPorts.length];
      const url = `http://127.0.0.1:${port}${parsed.pathname}${parsed.search}`;
      // Buffered: Node's fetch refuses a stream body without `duplex: "half"`,
      // and the prefetch-hints POST carries the page's Flight payload.
      const body =
        req.method !== "GET" && req.method !== "HEAD" ? await req.arrayBuffer() : undefined;
      return fetch(url, {
        method: req.method,
        headers: {
          ...PRERENDER_PAGE_REQUEST_HEADERS,
          ...secretHeaders,
          ...Object.fromEntries(req.headers.entries()),
        },
        body,
        redirect: "manual",
      });
    };

    // staticParamsMap: resolved lazily via the HTTP prerender endpoint.
    //
    // The `get` trap always returns a function — we can't know ahead of time
    // which routes export generateStaticParams. When a route has no
    // generateStaticParams the endpoint returns "null"; the function returns
    // null and the caller treats that as "no-static-params".
    //
    // The `has` trap intentionally returns false so `pattern in staticParamsMap`
    // checks correctly fall through to the null-return path above rather than
    // being short-circuited at the property-existence level.
    //
    // A request-level cache keyed on `pattern + parentParams JSON` deduplicates
    // repeated calls for the same route/params combo. This matters for deeply
    // nested dynamic routes where resolveParentParams may call the same parent
    // route's generateStaticParams multiple times across different children.
    const staticParamsCache = new Map<
      string,
      Promise<Record<string, string | string[]>[] | null>
    >();
    staticParamsMap = new Proxy({} as typeof staticParamsMap, {
      get(_target, pattern: string) {
        return async ({
          params,
          route,
        }: {
          params: Record<string, string | string[]>;
          route?: string;
        }) => {
          // Under Cache Components every empty result fails the page, so a
          // composed resolver must not pass parents through one.
          const rejectEmptyResults = rejectEmptyStaticParams;
          // Keeps a parent's own undefined param, which Next.js passes through.
          const parentParamsJson = JSON.stringify(paramsToJson(params));
          const cacheKey = `${pattern}\0${parentParamsJson}\0${rejectEmptyResults}`;
          const cached = staticParamsCache.get(cacheKey);
          if (cached !== undefined) return cached;
          const request = (async () => {
            const search = new URLSearchParams({ pattern });
            if (Object.keys(params).length > 0) {
              search.set("parentParams", parentParamsJson);
            }
            // A shared layout's results serve every route under it, so its
            // root param errors name the first route that asks.
            if (route !== undefined) search.set("route", route);
            // Next.js fails an export on any empty generateStaticParams result,
            // so a composed resolver must not pass parents through one.
            if (mode === "export" || rejectEmptyResults) search.set("rejectEmptyResults", "1");
            // The server throws the module's anchored error itself
            // (shims/internal/empty-generate-static-params-error.ts), which
            // comes back as the 500 below.
            if (rejectEmptyResults) search.set("throwOnEmptyResults", "1");
            const res = await fetch(`${baseUrl}/__vinext/prerender/static-params?${search}`, {
              headers: secretHeaders,
            });
            const text = await res.text();
            if (!res.ok) {
              // A 500 carries the real error thrown by the user's
              // generateStaticParams in the JSON body (app-prerender-endpoints.ts).
              // Surface it so prerenderApp's catch records a per-route 'error' and
              // the build fails with the genuine message, matching Next.js — rather
              // than swallowing it into a misleading no-static-params skip. Other
              // statuses (e.g. 404 = disabled/stale secret) keep the warn-and-skip
              // behavior. Refs cloudflare/vinext#1982
              if (res.status === 500) {
                throw new PrerenderUserFunctionError(parsePrerenderEndpointError(text));
              }
              console.warn(
                `[vinext] Warning: /__vinext/prerender/static-params returned ${res.status} for ${pattern}. ` +
                  `Static params will be skipped. This may indicate a stale or missing prerender secret.`,
              );
              return null;
            }
            if (res.status === 204 || text === "null") return null;
            const value = staticParamsFromJson(JSON.parse(text)) as Record<
              string,
              string | string[]
            >[];
            // A server that predates `throwOnEmptyResults` answers the empty
            // result instead, so it fails here with Next.js's message and no
            // user frame (empty-generate-static-params-error.ts).
            if (rejectEmptyResults && Array.isArray(value) && value.length === 0) {
              throw new PrerenderUserFunctionError(createEmptyStaticParamsError().message);
            }
            return value;
          })();
          // Only cache on success — a rejected or error promise must not poison
          // subsequent lookups for the same route/params combo.
          void request.catch(() => staticParamsCache.delete(cacheKey));
          staticParamsCache.set(cacheKey, request);
          return request;
        };
      },
      has(_target, _pattern) {
        return false;
      },
    });

    // Each page route's parameter matching policy, resolved by the server
    // where its generators run. Like Next.js's build, an invalid or
    // incoherent policy fails the build before any route renders.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/build/index.ts
    let paramMatchingByPattern: Record<string, ParamMatching | null> = {};
    if (config.cacheComponents === true) {
      const res = await fetch(`${baseUrl}${VINEXT_PRERENDER_PARAM_MATCHING_PATH}`, {
        headers: secretHeaders,
      });
      const text = await res.text();
      if (res.status === 500) throw new Error(parsePrerenderEndpointError(text));
      if (res.ok && text) {
        paramMatchingByPattern = JSON.parse(text) as Record<string, ParamMatching | null>;
      }
    }
    const paramMatchingOf = (pattern: string): ParamMatching | undefined =>
      paramMatchingByPattern[pattern] ?? undefined;

    // ── Collect URLs to render ────────────────────────────────────────────────
    type UrlToRender = {
      kind?: "page" | "metadata" | "route";
      metadataRouteSegments?: string[];
      /** A Route Handler's raw app-tree segments, for its implicit tags. */
      routeHandlerSegments?: string[];
      urlPath: string;
      /** The file-system route pattern this URL was expanded from (e.g. `/blog/:slug`). */
      routePattern: string;
      prerenderRouteParams: PrerenderRouteParamsPayload | null;
      revalidate: number | false;
      isSpeculative: boolean; // 'unknown' route — mark skipped if render fails
      isFallback?: boolean;
      /**
       * The page is `ensureStatic = "navigation"`: a render that leaves part
       * of it for request time fails the build instead of being skipped.
       */
      ensureStaticNavigation?: boolean;
      /**
       * For a fallback shell, the generated params that agree with the ones it
       * keeps. Null when the build doesn't enumerate all of them.
       */
      generatedParams?: Record<string, unknown>[] | null;
    };
    const urlsToRender: UrlToRender[] = [];
    // A route's generated params grouped by the values each set of kept param
    // names takes, so a shell looks its rows up instead of scanning them all.
    const generatedParamsByKeptValues = new WeakMap<
      readonly Record<string, unknown>[],
      Map<string, Map<string, Record<string, unknown>[]>>
    >();
    const keptValuesKey = (params: Record<string, unknown>, names: readonly string[]): string =>
      JSON.stringify(names.map((name) => JSON.stringify(params[name]) ?? ""));
    const generatedParamsKeeping = (
      routeParamSets: readonly Record<string, unknown>[],
      keptParamNames: readonly string[],
      params: Record<string, unknown>,
    ): Record<string, unknown>[] => {
      let byNames = generatedParamsByKeptValues.get(routeParamSets);
      if (!byNames) {
        byNames = new Map();
        generatedParamsByKeptValues.set(routeParamSets, byNames);
      }
      const namesKey = JSON.stringify(keptParamNames);
      let byValues = byNames.get(namesKey);
      if (!byValues) {
        byValues = new Map();
        for (const paramSet of routeParamSets) {
          const key = keptValuesKey(paramSet, keptParamNames);
          const rows = byValues.get(key);
          if (rows) rows.push(paramSet);
          else byValues.set(key, [paramSet]);
        }
        byNames.set(namesKey, byValues);
      }
      return [...(byValues.get(keptValuesKey(params, keptParamNames)) ?? [])];
    };
    // A Cache Components route also renders the shells a request for a param
    // it didn't generate resumes. A shell that fails to render is skipped.
    const queueFallbackShells = (
      route: (typeof routes)[number],
      params: Record<string, string | string[]>,
      revalidate: number | false,
      queuedRouteUrls: Set<string>,
      routeParamSets: readonly Record<string, unknown>[] = [],
    ): void => {
      if (config.cacheComponents !== true || mode === "export") return;
      // Like Next.js, an `ensureStatic = "navigation"` page has no fallback
      // shells: a param it didn't generate is prerendered blocking.
      if (ensureStaticNavigationPatterns.has(route.pattern)) return;
      for (const fallbackShell of createAppPprFallbackShells(route, params)) {
        if (queuedRouteUrls.has(fallbackShell.pathname)) continue;
        // A not-found or blocking boundary has no fallback shell: Next.js
        // emits only a matcher for it, and a request renders its own path.
        if (
          !isParamMatchingFallbackShellAllowed(
            paramMatchingOf(route.pattern),
            fallbackShell.fallbackParamNames,
            route.rootParamNames ?? [],
          )
        ) {
          continue;
        }
        queuedRouteUrls.add(fallbackShell.pathname);
        const keptParamNames = route.params.filter(
          (name) => !fallbackShell.fallbackParamNames.includes(name),
        );
        urlsToRender.push({
          urlPath: fallbackShell.pathname,
          routePattern: route.pattern,
          prerenderRouteParams: encodePrerenderRouteParams(
            route.pattern,
            fallbackShell.params,
            fallbackShell.fallbackParamNames,
          ),
          revalidate,
          isSpeculative: false,
          isFallback: true,
          // Like Next.js's prerender manifest, the shell records the paths
          // generated under it, so a request decides without asking
          // generateStaticParams. The build doesn't enumerate a parallel
          // route's generators, so its requests ask instead.
          generatedParams:
            route.parallelSlots.length > 0
              ? null
              : generatedParamsKeeping(routeParamSets, keptParamNames, fallbackShell.params),
        });
      }
    };

    // Without complete params, the shells come from the params the route's
    // layouts generated, so a required root param like `/en/[slug]` is kept,
    // and each shell records those params as generated.
    const queueParentFallbackShells = (
      route: (typeof routes)[number],
      parentParamSets: readonly Record<string, string | string[]>[],
      revalidate: number | false,
    ): void => {
      const queuedRouteUrls = new Set<string>();
      for (const parentParams of parentParamSets.length > 0 ? parentParamSets : [{}]) {
        queueFallbackShells(route, parentParams, revalidate, queuedRouteUrls, parentParamSets);
      }
    };

    const ensureStaticNavigationPatterns = new Set<string>();
    // The Cache Components page routes whose `instant = false` lets them
    // render blocking, without a static shell (instant-config.tsx:80-110).
    const blockingAllowedPatterns = new Set<string>();
    for (const route of routes) {
      const renderEntryPath = getAppRouteRenderEntryPath(route);
      // Only an App Page has partial prerendering under Cache Components, so
      // only its generators must return params (build/static-paths/app.ts:
      // 794-813, `isRoutePPREnabled`). A static export rejects empty results
      // with its own message.
      const isRouteHandler = !renderEntryPath && Boolean(route.routePath);
      rejectEmptyStaticParams =
        config.cacheComponents === true && mode !== "export" && !isRouteHandler;

      if (isRouteHandler) {
        // Like `next build`, every Route Handler path goes through static
        // generation (export/routes/app-route.ts); the prerender server
        // decides from the handler's module and run which ones are stored.
        // A static export keeps its own Route Handler handling.
        if (mode === "export") {
          results.push({ route: route.pattern, status: "skipped", reason: "api" });
          continue;
        }
        const routeHandlerUrl = (urlPath: string): UrlToRender => ({
          kind: "route",
          routeHandlerSegments: route.routeSegments,
          urlPath,
          routePattern: route.pattern,
          prerenderRouteParams: null,
          revalidate: false,
          isSpeculative: false,
        });
        if (!route.isDynamic) {
          urlsToRender.push(routeHandlerUrl(route.pattern));
          continue;
        }
        // A dynamic one is generated for its own generateStaticParams only:
        // Next.js collects an app route's segment config from the route
        // module alone (build/segment-config/app/app-segments.ts).
        try {
          // A Node build's map has no entry for a route without
          // generateStaticParams; a Workers build's returns null for it.
          const generateStaticParamsFn = staticParamsMap[route.pattern];
          const paramSets =
            typeof generateStaticParamsFn === "function"
              ? await generateStaticParamsFn({ params: {} })
              : null;
          if (paramSets === null || !Array.isArray(paramSets)) {
            results.push({ route: route.pattern, status: "skipped", reason: "no-static-params" });
            continue;
          }
          const routeParamSets = routeStaticParamSets(route, paramSets, {
            ensureStaticNavigation: false,
            partialPrerender: false,
            staticExport: false,
          });
          if (routeParamSets.length === 0) {
            results.push({
              route: route.pattern,
              status: "skipped",
              reason: "empty-static-params",
            });
            continue;
          }
          const queuedRouteUrls = new Set<string>();
          for (const params of routeParamSets) {
            const urlPath = buildUrlFromParams(route.pattern, params);
            if (queuedRouteUrls.has(urlPath)) continue;
            queuedRouteUrls.add(urlPath);
            urlsToRender.push(routeHandlerUrl(urlPath));
          }
        } catch (e) {
          recordRenderError(e);
          const err = e as Error;
          results.push({
            route: route.pattern,
            status: "error",
            error: `Failed to call generateStaticParams(): ${err.message}`,
            ...(e instanceof PrerenderUserFunctionError || e instanceof InvalidStaticParamsError
              ? { fatal: true as const }
              : {}),
          });
        }
        continue;
      }

      if (!renderEntryPath) continue;

      // Classify from the segment config alone. Passing isDynamic would also
      // report 'ssr' for a dynamic URL with no explicit config, which only
      // means "unknown — could have generateStaticParams" and is handled by
      // the route.isDynamic branch below. The layouts' and parallel slots'
      // config applies too, as Next.js reads every segment's (a root
      // layout's `force-dynamic` keeps all its pages out of the build).
      const { type, revalidate: classifiedRevalidate } = classifyAppRouteWithSegments(
        route,
        renderEntryPath,
        false,
      );
      if (type === "api") {
        results.push({ route: route.pattern, status: "skipped", reason: "api" });
        continue;
      }

      // 'ssr' from explicit config (force-dynamic, revalidate=0) — truly dynamic.
      // Next.js never renders such a page at build time: static generation
      // bails out before the page component runs (app-render/
      // create-component-tree.tsx, `dynamic === 'force-dynamic'`). A dynamic
      // URL still has its generateStaticParams collected and validated below,
      // as Next.js does (build/utils.ts isPageStatic → buildAppStaticPaths), so
      // a throwing generator still fails the build; only the render of each
      // generated path (and of its fallback shells) is skipped.
      const isConfiguredDynamic = type === "ssr";

      let ensureStaticNavigation = false;
      if (config.cacheComponents === true && mode !== "export" && route.pagePath) {
        try {
          ensureStaticNavigation = isAppPageRouteEnsureStaticNavigation(route);
        } catch (error) {
          results.push({
            route: route.pattern,
            status: "error",
            error: (error as Error).message,
            fatal: true,
          });
          continue;
        }
      }
      if (ensureStaticNavigation) ensureStaticNavigationPatterns.add(route.pattern);
      if (
        config.cacheComponents === true &&
        mode !== "export" &&
        route.pagePath &&
        isAppPageRouteAllowedToBlock(route, options.readMdxEsm ?? null)
      ) {
        blockingAllowedPatterns.add(route.pattern);
      }
      const nextPage = patternToNextFormat(route.pattern);
      const ensureStaticParamsError = (error: Error): PrerenderRouteResult => ({
        route: route.pattern,
        status: "error",
        error: error.message,
        fatal: true,
      });
      // Partial prerendering needs a value for each root param: records the
      // route's error when its composed sets lack one. `next build` prints
      // the thrown Error itself, so the result reads `Error: ...`.
      const rejectMissingRootParams = (paramSets: readonly Record<string, unknown>[]): boolean => {
        if (config.cacheComponents !== true) return false;
        const error = createMissingRootParamsError(nextPage, route.rootParamNames ?? [], paramSets);
        if (!error) return false;
        results.push({ route: route.pattern, status: "error", error: String(error), fatal: true });
        return true;
      };
      // A segment exporting `dynamicParams = false` can't render a param its
      // generators left out, so a composed set without it fails the build
      // (build/static-paths/app.ts:1087-1107), whatever the mode.
      const rejectDynamicParamsFalseMissingParam = (
        paramSets: readonly Record<string, unknown>[],
      ): boolean => {
        if (paramSets.length === 0) return false;
        const error = createDynamicParamsFalseMissingParamError(
          collectAppPageDynamicParamsFalseSegments(route, options.readMdxEsm ?? null),
          paramSets,
          root,
        );
        if (!error) return false;
        results.push({ route: route.pattern, status: "error", error: String(error), fatal: true });
        return true;
      };

      const configuredDynamicResult = (): PrerenderRouteResult =>
        mode === "export"
          ? {
              route: route.pattern,
              status: "error",
              error: `Route uses dynamic rendering (force-dynamic or revalidate=0) which is not supported with output: 'export'`,
            }
          : { route: route.pattern, status: "skipped", reason: "dynamic" };

      if (isConfiguredDynamic && !route.isDynamic) {
        results.push(configuredDynamicResult());
        continue;
      }

      const revalidate: number | false =
        mode === "export"
          ? false
          : typeof classifiedRevalidate === "number"
            ? classifiedRevalidate
            : false;

      if (route.isDynamic) {
        // Dynamic URL — needs generateStaticParams
        // (also handles isImplicitlyDynamic case: dynamic URL with no explicit config)
        try {
          // Get generateStaticParams from the static params map (production bundle).
          // For CF Workers builds the map is a Proxy that always returns a function;
          // the function itself returns null when the route has no generateStaticParams.
          const generateStaticParamsFn = staticParamsMap[route.pattern];

          // Check: no function at all (Node build where map is populated from bundle exports)
          if (typeof generateStaticParamsFn !== "function") {
            // Next.js rejects an `ensureStatic` route without params
            // (build/static-paths/app.ts:1136-1141) before validateParams
            // checks its root params (app.ts:1325-1333, v16.4.6).
            if (ensureStaticNavigation) {
              results.push(ensureStaticParamsError(createMissingGspErrorInStaticRoute(nextPage)));
              continue;
            }
            if (rejectMissingRootParams([])) continue;
            if (mode === "export") {
              results.push({
                route: route.pattern,
                status: "error",
                error: `Dynamic route requires generateStaticParams() with output: 'export'`,
              });
            } else {
              results.push({ route: route.pattern, status: "skipped", reason: "no-static-params" });
              queueFallbackShells(route, {}, revalidate, new Set());
            }
            continue;
          }

          const parentParamSets = await resolveParentParams(route, staticParamsMap, {
            staticExport: mode === "export",
          });
          let paramSets: Record<string, string | string[]>[] | null;

          if (parentParamSets.length > 0) {
            paramSets = [];
            for (const parentParams of parentParamSets) {
              const childResults = await generateStaticParamsFn({ params: parentParams });
              // null means the route's own segments have no generateStaticParams
              // (CF Workers Proxy case), so its layouts' params stand alone.
              if (childResults === null) {
                paramSets = layoutOnlyParamSets(route, parentParamSets);
                break;
              }
              if (Array.isArray(childResults)) {
                if (mode === "export" && childResults.length === 0) {
                  throw emptyStaticExportParamsError(route.pattern);
                }
                // As for a layout, an empty own result passes the parent set
                // through (build/static-paths/app.ts generateRouteStaticParams);
                // routeStaticParamSets below still drops it if incomplete.
                if (childResults.length === 0) {
                  (paramSets as Record<string, string | string[]>[]).push(parentParams);
                  continue;
                }
                for (const childParams of childResults) {
                  (paramSets as Record<string, string | string[]>[]).push({
                    ...parentParams,
                    ...childParams,
                  });
                }
              } else {
                paramSets = [];
                break;
              }
            }
            if (rejectMissingRootParams(paramSets ?? parentParamSets)) continue;
            if (rejectDynamicParamsFalseMissingParam(paramSets ?? parentParamSets)) continue;
            // Check every final set, layout-only or composed with the page,
            // against the route before building its URL.
            if (paramSets !== null) {
              paramSets = routeStaticParamSets(route, paramSets, {
                ensureStaticNavigation,
                partialPrerender: config.cacheComponents === true,
                staticExport: mode === "export",
              });
            }
          } else {
            const ownParamSets = await generateStaticParamsFn({ params: {} });
            if (mode === "export" && Array.isArray(ownParamSets) && ownParamSets.length === 0) {
              throw emptyStaticExportParamsError(route.pattern);
            }
            // Next.js rejects an `ensureStatic` route without params
            // (build/static-paths/app.ts:1136-1141) before validateParams
            // checks its root params (app.ts:1325-1333, v16.4.6). An empty
            // result already failed in the static params map above, as it
            // fails while the params are generated (app.ts:808-813).
            if (ensureStaticNavigation && ownParamSets === null) {
              results.push(ensureStaticParamsError(createMissingGspErrorInStaticRoute(nextPage)));
              continue;
            }
            if (rejectMissingRootParams(Array.isArray(ownParamSets) ? ownParamSets : [])) continue;
            if (
              rejectDynamicParamsFalseMissingParam(Array.isArray(ownParamSets) ? ownParamSets : [])
            ) {
              continue;
            }
            // The resolver can reach the page after an empty layout result at
            // the same pattern, so check these sets against the route too.
            paramSets =
              ownParamSets === null
                ? null
                : routeStaticParamSets(route, Array.isArray(ownParamSets) ? ownParamSets : [], {
                    ensureStaticNavigation,
                    partialPrerender: config.cacheComponents === true,
                    staticExport: mode === "export",
                  });
          }

          const paramMatching = paramMatchingOf(route.pattern);
          if (paramMatching) {
            const { generatedParamNames, missingParamNames } = collectGeneratedParamNames(
              route.params,
              paramSets ?? [],
            );
            validateParamMatchingParams(
              route.pattern,
              paramMatching,
              generatedParamNames,
              missingParamNames,
              route.params,
              mode === "export" ? "export" : undefined,
            );
          }

          // The params are collected and validated above; a dynamically
          // configured route renders none of them, nor any fallback shell.
          if (isConfiguredDynamic) {
            results.push(configuredDynamicResult());
            continue;
          }

          // null: route has no generateStaticParams (CF Workers Proxy returned null)
          if (paramSets === null) {
            if (ensureStaticNavigation) {
              // Layouts that generated some of the route's params, but not
              // all of them, left the rest for a fallback shell.
              const missingParamNames = findMissingStaticParamNames(route.params, parentParamSets);
              results.push(
                ensureStaticParamsError(
                  parentParamSets.length > 0 && missingParamNames.length > 0
                    ? createIncompleteStaticParamsErrorInStaticRoute(nextPage, missingParamNames)
                    : createMissingGspErrorInStaticRoute(nextPage),
                ),
              );
              continue;
            }
            if (mode === "export") {
              results.push({
                route: route.pattern,
                status: "error",
                error: `Dynamic route requires generateStaticParams() with output: 'export'`,
              });
            } else {
              results.push({ route: route.pattern, status: "skipped", reason: "no-static-params" });
              queueParentFallbackShells(route, parentParamSets, revalidate);
            }
            continue;
          }

          if (paramSets.length === 0) {
            if (ensureStaticNavigation) {
              results.push(ensureStaticParamsError(createEmptyStaticParamsError()));
              continue;
            }
            // No concrete artifact is emitted, but the route remains SSG and
            // may be generated on demand at runtime.
            results.push({
              route: route.pattern,
              status: "skipped",
              reason: "empty-static-params",
            });
            queueParentFallbackShells(route, parentParamSets, revalidate);
            continue;
          }

          const queuedRouteUrls = new Set<string>();
          for (const params of paramSets) {
            // Defensively guard against a generateStaticParams() that returns
            // entries with no params object. Next.js's app static-paths code
            // validates each required key per repeat/optional (see
            // .nextjs-ref/packages/next/src/build/static-paths/app.ts around
            // line 383) and throws a clear error; mirror that here instead of
            // bubbling up a TypeError from buildUrlFromParams.
            if (params === null || params === undefined) {
              throw new Error(
                `generateStaticParams() for ${route.pattern} returned an entry with no params object.`,
              );
            }
            const urlPath = buildUrlFromParams(route.pattern, params);
            // Dedup concrete URLs from duplicate generateStaticParams entries.
            // (see https://github.com/vercel/next.js/blob/canary/packages/next/src/build/static-paths/app.ts
            // filterUniqueParams + prerenderedRoutesByPathname).
            // Without this, e.g. [{slug:'a'},{slug:'a'}] renders twice and
            // writes a duplicate vinext-prerender.json entry.
            if (queuedRouteUrls.has(urlPath)) continue;
            queuedRouteUrls.add(urlPath);
            urlsToRender.push({
              urlPath,
              routePattern: route.pattern,
              prerenderRouteParams: encodePrerenderRouteParams(route.pattern, params),
              revalidate,
              isSpeculative: false,
              ...(ensureStaticNavigation ? { ensureStaticNavigation: true } : {}),
            });

            queueFallbackShells(route, params, revalidate, queuedRouteUrls, paramSets);
          }
        } catch (e) {
          recordRenderError(e);
          const err = e as Error;
          const detail = config.enablePrerenderSourceMaps
            ? getErrorMessageWithStack(err)
            : err.message;
          if (e instanceof PrerenderUserFunctionError) {
            // Next.js prints the generator's error, then fails collecting the
            // page's data (build/utils.ts:1117-1123).
            console.error(
              `${detail}\nFailed to collect page data for ${patternToNextRoute(route.pattern)}`,
            );
          }
          results.push({
            route: route.pattern,
            status: "error",
            error: `Failed to call generateStaticParams(): ${detail}`,
            // Only a thrown user generateStaticParams (a 500 from the endpoint) or
            // a result that breaks the route's param contract is fatal to the
            // build; transport/fetch failures stay non-fatal. #1982
            ...(e instanceof PrerenderUserFunctionError || e instanceof InvalidStaticParamsError
              ? { fatal: true as const }
              : {}),
          });
        }
      } else if (type === "unknown" && !ensureStaticNavigation) {
        // No explicit config, non-dynamic URL — attempt speculative static render
        urlsToRender.push({
          urlPath: route.pattern,
          routePattern: route.pattern,
          prerenderRouteParams: null,
          revalidate: false,
          isSpeculative: true,
        });
      } else {
        // Static or ISR, or a page that must be static
        urlsToRender.push({
          urlPath: route.pattern,
          routePattern: route.pattern,
          prerenderRouteParams: null,
          revalidate: type === "unknown" ? false : revalidate,
          isSpeculative: false,
          ...(ensureStaticNavigation ? { ensureStaticNavigation: true } : {}),
        });
      }
    }

    if (metadataRoutes.length > 0) {
      const response = await fetch(`${baseUrl}${VINEXT_PRERENDER_METADATA_ROUTES_PATH}`, {
        headers: secretHeaders,
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(
          `[vinext] Failed to enumerate prerenderable metadata routes: ${parsePrerenderEndpointError(text)}`,
        );
      }
      const metadataEntries = JSON.parse(text) as unknown;
      if (!Array.isArray(metadataEntries)) {
        throw new Error("[vinext] Invalid prerender metadata route response");
      }
      const queuedMetadataPaths = new Set<string>();
      for (const metadataEntry of metadataEntries) {
        if (
          typeof metadataEntry !== "object" ||
          metadataEntry === null ||
          typeof Reflect.get(metadataEntry, "path") !== "string" ||
          typeof Reflect.get(metadataEntry, "routePattern") !== "string" ||
          !Array.isArray(Reflect.get(metadataEntry, "routeSegments"))
        ) {
          continue;
        }
        const {
          path: metadataPath,
          routePattern,
          routeSegments,
        } = metadataEntry as PrerenderableMetadataRoute;
        if (
          !metadataPath.startsWith("/") ||
          !routePattern.startsWith("/") ||
          routeSegments.some((segment) => typeof segment !== "string") ||
          queuedMetadataPaths.has(metadataPath)
        ) {
          continue;
        }
        queuedMetadataPaths.add(metadataPath);
        urlsToRender.push({
          kind: "metadata",
          metadataRouteSegments: routeSegments,
          urlPath: metadataPath,
          routePattern,
          prerenderRouteParams: null,
          revalidate: false,
          isSpeculative: false,
        });
      }
    }

    // ── Render each URL via direct RSC handler invocation ─────────────────────

    /**
     * Render a single URL and return its result.
     * `onProgress` is intentionally not called here; the outer loop calls it
     * exactly once per URL after this function returns, keeping the callback
     * at a single, predictable call site.
     */
    async function renderUrl({
      kind,
      metadataRouteSegments,
      routeHandlerSegments,
      urlPath,
      routePattern,
      prerenderRouteParams,
      revalidate,
      isSpeculative,
      isFallback,
      generatedParams,
      ensureStaticNavigation,
    }: UrlToRender): Promise<PrerenderRouteResult> {
      try {
        if (kind === "route") {
          // The prerender server runs the handler through its static
          // generation (server/app-route-handler-prerender.ts), as
          // export/routes/app-route.ts does, and answers with the body to
          // store or a zero-revalidate marker for a dynamic handler.
          const routeRequestPath =
            config.trailingSlash && !urlPath.endsWith("/") ? `${urlPath}/` : urlPath;
          const request = new Request(
            `http://localhost${config.basePath ?? ""}${routeRequestPath}`,
          );
          const response = await runWithHeadersContext(headersContextFromRequest(request), () =>
            rscHandler(request),
          );
          if (response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER) === "1") {
            await response.body?.cancel();
            return prerenderRenderErrorResult(routePattern, {
              path: urlPath,
              headers: response.headers,
            });
          }
          const requestCacheLife = readPrerenderCacheLifeHeader(response.headers);
          const routeCacheControl = response.headers.get(
            VINEXT_PRERENDER_ROUTE_CACHE_CONTROL_HEADER,
          );
          // Without the side channel, the handler's prerender didn't answer
          // (routing or a redirect did), so nothing is stored for the path.
          if (requestCacheLife?.revalidate === 0 || routeCacheControl === null) {
            await response.body?.cancel();
            return { route: routePattern, status: "skipped", reason: "dynamic" };
          }

          const collectedTags = readPrerenderCacheTagsHeader(response.headers);
          const body = await response.arrayBuffer();
          const storedHeaders = new Headers(response.headers);
          storedHeaders.delete(VINEXT_PRERENDER_ROUTE_CACHE_CONTROL_HEADER);
          const hasNullBody = [101, 204, 205, 304].includes(response.status);
          // Only the handler's own Cache-Control is stored, as the runtime
          // write stores it (app-route-handler-execution.ts).
          const cacheValue = await buildAppRouteCacheValue(
            new Response(hasNullBody ? null : body, {
              headers: storedHeaders,
              status: response.status,
            }),
            routeCacheControl || undefined,
          );
          const outputPath = getAppRouteOutputPath(urlPath);
          const fullPath = resolvePrerenderOutputFile(outDir, outputPath);
          fs.mkdirSync(path.dirname(fullPath), { recursive: true });
          fs.writeFileSync(fullPath, new Uint8Array(cacheValue.body));

          const renderedCacheControl = resolveRenderedCacheControl(
            requestCacheLife ?? {},
            "",
            config.expireTime,
          );
          const renderedRevalidate = renderedCacheControl.revalidate ?? false;
          const renderedStale = resolveClientStaleTimeSeconds(requestCacheLife ?? undefined);
          return {
            route: routePattern,
            ...(urlPath === routePattern ? {} : { path: urlPath }),
            status: "rendered",
            outputFiles: [outputPath],
            revalidate: renderedRevalidate,
            ...(typeof renderedRevalidate === "number"
              ? { expire: renderedCacheControl.expire }
              : {}),
            ...(renderedStale === undefined ? {} : { stale: renderedStale }),
            router: "route",
            headers: cacheValue.headers,
            responseStatus: cacheValue.status,
            routeSegments: routeHandlerSegments ?? [],
            tags: collectedTags,
          };
        }

        if (kind === "metadata") {
          const request = new Request(`http://localhost${config.basePath ?? ""}${urlPath}`);
          const response = await runWithHeadersContext(headersContextFromRequest(request), () =>
            rscHandler(request),
          );
          if (!response.ok) {
            const fatal = response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER) === "1";
            await response.body?.cancel();
            return {
              route: routePattern,
              status: "error",
              error: `Metadata route returned ${response.status}`,
              ...(fatal ? { fatal: true as const } : {}),
            };
          }
          const cacheControl = response.headers.get("cache-control") ?? "";
          const requestCacheLife = readPrerenderCacheLifeHeader(response.headers);
          if (requestCacheLife?.revalidate === 0) {
            await response.body?.cancel();
            return { route: routePattern, status: "skipped", reason: "dynamic" };
          }

          const collectedTags = readPrerenderCacheTagsHeader(response.headers);
          const cacheValue = await buildAppRouteCacheValue(response, cacheControl);
          cacheValue.headers[VINEXT_METADATA_ROUTE_CACHE_HEADER] = "1";
          const outputPath = getAppRouteOutputPath(urlPath);
          const fullPath = resolvePrerenderOutputFile(outDir, outputPath);
          fs.mkdirSync(path.dirname(fullPath), { recursive: true });
          fs.writeFileSync(fullPath, new Uint8Array(cacheValue.body));

          const renderedCacheControl = resolveRenderedCacheControl(
            requestCacheLife ?? {},
            "",
            config.expireTime,
          );
          const renderedRevalidate = renderedCacheControl.revalidate ?? false;
          const renderedStale = resolveClientStaleTimeSeconds(requestCacheLife ?? undefined);

          return {
            route: routePattern,
            ...(urlPath === routePattern ? {} : { path: urlPath }),
            status: "rendered",
            outputFiles: [outputPath],
            revalidate: renderedRevalidate,
            ...(typeof renderedRevalidate === "number"
              ? { expire: renderedCacheControl.expire }
              : {}),
            ...(renderedStale === undefined ? {} : { stale: renderedStale }),
            router: "metadata",
            headers: cacheValue.headers,
            responseStatus: cacheValue.status,
            routeSegments: metadataRouteSegments ?? [],
            tags: collectedTags,
          };
        }

        // Invoke RSC handler directly with a synthetic Request.
        // Each request is wrapped in its own ALS context via runWithHeadersContext
        // so per-request state (dynamicUsageDetected, headersContext, etc.) is
        // isolated and never bleeds into other renders or into _fallbackState.
        //
        // NOTE: for Cloudflare Workers builds `rscHandler` is a thin HTTP proxy
        // (devWorker.fetch) so the ALS context set up here on the Node side never
        // reaches the worker isolate. The wrapping is a no-op for the CF path but
        // harmless — and it keeps renderUrl() shape-compatible across both modes.
        const prerenderRouteParamsHeader =
          serializePrerenderRouteParamsHeader(prerenderRouteParams);
        const htmlHeaders = new Headers();
        if (prerenderRouteParamsHeader !== null) {
          htmlHeaders.set(VINEXT_PRERENDER_ROUTE_PARAMS_HEADER, prerenderRouteParamsHeader);
        }
        if (isSpeculative) {
          htmlHeaders.set(VINEXT_PRERENDER_SPECULATIVE_HEADER, "1");
        }
        // Match Next.js's export worker: when trailingSlash is enabled, render
        // the canonical slash form instead of letting the request pipeline
        // return a 308 that the exporter would misclassify as a failed route.
        // Keep urlPath unchanged for route and manifest identity. Exported
        // artifacts are rooted under basePath alongside the client assets so
        // an ordinary static host can serve the output tree verbatim.
        // Ported from Next.js: packages/next/src/export/worker.ts
        // https://github.com/vercel/next.js/blob/canary/packages/next/src/export/worker.ts
        const routeRequestPath =
          config.trailingSlash && !urlPath.endsWith("/") ? `${urlPath}/` : urlPath;
        const requestPath =
          config.basePath && routeRequestPath === "/" && !config.trailingSlash
            ? config.basePath
            : `${config.basePath ?? ""}${routeRequestPath}`;
        const htmlRequest = new Request(`http://localhost${requestPath}`, {
          headers: htmlHeaders,
        });
        const htmlRender = await runWithHeadersContext(
          headersContextFromRequest(htmlRequest),
          async () => {
            const response = await rscHandler(htmlRequest);
            const cacheControl = response.headers.get("cache-control") ?? "";
            // The public Link header also holds config and middleware values,
            // which serving the stored page applies again, so only the
            // renderer's own Link is stored (cloudflare/vinext#4596).
            const linkHeader = readPrerenderLinkHeader(response.headers);
            const responseCacheLife = readPrerenderCacheLifeHeader(response.headers);
            const cacheTags = readPrerenderCacheTagsHeader(response.headers);
            const fatal = response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER) === "1";
            // As in Next.js's build, the page's own special error that
            // escaped the shell is written with its status and location.
            const specialError =
              mode === "export" ? null : readPrerenderSpecialErrorHeader(response.headers);
            const isSpecialError = specialError !== null;
            const ok = response.ok || isSpecialError;
            // A dynamic Cache Components page is not stored, but Next.js still
            // measures its segment prefetch hints from the cached data it
            // rendered (export/routes/app-page.ts collects them for every
            // prerendered page), so its document is read for its payload. Its
            // static shell's segments are collected after it too. Neither
            // depends on prefetchInlining: without it the hint tree carries the
            // base hints only (collect-segment-data.tsx, `inlining === false`),
            // and the segments of a postponed page are written all the same
            // (export/routes/app-page.ts:190-205, v16.4.6). That holds for
            // every Cache Components page, not only one whose render reported
            // a cacheLife or tags: a plain `"use cache"` page reports neither,
            // and without its tree `/_tree` disables prefetching for it.
            const hasCacheComponentData = responseCacheLife !== null || cacheTags.length > 0;
            const measuresDynamicRender = config.cacheComponents === true;
            if (!ok || (cacheControl.includes("no-store") && !measuresDynamicRender)) {
              await response.body?.cancel();
              return {
                cacheControl,
                linkHeader,
                html: null,
                responseHeaders: response.headers,
                hasCacheComponentData,
                ok,
                requestCacheLife: null,
                tags: [],
                status: response.status,
                fatal,
                specialErrorLocation: null,
                isSpecialError,
              };
            }

            const html = await response.text();
            // Prefer the response side channel so single-process and pooled
            // prerender record the same cache-life metadata; still consume the
            // process-local value to drain/fallback when no header exists.
            const processCacheLife = _consumeRequestScopedCacheLife();
            return {
              cacheControl,
              linkHeader,
              html,
              responseHeaders: response.headers,
              hasCacheComponentData,
              ok: true,
              requestCacheLife: responseCacheLife ?? processCacheLife,
              status: response.status,
              tags: cacheTags,
              fatal,
              specialErrorLocation: specialError?.location ?? null,
              isSpecialError,
            };
          },
        );
        const htmlCacheControl = htmlRender.cacheControl;
        if (!htmlRender.ok) {
          if ((isSpeculative && !htmlRender.fatal) || isFallback) {
            // A fallback shell that fails to render is skipped so requests
            // render without it, but a thrown render error is still surfaced.
            if (isFallback && htmlRender.fatal) {
              console.warn(
                `[vinext] Warning: fallback shell for ${routePattern} failed to render (${htmlRender.status}). ` +
                  `Requests for it will render without a fallback shell.`,
              );
            }
            return { route: routePattern, status: "skipped", reason: "dynamic" };
          }
          return htmlRender.fatal
            ? prerenderRenderErrorResult(routePattern, {
                path: urlPath,
                headers: htmlRender.responseHeaders,
              })
            : {
                route: routePattern,
                status: "error",
                error: `RSC handler returned ${htmlRender.status}`,
              };
        }
        // As in `next build`, an error the render reported fails the build,
        // even when a Suspense or error boundary caught it.
        if (htmlRender.fatal) {
          return prerenderRenderErrorResult(routePattern, {
            path: urlPath,
            headers: htmlRender.responseHeaders,
          });
        }

        // Detect dynamic usage via Cache-Control header. When headers(),
        // cookies(), connection(), noStore(), or a no-store fetch are called
        // during render, the server sets Cache-Control: no-store. Treat that
        // as a dynamic skip even for concrete generateStaticParams paths: a
        // generated param decides which URLs are admissible, not that the
        // render output is reusable.
        const isDynamicRender = htmlCacheControl.includes("no-store");
        // Like Next.js, which stores the static HTML and `postponed` state of
        // every partially static route, generated paths and a special error's
        // shell included (server/app-render/app-render.tsx), a dynamic Cache
        // Components path renders its own shell too: the same render a request
        // runs to produce it after a dynamic render (`renderAppPageFallbackShell`
        // with no fallback params), asked for through the prerender route
        // params with an empty `fallbackParamNames`. Its HTML and resume state
        // are written as a fallback shell's are, and seeded under the path's
        // own key, where a request finds and resumes it.
        // Set by renderPostponedShell when the path's shell came out empty and
        // the route isn't allowed to block; the path then fails the build.
        let blockingShellError: string | null = null;
        const renderPostponedShell = async (): Promise<PrerenderManifestPostponedShell | null> => {
          if (
            !isDynamicRender ||
            isFallback ||
            config.cacheComponents !== true ||
            mode === "export"
          ) {
            return null;
          }
          const shellHeaders = new Headers(htmlHeaders);
          shellHeaders.set(
            VINEXT_PRERENDER_ROUTE_PARAMS_HEADER,
            serializePrerenderRouteParamsHeader({
              fallbackParamNames: [],
              params: prerenderRouteParams?.params ?? {},
              routePattern,
            })!,
          );
          const shellRequest = new Request(`http://localhost${requestPath}`, {
            headers: shellHeaders,
          });
          const response = await runWithHeadersContext(
            headersContextFromRequest(shellRequest),
            () => rscHandler(shellRequest),
          );
          const isSpecialError = readPrerenderSpecialErrorHeader(response.headers) !== null;
          // A shell that failed isn't stored, as a request producing it
          // stores none: its requests render blocking.
          if (
            response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER) === "1" ||
            !(response.ok || isSpecialError)
          ) {
            await response.body?.cancel();
            return null;
          }
          const shell = splitAppPprFallbackShellState(await response.text());
          const shellState = parseAppPprShellState(shell.state ?? undefined);
          const hasPrelude = hasAppPprFallbackShellPrelude(shell.html);
          // Data read outside every <Suspense> left the shell empty, which
          // fails the build unless `instant = false` or a Suspense above the
          // body lets the route block (app-render.tsx:8994-8996, :10055-10071;
          // dynamic-rendering-validation.ts:840-904 throwIfDisallowedDynamic).
          // Like Next.js's, every shell is checked, one that can't be stored
          // too. Like Next.js's static prerender, which doesn't know which data
          // made a hole (app-render.tsx:9951-9952), the message names either
          // kind (blocking-route-messages.ts `createDynamicOrRuntimeBodyError`).
          if (
            !isSpecialError &&
            !hasPrelude &&
            shellState?.suspenseAboveBody !== true &&
            !blockingAllowedPatterns.has(routePattern)
          ) {
            blockingShellError = createDynamicOrRuntimeBodyError(
              patternToNextRoute(routePattern),
            ).message;
          }
          // A shell that can't be prerendered isn't stored, nor is one
          // without a prelude, which has no holes to resume: their requests
          // render the page.
          const state =
            hasPrelude && !(response.headers.get("cache-control") ?? "").includes("no-store")
              ? shellState
              : null;
          if (state === null) return null;
          const shellOutputPath = getOutputPath(urlPath, config.trailingSlash, "");
          const shellFullPath = resolvePrerenderOutputFile(outDir, shellOutputPath);
          fs.mkdirSync(path.dirname(shellFullPath), { recursive: true });
          fs.writeFileSync(shellFullPath, markAppPprDynamicFallbackShellHtml(shell.html), "utf-8");
          fs.writeFileSync(
            resolvePrerenderOutputFile(outDir, getPostponedOutputPath(urlPath)),
            formatAppPprShellState({
              prelude: state.prelude,
              postponed: state.postponed,
              resumeDataCache: state.resumeDataCache,
              // A path's own shell keeps every param, so it records none.
              generated: null,
            }),
            "utf-8",
          );
          const shellCacheLife = readPrerenderCacheLifeHeader(response.headers);
          const shellCacheControl = resolveRenderedCacheControl(
            shellCacheLife ?? {},
            response.headers.get("cache-control") ?? "",
            config.expireTime,
          );
          const shellRevalidate =
            typeof revalidate === "number"
              ? shellCacheControl.revalidate === undefined
                ? revalidate
                : Math.min(revalidate, shellCacheControl.revalidate)
              : (shellCacheControl.revalidate ?? revalidate);
          const shellStale = resolveClientStaleTimeSeconds(shellCacheLife);
          const shellTags = readPrerenderCacheTagsHeader(response.headers);
          const shellLink = readPrerenderLinkHeader(response.headers);
          return {
            revalidate: shellRevalidate,
            ...(typeof shellRevalidate === "number" ? { expire: shellCacheControl.expire } : {}),
            ...(shellStale === undefined ? {} : { stale: shellStale }),
            ...(shellTags.length > 0 ? { tags: shellTags } : {}),
            ...(shellLink ? { headers: { link: shellLink } } : {}),
            ...(isSpecialError ? { responseStatus: response.status } : {}),
          };
        };
        if (isDynamicRender) {
          // Like Next.js, an `ensureStatic = "navigation"` page that needs
          // request-time data, even behind Suspense, fails the build.
          if (ensureStaticNavigation) {
            return {
              route: routePattern,
              status: "error",
              error: createNonPrerenderableBodyErrorInStaticRoute(urlPath).message,
              fatal: true,
            };
          }
          // Only a Cache Components render goes on, to have its segments and
          // prefetch hints measured; it is still not stored. Its own shell,
          // when it has one, is.
          if (htmlRender.html === null || isFallback || htmlRender.isSpecialError) {
            const postponedShell = await renderPostponedShell();
            if (blockingShellError !== null) {
              return {
                route: routePattern,
                status: "error",
                error: blockingShellError,
                fatal: true,
              };
            }
            // Like Next.js, the route's prefetch hints come from its fallback
            // shell too (export/routes/app-page.ts); nothing else is stored.
            const fallbackHints =
              isFallback && config.cacheComponents === true && !htmlRender.isSpecialError
                ? (
                    await writePrerenderSegmentData({
                      rscHandler,
                      urlPath,
                      routePattern,
                      rscData: null,
                      cacheComponents: true,
                      outDir,
                      exportBasePath: mode === "export" ? (config.basePath ?? "") : null,
                      prerenderRouteParamsHeader,
                      measureOnly: true,
                    })
                  ).prefetchHints
                : undefined;
            return {
              route: routePattern,
              status: "skipped",
              reason: "dynamic",
              ...(fallbackHints ? { prefetchHints: fallbackHints } : {}),
              ...(postponedShell ? { postponedShell, path: urlPath } : {}),
            };
          }
        }

        if (htmlRender.html === null) {
          return {
            route: routePattern,
            status: "error",
            error: "RSC handler returned no prerender HTML",
          };
        }
        const fallbackShell = isFallback ? splitAppPprFallbackShellState(htmlRender.html) : null;
        const html = fallbackShell
          ? markAppPprDynamicFallbackShellHtml(fallbackShell.html)
          : htmlRender.html;

        // Reconstruct the RSC payload from the inline bootstrap chunks already
        // streamed into the HTML body. The embedded chunks rebuild React's
        // stream byte for byte, so the resulting Flight artifact contains the
        // same bytes.
        //
        // Falls back to a second invocation with `RSC: 1` when the HTML has
        // no chunk scripts at all — covers a 200 HTML response that never
        // went through createRscEmbedTransform.
        // A special error's document embeds its boundary's payload, not the
        // page's, so the page's comes from an RSC request, as on a runtime miss.
        // A fallback shell is only ever resumed from its document, so it has
        // no payload artifact.
        let rscData =
          htmlRender.isSpecialError || fallbackShell
            ? null
            : extractRscPayloadFromPrerenderedHtml(html);
        if (rscData === null && !fallbackShell) {
          const rscHeaders = new Headers({ Accept: "text/x-component", RSC: "1" });
          if (prerenderRouteParamsHeader !== null) {
            rscHeaders.set(VINEXT_PRERENDER_ROUTE_PARAMS_HEADER, prerenderRouteParamsHeader);
          }
          if (isSpeculative) {
            rscHeaders.set(VINEXT_PRERENDER_SPECULATIVE_HEADER, "1");
          }
          // The RSC request carries its cache-busting `_rsc` param, which an
          // App page's RSC request otherwise redirects to add.
          const rscRequest = new Request(
            `http://localhost${await createRscRequestUrl(requestPath, rscHeaders)}`,
            { headers: rscHeaders },
          );
          const rscRes = await runWithHeadersContext(headersContextFromRequest(rscRequest), () =>
            rscHandler(rscRequest),
          );
          if (rscRes.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER) === "1") {
            await rscRes.body?.cancel();
            return prerenderRenderErrorResult(routePattern, {
              path: urlPath,
              headers: rscRes.headers,
            });
          }
          if (!rscRes.ok) {
            await rscRes.body?.cancel();
            throw new Error(
              `[vinext] prerenderApp: RSC fallback returned ${rscRes.status} for ${urlPath}`,
            );
          }
          rscData = new Uint8Array(await rscRes.arrayBuffer());
        }

        // A dynamic page's own payload is a request's, so only a Cache
        // Components page, whose static shell is not, has segments then.
        // A Cache Components fallback shell is only measured: Next.js collects
        // its route's hints from it, but no page is served its segments.
        const segmentResult =
          (isFallback && config.cacheComponents !== true) ||
          htmlRender.isSpecialError ||
          (isDynamicRender && config.cacheComponents !== true)
            ? undefined
            : await writePrerenderSegmentData({
                rscHandler,
                urlPath,
                routePattern,
                rscData,
                cacheComponents: config.cacheComponents === true,
                outDir,
                exportBasePath: mode === "export" ? (config.basePath ?? "") : null,
                prerenderRouteParamsHeader,
                measureOnly: isFallback,
              });
        const segments = segmentResult?.segments;
        // Like Next.js's build (export/routes/app-page.ts collectPrefetchHints),
        // every prerendered route gets a prefetch hint tree, asked for after
        // its segments: the segment data collector measures the responses it
        // just split (the static shell's under Cache Components) and bundles
        // them by that tree, which every page of the route shares
        // (recordBuildPrefetchHints). A page no collector split is measured
        // from its payload without Cache Components; with them it has no
        // static shell, and no tree, as in Next.js's prefetch-hints.json.
        // Without prefetchInlining the tree carries the base hints only
        // (collect-segment-data.tsx, `inlining === false`). The server answers
        // 404 for a path it does not match to this route (a rewrite or a route
        // handler), or one without a tree.
        // The segment-data server measured it alongside the segments, which a
        // separate request, sent to the next server of a render pool, can miss.
        let prefetchHints: TreePrefetch | undefined = segmentResult?.prefetchHints;
        // A dynamic page without Cache Components is never prerendered in
        // Next.js, so it has no tree either.
        if (
          prefetchHints === undefined &&
          !isFallback &&
          (config.cacheComponents === true ? true : rscData !== null && !isDynamicRender)
        ) {
          const search = new URLSearchParams({ pathname: urlPath, pattern: routePattern });
          const hintsResponse = await rscHandler(
            new Request(`http://localhost${VINEXT_PRERENDER_PREFETCH_HINTS_PATH}?${search}`, {
              body: (rscData ?? new Uint8Array()).slice().buffer,
              headers: { "content-type": "application/octet-stream" },
              method: "POST",
            }),
          );
          if (hintsResponse.status === 404) {
            await hintsResponse.body?.cancel();
          } else if (!hintsResponse.ok) {
            const detail = await hintsResponse.text();
            throw new Error(
              `[vinext] prerenderApp: prefetch hint collection returned ${hintsResponse.status} for ${urlPath}: ${detail}`,
            );
          } else {
            prefetchHints = (await hintsResponse.json()) as TreePrefetch;
          }
        }

        // Next.js puts the page-global ShouldAttemptStaticShell hint on every
        // node of the route's tree (collect-segment-data.tsx, `baseHints`).
        if (prefetchHints && segmentResult?.shouldAttemptStaticShell) {
          prefetchHints = withUniformPrefetchHints(
            prefetchHints,
            PREFETCH_HINT_SHOULD_ATTEMPT_STATIC_SHELL,
          );
        }
        // And ShouldAttemptStaticPrefetch, which only a static shell has.
        if (prefetchHints && segmentResult?.shouldAttemptStaticPrefetch) {
          prefetchHints = withUniformPrefetchHints(
            prefetchHints,
            PREFETCH_HINT_SHOULD_ATTEMPT_STATIC_PREFETCH,
          );
        }

        if (isDynamicRender) {
          const postponedShell = await renderPostponedShell();
          if (blockingShellError !== null) {
            return { route: routePattern, status: "error", error: blockingShellError, fatal: true };
          }
          return {
            route: routePattern,
            status: "skipped",
            reason: "dynamic",
            ...(prefetchHints ? { prefetchHints } : {}),
            ...(segments || postponedShell ? { path: urlPath } : {}),
            ...(segments ? { segments } : {}),
            ...(postponedShell ? { postponedShell } : {}),
          };
        }

        const outputFiles: string[] = [];

        // Write HTML
        const htmlOutputPath = getOutputPath(
          urlPath,
          config.trailingSlash,
          mode === "export" ? config.basePath : "",
        );
        const htmlFullPath = resolvePrerenderOutputFile(outDir, htmlOutputPath);
        fs.mkdirSync(path.dirname(htmlFullPath), { recursive: true });
        fs.writeFileSync(htmlFullPath, html, "utf-8");
        outputFiles.push(htmlOutputPath);

        // Next.js writes export-mode Flight payloads as `.txt` so a plain
        // static host serves a portable `text/plain` content type. Normal
        // server prerenders retain vinext's internal `.rsc` artifact shape.
        const rscOutputPath = getRscOutputPath(urlPath, {
          mode,
          trailingSlash: config.trailingSlash,
          basePath: mode === "export" ? config.basePath : "",
        });
        const rscFullPath = resolvePrerenderOutputFile(outDir, rscOutputPath);
        if (rscData !== null) {
          fs.mkdirSync(path.dirname(rscFullPath), { recursive: true });
          fs.writeFileSync(rscFullPath, rscData);
          outputFiles.push(rscOutputPath);
        }

        // A request resumes the shell from this private artifact, seeded as
        // the shell entry's `postponed` value. An empty shell renders blocking,
        // and keeps only its generated params. An earlier build's sidecar is
        // removed first.
        const postponedFullPath = resolvePrerenderOutputFile(
          outDir,
          getPostponedOutputPath(urlPath),
        );
        fs.rmSync(postponedFullPath, { force: true });
        if (fallbackShell) {
          const hasPrelude = hasAppPprFallbackShellPrelude(fallbackShell.html);
          const state = hasPrelude ? parseAppPprShellState(fallbackShell.state ?? undefined) : null;
          fs.writeFileSync(
            postponedFullPath,
            formatAppPprShellState({
              prelude: state?.prelude ?? false,
              postponed: state?.postponed ?? null,
              resumeDataCache: state?.resumeDataCache ?? null,
              generated: generatedParams === undefined ? [] : generatedParams,
            }),
            "utf-8",
          );
        }

        const renderedCacheControl = resolveRenderedCacheControl(
          htmlRender.requestCacheLife ?? {},
          htmlCacheControl,
          config.expireTime,
        );
        const renderedRevalidate =
          typeof revalidate === "number"
            ? renderedCacheControl.revalidate === undefined
              ? revalidate
              : Math.min(revalidate, renderedCacheControl.revalidate)
            : (renderedCacheControl.revalidate ?? revalidate);

        // Seed the same unclamped claim the runtime write path persists.
        const renderedStale = resolveClientStaleTimeSeconds(htmlRender.requestCacheLife);

        return {
          route: routePattern,
          status: "rendered",
          outputFiles,
          revalidate: renderedRevalidate,
          ...(typeof renderedRevalidate === "number"
            ? { expire: renderedCacheControl.expire }
            : {}),
          ...(renderedStale === undefined ? {} : { stale: renderedStale }),
          router: "app",
          ...(htmlRender.tags.length > 0 ? { tags: htmlRender.tags } : {}),
          ...(htmlRender.linkHeader || htmlRender.specialErrorLocation !== null
            ? {
                headers: {
                  ...(htmlRender.linkHeader ? { link: htmlRender.linkHeader } : {}),
                  ...(htmlRender.specialErrorLocation !== null
                    ? { location: htmlRender.specialErrorLocation }
                    : {}),
                },
              }
            : {}),
          ...(htmlRender.isSpecialError ? { responseStatus: htmlRender.status } : {}),
          ...(urlPath !== routePattern ? { path: urlPath } : {}),
          ...(isFallback ? { fallback: true } : {}),
          ...(prefetchHints ? { prefetchHints } : {}),
          ...(segments ? { segments } : {}),
        };
      } catch (e) {
        recordRenderError(e);
        if ((isSpeculative || isFallback) && !(e instanceof PrerenderSegmentDataError)) {
          return { route: routePattern, status: "skipped", reason: "dynamic" };
        }
        const err = e as Error & { digest?: string };
        const base = config.enablePrerenderSourceMaps ? getErrorMessageWithStack(err) : err.message;
        const msg = err.digest ? `${base} (digest: ${err.digest})` : base;
        return { route: routePattern, status: "error", error: msg };
      }
    }

    // ── Spread rendering across a pool of production servers ──────────────
    // Only when we own the server (not a hybrid shared server) and there are
    // enough routes to outweigh the fork/startup cost. The main thread keeps
    // collecting HTML/RSC and writing files; the forked servers render on
    // their own cores.
    if (!options._prodServer && prerenderPoolAvailable()) {
      const poolSize = resolvePrerenderPoolSize(
        urlsToRender.length,
        config.staticGeneration,
        options.concurrency,
      );
      if (poolSize > 1) {
        renderPool = await startOptionalPrerenderServerPool(
          buildOutDir,
          poolSize,
          rscBundlePath,
          serverDir,
          options.clientDir,
        );
        if (renderPool) renderPorts = renderPool.ports;
      }
    }

    // Each render server takes `staticGenerationMaxConcurrency` routes at a
    // time, as a Next.js static worker does (export/worker.ts), and a failed
    // route is attempted `staticGenerationRetryCount` times.
    let completedApp = 0;
    const retryAppRoute = createStaticGenerationRetry<UrlToRender, PrerenderRouteResult>({
      maxAttempts: config.staticGeneration.retryCount,
      label: ({ routePattern, urlPath }) =>
        routePattern !== urlPath ? `${routePattern}: ${urlPath}` : urlPath,
      onResult: ({ urlPath }, result) => {
        onProgress?.({
          completed: ++completedApp,
          total: urlsToRender.length,
          route: urlPath,
          status: result.status,
        });
      },
    });
    const appResults = await runWithConcurrency(
      urlsToRender,
      resolvePrerenderConcurrency(renderPorts.length, config.staticGeneration, options.concurrency),
      retryAppRoute(renderUrl),
    );
    results.push(...appResults);

    // Fail loudly if a render worker crashed mid-build (otherwise its routes
    // fail with connection errors recorded as non-fatal → partial output).
    assertRenderServersHealthy();

    const outputFiles =
      mode === "export" && metadataRoutes.length > 0
        ? emitStaticMetadataFiles(metadataRoutes, outDir, config.basePath)
        : [];

    // ── Render 404 page ───────────────────────────────────────────────────────
    // Like `next build`, which prerenders `/_not-found` on its own, the
    // prerender endpoint renders the root not-found page (or the default
    // Next.js 404) without routing, so no route, redirect, middleware or
    // rewrite can answer for it. Write it to 404.html for static deployment.
    // The endpoint is requested without the basePath, like the other
    // prerender endpoints, and only that form passes the server's secret gate.
    // Ported from Next.js 16.4.6: packages/next/src/build/route-discovery.ts
    // (the `/_not-found` entry)
    let notFoundWritten = false;
    try {
      const notFoundRequest = new Request(`http://localhost${VINEXT_PRERENDER_NOT_FOUND_PATH}`);
      const notFoundRes = await runWithHeadersContext(
        headersContextFromRequest(notFoundRequest),
        () => rscHandler(notFoundRequest),
      );
      // Rendered without routing, any error is the not-found page's own,
      // including the marked 403 of a build missing its prerender secret.
      // Unmarked, any other status is one the page answered itself.
      if (notFoundRes.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER) !== null) {
        await notFoundRes.body?.cancel();
        results.push(notFoundRenderErrorResult(notFoundRes));
      } else if (notFoundRes.status === 404) {
        const html404 = await notFoundRes.text();
        results.push({
          route: "/404",
          status: "rendered",
          outputFiles: emitStatic404Files(outDir, html404, config.trailingSlash),
          revalidate: false,
          router: "app",
        });
        // Next.js gives an app with App pages a `/_not-found` entry, whose
        // export takes 404.html over the Pages Router's; an app directory
        // without pages has none, so its Pages Router 404 stays.
        // Ported from Next.js 16.4.6: packages/next/src/build/route-discovery.ts
        notFoundWritten = routes.some((route) => route.pagePath !== null);
      }
    } catch (e) {
      // No custom 404. When the render-worker pool is active, a transport
      // failure here is still captured by assertHealthy() below so a crashed
      // worker cannot silently skip an existing custom 404 (mirrors the
      // Pages Router 404 path).
      recordRenderError(e);
    }
    // Close the workers before the final check (see the Pages Router path).
    await renderPool?.close();
    await ownedProdServerHandle?.close();
    assertRenderServersHealthy();

    // ── Write vinext-prerender.json ───────────────────────────────────────────
    if (!skipManifest)
      writePrerenderIndex(results, manifestDir, {
        buildId: config.buildId,
        trailingSlash: config.trailingSlash,
      });

    return {
      routes: results,
      ...(outputFiles.length > 0 ? { outputFiles } : {}),
      notFoundWritten,
    };
  } finally {
    try {
      if (renderPool) await renderPool.close();
      setCacheHandler(previousHandler);
      if (ownedProdServerHandle) await ownedProdServerHandle.close();
    } finally {
      restorePrerenderPhase();
    }
  }
}

/** NAME_MAX of the common file systems (ext4, APFS, NTFS): one path part's length. */
const MAX_FILE_NAME_BYTES = 255;

type PrerenderSegmentDataResponse =
  | {
      entry: "static-shell";
      value: {
        rscData: string;
        headers?: Record<string, string | string[]> | null;
        segmentData: Record<string, string>;
      };
      cacheControl: { revalidate: number | false; expire?: number; stale?: number };
      tags?: string[];
      shouldAttemptStaticShell: boolean;
      shouldAttemptStaticPrefetch: boolean;
    }
  | { entry: "rsc"; segmentData: Record<string, string> };

function isBase64Record(value: unknown): value is Record<string, string> {
  return isUnknownRecord(value) && Object.values(value).every((item) => typeof item === "string");
}

function parsePrerenderSegmentDataResponse(value: unknown): PrerenderSegmentDataResponse {
  if (isUnknownRecord(value) && value.entry === "rsc" && isBase64Record(value.segmentData)) {
    return { entry: "rsc", segmentData: value.segmentData };
  }
  if (
    isUnknownRecord(value) &&
    value.entry === "static-shell" &&
    isUnknownRecord(value.value) &&
    typeof value.value.rscData === "string" &&
    isBase64Record(value.value.segmentData) &&
    isUnknownRecord(value.cacheControl) &&
    (typeof value.cacheControl.revalidate === "number" || value.cacheControl.revalidate === false)
  ) {
    const { expire, stale } = value.cacheControl;
    const headers = value.value.headers;
    return {
      entry: "static-shell",
      value: {
        rscData: value.value.rscData,
        segmentData: value.value.segmentData,
        ...(isUnknownRecord(headers)
          ? { headers: headers as Record<string, string | string[]> }
          : {}),
      },
      cacheControl: {
        revalidate: value.cacheControl.revalidate,
        ...(typeof expire === "number" ? { expire } : {}),
        ...(typeof stale === "number" ? { stale } : {}),
      },
      ...(Array.isArray(value.tags)
        ? { tags: value.tags.filter((tag): tag is string => typeof tag === "string") }
        : {}),
      shouldAttemptStaticShell: value.shouldAttemptStaticShell === true,
      shouldAttemptStaticPrefetch: value.shouldAttemptStaticPrefetch === true,
    };
  }
  throw new Error("unexpected segment data response");
}

/**
 * Split a prerendered page into its per-segment prefetch responses, as
 * Next.js's build writes `<route>.segments/` beside the page's `.rsc`
 * (export/routes/app-page.ts, collectSegmentData). The prerender server runs
 * the same collector a request does (server/app-segment-data.ts): a Cache
 * Components page answers with its static shell and the shell's segments, any
 * other static page with the segments of the payload sent to it. A 404 means
 * the path has none (a dynamic page without a shell, a rewrite, a redirect).
 *
 * Each response is written as a file, and the returned manifest entry tells
 * the seeders which entry they join. Fallback shells have none here: their
 * segments are produced and stored on the first request.
 *
 * `shouldAttemptStaticShell` is the route's ShouldAttemptStaticShell hint, as
 * the Cache Components answer reports it; the caller puts it on every node of
 * the route's prefetch hint tree.
 */
async function writePrerenderSegmentData(options: {
  rscHandler: (request: Request) => Promise<Response>;
  urlPath: string;
  routePattern: string;
  /** The page's payload, sent for a page without Cache Components. */
  rscData: Uint8Array | null;
  cacheComponents: boolean;
  outDir: string;
  /** Export output is served as files under the basePath, and has no static shell entry. */
  exportBasePath: string | null;
  /**
   * The render's route params (a fallback shell's fallback param names), so
   * the page's dispatch renders the same shell the document did.
   */
  prerenderRouteParamsHeader?: string | null;
  /**
   * Only measure the route's hint tree, writing and listing no segments: a
   * fallback shell is never served as a page's segments, but Next.js still
   * collects its route's prefetch hints from it (export/routes/app-page.ts).
   */
  measureOnly?: boolean;
}): Promise<{
  segments?: PrerenderManifestSegments;
  /** The route's hint tree, measured by the server that split the segments. */
  prefetchHints?: TreePrefetch;
  shouldAttemptStaticShell: boolean;
  shouldAttemptStaticPrefetch?: boolean;
}> {
  if (!options.cacheComponents && options.rscData === null) {
    return { shouldAttemptStaticShell: false };
  }
  const search = new URLSearchParams({ pathname: options.urlPath, pattern: options.routePattern });
  const requestHeaders = new Headers();
  if (options.prerenderRouteParamsHeader) {
    requestHeaders.set(VINEXT_PRERENDER_ROUTE_PARAMS_HEADER, options.prerenderRouteParamsHeader);
  }
  if (!options.cacheComponents && options.rscData !== null) {
    requestHeaders.set("content-type", "application/octet-stream");
  }
  const response = await options.rscHandler(
    new Request(`http://localhost${VINEXT_PRERENDER_SEGMENT_DATA_PATH}?${search}`, {
      method: "POST",
      headers: requestHeaders,
      ...(options.cacheComponents || options.rscData === null
        ? {}
        : { body: options.rscData.slice().buffer }),
    }),
  );
  if (response.status === 404) {
    await response.body?.cancel();
    return { shouldAttemptStaticShell: false };
  }
  if (!response.ok) {
    const detail = await response.text();
    throw new PrerenderSegmentDataError(
      `[vinext] prerenderApp: segment data collection returned ${response.status} for ${options.urlPath}: ${detail}`,
    );
  }
  let data: PrerenderSegmentDataResponse;
  let prefetchHints: TreePrefetch | undefined;
  try {
    const json: unknown = await response.json();
    // The segment-data endpoint adds the hint tree its server measured
    // (app-rsc-handler.ts), so a render pool never splits the two.
    if (isUnknownRecord(json) && isUnknownRecord(json.prefetchHints)) {
      prefetchHints = json.prefetchHints as TreePrefetch;
    }
    data = parsePrerenderSegmentDataResponse(json);
  } catch (error) {
    throw new PrerenderSegmentDataError(
      `[vinext] prerenderApp: segment data collection for ${options.urlPath} returned ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const segmentData = data.entry === "rsc" ? data.segmentData : data.value.segmentData;
  const keys = Object.keys(segmentData);
  for (const key of keys) {
    // A key is a header value the client sends; one that isn't could name a
    // file outside the route's directory.
    if (parseSegmentPrefetchHeader(key) === null) {
      throw new PrerenderSegmentDataError(
        `[vinext] prerenderApp: segment data for ${options.urlPath} has an invalid key ${JSON.stringify(key)}`,
      );
    }
  }
  const shouldAttemptStaticShell = data.entry === "static-shell" && data.shouldAttemptStaticShell;
  // Like Next.js, a static prefetch needs a static shell: session data that
  // deopts the shell deopts the prefetch (collect-segment-data.tsx:413-424).
  const shouldAttemptStaticPrefetch =
    shouldAttemptStaticShell && data.entry === "static-shell" && data.shouldAttemptStaticPrefetch;
  const hints = prefetchHints ? { prefetchHints } : {};
  if (options.measureOnly)
    return { shouldAttemptStaticShell, shouldAttemptStaticPrefetch, ...hints };
  const isExport = options.exportBasePath !== null;
  const basePath = options.exportBasePath?.replace(/^\/+|\/+$/g, "") ?? "";
  const prefix = basePath === "" ? "" : `${basePath}/`;
  // An export is served by URL from a static host, so its files take the
  // names its client requests; it has no data cache, so no static shell entry.
  const files: Array<[relativePath: string, base64: string]> = keys.map((key) => [
    prefix +
      (isExport
        ? getStaticExportSegmentOutputPath(options.urlPath, key)
        : getSegmentOutputPath(options.urlPath, key)),
    segmentData[key]!,
  ]);
  if (data.entry === "static-shell" && !isExport) {
    files.push([getStaticShellRscOutputPath(options.urlPath), data.value.rscData]);
  }
  // `.segments` lengthens the route's last part past what its `.html` and
  // `.rsc` files take; one the file system can't name only loses the
  // segments, which then render on their first request.
  const tooLong = files.find(([relativePath]) =>
    relativePath.split("/").some((part) => Buffer.byteLength(part) > MAX_FILE_NAME_BYTES),
  );
  if (tooLong) {
    console.warn(
      `[vinext] prerenderApp: segment prefetch data for ${options.urlPath} left out: ${JSON.stringify(tooLong[0])} has a part longer than ${MAX_FILE_NAME_BYTES} bytes.`,
    );
    return { shouldAttemptStaticShell, shouldAttemptStaticPrefetch, ...hints };
  }
  for (const [relativePath, base64] of files) {
    const fullPath = resolvePrerenderOutputFile(options.outDir, relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, Buffer.from(base64, "base64"));
  }
  // Nothing seeds an export, so it lists no segments.
  if (isExport) return { shouldAttemptStaticShell, shouldAttemptStaticPrefetch, ...hints };
  if (data.entry === "rsc") {
    return { segments: { entry: "rsc", keys }, shouldAttemptStaticShell: false, ...hints };
  }
  return {
    segments: {
      entry: "static-shell",
      keys,
      revalidate: data.cacheControl.revalidate,
      ...(data.cacheControl.expire === undefined ? {} : { expire: data.cacheControl.expire }),
      ...(data.cacheControl.stale === undefined ? {} : { stale: data.cacheControl.stale }),
      ...(data.tags && data.tags.length > 0 ? { tags: data.tags } : {}),
      ...(data.value.headers ? { headers: data.value.headers } : {}),
    },
    shouldAttemptStaticShell,
    shouldAttemptStaticPrefetch,
    ...hints,
  };
}

/** Reads the special-error marker: the page's stored headers, or null. */
function readPrerenderSpecialErrorHeader(headers: Headers): { location: string | null } | null {
  const value = headers.get(VINEXT_PRERENDER_SPECIAL_ERROR_HEADER);
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null) return null;
    const location = (parsed as { location?: unknown }).location;
    return { location: typeof location === "string" ? location : null };
  } catch {
    return null;
  }
}

// ─── Build index ──────────────────────────────────────────────────────────────

/**
 * Write `vinext-prerender.json` to `outDir`.
 *
 * Contains a flat list of route results used during testing and as a seed for
 * ISR cache population at production startup. The `buildId` is included so
 * the seeding function can construct matching cache keys.
 */
export function writePrerenderIndex(
  routes: PrerenderRouteResult[],
  outDir: string,
  options?: { buildId?: string; trailingSlash?: boolean },
): void {
  const { buildId, trailingSlash } = options ?? {};
  // Produce a stripped-down version for the index (omit outputFiles detail)
  const indexRoutes = routes.map((r) => {
    if (r.status === "rendered") {
      return {
        route: r.route,
        status: r.status,
        revalidate: r.revalidate,
        ...(typeof r.revalidate === "number" ? { expire: r.expire } : {}),
        ...(typeof r.stale === "number" ? { stale: r.stale } : {}),
        router: r.router,
        ...(r.tags && r.tags.length > 0 ? { tags: r.tags } : {}),
        ...(r.routeSegments ? { routeSegments: r.routeSegments } : {}),
        ...(r.headers ? { headers: r.headers } : {}),
        ...(typeof r.responseStatus === "number" ? { responseStatus: r.responseStatus } : {}),
        ...(r.notFound ? { notFound: true as const } : {}),
        ...(r.redirectProps ? { redirectProps: r.redirectProps } : {}),
        ...(r.locale ? { locale: r.locale } : {}),
        ...(r.path ? { path: r.path } : {}),
        ...(r.fallback ? { fallback: true } : {}),
        ...(r.segments ? { segments: r.segments } : {}),
      };
    }
    if (r.status === "skipped") {
      return {
        route: r.route,
        status: r.status,
        reason: r.reason,
        // A dynamic Cache Components page still has its static shell's segments.
        ...(r.segments ? { path: r.path, segments: r.segments } : {}),
        // And its own shell, with the postponed state a request resumes.
        ...(r.postponedShell ? { path: r.path, postponedShell: r.postponedShell } : {}),
      };
    }
    return { route: r.route, status: r.status, error: r.error };
  });

  // One hint tree per route pattern: a route's segment shape is the same for
  // every path, so the first measured path stands for all of them, like
  // Next.js keeping one prefetch-hints.json entry per page.
  const prefetchHints: Record<string, TreePrefetch> = {};
  for (const route of routes) {
    if (
      (route.status === "rendered" || route.status === "skipped") &&
      route.prefetchHints !== undefined &&
      !(route.route in prefetchHints)
    ) {
      prefetchHints[route.route] = route.prefetchHints;
    }
  }

  const index = {
    ...(buildId ? { buildId } : {}),
    ...(typeof trailingSlash === "boolean" ? { trailingSlash } : {}),
    routes: indexRoutes,
    pregeneratedConcretePaths: buildPregeneratedConcretePathTable({ routes: indexRoutes }),
    ...(Object.keys(prefetchHints).length > 0 ? { prefetchHints } : {}),
  };
  fs.writeFileSync(
    path.join(outDir, "vinext-prerender.json"),
    JSON.stringify(index, null, 2),
    "utf-8",
  );
}
