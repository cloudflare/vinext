/**
 * App Router client navigation runtime.
 *
 * The prefetch cache, router history writes and `window.history` patches,
 * scroll handling, `navigateClientSide` and the public App Router instance.
 * Kept out of `navigation.ts` (the `next/navigation` hooks and the client
 * navigation state they read) so Pages Router pages that use those hooks don't
 * load it. In Next.js too, the hooks read React contexts and this machinery
 * lives in the App Router (`app-router.tsx`, `app-router-instance.ts`).
 *
 * The App Router browser entry imports this module before hydration, which
 * installs the history patches below. `next/link` and `next/form` load it for
 * App Router navigations.
 */

import * as React from "react";
import { addNavigationTransitionTypes } from "./internal/navigation-transition-types.js";
import {
  __basePath,
  commitClientNavigationState,
  getClientNavigationState,
  type ClientNavigationState,
  type RouterHistoryWrite,
  type RouterHistoryWriteLanding,
} from "./navigation.js";

import type { AppRoutePrefetchPolicy } from "./internal/app-route-prefetch-policy.js";
import {
  getNavigationRuntime,
  hasAppNavigationRuntime,
  loadNavigationRuntimeRouteManifest,
  type NavigationRuntimeVisibleCommitMode,
} from "../client/navigation-runtime.js";
import { notifyAppRouterTransitionStart } from "../client/instrumentation-client-state.js";
import {
  clearAppNavigationFailureTarget,
  stageAppNavigationFailureTarget,
} from "../client/app-nav-failure-handler.js";
import { INITIAL_BFCACHE_ID } from "../server/app-bfcache-id.js";
import { AppElementsWire, type AppElements } from "../server/app-elements.js";
import {
  ROUTE_MISS_DOCUMENT_NAVIGATION,
  canInterceptNavigationTarget,
  resolveManifestNavigationInterceptionContext,
} from "../server/app-browser-interception-context.js";
import {
  createExternalHistoryStatePreservingMetadata,
  createHashOnlyHistoryStatePreservingNavigationMetadata,
  isAppOwnedHistoryState,
  readHistoryStateTraversalIndex,
} from "../server/app-history-state.js";
import {
  createRscRequestHeaders,
  createRscRequestUrl,
  parseRscRequestPath,
  stripRscCacheBustingSearchParam,
  VINEXT_RSC_COMPATIBILITY_ID_HEADER,
  VINEXT_RSC_CONTENT_TYPE,
} from "../server/app-rsc-cache-busting.js";
import { hasPendingAppRouterPageRedirect } from "../server/app-browser-mpa-navigation.js";
import {
  NEXT_ROUTER_PREFETCH_HEADER,
  NEXT_ROUTER_SEGMENT_PREFETCH_HEADER,
  NEXT_ROUTER_STALE_TIME_HEADER,
  VINEXT_DYNAMIC_STALE_TIME_HEADER,
  VINEXT_INTERCEPTION_CONTEXT_HEADER,
  VINEXT_MOUNTED_SLOTS_HEADER,
  VINEXT_PARAMS_HEADER,
  VINEXT_RENDERED_PATH_AND_SEARCH_HEADER,
  VINEXT_RSC_REDIRECT_HEADER,
  VINEXT_RSC_REDIRECT_TYPE_HEADER,
  VINEXT_RSC_RENDER_MODE_HEADER,
  VINEXT_RSC_COMPLETION_METADATA_HEADER,
  VINEXT_STALE_TIME_PENDING_HEADER,
} from "../server/headers.js";
import { extractRscCompletionMetadata } from "../server/rsc-completion-metadata.js";
import {
  isHashOnlyBrowserUrlChange,
  toCanonicalBrowserNavigationHref,
  toSameOriginAppPath,
  withBasePath,
} from "./url-utils.js";
import { navigationPlanner } from "../server/navigation-planner.js";
import { stripBasePath } from "../utils/base-path.js";
import { isBotUserAgent } from "../utils/html-limited-bots.js";
import { isExternalUrl } from "../utils/external-url.js";
import { assertSafeNavigationUrl } from "./url-safety.js";
import {
  APP_RSC_RENDER_MODE_PREFETCH_DYNAMIC_SHELL,
  APP_RSC_RENDER_MODE_PREFETCH_HEAD,
  APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
  type AppRscRenderMode,
} from "../server/app-rsc-render-mode.js";
import type { AppRouterInstance, NavigateOptions } from "./internal/app-router-context.js";
import {
  resolveDirectHybridClientRouteOwner,
  type HybridClientOwner,
} from "./internal/hybrid-client-route-owner-direct.js";
import { disableSmoothScrollDuringRouteTransition } from "./disable-smooth-scroll.js";
import { retryScrollTo, scrollToAppRouterHashTarget } from "./hash-scroll.js";
import {
  beginAppRouterScrollIntent,
  clearAppRouterScrollIntent,
  consumeAppRouterScrollIntent,
  getPendingAppRouterScrollIntent,
  isLatestAppRouterScrollIntent,
  type AppRouterScrollIntent,
} from "./app-router-scroll-state.js";
import {
  cancelAppPrefetchFetch,
  promoteAppPrefetchFetch,
  releaseAppPrefetchFetchSlot,
  scheduleAppPrefetchFetch,
} from "./internal/app-prefetch-fetch-queue.js";
import {
  beginPrefetchSetup,
  cancelPendingPrefetchSetups,
  endPrefetchSetup,
  toAppPrefetchDestination,
} from "./internal/app-prefetch-setup.js";

const HAS_PAGES_ROUTER = process.env.__VINEXT_HAS_PAGES_ROUTER !== "false";
const HAS_CLIENT_REWRITES = process.env.__VINEXT_HAS_CLIENT_REWRITES !== "false";
type HybridClientRouteOwnerModule = typeof import("./internal/hybrid-client-route-owner.js");
let hybridClientRouteOwnerModule: HybridClientRouteOwnerModule | null = null;
let hybridClientRouteOwnerModulePromise: Promise<HybridClientRouteOwnerModule> | null = null;

/** Load rewrite-aware hybrid route ownership before navigation becomes interactive. */
export async function preloadHybridClientRouteOwner(): Promise<void> {
  if (hybridClientRouteOwnerModule) return;
  hybridClientRouteOwnerModulePromise ??= import("./internal/hybrid-client-route-owner.js");
  hybridClientRouteOwnerModule = await hybridClientRouteOwnerModulePromise;
}

export function resolveLoadedHybridClientRewriteHref(
  href: string,
  basePath: string,
): string | null {
  return hybridClientRouteOwnerModule?.resolveHybridClientRewriteHref(href, basePath) ?? null;
}

/**
 * Whether Pages or a document owns an href, as Link and `router.prefetch()`
 * decide before an App RSC prefetch. Rewrite-aware once
 * `preloadHybridClientRouteOwner()` has run.
 */
export function resolveHybridClientRouteOwner(href: string): HybridClientOwner | null {
  if (!HAS_PAGES_ROUTER) return null;
  return hybridClientRouteOwnerModule
    ? hybridClientRouteOwnerModule.resolveHybridClientRouteOwner(href, __basePath)
    : resolveDirectHybridClientRouteOwner(href, __basePath);
}

const isServer = typeof window === "undefined";

/** trailingSlash from next.config.js, injected by the plugin at build time */
const __trailingSlash: boolean = process.env.__VINEXT_TRAILING_SLASH === "true";
/** prefetch inlining (Segment Cache wire mode), injected by the plugin at build time */
const __prefetchInlining: boolean = process.env.__VINEXT_PREFETCH_INLINING === "true";

// ---------------------------------------------------------------------------
// RSC prefetch cache utilities (shared between link.tsx and browser entry)
// ---------------------------------------------------------------------------

/** Maximum buffered bytes in the RSC prefetch cache. Mirrors Next.js' 50 MB LRU. */
export const MAX_PREFETCH_CACHE_SIZE = 50 * 1024 * 1024;
const PREFETCH_CACHE_EVICTION_TARGET_SIZE = MAX_PREFETCH_CACHE_SIZE * 0.9;

/**
 * TTL for prefetch cache entries in ms.
 *
 * Mirrors Next.js' `STATIC_STALETIME_MS` derivation. The plugin injects
 * `process.env.__NEXT_CLIENT_ROUTER_STATIC_STALETIME` from
 * `experimental.staleTimes.static` (in seconds) at build time; we convert
 * to ms here.
 *
 * Falls back to vinext's historical default of 30s when the env var is
 * absent (e.g. unit tests that import this module without going through
 * the plugin's `define` pipeline). When the plugin is active and the user
 * has not set `experimental.staleTimes`, Next.js' 300s default applies
 * (see `resolveStaleTimes` in `config/next-config.ts`).
 */
function resolveClientRouterStaleTime(raw: string | undefined, fallbackMs: number): number {
  if (raw === undefined || raw === "") return fallbackMs;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) return fallbackMs;
  return seconds * 1000;
}

export const DYNAMIC_NAVIGATION_CACHE_TTL = resolveClientRouterStaleTime(
  process.env.__NEXT_CLIENT_ROUTER_DYNAMIC_STALETIME,
  30_000,
);
export const PREFETCH_CACHE_TTL = resolveClientRouterStaleTime(
  process.env.__NEXT_CLIENT_ROUTER_STATIC_STALETIME,
  30_000,
);
/**
 * Floor for any server-declared `cacheLife` stale time, mirroring Next.js's
 * `getStaleTimeMs` (`Math.max(staleTimeSeconds, 30) * 1000`). One rule for
 * both client caches, so behavior does not depend on which cache a route hit.
 */
const MIN_SERVER_STALE_TIME_SECONDS = 30;
const MIN_PREFETCH_STALE_TIME_MS = MIN_SERVER_STALE_TIME_SECONDS * 1000;

/**
 * The render's `cacheLife` claim about client reuse. The wire treats the two
 * variants as mutually exclusive — a response carries either the resolved
 * bound (`NEXT_ROUTER_STALE_TIME_HEADER`) or the pending marker
 * (`VINEXT_STALE_TIME_PENDING_HEADER`), never both — so the cached form
 * encodes that rather than trusting every producer to keep them apart.
 */
export type ServerStaleTime =
  /** Cacheable render streamed before its `cacheLife` resolved; reuse is bounded at the 30s floor. */
  | { kind: "pending" }
  /** Resolved reuse bound, min-combined with the config-derived `dynamicStaleTimeSeconds`. */
  | { kind: "resolved"; seconds: number };

/** A buffered RSC response stored as an ArrayBuffer for replay. */
export type CachedRscResponse = {
  compatibilityIdHeader?: string | null;
  buffer: ArrayBuffer;
  /** Dynamic bound observed after the RSC stream completed. */
  completedDynamicStaleTimeSeconds?: number;
  contentType: string;
  dynamicStaleTimeSeconds?: number;
  expiresAt?: number;
  mountedSlotsHeader?: string | null;
  paramsHeader: string | null;
  preparedElements?: AppElements;
  /**
   * When the payload arrived from the server. A navigation that commits a
   * prefetched payload keeps the prefetch's time, so a later full prefetch
   * judges the data by its age, not by the navigation that reused it.
   */
  receivedAt?: number;
  /**
   * Streamed `redirect()` side-channel headers. A replayed snapshot must keep
   * them so the navigation follows the redirect instead of decoding the
   * redirect payload as a page.
   */
  redirectHeader?: string;
  redirectTypeHeader?: string;
  renderedPathAndSearch: string | null;
  serverStaleTime?: ServerStaleTime;
  url: string;
};

export type PrefetchOptions = {
  kind?: unknown;
  onInvalidate?: () => void;
};

export type PrefetchCacheKind = "head" | "loading-shell" | "navigation" | "route-tree";

export type PrefetchCacheEntry = {
  cacheForNavigation?: boolean;
  /**
   * Set while a full prefetch would be kept as learning-only if its page
   * renders dynamically. A hover upgrade turns it into a full prefetch.
   */
  dynamicStaleTime?: "learning-only" | "full-prefetch";
  expiresAt?: number;
  fallbackTtlMs?: number;
  invalidationTimer?: ReturnType<typeof setTimeout>;
  mountedSlotsHeader?: string | null;
  onInvalidateCallbacks?: Set<() => void>;
  optimisticRouteShell?: boolean;
  outcome: "pending" | "cache-seeded";
  snapshot?: CachedRscResponse;
  cacheKeys?: Set<string>;
  /** The queue-scheduled request, so a consuming navigation can promote it. */
  fetchPromise?: Promise<Response>;
  pending?: Promise<void>;
  preparedElements?: AppElements;
  prefetchKind?: PrefetchCacheKind;
  reuseAfterHistoryRestore?: boolean;
  searchAgnosticShell?: boolean;
  size?: number;
  timestamp: number;
};

export function getCurrentInterceptionContext(): string | null {
  if (isServer) {
    return null;
  }

  return stripBasePath(window.location.pathname, __basePath);
}

type PrefetchInterceptionSource = {
  pathname: string;
  resolvesFromTreePath: boolean;
  routeMiss: boolean;
  sourceInterceptionContext: string | null;
};

/**
 * The page a prefetch originates from, as its navigations see it: the path
 * that decides whether they intercept, whether that is an intercepting route's
 * tree path, whether the committed render is an unmatched URL's not-found
 * page, and the context its entry keeps from the source an intercept was
 * opened from.
 */
export function getPrefetchInterceptionSource(): PrefetchInterceptionSource {
  const routerState = getNavigationRuntime()?.functions.getPrefetchRouterState?.() ?? null;
  const treePath = routerState?.sourcePathname ?? null;
  return {
    pathname: treePath ?? window.location.pathname,
    resolvesFromTreePath: treePath !== null,
    routeMiss: routerState?.routeMiss === true,
    sourceInterceptionContext: routerState?.sourceInterceptionContext ?? null,
  };
}

export function getPrefetchInterceptionContext(
  targetHref: string,
  source?: PrefetchInterceptionSource,
): string | null {
  if (isServer) {
    return null;
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(targetHref, window.location.href);
  } catch {
    return null;
  }

  const currentSource = source ?? getPrefetchInterceptionSource();
  const routeManifest = getNavigationRuntime()?.bootstrap.routeManifest ?? null;
  // An entry that keeps its source sends it on its navigations, so its
  // prefetches to a target an intercept can match do too, as Next.js
  // prefetches with the `Next-Url` it navigates with. Next.js's server drops
  // that header on a request to any other path, so a prefetch there stays a
  // plain one that shared caches answer. Its navigation still sends the
  // source, since a redirect or middleware rewrite can still reach an
  // intercept, so it renders without this prefetch. One that renders an
  // intercepting route's own tree sends it only to the targets its tree path
  // intercepts.
  if (currentSource.sourceInterceptionContext !== null && !currentSource.resolvesFromTreePath) {
    return canInterceptNavigationTarget({
      basePath: __basePath,
      routeManifest,
      targetPathname: targetUrl.pathname,
    })
      ? currentSource.sourceInterceptionContext
      : null;
  }
  const interceptionContext = resolveManifestNavigationInterceptionContext({
    basePath: __basePath,
    currentPathname: currentSource.pathname,
    currentRenderIsRouteMiss: currentSource.routeMiss,
    routeManifest,
    targetPathname: targetUrl.pathname,
  });
  // A navigation to that target loads its document, so it never uses this
  // prefetch, which stays a plain one without a context.
  if (interceptionContext === null || interceptionContext === ROUTE_MISS_DOCUMENT_NAVIGATION) {
    return null;
  }
  return currentSource.sourceInterceptionContext ?? interceptionContext;
}

export function getCurrentNextUrl(): string {
  if (isServer) {
    return "/";
  }

  return window.location.pathname + window.location.search;
}

export function createAppPrefetchRequestHeaders(options: {
  fetchPriority: "auto" | "high" | "low";
  interceptionContext?: string | null;
  mountedSlotsHeader?: string | null;
  prefetchKind?: "auto" | "full";
  renderMode?: AppRscRenderMode;
}): Headers {
  const routerState = getNavigationRuntime()?.functions.getPrefetchRouterState?.() ?? null;
  return createRscRequestHeaders({
    ...options,
    nextUrl: getCurrentNextUrl(),
    includePrefetchHeader: options.prefetchKind !== "full",
    // The source fields only steer the interception context.
    prefetchRouterState: routerState && {
      pathAndSearch: routerState.pathAndSearch,
      routeId: routerState.routeId,
    },
  });
}

/** Get or create the shared in-memory RSC prefetch cache on window. */
export function getPrefetchCache(): Map<string, PrefetchCacheEntry> {
  if (isServer) return new Map();
  if (!window.__VINEXT_RSC_PREFETCH_CACHE__) {
    window.__VINEXT_RSC_PREFETCH_CACHE__ = new Map<string, PrefetchCacheEntry>();
  }
  return window.__VINEXT_RSC_PREFETCH_CACHE__;
}

/**
 * Read an exact prefetch entry without allowing a settled stale value to
 * steer a later request. Timers are an eviction optimization, not a freshness
 * guarantee: background throttling can leave an expired route-tree entry in
 * the Map until the next foreground read.
 */
export function getFreshPrefetchCacheEntry(cacheKey: string): PrefetchCacheEntry | undefined {
  const cache = getPrefetchCache();
  const entry = cache.get(cacheKey);
  if (entry === undefined || entry.pending) return entry;
  if (resolvePrefetchCacheEntryExpiresAt(entry) > Date.now()) return entry;
  deletePrefetchCacheEntry(cache, getPrefetchedUrls(), cacheKey, entry, true);
  return undefined;
}

/**
 * Get or create the shared set of already-prefetched RSC URLs on window.
 * Keyed by interception-aware cache key so distinct source routes do not alias.
 */
export function getPrefetchedUrls(): Set<string> {
  if (isServer) return new Set();
  if (!window.__VINEXT_RSC_PREFETCHED_URLS__) {
    window.__VINEXT_RSC_PREFETCHED_URLS__ = new Set<string>();
  }
  return window.__VINEXT_RSC_PREFETCHED_URLS__;
}

function isStaleTimeSeconds(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0
  );
}

function isCacheExpiresAt(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseStaleTimeSecondsHeader(value: string | null): number | undefined {
  if (value === null || value === "") return undefined;
  const seconds = Number(value);
  return isStaleTimeSeconds(seconds) ? seconds : undefined;
}

/**
 * The floor a `cacheLife` claim licenses. A pending claim contributes exactly
 * the floor — the least any resolution of it could have granted.
 */
function serverStaleTimeSeconds(server: ServerStaleTime | undefined): number | undefined {
  if (server === undefined) return undefined;
  if (server.kind === "pending") return MIN_SERVER_STALE_TIME_SECONDS;
  return Math.max(server.seconds, MIN_SERVER_STALE_TIME_SECONDS);
}

/**
 * Min-combine the two independent staleness lattices a response can carry:
 * `dynamicStaleTimeSeconds` (from `experimental.staleTimes` config) and
 * `serverStaleTime` (from the render's `cacheLife`) — neither may override
 * the other. The cacheLife value is floored *before* the min so the floor
 * never raises the config bound. Undefined = no signal; the caller's
 * fallback TTL stays in force.
 */
function resolveRscResponseStaleTimeSeconds(
  cached: Pick<CachedRscResponse, "dynamicStaleTimeSeconds" | "serverStaleTime">,
): number | undefined {
  const dynamic = cached.dynamicStaleTimeSeconds;
  const server = serverStaleTimeSeconds(cached.serverStaleTime);
  if (!isStaleTimeSeconds(dynamic)) return server;
  return server === undefined ? dynamic : Math.min(dynamic, server);
}

export function resolveCachedRscResponseTtlMs(
  cached: Pick<CachedRscResponse, "dynamicStaleTimeSeconds" | "serverStaleTime">,
  fallbackTtlMs: number,
): number {
  const seconds = resolveRscResponseStaleTimeSeconds(cached);
  if (seconds === undefined) {
    return fallbackTtlMs;
  }
  return seconds * 1000;
}

export function resolveCachedRscResponseExpiresAt(
  timestamp: number,
  cached: Pick<CachedRscResponse, "dynamicStaleTimeSeconds" | "expiresAt" | "serverStaleTime">,
  fallbackTtlMs: number,
): number {
  if (isCacheExpiresAt(cached.expiresAt)) {
    return cached.expiresAt;
  }
  return timestamp + resolveCachedRscResponseTtlMs(cached, fallbackTtlMs);
}

function resolvePrefetchedRscResponseExpiresAt(
  timestamp: number,
  cached: Pick<CachedRscResponse, "dynamicStaleTimeSeconds" | "expiresAt" | "serverStaleTime">,
  fallbackTtlMs: number,
  dynamicStaleTime: "verbatim" | "full-prefetch" | "ignore",
): number {
  if (isCacheExpiresAt(cached.expiresAt)) {
    return cached.expiresAt;
  }
  // Next's runtime-prefetch stale time comes from the completed cacheLife
  // claim. `staleTimes.dynamic` independently bounds visited/BFCache reuse and
  // is only the prefetch fallback when the render made no cacheLife claim.
  // A full prefetch uses the static window while a provisional cacheLife claim
  // is unresolved. If the render completes with a real cacheLife or dynamic
  // bound, completion metadata replaces the provisional marker below.
  const serverSeconds =
    cached.serverStaleTime?.kind === "pending" && dynamicStaleTime !== "verbatim"
      ? undefined
      : serverStaleTimeSeconds(cached.serverStaleTime);
  if (serverSeconds !== undefined) {
    return timestamp + serverSeconds * 1000;
  }
  if (dynamicStaleTime === "ignore") {
    return timestamp + Math.max(fallbackTtlMs, MIN_PREFETCH_STALE_TIME_MS);
  }
  const seconds = isStaleTimeSeconds(cached.dynamicStaleTimeSeconds)
    ? cached.dynamicStaleTimeSeconds
    : undefined;
  // No signal: the static prefetch window, floored like Next's
  // `STATIC_STALETIME_MS = getStaleTimeMs(config)`.
  if (seconds === undefined) {
    return timestamp + Math.max(fallbackTtlMs, MIN_PREFETCH_STALE_TIME_MS);
  }
  // An automatic prefetch takes a dynamic render's bound verbatim, including
  // below the 30s floor: Next's `computeDynamicStaleAt` never floors it, so a
  // `0` must expire the entry now rather than license 30s of credentialed
  // reuse. `prefetch={true}` uses Next's Full fetch strategy, so a config
  // dynamic bound of zero selects STATIC_STALETIME_MS. Nonzero completed
  // dynamic bounds keep their existing per-page expiry.
  return dynamicStaleTime === "verbatim"
    ? timestamp + seconds * 1000
    : timestamp +
        (seconds === 0
          ? Math.max(fallbackTtlMs, MIN_PREFETCH_STALE_TIME_MS)
          : Math.max(seconds * 1000, MIN_PREFETCH_STALE_TIME_MS));
}

function resolvePrefetchCacheEntryExpiresAt(entry: PrefetchCacheEntry): number {
  if (entry.expiresAt !== undefined) return entry.expiresAt;
  if (entry.snapshot) {
    return resolveCachedRscResponseExpiresAt(entry.timestamp, entry.snapshot, PREFETCH_CACHE_TTL);
  }
  return entry.timestamp + PREFETCH_CACHE_TTL;
}

export function resolvePrefetchCacheEntryMountedSlotsHeader(
  entry: PrefetchCacheEntry,
): string | null {
  if (entry.mountedSlotsHeader !== undefined) return entry.mountedSlotsHeader;
  return entry.snapshot?.mountedSlotsHeader ?? null;
}

function normalizeRscCacheLookupUrl(rscUrl: string): string | null {
  try {
    const url = parseRscRequestPath(rscUrl);
    stripRscCacheBustingSearchParam(url);
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

function normalizeRscCacheLookupPathname(rscUrl: string): string | null {
  try {
    return parseRscRequestPath(rscUrl).pathname;
  } catch {
    return null;
  }
}

function isPrefetchCacheEntryCompatibleWithMountedSlots(
  entry: PrefetchCacheEntry,
  mountedSlotsHeader: string | null,
): boolean {
  // The two clauses are load-bearing, not redundant. `resolvePrefetch...Header`
  // prefers the entry's pinned request-time slot context (falling back to the
  // snapshot header only when unset), while the second clause matches the
  // server-declared snapshot header. They diverge only when the entry pins a
  // request-time context that disagrees with the response (the
  // `prefetchRscResponse` case); accepting either preserves the "request-time OR
  // server-declared slot context" reuse semantics.
  if (resolvePrefetchCacheEntryMountedSlotsHeader(entry) === mountedSlotsHeader) {
    return true;
  }
  return (entry.snapshot?.mountedSlotsHeader ?? null) === mountedSlotsHeader;
}

function findPrefetchCacheEntryForNavigation(
  rscUrl: string,
  interceptionContext: string | null,
  mountedSlotsHeader: string | null,
  additionalRscUrls: readonly string[] = [],
): { cacheKey: string; entry: PrefetchCacheEntry } | null {
  const cache = getPrefetchCache();
  const rscUrls = [rscUrl, ...additionalRscUrls];

  for (const lookupRscUrl of rscUrls) {
    const exactCacheKey = AppElementsWire.encodeCacheKey(lookupRscUrl, interceptionContext);
    const exactEntry = cache.get(exactCacheKey);
    if (
      exactEntry &&
      exactEntry.cacheForNavigation !== false &&
      exactEntry.prefetchKind !== "head" &&
      isPrefetchCacheEntryCompatibleWithMountedSlots(exactEntry, mountedSlotsHeader)
    ) {
      return { cacheKey: exactCacheKey, entry: exactEntry };
    }
  }

  const normalizedTargets = new Set(
    rscUrls
      .map((lookupRscUrl) => normalizeRscCacheLookupUrl(lookupRscUrl))
      .filter((lookupRscUrl): lookupRscUrl is string => lookupRscUrl !== null),
  );
  if (normalizedTargets.size === 0) return null;

  for (const [cacheKey, entry] of cache) {
    if (entry.cacheForNavigation === false || entry.prefetchKind === "head") continue;

    const source = AppElementsWire.decodeCacheKey(cacheKey);
    if (source.interceptionContext !== interceptionContext) continue;
    const normalizedSource = normalizeRscCacheLookupUrl(source.rscUrl);
    if (normalizedSource === null || !normalizedTargets.has(normalizedSource)) continue;
    if (!isPrefetchCacheEntryCompatibleWithMountedSlots(entry, mountedSlotsHeader)) continue;

    return { cacheKey, entry };
  }

  return null;
}

export function hasPrefetchCacheEntryForNavigation(
  rscUrl: string,
  interceptionContext: string | null = null,
  mountedSlotsHeader: string | null = null,
  options: {
    additionalRscUrls?: readonly string[];
    notifyInvalidation?: boolean;
    onInvalidate?: () => void;
    /** Called with the matched entry, and the key it was found under, when it is reused. */
    onReuse?: (entry: PrefetchCacheEntry, cacheKey: string) => void;
    /** Whether an in-flight entry counts as reusable. Defaults to true. */
    reusePending?: boolean;
  } = {},
): boolean {
  const match = findPrefetchCacheEntryForNavigation(
    rscUrl,
    interceptionContext,
    mountedSlotsHeader,
    options.additionalRscUrls,
  );
  if (match === null) return false;

  if (match.entry.pending !== undefined && options.reusePending === false) return false;
  // In flight, or settled and still fresh: either way the entry is reusable.
  if (
    match.entry.pending !== undefined ||
    resolvePrefetchCacheEntryExpiresAt(match.entry) > Date.now()
  ) {
    touchPrefetchCacheEntry(getPrefetchCache(), match.cacheKey, match.entry);
    // Register onInvalidate against the matched entry, not the caller's exact
    // cache key — the match may be a normalized `_rsc` variant or an alias, so
    // an exact-key lookup after this call could silently miss it.
    attachPrefetchInvalidationToEntry(match.cacheKey, match.entry, options.onInvalidate);
    options.onReuse?.(match.entry, match.cacheKey);
    return true;
  }

  deletePrefetchCacheEntry(
    getPrefetchCache(),
    getPrefetchedUrls(),
    match.cacheKey,
    match.entry,
    options.notifyInvalidation ?? true,
  );
  return false;
}

/**
 * Return whether the exact learning-only Link prefetch is still usable.
 * Pending entries dedupe concurrent Links; settled entries only suppress a
 * remount while their response-derived freshness window remains active.
 */
export function hasFreshLearningOnlyPrefetchCacheEntry(
  rscUrl: string,
  interceptionContext: string | null = null,
): boolean {
  const cacheKey = AppElementsWire.encodeCacheKey(rscUrl, interceptionContext);
  const cache = getPrefetchCache();
  const entry = cache.get(cacheKey);
  if (entry?.cacheForNavigation !== false) return false;

  if (entry.pending !== undefined || resolvePrefetchCacheEntryExpiresAt(entry) > Date.now()) {
    touchPrefetchCacheEntry(cache, cacheKey, entry);
    return true;
  }

  deletePrefetchCacheEntry(cache, getPrefetchedUrls(), cacheKey, entry, true);
  return false;
}

export function hasSearchAgnosticPrefetchShellForRoute(
  rscUrl: string,
  interceptionContext: string | null = null,
  mountedSlotsHeader: string | null = null,
): boolean {
  const normalizedTargetPathname = normalizeRscCacheLookupPathname(rscUrl);
  if (normalizedTargetPathname === null) return false;

  const cache = getPrefetchCache();
  for (const [cacheKey, entry] of cache) {
    if (entry.searchAgnosticShell !== true) continue;

    const source = AppElementsWire.decodeCacheKey(cacheKey);
    if (source.interceptionContext !== interceptionContext) continue;
    if (normalizeRscCacheLookupPathname(source.rscUrl) !== normalizedTargetPathname) continue;
    if (!isPrefetchCacheEntryCompatibleWithMountedSlots(entry, mountedSlotsHeader)) continue;

    if (entry.pending !== undefined) return true;
    if (resolvePrefetchCacheEntryExpiresAt(entry) > Date.now()) return true;

    deletePrefetchCacheEntry(cache, getPrefetchedUrls(), cacheKey, entry, true);
  }

  return false;
}

function getPrefetchCacheEntrySize(entry: PrefetchCacheEntry): number {
  return entry.snapshot?.buffer.byteLength ?? entry.size ?? 0;
}

let trackedPrefetchCache: Map<string, PrefetchCacheEntry> | null = null;
let trackedPrefetchCacheByteSize = 0;

function getPrefetchCacheByteSize(cache: Map<string, PrefetchCacheEntry>): number {
  if (trackedPrefetchCache === cache) {
    return trackedPrefetchCacheByteSize;
  }

  let total = 0;
  const seen = new Set<PrefetchCacheEntry>();
  for (const entry of cache.values()) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    total += getPrefetchCacheEntrySize(entry);
  }
  trackedPrefetchCache = cache;
  trackedPrefetchCacheByteSize = total;
  return total;
}

function adjustPrefetchCacheByteSize(cache: Map<string, PrefetchCacheEntry>, delta: number): void {
  if (trackedPrefetchCache !== cache) return;
  trackedPrefetchCacheByteSize = Math.max(0, trackedPrefetchCacheByteSize + delta);
}

function touchPrefetchCacheEntry(
  cache: Map<string, PrefetchCacheEntry>,
  cacheKey: string,
  entry: PrefetchCacheEntry,
): void {
  if (cache.get(cacheKey) !== entry) return;
  cache.delete(cacheKey);
  cache.set(cacheKey, entry);
  for (const key of entry.cacheKeys ?? []) {
    if (key === cacheKey || cache.get(key) !== entry) continue;
    cache.delete(key);
    cache.set(key, entry);
  }
}

/**
 * Evict prefetch cache entries if buffered payloads exceed the byte budget.
 * Sweeps expired entries only after the cheap byte-budget check says cleanup is
 * needed, then evicts least-recently-used entries down to the target size.
 */
function evictPrefetchCacheIfNeeded(): void {
  const cache = getPrefetchCache();
  let totalSize = getPrefetchCacheByteSize(cache);
  if (totalSize <= MAX_PREFETCH_CACHE_SIZE) return;

  const now = Date.now();
  const prefetched = getPrefetchedUrls();

  for (const [key, entry] of cache) {
    if (resolvePrefetchCacheEntryExpiresAt(entry) <= now) {
      deletePrefetchCacheEntry(cache, prefetched, key, entry, true);
    }
  }

  totalSize = getPrefetchCacheByteSize(cache);
  if (totalSize <= MAX_PREFETCH_CACHE_SIZE) return;

  let inspectedEntries = 0;
  while (totalSize > PREFETCH_CACHE_EVICTION_TARGET_SIZE && inspectedEntries < cache.size) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      const entry = cache.get(oldest);
      if (entry) {
        const entrySize = getPrefetchCacheEntrySize(entry);
        if (entry.pending !== undefined && entrySize === 0) {
          touchPrefetchCacheEntry(cache, oldest, entry);
          inspectedEntries += 1;
          continue;
        }
        totalSize -= entrySize;
        deletePrefetchCacheEntry(cache, prefetched, oldest, entry, true);
        inspectedEntries = 0;
      } else {
        cache.delete(oldest);
        prefetched.delete(oldest);
        inspectedEntries += 1;
      }
    } else {
      break;
    }
  }
}

function clearPrefetchInvalidation(entry: PrefetchCacheEntry): void {
  if (entry.invalidationTimer !== undefined) {
    clearTimeout(entry.invalidationTimer);
    entry.invalidationTimer = undefined;
  }
}

function runInvalidationCallback(onInvalidate: () => void): void {
  try {
    onInvalidate();
  } catch (error) {
    if (typeof reportError === "function") {
      reportError(error);
    } else {
      console.error(error);
    }
  }
}

function notifyPrefetchInvalidated(entry: PrefetchCacheEntry): void {
  clearPrefetchInvalidation(entry);
  const callbacks = entry.onInvalidateCallbacks;
  entry.onInvalidateCallbacks = undefined;
  if (callbacks === undefined) return;

  for (const onInvalidate of callbacks) {
    runInvalidationCallback(onInvalidate);
  }
}

/**
 * `onInvalidate` callbacks whose prefetch cache entry has already been handed
 * to a navigation. A prefetch entry is single-consumption — navigation deletes
 * it as it takes ownership of the payload — but Next.js keeps the callback on
 * the prefetch task across cache reads and fires it exactly once when the data
 * goes stale or the client cache is invalidated
 * (`packages/next/src/client/components/segment-cache*`). Dropping it at
 * consumption time would silently break `router.prefetch(href, { onInvalidate })`
 * followed by `router.push(href)`.
 */
type RetainedPrefetchInvalidation = {
  callbacks: Set<() => void>;
  /** Retained for a visited response, which dynamic invalidation also clears. */
  forVisitedResponse?: true;
  timer: ReturnType<typeof setTimeout>;
};
const retainedPrefetchInvalidations = new Set<RetainedPrefetchInvalidation>();

function retainPrefetchInvalidationAfterConsume(entry: PrefetchCacheEntry): void {
  const callbacks = entry.onInvalidateCallbacks;
  if (callbacks === undefined || callbacks.size === 0) return;
  retainPrefetchInvalidation(callbacks, resolvePrefetchCacheEntryExpiresAt(entry));
}

function retainPrefetchInvalidation(
  callbacks: Set<() => void>,
  expiresAt: number,
  forVisitedResponse = false,
): void {
  const delay = Math.max(0, expiresAt - Date.now());
  const retained: RetainedPrefetchInvalidation = {
    callbacks,
    ...(forVisitedResponse ? { forVisitedResponse: true as const } : {}),
    timer: setTimeout(() => fireRetainedPrefetchInvalidation(retained), delay),
  };
  retainedPrefetchInvalidations.add(retained);
}

function fireRetainedPrefetchInvalidation(retained: RetainedPrefetchInvalidation): void {
  if (!retainedPrefetchInvalidations.delete(retained)) return;
  clearTimeout(retained.timer);
  for (const onInvalidate of retained.callbacks) {
    runInvalidationCallback(onInvalidate);
  }
}

function deletePrefetchCacheEntry(
  cache: Map<string, PrefetchCacheEntry>,
  prefetched: Set<string>,
  cacheKey: string,
  entry: PrefetchCacheEntry,
  notify: boolean,
): void {
  const cacheKeys = entry.cacheKeys ?? new Set([cacheKey]);
  let removedOwnedKey = false;
  for (const key of cacheKeys) {
    if (cache.get(key) === entry) {
      cache.delete(key);
      prefetched.delete(key);
      removedOwnedKey = true;
    }
  }
  if (!removedOwnedKey) return;

  adjustPrefetchCacheByteSize(cache, -getPrefetchCacheEntrySize(entry));
  entry.cacheKeys = undefined;
  if (notify) {
    notifyPrefetchInvalidated(entry);
  } else {
    clearPrefetchInvalidation(entry);
    entry.onInvalidateCallbacks = undefined;
  }
}

export function discardLearningOnlyPrefetchCacheEntry(
  rscUrl: string,
  interceptionContext: string | null = null,
  mountedSlotsHeader: string | null = null,
): boolean {
  const cache = getPrefetchCache();
  const prefetched = getPrefetchedUrls();
  const normalizedTarget = normalizeRscCacheLookupUrl(rscUrl);
  if (normalizedTarget === null) return false;

  // Collect before deleting: notifying runs subscriber callbacks synchronously,
  // and a callback that seeds a new prefetch would otherwise be appended to the
  // Map this loop is still iterating.
  const superseded: Array<[string, PrefetchCacheEntry]> = [];
  for (const [cacheKey, entry] of cache) {
    if (entry.cacheForNavigation !== false || entry.prefetchKind !== "navigation") continue;
    const source = AppElementsWire.decodeCacheKey(cacheKey);
    if (source.interceptionContext !== interceptionContext) continue;
    if (normalizeRscCacheLookupUrl(source.rscUrl) !== normalizedTarget) continue;
    // Another slot context's entry is not the one being replaced.
    if (!isPrefetchCacheEntryCompatibleWithMountedSlots(entry, mountedSlotsHeader)) continue;

    superseded.push([cacheKey, entry]);
  }

  // A superseded prefetch is dirty in Next.js terms — its payload is being
  // replaced by a navigation-reusable one — so `onInvalidate` subscribers are
  // notified rather than silently dropped. Both callers (`router.prefetch()`
  // and `<Link>`) reach this on the learning-only -> reusable upgrade.
  for (const [cacheKey, entry] of superseded) {
    cancelAppPrefetchFetch(entry.fetchPromise);
    deletePrefetchCacheEntry(cache, prefetched, cacheKey, entry, true);
  }
  return superseded.length > 0;
}

/**
 * Make a prefetch reusable by a navigation, as an `unstable_dynamicOnHover`
 * hover does. A pending one that would be kept as learning-only becomes a full
 * prefetch and takes the full-prefetch lifetime. One already kept as
 * learning-only because its page rendered dynamically is left for the full
 * prefetch to replace: Next.js refetches it with `FetchStrategy.Full`, so the
 * page reflects the cookies and headers at hover time.
 */
export function promotePrefetchCacheEntryForNavigation(
  cacheKey: string,
  entry: PrefetchCacheEntry,
): void {
  // A head holds no page, so it is never a navigation's payload.
  if (entry.prefetchKind === "head") return;
  if (entry.dynamicStaleTime !== "learning-only") {
    entry.cacheForNavigation = true;
    return;
  }
  if (entry.cacheForNavigation === false) return;
  entry.dynamicStaleTime = "full-prefetch";
  if (entry.snapshot === undefined) return;
  entry.expiresAt = resolvePrefetchedRscResponseExpiresAt(
    entry.timestamp,
    entry.snapshot,
    entry.fallbackTtlMs ?? PREFETCH_CACHE_TTL,
    "full-prefetch",
  );
  schedulePrefetchInvalidation(cacheKey, entry);
}

function invalidatePrefetchCacheEntry(cacheKey: string): void {
  const cache = getPrefetchCache();
  const entry = cache.get(cacheKey);
  if (!entry) return;
  deletePrefetchCacheEntry(cache, getPrefetchedUrls(), cacheKey, entry, true);
}

function schedulePrefetchInvalidation(cacheKey: string, entry: PrefetchCacheEntry): void {
  if (entry.onInvalidateCallbacks === undefined || entry.onInvalidateCallbacks.size === 0) return;

  clearPrefetchInvalidation(entry);
  const delay = Math.max(0, resolvePrefetchCacheEntryExpiresAt(entry) - Date.now());
  entry.invalidationTimer = setTimeout(() => {
    invalidatePrefetchCacheEntry(cacheKey);
  }, delay);
}

function addPrefetchInvalidationCallback(
  entry: PrefetchCacheEntry,
  onInvalidate: (() => void) | undefined,
): void {
  if (onInvalidate === undefined) return;
  if (entry.onInvalidateCallbacks === undefined) {
    entry.onInvalidateCallbacks = new Set();
  }
  entry.onInvalidateCallbacks.add(onInvalidate);
}

/**
 * Attach `onInvalidate` to an entry the caller already holds. A settled entry
 * needs its invalidation timer started here — nothing else will schedule one
 * once `prefetchRscResponse` has finished with it.
 */
function attachPrefetchInvalidationToEntry(
  cacheKey: string,
  entry: PrefetchCacheEntry,
  onInvalidate: (() => void) | undefined,
): void {
  if (onInvalidate === undefined) return;
  addPrefetchInvalidationCallback(entry, onInvalidate);
  if (entry.outcome === "cache-seeded") {
    schedulePrefetchInvalidation(cacheKey, entry);
  }
}

function attachPrefetchInvalidationCallback(
  cacheKey: string,
  onInvalidate: (() => void) | undefined,
): void {
  if (onInvalidate === undefined) return;
  const entry = getPrefetchCache().get(cacheKey);
  if (!entry) return;
  attachPrefetchInvalidationToEntry(cacheKey, entry, onInvalidate);
}

export type InvalidatePrefetchCacheOptions = {
  /** Prefetch the visible links again right away. Defaults to true. */
  pingVisibleLinks?: boolean;
};

export function invalidatePrefetchCache(options: InvalidatePrefetchCacheOptions = {}): void {
  // Void prefetch setup that is still in flight, whatever its destination.
  // Without this, a closure that started before `router.refresh()` resumes
  // afterwards and repopulates a navigation-reusable entry built from the
  // pre-refresh cache generation, undoing the invalidation for that route.
  cancelPendingPrefetchSetups(null);
  const cache = getPrefetchCache();
  const prefetched = getPrefetchedUrls();
  for (const [cacheKey, entry] of cache) {
    deletePrefetchCacheEntry(cache, prefetched, cacheKey, entry, true);
  }
  prefetched.clear();
  // Each callback removes its own record before running, which Set iteration
  // tolerates; a record retained by a callback is fired too, which is the
  // correct outcome for a full cache invalidation.
  for (const retained of retainedPrefetchInvalidations) {
    fireRetainedPrefetchInvalidation(retained);
  }
  if (!isServer && options.pingVisibleLinks !== false) {
    getNavigationRuntime()?.functions.pingVisibleLinks?.();
  }
}

/**
 * Evict the prefetch entries that may hold dynamic data, for a Server Action
 * that called `refresh()`. Like Next.js's dynamic-only revalidation, which
 * evicts its BFCache but keeps its prefetch cache, this keeps route trees,
 * static prefetches and full prefetches. It drops navigation responses, and
 * automatic prefetches whose page rendered dynamically or hasn't finished
 * rendering, including those only kept to learn a route: Next.js's automatic
 * prefetches never hold dynamic data.
 */
export function invalidateDynamicPrefetchCache(): void {
  const cache = getPrefetchCache();
  const prefetched = getPrefetchedUrls();
  // Collect before deleting: notifying runs subscriber callbacks synchronously.
  const evicted: [string, PrefetchCacheEntry][] = [];
  for (const [cacheKey, entry] of cache) {
    const keep =
      entry.prefetchKind === "route-tree" ||
      // A head is a full prefetch, which Next.js keeps too.
      entry.prefetchKind === "head" ||
      (entry.prefetchKind !== undefined &&
        (entry.dynamicStaleTime === "full-prefetch" ||
          (entry.snapshot !== undefined &&
            !isStaleTimeSeconds(entry.snapshot.dynamicStaleTimeSeconds))));
    if (!keep) evicted.push([cacheKey, entry]);
  }
  for (const [cacheKey, entry] of evicted) {
    deletePrefetchCacheEntry(cache, prefetched, cacheKey, entry, true);
  }
}

/**
 * Notify the prefetches that stood in for a visited response (see
 * `hasNavigationFreshVisitedResponse`), as the visited responses are cleared.
 */
export function invalidateVisitedResponsePrefetches(): void {
  for (const retained of retainedPrefetchInvalidations) {
    if (retained.forVisitedResponse === true) fireRetainedPrefetchInvalidation(retained);
  }
}

/**
 * Prevent completed navigation responses from becoming authoritative again
 * after restoring a history snapshot. Explicit Link/router prefetches remain
 * consumable. Responses with a positive cache lifetime and interception
 * responses retain the cache reuse licensed by Next's segment cache.
 */
export function disableNavigationResponsePrefetchCacheReuse(): void {
  let didDemote = false;
  for (const entry of new Set(getPrefetchCache().values())) {
    if (entry.prefetchKind === undefined && entry.reuseAfterHistoryRestore !== true) {
      didDemote ||= entry.cacheForNavigation !== false;
      entry.cacheForNavigation = false;
    }
  }
  if (didDemote && !isServer) {
    getNavigationRuntime()?.functions.pingVisibleLinks?.();
  }
}

export function seedPrefetchResponseSnapshot(
  rscUrl: string,
  snapshot: CachedRscResponse,
  interceptionContext: string | null = null,
  mountedSlotsHeader: string | null = null,
  fallbackTtlMs: number = DYNAMIC_NAVIGATION_CACHE_TTL,
  reuseAfterHistoryRestore: boolean = false,
  expiresAt: number = resolveCachedRscResponseExpiresAt(Date.now(), snapshot, fallbackTtlMs),
): void {
  const cacheKey = AppElementsWire.encodeCacheKey(rscUrl, interceptionContext);
  const cache = getPrefetchCache();
  const existing = cache.get(cacheKey);
  if (existing) {
    deletePrefetchCacheEntry(cache, getPrefetchedUrls(), cacheKey, existing, false);
  }
  const timestamp = Date.now();
  const entry: PrefetchCacheEntry = {
    cacheForNavigation: true,
    cacheKeys: new Set([cacheKey]),
    expiresAt,
    mountedSlotsHeader,
    outcome: "cache-seeded",
    reuseAfterHistoryRestore,
    size: snapshot.buffer.byteLength,
    snapshot,
    timestamp,
  };
  cache.set(cacheKey, entry);
  adjustPrefetchCacheByteSize(cache, snapshot.buffer.byteLength);
  getPrefetchedUrls().add(cacheKey);
  schedulePrefetchInvalidation(cacheKey, entry);
  evictPrefetchCacheIfNeeded();
}

/**
 * Fulfill a full prefetch from the visited response of an earlier navigation,
 * as Next.js does from its BFCache, instead of issuing a request. The data is
 * fresh for the static stale time from the navigation, not the dynamic one
 * (`attemptToFulfillDynamicSegmentFromBFCache`).
 */
export function seedFullPrefetchFromVisitedResponse(
  rscUrl: string,
  interceptionContext: string | null,
  mountedSlotsHeader: string | null,
  additionalRscUrls: readonly string[] = [],
  onInvalidate?: () => void,
): boolean {
  const visited = getNavigationRuntime()?.functions.readVisitedResponseForFullPrefetch?.(
    [rscUrl, ...additionalRscUrls],
    interceptionContext,
    mountedSlotsHeader,
  );
  if (!visited) return false;
  const expiresAt = visited.navigatedAt + Math.max(PREFETCH_CACHE_TTL, MIN_PREFETCH_STALE_TIME_MS);
  if (expiresAt <= Date.now()) return false;

  // Like an explicit prefetch, it stays consumable after a history restore.
  seedPrefetchResponseSnapshot(
    rscUrl,
    visited.response,
    interceptionContext,
    mountedSlotsHeader,
    undefined,
    true,
    expiresAt,
  );
  // The byte budget can evict the seeded entry at once; fetch it then.
  const cacheKey = AppElementsWire.encodeCacheKey(rscUrl, interceptionContext);
  if (getPrefetchCache().get(cacheKey)?.snapshot !== visited.response) return false;
  attachPrefetchInvalidationCallback(cacheKey, onInvalidate);
  return true;
}

/**
 * Whether a navigation to the URL would reuse the response of an earlier one,
 * so a prefetch has nothing to fetch. Like Next.js, whose navigation keeps the
 * route and its segments for `staleTimes.dynamic`. `onInvalidate` fires when
 * that reuse ends.
 */
export function hasNavigationFreshVisitedResponse(
  rscUrl: string,
  interceptionContext: string | null,
  mountedSlotsHeader: string | null,
  additionalRscUrls: readonly string[] = [],
  onInvalidate?: () => void,
): boolean {
  const freshUntil = getNavigationRuntime()?.functions.readVisitedResponseForFullPrefetch?.(
    [rscUrl, ...additionalRscUrls],
    interceptionContext,
    mountedSlotsHeader,
  )?.navigationFreshUntil;
  if (freshUntil === undefined || freshUntil === null) return false;
  if (onInvalidate !== undefined) {
    retainPrefetchInvalidation(new Set([onInvalidate]), freshUntil, true);
  }
  return true;
}

export function deletePrefetchResponseSnapshot(
  rscUrl: string,
  snapshot: CachedRscResponse,
  interceptionContext: string | null = null,
): void {
  const cacheKey = AppElementsWire.encodeCacheKey(rscUrl, interceptionContext);
  const cache = getPrefetchCache();
  const entry = cache.get(cacheKey);
  if (entry?.snapshot !== snapshot) return;
  deletePrefetchCacheEntry(cache, getPrefetchedUrls(), cacheKey, entry, false);
}

export function createCachedRscResponseSnapshot(
  response: Response,
  buffer: ArrayBuffer,
  responseUrl: string | null = null,
): CachedRscResponse {
  const headerDynamicStaleTimeSeconds = parseStaleTimeSecondsHeader(
    response.headers.get(VINEXT_DYNAMIC_STALE_TIME_HEADER),
  );
  const completionMode = response.headers.get(VINEXT_RSC_COMPLETION_METADATA_HEADER);
  const extracted = completionMode === "1" ? extractRscCompletionMetadata(buffer) : { buffer };
  const completedDynamicStaleTimeSeconds =
    completionMode === "resolved"
      ? headerDynamicStaleTimeSeconds
      : (extracted.metadata?.dynamicStaleTimeSeconds ?? headerDynamicStaleTimeSeconds);
  const dynamicStaleTimeSeconds = completedDynamicStaleTimeSeconds ?? headerDynamicStaleTimeSeconds;
  const parsedServerStaleTime = parseServerStaleTimeHeaders(response.headers);
  const hasCompletedServerStaleTime =
    extracted.metadata !== undefined && Object.hasOwn(extracted.metadata, "serverStaleTimeSeconds");
  // Completion metadata replaces the provisional pending claim with the
  // render's completed cacheLife minimum. `null` explicitly proves that the
  // dynamic render completed without a cacheLife claim; an absent field keeps
  // the pending floor for compatibility with older/incomplete frames.
  const serverStaleTime = hasCompletedServerStaleTime
    ? extracted.metadata?.serverStaleTimeSeconds === null
      ? undefined
      : { kind: "resolved" as const, seconds: extracted.metadata!.serverStaleTimeSeconds! }
    : parsedServerStaleTime;
  const redirectHeader = response.headers.get(VINEXT_RSC_REDIRECT_HEADER);
  const redirectTypeHeader = response.headers.get(VINEXT_RSC_REDIRECT_TYPE_HEADER);
  return {
    compatibilityIdHeader: response.headers.get(VINEXT_RSC_COMPATIBILITY_ID_HEADER),
    buffer: extracted.buffer,
    ...(completedDynamicStaleTimeSeconds !== undefined ? { completedDynamicStaleTimeSeconds } : {}),
    contentType: response.headers.get("content-type") ?? VINEXT_RSC_CONTENT_TYPE,
    ...(dynamicStaleTimeSeconds !== undefined ? { dynamicStaleTimeSeconds } : {}),
    mountedSlotsHeader: response.headers.get(VINEXT_MOUNTED_SLOTS_HEADER),
    paramsHeader: response.headers.get(VINEXT_PARAMS_HEADER),
    receivedAt: Date.now(),
    ...(redirectHeader === null ? {} : { redirectHeader }),
    ...(redirectTypeHeader === null ? {} : { redirectTypeHeader }),
    renderedPathAndSearch: parseRenderedPathAndSearchHeader(
      response.headers.get(VINEXT_RENDERED_PATH_AND_SEARCH_HEADER),
    ),
    ...(serverStaleTime === undefined ? {} : { serverStaleTime }),
    url: responseUrl ?? response.url,
  };
}

/**
 * Collapse the two mutually-exclusive wire headers into one state. A pending
 * marker wins: it says the render committed headers before `cacheLife` settled,
 * so any resolved value alongside it cannot describe the completed render.
 */
function parseServerStaleTimeHeaders(headers: Headers): ServerStaleTime | undefined {
  if (headers.get(VINEXT_STALE_TIME_PENDING_HEADER) === "1") return { kind: "pending" };
  const seconds = parseStaleTimeSecondsHeader(headers.get(NEXT_ROUTER_STALE_TIME_HEADER));
  return seconds === undefined ? undefined : { kind: "resolved", seconds };
}

/** Decode an `X-Vinext-Rendered-Path-And-Search` header value. */
export function parseRenderedPathAndSearchHeader(value: string | null): string | null {
  if (value === null || value === "") return null;
  try {
    const decoded = decodeURIComponent(value);
    return decoded.startsWith("/") ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * Snapshot an RSC response to an ArrayBuffer for caching and replay.
 * Consumes the response body and stores it with content-type and URL metadata.
 */
export async function snapshotRscResponse(response: Response): Promise<CachedRscResponse> {
  try {
    const snapshot = createCachedRscResponseSnapshot(response, await response.arrayBuffer());
    const expiresAt = restoredRscResponseExpiresAt.get(response);
    return expiresAt === undefined ? snapshot : { ...snapshot, expiresAt };
  } finally {
    releaseAppPrefetchFetchSlot(response);
  }
}

const restoredRscResponseExpiresAt = new WeakMap<Response, number>();

/**
 * Reconstruct a Response from a cached RSC snapshot.
 * Creates a new Response with the original ArrayBuffer so createFromFetch
 * can consume the stream from scratch.
 *
 * NOTE: The reconstructed Response always has `url === ""` — the Response
 * constructor does not accept a `url` option, and `response.url` is read-only
 * set by the fetch infrastructure. Callers that need the original URL should
 * read it from `cached.url` directly rather than from the restored Response.
 *
 * @param copy - When true (default), copies the ArrayBuffer so the cached
 *   snapshot remains replayable (needed for the visited-response cache).
 *   Pass false for single-consumption paths (e.g. prefetch cache entries
 *   that are deleted after consumption) to avoid the extra allocation.
 */
export function restoreRscResponse(cached: CachedRscResponse, copy = true): Response {
  const headers = new Headers({ "content-type": cached.contentType });
  if (cached.mountedSlotsHeader != null) {
    headers.set(VINEXT_MOUNTED_SLOTS_HEADER, cached.mountedSlotsHeader);
  }
  if (cached.compatibilityIdHeader != null) {
    headers.set(VINEXT_RSC_COMPATIBILITY_ID_HEADER, cached.compatibilityIdHeader);
  }
  if (isStaleTimeSeconds(cached.dynamicStaleTimeSeconds)) {
    headers.set(VINEXT_DYNAMIC_STALE_TIME_HEADER, String(cached.dynamicStaleTimeSeconds));
  }
  if (isStaleTimeSeconds(cached.completedDynamicStaleTimeSeconds)) {
    headers.set(VINEXT_RSC_COMPLETION_METADATA_HEADER, "resolved");
  }
  if (cached.serverStaleTime?.kind === "pending") {
    headers.set(VINEXT_STALE_TIME_PENDING_HEADER, "1");
  } else if (cached.serverStaleTime !== undefined) {
    headers.set(NEXT_ROUTER_STALE_TIME_HEADER, String(cached.serverStaleTime.seconds));
  }
  if (cached.paramsHeader != null) {
    headers.set(VINEXT_PARAMS_HEADER, cached.paramsHeader);
  }
  if (cached.redirectHeader !== undefined) {
    headers.set(VINEXT_RSC_REDIRECT_HEADER, cached.redirectHeader);
  }
  if (cached.redirectTypeHeader !== undefined) {
    headers.set(VINEXT_RSC_REDIRECT_TYPE_HEADER, cached.redirectTypeHeader);
  }
  if (cached.renderedPathAndSearch != null) {
    headers.set(
      VINEXT_RENDERED_PATH_AND_SEARCH_HEADER,
      encodeURIComponent(cached.renderedPathAndSearch),
    );
  }

  const response = new Response(copy ? cached.buffer.slice(0) : cached.buffer, {
    status: 200,
    headers,
  });
  if (isCacheExpiresAt(cached.expiresAt)) {
    restoredRscResponseExpiresAt.set(response, cached.expiresAt);
  }
  return response;
}

/**
 * `prefetchRscResponse`'s `prepareSnapshot` for navigation-reusable entries:
 * decode the cached payload through the App Router runtime so a later
 * navigation can commit it without re-parsing. Shared by `<Link>` and
 * `router.prefetch()`.
 */
export async function prepareNavigationPrefetchSnapshot(
  snapshot: CachedRscResponse,
): Promise<AppElements> {
  const preparePrefetchResponse = getNavigationRuntime()?.functions.preparePrefetchResponse;
  if (!preparePrefetchResponse) {
    throw new Error("App Router prefetch preparation is unavailable");
  }
  return (await preparePrefetchResponse(restoreRscResponse(snapshot))) as AppElements;
}

/**
 * Gate a navigation-reusable prefetch behind the route-tree request shared by
 * `<Link>` and `router.prefetch()`. Callers retain control of fetch scheduling
 * and request-only options while freshness, deduplication, and alias reuse stay
 * identical across both entry points.
 */
export async function fetchRouteTreeGatedPrefetch(options: {
  fetchFullRscPayload: () => Promise<Response>;
  fetchRouteTree: (rscUrl: string, headers: Headers) => Promise<Response>;
  fullHref: string;
  headers: Headers;
  interceptionContext: string | null;
  mountedSlotsHeader: string | null;
}): Promise<Response> {
  const {
    fetchFullRscPayload,
    fetchRouteTree,
    fullHref,
    headers,
    interceptionContext,
    mountedSlotsHeader,
  } = options;
  const routeTreeHeaders = new Headers(headers);
  routeTreeHeaders.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
  routeTreeHeaders.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_tree");
  // The caller's setup has already registered the payload entry and may have
  // released its token, so this step registers its own: a cache invalidation
  // must not let it insert a route-tree entry afterwards. Once cancelled, the
  // payload request still goes ahead, since a navigation may be waiting on it.
  const destination = toAppPrefetchDestination(fullHref);
  const setup = destination === null ? null : beginPrefetchSetup(destination);
  let routeTreeRscUrl: string;
  try {
    routeTreeRscUrl = await createRscRequestUrl(fullHref, routeTreeHeaders);
  } finally {
    if (setup !== null) endPrefetchSetup(setup);
  }
  if (setup?.cancelled) return fetchFullRscPayload();
  const routeTreeCacheKey = AppElementsWire.encodeCacheKey(routeTreeRscUrl, interceptionContext);
  let routeTreeEntry = getFreshPrefetchCacheEntry(routeTreeCacheKey);
  if (routeTreeEntry === undefined) {
    getPrefetchedUrls().add(routeTreeCacheKey);
    prefetchRscResponse(
      routeTreeRscUrl,
      fetchRouteTree(routeTreeRscUrl, routeTreeHeaders),
      interceptionContext,
      mountedSlotsHeader,
      undefined,
      {
        cacheForNavigation: false,
        optimisticRouteShell: false,
        prefetchKind: "route-tree",
      },
    );
    routeTreeEntry = getFreshPrefetchCacheEntry(routeTreeCacheKey);
  }
  await routeTreeEntry?.pending?.catch(() => {});
  routeTreeEntry = getFreshPrefetchCacheEntry(routeTreeCacheKey);
  const renderedPathAndSearch = routeTreeEntry?.snapshot?.renderedPathAndSearch;
  if (renderedPathAndSearch) {
    const renderedRscUrl = await createRscRequestUrl(renderedPathAndSearch, headers);
    const cachedRenderedResponse = peekPrefetchResponseForNavigation(
      renderedRscUrl,
      interceptionContext,
      mountedSlotsHeader,
    );
    if (cachedRenderedResponse) {
      return restoreRscResponse(cachedRenderedResponse);
    }
  }
  return fetchFullRscPayload();
}

/**
 * Prefetch a route's head on its own, for a route whose prefetch carries none
 * a navigation can show (`prefetchesHead`). Shared by `<Link>`, `<Form>` and
 * `router.prefetch()`, which schedule the request.
 *
 * Next.js prefetches the head of a route without Partial Prefetching with a
 * legacy full prefetch, and asks for it alone, with a `metadata-only` request
 * tree, when it is all the prefetch still needs. The request carries no
 * prefetch header, "essentially just a navigation request that happens ahead
 * of time". Its entry is kept for as long as the response's stale time,
 * `staleTimes.static` when it has none (`resolveStaleAt`), and a navigation
 * shows it until its own head arrives (`Head` in app-router.tsx).
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/segment-cache/cache.ts
 */
export async function prefetchAppRouteHead(options: {
  fetchHead: (rscUrl: string, headers: Headers) => Promise<Response>;
  fullHref: string;
  interceptionContext: string | null;
  /**
   * Checked once the awaits are done, before the head entry is registered or
   * reused: false drops this prefetch (a Link that left the viewport meanwhile).
   */
  isWanted?: () => boolean;
  mountedSlotsHeader: string | null;
  /**
   * `router.prefetch()`'s `onInvalidate`, which Next.js attaches to every
   * cache entry its prefetch task reads, the head's among them.
   */
  onInvalidate?: () => void;
  /** Called with the entry already prefetching or holding the head. */
  onReuse?: (entry: PrefetchCacheEntry) => void;
  /**
   * For an href no manifest route matches (a middleware or proxy rewrite can
   * map it onto a route): the head is prefetched only when the route the
   * server rendered for the loading shell at `shellRscUrl` needs it, decided
   * once that shell has arrived, as Next.js decides once the server has
   * resolved the route tree (scheduler.ts).
   */
  renderedRoute?: {
    prefetchesHead: (renderedPathAndSearch: string) => boolean;
    shellRscUrl: string;
  };
  /**
   * The request headers of the loading shell this head goes with. The head
   * keeps their request context (the source URL and router state the caller
   * captured), so both are keyed and rendered from the same source route.
   */
  shellHeaders: Headers;
}): Promise<void> {
  const { fullHref, interceptionContext, mountedSlotsHeader } = options;
  const headers = new Headers(options.shellHeaders);
  // An automatic prefetch is a shell-stage task, whose legacy request,
  // `metadata-only` included, carries `Next-Router-Prefetch: 1` and no segment
  // header (`fetchSegmentPrefetchesUsingRuntimeRequest` in
  // segment-cache/cache.ts).
  headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
  headers.delete(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER);
  headers.set(VINEXT_RSC_RENDER_MODE_HEADER, APP_RSC_RENDER_MODE_PREFETCH_HEAD);
  // The callers don't wait for this, so their own setup may have ended. This
  // registers its own before the first await: a navigation to the same href
  // renders the head itself, and a cache invalidation voids the generation,
  // so neither may let this insert an entry afterwards.
  const destination = toAppPrefetchDestination(fullHref);
  const setup = destination === null ? null : beginPrefetchSetup(destination);
  try {
    if (options.renderedRoute !== undefined) {
      const { prefetchesHead, shellRscUrl } = options.renderedRoute;
      const shell = getPrefetchCache().get(
        AppElementsWire.encodeCacheKey(shellRscUrl, interceptionContext),
      );
      await (shell?.pending ?? Promise.resolve()).catch(() => {});
      if (setup?.cancelled) return;
      // The server names the path it rendered, after any rewrite.
      const renderedPathAndSearch = shell?.snapshot?.renderedPathAndSearch;
      if (!renderedPathAndSearch || !prefetchesHead(renderedPathAndSearch)) return;
    }
    const rscUrl = await createRscRequestUrl(fullHref, headers);
    if (setup?.cancelled) return;
    // A dropped prefetch registers nothing: an entry that fails at once would
    // be reused by the next prefetch of this head, which then fetches nothing.
    if (options.isWanted?.() === false) return;
    // The lookup can delete a stale head and run its `onInvalidate` callbacks
    // synchronously. The setup stays live through it, so a callback that
    // refreshes the router cancels this prefetch before it registers an entry
    // from the pre-refresh generation.
    const existing = findPrefetchedHeadMatch(rscUrl, interceptionContext, mountedSlotsHeader);
    if (setup?.cancelled) return;
    if (existing !== null) {
      attachPrefetchInvalidationToEntry(existing.cacheKey, existing.entry, options.onInvalidate);
      options.onReuse?.(existing.entry);
      return;
    }
    const cacheKey = AppElementsWire.encodeCacheKey(rscUrl, interceptionContext);
    getPrefetchedUrls().add(cacheKey);
    prefetchRscResponse(
      rscUrl,
      options.fetchHead(rscUrl, headers),
      interceptionContext,
      mountedSlotsHeader,
      options.onInvalidate === undefined ? undefined : { onInvalidate: options.onInvalidate },
      {
        cacheForNavigation: false,
        dynamicStaleTime: "ignore",
        fallbackTtlMs: PREFETCH_CACHE_TTL,
        optimisticRouteShell: false,
        prefetchKind: "head",
      },
    );
  } finally {
    if (setup !== null) endPrefetchSetup(setup);
  }
}

/**
 * The head prefetched for a navigation's target (`prefetchAppRouteHead`), in
 * flight or settled and still fresh, or null when there is none. The entry
 * stays for later navigations, as Next.js keeps a head in its segment cache
 * until it is stale.
 */
export function findPrefetchedHead(
  rscUrl: string,
  interceptionContext: string | null,
  mountedSlotsHeader: string | null,
  additionalRscUrls: readonly string[] = [],
): PrefetchCacheEntry | null {
  return (
    findPrefetchedHeadMatch(rscUrl, interceptionContext, mountedSlotsHeader, additionalRscUrls)
      ?.entry ?? null
  );
}

function findPrefetchedHeadMatch(
  rscUrl: string,
  interceptionContext: string | null,
  mountedSlotsHeader: string | null,
  additionalRscUrls: readonly string[] = [],
): { cacheKey: string; entry: PrefetchCacheEntry } | null {
  // The requested URL comes first, then the destinations a rewrite maps it
  // onto, as in `findPrefetchCacheEntryForNavigation`: a fresh head for an
  // earlier target wins over one for a later target, whatever their cache
  // order. Their responses can differ (middleware may set a pathname-dependent
  // request header that generateMetadata() reads).
  const targetPriority = new Map<string, number>();
  for (const lookupRscUrl of [rscUrl, ...additionalRscUrls]) {
    const normalized = normalizeRscCacheLookupUrl(lookupRscUrl);
    if (normalized !== null && !targetPriority.has(normalized)) {
      targetPriority.set(normalized, targetPriority.size);
    }
  }
  if (targetPriority.size === 0) return null;
  const cache = getPrefetchCache();
  let best: { cacheKey: string; entry: PrefetchCacheEntry; priority: number } | null = null;
  for (const [cacheKey, entry] of cache) {
    if (entry.prefetchKind !== "head") continue;
    const source = AppElementsWire.decodeCacheKey(cacheKey);
    if (source.interceptionContext !== interceptionContext) continue;
    const normalizedSource = normalizeRscCacheLookupUrl(source.rscUrl);
    const priority = normalizedSource === null ? undefined : targetPriority.get(normalizedSource);
    if (priority === undefined) continue;
    if (!isPrefetchCacheEntryCompatibleWithMountedSlots(entry, mountedSlotsHeader)) continue;
    if (
      entry.pending !== undefined ||
      (entry.snapshot !== undefined && resolvePrefetchCacheEntryExpiresAt(entry) > Date.now())
    ) {
      if (best === null || priority < best.priority) best = { cacheKey, entry, priority };
      if (priority === 0) break;
      continue;
    }
    // A stale head can sit before a fresh one for another target, which the
    // navigation also accepts.
    deletePrefetchCacheEntry(cache, getPrefetchedUrls(), cacheKey, entry, true);
  }
  // A stale head's onInvalidate callback may have cleared the cache meanwhile.
  if (best !== null && cache.get(best.cacheKey) === best.entry) {
    // A reused head is recently used, for the byte budget's LRU eviction.
    touchPrefetchCacheEntry(cache, best.cacheKey, best.entry);
    return { cacheKey: best.cacheKey, entry: best.entry };
  }
  return null;
}

/**
 * Wait for a head prefetch a navigation shows (`findPrefetchedHead`). Like
 * `consumePrefetchResponseForNavigation`, it claims the request while the
 * navigation waits, starting it now when it is still queued, so a Link that
 * owns it can't cancel it on leaving.
 */
export async function waitForPrefetchedHead(
  entry: PrefetchCacheEntry,
  isCurrent: () => boolean,
): Promise<void> {
  if (entry.pending === undefined) return;
  const releaseClaim = promoteAppPrefetchFetch(entry.fetchPromise, isCurrent);
  try {
    await entry.pending;
  } finally {
    releaseClaim();
  }
}

/**
 * Whether a prefetch response may be decoded as Flight. A successful response
 * that is not Flight (e.g. a Route Handler's text download) is a miss: decoding
 * its bytes would let text shaped like Flight resource hints insert scripts.
 * Navigation then fetches it and falls back to a document navigation.
 *
 * Ported from Next.js: fetchPrefetchResponse in
 * packages/next/src/client/components/segment-cache/cache.ts, which skips the
 * check in `output: "export"` because a static host, not Next.js, chooses the
 * MIME type of the exported `.txt` payloads.
 */
function isFlightPrefetchResponse(response: Response): boolean {
  if (!response.ok) return false;
  if (process.env.NODE_ENV === "production" && process.env.__NEXT_CONFIG_OUTPUT === "export") {
    return true;
  }
  // MIME types are case-insensitive (RFC 9110 §8.3.1).
  return (
    response.headers.get("content-type")?.toLowerCase().startsWith(VINEXT_RSC_CONTENT_TYPE) === true
  );
}

/**
 * Prefetch an RSC response and snapshot it for later consumption.
 * Stores the in-flight promise so immediate clicks can await it instead
 * of firing a duplicate fetch.
 * Enforces a maximum cache size to prevent unbounded memory growth on
 * link-heavy pages.
 */
export function prefetchRscResponse(
  rscUrl: string,
  fetchPromise: Promise<Response>,
  interceptionContext: string | null = null,
  mountedSlotsHeader: string | null = null,
  options?: PrefetchOptions,
  behavior: {
    cacheForNavigation?: boolean;
    dynamicStaleTime?: AppRoutePrefetchPolicy["dynamicStaleTime"];
    fallbackTtlMs?: number;
    optimisticRouteShell?: boolean;
    prefetchKind?: PrefetchCacheKind;
    prepareSnapshot?: (snapshot: CachedRscResponse) => Promise<AppElements>;
    searchAgnosticShell?: boolean;
  } = {},
): void {
  const cacheKey = AppElementsWire.encodeCacheKey(rscUrl, interceptionContext);
  const cache = getPrefetchCache();
  const prefetched = getPrefetchedUrls();
  const now = Date.now();
  const existing = cache.get(cacheKey);
  const cacheForNavigation = behavior.cacheForNavigation ?? true;
  if (existing) {
    deletePrefetchCacheEntry(cache, prefetched, cacheKey, existing, false);
  }

  const entry: PrefetchCacheEntry = {
    cacheForNavigation,
    cacheKeys: new Set([cacheKey]),
    mountedSlotsHeader,
    optimisticRouteShell: behavior.optimisticRouteShell === true,
    outcome: "pending",
    prefetchKind:
      behavior.prefetchKind ??
      (behavior.optimisticRouteShell === true ? "loading-shell" : "navigation"),
    searchAgnosticShell: behavior.searchAgnosticShell === true,
    timestamp: now,
  };
  if (behavior.dynamicStaleTime === "learning-only" && behavior.searchAgnosticShell !== true) {
    entry.dynamicStaleTime = "learning-only";
    entry.fallbackTtlMs = behavior.fallbackTtlMs ?? PREFETCH_CACHE_TTL;
  } else if (behavior.dynamicStaleTime === "full-prefetch") {
    entry.dynamicStaleTime = "full-prefetch";
  }
  addPrefetchInvalidationCallback(entry, options?.onInvalidate);
  entry.fetchPromise = fetchPromise;

  entry.pending = fetchPromise
    .then(async (response) => {
      if (isFlightPrefetchResponse(response)) {
        const snapshot = await snapshotRscResponse(response);
        if (cache.get(cacheKey) !== entry) return;
        const previousSize = getPrefetchCacheEntrySize(entry);
        entry.snapshot = snapshot;
        entry.size = snapshot.buffer.byteLength;
        adjustPrefetchCacheByteSize(cache, entry.size - previousSize);
        // A head waits on generateMetadata(), so it may take longer than its
        // stale window. Like Next.js's resolveStaleAt(now, ...), it stays
        // fresh from when it arrived, not from when it was requested.
        if (entry.prefetchKind === "head") entry.timestamp = Date.now();
        const fallbackTtlMs = behavior.fallbackTtlMs ?? PREFETCH_CACHE_TTL;
        // A search-agnostic PPR shell contains no query-dependent dynamic
        // data and is never navigation-consumable. Keep it on the prefetch
        // freshness lattice so another search string can reuse the shell;
        // the later navigation response still honors dynamicStaleTime.
        const dynamicStaleTime =
          behavior.searchAgnosticShell === true
            ? "ignore"
            : (entry.dynamicStaleTime ??
              behavior.dynamicStaleTime ??
              (behavior.optimisticRouteShell === true ? "ignore" : "verbatim"));
        if (
          dynamicStaleTime === "learning-only" &&
          isStaleTimeSeconds(snapshot.dynamicStaleTimeSeconds)
        ) {
          // The page rendered dynamically. Next.js would have prefetched only
          // its route tree, kept for the static period, and fetched the page on
          // navigation, so this payload only teaches the route.
          entry.cacheForNavigation = false;
          entry.expiresAt = entry.timestamp + Math.max(fallbackTtlMs, MIN_PREFETCH_STALE_TIME_MS);
        } else {
          entry.expiresAt = resolvePrefetchedRscResponseExpiresAt(
            entry.timestamp,
            entry.snapshot,
            fallbackTtlMs,
            dynamicStaleTime === "learning-only" ? "verbatim" : dynamicStaleTime,
          );
        }
        // A redirect payload never decodes into elements; navigation follows
        // its redirect headers instead.
        if (
          behavior.prepareSnapshot &&
          entry.cacheForNavigation &&
          snapshot.redirectHeader === undefined
        ) {
          try {
            const preparedElements = await behavior.prepareSnapshot(snapshot);
            if (cache.get(cacheKey) !== entry) return;
            entry.preparedElements = preparedElements;
          } catch {
            // Preparation is an acceleration only. Keep the buffered response
            // so navigation can decode it through the normal path.
          }
        }
        addRenderedPathAndSearchPrefetchAlias(cache, prefetched, cacheKey, entry);
        evictPrefetchCacheIfNeeded();
      } else {
        releaseAppPrefetchFetchSlot(response);
        // An unread body keeps the request, and its connection, open.
        void response.body?.cancel().catch(() => {});
        deletePrefetchCacheEntry(cache, prefetched, cacheKey, entry, false);
      }
    })
    .catch(() => {
      deletePrefetchCacheEntry(cache, prefetched, cacheKey, entry, false);
    })
    .finally(() => {
      if (cache.get(cacheKey) !== entry) return;
      entry.pending = undefined;
      // Nothing left to promote, and holding it would pin the settled Response.
      entry.fetchPromise = undefined;
      if (entry.snapshot) {
        entry.outcome = "cache-seeded";
        schedulePrefetchInvalidation(cacheKey, entry);
      }
    });

  // Insert the new entry before evicting. FIFO evicts from the front of the
  // Map (oldest insertion order), so the just-appended entry is safe — only
  // entries inserted before it are candidates for removal.
  cache.set(cacheKey, entry);
  evictPrefetchCacheIfNeeded();
}

function addRenderedPathAndSearchPrefetchAlias(
  cache: Map<string, PrefetchCacheEntry>,
  prefetched: Set<string>,
  primaryCacheKey: string,
  entry: PrefetchCacheEntry,
): void {
  if (entry.cacheForNavigation === false) return;
  const renderedPathAndSearch = entry.snapshot?.renderedPathAndSearch;
  if (!renderedPathAndSearch) return;

  const source = AppElementsWire.decodeCacheKey(primaryCacheKey);
  const aliasCacheKey = AppElementsWire.encodeCacheKey(
    renderedPathAndSearch,
    source.interceptionContext,
  );
  if (aliasCacheKey === primaryCacheKey) return;

  const existing = cache.get(aliasCacheKey);
  if (existing && existing !== entry) {
    deletePrefetchCacheEntry(cache, prefetched, aliasCacheKey, existing, false);
  }

  entry.cacheKeys ??= new Set([primaryCacheKey]);
  entry.cacheKeys.add(aliasCacheKey);
  cache.set(aliasCacheKey, entry);
  prefetched.add(aliasCacheKey);
}

export function peekPrefetchResponseForNavigation(
  rscUrl: string,
  interceptionContext: string | null = null,
  mountedSlotsHeader: string | null = null,
  options?: { additionalRscUrls?: readonly string[] },
): CachedRscResponse | null {
  const match = findPrefetchCacheEntryForNavigation(
    rscUrl,
    interceptionContext,
    mountedSlotsHeader,
    options?.additionalRscUrls,
  );
  if (!match) return null;

  const { cacheKey, entry } = match;
  if (entry.pending || entry.outcome !== "cache-seeded") return null;
  if (entry.cacheForNavigation === false || !entry.snapshot) return null;
  if (resolvePrefetchCacheEntryExpiresAt(entry) <= Date.now()) {
    deletePrefetchCacheEntry(getPrefetchCache(), getPrefetchedUrls(), cacheKey, entry, true);
    return null;
  }
  if (entry.expiresAt !== undefined || entry.snapshot.expiresAt !== undefined) {
    return {
      ...entry.snapshot,
      expiresAt: resolvePrefetchCacheEntryExpiresAt(entry),
    };
  }
  return entry.snapshot;
}

/**
 * Consume a prefetched response for a given rscUrl.
 * Only returns settled (non-pending) snapshots synchronously.
 * Returns null if the entry is still in flight or doesn't exist.
 */
export function consumePrefetchResponse(
  rscUrl: string,
  interceptionContext: string | null = null,
  mountedSlotsHeader: string | null = null,
  options?: { additionalRscUrls?: readonly string[] },
): CachedRscResponse | null {
  const cache = getPrefetchCache();
  const exactCacheKey = AppElementsWire.encodeCacheKey(rscUrl, interceptionContext);
  const exactEntry = cache.get(exactCacheKey);
  if (
    exactEntry &&
    exactEntry.cacheForNavigation !== false &&
    !isPrefetchCacheEntryCompatibleWithMountedSlots(exactEntry, mountedSlotsHeader)
  ) {
    deletePrefetchCacheEntry(cache, getPrefetchedUrls(), exactCacheKey, exactEntry, false);
  }

  const match = findPrefetchCacheEntryForNavigation(
    rscUrl,
    interceptionContext,
    mountedSlotsHeader,
    options?.additionalRscUrls,
  );
  if (!match) return null;
  const { cacheKey, entry } = match;

  return consumeMatchedPrefetchResponse(cacheKey, entry, mountedSlotsHeader);
}

function consumeMatchedPrefetchResponse(
  cacheKey: string,
  entry: PrefetchCacheEntry,
  mountedSlotsHeader: string | null,
  allowExpiredInFlightHandoff: boolean = false,
): CachedRscResponse | null {
  const cache = getPrefetchCache();
  // Skip in-flight snapshots and error-path residue where pending cleared
  // without a successful transition to a cache-seeded entry.
  if (entry.pending || entry.outcome !== "cache-seeded") return null;
  if (entry.cacheForNavigation === false) return null;

  if (entry.snapshot) {
    if (!isPrefetchCacheEntryCompatibleWithMountedSlots(entry, mountedSlotsHeader)) {
      // Slot mismatch means the prefetch used stale slot context and cannot
      // be safely reused.
      return null;
    }
    if (!allowExpiredInFlightHandoff && resolvePrefetchCacheEntryExpiresAt(entry) <= Date.now()) {
      // The entry aged out before navigation reached it — that *is* the
      // invalidation `onInvalidate` subscribers are waiting for.
      deletePrefetchCacheEntry(cache, getPrefetchedUrls(), cacheKey, entry, true);
      return null;
    }
    // Navigation takes ownership of the payload; the entry is deleted, but the
    // invalidation subscription outlives it (see retainedPrefetchInvalidations).
    retainPrefetchInvalidationAfterConsume(entry);
    deletePrefetchCacheEntry(cache, getPrefetchedUrls(), cacheKey, entry, false);
    const snapshot = entry.snapshot;
    // Only synthesize `expiresAt` onto the returned snapshot when the entry (or
    // its snapshot) already carried one. Entries that never had an explicit
    // expiry must round-trip unchanged so callers/tests can assert the raw
    // snapshot — don't collapse this into an unconditional spread.
    if (entry.expiresAt !== undefined || entry.snapshot.expiresAt !== undefined) {
      return {
        ...snapshot,
        expiresAt: resolvePrefetchCacheEntryExpiresAt(entry),
        ...(entry.preparedElements ? { preparedElements: entry.preparedElements } : {}),
      };
    }
    return entry.preparedElements
      ? { ...snapshot, preparedElements: entry.preparedElements }
      : snapshot;
  }

  return null;
}

/**
 * Consume a prefetched response for navigation. Unlike the synchronous cache
 * read above, this waits for an already-started prefetch snapshot before
 * deciding whether to fetch again. That preserves the ownership invariant set
 * up by prefetchRscResponse(): a pending cache entry means this URL already has
 * one in-flight network request that navigation should share.
 */
type ConsumePrefetchResponseForNavigationOptions = {
  additionalRscUrls?: readonly string[];
  shouldConsume?: () => boolean;
};

export async function consumePrefetchResponseForNavigation(
  rscUrl: string,
  interceptionContext: string | null = null,
  mountedSlotsHeader: string | null = null,
  options?: ConsumePrefetchResponseForNavigationOptions,
): Promise<CachedRscResponse | null> {
  const cache = getPrefetchCache();
  const match = findPrefetchCacheEntryForNavigation(
    rscUrl,
    interceptionContext,
    mountedSlotsHeader,
    options?.additionalRscUrls,
  );
  if (!match) return null;
  const { cacheKey, entry } = match;

  // Checked before touching the request queue: a navigation superseded while
  // the caller prepared this lookup must not promote its destination past the
  // concurrency cap, where it would compete with the current navigation.
  if (options?.shouldConsume?.() === false) return null;

  // Claim only a request that was still in flight when this navigation began.
  // A zero dynamic stale time may expire the completed entry immediately, but
  // Next still lets the navigation already waiting on that request finish with
  // it. Settled zero-stale entries remain unavailable to later navigations.
  const allowExpiredInFlightHandoff = entry.pending !== undefined;
  if (entry.pending !== undefined) {
    // This navigation is about to wait on the prefetch's request. If that
    // request is still queued behind the low-priority concurrency cap, waiting
    // would block the navigation on unrelated prefetch response bodies, so
    // start it now instead. No-op once the request is already in flight.
    const releaseClaim = promoteAppPrefetchFetch(entry.fetchPromise, options?.shouldConsume);
    try {
      await entry.pending.catch(() => {});
    } finally {
      releaseClaim();
    }
    if (cache.get(cacheKey) !== entry) return null;
    // Re-checked for a navigation superseded while the request was in flight.
    if (options?.shouldConsume?.() === false) return null;
  }

  return consumeMatchedPrefetchResponse(
    cacheKey,
    entry,
    mountedSlotsHeader,
    allowExpiredInFlightHandoff,
  );
}

// ---------------------------------------------------------------------------
// Client navigation state — stored on a Symbol.for global to survive
// multiple Vite module instances loading this file through different IDs.
// ---------------------------------------------------------------------------

const _MOUNTED_SLOTS_HEADER_KEY = Symbol.for("vinext.mountedSlotsHeader");

type MountedSlotsHeaderGlobal = typeof globalThis & {
  [_MOUNTED_SLOTS_HEADER_KEY]?: string | null;
};

export function setMountedSlotsHeader(header: string | null): void {
  if (isServer) return;
  const globalState = window as MountedSlotsHeaderGlobal;
  globalState[_MOUNTED_SLOTS_HEADER_KEY] = header;
}

export function getMountedSlotsHeader(): string | null {
  if (isServer) return null;
  const globalState = window as MountedSlotsHeaderGlobal;
  return globalState[_MOUNTED_SLOTS_HEADER_KEY] ?? null;
}

// ---------------------------------------------------------------------------
// History method wrappers — suppress notifications for internal updates
// ---------------------------------------------------------------------------

function withSuppressedUrlNotifications<T>(fn: () => T): T {
  const state = getClientNavigationState();
  if (!state) {
    return fn();
  }

  state.suppressUrlNotifyCount += 1;
  try {
    return fn();
  } finally {
    state.suppressUrlNotifyCount -= 1;
  }
}

/** Whether a history entry's state is the data written to it, cloned by the browser. */
function isSameHistoryStateData(historyState: unknown, data: unknown): boolean {
  try {
    return JSON.stringify(historyState) === JSON.stringify(data);
  } catch {
    return false;
  }
}

/** Writes the in-progress router write if this call is it, consuming its marker. */
function forwardRouterHistoryWrite(
  state: ClientNavigationState,
  method: RouterHistoryWrite["method"],
  data: unknown,
  unused: string,
  url: string | URL | null | undefined,
): boolean {
  const write = state.routerHistoryWrite;
  if (write?.method !== method) return false;
  if (write.threw) {
    // A wrapper that retries a write that threw may retry with a copy of the
    // data or another form of the URL.
    if (url == null || new URL(url, window.location.href).href !== write.href) return false;
    if (
      write.data !== data &&
      !(
        isAppOwnedHistoryState(data) &&
        readHistoryStateTraversalIndex(data) === readHistoryStateTraversalIndex(write.data)
      )
    ) {
      return false;
    }
  } else if (write.data !== data || write.url !== url) {
    return false;
  }
  // One router write lands one entry, however many times wrappers retry it.
  if (write.landed) return true;
  state.routerHistoryWrite = null;
  const landing = write.land?.(data);
  const original = method === "pushState" ? state.originalPushState : state.originalReplaceState;
  const writtenData = landing ? landing.data : data;
  const historyStateBeforeWrite = window.history.state;
  try {
    original.call(window.history, writtenData, unused, url);
  } catch (error) {
    // A wrapper installed before boot may have written the entry, then thrown.
    const landed =
      window.history.state !== historyStateBeforeWrite &&
      window.location.href === write.href &&
      isSameHistoryStateData(window.history.state, writtenData);
    if (landed) landing?.commit();
    // Re-arm the marker until the router write unwinds, so a wrapper that
    // catches the error and retries lands the write if it has not landed.
    state.routerHistoryWrite = { ...write, threw: true, landed };
    throw error;
  }
  landing?.commit();
  // Wrappers that each retry a write that threw get the landed write once.
  if (write.threw) state.routerHistoryWrite = { ...write, landed: true };
  return true;
}

function writeRouterHistoryState(
  method: "pushState" | "replaceState",
  data: unknown,
  unused: string,
  url?: string | URL | null,
  land?: RouterHistoryWriteLanding,
): void {
  withSuppressedUrlNotifications(() => {
    const state = getClientNavigationState();
    if (!state) return;
    if (url == null) {
      // State-only writes (scroll position, tree snapshot, navigation metadata)
      // stay off wrappers installed after boot, which would otherwise count
      // them as extra history changes. Next.js passes the URL on every router
      // write, including same-URL replaces after refresh and back/forward,
      // which vinext keeps state-only, so wrappers see fewer of those.
      const original =
        method === "pushState" ? state.originalPushState : state.originalReplaceState;
      original.call(window.history, data, unused, url);
      return;
    }
    // Call the live method, as Next.js does, so a wrapper installed after boot
    // (GTM History Change, GA4 history page views) still sees router writes.
    // The patched method below recognises this exact write, consumes the
    // marker and forwards it, like Next.js' `data?.__NA` check. A wrapper's
    // own writes don't match, so they leave the marker in place. `land` runs
    // at that point, after any writes the wrapper made first.
    const previousWrite = state.routerHistoryWrite;
    state.routerHistoryWriteDepth += 1;
    state.routerHistoryWrite = {
      method,
      data,
      url,
      href: new URL(url, window.location.href).href,
      land,
      threw: false,
      landed: false,
    };
    try {
      window.history[method](data, unused, url);
    } finally {
      state.routerHistoryWriteDepth -= 1;
      state.routerHistoryWrite = previousWrite;
    }
  });
}

export function pushHistoryStateWithoutNotify(
  data: unknown,
  unused: string,
  url?: string | URL | null,
  land?: RouterHistoryWriteLanding,
): void {
  writeRouterHistoryState("pushState", data, unused, url, land);
}

export function replaceHistoryStateWithoutNotify(
  data: unknown,
  unused: string,
  url?: string | URL | null,
  land?: RouterHistoryWriteLanding,
): void {
  writeRouterHistoryState("replaceState", data, unused, url, land);
}

/**
 * Save the current scroll position into the current history state.
 * Called before every navigation to enable scroll restoration on back/forward.
 *
 * Uses replaceHistoryStateWithoutNotify to avoid triggering the patched
 * history.replaceState interception (which would cause spurious re-renders).
 */
export function saveScrollPosition(): void {
  const state = window.history.state ?? {};
  replaceHistoryStateWithoutNotify(
    { ...state, __vinext_scrollX: window.scrollX, __vinext_scrollY: window.scrollY },
    "",
  );
}

function commitHashOnlyHistoryState(href: string, mode: "push" | "replace", scroll: boolean): void {
  const commitAppRouterHashNavigation = getNavigationRuntime()?.functions.commitHashNavigation;
  if (commitAppRouterHashNavigation) {
    commitAppRouterHashNavigation(href, mode, scroll);
    return;
  }

  const historyState = createHashOnlyHistoryStatePreservingNavigationMetadata(window.history.state);
  if (mode === "replace") {
    replaceHistoryStateWithoutNotify(historyState, "", href);
  } else {
    pushHistoryStateWithoutNotify(historyState, "", href);
  }
}

// Exported for direct unit coverage of the document-top fallback decision; not
// part of the next/navigation public API. The fallback runs after a committed
// navigation declined to consume its scroll intent (see navigateClientSide).
export function applyAppRouterScrollFallback(intent: AppRouterScrollIntent): void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return;
  }

  if (intent.hash !== null) {
    // Browsers can apply their own scroll restoration after the navigation's
    // commit microtasks. Defer the fallback to the next frame so that native
    // work cannot immediately reset the requested fragment scroll.
    const hash = intent.hash;
    requestAnimationFrame(() => {
      if (!isLatestAppRouterScrollIntent(intent)) return;
      disableSmoothScrollDuringRouteTransition(() => {
        scrollToAppRouterHashTarget(hash);
      });
    });
    return;
  }

  disableSmoothScrollDuringRouteTransition(() => {
    document.documentElement.scrollTop = 0;
  });
}

function scheduleAppRouterScrollFallback(intent: AppRouterScrollIntent): void {
  queueMicrotask(() => {
    const pendingIntent = getPendingAppRouterScrollIntent();
    if (pendingIntent === null || pendingIntent.id !== intent.id) return;
    // The route was scrolled, or had nothing to scroll, while its page is still
    // suspended. The hash stays pending for the scroll target once the page
    // mounts.
    if (pendingIntent.routeScrolled || pendingIntent.heldForPage) return;
    const fallbackIntent = consumeAppRouterScrollIntent(intent);
    if (fallbackIntent) applyAppRouterScrollFallback(fallbackIntent);
  });
}

/**
 * Restore scroll position from a history state object (used on popstate).
 *
 * When an RSC navigation is in flight (back/forward triggers both this
 * handler and the browser entry's popstate handler which calls the registered
 * navigation runtime), we must wait for the new content to render
 * before scrolling. Otherwise the user sees old content flash at the
 * restored scroll position.
 *
 * This handler fires before the browser entry's popstate handler (because
 * navigation.ts is loaded before hydration completes), so we defer via a
 * microtask to give the browser entry handler a chance to set
 * __VINEXT_RSC_PENDING__. Promise.resolve() schedules a microtask
 * that runs after all synchronous event listeners have completed.
 */
function restoreScrollPosition(state: unknown): void {
  if (state && typeof state === "object" && "__vinext_scrollY" in state) {
    const { __vinext_scrollX: x, __vinext_scrollY: y } = state as {
      __vinext_scrollX: number;
      __vinext_scrollY: number;
    };

    // Defer to allow other popstate listeners (browser entry) to run first
    // and set __VINEXT_RSC_PENDING__. Promise.resolve() schedules a microtask
    // that runs after all synchronous event listeners have completed.
    void Promise.resolve().then(() => {
      const pending: Promise<void> | null = window.__VINEXT_RSC_PENDING__ ?? null;

      if (pending) {
        void pending.then(() => retryScrollTo(x, y));
      } else {
        retryScrollTo(x, y);
      }
    });
  }
}

/**
 * Hard-navigate to a URL via `window.location`, preserving push/replace
 * semantics. Used for URLs the App Router cannot serve (Pages-owned
 * targets in a hybrid build) and for catch-all RSC failures.
 */
function hardNavigateTo(fullHref: string, mode: "push" | "replace"): void {
  if (mode === "replace") {
    window.location.replace(fullHref);
  } else {
    window.location.assign(fullHref);
  }
}

/**
 * Reset any link still showing a `useLinkStatus()` pending state that did not
 * initiate the navigation now starting (e.g. a programmatic router.push, a form
 * submit, or a raw history update). A <Link> click registers itself first, so
 * the hook keeps that link pending.
 */
function resetStaleLinkStatus(): void {
  getNavigationRuntime()?.functions.notifyLinkNavigationStart?.();
}

/**
 * Signal that a navigation to `href` is starting, for the callers that will
 * fetch the destination. Separate from `resetStaleLinkStatus()` because a raw
 * `history.pushState` also supersedes a pending link but issues no request —
 * cancelling a prefetch there would drop it with nothing to take its place.
 */
function notifyAppNavigationStart(href: string): void {
  const destination = toAppPrefetchDestination(href);
  // A destination on another origin cannot duplicate a same-origin prefetch,
  // and a same-document hash change scrolls to its target without an RSC
  // fetch, so neither supersedes a pending prefetch. The hash is stripped from
  // the destination above precisely because it does not select a resource —
  // which makes checking for the same-document case here load-bearing.
  if (destination !== null && !isHashOnlyBrowserUrlChange(href, window.location.href, __basePath)) {
    cancelPendingPrefetchSetups(destination);
  }
  resetStaleLinkStatus();
}

/**
 * popstate variant. The browser has already applied the history entry by the
 * time this runs, so the pre-navigation URL that `isHashOnlyBrowserUrlChange`
 * needs is gone. Back/forward across a route boundary does drive an RSC fetch
 * (`app-browser-entry.ts`'s popstate handler), so cancelling by destination is
 * right; a hash-only entry over-cancels, which costs one re-prefetch and can
 * never cause a duplicate request.
 */
function notifyAppPopstateNavigationStart(): void {
  const destination = toAppPrefetchDestination(window.location.href);
  if (destination !== null) cancelPendingPrefetchSetups(destination);
  resetStaleLinkStatus();
}

/**
 * Navigate to a URL, handling external URLs, hash-only changes, and RSC navigation.
 */
export async function navigateClientSide(
  href: string,
  mode: "push" | "replace",
  scroll: boolean,
  programmaticTransition = false,
  visibleCommitMode: NavigationRuntimeVisibleCommitMode = "transition",
  callerTransitionTypes?: readonly string[],
): Promise<void> {
  // Like Next.js, read the caller's array once, at call time: the commit
  // transitions that re-tag this navigation run after the fetch.
  const transitionTypes = callerTransitionTypes ? [...callerTransitionTypes] : undefined;
  notifyAppNavigationStart(href);

  // Normalize same-origin absolute URLs to local paths for SPA navigation
  let normalizedHref = href;
  if (isExternalUrl(href)) {
    const localPath = toSameOriginAppPath(href, __basePath);
    if (localPath == null) {
      notifyAppRouterTransitionStart(href, mode);

      const externalNavigate = getNavigationRuntime()?.functions.navigateExternal;
      if (externalNavigate) {
        await externalNavigate(href, mode);
        return;
      }

      hardNavigateTo(href, mode);
      await new Promise<void>(() => {});
      return;
    }
    normalizedHref = localPath;
  }

  // Hybrid ownership: when both an App and a Pages route can match the
  // destination, defer to the shared `compareHybridRoutePatterns` decision
  // (the same logic the server uses for direct document loads). If Pages
  // owns the URL, hard-navigate so the Pages handler renders the page
  // instead of the App catch-all — soft-navigating through RSC would
  // either return null (because `renderPagesFallback` short-circuits RSC
  // requests) or render the App catch-all's path array. This is the
  // programmatic equivalent of the link click / prefetch check in
  // `link.tsx`.
  const hybridOwner = resolveHybridClientRouteOwner(normalizedHref);
  if (hybridOwner === "pages" || hybridOwner === "document") {
    const fullHref = toCanonicalBrowserNavigationHref(
      normalizedHref,
      window.location.href,
      __basePath,
      __trailingSlash,
    );
    notifyAppRouterTransitionStart(fullHref, mode);
    if (mode === "push") {
      saveScrollPosition();
    }
    // Suspend the tree like Next.js's MPA navigation, so a RedirectBoundary
    // that started this navigation can't reset and follow its redirect again.
    const mpaNavigate = getNavigationRuntime()?.functions.navigateExternal;
    if (mpaNavigate) {
      await mpaNavigate(fullHref, mode);
      return;
    }
    hardNavigateTo(fullHref, mode);
    await new Promise<void>(() => {});
    return;
  }

  const fullHref = toCanonicalBrowserNavigationHref(
    normalizedHref,
    window.location.href,
    __basePath,
    __trailingSlash,
  );
  stageAppNavigationFailureTarget(fullHref);
  // Match Next.js: App Router reports navigation start before dispatching,
  // including hash-only navigations that short-circuit after URL update.
  notifyAppRouterTransitionStart(fullHref, mode);

  // Save scroll position before navigating (for back/forward restoration)
  if (mode === "push") {
    saveScrollPosition();
  }

  // The planner classifies the early navigation intent from the URL delta. A
  // same-document scroll updates the URL and scrolls to the hash target without
  // an RSC fetch; everything else proceeds to the RSC navigation below.
  const earlyIntent = navigationPlanner.classifyEarlyNavigationIntent({
    basePath: __basePath,
    currentUrlSpace: "browser",
    currentHref: window.location.href,
    mode,
    scroll,
    targetHref: fullHref,
  });
  if (earlyIntent.kind === "sameDocumentScroll") {
    clearAppRouterScrollIntent();
    commitHashOnlyHistoryState(fullHref, earlyIntent.mode, earlyIntent.scroll);
    clearAppNavigationFailureTarget(fullHref);
    commitClientNavigationState();
    if (earlyIntent.scroll) {
      scrollToAppRouterHashTarget(earlyIntent.hash);
    }
    return;
  }

  // Next.js treats a streamed redirect meta tag as an MPA-navigation marker.
  // A soft RSC redirect would leave the source document alive long enough for
  // the delayed meta refresh to fire and render the target a second time.
  if (hasPendingAppRouterPageRedirect(typeof document === "undefined" ? undefined : document)) {
    const mpaNavigate = getNavigationRuntime()?.functions.navigateExternal;
    if (mpaNavigate) {
      await mpaNavigate(fullHref, mode);
      return;
    }

    hardNavigateTo(fullHref, mode);
    await new Promise<void>(() => {});
    return;
  }

  // Extract hash for post-navigation scrolling
  const hashIdx = fullHref.indexOf("#");
  const hash = hashIdx !== -1 ? fullHref.slice(hashIdx) : "";
  const scrollIntent = scroll ? beginAppRouterScrollIntent(hash || null) : null;
  if (!scroll) {
    clearAppRouterScrollIntent();
  }

  // Trigger RSC re-fetch if available, and wait for the new content to render
  // before scrolling. This prevents the old page from visibly jumping to the
  // top before the new content paints.
  //
  // History is NOT pushed here for RSC navigations — the commit effect inside
  // navigateRsc owns the push/replace exclusively. This avoids a fragile
  // double-push and ensures window.location still reflects the *current* URL
  // when navigateRsc publishes the committed URL.
  const appNavigate = getNavigationRuntime()?.functions.navigate;
  try {
    if (appNavigate) {
      await appNavigate(
        fullHref,
        0,
        "navigate",
        mode,
        undefined,
        programmaticTransition,
        undefined,
        scrollIntent,
        visibleCommitMode,
        earlyIntent.bypassNavigationCache,
        transitionTypes,
      );
    } else {
      if (mode === "replace") {
        replaceHistoryStateWithoutNotify(null, "", fullHref);
      } else {
        pushHistoryStateWithoutNotify(null, "", fullHref);
      }
      commitClientNavigationState();
    }
  } catch (error) {
    if (scrollIntent) {
      consumeAppRouterScrollIntent(scrollIntent);
    }
    throw error;
  }

  if (scrollIntent) {
    scheduleAppRouterScrollFallback(scrollIntent);
  }
}

// ---------------------------------------------------------------------------
// App Router router singleton
//
// All methods close over module-level state (navigateClientSide, withBasePath, etc.)
// and carry no per-render data, so the object can be created once and reused.
// Next.js returns the same router reference on every call to useRouter(), which
// matters for components that rely on referential equality (e.g. useMemo /
// useEffect dependency arrays, React.memo bailouts).
// ---------------------------------------------------------------------------

// `router.refresh()` can run in the same outer transition after push/replace
// while the nested navigation transition is still being scheduled.
let scheduledAppRouterNavigationCount = 0;

function trackScheduledAppRouterNavigation(): () => void {
  scheduledAppRouterNavigationCount += 1;
  let released = false;

  return () => {
    if (released) return;
    released = true;
    scheduledAppRouterNavigationCount = Math.max(0, scheduledAppRouterNavigationCount - 1);
  };
}

function hasScheduledAppRouterNavigation(): boolean {
  return scheduledAppRouterNavigationCount > 0;
}

function releaseScheduledAppRouterNavigationAfterCurrentTask(release: () => void): void {
  queueMicrotask(release);
}

// A refresh superseded by a later navigation settles while the winner is still
// in flight, so its visible-link ping waits until no navigation is running.
let inFlightAppRouterNavigationCount = 0;
let visibleLinkPingAwaitsNavigations = false;

/**
 * Called by the App Router browser entry for each RSC navigation it runs.
 * Returns a release callback for the navigation's settlement.
 */
export function trackAppRouterNavigationInFlight(): () => void {
  inFlightAppRouterNavigationCount += 1;
  let released = false;

  return () => {
    if (released) return;
    released = true;
    inFlightAppRouterNavigationCount = Math.max(0, inFlightAppRouterNavigationCount - 1);
    if (inFlightAppRouterNavigationCount === 0 && visibleLinkPingAwaitsNavigations) {
      visibleLinkPingAwaitsNavigations = false;
      getNavigationRuntime()?.functions.pingVisibleLinks?.();
    }
  };
}

function pingVisibleLinksOnceNavigationsSettle(): void {
  if (inFlightAppRouterNavigationCount > 0) {
    visibleLinkPingAwaitsNavigations = true;
    return;
  }
  getNavigationRuntime()?.functions.pingVisibleLinks?.();
}

/**
 * App Router public router instance. Mirrors Next.js's
 * `publicAppRouterInstance` from
 * `packages/next/src/client/components/app-router-instance.ts`.
 *
 * Exported so the App Router browser entry can install it on
 * `window.next.router` for Next.js parity (see `client/window-next.ts`).
 * Internal callers in this file continue to use `_appRouter` for brevity.
 */
const _appRouter: AppRouterInstance = {
  bfcacheId: INITIAL_BFCACHE_ID,
  push(href: string, options?: NavigateOptions): void {
    assertSafeNavigationUrl(href);
    if (isServer) return;
    // An imperative navigation supersedes any <Link>-owned pending state.
    // Clear it before entering the navigation transition so React does not
    // defer the idle update behind the suspended destination render.
    notifyAppNavigationStart(href);
    const releaseNavigation = trackScheduledAppRouterNavigation();
    try {
      React.startTransition(() => {
        // Next.js adds the types inside the navigation's transition.
        addNavigationTransitionTypes(options?.transitionTypes);
        void navigateClientSide(
          href,
          "push",
          options?.scroll !== false,
          true,
          undefined,
          options?.transitionTypes,
        );
      });
    } catch (error) {
      releaseNavigation();
      throw error;
    }
    releaseScheduledAppRouterNavigationAfterCurrentTask(releaseNavigation);
  },
  replace(href: string, options?: NavigateOptions): void {
    assertSafeNavigationUrl(href);
    if (isServer) return;
    notifyAppNavigationStart(href);
    const releaseNavigation = trackScheduledAppRouterNavigation();
    try {
      React.startTransition(() => {
        addNavigationTransitionTypes(options?.transitionTypes);
        void navigateClientSide(
          href,
          "replace",
          options?.scroll !== false,
          true,
          undefined,
          options?.transitionTypes,
        );
      });
    } catch (error) {
      releaseNavigation();
      throw error;
    }
    releaseScheduledAppRouterNavigationAfterCurrentTask(releaseNavigation);
  },
  back(): void {
    if (isServer) return;
    window.history.back();
  },
  forward(): void {
    if (isServer) return;
    window.history.forward();
  },
  refresh(): void {
    if (isServer) return;
    // Drop cached RSC payloads for every previously-visited / prefetched route
    // before re-fetching. Next.js's refresh-reducer invalidates the entire
    // segment cache (refresh-reducer.ts → invalidateSegmentCacheEntries), so
    // without this, a stale cached payload for a sibling route (e.g. a page
    // gated by a session that has since been cleared) would still satisfy a
    // subsequent client navigation and bypass the server's redirect logic.
    //
    // Next.js sends the refresh as one request before its prefetch scheduler
    // runs again. vinext's refresh can fan out to slot refreshes once its
    // response arrives, so the visible links prefetch again only after it,
    // or after the navigation that superseded it.
    getNavigationRuntime()?.functions.clearNavigationCaches?.({ pingVisibleLinks: false });
    const rscNavigate = getNavigationRuntime()?.functions.navigate;
    if (hasScheduledAppRouterNavigation() || !rscNavigate) {
      getNavigationRuntime()?.functions.pingVisibleLinks?.();
      return;
    }
    // Re-fetch the current page's RSC stream
    const navigate = () => {
      void rscNavigate(window.location.href, 0, "refresh", undefined, undefined, true).finally(
        pingVisibleLinksOnceNavigationsSettle,
      );
    };
    React.startTransition(navigate);
  },
  prefetch(href: string, prefetchOptions?: PrefetchOptions): void {
    // Next.js calls a prefetch task's onInvalidate once, whichever of the
    // entries it read is invalidated first. This prefetch has two: the
    // loading shell and, for a route without a loading boundary, its head.
    const callerOnInvalidate = prefetchOptions?.onInvalidate;
    let invalidated = false;
    const options: PrefetchOptions | undefined =
      callerOnInvalidate === undefined
        ? prefetchOptions
        : {
            ...prefetchOptions,
            onInvalidate: () => {
              if (invalidated) return;
              invalidated = true;
              callerOnInvalidate();
            },
          };
    assertSafeNavigationUrl(href);
    if (isServer) return;
    if (isBotUserAgent(window.navigator?.userAgent ?? "")) return;
    // Validate the URL is parseable. Mirrors Next.js's createPrefetchURL:
    // `packages/next/src/client/components/app-router-utils.ts` — when the URL
    // cannot be converted, Next.js throws so the call site (and its surrounding
    // error boundary, in the App Router) surfaces the failure. Without this
    // guard, vinext silently swallows unparseable hrefs and the test app's
    // error boundary never renders. basePath is applied before parsing to match
    // Next.js exactly: a non-empty basePath can make an otherwise broken-looking
    // href parseable (e.g. `new URL("/app///", origin)` succeeds while
    // `new URL("///", origin)` throws).
    try {
      new URL(withBasePath(href, __basePath), window.location.href);
    } catch {
      throw new Error(`Cannot prefetch '${href}' because it cannot be converted to a URL.`);
    }
    // Normalize same-origin absolute URLs to local paths; bail for external
    // origins so we don't pollute the prefetch cache with a same-path payload
    // on the current origin. Mirrors Link's prefetchUrl and navigateClientSide.
    const prefetchHref = isExternalUrl(href) ? toSameOriginAppPath(href, __basePath) : href;
    if (prefetchHref == null) return;
    // Resolved here rather than inside the closure so relative hrefs resolve
    // against the URL at call time, and so the destination is registered before
    // a navigation in this same task can start.
    const fullHref = toAppPrefetchDestination(prefetchHref);
    if (fullHref === null) return;
    // Next captures nextUrl and the router tree synchronously when
    // router.prefetch() is called. Capture the equivalent request context here,
    // before the policy/ownership imports yield: a same-task shallow URL update
    // must not make this prefetch look as though it originated from the target
    // route, and an intervening route change must not change its interception
    // or mounted-slot key.
    const interceptionSource = getPrefetchInterceptionSource();
    let interceptionContext = getPrefetchInterceptionContext(fullHref, interceptionSource);
    const mountedSlotsHeader = getMountedSlotsHeader();
    const headers = createAppPrefetchRequestHeaders({
      fetchPriority: "low",
      interceptionContext,
      mountedSlotsHeader: mountedSlotsHeader || null,
    });
    const setup = beginPrefetchSetup(fullHref);
    void (async () => {
      // The interception context comes from the RouteManifest, which loads
      // from its own chunk. A call before it arrives resolves the context from
      // the call-time pathname once it does.
      const routeManifestLoad = loadNavigationRuntimeRouteManifest();
      if (routeManifestLoad !== null) {
        // Without the manifest the prefetch would miss its interception context.
        if (!(await routeManifestLoad) || setup.cancelled) return;
        interceptionContext = getPrefetchInterceptionContext(fullHref, interceptionSource);
        if (interceptionContext !== null) {
          headers.set(VINEXT_INTERCEPTION_CONTEXT_HEADER, interceptionContext);
        } else {
          headers.delete(VINEXT_INTERCEPTION_CONTEXT_HEADER);
        }
      }
      // Hybrid ownership: when a Pages route owns the URL, the App Router
      // cannot serve it (Pages produces HTML documents / `_next/data` JSON,
      // not RSC streams). Prefetching an RSC URL would either 404 or warm
      // an unusable cache entry. The matching `push`/`replace` call will
      // hard-navigate via `window.location`, so a no-op here is correct —
      // the document prefetch the link shim emits on hover still runs.
      // Load the rewrite-aware module when client rewrites can affect the
      // destination policy. Without rewrites, the synchronous direct resolver
      // below already has enough manifest data to distinguish App and Pages
      // ownership, avoiding a feature-specific chunk on the prefetch path.
      if (HAS_CLIENT_REWRITES) {
        await preloadHybridClientRouteOwner();
      }
      const hybridOwner = resolveHybridClientRouteOwner(fullHref);
      if (hybridOwner === "pages" || hybridOwner === "document") {
        return;
      }

      // Prefetch the RSC payload for the target route and store in cache.
      // We must add to prefetchedUrls manually for deduplication.
      // prefetchRscResponse only manages the cache Map, not the URL set.
      //
      // Resolve the same prefetch policy as <Link> so the cached payload is
      // reusable by a later navigation (issue #2707). Next.js parity:
      // router.prefetch() defaults to PrefetchKind.AUTO and accepts
      // kind: "full"; anything else falls back to auto like Next's `default:`
      // branch (app-router-instance.ts). When the auto policy declines the
      // route (no manifest match, loading shell, search params), fall back to
      // the previous learning-only fetch: an explicit programmatic prefetch
      // must still fetch, and loading-shell routes keep feeding the
      // optimistic-route-template learner.
      //
      // A configured rewrite can map this href onto a different App route;
      // the policy must describe the destination the request will actually
      // resolve to, not the source pattern (mirrors Link's prefetchPolicyHref).
      const rewrittenPrefetchHref = HAS_CLIENT_REWRITES
        ? resolveLoadedHybridClientRewriteHref(fullHref, __basePath)
        : null;
      const kind = options?.kind === "full" ? "full" : "auto";
      // Dynamic import keeps the policy module and its route-trie
      // dependencies off the startup path of every next/navigation consumer.
      const [
        { resolveAutoAppRoutePrefetch, resolveFullAppRoutePrefetch },
        { resolveAppPrefetchRscRequest },
      ] = await Promise.all([
        import("./internal/app-route-prefetch-policy.js"),
        import("./internal/app-prefetch-rsc-request.js"),
      ]);
      if (setup.cancelled) return;
      const policy =
        kind === "full"
          ? resolveFullAppRoutePrefetch()
          : resolveAutoAppRoutePrefetch(rewrittenPrefetchHref ?? fullHref, interceptionContext);
      const reusable = policy.shouldPrefetch && policy.cacheForNavigation;
      const requiresRouteTreePrefetch = policy.requiresRouteTreePrefetch === true;
      // The head goes out after the loading shell, as Next.js sends its
      // `metadata-only` request once the route tree has arrived, and only while
      // the shell is wanted: a navigation that would reuse a visited response
      // has its head already.
      const prefetchHead = (shellRscUrl: string) => {
        if (kind !== "auto") return;
        if (policy.prefetchesHead !== true && policy.routeResolvedByServer !== true) return;
        void prefetchAppRouteHead({
          fetchHead: (headRscUrl, headHeaders) =>
            scheduleAppPrefetchFetch(
              (signal) =>
                fetch(headRscUrl, {
                  headers: headHeaders,
                  credentials: "include",
                  priority: "low" as RequestInit["priority"],
                  signal,
                }),
              "low",
            ),
          fullHref,
          interceptionContext,
          mountedSlotsHeader,
          onInvalidate: options?.onInvalidate,
          ...(policy.routeResolvedByServer === true
            ? {
                renderedRoute: {
                  prefetchesHead: (renderedPathAndSearch: string) =>
                    resolveAutoAppRoutePrefetch(renderedPathAndSearch, interceptionContext)
                      .prefetchesHead === true,
                  shellRscUrl,
                },
              }
            : {}),
          shellHeaders: headers,
        }).catch(() => {});
      };
      // The call-time header snapshot defaults to AUTO/learning semantics.
      // A full reusable prefetch is the one policy that suppresses this header.
      if (reusable && kind === "full") {
        headers.delete(NEXT_ROUTER_PREFETCH_HEADER);
      }
      if (reusable && kind === "auto") {
        headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
        headers.set(
          NEXT_ROUTER_SEGMENT_PREFETCH_HEADER,
          __prefetchInlining || requiresRouteTreePrefetch ? "/__PAGE__" : "1",
        );
      }
      const hasSearchParams = new URL(fullHref, window.location.href).search !== "";
      if (!reusable && kind === "auto") {
        headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
        headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "1");
        // Only the Cache Components dynamic shell renders the page, with empty
        // search params. Without them, Next.js's automatic prefetch never
        // renders a page that may read searchParams
        // (walkTreeWithFlightRouterState()), as for a route that renders
        // dynamically, so the href fetches the loading shell.
        headers.set(
          VINEXT_RSC_RENDER_MODE_HEADER,
          hasSearchParams &&
            String(process.env.__NEXT_CACHE_COMPONENTS) === "true" &&
            policy.rendersDynamically !== true
            ? APP_RSC_RENDER_MODE_PREFETCH_DYNAMIC_SHELL
            : APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
        );
      }
      const { additionalRscUrls, rscUrl } = await resolveAppPrefetchRscRequest({
        fullHref,
        headers,
        rewrittenPrefetchHref,
      });
      // A navigation to this same href can start in the same task as this call
      // and win the race above (hybrid-route module load, policy import, RSC
      // URL generation). Nothing was registered in the cache during that
      // window, so navigation already began its own request; starting a second
      // one here would break the one-request-per-route invariant. Mirrors
      // Link's equivalent guard.
      if (setup.cancelled) return;
      const cacheKey = AppElementsWire.encodeCacheKey(rscUrl, interceptionContext);
      const prefetched = getPrefetchedUrls();
      // The exact request is still fresh as a learning-only prefetch, including
      // a full prefetch kept that way because its page rendered dynamically. A
      // full prefetch replaces that one below.
      if (
        policy.dynamicStaleTime !== "full-prefetch" &&
        hasFreshLearningOnlyPrefetchCacheEntry(rscUrl, interceptionContext)
      ) {
        attachPrefetchInvalidationCallback(cacheKey, options?.onInvalidate);
        // A learning shell can outlive a visited response's arrival. A
        // navigation that would reuse that response has its head already, and
        // the prefetch ends when that reuse does.
        if (
          !hasNavigationFreshVisitedResponse(
            rscUrl,
            interceptionContext,
            mountedSlotsHeader,
            additionalRscUrls,
            options?.onInvalidate,
          )
        ) {
          prefetchHead(rscUrl);
        }
        return;
      }
      if (reusable) {
        // A previous learning-only prefetch for the same URL must not satisfy
        // the freshness gate below; only a navigation-reusable entry counts.
        // The gate attaches onInvalidate to whichever entry it matches — the
        // match may live under a normalized `_rsc` variant or rendered-path
        // alias, not this call's exact cache key.
        discardLearningOnlyPrefetchCacheEntry(rscUrl, interceptionContext, mountedSlotsHeader);
        if (
          hasPrefetchCacheEntryForNavigation(rscUrl, interceptionContext, mountedSlotsHeader, {
            additionalRscUrls,
            onInvalidate: options?.onInvalidate,
            // A full prefetch that joins a pending automatic one must not be
            // left with a learning-only result if that page renders dynamically.
            onReuse:
              policy.dynamicStaleTime === "full-prefetch"
                ? (entry, matchedCacheKey) =>
                    promotePrefetchCacheEntryForNavigation(matchedCacheKey, entry)
                : undefined,
          })
        ) {
          return;
        }
        if (
          policy.dynamicStaleTime === "full-prefetch" &&
          seedFullPrefetchFromVisitedResponse(
            rscUrl,
            interceptionContext,
            mountedSlotsHeader,
            additionalRscUrls,
            options?.onInvalidate,
          )
        ) {
          return;
        }
      }
      // A navigation to the URL would reuse its visited response. A full
      // prefetch reads it above instead.
      if (
        policy.dynamicStaleTime !== "full-prefetch" &&
        hasNavigationFreshVisitedResponse(
          rscUrl,
          interceptionContext,
          mountedSlotsHeader,
          additionalRscUrls,
          options?.onInvalidate,
        )
      ) {
        return;
      }
      prefetched.add(cacheKey);
      const fetchFullRscPayload = () =>
        scheduleAppPrefetchFetch(
          (signal) =>
            fetch(rscUrl, {
              headers,
              credentials: "include",
              priority: "low" as RequestInit["priority"],
              signal,
            }),
          "low",
        );
      const fetchPromise =
        reusable && kind === "auto" && requiresRouteTreePrefetch
          ? fetchRouteTreeGatedPrefetch({
              fetchFullRscPayload,
              fetchRouteTree: (routeTreeRscUrl, routeTreeHeaders) =>
                scheduleAppPrefetchFetch(
                  (signal) =>
                    fetch(routeTreeRscUrl, {
                      headers: routeTreeHeaders,
                      credentials: "include",
                      priority: "low" as RequestInit["priority"],
                      signal,
                    }),
                  "low",
                ),
              fullHref,
              headers,
              interceptionContext,
              mountedSlotsHeader,
            })
          : fetchFullRscPayload();
      const sharedBehavior = {
        fallbackTtlMs:
          policy.fallbackTtl === "dynamic" ? DYNAMIC_NAVIGATION_CACHE_TTL : PREFETCH_CACHE_TTL,
        dynamicStaleTime: policy.dynamicStaleTime,
        prefetchKind: "navigation" as const,
      };
      prefetchRscResponse(
        rscUrl,
        fetchPromise,
        interceptionContext,
        mountedSlotsHeader,
        options,
        reusable
          ? {
              ...sharedBehavior,
              cacheForNavigation: true,
              optimisticRouteShell: false,
              prepareSnapshot: prepareNavigationPrefetchSnapshot,
            }
          : { ...sharedBehavior, cacheForNavigation: false, optimisticRouteShell: true },
      );
      prefetchHead(rscUrl);
    })()
      .catch((error: unknown) => {
        console.error("[vinext] RSC prefetch setup error:", error);
      })
      .finally(() => {
        endPrefetchSetup(setup);
      });
  },
};

if (process.env.__NEXT_GESTURE_TRANSITION) {
  _appRouter.experimental_gesturePush = (href: string, options?: { scroll?: boolean }): void => {
    assertSafeNavigationUrl(href);
    if (isServer) return;

    // Next.js parity: upstream's gesturePush early-returns when
    // `getCurrentAppRouterState() === null` (a gesture dispatched before
    // hydration is a no-op). Our equivalent readiness signal is the runtime's
    // navigate function — the same check navigateClientSide uses before its
    // non-runtime fallback, which would otherwise perform a real history push
    // here instead of upstream's no-op.
    //
    // This guard and navigateClientSide's own `appNavigate` lookup read the
    // runtime separately, but there is no TOCTOU window between them: every
    // `await` ahead of that lookup sits in a branch that returns without
    // reaching it, so when the lookup runs it runs synchronously in this same
    // task — and runtime registration is monotonic (the browser entry installs
    // `navigate` once and never unregisters it), so a passed guard cannot go
    // stale. Revisit if registration ever becomes async or revocable.
    if (!getNavigationRuntime()?.functions.navigate) return;

    // navigateClientSide would normalize same-origin absolute URLs itself; this
    // inline check exists to *no-op* on external hrefs instead of falling
    // through to its hard window.location.assign.
    let appHref = href;
    if (isExternalUrl(href)) {
      const localPath = toSameOriginAppPath(href, __basePath);
      if (localPath === null) return;
      appHref = localPath;
    }

    // Track the scheduled navigation like push/replace so a `refresh()` issued
    // in the same task skips its redundant re-fetch (see
    // hasScheduledAppRouterNavigation() in refresh()). Unlike push/replace
    // there is no synchronous React.startTransition dispatch here that could
    // throw, so no try/catch unwind is needed. The un-awaited
    // `void navigateClientSide(...)` deliberately matches push/replace's
    // fire-and-forget shape (their try/catch only covers the synchronous
    // startTransition throw): an RSC fetch rejection mid-gesture surfaces the
    // same way it would for those siblings.
    const releaseNavigation = trackScheduledAppRouterNavigation();
    void navigateClientSide(appHref, "push", options?.scroll !== false, false, "synchronous");
    releaseScheduledAppRouterNavigationAfterCurrentTask(releaseNavigation);
  };
}

/**
 * Public App Router instance, exposed for the browser entry so it can wire
 * `window.next.router` to the same singleton returned from `useRouter()`.
 *
 * Mirrors `publicAppRouterInstance` from Next.js's
 * `packages/next/src/client/components/app-router-instance.ts` (line 392).
 */
export const appRouterInstance = _appRouter;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Listen for popstate on the client
if (!isServer) {
  const state = getClientNavigationState();
  if (state && !state.patchInstalled) {
    state.patchInstalled = true;
    // The hooks can create the shared state long before this module loads (a
    // Pages Router page that later renders next/form), so take the history
    // methods installed now: a wrapper added since then stays in the chain.
    state.originalPushState = window.history.pushState.bind(window.history);
    state.originalReplaceState = window.history.replaceState.bind(window.history);

    // Listen for popstate on the client.
    // Note: The second handler only acts on Pages Router pages (when the App
    // Router navigation runtime is not available), which load this module
    // through next/form. It restores scroll position with
    // microtask-based deferral. App Router scroll restoration is handled in
    // server/app-browser-entry.ts with RSC navigation coordination (waits for
    // pending navigation to settle).
    window.addEventListener("popstate", () => {
      // Browser back/forward starts a new navigation that the tracked link did
      // not initiate, so clear any sticky `useLinkStatus()` pending state. Runs
      // for both routers; the App Router's own popstate handler (in
      // app-browser-entry.ts) drives scroll restoration and RSC fetching.
      notifyAppPopstateNavigationStart();
    });

    window.addEventListener("popstate", (event) => {
      if (!hasAppNavigationRuntime()) {
        commitClientNavigationState();
        restoreScrollPosition(event.state);
      }
    });

    window.history.pushState = function patchedPushState(
      data: unknown,
      unused: string,
      url?: string | URL | null,
    ): void {
      if (forwardRouterHistoryWrite(state, "pushState", data, unused, url)) return;
      // Publish a committing navigation's URL first, so a write from a
      // destination layout effect is published on top of it, as in Next.js.
      // A wrapper's write made during a router write must not publish it
      // early: the router's own write is still in progress.
      if (state.routerHistoryWriteDepth === 0) {
        getNavigationRuntime()?.functions.flushCommittingNavigationUrl?.();
      }
      // Match Next.js' `data?.__NA` escape hatch. Reusing a captured internal
      // history entry must remain a real traversal target so back/forward can
      // fetch it (and follow redirects) instead of treating it as a copied
      // shallow tree.
      if (isAppOwnedHistoryState(data)) {
        const previousHistoryState = window.history.state;
        state.originalPushState.call(window.history, data, unused, url);
        getNavigationRuntime()?.functions.commitAppOwnedHistoryStateWrite?.(
          "push",
          previousHistoryState,
        );
        return;
      }
      const previousHistoryState = window.history.state;
      state.originalPushState.call(
        window.history,
        createExternalHistoryStatePreservingMetadata(data, window.history.state),
        unused,
        url,
      );
      getNavigationRuntime()?.functions.claimCurrentHistoryTreeSnapshot?.(
        "push",
        previousHistoryState,
      );
      if (state.suppressUrlNotifyCount === 0) {
        // A raw history.pushState (shallow routing) supersedes a pending link,
        // but changes browser state only — it issues no RSC request, so it must
        // not cancel prefetch setup for the URL it moves to.
        resetStaleLinkStatus();
        // Like Next.js' ACTION_RESTORE, the shallow URL keeps the visible tree,
        // so a navigation still rendering must not commit over it later. Next
        // only restores when a URL is given; a state-only write keeps it.
        if (url) getNavigationRuntime()?.functions.discardPendingNavigation?.();
        commitClientNavigationState();
      }
    };

    window.history.replaceState = function patchedReplaceState(
      data: unknown,
      unused: string,
      url?: string | URL | null,
    ): void {
      if (forwardRouterHistoryWrite(state, "replaceState", data, unused, url)) return;
      if (state.routerHistoryWriteDepth === 0) {
        getNavigationRuntime()?.functions.flushCommittingNavigationUrl?.();
      }
      if (isAppOwnedHistoryState(data)) {
        const previousHistoryState = window.history.state;
        state.originalReplaceState.call(window.history, data, unused, url);
        getNavigationRuntime()?.functions.commitAppOwnedHistoryStateWrite?.(
          "replace",
          previousHistoryState,
        );
        return;
      }
      const previousHistoryState = window.history.state;
      state.originalReplaceState.call(
        window.history,
        createExternalHistoryStatePreservingMetadata(data, window.history.state),
        unused,
        url,
      );
      getNavigationRuntime()?.functions.claimCurrentHistoryTreeSnapshot?.(
        "replace",
        previousHistoryState,
      );
      if (state.suppressUrlNotifyCount === 0) {
        resetStaleLinkStatus();
        if (url) getNavigationRuntime()?.functions.discardPendingNavigation?.();
        commitClientNavigationState();
      }
    };
  }
}
