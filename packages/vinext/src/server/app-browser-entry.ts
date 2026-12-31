/// <reference types="vite/client" />

import {
  createElement,
  Fragment,
  startTransition,
  use,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  createFromFetch,
  createFromReadableStream,
  setServerCallback,
} from "@vitejs/plugin-rsc/browser";
import { flushSync } from "react-dom";
import { createRoot, hydrateRoot } from "react-dom/client";
import "../client/instrumentation-client.js";
import { AppRouterAnnouncer } from "../client/app-router-announcer.js";
import { notifyAppRouterTransitionStart } from "../client/instrumentation-client-state.js";
import {
  __basePath,
  activateNavigationSnapshot,
  commitClientNavigationState,
  createClientNavigationRenderSnapshot,
  getClientNavigationRenderContext,
  getBfcacheIdMapContext,
  getNavigationContext,
  decodeRedirectError,
  isRedirectError,
  replaceClientParamsWithoutNotify,
  setClientParams,
  setPendingPathname,
  setNavigationContext,
  useRouter,
  type ClientNavigationRenderSnapshot,
} from "vinext/shims/navigation";
import {
  appRouterInstance,
  consumePrefetchResponse,
  consumePrefetchResponseForNavigation,
  createCachedRscResponseSnapshot,
  deletePrefetchResponseSnapshot,
  disableNavigationResponsePrefetchCacheReuse,
  DYNAMIC_NAVIGATION_CACHE_TTL,
  PREFETCH_CACHE_TTL,
  findPrefetchedHead,
  waitForPrefetchedHead,
  getMountedSlotsHeader,
  getPrefetchCache,
  hasPrefetchCacheEntryForNavigation,
  invalidateDynamicPrefetchCache,
  invalidateVisitedResponsePrefetches,
  invalidatePrefetchCache,
  parseRenderedPathAndSearchHeader,
  preloadHybridClientRouteOwner,
  seedPrefetchResponseSnapshot,
  pushHistoryStateWithoutNotify,
  replaceHistoryStateWithoutNotify,
  resolveLoadedHybridClientRewriteHref,
  resolvePrefetchCacheEntryMountedSlotsHeader,
  restoreRscResponse,
  saveScrollPosition,
  setMountedSlotsHeader,
  trackAppRouterNavigationInFlight,
  type CachedRscResponse,
  type InvalidatePrefetchCacheOptions,
  type PrefetchCacheEntry,
} from "vinext/shims/app-router-navigation";
import {
  createNavigationRuntimeRouteManifestLoader,
  getNavigationRuntime,
  loadNavigationRuntimeRouteManifest,
  registerNavigationRuntimeBootstrap,
  registerNavigationRuntimeFunctions,
  type NavigationRuntimeNavigate,
  type NavigationRuntimeVisibleCommitMode,
  type NavigationRuntimeRscBootstrap,
} from "../client/navigation-runtime.js";
import { retryScrollTo, scrollToHashTargetOnNextFrame } from "vinext/shims/hash-scroll";
import { AppRouterScrollCommitProvider } from "vinext/shims/app-router-scroll";
import {
  beginAppRouterScrollIntent,
  consumeAppRouterScrollIntent,
  clearAppRouterScrollIntent,
  type AppRouterScrollIntent,
} from "vinext/shims/app-router-scroll-state";
import { installWindowNext, setWindowNextInternalSourcePage } from "../client/window-next.js";
import {
  chunksToReadableStream,
  createProgressiveRscStream,
  getVinextBrowserGlobal,
} from "./app-browser-stream.js";
import {
  clearHardNavigationLoopGuard,
  createAppBrowserNavigationController,
  createBasePathStrippedPathAndSearch,
  createSnapshotPathAndSearch,
  navigateDocumentDirectly,
  type HistoryUpdateMode,
  type NavigationPayloadOutcome,
  type PendingBrowserRouterState,
} from "./app-browser-navigation-controller.js";
import { AppBrowserMpaNavigationScheduler } from "./app-browser-mpa-navigation.js";
import { createAppRouteTree } from "./app-route-tree.js";
import { shouldRecoverSamePathSearchCommitOnResponseCompletion } from "./app-browser-navigation-response.js";
import {
  ROUTE_MISS_DOCUMENT_NAVIGATION,
  resolveManifestNavigationInterceptionContext,
  resolveMiddlewareRewriteNavigationInterceptionContext,
} from "./app-browser-interception-context.js";
import { getRouteMissInterceptionSourceHref } from "./app-interception-context-header.js";
import {
  createServerActionInitiationSnapshot,
  resolveServerActionOperationLane,
  resolveServerActionReturnValue,
  shouldScheduleRefreshForDiscardedServerAction,
  type ServerActionRevalidationKind,
  type AppBrowserServerActionResult,
} from "./app-browser-action-result.js";
import {
  createServerActionQueue,
  type ServerActionQueue,
  type ServerActionQueueControl,
} from "./app-browser-server-action-queue.js";
import {
  createInterceptionSourceRefreshMerge,
  createSupplementalRefreshCoordinator,
  requireCompleteSupplementalRefresh,
  resolvePersistedRefreshInterceptions,
  resolvePersistedSourcePageRefreshes,
  resolveHistoryKeptSlots,
  resolveKeptSlots,
  resolveServerActionSupplementalRefresh,
  resolveSupplementalRefreshes,
  supplyRetainedElements,
  takesSupplementalRefreshes,
  resolveHistoryTraversalSlotPaths,
  withShownUrlSlotBindings,
} from "./app-browser-supplemental-refresh.js";
import { createAppBrowserNavigationAbortCoordinator } from "./app-browser-navigation-abort.js";
import {
  consumeInitialFormState,
  createVinextHydrateRootOptions,
  hydrateRootInTransition,
  resolveFetchedHydrationLocation,
} from "./app-browser-hydration.js";
import { restoreBasePath, stripBasePath } from "../utils/base-path.js";
import { isUnknownRecord } from "../utils/record.js";
import {
  AppElementsWire,
  bindAppElementsSlotRefreshPathAndSearch,
  getMountedSlotIdsHeader,
  resolveVisitedResponseInterceptionContext,
  type AppElements,
  type AppWireElements,
} from "./app-elements.js";
import {
  COMMITTED_CACHE_APP_NAVIGATION_PAYLOAD_ORIGIN,
  FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
  VISITED_CACHE_APP_NAVIGATION_PAYLOAD_ORIGIN,
  createBfcacheSegmentIdentityMap,
  createInitialBfcacheIdMap,
  isCacheRestorableAppPayloadMetadata,
  isCompleteAppPayloadMetadata,
  isExternalHistoryState,
  readHistoryStatePreviousNextUrl,
  resolveActiveSlotPaths,
  resolveInterceptionContextFromPreviousNextUrl,
  resolveNavigationInterceptionSource,
  type AppNavigationPayloadOrigin,
  type ActiveSlotPath,
  type AppRouterState,
  type HistoryTraversalIntent,
  type OperationLane,
} from "./app-browser-state.js";
import { AppBrowserHistoryController } from "./app-browser-history-controller.js";
import {
  createVisitedResponseCacheEntry,
  deleteAllVisitedResponseCacheEntries,
  deleteVisitedResponseCacheEntry,
  findVisitedResponseCacheEntry,
  findVisitedResponseForFullPrefetch,
  hasNavigationResponseHistoryLifetime,
  revokeHistoryRestoreNavigationReuse,
  isVisitedResponseCacheEntryForPreviousNextUrl,
  isVisitedResponseCacheEntryFresh,
  type VisitedResponseCacheEntry,
} from "./app-visited-response-cache.js";
import {
  createPopstateRestoreHandler,
  hasMissedTraversal,
  readMissedTraversalActivationHref,
  stopTrackingRawHistoryEntries,
  restoreSynchronousPopstateScrollPosition,
  shouldCommitPopstateUrlWithoutNavigation,
} from "./app-browser-popstate.js";
import {
  DevRecoveryBoundary,
  GlobalErrorBoundary,
  RedirectBoundary,
} from "vinext/shims/error-boundary";
import DefaultGlobalError from "vinext/shims/default-global-error";
import { AppRouterContext } from "vinext/shims/internal/app-router-context";
import { addNavigationTransitionTypes } from "vinext/shims/internal/navigation-transition-types";
import {
  BfcacheIdentityMapContext,
  bindAppElementsRenderedSearch,
  isBfcacheIdentityRetained,
  setAppElementsRenderedSearch,
} from "vinext/shims/slot";
import type { BrowserRouteManifest } from "../routing/browser-route-manifest.js";
import {
  createDevOnCaughtError,
  createOnUncaughtError,
  createProdOnCaughtError,
  createProdOnRecoverableError,
} from "./app-browser-error.js";
import {
  createHydrationCachePublication,
  type HydrationCachePublication,
} from "./app-hydration-cache-publication.js";
import {
  clearAppNavigationFailureTarget,
  installAppNavigationFailureListeners,
} from "../client/app-nav-failure-handler.js";
import {
  createRscRequestHeaders,
  createRscRequestUrl,
  formatRscRequestPath,
  isRscCompatibilityIdCompatible,
  VINEXT_RSC_COMPATIBILITY_ID_HEADER,
  VINEXT_RSC_CONTENT_TYPE,
} from "./app-rsc-cache-busting.js";
import { blockDangerousStreamedRscRedirect } from "./app-browser-rsc-redirect.js";
import {
  peekSettledPrefetchResponseForNavigation,
  preserveCommittedPrefetchExpiry,
  prepareConsumedPrefetchResponseForPublication,
  resolvePrefetchNavigationResponseUrl,
} from "./app-browser-prefetch-response.js";
import {
  canCommitOptimisticRouteTemplate,
  createOptimisticRouteTemplate,
  createOptimisticRouteTemplateStore,
  getOptimisticPrefetchSourceKey,
  isOptimisticRoutePredictionMismatch,
  getOptimisticRouteTemplateKey,
  keepOptimisticStreamingMetadata,
  keepPrefetchedHeadMetadata,
  resolveOptimisticNavigationParamsForHref,
  resolveOptimisticNavigationPayload,
  type LearnedOptimisticRouteTemplate,
} from "./app-optimistic-routing.js";
import { createMountedLayoutsHeader, holdsSkippedLayouts } from "./app-mounted-layouts.js";
import {
  resolveCommittedInterceptionSource,
  resolveHeldRetainedElementIds,
} from "./app-retained-elements.js";
import {
  VINEXT_MOUNTED_LAYOUTS_HEADER,
  VINEXT_PARAMS_HEADER,
  VINEXT_RENDERED_PATH_AND_SEARCH_HEADER,
  VINEXT_RSC_REDIRECT_HEADER,
  VINEXT_RSC_REDIRECT_TYPE_HEADER,
} from "./headers.js";
import { stripRscCompletionMetadataResponse } from "./rsc-completion-metadata.js";
import { removeStylesheetLinksCoveredByInlineCss } from "./app-inline-css-client.js";
import {
  navigationPlanner,
  type InterceptionSourceIdentity,
  type NavigationReuseFacts,
  type VisitedResponseCacheCandidateFacts,
} from "./navigation-planner.js";
import { hasServerActions, loadServerActionClient } from "virtual:vinext-app-capabilities";

const HAS_CLIENT_REWRITES = process.env.__VINEXT_HAS_CLIENT_REWRITES !== "false";

type SearchParamInput = ConstructorParameters<typeof URLSearchParams>[0];
type DevErrorOverlayModule = typeof import("../client/dev-error-overlay.js");

type ServerActionResult = AppBrowserServerActionResult<AppWireElements>;

type NavigationKind = "navigate" | "traverse" | "refresh";
type MpaNavigationState = {
  href: string;
  historyUpdateMode: HistoryUpdateMode;
  kind: "mpa-navigation";
};

// Maps NavigationKind to the AppRouterAction type used by the reducer.
// "refresh" is intentionally treated as "navigate" (merge, preserve absent slots).
// Both call sites must stay in sync — update here if NavigationKind gains new values.
function toActionType(kind: NavigationKind): "navigate" | "traverse" {
  return kind === "traverse" ? "traverse" : "navigate";
}

function toOperationLane(kind: NavigationKind): OperationLane {
  switch (kind) {
    case "navigate":
      return "navigation";
    case "refresh":
      return "refresh";
    case "traverse":
      return "traverse";
    default: {
      const _exhaustive: never = kind;
      throw new Error("[vinext] Unknown navigation kind: " + String(_exhaustive));
    }
  }
}

const MAX_VISITED_RESPONSE_CACHE_SIZE = 50;
const IS_STATIC_EXPORT =
  process.env.NODE_ENV === "production" && process.env.__NEXT_CONFIG_OUTPUT === "export";
// Static export: the deployment version of the initial page's Flight payload,
// set once during hydration. Like Next.js' setNavigationBuildId(
// initialRSCPayload.b) (client/app-index.tsx), it comes from the page rather
// than the bundle, so the per-build ID doesn't rename client chunks.
let clientDeploymentVersion: string | null = null;
// No server sends this (deployment IDs and UUIDs never contain ":"), so until
// the page supplies its ID every RSC response is treated as another
// deployment's, like Next.js' navigation build ID, which starts as "".
const MISSING_RSC_COMPATIBILITY_ID = "vinext:missing";
// The compatibility ID of the server that rendered this page, set once during
// initialization. Like Next.js' setNavigationBuildId() (client/app-index.tsx),
// it comes from the page rather than the bundle, so a per-build value doesn't
// rename client chunks on every build.
// Static asset hosts cannot attach vinext's compatibility header to `.txt`
// files. The artifact and client bundle are emitted atomically by one build,
// so export mode validates the deployment version embedded in the Flight
// payload before committing it instead.
let clientRscCompatibilityId: string | null = IS_STATIC_EXPORT
  ? null
  : MISSING_RSC_COMPATIBILITY_ID;

/**
 * Decoding a payload loads the chunks its client references name, so a
 * payload this page can't navigate to is only decoded by the navigation that
 * hard-navigates. Otherwise a prefetch after a deploy would load the new
 * deployment's code and stylesheets into this page.
 */
function isRscResponseCompatible(compatibilityIdHeader: string | null | undefined): boolean {
  return isRscCompatibilityIdCompatible(compatibilityIdHeader, clientRscCompatibilityId);
}

function setClientRscCompatibilityId(compatibilityId: string | null | undefined): void {
  if (IS_STATIC_EXPORT || !compatibilityId) return;
  clientRscCompatibilityId = compatibilityId;
}
const optimisticRouteTemplates = createOptimisticRouteTemplateStore();

function claimInitialAppRouterBootstrap(): boolean {
  if (window.__VINEXT_RSC_ROOT__ || window.__VINEXT_RSC_BOOTSTRAP_STATE__) {
    return false;
  }
  window.__VINEXT_RSC_BOOTSTRAP_STATE__ = "starting";
  return true;
}

function markInitialAppRouterBootstrapHydrated(): void {
  window.__VINEXT_RSC_BOOTSTRAP_STATE__ = "hydrated";
}

registerNavigationRuntimeFunctions({
  loadRouteManifest: createNavigationRuntimeRouteManifestLoader(
    () => import("virtual:vinext-app-route-manifest"),
  ),
});

function getBrowserRouteManifest(): BrowserRouteManifest | null {
  return getNavigationRuntime()?.bootstrap.routeManifest ?? null;
}

function resolveStaticExportRouteParams(href: string): Record<string, string | string[]> {
  const routeManifest = getBrowserRouteManifest();
  if (routeManifest === null) return {};
  return (
    resolveOptimisticNavigationParamsForHref({
      basePath: __basePath,
      href,
      routeManifest,
    }) ?? {}
  );
}

function isStaticExportPayloadDeploymentCompatible(elements: AppElements): boolean {
  if (!IS_STATIC_EXPORT) return true;
  const deploymentVersion =
    AppElementsWire.readMetadata(elements).artifactCompatibility.deploymentVersion;
  return clientDeploymentVersion !== null && deploymentVersion === clientDeploymentVersion;
}

const MAX_HISTORY_STATE_SNAPSHOTS = 50;

const historyController = new AppBrowserHistoryController({
  initialHistoryState: window.history.state,
  maxHistoryStateSnapshots: MAX_HISTORY_STATE_SNAPSHOTS,
  readHistoryState: () => window.history.state,
  readCurrentHref: () => window.location.href,
  pushHistoryState: (state, href, land) => pushHistoryStateWithoutNotify(state, "", href, land),
  replaceHistoryState: (state, href, land) =>
    replaceHistoryStateWithoutNotify(state, "", href, land),
  readVisibleNavigationMetadata: () => {
    if (!hasBrowserRouterState()) return null;
    const routerState = getBrowserRouterState();
    return {
      activeSlotPaths: resolveActiveSlotPaths(routerState.slotBindings),
      bfcacheIds: routerState.bfcacheIds,
      previousNextUrl: routerState.previousNextUrl,
    };
  },
});

const browserNavigationController = createAppBrowserNavigationController({
  basePath: __basePath,
  getRouteManifest: getBrowserRouteManifest,
  loadRouteManifest: loadNavigationRuntimeRouteManifest,
  navigateDocument: (href, mode) => {
    if (mpaNavigationTree) {
      mpaNavigationTree.enter(href, mode === "replace" ? "replace" : "push");
      return;
    }
    navigateDocumentDirectly(href, mode);
  },
  // A visible state is a render committing on the current entry: its page
  // rendered its own slots at its snapshot's URL.
  syncHistoryStatePreviousNextUrl: (previousNextUrl, bfcacheIds, visibleState) =>
    historyController.syncCurrentHistoryStatePreviousNextUrl(
      previousNextUrl,
      bfcacheIds,
      visibleState === undefined ? undefined : resolveActiveSlotPaths(visibleState.slotBindings),
      visibleState === undefined
        ? undefined
        : `${restoreBasePath(visibleState.navigationSnapshot.pathname, __basePath)}${visibleState.navigationSnapshot.search}`,
    ),
  onNavigationPayloadDispatched: (navId) => serverActionQueue.markNavigationDispatched(navId),
});
const serverActionQueue: ServerActionQueue = hasServerActions
  ? createServerActionQueue({
      runRefresh() {
        clearClientNavigationCaches();
        void getNavigationRuntime()?.functions.navigate?.(
          window.location.href,
          0,
          "refresh",
          undefined,
          undefined,
          true,
        );
      },
    })
  : {
      discardInFlight() {},
      discardNavigation() {},
      markNavigationDispatched() {},
      markNavigationSettled() {},
      markNavigationStart() {},
      run: (start) => start({ hold() {}, release() {}, isDiscarded: () => false }),
      scheduleRefresh() {},
    };
const serverActionSupplementalRefreshCoordinator = createSupplementalRefreshCoordinator();
const NavigationCommitSignal = browserNavigationController.NavigationCommitSignal;
const NavigationHistoryCommit = browserNavigationController.NavigationHistoryCommit;
const ACTION_HTTP_FALLBACK_ROBOTS_META_ATTR = "data-vinext-action-http-fallback";

function syncServerActionHttpFallbackHead(status: number | null): void {
  document.head
    .querySelectorAll(`meta[${ACTION_HTTP_FALLBACK_ROBOTS_META_ATTR}="robots"]`)
    .forEach((node) => node.remove());

  if (status !== 404) return;

  const robots = document.createElement("meta");
  robots.name = "robots";
  robots.content = "noindex";
  robots.setAttribute(ACTION_HTTP_FALLBACK_ROBOTS_META_ATTR, "robots");
  document.head.appendChild(robots);
}
const BfcacheIdMapContext = getBfcacheIdMapContext();

function isRouteParams(value: unknown): value is Record<string, string | string[]> {
  if (!isUnknownRecord(value)) return false;
  return Object.values(value).every(
    (entry) =>
      typeof entry === "string" ||
      (Array.isArray(entry) && entry.every((part) => typeof part === "string")),
  );
}

// Parses the URI-encoded JSON route params carried in the `X-Vinext-Params`
// response header. Returns `null` on missing or malformed input so callers
// can fall back to their own defaults. Silent by design — these headers are
// best-effort hydration data and a parse failure should not break navigation.
function parseEncodedParamsHeader(value: string | null): Record<string, string | string[]> | null {
  if (!value) return null;
  let params: unknown;
  try {
    params = JSON.parse(decodeURIComponent(value));
  } catch {
    return null;
  }
  return isRouteParams(params) ? params : null;
}

function isRouterStatePromise(
  value: AppRouterState | Promise<AppRouterState> | MpaNavigationState,
): value is Promise<AppRouterState> {
  return value instanceof Promise;
}

let latestClientParams: Record<string, string | string[]> = {};
const visitedResponseCache = new Map<string, VisitedResponseCacheEntry>();
let clientNavigationCacheGeneration = 0;
// Sticky bit: stays true once BrowserRoot has committed at least once. Used by
// the HMR handler to distinguish "still hydrating" (wait) from "was up, then
// torn down by a render error" (full reload to recover).
let browserRouterStateHasEverCommitted = false;
let initialPrefetchRouterState: {
  pathAndSearch: string;
  routeId: string;
  routeMiss: boolean;
  sourceInterceptionContext: null;
  sourcePathname: null;
} | null = null;
const mpaNavigationScheduler = new AppBrowserMpaNavigationScheduler();
const unresolvedMpaNavigation = new Promise<never>(() => {});
// Next.js loads every hard navigation through the router's MPA state, which
// suspends the tree until the document unloads. Without it, a RedirectBoundary
// re-rendering its committed redirect() starts RSC requests that race the load.
let mpaNavigationTree: {
  enter(href: string, historyUpdateMode: HistoryUpdateMode): void;
  // Leaves the MPA state for the last committed tree, as Next.js's
  // ACTION_RESTORE does when bfcache restores the document.
  restore(): void;
} | null = null;
let mpaNavigationRestore: { promise: Promise<void>; resolve: () => void } | null = null;

// A navigation the document load replaces stays pending until unload, or until
// bfcache restores this document and the navigation's transition can finish.
function waitForMpaNavigationRestore(): Promise<void> {
  if (!mpaNavigationRestore) {
    let resolve = () => {};
    const promise = new Promise<void>((resolvePromise) => {
      resolve = resolvePromise;
    });
    mpaNavigationRestore = { promise, resolve };
  }
  return mpaNavigationRestore.promise;
}
const RSC_HMR_SETTLE_DELAY_MS = 150;
const DEFAULT_GLOBAL_ERROR_COMPONENT = DefaultGlobalError as React.ComponentType<{
  error: unknown;
  reset: () => void;
}>;
let latestRscHmrUpdateId = 0;
// Single-slot latch tracking the navId of the most recent synchronous
// popstate snapshot restore. activeNavigationId is strictly monotonic, so
// shouldSkipScrollRestore can only match the most-recently restored
// navigation. This is intentionally not a per-navigation set — a future
// asynchronous scroll restore for an older navId is already stale.
let synchronousPopstateScrollRestoreNavigationId: number | null = null;
// The App Router's popstate listener is installed from BrowserRoot's passive
// effect, like Next.js's Router effect, so listeners the app adds in effects
// during hydration run before it. A Back/Forward press before then is
// replayed from that effect, like Next.js's checkedMissedTraversalBeforeReplay.
let checkedMissedTraversalBeforeReplay = false;
let handleAppRouterPopstate:
  | ((historyState: unknown, canRestoreSnapshot?: boolean) => void)
  | null = null;
// Publishes a restored history entry's URL state and releases its render
// snapshot, while that entry's synchronous commit hasn't done so yet.
let pendingHistoryRestoreCommit: (() => void) | null = null;

function flushPendingHistoryRestoreCommit(): void {
  const commit = pendingHistoryRestoreCommit;
  pendingHistoryRestoreCommit = null;
  commit?.();
}

// Vite can notify the browser about an RSC HMR update before the dev server's
// request runner has swapped to the invalidated module graph. Give the
// invalidated graph a short settle window so HMR sees the same payload a
// direct refresh would see.
function waitForRscHmrSettle(delayMs = RSC_HMR_SETTLE_DELAY_MS): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, delayMs);
  });
}

function restoreHistoryStateSnapshot(
  historyState: unknown,
  navId: number,
  onApprovedBeforeCommit?: () => void,
  restoreCopiedExternalHistoryEntry = false,
): boolean {
  let restored = false;
  flushSync(() => {
    restored = historyController.restoreHistorySnapshot({
      historyState,
      preferExternalSnapshot: restoreCopiedExternalHistoryEntry,
      stageClientParams,
      approveVisibleRestore: ({ state, beforeCommit }) =>
        browserNavigationController.restoreHistorySnapshotVisibleState({
          restoreCopiedExternalHistoryEntry,
          beforeCommit: () => {
            onApprovedBeforeCommit?.();
            beforeCommit();
            // The restored tree commits before its URL state, so its hooks
            // read the entry's own render snapshot, as Next derives them from
            // the restored tree. A history write from one of its layout
            // effects publishes that URL state first. A copied external
            // entry's snapshot holds the copied tree's URL, not the one the
            // browser shows, so publish the browser URL before the tree
            // renders: Next restores it with window.location.href, and its
            // hooks read that URL from the first render.
            if (restoreCopiedExternalHistoryEntry) {
              commitClientNavigationState(navId, { releaseSnapshot: false });
            } else {
              activateNavigationSnapshot();
              pendingHistoryRestoreCommit = () => commitClientNavigationState(navId);
            }
          },
          navId,
          state,
          targetHref: window.location.href,
        }),
    });
  });
  if (!restored) return false;

  // History entries restore their own visible tree, but a later Link click is
  // a new navigation. Demote unbounded response snapshots published by the
  // route we just left while retaining explicit prefetches and responses whose
  // segment-cache lifetime licenses reuse. Advance the generation first so an
  // async publication already waiting on a response body cannot repopulate a
  // departed unbounded response after the caches are pruned. Demoted visited
  // responses stay readable by a full prefetch, as Next.js' BFCache does.
  clientNavigationCacheGeneration += 1;
  revokeHistoryRestoreNavigationReuse(visitedResponseCache);
  disableNavigationResponsePrefetchCacheReuse();
  flushPendingHistoryRestoreCommit();
  return true;
}

function getBrowserRouterState(): AppRouterState {
  return browserNavigationController.getBrowserRouterState();
}

function hasBrowserRouterState(): boolean {
  return browserNavigationController.hasBrowserRouterState();
}

function waitForBrowserRouterStateReady(): Promise<void> {
  return browserNavigationController.waitForBrowserRouterStateReady();
}

function beginPendingBrowserRouterState(): PendingBrowserRouterState {
  return browserNavigationController.beginPendingBrowserRouterState();
}

function applyClientParams(params: Record<string, string | string[]>): void {
  latestClientParams = params;
  setClientParams(params);
}

function stageClientParams(params: Record<string, string | string[]>): void {
  // NB: latestClientParams diverges from ClientNavigationState.clientParams
  // between staging and commit. Server action snapshots capture the committed
  // browser router state at invocation time, so they do not read this mutable
  // module-level value after their async request boundary.
  latestClientParams = params;
  replaceClientParamsWithoutNotify(params);
}

function clearVisitedResponseCache(): void {
  visitedResponseCache.clear();
  invalidateVisitedResponsePrefetches();
}

function clearPrefetchState(options?: InvalidatePrefetchCacheOptions): void {
  invalidatePrefetchCache(options);
  optimisticRouteTemplates.clear();
}

function clearClientNavigationCaches(options?: InvalidatePrefetchCacheOptions): void {
  clientNavigationCacheGeneration += 1;
  clearVisitedResponseCache();
  clearPrefetchState(options);
  historyController.invalidateRestorableClientState();
}

function clearDynamicClientNavigationCaches(): void {
  clientNavigationCacheGeneration += 1;
  clearVisitedResponseCache();
  invalidateDynamicPrefetchCache();
  // Templates keep the layouts of the payload they were learned from, so none
  // may outlive an evicted dynamic prefetch. The static entries that remain
  // are learned again on the next optimistic navigation.
  optimisticRouteTemplates.clear();
  historyController.invalidateRestorableClientState();
}

async function fetchPersistedInterceptedSlotRefresh(options: {
  interceptionId: string;
  interceptionContext: string;
  mountedSlotsHeader: string | null;
  signal: AbortSignal;
  targetPathname: string;
}): Promise<AppElements> {
  const headers = createRscRequestHeaders({
    interceptionContext: options.interceptionContext,
    interceptionId: options.interceptionId,
    mountedSlotsHeader: options.mountedSlotsHeader,
  });
  const response = await fetch(await createRscRequestUrl(options.targetPathname, headers), {
    credentials: "include",
    headers,
    signal: options.signal,
  });
  return decodeSupplementalRefresh(response, options.targetPathname);
}

async function fetchPersistedSourcePageRefresh(options: {
  mountedSlotsHeader: string | null;
  signal: AbortSignal;
  targetPathname: string;
}): Promise<AppElements> {
  const headers = createRscRequestHeaders({ mountedSlotsHeader: options.mountedSlotsHeader });
  const response = await fetch(await createRscRequestUrl(options.targetPathname, headers), {
    credentials: "include",
    headers,
    signal: options.signal,
  });
  return decodeSupplementalRefresh(response, options.targetPathname);
}

/**
 * The source pages to fetch for a payload for an intercepted route that the
 * current state can't keep the source page beneath. Such a payload leaves
 * that page for the state showing it to keep; one that reached another state,
 * as a traversal back to it or a navigation from the whole intercepting route
 * can, fetches the page from its own URL, as a refresh does.
 */
function resolveUnheldSourcePageRefreshes(
  elements: AppElements,
  targetUrl: URL,
  previousNextUrl: string | null,
): string[] {
  if (resolveHeldRetainedElementIds(getBrowserRouterState(), elements, previousNextUrl) !== null) {
    return [];
  }
  return resolvePersistedSourcePageRefreshes({
    activeSlotPaths: [],
    basePath: __basePath,
    refreshUrl: targetUrl,
    state: { previousNextUrl, slotBindings: [] },
  });
}

function supplyUnheldSourcePages(
  primary: Promise<AppElements>,
  targetPathnames: readonly string[],
  signal: AbortSignal,
): ReturnType<typeof resolveSupplementalRefreshes<AppElements>> {
  // The state the navigation started from is not the source's, so the request
  // names no mounted slots for the server to leave out.
  return resolveSupplementalRefreshes({
    merge: supplyRetainedElements,
    primary,
    signal,
    supplemental: targetPathnames.map(
      (targetPathname) => (supplementalSignal: AbortSignal) =>
        fetchPersistedSourcePageRefresh({
          mountedSlotsHeader: null,
          signal: supplementalSignal,
          targetPathname,
        }),
    ),
  });
}

/**
 * Decode a kept branch a refresh fetched from its own URL. Its client pages
 * read the query the server rendered it with, not the navigation's.
 */
async function decodeSupplementalRefresh(
  response: Response,
  targetPathname: string,
): Promise<AppElements> {
  // A refresh whose kept branch comes from another deployment fails, so a
  // navigation hard-navigates and a server action keeps the current tree.
  if (!isRscResponseCompatible(response.headers.get(VINEXT_RSC_COMPATIBILITY_ID_HEADER))) {
    response.body?.cancel().catch(() => {});
    throw new Error("[vinext] Refreshed another deployment's payload");
  }
  const elements = await decodeAppElementsPromise(
    createFromFetch<AppWireElements>(Promise.resolve(response)),
  );
  const renderedPathAndSearch = parseRenderedPathAndSearchHeader(
    response.headers.get(VINEXT_RENDERED_PATH_AND_SEARCH_HEADER),
  );
  setAppElementsRenderedSearch(
    elements,
    new URL(renderedPathAndSearch ?? targetPathname, window.location.origin).search,
  );
  // The slots it rendered are refetched at the URL it was fetched from, like
  // the slots a navigation commits.
  const targetUrl = new URL(targetPathname, window.location.origin);
  return bindAppElementsSlotRefreshPathAndSearch(
    elements,
    `${stripBasePath(targetUrl.pathname, __basePath)}${targetUrl.search}`,
  );
}

function isSettledPrefetchCacheEntry(
  entry: PrefetchCacheEntry,
): entry is PrefetchCacheEntry & { snapshot: CachedRscResponse } {
  return (
    entry.outcome === "cache-seeded" && entry.pending === undefined && entry.snapshot !== undefined
  );
}

async function learnOptimisticRouteTemplateFromPrefetch(options: {
  cacheKey: string;
  entry: PrefetchCacheEntry & { snapshot: CachedRscResponse };
  interceptionContext: string | null;
  mountedSlotsHeader: string | null;
  routeManifest: BrowserRouteManifest;
}): Promise<LearnedOptimisticRouteTemplate | null> {
  const source = AppElementsWire.decodeCacheKey(options.cacheKey);
  if (source.interceptionContext !== options.interceptionContext) return null;
  if (resolvePrefetchCacheEntryMountedSlotsHeader(options.entry) !== options.mountedSlotsHeader) {
    return null;
  }
  if (options.interceptionContext !== null) return null;
  if (!isRscResponseCompatible(options.entry.snapshot.compatibilityIdHeader)) return null;

  const elements = await decodeAppElementsPromise(
    createFromFetch<AppWireElements>(Promise.resolve(restoreRscResponse(options.entry.snapshot))),
  );
  const template = createOptimisticRouteTemplate({
    allowLoadingShell: options.entry.optimisticRouteShell === true,
    basePath: __basePath,
    elements,
    href: options.entry.snapshot.url || source.rscUrl,
    interceptionContext: options.interceptionContext,
    mountedSlotsHeader: options.mountedSlotsHeader,
    routeManifest: options.routeManifest,
  });
  if (template === null) return null;

  return {
    key: getOptimisticRouteTemplateKey({
      interceptionContext: options.interceptionContext,
      mountedSlotsHeader: options.mountedSlotsHeader,
      routeId: template.routeId,
    }),
    template,
  };
}

/**
 * The elements of a prefetched loading shell, which carry the route's head,
 * once its response has arrived, or null when it failed or came from another
 * deployment.
 */
async function decodePrefetchedHead(
  entry: PrefetchCacheEntry,
  isCurrentNavigation: () => boolean,
): Promise<AppElements | null> {
  await waitForPrefetchedHead(entry, isCurrentNavigation);
  const snapshot = entry.snapshot;
  if (snapshot === undefined || !isRscResponseCompatible(snapshot.compatibilityIdHeader)) {
    return null;
  }
  return decodeAppElementsPromise(
    createFromFetch<AppWireElements>(Promise.resolve(restoreRscResponse(snapshot))),
  );
}

async function learnOptimisticRouteTemplatesFromPrefetchCache(options: {
  interceptionContext: string | null;
  mountedSlotsHeader: string | null;
  routeManifest: BrowserRouteManifest | null;
}): Promise<void> {
  const { routeManifest } = options;
  if (routeManifest === null) return;

  const learning: Promise<void>[] = optimisticRouteTemplates.pendingLearning();
  for (const [cacheKey, entry] of getPrefetchCache()) {
    const sourceKey = getOptimisticPrefetchSourceKey({
      cacheKey,
      interceptionContext: options.interceptionContext,
      mountedSlotsHeader: options.mountedSlotsHeader,
    });
    if (optimisticRouteTemplates.hasSource(sourceKey)) continue;
    if (!isSettledPrefetchCacheEntry(entry)) continue;
    if (entry.prefetchKind === "route-tree") continue;

    learning.push(
      optimisticRouteTemplates.learn(sourceKey, () =>
        learnOptimisticRouteTemplateFromPrefetch({
          cacheKey,
          entry,
          interceptionContext: options.interceptionContext,
          mountedSlotsHeader: options.mountedSlotsHeader,
          routeManifest,
        }),
      ),
    );
  }

  if (learning.length === 0) return;
  await Promise.allSettled(learning);
}

function createActionInitiationSnapshot(queue: ServerActionQueueControl) {
  // A state a navigation or an earlier action dispatched, which React may not
  // have committed yet, is what the action runs against, as Next.js' action
  // queue state.
  const initiation = browserNavigationController.getActionInitiationState();
  return {
    ...createServerActionInitiationSnapshot({
      href: initiation.href,
      navigationId: browserNavigationController.getActiveNavigationId(),
      routerState: initiation.state,
    }),
    queue,
    uncommitted: initiation.uncommitted,
  };
}

type ActionInitiationSnapshot = ReturnType<typeof createActionInitiationSnapshot>;

function createNavigationCommitEffect(options: {
  activeSlotPaths: readonly ActiveSlotPath[];
  bfcacheIds: Readonly<Record<string, string>>;
  href: string;
  historyUpdateMode: HistoryUpdateMode | undefined;
  navId: number;
  params: Record<string, string | string[]>;
  previousNextUrl: string | null;
  targetHistoryIndex?: number | null;
}): {
  writeHistory(commit: { keepCurrentUrl: boolean }): void;
  publish(commit: { releaseSnapshot: boolean }): void;
} {
  const {
    activeSlotPaths,
    bfcacheIds,
    href,
    historyUpdateMode,
    navId,
    params,
    previousNextUrl,
    targetHistoryIndex,
  } = options;
  let wroteHistory = false;

  return {
    writeHistory({ keepCurrentUrl }) {
      // Only update URL if this is still the active navigation.
      // A newer navigation would have superseded this navigation id.
      if (!browserNavigationController.isCurrentNavigation(navId)) return;

      historyController.commitNavigationHistory({
        activeSlotPaths,
        bfcacheIds,
        href,
        // Without an update mode the current entry keeps its URL and only
        // records this render's metadata, as for a refresh.
        historyUpdateMode: keepCurrentUrl ? undefined : historyUpdateMode,
        previousNextUrl,
        stageClientParams: () => stageClientParams(params),
        targetHistoryIndex,
      });
      wroteHistory = true;
    },
    publish({ releaseSnapshot }) {
      if (!wroteHistory) {
        // This transition was superseded before commit; balance the active
        // snapshot counter without clearing pendingPathname ownership.
        commitClientNavigationState(undefined, { releaseSnapshot });
        return;
      }

      // URL has been updated; the recovery hard-nav target is no longer needed.
      clearAppNavigationFailureTarget(href);
      commitClientNavigationState(navId, { releaseSnapshot });
    },
  };
}

type RenderNavigationPayloadOptions = {
  actionType?: "navigate" | "replace" | "traverse";
  historyUpdateMode: HistoryUpdateMode | undefined;
  navigationCommitKind?: "authoritative" | "detached";
  navigationInitiationState: AppRouterState;
  navigationResponseCompletion?: Promise<unknown>;
  navigationSnapshot: ClientNavigationRenderSnapshot;
  navId: number;
  onCommittedState?: (state: AppRouterState) => void;
  onVisibleCommitDispatched?: () => void;
  isDiscarded?: () => boolean;
  serverActionRedirect?: boolean;
  operationLane?: OperationLane;
  params: Record<string, string | string[]>;
  payload: Promise<AppElements> | AppElements;
  payloadOrigin: AppNavigationPayloadOrigin;
  pendingRouterState: PendingBrowserRouterState | null;
  previousNextUrl: string | null;
  restoredBfcacheIds?: Readonly<Record<string, string>> | null;
  reuseCurrentBfcacheIds?: boolean;
  scrollIntent?: AppRouterScrollIntent | null;
  suppliedInterceptionSource?: InterceptionSourceIdentity | null;
  takeTransitionTypes?: () => readonly string[] | undefined;
  targetHref: string;
  traversalIntent?: HistoryTraversalIntent | null;
  visibleCommitMode?: NavigationRuntimeVisibleCommitMode;
};

async function renderNavigationPayload(
  options: RenderNavigationPayloadOptions,
): Promise<NavigationPayloadOutcome> {
  syncServerActionHttpFallbackHead(null);
  return browserNavigationController.renderNavigationPayload({
    actionType: options.actionType ?? "navigate",
    createNavigationCommitEffect,
    historyUpdateMode: options.historyUpdateMode,
    navigationCommitKind: options.navigationCommitKind,
    navigationInitiationState: options.navigationInitiationState,
    navigationResponseCompletion: options.navigationResponseCompletion,
    navigationSnapshot: options.navigationSnapshot,
    navId: options.navId,
    nextElements: options.payload,
    onCommittedState: options.onCommittedState,
    onVisibleCommitDispatched: options.onVisibleCommitDispatched,
    isDiscarded: options.isDiscarded,
    serverActionRedirect: options.serverActionRedirect,
    operationLane: options.operationLane ?? "navigation",
    params: options.params,
    payloadOrigin: options.payloadOrigin,
    pendingRouterState: options.pendingRouterState,
    previousNextUrl: options.previousNextUrl,
    restoredBfcacheIds: options.restoredBfcacheIds ?? null,
    reuseCurrentBfcacheIds: options.reuseCurrentBfcacheIds ?? true,
    scrollIntent: options.scrollIntent ?? null,
    suppliedInterceptionSource: options.suppliedInterceptionSource ?? null,
    takeTransitionTypes: options.takeTransitionTypes,
    targetHistoryIndex: options.traversalIntent?.targetHistoryIndex,
    targetHref: options.targetHref,
    visibleCommitMode: options.visibleCommitMode ?? "transition",
  });
}

async function commitSameUrlNavigatePayload(
  nextElements: Promise<AppElements>,
  actionInitiation: ActionInitiationSnapshot,
  returnValue?: ServerActionResult["returnValue"],
  revalidation: ServerActionRevalidationKind = "none",
  renderedPathAndSearch: string | null = null,
): Promise<unknown> {
  let shouldRetrySupplementalRefresh = false;
  let supplementalHandle: ReturnType<
    typeof serverActionSupplementalRefreshCoordinator.begin
  > | null = null;
  let routeManifestLoaded = true;
  if (revalidation !== "none") {
    const routeManifestLoad = loadNavigationRuntimeRouteManifest();
    if (routeManifestLoad !== null) routeManifestLoaded = await routeManifestLoad;
    // Persisted interceptions and commit approval need the manifest. An action
    // that still owns the router reloads its page, like a hard-navigate commit
    // decision, and still settles with its result. A superseded one goes on to
    // the commit below, which discards it.
    if (
      !routeManifestLoaded &&
      browserNavigationController.isCurrentNavigation(actionInitiation.navigationId) &&
      !actionInitiation.queue.isDiscarded()
    ) {
      browserNavigationController.performHardNavigation(actionInitiation.href);
      actionInitiation.queue.release();
      return resolveServerActionReturnValue(returnValue);
    }
  }
  if (revalidation !== "none" && routeManifestLoaded) {
    const refreshUrl = new URL(actionInitiation.href);
    const requestInterceptionContext = resolveInterceptionContextFromPreviousNextUrl(
      actionInitiation.routerState.previousNextUrl,
      __basePath,
    );
    // The revalidation requests the URL shown when the action started, which a
    // shallow history write can have moved since the state's page was
    // committed.
    const refreshState = withShownUrlSlotBindings(
      actionInitiation.routerState,
      refreshUrl,
      __basePath,
    );
    const persistedInterceptions = resolvePersistedRefreshInterceptions({
      basePath: __basePath,
      refreshUrl,
      requestInterceptionContext,
      routeManifest: getBrowserRouteManifest(),
      state: refreshState,
    });
    const sourcePageRefreshes = resolvePersistedSourcePageRefreshes({
      basePath: __basePath,
      refreshUrl,
      state: refreshState,
    });
    if (persistedInterceptions.length > 0 || sourcePageRefreshes.length > 0) {
      supplementalHandle = serverActionSupplementalRefreshCoordinator.begin({
        activeNavigationId: browserNavigationController.getActiveNavigationId(),
        startedNavigationId: actionInitiation.navigationId,
      });
      const mountedSlotsHeader = getMountedSlotIdsHeader(actionInitiation.routerState.elements);
      // The source page an intercepted state names goes beneath the re-render
      // only when the server rendered it as an intercept from that source.
      const sourcePageRefreshMerge = createInterceptionSourceRefreshMerge({
        basePath: __basePath,
        keptSlots: resolveKeptSlots(refreshState.slotBindings),
        previousNextUrl: actionInitiation.routerState.previousNextUrl,
        refreshUrl,
      });
      const primaryElements = nextElements;
      const supplemental = persistedInterceptions.map((interception) =>
        sourcePageRefreshMerge.loadIntercepted(interception, primaryElements, (signal) =>
          fetchPersistedInterceptedSlotRefresh({
            interceptionContext: interception.interceptionContext,
            interceptionId: interception.interception.id,
            mountedSlotsHeader,
            signal,
            targetPathname: interception.targetPathname,
          }),
        ),
      );
      for (const sourcePageRefresh of sourcePageRefreshes) {
        const load = persistedInterceptions.some(
          (interception) => interception.targetPathname === sourcePageRefresh,
        )
          ? sourcePageRefreshMerge.loadLeftSlots
          : sourcePageRefreshMerge.load;
        supplemental.push(
          load(sourcePageRefresh, primaryElements, (signal) =>
            fetchPersistedSourcePageRefresh({
              mountedSlotsHeader,
              signal,
              targetPathname: sourcePageRefresh,
            }),
          ),
        );
      }
      nextElements = resolveSupplementalRefreshes({
        merge: sourcePageRefreshMerge.merge,
        mergesInto: takesSupplementalRefreshes,
        primary: primaryElements,
        signal: supplementalHandle.signal,
        supplemental,
      }).then((result) => {
        const resolution = resolveServerActionSupplementalRefresh(
          result,
          actionInitiation.routerState.elements,
        );
        shouldRetrySupplementalRefresh ||= resolution.retry;
        return resolution.value;
      });
    }
  }
  // The re-render keeps the URL, but a rewrite on the POST can resolve
  // another query. Without the header, keep the query the page rendered.
  const navigationSnapshot =
    renderedPathAndSearch === null
      ? withRenderedSearchOf(
          createClientNavigationRenderSnapshot(
            actionInitiation.href,
            actionInitiation.routerState.navigationSnapshot.params,
          ),
          actionInitiation.routerState.navigationSnapshot,
        )
      : createClientNavigationRenderSnapshot(
          actionInitiation.href,
          actionInitiation.routerState.navigationSnapshot.params,
          renderedPathAndSearch,
        );
  try {
    const result = await browserNavigationController.commitSameUrlNavigatePayload(
      nextElements,
      navigationSnapshot,
      returnValue,
      actionInitiation.routerState,
      {
        isDiscarded: actionInitiation.queue.isDiscarded,
        onDiscardedRevalidation() {
          serverActionQueue.scheduleRefresh();
        },
        onRouterStateReady: actionInitiation.queue.release,
        revalidation,
        startedNavigationId: actionInitiation.navigationId,
        targetHref: actionInitiation.href,
      },
    );
    if (shouldRetrySupplementalRefresh) {
      serverActionQueue.scheduleRefresh();
    }
    return result;
  } finally {
    supplementalHandle?.finish();
  }
}

function evictVisitedResponseCacheIfNeeded(): void {
  while (visitedResponseCache.size >= MAX_VISITED_RESPONSE_CACHE_SIZE) {
    const oldest = visitedResponseCache.keys().next().value;
    if (oldest === undefined) {
      return;
    }
    visitedResponseCache.delete(oldest);
  }
}

type VisitedResponseCacheCandidate =
  | {
      cacheKey: string;
      entry: VisitedResponseCacheEntry;
      facts: Extract<VisitedResponseCacheCandidateFacts, { candidate: "present" }>;
    }
  | {
      cacheKey: string;
      entry: null;
      facts: Extract<VisitedResponseCacheCandidateFacts, { candidate: "missing" }>;
    };

function readVisitedResponseCacheCandidate(
  rscUrl: string,
  interceptionContext: string | null,
  mountedSlotsHeader: string | null,
  navigationKind: NavigationKind,
  previousNextUrl: string | null,
): VisitedResponseCacheCandidate {
  const cacheKey = AppElementsWire.encodeCacheKey(rscUrl, interceptionContext);
  const match = findVisitedResponseCacheEntry(visitedResponseCache, rscUrl, interceptionContext);
  if (
    !match ||
    match.entry.navigationReuseRevoked ||
    (navigationKind === "traverse" &&
      !isVisitedResponseCacheEntryForPreviousNextUrl(match.entry, previousNextUrl))
  ) {
    return {
      cacheKey,
      entry: null,
      facts: {
        candidate: "missing",
        navigationKind,
      },
    };
  }

  return {
    cacheKey: match.cacheKey,
    entry: match.entry,
    facts: {
      candidate: "present",
      fresh: isVisitedResponseCacheEntryFresh(match.entry, {
        navigationKind,
        now: Date.now(),
      }),
      mountedSlotsMatch:
        match.entry.elements !== undefined || match.entry.mountedSlotsHeader === mountedSlotsHeader,
      navigationKind,
    },
  };
}

function applyVisitedResponseCacheCandidateDecision(
  candidate: VisitedResponseCacheCandidate,
  decision: ReturnType<typeof navigationPlanner.classifyVisitedResponseCacheCandidate>,
): VisitedResponseCacheEntry | null {
  if (candidate.entry === null) {
    return null;
  }

  if (decision.kind === "reuse") {
    // LRU: promote to most-recently-used
    visitedResponseCache.delete(candidate.cacheKey);
    visitedResponseCache.set(candidate.cacheKey, candidate.entry);
    return candidate.entry;
  }

  // Stale, slot-mismatched, and refresh entries are evicted on read. A refresh
  // intentionally drops any prior snapshot here — the navigation re-fetches and
  // re-stores a fresh one, so leaving the old entry around would only risk a
  // later non-refresh navigation reusing a snapshot the user explicitly
  // refreshed.
  visitedResponseCache.delete(candidate.cacheKey);
  return null;
}

function deleteVisitedResponse(rscUrl: string, interceptionContext: string | null): void {
  deleteVisitedResponseCacheEntry(visitedResponseCache, rscUrl, interceptionContext);
}

function storeVisitedResponseSnapshot(
  rscUrl: string,
  interceptionContext: string | null,
  snapshot: CachedRscResponse,
  params: Record<string, string | string[]>,
  prefetchFallbackTtlMs: number = DYNAMIC_NAVIGATION_CACHE_TTL,
  requestMountedSlotsHeader: string | null = snapshot.mountedSlotsHeader ?? null,
  elements?: AppElements,
  seedPrefetchCache: boolean = true,
  prefetchSnapshot: CachedRscResponse = snapshot,
  reuseAfterHistoryRestore: boolean = false,
  fromHydration: boolean = false,
  previousNextUrl: string | null = null,
): () => void {
  const cacheKey = AppElementsWire.encodeCacheKey(rscUrl, interceptionContext);
  // Router-state fingerprints intentionally give requests for the same visible
  // route distinct cache-busting URLs. A newly committed response supersedes
  // every older fingerprint variant; leaving one behind lets normalized lookup
  // replay stale page output after a later navigation.
  deleteAllVisitedResponseCacheEntries(visitedResponseCache, rscUrl, interceptionContext);
  evictVisitedResponseCacheIfNeeded();
  const now = Date.now();
  const entry = createVisitedResponseCacheEntry({
    fallbackTtlMs: prefetchFallbackTtlMs,
    elements,
    fromHydration,
    now,
    mountedSlotsHeader: requestMountedSlotsHeader,
    params,
    previousNextUrl,
    response: snapshot,
    reuseAfterHistoryRestore,
  });
  visitedResponseCache.set(cacheKey, entry);
  if (seedPrefetchCache) {
    seedPrefetchResponseSnapshot(
      rscUrl,
      prefetchSnapshot,
      interceptionContext,
      requestMountedSlotsHeader,
      prefetchFallbackTtlMs,
      reuseAfterHistoryRestore,
    );
  }
  return () => {
    if (visitedResponseCache.get(cacheKey) === entry) {
      visitedResponseCache.delete(cacheKey);
    }
    if (seedPrefetchCache) {
      deletePrefetchResponseSnapshot(rscUrl, prefetchSnapshot, interceptionContext);
    }
  };
}

// Build the absolute app-relative href the early-intent planner compares
// against the browser-space navigation target. The committed snapshot already
// has basePath stripped; its explicit URL-space tag prevents a second strip.
function clientNavigationSnapshotHref(snapshot: ClientNavigationRenderSnapshot): string {
  return `${window.location.origin}${createSnapshotPathAndSearch(snapshot)}`;
}

type NavigationRequestState = {
  /** Load the target's document, as Next.js does, instead of fetching it. */
  documentNavigation?: true;
  interceptionContext: string | null;
  previousNextUrl: string | null;
};

// A render without a source page is the not-found page of a URL that matched
// no route; a matched route's own notFound() keeps its route's segments.
function isRouteMissRender(elements: AppElements): boolean {
  return AppElementsWire.readMetadata(elements).sourcePage === null;
}

function getCurrentMatchedRoutePathname(): string | null {
  const routeKey = AppElementsWire.parseElementKey(getBrowserRouterState().routeId);
  return routeKey?.kind === "route" ? routeKey.path : null;
}

function getRequestState(
  navigationKind: NavigationKind,
  targetPathname: string,
  previousNextUrlOverride?: string | null,
  traverseHistoryState?: unknown,
): NavigationRequestState {
  if (previousNextUrlOverride !== undefined) {
    return {
      interceptionContext: resolveInterceptionContextFromPreviousNextUrl(
        previousNextUrlOverride,
        __basePath,
      ),
      previousNextUrl: previousNextUrlOverride,
    };
  }

  // Three branches for "navigate":
  // 1. previousNextUrl !== null → a committed intercepted navigation set this
  //    in browser state (requires proof). This is the proven interception path.
  // 2. route manifest declares current URL can intercept target URL → ask the
  //    server for an intercepted payload using manifest route facts only.
  // 3. otherwise, send no interception context.
  switch (navigationKind) {
    case "navigate": {
      const currentRouterState = getBrowserRouterState();
      const navigationSource = resolveNavigationInterceptionSource(currentRouterState, __basePath);
      const currentPreviousNextUrl = navigationSource.previousNextUrl;
      const keptSource =
        currentPreviousNextUrl === null
          ? null
          : {
              interceptionContext: resolveInterceptionContextFromPreviousNextUrl(
                currentPreviousNextUrl,
                __basePath,
              ),
              previousNextUrl: currentPreviousNextUrl,
            };
      // An entry that renders an intercepting route's own tree sends the
      // source it keeps only to the targets its tree path intercepts.
      if (keptSource !== null && navigationSource.pathname === null) {
        return keptSource;
      }
      const currentPathname = navigationSource.pathname ?? window.location.pathname;
      const currentRenderIsRouteMiss = isRouteMissRender(currentRouterState.elements);
      // The source an intercepted state keeps, for its refreshes and
      // traversals. An unmatched URL's not-found page sends /_not-found, as
      // Next.js keeps that tree path as its `Next-Url`.
      const currentSourceHref = currentRenderIsRouteMiss
        ? getRouteMissInterceptionSourceHref(__basePath)
        : window.location.pathname + window.location.search;
      const manifestInterceptionContext = resolveManifestNavigationInterceptionContext({
        basePath: __basePath,
        currentPathname,
        currentRenderIsRouteMiss,
        routeManifest: getBrowserRouteManifest(),
        targetPathname,
      });
      if (manifestInterceptionContext === ROUTE_MISS_DOCUMENT_NAVIGATION) {
        return { documentNavigation: true, interceptionContext: null, previousNextUrl: null };
      }
      if (manifestInterceptionContext !== null) {
        return (
          keptSource ?? {
            interceptionContext: manifestInterceptionContext,
            previousNextUrl: currentSourceHref,
          }
        );
      }
      // Fallback: when the current page is a declared interception source and
      // the target URL still matches the declared target prefix, send the
      // current pathname as context so the server can fire interception for
      // middleware-rewritten targets. The client manifest check above only
      // matches the pre-middleware target URL against the declared pattern;
      // when middleware adds a segment (e.g. locale prefix), the pre-rewrite
      // URL is shorter than the pattern and the match fails. Sending the
      // current pathname lets the server re-check after applying the rewrite.
      //
      // We gate on source plus target prefix rather than always sending
      // context, to preserve prefetch cache reuse for ordinary navigations
      // where interception cannot apply.
      const middlewareRewriteInterceptionContext =
        resolveMiddlewareRewriteNavigationInterceptionContext({
          basePath: __basePath,
          // The intercepting route's tree path is the only one it navigates from.
          currentMatchedPathname:
            navigationSource.pathname === null ? getCurrentMatchedRoutePathname() : null,
          currentPathname,
          currentRenderIsRouteMiss,
          routeManifest: getBrowserRouteManifest(),
          targetPathname,
        });
      if (middlewareRewriteInterceptionContext === ROUTE_MISS_DOCUMENT_NAVIGATION) {
        return { documentNavigation: true, interceptionContext: null, previousNextUrl: null };
      }
      if (middlewareRewriteInterceptionContext !== null) {
        return (
          keptSource ?? {
            interceptionContext: middlewareRewriteInterceptionContext,
            previousNextUrl: currentSourceHref,
          }
        );
      }
      return {
        interceptionContext: null,
        previousNextUrl: null,
      };
    }
    case "traverse": {
      const previousNextUrl = readHistoryStatePreviousNextUrl(
        traverseHistoryState ?? window.history.state,
      );
      return {
        interceptionContext: resolveInterceptionContextFromPreviousNextUrl(
          previousNextUrl,
          __basePath,
        ),
        previousNextUrl,
      };
    }
    case "refresh": {
      const currentPreviousNextUrl = getBrowserRouterState().previousNextUrl;
      return {
        interceptionContext: resolveInterceptionContextFromPreviousNextUrl(
          currentPreviousNextUrl,
          __basePath,
        ),
        previousNextUrl: currentPreviousNextUrl,
      };
    }
    default: {
      const _exhaustive: never = navigationKind;
      throw new Error("[vinext] Unknown navigation kind: " + String(_exhaustive));
    }
  }
}

// Dev-only callback invoked when DevRecoveryBoundary catches. The replaced
// subtree means NavigationCommitSignal's useLayoutEffect never fires, so the
// URL update for the in-flight navigation would otherwise be lost. Force-drain
// the queued pre-paint effect for this renderId so the URL still moves to the
// navigation target, the dev overlay shows which URL is broken, and HMR's
// rsc:update fetches the right payload after the bug is fixed.
function handleDevRecoveryBoundaryCatch(resetKey: number): void {
  // React's onCaughtError option already routes the error to the dev overlay.
  // Our job here is purely to drive the URL update for the in-flight
  // navigation that this failed render belonged to.
  browserNavigationController.drainPrePaintEffects(resetKey);
}

function isMpaNavigationState(
  value: AppRouterState | Promise<AppRouterState> | MpaNavigationState,
): value is MpaNavigationState {
  return (
    value !== null &&
    typeof value === "object" &&
    "kind" in value &&
    value.kind === "mpa-navigation"
  );
}

function performMpaNavigation(href: string, historyUpdateMode: HistoryUpdateMode): void {
  // Match Next's MPA path by suspending forever, but delay the actual location
  // mutation just enough for the old tree to commit the pending transition
  // signal before unload.
  mpaNavigationScheduler.navigate(window, href, historyUpdateMode);
}

function AppRouterRedirectBridge({ children }: { children?: React.ReactNode }) {
  const router = useRouter();

  useEffect(() => {
    const handleUnhandledRedirect = (event: ErrorEvent | PromiseRejectionEvent): void => {
      const error = "reason" in event ? event.reason : event.error;
      if (!isRedirectError(error)) return;

      if ("handled" in error && error.handled === true) {
        event.preventDefault();
        return;
      }

      const result = decodeRedirectError(error.digest);
      if (!result) return;

      event.preventDefault();
      startTransition(() => {
        if (result.type === "push") {
          router.push(result.url);
        } else {
          router.replace(result.url);
        }
      });
    };

    window.addEventListener("error", handleUnhandledRedirect);
    window.addEventListener("unhandledrejection", handleUnhandledRedirect);

    return () => {
      window.removeEventListener("error", handleUnhandledRedirect);
      window.removeEventListener("unhandledrejection", handleUnhandledRedirect);
    };
  }, [router]);

  return children ?? null;
}

function decodeAppElementsPromise(payload: Promise<AppWireElements>): Promise<AppElements> {
  // Wrap in Promise.resolve() because createFromReadableStream() returns a
  // React Flight thenable whose .then() returns undefined (not a new Promise).
  // Without the wrap, chaining .then() produces undefined → use() crashes.
  return Promise.resolve(payload).then((elements) => AppElementsWire.decode(elements));
}

function BrowserRoot({
  hydrationCachePublication,
  initialElements,
  initialNavigationSnapshot,
  skipInitialHistoryWrite,
}: {
  hydrationCachePublication: HydrationCachePublication;
  initialElements: Promise<AppElements>;
  initialNavigationSnapshot: ClientNavigationRenderSnapshot;
  /** The initial render belongs to another history entry than the current one. */
  skipInitialHistoryWrite: boolean;
}) {
  const resolvedElements = use(initialElements);
  // The slots the document rendered are refetched at the document's URL.
  const initialMetadata = AppElementsWire.readMetadata(
    bindAppElementsSlotRefreshPathAndSearch(
      resolvedElements,
      createSnapshotPathAndSearch(initialNavigationSnapshot),
    ),
  );
  const [treeStateValue, setTreeStateValue] = useState<
    AppRouterState | Promise<AppRouterState> | MpaNavigationState
  >(() => ({
    activeOperation: null,
    // Intentional Next.js parity: a hard reload starts a new browser
    // document without the prior in-memory router state. Hydrate
    // the new document on the zero sentinel and rely on the document-scoped
    // bfcache version gate to reject stale ids persisted by previous
    // documents.
    bfcacheIds: createInitialBfcacheIdMap(resolvedElements),
    elements: resolvedElements,
    interception: initialMetadata.interception,
    interceptionContext: initialMetadata.interceptionContext,
    layoutIds: initialMetadata.layoutIds,
    navigationSnapshot: initialNavigationSnapshot,
    previousNextUrl: null,
    renderId: 0,
    rootLayoutTreePath: initialMetadata.rootLayoutTreePath,
    routeId: initialMetadata.routeId,
    slotBindings: initialMetadata.slotBindings,
    visibleCommitVersion: 0,
  }));
  if (isMpaNavigationState(treeStateValue)) {
    performMpaNavigation(treeStateValue.href, treeStateValue.historyUpdateMode);
    throw unresolvedMpaNavigation;
  }
  const treeState = isRouterStatePromise(treeStateValue) ? use(treeStateValue) : treeStateValue;
  // Keep the latest router state in a ref so external callers (navigate(),
  // server actions, HMR) always read the current state. Safe: those readers
  // run from events/effects, never from React render itself.
  // Note: stateRef.current is written during render, not in an effect, to
  // avoid a stale-read window between commit and layout effects. This mirrors
  // the same render-phase ref update pattern used by Next.js's own router.
  const stateRef = useRef(treeState);
  // oxlint-disable-next-line react/refs -- navigation from child layout effects needs this render's state
  stateRef.current = treeState;
  // Written on commit only, so a bfcache restore never shows a render React
  // discarded.
  const committedStateRef = useRef(treeState);
  useLayoutEffect(() => {
    committedStateRef.current = treeState;
  }, [treeState]);

  // Bootstrap checked for a missed traversal before hydration started, but the
  // popstate listener only exists once the replay effect below runs, so a
  // Back/Forward press in between goes unheard too. Like Next.js's
  // checkedMissedTraversalBeforeHistoryWrite in HistoryUpdater's insertion
  // effect, check again at commit, before any layout effect, so the initial
  // render's history writes skip the traversed-to entry as they do after a
  // traversal before bootstrap. The router's traversal index is still the
  // activation entry's, which bootstrap wrote, so the initial tree is
  // remembered for that entry.
  const skipInitialHistoryWriteRef = useRef(skipInitialHistoryWrite);
  useInsertionEffect(() => {
    if (
      !checkedMissedTraversalBeforeReplay &&
      !skipInitialHistoryWriteRef.current &&
      hasMissedTraversal()
    ) {
      skipInitialHistoryWriteRef.current = true;
    }
  }, []);

  // Publish the stable ref object and dispatch during layout commit. This keeps
  // the module-level escape hatches aligned with React's committed tree without
  // performing module writes during render. The navigation runtime is registered
  // after hydrateRoot() returns; by then this layout effect has already run for
  // the hydration commit, so getBrowserRouterState() never observes a null ref.
  useLayoutEffect(() => {
    const setAppRouterStateValue = (value: AppRouterState | Promise<AppRouterState>) => {
      setTreeStateValue(value);
    };
    const detach = browserNavigationController.attachBrowserRouterState(
      setAppRouterStateValue,
      stateRef,
    );
    const setMpaNavigationState = (href: string, historyUpdateMode: HistoryUpdateMode) => {
      // Next.js reaches the MPA state through the navigation's transition, so
      // only transitions suspend; a default-priority update would freeze every
      // other update in the app until unload.
      startTransition(() => {
        setTreeStateValue({
          href,
          historyUpdateMode,
          kind: "mpa-navigation",
        });
      });
    };
    const currentMpaNavigationTree = {
      enter: setMpaNavigationState,
      restore() {
        setTreeStateValue((current) =>
          isMpaNavigationState(current) ? committedStateRef.current : current,
        );
      },
    };
    mpaNavigationTree = currentMpaNavigationTree;
    registerNavigationRuntimeFunctions({
      navigateExternal: (href, historyUpdateMode) => {
        // An external or document navigation is an ACTION_NAVIGATE in
        // Next.js too: it discards the action in flight before its MPA state,
        // which commits in a transition, so the action can't apply its tree
        // or redirect over it.
        preemptServerActionInFlight();
        setMpaNavigationState(href, historyUpdateMode);
        return waitForMpaNavigationRestore();
      },
    });
    browserRouterStateHasEverCommitted = true;
    hydrationCachePublication.commit();
    return () => {
      hydrationCachePublication.invalidate();
      if (mpaNavigationTree === currentMpaNavigationTree) {
        mpaNavigationTree = null;
      }
      registerNavigationRuntimeFunctions({ navigateExternal: undefined });
      detach();
      setMountedSlotsHeader(null);
    };
  }, [hydrationCachePublication, setTreeStateValue]);

  // Next.js replays a missed traversal synchronously from the Router's effect,
  // after its popstate listener exists and after descendant effects ran. A
  // history write those effects make lands first and turns the replay off; a
  // navigation or history write they queue in a microtask lands after it.
  //
  // The popstate listener is added here too, as Next.js adds it in the same
  // effect: listeners that layouts and pages add in their own effects during
  // hydration run first, while the page being left is still mounted.
  useEffect(() => {
    const onPopState = (event: PopStateEvent) => handleAppRouterPopstate?.(event.state);
    window.addEventListener("popstate", onPopState);

    if (!checkedMissedTraversalBeforeReplay) {
      checkedMissedTraversalBeforeReplay = true;
      if (hasMissedTraversal()) {
        // React rejects the snapshot restore's flushSync inside a passive
        // effect. A missed traversal lands on an entry this document never
        // rendered, and tree snapshots are kept per document, so there is no
        // snapshot to restore: the replay goes straight to the RSC traversal,
        // synchronously, like Next.js's.
        handleAppRouterPopstate?.(window.history.state, false);
      } else if (skipInitialHistoryWriteRef.current) {
        // A history write during hydration turned the replay off, so the
        // router stays on the entry the browser is on: adopt its traversal
        // index, which the initial render didn't, so later router writes keep
        // it.
        historyController.commitTraversalIndexFromHistoryState(window.history.state);
      }
    }
    // The last missed-traversal check has run.
    stopTrackingRawHistoryEntries();

    return () => {
      window.removeEventListener("popstate", onPopState);
    };
  }, []);

  // Next.js publishes its deploy-test hydration marker from a passive effect in
  // app-index's Root wrapper. Keep the same timing: route client effects have
  // committed, so callers that mutate the document after __NEXT_HYDRATED_CB
  // cannot race the initial hydration pass.
  useEffect(() => {
    hydrationCachePublication.complete();
    const hydratedAt = performance.now();
    window.__VINEXT_HYDRATED_AT = hydratedAt;
    window.__NEXT_HYDRATED = true;
    window.__NEXT_HYDRATED_AT = hydratedAt;
    window.__NEXT_HYDRATED_CB?.();
  }, [hydrationCachePublication]);

  // This effect snapshots treeState against the controller's current traversal
  // index but only depends on treeState (skipInitialHistoryWriteRef is settled
  // before the first layout effect and only read for the initial render). The
  // ordering works because the traversal-index commit runs inside the
  // navigation commit effect (before setTreeStateValue fires), so
  // the index is already current when this layout effect runs for the new
  // treeState. If the commit ordering ever changes, the snapshot index may not
  // match the traversed history entry, causing resolveRestore to read the wrong
  // index on back.
  //
  // After a missed traversal the current entry is the traversed-to one, so the
  // initial render keeps its tree snapshot id off it, like its other history
  // writes (see writeHydratedHistoryMetadata below).
  useLayoutEffect(() => {
    historyController.rememberHistoryStateSnapshot(treeState, {
      writeHistoryState: treeState.renderId !== 0 || !skipInitialHistoryWriteRef.current,
    });
  }, [treeState]);

  useEffect(() => {
    setWindowNextInternalSourcePage(AppElementsWire.readMetadata(treeState.elements).sourcePage);
  }, [treeState.elements]);

  useLayoutEffect(() => {
    const previousMountedSlotsHeader = getMountedSlotsHeader();
    const nextMountedSlotsHeader = getMountedSlotIdsHeader(stateRef.current.elements);
    setMountedSlotsHeader(nextMountedSlotsHeader);
    removeStylesheetLinksCoveredByInlineCss();
    if (previousMountedSlotsHeader === nextMountedSlotsHeader) {
      return;
    }
    const pingTimer = window.setTimeout(() => {
      getNavigationRuntime()?.functions.pingVisibleLinks?.();
    }, 0);
    return () => {
      window.clearTimeout(pingTimer);
    };
  }, [treeState.elements]);

  useLayoutEffect(() => {
    if (treeState.renderId !== 0 || skipInitialHistoryWriteRef.current) {
      return;
    }

    historyController.writeHydratedHistoryMetadata({
      activeSlotPaths: resolveActiveSlotPaths(treeState.slotBindings),
      bfcacheIds: treeState.bfcacheIds,
      previousNextUrl: treeState.previousNextUrl,
    });
  }, [treeState.bfcacheIds, treeState.previousNextUrl, treeState.renderId, treeState.slotBindings]);

  const routeTree = createElement(
    RedirectBoundary,
    null,
    createElement(
      NavigationCommitSignal,
      { renderId: treeState.renderId },
      createAppRouteTree({
        elements: treeState.elements,
        historyCommit: createElement(NavigationHistoryCommit, { renderId: treeState.renderId }),
        // Keyed on the committed route payload, like Next.js keys its
        // announcer on the committed router tree.
        routeAnnouncer: createElement(AppRouterAnnouncer, { tree: treeState.elements }),
        routeId: treeState.routeId,
      }),
    ),
  );
  const bfcacheSegmentIdentities = useMemo(
    () => createBfcacheSegmentIdentityMap({ elements: treeState.elements }),
    [treeState.elements],
  );
  const identityMapTree = createElement(
    BfcacheIdentityMapContext.Provider,
    { value: bfcacheSegmentIdentities },
    routeTree,
  );
  const bfcacheTree = BfcacheIdMapContext
    ? createElement(BfcacheIdMapContext.Provider, { value: treeState.bfcacheIds }, identityMapTree)
    : identityMapTree;
  const redirectedTree = createElement(AppRouterRedirectBridge, null, bfcacheTree);
  const innerTree = AppRouterContext
    ? createElement(AppRouterContext.Provider, { value: appRouterInstance }, redirectedTree)
    : redirectedTree;

  // In dev, wrap the route tree in a top-level recovery boundary. A render
  // error (e.g. a slot's RSC reference rejects) is caught here instead of
  // tearing down BrowserRoot, so HMR can dispatch the next payload —
  // identified by an incremented renderId, which doubles as the boundary's
  // reset key — without a full page reload. The dev overlay (a separate
  // React root) shows the error itself.
  //
  // onCatch drains the pending pre-paint effect for the failed render so
  // the URL update bound to that navigation still runs. Without this, a
  // soft-nav whose target throws would leave the browser on the previous
  // URL, hiding which route is broken and mis-targeting the next HMR
  // payload (which fetches RSC for window.location.pathname).
  //
  // This file is .ts, not .tsx — children are passed positionally to satisfy
  // both the createElement overload and eslint's no-children-prop rule.
  const committedTree = import.meta.env.DEV
    ? createElement(
        DevRecoveryBoundary,
        {
          isImplicitRootErrorBoundary: true,
          resetKey: treeState.renderId,
          onCatch: handleDevRecoveryBoundaryCatch,
        },
        innerTree,
      )
    : innerTree;

  const scrollScopedTree = createElement(
    AppRouterScrollCommitProvider,
    { commitId: treeState.renderId },
    committedTree,
  );
  const rootErrorTree = createElement(GlobalErrorBoundary, {
    fallback: DEFAULT_GLOBAL_ERROR_COMPONENT,
    // oxlint-disable-next-line react/no-children-prop -- This generated browser entry is TypeScript, not TSX.
    children: scrollScopedTree,
  });

  const ClientNavigationRenderContext = getClientNavigationRenderContext();
  if (!ClientNavigationRenderContext) {
    return rootErrorTree;
  }

  return createElement(
    ClientNavigationRenderContext.Provider,
    { value: treeState.navigationSnapshot },
    rootErrorTree,
  );
}

function restoreHydrationNavigationContext(
  pathname: string,
  searchParams: SearchParamInput,
  params: Record<string, string | string[]>,
): void {
  setNavigationContext({
    pathname,
    searchParams: new URLSearchParams(searchParams),
    params,
  });
}

function restoreEmbeddedHydrationNavigationContext(
  pathname: string,
  searchParams: SearchParamInput,
  params: Record<string, string | string[]>,
  searchParamsFromBrowser: boolean,
): void {
  restoreHydrationNavigationContext(
    pathname,
    searchParamsFromBrowser ? readHydrationDocumentLocation().search : searchParams,
    params,
  );
}

/**
 * The URL the document was rendered for: the entry it was activated on while
 * a Back/Forward the router has not heard yet moved the browser off it.
 */
function readHydrationDocumentLocation(): URL {
  return new URL(readMissedTraversalActivationHref() ?? window.location.href);
}

/**
 * The path and query SSR rendered, from the navigation payload the document
 * embeds: the effective query, which a rewrite may have changed, or the
 * browser URL's when a stored document leaves the query out.
 */
function getHydrationRenderedPathAndSearch(): string | null {
  const context = getNavigationContext();
  if (!context) return null;
  const search = context.searchParams.toString();
  return search ? `${context.pathname}?${search}` : context.pathname;
}

/**
 * A render that turns dynamic after the head sends its client pages' query
 * later in the document (see `app-ssr-entry.ts`), possibly after bootstrap, so
 * the hydration snapshot reads it when a client page first renders.
 */
function withLateRenderedSearch(
  snapshot: ClientNavigationRenderSnapshot,
  rsc: NavigationRuntimeRscBootstrap | undefined,
): ClientNavigationRenderSnapshot {
  if (!rsc) return snapshot;
  const headRenderedSearch = snapshot.renderedSearch;
  return Object.defineProperty(snapshot, "renderedSearch", {
    configurable: true,
    enumerable: true,
    get: () => rsc.renderedSearch ?? headRenderedSearch,
  });
}

/** Carry the rendered query over to a snapshot of the same URL. */
function withRenderedSearchOf(
  snapshot: ClientNavigationRenderSnapshot,
  source: ClientNavigationRenderSnapshot,
): ClientNavigationRenderSnapshot {
  return source.renderedSearch === undefined
    ? snapshot
    : { ...snapshot, renderedSearch: source.renderedSearch };
}

function restorePopstateScrollPosition(
  state: unknown,
  options?: {
    shouldContinue?: () => boolean;
  },
): void {
  const shouldContinue = options?.shouldContinue ?? (() => true);
  if (!shouldContinue()) return;

  if (!(state && typeof state === "object" && "__vinext_scrollY" in state)) {
    if (window.location.hash) {
      scrollToHashTargetOnNextFrame(window.location.hash);
    }
    return;
  }

  const y = Number(state.__vinext_scrollY);
  const x = "__vinext_scrollX" in state ? Number(state.__vinext_scrollX) : 0;

  retryScrollTo(x, y, { minFrames: 1, shouldContinue });
}

function isSameAppRoutePopstateTarget(href: string): boolean {
  if (!hasBrowserRouterState()) return false;

  const target = new URL(href, window.location.origin);
  const routerState = getBrowserRouterState();

  return (
    createBasePathStrippedPathAndSearch(target, __basePath) ===
    createSnapshotPathAndSearch(routerState.navigationSnapshot)
  );
}

// Set on pagehide so the RSC navigation catch block can distinguish expected
// fetch aborts (triggered by the unload itself) from real errors worth logging.
let isPageUnloading = false;

const RSC_RELOAD_KEY = "__vinext_rsc_initial_reload__";

// sessionStorage can throw SecurityError in strict-mode iframes, storage-
// disabled browsers, and some Safari private-browsing configurations. Wrap
// every access so a recovery path for one error does not crash hydration.
function readReloadFlag(): string | null {
  try {
    return sessionStorage.getItem(RSC_RELOAD_KEY);
  } catch {
    return null;
  }
}
function writeReloadFlag(path: string): void {
  try {
    sessionStorage.setItem(RSC_RELOAD_KEY, path);
  } catch {
    // sessionStorage is unavailable (privacy mode, quota): skip the flag.
  }
}
function clearReloadFlag(): void {
  try {
    sessionStorage.removeItem(RSC_RELOAD_KEY);
  } catch {
    // sessionStorage is unavailable (privacy mode, quota): skip the flag.
  }
}

// A non-ok or wrong-content-type RSC response during initial hydration means
// the server cannot deliver a valid RSC payload for this URL. Parsing the
// response as RSC causes an opaque parse failure. On the first attempt,
// reload once so the server has a chance to render the correct error page
// as HTML. On the second attempt (detected via the sessionStorage flag), the
// endpoint is persistently broken. Returns null so main() aborts the
// hydration bootstrap without registering RSC navigation globals —
// including during the brief window between reload() firing and the page
// actually unloading — so external probes never see a half-hydrated page.
function recoverFromBadInitialRscResponse(reason: string): null {
  const currentPath = window.location.pathname + window.location.search;
  if (readReloadFlag() === currentPath) {
    clearReloadFlag();
    console.error(
      `[vinext] Initial RSC fetch ${reason} after reload; aborting hydration. ` +
        "Server-rendered HTML remains visible; client components will not hydrate.",
    );
    return null;
  }
  writeReloadFlag(currentPath);
  // Verify the write persisted. In storage-denied environments (strict-mode
  // iframes, locked-down enterprise policies), every getItem returns null and
  // every setItem silently no-ops, so the reload-loop guard cannot survive
  // the reload — the page would loop forever. Abort instead so the user at
  // least sees the server-rendered HTML.
  if (readReloadFlag() !== currentPath) {
    console.error(
      `[vinext] Initial RSC fetch ${reason}; sessionStorage unavailable so the ` +
        "reload-loop guard cannot persist — aborting hydration. " +
        "Server-rendered HTML remains visible; client components will not hydrate.",
    );
    return null;
  }
  // One-shot diagnostic so a production reload is traceable. Only fires once
  // per broken path thanks to the sessionStorage flag above; not noisy.
  console.warn(
    `[vinext] Initial RSC fetch ${reason}; reloading once to let the server render the HTML error page`,
  );
  window.location.reload();
  return null;
}

async function readInitialRscStream(): Promise<ReadableStream<Uint8Array> | null> {
  const vinext = getVinextBrowserGlobal();
  const runtimeRsc = getNavigationRuntime()?.bootstrap.rsc;

  if (runtimeRsc || vinext.__VINEXT_RSC_CHUNKS__ || vinext.__VINEXT_RSC_DONE__) {
    // Reaching the embedded-RSC branch means the server successfully rendered
    // the page — any prior reload flag for this path is stale and must be
    // cleared so a future failure gets its own fresh recovery attempt.
    clearReloadFlag();
    clearHardNavigationLoopGuard();

    if (runtimeRsc) {
      applyRuntimeRscBootstrap(runtimeRsc);
      if (runtimeRsc.done) {
        registerNavigationRuntimeBootstrap({ rsc: undefined });
        return chunksToReadableStream(runtimeRsc.rsc);
      }
      // The progressive stream must capture this bootstrap object before any
      // cleanup clears it from the runtime.
      return createProgressiveRscStream();
    }

    if (vinext.__VINEXT_RSC_PARAMS__) {
      applyClientParams(vinext.__VINEXT_RSC_PARAMS__);
    }

    return createProgressiveRscStream();
  }

  const documentLocation = readHydrationDocumentLocation();
  const rscHeaders = createRscRequestHeaders();
  const rscResponse = await fetch(
    await createRscRequestUrl(documentLocation.pathname + documentLocation.search, rscHeaders),
    { credentials: "include", headers: rscHeaders },
  );

  if (!rscResponse.ok) {
    return recoverFromBadInitialRscResponse(`returned ${rscResponse.status}`);
  }
  // Guard against proxies/CDNs that return 200 with a rewritten Content-Type
  // (e.g. text/html instead of text/x-component). Such responses cannot be
  // parsed as RSC and would throw the same opaque parse error this fallback
  // exists to prevent.
  const contentType = rscResponse.headers.get("content-type") ?? "";
  if (!contentType.startsWith(VINEXT_RSC_CONTENT_TYPE)) {
    return recoverFromBadInitialRscResponse(
      `returned non-RSC content-type "${contentType || "(missing)"}"`,
    );
  }
  // Missing body (e.g. 204 No Content, or an edge worker that returned ok
  // headers without piping the stream) fails the same way downstream.
  // Matches Next.js' `!res.body` branch in fetch-server-response.ts.
  if (!rscResponse.body) {
    return recoverFromBadInitialRscResponse("returned empty body");
  }
  // Successful RSC response clears the guard so a subsequent reload of the
  // same path after a transient failure still gets one recovery attempt.
  clearReloadFlag();
  clearHardNavigationLoopGuard();
  setClientRscCompatibilityId(rscResponse.headers.get(VINEXT_RSC_COMPATIBILITY_ID_HEADER));

  // Ignore malformed param headers and continue with hydration. The original
  // try/catch also swallowed errors from applyClientParams; preserve that.
  const parsedParams = parseEncodedParamsHeader(rscResponse.headers.get(VINEXT_PARAMS_HEADER));
  const params: Record<string, string | string[]> = parsedParams ?? {};
  if (parsedParams) {
    try {
      applyClientParams(parsedParams);
    } catch {
      // Ignore — matches the previous combined try/catch behavior.
    }
  }

  // Like the embedded payload, carry the query the server rendered, which a
  // rewrite may have changed, under the public pathname.
  const rendered = resolveFetchedHydrationLocation(
    parseRenderedPathAndSearchHeader(
      rscResponse.headers.get(VINEXT_RENDERED_PATH_AND_SEARCH_HEADER),
    ),
    documentLocation,
  );
  restoreHydrationNavigationContext(rendered.pathname, rendered.search, params);

  return rscResponse.body;
}

function applyRuntimeRscBootstrap(rsc: NavigationRuntimeRscBootstrap): void {
  setClientRscCompatibilityId(rsc.compatibilityId);
  const params = rsc.params ?? {};
  if (rsc.params) {
    applyClientParams(rsc.params);
  }
  if (rsc.nav) {
    restoreEmbeddedHydrationNavigationContext(
      rsc.nav.pathname,
      rsc.nav.searchParams,
      params,
      rsc.searchParamsFromBrowser === true,
    );
  }
}

/**
 * A URL-only navigation (a hash change, a raw history.pushState/replaceState,
 * a same-route traversal) discards the Server Action in flight, as Next.js'
 * ACTION_NAVIGATE / ACTION_RESTORE do: its result is no longer applied. It
 * leaves the navigation id alone, so a navigation whose state was dispatched
 * but not committed keeps its own history write.
 */
function preemptServerActionInFlight(): void {
  serverActionQueue.discardInFlight();
}

function registerServerActionCallback(): void {
  setServerCallback((id, args) => {
    const releaseCacheInvalidationGuard = historyController.beginCacheInvalidationGuard();
    // Like Next.js' router action queue, an action starts once every earlier
    // action and any pending navigation settled, from the state they left.
    return serverActionQueue
      .run((queue) => {
        const actionInitiation = createActionInitiationSnapshot(queue);
        // Like Next.js' needsRefresh: a discarded action that revalidated
        // refreshes the page left showing, once the queue is idle.
        const scheduleRefreshIfDiscarded = (revalidation: ServerActionRevalidationKind) => {
          if (queue.isDiscarded() && shouldScheduleRefreshForDiscardedServerAction(revalidation)) {
            serverActionQueue.scheduleRefresh();
          }
        };
        return loadServerActionClient!().then(({ invokeClientServerAction }) =>
          invokeClientServerAction(id, args, actionInitiation, {
            basePath: __basePath,
            clearClientNavigationCaches,
            clearDynamicClientNavigationCaches,
            clientRscCompatibilityId,
            commitSameUrlNavigatePayload,
            navigationPlanner,
            onOutcomeDropped: scheduleRefreshIfDiscarded,
            onRouterStateReady: queue.release,
            performHardNavigation: (url, historyMode, revalidation = "none") => {
              // A discarded action's outcome is not applied, a document load
              // included.
              if (queue.isDiscarded()) {
                scheduleRefreshIfDiscarded(revalidation);
                return;
              }
              browserNavigationController.performHardNavigation(url, historyMode);
            },
            renderRedirectPayload(elements, target, actionInitiation, revalidation) {
              // Action redirects bypass navigateClientSide. Reset the previous
              // link's pending indicator when this action still owns navigation;
              // a stale action must not clear a newer link's pending state.
              if (
                browserNavigationController.isCurrentNavigation(actionInitiation.navigationId) &&
                !queue.isDiscarded()
              ) {
                getNavigationRuntime()?.functions.notifyLinkNavigationStart?.();
              }
              const hashIdx = target.href.indexOf("#");
              const hash = hashIdx !== -1 ? target.href.slice(hashIdx) : "";
              const actionScrollIntent = beginAppRouterScrollIntent(hash || null);
              if (target.type === "push") saveScrollPosition();
              // The redirect's render intercepts from the context the action
              // sent, like a navigation's, and fetches the source page beneath
              // it when the current state doesn't show that page.
              let payload = Promise.resolve(elements);
              // The caller rejects with the redirect error right away, but
              // the action keeps the head of the queue until the redirect's
              // state is dispatched: the next action runs against it.
              let releaseQueue!: () => void;
              queue.hold(
                new Promise<void>((resolve) => {
                  releaseQueue = resolve;
                }),
              );
              const sourcePageRefreshes = resolveUnheldSourcePageRefreshes(
                elements,
                new URL(target.href, window.location.href),
                actionInitiation.routerState.previousNextUrl,
              );
              if (sourcePageRefreshes.length > 0) {
                const sourcePageHandle = serverActionSupplementalRefreshCoordinator.begin({
                  activeNavigationId: browserNavigationController.getActiveNavigationId(),
                  startedNavigationId: actionInitiation.navigationId,
                });
                payload = supplyUnheldSourcePages(
                  payload,
                  sourcePageRefreshes,
                  sourcePageHandle.signal,
                )
                  .finally(() => sourcePageHandle.finish())
                  .then(requireCompleteSupplementalRefresh);
              }
              void renderNavigationPayload({
                actionType: target.type === "push" ? "navigate" : "replace",
                historyUpdateMode: target.type === "push" ? "push" : "replace",
                navigationInitiationState: actionInitiation.routerState,
                navigationSnapshot: createClientNavigationRenderSnapshot(
                  target.href,
                  actionInitiation.routerState.navigationSnapshot.params,
                  target.renderedPathAndSearch,
                ),
                navId: actionInitiation.navigationId,
                operationLane: resolveServerActionOperationLane(revalidation),
                params: {},
                payload,
                payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
                pendingRouterState: null,
                // The action, and so its redirect's render, sent the context of
                // the state it began in. Like Next.js, the redirect's entry keeps
                // it when that render intercepted; any other render clears it.
                previousNextUrl: actionInitiation.routerState.previousNextUrl,
                scrollIntent: actionScrollIntent,
                targetHref: target.href,
                isDiscarded: queue.isDiscarded,
                // Approved against, and applied to, the state the previous
                // queued action dispatched, which this action started from.
                serverActionRedirect: true,
                onVisibleCommitDispatched: releaseQueue,
              })
                .then((outcome) => {
                  if (outcome === "no-commit") scheduleRefreshIfDiscarded(revalidation);
                })
                .catch(() => {
                  // A newer navigation aborts the source page's fetch, and owns
                  // the document now. A URL-only navigation discarded the
                  // action: nothing loads, but its revalidation still refreshes.
                  if (queue.isDiscarded()) {
                    scheduleRefreshIfDiscarded(revalidation);
                  } else if (
                    browserNavigationController.isCurrentNavigation(actionInitiation.navigationId)
                  ) {
                    browserNavigationController.performHardNavigation(target.href);
                  }
                })
                .finally(releaseQueue);
            },
            syncCurrentHistoryState: (previousNextUrl, bfcacheIds) => {
              // The state the action used isn't committed yet (the current
              // entry can still be the page a navigation leaves); its own
              // commit writes its metadata.
              if (actionInitiation.uncommitted) return;
              historyController.syncCurrentHistoryStatePreviousNextUrl(previousNextUrl, bfcacheIds);
            },
            syncServerActionHttpFallbackHead,
          }),
        );
      })
      .finally(releaseCacheInvalidationGuard);
  });
}

// Reports the errors that only the HTML render threw, as Next.js's
// ReplaySsrOnlyErrors does, once the client-rendered error document commits.
function ReplayInitialDevServerErrors({ report }: { report: () => void }): null {
  useEffect(report, [report]);
  return null;
}

async function main(): Promise<void> {
  if (!claimInitialAppRouterBootstrap()) return;

  let devErrorOverlay: DevErrorOverlayModule | null = null;
  if (import.meta.env.DEV) {
    devErrorOverlay = await import("../client/dev-error-overlay.js");
    devErrorOverlay.installDevErrorOverlay();
    // Before any other startup work and before hydration, as Next.js's
    // app-dev-overlay-setup runs first: startup work can log through
    // console.error (a failed route manifest load), and React reports an
    // attribute-only hydration mismatch through console.error alone.
    devErrorOverlay.interceptDevConsoleErrors();
    devErrorOverlay.installViteHmrErrorHandler(import.meta.hot);
    // Rendering the error document clears the body the overlay mounts in, so
    // the document's root reports them once it commits.
    if (document.documentElement.id !== "__next_error__") {
      devErrorOverlay.reportInitialDevServerErrors();
    }
  }

  // Fetch the RouteManifest chunk alongside bootstrap and hydration rather than
  // in the entry chunk. Navigations and prefetches wait for it before reading it.
  void loadNavigationRuntimeRouteManifest();

  if (hasServerActions) registerServerActionCallback();
  installAppNavigationFailureListeners();
  if (HAS_CLIENT_REWRITES) await preloadHybridClientRouteOwner();

  const initialRscBootstrap = getNavigationRuntime()?.bootstrap.rsc;
  const rscStream = await readInitialRscStream();
  // null signals that readInitialRscStream aborted hydration — either because
  // a reload is in flight (first-attempt recovery) or the endpoint is
  // persistently broken (post-reload). Bootstrap is a separate synchronous
  // helper so the null-branch structurally cannot reach any RSC bootstrap
  // global assignment, even if a future refactor interposes async work here.
  // The recovery path reloads the document, which resets the "starting" claim;
  // this module instance is intentionally not eligible to retry bootstrap.
  if (rscStream === null) return;
  bootstrapHydration(rscStream, devErrorOverlay, initialRscBootstrap);
}

function bootstrapHydration(
  rscStream: ReadableStream<Uint8Array>,
  devErrorOverlay: DevErrorOverlayModule | null,
  initialRscBootstrap: NavigationRuntimeRscBootstrap | undefined,
): void {
  const hydrationCachePublication = createHydrationCachePublication();
  const cacheGeneration = clientNavigationCacheGeneration;
  const [reactBranch, cacheBranch] = rscStream.tee();
  // Like Next.js's checkedMissedTraversalBeforeHistoryWrite, checked once
  // before the first history write. When Back/Forward moved the browser off
  // the document's entry unheard, the document still renders the entry it was
  // activated on: describe the render by that entry's URL, and leave the
  // current entry's state alone until the traversal is replayed.
  const missedTraversalActivationHref = readMissedTraversalActivationHref();
  const skipInitialHistoryWrite = missedTraversalActivationHref !== null;
  const initialNavigationSnapshot = withLateRenderedSearch(
    createClientNavigationRenderSnapshot(
      missedTraversalActivationHref ?? window.location.href,
      latestClientParams,
      getHydrationRenderedPathAndSearch(),
    ),
    initialRscBootstrap,
  );
  const initialPathAndSearch = createSnapshotPathAndSearch(initialNavigationSnapshot);
  const root = decodeAppElementsPromise(
    createFromReadableStream<AppWireElements>(reactBranch),
  ).then((elements) => {
    if (IS_STATIC_EXPORT) {
      clientDeploymentVersion =
        AppElementsWire.readMetadata(elements).artifactCompatibility.deploymentVersion;
    }
    bindAppElementsRenderedSearch(elements, initialNavigationSnapshot);
    // Set before hydration commits, so router.prefetch calls from hydration
    // effects send the initial route's router state.
    initialPrefetchRouterState = {
      pathAndSearch: initialPathAndSearch,
      routeId: AppElementsWire.readMetadata(elements).routeId,
      routeMiss: isRouteMissRender(elements),
      sourceInterceptionContext: null,
      sourcePathname: null,
    };
    return elements;
  });
  const initialParams = initialNavigationSnapshot.params;
  const initialCacheBuffer = new Response(cacheBranch).arrayBuffer();
  void Promise.all([root, initialCacheBuffer])
    .then(async ([elements, buffer]) => {
      if (cacheGeneration !== clientNavigationCacheGeneration) return;
      const metadata = AppElementsWire.readMetadata(elements);
      if (!isCompleteAppPayloadMetadata(metadata)) return;
      const mountedSlotsHeader = getMountedSlotIdsHeader(elements);
      const headers = createRscRequestHeaders({ mountedSlotsHeader });
      const rscUrl = await createRscRequestUrl(initialPathAndSearch, headers);
      if (cacheGeneration !== clientNavigationCacheGeneration) return;
      const snapshot = {
        compatibilityIdHeader: clientRscCompatibilityId,
        buffer,
        contentType: VINEXT_RSC_CONTENT_TYPE,
        ...(initialRscBootstrap?.dynamicStaleTimeSeconds !== undefined
          ? { dynamicStaleTimeSeconds: initialRscBootstrap.dynamicStaleTimeSeconds }
          : {}),
        // The done-script's completed-render cacheLife claim; bounds this
        // visited-response entry exactly like the header does for RSC replies.
        ...(initialRscBootstrap?.staleTimeSeconds === undefined
          ? {}
          : {
              serverStaleTime: {
                kind: "resolved",
                seconds: initialRscBootstrap.staleTimeSeconds,
              },
            }),
        mountedSlotsHeader,
        paramsHeader: encodeURIComponent(JSON.stringify(initialParams)),
        renderedPathAndSearch: null,
        url: rscUrl,
      } satisfies CachedRscResponse;
      const fallbackTtlMs =
        initialRscBootstrap?.initialCacheKind === "static"
          ? PREFETCH_CACHE_TTL
          : DYNAMIC_NAVIGATION_CACHE_TTL;
      hydrationCachePublication.publish(() => {
        if (cacheGeneration !== clientNavigationCacheGeneration) return () => {};
        // Initial hydration seeds the visited/BFCache path, not Link's
        // prefetch cache; a later visible Link should still prefetch.
        return storeVisitedResponseSnapshot(
          rscUrl,
          metadata.interceptionContext,
          snapshot,
          initialParams,
          fallbackTtlMs,
          mountedSlotsHeader,
          elements,
          false,
          snapshot,
          initialRscBootstrap?.initialCacheKind === "static" ||
            metadata.interceptionContext !== null,
          true,
        );
      });
    })
    .catch(() => {});
  if (skipInitialHistoryWrite) {
    // The activation entry's traversal index is unknown here. Without one,
    // the initial tree is not remembered as the current entry's, which the
    // replayed traversal would otherwise restore.
    historyController.commitHistoryTraversalIndex(null);
  } else {
    historyController.writeBootstrapHistoryMetadata();
  }

  const reportUncaughtError = createOnUncaughtError({ coerceToError: import.meta.env.DEV });
  const onUncaughtError = (...args: Parameters<typeof reportUncaughtError>) => {
    hydrationCachePublication.fail();
    reportUncaughtError(...args);
  };
  const onRecoverableError = createProdOnRecoverableError(() => {
    hydrationCachePublication.fail();
  });
  const invalidateOnCaughtError = <T extends (...args: never[]) => void>(handler: T): T =>
    ((...args: Parameters<T>) => {
      hydrationCachePublication.fail();
      handler(...args);
    }) as T;
  const formState = consumeInitialFormState(getVinextBrowserGlobal());
  const hydrateRootOptions =
    import.meta.env.DEV && devErrorOverlay
      ? createVinextHydrateRootOptions({
          formState,
          onCaughtError: invalidateOnCaughtError(
            createDevOnCaughtError(
              devErrorOverlay.devOnCaughtError,
              onUncaughtError,
              devErrorOverlay.reportRootErrorBoundaryCatch,
            ),
          ),
          onUncaughtError,
        })
      : createVinextHydrateRootOptions({
          formState,
          onCaughtError: invalidateOnCaughtError(createProdOnCaughtError(onUncaughtError)),
          onRecoverableError,
          onUncaughtError,
        });
  const children = createElement(BrowserRoot, {
    hydrationCachePublication,
    initialElements: root,
    initialNavigationSnapshot,
    skipInitialHistoryWrite,
  });
  const errorShellStyles = document.querySelectorAll("style[data-vinext-error-shell-style]");
  if (document.documentElement.id === "__next_error__") {
    // Next.js client/app-index.tsx uses the document id alone to select CSR
    // after any failed App Router server render. The style marker only scopes
    // cleanup to vinext's shell-recovery placeholder styles.
    // There is no server-rendered form to hydrate in this client-render path;
    // reuse only the shared root error callbacks and related root options.
    const { formState: _inertFormState, ...createRootOptions } = hydrateRootOptions;
    for (const style of errorShellStyles) {
      style.remove();
    }
    startTransition(() => {
      const clientRoot = createRoot(document, createRootOptions);
      clientRoot.render(
        import.meta.env.DEV && devErrorOverlay
          ? createElement(
              Fragment,
              null,
              children,
              createElement(ReplayInitialDevServerErrors, {
                report: devErrorOverlay.reportInitialDevServerErrors,
              }),
            )
          : children,
      );
      window.__VINEXT_RSC_ROOT__ = clientRoot;
    });
  } else {
    window.__VINEXT_RSC_ROOT__ = hydrateRootInTransition({
      children,
      container: document,
      hydrateRoot,
      options: hydrateRootOptions,
      startTransition,
    });
  }
  markInitialAppRouterBootstrapHydrated();

  const navigationAbortCoordinator = createAppBrowserNavigationAbortCoordinator();

  const navigateRsc: NavigationRuntimeNavigate = async function navigateRsc(
    href: string,
    redirectDepth = 0,
    navigationKind: NavigationKind = "navigate",
    historyUpdateMode?: HistoryUpdateMode,
    previousNextUrlOverride?: string | null,
    programmaticTransition = false,
    traversalIntent?: HistoryTraversalIntent,
    scrollIntent?: AppRouterScrollIntent | null,
    visibleCommitMode: NavigationRuntimeVisibleCommitMode = "transition",
    initialBypassNavigationCache?: boolean,
    transitionTypes?: readonly string[],
  ): Promise<void> {
    serverActionSupplementalRefreshCoordinator.abortAll();
    const navigationAbortHandle = navigationAbortCoordinator.begin();
    let pendingRouterState: PendingBrowserRouterState | null = null;
    // Hoist navId above try so the catch and finally blocks can reference it.
    const navId = browserNavigationController.beginNavigation();
    const navigationCacheGeneration = clientNavigationCacheGeneration;
    serverActionQueue.markNavigationStart(navId);

    // Loop variables for inline redirect following. On a redirect, these are
    // updated and the loop continues without returning or re-entering navigateRsc,
    // so a single pendingRouterState spans all hops and isPending never flashes.
    let currentHref = href;
    let currentHistoryMode = historyUpdateMode;
    let currentPrevNextUrl = previousNextUrlOverride;
    let redirectCount = redirectDepth;
    let detachedNavigationCommits = false;
    // The optimistic shell this navigation committed, if any.
    let optimisticShellElements: AppElements | null = null;
    // The view transition types for this navigation's first visible commit.
    // Like Next.js, which tags the navigation once, they are handed to React
    // once: the first commit dispatch takes them when it runs, and later ones
    // (the authoritative payload replacing an optimistic shell, a recovery
    // publish) commit untyped. React queues a Transition's types on the root
    // and claims them all when it starts the next Transition commit, so they
    // still tag the first commit if React renders a later payload before the
    // first one commits.
    let uncommittedTransitionTypes = transitionTypes;
    const takeTransitionTypes = () => {
      const types = uncommittedTransitionTypes;
      uncommittedTransitionTypes = undefined;
      return types;
    };
    const keepOptimisticShellMetadata = (
      payload: Promise<AppElements> | AppElements,
    ): Promise<AppElements> | AppElements => {
      const shellElements = optimisticShellElements;
      if (shellElements === null) return payload;
      return payload instanceof Promise
        ? payload.then((elements) =>
            keepOptimisticStreamingMetadata(elements, shellElements, String(navId)),
          )
        : keepOptimisticStreamingMetadata(payload, shellElements, String(navId));
    };
    const activeTraversalIntent =
      navigationKind === "traverse"
        ? (traversalIntent ?? historyController.resolveTraversalIntent(window.history.state))
        : null;
    let startedHardNavigation = false;
    const performHardNavigationForScrollIntent = (
      targetHref: string,
      mode?: "assign" | "replace",
    ): boolean => {
      consumeAppRouterScrollIntent(scrollIntent ?? null);
      // Like Next.js's completeHardNavigation, only a push adds a history
      // entry; refresh, replace, and traversal load in place.
      const didNavigate = browserNavigationController.performHardNavigation(
        targetHref,
        mode ?? (currentHistoryMode === "push" ? "assign" : "replace"),
      );
      if (didNavigate) {
        startedHardNavigation = true;
        browserNavigationController.abandonPendingBrowserRouterState(pendingRouterState);
      } else {
        clearAppNavigationFailureTarget(targetHref);
      }
      return didNavigate;
    };
    // Traversal restores history-state ids before identity matching. Any
    // redirect hop that changes currentHref must null this before commit so
    // stale ids from the pre-redirect history entry cannot win.
    // Both restoredBfcacheIds and reuseCurrentBfcacheIds are snapshotted at
    // navigation-start. If the bfcache epoch changes or a server-action
    // guard is released before the async traverse resolves, these captured
    // values may be stale — consistent with the existing restoredBfcacheIds
    // pattern, and not a regression.
    let restoredBfcacheIds =
      navigationKind === "traverse"
        ? historyController.readCurrentBfcacheVersionHistoryIds(
            activeTraversalIntent?.historyState ?? window.history.state,
          )
        : null;
    const reuseCurrentBfcacheIds =
      navigationKind !== "traverse" ||
      (!historyController.isCacheInvalidationGuarded() &&
        historyController.isCurrentBfcacheVersion(
          activeTraversalIntent?.historyState ?? window.history.state,
        ));
    const releaseNavigationInFlight = trackAppRouterNavigationInFlight();
    // The route a learned template predicted for the URL being fetched, if
    // any, with the navigation params it read from the URL, and the store's
    // retirement epoch when it did.
    let prediction: {
      epoch: number;
      params: Readonly<Record<string, string | string[]>>;
      routeId: string;
      routeParamNames: readonly string[];
    } | null = null;
    // Like Next.js's HardRetry (an MPA fallback for a redirected, non-RSC,
    // other-build or failed response), which marks the predicted pattern too,
    // in case this document is restored from BFCache.
    const retireContradictedPrediction = (): void => {
      if (prediction !== null) {
        optimisticRouteTemplates.retire(prediction.routeId, prediction.epoch);
      }
    };
    try {
      const shouldUsePendingRouterState = programmaticTransition;
      if (hasBrowserRouterState()) {
        if (shouldUsePendingRouterState) {
          pendingRouterState = beginPendingBrowserRouterState();
        }
      } else {
        await waitForBrowserRouterStateReady();
        if (!browserNavigationController.isCurrentNavigation(navId)) return;

        if (shouldUsePendingRouterState) {
          // After the await this no longer runs inside the transition that
          // started the navigation: publish the pending state in one of its
          // own, tagged with the navigation's view transition types.
          startTransition(() => {
            addNavigationTransitionTypes(transitionTypes);
            pendingRouterState = beginPendingBrowserRouterState();
          });
        }
      }

      // Request-state resolution, optimistic shells and commit approval below
      // read the RouteManifest synchronously. It loads from its own chunk, so a
      // navigation that starts before it arrives waits for (or starts) that load.
      // Without it the navigation cannot be classified, so a failed load falls
      // back to a document navigation.
      const routeManifestLoad = loadNavigationRuntimeRouteManifest();
      if (routeManifestLoad !== null) {
        const routeManifestLoaded = await routeManifestLoad;
        if (!browserNavigationController.isCurrentNavigation(navId)) return;
        if (!routeManifestLoaded) {
          performHardNavigationForScrollIntent(currentHref);
          return;
        }
      }

      // Redirects and detached shells can change visible state before the
      // authoritative payload arrives. Keep every candidate in this navigation
      // anchored to the same pre-navigation identity base.
      const navigationInitiationState = getBrowserRouterState();
      const mountedSlotsHeader = getMountedSlotIdsHeader(navigationInitiationState.elements);
      // Only a push or replace names the layouts it holds, as only it keeps
      // them: a refresh re-renders every layout, as in Next.js.
      let mountedLayoutsHeader =
        navigationKind === "navigate"
          ? createMountedLayoutsHeader(
              navigationInitiationState.elements,
              navigationInitiationState.layoutIds,
            )
          : null;

      while (true) {
        prediction = null;
        const url = new URL(currentHref, window.location.origin);
        // A refresh requests the URL shown now, which a shallow history write
        // can have moved since the state's page was committed, and each
        // redirect hop requests the URL it was redirected to. The slots the
        // state's page rendered come from that request, as Next.js fills the
        // segments with no refresh URL of their own from its primary request
        // and only corrects the canonical URL on a redirect. Slots an earlier
        // page left keep the URL they were rendered at.
        // Ref: packages/next/src/client/components/render-tree.ts (RedirectRetry)
        const refreshInitiationState =
          navigationKind === "refresh"
            ? withShownUrlSlotBindings(navigationInitiationState, url, __basePath)
            : navigationInitiationState;
        const requestState = getRequestState(
          navigationKind,
          url.pathname,
          currentPrevNextUrl,
          activeTraversalIntent?.historyState,
        );
        if (requestState.documentNavigation === true) {
          performHardNavigationForScrollIntent(currentHref);
          return;
        }
        const requestInterceptionContext = requestState.interceptionContext;
        const requestPreviousNextUrl = requestState.previousNextUrl;
        const shouldSupplementVisibleBranches =
          navigationKind === "refresh" ||
          (navigationKind === "traverse" && !reuseCurrentBfcacheIds);
        const persistedRefreshInterceptions =
          navigationKind === "refresh"
            ? resolvePersistedRefreshInterceptions({
                basePath: __basePath,
                refreshUrl: url,
                requestInterceptionContext,
                routeManifest: getBrowserRouteManifest(),
                state: refreshInitiationState,
              })
            : [];
        // A traversal starts from another entry: the slots that entry kept,
        // each with the URL it was rendered at, come from its history state,
        // which a raw history write copies from the entry it was made on. The
        // slots the entry's page rendered come from the request for the URL
        // the traversal requests: the entry's own, or a redirect hop's.
        const traversalActiveSlotPaths =
          navigationKind === "traverse"
            ? resolveHistoryTraversalSlotPaths({
                basePath: __basePath,
                entryUrl: new URL(href, window.location.origin),
                historyState: activeTraversalIntent?.historyState,
                requestedUrl: url,
              })
            : null;
        const persistedSourcePageRefreshes = shouldSupplementVisibleBranches
          ? resolvePersistedSourcePageRefreshes({
              activeSlotPaths:
                navigationKind === "traverse" ? (traversalActiveSlotPaths ?? []) : undefined,
              basePath: __basePath,
              refreshUrl: url,
              state:
                navigationKind === "traverse"
                  ? { previousNextUrl: requestPreviousNextUrl, slotBindings: [] }
                  : refreshInitiationState,
            })
          : [];
        const hasSupplementalRefresh =
          persistedRefreshInterceptions.length > 0 || persistedSourcePageRefreshes.length > 0;
        if (navigationKind === "refresh") {
          historyController.syncCurrentHistoryStatePreviousNextUrl(
            requestPreviousNextUrl,
            getBrowserRouterState().bfcacheIds,
            resolveActiveSlotPaths(getBrowserRouterState().slotBindings),
          );
        }

        // Set this navigation as the pending pathname, overwriting any previous.
        // Pass navId so only this navigation (or a newer one) can clear it later.
        setPendingPathname(url.pathname, navId);

        // Next.js refetches page segments for same-page search changes even
        // when a visible Link prefetched the target. Search params are a page
        // input, so a cached full-route payload is not authoritative here.
        // Ref: packages/next/src/client/components/router-reducer/ppr-navigations.ts
        //
        // The planner owns the early-intent classification; hash-only changes are
        // already short-circuited before reaching this loop, so for a "navigate"
        // here the decision is always a flight navigation and only its
        // cache-bypass bit is consumed.
        const usesInitialNavigationCachePolicy =
          navigationKind === "navigate" &&
          currentHref === href &&
          redirectCount === redirectDepth &&
          initialBypassNavigationCache !== undefined;
        const earlyIntentDecision =
          navigationKind === "navigate" && !usesInitialNavigationCachePolicy
            ? navigationPlanner.classifyEarlyNavigationIntent({
                basePath: __basePath,
                currentUrlSpace: "appRelativeSnapshot",
                currentHref: clientNavigationSnapshotHref(
                  navigationInitiationState.navigationSnapshot,
                ),
                // This loop only consumes the flight-navigation cache policy;
                // hash-only intents already return before a request is queued.
                mode: "push",
                scroll: false,
                targetHref: url.href,
              })
            : null;
        const shouldBypassNavigationCache = usesInitialNavigationCachePolicy
          ? initialBypassNavigationCache
          : earlyIntentDecision?.kind === "flightNavigation" &&
            earlyIntentDecision.bypassNavigationCache;
        const requestHeaders = createRscRequestHeaders({
          fetchPriority: "auto",
          interceptionContext: requestInterceptionContext,
          mountedSlotsHeader,
          routerState: {
            pathAndSearch: createSnapshotPathAndSearch(
              navigationInitiationState.navigationSnapshot,
            ),
            routeId: navigationInitiationState.routeId,
          },
        });
        const rewrittenNavigationHref =
          navigationKind === "navigate" && HAS_CLIENT_REWRITES
            ? resolveLoadedHybridClientRewriteHref(currentHref, __basePath)
            : null;
        const targetPathAndSearch = formatRscRequestPath(url);
        const additionalPrefetchPathAndSearch =
          rewrittenNavigationHref && rewrittenNavigationHref !== currentHref
            ? [rewrittenNavigationHref]
            : [];
        // A settled prefetch is already indexed by its rendered path/search, so
        // peek before recomputing the async RSC cache-busting digest. Ownership
        // transfers only if the reuse planner chooses the prefetch; a visited
        // response hit must leave it available to visible Links after back-nav.
        const settledPrefetchedResponse = peekSettledPrefetchResponseForNavigation({
          additionalRscUrls: additionalPrefetchPathAndSearch,
          bypassNavigationCache: shouldBypassNavigationCache,
          interceptionContext: requestInterceptionContext,
          mountedSlotsHeader,
          navigationKind,
          targetPathAndSearch,
        });
        const rscUrl = settledPrefetchedResponse
          ? resolvePrefetchNavigationResponseUrl({
              additionalRscUrls: additionalPrefetchPathAndSearch,
              origin: window.location.origin,
              responseUrl: settledPrefetchedResponse.url,
              visibleRscUrl: targetPathAndSearch,
            })
          : await createRscRequestUrl(targetPathAndSearch, requestHeaders);
        const additionalPrefetchRscUrls = settledPrefetchedResponse
          ? additionalPrefetchPathAndSearch
          : await Promise.all(
              additionalPrefetchPathAndSearch.map((href) =>
                createRscRequestUrl(href, requestHeaders),
              ),
            );
        const visitedResponseCandidate = shouldBypassNavigationCache
          ? {
              cacheKey: AppElementsWire.encodeCacheKey(rscUrl, requestInterceptionContext),
              entry: null,
              facts: {
                candidate: "missing",
                navigationKind,
              } satisfies Extract<VisitedResponseCacheCandidateFacts, { candidate: "missing" }>,
            }
          : readVisitedResponseCacheCandidate(
              rscUrl,
              requestInterceptionContext,
              mountedSlotsHeader,
              navigationKind,
              requestPreviousNextUrl,
            );
        const visitedResponseDecision = navigationPlanner.classifyVisitedResponseCacheCandidate(
          visitedResponseCandidate.facts,
        );
        const cachedRoute = applyVisitedResponseCacheCandidateDecision(
          visitedResponseCandidate,
          visitedResponseDecision,
        );
        const visitedResponse: NavigationReuseFacts["visitedResponse"] =
          cachedRoute === null ? { status: "unavailable" } : { status: "available" };
        const prefetchProbeDecision = navigationPlanner.classifyNavigationPrefetchProbe({
          bypassNavigationCache: shouldBypassNavigationCache,
          navigationKind,
          visitedResponse,
        });
        let routeManifest = navigationKind === "navigate" ? getBrowserRouteManifest() : null;
        const hasPrefetchCandidate =
          settledPrefetchedResponse !== null ||
          (prefetchProbeDecision.kind === "probe" &&
            hasPrefetchCacheEntryForNavigation(
              rscUrl,
              requestInterceptionContext,
              mountedSlotsHeader,
              {
                additionalRscUrls: additionalPrefetchRscUrls,
                notifyInvalidation: false,
              },
            ));
        const reuseDecision = navigationPlanner.classifyNavigationReuse({
          bypassNavigationCache: shouldBypassNavigationCache,
          navigationKind,
          optimisticRouteShell:
            routeManifest === null
              ? { reason: "routeManifestMissing", status: "unavailable" }
              : { status: "available" },
          prefetch: hasPrefetchCandidate ? { status: "available" } : { status: "unavailable" },
          targetHref: currentHref,
          visitedResponse,
        });
        if (reuseDecision.kind === "reuseVisitedResponse" && cachedRoute) {
          const cachedFetchDecision = navigationPlanner.classifyRscFetchResult({
            clientCompatibilityId: clientRscCompatibilityId,
            compatibilityIdHeader: cachedRoute.response.compatibilityIdHeader ?? null,
            currentHref,
            effectiveHistoryUpdateMode: currentHistoryMode ?? "replace",
            hasBody: true,
            isRscContentType: true,
            origin: window.location.origin,
            redirectDepth: redirectCount,
            requestPreviousNextUrl,
            responseOk: true,
            // Hydration and consumed prefetch snapshots can retain the static
            // Flight transport URL. Match the fresh-response path below.
            responseUrl: IS_STATIC_EXPORT ? currentHref : cachedRoute.response.url,
            source: "cached",
            streamedRedirectTarget: null,
          });
          if (cachedFetchDecision.kind === "hardNavigate") {
            if (cachedFetchDecision.reason === "redirectDepthExhausted") {
              console.error(
                "[vinext] Too many RSC redirects — aborting navigation to prevent infinite loop.",
              );
            }
            performHardNavigationForScrollIntent(cachedFetchDecision.url);
            return;
          }
          if (cachedFetchDecision.kind === "followRedirect") {
            if (navigationKind === "traverse") {
              restoredBfcacheIds = null;
            }
            currentHref = cachedFetchDecision.redirect.href;
            currentHistoryMode = cachedFetchDecision.redirect.historyUpdateMode;
            currentPrevNextUrl = cachedFetchDecision.redirect.previousNextUrl;
            redirectCount = cachedFetchDecision.redirect.redirectDepth;
            continue;
          }
          // Check stale-navigation before and after createFromFetch. The pre-check
          // avoids wasted parse work; the post-check catches supersessions that
          // occur during the await. createFromFetch on a buffered response is fast
          // but still async, so the window exists. The non-cached path (below) places
          // its heavyweight async steps (fetch, body.tee + createFromFetch on the
          // live RSC branch) between navId checks consistently; the cached path omits
          // the check between createClientNavigationRenderSnapshot (synchronous) and
          // createFromFetch because there is no await in that gap.
          if (!browserNavigationController.isCurrentNavigation(navId)) return;
          const cachedParams = cachedRoute.params;
          // createClientNavigationRenderSnapshot is synchronous (URL parsing + param
          // wrapping only) — no stale-navigation recheck needed between here and the
          // next await.
          const cachedNavigationSnapshot = createClientNavigationRenderSnapshot(
            currentHref,
            cachedParams,
            cachedRoute.response.renderedPathAndSearch,
          );
          const cachedPayload = cachedRoute.elements
            ? Promise.resolve(cachedRoute.elements)
            : decodeAppElementsPromise(
                createFromFetch<AppWireElements>(
                  Promise.resolve(restoreRscResponse(cachedRoute.response)),
                ),
              );
          if (!browserNavigationController.isCurrentNavigation(navId)) return;
          const cachedRenderOutcome = await renderNavigationPayload({
            actionType: toActionType(navigationKind),
            historyUpdateMode: currentHistoryMode,
            navigationCommitKind: detachedNavigationCommits ? "authoritative" : undefined,
            navigationInitiationState,
            navigationSnapshot: cachedNavigationSnapshot,
            navId,
            operationLane: toOperationLane(navigationKind),
            params: cachedParams,
            payload: keepOptimisticShellMetadata(cachedPayload),
            payloadOrigin: cachedRoute.elements
              ? COMMITTED_CACHE_APP_NAVIGATION_PAYLOAD_ORIGIN
              : VISITED_CACHE_APP_NAVIGATION_PAYLOAD_ORIGIN,
            pendingRouterState: detachedNavigationCommits ? null : pendingRouterState,
            previousNextUrl: requestPreviousNextUrl,
            restoredBfcacheIds,
            reuseCurrentBfcacheIds,
            scrollIntent,
            // A traversal back to a tree this client committed for an
            // intercepted route shows the source that commit put beneath it,
            // as one whose response arrives fresh shows the source it fetched.
            // It trusts the tree as only an approved commit stores one there
            // outside hydration.
            suppliedInterceptionSource:
              navigationKind === "traverse" &&
              cachedRoute.elements &&
              cachedRoute.fromHydration !== true
                ? resolveCommittedInterceptionSource(cachedRoute.elements)
                : null,
            targetHref: currentHref,
            takeTransitionTypes,
            traversalIntent: activeTraversalIntent,
            visibleCommitMode,
          });
          if (cachedRenderOutcome === "hard-navigate") {
            startedHardNavigation = true;
            browserNavigationController.abandonPendingBrowserRouterState(pendingRouterState);
          }
          if (cachedRenderOutcome === "no-commit") {
            if (!browserNavigationController.isCurrentNavigation(navId)) return;
            deleteVisitedResponse(rscUrl, requestInterceptionContext);
            continue;
          }
          return;
        }

        // Continue using the slot state captured at navigation start for fetches
        // and prefetch compatibility decisions.

        let navResponse: Response | undefined;
        let navResponseExpiresAt: number | undefined;
        let navResponseUrl: string | null = null;
        let consumedPrefetchSnapshot: CachedRscResponse | undefined;
        let prefetchedElements: AppElements | undefined;
        let fallbackReuseDecision = reuseDecision;
        if (reuseDecision.kind === "consumePrefetch") {
          const prefetchedResponse = settledPrefetchedResponse
            ? consumePrefetchResponse(
                targetPathAndSearch,
                requestInterceptionContext,
                mountedSlotsHeader,
                { additionalRscUrls: additionalPrefetchPathAndSearch },
              )
            : await consumePrefetchResponseForNavigation(
                rscUrl,
                requestInterceptionContext,
                mountedSlotsHeader,
                {
                  additionalRscUrls: additionalPrefetchRscUrls,
                  shouldConsume: () => browserNavigationController.isCurrentNavigation(navId),
                },
              );
          if (!browserNavigationController.isCurrentNavigation(navId)) return;
          if (prefetchedResponse) {
            navResponse = restoreRscResponse(prefetchedResponse, false);
            navResponseUrl = resolvePrefetchNavigationResponseUrl({
              additionalRscUrls: additionalPrefetchRscUrls,
              origin: window.location.origin,
              responseUrl: prefetchedResponse.url,
              visibleRscUrl: rscUrl,
            });
            const publication = prepareConsumedPrefetchResponseForPublication(
              prefetchedResponse,
              navResponseUrl,
            );
            consumedPrefetchSnapshot = publication.snapshot;
            prefetchedElements = publication.preparedElements;
            navResponseExpiresAt = publication.expiresAt;
          }
          if (!navResponse) {
            routeManifest = navigationKind === "navigate" ? getBrowserRouteManifest() : null;
            fallbackReuseDecision = navigationPlanner.classifyNavigationReuse({
              bypassNavigationCache: shouldBypassNavigationCache,
              navigationKind,
              optimisticRouteShell:
                routeManifest === null
                  ? { reason: "routeManifestMissing", status: "unavailable" }
                  : { status: "available" },
              prefetch: { status: "unavailable" },
              targetHref: currentHref,
              visitedResponse: { status: "unavailable" },
            });
          }
        }

        if (!navResponse && fallbackReuseDecision.kind === "attemptOptimisticRouteShell") {
          await learnOptimisticRouteTemplatesFromPrefetchCache({
            interceptionContext: requestInterceptionContext,
            mountedSlotsHeader,
            routeManifest,
          });
          if (!browserNavigationController.isCurrentNavigation(navId)) return;

          if (routeManifest !== null) {
            const optimisticPayload = resolveOptimisticNavigationPayload({
              basePath: __basePath,
              href: currentHref,
              interceptionContext: requestInterceptionContext,
              mountedSlotsHeader,
              routeManifest,
              templates: optimisticRouteTemplates.templates,
            });
            prediction =
              optimisticPayload === null
                ? null
                : {
                    epoch: optimisticRouteTemplates.getRetirementEpoch(),
                    // Merged with active slots' params, like X-Vinext-Params.
                    params: optimisticPayload.params,
                    routeId: optimisticPayload.template.routeId,
                    routeParamNames: optimisticPayload.routeParamNames,
                  };

            if (
              optimisticPayload !== null &&
              canCommitOptimisticRouteTemplate({
                currentElements: navigationInitiationState.elements,
                currentLayoutIds: navigationInitiationState.layoutIds,
                currentParams: navigationInitiationState.navigationSnapshot.params,
                isBfcacheIdentityRetained,
                routeManifest,
                shownElements: getBrowserRouterState().elements,
                targetElements: optimisticPayload.elements,
                targetRouteParams: optimisticPayload.routeParams,
                targetUrlParts: optimisticPayload.urlParts,
                template: optimisticPayload.template,
              })
            ) {
              detachedNavigationCommits = true;
              optimisticShellElements = optimisticPayload.elements;
              const optimisticNavigationSnapshot = createClientNavigationRenderSnapshot(
                currentHref,
                optimisticPayload.params,
              );
              // The optimistic shell is a detached commit for this navigation.
              // It uses the same navId gate as the real payload, while the real
              // payload skips pending-router-state reuse via
              // detachedNavigationCommits. That keeps late optimistic errors or
              // transitions from mutating a newer navigation or sharing mutable
              // pending state with the authoritative render.
              void renderNavigationPayload({
                actionType: toActionType(navigationKind),
                historyUpdateMode: currentHistoryMode,
                navigationCommitKind: "detached",
                navigationInitiationState,
                navigationSnapshot: optimisticNavigationSnapshot,
                navId,
                operationLane: toOperationLane(navigationKind),
                params: optimisticPayload.params,
                payload: Promise.resolve(optimisticPayload.elements),
                payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
                pendingRouterState: null,
                previousNextUrl: requestPreviousNextUrl,
                restoredBfcacheIds,
                reuseCurrentBfcacheIds,
                scrollIntent,
                targetHref: currentHref,
                takeTransitionTypes,
                traversalIntent: activeTraversalIntent,
                visibleCommitMode,
              }).catch((error) => {
                if (browserNavigationController.isCurrentNavigation(navId)) {
                  console.error("[vinext] Optimistic RSC navigation error:", error);
                }
              });
            }
          }
        }

        let sentMountedLayouts = false;
        if (!navResponse) {
          let liveRequestHeaders = requestHeaders;
          if (mountedLayoutsHeader !== null && requestInterceptionContext === null) {
            liveRequestHeaders = new Headers(requestHeaders);
            liveRequestHeaders.set(VINEXT_MOUNTED_LAYOUTS_HEADER, mountedLayoutsHeader);
            sentMountedLayouts = true;
          }
          navResponse = await fetch(rscUrl, {
            headers: liveRequestHeaders,
            credentials: "include",
            priority: "auto",
            signal: navigationAbortHandle.signal,
          });
        }

        if (!browserNavigationController.isCurrentNavigation(navId)) return;

        const navContentType = navResponse.headers.get("content-type") ?? "";
        const isNavigationRscContentType =
          navContentType.startsWith(VINEXT_RSC_CONTENT_TYPE) ||
          (IS_STATIC_EXPORT && navContentType.startsWith("text/plain"));
        // A static host reports the fetched transport URL (`/route/index.txt`),
        // but that is not a redirect and must never become browser-visible.
        const navigationResponseUrl = IS_STATIC_EXPORT
          ? currentHref
          : (navResponseUrl ?? navResponse.url);
        const streamedRedirectTarget = navResponse.headers.get(VINEXT_RSC_REDIRECT_HEADER);
        const streamedRedirectTypeHeader = navResponse.headers.get(VINEXT_RSC_REDIRECT_TYPE_HEADER);
        const streamedRedirectType =
          streamedRedirectTypeHeader === "push" || streamedRedirectTypeHeader === "replace"
            ? streamedRedirectTypeHeader
            : null;
        if (blockDangerousStreamedRscRedirect(navResponse, streamedRedirectTarget)) {
          return;
        }
        const liveFetchDecision = navigationPlanner.classifyRscFetchResult({
          clientCompatibilityId: clientRscCompatibilityId,
          compatibilityIdHeader: navResponse.headers.get(VINEXT_RSC_COMPATIBILITY_ID_HEADER),
          currentHref,
          effectiveHistoryUpdateMode: currentHistoryMode ?? "replace",
          hasBody: navResponse.body !== null,
          isRscContentType: isNavigationRscContentType,
          origin: window.location.origin,
          redirectDepth: redirectCount,
          requestPreviousNextUrl,
          responseOk: navResponse.ok,
          responseUrl: navigationResponseUrl,
          source: "live",
          streamedRedirectTarget,
          streamedRedirectType,
        });
        if (liveFetchDecision.kind === "hardNavigate") {
          // A page's redirect() came after the route matched.
          if (liveFetchDecision.redirectSignal !== "streamed-header") {
            retireContradictedPrediction();
          }
          if (liveFetchDecision.discardBody) {
            void navResponse.body?.cancel().catch(() => {});
          }
          if (liveFetchDecision.reason === "redirectDepthExhausted") {
            console.error(
              "[vinext] Too many RSC redirects — aborting navigation to prevent infinite loop.",
            );
          }
          if (liveFetchDecision.reason === "streamedRedirectLoop") {
            console.error(
              "[vinext] RSC streamed redirect resolved to the current URL — aborting navigation to prevent infinite loop.",
            );
          }
          performHardNavigationForScrollIntent(
            liveFetchDecision.url,
            liveFetchDecision.hardNavigationMode,
          );
          return;
        }

        if (liveFetchDecision.kind === "followRedirect") {
          if (liveFetchDecision.discardBody) {
            void navResponse.body?.cancel().catch(() => {});
          }
          // A request the server redirected (middleware, a config redirect)
          // contradicts the template that predicted this URL, as in Next.js,
          // which marks the pattern with hasDynamicRewrite on a RedirectRetry.
          // A redirect() the page throws comes after the route matched.
          if (liveFetchDecision.redirectSignal === "response-url") {
            retireContradictedPrediction();
          }
          if (navigationKind === "traverse") {
            restoredBfcacheIds = null;
          }
          currentHref = liveFetchDecision.redirect.href;
          currentHistoryMode = liveFetchDecision.redirect.historyUpdateMode;
          currentPrevNextUrl = liveFetchDecision.redirect.previousNextUrl;
          redirectCount = liveFetchDecision.redirect.redirectDepth;
          continue;
        }

        // A normal navigation no longer has safely abortable work after its
        // Flight response is accepted. Aborting fetch at this point tears down
        // the response body underneath createFromFetch and reports an unhandled
        // BodyStreamBuffer AbortError. The navigation id still prevents a late
        // decoded payload from committing. Refreshes retain ownership because
        // their supplemental branch requests use the same signal until they
        // settle.
        if (!hasSupplementalRefresh) {
          navigationAbortHandle.release();
        }

        // navParams falls back to {} on a missing or malformed header.
        const responseParams = parseEncodedParamsHeader(
          navResponse.headers.get(VINEXT_PARAMS_HEADER),
        );
        const navParams: Record<string, string | string[]> =
          responseParams ?? (IS_STATIC_EXPORT ? resolveStaticExportRouteParams(currentHref) : {});
        // Build snapshot from local params, not latestClientParams
        const navigationSnapshot = createClientNavigationRenderSnapshot(
          currentHref,
          navParams,
          parseRenderedPathAndSearchHeader(
            navResponse.headers.get(VINEXT_RENDERED_PATH_AND_SEARCH_HEADER),
          ),
        );

        // Tee the response body so React can consume it incrementally —
        // shell parses fast, and any Suspense boundary inside (e.g. the
        // route's loading.tsx) shows its fallback while the rest of the
        // RSC stream resolves. Buffering with `await response.arrayBuffer()`
        // here would block the commit until the page's slowest server
        // promise resolved, hiding the loading state entirely.
        //
        // The cache branch is read alongside React's branch, but persistence is
        // best-effort after a successful visible commit. A failed snapshot must
        // degrade future back/forward reuse, not recover by reloading the page
        // the user already reached.
        const navBody = navResponse.body;
        if (!navBody) {
          // Already validated above (`!navResponse.body` triggers a hard
          // navigation), so this branch is unreachable — kept for type
          // narrowing only.
          return;
        }
        const [reactBranch, cacheBranch] = navBody.tee();
        const reactResponse = stripRscCompletionMetadataResponse(
          new Response(reactBranch, {
            status: navResponse.status,
            headers: navResponse.headers,
          }),
        );
        const cacheBufferPromise = new Response(cacheBranch).arrayBuffer();
        void cacheBufferPromise.catch(() => {});

        if (!browserNavigationController.isCurrentNavigation(navId)) return;

        if (prefetchedElements) {
          void reactResponse.body?.cancel().catch(() => {});
        }
        let rscPayload = prefetchedElements
          ? prefetchedElements
          : decodeAppElementsPromise(
              createFromFetch<AppWireElements>(Promise.resolve(reactResponse)),
            );

        // The server's answer is authoritative even if a newer navigation
        // supersedes this one or a skipped-layout retry follows. Once it shows
        // that a rewrite sends this URL to another route, or to the same route
        // with other params, stop predicting the template's route.
        if (prediction !== null) {
          const {
            epoch,
            params: predictedParams,
            routeId: predicted,
            routeParamNames: predictedRouteParamNames,
          } = prediction;
          // The server leaves the header out when the route rendered with no
          // params; a static export sends no headers at all.
          const renderedParams = IS_STATIC_EXPORT ? null : (responseParams ?? {});
          // The navigation itself reports a failed or malformed payload.
          void Promise.resolve(rscPayload)
            .then((elements) => {
              if (
                isOptimisticRoutePredictionMismatch({
                  elements,
                  predictedRouteId: predicted,
                  predictedParams,
                  predictedRouteParamNames,
                  renderedParams,
                })
              ) {
                // Ignored if an HMR refresh reset the retired routes since.
                optimisticRouteTemplates.retire(predicted, epoch);
              }
            })
            .catch(() => {});
        }

        if (hasSupplementalRefresh) {
          // A refresh or traversal renders the source page an intercepted
          // state names beside the target. It goes beneath the target's payload
          // only when the server rendered that payload as an intercept from
          // that source.
          const sourcePageRefreshMerge = createInterceptionSourceRefreshMerge({
            basePath: __basePath,
            keptSlots:
              navigationKind === "traverse"
                ? resolveHistoryKeptSlots(traversalActiveSlotPaths)
                : resolveKeptSlots(refreshInitiationState.slotBindings),
            previousNextUrl:
              navigationKind === "traverse"
                ? requestPreviousNextUrl
                : navigationInitiationState.previousNextUrl,
            refreshUrl: url,
          });
          const primaryPayload = Promise.resolve(rscPayload);
          const supplemental = persistedRefreshInterceptions.map((interception) =>
            sourcePageRefreshMerge.loadIntercepted(interception, primaryPayload, (signal) =>
              fetchPersistedInterceptedSlotRefresh({
                interceptionContext: interception.interceptionContext,
                interceptionId: interception.interception.id,
                mountedSlotsHeader,
                signal,
                targetPathname: interception.targetPathname,
              }),
            ),
          );
          // A traversal learns from its payload whether it takes the source
          // page; one that doesn't neither waits for nor fails with it.
          for (const persistedSourcePageRefresh of persistedSourcePageRefreshes) {
            const load = persistedRefreshInterceptions.some(
              (interception) => interception.targetPathname === persistedSourcePageRefresh,
            )
              ? sourcePageRefreshMerge.loadLeftSlots
              : sourcePageRefreshMerge.load;
            supplemental.push(
              load(persistedSourcePageRefresh, primaryPayload, (signal) =>
                fetchPersistedSourcePageRefresh({
                  // A traversal starts from another entry's state, whose
                  // mounted slots aren't the ones the intercepted payload
                  // leaves to it.
                  mountedSlotsHeader:
                    navigationKind === "traverse" && requestInterceptionContext !== null
                      ? null
                      : mountedSlotsHeader,
                  signal,
                  targetPathname: persistedSourcePageRefresh,
                }),
              ),
            );
          }
          rscPayload = resolveSupplementalRefreshes({
            merge: sourcePageRefreshMerge.merge,
            mergesInto: takesSupplementalRefreshes,
            primary: primaryPayload,
            signal: navigationAbortHandle.signal,
            supplemental,
          })
            .finally(() => {
              // Settled supplemental requests stop listening to this signal, so
              // it now guards only the primary Flight body React is about to
              // render. Aborting that body would reject the refreshed tree's
              // pending chunks into the nearest error boundary.
              navigationAbortHandle.release();
            })
            .then(requireCompleteSupplementalRefresh);
        }

        // A payload that left out a layout this navigation no longer holds, as
        // when another commit replaced it, is fetched again whole.
        if (sentMountedLayouts) {
          const elements = await rscPayload;
          if (!browserNavigationController.isCurrentNavigation(navId)) return;
          if (
            !holdsSkippedLayouts(navigationInitiationState, elements) ||
            !holdsSkippedLayouts(getBrowserRouterState(), elements)
          ) {
            mountedLayoutsHeader = null;
            continue;
          }
          rscPayload = Promise.resolve(elements);
        }

        // A payload for an intercepted route leaves the source page beneath it
        // for the state showing that page to keep.
        if (!hasSupplementalRefresh && requestInterceptionContext !== null) {
          const elements = await rscPayload;
          if (!browserNavigationController.isCurrentNavigation(navId)) return;
          rscPayload = Promise.resolve(elements);
          const sourcePageRefreshes = resolveUnheldSourcePageRefreshes(
            elements,
            url,
            requestPreviousNextUrl,
          );
          if (sourcePageRefreshes.length > 0) {
            // The Flight response above is already React's, so this request
            // takes its own handle, which a newer navigation aborts.
            const sourcePageAbortHandle = navigationAbortCoordinator.begin();
            rscPayload = supplyUnheldSourcePages(
              rscPayload,
              sourcePageRefreshes,
              sourcePageAbortHandle.signal,
            )
              .finally(() => sourcePageAbortHandle.release())
              .then(requireCompleteSupplementalRefresh);
          }
        }

        // Static hosts cannot supply the compatibility response header used by
        // server navigation. Match Next.js's export skew protection by checking
        // the build identity carried in the decoded Flight model before React
        // can commit a mixed-deployment tree.
        if (IS_STATIC_EXPORT) {
          const staticExportElements = await rscPayload;
          if (!browserNavigationController.isCurrentNavigation(navId)) return;
          if (!isStaticExportPayloadDeploymentCompatible(staticExportElements)) {
            retireContradictedPrediction();
            performHardNavigationForScrollIntent(currentHref);
            return;
          }
          rscPayload = Promise.resolve(staticExportElements);
        }

        if (!browserNavigationController.isCurrentNavigation(navId)) return;

        // The head a prefetched loading shell carries shows until this
        // payload's own metadata streams in. A consumed prefetch already
        // holds its metadata, and an optimistic shell shows the metadata it
        // carries.
        const prefetchedHeadEntry =
          navigationKind === "navigate" &&
          !shouldBypassNavigationCache &&
          consumedPrefetchSnapshot === undefined &&
          optimisticShellElements === null
            ? findPrefetchedHead(
                rscUrl,
                requestInterceptionContext,
                mountedSlotsHeader,
                additionalPrefetchRscUrls,
              )
            : null;
        const keepPrefetchedHead = (
          payload: Promise<AppElements> | AppElements,
        ): Promise<AppElements> | AppElements => {
          if (prefetchedHeadEntry === null) return payload;
          const prefetchedHead = decodePrefetchedHead(prefetchedHeadEntry, () =>
            browserNavigationController.isCurrentNavigation(navId),
          );
          // The payload's own metadata replaces it.
          void prefetchedHead.catch(() => {});
          return Promise.resolve(payload).then((elements) =>
            keepPrefetchedHeadMetadata(
              elements,
              prefetchedHead,
              String(navId),
              navigationInitiationState.routeId,
            ),
          );
        };

        let committedState: AppRouterState | null = null;
        const renderOutcome = await renderNavigationPayload({
          actionType: toActionType(navigationKind),
          historyUpdateMode: currentHistoryMode,
          navigationCommitKind: detachedNavigationCommits ? "authoritative" : undefined,
          navigationInitiationState,
          navigationSnapshot,
          navigationResponseCompletion: shouldRecoverSamePathSearchCommitOnResponseCompletion({
            basePath: __basePath,
            currentSnapshot: navigationInitiationState.navigationSnapshot,
            navigationKind,
            programmaticTransition,
            targetUrl: url,
          })
            ? cacheBufferPromise
            : undefined,
          navId,
          onCommittedState: (state) => {
            committedState = state;
            // Once React has committed this payload, its RSC stream owns the
            // mounted tree even if a Suspense boundary is still consuming it.
            // A later navigation may supersede future cache publication, but
            // it must not abort the already-visible stream.
            navigationAbortHandle.release();
          },
          operationLane: toOperationLane(navigationKind),
          params: navParams,
          payload: keepOptimisticShellMetadata(keepPrefetchedHead(rscPayload)),
          payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
          pendingRouterState: detachedNavigationCommits ? null : pendingRouterState,
          previousNextUrl: requestPreviousNextUrl,
          restoredBfcacheIds,
          reuseCurrentBfcacheIds,
          scrollIntent,
          targetHref: currentHref,
          takeTransitionTypes,
          traversalIntent: activeTraversalIntent,
          // A settled prefetch still commits as a transition, as in Next.js:
          // its decoded elements can reference client modules that are still
          // loading, and a sync render would show the nearest Suspense
          // fallback over the current page.
          visibleCommitMode,
        });
        if (renderOutcome === "hard-navigate") {
          startedHardNavigation = true;
          browserNavigationController.abandonPendingBrowserRouterState(pendingRouterState);
        }
        if (renderOutcome !== "committed") return;
        if (hasSupplementalRefresh) {
          clearVisitedResponseCache();
          return;
        }
        // A transition commit can settle its layout-effect acknowledgement
        // before the optional state observer is delivered. The committed
        // outcome still guarantees that the controller's current state is the
        // approved navigation state; capture it now so delayed cache
        // publication stores replayable elements instead of a response-only
        // fallback entry.
        committedState ??= getBrowserRouterState();
        // Store the visited response only after renderNavigationPayload succeeds.
        // If we stored it before and renderNavigationPayload threw, a future
        // back/forward navigation could replay a snapshot from a navigation that
        // never actually rendered successfully.
        //
        // Once the payload has committed, a later navigation should not cancel
        // publication. Next's segment cache learns from completed navigations
        // even when the user immediately goes back; keep only the cache-generation
        // guard below so refresh/action invalidations still win.
        try {
          const renderedElements = await rscPayload;
          if (navigationCacheGeneration !== clientNavigationCacheGeneration) return;
          const metadata = AppElementsWire.readMetadata(renderedElements);
          if (navigationCacheGeneration !== clientNavigationCacheGeneration) return;
          // A consumed prefetch was fully buffered before navigation could take
          // ownership of it. Reuse that snapshot instead of waiting for the
          // redundant cache tee to drain: otherwise an immediate back
          // navigation can expose a window where the committed destination is
          // absent from both caches and an explicit prefetch refetches it.
          const responseSnapshot =
            consumedPrefetchSnapshot ??
            createCachedRscResponseSnapshot(
              navResponse,
              await cacheBufferPromise,
              navigationResponseUrl,
            );
          const completedResponseResolvedDynamic =
            responseSnapshot.completedDynamicStaleTimeSeconds !== undefined;
          const cacheRestorable =
            !completedResponseResolvedDynamic && isCacheRestorableAppPayloadMetadata(metadata);
          const {
            completedDynamicStaleTimeSeconds: _staticCompletedDynamicStaleTime,
            dynamicStaleTimeSeconds: _staticDynamicStaleTime,
            ...staticResponseSnapshot
          } = responseSnapshot;
          const snapshot = {
            ...(cacheRestorable
              ? staticResponseSnapshot
              : {
                  ...responseSnapshot,
                  ...(responseSnapshot.dynamicStaleTimeSeconds === undefined &&
                  metadata.dynamicStaleTimeSeconds !== undefined
                    ? { dynamicStaleTimeSeconds: metadata.dynamicStaleTimeSeconds }
                    : {}),
                }),
            mountedSlotsHeader: getMountedSlotIdsHeader(renderedElements),
          };
          // The prefetch retains the absolute deadline calculated when its
          // response settled. The visited/BFCache snapshot must not inherit
          // that deadline: it independently applies staleTimes.dynamic.
          const prefetchSnapshot = preserveCommittedPrefetchExpiry(snapshot, navResponseExpiresAt);
          const interceptionContext = resolveVisitedResponseInterceptionContext(
            requestInterceptionContext,
            metadata.interceptionContext,
          );
          if (cacheRestorable) {
            if (navigationCacheGeneration !== clientNavigationCacheGeneration) return;
            storeVisitedResponseSnapshot(
              rscUrl,
              interceptionContext,
              snapshot,
              navParams,
              PREFETCH_CACHE_TTL,
              mountedSlotsHeader,
              undefined,
              true,
              prefetchSnapshot,
              true,
            );
          } else {
            const state = committedState;
            const committedElements = {
              ...state.elements,
              [AppElementsWire.keys.layoutIds]: state.layoutIds,
              [AppElementsWire.keys.retainedElementIds]: [],
              [AppElementsWire.keys.skippedLayoutIds]: [],
              [AppElementsWire.keys.slotBindings]: state.slotBindings,
            } satisfies AppElements;
            // The committed router state is the post-merge tree, including named
            // parallel-slot state. Rebuild a complete payload so skip-pruned wire
            // responses remain replayable after their visible commit.
            if (navigationCacheGeneration !== clientNavigationCacheGeneration) return;
            storeVisitedResponseSnapshot(
              rscUrl,
              interceptionContext,
              snapshot,
              navParams,
              DYNAMIC_NAVIGATION_CACHE_TTL,
              mountedSlotsHeader,
              committedElements,
              // A payload that left out layouts only fits the state it merged
              // into. One that leaves the source's elements beneath an
              // intercepted route for the client to keep still replays as a
              // prefetch: the navigation that consumes it fetches the source
              // page when its state doesn't hold them, as for a fresh response.
              metadata.skippedLayoutIds.length === 0,
              prefetchSnapshot,
              interceptionContext !== null || hasNavigationResponseHistoryLifetime(snapshot),
              false,
              state.previousNextUrl,
            );
          }
        } catch {
          // The visible navigation already committed. A cache snapshot failure
          // only affects future reuse; it must not reload the page.
        }
        return;
      }
    } catch (error) {
      // Don't hard-navigate to a stale URL if this navigation was superseded by
      // a newer one — the newer navigation is already in flight and would be clobbered.
      if (!browserNavigationController.isCurrentNavigation(navId)) return;
      // Suppress the diagnostic when the page is unloading: a hard-nav or anchor
      // click tears down the document and aborts any in-flight RSC fetch, which
      // surfaces here as an error. The page is already going away, so the log
      // is just noise. Mirrors Next.js' isPageUnloading pattern.
      if (!isPageUnloading) {
        console.error("[vinext] RSC navigation error:", error);
      }
      const errorDecision = navigationPlanner.classifyRscNavigationError({
        currentHref,
      });
      retireContradictedPrediction();
      performHardNavigationForScrollIntent(errorDecision.url);
    } finally {
      navigationAbortHandle.release();
      // Single settlement site: covers normal return, early returns on stale-id
      // checks, and error paths. The finally runs even when the catch returns.
      // settlePendingBrowserRouterState is idempotent via the settled flag.
      browserNavigationController.finalizeNavigation(navId, pendingRouterState);
      serverActionQueue.markNavigationSettled(navId);
      releaseNavigationInFlight();
      if (startedHardNavigation) {
        await waitForMpaNavigationRestore();
      }
    }
  };

  // Exposed through one typed runtime seam so next/navigation, Link, Form, and
  // the browser entry share a single App Router capability contract.
  registerNavigationRuntimeFunctions({
    clearNavigationCaches: clearClientNavigationCaches,
    commitHashNavigation: (href, historyUpdateMode, scroll) => {
      // The hash is written first: a queued action the preemption starts
      // runs against the new URL, as against the state ACTION_NAVIGATE
      // returned in Next.js.
      historyController.commitHashOnlyNavigation(href, historyUpdateMode, scroll);
      preemptServerActionInFlight();
    },
    getPrefetchRouterState: () => {
      if (!browserNavigationController.hasBrowserRouterState()) {
        return initialPrefetchRouterState;
      }
      const state = browserNavigationController.getBrowserRouterState();
      const navigationSource = resolveNavigationInterceptionSource(state, __basePath);
      return {
        pathAndSearch: createSnapshotPathAndSearch(state.navigationSnapshot),
        routeId: state.routeId,
        routeMiss: isRouteMissRender(state.elements),
        sourceInterceptionContext: resolveInterceptionContextFromPreviousNextUrl(
          navigationSource.previousNextUrl,
          __basePath,
        ),
        sourcePathname: navigationSource.pathname,
      };
    },
    navigate: navigateRsc,
    readVisitedResponseForFullPrefetch: (rscUrls, interceptionContext, mountedSlotsHeader) =>
      findVisitedResponseForFullPrefetch(
        visitedResponseCache,
        rscUrls,
        interceptionContext,
        mountedSlotsHeader,
      ),
    preparePrefetchResponse: (response) => {
      if (!isRscResponseCompatible(response.headers.get(VINEXT_RSC_COMPATIBILITY_ID_HEADER))) {
        return Promise.reject(new Error("[vinext] Prefetched another deployment's payload"));
      }
      return decodeAppElementsPromise(createFromFetch<AppWireElements>(Promise.resolve(response)));
    },
    claimCurrentHistoryTreeSnapshot: (historyUpdateMode, previousHistoryState) =>
      historyController.claimCurrentHistoryTreeSnapshot(historyUpdateMode, previousHistoryState),
    commitAppOwnedHistoryStateWrite: (historyUpdateMode, previousHistoryState) =>
      historyController.commitAppOwnedHistoryStateWrite(historyUpdateMode, previousHistoryState),
    discardPendingNavigation: () => {
      if (
        browserNavigationController.discardPendingNavigation(
          historyController.readCurrentTreeSnapshot(),
        )
      ) {
        // Only cancels a request still waiting for its response; a Flight body
        // React is already decoding has released its abort handle.
        navigationAbortCoordinator.abortActive();
        // The history write takes the discarded navigation's place at the
        // head and discards the action in flight in one step, as
        // ACTION_RESTORE replaces the pending node and keeps its queued
        // actions: the action it starts runs, and is not discarded too.
        serverActionQueue.discardNavigation();
        return;
      }
      preemptServerActionInFlight();
    },
    flushCommittingNavigationUrl: () => {
      flushPendingHistoryRestoreCommit();
      browserNavigationController.flushCommittingNavigationUrl();
    },
  });

  // Note: This popstate handler runs for App Router (RSC navigation available).
  // It coordinates scroll restoration with the pending RSC navigation.
  // Pages Router scroll restoration is handled in shims/router.ts.
  // See: https://github.com/vercel/next.js/discussions/41934#discussioncomment-4602607
  const handlePopstate = createPopstateRestoreHandler({
    getActiveNavigationId: browserNavigationController.getActiveNavigationId.bind(
      browserNavigationController,
    ),
    getPendingNavigation: () => window.__VINEXT_RSC_PENDING__,
    getNavigate: () => getNavigationRuntime()?.functions.navigate,
    isCurrentNavigation: browserNavigationController.isCurrentNavigation.bind(
      browserNavigationController,
    ),
    notifyAppRouterTransitionStart: (href) => {
      notifyAppRouterTransitionStart(href, "traverse");
    },
    restorePopstateScrollPosition,
    setPendingNavigation: (pendingNavigation) => {
      window.__VINEXT_RSC_PENDING__ = pendingNavigation;
    },
    shouldSkipScrollRestore: (navId) => synchronousPopstateScrollRestoreNavigationId === navId,
  });

  // Handles a popstate event, or a traversal the listener missed before it was
  // installed, like Next.js's handlePopState(state). BrowserRoot's effect
  // installs the listener that calls it.
  handleAppRouterPopstate = (historyState: unknown, canRestoreSnapshot = true): void => {
    // The browser has already applied the history entry by the time popstate
    // fires. App Router state does not include hashes, so matching the
    // committed pathname/search proves this traversal does not need a new RSC
    // payload. This covers both /page#target -> /page and /page -> /page#target.
    // Notify the transition start so observers still see the URL change, then
    // restore scroll directly and skip the RSC dispatch.
    const href = window.location.href;
    const isExternalHistoryEntry = isExternalHistoryState(historyState);
    if (
      shouldCommitPopstateUrlWithoutNavigation({
        historyState,
        isCurrentExternalHistoryTree: historyController.isCurrentExternalHistoryTree(historyState),
        isSameAppRouteTarget: isSameAppRoutePopstateTarget(href),
      })
    ) {
      notifyAppRouterTransitionStart(href, "traverse");
      preemptServerActionInFlight();
      historyController.commitTraversalIndexFromHistoryState(historyState);
      commitClientNavigationState();
      restorePopstateScrollPosition(historyState);
      return;
    }
    // The traversal supersedes any navigation still in flight and restores the
    // entry's own scroll position. Neither the hash target nor the top-of-page
    // fallback that navigateClientSide schedules once the superseded navigation
    // settles may scroll the restored page, as when a raw history write
    // discards a pending navigation (discardPendingNavigation).
    clearAppRouterScrollIntent();
    if (canRestoreSnapshot) {
      const snapshotNavigationId = browserNavigationController.beginNavigation();
      // A traversal discards the Server Action in flight, as any navigation
      // does, and queued actions run once it has restored its entry (or once
      // the RSC traversal below has started, which holds the queue itself).
      serverActionQueue.markNavigationStart(snapshotNavigationId);
      try {
        if (
          restoreHistoryStateSnapshot(
            historyState,
            snapshotNavigationId,
            () => {
              navigationAbortCoordinator.abortActive();
              notifyAppRouterTransitionStart(href, "traverse");
            },
            isExternalHistoryEntry,
          )
        ) {
          window.__VINEXT_RSC_PENDING__ = null;
          restoreSynchronousPopstateScrollPosition(
            {
              getActiveNavigationId: () => browserNavigationController.getActiveNavigationId(),
              isCurrentNavigation: (navId) =>
                browserNavigationController.isCurrentNavigation(navId),
              markScrollRestoreConsumed: (navId) => {
                synchronousPopstateScrollRestoreNavigationId = navId;
              },
              restorePopstateScrollPosition,
            },
            historyState,
          );
          browserNavigationController.finalizeNavigation(snapshotNavigationId, null);
          return;
        }
        browserNavigationController.finalizeNavigation(snapshotNavigationId, null);
        handlePopstate(historyState);
      } finally {
        serverActionQueue.markNavigationSettled(snapshotNavigationId);
      }
      return;
    }
    handlePopstate(historyState);
  };

  if (import.meta.env.DEV && import.meta.hot) {
    const applyRscHmrUpdate = async (updateId: number): Promise<void> => {
      if (updateId !== latestRscHmrUpdateId) return;

      // Root layout errors can leave the browser on a document-level error
      // shell. A normal RSC tree replacement can't reliably reconstruct the
      // original document from there, so let the next HMR update reload the
      // current URL. If the edit fixed the error the page comes back clean; if
      // not, initial dev server errors re-populate the overlay.
      //
      // Reloading is safe for any default-error document because the dev
      // server will render the current state of the source after the edit.
      if (document.documentElement.id === "__next_error__") {
        window.location.reload();
        return;
      }

      // If BrowserRoot has been mounted before but isn't now, a render
      // error tore down the tree (e.g. a server route threw). HMR can't
      // dispatch into a missing setter, and waitForBrowserRouterStateReady
      // would block forever — the tree won't remount until the page reloads.
      // Trigger that reload so the user's fix actually lands without a
      // manual refresh. Cleared after a successful mount, so this only
      // fires once per teardown.
      if (
        browserRouterStateHasEverCommitted &&
        !browserNavigationController.hasBrowserRouterState()
      ) {
        window.location.reload();
        return;
      }
      // HMR can also fire before BrowserRoot's layout effect publishes
      // the browser router state (e.g. saving a file while the initial RSC
      // stream is still suspended). Wait for readiness, then re-check the
      // mounted state — readiness can race with cleanup, which nulls it again.
      // Skip silently when the tree is not currently mounted; the next
      // HMR push or full reload will reconcile.
      await waitForBrowserRouterStateReady();
      if (updateId !== latestRscHmrUpdateId) return;
      if (!browserNavigationController.hasBrowserRouterState()) {
        return;
      }
      clearClientNavigationCaches();
      // Routes may have changed, so predict again routes a rewrite answered
      // with another one, as Next.js's hmrRefresh resets its known routes.
      optimisticRouteTemplates.forgetRetiredRoutes();
      // Clear stale errors from the dev overlay before dispatching the
      // fresh tree. If the new tree renders cleanly, the overlay stays
      // empty; if it throws again, devOnCaughtError/devOnUncaughtError
      // re-populates it. Without this, an old "DropZone is not defined"
      // error would linger after the developer fixed the bug.
      devErrorOverlay?.dismissOverlay();
      // Interception context on HMR re-renders is intentionally deferred:
      // preserving intercepted modal state across HMR reloads is out of scope
      // for the previousNextUrl mechanism.
      const hmrHeaders = createRscRequestHeaders({
        mountedSlotsHeader: getMountedSlotIdsHeader(
          browserNavigationController.getBrowserRouterState().elements,
        ),
      });
      const hmrHref = window.location.href;
      const hmrParams = latestClientParams;
      // Same URL, so the same rendered query unless the response says otherwise.
      const sameQuerySnapshot = withRenderedSearchOf(
        createClientNavigationRenderSnapshot(hmrHref, hmrParams),
        browserNavigationController.getBrowserRouterState().navigationSnapshot,
      );
      const hmrResponse = fetch(
        await createRscRequestUrl(window.location.pathname + window.location.search, hmrHeaders),
        { headers: hmrHeaders },
      );
      // Enter the controller before the response arrives, so this update
      // supersedes an older one that is still decoding.
      await browserNavigationController.hmrReplaceTree(
        decodeAppElementsPromise(
          createFromFetch<AppWireElements>(hmrResponse.then(stripRscCompletionMetadataResponse)),
        ),
        hmrResponse.then((response) => {
          // A rewrite can resolve another query than the tree had.
          const renderedPathAndSearch = parseRenderedPathAndSearchHeader(
            response.headers.get(VINEXT_RENDERED_PATH_AND_SEARCH_HEADER),
          );
          return renderedPathAndSearch === null
            ? sameQuerySnapshot
            : createClientNavigationRenderSnapshot(hmrHref, hmrParams, renderedPathAndSearch);
        }),
      );
    };

    const handleRscUpdate = async (updateId: number): Promise<void> => {
      try {
        await waitForRscHmrSettle();
        await applyRscHmrUpdate(updateId);
      } catch (error) {
        console.error("[vinext] RSC HMR error:", error);
      }
    };

    import.meta.hot.on("rsc:update", () => {
      const updateId = ++latestRscHmrUpdateId;
      void handleRscUpdate(updateId);
    });
  }
}

if (typeof document !== "undefined") {
  // Install `window.next` as early as possible so any client component that
  // synchronously dereferences it during hydration (or any third-party
  // library script tag that loads before the React tree mounts) sees the
  // expected shape. Mirrors Next.js's app-bootstrap.ts (line 13) which sets
  // `window.next = { version, appDir: true }` before the React runtime
  // initializes, and `app-router-instance.ts` (line 510) which assigns
  // `router: publicAppRouterInstance` at module load.
  installWindowNext({ appDir: true, router: appRouterInstance });

  window.addEventListener("pagehide", () => {
    isPageUnloading = true;
  });
  // Reset on pageshow so a bfcache-restored document does not resume with
  // the flag stuck at true, which would silently swallow every subsequent
  // RSC navigation error for the lifetime of that tab. Matches Next.js'
  // fetch-server-response.ts handler pair.
  window.addEventListener("pageshow", (event) => {
    isPageUnloading = false;
    if (event.persisted) {
      mpaNavigationScheduler.reset();
      mpaNavigationTree?.restore();
      mpaNavigationRestore?.resolve();
      mpaNavigationRestore = null;
    }
  });
  void main();
}
