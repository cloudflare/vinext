import type { CacheControlMetadata, CachedAppPageValue } from "vinext/shims/cache-handler";
import type { PprFallbackShellPrefetchStage } from "vinext/shims/ppr-fallback-shell";
import { getRequestExecutionContext } from "vinext/shims/request-context";
import { resolveClientStaleTimeSeconds } from "../utils/cache-control-metadata.js";
import { buildAppPageCacheTags, resolveStaticStaleTimeSeconds } from "./app-page-cache.js";
import {
  renderAppPageStaticShell,
  type AppPageDispatchRoute,
  type DispatchAppPageOptions,
} from "./app-page-dispatch.js";
import { NO_STORE_CACHE_CONTROL } from "./cache-control.js";
import { VINEXT_STATIC_SHELL_HEADER } from "./app-rsc-render-mode.js";
import {
  NEXT_CACHE_TAGS_HEADER,
  NEXT_ROUTER_STALE_TIME_HEADER,
  VINEXT_PRERENDER_CACHE_LIFE_HEADER,
  VINEXT_RENDERED_PATH_AND_SEARCH_HEADER,
} from "./headers.js";
import { mergeMiddlewareResponseHeaders } from "./middleware-response-headers.js";
import {
  collectAppPageSegmentData,
  type AppPageElementVaryParams,
  type AppSegmentFlightPrerender,
} from "./app-segment-data.js";
import type { AppRouteTreePrefetchRoute } from "./app-route-tree-prefetch.js";
import { isUnknownRecord } from "../utils/record.js";
import {
  appIsrAppShellRscKey,
  appIsrPrefetchShellRscKey,
  appIsrStaticShellRscKey,
  coalesceFallbackShellProduction,
  isrCacheControl,
  type ISRCacheEntry,
} from "./isr-cache.js";
import {
  readPrerenderCacheLifeHeader,
  readPrerenderCacheTagsHeader,
  resolveRenderedCacheControl,
} from "./prerender-cache-life-header.js";

/** Next.js's default `expireTime`. */
const DEFAULT_EXPIRE_SECONDS = 31_536_000;

/**
 * Headers a stored shell doesn't replay: they belong to the render's own
 * response, or carry the lifetime and tags the shell is stored with.
 */
const UNREPLAYED_HEADERS = new Set([
  "cache-control",
  "content-length",
  "content-encoding",
  "date",
  "set-cookie",
  "transfer-encoding",
  NEXT_CACHE_TAGS_HEADER,
  VINEXT_PRERENDER_CACHE_LIFE_HEADER,
  // The URL the producing request resolved to. Every query string of the page
  // shares the shell, so each request sends its own.
  VINEXT_RENDERED_PATH_AND_SEARCH_HEADER.toLowerCase(),
]);

function hasRuntimePrefetchConfig(module: unknown): boolean {
  if (!isUnknownRecord(module)) return false;
  const instant = module.unstable_instant;
  return isUnknownRecord(instant) && instant.prefetch === "runtime";
}

/**
 * Whether the page opts into a runtime prefetch through a segment's
 * `unstable_instant`, a parallel slot's included, which Next.js renders with
 * the request's cookies and params instead of serving the static shell
 * (`anySegmentHasRuntimePrefetchEnabled`).
 */
export function prefetchesAtRuntime(route: AppPageDispatchRoute & { page?: unknown }): boolean {
  return (
    route.layouts.some(hasRuntimePrefetchConfig) ||
    hasRuntimePrefetchConfig(route.page) ||
    Object.values(route.slots ?? {}).some(
      (slot) =>
        hasRuntimePrefetchConfig(slot.layout) ||
        (slot.configLayouts ?? []).some(hasRuntimePrefetchConfig) ||
        hasRuntimePrefetchConfig(slot.page ?? slot.default),
    )
  );
}

/** Mark a runtime prefetch's response, which a navigation reuses like its own. */
export function markRuntimePrefetchResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set(VINEXT_STATIC_SHELL_HEADER, "runtime");
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

/**
 * Whether a prefetch can get a Cache Components page's static shell. Like
 * Next.js, only a production page's own payload has one: draft mode or an
 * interception make it the page's. A search string doesn't: like Next.js's
 * static prefetch, the shell never renders search params, so every query
 * string of the page shares it.
 */
function canServeStaticShell<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  isDraftMode: boolean,
): boolean {
  return (
    options.isProduction &&
    options.pprRuntime !== undefined &&
    options.pprFallbackShell === undefined &&
    options.request.method === "GET" &&
    !isDraftMode &&
    options.interceptionContext === null &&
    options.dynamicConfig !== "force-dynamic"
  );
}

/**
 * Whether a prefetch can be prerendered at runtime. Unlike a static shell, it
 * renders the request's search params and the params a fallback shell leaves
 * out, since it's never shared.
 */
function canServeRuntimePrefetch<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  isDraftMode: boolean,
): boolean {
  return (
    options.isProduction &&
    options.pprRuntime !== undefined &&
    options.request.method === "GET" &&
    !isDraftMode &&
    options.interceptionContext === null &&
    options.dynamicConfig !== "force-dynamic"
  );
}

/**
 * Serve a shell to one request. The shell is shared, so the request's own
 * middleware headers and status merge over it, as they do over a cached page.
 */
function buildStaticShellResponse(
  value: CachedAppPageValue,
  options: Pick<
    DispatchAppPageOptions<AppPageDispatchRoute>,
    "middlewareContext" | "renderedPathAndSearch"
  >,
): Response {
  const { middlewareContext } = options;
  const headers = new Headers();
  for (const [name, headerValue] of Object.entries(value.headers ?? {})) {
    for (const item of Array.isArray(headerValue) ? headerValue : [headerValue]) {
      headers.append(name, item);
    }
  }
  // Each client keeps the shell for its own stale time, read from its headers.
  headers.set("Cache-Control", NO_STORE_CACHE_CONTROL);
  mergeMiddlewareResponseHeaders(headers, middlewareContext.headers);
  // Like Next.js's search-agnostic static prefetch, the shell is the requested
  // URL's, whichever query string produced it.
  if (options.renderedPathAndSearch) {
    headers.set(
      VINEXT_RENDERED_PATH_AND_SEARCH_HEADER,
      encodeURIComponent(options.renderedPathAndSearch),
    );
  }
  return new Response(value.rscData ?? null, {
    headers,
    status: middlewareContext.status ?? value.status ?? 200,
  });
}

/**
 * A static shell's segment responses, or null when they can't be collected:
 * the client then gets the shell whole, as before segment data existed.
 */
async function collectStaticShellSegmentData<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  rscData: ArrayBuffer,
  varyParams: AppPageElementVaryParams | null,
  includeFull = true,
): Promise<CachedAppPageValue["segmentData"] | null> {
  if (!options.prerenderToReadableStream) return null;
  try {
    return await collectAppPageSegmentData(rscData, {
      includeFull,
      params: options.params,
      // The collector re-encodes the shell's own decoded entries.
      prerender: options.prerenderToReadableStream as unknown as AppSegmentFlightPrerender,
      // A dispatch route is the route the tree is built from (its slots and
      // tree positions are the same fields).
      route: options.route as unknown as AppRouteTreePrefetchRoute,
      varyParams,
    });
  } catch (error) {
    console.error("[vinext] Static shell segment collection error:", error);
    return null;
  }
}

/**
 * The segment responses of a page without Cache Components, from the payload
 * its RSC entry stores (`appIsrRscKey`). The render tracks no per-element
 * params, so every segment is stored for the route's full params, and `/_full`
 * is left out: the entry's own `rscData` already is the whole payload.
 */
export function collectAppPageEntrySegmentData<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  rscData: ArrayBuffer,
): Promise<CachedAppPageValue["segmentData"] | null> {
  return collectStaticShellSegmentData(options, rscData, null, false);
}

/** A rendered static shell with the lifetime and tags it's stored with. */
export type AppPageStaticShellEntry = {
  cacheControl: CacheControlMetadata;
  tags: string[];
  value: CachedAppPageValue;
};

/**
 * Render a page's static shell. Null when the page has none: its render
 * failed, redirected or bailed out of the prerender.
 */
async function renderStaticShellEntry<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  isRuntimePrefetch = false,
  prefetchStage?: PprFallbackShellPrefetchStage,
): Promise<AppPageStaticShellEntry | null> {
  const { isPartial, response, varyParams } = await renderAppPageStaticShell(
    options,
    isRuntimePrefetch,
    prefetchStage,
  );
  const cacheControlHeader = response.headers.get("cache-control") ?? "";
  const rscData = await response.arrayBuffer();
  if (response.status !== 200 || rscData.byteLength === 0) {
    options.isrDebug?.("SKIP (static shell render)", options.cleanPathname);
    return null;
  }

  // The lifetime and tags the build records for a prerendered page.
  const requestCacheLife = readPrerenderCacheLifeHeader(response.headers);
  const staleSeconds = resolveClientStaleTimeSeconds(requestCacheLife);

  const headers: Record<string, string> = {};
  for (const [name, headerValue] of response.headers) {
    if (!UNREPLAYED_HEADERS.has(name)) headers[name] = headerValue;
  }
  headers[VINEXT_STATIC_SHELL_HEADER.toLowerCase()] = isPartial ? "partial" : "complete";
  // A client keeps the shell for its cacheLife's stale time, as Next.js keeps
  // a prefetched segment. A shell with no cacheLife claim gets
  // `staleTimes.static`, as Next.js's `createSelectStaleTime` selects.
  const clientStaleSeconds = staleSeconds ?? resolveStaticStaleTimeSeconds();
  if (clientStaleSeconds !== undefined) {
    headers[NEXT_ROUTER_STALE_TIME_HEADER.toLowerCase()] = String(Math.floor(clientStaleSeconds));
  }
  // The static shell's segments are split from it in the same write, as
  // Next.js collects a prerender's segment data from its own payload. The App
  // Shell and a runtime prefetch are other renders, which segment requests
  // don't read.
  const segmentData =
    !isRuntimePrefetch && prefetchStage === undefined
      ? await collectStaticShellSegmentData(options, rscData, varyParams)
      : null;
  const value: CachedAppPageValue = {
    kind: "APP_PAGE",
    html: "",
    rscData,
    headers,
    postponed: undefined,
    status: undefined,
    ...(segmentData ? { segmentData } : {}),
  };

  const renderedCacheControl = resolveRenderedCacheControl(
    requestCacheLife ?? {},
    cacheControlHeader,
    options.expireSeconds ?? DEFAULT_EXPIRE_SECONDS,
  );
  const revalidate = renderedCacheControl.revalidate ?? false;
  const cacheControl = isrCacheControl(revalidate, {
    expireSeconds: typeof revalidate === "number" ? renderedCacheControl.expire : undefined,
    staleSeconds,
  });
  const tags = buildAppPageCacheTags(
    options.cachePathname ?? options.cleanPathname,
    readPrerenderCacheTagsHeader(response.headers),
  );
  return { cacheControl, tags, value };
}

/**
 * A Cache Components page's static shell as the build prerenders it, with its
 * segment data, for the build's segment-data endpoint
 * (server/app-segment-prefetch.ts). Not stored.
 */
export function renderAppPageStaticShellEntry<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
): Promise<AppPageStaticShellEntry | null> {
  return renderStaticShellEntry(options);
}

/**
 * Whether a static App Shell attempt of the page holds without request data,
 * Next.js's `PrefetchHint.ShouldAttemptStaticShell`, which its prerender
 * records from the same render's `runtimeDataAccessed` tracking. vinext
 * renders the App Shell stage on its own for it.
 */
export async function shouldAttemptAppPageStaticShell<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
): Promise<boolean> {
  const { hasRuntimeDataAccess, response } = await renderAppPageStaticShell(
    options,
    false,
    "shell",
  );
  await response.body?.cancel();
  return response.status === 200 && !hasRuntimeDataAccess;
}

/**
 * Whether a static attempt of the page's prefetch stage holds without a
 * runtime request, Next.js's `PrefetchHint.ShouldAttemptStaticPrefetch`
 * (collect-segment-data.tsx:418-424, v16.4.6): its prerender read no session
 * data and left no URL data (search params, a fallback param) to a hole
 * through the `prefetch` stage (dynamic-rendering-utils.ts:401-477). vinext
 * renders that stage on its own for it.
 */
export async function shouldAttemptAppPageStaticPrefetch<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
): Promise<boolean> {
  const { hasRuntimeDataAccess, hasUrlDataAccess, response } = await renderAppPageStaticShell(
    options,
    false,
    "prefetch",
  );
  await response.body?.cancel();
  return response.status === 200 && !hasRuntimeDataAccess && !hasUrlDataAccess;
}

/**
 * Render a page's static shell and, with a key, store it, as the build would
 * have. Returns the shell, or null when the page has none.
 */
async function produceStaticShell<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  key: string | null,
  isRuntimePrefetch = false,
  prefetchStage?: PprFallbackShellPrefetchStage,
): Promise<CachedAppPageValue | null> {
  return (
    (await produceStaticShellEntry(options, key, isRuntimePrefetch, prefetchStage))?.value ?? null
  );
}

/** {@link produceStaticShell}, with the lifetime and tags the shell is stored with. */
async function produceStaticShellEntry<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  key: string | null,
  isRuntimePrefetch = false,
  prefetchStage?: PprFallbackShellPrefetchStage,
): Promise<AppPageStaticShellEntry | null> {
  const entry = await renderStaticShellEntry(options, isRuntimePrefetch, prefetchStage);
  if (entry === null) return null;
  const { cacheControl, tags, value } = entry;
  if (key === null) return entry;

  if (options.isrSetFallbackShell) {
    const write = options.isrSetFallbackShell(key, value, { cacheControl, tags }).catch((error) => {
      console.error("[vinext] ISR static shell cache write error:", error);
    });
    getRequestExecutionContext()?.waitUntil(write);
    // Requests sharing this production find the shell stored once it settles.
    await write;
  }
  options.isrDebug?.("STORE (static shell)", options.cleanPathname);
  return entry;
}

/**
 * Answer a Cache Components page's static-shell prefetch, as Next.js serves a
 * prefetch the page's prerendered payload. A page without a stored shell
 * renders it first, blocking, as a build without the page would; a stale one is
 * served while it regenerates. Returns null when the prefetch can't have one.
 *
 * With the `shell` stage, it's the page's App Shell instead, which a Partial
 * Prefetching route's automatic prefetch gets, stored under its own key.
 */
export async function serveAppPageStaticShellPrefetch<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  isDraftMode: boolean,
  /** The App Shell, or a static prefetch through the `prefetch` stage. */
  prefetchStage?: "shell" | "prefetch",
): Promise<Response | null> {
  if (!canServeStaticShell(options, isDraftMode)) return null;
  if (options.mountedSlotsHeader || options.regeneratesDataEntry === true) {
    // The client keeps the default-only slots it has mounted, so the shell
    // leaves them out. Like the page's other mounted-slot payloads, that
    // variant is rendered for the request, not stored. A render recomputing a
    // data entry renders the shell the entry may be read in, without storing
    // it, as the page's own render produces no shell: the stored shell
    // refreshes when it goes stale itself, as Next.js doesn't rewrite a
    // prerender when a data entry it read revalidates.
    let value: CachedAppPageValue | null;
    try {
      value = await produceStaticShell(options, null, false, prefetchStage);
    } catch (renderError) {
      console.error("[vinext] ISR static shell render error:", renderError);
      return null;
    }
    return value ? buildStaticShellResponse(value, options) : null;
  }
  const value = await readOrProduceStaticShell(options, prefetchStage);
  return value ? buildStaticShellResponse(value, options) : null;
}

/**
 * A page's stored static shell (its App Shell with the `shell` stage),
 * rendered and stored first when none is; a stale one is returned while it
 * regenerates. Null when the page has none, or it can't be read or rendered.
 * The caller has checked the request can have one (`canServeStaticShell`).
 */
async function readOrProduceStaticShell<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  prefetchStage?: "shell" | "prefetch",
): Promise<CachedAppPageValue | null> {
  return (await readOrProduceStaticShellEntry(options, prefetchStage))?.value ?? null;
}

/**
 * A static shell as a segment prefetch serves it: the value, the cache state
 * it was found in, and the lifetime it's stored with, from which the response
 * gets its `Cache-Control` (app-page-runtime.ts, v16.4.6, 2067-2119). No
 * lifetime for a shell rendered for the request and not stored.
 */
export type AppPageStaticShellRead = {
  cacheControl?: CacheControlMetadata;
  cacheState: "HIT" | "MISS" | "STALE";
  /**
   * One of a stored shell's segments, from the source it was read from, when
   * the store keeps them apart (`segmentDataStoredApart`).
   */
  readSegment?: (segmentKey: string) => Promise<ArrayBuffer | null>;
  value: CachedAppPageValue;
};

async function readOrProduceStaticShellEntry<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  prefetchStage?: "shell" | "prefetch",
): Promise<AppPageStaticShellRead | null> {
  const pathname = options.cachePathname ?? options.cleanPathname;
  const key =
    prefetchStage === "shell"
      ? appIsrAppShellRscKey(pathname)
      : prefetchStage === "prefetch"
        ? appIsrPrefetchShellRscKey(pathname)
        : appIsrStaticShellRscKey(pathname);
  const produce = () => produceStaticShellEntry(options, key, false, prefetchStage);
  const produced = (entry: AppPageStaticShellEntry | null): AppPageStaticShellRead | null =>
    entry && { cacheControl: entry.cacheControl, cacheState: "MISS", value: entry.value };

  let cached: ISRCacheEntry | null;
  try {
    cached = await (options.isrGetFallbackShell ?? options.isrGet)(key);
  } catch (isrReadError) {
    options.isrDebug?.("MISS (static shell read error)", options.cleanPathname);
    console.error("[vinext] ISR static shell cache read error:", isrReadError);
    return null;
  }

  const cachedValue = cached?.value.value;
  if (cached !== null && cached.isExpired !== true && cachedValue?.kind === "APP_PAGE") {
    if (cached.isStale) {
      (options.scheduleFallbackShellRegeneration ?? options.scheduleBackgroundRegeneration)(
        key,
        async () => {
          await coalesceFallbackShellProduction(key, produce);
        },
        { routerKind: "App Router", routePath: options.route.pattern, routeType: "render" },
      );
    }
    options.isrDebug?.(cached.isStale ? "STALE (static shell)" : "HIT (static shell)", key);
    const readSegment = options.isrGetFallbackShell
      ? options.isrGetFallbackShellSegment
      : options.isrGetSegment;
    return {
      cacheControl: cached.value.cacheControl,
      cacheState: cached.isStale ? "STALE" : "HIT",
      readSegment: readSegment && ((segmentKey) => readSegment(key, segmentKey)),
      value: cachedValue,
    };
  }

  options.isrDebug?.("RENDER (static shell)", options.cleanPathname);
  try {
    return produced(await coalesceFallbackShellProduction(key, produce));
  } catch (renderError) {
    options.isrDebug?.("MISS (static shell render error)", options.cleanPathname);
    console.error("[vinext] ISR static shell render error:", renderError);
    return null;
  }
}

/**
 * A Cache Components page's static shell for a segment prefetch
 * (server/app-segment-prefetch.ts), with its segment data: the stored one, else
 * rendered and stored. Null when the request can't have one, as a static-shell
 * prefetch would get none.
 */
export async function readAppPageStaticShellForSegments<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  isDraftMode: boolean,
): Promise<AppPageStaticShellRead | null> {
  if (!canServeStaticShell(options, isDraftMode)) return null;
  // A variant the shell isn't stored for renders for the request.
  if (options.mountedSlotsHeader || options.regeneratesDataEntry === true) {
    try {
      const value = await produceStaticShell(options, null);
      return value && { cacheState: "MISS", value };
    } catch (renderError) {
      console.error("[vinext] ISR static shell render error:", renderError);
      return null;
    }
  }
  return readOrProduceStaticShellEntry(options);
}

/**
 * Like Next.js, a runtime prefetch reads the "use cache" values the page's own
 * shell was built with, so the prefetch shows what the shell's HTML showed.
 * Next.js's server treats a `2` or `3` request as a dynamic RSC request
 * (build/templates/app-page-runtime.ts:356-358 and 563-574, v16.4.6), so it
 * loads the page's stored entry and resumes from its postponed state
 * (1470-1510), and the runtime prerender fills its caches from that resume data
 * cache first (server/app-render/app-render.tsx:1533-1538). A value a tag
 * revalidated after the shell was built is read fresh, as the seed read checks.
 * Test: test/e2e/app-dir/segment-cache/prefetch-runtime, "cache values are
 * consistent across HTML shell and runtime requests".
 */
async function seedRuntimePrefetchFromOwnShell<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
): Promise<void> {
  const { seedActionRerenderFromOwnShell } = await import("./app-page-ppr-runtime.js");
  await seedActionRerenderFromOwnShell(options);
}

/**
 * Answer a runtime prefetch, as Next.js prerenders it for the request: the
 * page's shell with the request's cookies, headers, params, search params and
 * private caches rendered, and only `connection()` and caches about to go stale left at their
 * Suspense fallbacks. It's never stored, as it holds the
 * request's data. Returns null when the prefetch can't be prerendered.
 *
 * `prefetchStage` is how far it renders: a Partial Prefetching route's
 * `<Link prefetch="navigation">` renders what follows `navigation()` too, and
 * its automatic prefetch of a runtime-prefetched route stops at the shell.
 */
export async function serveAppPageRuntimePrefetch<TRoute extends AppPageDispatchRoute>(
  options: DispatchAppPageOptions<TRoute>,
  isDraftMode: boolean,
  prefetchStage?: PprFallbackShellPrefetchStage,
): Promise<Response | null> {
  if (!canServeRuntimePrefetch(options, isDraftMode)) return null;
  let value: CachedAppPageValue | null;
  try {
    await seedRuntimePrefetchFromOwnShell(options);
    value = await produceStaticShell(options, null, true, prefetchStage);
  } catch (renderError) {
    console.error("[vinext] Runtime prefetch render error:", renderError);
    return null;
  }
  return value ? buildStaticShellResponse(value, options) : null;
}
