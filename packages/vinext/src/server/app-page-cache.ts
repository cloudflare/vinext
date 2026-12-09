import type { CachedAppPageValue, CacheControlMetadata } from "vinext/shims/cache-handler";
import {
  VINEXT_RSC_CONTENT_TYPE,
  VINEXT_RSC_VARY_HEADER,
  applyRscCompatibilityIdHeader,
  applyRscDeploymentIdHeader,
} from "./app-rsc-cache-busting.js";
import { applyCdnResponseHeaders } from "./cache-control.js";
import { decideIsr } from "./isr-decision.js";
import {
  VINEXT_MOUNTED_SLOTS_HEADER,
  VINEXT_PARAMS_HEADER,
  VINEXT_RENDERED_PATH_AND_SEARCH_HEADER,
  VINEXT_SPECIAL_ERROR_STATUS_HEADER,
} from "./headers.js";
import { applyClientStaleTimeHeader, applyEdgeRuntimeHeader } from "./app-page-response.js";
import { resolveClientStaleTimeSeconds } from "../utils/cache-control-metadata.js";
import { setCacheStateHeaders } from "./cache-headers.js";
import {
  buildAppPageCacheValue,
  isrCacheControl,
  resolveRouteExpireSeconds,
  type AppPageCacheSetter,
  type ISRCacheEntry,
} from "./isr-cache.js";
import { mergeMiddlewareResponseHeaders } from "./middleware-response-headers.js";
import { encodeCacheTag } from "../utils/encode-cache-tag.js";
import { APP_RSC_RENDER_MODE_NAVIGATION, type AppRscRenderMode } from "./app-rsc-render-mode.js";
import { hasQueryInvariantRenderProof, type RenderObservation } from "./cache-proof.js";
import {
  hasAppPprFallbackShellPrelude,
  isAppPprDynamicFallbackShellHtml,
} from "./app-ppr-fallback-shell.js";
import { buildPageCacheTags } from "./implicit-tags.js";
import { markFrameworkLinkHeaders } from "./app-response-header-provenance.js";
import type { AppPagePprShellResume } from "./app-page-stream.js";
import { sendAppPageDocument, type AppPageConditionalRequest } from "./app-page-etag.js";
import {
  appPageRenderTurnedDynamic,
  createAppPageStaticToDynamicError,
} from "./app-page-static-to-dynamic.js";
import {
  withCollectedSegmentData,
  type CollectAppPageSegmentData,
} from "./app-page-cache-finalizer.js";
export {
  finalizeAppPageHtmlCacheResponse,
  finalizeAppPageRscCacheResponse,
  scheduleAppPageRscCacheWrite,
} from "./app-page-cache-finalizer.js";

type AppPageDebugLogger = (event: string, detail: string) => void;
type AppPageCacheGetter = (key: string) => Promise<ISRCacheEntry | null>;
type AppPageBackgroundRegenerator = (key: string, renderFn: () => Promise<void>) => void;
type AppPageRscCacheKeyBuilder = (
  pathname: string,
  mountedSlotsHeader?: string | null,
  renderMode?: AppRscRenderMode,
  interceptionContext?: string | null,
  interceptionId?: string | null,
) => string;
export type AppPageCacheOutcomeMetric = Readonly<{
  artifact: "html" | "rsc";
  /**
   * Internal cache lookup key for debugging and tests. Runtime telemetry sinks should hash or
   * redact this value before export to avoid high-cardinality or user-derived labels.
   */
  cacheKey: string;
  outcome: "hit" | "miss" | "stale";
  reason:
    | "empty-entry"
    | "expired"
    | "no-entry"
    | "non-app-page-entry"
    | "own-shell-entry"
    | "query-variant-unproven"
    | "read-error"
    | "rewrite-target-prerender"
    | "served"
    | "stale-dynamic-rsc"
    | "stale-empty-entry";
}>;
type AppPageCacheOutcomeRecorder = (metric: AppPageCacheOutcomeMetric) => void;

type AppPageCacheRenderResult = {
  cacheControl?: CacheControlMetadata;
  /** Response headers stored with both entries, such as a redirect's `location`. */
  headers?: Record<string, string>;
  html: string;
  htmlRenderObservation: RenderObservation;
  linkHeader?: string;
  rscData: ArrayBuffer;
  rscRenderObservation: RenderObservation;
  /** The status of a render whose shell ended in a special error. */
  status?: number;
  /**
   * The route-level revalidate of the route this render regenerated, or null
   * when it has none and the render's cacheLife sets it. Undefined keeps the
   * matched route's read seed, as when the render regenerated that route.
   */
  revalidateSeconds?: number | null;
  /** The first error the render reported that Next.js never stores a render with. */
  reportedError?: { error: unknown };
  tags: string[];
  usedDynamicApi: boolean;
};

type BuildAppPageCachedResponseOptions = {
  cacheControl?: CacheControlMetadata;
  cacheState: "HIT" | "STALE";
  /** The request's conditional headers, which a stored document answers. */
  conditionalRequest?: AppPageConditionalRequest;
  expireSeconds?: number;
  isEdgeRuntime?: boolean;
  isRoutePPREnabled?: boolean;
  isRscRequest: boolean;
  middlewareHeaders?: Headers | null;
  middlewareStatus?: number | null;
  mountedSlotsHeader?: string | null;
  /** The current request's route params, which the client reads on RSC responses. */
  params?: Record<string, string | string[]>;
  /** The current request's path and query, which the client reads on RSC responses. */
  renderedPathAndSearch?: string | null;
  revalidateSeconds: number;
};

type ReadAppPageCacheResponseOptions = {
  cleanPathname: string;
  clearRequestContext: () => void;
  /** The request's conditional headers, which a stored document answers. */
  conditionalRequest?: AppPageConditionalRequest;
  isEdgeRuntime?: boolean;
  isRoutePPREnabled?: boolean;
  isRscRequest: boolean;
  /**
   * Splits a regenerated payload into the segment responses its RSC entry
   * carries, as the first write did (app-page-cache-finalizer.ts).
   */
  collectSegmentData?: CollectAppPageSegmentData;
  isrDebug?: AppPageDebugLogger;
  isrGet: AppPageCacheGetter;
  isrHtmlKey: (pathname: string) => string;
  isrRscKey: AppPageRscCacheKeyBuilder;
  isrSet: AppPageCacheSetter;
  interceptionContext?: string | null;
  interceptionId?: string | null;
  hasRequestSearchParams?: boolean;
  middlewareHeaders?: Headers | null;
  middlewareStatus?: number | null;
  mountedSlotsHeader?: string | null;
  /**
   * Receives what the read of the page's document, or of its RSC payload,
   * found under its key, where a path's own shell is stored too. Not called
   * for an RSC variant's read, nor when the read fails.
   */
  onPageEntryRead?: (cached: ISRCacheEntry | null) => void;
  /**
   * Resolves the current request's route params for a cached RSC response.
   * Called only once an entry can answer the request, since resolving them
   * may load route modules.
   */
  resolveParams?: () => Promise<Record<string, string | string[]>>;
  recordCacheOutcome?: AppPageCacheOutcomeRecorder;
  renderedPathAndSearch?: string | null;
  renderMode?: AppRscRenderMode;
  /**
   * After a rewrite (config or middleware), the key of the same artifact under
   * the resolved pathname, or null when the request was not rewritten. Its
   * entry is read only when the request's own key has none, and served only
   * when it is a fresh build-time prerender.
   */
  rewriteTargetKey?: (artifact: "html" | "rsc") => string | null;
  expireSeconds?: number;
  revalidateSeconds: number;
  /**
   * Whether this is an RSC request Next.js renders dynamically under PPR (one
   * that is not a prefetch, for a path not generated at build time), and so
   * never regenerates the page's document.
   */
  isDynamicRscRequest?: boolean;
  /**
   * Renders the page for its cache entries. `renderDocument` asks for the
   * document as an HTML request renders it, to be stored beside the RSC payload.
   */
  renderFreshPageForCache: (options: {
    renderDocument: boolean;
  }) => Promise<AppPageCacheRenderResult>;
  scheduleBackgroundRegeneration: AppPageBackgroundRegenerator;
};

type ServeAppPageFallbackShellCacheEntryOptions = {
  cached: ISRCacheEntry;
  clearRequestContext: () => void;
  /** The request's conditional headers, which a served shell answers. */
  conditionalRequest?: AppPageConditionalRequest;
  expireSeconds?: number;
  fallbackPathname: string;
  isEdgeRuntime?: boolean;
  isrDebug?: AppPageDebugLogger;
  middlewareHeaders?: Headers | null;
  middlewareStatus?: number | null;
  revalidateSeconds: number;
  /**
   * Resumes a dynamic shell, whose holes need a render. Returns the prelude
   * the render sends first, when the shell's document is one, and whether the
   * shell carried the resume data cache that render uses. An empty shell has
   * no prelude to serve, so its route renders blocking instead.
   */
  resumeDynamicShell: (
    value: CachedAppPageValue,
    hasPrelude: boolean,
  ) => { isResumed: boolean; resume: AppPagePprShellResume | null };
  rewriteHtml: (html: string) => string;
  /** Regenerate the stale shell in the background. */
  scheduleRegeneration: () => void;
};

function recordAppPageCacheOutcome(
  recordCacheOutcome: AppPageCacheOutcomeRecorder | undefined,
  input: AppPageCacheOutcomeMetric,
): void {
  try {
    recordCacheOutcome?.(input);
  } catch {
    // Metrics are observational only; telemetry failures must not alter cache serving behavior.
  }
}

export function buildAppPageCacheTags(pathname: string, extraTags: readonly string[]): string[] {
  // Strip trailing slash for the _N_T_ tag so it matches revalidatePath(),
  // which also strips trailing slash before building the tag.
  const stem = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  const tags = [pathname, `_N_T_${stem}`, "_N_T_/layout"];
  const segments = pathname.split("/");
  let built = "";
  for (let index = 1; index < segments.length; index++) {
    const segment = segments[index];
    if (segment) {
      built += `/${segment}`;
      tags.push(`_N_T_${built}/layout`);
    }
  }

  tags.push(`_N_T_${built}/page`);
  for (const tag of extraTags) {
    if (!tags.includes(tag)) {
      tags.push(tag);
    }
  }
  // Canonicalise to ASCII-safe form so path-derived tags from non-ASCII
  // pathnames match what `revalidatePath`/`revalidateTag` produce after
  // their own encoding pass.
  return tags.map(encodeCacheTag);
}

export function buildAppRouteCacheTags(
  pathname: string,
  extraTags: readonly string[],
  routeSegments: readonly string[],
): string[] {
  return buildPageCacheTags(pathname, [...extraTags], [...routeSegments], "route");
}

function buildAppPageCachedHeaders(options: {
  cacheControl: string;
  cacheState: BuildAppPageCachedResponseOptions["cacheState"];
  contentType: string;
  linkHeader?: string | string[];
  isEdgeRuntime?: boolean;
  middlewareHeaders?: Headers | null;
  mountedSlotsHeader?: string | null;
  params?: Record<string, string | string[]>;
  staleTimeSeconds?: number;
  storedHeaders?: CachedAppPageValue["headers"];
}): Headers {
  const headers = new Headers({
    "Content-Type": options.contentType,
    Vary: VINEXT_RSC_VARY_HEADER,
  });
  // Page artifacts served from the origin store get their cache headers from the
  // CDN adapter (default: a single Cache-Control identical to the prior behavior).
  applyCdnResponseHeaders(headers, { cacheControl: options.cacheControl });
  setCacheStateHeaders(headers, options.cacheState);
  applyEdgeRuntimeHeader(headers, options.isEdgeRuntime);

  // Set before middleware's headers merge, so middleware's value wins as it
  // does on a fresh RSC response.
  if (options.params && Object.keys(options.params).length > 0) {
    headers.set(VINEXT_PARAMS_HEADER, encodeURIComponent(JSON.stringify(options.params)));
  }
  if (options.mountedSlotsHeader) {
    headers.set(VINEXT_MOUNTED_SLOTS_HEADER, options.mountedSlotsHeader);
  }

  applyClientStaleTimeHeader(headers, options.staleTimeSeconds);

  // The page's stored headers, such as a redirect's `location`, precede this
  // request's middleware headers, as on a fresh special-error response.
  for (const [name, value] of Object.entries(options.storedHeaders ?? {})) {
    // The renderer's Link is appended after middleware's, below.
    if (name.toLowerCase() === "link") continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }

  mergeMiddlewareResponseHeaders(headers, options.middlewareHeaders ?? null);
  if (options.linkHeader) {
    if (Array.isArray(options.linkHeader)) {
      for (const value of options.linkHeader) headers.append("Link", value);
    } else {
      headers.append("Link", options.linkHeader);
    }
  }
  return headers;
}

function getCachedAppPageValue(entry: ISRCacheEntry | null): CachedAppPageValue | null {
  return entry?.value.value && entry.value.value.kind === "APP_PAGE" ? entry.value.value : null;
}

function resolveRegeneratedAppPageCacheControl(options: {
  expireSeconds?: number;
  renderCacheControl?: CacheControlMetadata;
  routeRevalidateSeconds: number | null;
}): CacheControlMetadata {
  const renderRevalidateSeconds = options.renderCacheControl?.revalidate;
  // The render's cacheLife lowers the route's revalidate, down to a
  // `revalidate = 0` route's zero, and sets it for a route without one. An
  // indefinite nested cache lifetime does not tighten the route's own finite
  // revalidation policy.
  let revalidateSeconds: number;
  if (typeof renderRevalidateSeconds === "number") {
    revalidateSeconds =
      options.routeRevalidateSeconds === null
        ? renderRevalidateSeconds
        : Math.min(options.routeRevalidateSeconds, renderRevalidateSeconds);
  } else {
    revalidateSeconds = options.routeRevalidateSeconds ?? 0;
  }

  return isrCacheControl(revalidateSeconds, {
    expireSeconds:
      options.renderCacheControl?.expire ??
      resolveRouteExpireSeconds(revalidateSeconds, options.expireSeconds),
    // Carry the regenerating render's own claim onto the refreshed entry, so a
    // background regen does not quietly drop it and widen client reuse.
    staleSeconds: resolveClientStaleTimeSeconds(options.renderCacheControl),
  });
}

/**
 * When a regeneration fails, Next.js re-stores the previous entry with a short
 * revalidate so it isn't retried on every request
 * (`server/response-cache/index.ts`). `revalidate = false`, which vinext holds
 * as Infinity, retries after 3 s like Next.js's `revalidate || 3`.
 */
function resolveRegenerationFailureCacheControl(
  previous: CacheControlMetadata,
): CacheControlMetadata {
  const previousRevalidate =
    typeof previous.revalidate === "number" && Number.isFinite(previous.revalidate)
      ? previous.revalidate
      : 0;
  const revalidate = Math.min(Math.max(previousRevalidate || 3, 3), 30);
  return {
    revalidate,
    ...(previous.expire === undefined ? {} : { expire: Math.max(revalidate + 3, previous.expire) }),
    // The client reuse bound belongs to the stored payload, which is unchanged.
    ...(previous.stale === undefined ? {} : { stale: previous.stale }),
  };
}

/**
 * Re-stores a key's previous entry with a backoff policy after a failed render,
 * as Next.js does. Another render can write the key too (an HTML one also
 * writes the RSC key), so a newer entry is left alone. A missing one is
 * restored, as Next.js restores unconditionally.
 *
 * A background regeneration never revives an expired entry, which must not be
 * served. An on-demand revalidation does (`reviveExpired`), as Next.js
 * re-stores whatever it read before it revalidated.
 */
export async function keepPreviousAppPageEntry(
  cache: { isrGet: AppPageCacheGetter; isrSet: AppPageCacheSetter },
  key: string,
  previous: ISRCacheEntry,
  options?: { reviveExpired?: boolean },
): Promise<void> {
  const previousValue = getCachedAppPageValue(previous);
  const previousCacheControl = previous.value.cacheControl;
  // Its tags come from its render observation; an entry without one can't be
  // re-stored with the tags it was written with, so it is left alone.
  const previousTags = previousValue?.renderObservation?.cacheTags;
  if (!previousValue || !previousCacheControl || !previousTags) return;
  if (previous.isExpired && options?.reviveExpired !== true) return;
  try {
    const current = await cache.isrGet(key);
    if (!current || current.value.lastModified === previous.value.lastModified) {
      await cache.isrSet(key, previousValue, {
        cacheControl: resolveRegenerationFailureCacheControl(previousCacheControl),
        tags: [...previousTags],
      });
    }
  } catch (storeError) {
    // Report the render's own failure, not the store's.
    console.error(`[vinext] Failed to keep the previous entry for ${key}:`, storeError);
  }
}

/**
 * Next.js stamps every prerender with the stale time it collected. A render
 * that made no `cacheLife` claim keeps the `INFINITE_CACHE` sentinel, which
 * resolves to `experimental.staleTimes.static` (`createSelectStaleTime` in
 * `server/app-render/stale-time.ts`, applied by
 * `applyMetadataFromPrerenderResult` in `app-render.tsx`). Its client only
 * caches a navigation response for that long under
 * `experimental.cachedNavigations` (`fetch-server-response.ts`); otherwise the
 * value only dates prefetches. vinext's client reuses navigation responses for
 * any advertised stale time, so the unclaimed value is only advertised when
 * cached navigations are on.
 */
function resolveUnclaimedPrerenderStaleTimeSeconds(
  isRoutePPREnabled: boolean | undefined,
): number | undefined {
  if (isRoutePPREnabled !== true) return undefined;
  if (String(process.env.__NEXT_EXPERIMENTAL_CACHED_NAVIGATIONS) !== "true") return undefined;
  return resolveStaticStaleTimeSeconds();
}

/** `experimental.staleTimes.static`, the stale time of a prerender with no `cacheLife` claim. */
export function resolveStaticStaleTimeSeconds(): number | undefined {
  const raw = process.env.__NEXT_CLIENT_ROUTER_STATIC_STALETIME;
  // Next.js' default `staleTimes.static` when the plugin define is absent.
  const seconds = raw === undefined || raw === "" ? 300 : Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.floor(seconds) : undefined;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export function buildAppPageCachedResponse(
  cachedValue: CachedAppPageValue,
  options: BuildAppPageCachedResponseOptions,
): Response | null {
  // Preserve the legacy fallback semantics from the generated entry: invalid
  // falsy statuses still fall back to 200 rather than being forwarded through.
  const storedStatus = cachedValue.status || 200;
  const isRedirect = isRedirectStatus(storedStatus);
  const isHttpErrorFallbackStatus =
    storedStatus === 401 || storedStatus === 403 || storedStatus === 404;
  // As in Next.js, an RSC response carries a redirect in its payload, so a
  // stored redirect is sent as a 200 with its `location`. With PPR, an RSC
  // response is always a 200.
  const replayStatus =
    options.isRscRequest && (isRedirect || options.isRoutePPREnabled === true) ? 200 : storedStatus;
  // The status of a stored special error is the page's own, which middleware
  // can't override, as on a fresh render.
  const isSpecialErrorStatus = isRedirect || isHttpErrorFallbackStatus;
  const status = isSpecialErrorStatus ? replayStatus : (options.middlewareStatus ?? replayStatus);
  const { cacheControl } = decideIsr({
    cacheState: options.cacheState,
    kind: "app-page",
    revalidateSeconds: options.revalidateSeconds,
    expireSeconds: options.expireSeconds,
    cacheControlMeta: options.cacheControl,
  });
  // Replay the producing render's claim verbatim, not aged — Next.js re-emits
  // the stored header unchanged on every hit, and the cached HTML body embeds
  // the same original value in its done-script.
  const staleTimeSeconds =
    resolveClientStaleTimeSeconds(options.cacheControl) ??
    resolveUnclaimedPrerenderStaleTimeSeconds(options.isRoutePPREnabled);
  if (options.isRscRequest) {
    if (!cachedValue.rscData) {
      return null;
    }

    const rscHeaders = buildAppPageCachedHeaders({
      cacheControl,
      cacheState: options.cacheState,
      contentType: VINEXT_RSC_CONTENT_TYPE,
      isEdgeRuntime: options.isEdgeRuntime,
      middlewareHeaders: options.middlewareHeaders,
      mountedSlotsHeader: options.mountedSlotsHeader,
      // The params and path describe the current request, not the shared RSC
      // bytes, so a hit composes them as a fresh render does.
      params: options.params,
      staleTimeSeconds,
      storedHeaders: cachedValue.headers,
    });
    if (options.renderedPathAndSearch) {
      rscHeaders.set(
        VINEXT_RENDERED_PATH_AND_SEARCH_HEADER,
        encodeURIComponent(options.renderedPathAndSearch),
      );
    }
    applyRscCompatibilityIdHeader(rscHeaders);
    applyRscDeploymentIdHeader(rscHeaders);
    // The request stage sends it to a Link's segment prefetch as a 200.
    if (isHttpErrorFallbackStatus && status === storedStatus) {
      rscHeaders.set(VINEXT_SPECIAL_ERROR_STATUS_HEADER, String(storedStatus));
    }

    return new Response(cachedValue.rscData, {
      status,
      headers: rscHeaders,
    });
  }

  // A redirect's document is empty.
  if (typeof cachedValue.html !== "string" || (cachedValue.html.length === 0 && !isRedirect)) {
    return null;
  }

  const htmlHeaders = buildAppPageCachedHeaders({
    cacheControl,
    cacheState: options.cacheState,
    contentType: "text/html; charset=utf-8",
    isEdgeRuntime: options.isEdgeRuntime,
    linkHeader: cachedValue.headers?.link,
    middlewareHeaders: options.middlewareHeaders,
    staleTimeSeconds,
    storedHeaders: cachedValue.headers,
  });

  const response = new Response(cachedValue.html, {
    status,
    headers: htmlHeaders,
  });
  markFrameworkLinkHeaders(response.headers, cachedValue.headers?.link);
  // A stored document is the string Next.js sends with its ETag. Its RSC
  // payload, a Buffer, is sent without one.
  return sendAppPageDocument(response, cachedValue.html, options.conditionalRequest);
}

type ServeAppPageCachedHtmlOptions = {
  cached: ISRCacheEntry | null;
  cachedValue: CachedAppPageValue;
  clearRequestContext: () => void;
  conditionalRequest?: AppPageConditionalRequest;
  emptyDebugMessage: string;
  expireSeconds?: number;
  isEdgeRuntime?: boolean;
  isrDebug?: AppPageDebugLogger;
  middlewareHeaders?: Headers | null;
  middlewareStatus?: number | null;
  pathname: string;
  revalidateSeconds: number;
  scheduleRegeneration: () => void;
  stateDebugLabel: string;
};

async function serveAppPageCachedHtml(
  options: ServeAppPageCachedHtmlOptions,
  transformValue?: (value: CachedAppPageValue) => CachedAppPageValue,
): Promise<Response | null> {
  if (options.cached?.isExpired) {
    options.isrDebug?.("MISS (expired)", options.pathname);
    return null;
  }

  if (typeof options.cachedValue.html !== "string" || options.cachedValue.html.length === 0) {
    if (options.cached?.isStale) {
      options.scheduleRegeneration();
    }
    options.isrDebug?.(options.emptyDebugMessage, options.pathname);
    return null;
  }

  const cacheState = options.cached?.isStale ? "STALE" : "HIT";
  if (options.cached?.isStale) {
    options.scheduleRegeneration();
  }

  const responseValue = transformValue ? transformValue(options.cachedValue) : options.cachedValue;
  const response = buildAppPageCachedResponse(responseValue, {
    cacheState,
    cacheControl: options.cached?.value.cacheControl,
    conditionalRequest: options.conditionalRequest,
    expireSeconds: options.expireSeconds,
    isEdgeRuntime: options.isEdgeRuntime,
    isRscRequest: false,
    middlewareHeaders: options.middlewareHeaders,
    middlewareStatus: options.middlewareStatus,
    revalidateSeconds: options.revalidateSeconds,
  });

  if (!response) return null;

  options.isrDebug?.(`${cacheState} (${options.stateDebugLabel})`, options.pathname);
  options.clearRequestContext();
  return response;
}

export async function readAppPageCacheResponse(
  options: ReadAppPageCacheResponseOptions,
): Promise<Response | null> {
  if (options.isRscRequest && options.mountedSlotsHeader) {
    options.isrDebug?.("MISS (mounted slots RSC variant)", options.cleanPathname);
    return null;
  }

  const isrKey = options.isRscRequest
    ? options.isrRscKey(
        options.cleanPathname,
        null,
        options.renderMode,
        options.interceptionContext,
        options.interceptionId,
      )
    : options.isrHtmlKey(options.cleanPathname);
  const artifact = options.isRscRequest ? "rsc" : "html";
  // Resolving params can load route modules, so its failure is the request's,
  // not a cache read error to turn into a MISS; it is rethrown past the catch.
  let paramsFailure: { error: unknown } | undefined;
  const resolveCachedResponseParams = async (cachedValue: CachedAppPageValue) => {
    if (!options.isRscRequest || !cachedValue.rscData) return undefined;
    try {
      return await options.resolveParams?.();
    } catch (error) {
      paramsFailure = { error };
      throw error;
    }
  };

  try {
    const cached = await options.isrGet(isrKey);
    const cachedValue = getCachedAppPageValue(cached);
    const isPageEntryKey =
      !options.isRscRequest || isrKey === options.isrRscKey(options.cleanPathname, null);
    if (isPageEntryKey) {
      options.onPageEntryRead?.(cached);
    }

    // Next.js keys a page's cache entry by the resolved pathname
    // (build/templates/app-page.ts), so a URL a rewrite maps to a prerendered
    // path serves that prerender. Here a rewritten request has an entry of
    // its own, keyed by its source pathname too (usePathname() reads it), so
    // its renders never land in the destination's entry. Before that entry
    // exists, the destination's build-time prerender answers, as in Next.js,
    // where the build writes the destination's key alone: without this, no
    // rewritten URL ever read a prerender (cloudflare/vinext#3672). A stale
    // or runtime-rendered destination entry is left to the destination: the
    // request renders and stores its own entry instead.
    if (!cached && isPageEntryKey && options.rewriteTargetKey) {
      const targetKey = options.rewriteTargetKey(artifact);
      const target = targetKey && targetKey !== isrKey ? await options.isrGet(targetKey) : null;
      const targetValue = getCachedAppPageValue(target);
      if (
        targetKey &&
        target &&
        !target.isStale &&
        !target.isExpired &&
        targetValue?.prerendered === true &&
        !isAppPprDynamicFallbackShellHtml(targetValue.html)
      ) {
        const targetResponse = buildAppPageCachedResponse(targetValue, {
          cacheState: "HIT",
          cacheControl: target.value.cacheControl,
          expireSeconds: options.expireSeconds,
          isEdgeRuntime: options.isEdgeRuntime,
          isRoutePPREnabled: options.isRoutePPREnabled,
          isRscRequest: options.isRscRequest,
          middlewareHeaders: options.middlewareHeaders,
          middlewareStatus: options.middlewareStatus,
          mountedSlotsHeader: options.mountedSlotsHeader,
          params: await resolveCachedResponseParams(targetValue),
          renderedPathAndSearch: options.renderedPathAndSearch,
          revalidateSeconds: options.revalidateSeconds,
        });
        if (targetResponse) {
          recordAppPageCacheOutcome(options.recordCacheOutcome, {
            artifact,
            cacheKey: targetKey,
            outcome: "hit",
            reason: "rewrite-target-prerender",
          });
          options.isrDebug?.(
            options.isRscRequest
              ? "HIT (RSC, rewrite destination prerender)"
              : "HIT (HTML, rewrite destination prerender)",
            options.cleanPathname,
          );
          options.clearRequestContext();
          return targetResponse;
        }
      }
    }

    if (cached?.isExpired) {
      recordAppPageCacheOutcome(options.recordCacheOutcome, {
        artifact,
        cacheKey: isrKey,
        outcome: "miss",
        reason: "expired",
      });
      options.isrDebug?.("MISS (expired)", options.cleanPathname);
      return null;
    }

    if (cached && !cachedValue) {
      recordAppPageCacheOutcome(options.recordCacheOutcome, {
        artifact,
        cacheKey: isrKey,
        outcome: "miss",
        reason: "non-app-page-entry",
      });
      options.isrDebug?.("MISS (non app-page cache entry)", options.cleanPathname);
      return null;
    }

    // Like Next.js, which stores a path's prerender, its shell included, under
    // the path (an APP_PAGE entry with `postponed`), a path's own shell is
    // stored under its page's keys, and its requests resume it, or read the
    // values it was built with, instead of serving it. Its regeneration is the
    // shell's, so it never regenerates as a page.
    if (cachedValue && isAppPprDynamicFallbackShellHtml(cachedValue.html)) {
      recordAppPageCacheOutcome(options.recordCacheOutcome, {
        artifact,
        cacheKey: isrKey,
        outcome: "miss",
        reason: "own-shell-entry",
      });
      options.isrDebug?.("MISS (own shell)", options.cleanPathname);
      return null;
    }

    if (
      cachedValue &&
      options.hasRequestSearchParams === true &&
      cachedValue.prerendered !== true &&
      !hasQueryInvariantRenderProof(cachedValue.renderObservation)
    ) {
      recordAppPageCacheOutcome(options.recordCacheOutcome, {
        artifact,
        cacheKey: isrKey,
        outcome: "miss",
        reason: "query-variant-unproven",
      });
      options.isrDebug?.("MISS (query-bearing request lacks cache proof)", options.cleanPathname);
      return null;
    }

    if (cachedValue && !cached?.isStale) {
      const hitResponse = buildAppPageCachedResponse(cachedValue, {
        cacheState: "HIT",
        cacheControl: cached?.value.cacheControl,
        conditionalRequest: options.conditionalRequest,
        expireSeconds: options.expireSeconds,
        isEdgeRuntime: options.isEdgeRuntime,
        isRoutePPREnabled: options.isRoutePPREnabled,
        isRscRequest: options.isRscRequest,
        middlewareHeaders: options.middlewareHeaders,
        middlewareStatus: options.middlewareStatus,
        mountedSlotsHeader: options.mountedSlotsHeader,
        params: await resolveCachedResponseParams(cachedValue),
        renderedPathAndSearch: options.renderedPathAndSearch,
        revalidateSeconds: options.revalidateSeconds,
      });

      if (hitResponse) {
        recordAppPageCacheOutcome(options.recordCacheOutcome, {
          artifact,
          cacheKey: isrKey,
          outcome: "hit",
          reason: "served",
        });
        options.isrDebug?.(
          options.isRscRequest ? "HIT (RSC)" : "HIT (HTML)",
          options.cleanPathname,
        );
        options.clearRequestContext();
        return hitResponse;
      }

      recordAppPageCacheOutcome(options.recordCacheOutcome, {
        artifact,
        cacheKey: isrKey,
        outcome: "miss",
        reason: "empty-entry",
      });
      options.isrDebug?.("MISS (empty cached entry)", options.cleanPathname);
    }

    if (cached?.isStale && cachedValue) {
      // Re-store a key's previous entry with a backoff policy after a failed
      // render, as Next.js does. Another regeneration can write the key too (an
      // HTML one also writes the RSC key), so a newer entry is left alone. A
      // missing one is restored, as Next.js restores unconditionally.
      // Preserve the legacy behavior from the inline generator: stale entries
      // still trigger background regeneration even if this request cannot use
      // the stale payload and will fall through to a fresh render.
      //
      // A regeneration that writes the document is keyed by the page's HTML
      // key below. Any other reuses `isrKey`, the stale entry's own key,
      // instead of recomputing the hash.
      //
      // Next.js keeps a page's document and RSC payload in one entry, so an RSC
      // request regenerates the document too. Here a regeneration of the
      // canonical RSC entry does the same. An RSC variant (an interception, a
      // prefetch shell) regenerates its own entry alone, as does an RSC request
      // Next.js renders dynamically under PPR, which never regenerates a page.
      // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/templates/app-page.ts
      const regeneratesDocument =
        !options.isRscRequest ||
        (options.isDynamicRscRequest !== true &&
          isrKey === options.isrRscKey(options.cleanPathname, null));
      const htmlKey = options.isRscRequest
        ? regeneratesDocument
          ? options.isrHtmlKey(options.cleanPathname)
          : null
        : isrKey;
      const regenerate = async (): Promise<void> => {
        const revalidatedPage = await options.renderFreshPageForCache({
          renderDocument: regeneratesDocument,
        });
        const cacheControl = resolveRegeneratedAppPageCacheControl({
          expireSeconds: options.expireSeconds,
          renderCacheControl: revalidatedPage.cacheControl,
          // The route's read seed is 0 only when it has no route-level
          // revalidate, since a `revalidate = 0` route is never read from the
          // cache.
          routeRevalidateSeconds:
            revalidatedPage.revalidateSeconds === undefined
              ? options.revalidateSeconds || null
              : revalidatedPage.revalidateSeconds,
        });
        // Like Next.js, a regeneration whose render turned dynamic fails
        // without PPR, whose shell expects it: a dynamic API use, or an
        // effective revalidate of 0 from its fetches or its cacheLife.
        // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/templates/app-page.ts
        if (
          options.isRoutePPREnabled !== true &&
          appPageRenderTurnedDynamic({
            revalidate: cacheControl.revalidate,
            usedDynamicApi: revalidatedPage.usedDynamicApi,
          })
        ) {
          throw createAppPageStaticToDynamicError(options.cleanPathname);
        }
        // And, as in `next build`, one whose render reported an error throws it.
        // Ported from Next.js: packages/next/src/server/app-render/app-render.tsx
        // (renderToHTMLOrFlightImpl's digestErrorsMap and ssrErrors checks)
        // A render that turned dynamic, as a PPR regeneration's may, is excused
        // whichever boundary failed, as vinext's build check excuses it.
        if (revalidatedPage.reportedError && !revalidatedPage.usedDynamicApi) {
          throw revalidatedPage.reportedError.error;
        }
        // An RSC request whose shell's special error has no document of its
        // own stores its RSC entry alone.
        const documentKey = options.isRscRequest && revalidatedPage.html === "" ? null : htmlKey;
        // Every query shares these entries, so a render not proven to leave
        // the query unread is never stored.
        if (
          !hasQueryInvariantRenderProof(revalidatedPage.rscRenderObservation) ||
          (documentKey !== null &&
            !hasQueryInvariantRenderProof(revalidatedPage.htmlRenderObservation))
        ) {
          options.isrDebug?.("regen write skipped (searchParams not proven unread)", isrKey);
          return;
        }
        // For an RSC request `isrKey` is already the RSC variant key, so
        // reuse it; an HTML-triggered regen still needs the RSC key here,
        // computed lazily so a deduped (skipped) regen pays nothing.
        const rscKey = options.isRscRequest
          ? isrKey
          : options.isrRscKey(
              options.cleanPathname,
              null,
              options.renderMode,
              options.interceptionContext,
              options.interceptionId,
            );
        // Next.js's IncrementalCache.set only warns when its cache handler
        // fails, so a failed store is not a failed regeneration: it neither
        // throws nor re-stores the previous entry with a backoff policy.
        const store = async (key: string, value: CachedAppPageValue): Promise<boolean> => {
          try {
            await options.isrSet(key, value, { cacheControl, tags: revalidatedPage.tags });
            return true;
          } catch (storeError) {
            console.warn(`[vinext] Failed to update prerender cache for ${key}:`, storeError);
            return false;
          }
        };
        const status = revalidatedPage.status ?? 200;
        // Next.js writes a page's document and RSC payload as one entry, so
        // both parts of a regeneration become readable at once
        // (server/response-cache/index.ts and build/templates/app-page.ts,
        // v16.4.6). Two entries here, so the document is written first: once
        // the fresh payload is read, its fresh document is too. Written after
        // the payload's segment collection, a request that followed the
        // payload's update still read the stale document.
        if (documentKey !== null) {
          const storedHtml = await store(
            documentKey,
            buildAppPageCacheValue(
              revalidatedPage.html,
              undefined,
              status,
              revalidatedPage.htmlRenderObservation,
              revalidatedPage.linkHeader
                ? { ...revalidatedPage.headers, link: revalidatedPage.linkHeader }
                : revalidatedPage.headers,
            ),
          );
          // A failed HTML write leaves the previous page untouched, so the
          // RSC key isn't written either.
          if (!storedHtml) return;
        }

        const rscValue = buildAppPageCacheValue(
          "",
          revalidatedPage.rscData,
          status,
          revalidatedPage.rscRenderObservation,
          revalidatedPage.headers,
        );
        // Next.js splits a revalidated page's payload into its segments as it
        // stores it; only the route's own default render has those segments.
        const storedRsc = await store(
          rscKey,
          status === 200 &&
            !options.interceptionContext &&
            (options.renderMode ?? APP_RSC_RENDER_MODE_NAVIGATION) ===
              APP_RSC_RENDER_MODE_NAVIGATION
            ? await withCollectedSegmentData(rscValue, options.collectSegmentData)
            : rscValue,
        );
        // A failed RSC write leaves this regeneration's document beside the
        // stale payload, which regenerates on its next request.
        if (!storedRsc) return;
        options.isrDebug?.("regen complete", options.cleanPathname);
      };
      // As in Next.js, a failed render keeps the previous entry, re-stored
      // with a backoff policy. A regeneration that writes the document shares
      // its key with the document's own, so a page regenerates once.
      options.scheduleBackgroundRegeneration(htmlKey ?? isrKey, async () => {
        try {
          await regenerate();
        } catch (error) {
          // Keep the previous entry under this key only: an RSC-triggered
          // regeneration must not write its payload under the HTML key.
          await keepPreviousAppPageEntry(options, isrKey, cached);
          throw error;
        }
      });

      if (options.isDynamicRscRequest === true) {
        // Like Next.js (cloudflare/vinext#4517, vercel/next.js#100854), a
        // navigation or runtime prefetch under PPR reuses a stored payload only
        // while it's fresh: a stale one renders dynamically while the
        // regeneration scheduled above runs in the background. A document
        // request still gets the stale page.
        // https://github.com/vercel/next.js/blob/canary/packages/next/src/build/templates/app-page-runtime.ts
        recordAppPageCacheOutcome(options.recordCacheOutcome, {
          artifact,
          cacheKey: isrKey,
          outcome: "miss",
          reason: "stale-dynamic-rsc",
        });
        options.isrDebug?.("MISS (stale entry, dynamic RSC request)", options.cleanPathname);
        return null;
      }

      const staleResponse = buildAppPageCachedResponse(cachedValue, {
        cacheState: "STALE",
        cacheControl: cached.value.cacheControl,
        conditionalRequest: options.conditionalRequest,
        expireSeconds: options.expireSeconds,
        isEdgeRuntime: options.isEdgeRuntime,
        isRoutePPREnabled: options.isRoutePPREnabled,
        isRscRequest: options.isRscRequest,
        middlewareHeaders: options.middlewareHeaders,
        middlewareStatus: options.middlewareStatus,
        mountedSlotsHeader: options.mountedSlotsHeader,
        params: await resolveCachedResponseParams(cachedValue),
        renderedPathAndSearch: options.renderedPathAndSearch,
        revalidateSeconds: options.revalidateSeconds,
      });

      if (staleResponse) {
        recordAppPageCacheOutcome(options.recordCacheOutcome, {
          artifact,
          cacheKey: isrKey,
          outcome: "stale",
          reason: "served",
        });
        options.isrDebug?.(
          options.isRscRequest ? "STALE (RSC)" : "STALE (HTML)",
          options.cleanPathname,
        );
        options.clearRequestContext();
        return staleResponse;
      }

      recordAppPageCacheOutcome(options.recordCacheOutcome, {
        artifact,
        cacheKey: isrKey,
        outcome: "miss",
        reason: "stale-empty-entry",
      });
      options.isrDebug?.("STALE MISS (empty stale entry)", options.cleanPathname);
    }

    if (!cached) {
      recordAppPageCacheOutcome(options.recordCacheOutcome, {
        artifact,
        cacheKey: isrKey,
        outcome: "miss",
        reason: "no-entry",
      });
      options.isrDebug?.("MISS (no cache entry)", options.cleanPathname);
    }
  } catch (isrReadError) {
    if (paramsFailure) throw paramsFailure.error;
    recordAppPageCacheOutcome(options.recordCacheOutcome, {
      artifact,
      cacheKey: isrKey,
      outcome: "miss",
      reason: "read-error",
    });
    console.error("[vinext] ISR cache read error:", isrReadError);
  }

  return null;
}

/**
 * Serve or resume a fallback shell the caller read or rendered. A missing or
 * expired shell is rendered before this, so `cached` can be served. A shell
 * whose document is a prelude returns what its request resumes from.
 */
export async function serveAppPageFallbackShellCacheEntry(
  options: ServeAppPageFallbackShellCacheEntryOptions,
): Promise<Response | AppPagePprShellResume | null> {
  const { cached } = options;
  const cachedValue = getCachedAppPageValue(cached);
  if (!cachedValue) {
    options.isrDebug?.("MISS (fallback shell)", options.fallbackPathname);
    return null;
  }
  if (isAppPprDynamicFallbackShellHtml(cachedValue.html)) {
    // Like any App Page read, a hard-expired shell is a miss, so its old values
    // are never replayed.
    if (cached.isExpired) {
      options.isrDebug?.("MISS (expired dynamic fallback shell)", options.fallbackPathname);
      return null;
    }
    if (cached.isStale) options.scheduleRegeneration();
    const { isResumed, resume } = options.resumeDynamicShell(
      cachedValue,
      hasAppPprFallbackShellPrelude(cachedValue.html),
    );
    options.isrDebug?.(
      resume
        ? "RESUME (dynamic fallback shell prelude)"
        : isResumed
          ? "RESUME (dynamic fallback shell)"
          : "MISS (dynamic fallback shell without resume data cache)",
      options.fallbackPathname,
    );
    return resume;
  }

  return await serveAppPageCachedHtml(
    {
      cached,
      cachedValue,
      clearRequestContext: options.clearRequestContext,
      conditionalRequest: options.conditionalRequest,
      emptyDebugMessage: "MISS (empty fallback shell)",
      expireSeconds: options.expireSeconds,
      isEdgeRuntime: options.isEdgeRuntime,
      isrDebug: options.isrDebug,
      middlewareHeaders: options.middlewareHeaders,
      middlewareStatus: options.middlewareStatus,
      pathname: options.fallbackPathname,
      revalidateSeconds: options.revalidateSeconds,
      scheduleRegeneration: options.scheduleRegeneration,
      stateDebugLabel: "fallback shell",
    },
    (value) => ({ ...value, html: options.rewriteHtml(value.html) }),
  );
}
