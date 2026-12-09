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

import { addNavigationTransitionTypes } from "./internal/navigation-transition-types.js";
import * as React from "react";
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
import {
  notifyAppRouterTransitionStart,
  type RouterTransitionPrefetchIntent,
} from "../client/instrumentation-client-state.js";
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
  omitStaticShellRouterStateHeaders,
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
import {
  matchOptimisticRouteManifestRoute,
  predictSegmentCacheRouteEntry,
} from "../server/app-optimistic-routing.js";
import { stripBasePath } from "../utils/base-path.js";
import { isBotUserAgent } from "../utils/html-limited-bots.js";
import { isExternalUrl } from "../utils/external-url.js";
import { assertSafeNavigationUrl } from "./url-safety.js";
import {
  beginPrefetchSetup,
  cancelPendingPrefetchSetups,
  endPrefetchSetup,
  toAppPrefetchDestination,
} from "./internal/app-prefetch-setup.js";
import {
  APP_RSC_RENDER_MODE_PREFETCH_DYNAMIC_SHELL,
  APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
  getRuntimePrefetchHeaderValue,
  getStaticShellPrefetchRenderMode,
  isStaticShellPrefetchRenderMode,
  parseAppRscRenderMode,
  VINEXT_NEEDS_RUNTIME_REQUEST_HEADER,
  VINEXT_STATIC_SHELL_HEADER,
  VINEXT_VARY_PARAMS_HEADER,
  type AppRscRenderMode,
} from "../server/app-rsc-render-mode.js";
import type {
  AppRouterInstance,
  NavigateOptions,
  PreparedNavigation,
} from "./internal/app-router-context.js";
import {
  resolveDirectHybridClientRouteOwner,
  type HybridClientOwner,
} from "./internal/hybrid-client-route-owner-direct.js";
import { disableSmoothScrollDuringRouteTransition } from "./disable-smooth-scroll.js";
import { retryScrollTo, scrollToHashTarget } from "./hash-scroll.js";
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
  isAppPrefetchFetchHeldByRevalidationCooldown,
  isAppPrefetchFetchQueued,
  APP_PREFETCH_PHASE_ROUTE_TREE,
  APP_PREFETCH_PHASE_SHELL,
  type AppPrefetchPhase,
  markGatedAppPrefetchFetch,
  promoteAppPrefetchFetch,
  releaseAppPrefetchFetchSlot,
  scheduleAppPrefetchFetch,
  waitForAppPrefetchUnlessHeldByRevalidationCooldown,
} from "./internal/app-prefetch-fetch-queue.js";
import {
  clearSegmentCache,
  getSegmentCache,
  readRouteEntry,
  type RouteEntry,
  type RouteEntryKey,
} from "./internal/app-segment-cache.js";
import {
  SEGMENT_CACHE_ROUTE_TREE_READER,
  type SegmentCacheRouteTreeReaderScope,
} from "./internal/segment-cache-route-tree-reader.js";
import { enterNavigatorOperation } from "./internal/app-router-queue.js";
import {
  createSegmentRequestUrl,
  fetchRouteSegments,
  parseRouteTreeRow,
  resolveStaticExportRouteHref,
  writeRouteEntryFromTree,
} from "./internal/app-segment-fetch.js";
import {
  createNavigationStateTree,
  fillSkippedLayoutsFromSegmentCache,
} from "./internal/app-segment-held.js";
import {
  assembleSegmentCacheNavigation,
  createSegmentCacheSnapshotFields,
  prefetchRouteSegmentsAfterTree,
  SEGMENT_CACHE_SERVED_STATUS,
  writeCommittedPayloadIntoSegmentCache,
} from "./internal/app-segment-navigation.js";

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

function resolveHybridClientRouteOwner(href: string): HybridClientOwner | null {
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
  /**
   * The payload left out layouts its prefetch's static shell holds, so only
   * its prepared elements, filled in from that shell, are whole. Its buffer
   * never replays on its own.
   */
  layoutsFromShell?: true;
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
  /**
   * A static-shell prefetch's payload: `partial` when the page's dynamic holes
   * were left out, so its stream never ends, `complete` when it's the page,
   * `runtime` when it's the page rendered for the request.
   */
  staticShell?: "partial" | "complete" | "runtime";
  url: string;
  /**
   * The route params a static shell's render read, `?` for search params, so
   * another URL of the route with the same values for them can reuse it.
   */
  varyParams?: readonly string[];
};

export type PrefetchOptions = {
  kind?: unknown;
  onInvalidate?: () => void;
};

export type PrefetchCacheKind = "loading-shell" | "navigation" | "route-tree" | "static-shell";

export type PrefetchCacheEntry = {
  cacheForNavigation?: boolean;
  /**
   * Set while a full prefetch would be kept as learning-only if its page
   * renders dynamically. A hover upgrade turns it into a full prefetch.
   */
  dynamicStaleTime?: "learning-only" | "full-prefetch";
  /**
   * The response's dynamic stale time bounds the entry verbatim, as for an
   * automatic prefetch, rather than as a full or search-agnostic prefetch.
   * Cleared when a full prefetch joins the entry.
   */
  verbatimDynamicStaleTime?: boolean;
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
  /** A visited seed of a consumed prefetch Next.js keeps outside its BFCache. */
  heldOutsideBfcache?: boolean;
  size?: number;
  /**
   * For a static-shell prefetch, the stage it asked for: the App Shell, or a
   * partial prefetch to the prefetch or navigation stage. Unset for the
   * static shell of a route without Partial Prefetching.
   */
  stage?: StaticShellPrefetchStage;
  timestamp: number;
};

/** The stage a Cache Components shell prefetch reaches, as Next.js's `AppStage`. */
export type StaticShellPrefetchStage = "shell" | "prefetch" | "navigation";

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
  const headers = createRscRequestHeaders({
    ...options,
    nextUrl: getCurrentNextUrl(),
    includePrefetchHeader: options.prefetchKind !== "full",
    // The source fields only steer the interception context.
    prefetchRouterState: routerState && {
      pathAndSearch: routerState.pathAndSearch,
      routeId: routerState.routeId,
    },
  });
  if (isStaticShellPrefetchRenderMode(options.renderMode)) {
    omitStaticShellRouterStateHeaders(headers);
  }
  return headers;
}

/**
 * Mark a prefetch as the kind of request Next.js's client sends for its render
 * mode (see getRuntimePrefetchHeaderValue): an App Shell or a prefetch
 * rendered for the request isn't a per-segment static one. Call it before the
 * request URL's cache-busting hash, which covers these headers.
 * `prefetchesAtRuntime` is the prefetch policy's: only then is an App Shell
 * rendered for the request rather than served from the stored one.
 */
export function applyPrefetchRequestKindHeaders(
  headers: Headers,
  prefetchesAtRuntime = false,
): void {
  const mode = headers.get(VINEXT_RSC_RENDER_MODE_HEADER);
  if (mode === null || !headers.has(NEXT_ROUTER_PREFETCH_HEADER)) return;
  const value = getRuntimePrefetchHeaderValue(parseAppRscRenderMode(mode), prefetchesAtRuntime);
  if (value === null) return;
  headers.set(NEXT_ROUTER_PREFETCH_HEADER, value);
  headers.delete(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER);
}

/**
 * Like Next.js's static App Shell attempt (segment-cache/scheduler.ts,
 * `pingSegmentInCacheComponentsTree`): an App Shell prefetch of a route
 * without a runtime hint sends a static request first, and only when its
 * response reports a hole for request data (`needsRuntimeRequest`) does it
 * send the runtime shell request, serially, never raced. `fetchRuntime`
 * sends that request. A route whose tree has `ShouldAttemptStaticShell`
 * unset skips the static attempt (the prefetch policy reads the bit). The
 * Speculative phase's prefetch of a deeper stage does the same when the
 * tree's `ShouldAttemptStaticPrefetch` is set (scheduler.ts:2300-2334; see
 * attemptsStaticRequestFirst).
 *
 * A navigation can't promote the runtime request through this promise, so
 * it's marked gated (see markGatedAppPrefetchFetch).
 */
export function fetchAppShellWithRuntimeFallback(
  staticFetch: Promise<Response>,
  fetchRuntime: () => Promise<Response>,
): Promise<Response> {
  return markGatedAppPrefetchFetch(
    staticFetch.then((response) => {
      if (!response.ok || response.headers.get(VINEXT_NEEDS_RUNTIME_REQUEST_HEADER) !== "1") {
        return response;
      }
      // The static attempt is dropped: the runtime shell is a superset of it.
      releaseAppPrefetchFetchSlot(response);
      void response.body?.cancel().catch(() => {});
      return fetchRuntime();
    }),
  );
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

/**
 * When the entry stops being reusable: never, while a prepared navigation
 * holds it. Use resolvePrefetchCacheEntryDataExpiresAt for the lifetime of
 * the data itself.
 */
function resolvePrefetchCacheEntryExpiresAt(entry: PrefetchCacheEntry): number {
  if (isPinnedForPreparedNavigation(entry)) return Number.POSITIVE_INFINITY;
  return resolvePrefetchCacheEntryDataExpiresAt(entry);
}

function resolvePrefetchCacheEntryDataExpiresAt(entry: PrefetchCacheEntry): number {
  if (entry.expiresAt !== undefined) return entry.expiresAt;
  if (entry.snapshot) {
    return resolveCachedRscResponseExpiresAt(entry.timestamp, entry.snapshot, PREFETCH_CACHE_TTL);
  }
  return entry.timestamp + PREFETCH_CACHE_TTL;
}

/**
 * Prefetches that `router.experimental_prepare()` started, by their options.
 * Next.js keeps a prepared navigation's payload until it's committed
 * (vercel/next.js#101050), however long that takes, so its cache entry is
 * pinned: exempt from expiry and from byte-budget eviction until a navigation
 * consumes it or the cache is invalidated.
 */
const preparedNavigationPrefetchOptions = new WeakSet<PrefetchOptions>();
/**
 * The Shell phase of a `router.prefetch()` past the shell, by the options of
 * the automatic prefetch it sends: hears, once, the request that prefetch sent,
 * or null when it sent none, so the Speculative phase goes out after it
 * (Next.js's scheduler.ts:2672-2686).
 */
const shellPhasePrefetchListeners = new WeakMap<
  PrefetchOptions,
  (fetchPromise: Promise<unknown> | null) => void
>();
/** Pinned cache keys, normalized like a navigation's lookup. */
const preparedNavigationPins = new Set<string>();

function getPreparedNavigationPinKey(cacheKey: string): string {
  const { interceptionContext, rscUrl } = AppElementsWire.decodeCacheKey(cacheKey);
  return AppElementsWire.encodeCacheKey(
    normalizeRscCacheLookupUrl(rscUrl) ?? rscUrl,
    interceptionContext,
  );
}

function isPinnedForPreparedNavigation(entry: PrefetchCacheEntry): boolean {
  if (preparedNavigationPins.size === 0 || entry.cacheKeys === undefined) return false;
  for (const key of entry.cacheKeys) {
    if (preparedNavigationPins.has(getPreparedNavigationPinKey(key))) return true;
  }
  return false;
}

function unpinPreparedNavigation(cacheKeys: Iterable<string>): void {
  if (preparedNavigationPins.size === 0) return;
  for (const key of cacheKeys) preparedNavigationPins.delete(getPreparedNavigationPinKey(key));
}

export function resolvePrefetchCacheEntryMountedSlotsHeader(
  entry: PrefetchCacheEntry,
): string | null {
  if (entry.mountedSlotsHeader !== undefined) return entry.mountedSlotsHeader;
  return entry.snapshot?.mountedSlotsHeader ?? null;
}

/** The route params a response named (`X-Vinext-Params`), or null. */
function readSnapshotParams(snapshot: CachedRscResponse): Record<string, string | string[]> | null {
  if (!snapshot.paramsHeader) return null;
  try {
    const params: unknown = JSON.parse(decodeURIComponent(snapshot.paramsHeader));
    return typeof params === "object" && params !== null && !Array.isArray(params)
      ? (params as Record<string, string | string[]>)
      : null;
  } catch {
    return null;
  }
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

/**
 * The slot IDs of the route that the server rendered for an entry, after
 * rewrites. The server reads the mounted slots only for the slots of the route
 * it renders (`mountedSlotIds` in `app-page-route-wiring.tsx`). Null when the
 * entry or the route manifest does not name the route.
 */
function resolvePrefetchCacheEntryRouteSlotIds(entry: PrefetchCacheEntry): Set<string> | null {
  const renderedPathAndSearch = entry.snapshot?.renderedPathAndSearch;
  if (!renderedPathAndSearch) return null;
  const routeManifest = getNavigationRuntime()?.bootstrap.routeManifest ?? null;
  if (routeManifest === null) return null;
  const match = matchOptimisticRouteManifestRoute({
    basePath: __basePath,
    href: renderedPathAndSearch,
    routeManifest,
  });
  return match === null ? null : new Set(match.route.slotIds);
}

function filterMountedSlotsHeader(
  mountedSlotsHeader: string | null,
  slotIds: ReadonlySet<string>,
): string | null {
  if (mountedSlotsHeader === null) return null;
  const kept = mountedSlotsHeader.split(" ").filter((slotId) => slotIds.has(slotId));
  return kept.length > 0 ? kept.join(" ") : null;
}

function isPrefetchCacheEntryCompatibleWithMountedSlots(
  entry: PrefetchCacheEntry,
  mountedSlotsHeader: string | null,
  interceptionContext: string | null,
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
  if ((entry.snapshot?.mountedSlotsHeader ?? null) === mountedSlotsHeader) return true;
  // A prefetch made on a page with other mounted slots has the same payload
  // when the two sets agree on the slots of the route the server rendered, as
  // Next.js keys a prefetch by its URL (and Next-Url), not by the slots the
  // page has mounted. An intercepted payload renders the slots of another
  // route's layout, so it keeps the exact match.
  if (interceptionContext !== null || entry.mountedSlotsHeader === undefined) return false;
  const routeSlotIds = resolvePrefetchCacheEntryRouteSlotIds(entry);
  if (routeSlotIds === null) return false;
  return (
    filterMountedSlotsHeader(entry.mountedSlotsHeader, routeSlotIds) ===
    filterMountedSlotsHeader(mountedSlotsHeader, routeSlotIds)
  );
}

type PrefetchCacheEntryMatch = {
  cacheKey: string;
  entry: PrefetchCacheEntry;
  /**
   * Set when the entry is another URL's: the same pathname without a search
   * string, standing in for this RSC URL (see `findEmptySearchPrefetchFallback`).
   */
  searchFallbackRscUrl?: string;
};

type FindPrefetchCacheEntryOptions = {
  /**
   * Let a navigation with a search string reuse the settled entry of its
   * pathname without one, when it has no entry of its own or only one still in
   * flight.
   */
  allowEmptySearchFallback?: boolean;
};

function findPrefetchCacheEntryForNavigation(
  rscUrl: string,
  interceptionContext: string | null,
  mountedSlotsHeader: string | null,
  additionalRscUrls: readonly string[] = [],
  options: FindPrefetchCacheEntryOptions = {},
): PrefetchCacheEntryMatch | null {
  const match = findOwnPrefetchCacheEntryForNavigation(
    rscUrl,
    interceptionContext,
    mountedSlotsHeader,
    additionalRscUrls,
  );
  if (
    options.allowEmptySearchFallback !== true ||
    (match !== null && match.entry.pending === undefined)
  ) {
    return match;
  }
  // Like Next.js, a navigation whose own entry is missing or still in flight
  // doesn't block on a request when the pathname was already prefetched.
  return findEmptySearchPrefetchFallback(rscUrl, interceptionContext, mountedSlotsHeader) ?? match;
}

/**
 * Whether an entry's payload is the same for any search string of its URL: a
 * settled, navigation-reusable page payload that rendered statically. A page
 * reads search params on the server only through a dynamic render, which
 * carries a dynamic stale time, so a static payload has none in it; client
 * components read them from the URL. Shells, learning-only payloads, redirects
 * and renders whose cache lifetime was still pending are left out.
 */
function canServeAnotherSearch(entry: PrefetchCacheEntry): boolean {
  const snapshot = entry.snapshot;
  return (
    snapshot !== undefined &&
    entry.pending === undefined &&
    entry.outcome === "cache-seeded" &&
    entry.cacheForNavigation !== false &&
    (entry.prefetchKind === undefined || entry.prefetchKind === "navigation") &&
    entry.optimisticRouteShell !== true &&
    entry.searchAgnosticShell !== true &&
    entry.dynamicStaleTime !== "learning-only" &&
    snapshot.staticShell === undefined &&
    snapshot.redirectHeader === undefined &&
    snapshot.serverStaleTime?.kind !== "pending" &&
    !isStaleTimeSeconds(snapshot.dynamicStaleTimeSeconds) &&
    snapshot.completedDynamicStaleTimeSeconds === undefined
  );
}

/**
 * The settled entry of an RSC URL's pathname without a search string, which a
 * navigation to the URL can reuse in place of its own.
 *
 * Ported from Next.js: deprecated_requestOptimisticRouteCacheEntry in
 * packages/next/src/client/components/segment-cache/cache.ts, which bases a
 * navigation with no fulfilled route entry on the route of the same pathname
 * with an empty search string; with optimistic routing, the static segments it
 * reuses don't vary on search params either. Like Next.js, it assumes the
 * server doesn't redirect or rewrite the URL differently for its search string.
 */
function findEmptySearchPrefetchFallback(
  rscUrl: string,
  interceptionContext: string | null,
  mountedSlotsHeader: string | null,
): PrefetchCacheEntryMatch | null {
  let target: URL;
  try {
    target = parseRscRequestPath(rscUrl);
  } catch {
    return null;
  }
  stripRscCacheBustingSearchParam(target);
  if (target.search === "") return null;
  const now = Date.now();
  for (const [cacheKey, entry] of getPrefetchCache()) {
    if (!canServeAnotherSearch(entry)) continue;
    const source = AppElementsWire.decodeCacheKey(cacheKey);
    if (source.interceptionContext !== interceptionContext) continue;
    if (normalizeRscCacheLookupUrl(source.rscUrl) !== target.pathname) continue;
    if (
      !isPrefetchCacheEntryCompatibleWithMountedSlots(
        entry,
        mountedSlotsHeader,
        interceptionContext,
      )
    ) {
      continue;
    }
    if (resolvePrefetchCacheEntryExpiresAt(entry) <= now) continue;
    return { cacheKey, entry, searchFallbackRscUrl: rscUrl };
  }
  return null;
}

/**
 * The payload of an empty-search fallback, addressed to the URL it stands in
 * for. Like Next.js, the rendered search is the requested one unless the
 * pathname was rewritten to a search string of its own. The entry is left in
 * the cache for its own URL, and its prepared elements, built for that URL,
 * are not passed on.
 */
function readEmptySearchPrefetchFallback(match: PrefetchCacheEntryMatch): CachedRscResponse | null {
  const { entry, searchFallbackRscUrl } = match;
  const snapshot = entry.snapshot;
  if (searchFallbackRscUrl === undefined || snapshot === undefined) return null;
  const target = parseRscRequestPath(searchFallbackRscUrl);
  stripRscCacheBustingSearchParam(target);
  const rendered = snapshot.renderedPathAndSearch;
  const result: CachedRscResponse = {
    ...snapshot,
    renderedPathAndSearch:
      rendered === null || rendered.includes("?") ? rendered : `${rendered}${target.search}`,
    url: searchFallbackRscUrl,
    ...(entry.expiresAt !== undefined || snapshot.expiresAt !== undefined
      ? { expiresAt: resolvePrefetchCacheEntryDataExpiresAt(entry) }
      : {}),
  };
  delete result.preparedElements;
  if (!holdsBfcacheOnlyData(entry)) consumedPrefetchesHeldOutsideBfcache.add(result);
  return result;
}

function findOwnPrefetchCacheEntryForNavigation(
  rscUrl: string,
  interceptionContext: string | null,
  mountedSlotsHeader: string | null,
  additionalRscUrls: readonly string[],
): PrefetchCacheEntryMatch | null {
  const cache = getPrefetchCache();
  const rscUrls = [rscUrl, ...additionalRscUrls];

  for (const lookupRscUrl of rscUrls) {
    const exactCacheKey = AppElementsWire.encodeCacheKey(lookupRscUrl, interceptionContext);
    const exactEntry = cache.get(exactCacheKey);
    if (
      exactEntry &&
      exactEntry.cacheForNavigation !== false &&
      isPrefetchCacheEntryCompatibleWithMountedSlots(
        exactEntry,
        mountedSlotsHeader,
        interceptionContext,
      )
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
    if (entry.cacheForNavigation === false) continue;

    const source = AppElementsWire.decodeCacheKey(cacheKey);
    if (source.interceptionContext !== interceptionContext) continue;
    const normalizedSource = normalizeRscCacheLookupUrl(source.rscUrl);
    if (normalizedSource === null || !normalizedTargets.has(normalizedSource)) continue;
    if (
      !isPrefetchCacheEntryCompatibleWithMountedSlots(
        entry,
        mountedSlotsHeader,
        interceptionContext,
      )
    )
      continue;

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
  } & FindPrefetchCacheEntryOptions = {},
): boolean {
  const match = findPrefetchCacheEntryForNavigation(
    rscUrl,
    interceptionContext,
    mountedSlotsHeader,
    options.additionalRscUrls,
    options,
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
  // A static shell is never refetched while fresh, whether or not it turned
  // out to be the whole page.
  if (entry === undefined) return false;
  if (entry.cacheForNavigation !== false && entry.prefetchKind !== "static-shell") return false;

  if (entry.pending !== undefined || resolvePrefetchCacheEntryExpiresAt(entry) > Date.now()) {
    touchPrefetchCacheEntry(cache, cacheKey, entry);
    return true;
  }

  deletePrefetchCacheEntry(cache, getPrefetchedUrls(), cacheKey, entry, true);
  return false;
}

// Next.js's segment cache models a prefetched entry along two independent
// axes (vercel/next.js#99706): the stage its render reached (`AppStage`) and
// what's still missing at that stage (`Completeness`). Both are ordered.
// https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/segment-cache/types.ts
const STATIC_SHELL_STAGE_ORDER: Record<StaticShellPrefetchStage, number> = {
  shell: 0,
  prefetch: 1,
  navigation: 2,
};
const COMPLETENESS_NEEDS_RUNTIME = 0;
const COMPLETENESS_CACHE_COMPLETE = 1;
const COMPLETENESS_FULLY_COMPLETE = 2;

/**
 * A static-shell entry's stage and completeness. A shell with no holes is
 * fully complete and, like Next.js's `writeSegmentDataIntoCache`, recorded at
 * the navigation stage whatever it asked for. A partial one has everything
 * cacheable up to its stage. A static shell of a route without Partial
 * Prefetching is treated as needing runtime data, as Next.js's
 * `getStaticRequestCompleteness` does. Null while it's in flight.
 */
function getStaticShellEntryRank(
  entry: PrefetchCacheEntry,
): { completeness: number; stage: number } | null {
  const shell = entry.snapshot?.staticShell;
  if (entry.prefetchKind !== "static-shell" || entry.pending !== undefined) return null;
  if (shell === "complete" || shell === "runtime") {
    return {
      completeness: COMPLETENESS_FULLY_COMPLETE,
      stage: STATIC_SHELL_STAGE_ORDER.navigation,
    };
  }
  if (shell !== "partial") return null;
  return entry.stage === undefined
    ? { completeness: COMPLETENESS_NEEDS_RUNTIME, stage: STATIC_SHELL_STAGE_ORDER.shell }
    : { completeness: COMPLETENESS_CACHE_COMPLETE, stage: STATIC_SHELL_STAGE_ORDER[entry.stage] };
}

/**
 * Whether `existing` is strictly better than `candidate`, as Next.js's
 * `isExistingSegmentEntryPreferred`: the more complete entry wins whatever its
 * stage; equally complete, the deeper stage wins; tied, the newer one does.
 */
function isExistingStaticShellPreferred(
  existing: { completeness: number; stage: number },
  candidate: { completeness: number; stage: number },
): boolean {
  if (existing.completeness !== candidate.completeness) {
    return existing.completeness > candidate.completeness;
  }
  return existing.stage > candidate.stage;
}

/**
 * Whether `entry` has everything `other` has, as Next.js's
 * `doesEntryCoverEntry`: at least the same stage and completeness.
 */
function doesStaticShellRankCover(
  entry: { completeness: number; stage: number },
  other: { completeness: number; stage: number },
): boolean {
  return entry.stage >= other.stage && entry.completeness >= other.completeness;
}

/** What a prefetch to `stage` needs from an entry to be served by it. */
function getWantedStaticShellRank(stage: StaticShellPrefetchStage | undefined): {
  completeness: number;
  stage: number;
} {
  return {
    completeness: stage === undefined ? COMPLETENESS_NEEDS_RUNTIME : COMPLETENESS_CACHE_COMPLETE,
    stage: STATIC_SHELL_STAGE_ORDER[stage ?? "shell"],
  };
}

function forEachStaticShellEntryForUrl(
  rscUrls: readonly string[],
  interceptionContext: string | null,
  mountedSlotsHeader: string | null,
  visit: (cacheKey: string, entry: PrefetchCacheEntry) => void,
): void {
  const normalizedTargets = new Set(
    rscUrls
      .map((lookupRscUrl) => normalizeRscCacheLookupUrl(lookupRscUrl))
      .filter((lookupRscUrl): lookupRscUrl is string => lookupRscUrl !== null),
  );
  if (normalizedTargets.size === 0) return;
  for (const [cacheKey, entry] of getPrefetchCache()) {
    if (entry.prefetchKind !== "static-shell") continue;
    const source = AppElementsWire.decodeCacheKey(cacheKey);
    if (source.interceptionContext !== interceptionContext) continue;
    const normalizedSource = normalizeRscCacheLookupUrl(source.rscUrl);
    if (normalizedSource === null || !normalizedTargets.has(normalizedSource)) continue;
    if (
      !isPrefetchCacheEntryCompatibleWithMountedSlots(
        entry,
        mountedSlotsHeader,
        interceptionContext,
      )
    )
      continue;
    visit(cacheKey, entry);
  }
}

/**
 * Whether a fresh static-shell prefetch of the URL already has everything a
 * prefetch to `stage` would bring, so the prefetch needs no request. Like
 * Next.js's scheduler, an entry from a deeper stage, or one with no holes,
 * serves a shallower prefetch.
 */
export function hasCoveringStaticShellPrefetch(
  rscUrl: string,
  interceptionContext: string | null,
  mountedSlotsHeader: string | null,
  stage: StaticShellPrefetchStage | undefined,
  additionalRscUrls: readonly string[] = [],
): boolean {
  const wanted = getWantedStaticShellRank(stage);
  const now = Date.now();
  let covered = false;
  forEachStaticShellEntryForUrl(
    [rscUrl, ...additionalRscUrls],
    interceptionContext,
    mountedSlotsHeader,
    (_cacheKey, entry) => {
      if (covered || resolvePrefetchCacheEntryExpiresAt(entry) <= now) return;
      const rank = getStaticShellEntryRank(entry);
      if (rank !== null && doesStaticShellRankCover(rank, wanted)) covered = true;
    },
  );
  return covered;
}

/**
 * Drop the URL's other static-shell entries a newly settled one covers, as
 * Next.js's shadow eviction does: they'd never be preferred over it again.
 */
function evictStaticShellEntriesCoveredBy(
  cacheKey: string,
  entry: PrefetchCacheEntry,
  interceptionContext: string | null,
): void {
  const rank = getStaticShellEntryRank(entry);
  // A response can settle after the page's window is gone (an unloaded
  // document, a torn-down test environment): `isServer` was read when the
  // module loaded, so the cache lookup below would read a missing `window`.
  if (rank === null || typeof window === "undefined") return;
  const cache = getPrefetchCache();
  forEachStaticShellEntryForUrl(
    [AppElementsWire.decodeCacheKey(cacheKey).rscUrl],
    interceptionContext,
    resolvePrefetchCacheEntryMountedSlotsHeader(entry),
    (otherKey, other) => {
      if (otherKey === cacheKey || other === entry) return;
      const otherRank = getStaticShellEntryRank(other);
      if (otherRank === null || !doesStaticShellRankCover(rank, otherRank)) return;
      deletePrefetchCacheEntry(cache, getPrefetchedUrls(), otherKey, other, false);
    },
  );
}

/**
 * The `Next-Router-State-Tree` a dynamic-on-hover prefetch of `href` sends,
 * so its render leaves out the segments the segment cache holds fulfilled
 * (the viewport's static shell wrote them there), as Next.js's segment cache
 * asks a dynamic request only for what it misses
 * (test/e2e/app-dir/segment-cache/dynamic-on-hover). Nothing on screen
 * counts: a prefetch is consumed by a later navigation, from wherever it
 * starts. Null when the cache holds none above the page.
 */
export function readHeldSegmentsPrefetchStateTree(href: string): string | null {
  const stateTree = createNavigationStateTree({ current: null, href });
  return stateTree.holdsSegments ? stateTree.header : null;
}

/**
 * `prepareSnapshot` for a prefetch sent with `readHeldSegmentsPrefetchStateTree`:
 * its elements with the layouts it left out filled in from the segment
 * cache, so it commits whole like any prefetch. Throws when one can't be,
 * as when the cache evicted it meanwhile: the navigation then fetches.
 */
export async function prepareHeldSegmentsPrefetchSnapshot(
  href: string,
  snapshot: CachedRscResponse,
): Promise<AppElements> {
  const filled = fillSkippedLayoutsFromSegmentCache(
    await prepareNavigationPrefetchSnapshot(snapshot),
    href,
    null,
  );
  if (AppElementsWire.readMetadata(filled).skippedLayoutIds.length > 0) {
    throw new Error("The prefetch left out a layout the segment cache no longer holds");
  }
  return filled;
}

export function peekStaticShellPrefetchForNavigation(
  rscUrl: string,
  interceptionContext: string | null = null,
  mountedSlotsHeader: string | null = null,
  additionalRscUrls: readonly string[] = [],
): CachedRscResponse | null {
  const now = Date.now();
  // Each stage's shell is its own request. Like Next.js's segment cache, the
  // most complete one wins whatever stage it came from, then the deepest
  // (vercel/next.js#99706).
  let best: { rank: { completeness: number; stage: number }; snapshot: CachedRscResponse } | null =
    null;
  forEachStaticShellEntryForUrl(
    [rscUrl, ...additionalRscUrls],
    interceptionContext,
    mountedSlotsHeader,
    (_cacheKey, entry) => {
      if (entry.snapshot?.staticShell !== "partial") return;
      if (resolvePrefetchCacheEntryExpiresAt(entry) <= now) return;
      const rank = getStaticShellEntryRank(entry);
      if (rank === null) return;
      if (best === null || !isExistingStaticShellPreferred(best.rank, rank)) {
        best = { rank, snapshot: entry.snapshot };
      }
    },
  );
  return (best as { snapshot: CachedRscResponse } | null)?.snapshot ?? null;
}

/**
 * Seed a prefetch of `rscUrl` from the segment cache, when it holds every
 * segment of the URL's route (design §4.4): Next.js's segment cache serves a
 * URL from segments prefetched for other URLs that agree with it on the
 * params each read (`varyParams`), so neither the prefetch nor the navigation
 * needs a request. Only the whole page seeds: a partial assembly stays in the
 * segment cache, where a navigation reads it directly as the static shell it
 * shows while the page renders (`assembleSegmentCacheNavigation`), and a
 * prefetch fetches the segments it lacks. The prefetch buffer never holds a
 * second copy of a route served per segment.
 */
export function seedPrefetchFromSegmentCache(
  rscUrl: string,
  interceptionContext: string | null,
  mountedSlotsHeader: string | null,
  targetHref: string,
  onInvalidate?: () => void,
): boolean {
  const assembled = assembleSegmentCacheNavigation(targetHref, interceptionContext);
  if (assembled === null || !assembled.complete) return false;
  const cacheKey = AppElementsWire.encodeCacheKey(rscUrl, interceptionContext);
  const cache = getPrefetchCache();
  const existing = cache.get(cacheKey);
  // The URL's own pending prefetch it supersedes hands over its subscribers.
  const supersededCallbacks = existing?.onInvalidateCallbacks;
  if (existing) {
    deletePrefetchCacheEntry(cache, getPrefetchedUrls(), cacheKey, existing, false);
  }
  const snapshot: CachedRscResponse = createSegmentCacheSnapshotFields(assembled, rscUrl);
  const now = Date.now();
  const entry: PrefetchCacheEntry = {
    cacheForNavigation: true,
    cacheKeys: new Set([cacheKey]),
    // As fresh as the static window, and never past the first segment it was
    // assembled from going stale (a navigation's dynamic stale time can be
    // shorter); a later lookup seeds again from the segment cache.
    expiresAt: Math.min(
      assembled.staleAt,
      now + Math.max(PREFETCH_CACHE_TTL, MIN_PREFETCH_STALE_TIME_MS),
    ),
    mountedSlotsHeader,
    outcome: "cache-seeded",
    preparedElements: assembled.elements,
    prefetchKind: "navigation",
    size: 0,
    snapshot,
    timestamp: now,
  };
  for (const callback of supersededCallbacks ?? []) {
    addPrefetchInvalidationCallback(entry, callback);
  }
  addPrefetchInvalidationCallback(entry, onInvalidate);
  cache.set(cacheKey, entry);
  getPrefetchedUrls().add(cacheKey);
  schedulePrefetchInvalidation(cacheKey, entry);
  evictPrefetchCacheIfNeeded();
  return true;
}

/**
 * A pending static-shell prefetch of the URL with another query string, for a
 * static-shell prefetch to `stage`. Like Next.js's segment cache, which keys a
 * pending static prefetch without its search string
 * (`getSegmentVaryPathForRequest`), a static shell never varies on search
 * params, so once it settles it serves this URL too, and this prefetch needs
 * no request of its own. A partial prefetch renders for the request, its
 * search params included, so it never stands in for another query string.
 */
export function findPendingStaticShellPrefetchForSearch(
  rscUrl: string,
  interceptionContext: string | null,
  mountedSlotsHeader: string | null,
  stage?: StaticShellPrefetchStage,
): PrefetchCacheEntry | null {
  if (interceptionContext !== null || (stage !== undefined && stage !== "shell")) return null;
  const targetPathname = normalizeRscCacheLookupPathname(rscUrl);
  if (targetPathname === null) return null;
  const target = normalizeRscCacheLookupUrl(rscUrl);
  for (const [cacheKey, entry] of getPrefetchCache()) {
    if (
      entry.prefetchKind !== "static-shell" ||
      entry.pending === undefined ||
      entry.stage !== stage
    ) {
      continue;
    }
    const source = AppElementsWire.decodeCacheKey(cacheKey);
    if (source.interceptionContext !== null) continue;
    if (normalizeRscCacheLookupPathname(source.rscUrl) !== targetPathname) continue;
    if (normalizeRscCacheLookupUrl(source.rscUrl) === target) continue;
    if (!isPrefetchCacheEntryCompatibleWithMountedSlots(entry, mountedSlotsHeader, null)) continue;
    return entry;
  }
  return null;
}

/**
 * Wait for a pending shell from `findPendingStaticShellPrefetchForSearch`.
 * False when an invalidation dropped the shell meanwhile, which notifies
 * `onInvalidate` as it would the URL's own pending prefetch. The caller's
 * prefetch setup stays registered while it waits, so a navigation to its URL
 * or an invalidation cancels it too.
 */
export async function waitForPendingStaticShellPrefetch(
  source: PrefetchCacheEntry,
  onInvalidate?: () => void,
): Promise<boolean> {
  let isSourceInvalidated = false;
  const onSourceInvalidate = () => {
    isSourceInvalidated = true;
    onInvalidate?.();
  };
  addPrefetchInvalidationCallback(source, onSourceInvalidate);
  try {
    await source.pending?.catch(() => {});
    return !isSourceInvalidated;
  } finally {
    // The shell keeps only its own subscribers once this prefetch moves on.
    source.onInvalidateCallbacks?.delete(onSourceInvalidate);
  }
}

export function hasSearchAgnosticPrefetchShellForRoute(
  rscUrl: string,
  interceptionContext: string | null = null,
  mountedSlotsHeader: string | null = null,
): boolean {
  const normalizedTargetPathname = normalizeRscCacheLookupPathname(rscUrl);
  if (normalizedTargetPathname === null) return false;
  const normalizedTarget = normalizeRscCacheLookupUrl(rscUrl);

  const cache = getPrefetchCache();
  for (const [cacheKey, entry] of cache) {
    if (entry.searchAgnosticShell !== true) continue;

    const source = AppElementsWire.decodeCacheKey(cacheKey);
    if (source.interceptionContext !== interceptionContext) continue;
    if (normalizeRscCacheLookupPathname(source.rscUrl) !== normalizedTargetPathname) continue;
    // The URL's own prefetch: a repeat one (on hover, say) asks for it again,
    // so it dedupes against it rather than fetching a loading shell.
    if (normalizeRscCacheLookupUrl(source.rscUrl) === normalizedTarget) continue;
    if (
      !isPrefetchCacheEntryCompatibleWithMountedSlots(
        entry,
        mountedSlotsHeader,
        interceptionContext,
      )
    )
      continue;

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
        if (
          (entry.pending !== undefined && entrySize === 0) ||
          isPinnedForPreparedNavigation(entry)
        ) {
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
  retainPrefetchInvalidation(callbacks, resolvePrefetchCacheEntryDataExpiresAt(entry));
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
    // Invalidated: a prepared navigation now fetches when it commits. A
    // replacement (notify false) keeps the pin for the entry that follows.
    unpinPreparedNavigation(cacheKeys);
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
    if (
      !isPrefetchCacheEntryCompatibleWithMountedSlots(
        entry,
        mountedSlotsHeader,
        interceptionContext,
      )
    )
      continue;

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
  const wasVerbatim = entry.verbatimDynamicStaleTime === true;
  entry.verbatimDynamicStaleTime = false;
  if (entry.dynamicStaleTime !== "learning-only") {
    entry.cacheForNavigation = true;
    // Next.js keeps a full prefetch outside its BFCache, so a dynamic-only
    // revalidation keeps the entry too. A pending automatic prefetch that
    // would take its dynamic stale time verbatim stands in for the full
    // prefetch's own request, so it settles with the full-prefetch lifetime.
    // A settled one keeps its bound, as Next.js's full prefetch would fetch
    // the page again.
    if (!wasVerbatim || entry.pending === undefined) return;
    entry.dynamicStaleTime = "full-prefetch";
    // The response may have settled while its snapshot is still being prepared.
    if (entry.snapshot === undefined) return;
    entry.expiresAt = resolvePrefetchedRscResponseExpiresAt(
      entry.timestamp,
      entry.snapshot,
      entry.fallbackTtlMs ?? PREFETCH_CACHE_TTL,
      "full-prefetch",
    );
    schedulePrefetchInvalidation(cacheKey, entry);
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
  // A pinned entry is only invalidated when the cache is; its subscribers
  // hear about it then.
  if (isPinnedForPreparedNavigation(entry)) return;
  const delay = Math.max(0, resolvePrefetchCacheEntryDataExpiresAt(entry) - Date.now());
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
  preparedNavigationPins.clear();
  // The segment cache is the same data by segment: a refresh, revalidation
  // or server action drops it too, as Next.js's `revalidateEntireCache`.
  clearSegmentCache();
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
 * Whether an entry holds data Next.js keeps only in its BFCache: a navigation
 * response, or an automatic prefetch that rendered dynamically. Next.js's
 * automatic prefetch stops at the route tree, the nearest loading boundary or
 * the static shell, so it caches no dynamic page data. A navigation response
 * is dropped even for a static page, as nothing on it proves the page static,
 * unless it came from a prefetch Next.js would keep.
 */
function holdsBfcacheOnlyData(entry: PrefetchCacheEntry): boolean {
  if (entry.prefetchKind === undefined) return entry.heldOutsideBfcache !== true;
  if (entry.prefetchKind !== "navigation") return false;
  // A full prefetch is kept outside the BFCache; an automatic one kept only to
  // learn the route holds a dynamic render like any other.
  if (entry.verbatimDynamicStaleTime !== true && entry.dynamicStaleTime !== "learning-only") {
    return false;
  }
  // A request still queued is sent after the revalidation. One already in
  // flight may render dynamically from before it, so it is dropped even if it
  // turns out static; the Link prefetches it again on intent or viewport entry.
  // A gated prefetch has no queue entry of its own and is dropped the same way.
  if (entry.pending !== undefined) return !isAppPrefetchFetchQueued(entry.fetchPromise);
  return (
    isStaleTimeSeconds(entry.snapshot?.dynamicStaleTimeSeconds) ||
    entry.snapshot?.completedDynamicStaleTimeSeconds !== undefined
  );
}

/**
 * Drop the entries a dynamic-only revalidation (`refresh()` from `next/cache`
 * in a Server Action) invalidates. Next.js only evicts its BFCache for it and
 * keeps every prefetch, `prefetch={true}` payloads and static shells included,
 * without re-prefetching (server-action-reducer.ts calls invalidateBfCache()
 * for any revalidation and invalidateEntirePrefetchCache() only for
 * ActionDidRevalidateStaticAndDynamic). `committedHrefs` are the pages the
 * action rendered.
 */
export function invalidateDynamicPrefetchCache(committedHrefs: readonly string[] = []): void {
  const cache = getPrefetchCache();
  const prefetched = getPrefetchedUrls();
  // Next.js writes the action's own render to its BFCache, which a regular
  // navigation reads before any prefetch until staleTimes.dynamic elapses. With
  // a nonzero dynamic stale time, an entry for a page the action rendered would
  // show data from before it there, so it is dropped and refetched instead.
  const committedPages = new Set(
    DYNAMIC_NAVIGATION_CACHE_TTL > 0
      ? committedHrefs
          .map((href) => normalizeRscCacheLookupUrl(href))
          .filter((page): page is string => page !== null)
      : [],
  );
  // Collect before deleting: an entry can sit under several keys.
  const evicted = new Map<PrefetchCacheEntry, string>();
  for (const [cacheKey, entry] of cache) {
    if (evicted.has(entry)) continue;
    if (
      holdsBfcacheOnlyData(entry) ||
      (committedPages.size > 0 &&
        committedPages.has(
          normalizeRscCacheLookupUrl(AppElementsWire.decodeCacheKey(cacheKey).rscUrl) ?? "",
        ))
    ) {
      evicted.set(entry, cacheKey);
    }
  }
  for (const [entry, cacheKey] of evicted) {
    if (entry.pending !== undefined) cancelAppPrefetchFetch(entry.fetchPromise);
    // Next.js doesn't call onInvalidate for a BFCache eviction, so the
    // callbacks wait for the next cache invalidation or the entry's expiry.
    retainPrefetchInvalidationAfterConsume(entry);
    deletePrefetchCacheEntry(cache, prefetched, cacheKey, entry, false);
  }
  // Segments a navigation or a runtime prefetch rendered hold dynamic data;
  // static segments stay, as Next.js keeps its static prefetches.
  getSegmentCache().segments.deleteWhere(
    (segment) => segment.fetchStrategy === "navigation" || segment.fetchStrategy === "runtime",
  );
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
  // A visited response built from a full or static-shell prefetch holds data
  // Next keeps in the segment cache, outside the BFCache, so a dynamic-only
  // revalidation (refresh() in an action) must not evict it.
  heldOutsideBfcache: boolean = false,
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
    ...(heldOutsideBfcache ? { heldOutsideBfcache: true } : {}),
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
  const staticShell = response.headers.get(VINEXT_STATIC_SHELL_HEADER);
  const varyParams = parseVaryParamsHeader(response.headers.get(VINEXT_VARY_PARAMS_HEADER));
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
    ...(staticShell === "partial" || staticShell === "complete" || staticShell === "runtime"
      ? { staticShell }
      : {}),
    url: responseUrl ?? response.url,
    ...(varyParams === undefined ? {} : { varyParams }),
  };
}

function parseVaryParamsHeader(value: string | null): readonly string[] | undefined {
  if (value === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((name) => typeof name === "string")
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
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

  const buffer = copy ? cached.buffer.slice(0) : cached.buffer;
  // Like Next.js's `createUnclosingPrefetchStream`, a partial static shell's
  // stream stays open, so its holes suspend rather than fail as unfinished.
  const body =
    cached.staticShell === "partial"
      ? new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(buffer));
          },
        })
      : buffer;
  const response = new Response(body, {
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

type RouteTreeRequestOptions = {
  fetchRouteTree: (rscUrl: string, headers: Headers) => Promise<Response>;
  fullHref: string;
  headers: Headers;
  interceptionContext: string | null;
  mountedSlotsHeader: string | null;
};

/**
 * The route's `/_tree` response, requested once and shared through the
 * prefetch cache, settled. Null when an export's page can't be prefetched:
 * it first asks where the page lives (a proxy may redirect it) and whether it
 * answers at all.
 */
async function requestRouteTree(
  options: RouteTreeRequestOptions,
): Promise<{ routeHref: string; routeTreeEntry: PrefetchCacheEntry | undefined } | null> {
  const { fetchRouteTree, fullHref, headers, interceptionContext, mountedSlotsHeader } = options;
  const routeHref = await resolveStaticExportRouteHref(fullHref);
  if (routeHref === null) return null;
  const routeTreeHeaders = new Headers(headers);
  routeTreeHeaders.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
  routeTreeHeaders.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "/_tree");
  // An export requests the tree's static file, which a header can't select.
  const routeTreeRscUrl = await createSegmentRequestUrl(routeHref, routeTreeHeaders, "/_tree");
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
  return { routeHref, routeTreeEntry: getFreshPrefetchCacheEntry(routeTreeCacheKey) };
}

/**
 * The segment cache's route entry for `key`, or on a miss one predicted from
 * a known URL of the same route, as Next.js's `readRouteCacheEntry` falls back
 * to `matchKnownRoute` (optimistic-routes.ts:738, v16.4.6; on by default,
 * config-shared.ts:2411). That includes the same pathname with another query
 * string, so a prefetch of `?q=b` plans from `?q=a`'s tree and sends no
 * `/_tree` request of its own (test/e2e/app-dir/segment-cache/search-params,
 * "does not include search params in the cache key"). The prediction isn't
 * stored, as Next.js's synthetic entry lives only as long as the task that
 * read it. Never under an interception context, whose tree depends on the
 * page navigated from, nor in `output: "export"`, where the tree request
 * first asks the host where the page lives (`resolveStaticExportRouteHref`).
 * Nor with `experimental.optimisticRouting: false`, which Next.js checks
 * before `matchKnownRoute` (segment-cache/cache.ts:605): the miss stays a miss
 * and the URL's own tree is requested.
 */
function readOrPredictPrefetchRouteEntry(key: RouteEntryKey): RouteEntry | null {
  const cached = readRouteEntry(key);
  if (cached !== null || key.nextUrl !== null) return cached;
  if (String(process.env.__NEXT_OPTIMISTIC_ROUTING) === "false") return null;
  if (process.env.NODE_ENV === "production" && process.env.__NEXT_CONFIG_OUTPUT === "export") {
    return null;
  }
  const runtime = getNavigationRuntime();
  const routeManifest = runtime?.bootstrap.routeManifest ?? null;
  if (routeManifest === null) return null;
  return (
    predictSegmentCacheRouteEntry({
      basePath: __basePath,
      isRetired: runtime?.functions.isOptimisticRouteRetired,
      key,
      routeManifest,
    })?.entry ?? null
  );
}

// The prefetch policy plans a Partial Prefetching route's static attempts
// from its tree's hints, read through this slot. The segment cache publishes
// a reader of its own entries when it loads (app-segment-cache.ts), which
// this module imports, so this one replaces it once the App Router runtime
// is loaded: a predicted route's tree carries the same hints, as Next.js's
// scheduler reads them off matchKnownRoute's synthetic entry.
(globalThis as SegmentCacheRouteTreeReaderScope)[SEGMENT_CACHE_ROUTE_TREE_READER] = (key) =>
  readOrPredictPrefetchRouteEntry(key)?.tree ?? null;

/**
 * Make sure the segment cache holds the href's route entry before a Partial
 * Prefetching route's prefetch is planned, as Next.js's scheduler reads a
 * route's cache entry, fetching its tree on a miss, before it plans any
 * segment (fetchRouteOnCacheMiss, segment-cache/cache.ts:1887-1902): the
 * hints that say whether the App Shell and the prefetch stage are worth a
 * static attempt (`ShouldAttemptStaticShell`, `ShouldAttemptStaticPrefetch`)
 * live on the tree. Only the tree's first row is stored; the segments follow
 * the plan. A route entry predicted from a known one needs no request: its
 * tree is the known one's.
 */
export async function ensureRouteTreeForPrefetch(options: RouteTreeRequestOptions): Promise<void> {
  if (options.interceptionContext !== null) return;
  const url = new URL(options.fullHref, "http://n");
  const key = { nextUrl: null, pathname: url.pathname, search: url.search };
  if (readOrPredictPrefetchRouteEntry(key) !== null) return;
  const cache = getSegmentCache();
  const generation = cache.generation;
  const routeTree = await requestRouteTree(options);
  const snapshot = routeTree?.routeTreeEntry?.snapshot;
  if (!snapshot) return;
  const row = parseRouteTreeRow(new TextDecoder().decode(snapshot.buffer));
  if (row === null) return;
  writeRouteEntryFromTree(
    { ...row, skeleton: null },
    {
      cache,
      compatibilityId: snapshot.compatibilityIdHeader ?? null,
      couldBeIntercepted: false,
      fallbackTtlMs: PREFETCH_CACHE_TTL,
      generation,
      key,
    },
  );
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
  // What this prefetch brings belongs to the cache as it is now: a refresh
  // or an action clearing it meanwhile voids the writes.
  const segmentCacheGeneration = getSegmentCache().generation;
  // A route entry predicted from a known URL of the route needs no `/_tree`
  // request: its segments follow straight away, each only when the cache
  // misses it by the URL's own vary path, as Next.js's scheduler plans a
  // route from matchKnownRoute's synthetic entry (scheduler.ts pingRoute,
  // cache.ts readRouteCacheEntry). When one isn't served per segment, the
  // URL's own tree and whole-page prefetch below take over.
  if (interceptionContext === null) {
    const url = new URL(fullHref, "http://n");
    const key = { nextUrl: null, pathname: url.pathname, search: url.search };
    const decode = getNavigationRuntime()?.functions.decodeFlightResponse;
    const predicted = readRouteEntry(key) === null ? readOrPredictPrefetchRouteEntry(key) : null;
    if (
      predicted !== null &&
      decode !== undefined &&
      (await fetchRouteSegments({
        baseHeaders: headers,
        cache: getSegmentCache(),
        decode,
        fallbackTtlMs: PREFETCH_CACHE_TTL,
        generation: segmentCacheGeneration,
        href: fullHref,
        route: predicted,
        send: fetchRouteTree,
      }))
    ) {
      return new Response(null, { status: SEGMENT_CACHE_SERVED_STATUS });
    }
  }
  const routeTree = await requestRouteTree(options);
  if (routeTree === null) return new Response(null, { status: SEGMENT_CACHE_SERVED_STATUS });
  const { routeHref, routeTreeEntry } = routeTree;
  if (routeTreeEntry?.snapshot) {
    // The route entry keeps the tree, which a navigation to the href copies
    // into its history entry, as Next.js's router does from its route cache.
    // Like Next.js's segment cache, the route's segments follow its tree,
    // each only when no URL that agrees with this one on its params already
    // brought it. A response the per-segment cache didn't serve (a dynamic
    // page without Cache Components) leaves the whole-page prefetch below.
    const servedBySegments = await prefetchRouteSegmentsAfterTree({
      baseHeaders: headers,
      compatibilityId: routeTreeEntry.snapshot.compatibilityIdHeader ?? null,
      fallbackTtlMs: PREFETCH_CACHE_TTL,
      generation: segmentCacheGeneration,
      href: fullHref,
      interceptionContext,
      requestHref: routeHref,
      send: fetchRouteTree,
      treeBody: routeTreeEntry.snapshot.buffer,
      treeHeaders: restoreRscResponse(routeTreeEntry.snapshot).headers,
    });
    // Not Flight, so the buffer cache keeps no entry: a navigation assembles
    // the page from the segment cache (seedPrefetchFromSegmentCache).
    if (servedBySegments) return new Response(null, { status: SEGMENT_CACHE_SERVED_STATUS });
  }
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
    /**
     * The request left out layouts a static shell holds, so only its prepared
     * elements, filled in from that shell, can be committed. Its entry is
     * dropped when they can't be prepared. Read once the response settles, as
     * the request decides it.
     */
    layoutsFromShell?: () => boolean;
    searchAgnosticShell?: boolean;
    stage?: StaticShellPrefetchStage;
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
    ...(behavior.stage === undefined ? {} : { stage: behavior.stage }),
    timestamp: now,
  };
  if (
    behavior.searchAgnosticShell !== true &&
    (behavior.dynamicStaleTime ??
      (behavior.optimisticRouteShell === true ? "ignore" : "verbatim")) === "verbatim"
  ) {
    entry.verbatimDynamicStaleTime = true;
  }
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
        let settledDynamicStaleTime = behavior.dynamicStaleTime;
        if (entry.prefetchKind === "static-shell") {
          if (snapshot.staticShell === undefined) {
            // The server answered with the route's loading shell instead.
            entry.prefetchKind = "loading-shell";
          } else if (snapshot.staticShell === "complete") {
            // The shell is the whole page, so a navigation needs nothing else.
            entry.cacheForNavigation = true;
          } else if (snapshot.staticShell === "runtime") {
            // A runtime prefetch holds request data, so it's kept like a
            // navigation's own payload.
            entry.cacheForNavigation = true;
            settledDynamicStaleTime = "verbatim";
          }
        }
        const previousSize = getPrefetchCacheEntrySize(entry);
        // A response that may have left held layouts out says so from the
        // start: its buffer alone isn't the page while preparation runs.
        const layoutsFromShell = behavior.layoutsFromShell?.() === true;
        entry.snapshot = layoutsFromShell ? { ...snapshot, layoutsFromShell: true } : snapshot;
        entry.size = snapshot.buffer.byteLength;
        adjustPrefetchCacheByteSize(cache, entry.size - previousSize);
        const fallbackTtlMs = behavior.fallbackTtlMs ?? PREFETCH_CACHE_TTL;
        // A search-agnostic PPR shell contains no query-dependent dynamic
        // data and is never navigation-consumable. Keep it on the prefetch
        // freshness lattice so another search string can reuse the shell;
        // the later navigation response still honors dynamicStaleTime.
        const dynamicStaleTime =
          behavior.searchAgnosticShell === true
            ? "ignore"
            : (entry.dynamicStaleTime ??
              settledDynamicStaleTime ??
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
            // A full prefetch's payload is the page's dynamic data, so it
            // feeds the segment cache through the one writer (design §4.3),
            // for as long as the entry itself lives. One that left layouts
            // out holds cache-filled ones, which keep their own entries: a
            // render that skipped layouts is never cached, as Next.js caches
            // only a response rendered whole (fetch-server-response.ts:403-412).
            if (
              entry.dynamicStaleTime === "full-prefetch" &&
              entry.expiresAt !== undefined &&
              !layoutsFromShell
            ) {
              const pageUrl = normalizeRscCacheLookupUrl(rscUrl);
              const params = readSnapshotParams(snapshot);
              if (pageUrl !== null && params !== null) {
                writeCommittedPayloadIntoSegmentCache(
                  preparedElements,
                  pageUrl,
                  params,
                  entry.expiresAt - Date.now(),
                  interceptionContext,
                  "full",
                );
              }
            }
          } catch {
            // Preparation is an acceleration only. Keep the buffered response
            // so navigation can decode it through the normal path, unless it
            // left out layouts only preparation fills in.
            if (layoutsFromShell) {
              if (cache.get(cacheKey) === entry) {
                deletePrefetchCacheEntry(cache, prefetched, cacheKey, entry, false);
              }
              return;
            }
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
        evictStaticShellEntriesCoveredBy(cacheKey, entry, interceptionContext);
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
  options?: { additionalRscUrls?: readonly string[] } & FindPrefetchCacheEntryOptions,
): CachedRscResponse | null {
  const match = findPrefetchCacheEntryForNavigation(
    rscUrl,
    interceptionContext,
    mountedSlotsHeader,
    options?.additionalRscUrls,
    options,
  );
  if (!match) return null;
  if (match.searchFallbackRscUrl !== undefined) return readEmptySearchPrefetchFallback(match);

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
      expiresAt: resolvePrefetchCacheEntryDataExpiresAt(entry),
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
  options?: { additionalRscUrls?: readonly string[] } & FindPrefetchCacheEntryOptions,
): CachedRscResponse | null {
  const cache = getPrefetchCache();
  const exactCacheKey = AppElementsWire.encodeCacheKey(rscUrl, interceptionContext);
  const exactEntry = cache.get(exactCacheKey);
  if (
    exactEntry &&
    exactEntry.cacheForNavigation !== false &&
    !isPrefetchCacheEntryCompatibleWithMountedSlots(
      exactEntry,
      mountedSlotsHeader,
      interceptionContext,
    )
  ) {
    deletePrefetchCacheEntry(cache, getPrefetchedUrls(), exactCacheKey, exactEntry, false);
  }

  const match = findPrefetchCacheEntryForNavigation(
    rscUrl,
    interceptionContext,
    mountedSlotsHeader,
    options?.additionalRscUrls,
    options,
  );
  if (!match) return null;
  if (match.searchFallbackRscUrl !== undefined) return readEmptySearchPrefetchFallback(match);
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
    const { interceptionContext } = AppElementsWire.decodeCacheKey(cacheKey);
    if (
      !isPrefetchCacheEntryCompatibleWithMountedSlots(
        entry,
        mountedSlotsHeader,
        interceptionContext,
      )
    ) {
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
    const consumedCacheKeys = [...(entry.cacheKeys ?? [cacheKey])];
    deletePrefetchCacheEntry(cache, getPrefetchedUrls(), cacheKey, entry, false);
    // The prepared navigation committed with this payload.
    unpinPreparedNavigation(consumedCacheKeys);
    const snapshot = entry.snapshot;
    // Only synthesize `expiresAt` onto the returned snapshot when the entry (or
    // its snapshot) already carried one. Entries that never had an explicit
    // expiry must round-trip unchanged so callers/tests can assert the raw
    // snapshot — don't collapse this into an unconditional spread.
    const consumed =
      entry.expiresAt !== undefined || entry.snapshot.expiresAt !== undefined
        ? {
            ...snapshot,
            expiresAt: resolvePrefetchCacheEntryDataExpiresAt(entry),
            ...(entry.preparedElements ? { preparedElements: entry.preparedElements } : {}),
          }
        : entry.preparedElements
          ? { ...snapshot, preparedElements: entry.preparedElements }
          : snapshot;
    if (!holdsBfcacheOnlyData(entry)) consumedPrefetchesHeldOutsideBfcache.add(consumed);
    return consumed;
  }

  return null;
}

/**
 * Consumed prefetch payloads that Next.js would still hold in its segment
 * cache after the navigation, outside its BFCache: a full prefetch, a static
 * shell, or an automatic prefetch of a static page. Their visited seed keeps
 * that status (`heldOutsideBfcache`).
 */
const consumedPrefetchesHeldOutsideBfcache = new WeakSet<CachedRscResponse>();

export function isConsumedPrefetchHeldOutsideBfcache(snapshot: CachedRscResponse): boolean {
  return consumedPrefetchesHeldOutsideBfcache.has(snapshot);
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
} & FindPrefetchCacheEntryOptions;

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
    options,
  );
  if (!match) return null;
  const { cacheKey, entry } = match;

  // Checked before touching the request queue: a navigation superseded while
  // the caller prepared this lookup must not promote its destination past the
  // concurrency cap, where it would compete with the current navigation.
  if (options?.shouldConsume?.() === false) return null;
  if (match.searchFallbackRscUrl !== undefined) return readEmptySearchPrefetchFallback(match);

  // Claim only a request that was still in flight when this navigation began.
  // A zero dynamic stale time may expire the completed entry immediately, but
  // Next still lets the navigation already waiting on that request finish with
  // it. Settled zero-stale entries remain unavailable to later navigations.
  const allowExpiredInFlightHandoff = entry.pending !== undefined;
  if (entry.pending !== undefined) {
    // Next.js navigations never send or wait on a prefetch the revalidation
    // cooldown holds; they fetch their own response.
    if (isAppPrefetchFetchHeldByRevalidationCooldown(entry.fetchPromise)) return null;
    // This navigation is about to wait on the prefetch's request. If that
    // request is still queued behind the low-priority concurrency cap, waiting
    // would block the navigation on unrelated prefetch response bodies, so
    // start it now instead. No-op once the request is already in flight.
    const releaseClaim = promoteAppPrefetchFetch(entry.fetchPromise, options?.shouldConsume);
    let settled: boolean;
    try {
      settled = await waitForAppPrefetchUnlessHeldByRevalidationCooldown(
        entry.fetchPromise,
        entry.pending,
      );
    } finally {
      releaseClaim();
    }
    if (!settled) return null;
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
        scrollToHashTarget(hash);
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
  prefetchIntent: RouterTransitionPrefetchIntent | null = null,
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
      notifyAppRouterTransitionStart(href, mode, prefetchIntent);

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
    notifyAppRouterTransitionStart(fullHref, mode, prefetchIntent);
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
  notifyAppRouterTransitionStart(fullHref, mode, prefetchIntent);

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
      scrollToHashTarget(earlyIntent.hash);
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
    // The navigator's push() (Next.js client/components/navigator.ts).
    enterNavigatorOperation();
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
    enterNavigatorOperation();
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
    enterNavigatorOperation();
    const runtime = getNavigationRuntime()?.functions;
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
    const clearCaches = () => runtime?.clearNavigationCaches?.({ pingVisibleLinks: false });
    const rscNavigate = runtime?.navigate;
    if (!rscNavigate) {
      clearCaches();
      runtime?.pingVisibleLinks?.();
      return;
    }
    // Re-fetch the current page's RSC stream
    const refresh = () => {
      clearCaches();
      React.startTransition(() => {
        void rscNavigate(window.location.href, 0, "refresh", undefined, undefined, true).finally(
          pingVisibleLinksOnceNavigationsSettle,
        );
      });
    };
    // Like Next.js's action queue, a refresh does not discard the navigation
    // in flight, including a push() made earlier in this task. It waits for
    // that navigation, then refreshes (and invalidates the caches) on the page
    // the navigation landed on.
    if (runtime.queueRefresh?.(refresh)) return;
    // A push() in this task that started no RSC navigation (a hash change or
    // a document load) leaves nothing to wait for; refetching now would race it.
    if (hasScheduledAppRouterNavigation()) {
      clearCaches();
      runtime.pingVisibleLinks?.();
      return;
    }
    refresh();
  },
  prefetch(href: string, options?: PrefetchOptions): void {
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
    let dispatchedFetch: Promise<unknown> | null = null;
    void (async () => {
      // The interception context comes from the RouteManifest, which loads
      // from its own chunk. A call before it arrives resolves the context from
      // the call-time pathname once it does.
      const routeManifestLoad = loadNavigationRuntimeRouteManifest();
      // Load the policy modules, and the rewrite-aware ownership module when
      // client rewrites can affect the destination policy, alongside the
      // manifest rather than after it. Dynamic imports keep the policy module
      // and its route-trie dependencies off the startup path of every
      // next/navigation consumer. Without rewrites, the synchronous direct
      // resolver below already has enough manifest data to distinguish App and
      // Pages ownership, avoiding a feature-specific chunk on the prefetch path.
      const policyModulesLoad = Promise.all([
        import("./internal/app-route-prefetch-policy.js"),
        import("./internal/app-prefetch-rsc-request.js"),
      ]);
      const hybridOwnerLoad = HAS_CLIENT_REWRITES ? preloadHybridClientRouteOwner() : null;
      // An early return below leaves these unawaited.
      policyModulesLoad.catch(() => {});
      hybridOwnerLoad?.catch(() => {});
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
      if (hybridOwnerLoad !== null) {
        await hybridOwnerLoad;
        if (setup.cancelled) return;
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
      const [
        {
          attemptsStaticRequestFirst,
          hasAppRouteInstantConfig,
          isAppRoutePrefetchDisabled,
          readAppRoutePartialPrefetching,
          resolveAutoAppRoutePrefetch,
          resolveFullAppRoutePrefetch,
          resolvePartialAppRoutePrefetch,
        },
        { resolveAppPrefetchRscRequest },
      ] = await policyModulesLoad;
      if (setup.cancelled) return;
      // Like Next.js, a page that exports `prefetch = "force-disabled"` is
      // never prefetched, not even by an explicit call.
      if (isAppRoutePrefetchDisabled(rewrittenPrefetchHref ?? fullHref, interceptionContext)) {
        return;
      }
      // A Partial Prefetching route's prefetch is planned from its tree's
      // static-attempt hints, so the tree comes first, as Next.js's scheduler
      // reads the route's cache entry before any segment.
      if (
        interceptionContext === null &&
        process.env.NODE_ENV === "production" &&
        String(process.env.__NEXT_CACHE_COMPONENTS) === "true" &&
        readAppRoutePartialPrefetching(rewrittenPrefetchHref ?? fullHref) === true
      ) {
        await ensureRouteTreeForPrefetch({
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
              undefined,
              undefined,
              APP_PREFETCH_PHASE_ROUTE_TREE,
            ),
          fullHref,
          headers: new Headers(headers),
          interceptionContext,
          mountedSlotsHeader,
        });
        if (setup.cancelled) return;
      }
      // Like Next.js, a route with an `unstable_instant` config ignores a full
      // prefetch: it's prefetched as an automatic one.
      // "prefetch" is an alias for "full", and "navigation" (prefetch through
      // `navigation()` boundaries) is the same as "full" without Partial
      // Prefetching. "shell" is an alias for "auto".
      const requestsFull =
        options?.kind === "full" || options?.kind === "prefetch" || options?.kind === "navigation";
      // A route that opts into Partial Prefetching is never prefetched in
      // full: it's prefetched like the shell, up to the stage asked for.
      const partialPolicy = requestsFull
        ? resolvePartialAppRoutePrefetch(
            rewrittenPrefetchHref ?? fullHref,
            interceptionContext,
            options?.kind === "navigation" ? "navigation" : "prefetch",
          )
        : null;
      if (partialPolicy !== null) {
        // Like Next.js, the Shell phase's App Shell (the automatic prefetch of
        // the route) settles first, then the Speculative phase prefetches the
        // stage asked for (scheduler.ts:2672-2686).
        const shellOptions: PrefetchOptions = { kind: "auto" };
        // Waits for the shell's request to settle, failed or not. Resolving
        // with the request itself would adopt its rejection.
        await new Promise<void>((resolve) => {
          shellPhasePrefetchListeners.set(shellOptions, (shellFetch) => {
            resolve(
              shellFetch?.then(
                () => {},
                () => {},
              ),
            );
          });
          _appRouter.prefetch(href, shellOptions);
        });
        if (setup.cancelled) return;
      }
      const kind =
        partialPolicy === null &&
        requestsFull &&
        !hasAppRouteInstantConfig(rewrittenPrefetchHref ?? fullHref, interceptionContext)
          ? "full"
          : "auto";
      const policy =
        partialPolicy ??
        (kind === "full"
          ? resolveFullAppRoutePrefetch()
          : resolveAutoAppRoutePrefetch(rewrittenPrefetchHref ?? fullHref, interceptionContext));
      const reusable = policy.shouldPrefetch && policy.cacheForNavigation;
      const requiresRouteTreePrefetch = policy.requiresRouteTreePrefetch === true;
      // The call-time header snapshot defaults to AUTO/learning semantics.
      // A full reusable prefetch is the one policy that suppresses this header.
      if (reusable && kind === "full") {
        headers.delete(NEXT_ROUTER_PREFETCH_HEADER);
      }
      if (reusable && kind === "auto") {
        headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
        headers.set(
          NEXT_ROUTER_SEGMENT_PREFETCH_HEADER,
          // The page's whole stored payload, as Next.js asks for it.
          __prefetchInlining || requiresRouteTreePrefetch ? "/_full" : "1",
        );
      }
      const hasSearchParams = new URL(fullHref, window.location.href).search !== "";
      if (!reusable && kind === "auto") {
        headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
        headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, "1");
        if (policy.staticShell === true) omitStaticShellRouterStateHeaders(headers);
        // Only the Cache Components dynamic shell renders the page, with empty
        // search params. Without them, Next.js's automatic prefetch never
        // renders a page that may read searchParams
        // (walkTreeWithFlightRouterState()), as for a route that renders
        // dynamically, so the href fetches the loading shell.
        headers.set(
          VINEXT_RSC_RENDER_MODE_HEADER,
          policy.staticShell === true
            ? getStaticShellPrefetchRenderMode(policy.prefetchStage)
            : hasSearchParams &&
                String(process.env.__NEXT_CACHE_COMPONENTS) === "true" &&
                policy.rendersDynamically !== true
              ? APP_RSC_RENDER_MODE_PREFETCH_DYNAMIC_SHELL
              : APP_RSC_RENDER_MODE_PREFETCH_LOADING_SHELL,
        );
      }
      // A static attempt goes out as a static request; its runtime follow-up
      // gets the runtime kind (below).
      if (!attemptsStaticRequestFirst(policy)) {
        applyPrefetchRequestKindHeaders(headers, policy.prefetchesAtRuntime === true);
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
      if (options !== undefined && preparedNavigationPrefetchOptions.has(options)) {
        // Pinned before any branch below creates or reuses the entry.
        preparedNavigationPins.add(getPreparedNavigationPinKey(cacheKey));
      }
      const prefetched = getPrefetchedUrls();
      // The exact request is still fresh as a learning-only prefetch, including
      // a full prefetch kept that way because its page rendered dynamically. A
      // full prefetch replaces that one below.
      if (
        policy.dynamicStaleTime !== "full-prefetch" &&
        hasFreshLearningOnlyPrefetchCacheEntry(rscUrl, interceptionContext)
      ) {
        attachPrefetchInvalidationCallback(cacheKey, options?.onInvalidate);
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
      // A fresh shell of this URL from a stage at least as deep serves the
      // prefetch, as Next.js's segment cache serves a shallower one.
      if (
        !reusable &&
        policy.staticShell === true &&
        hasCoveringStaticShellPrefetch(
          rscUrl,
          interceptionContext,
          mountedSlotsHeader,
          policy.prefetchStage,
          additionalRscUrls,
        )
      ) {
        return;
      }
      // Another URL's shell serves this one when they agree on the params it
      // read. A client rewrite's target isn't the URL the shell keys on.
      const canReuseOtherShell =
        !reusable &&
        kind === "auto" &&
        policy.staticShell === true &&
        rewrittenPrefetchHref === null;
      const seedFromOtherShell = () =>
        seedPrefetchFromSegmentCache(
          rscUrl,
          interceptionContext,
          mountedSlotsHeader,
          fullHref,
          options?.onInvalidate,
        );
      if (canReuseOtherShell && seedFromOtherShell()) return;
      // Another query string's shell still in flight serves this URL once it
      // settles. A runtime prefetch renders the request's search params, so
      // it never waits on one.
      const pendingSearchShell =
        canReuseOtherShell && policy.prefetchesAtRuntime !== true
          ? findPendingStaticShellPrefetchForSearch(
              rscUrl,
              interceptionContext,
              mountedSlotsHeader,
              policy.prefetchStage,
            )
          : null;
      if (pendingSearchShell !== null) {
        const isShellKept = await waitForPendingStaticShellPrefetch(
          pendingSearchShell,
          options?.onInvalidate,
        );
        if (!isShellKept || setup.cancelled || seedFromOtherShell()) return;
        // Another prefetch of the URL started while this one waited.
        if (getPrefetchCache().has(cacheKey)) {
          attachPrefetchInvalidationCallback(cacheKey, options?.onInvalidate);
          return;
        }
      }
      prefetched.add(cacheKey);
      const fetchFullRscPayload = (phase?: AppPrefetchPhase) =>
        scheduleAppPrefetchFetch(
          (signal) =>
            fetch(rscUrl, {
              headers,
              credentials: "include",
              priority: "low" as RequestInit["priority"],
              signal,
            }),
          "low",
          undefined,
          undefined,
          phase,
        );
      const fetchPromise =
        reusable && kind === "auto" && requiresRouteTreePrefetch
          ? markGatedAppPrefetchFetch(
              fetchRouteTreeGatedPrefetch({
                fetchFullRscPayload: () => fetchFullRscPayload(),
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
                    undefined,
                    undefined,
                    APP_PREFETCH_PHASE_ROUTE_TREE,
                  ),
                fullHref,
                headers,
                interceptionContext,
                mountedSlotsHeader,
              }),
            )
          : attemptsStaticRequestFirst(policy)
            ? fetchAppShellWithRuntimeFallback(
                fetchFullRscPayload(APP_PREFETCH_PHASE_SHELL),
                async () => {
                  const runtimeHeaders = new Headers(headers);
                  applyPrefetchRequestKindHeaders(runtimeHeaders, true);
                  const runtimeRequest = await resolveAppPrefetchRscRequest({
                    fullHref,
                    headers: runtimeHeaders,
                    rewrittenPrefetchHref,
                  });
                  return scheduleAppPrefetchFetch(
                    (signal) =>
                      fetch(runtimeRequest.rscUrl, {
                        headers: runtimeHeaders,
                        credentials: "include",
                        priority: "low" as RequestInit["priority"],
                        signal,
                      }),
                    "low",
                  );
                },
              )
            : policy.staticShell === true &&
                policy.prefetchStage === undefined &&
                policy.prefetchesAtRuntime !== true
              ? // A static shell is the route's segments: its tree, then each
                // segment the cache misses, with the whole shell only when the
                // server can't serve them one by one. A runtime prefetch is a
                // render for the request.
                markGatedAppPrefetchFetch(
                  fetchRouteTreeGatedPrefetch({
                    fetchFullRscPayload: () => fetchFullRscPayload(),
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
                        undefined,
                        undefined,
                        APP_PREFETCH_PHASE_ROUTE_TREE,
                      ),
                    fullHref,
                    headers,
                    interceptionContext,
                    mountedSlotsHeader,
                  }),
                )
              : fetchFullRscPayload();
      dispatchedFetch = fetchPromise;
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
          : {
              ...sharedBehavior,
              cacheForNavigation: false,
              optimisticRouteShell: true,
              prefetchKind: policy.staticShell === true ? "static-shell" : "navigation",
              prepareSnapshot:
                policy.staticShell === true ? prepareNavigationPrefetchSnapshot : undefined,
              ...(policy.prefetchStage === undefined ? {} : { stage: policy.prefetchStage }),
            },
      );
    })()
      .catch((error: unknown) => {
        console.error("[vinext] RSC prefetch setup error:", error);
      })
      .finally(() => {
        endPrefetchSetup(setup);
        if (options !== undefined) shellPhasePrefetchListeners.get(options)?.(dispatchedFetch);
      });
  },
};

if (process.env.__NEXT_PREPARE_NAVIGATION) {
  /**
   * `router.experimental_prepare(href)` (vercel/next.js#101050): send the
   * navigation's full dynamic request now, without touching the URL, history
   * or rendered tree, and commit it later with `push`/`replace`, as on
   * pointerdown then click. The URL is resolved now, so a relative href
   * commits against the page it was prepared from. The commit is a regular
   * navigation that reuses the prepared payload, still in flight or not;
   * a refresh or Server Action clears it with the rest of the navigation
   * cache, as Next.js invalidates its bfcache.
   *
   * Like Next.js, the prepared payload is kept until it's committed, however
   * long that takes (see preparedNavigationPins).
   */
  _appRouter.experimental_prepare = (href: string): PreparedNavigation => {
    assertSafeNavigationUrl(href);
    const preparedHref = isServer ? href : new URL(href, window.location.href).href;
    if (!isServer) {
      const prefetchOptions: PrefetchOptions = { kind: "full" };
      preparedNavigationPrefetchOptions.add(prefetchOptions);
      _appRouter.prefetch(preparedHref, prefetchOptions);
    }
    let didCommit = false;
    const commit = (kind: "push" | "replace", options?: NavigateOptions): void => {
      if (didCommit) {
        if (process.env.NODE_ENV !== "production") {
          console.error(
            `The prepared navigation to "${href}" was already committed. Calling ` +
              "`push` or `replace` again has no effect. To navigate again, call " +
              "`router.experimental_prepare()` again, or use `router.push()`.",
          );
        }
        return;
      }
      didCommit = true;
      _appRouter[kind](preparedHref, options);
    };
    return {
      push: (options) => commit("push", options),
      replace: (options) => commit("replace", options),
    };
  };
}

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
/**
 * Publishes the URL a raw history write set. Like Next.js's ACTION_RESTORE,
 * the App Router root renders a written URL as a transition (#3678), so a
 * component suspending on the new query keeps the current UI. A state-only
 * write, or one before the App Router root mounts (or in the Pages Router),
 * syncs the hooks at once.
 */
function commitShallowHistoryWrite(url: string | URL | null | undefined): void {
  if (url && getNavigationRuntime()?.functions.commitShallowUrlUpdate?.()) return;
  commitClientNavigationState();
}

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
        commitShallowHistoryWrite(url);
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
        commitShallowHistoryWrite(url);
      }
    };
  }
}
