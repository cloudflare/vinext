import React from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createDevOnCaughtError,
  createOnUncaughtError,
  createProdOnCaughtError,
  createProdOnRecoverableError,
} from "../packages/vinext/src/server/app-browser-error.js";
import {
  clearAppNavigationFailureTarget,
  handleAppNavigationFailure,
  stageAppNavigationFailureTarget,
} from "../packages/vinext/src/client/app-nav-failure-handler.js";
import { BailoutToCSRError } from "../packages/vinext/src/shims/navigation-errors.js";
import { applyServerActionResultDecision } from "../packages/vinext/src/server/app-browser-server-action-navigation.js";
import {
  createActionRedirectRenderDiscard,
  createDiscardedServerActionRefreshScheduler,
  createServerActionInitiationSnapshot,
  createServerActionResultFacts,
  normalizeServerActionThrownValue,
  parseServerActionRevalidationHeader,
  readInvalidServerActionResponseError,
  resolveServerActionOperationLane,
  shouldClearClientNavigationCachesForServerActionResult,
  shouldSyncServerActionHttpFallbackHead,
  shouldScheduleRefreshForDiscardedServerAction,
} from "../packages/vinext/src/server/app-browser-action-result.js";
import { RSC_FORM_STATE_GLOBAL } from "../packages/vinext/src/client/browser-globals.js";
import {
  consumeInitialFormState,
  createVinextHydrateRootOptions,
  hydrateRootInTransition,
  resolveFetchedHydrationLocation,
} from "../packages/vinext/src/server/app-browser-hydration.js";
import { createAppBrowserNavigationController } from "../packages/vinext/src/server/app-browser-navigation-controller.js";
import { shouldRecoverSamePathSearchCommitOnResponseCompletion } from "../packages/vinext/src/server/app-browser-navigation-response.js";
import {
  peekSettledPrefetchResponseForNavigation,
  preserveCommittedPrefetchExpiry,
  prepareConsumedPrefetchResponseForPublication,
  resolvePrefetchNavigationResponseUrl,
} from "../packages/vinext/src/server/app-browser-prefetch-response.js";
import {
  createVisitedResponseCacheEntry,
  isVisitedResponseCacheEntryForPreviousNextUrl,
} from "../packages/vinext/src/server/app-visited-response-cache.js";
import {
  createPopstateRestoreHandler,
  restoreSynchronousPopstateScrollPosition,
  shouldCommitPopstateUrlWithoutNavigation,
} from "../packages/vinext/src/server/app-browser-popstate.js";
import {
  VINEXT_RSC_COMPATIBILITY_ID_HEADER,
  resolveRscCompatibilityNavigationDecision,
} from "../packages/vinext/src/server/app-rsc-cache-busting.js";
import {
  isInlineCssStylesheetLinkElement,
  removeStylesheetLinksCoveredByInlineCss,
} from "../packages/vinext/src/server/app-inline-css-client.js";
import {
  DEV_ERROR_OVERLAY_HOST_ID,
  DEV_ERROR_OVERLAY_MOUNT_ID,
  createDevErrorOverlayMountNode,
  createViteOpenInEditorUrl,
  devOnCaughtError,
  devOnUncaughtError,
  formatErrorInfoForClipboard,
  formatOverlayDisplayFile,
  formatViteOpenInEditorFile,
  installReactRefreshErrorRecovery,
  normalizeViteHmrError,
  selectUnreportedInitialDevServerErrors,
} from "../packages/vinext/src/client/dev-error-overlay.js";
import {
  dismissOverlay,
  reportToOverlay,
  subscribeOverlay,
} from "../packages/vinext/src/client/dev-error-overlay-store.js";
import { VINEXT_DEV_ERROR_RECOVERY_EVENT } from "../packages/vinext/src/utils/dev-error-recovery-event.js";
import {
  APP_CACHE_ENTRY_REUSE_PROOF_KEY,
  APP_ARTIFACT_COMPATIBILITY_KEY,
  AppElementsWire,
  APP_ROOT_LAYOUT_KEY,
  APP_ROUTE_HEAD_ID_PREFIX,
  APP_ROUTE_KEY,
  APP_STREAMING_METADATA_BODY_ID_PREFIX,
  APP_BFCACHE_SEGMENT_IDENTITIES_KEY,
  APP_SKIPPED_LAYOUT_IDS_KEY,
  UNMATCHED_SLOT,
  getMountedSlotIds,
  getMountedSlotIdsHeader,
  normalizeAppElements,
  type AppElements,
  type AppElementsInterception,
  type AppElementsSlotBinding,
} from "../packages/vinext/src/server/app-elements.js";
import { createMountedSlotToken } from "../packages/vinext/src/server/app-mounted-slots-header.js";
import {
  createClientNavigationRenderSnapshot,
  type ClientNavigationRenderSnapshot,
} from "../packages/vinext/src/shims/navigation.js";
import {
  beginAppRouterScrollIntent,
  clearAppRouterScrollIntent,
  getPendingAppRouterScrollIntent,
  isLatestAppRouterScrollIntent,
} from "../packages/vinext/src/shims/app-router-scroll-state.js";
import * as appRouterNavigationShim from "../packages/vinext/src/shims/app-router-navigation.js";
import * as navigationShim from "../packages/vinext/src/shims/navigation.js";
import {
  createBfcacheSegmentIdentityMap,
  createAppOwnedHistoryState,
  createExternalHistoryStatePreservingMetadata,
  createHistoryStateWithNavigationMetadata,
  createHistoryStateWithPreviousNextUrl,
  createHistoryStateWithTreeSnapshotId,
  createInitialBfcacheIdMap,
  createNextBfcacheIdMap,
  COMMITTED_CACHE_APP_NAVIGATION_PAYLOAD_ORIGIN,
  FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
  VISITED_CACHE_APP_NAVIGATION_PAYLOAD_ORIGIN,
  createPendingNavigationCommit,
  isCompleteAppPayloadMetadata,
  isCacheRestorableAppPayloadMetadata,
  isHistoryStateBfcacheVersionCurrent,
  isExternalHistoryState,
  readHistoryStateActiveRoutePaths,
  readHistoryStateBfcacheIds,
  readHistoryStateBfcacheVersion,
  readHistoryStatePreviousNextUrl,
  readHistoryStateTraversalIndex,
  resolveInterceptionContextFromPreviousNextUrl,
  resolveNavigationInterceptionSource,
  resolveActiveRoutePaths,
  resolveHistoryTraversalIntent,
  resolveServerActionRequestState,
  resolvePendingNavigationCommitDispositionDecision,
  type AppNavigationPayloadOrigin,
  type AppRouterState,
  type OperationLane,
} from "../packages/vinext/src/server/app-browser-state.js";
import { createInitialBfcacheMaps } from "../packages/vinext/src/server/app-bfcache-identity.js";
import { createNestedBfcacheSlotSegmentId } from "../packages/vinext/src/server/bfcache-identity.js";
import { createArtifactCompatibilityEnvelope } from "../packages/vinext/src/server/artifact-compatibility.js";
import {
  HistoryStateSnapshotCache,
  RestorableClientStateController,
} from "../packages/vinext/src/server/app-history-state.js";
import {
  blockDangerousStreamedRscRedirect,
  resolveRscRedirectLifecycleHop,
  resolveStreamedRscRedirectLifecycleHop,
} from "../packages/vinext/src/server/app-browser-rsc-redirect.js";
import {
  applyApprovedVisibleCommit,
  approveHmrVisibleCommit,
  approvePendingNavigationCommit,
  resolveAndClassifyNavigationCommit,
} from "../packages/vinext/src/server/app-browser-visible-commit.js";
import {
  NAVIGATION_TRACE_SCHEMA_VERSION,
  NavigationTraceReasonCodes,
  NavigationTraceTransactionCodes,
  createNavigationTrace,
} from "../packages/vinext/src/server/navigation-trace.js";
import {
  navigationPlanner,
  type InterceptionSourceIdentity,
} from "../packages/vinext/src/server/navigation-planner.js";
import {
  resolveCommittedInterceptionSource,
  resolveHeldRetainedElementIds,
} from "../packages/vinext/src/server/app-retained-elements.js";
import { createCacheEntryReuseProof } from "../packages/vinext/src/server/cache-proof.js";
import {
  ACTION_REVALIDATED_HEADER,
  ACTION_REDIRECT_HEADER,
  ACTION_REDIRECT_TYPE_HEADER,
  VINEXT_MOUNTED_SLOTS_HEADER,
  VINEXT_PARAMS_HEADER,
} from "../packages/vinext/src/server/headers.js";
import type {
  GraphVersion,
  RootBoundaryId,
  RouteManifest,
  RouteManifestInterception,
  RouteManifestRootBoundary,
  RouteManifestRoute,
  RouteManifestSlotBinding,
  StaticSegmentGraph,
} from "../packages/vinext/src/routing/app-route-graph.js";

type TestRouteManifestRoute = {
  id?: string;
  interceptions?: readonly TestRouteManifestInterception[];
  layoutIds: readonly string[];
  pattern: string;
  rootBoundaryId: string | null;
  slotBindings?: readonly AppElementsSlotBinding[];
};

type TestRouteManifestInterception = {
  ownerLayoutId: string | null;
  slotId: string;
  sourcePattern: string;
  targetPattern: string;
};

function createTestBfcacheSegmentIdentities(
  entries: Record<string, unknown>,
  layoutIds: readonly string[],
): Record<string, string> {
  const identities: Record<string, string> = {};
  for (const id of [...layoutIds, ...Object.keys(entries)]) {
    const parsed = AppElementsWire.parseElementKey(id);
    if (parsed?.kind === "layout" || parsed?.kind === "template") {
      identities[id] = `test-identity:${id}`;
    } else if (parsed?.kind === "page") {
      identities[id] = `test-identity:${id}`;
    } else if (parsed?.kind === "slot") {
      identities[id] = `test-identity:${id}`;
    }
  }
  return identities;
}

function createResolvedElements(
  routeId: string,
  rootLayoutTreePath: string | null,
  interceptionContext: string | null = null,
  extraEntries: Record<string, unknown> = {},
  layoutIds: readonly string[] = rootLayoutTreePath === null
    ? []
    : [AppElementsWire.encodeLayoutId(rootLayoutTreePath)],
  slotBindings: readonly AppElementsSlotBinding[] = [],
  interception: AppElementsInterception | null = null,
  sourcePage: string | null = null,
) {
  const bfcacheIdentityEntries = Object.hasOwn(extraEntries, APP_BFCACHE_SEGMENT_IDENTITIES_KEY)
    ? {}
    : {
        [APP_BFCACHE_SEGMENT_IDENTITIES_KEY]: createTestBfcacheSegmentIdentities(
          extraEntries,
          layoutIds,
        ),
      };
  return normalizeAppElements({
    ...AppElementsWire.createMetadataEntries({
      interception,
      interceptionContext,
      layoutIds,
      rootLayoutTreePath,
      routeId,
      slotBindings,
      sourcePage,
    }),
    ...bfcacheIdentityEntries,
    ...extraEntries,
  });
}

function createState(overrides: Partial<AppRouterState> = {}): AppRouterState {
  return {
    bfcacheIds: {},
    elements: createResolvedElements("route:/initial", "/"),
    interception: null,
    layoutIds: [AppElementsWire.encodeLayoutId("/")],
    navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/initial", {}),
    renderId: 0,
    activeOperation: null,
    interceptionContext: null,
    previousNextUrl: null,
    rootLayoutTreePath: "/",
    routeId: "route:/initial",
    slotBindings: [],
    visibleCommitVersion: 0,
    ...overrides,
  };
}

function createInterceptionProof(
  sourceMatchedUrl: string,
  targetMatchedUrl: string,
  slotId: string = AppElementsWire.encodeSlotId("modal", sourceMatchedUrl),
): AppElementsInterception {
  return {
    sourceMatchedUrl,
    sourceRouteId: AppElementsWire.encodeRouteId(sourceMatchedUrl, null),
    slotId,
    targetMatchedUrl,
    targetRouteId: AppElementsWire.encodeRouteId(targetMatchedUrl, null),
  };
}

function createTestRouteManifest(routes: readonly TestRouteManifestRoute[]): RouteManifest {
  const manifestRoutes = new Map<string, RouteManifestRoute>();
  const slotBindings = new Map<string, RouteManifestSlotBinding>();
  const interceptions = new Map<string, RouteManifestInterception>();
  const interceptionsBySlotId = new Map<string, RouteManifestInterception[]>();
  const rootBoundaries = new Map<RootBoundaryId, RouteManifestRootBoundary>();
  const routeIdByPattern = new Map(
    routes.map((route) => [route.pattern, route.id ?? `route:${route.pattern}`]),
  );

  for (const route of routes) {
    const routeId = route.id ?? `route:${route.pattern}`;
    const rootBoundaryId =
      route.rootBoundaryId === null ? null : (route.rootBoundaryId as RootBoundaryId);
    const routeSlotBindings = route.slotBindings ?? [];
    const slotIds = routeSlotBindings.map((binding) => binding.slotId).sort();
    const patternParts = route.pattern.split("/").filter((segment) => segment.length > 0);
    manifestRoutes.set(routeId, {
      id: routeId,
      isDynamic: patternParts.some((part) => part.startsWith(":")),
      layoutIds: route.layoutIds,
      pageId: null,
      paramNames: patternParts
        .filter((part) => part.startsWith(":"))
        .map((part) => part.replace(/^:/, "").replace(/[+*]$/, "")),
      pattern: route.pattern,
      patternParts,
      rootBoundaryId,
      rootParamNames: [],
      routeHandlerId: null,
      slotIds,
      templateIds: [],
    });

    for (const binding of routeSlotBindings) {
      slotBindings.set(`${routeId}::${binding.slotId}`, {
        defaultId: binding.state === "default" ? `default:${binding.slotId}` : null,
        id: `${routeId}::${binding.slotId}`,
        ownerLayoutId: binding.ownerLayoutId,
        routeId,
        routeSegments: null,
        slotId: binding.slotId,
        state: binding.state,
      });
    }

    for (const interception of route.interceptions ?? []) {
      const targetPatternParts = interception.targetPattern
        .split("/")
        .filter((segment) => segment.length > 0);
      const id = `interception:${interception.slotId}:${interception.sourcePattern}->${interception.targetPattern}`;
      const manifestInterception = {
        id,
        interceptingRouteId: routeIdByPattern.get(interception.sourcePattern) ?? null,
        ownerLayoutId: interception.ownerLayoutId,
        slotId: interception.slotId,
        sourcePattern: interception.sourcePattern,
        sourcePatternParts: interception.sourcePattern
          .split("/")
          .filter((segment) => segment.length > 0),
        targetPattern: interception.targetPattern,
        targetPatternParts,
        targetRouteId: routeIdByPattern.get(interception.targetPattern) ?? null,
      };
      interceptions.set(id, manifestInterception);
      const slotInterceptions = interceptionsBySlotId.get(interception.slotId);
      if (slotInterceptions) {
        slotInterceptions.push(manifestInterception);
      } else {
        interceptionsBySlotId.set(interception.slotId, [manifestInterception]);
      }
    }

    const rootLayoutId = route.layoutIds[0];
    if (rootBoundaryId !== null && rootLayoutId !== undefined) {
      rootBoundaries.set(rootBoundaryId, {
        id: rootBoundaryId,
        layoutId: rootLayoutId,
        treePath: route.rootBoundaryId?.replace(/^root-boundary:/, "") ?? "/",
      });
    }
  }

  const segmentGraph: StaticSegmentGraph = {
    boundaries: new Map(),
    defaults: new Map(),
    interceptions,
    interceptionsBySlotId,
    layouts: new Map(),
    pages: new Map(),
    rootBoundaries,
    routeHandlers: new Map(),
    routes: manifestRoutes,
    slotBindings,
    slots: new Map(),
    templates: new Map(),
  };

  return {
    graphVersion: "graph:test" as GraphVersion,
    segmentGraph,
  };
}

function rootBoundaryIdFromTreePath(rootLayoutTreePath: string | null): string | null {
  return rootLayoutTreePath === null ? null : `root-boundary:${rootLayoutTreePath}`;
}

function normalizeTestRoutePattern(pathname: string): string {
  try {
    return decodeURI(pathname);
  } catch {
    return pathname;
  }
}

function routeIdWithoutInterceptionContext(routeId: string): string {
  const parsed = AppElementsWire.parseElementKey(routeId);
  if (parsed?.kind !== "route") return routeId;
  return AppElementsWire.encodeRouteId(parsed.path, null);
}

function createRouteManifestForPendingCommit(
  currentState: AppRouterState,
  pending: Awaited<ReturnType<typeof createPendingNavigationCommit>>,
): RouteManifest {
  const currentPattern =
    currentState.interception?.sourceMatchedUrl ??
    normalizeTestRoutePattern(currentState.navigationSnapshot.pathname);
  const currentRouteId =
    currentState.interception?.sourceRouteId ??
    routeIdWithoutInterceptionContext(currentState.routeId);
  const currentRoute = {
    id: currentRouteId,
    layoutIds: currentState.layoutIds,
    pattern: currentPattern,
    rootBoundaryId: rootBoundaryIdFromTreePath(currentState.rootLayoutTreePath),
    slotBindings: currentState.slotBindings,
  };
  const pendingInterception = pending.action.interception;

  if (pendingInterception !== null) {
    const currentMatchesSource =
      currentRouteId === pendingInterception.sourceRouteId &&
      currentPattern === pendingInterception.sourceMatchedUrl;
    const sourceLayoutIds = currentMatchesSource
      ? currentState.layoutIds
      : pending.action.layoutIds;
    const sourceRootLayoutTreePath = currentMatchesSource
      ? currentState.rootLayoutTreePath
      : pending.rootLayoutTreePath;
    return createTestRouteManifest([
      currentRoute,
      {
        id: pendingInterception.sourceRouteId,
        interceptions: [
          {
            ownerLayoutId:
              pending.action.slotBindings.find(
                (binding) => binding.slotId === pendingInterception.slotId,
              )?.ownerLayoutId ?? null,
            slotId: pendingInterception.slotId,
            sourcePattern: pendingInterception.sourceMatchedUrl,
            targetPattern: pendingInterception.targetMatchedUrl,
          },
        ],
        layoutIds: sourceLayoutIds,
        pattern: pendingInterception.sourceMatchedUrl,
        rootBoundaryId: rootBoundaryIdFromTreePath(sourceRootLayoutTreePath),
        slotBindings: pending.action.slotBindings,
      },
      {
        id: pendingInterception.targetRouteId,
        layoutIds: pending.action.layoutIds,
        pattern: pendingInterception.targetMatchedUrl,
        rootBoundaryId: rootBoundaryIdFromTreePath(pending.rootLayoutTreePath),
      },
    ]);
  }

  return createTestRouteManifest([
    currentRoute,
    {
      id: routeIdWithoutInterceptionContext(pending.routeId),
      layoutIds: pending.action.layoutIds,
      pattern: normalizeTestRoutePattern(pending.action.navigationSnapshot.pathname),
      rootBoundaryId: rootBoundaryIdFromTreePath(pending.rootLayoutTreePath),
      slotBindings: pending.action.slotBindings,
    },
  ]);
}

function createRootChangeRouteManifest(
  options: {
    currentPattern?: string;
    currentRouteId?: string;
    targetPattern?: string;
    targetRouteId?: string;
  } = {},
): RouteManifest {
  return createTestRouteManifest([
    {
      id: options.currentRouteId ?? "route:/initial",
      layoutIds: [AppElementsWire.encodeLayoutId("/(marketing)")],
      pattern: options.currentPattern ?? "/initial",
      rootBoundaryId: "root-boundary:/(marketing)",
    },
    {
      id: options.targetRouteId ?? "route:/dashboard",
      layoutIds: [AppElementsWire.encodeLayoutId("/(dashboard)")],
      pattern: options.targetPattern ?? "/dashboard",
      rootBoundaryId: "root-boundary:/(dashboard)",
    },
  ]);
}

type TestPendingDispositionOptions = {
  activeNavigationId: number;
  currentActiveOperation?: AppRouterState["activeOperation"];
  currentRootLayoutTreePath: string | null;
  currentVisibleCommitVersion: number;
  nextRootLayoutTreePath: string | null;
  // Omitted for an HMR-shaped operation, which carries no navigation id.
  pendingNavigationId?: number | null;
  renderId?: number;
  startedNavigationId: number;
  startedVisibleCommitVersion: number;
};

async function resolveTestPendingNavigationCommitDispositionDecision(
  options: TestPendingDispositionOptions,
) {
  const startState = createState({
    rootLayoutTreePath: options.currentRootLayoutTreePath,
    visibleCommitVersion: options.startedVisibleCommitVersion,
  });
  const currentState = createState({
    activeOperation: options.currentActiveOperation ?? null,
    rootLayoutTreePath: options.currentRootLayoutTreePath,
    visibleCommitVersion: options.currentVisibleCommitVersion,
  });
  const pending = await createPendingNavigationCommit({
    payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
    currentState: startState,
    nextElements: Promise.resolve(
      createResolvedElements("route:/dashboard", options.nextRootLayoutTreePath),
    ),
    navigationId:
      options.pendingNavigationId === null
        ? undefined
        : (options.pendingNavigationId ?? options.startedNavigationId),
    navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/dashboard", {}),
    operationLane: "navigation",
    renderId: options.renderId ?? options.startedNavigationId,
    type: "navigate",
  });

  return resolvePendingNavigationCommitDispositionDecision({
    activeNavigationId: options.activeNavigationId,
    currentState,
    pending,
    routeManifest: createRouteManifestForPendingCommit(currentState, pending),
    startedNavigationId: options.startedNavigationId,
  });
}

function noopCommitEffect() {
  return { writeHistory: () => {}, publish: () => {} };
}

function createCommitEffectMock() {
  return { writeHistory: vi.fn(), publish: vi.fn() };
}

function expectCommitEffectNotRun(commitEffect: ReturnType<typeof createCommitEffectMock>) {
  expect(commitEffect.writeHistory).not.toHaveBeenCalled();
  expect(commitEffect.publish).not.toHaveBeenCalled();
}

function expectCommitEffectRunOnce(
  commitEffect: ReturnType<typeof createCommitEffectMock>,
  commit?: { keepCurrentUrl: boolean; releaseSnapshot: boolean },
) {
  if (commit) {
    expect(commitEffect.writeHistory).toHaveBeenCalledExactlyOnceWith({
      keepCurrentUrl: commit.keepCurrentUrl,
    });
    expect(commitEffect.publish).toHaveBeenCalledExactlyOnceWith({
      releaseSnapshot: commit.releaseSnapshot,
    });
  } else {
    expect(commitEffect.writeHistory).toHaveBeenCalledTimes(1);
    expect(commitEffect.publish).toHaveBeenCalledTimes(1);
  }
}

function createControllerHarness(
  initialState: AppRouterState = createState(),
  deps?: Parameters<typeof createAppBrowserNavigationController>[0],
) {
  const controller = createAppBrowserNavigationController(deps);
  const stateRef: { current: AppRouterState } = { current: initialState };
  let resolveNextVisibleCommitDispatch: (() => void) | null = null;
  const setBrowserRouterState = vi.fn((value: AppRouterState | Promise<AppRouterState>) => {
    if (!(value instanceof Promise)) {
      stateRef.current = value;
      const resolveDispatch = resolveNextVisibleCommitDispatch;
      resolveNextVisibleCommitDispatch = null;
      resolveDispatch?.();
    }
  });
  const detach = controller.attachBrowserRouterState(setBrowserRouterState, stateRef);
  const waitForNextVisibleCommitDispatch = (): Promise<void> => {
    if (resolveNextVisibleCommitDispatch !== null) {
      throw new Error("Already waiting for the next visible commit dispatch");
    }

    return new Promise((resolve) => {
      resolveNextVisibleCommitDispatch = resolve;
    });
  };

  return {
    controller,
    detach,
    setBrowserRouterState,
    stateRef,
    waitForNextVisibleCommitDispatch,
  };
}

type TestBrowserNavigationController = ReturnType<typeof createAppBrowserNavigationController>;
type TestBrowserNavigationPayloadOptions = Parameters<
  TestBrowserNavigationController["renderNavigationPayload"]
>[0];

function renderCurrentStateNavigationPayload(
  controller: TestBrowserNavigationController,
  options: Omit<TestBrowserNavigationPayloadOptions, "navigationInitiationState">,
) {
  return controller.renderNavigationPayload({
    ...options,
    navigationInitiationState: controller.getBrowserRouterState(),
  });
}

async function dispatchTestNavigationPayload(options: {
  controller: ReturnType<typeof createAppBrowserNavigationController>;
  navigationCommitKind: "authoritative" | "detached";
  navigationInitiationState: AppRouterState;
  navigationSnapshot: AppRouterState["navigationSnapshot"];
  navId: number;
  nextElements: Promise<AppElements>;
  params: Record<string, string | string[]>;
  targetHref: string;
  waitForNextVisibleCommitDispatch: () => Promise<void>;
}): Promise<void> {
  const commitDispatched = options.waitForNextVisibleCommitDispatch();
  void options.controller.renderNavigationPayload({
    actionType: "navigate",
    createNavigationCommitEffect: noopCommitEffect,
    historyUpdateMode: "push",
    navigationCommitKind: options.navigationCommitKind,
    navigationInitiationState: options.navigationInitiationState,
    navigationSnapshot: options.navigationSnapshot,
    navId: options.navId,
    nextElements: options.nextElements,
    operationLane: "navigation",
    params: options.params,
    payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
    pendingRouterState: null,
    previousNextUrl: null,
    targetHref: options.targetHref,
  });

  await commitDispatched;
}

type ApprovedTestCommitOptions = {
  activeNavigationId?: number;
  extraEntries?: Record<string, unknown>;
  interception?: AppElementsInterception | null;
  interceptionContext?: string | null;
  layoutIds?: readonly string[];
  navigationSnapshot?: AppRouterState["navigationSnapshot"];
  operationLane?: OperationLane;
  previousNextUrl?: string | null;
  renderId?: number;
  rootLayoutTreePath: string | null;
  routeId: string;
  slotBindings?: readonly AppElementsSlotBinding[];
  startedNavigationId?: number;
  targetHref?: string;
  type?: "navigate" | "replace" | "traverse";
};

async function applyApprovedTestCommit(
  state: AppRouterState,
  options: ApprovedTestCommitOptions,
): Promise<AppRouterState> {
  const pending = await createPendingNavigationCommit({
    payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
    currentState: state,
    nextElements: Promise.resolve(
      createResolvedElements(
        options.routeId,
        options.rootLayoutTreePath,
        options.interceptionContext ?? null,
        {
          ...options.extraEntries,
        },
        options.layoutIds,
        options.slotBindings,
        options.interception ?? null,
      ),
    ),
    navigationSnapshot: options.navigationSnapshot ?? state.navigationSnapshot,
    operationLane: options.operationLane ?? "navigation",
    previousNextUrl: options.previousNextUrl,
    renderId: options.renderId ?? 1,
    type: options.type ?? "navigate",
  });
  const activeNavigationId = options.activeNavigationId ?? 1;
  const approval = approvePendingNavigationCommit({
    activeNavigationId,
    currentState: state,
    pending,
    routeManifest: createRouteManifestForPendingCommit(state, pending),
    startedNavigationId: options.startedNavigationId ?? activeNavigationId,
    targetHref: options.targetHref ?? "https://example.com/initial",
  });

  if (approval.approvedCommit === null) {
    throw new Error("Expected approved visible commit");
  }

  return applyApprovedVisibleCommit(state, approval.approvedCommit);
}

function stubWindow(href: string) {
  const assign = vi.fn();
  const replace = vi.fn();
  const storage = new Map<string, string>();

  vi.stubGlobal("window", {
    history: { state: null },
    location: {
      assign,
      href,
      origin: new URL(href).origin,
      replace,
    },
    sessionStorage: {
      getItem(key: string) {
        return storage.get(key) ?? null;
      },
      removeItem(key: string) {
        storage.delete(key);
      },
      setItem(key: string, value: string) {
        storage.set(key, value);
      },
    },
  });

  return { assign, replace, storage };
}

function createDeferred(): { resolve: () => void; promise: Promise<void> } {
  let resolve: () => void = () => {
    throw new Error("Promise was not initialized");
  };
  const promise = new Promise<void>((resolveInner) => {
    resolve = resolveInner;
  });
  return { promise, resolve };
}

type TestDomElement = {
  attributes: Record<string, string>;
  removed: boolean;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  remove(): void;
};

function createTestDomElement(attributes: Record<string, string>): TestDomElement {
  return {
    attributes,
    removed: false,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name)
        ? (this.attributes[name] ?? "")
        : null;
    },
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name);
    },
    remove() {
      this.removed = true;
    },
  };
}

function installInlineCssCleanupDocument(options: {
  links: TestDomElement[];
  styles: TestDomElement[];
}): void {
  const { links, styles } = options;
  const head = {
    querySelectorAll<T extends Element>(selector: string): T[] {
      if (selector === "style[data-vinext-inline-css][data-href]") {
        const matchingStyles = styles.filter(
          (style) =>
            style.hasAttribute("data-vinext-inline-css") && style.hasAttribute("data-href"),
        );
        return matchingStyles as unknown as T[];
      }

      if (selector === 'link[rel="stylesheet"][href][data-precedence]') {
        const matchingLinks = links.filter(
          (link) =>
            link.getAttribute("rel") === "stylesheet" &&
            link.hasAttribute("href") &&
            link.hasAttribute("data-precedence"),
        );
        return matchingLinks as unknown as T[];
      }

      if (selector === "link[rel][href]") {
        const matchingLinks = links.filter(
          (link) => link.hasAttribute("rel") && link.hasAttribute("href"),
        );
        return matchingLinks as unknown as T[];
      }

      throw new Error(`Unexpected selector: ${selector}`);
    },
  };

  vi.stubGlobal("document", { head });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("app browser entry inline CSS cleanup", () => {
  it("classifies stylesheet links with tokenized rel values and legacy precedence", () => {
    expect(
      isInlineCssStylesheetLinkElement(
        createTestDomElement({
          "data-precedence": "next",
          href: "/_next/static/app.css",
          rel: "preload stylesheet",
        }),
      ),
    ).toBe(true);
    expect(
      isInlineCssStylesheetLinkElement(
        createTestDomElement({
          href: "/_next/static/legacy.css",
          precedence: "next",
          rel: "stylesheet",
        }),
      ),
    ).toBe(true);
    expect(
      isInlineCssStylesheetLinkElement(
        createTestDomElement({
          href: "/_next/static/preload.css",
          rel: "preload",
        }),
      ),
    ).toBe(false);
  });

  it("prunes navigated stylesheet links covered by inline CSS", () => {
    const tokenizedRelLink = createTestDomElement({
      "data-precedence": "next",
      href: "/_next/static/app.css",
      rel: "preload stylesheet",
    });
    const legacyPrecedenceLink = createTestDomElement({
      href: "/_next/static/legacy.css",
      precedence: "next",
      rel: "stylesheet",
    });
    const uncoveredLink = createTestDomElement({
      "data-precedence": "next",
      href: "/_next/static/uncovered.css",
      rel: "stylesheet",
    });
    installInlineCssCleanupDocument({
      links: [tokenizedRelLink, legacyPrecedenceLink, uncoveredLink],
      styles: [
        createTestDomElement({
          "data-href": "/_next/static/app.css /_next/static/legacy.css",
          "data-vinext-inline-css": "",
        }),
      ],
    });

    removeStylesheetLinksCoveredByInlineCss();

    expect(tokenizedRelLink.removed).toBe(true);
    expect(legacyPrecedenceLink.removed).toBe(true);
    expect(uncoveredLink.removed).toBe(false);
  });
});

describe("app browser entry navigation scheduling", () => {
  it("recovers completed same-path search responses without broadening other modes", () => {
    const currentSnapshot = {
      ...createClientNavigationRenderSnapshot("https://example.com/base/products?provider=8", {}),
      pathname: "/products",
    };
    const classify = (overrides: {
      navigationKind?: "navigate" | "traverse" | "refresh";
      programmaticTransition?: boolean;
      target?: string;
    }) =>
      shouldRecoverSamePathSearchCommitOnResponseCompletion({
        basePath: "/base",
        currentSnapshot,
        navigationKind: overrides.navigationKind ?? "navigate",
        programmaticTransition: overrides.programmaticTransition ?? true,
        targetUrl: new URL(overrides.target ?? "https://example.com/base/products?provider=9"),
      });

    expect(classify({})).toBe(true);
    expect(classify({ target: "https://example.com/base/products" })).toBe(true);
    expect(classify({ programmaticTransition: false })).toBe(false);
    expect(classify({ navigationKind: "traverse" })).toBe(false);
    expect(classify({ navigationKind: "refresh" })).toBe(false);
    expect(classify({ target: "https://example.com/base/details?provider=9" })).toBe(false);
    expect(classify({ target: "https://example.com/base/products?provider=8#reviews" })).toBe(
      false,
    );
  });

  it("peeks at a settled prefetch without transferring ownership before reuse planning", () => {
    const snapshot = {
      buffer: new ArrayBuffer(0),
      contentType: "text/x-component",
      expiresAt: 123,
      mountedSlotsHeader: null,
      paramsHeader: null,
      renderedPathAndSearch: null,
      url: "/source?_rsc=prefetch-digest",
    };
    const peek = vi.fn(() => snapshot);

    expect(
      peekSettledPrefetchResponseForNavigation({
        additionalRscUrls: ["/source"],
        bypassNavigationCache: false,
        interceptionContext: "/parent",
        mountedSlotsHeader: "slot:children:/target",
        navigationKind: "navigate",
        peek,
        targetPathAndSearch: "/target",
      }),
    ).toBe(snapshot);
    expect(peek).toHaveBeenCalledWith("/target", "/parent", "slot:children:/target", {
      additionalRscUrls: ["/source"],
    });
  });

  it("normalizes consumed prefetch snapshots for committed-cache publication", () => {
    const preparedElements = { route: "prepared" } as unknown as AppElements;
    const publication = prepareConsumedPrefetchResponseForPublication(
      {
        buffer: new ArrayBuffer(0),
        completedDynamicStaleTimeSeconds: 60,
        contentType: "text/x-component",
        dynamicStaleTimeSeconds: 300,
        expiresAt: 123,
        paramsHeader: null,
        preparedElements,
        renderedPathAndSearch: null,
        url: "https://example.com/source?_rsc=prefetch-digest",
      },
      "/rewrite?_rsc=visible-digest",
    );

    expect(publication.expiresAt).toBe(123);
    expect(publication.preparedElements).toBe(preparedElements);
    expect(publication.snapshot).not.toHaveProperty("expiresAt");
    expect(publication.snapshot).not.toHaveProperty("preparedElements");
    expect(publication.snapshot.url).toBe("/rewrite?_rsc=visible-digest");
  });

  it("keeps runtime-prefetch and visited-cache deadlines independent after commit", () => {
    const now = 1_000_000;
    const publication = prepareConsumedPrefetchResponseForPublication(
      {
        buffer: new ArrayBuffer(0),
        completedDynamicStaleTimeSeconds: 30,
        contentType: "text/x-component",
        dynamicStaleTimeSeconds: 30,
        expiresAt: now + 240_000,
        paramsHeader: null,
        renderedPathAndSearch: null,
        serverStaleTime: { kind: "resolved", seconds: 240 },
        url: "/runtime-prefetch",
      },
      "/runtime-prefetch",
    );
    const prefetchSnapshot = preserveCommittedPrefetchExpiry(
      publication.snapshot,
      publication.expiresAt,
    );
    const visited = createVisitedResponseCacheEntry({
      now,
      params: {},
      response: publication.snapshot,
    });

    expect(prefetchSnapshot.expiresAt).toBe(now + 240_000);
    expect(publication.snapshot).not.toHaveProperty("expiresAt");
    expect(visited.expiresAt).toBe(now + 30_000);
  });

  it("keeps the visible URL when a settled prefetch was found through a rewrite alias", () => {
    expect(
      resolvePrefetchNavigationResponseUrl({
        additionalRscUrls: ["/source?_rsc=source-digest"],
        origin: "https://example.com",
        responseUrl: "https://example.com/source?_rsc=prefetch-digest",
        visibleRscUrl: "/rewrite?_rsc=visible-digest",
      }),
    ).toBe("/rewrite?_rsc=visible-digest");
  });

  it("preserves the prefetch response digest and canonicalizes same-origin URLs", () => {
    expect(
      resolvePrefetchNavigationResponseUrl({
        additionalRscUrls: ["/source?_rsc=source-digest"],
        origin: "https://example.com",
        responseUrl: "https://example.com/rewrite?_rsc=prefetch-digest",
        visibleRscUrl: "/rewrite?_rsc=visible-digest",
      }),
    ).toBe("/rewrite?_rsc=prefetch-digest");
  });

  it("keeps same-origin prefetch response pathnames that start with // on the app origin", () => {
    const responseUrl = resolvePrefetchNavigationResponseUrl({
      additionalRscUrls: [],
      origin: "https://example.com",
      responseUrl: "https://example.com//a//attacker.example/z?_rsc=prefetch-digest",
      visibleRscUrl: "/.//a//attacker.example/z",
    });

    expect(responseUrl).toBe("/.//a//attacker.example/z?_rsc=prefetch-digest");
    expect(new URL(responseUrl, "https://example.com/current").href).toBe(
      "https://example.com//a//attacker.example/z?_rsc=prefetch-digest",
    );
  });

  it("preserves cross-origin prefetch response URLs for navigation validation", () => {
    expect(
      resolvePrefetchNavigationResponseUrl({
        additionalRscUrls: ["/rewrite?_rsc=source-digest"],
        origin: "https://example.com",
        responseUrl: "https://other.example/rewrite?_rsc=prefetch-digest",
        visibleRscUrl: "/rewrite?_rsc=visible-digest",
      }),
    ).toBe("https://other.example/rewrite?_rsc=prefetch-digest");
  });

  it("hard-navigates RSC responses when the response compatibility ID is missing or stale", () => {
    stubWindow("https://example.com/current");

    expect(
      resolveRscCompatibilityNavigationDecision({
        clientCompatibilityId: "compat-a",
        currentHref: "/target?tab=1#details",
        origin: "https://example.com",
        responseCompatibilityId: null,
        responseUrl: "https://example.com/target?tab=1&_rsc=stale",
      }),
    ).toEqual({
      hardNavigationTarget: "/target?tab=1#details",
      kind: "hard-navigate",
    });

    expect(
      resolveRscCompatibilityNavigationDecision({
        clientCompatibilityId: "compat-a",
        currentHref: "/target/",
        origin: "https://example.com",
        responseCompatibilityId: "compat-b",
        responseUrl: "https://example.com/target?_rsc=stale",
      }),
    ).toEqual({
      hardNavigationTarget: "/target/",
      kind: "hard-navigate",
    });

    // A "//" pathname keeps its "/." prefix so the hard navigation stays on
    // the app origin.
    expect(
      resolveRscCompatibilityNavigationDecision({
        clientCompatibilityId: "compat-a",
        currentHref: "/.//other.test/out",
        origin: "https://example.com",
        responseCompatibilityId: "compat-b",
        responseUrl: "https://example.com//other.test/out?_rsc=stale",
      }),
    ).toEqual({
      hardNavigationTarget: "/.//other.test/out",
      kind: "hard-navigate",
    });
  });

  it("keeps RSC responses on the soft-navigation path when compatibility IDs match", () => {
    stubWindow("https://example.com/current");

    expect(
      resolveRscCompatibilityNavigationDecision({
        clientCompatibilityId: "compat-a",
        currentHref: "/target",
        origin: "https://example.com",
        responseCompatibilityId: "compat-a",
        responseUrl: "https://example.com/target?_rsc=fresh",
      }),
    ).toEqual({ kind: "compatible" });
  });

  it("createServerActionResultFacts normalises raw response data into planner facts", () => {
    const currentHref = "https://example.com/current";

    // RSC redirect with push type
    const pushFacts = createServerActionResultFacts({
      actionRedirectHref: "https://example.com/target",
      actionRedirectType: "push",
      clientCompatibilityId: "client-build",
      compatibilityIdHeader: "server-build",
      contentTypeHeader: "text/x-component",
      currentHref,
      origin: "https://example.com",
      responseUrl: currentHref,
    });
    expect(pushFacts.actionRedirectHref).toBe("https://example.com/target");
    expect(pushFacts.actionRedirectType).toBe("push");
    expect(pushFacts.isRscContentType).toBe(true);

    // RSC redirect with unknown type normalises to replace
    const replaceFacts = createServerActionResultFacts({
      actionRedirectHref: "https://example.com/target",
      actionRedirectType: "unknown",
      clientCompatibilityId: "client-build",
      compatibilityIdHeader: "server-build",
      contentTypeHeader: "text/x-component",
      currentHref,
      origin: "https://example.com",
      responseUrl: currentHref,
    });
    expect(replaceFacts.actionRedirectType).toBe("replace");

    // No redirect — the raw type is still normalized for the planner contract
    const noRedirectFacts = createServerActionResultFacts({
      actionRedirectHref: null,
      actionRedirectType: null,
      clientCompatibilityId: "client-build",
      compatibilityIdHeader: "server-build",
      contentTypeHeader: "text/x-component",
      currentHref,
      origin: "https://example.com",
      responseUrl: currentHref,
    });
    expect(noRedirectFacts.actionRedirectHref).toBeNull();
    expect(noRedirectFacts.actionRedirectType).toBe("replace");

    // Non-RSC response — isRscContentType should be false
    const nonRscFacts = createServerActionResultFacts({
      actionRedirectHref: null,
      actionRedirectType: null,
      clientCompatibilityId: "client-build",
      compatibilityIdHeader: "server-build",
      contentTypeHeader: "text/plain",
      currentHref,
      origin: "https://example.com",
      responseUrl: currentHref,
    });
    expect(nonRscFacts.isRscContentType).toBe(false);
  });

  it("creates replayable cached RSC snapshots with compatibility IDs", async () => {
    stubWindow("https://example.com/current");

    const responseUrl = "https://example.com/target?_rsc=fresh";
    const snapshot = appRouterNavigationShim.createCachedRscResponseSnapshot(
      new Response("unused", {
        headers: {
          "content-type": "text/x-component",
          [VINEXT_MOUNTED_SLOTS_HEADER]: "children",
          [VINEXT_PARAMS_HEADER]: "%7B%22slug%22%3A%22target%22%7D",
          [VINEXT_RSC_COMPATIBILITY_ID_HEADER]: "compat-a",
        },
      }),
      await new Response("flight").arrayBuffer(),
      responseUrl,
    );

    expect(snapshot.compatibilityIdHeader).toBe("compat-a");
    expect(snapshot.url).toBe(responseUrl);
    expect(
      resolveRscCompatibilityNavigationDecision({
        clientCompatibilityId: "compat-a",
        currentHref: "/target",
        origin: "https://example.com",
        responseCompatibilityId: snapshot.compatibilityIdHeader,
        responseUrl: snapshot.url,
      }),
    ).toEqual({ kind: "compatible" });

    const replayed = appRouterNavigationShim.restoreRscResponse(snapshot);
    expect(replayed.headers.get(VINEXT_RSC_COMPATIBILITY_ID_HEADER)).toBe("compat-a");
    expect(replayed.headers.get(VINEXT_MOUNTED_SLOTS_HEADER)).toBe("children");
    expect(replayed.headers.get(VINEXT_PARAMS_HEADER)).toBe("%7B%22slug%22%3A%22target%22%7D");
    expect(await replayed.text()).toBe("flight");
  });

  it("parses action revalidation headers into explicit client effects", () => {
    expect(parseServerActionRevalidationHeader(new Headers())).toBe("none");
    expect(
      parseServerActionRevalidationHeader(new Headers({ [ACTION_REVALIDATED_HEADER]: "1" })),
    ).toBe("staticAndDynamic");
    expect(
      parseServerActionRevalidationHeader(new Headers({ [ACTION_REVALIDATED_HEADER]: "2" })),
    ).toBe("dynamicOnly");
    expect(
      parseServerActionRevalidationHeader(
        new Headers({ [ACTION_REVALIDATED_HEADER]: JSON.stringify("1") }),
      ),
    ).toBe("none");
    expect(
      parseServerActionRevalidationHeader(new Headers({ [ACTION_REVALIDATED_HEADER]: "not-json" })),
    ).toBe("none");
    expect(resolveServerActionOperationLane("none")).toBe("server-action");
    expect(resolveServerActionOperationLane("dynamicOnly")).toBe("refresh");
    expect(resolveServerActionOperationLane("staticAndDynamic")).toBe("refresh");
  });

  it("restores action HTTP fallback errors from response status", async () => {
    // Ported from Next.js: test/e2e/app-dir/actions/app-action.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/actions/app-action.test.ts
    const fallback = await normalizeServerActionThrownValue(new Error("sanitized"), 404);

    expect(fallback).toBeInstanceOf(Error);
    if (fallback instanceof Error && "digest" in fallback) {
      expect(fallback.digest).toBe("NEXT_HTTP_ERROR_FALLBACK;404");
    } else {
      throw new Error("Expected fallback to have a digest property");
    }
  });

  it("lets thrown action HTTP fallbacks own their boundary robots metadata", () => {
    expect(
      shouldSyncServerActionHttpFallbackHead({
        returnValue: { ok: false, data: new Error("sanitized") },
      }),
    ).toBe(false);
    expect(shouldSyncServerActionHttpFallbackHead({ returnValue: { ok: true, data: null } })).toBe(
      true,
    );
    expect(
      shouldSyncServerActionHttpFallbackHead({
        root: { __route: "/current" },
        returnValue: { ok: false, data: new Error("sanitized") },
      }),
    ).toBe(false);
  });

  it("preserves ordinary server action errors for 500 responses", async () => {
    const error = new Error("sanitized action failure");

    await expect(normalizeServerActionThrownValue(error, 500)).resolves.toBe(error);
  });

  it("returns the rejection of a failed action result as the thrown value", async () => {
    // Next.js sends a failed action's result as a rejected promise.
    const error = Object.assign(new Error("sanitized action failure"), { digest: "123" });

    await expect(normalizeServerActionThrownValue(Promise.reject(error), 500)).resolves.toBe(error);
  });

  it("uses text/plain action response bodies as boundary errors", async () => {
    // Ported from Next.js: test/e2e/app-dir/actions/app-action.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/actions/app-action.test.ts
    const error = await readInvalidServerActionResponseError(
      new Response("Custom error!", {
        status: 500,
        headers: { "content-type": "text/plain;charset=utf-8" },
      }),
      false,
    );

    expect(error?.message).toBe("Custom error!");
  });

  it("applyServerActionResultDecision clears caches and hard-navigates for a redirect mismatch", () => {
    // Executor regression: verifies the wiring between classifyServerActionResult output and
    // the executor's performHardNavigation + clearClientNavigationCaches dispatch.
    const clearCaches = vi.fn();
    const performHardNavigation = vi.fn();

    // push redirect with an incompatible build — executor should hard-navigate and clear caches
    const pushDecision = navigationPlanner.classifyServerActionResult({
      actionRedirectHref: "https://example.com/target?tab=1",
      actionRedirectType: "push",
      clientCompatibilityId: "client-build",
      compatibilityIdHeader: "server-build",
      currentHref: "https://example.com/current",
      isRscContentType: true,
      origin: "https://example.com",
      responseUrl: "https://example.com/current",
    });
    expect(applyServerActionResultDecision(pushDecision, clearCaches, performHardNavigation)).toBe(
      true,
    );
    expect(clearCaches).toHaveBeenCalledOnce();
    expect(performHardNavigation).toHaveBeenCalledWith(
      "https://example.com/target?tab=1",
      "assign",
    );

    clearCaches.mockClear();
    performHardNavigation.mockClear();

    // replace redirect with an incompatible build — executor should use replace history mode
    const replaceDecision = navigationPlanner.classifyServerActionResult({
      actionRedirectHref: "https://example.com/replaced",
      actionRedirectType: "replace",
      clientCompatibilityId: "client-build",
      compatibilityIdHeader: "server-build",
      currentHref: "https://example.com/current",
      isRscContentType: true,
      origin: "https://example.com",
      responseUrl: "https://example.com/current",
    });
    expect(
      applyServerActionResultDecision(replaceDecision, clearCaches, performHardNavigation),
    ).toBe(true);
    expect(performHardNavigation).toHaveBeenCalledWith("https://example.com/replaced", "replace");

    clearCaches.mockClear();
    performHardNavigation.mockClear();

    // no-redirect RSC mismatch — executor reloads current href, does NOT clear caches
    const noRedirectDecision = navigationPlanner.classifyServerActionResult({
      actionRedirectHref: null,
      actionRedirectType: "replace",
      clientCompatibilityId: "client-build",
      compatibilityIdHeader: "server-build",
      currentHref: "https://example.com/dashboard?view=grid",
      isRscContentType: true,
      origin: "https://example.com",
      responseUrl: "https://example.com/dashboard?view=grid",
    });
    expect(
      applyServerActionResultDecision(noRedirectDecision, clearCaches, performHardNavigation),
    ).toBe(true);
    expect(clearCaches).not.toHaveBeenCalled();
    expect(performHardNavigation).toHaveBeenCalledWith(
      "https://example.com/dashboard?view=grid",
      undefined,
    );

    clearCaches.mockClear();
    performHardNavigation.mockClear();

    // compatible build — executor should proceed, not hard-navigate
    const proceedDecision = navigationPlanner.classifyServerActionResult({
      actionRedirectHref: "https://example.com/target",
      actionRedirectType: "push",
      clientCompatibilityId: "same-build",
      compatibilityIdHeader: "same-build",
      currentHref: "https://example.com/current",
      isRscContentType: true,
      origin: "https://example.com",
      responseUrl: "https://example.com/current",
    });
    expect(
      applyServerActionResultDecision(proceedDecision, clearCaches, performHardNavigation),
    ).toBe(false);
    expect(clearCaches).not.toHaveBeenCalled();
    expect(performHardNavigation).not.toHaveBeenCalled();
  });

  it("wiring: createServerActionResultFacts + classifyServerActionResult end-to-end", () => {
    // Regression for the browser-entry seam: production derives facts via
    // createServerActionResultFacts and passes them to the planner. This test
    // exercises the real helper against synthetic responses so the seam cannot
    // drift out of sync.
    const currentHref = "https://example.com/current";
    const origin = "https://example.com";

    // Incompatible RSC action redirect — mimics the headers a real server would return.
    const redirectResponse = new Response("flight", {
      headers: {
        "content-type": "text/x-component",
        [VINEXT_RSC_COMPATIBILITY_ID_HEADER]: "server-build",
        [ACTION_REDIRECT_HEADER]: "https://example.com/target",
        [ACTION_REDIRECT_TYPE_HEADER]: "push",
      },
    });
    const pushFacts = createServerActionResultFacts({
      actionRedirectHref: redirectResponse.headers.get(ACTION_REDIRECT_HEADER),
      actionRedirectType: redirectResponse.headers.get(ACTION_REDIRECT_TYPE_HEADER),
      clientCompatibilityId: "client-build",
      compatibilityIdHeader: redirectResponse.headers.get(VINEXT_RSC_COMPATIBILITY_ID_HEADER),
      contentTypeHeader: redirectResponse.headers.get("content-type"),
      currentHref,
      origin,
      responseUrl: currentHref,
    });
    const pushDecision = navigationPlanner.classifyServerActionResult(pushFacts);
    expect(pushDecision.kind).toBe("hardNavigate");
    if (pushDecision.kind === "hardNavigate") {
      expect(pushDecision.url).toBe("https://example.com/target");
      expect(pushDecision.historyMode).toBe("assign");
      expect(pushDecision.clearClientNavigationCaches).toBe(true);
      expect(pushDecision.reason).toBe("serverActionRedirectCompatibilityMismatch");
    }

    // Non-standard redirect type (e.g. misspelled header) should normalise to "replace".
    const weirdRedirectResponse = new Response("flight", {
      headers: {
        "content-type": "text/x-component",
        [VINEXT_RSC_COMPATIBILITY_ID_HEADER]: "server-build",
        [ACTION_REDIRECT_HEADER]: "https://example.com/target",
        [ACTION_REDIRECT_TYPE_HEADER]: "unknown",
      },
    });
    const weirdFacts = createServerActionResultFacts({
      actionRedirectHref: weirdRedirectResponse.headers.get(ACTION_REDIRECT_HEADER),
      actionRedirectType: weirdRedirectResponse.headers.get(ACTION_REDIRECT_TYPE_HEADER),
      clientCompatibilityId: "client-build",
      compatibilityIdHeader: weirdRedirectResponse.headers.get(VINEXT_RSC_COMPATIBILITY_ID_HEADER),
      contentTypeHeader: weirdRedirectResponse.headers.get("content-type"),
      currentHref,
      origin,
      responseUrl: currentHref,
    });
    const weirdDecision = navigationPlanner.classifyServerActionResult(weirdFacts);
    expect(weirdDecision.kind).toBe("hardNavigate");
    if (weirdDecision.kind === "hardNavigate") {
      expect(weirdDecision.url).toBe("https://example.com/target");
      expect(weirdDecision.historyMode).toBe("replace");
      expect(weirdDecision.clearClientNavigationCaches).toBe(true);
      expect(weirdDecision.reason).toBe("serverActionRedirectCompatibilityMismatch");
    }

    // No-redirect incompatible RSC response — should reload current href without clearing caches.
    const noRedirectResponse = new Response("flight", {
      headers: {
        "content-type": "text/x-component",
        [VINEXT_RSC_COMPATIBILITY_ID_HEADER]: "server-build",
      },
    });
    const noRedirectFacts = createServerActionResultFacts({
      actionRedirectHref: null,
      actionRedirectType: null,
      clientCompatibilityId: "client-build",
      compatibilityIdHeader: noRedirectResponse.headers.get(VINEXT_RSC_COMPATIBILITY_ID_HEADER),
      contentTypeHeader: noRedirectResponse.headers.get("content-type"),
      currentHref,
      origin,
      responseUrl: currentHref,
    });
    const noRedirectDecision = navigationPlanner.classifyServerActionResult(noRedirectFacts);
    expect(noRedirectDecision.kind).toBe("hardNavigate");
    if (noRedirectDecision.kind === "hardNavigate") {
      expect(noRedirectDecision.url).toBe(currentHref);
      expect(noRedirectDecision.clearClientNavigationCaches).toBe(false);
      expect(noRedirectDecision.reason).toBe("serverActionRscCompatibilityMismatch");
    }

    // Non-RSC response should always proceed regardless of compatibility header.
    const nonRscResponse = new Response(JSON.stringify({ ok: true }), {
      headers: {
        "content-type": "application/json",
        [VINEXT_RSC_COMPATIBILITY_ID_HEADER]: "server-build",
      },
    });
    const nonRscFacts = createServerActionResultFacts({
      actionRedirectHref: null,
      actionRedirectType: null,
      clientCompatibilityId: "client-build",
      compatibilityIdHeader: nonRscResponse.headers.get(VINEXT_RSC_COMPATIBILITY_ID_HEADER),
      contentTypeHeader: nonRscResponse.headers.get("content-type"),
      currentHref,
      origin,
      responseUrl: currentHref,
    });
    expect(navigationPlanner.classifyServerActionResult(nonRscFacts).kind).toBe("proceed");
  });

  it("uses a stable generic error for non-RSC action responses", async () => {
    // Ported from Next.js: test/e2e/app-dir/actions/app-action.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/actions/app-action.test.ts
    const error = await readInvalidServerActionResponseError(
      new Response(JSON.stringify({ error: "Custom error!" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
      false,
    );

    expect(error?.message).toBe("An unexpected response was received from the server.");
  });

  it("allows non-RSC server action redirect responses", async () => {
    const error = await readInvalidServerActionResponseError(
      new Response("", {
        status: 303,
        headers: { "content-type": "text/plain" },
      }),
      true,
    );

    expect(error).toBeNull();
  });

  it("captures server action initiation URL state without a hash in the request path", () => {
    const routerState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/a?tab=1", {
        slug: "a",
      }),
      routeId: "route:/a",
    });

    const snapshot = createServerActionInitiationSnapshot({
      href: "https://example.com/a?tab=1#section",
      navigationId: 42,
      routerState,
    });

    expect(snapshot.href).toBe("https://example.com/a?tab=1#section");
    expect(snapshot.navigationId).toBe(42);
    expect(snapshot.path).toBe("/a?tab=1");
    expect(snapshot.routerState).toBe(routerState);
  });

  it("keeps client navigation caches for no-root server action results", () => {
    expect(
      shouldClearClientNavigationCachesForServerActionResult({
        returnValue: { ok: true, data: "action-result" },
      }),
    ).toBe(false);
    expect(
      shouldClearClientNavigationCachesForServerActionResult({
        root: createResolvedElements("route:/settings", "/"),
        returnValue: { ok: true, data: "action-result" },
      }),
    ).toBe(true);
    expect(
      shouldClearClientNavigationCachesForServerActionResult(
        createResolvedElements("route:/settings", "/"),
      ),
    ).toBe(true);
    expect(
      shouldClearClientNavigationCachesForServerActionResult(
        {
          returnValue: { ok: true, data: "action-result" },
        },
        "staticAndDynamic",
      ),
    ).toBe(true);
    expect(
      shouldClearClientNavigationCachesForServerActionResult(
        {
          returnValue: { ok: true, data: "action-result" },
        },
        "dynamicOnly",
      ),
    ).toBe(true);
  });

  it("schedules discarded action refreshes only for revalidated actions", () => {
    expect(shouldScheduleRefreshForDiscardedServerAction("none")).toBe(false);
    expect(shouldScheduleRefreshForDiscardedServerAction("dynamicOnly")).toBe(true);
    expect(shouldScheduleRefreshForDiscardedServerAction("staticAndDynamic")).toBe(true);
  });

  it("coalesces discarded action refreshes until active navigation settles", () => {
    const queued: Array<() => void> = [];
    const runRefresh = vi.fn();
    const scheduler = createDiscardedServerActionRefreshScheduler({
      queueTask(callback) {
        queued.push(callback);
      },
      runRefresh,
    });

    scheduler.markNavigationStart();
    scheduler.schedule();
    scheduler.schedule();
    expect(runRefresh).not.toHaveBeenCalled();

    queued.shift()?.();
    expect(runRefresh).not.toHaveBeenCalled();

    scheduler.markNavigationSettled();
    queued.shift()?.();
    expect(runRefresh).toHaveBeenCalledTimes(1);

    scheduler.schedule();
    queued.shift()?.();
    expect(runRefresh).toHaveBeenCalledTimes(2);
  });

  it("refreshes with the strongest revalidation among coalesced discarded actions", () => {
    const queued: Array<() => void> = [];
    const runRefresh = vi.fn();
    const scheduler = createDiscardedServerActionRefreshScheduler({
      queueTask(callback) {
        queued.push(callback);
      },
      runRefresh,
    });

    // A dynamicOnly refresh keeps static prefetches.
    scheduler.schedule("dynamicOnly");
    queued.shift()?.();
    expect(runRefresh).toHaveBeenLastCalledWith("dynamicOnly");

    scheduler.markNavigationStart();
    scheduler.schedule("staticAndDynamic");
    scheduler.schedule("dynamicOnly");
    scheduler.markNavigationSettled();
    while (queued.length > 0) queued.shift()?.();
    expect(runRefresh).toHaveBeenCalledTimes(2);
    expect(runRefresh).toHaveBeenLastCalledWith("staticAndDynamic");
  });

  it("refreshes once for an action redirect render whose retirement and aborted payload both discard it", () => {
    const queued: Array<() => void> = [];
    const flush = () => {
      while (queued.length > 0) queued.shift()?.();
    };
    // The refresh is a navigation: it holds refreshes until it settles.
    const runRefresh = vi.fn(() => scheduler.markNavigationStart());
    const scheduler = createDiscardedServerActionRefreshScheduler({
      queueTask(callback) {
        queued.push(callback);
      },
      runRefresh,
    });

    // The redirect render holds refreshes while it is pending.
    scheduler.markNavigationStart();
    const releaseRefreshHold = vi.fn(() => scheduler.markNavigationSettled());
    const discard = createActionRedirectRenderDiscard({
      releaseRefreshHold,
      scheduleRefresh: () => scheduler.schedule("staticAndDynamic"),
    });

    // A raw history write retires the render while its source-page request is
    // pending: the refresh runs, and aborts that request.
    discard();
    flush();
    expect(runRefresh).toHaveBeenCalledTimes(1);
    // The aborted payload rejects the render, which reports the discard again.
    discard();
    flush();
    // Once the refresh settles, no second one follows it.
    scheduler.markNavigationSettled();
    flush();
    expect(runRefresh).toHaveBeenCalledTimes(1);
    expect(releaseRefreshHold).toHaveBeenCalledTimes(1);
  });

  it("does not expose a per-navigation transition override at the controller boundary", () => {
    type Controller = ReturnType<typeof createAppBrowserNavigationController>;
    function assertNoTransitionOverride(controller: Controller) {
      void renderCurrentStateNavigationPayload(controller, {
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/initial", {}),
        nextElements: Promise.resolve(createResolvedElements("route:/dashboard", "/")),
        operationLane: "navigation",
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/dashboard",
        navId: 1,
        // @ts-expect-error ordinary navigations must not choose their own scheduling lane.
        useTransition: false,
      });
    }

    expect(assertNoTransitionOverride).toBeTypeOf("function");
  });

  it("restores visible history snapshots through an approved traversal commit", () => {
    const currentState = createState({
      elements: createResolvedElements("route:/scroll-restoration/other", "/"),
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/scroll-restoration/other",
        {},
      ),
      routeId: "route:/scroll-restoration/other",
      visibleCommitVersion: 7,
    });
    const snapshotState = createState({
      elements: createResolvedElements("route:/scroll-restoration", "/"),
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/scroll-restoration",
        {},
      ),
      routeId: "route:/scroll-restoration",
      visibleCommitVersion: 2,
    });
    const { controller, stateRef } = createControllerHarness(currentState);
    const navId = controller.beginNavigation();

    const restored = controller.restoreHistorySnapshotVisibleState({
      navId,
      state: snapshotState,
      targetHref: "https://example.com/scroll-restoration",
    });

    expect(restored).toBe(true);
    expect(stateRef.current.routeId).toBe("route:/scroll-restoration");
    expect(stateRef.current.visibleCommitVersion).toBe(8);
    expect(stateRef.current.activeOperation).toMatchObject({
      lane: "traverse",
      startedVisibleCommitVersion: 7,
      state: "committed",
      visibleCommitVersion: 8,
    });
  });

  it("does not queue a server action dispatched while a restored history snapshot commits", async () => {
    const currentState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/other", {}),
      routeId: "route:/other",
      visibleCommitVersion: 7,
    });
    const snapshotState = createState({
      elements: createResolvedElements("route:/restored", "/"),
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/restored", {}),
      routeId: "route:/restored",
      visibleCommitVersion: 2,
    });
    const { controller, detach, stateRef } = createControllerHarness(currentState);
    stubWindow("https://example.com/restored");
    const onDiscardedRevalidation = vi.fn();

    try {
      const navId = controller.beginNavigation();
      expect(
        controller.restoreHistorySnapshotVisibleState({
          navId,
          state: snapshotState,
          targetHref: "https://example.com/restored",
        }),
      ).toBe(true);
      // React commits the restored tree inside the popstate handler's flushSync,
      // before it reaches finalizeNavigation(); the restored page's layout
      // effects can post an action from there.
      controller.beginNavigationRenderCommit(stateRef.current.renderId);
      expect(controller.waitForUserNavigationCommit()).toBeNull();

      await expect(
        controller.commitSameUrlNavigatePayload(
          Promise.resolve(createResolvedElements("route:/restored/action", "/")),
          stateRef.current.navigationSnapshot,
          { data: "saved", ok: true },
          stateRef.current,
          {
            onDiscardedRevalidation,
            revalidation: "dynamicOnly",
            startedNavigationId: controller.getActiveNavigationId(),
            targetHref: "https://example.com/restored",
          },
        ),
      ).resolves.toBe("saved");

      expect(stateRef.current.routeId).toBe("route:/restored/action");
      expect(onDiscardedRevalidation).not.toHaveBeenCalled();
      controller.commitNavigationRender(stateRef.current.renderId);
      controller.finalizeNavigation(navId, null);
    } finally {
      detach();
    }
  });

  it("matches visible history snapshot targets after stripping basePath and canonicalizing search", () => {
    const currentState = createState({
      elements: createResolvedElements("route:/scroll-restoration/other", "/"),
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/scroll-restoration/other",
        {},
      ),
      routeId: "route:/scroll-restoration/other",
      visibleCommitVersion: 7,
    });
    const snapshotState = createState({
      elements: createResolvedElements("route:/scroll-restoration", "/"),
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/scroll-restoration?q=a+b",
        {},
      ),
      routeId: "route:/scroll-restoration",
      visibleCommitVersion: 2,
    });
    const { controller, stateRef } = createControllerHarness(currentState, {
      basePath: "/docs",
    });
    const navId = controller.beginNavigation();

    const restored = controller.restoreHistorySnapshotVisibleState({
      navId,
      state: snapshotState,
      targetHref: "https://example.com/docs/scroll-restoration?q=a%20b",
    });

    expect(restored).toBe(true);
    expect(stateRef.current.routeId).toBe("route:/scroll-restoration");
    expect(stateRef.current.visibleCommitVersion).toBe(8);
  });

  it("rejects visible history snapshots for stale navigation lifecycles", () => {
    const currentState = createState({ visibleCommitVersion: 7 });
    const snapshotState = createState({
      elements: createResolvedElements("route:/scroll-restoration", "/"),
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/scroll-restoration",
        {},
      ),
      routeId: "route:/scroll-restoration",
    });
    const { controller, stateRef } = createControllerHarness(currentState);
    const staleNavId = controller.beginNavigation();
    controller.beginNavigation();

    const restored = controller.restoreHistorySnapshotVisibleState({
      navId: staleNavId,
      state: snapshotState,
      targetHref: "https://example.com/scroll-restoration",
    });

    expect(restored).toBe(false);
    expect(stateRef.current).toBe(currentState);
  });

  it("rejects visible history snapshots when the active target does not match", () => {
    const currentState = createState({ visibleCommitVersion: 7 });
    const snapshotState = createState({
      elements: createResolvedElements("route:/scroll-restoration", "/"),
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/scroll-restoration",
        {},
      ),
      routeId: "route:/scroll-restoration",
    });
    const { controller, stateRef } = createControllerHarness(currentState);
    const navId = controller.beginNavigation();

    const restored = controller.restoreHistorySnapshotVisibleState({
      navId,
      state: snapshotState,
      targetHref: "https://example.com/scroll-restoration/other",
    });

    expect(restored).toBe(false);
    expect(stateRef.current).toBe(currentState);
  });
});

describe("app browser entry state helpers", () => {
  it("requires renderId when creating pending commits", () => {
    // @ts-expect-error renderId is required to avoid duplicate commit ids.
    void createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState: createState(),
      nextElements: Promise.resolve(createResolvedElements("route:/dashboard", "/")),
      navigationSnapshot: createState().navigationSnapshot,
      operationLane: "navigation",
      type: "navigate",
    });
  });

  it("merges elements on approved navigate commits", async () => {
    const previousElements = createResolvedElements("route:/initial", "/", null, {
      "layout:/": React.createElement("div", null, "layout"),
    });
    const state = createState({
      bfcacheIds: {
        "layout:/": "0",
      },
      elements: previousElements,
    });

    const nextState = await applyApprovedTestCommit(state, {
      extraEntries: {
        "page:/next": React.createElement("main", null, "next"),
      },
      rootLayoutTreePath: "/",
      routeId: "route:/next",
    });

    expect(nextState.routeId).toBe("route:/next");
    expect(nextState.interceptionContext).toBeNull();
    expect(nextState.previousNextUrl).toBeNull();
    expect(nextState.rootLayoutTreePath).toBe("/");
    expect(nextState.visibleCommitVersion).toBe(1);
    expect(nextState.activeOperation).toMatchObject({
      id: 1,
      lane: "navigation",
      startedVisibleCommitVersion: 0,
      state: "committed",
      visibleCommitVersion: 1,
    });
    expect(nextState.elements).toMatchObject({
      "layout:/": expect.anything(),
      "page:/next": expect.anything(),
    });
  });

  it("merges planner-approved elements on navigation replace commits", async () => {
    const nextElements = createResolvedElements("route:/next", "/", null, {
      "page:/next": React.createElement("main", null, "next"),
    });

    const state = createState();
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState: state,
      nextElements: Promise.resolve(nextElements),
      navigationSnapshot: state.navigationSnapshot,
      operationLane: "navigation",
      renderId: 1,
      type: "replace",
    });
    const approval = approvePendingNavigationCommit({
      activeNavigationId: 1,
      currentState: state,
      pending,
      routeManifest: createRouteManifestForPendingCommit(state, pending),
      startedNavigationId: 1,
      targetHref: "https://example.com/next",
    });
    if (approval.approvedCommit === null) {
      throw new Error("Expected approved visible commit");
    }

    const nextState = applyApprovedVisibleCommit(state, approval.approvedCommit);

    expect(nextState.elements).toEqual(nextElements);
    expect(nextState.interceptionContext).toBeNull();
    expect(nextState.previousNextUrl).toBeNull();
    expect(nextState.elements).toMatchObject({
      "page:/next": expect.anything(),
    });
  });

  it("increments the visible commit version once per approved visible commit", async () => {
    const initialState = createState();
    const firstState = await applyApprovedTestCommit(initialState, {
      renderId: 101,
      rootLayoutTreePath: "/",
      routeId: "route:/one",
    });
    const secondState = await applyApprovedTestCommit(firstState, {
      renderId: 102,
      rootLayoutTreePath: "/",
      routeId: "route:/two",
    });

    expect(firstState.visibleCommitVersion).toBe(1);
    expect(secondState.visibleCommitVersion).toBe(2);
    expect(secondState.activeOperation).toMatchObject({
      id: 102,
      startedVisibleCommitVersion: 1,
      state: "committed",
      visibleCommitVersion: 2,
    });
  });

  it("does not export a raw visible state reducer outside the approved commit boundary", async () => {
    const stateModule = await import("../packages/vinext/src/server/app-browser-state.js");

    expect(Object.hasOwn(stateModule, "routerReducer")).toBe(false);
  });

  it("carries interception context through pending navigation commits", async () => {
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState: createState(),
      nextElements: Promise.resolve(
        createResolvedElements(
          "route:/feed",
          "/",
          "/feed",
          {
            "page:/feed": React.createElement("main", null, "feed"),
          },
          [AppElementsWire.encodeLayoutId("/")],
          [],
          createInterceptionProof("/feed", "/photos/42"),
        ),
      ),
      navigationSnapshot: createState().navigationSnapshot,
      operationLane: "navigation",
      previousNextUrl: "/feed",
      renderId: 1,
      type: "navigate",
    });

    expect(pending.routeId).toBe("route:/feed");
    expect(pending.interception).toEqual(createInterceptionProof("/feed", "/photos/42"));
    expect(pending.interceptionContext).toBe("/feed");
    expect(pending.previousNextUrl).toBe("/feed");
    expect(pending.action.interception).toEqual(createInterceptionProof("/feed", "/photos/42"));
    expect(pending.action.interceptionContext).toBe("/feed");
    expect(pending.action.previousNextUrl).toBe("/feed");
  });

  // A payload of the whole intercepting route, for a source without the slot,
  // carries no interception proof but still renders for that source, so a
  // refresh or traversal of its entry sends the source again, as Next.js
  // re-sends previousNextUrl.
  it("keeps the source of a whole intercepting route for its entry", async () => {
    const commit = async (
      wholeInterceptionSource: string | undefined,
      type: "navigate" | "traverse" = "navigate",
      interceptionContext = "/club/static",
    ) => {
      const state = createState();
      const pending = await createPendingNavigationCommit({
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        currentState: state,
        nextElements: Promise.resolve(
          createResolvedElements("route:/club/static/pics/1", "/", interceptionContext, {
            "page:/club/static/pics/1": React.createElement("main", null, "pic modal"),
            ...(wholeInterceptionSource === undefined
              ? {}
              : { [AppElementsWire.keys.wholeInterceptionSource]: wholeInterceptionSource }),
          }),
        ),
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/club/static/pics/1",
          {},
        ),
        operationLane: type === "traverse" ? "traverse" : "navigation",
        previousNextUrl: "/club/static",
        renderId: 1,
        type,
      });
      return { pending, state };
    };

    for (const type of ["navigate", "traverse"] as const) {
      const { pending, state } = await commit("/club/static", type);
      expect(pending.interception).toBeNull();
      expect(pending.previousNextUrl).toBe("/club/static");
      expect(pending.action.previousNextUrl).toBe("/club/static");
      // It commits as an ordinary navigation, under the target's own route.
      const approval = approvePendingNavigationCommit({
        activeNavigationId: 1,
        currentState: state,
        pending,
        routeManifest: createRouteManifestForPendingCommit(state, pending),
        startedNavigationId: 1,
        targetHref: "https://example.com/club/static/pics/1",
      });
      if (approval.approvedCommit === null) throw new Error("Expected approved visible commit");
      const nextState = applyApprovedVisibleCommit(state, approval.approvedCommit);
      expect(nextState.routeId).toBe("route:/club/static/pics/1");
      expect(nextState.interception).toBeNull();
      expect(nextState.previousNextUrl).toBe("/club/static");
    }
    // Without the mark, or with one naming another source, the payload is the
    // target's own render.
    expect((await commit(undefined)).pending.previousNextUrl).toBeNull();
    expect((await commit("/club/other")).pending.previousNextUrl).toBeNull();
  });

  // A refresh of an intercept opened from an unmatched URL's not-found page
  // sends /_not-found again and commits the whole intercepting route softly,
  // as Next.js does when the root layout has no other slot.
  it("keeps /_not-found as the source when an intercept from a not-found page refreshes", async () => {
    const createWholeRouteElements = () =>
      createResolvedElements("route:/photos/1", "/", "/_not-found", {
        "page:/photos/1": React.createElement("main", null, "photo modal"),
        [AppElementsWire.keys.wholeInterceptionSource]: "/_not-found",
      });
    const navigationSnapshot = createClientNavigationRenderSnapshot(
      "https://example.com/photos/1",
      {},
    );
    const state = createState({
      elements: createWholeRouteElements(),
      interceptionContext: "/_not-found",
      navigationSnapshot,
      previousNextUrl: "/_not-found",
      routeId: "route:/photos/1",
    });
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState: state,
      nextElements: Promise.resolve(createWholeRouteElements()),
      navigationSnapshot,
      operationLane: "refresh",
      previousNextUrl: "/_not-found",
      renderId: 1,
      type: "navigate",
    });
    expect(pending.previousNextUrl).toBe("/_not-found");

    const approval = approvePendingNavigationCommit({
      activeNavigationId: 1,
      currentState: state,
      pending,
      routeManifest: createRouteManifestForPendingCommit(state, pending),
      startedNavigationId: 1,
      targetHref: "https://example.com/photos/1",
    });
    if (approval.approvedCommit === null) throw new Error("Expected approved visible commit");
    const nextState = applyApprovedVisibleCommit(state, approval.approvedCommit);
    expect(nextState.routeId).toBe("route:/photos/1");
    expect(nextState.interception).toBeNull();
    expect(nextState.previousNextUrl).toBe("/_not-found");
  });

  // A sibling intercept's payload carries no interception proof, but its page
  // is the intercepting route's own, so its entry keeps the source it was
  // opened from, /_not-found included, as Next.js re-sends `previousNextUrl`
  // while its tree holds an interception route.
  it("keeps the source of a sibling intercept for its entry", async () => {
    const commit = async (sourcePage: string, interceptionContext: string | null) => {
      const state = createState();
      const pending = await createPendingNavigationCommit({
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        currentState: state,
        nextElements: Promise.resolve(
          createResolvedElements(
            "route:/photos/1",
            "/",
            interceptionContext,
            { "page:/photos/1": React.createElement("main", null, "photo") },
            undefined,
            [],
            null,
            sourcePage,
          ),
        ),
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/photos/1",
          {},
        ),
        operationLane: "navigation",
        previousNextUrl: interceptionContext,
        renderId: 1,
        type: "navigate",
      });
      return { pending, state };
    };

    for (const source of ["/_not-found", "/"]) {
      const { pending, state } = await commit("/(.)photos/[id]/page", source);
      expect(pending.interception).toBeNull();
      expect(pending.previousNextUrl).toBe(source);
      const approval = approvePendingNavigationCommit({
        activeNavigationId: 1,
        currentState: state,
        pending,
        routeManifest: createRouteManifestForPendingCommit(state, pending),
        startedNavigationId: 1,
        targetHref: "https://example.com/photos/1",
      });
      if (approval.approvedCommit === null) throw new Error("Expected approved visible commit");
      const nextState = applyApprovedVisibleCommit(state, approval.approvedCommit);
      expect(nextState.interception).toBeNull();
      expect(nextState.previousNextUrl).toBe(source);
    }
    // The target's own page keeps no source.
    expect((await commit("/photos/[id]/page", "/_not-found")).pending.previousNextUrl).toBeNull();
  });

  // Next.js navigates and prefetches with `nextUrl`, the path of the tree it
  // rendered. A sibling intercept's or a whole intercepting route's tree stops
  // at the interception marker, so that is the owner's path with the source's
  // values. It decides which targets intercept; the entry still sends the
  // source it keeps, a page the server can check.
  it("intercepts from an intercepting route's own tree path", () => {
    const source = (
      sourcePage: string,
      previousNextUrl: string,
      options: { basePath?: string; whole?: boolean; interception?: boolean } = {},
    ) => {
      const context = resolveInterceptionContextFromPreviousNextUrl(
        previousNextUrl,
        options.basePath,
      );
      const resolved = resolveNavigationInterceptionSource(
        {
          elements: createResolvedElements(
            "route:/photos/1",
            "/",
            context,
            options.whole ? { [AppElementsWire.keys.wholeInterceptionSource]: context } : {},
            undefined,
            [],
            options.interception ? createInterceptionProof(context!, "/photos/1") : null,
            sourcePage,
          ),
          previousNextUrl,
        },
        options.basePath ?? "",
      );
      expect(resolved.previousNextUrl).toBe(previousNextUrl);
      return resolved.pathname;
    };

    // Sibling intercepts.
    expect(source("/(.)photos/[id]/page", "/feed")).toBe("/");
    expect(source("/(.)photos/[id]/page", "/_not-found")).toBe("/");
    expect(source("/(.)photos/[id]/page", "/docs/feed", { basePath: "/docs" })).toBe("/docs");
    expect(source("/(g)/feed/(.)photos/[id]/page", "/feed?tab=1")).toBe("/feed");
    expect(source("/[team]/(..)photos/[id]/page", "/acme/members")).toBe("/acme");
    // Whole intercepting routes, through the slot's folders above the marker.
    expect(
      source(
        "/nextjs-compat/intercept-source-group/(shared)/club/[slug]/[album]/(.)tracks/[id]/page",
        "/nextjs-compat/intercept-source-group/club/static/one",
        { whole: true },
      ),
    ).toBe("/nextjs-compat/intercept-source-group/club/static/one");
    expect(source("/(g)/(.)photos/[id]/page", "/_not-found", { whole: true })).toBe("/");
    expect(source("/[slug]/(.)photos/[id]/page", "/_not-found", { whole: true })).toBe(
      "/_not-found",
    );
    // A source page without a marker stops at the owner.
    expect(source("/(g)/page", "/_not-found", { whole: true })).toBe("/");
    expect(source("/[slug]/page", "/_not-found", { whole: true })).toBe("/_not-found");
    expect(source("/club/[slug]/page", "/club/static", { whole: true })).toBe("/club/static");
    expect(source("/[...rest]/page", "/a/b", { whole: true })).toBe("/a/b");
    // A slot intercept keeps its source page beneath the modal.
    expect(source("/feed/page", "/feed", { interception: true })).toBe(null);
  });

  it("mints fresh bfcache ids instead of reusing current ids when requested", async () => {
    const currentRootLayout = React.createElement("div", null, "current root");
    const nextRootLayout = React.createElement("div", null, "next root");
    const currentState = createState({
      bfcacheIds: {
        "layout:/": "_b_4_",
      },
      elements: createResolvedElements("route:/dashboard", "/", null, {
        "layout:/": currentRootLayout,
      }),
    });

    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState,
      nextElements: Promise.resolve(
        createResolvedElements("route:/settings", "/", null, {
          "layout:/": nextRootLayout,
        }),
      ),
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      operationLane: "traverse",
      renderId: 1,
      reuseCurrentBfcacheIds: false,
      type: "traverse",
    });

    expect(pending.action.reuseCurrentBfcacheIds).toBe(false);
    expect(pending.action.bfcacheIds["layout:/"]).toMatch(/^_b_\d+_$/);
    expect(pending.action.bfcacheIds["layout:/"]).not.toBe("_b_4_");
  });

  it("clears previousNextUrl when traversing to a non-intercepted entry", async () => {
    // Traversing back from an intercepted modal (/photos/42 from /feed) to
    // /feed itself. The traverse branch reads null from /feed's history state
    // and passes previousNextUrl: null explicitly — meaning "not intercepted".
    // This must not inherit the current state's stale "/feed" value.
    const interceptedState = createState({
      interceptionContext: "/feed",
      previousNextUrl: "/feed",
      routeId: "route:/feed",
    });

    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState: interceptedState,
      nextElements: Promise.resolve(createResolvedElements("route:/feed", "/")),
      navigationSnapshot: createState().navigationSnapshot,
      operationLane: "traverse",
      previousNextUrl: null,
      renderId: 2,
      type: "traverse",
    });

    expect(pending.previousNextUrl).toBeNull();
    expect(pending.action.previousNextUrl).toBeNull();
  });

  it("hard navigates instead of merging when the root layout changes", async () => {
    const currentState = createState({
      rootLayoutTreePath: "/(marketing)",
    });
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState,
      nextElements: Promise.resolve(createResolvedElements("route:/dashboard", "/(dashboard)")),
      navigationSnapshot: currentState.navigationSnapshot,
      operationLane: "navigation",
      renderId: 1,
      type: "navigate",
    });

    expect(
      resolvePendingNavigationCommitDispositionDecision({
        activeNavigationId: 3,
        currentState,
        pending,
        routeManifest: createRouteManifestForPendingCommit(currentState, pending),
        startedNavigationId: 3,
      }).disposition,
    ).toBe("hard-navigate");
  });

  it("defers commit classification until the payload has resolved", async () => {
    let resolveElements: ((value: AppElements) => void) | undefined;
    const nextElements = new Promise<AppElements>((resolve) => {
      resolveElements = resolve;
    });
    let resolved = false;
    const pending = createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState: createState(),
      nextElements,
      navigationSnapshot: createState().navigationSnapshot,
      operationLane: "navigation",
      renderId: 1,
      type: "navigate",
    }).then((result) => {
      resolved = true;
      return result;
    });

    expect(resolved).toBe(false);

    if (!resolveElements) {
      throw new Error("Expected deferred elements resolver");
    }

    resolveElements(
      normalizeAppElements({
        [APP_ROUTE_KEY]: "route:/dashboard",
        [APP_ROOT_LAYOUT_KEY]: "/",
        "page:/dashboard": React.createElement("main", null, "dashboard"),
      }),
    );

    const result = await pending;

    expect(resolved).toBe(true);
    expect(result.routeId).toBe("route:/dashboard");
  });

  it("creates pending operation records from the current visible commit version", async () => {
    const currentState = createState({
      visibleCommitVersion: 4,
    });

    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState,
      nextElements: Promise.resolve(createResolvedElements("route:/dashboard", "/")),
      navigationSnapshot: currentState.navigationSnapshot,
      operationLane: "refresh",
      renderId: 9,
      type: "navigate",
    });

    expect(pending.action.operation).toEqual({
      id: 9,
      lane: "refresh",
      startedVisibleCommitVersion: 4,
      state: "pending",
    });

    const approval = approvePendingNavigationCommit({
      activeNavigationId: 1,
      currentState,
      pending,
      routeManifest: createRouteManifestForPendingCommit(currentState, pending),
      startedNavigationId: 1,
      targetHref: "https://example.com/dashboard",
    });
    if (approval.approvedCommit === null) {
      throw new Error("Expected approved visible commit");
    }

    const committedState = applyApprovedVisibleCommit(currentState, approval.approvedCommit);
    expect(committedState.visibleCommitVersion).toBe(5);
    expect(committedState.activeOperation).toEqual({
      id: 9,
      lane: "refresh",
      startedVisibleCommitVersion: 4,
      state: "committed",
      visibleCommitVersion: 5,
    });
  });

  it("skips a pending commit when a newer navigation has become active", async () => {
    const currentState = createState();
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState,
      nextElements: Promise.resolve(createResolvedElements("route:/dashboard", "/")),
      navigationSnapshot: currentState.navigationSnapshot,
      operationLane: "navigation",
      renderId: 1,
      type: "navigate",
    });

    expect(
      resolvePendingNavigationCommitDispositionDecision({
        activeNavigationId: 5,
        currentState,
        pending,
        routeManifest: createRouteManifestForPendingCommit(currentState, pending),
        startedNavigationId: 4,
      }).disposition,
    ).toBe("skip");
  });

  it("skips a refresh commit when visible state changed after the refresh started", async () => {
    const refreshStartState = createState({ visibleCommitVersion: 4 });
    const latestState = createState({
      routeId: "route:/hmr",
      visibleCommitVersion: 5,
    });
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState: refreshStartState,
      nextElements: Promise.resolve(createResolvedElements("route:/dashboard", "/")),
      navigationSnapshot: refreshStartState.navigationSnapshot,
      operationLane: "refresh",
      renderId: 22,
      type: "navigate",
    });

    const approval = approvePendingNavigationCommit({
      activeNavigationId: 7,
      currentState: latestState,
      pending,
      routeManifest: createRouteManifestForPendingCommit(latestState, pending),
      startedNavigationId: 7,
      targetHref: "https://example.com/dashboard",
    });

    expect(approval.decision.disposition).toBe("no-commit");
    expect(approval.decision.trace.entries).toEqual([
      {
        code: NavigationTraceTransactionCodes.noCommit,
        fields: {
          operationLane: "refresh",
          pendingOperationId: 22,
          startedVisibleCommitVersion: 4,
        },
      },
      {
        code: NavigationTraceReasonCodes.staleOperation,
        fields: {
          activeNavigationId: 7,
          currentRootLayoutTreePath: "/",
          currentVisibleCommitVersion: 5,
          nextRootLayoutTreePath: "/",
          startedNavigationId: 7,
          startedVisibleCommitVersion: 4,
          targetHref: "https://example.com/dashboard",
        },
      },
    ]);
    expect(approval.approvedCommit).toBeNull();
  });

  it("skips a traverse commit when visible state changed after traversal started", async () => {
    const traverseStartState = createState({ visibleCommitVersion: 2 });
    const latestState = createState({
      routeId: "route:/newer",
      visibleCommitVersion: 3,
    });
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState: traverseStartState,
      nextElements: Promise.resolve(createResolvedElements("route:/previous", "/")),
      navigationSnapshot: traverseStartState.navigationSnapshot,
      operationLane: "traverse",
      previousNextUrl: null,
      renderId: 23,
      type: "traverse",
    });

    const approval = approvePendingNavigationCommit({
      activeNavigationId: 8,
      currentState: latestState,
      pending,
      routeManifest: createRouteManifestForPendingCommit(latestState, pending),
      startedNavigationId: 8,
      targetHref: "https://example.com/previous",
    });

    expect(approval.decision.disposition).toBe("no-commit");
    expect(approval.decision.trace.entries).toEqual([
      {
        code: NavigationTraceTransactionCodes.noCommit,
        fields: {
          operationLane: "traverse",
          pendingOperationId: 23,
          startedVisibleCommitVersion: 2,
        },
      },
      {
        code: NavigationTraceReasonCodes.staleOperation,
        fields: {
          activeNavigationId: 8,
          currentRootLayoutTreePath: "/",
          currentVisibleCommitVersion: 3,
          nextRootLayoutTreePath: "/",
          startedNavigationId: 8,
          startedVisibleCommitVersion: 2,
          targetHref: "https://example.com/previous",
        },
      },
    ]);
    expect(approval.approvedCommit).toBeNull();
  });

  it("traces stale pending commits with compact reason codes and structured fields", async () => {
    const decision = await resolveTestPendingNavigationCommitDispositionDecision({
      activeNavigationId: 5,
      currentVisibleCommitVersion: 0,
      currentRootLayoutTreePath: "/",
      nextRootLayoutTreePath: "/(dashboard)",
      startedNavigationId: 4,
      startedVisibleCommitVersion: 0,
    });

    expect(decision.disposition).toBe("skip");
    expect(decision.trace).toEqual({
      schemaVersion: NAVIGATION_TRACE_SCHEMA_VERSION,
      entries: [
        {
          code: NavigationTraceReasonCodes.staleOperation,
          fields: {
            activeNavigationId: 5,
            currentRootLayoutTreePath: "/",
            currentVisibleCommitVersion: 0,
            nextRootLayoutTreePath: "/(dashboard)",
            startedNavigationId: 4,
            startedVisibleCommitVersion: 0,
          },
        },
      ],
    });
  });

  it("treats a visible commit version mismatch as stale before root-boundary decisions", async () => {
    const decision = await resolveTestPendingNavigationCommitDispositionDecision({
      activeNavigationId: 2,
      currentVisibleCommitVersion: 1,
      currentRootLayoutTreePath: "/",
      nextRootLayoutTreePath: "/",
      startedNavigationId: 2,
      startedVisibleCommitVersion: 0,
    });

    expect(decision.disposition).toBe("skip");
    expect(decision.trace.entries[0]?.code).toBe(NavigationTraceReasonCodes.staleOperation);
  });

  it("commits over a visible commit from a navigation it superseded", async () => {
    // Rapid same-route clicks: the first navigation's render advances the
    // version after the second one started. The latest navigation still wins.
    const decision = await resolveTestPendingNavigationCommitDispositionDecision({
      activeNavigationId: 2,
      currentActiveOperation: {
        id: 1,
        lane: "navigation",
        navigationId: 1,
        startedVisibleCommitVersion: 0,
        state: "committed",
        visibleCommitVersion: 1,
      },
      currentVisibleCommitVersion: 1,
      currentRootLayoutTreePath: "/",
      nextRootLayoutTreePath: "/",
      startedNavigationId: 2,
      startedVisibleCommitVersion: 0,
    });

    expect(decision.disposition).toBe("dispatch");
  });

  it("commits over a refresh commit that started under an older navigation", async () => {
    // A server action revalidates, then its caller runs router.back(). React
    // renders the action's refresh-lane commit after the traversal started;
    // the traversal still wins.
    const decision = await resolveTestPendingNavigationCommitDispositionDecision({
      activeNavigationId: 2,
      currentActiveOperation: {
        id: 1,
        lane: "refresh",
        navigationId: 1,
        startedVisibleCommitVersion: 0,
        state: "committed",
        visibleCommitVersion: 1,
      },
      currentVisibleCommitVersion: 1,
      currentRootLayoutTreePath: "/",
      nextRootLayoutTreePath: "/",
      startedNavigationId: 2,
      startedVisibleCommitVersion: 0,
    });

    expect(decision.disposition).toBe("dispatch");
  });

  it("stays stale for an operation without a navigation id that compares a render id", async () => {
    // HMR approval passes its render id as startedNavigationId, so an id
    // ahead of a committed navigation's must not read as superseding it.
    const decision = await resolveTestPendingNavigationCommitDispositionDecision({
      activeNavigationId: 2,
      currentActiveOperation: {
        id: 1,
        lane: "navigation",
        navigationId: 1,
        startedVisibleCommitVersion: 0,
        state: "committed",
        visibleCommitVersion: 1,
      },
      currentVisibleCommitVersion: 1,
      currentRootLayoutTreePath: "/",
      nextRootLayoutTreePath: "/",
      pendingNavigationId: null,
      startedNavigationId: 2,
      startedVisibleCommitVersion: 0,
    });

    expect(decision.disposition).toBe("skip");
    expect(decision.trace.entries[0]?.code).toBe(NavigationTraceReasonCodes.staleOperation);
  });

  it("treats stale state as authoritative even when the root boundary changed", async () => {
    const decision = await resolveTestPendingNavigationCommitDispositionDecision({
      activeNavigationId: 2,
      currentVisibleCommitVersion: 1,
      currentRootLayoutTreePath: "/(marketing)",
      nextRootLayoutTreePath: "/(dashboard)",
      startedNavigationId: 2,
      startedVisibleCommitVersion: 0,
    });

    expect(decision).toEqual({
      disposition: "skip",
      preserveElementIds: [],
      trace: {
        schemaVersion: NAVIGATION_TRACE_SCHEMA_VERSION,
        entries: [
          {
            code: NavigationTraceReasonCodes.staleOperation,
            fields: {
              activeNavigationId: 2,
              currentRootLayoutTreePath: "/(marketing)",
              currentVisibleCommitVersion: 1,
              nextRootLayoutTreePath: "/(dashboard)",
              startedNavigationId: 2,
              startedVisibleCommitVersion: 0,
            },
          },
        ],
      },
    });
  });

  it("traces root-boundary hard navigation decisions", async () => {
    const decision = await resolveTestPendingNavigationCommitDispositionDecision({
      activeNavigationId: 2,
      currentVisibleCommitVersion: 0,
      currentRootLayoutTreePath: "/(marketing)",
      nextRootLayoutTreePath: "/(dashboard)",
      startedNavigationId: 2,
      startedVisibleCommitVersion: 0,
    });

    expect(decision.disposition).toBe("hard-navigate");
    expect(decision.trace.entries).toEqual([
      {
        code: NavigationTraceReasonCodes.rootBoundaryChanged,
        fields: {
          activeNavigationId: 2,
          currentRootLayoutTreePath: "/(marketing)",
          currentVisibleCommitVersion: 0,
          nextRootLayoutTreePath: "/(dashboard)",
          startedNavigationId: 2,
          startedVisibleCommitVersion: 0,
        },
      },
    ]);
  });

  it("rejects cache-restored pending commits when cache-entry proof metadata is absent", async () => {
    const currentState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/dashboard/profile",
        {},
      ),
      routeId: "route:/dashboard/profile",
    });
    const pending = await createPendingNavigationCommit({
      currentState,
      nextElements: Promise.resolve(
        createResolvedElements(
          "route:/dashboard/settings",
          "/",
          null,
          {
            "page:/dashboard/settings": React.createElement("main", null, "settings"),
          },
          ["layout:/"],
        ),
      ),
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/dashboard/settings",
        {},
      ),
      operationLane: "navigation",
      renderId: 2,
      payloadOrigin: VISITED_CACHE_APP_NAVIGATION_PAYLOAD_ORIGIN,
      type: "navigate",
    });

    const decision = resolvePendingNavigationCommitDispositionDecision({
      activeNavigationId: 2,
      currentState,
      pending,
      routeManifest: createRouteManifestForPendingCommit(currentState, pending),
      startedNavigationId: 2,
      targetHref: "https://example.com/dashboard/settings",
    });

    expect(decision.disposition).toBe("hard-navigate");
    expect(decision.trace.entries).toEqual([
      {
        code: NavigationTraceReasonCodes.cacheProofRejected,
        fields: {
          activeNavigationId: 2,
          cacheProofCode: "CP_CACHE_ENTRY_PROOF_MISSING",
          currentRootLayoutTreePath: "/",
          currentVisibleCommitVersion: 0,
          nextRootLayoutTreePath: "/",
          startedNavigationId: 2,
          startedVisibleCommitVersion: 0,
          targetHref: "https://example.com/dashboard/settings",
        },
      },
    ]);
  });

  it("classifies complete dynamic payload metadata as client-cacheable", () => {
    const elements = createResolvedElements("route:/dashboard/settings", "/", null, {
      "page:/dashboard/settings": React.createElement("main", null, "settings"),
    });

    expect(isCompleteAppPayloadMetadata(AppElementsWire.readMetadata(elements))).toBe(true);
    expect(isCacheRestorableAppPayloadMetadata(AppElementsWire.readMetadata(elements))).toBe(false);
  });

  it("does not classify skip-pruned payload metadata as cache-restorable", () => {
    const layoutId = AppElementsWire.encodeLayoutId("/");
    const elements = createResolvedElements(
      "route:/dashboard/settings",
      "/",
      null,
      {
        [APP_CACHE_ENTRY_REUSE_PROOF_KEY]: createCacheEntryReuseProof(null),
        [APP_SKIPPED_LAYOUT_IDS_KEY]: [layoutId],
        "page:/dashboard/settings": React.createElement("main", null, "settings"),
      },
      [layoutId],
    );

    expect(isCompleteAppPayloadMetadata(AppElementsWire.readMetadata(elements))).toBe(false);
  });

  it("traces unknown root-layout identity without preserving absent slots", async () => {
    const decision = await resolveTestPendingNavigationCommitDispositionDecision({
      activeNavigationId: 2,
      currentVisibleCommitVersion: 0,
      currentRootLayoutTreePath: "/",
      nextRootLayoutTreePath: null,
      startedNavigationId: 2,
      startedVisibleCommitVersion: 0,
    });

    expect(decision.disposition).toBe("dispatch");
    expect(decision.trace.entries[0]?.code).toBe(NavigationTraceReasonCodes.rootBoundaryUnknown);
  });

  it("traces matching root-layout dispatches as current commits", async () => {
    const decision = await resolveTestPendingNavigationCommitDispositionDecision({
      activeNavigationId: 2,
      currentVisibleCommitVersion: 0,
      currentRootLayoutTreePath: "/",
      nextRootLayoutTreePath: "/",
      startedNavigationId: 2,
      startedVisibleCommitVersion: 0,
    });

    expect(decision.disposition).toBe("dispatch");
    expect(decision.trace.entries).toEqual([
      {
        code: NavigationTraceReasonCodes.commitCurrent,
        fields: {
          activeNavigationId: 2,
          currentRootLayoutTreePath: "/",
          currentVisibleCommitVersion: 0,
          nextRootLayoutTreePath: "/",
          startedNavigationId: 2,
          startedVisibleCommitVersion: 0,
        },
      },
    ]);
  });

  it("normalizes encoded route-state paths before validating interception proof", async () => {
    const slotId = AppElementsWire.encodeSlotId("modal", "/café");
    const currentState = createState({
      layoutIds: [AppElementsWire.encodeLayoutId("/"), AppElementsWire.encodeLayoutId("/café")],
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/caf%C3%A9", {}),
      rootLayoutTreePath: "/",
      routeId: AppElementsWire.encodeRouteId("/café", null),
      slotBindings: [
        {
          ownerLayoutId: AppElementsWire.encodeLayoutId("/café"),
          slotId,
          state: "default",
        },
      ],
    });
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState,
      nextElements: Promise.resolve(
        createResolvedElements(
          AppElementsWire.encodeRouteId("/café", null),
          "/",
          "/caf%C3%A9",
          {
            "page:/café": React.createElement("main", null, "source"),
          },
          [AppElementsWire.encodeLayoutId("/"), AppElementsWire.encodeLayoutId("/café")],
          [
            {
              ownerLayoutId: AppElementsWire.encodeLayoutId("/café"),
              slotId,
              state: "active",
            },
          ],
          createInterceptionProof("/café", "/photos/café", slotId),
        ),
      ),
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/photos/caf%C3%A9",
        {},
      ),
      operationLane: "navigation",
      previousNextUrl: "/caf%C3%A9",
      renderId: 1,
      type: "navigate",
    });

    const decision = resolvePendingNavigationCommitDispositionDecision({
      activeNavigationId: 1,
      currentState,
      pending,
      routeManifest: createRouteManifestForPendingCommit(currentState, pending),
      startedNavigationId: 1,
    });

    expect(decision.disposition).toBe("dispatch");
    if (decision.disposition !== "dispatch") {
      throw new Error("Expected dispatch decision");
    }
    expect(decision.preserveElementIds).toEqual([
      AppElementsWire.encodeLayoutId("/"),
      AppElementsWire.encodeLayoutId("/café"),
    ]);
    expect(decision.trace.entries[0]?.code).toBe(
      NavigationTraceReasonCodes.interceptedCommitCurrent,
    );
  });

  it("builds a merge commit for refresh and server-action payloads", async () => {
    const refreshCommit = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState: createState(),
      nextElements: Promise.resolve(createResolvedElements("route:/dashboard", "/")),
      navigationSnapshot: createState().navigationSnapshot,
      operationLane: "refresh",
      previousNextUrl: "/feed",
      renderId: 1,
      type: "navigate",
    });

    expect(refreshCommit.action.type).toBe("navigate");
    expect(refreshCommit.routeId).toBe("route:/dashboard");
    expect(refreshCommit.rootLayoutTreePath).toBe("/");
    expect(refreshCommit.previousNextUrl).toBeNull();
  });

  it("commits non-intercepted context-only payloads without preserving stale interception state", async () => {
    const currentState = createState({
      interception: createInterceptionProof("/feed", "/photos/42"),
      interceptionContext: "/feed",
      layoutIds: [AppElementsWire.encodeLayoutId("/"), AppElementsWire.encodeLayoutId("/feed")],
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/photos/42", {}),
      previousNextUrl: "/feed",
      rootLayoutTreePath: "/",
      routeId: AppElementsWire.encodeRouteId("/feed", null),
    });

    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState,
      nextElements: Promise.resolve(
        createResolvedElements(
          AppElementsWire.encodeRouteId("/feed", null),
          "/",
          "/feed",
          {
            [AppElementsWire.encodePageId("/feed", null)]: React.createElement(
              "main",
              null,
              "feed",
            ),
          },
          [AppElementsWire.encodeLayoutId("/"), AppElementsWire.encodeLayoutId("/feed")],
        ),
      ),
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/feed", {}),
      operationLane: "refresh",
      previousNextUrl: "/feed",
      renderId: 1,
      type: "navigate",
    });

    const decision = resolvePendingNavigationCommitDispositionDecision({
      activeNavigationId: 1,
      currentState,
      pending,
      routeManifest: createRouteManifestForPendingCommit(currentState, pending),
      startedNavigationId: 1,
    });

    expect(pending.interception).toBeNull();
    expect(pending.interceptionContext).toBe("/feed");
    expect(pending.previousNextUrl).toBeNull();
    expect(decision.disposition).toBe("dispatch");
    expect(decision.trace.entries[0]?.code).toBe(NavigationTraceReasonCodes.commitCurrent);

    const approval = approvePendingNavigationCommit({
      activeNavigationId: 1,
      currentState,
      pending,
      routeManifest: createRouteManifestForPendingCommit(currentState, pending),
      startedNavigationId: 1,
      targetHref: "https://example.com/feed",
    });
    if (approval.approvedCommit === null) {
      throw new Error("Expected context-only payload to commit");
    }
    const contextOnlyState = applyApprovedVisibleCommit(currentState, approval.approvedCommit);
    expect(contextOnlyState.interception).toBeNull();
    expect(contextOnlyState.previousNextUrl).toBeNull();
    expect(contextOnlyState.routeId).toBe(AppElementsWire.encodeRouteId("/feed", null));

    const interceptedPending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState: contextOnlyState,
      nextElements: Promise.resolve(
        createResolvedElements(
          AppElementsWire.encodeRouteId("/feed", null),
          "/",
          "/feed",
          {
            [AppElementsWire.encodePageId("/feed", null)]: React.createElement(
              "main",
              null,
              "feed",
            ),
            [AppElementsWire.encodeSlotId("modal", "/feed")]: React.createElement(
              "div",
              null,
              "modal",
            ),
          },
          [AppElementsWire.encodeLayoutId("/"), AppElementsWire.encodeLayoutId("/feed")],
          [
            {
              ownerLayoutId: AppElementsWire.encodeLayoutId("/feed"),
              slotId: AppElementsWire.encodeSlotId("modal", "/feed"),
              state: "active",
            },
          ],
          createInterceptionProof("/feed", "/photos/42"),
        ),
      ),
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/photos/42", {}),
      operationLane: "navigation",
      previousNextUrl: "/feed",
      renderId: 2,
      type: "navigate",
    });

    const interceptedApproval = approvePendingNavigationCommit({
      activeNavigationId: 2,
      currentState: contextOnlyState,
      pending: interceptedPending,
      routeManifest: createRouteManifestForPendingCommit(contextOnlyState, interceptedPending),
      startedNavigationId: 2,
      targetHref: "https://example.com/photos/42",
    });

    expect(interceptedApproval.decision.disposition).toBe("commit");
    expect(interceptedApproval.decision.trace.entries[1]?.code).toBe(
      NavigationTraceReasonCodes.interceptedCommitCurrent,
    );
  });

  it("creates an approved visible commit only after the current operation decision allows mutation", async () => {
    const currentState = createState();
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState,
      nextElements: Promise.resolve(
        createResolvedElements("route:/dashboard", "/", null, {
          "page:/dashboard": React.createElement("main", null, "dashboard"),
        }),
      ),
      navigationSnapshot: currentState.navigationSnapshot,
      operationLane: "navigation",
      renderId: 11,
      type: "navigate",
    });

    const approval = approvePendingNavigationCommit({
      activeNavigationId: 4,
      currentState,
      pending,
      routeManifest: createRouteManifestForPendingCommit(currentState, pending),
      startedNavigationId: 4,
      targetHref: "https://example.com/dashboard",
    });

    expect(approval.decision.disposition).toBe("commit");
    if (approval.decision.disposition !== "commit") {
      throw new Error("Expected visible commit approval");
    }
    expect(approval.decision.preserveAbsentSlots).toBe(false);
    if (approval.approvedCommit === null) {
      throw new Error("Expected approved visible commit");
    }
    expect(approval.decision.trace.entries).toEqual([
      {
        code: NavigationTraceTransactionCodes.visibleCommit,
        fields: {
          operationLane: "navigation",
          pendingOperationId: 11,
          startedVisibleCommitVersion: 0,
        },
      },
      {
        code: NavigationTraceReasonCodes.commitCurrent,
        fields: {
          activeNavigationId: 4,
          currentRootLayoutTreePath: "/",
          currentVisibleCommitVersion: 0,
          nextRootLayoutTreePath: "/",
          startedNavigationId: 4,
          startedVisibleCommitVersion: 0,
          targetHref: "https://example.com/dashboard",
        },
      },
    ]);

    const nextState = applyApprovedVisibleCommit(currentState, approval.approvedCommit);
    expect(nextState.routeId).toBe("route:/dashboard");
    expect(nextState.visibleCommitVersion).toBe(1);
    expect(nextState.activeOperation).toMatchObject({
      id: 11,
      lane: "navigation",
      startedVisibleCommitVersion: 0,
      state: "committed",
      visibleCommitVersion: 1,
    });
  });

  it("traces unknown root-layout approval as an unproven payload commit", async () => {
    const currentState = createState();
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState,
      nextElements: Promise.resolve(createResolvedElements("route:/legacy-payload", null)),
      navigationSnapshot: currentState.navigationSnapshot,
      operationLane: "navigation",
      renderId: 16,
      type: "navigate",
    });

    const approval = approvePendingNavigationCommit({
      activeNavigationId: 6,
      currentState,
      pending,
      routeManifest: createRouteManifestForPendingCommit(currentState, pending),
      startedNavigationId: 6,
      targetHref: "https://example.com/legacy-payload",
    });

    expect(approval.decision.disposition).toBe("commit");
    if (approval.decision.disposition !== "commit") {
      throw new Error("Expected visible commit approval");
    }
    expect(approval.decision.preserveAbsentSlots).toBe(false);
    expect(approval.decision.trace.entries[0]?.code).toBe(
      NavigationTraceTransactionCodes.visibleCommit,
    );
    expect(approval.decision.trace.entries[1]?.code).toBe(
      NavigationTraceReasonCodes.rootBoundaryUnknown,
    );
    expect(approval.approvedCommit).not.toBeNull();
  });

  it("approves HMR visible commits through a named trusted recovery path", async () => {
    const currentState = createState();
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState,
      nextElements: Promise.resolve(
        createResolvedElements("route:/hmr", "/", null, {
          "page:/hmr": React.createElement("main", null, "hmr"),
        }),
      ),
      navigationSnapshot: currentState.navigationSnapshot,
      operationLane: "hmr",
      renderId: 14,
      type: "replace",
    });

    const approval = approveHmrVisibleCommit({
      currentState,
      pending,
      routeManifest: createRouteManifestForPendingCommit(currentState, pending),
      targetHref: "https://example.com/hmr",
    });
    const approvedCommit = approval.approvedCommit;
    expect(approvedCommit).not.toBeNull();
    if (!approvedCommit) throw new Error("Expected HMR visible commit approval");
    expect(approvedCommit.decision.trace.entries[0]).toEqual({
      code: NavigationTraceTransactionCodes.visibleCommit,
      fields: {
        operationLane: "hmr",
        pendingOperationId: 14,
        startedVisibleCommitVersion: 0,
      },
    });
    const nextState = applyApprovedVisibleCommit(currentState, approvedCommit);

    expect(nextState.routeId).toBe("route:/hmr");
    expect(nextState.activeOperation).toMatchObject({
      id: 14,
      lane: "hmr",
      state: "committed",
    });
  });

  it("rejects non-HMR commits on the HMR approval path", async () => {
    const currentState = createState();
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState,
      nextElements: Promise.resolve(createResolvedElements("route:/dashboard", "/")),
      navigationSnapshot: currentState.navigationSnapshot,
      operationLane: "navigation",
      renderId: 15,
      type: "replace",
    });

    expect(() =>
      approveHmrVisibleCommit({
        currentState,
        pending,
        routeManifest: createRouteManifestForPendingCommit(currentState, pending),
        targetHref: "https://example.com/dashboard",
      }),
    ).toThrow("[vinext] HMR visible commit approval requires an HMR pending operation");
  });

  it("refreshes planner-approved layout elements across HMR replacement", async () => {
    const rootLayoutId = AppElementsWire.encodeLayoutId("/");
    const routeId = AppElementsWire.encodeRouteId("/dev-overlay-layout-hmr-toggle", null);
    const currentRootLayout = React.createElement("section", null, "layout hmr clean");
    const nextRootLayout = React.createElement("section", null, "layout hmr throw");
    const currentRouteShell = React.createElement("div", null, "current route shell");
    const nextRouteShell = React.createElement("div", null, "next route shell");
    const currentState = createState({
      bfcacheIds: {
        [rootLayoutId]: "0",
      },
      elements: createResolvedElements(
        routeId,
        "/",
        null,
        {
          [rootLayoutId]: currentRootLayout,
          [routeId]: currentRouteShell,
          "page:/dev-overlay-layout-hmr-toggle": React.createElement("main", null, "page"),
        },
        [rootLayoutId],
      ),
      layoutIds: [rootLayoutId],
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/dev-overlay-layout-hmr-toggle",
        {},
      ),
      routeId,
    });
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState,
      nextElements: Promise.resolve(
        createResolvedElements(
          routeId,
          "/",
          null,
          {
            [rootLayoutId]: nextRootLayout,
            [routeId]: nextRouteShell,
            "page:/dev-overlay-layout-hmr-toggle": React.createElement("main", null, "page"),
          },
          [rootLayoutId],
        ),
      ),
      navigationSnapshot: currentState.navigationSnapshot,
      operationLane: "hmr",
      renderId: 15,
      type: "replace",
    });

    const approval = approveHmrVisibleCommit({
      currentState,
      pending,
      routeManifest: createRouteManifestForPendingCommit(currentState, pending),
      targetHref: "https://example.com/dev-overlay-layout-hmr-toggle",
    });
    const approvedCommit = approval.approvedCommit;
    expect(approvedCommit).not.toBeNull();
    if (!approvedCommit) throw new Error("Expected HMR visible commit approval");
    expect(approval.decision.preserveElementIds).toEqual([rootLayoutId]);

    const nextState = applyApprovedVisibleCommit(currentState, approvedCommit);
    expect(nextState.elements[routeId]).toBe(currentRouteShell);
    expect(nextState.elements[rootLayoutId]).toBe(nextRootLayout);
  });

  it("keeps the route head across an HMR replacement that carries none", async () => {
    const rootLayoutId = AppElementsWire.encodeLayoutId("/");
    const routeId = AppElementsWire.encodeRouteId("/hmr-head", null);
    const routeHeadId = `${APP_ROUTE_HEAD_ID_PREFIX}${routeId}`;
    const currentHead = React.createElement("title", null, "current head");
    const nextHead = React.createElement("title", null, "next head");
    const currentState = createState({
      bfcacheIds: { [rootLayoutId]: "0" },
      elements: createResolvedElements(
        routeId,
        "/",
        null,
        {
          [rootLayoutId]: React.createElement("section", null, "layout"),
          [routeId]: React.createElement("div", null, "route shell"),
          [routeHeadId]: currentHead,
          [AppElementsWire.encodeRouteFallbackId(routeId, 404, 0)]: "current not-found",
          "page:/hmr-head": React.createElement("main", null, "page"),
        },
        [rootLayoutId],
      ),
      layoutIds: [rootLayoutId],
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/hmr-head", {}),
      routeId,
    });
    const commitHmr = async (extra: Record<string, React.ReactNode>) => {
      const pending = await createPendingNavigationCommit({
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        currentState,
        nextElements: Promise.resolve(
          createResolvedElements(
            routeId,
            "/",
            null,
            {
              [rootLayoutId]: React.createElement("section", null, "layout error"),
              [routeId]: React.createElement("div", null, "boundary route"),
              ...extra,
            },
            [rootLayoutId],
          ),
        ),
        navigationSnapshot: currentState.navigationSnapshot,
        operationLane: "hmr",
        renderId: 16,
        type: "replace",
      });
      const { approvedCommit } = approveHmrVisibleCommit({
        currentState,
        pending,
        routeManifest: createRouteManifestForPendingCommit(currentState, pending),
        targetHref: "https://example.com/hmr-head",
      });
      if (!approvedCommit) throw new Error("Expected HMR visible commit approval");
      return applyApprovedVisibleCommit(currentState, approvedCommit);
    };

    // A boundary error's payload carries its head inline in the route it
    // renders, which HMR replaces with the route the client holds.
    expect((await commitHmr({})).elements[routeHeadId]).toBe(currentHead);
    expect((await commitHmr({ [routeHeadId]: nextHead })).elements[routeHeadId]).toBe(nextHead);
    // So do the kept route's boundary fallbacks.
    const fallbackId = AppElementsWire.encodeRouteFallbackId(routeId, 404, 0);
    expect((await commitHmr({})).elements[fallbackId]).toBe("current not-found");
    expect((await commitHmr({ [fallbackId]: "next not-found" })).elements[fallbackId]).toBe(
      "next not-found",
    );
  });

  // A refresh leaves a mounted slot that shows its default out of its payload,
  // and the slot stays as Next.js keeps a default segment's content, unless
  // its owner now renders for other params.
  it("keeps a default slot a refresh leaves out while its owner keeps its identity", async () => {
    const rootLayoutId = AppElementsWire.encodeLayoutId("/");
    const asideSlotId = AppElementsWire.encodeSlotId("aside", "/");
    const currentAside = React.createElement("aside", null, "aside default");
    const nextRootLayout = React.createElement("section", null, "next root layout");
    const bindings = [
      {
        ownerLayoutId: rootLayoutId,
        slotId: asideSlotId,
        slotName: "aside",
        state: "default" as const,
      },
    ];
    const currentState = createState({
      bfcacheIds: { [rootLayoutId]: "0" },
      elements: createResolvedElements(
        "route:/settings",
        "/",
        null,
        {
          [asideSlotId]: currentAside,
          [rootLayoutId]: React.createElement("section", null, "current root layout"),
        },
        [rootLayoutId],
        bindings,
      ),
      layoutIds: [rootLayoutId],
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      routeId: "route:/settings",
      slotBindings: bindings,
    });
    const commitRefresh = async (extraEntries: Record<string, unknown> = {}) => {
      const pending = await createPendingNavigationCommit({
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        currentState,
        nextElements: Promise.resolve(
          createResolvedElements(
            "route:/settings",
            "/",
            null,
            { [rootLayoutId]: nextRootLayout, ...extraEntries },
            [rootLayoutId],
            bindings,
          ),
        ),
        navigationSnapshot: currentState.navigationSnapshot,
        operationLane: "refresh",
        renderId: 21,
        type: "navigate",
      });
      const approval = approvePendingNavigationCommit({
        activeNavigationId: 1,
        currentState,
        pending,
        routeManifest: createRouteManifestForPendingCommit(currentState, pending),
        startedNavigationId: 1,
        targetHref: "https://example.com/settings",
      });
      if (approval.approvedCommit === null) throw new Error("Expected approved visible commit");
      return applyApprovedVisibleCommit(currentState, approval.approvedCommit);
    };

    const refreshed = await commitRefresh();
    expect(refreshed.elements[rootLayoutId]).toBe(nextRootLayout);
    expect(refreshed.elements[asideSlotId]).toBe(currentAside);
    expect(refreshed.slotBindings).toEqual(bindings);

    const otherParams = await commitRefresh({
      [APP_BFCACHE_SEGMENT_IDENTITIES_KEY]: { [rootLayoutId]: "other params" },
    });
    expect(otherParams.elements[rootLayoutId]).toBe(nextRootLayout);
    expect(Object.hasOwn(otherParams.elements, asideSlotId)).toBe(false);
  });

  it("preserves planner-approved named slot state across HMR replacement", async () => {
    const rootLayoutId = AppElementsWire.encodeLayoutId("/");
    const authSlotId = AppElementsWire.encodeSlotId("auth", "/");
    const currentRootLayout = React.createElement("section", null, "current root layout");
    const nextRootLayout = React.createElement("section", null, "next root layout");
    const currentSlot = React.createElement("aside", null, "reset");
    const currentBindings = [
      {
        ownerLayoutId: rootLayoutId,
        slotId: authSlotId,
        slotName: "auth",
        state: "active" as const,
      },
    ];
    const targetBindings = [
      {
        ownerLayoutId: rootLayoutId,
        slotId: authSlotId,
        slotName: "auth",
        state: "default" as const,
      },
    ];
    const currentState = createState({
      bfcacheIds: {
        [rootLayoutId]: "0",
      },
      elements: createResolvedElements(
        "route:/parallel-selected-segment/foo",
        "/",
        null,
        { [authSlotId]: currentSlot, [rootLayoutId]: currentRootLayout },
        [rootLayoutId],
        currentBindings,
      ),
      layoutIds: [rootLayoutId],
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/parallel-selected-segment/foo",
        {},
      ),
      routeId: "route:/parallel-selected-segment/foo",
      slotBindings: currentBindings,
    });
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState,
      nextElements: Promise.resolve(
        createResolvedElements(
          "route:/parallel-selected-segment/foo",
          "/",
          null,
          {
            [authSlotId]: React.createElement("aside", null, "default"),
            [rootLayoutId]: nextRootLayout,
          },
          [rootLayoutId],
          targetBindings,
        ),
      ),
      navigationSnapshot: currentState.navigationSnapshot,
      operationLane: "hmr",
      renderId: 15,
      type: "replace",
    });

    const approval = approveHmrVisibleCommit({
      currentState,
      pending,
      routeManifest: createRouteManifestForPendingCommit(currentState, pending),
      targetHref: "https://example.com/parallel-selected-segment/foo",
    });
    const approvedCommit = approval.approvedCommit;
    expect(approvedCommit).not.toBeNull();
    if (!approvedCommit) throw new Error("Expected HMR visible commit approval");
    expect(approvedCommit.decision.preservePreviousSlotIds).toEqual([authSlotId]);

    const nextState = applyApprovedVisibleCommit(currentState, approvedCommit);
    expect(nextState.elements[rootLayoutId]).toBe(currentRootLayout);
    expect(nextState.elements[authSlotId]).toBe(currentSlot);
    expect(nextState.slotBindings).toEqual(currentBindings);
  });

  it("reloads instead of classifying an HMR replacement when the route manifest fails to load", async () => {
    const { controller, detach, stateRef } = createControllerHarness(
      createState({
        rootLayoutTreePath: "/",
        routeId: "route:/settings",
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/settings",
          {},
        ),
      }),
      { basePath: "/base", loadRouteManifest: () => Promise.resolve(false) },
    );
    const { assign } = stubWindow("https://example.com/base/settings");

    try {
      // Snapshot paths have basePath stripped.
      await controller.hmrReplaceTree(
        Promise.resolve(createResolvedElements("route:/settings/account", "/")),
        createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      );

      expect(assign).toHaveBeenCalledWith("/base/settings");
      expect(stateRef.current.routeId).toBe("route:/settings");
    } finally {
      detach();
    }
  });

  it("does not let a pending HMR replacement overwrite a navigation commit", async () => {
    const { controller, stateRef, setBrowserRouterState } = createControllerHarness();
    let resolveHmrPayload!: (elements: AppElements) => void;
    const hmrPayload = new Promise<AppElements>((resolve) => {
      resolveHmrPayload = resolve;
    });

    const hmrPromise = controller.hmrReplaceTree(
      hmrPayload,
      createClientNavigationRenderSnapshot("https://example.com/hmr", {}),
    );
    const navigationState = await applyApprovedTestCommit(stateRef.current, {
      activeNavigationId: 17,
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/navigation",
        {},
      ),
      renderId: 17,
      rootLayoutTreePath: "/",
      routeId: "route:/navigation",
      startedNavigationId: 17,
      targetHref: "https://example.com/navigation",
    });
    stateRef.current = navigationState;

    resolveHmrPayload(createResolvedElements("route:/hmr", "/"));
    await hmrPromise;

    expect(stateRef.current.routeId).toBe("route:/navigation");
    expect(stateRef.current.visibleCommitVersion).toBe(1);
    expect(setBrowserRouterState).not.toHaveBeenCalled();
  });

  it("does not let faster HMR reject a navigation that started while HMR was pending", async () => {
    const { controller, detach, stateRef } = createControllerHarness();
    let resolveHmrPayload!: (elements: AppElements) => void;
    let resolveNavigationPayload!: (elements: AppElements) => void;
    const hmrPayload = new Promise<AppElements>((resolve) => {
      resolveHmrPayload = resolve;
    });
    const navigationPayload = new Promise<AppElements>((resolve) => {
      resolveNavigationPayload = resolve;
    });

    try {
      const hmrPromise = controller.hmrReplaceTree(
        hmrPayload,
        createClientNavigationRenderSnapshot("https://example.com/initial", {}),
      );
      const navId = controller.beginNavigation();
      void renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/navigation",
          {},
        ),
        nextElements: navigationPayload,
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/navigation",
        navId,
      });

      resolveHmrPayload(createResolvedElements("route:/hmr", "/"));
      await hmrPromise;
      expect(stateRef.current.routeId).toBe("route:/initial");

      resolveNavigationPayload(createResolvedElements("route:/navigation", "/"));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(stateRef.current.routeId).toBe("route:/navigation");
      expect(stateRef.current.activeOperation).toMatchObject({
        lane: "navigation",
        state: "committed",
      });
    } finally {
      detach();
    }
  });

  it("does not let HMR that starts during a pending navigation supersede it", async () => {
    const { controller, detach, stateRef, setBrowserRouterState } = createControllerHarness();
    let resolveNavigationPayload!: (elements: AppElements) => void;
    const navigationPayload = new Promise<AppElements>((resolve) => {
      resolveNavigationPayload = resolve;
    });

    try {
      const navId = controller.beginNavigation();
      void renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/navigation",
          {},
        ),
        nextElements: navigationPayload,
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/navigation",
        navId,
      });

      await controller.hmrReplaceTree(
        Promise.resolve(createResolvedElements("route:/hmr", "/")),
        createClientNavigationRenderSnapshot("https://example.com/initial", {}),
      );

      expect(stateRef.current.routeId).toBe("route:/initial");
      expect(setBrowserRouterState).not.toHaveBeenCalled();

      resolveNavigationPayload(createResolvedElements("route:/navigation", "/"));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(stateRef.current.routeId).toBe("route:/navigation");
      expect(stateRef.current.activeOperation).toMatchObject({
        lane: "navigation",
        state: "committed",
      });
    } finally {
      detach();
    }
  });

  it("hard-navigates when HMR changes the root layout boundary", async () => {
    const performHardNavigation = vi.fn(() => true);
    const currentState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/marketing", {}),
      rootLayoutTreePath: "/(marketing)",
      routeId: "route:/marketing",
    });
    const { controller, detach, stateRef, setBrowserRouterState } = createControllerHarness(
      currentState,
      {
        getRouteManifest: () =>
          createTestRouteManifest([
            {
              id: "route:/marketing",
              layoutIds: [AppElementsWire.encodeLayoutId("/(marketing)")],
              pattern: "/marketing",
              rootBoundaryId: "root-boundary:/(marketing)",
            },
            {
              id: "route:/marketing-hmr",
              layoutIds: [AppElementsWire.encodeLayoutId("/(shop)")],
              pattern: "/marketing",
              rootBoundaryId: "root-boundary:/(shop)",
            },
          ]),
        performHardNavigation,
      },
    );

    try {
      await controller.hmrReplaceTree(
        Promise.resolve(createResolvedElements("route:/marketing-hmr", "/(shop)")),
        currentState.navigationSnapshot,
      );

      expect(performHardNavigation).toHaveBeenCalledWith("/marketing");
      expect(setBrowserRouterState).not.toHaveBeenCalled();
      expect(stateRef.current).toBe(currentState);
    } finally {
      detach();
    }
  });

  it("does not commit an older HMR payload after a newer HMR update starts", async () => {
    const { controller, detach, stateRef, setBrowserRouterState } = createControllerHarness();
    let resolveFirstHmrPayload!: (elements: AppElements) => void;
    let resolveSecondHmrPayload!: (elements: AppElements) => void;
    const firstHmrPayload = new Promise<AppElements>((resolve) => {
      resolveFirstHmrPayload = resolve;
    });
    const secondHmrPayload = new Promise<AppElements>((resolve) => {
      resolveSecondHmrPayload = resolve;
    });

    try {
      const firstHmrPromise = controller.hmrReplaceTree(
        firstHmrPayload,
        stateRef.current.navigationSnapshot,
      );
      const secondHmrPromise = controller.hmrReplaceTree(
        secondHmrPayload,
        stateRef.current.navigationSnapshot,
      );

      resolveFirstHmrPayload(createResolvedElements("route:/hmr-a", "/"));
      await firstHmrPromise;

      expect(stateRef.current.routeId).toBe("route:/initial");
      expect(setBrowserRouterState).not.toHaveBeenCalled();

      resolveSecondHmrPayload(createResolvedElements("route:/hmr-b", "/"));
      await secondHmrPromise;

      expect(stateRef.current.routeId).toBe("route:/hmr-b");
      expect(setBrowserRouterState).toHaveBeenCalledTimes(1);
    } finally {
      detach();
    }
  });

  it("does not commit an older decoding HMR payload while a newer update awaits its response headers", async () => {
    const { controller, detach, stateRef, setBrowserRouterState } = createControllerHarness();
    let resolveFirstHmrPayload!: (elements: AppElements) => void;
    let resolveSecondHmrPayload!: (elements: AppElements) => void;
    let resolveSecondSnapshot!: (snapshot: ClientNavigationRenderSnapshot) => void;
    const firstHmrPayload = new Promise<AppElements>((resolve) => {
      resolveFirstHmrPayload = resolve;
    });
    const secondHmrPayload = new Promise<AppElements>((resolve) => {
      resolveSecondHmrPayload = resolve;
    });
    const secondSnapshot = new Promise<ClientNavigationRenderSnapshot>((resolve) => {
      resolveSecondSnapshot = resolve;
    });

    try {
      const firstHmrPromise = controller.hmrReplaceTree(
        firstHmrPayload,
        stateRef.current.navigationSnapshot,
      );
      // The newer update enters before its response (and so its snapshot) arrives.
      const secondHmrPromise = controller.hmrReplaceTree(secondHmrPayload, secondSnapshot);

      resolveFirstHmrPayload(createResolvedElements("route:/hmr-a", "/"));
      await firstHmrPromise;

      expect(stateRef.current.routeId).toBe("route:/initial");
      expect(setBrowserRouterState).not.toHaveBeenCalled();

      const renderedSnapshot = createClientNavigationRenderSnapshot(
        "https://example.com/initial",
        {},
        "/initial?rewritten=1",
      );
      resolveSecondSnapshot(renderedSnapshot);
      resolveSecondHmrPayload(createResolvedElements("route:/hmr-b", "/"));
      await secondHmrPromise;

      expect(stateRef.current.routeId).toBe("route:/hmr-b");
      expect(stateRef.current.navigationSnapshot).toBe(renderedSnapshot);
      expect(setBrowserRouterState).toHaveBeenCalledTimes(1);
    } finally {
      detach();
    }
  });

  it("does not preserve unapproved old elements on navigation replace commits", async () => {
    const currentState = createState({
      elements: createResolvedElements("route:/initial", "/", null, {
        "layout:/old": React.createElement("div", null, "old"),
      }),
    });
    const nextElements = createResolvedElements("route:/next", "/", null, {
      "page:/next": React.createElement("main", null, "next"),
    });
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState,
      nextElements: Promise.resolve(nextElements),
      navigationSnapshot: currentState.navigationSnapshot,
      operationLane: "navigation",
      renderId: 12,
      type: "replace",
    });

    const approval = approvePendingNavigationCommit({
      activeNavigationId: 4,
      currentState,
      pending,
      routeManifest: createRouteManifestForPendingCommit(currentState, pending),
      startedNavigationId: 4,
      targetHref: "https://example.com/next",
    });

    if (approval.approvedCommit === null) {
      throw new Error("Expected approved visible commit");
    }

    const nextState = applyApprovedVisibleCommit(currentState, approval.approvedCommit);
    expect(nextState.elements).toEqual(nextElements);
    expect(Object.hasOwn(nextState.elements, "layout:/old")).toBe(false);
    expect(nextState.activeOperation).toMatchObject({
      id: 12,
      lane: "navigation",
      state: "committed",
    });
  });

  it("replace navigation preserves planner-approved default-only slot content", async () => {
    const rootLayoutId = AppElementsWire.encodeLayoutId("/");
    const authSlotId = AppElementsWire.encodeSlotId("auth", "/");
    const currentSlot = React.createElement("aside", null, "reset");
    const currentBindings = [
      {
        ownerLayoutId: rootLayoutId,
        slotId: authSlotId,
        slotName: "auth",
        state: "active" as const,
      },
    ];
    const targetBindings = [
      {
        ownerLayoutId: rootLayoutId,
        slotId: authSlotId,
        slotName: "auth",
        state: "default" as const,
      },
    ];
    const currentState = createState({
      bfcacheIds: {
        [rootLayoutId]: "0",
      },
      elements: createResolvedElements(
        "route:/parallel-selected-segment/reset",
        "/",
        null,
        { [authSlotId]: currentSlot },
        [rootLayoutId],
        currentBindings,
      ),
      layoutIds: [rootLayoutId],
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/parallel-selected-segment/reset",
        {},
      ),
      routeId: "route:/parallel-selected-segment/reset",
      slotBindings: currentBindings,
    });
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState,
      nextElements: Promise.resolve(
        createResolvedElements(
          "route:/parallel-selected-segment/foo",
          "/",
          null,
          { "page:/parallel-selected-segment/foo": React.createElement("main", null, "foo") },
          [rootLayoutId],
          targetBindings,
        ),
      ),
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/parallel-selected-segment/foo",
        {},
      ),
      operationLane: "navigation",
      renderId: 13,
      type: "replace",
    });

    const approval = approvePendingNavigationCommit({
      activeNavigationId: 5,
      currentState,
      pending,
      routeManifest: createRouteManifestForPendingCommit(currentState, pending),
      startedNavigationId: 5,
      targetHref: "https://example.com/parallel-selected-segment/foo",
    });

    expect(approval.decision.disposition).toBe("commit");
    if (approval.decision.disposition !== "commit" || approval.approvedCommit === null) {
      throw new Error("Expected visible commit approval");
    }
    expect(approval.decision.preservePreviousSlotIds).toEqual([authSlotId]);

    const nextState = applyApprovedVisibleCommit(currentState, approval.approvedCommit);
    expect(nextState.elements[authSlotId]).toBe(currentSlot);
    expect(nextState.slotBindings).toEqual(currentBindings);
  });

  it("applies approved traverse commits with stale slot cleanup", async () => {
    const currentState = createState({
      elements: createResolvedElements("route:/feed/comments", "/", null, {
        "slot:modal:/feed": React.createElement("div", null, "modal"),
      }),
    });
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState,
      nextElements: Promise.resolve(createResolvedElements("route:/feed", "/")),
      navigationSnapshot: currentState.navigationSnapshot,
      operationLane: "traverse",
      previousNextUrl: null,
      renderId: 13,
      type: "traverse",
    });

    const approval = approvePendingNavigationCommit({
      activeNavigationId: 4,
      currentState,
      pending,
      routeManifest: createRouteManifestForPendingCommit(currentState, pending),
      startedNavigationId: 4,
      targetHref: "https://example.com/feed",
    });

    if (approval.approvedCommit === null) {
      throw new Error("Expected approved visible commit");
    }

    const nextState = applyApprovedVisibleCommit(currentState, approval.approvedCommit);
    expect(nextState.routeId).toBe("route:/feed");
    expect(Object.hasOwn(nextState.elements, "slot:modal:/feed")).toBe(false);
    expect(nextState.activeOperation).toMatchObject({
      id: 13,
      lane: "traverse",
      state: "committed",
    });
  });

  it("does not create approved visible commits for stale or hard-navigation decisions", async () => {
    const currentState = createState({
      rootLayoutTreePath: "/(marketing)",
    });
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState,
      nextElements: Promise.resolve(createResolvedElements("route:/dashboard", "/(dashboard)")),
      navigationSnapshot: currentState.navigationSnapshot,
      operationLane: "navigation",
      renderId: 12,
      type: "navigate",
    });

    const staleApproval = approvePendingNavigationCommit({
      activeNavigationId: 8,
      currentState,
      pending,
      routeManifest: createRouteManifestForPendingCommit(currentState, pending),
      startedNavigationId: 7,
      targetHref: "https://example.com/dashboard",
    });
    expect(staleApproval.decision.disposition).toBe("no-commit");
    expect(staleApproval.decision.trace.entries[0]?.code).toBe(
      NavigationTraceTransactionCodes.noCommit,
    );
    expect(staleApproval.decision.trace.entries[1]?.code).toBe(
      NavigationTraceReasonCodes.staleOperation,
    );
    expect(staleApproval.approvedCommit).toBeNull();

    const hardNavigateApproval = approvePendingNavigationCommit({
      activeNavigationId: 8,
      currentState,
      pending,
      routeManifest: createRouteManifestForPendingCommit(currentState, pending),
      startedNavigationId: 8,
      targetHref: "https://example.com/dashboard?from=planner",
    });
    expect(hardNavigateApproval.decision.disposition).toBe("hard-navigate");
    expect(hardNavigateApproval.decision.trace.entries[0]?.code).toBe(
      NavigationTraceTransactionCodes.hardNavigate,
    );
    expect(hardNavigateApproval.decision.trace.entries[1]?.code).toBe(
      NavigationTraceReasonCodes.rootBoundaryChanged,
    );
    expect(hardNavigateApproval.decision.trace.entries[1]?.fields.targetHref).toBe(
      "https://example.com/dashboard?from=planner",
    );
    expect(hardNavigateApproval.approvedCommit).toBeNull();
  });

  it("stores previousNextUrl on approved navigate commits", async () => {
    const state = createState({
      layoutIds: [AppElementsWire.encodeLayoutId("/"), AppElementsWire.encodeLayoutId("/feed")],
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/feed", {}),
      routeId: "route:/feed",
      slotBindings: [
        {
          ownerLayoutId: AppElementsWire.encodeLayoutId("/feed"),
          slotId: AppElementsWire.encodeSlotId("modal", "/feed"),
          state: "default",
        },
      ],
    });
    const interception = createInterceptionProof("/feed", "/photos/42");
    const nextState = await applyApprovedTestCommit(state, {
      interception,
      interceptionContext: "/feed",
      layoutIds: [AppElementsWire.encodeLayoutId("/"), AppElementsWire.encodeLayoutId("/feed")],
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/photos/42", {}),
      previousNextUrl: "/feed",
      rootLayoutTreePath: "/",
      routeId: "route:/feed",
      slotBindings: [
        {
          ownerLayoutId: AppElementsWire.encodeLayoutId("/feed"),
          slotId: AppElementsWire.encodeSlotId("modal", "/feed"),
          state: "active",
        },
      ],
    });

    expect(nextState.interception).toEqual(interception);
    expect(nextState.interceptionContext).toBe("/feed");
    expect(nextState.previousNextUrl).toBe("/feed");
  });
});

describe("app browser navigation controller", () => {
  it("tracks active navigation ids and clears the pending pathname only for the current navigation", () => {
    const { controller, detach } = createControllerHarness();
    const clearSpy = vi.spyOn(navigationShim, "clearPendingPathname").mockImplementation(() => {});

    try {
      const firstNavId = controller.beginNavigation();
      const secondNavId = controller.beginNavigation();

      expect(controller.isCurrentNavigation(firstNavId)).toBe(false);
      expect(controller.isCurrentNavigation(secondNavId)).toBe(true);

      controller.finalizeNavigation(firstNavId, null);
      expect(clearSpy).not.toHaveBeenCalled();

      controller.finalizeNavigation(secondNavId, null);
      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(clearSpy).toHaveBeenCalledWith(secondNavId);
    } finally {
      detach();
    }
  });

  it("uses render ids independent from navigation ids", async () => {
    const { controller, detach, stateRef } = createControllerHarness();
    const clearSpy = vi.spyOn(navigationShim, "clearPendingPathname").mockImplementation(() => {});

    try {
      // Navigation counter advances independently from render-id counter.
      controller.beginNavigation(); // 1
      controller.beginNavigation(); // 2
      const navId = controller.beginNavigation(); // 3

      const nextElements = Promise.resolve(
        createResolvedElements("route:/dashboard", "/", null, {
          "page:/dashboard": React.createElement("main", null, "dashboard"),
        }),
      );

      void renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: stateRef.current.navigationSnapshot,
        nextElements,
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/dashboard",
        navId,
      });

      // Yield microticks so the async function reaches dispatch and sets state.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // renderId is 1 (first render allocation), independent from navId = 3.
      expect(stateRef.current.renderId).toBe(1);
      expect(stateRef.current.routeId).toBe("route:/dashboard");
    } finally {
      clearSpy.mockRestore();
      detach();
    }
  });

  it("reads RouteManifest lazily after generated browser globals are assigned", async () => {
    let routeManifest: RouteManifest | null = null;
    const performHardNavigation = vi.fn(() => true);
    const { controller, detach, stateRef } = createControllerHarness(
      createState({
        layoutIds: ["layout:/stale"],
        navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/app", {}),
        rootLayoutTreePath: "/",
        routeId: "route:/app",
      }),
      {
        getRouteManifest: () => routeManifest,
        performHardNavigation,
      },
    );

    try {
      const pendingRouterState = controller.beginPendingBrowserRouterState();
      const resolvedPendingState = vi.fn();
      void pendingRouterState.promise.then(resolvedPendingState);
      const navId = controller.beginNavigation();
      let resolvePayload!: (elements: AppElements) => void;
      const nextElements = new Promise<AppElements>((resolve) => {
        resolvePayload = resolve;
      });

      const result = renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/marketing",
          {},
        ),
        nextElements,
        operationLane: "navigation",
        params: {},
        pendingRouterState,
        previousNextUrl: null,
        targetHref: "https://example.com/marketing",
        navId,
      });

      routeManifest = createTestRouteManifest([
        {
          layoutIds: ["layout:/app"],
          pattern: "/app",
          rootBoundaryId: "root-boundary:/app",
        },
        {
          layoutIds: ["layout:/marketing"],
          pattern: "/marketing",
          rootBoundaryId: "root-boundary:/marketing",
        },
      ]);
      resolvePayload(createResolvedElements("route:/marketing", "/", null, {}, ["layout:/stale"]));

      await expect(result).resolves.toBe("hard-navigate");
      await Promise.resolve();
      expect(pendingRouterState.settled).toBe(true);
      expect(resolvedPendingState).not.toHaveBeenCalled();
      expect(performHardNavigation).toHaveBeenCalledWith("https://example.com/marketing", "assign");
      expect(stateRef.current.routeId).toBe("route:/app");
    } finally {
      detach();
    }
  });

  it("settles the previous pending browser-router promise when a newer pending state begins", async () => {
    const { controller, detach, stateRef } = createControllerHarness();
    const clearSpy = vi.spyOn(navigationShim, "clearPendingPathname").mockImplementation(() => {});

    try {
      const firstPending = controller.beginPendingBrowserRouterState();
      expect(firstPending.settled).toBe(false);

      const secondPending = controller.beginPendingBrowserRouterState();

      await expect(firstPending.promise).resolves.toBe(stateRef.current);
      expect(firstPending.settled).toBe(true);

      controller.finalizeNavigation(controller.beginNavigation(), secondPending);
      await expect(secondPending.promise).resolves.toBe(stateRef.current);
      expect(secondPending.settled).toBe(true);
    } finally {
      clearSpy.mockRestore();
      detach();
    }
  });

  it("queues pre-paint commit effects and resolves the pending browser-router state on dispatch", async () => {
    const { controller, detach, setBrowserRouterState, stateRef } = createControllerHarness();
    const pendingRouterState = controller.beginPendingBrowserRouterState();
    const commitEffect = createCommitEffectMock();
    const createNavigationCommitEffect = vi.fn(() => commitEffect);
    const nextElements = Promise.resolve(
      createResolvedElements("route:/dashboard", "/", null, {
        "page:/dashboard": React.createElement("main", null, "dashboard"),
      }),
    );

    try {
      void renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: stateRef.current.navigationSnapshot,
        nextElements,
        operationLane: "navigation",
        params: {},
        pendingRouterState,
        previousNextUrl: null,
        targetHref: "https://example.com/dashboard",
        navId: controller.beginNavigation(),
      });

      await expect(pendingRouterState.promise).resolves.toMatchObject({
        renderId: 1,
        routeId: "route:/dashboard",
      });
      expect(createNavigationCommitEffect).toHaveBeenCalledTimes(1);
      expectCommitEffectNotRun(commitEffect);
      expect(setBrowserRouterState).toHaveBeenCalledTimes(1);
    } finally {
      detach();
    }
  });

  describe("navigation commit phases", () => {
    async function renderQueuedCommit() {
      const harness = createControllerHarness();
      const pendingRouterState = harness.controller.beginPendingBrowserRouterState();
      const commitEffect = createCommitEffectMock();
      void renderCurrentStateNavigationPayload(harness.controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: () => commitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: harness.stateRef.current.navigationSnapshot,
        nextElements: Promise.resolve(
          createResolvedElements("route:/dashboard", "/", null, {
            "page:/dashboard": React.createElement("main", null, "dashboard"),
          }),
        ),
        operationLane: "navigation",
        params: {},
        pendingRouterState,
        previousNextUrl: null,
        targetHref: "https://example.com/dashboard",
        navId: harness.controller.beginNavigation(),
      });
      const { renderId } = await pendingRouterState.promise;
      return { ...harness, commitEffect, renderId };
    }

    it("writes history when the commit begins and publishes it in the layout phase", async () => {
      const { commitEffect, controller, detach, renderId } = await renderQueuedCommit();

      try {
        controller.beginNavigationRenderCommit(renderId);
        expect(commitEffect.writeHistory).toHaveBeenCalledExactlyOnceWith({
          keepCurrentUrl: false,
        });
        expect(commitEffect.publish).not.toHaveBeenCalled();

        controller.commitNavigationRender(renderId);
        expectCommitEffectRunOnce(commitEffect, { keepCurrentUrl: false, releaseSnapshot: true });
      } finally {
        detach();
      }
    });

    it("only publishes when a raw history write flushes the committing render", async () => {
      const { commitEffect, controller, detach, renderId } = await renderQueuedCommit();

      try {
        controller.beginNavigationRenderCommit(renderId);
        controller.flushCommittingNavigationUrl();
        expectCommitEffectRunOnce(commitEffect, { keepCurrentUrl: false, releaseSnapshot: true });

        controller.commitNavigationRender(renderId);
        expectCommitEffectRunOnce(commitEffect, { keepCurrentUrl: false, releaseSnapshot: true });
      } finally {
        detach();
      }
    });

    it("leaves a superseded render's commit effect unrun", async () => {
      const commitClientNavigationState = vi.fn();
      const { controller, detach, stateRef } = createControllerHarness(createState(), {
        commitClientNavigationState,
      });
      const render = async (targetHref: string) => {
        const pendingRouterState = controller.beginPendingBrowserRouterState();
        const commitEffect = createCommitEffectMock();
        void renderCurrentStateNavigationPayload(controller, {
          payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
          actionType: "navigate",
          createNavigationCommitEffect: () => commitEffect,
          historyUpdateMode: "push",
          navigationSnapshot: stateRef.current.navigationSnapshot,
          nextElements: Promise.resolve(
            createResolvedElements("route:/dashboard", "/", null, {
              "page:/dashboard": React.createElement("main", null, targetHref),
            }),
          ),
          operationLane: "navigation",
          params: {},
          pendingRouterState,
          previousNextUrl: null,
          targetHref,
          navId: controller.beginNavigation(),
        });
        const { renderId } = await pendingRouterState.promise;
        return { commitEffect, renderId };
      };

      try {
        const superseded = await render("https://example.com/a");
        const winner = await render("https://example.com/b");

        controller.beginNavigationRenderCommit(winner.renderId);
        controller.commitNavigationRender(winner.renderId);

        expectCommitEffectNotRun(superseded.commitEffect);
        expectCommitEffectRunOnce(winner.commitEffect, {
          keepCurrentUrl: false,
          releaseSnapshot: true,
        });
        // The superseded render still balances its render snapshot.
        expect(commitClientNavigationState).toHaveBeenCalledExactlyOnceWith(undefined, {
          releaseSnapshot: true,
        });
      } finally {
        detach();
      }
    });

    it("writes history before publishing when a render is drained without committing", async () => {
      const { commitEffect, controller, detach, renderId } = await renderQueuedCommit();

      try {
        // The dev recovery boundary replaced the render before React began
        // committing it.
        controller.drainPrePaintEffects(renderId);
        expectCommitEffectRunOnce(commitEffect, { keepCurrentUrl: false, releaseSnapshot: true });
        expect(commitEffect.writeHistory.mock.invocationCallOrder[0]).toBeLessThan(
          commitEffect.publish.mock.invocationCallOrder[0],
        );
      } finally {
        detach();
      }
    });
  });

  it("writes history metadata from the approved merged visible state", async () => {
    const sourceSlotId = "slot:children:/";
    const rootLayout = React.createElement("div", null, "root layout");
    const sourceBinding: AppElementsSlotBinding = {
      activeRouteId: "route:/nested",
      ownerLayoutId: "layout:/",
      slotId: sourceSlotId,
      state: "active",
    };
    const initialElements = createResolvedElements(
      "route:/nested",
      "/",
      null,
      {
        "layout:/": rootLayout,
        [sourceSlotId]: React.createElement("main", null, "source"),
      },
      ["layout:/"],
      [sourceBinding],
    );
    const initialState = createState({
      bfcacheIds: { "layout:/": "layout-bfcache", [sourceSlotId]: "source-bfcache" },
      elements: initialElements,
      routeId: "route:/nested",
      slotBindings: [sourceBinding],
    });
    const routeManifest = createTestRouteManifest([
      {
        id: "route:/nested",
        layoutIds: ["layout:/"],
        pattern: "/nested",
        rootBoundaryId: "root-boundary:/",
        slotBindings: [sourceBinding],
      },
      {
        id: "route:/nested/drawer",
        layoutIds: ["layout:/"],
        pattern: "/nested/drawer",
        rootBoundaryId: "root-boundary:/",
      },
    ]);
    const { controller, detach, stateRef } = createControllerHarness(initialState, {
      getRouteManifest: () => routeManifest,
    });
    const pendingRouterState = controller.beginPendingBrowserRouterState();
    const createNavigationCommitEffect = vi.fn(createCommitEffectMock);

    try {
      void renderCurrentStateNavigationPayload(controller, {
        actionType: "navigate",
        createNavigationCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: stateRef.current.navigationSnapshot,
        nextElements: Promise.resolve(
          createResolvedElements(
            "route:/nested/drawer",
            "/",
            null,
            {
              "layout:/": rootLayout,
              "page:/nested/drawer": React.createElement("aside", null, "drawer"),
            },
            ["layout:/"],
          ),
        ),
        operationLane: "navigation",
        params: {},
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        pendingRouterState,
        previousNextUrl: null,
        targetHref: "https://example.com/nested/drawer",
        navId: controller.beginNavigation(),
      });

      const committedState = await pendingRouterState.promise;
      expect(createNavigationCommitEffect).toHaveBeenCalledWith(
        expect.objectContaining({
          activeRoutePaths: resolveActiveRoutePaths(committedState.slotBindings),
          bfcacheIds: committedState.bfcacheIds,
        }),
      );
    } finally {
      detach();
    }
  });

  it("recovers an uncommitted navigation after its streamed response completes", async () => {
    const { controller, detach, setBrowserRouterState, stateRef } = createControllerHarness();
    const pendingRouterState = controller.beginPendingBrowserRouterState();
    const commitEffect = createCommitEffectMock();
    let resolveResponse!: () => void;
    const navigationResponseCompletion = new Promise<void>((resolve) => {
      resolveResponse = resolve;
    });

    try {
      const renderPromise = renderCurrentStateNavigationPayload(controller, {
        actionType: "navigate",
        createNavigationCommitEffect: () => commitEffect,
        historyUpdateMode: "push",
        navigationResponseCompletion,
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/dashboard?provider=8",
          {},
        ),
        nextElements: Promise.resolve(
          createResolvedElements("route:/dashboard", "/", null, {
            "page:/dashboard": React.createElement("main", null, "dashboard"),
          }),
        ),
        operationLane: "navigation",
        params: {},
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        pendingRouterState,
        previousNextUrl: null,
        targetHref: "https://example.com/dashboard?provider=8",
        navId: controller.beginNavigation(),
      });

      await expect(pendingRouterState.promise).resolves.toMatchObject({ renderId: 1 });
      expect(setBrowserRouterState).toHaveBeenCalledTimes(1);

      resolveResponse();
      await Promise.resolve();

      expect(setBrowserRouterState).toHaveBeenCalledTimes(2);
      expect(setBrowserRouterState).toHaveBeenLastCalledWith(stateRef.current);
      expect(stateRef.current.renderId).toBe(1);

      controller.commitNavigationRender(1);
      await expect(renderPromise).resolves.toBe("committed");
      expectCommitEffectRunOnce(commitEffect);
      expect(setBrowserRouterState).toHaveBeenCalledTimes(2);
    } finally {
      detach();
    }
  });

  it("suppresses response-completion recovery after the render already committed", async () => {
    const { controller, detach, setBrowserRouterState } = createControllerHarness();
    const pendingRouterState = controller.beginPendingBrowserRouterState();
    const commitEffect = createCommitEffectMock();
    let resolveResponse!: () => void;
    const navigationResponseCompletion = new Promise<void>((resolve) => {
      resolveResponse = resolve;
    });

    try {
      const renderPromise = renderCurrentStateNavigationPayload(controller, {
        actionType: "navigate",
        createNavigationCommitEffect: () => commitEffect,
        historyUpdateMode: "push",
        navigationResponseCompletion,
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/dashboard?provider=8",
          {},
        ),
        nextElements: Promise.resolve(
          createResolvedElements("route:/dashboard", "/", null, {
            "page:/dashboard": React.createElement("main", null, "dashboard"),
          }),
        ),
        operationLane: "navigation",
        params: {},
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        pendingRouterState,
        previousNextUrl: null,
        targetHref: "https://example.com/dashboard?provider=8",
        navId: controller.beginNavigation(),
      });

      await expect(pendingRouterState.promise).resolves.toBeDefined();
      controller.commitNavigationRender(1);
      await expect(renderPromise).resolves.toBe("committed");
      resolveResponse();
      await Promise.resolve();

      expectCommitEffectRunOnce(commitEffect);
      expect(setBrowserRouterState).toHaveBeenCalledTimes(1);
    } finally {
      detach();
    }
  });

  it("does not recover a completed response after a newer navigation starts", async () => {
    const { controller, detach, setBrowserRouterState, stateRef } = createControllerHarness();
    const pendingRouterState = controller.beginPendingBrowserRouterState();
    let resolveResponse!: () => void;
    const navigationResponseCompletion = new Promise<void>((resolve) => {
      resolveResponse = resolve;
    });
    const navId = controller.beginNavigation();

    try {
      void renderCurrentStateNavigationPayload(controller, {
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationResponseCompletion,
        navigationSnapshot: stateRef.current.navigationSnapshot,
        nextElements: Promise.resolve(
          createResolvedElements("route:/dashboard", "/", null, {
            "page:/dashboard": React.createElement("main", null, "dashboard"),
          }),
        ),
        operationLane: "navigation",
        params: {},
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        pendingRouterState,
        previousNextUrl: null,
        targetHref: "https://example.com/dashboard?provider=8",
        navId,
      });

      await expect(pendingRouterState.promise).resolves.toBeDefined();
      controller.beginNavigation();
      resolveResponse();
      await Promise.resolve();

      expect(setBrowserRouterState).toHaveBeenCalledTimes(1);
    } finally {
      detach();
    }
  });

  it("does not recover a completed response after the browser root detaches", async () => {
    const { controller, detach, setBrowserRouterState, stateRef } = createControllerHarness();
    const pendingRouterState = controller.beginPendingBrowserRouterState();
    let resolveResponse!: () => void;
    const navigationResponseCompletion = new Promise<void>((resolve) => {
      resolveResponse = resolve;
    });

    void renderCurrentStateNavigationPayload(controller, {
      actionType: "navigate",
      createNavigationCommitEffect: noopCommitEffect,
      historyUpdateMode: "push",
      navigationResponseCompletion,
      navigationSnapshot: stateRef.current.navigationSnapshot,
      nextElements: Promise.resolve(
        createResolvedElements("route:/dashboard", "/", null, {
          "page:/dashboard": React.createElement("main", null, "dashboard"),
        }),
      ),
      operationLane: "navigation",
      params: {},
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      pendingRouterState,
      previousNextUrl: null,
      targetHref: "https://example.com/dashboard?provider=8",
      navId: controller.beginNavigation(),
    });

    await expect(pendingRouterState.promise).resolves.toBeDefined();
    detach();
    resolveResponse();
    await Promise.resolve();

    expect(setBrowserRouterState).toHaveBeenCalledTimes(1);
  });

  it("hard-navigates cache-restored payloads missing cache-entry proof metadata", async () => {
    const performHardNavigation = vi.fn(() => true);
    const createNavigationCommitEffect = vi.fn(createCommitEffectMock);
    const currentState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/dashboard/profile",
        {},
      ),
      routeId: "route:/dashboard/profile",
    });
    const routeManifest = createTestRouteManifest([
      {
        id: "route:/dashboard/profile",
        layoutIds: currentState.layoutIds,
        pattern: "/dashboard/profile",
        rootBoundaryId: "root-boundary:/",
      },
      {
        id: "route:/dashboard/settings",
        layoutIds: [AppElementsWire.encodeLayoutId("/")],
        pattern: "/dashboard/settings",
        rootBoundaryId: "root-boundary:/",
      },
    ]);
    const { controller, detach, stateRef } = createControllerHarness(currentState, {
      getRouteManifest: () => routeManifest,
      performHardNavigation,
    });

    try {
      const result = await renderCurrentStateNavigationPayload(controller, {
        actionType: "navigate",
        createNavigationCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/dashboard/settings",
          {},
        ),
        nextElements: Promise.resolve(
          createResolvedElements("route:/dashboard/settings", "/", null, {
            "page:/dashboard/settings": React.createElement("main", null, "settings"),
          }),
        ),
        operationLane: "navigation",
        payloadOrigin: VISITED_CACHE_APP_NAVIGATION_PAYLOAD_ORIGIN,
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/dashboard/settings",
        navId: controller.beginNavigation(),
      });

      expect(result).toBe("hard-navigate");
      expect(performHardNavigation).toHaveBeenCalledWith(
        "https://example.com/dashboard/settings",
        "assign",
      );
      expect(createNavigationCommitEffect).not.toHaveBeenCalled();
      expect(stateRef.current.routeId).toBe("route:/dashboard/profile");
    } finally {
      detach();
    }
  });

  it("skips stale browser navigations before committing their payload", async () => {
    const { controller, detach } = createControllerHarness();
    const { assign } = stubWindow("https://example.com/initial");
    vi.stubEnv("__NEXT_APP_NAV_FAIL_HANDLING", "true");
    const createNavigationCommitEffect = vi.fn(createCommitEffectMock);
    let resolveNextElements: ((value: AppElements) => void) | undefined;
    const nextElements = new Promise<AppElements>((resolve) => {
      resolveNextElements = resolve;
    });

    try {
      const navId = controller.beginNavigation();
      stageAppNavigationFailureTarget("/dashboard");
      const renderPromise = renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/initial", {}),
        nextElements,
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/dashboard",
        navId,
      });

      controller.beginNavigation();

      if (!resolveNextElements) {
        throw new Error("Expected deferred navigation payload resolver");
      }
      resolveNextElements(
        createResolvedElements("route:/dashboard", "/", null, {
          "page:/dashboard": React.createElement("main", null, "dashboard"),
        }),
      );

      await expect(renderPromise).resolves.toBe("no-commit");
      expect(createNavigationCommitEffect).not.toHaveBeenCalled();
      expect(assign).not.toHaveBeenCalled();
      expect(window.next?.__pendingUrl).toBeUndefined();
    } finally {
      detach();
      vi.unstubAllEnvs();
    }
  });

  it("republishes same-path search and hash state before the commit signal", async () => {
    const initialElements = createResolvedElements("route:/hash", "/", null, {
      "page:/hash": React.createElement("main", null, "hash page"),
    });
    const initialState = createState({
      elements: initialElements,
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/hash#non-existent",
        {},
      ),
      routeId: "route:/hash",
    });
    const { controller, detach, setBrowserRouterState, stateRef } =
      createControllerHarness(initialState);
    const commitEffect = createCommitEffectMock();
    const scrollIntent = beginAppRouterScrollIntent("#hash-160");

    stubWindow("https://example.com/hash#non-existent");

    try {
      const navId = controller.beginNavigation();
      const pendingRouterState = controller.beginPendingBrowserRouterState();
      const renderPromise = renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: () => commitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/hash?with-query-param#hash-160",
          {},
        ),
        nextElements: Promise.resolve(initialElements),
        operationLane: "navigation",
        params: {},
        pendingRouterState,
        previousNextUrl: null,
        scrollIntent,
        targetHref: "https://example.com/hash?with-query-param#hash-160",
        navId,
      });

      const outcome = await Promise.race([
        renderPromise,
        new Promise<"timeout">((resolve) => {
          setTimeout(() => resolve("timeout"), 50);
        }),
      ]);

      expect(outcome).toBe("timeout");
      expect(stateRef.current.renderId).toBeGreaterThan(0);
      expect(stateRef.current.navigationSnapshot.searchParams.get("with-query-param")).toBe("");
      expect(setBrowserRouterState).toHaveBeenLastCalledWith(stateRef.current);
      // URL and scroll effects still wait for the route tree's commit
      // effects; hash-rsc-requests.browser.spec.ts verifies that real commit.
      expectCommitEffectNotRun(commitEffect);
    } finally {
      clearAppRouterScrollIntent();
      detach();
    }
  });

  it("waits for the commit signal when a same-path search and hash navigation changes the tree", async () => {
    const initialElements = createResolvedElements("route:/hash", "/", null, {
      "page:/hash": React.createElement("main", null, "old hash page"),
    });
    const nextElements = createResolvedElements("route:/hash", "/", null, {
      "page:/hash": React.createElement("main", null, "new hash page"),
    });
    const initialState = createState({
      elements: initialElements,
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/hash?old=1#old-content",
        {},
      ),
      routeId: "route:/hash",
    });
    const { controller, detach } = createControllerHarness(initialState);
    const commitEffect = createCommitEffectMock();
    const scrollIntent = beginAppRouterScrollIntent("#new-content");

    stubWindow("https://example.com/hash?old=1#old-content");

    try {
      const navId = controller.beginNavigation();
      const renderPromise = renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: () => commitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/hash?new=1#new-content",
          {},
        ),
        nextElements: Promise.resolve(nextElements),
        operationLane: "navigation",
        params: {},
        pendingRouterState: controller.beginPendingBrowserRouterState(),
        previousNextUrl: null,
        scrollIntent,
        targetHref: "https://example.com/hash?new=1#new-content",
        navId,
      });

      await expect(
        Promise.race([
          renderPromise,
          new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 25)),
        ]),
      ).resolves.toBe("timeout");
      expectCommitEffectNotRun(commitEffect);
    } finally {
      clearAppRouterScrollIntent();
      detach();
    }
  });

  it("does not settle an unchanged search and hash render after a newer navigation starts", async () => {
    const initialElements = createResolvedElements("route:/hash", "/", null, {
      "page:/hash": React.createElement("main", null, "hash page"),
    });
    const initialState = createState({
      elements: initialElements,
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/hash", {}),
      routeId: "route:/hash",
    });
    const { controller, detach } = createControllerHarness(initialState);
    const commitEffect = createCommitEffectMock();
    const scrollIntent = beginAppRouterScrollIntent("#hash-160");

    stubWindow("https://example.com/hash");

    try {
      const navId = controller.beginNavigation();
      const pendingRouterState = controller.beginPendingBrowserRouterState();
      const renderPromise = renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: () => commitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/hash?with-query-param#hash-160",
          {},
        ),
        nextElements: Promise.resolve(initialElements),
        operationLane: "navigation",
        params: {},
        pendingRouterState,
        previousNextUrl: null,
        scrollIntent,
        targetHref: "https://example.com/hash?with-query-param#hash-160",
        navId,
      });

      for (let attempts = 0; attempts < 5 && !pendingRouterState.settled; attempts++) {
        await Promise.resolve();
      }
      expect(pendingRouterState.settled).toBe(true);
      controller.beginNavigation();

      await expect(
        Promise.race([
          renderPromise,
          new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 25)),
        ]),
      ).resolves.toBe("timeout");
      expectCommitEffectNotRun(commitEffect);
    } finally {
      clearAppRouterScrollIntent();
      detach();
    }
  });

  it("preserves a newer same-URL failure target when an older navigation is discarded", async () => {
    const { controller, detach } = createControllerHarness();
    stubWindow("https://example.com/initial");
    vi.stubEnv("__NEXT_APP_NAV_FAIL_HANDLING", "true");
    let resolveNextElements!: (value: AppElements) => void;

    try {
      stageAppNavigationFailureTarget("/dashboard");
      const olderTarget = window.next?.__pendingUrl;
      const olderNavId = controller.beginNavigation();
      const renderPromise = renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/initial", {}),
        nextElements: new Promise<AppElements>((resolve) => {
          resolveNextElements = resolve;
        }),
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/dashboard",
        navId: olderNavId,
      });

      controller.beginNavigation();
      stageAppNavigationFailureTarget("/dashboard");
      const newerTarget = window.next?.__pendingUrl;
      expect(newerTarget).not.toBe(olderTarget);

      resolveNextElements(
        createResolvedElements("route:/dashboard", "/", null, {
          "page:/dashboard": React.createElement("main", null, "dashboard"),
        }),
      );

      await expect(renderPromise).resolves.toBe("no-commit");
      expect(window.next?.__pendingUrl).toBe(newerTarget);
    } finally {
      detach();
      vi.unstubAllEnvs();
    }
  });

  it("renderNavigationPayload stays pending until NavigationCommitSignal settles the commit", async () => {
    const { controller, detach, stateRef } = createControllerHarness();
    const commitEffect = createCommitEffectMock();
    const nextElements = Promise.resolve(
      createResolvedElements("route:/dashboard", "/", null, {
        "page:/dashboard": React.createElement("main", null, "dashboard"),
      }),
    );

    try {
      const navId = controller.beginNavigation();
      const renderPromise = renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: () => commitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: stateRef.current.navigationSnapshot,
        nextElements,
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/dashboard",
        navId,
      });

      // Yield enough microticks for the async function to reach dispatch
      // and return the committed promise.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // The commit effect is queued but neither phase has run: its history
      // write waits for NavigationHistoryCommit's insertion effect and its
      // publish for NavigationCommitSignal's layout effect.
      expectCommitEffectNotRun(commitEffect);

      // The promise must not resolve — NavigationCommitSignal has not
      // mounted, so resolveCommittedNavigations has no way to fire.
      const settled = await Promise.race([
        renderPromise.then(() => true),
        Promise.resolve().then(() => false),
      ]);
      expect(settled).toBe(false);
    } finally {
      detach();
    }
  });

  it("discardPendingNavigation drops an uncommitted render and restores the visible tree", async () => {
    // Next.js: a raw history.pushState/replaceState dispatches ACTION_RESTORE,
    // which marks the pending navigation discarded so it never commits.
    const commitClientNavigationState = vi.fn();
    const visibleState = createState();
    const { controller, detach, setBrowserRouterState, stateRef } = createControllerHarness(
      visibleState,
      { commitClientNavigationState },
    );
    const commitEffect = createCommitEffectMock();

    try {
      expect(controller.discardPendingNavigation(visibleState)).toBe(false);

      const scrollIntent = beginAppRouterScrollIntent("#section");
      const navId = controller.beginNavigation();
      const renderPromise = renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: () => commitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: stateRef.current.navigationSnapshot,
        nextElements: Promise.resolve(
          createResolvedElements("route:/dashboard", "/", null, {
            "page:/dashboard": React.createElement("main", null, "dashboard"),
          }),
        ),
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        scrollIntent,
        targetHref: "https://example.com/dashboard#section",
        navId,
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(stateRef.current).not.toBe(visibleState);
      expect(getPendingAppRouterScrollIntent()?.id).toBe(scrollIntent.id);

      expect(controller.discardPendingNavigation(visibleState)).toBe(true);
      await expect(renderPromise).resolves.toBe("no-commit");
      expect(controller.isCurrentNavigation(navId)).toBe(false);
      expect(setBrowserRouterState).toHaveBeenLastCalledWith(visibleState);
      // The discarded render's snapshot is released without running its URL
      // commit, and nothing is left to drain if a later render commits.
      expectCommitEffectNotRun(commitEffect);
      expect(commitClientNavigationState).toHaveBeenCalledExactlyOnceWith(undefined, {
        releaseSnapshot: true,
      });
      controller.drainPrePaintEffects(Number.MAX_SAFE_INTEGER);
      expect(commitClientNavigationState).toHaveBeenCalledOnce();
      // navigateClientSide's post-navigation scroll fallback must not scroll
      // to the discarded destination's hash or to the top of the page.
      expect(getPendingAppRouterScrollIntent()).toBeNull();
      expect(isLatestAppRouterScrollIntent(scrollIntent)).toBe(false);

      expect(controller.discardPendingNavigation(visibleState)).toBe(false);
    } finally {
      clearAppRouterScrollIntent();
      detach();
    }
  });

  describe("history write after an optimistic shell commits", () => {
    // Next.js treats the shell's commit as the navigation's: a raw
    // history.pushState lands on top of it and the content still fills in
    // under the shallow URL.
    function createShellHarness() {
      const commitClientNavigationState = vi.fn();
      const initialState = createState();
      const harness = createControllerHarness(initialState, { commitClientNavigationState });
      const targetHref = "https://example.com/dashboard";
      const render = (
        navId: number,
        navigationCommitKind: "authoritative" | "detached",
        href = targetHref,
        navigationInitiationState = initialState,
      ) => {
        const commitEffect = createCommitEffectMock();
        const dispatched = harness.waitForNextVisibleCommitDispatch();
        const outcome = harness.controller.renderNavigationPayload({
          actionType: "navigate",
          createNavigationCommitEffect: () => commitEffect,
          historyUpdateMode: "push",
          navigationCommitKind,
          navigationInitiationState,
          navigationSnapshot: createClientNavigationRenderSnapshot(href, {}),
          navId,
          nextElements: Promise.resolve(
            createResolvedElements("route:/dashboard", "/", null, {
              "page:/dashboard": React.createElement("main", null, navigationCommitKind),
            }),
          ),
          operationLane: "navigation",
          params: {},
          payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
          pendingRouterState: null,
          previousNextUrl: null,
          targetHref: href,
        });
        return { commitEffect, dispatched, outcome };
      };
      const commit = (renderId: number) => {
        harness.controller.beginNavigationRenderCommit(renderId);
        harness.controller.commitNavigationRender(renderId);
      };
      const commitShell = async (navId: number) => {
        const shell = render(navId, "detached");
        await shell.dispatched;
        commit(harness.stateRef.current.renderId);
        await expect(shell.outcome).resolves.toBe("committed");
        expectCommitEffectRunOnce(shell.commitEffect, {
          keepCurrentUrl: false,
          releaseSnapshot: true,
        });
      };
      return { ...harness, commit, commitClientNavigationState, commitShell, render };
    }

    it("keeps the navigation and commits its content under the current URL", async () => {
      const { controller, detach, commit, commitClientNavigationState, commitShell, render } =
        createShellHarness();
      const stateRef = () => controller.getBrowserRouterState();

      try {
        const navId = controller.beginNavigation();
        await commitShell(navId);

        expect(controller.discardPendingNavigation(stateRef())).toBe(false);
        expect(controller.isCurrentNavigation(navId)).toBe(true);
        expect(commitClientNavigationState).not.toHaveBeenCalled();

        const authoritative = render(navId, "authoritative");
        await authoritative.dispatched;
        commit(stateRef().renderId);
        await expect(authoritative.outcome).resolves.toBe("committed");
        // The retired URL never became visible, so this render took no
        // snapshot and keeps the URL the history write set.
        expectCommitEffectRunOnce(authoritative.commitEffect, {
          keepCurrentUrl: true,
          releaseSnapshot: false,
        });
        expect(controller.discardPendingNavigation(stateRef())).toBe(false);
      } finally {
        detach();
      }
    });

    // Next.js's queue completes the navigation once the shell state commits
    // and streams the deferred data afterward, so an action dispatched from
    // the visible shell runs at once and its tree is applied.
    it("does not queue a server action dispatched after the shell commits", async () => {
      const { controller, detach, commitShell, render } = createShellHarness();
      const onDiscardedRevalidation = vi.fn();

      try {
        const navId = controller.beginNavigation();
        expect(controller.waitForUserNavigationDispatch()).not.toBeNull();
        await commitShell(navId);

        expect(controller.waitForUserNavigationDispatch()).toBeNull();
        expect(controller.getUncommittedUserNavigationState()).toBeNull();
        const shellState = controller.getBrowserRouterState();
        await expect(
          controller.commitSameUrlNavigatePayload(
            Promise.resolve(createResolvedElements("route:/dashboard/action", "/")),
            shellState.navigationSnapshot,
            { data: "saved", ok: true },
            shellState,
            {
              onDiscardedRevalidation,
              revalidation: "dynamicOnly",
              startedNavigationId: navId,
              targetHref: "https://example.com/dashboard",
            },
          ),
        ).resolves.toBe("saved");
        expect(controller.getBrowserRouterState().routeId).toBe("route:/dashboard/action");
        expect(onDiscardedRevalidation).not.toHaveBeenCalled();

        // The navigation's own payload, fetched before the action ran, arrives
        // afterwards: it does not replace the action's newer tree, and settles
        // so the navigation can finish.
        const authoritative = render(navId, "authoritative");
        await expect(authoritative.outcome).resolves.toBe("no-commit");
        expect(controller.getBrowserRouterState().routeId).toBe("route:/dashboard/action");
        controller.finalizeNavigation(navId, null);
      } finally {
        detach();
      }
    });

    it("releases the snapshot of an authoritative render that is already rendering", async () => {
      const { controller, detach, commit, commitClientNavigationState, commitShell, render } =
        createShellHarness();
      const stateRef = () => controller.getBrowserRouterState();

      try {
        const navId = controller.beginNavigation();
        await commitShell(navId);
        const authoritative = render(navId, "authoritative");
        await authoritative.dispatched;

        expect(controller.discardPendingNavigation(stateRef())).toBe(false);
        // Hooks read the URL the history write set while the content renders.
        expect(commitClientNavigationState).toHaveBeenCalledExactlyOnceWith(undefined, {
          releaseSnapshot: true,
        });

        commit(stateRef().renderId);
        await expect(authoritative.outcome).resolves.toBe("committed");
        expectCommitEffectRunOnce(authoritative.commitEffect, {
          keepCurrentUrl: true,
          releaseSnapshot: false,
        });
      } finally {
        detach();
      }
    });

    it("still writes the URL of a redirect the navigation follows", async () => {
      const { controller, detach, commit, commitShell, render } = createShellHarness();
      const stateRef = () => controller.getBrowserRouterState();

      try {
        const navId = controller.beginNavigation();
        await commitShell(navId);
        expect(controller.discardPendingNavigation(stateRef())).toBe(false);

        const redirected = render(navId, "authoritative", "https://example.com/login");
        await redirected.dispatched;
        commit(stateRef().renderId);
        await expect(redirected.outcome).resolves.toBe("committed");
        expectCommitEffectRunOnce(redirected.commitEffect, {
          keepCurrentUrl: false,
          releaseSnapshot: true,
        });
      } finally {
        detach();
      }
    });

    it("still writes the URL of a redirect that only adds a hash", async () => {
      const { controller, detach, commit, commitShell, render } = createShellHarness();
      const stateRef = () => controller.getBrowserRouterState();

      try {
        const navId = controller.beginNavigation();
        await commitShell(navId);
        expect(controller.discardPendingNavigation(stateRef())).toBe(false);

        const redirected = render(navId, "authoritative", "https://example.com/dashboard#done");
        await redirected.dispatched;
        commit(stateRef().renderId);
        await expect(redirected.outcome).resolves.toBe("committed");
        expectCommitEffectRunOnce(redirected.commitEffect, {
          keepCurrentUrl: false,
          releaseSnapshot: true,
        });
      } finally {
        detach();
      }
    });

    it("forgets the retired URL once the navigation finalizes", async () => {
      const { controller, detach, commit, commitShell, render } = createShellHarness();
      const stateRef = () => controller.getBrowserRouterState();

      try {
        const navId = controller.beginNavigation();
        await commitShell(navId);
        expect(controller.discardPendingNavigation(stateRef())).toBe(false);
        const authoritative = render(navId, "authoritative");
        await authoritative.dispatched;
        commit(stateRef().renderId);
        await expect(authoritative.outcome).resolves.toBe("committed");
        controller.finalizeNavigation(navId, null);

        // A server action redirect reuses the navigation id without
        // beginNavigation(); landing back on the shell's URL still writes it.
        const actionRedirect = render(navId, "authoritative", undefined, stateRef());
        await actionRedirect.dispatched;
        commit(stateRef().renderId);
        await expect(actionRedirect.outcome).resolves.toBe("committed");
        expectCommitEffectRunOnce(actionRedirect.commitEffect, {
          keepCurrentUrl: false,
          releaseSnapshot: true,
        });
      } finally {
        detach();
      }
    });
  });

  it("does not clear a newer navigation failure target when an older render commits", async () => {
    const { controller, detach, stateRef } = createControllerHarness();
    vi.stubEnv("__NEXT_APP_NAV_FAIL_HANDLING", "true");
    vi.stubGlobal("window", {
      location: {
        href: "https://example.com/initial",
        origin: "https://example.com",
      },
      next: {},
    });

    try {
      stageAppNavigationFailureTarget("/older");
      const olderNavId = controller.beginNavigation();
      void renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: stateRef.current.navigationSnapshot,
        nextElements: Promise.resolve(
          createResolvedElements("route:/older", "/", null, {
            "page:/older": React.createElement("main", null, "older"),
          }),
        ),
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/older",
        navId: olderNavId,
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      let resolveNewer!: (elements: AppElements) => void;
      stageAppNavigationFailureTarget("/newer");
      const newerNavId = controller.beginNavigation();
      void renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: stateRef.current.navigationSnapshot,
        nextElements: new Promise<AppElements>((resolve) => {
          resolveNewer = resolve;
        }),
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/newer",
        navId: newerNavId,
      });

      controller.clearCommittedNavigationFailureTargets(1);
      expect(window.next?.__pendingUrl?.pathname).toBe("/newer");

      resolveNewer(
        createResolvedElements("route:/newer", "/", null, {
          "page:/newer": React.createElement("main", null, "newer"),
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      controller.clearCommittedNavigationFailureTargets(2);
      expect(window.next?.__pendingUrl).toBeUndefined();
    } finally {
      detach();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("commits a failed same-URL server action's tree before its thrown value settles", async () => {
    const initialState = createState({
      rootLayoutTreePath: "/",
      routeId: "route:/settings",
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
    });
    const { controller, detach, stateRef } = createControllerHarness(initialState);
    stubWindow("https://example.com/settings");
    const nextElements = Promise.resolve(
      createResolvedElements("route:/settings/account", "/", null, {
        "page:/settings/account": React.createElement("main", null, "account"),
      }),
    );
    const thrown = new Error("action failed");
    let settleThrownValue: (value: unknown) => void = () => {};
    const thrownValue = new Promise<unknown>((resolve) => {
      settleThrownValue = resolve;
    });

    try {
      const result = controller.commitSameUrlNavigatePayload(
        nextElements,
        stateRef.current.navigationSnapshot,
        { data: thrownValue, ok: false },
      );
      const rejection = expect(result).rejects.toBe(thrown);

      await vi.waitFor(() => {
        expect(stateRef.current.routeId).toBe("route:/settings/account");
      });
      settleThrownValue(thrown);
      await rejection;
    } finally {
      detach();
    }
  });

  it("dispatches same-URL server action payloads into the browser router state", async () => {
    const initialState = createState({
      rootLayoutTreePath: "/",
      routeId: "route:/settings",
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {
        tab: "profile",
      }),
    });
    const { controller, detach, stateRef } = createControllerHarness(initialState);
    const { assign } = stubWindow("https://example.com/settings");
    const nextElements = Promise.resolve(
      createResolvedElements("route:/settings/account", "/", null, {
        "page:/settings/account": React.createElement("main", null, "account"),
      }),
    );

    try {
      const result = await controller.commitSameUrlNavigatePayload(
        nextElements,
        stateRef.current.navigationSnapshot,
        {
          data: "server-action-result",
          ok: true,
        },
      );

      expect(result).toBe("server-action-result");
      expect(assign).not.toHaveBeenCalled();
      expect(stateRef.current.routeId).toBe("route:/settings/account");
      expect(stateRef.current.previousNextUrl).toBeNull();
      expect(stateRef.current.visibleCommitVersion).toBe(1);
      expect(stateRef.current.activeOperation).toMatchObject({
        lane: "server-action",
        startedVisibleCommitVersion: 0,
        state: "committed",
        visibleCommitVersion: 1,
      });
    } finally {
      detach();
    }
  });

  it("syncs cleared previousNextUrl after same-URL server action commits", async () => {
    const interception = createInterceptionProof("/feed", "/photos/42");
    const initialState = createState({
      interception,
      interceptionContext: "/feed",
      previousNextUrl: "/feed",
      rootLayoutTreePath: "/",
      routeId: "route:/feed",
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/photos/42", {}),
    });
    const syncHistoryStatePreviousNextUrl = vi.fn();
    const { controller, detach, stateRef } = createControllerHarness(initialState, {
      syncHistoryStatePreviousNextUrl,
    });
    const { assign } = stubWindow("https://example.com/photos/42");
    const nextElements = Promise.resolve(
      createResolvedElements("route:/photos/42", "/", null, {
        "page:/photos/42": React.createElement("main", null, "photo page"),
      }),
    );

    try {
      await controller.commitSameUrlNavigatePayload(
        nextElements,
        stateRef.current.navigationSnapshot,
        undefined,
        stateRef.current,
        { targetHref: "https://example.com/photos/42" },
      );

      expect(assign).not.toHaveBeenCalled();
      expect(stateRef.current.routeId).toBe("route:/photos/42");
      expect(stateRef.current.previousNextUrl).toBeNull();
      expect(syncHistoryStatePreviousNextUrl).toHaveBeenCalledTimes(1);
      expect(syncHistoryStatePreviousNextUrl).toHaveBeenCalledWith(
        null,
        stateRef.current.bfcacheIds,
      );
    } finally {
      detach();
    }
  });

  it("does not let older same-URL server action payloads overwrite newer visible commits", async () => {
    const initialState = createState({
      rootLayoutTreePath: "/",
      routeId: "route:/settings",
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {
        tab: "profile",
      }),
    });
    const { controller, detach, stateRef } = createControllerHarness(initialState);
    const { assign } = stubWindow("https://example.com/settings");
    let resolveOlderPayload!: (elements: AppElements) => void;
    const olderPayload = new Promise<AppElements>((resolve) => {
      resolveOlderPayload = resolve;
    });

    try {
      const olderResult = controller.commitSameUrlNavigatePayload(
        olderPayload,
        stateRef.current.navigationSnapshot,
        {
          data: "older-action-result",
          ok: true,
        },
      );

      const newerResult = await controller.commitSameUrlNavigatePayload(
        Promise.resolve(
          createResolvedElements("route:/settings/newer", "/", null, {
            "page:/settings/newer": React.createElement("main", null, "newer"),
          }),
        ),
        stateRef.current.navigationSnapshot,
        {
          data: "newer-action-result",
          ok: true,
        },
      );

      expect(newerResult).toBe("newer-action-result");
      expect(stateRef.current.routeId).toBe("route:/settings/newer");
      expect(stateRef.current.visibleCommitVersion).toBe(1);

      resolveOlderPayload(
        createResolvedElements("route:/settings/older", "/", null, {
          "page:/settings/older": React.createElement("main", null, "older"),
        }),
      );

      await expect(olderResult).resolves.toBe("older-action-result");
      expect(assign).not.toHaveBeenCalled();
      expect(stateRef.current.routeId).toBe("route:/settings/newer");
      expect(stateRef.current.visibleCommitVersion).toBe(1);
      expect(stateRef.current.activeOperation).toMatchObject({
        lane: "server-action",
        startedVisibleCommitVersion: 0,
        state: "committed",
        visibleCommitVersion: 1,
      });
    } finally {
      detach();
    }
  });

  it("document-navigates a current payload render when the route manifest fails to load", async () => {
    const initialState = createState({
      rootLayoutTreePath: "/",
      routeId: "route:/settings",
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
    });
    const { controller, detach, stateRef } = createControllerHarness(initialState, {
      loadRouteManifest: () => Promise.resolve(false),
    });
    const { assign, replace } = stubWindow("https://example.com/settings");
    const navId = controller.beginNavigation();
    const renderPayload = (targetHref: string) =>
      renderCurrentStateNavigationPayload(controller, {
        actionType: "replace",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "replace",
        navigationCommitKind: "authoritative",
        navigationSnapshot: createClientNavigationRenderSnapshot(targetHref, {}),
        navId,
        nextElements: Promise.resolve(createResolvedElements("route:/login", "/", null)),
        operationLane: "server-action",
        params: {},
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref,
      });

    try {
      await expect(renderPayload("https://example.com/login")).resolves.toBe("no-commit");
      expect(replace).toHaveBeenCalledWith("https://example.com/login");
      expect(assign).not.toHaveBeenCalled();

      // A superseded render commits nothing and leaves the document alone.
      controller.beginNavigation();
      await expect(renderPayload("https://example.com/stale")).resolves.toBe("no-commit");
      expect(replace).toHaveBeenCalledTimes(1);
      expect(stateRef.current.routeId).toBe("route:/settings");
    } finally {
      detach();
    }
  });

  it("only reloads for a same-URL server action that still owns the router when the route manifest fails to load", async () => {
    const initialState = createState({
      rootLayoutTreePath: "/",
      routeId: "route:/settings",
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
    });
    const { controller, detach, stateRef } = createControllerHarness(initialState, {
      loadRouteManifest: () => Promise.resolve(false),
    });
    const { assign } = stubWindow("https://example.com/settings");
    const onDiscardedRevalidation = vi.fn();
    const commitAction = (startedNavigationId: number) =>
      controller.commitSameUrlNavigatePayload(
        Promise.resolve(createResolvedElements("route:/settings/account", "/", null)),
        stateRef.current.navigationSnapshot,
        { data: "action-result", ok: true },
        stateRef.current,
        {
          onDiscardedRevalidation,
          revalidation: "staticAndDynamic",
          startedNavigationId,
          targetHref: "https://example.com/settings",
        },
      );

    try {
      const staleNavigationId = controller.beginNavigation();
      controller.beginNavigation();
      await expect(commitAction(staleNavigationId)).resolves.toBe("action-result");
      expect(onDiscardedRevalidation).toHaveBeenCalledTimes(1);
      expect(assign).not.toHaveBeenCalled();

      // The reload does not swallow the action's result (#4836).
      await expect(commitAction(controller.beginNavigation())).resolves.toBe("action-result");
      expect(assign).toHaveBeenCalledWith("https://example.com/settings");
      expect(stateRef.current.routeId).toBe("route:/settings");
    } finally {
      detach();
    }
  });

  it("reports discarded revalidating server action payloads for current-state refresh", async () => {
    const initialState = createState({
      rootLayoutTreePath: "/",
      routeId: "route:/settings",
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {
        tab: "profile",
      }),
    });
    const { controller, detach, stateRef } = createControllerHarness(initialState);
    const { assign } = stubWindow("https://example.com/settings");
    const onDiscardedRevalidation = vi.fn();
    let resolveOlderPayload!: (elements: AppElements) => void;
    const olderPayload = new Promise<AppElements>((resolve) => {
      resolveOlderPayload = resolve;
    });

    try {
      const olderResult = controller.commitSameUrlNavigatePayload(
        olderPayload,
        stateRef.current.navigationSnapshot,
        {
          data: "older-action-result",
          ok: true,
        },
        undefined,
        {
          onDiscardedRevalidation,
          revalidation: "staticAndDynamic",
        },
      );

      await controller.commitSameUrlNavigatePayload(
        Promise.resolve(
          createResolvedElements("route:/settings/newer", "/", null, {
            "page:/settings/newer": React.createElement("main", null, "newer"),
          }),
        ),
        stateRef.current.navigationSnapshot,
        {
          data: "newer-action-result",
          ok: true,
        },
      );

      resolveOlderPayload(
        createResolvedElements("route:/settings/older", "/", null, {
          "page:/settings/older": React.createElement("main", null, "older"),
        }),
      );

      await expect(olderResult).resolves.toBe("older-action-result");
      expect(assign).not.toHaveBeenCalled();
      expect(stateRef.current.routeId).toBe("route:/settings/newer");
      expect(stateRef.current.visibleCommitVersion).toBe(1);
      expect(onDiscardedRevalidation).toHaveBeenCalledTimes(1);
    } finally {
      detach();
    }
  });

  it("discards revalidating server actions that started before an in-flight navigation", async () => {
    const initialState = createState({
      rootLayoutTreePath: "/",
      routeId: "route:/settings",
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {
        tab: "profile",
      }),
    });
    const { controller, detach, stateRef } = createControllerHarness(initialState);
    const { assign } = stubWindow("https://example.com/settings");
    const onDiscardedRevalidation = vi.fn();
    const actionInitiationNavigationId = controller.getActiveNavigationId();
    const actionInitiationState = stateRef.current;
    let resolvePayload!: (elements: AppElements) => void;
    const payload = new Promise<AppElements>((resolve) => {
      resolvePayload = resolve;
    });

    try {
      const result = controller.commitSameUrlNavigatePayload(
        payload,
        actionInitiationState.navigationSnapshot,
        {
          data: "action-result",
          ok: true,
        },
        actionInitiationState,
        {
          onDiscardedRevalidation,
          revalidation: "dynamicOnly",
          startedNavigationId: actionInitiationNavigationId,
        },
      );

      controller.beginNavigation();
      resolvePayload(
        createResolvedElements("route:/settings/action", "/", null, {
          "page:/settings/action": React.createElement("main", null, "action"),
        }),
      );

      await expect(result).resolves.toBe("action-result");
      expect(assign).not.toHaveBeenCalled();
      expect(stateRef.current.routeId).toBe("route:/settings");
      expect(stateRef.current.visibleCommitVersion).toBe(0);
      expect(onDiscardedRevalidation).toHaveBeenCalledTimes(1);
    } finally {
      detach();
    }
  });

  it("queues a server action dispatched during a navigation until its state is handed to React", async () => {
    // A server action dispatched from /settings?tab=profile after a navigation
    // to ?tab=billing started. As in Next.js's action queue, it waits until
    // the navigation's state is known (the navigate reducer returned), then
    // runs on that state. Its tree lands on top of the navigation's commit
    // instead of replacing its uncommitted render.
    const initialState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/settings?tab=profile",
        {},
      ),
      routeId: "route:/settings",
    });
    const { controller, detach, stateRef } = createControllerHarness(initialState);
    stubWindow("https://example.com/settings?tab=profile");
    const onDiscardedRevalidation = vi.fn();

    try {
      expect(controller.waitForUserNavigationDispatch()).toBeNull();
      const navId = controller.beginNavigation();
      const queued = controller.waitForUserNavigationDispatch();
      expect(queued).not.toBeNull();
      let resumed = false;
      void queued!.then(() => {
        resumed = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(resumed).toBe(false);

      const committed = renderCurrentStateNavigationPayload(controller, {
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/settings?tab=billing",
          {},
        ),
        navId,
        nextElements: Promise.resolve(createResolvedElements("route:/settings/billing", "/")),
        operationLane: "navigation",
        params: {},
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/settings?tab=billing",
      });
      // The navigation's tree is handed to React, which has not committed it.
      // The action resumes, on the navigation's state and destination.
      await vi.waitFor(() => expect(stateRef.current.routeId).toBe("route:/settings/billing"));
      await queued;
      expect(controller.waitForUserNavigationDispatch()).toBeNull();
      const uncommitted = controller.getUncommittedUserNavigationState();
      expect(uncommitted?.href).toBe("https://example.com/settings?tab=billing");
      expect(uncommitted?.state.routeId).toBe("route:/settings/billing");

      // Its tree arrives before React commits the navigation: it waits.
      let actionSettled = false;
      const action = controller
        .commitSameUrlNavigatePayload(
          Promise.resolve(createResolvedElements("route:/settings/action", "/")),
          uncommitted!.state.navigationSnapshot,
          { data: "saved", ok: true },
          uncommitted!.state,
          {
            onDiscardedRevalidation,
            revalidation: "none",
            startedNavigationId: controller.getActiveNavigationId(),
            targetHref: uncommitted!.href,
          },
        )
        .finally(() => {
          actionSettled = true;
        });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(actionSettled).toBe(false);
      expect(stateRef.current.routeId).toBe("route:/settings/billing");

      const renderId = stateRef.current.renderId;
      controller.beginNavigationRenderCommit(renderId);
      controller.commitNavigationRender(renderId);
      await expect(committed).resolves.toBe("committed");
      expect(controller.getUncommittedUserNavigationState()).toBeNull();

      // Once the navigation is visible, the action's tree is applied on it.
      await expect(action).resolves.toBe("saved");
      expect(stateRef.current.routeId).toBe("route:/settings/action");
      expect(onDiscardedRevalidation).not.toHaveBeenCalled();
      controller.finalizeNavigation(navId, null);
    } finally {
      detach();
    }
  });

  it("discards a same-URL server action tree waiting on a navigation that a later one superseded", async () => {
    const initialState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/settings?tab=profile",
        {},
      ),
      routeId: "route:/settings",
    });
    const { controller, detach, stateRef } = createControllerHarness(initialState);
    stubWindow("https://example.com/settings?tab=profile");
    const onDiscardedRevalidation = vi.fn();

    try {
      const navId = controller.beginNavigation();
      void renderCurrentStateNavigationPayload(controller, {
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/settings?tab=billing",
          {},
        ),
        navId,
        nextElements: Promise.resolve(createResolvedElements("route:/settings/billing", "/")),
        operationLane: "navigation",
        params: {},
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/settings?tab=billing",
      });
      await vi.waitFor(() => expect(controller.getUncommittedUserNavigationState()).not.toBeNull());
      const uncommitted = controller.getUncommittedUserNavigationState()!;

      // The action started on navigation A's state; its tree waits for A.
      const action = controller.commitSameUrlNavigatePayload(
        Promise.resolve(createResolvedElements("route:/settings/action", "/")),
        uncommitted.state.navigationSnapshot,
        { data: "saved", ok: true },
        uncommitted.state,
        {
          onDiscardedRevalidation,
          revalidation: "staticAndDynamic",
          startedNavigationId: navId,
          targetHref: uncommitted.href,
        },
      );
      // Navigation B starts and never renders: the action settles anyway.
      controller.beginNavigation();

      await expect(action).resolves.toBe("saved");
      expect(onDiscardedRevalidation).toHaveBeenCalledTimes(1);
      expect(stateRef.current.routeId).not.toBe("route:/settings/action");
    } finally {
      detach();
    }
  });

  // Like Next.js's ACTION_RESTORE for a raw History API write with a URL.
  it("discards server actions in flight on a raw history write with no navigation pending", () => {
    const controller = createAppBrowserNavigationController();
    const actionNavigationId = controller.getActiveNavigationId();

    expect(controller.discardPendingNavigation(null)).toBe(false);
    expect(controller.isCurrentNavigation(actionNavigationId)).toBe(false);
    expect(controller.ownsRouterForServerAction(actionNavigationId)).toBe(false);
    // An action posted after the write owns the router.
    expect(controller.ownsRouterForServerAction(controller.getActiveNavigationId())).toBe(true);
  });

  it("restores the visible tree over a dispatched action redirect render on a raw history write", async () => {
    // An internal action redirect renders on the action's navigation id, with
    // no user navigation pending. React has its tree (suspended) when a raw
    // history.pushState with a URL lands: like Next.js's ACTION_RESTORE, the
    // committed tree is set again so the redirect's update cannot commit later.
    const visibleState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      routeId: "route:/settings",
    });
    const { controller, detach, setBrowserRouterState, stateRef } =
      createControllerHarness(visibleState);
    stubWindow("https://example.com/settings");
    const commitEffect = createCommitEffectMock();

    try {
      const rendered = renderCurrentStateNavigationPayload(controller, {
        actionType: "navigate",
        createNavigationCommitEffect: () => commitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/target", {}),
        navId: controller.getActiveNavigationId(),
        nextElements: Promise.resolve(createResolvedElements("route:/target", "/")),
        operationLane: "navigation",
        params: {},
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/target",
      });
      await vi.waitFor(() => expect(stateRef.current.routeId).toBe("route:/target"));

      expect(controller.discardPendingNavigation(visibleState)).toBe(false);
      expect(setBrowserRouterState).toHaveBeenLastCalledWith(visibleState);
      expect(controller.getBrowserRouterState()).toBe(visibleState);
      // The render settles, so the redirect's refresh hold is released.
      await expect(rendered).resolves.toBe("no-commit");
      expectCommitEffectNotRun(commitEffect);
    } finally {
      detach();
    }
  });

  it("restores the visible tree over a dispatched same-URL action tree on a raw history write", async () => {
    const visibleState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      routeId: "route:/settings",
    });
    const { controller, detach, setBrowserRouterState, stateRef } =
      createControllerHarness(visibleState);
    stubWindow("https://example.com/settings");
    const onDiscardedRevalidation = vi.fn();

    try {
      await expect(
        controller.commitSameUrlNavigatePayload(
          Promise.resolve(createResolvedElements("route:/settings/action", "/")),
          visibleState.navigationSnapshot,
          { data: "saved", ok: true },
          visibleState,
          {
            onDiscardedRevalidation,
            revalidation: "staticAndDynamic",
            startedNavigationId: controller.getActiveNavigationId(),
          },
        ),
      ).resolves.toBe("saved");
      // Handed to React, not committed yet.
      expect(stateRef.current.routeId).toBe("route:/settings/action");
      expect(onDiscardedRevalidation).not.toHaveBeenCalled();

      expect(controller.discardPendingNavigation(visibleState)).toBe(false);
      expect(setBrowserRouterState).toHaveBeenLastCalledWith(visibleState);
      expect(controller.getBrowserRouterState()).toBe(visibleState);
      // The retired tree held what the action revalidated: it is refreshed.
      expect(onDiscardedRevalidation).toHaveBeenCalledTimes(1);
    } finally {
      detach();
    }
  });

  it("keeps the committing one of two same-URL action trees on a raw history write", async () => {
    // Two concurrent actions both hand their trees to React. The first one
    // commits and a layout effect writes history while the second is still
    // suspended: the write keeps the first tree and retires the second, and
    // the entry's history metadata describes the first tree again.
    const visibleState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      routeId: "route:/settings",
    });
    const syncHistoryStatePreviousNextUrl = vi.fn();
    const { controller, detach, setBrowserRouterState, stateRef } = createControllerHarness(
      visibleState,
      { syncHistoryStatePreviousNextUrl },
    );
    stubWindow("https://example.com/settings");
    const firstDiscarded = vi.fn();
    const secondDiscarded = vi.fn();
    const commitTree = (routeId: string, onDiscardedRevalidation: () => void) =>
      controller.commitSameUrlNavigatePayload(
        Promise.resolve(createResolvedElements(routeId, "/")),
        visibleState.navigationSnapshot,
        { data: routeId, ok: true },
        stateRef.current,
        {
          onDiscardedRevalidation,
          revalidation: "staticAndDynamic",
          startedNavigationId: controller.getActiveNavigationId(),
        },
      );

    try {
      await commitTree("route:/settings/first", firstDiscarded);
      const firstState = stateRef.current;
      expect(firstState.routeId).toBe("route:/settings/first");
      await commitTree("route:/settings/second", secondDiscarded);
      expect(stateRef.current.routeId).toBe("route:/settings/second");
      // Each tree synced its own metadata when it was dispatched.
      expect(syncHistoryStatePreviousNextUrl).toHaveBeenCalledTimes(2);
      expect(syncHistoryStatePreviousNextUrl).toHaveBeenLastCalledWith(
        stateRef.current.previousNextUrl,
        stateRef.current.bfcacheIds,
      );

      controller.beginNavigationRenderCommit(firstState.renderId);
      expect(controller.discardPendingNavigation(visibleState)).toBe(false);
      expect(setBrowserRouterState).toHaveBeenLastCalledWith(firstState);
      expect(syncHistoryStatePreviousNextUrl).toHaveBeenCalledTimes(3);
      expect(syncHistoryStatePreviousNextUrl).toHaveBeenLastCalledWith(
        firstState.previousNextUrl,
        firstState.bfcacheIds,
      );
      expect(controller.getBrowserRouterState()).toBe(firstState);
      expect(firstDiscarded).not.toHaveBeenCalled();
      expect(secondDiscarded).toHaveBeenCalledTimes(1);
      controller.commitNavigationRender(firstState.renderId);
    } finally {
      detach();
    }
  });

  it("keeps a committing action render and retires a suspended one on a raw history write", async () => {
    // Two concurrent actions: one's redirect render is committing and writes
    // history from a layout effect, while the other's same-URL tree is still
    // suspended. The write keeps the committing tree and replaces the other.
    const visibleState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      routeId: "route:/settings",
    });
    const { controller, detach, setBrowserRouterState, stateRef } =
      createControllerHarness(visibleState);
    stubWindow("https://example.com/settings");
    const commitEffect = createCommitEffectMock();

    try {
      const rendered = renderCurrentStateNavigationPayload(controller, {
        actionType: "navigate",
        createNavigationCommitEffect: () => commitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/target", {}),
        navId: controller.getActiveNavigationId(),
        nextElements: Promise.resolve(createResolvedElements("route:/target", "/")),
        operationLane: "navigation",
        params: {},
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/target",
      });
      await vi.waitFor(() => expect(stateRef.current.routeId).toBe("route:/target"));
      const redirectState = stateRef.current;

      const targetState = createState({
        navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/target", {}),
        routeId: "route:/target",
      });
      await controller.commitSameUrlNavigatePayload(
        Promise.resolve(createResolvedElements("route:/target/action", "/")),
        targetState.navigationSnapshot,
        { data: "saved", ok: true },
        redirectState,
        {
          revalidation: "none",
          startedNavigationId: controller.getActiveNavigationId(),
          targetHref: "https://example.com/target",
        },
      );
      expect(stateRef.current.routeId).toBe("route:/target/action");

      // React commits the redirect's render; its layout effect writes history.
      controller.beginNavigationRenderCommit(redirectState.renderId);
      controller.flushCommittingNavigationUrl();
      expect(commitEffect.writeHistory).toHaveBeenCalledTimes(1);
      expect(controller.discardPendingNavigation(visibleState)).toBe(false);
      expect(setBrowserRouterState).toHaveBeenLastCalledWith(redirectState);
      expect(controller.getBrowserRouterState()).toBe(redirectState);

      controller.commitNavigationRender(redirectState.renderId);
      await expect(rendered).resolves.toBe("committed");
    } finally {
      detach();
    }
  });

  it("keeps a committing HMR update and retires a suspended action render on a raw history write", async () => {
    // An action redirect's render is suspended while an HMR update commits,
    // and one of its layout effects writes history.
    const visibleState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      routeId: "route:/settings",
    });
    const { controller, detach, setBrowserRouterState, stateRef } =
      createControllerHarness(visibleState);
    stubWindow("https://example.com/settings");

    try {
      const onDiscarded = vi.fn();
      const rendered = renderCurrentStateNavigationPayload(controller, {
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/target", {}),
        navId: controller.getActiveNavigationId(),
        nextElements: Promise.resolve(createResolvedElements("route:/target", "/")),
        onDiscarded,
        operationLane: "navigation",
        params: {},
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/target",
      });
      await vi.waitFor(() => expect(stateRef.current.routeId).toBe("route:/target"));

      await controller.hmrReplaceTree(
        Promise.resolve(createResolvedElements("route:/settings", "/")),
        visibleState.navigationSnapshot,
      );
      const hmrState = stateRef.current;
      expect(hmrState.renderId).not.toBe(visibleState.renderId);

      // React commits the HMR update; a layout effect writes history.
      controller.beginNavigationRenderCommit(hmrState.renderId);
      setBrowserRouterState.mockClear();
      expect(controller.discardPendingNavigation(visibleState)).toBe(false);
      expect(setBrowserRouterState).toHaveBeenLastCalledWith(hmrState);
      expect(controller.getBrowserRouterState()).toBe(hmrState);
      await expect(rendered).resolves.toBe("no-commit");
      expect(onDiscarded).toHaveBeenCalledTimes(1);
      controller.commitNavigationRender(hmrState.renderId);
    } finally {
      detach();
    }
  });

  it("retires a dispatched action redirect render when a navigation starts", async () => {
    const visibleState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      routeId: "route:/settings",
    });
    const { controller, detach, setBrowserRouterState, stateRef } =
      createControllerHarness(visibleState);
    stubWindow("https://example.com/settings");

    try {
      // A same-URL tree alone commits under its own URL: it is left alone.
      await controller.commitSameUrlNavigatePayload(
        Promise.resolve(createResolvedElements("route:/settings/action", "/")),
        visibleState.navigationSnapshot,
        { data: "saved", ok: true },
        visibleState,
      );
      const sameUrlState = stateRef.current;
      setBrowserRouterState.mockClear();
      controller.retireSupersededActionRedirectRenders(visibleState);
      expect(setBrowserRouterState).not.toHaveBeenCalled();
      controller.beginNavigationRenderCommit(sameUrlState.renderId);
      controller.commitNavigationRender(sameUrlState.renderId);

      const rendered = renderCurrentStateNavigationPayload(controller, {
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/target", {}),
        navId: controller.getActiveNavigationId(),
        nextElements: Promise.resolve(createResolvedElements("route:/target", "/")),
        operationLane: "navigation",
        params: {},
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/target",
      });
      await vi.waitFor(() => expect(stateRef.current.routeId).toBe("route:/target"));

      controller.retireSupersededActionRedirectRenders(sameUrlState);
      expect(setBrowserRouterState).toHaveBeenLastCalledWith(sameUrlState);
      expect(controller.getBrowserRouterState()).toBe(sameUrlState);
      await expect(rendered).resolves.toBe("no-commit");
    } finally {
      detach();
    }
  });

  it("reports a retired action redirect render as discarded when the superseding navigation renders nothing", async () => {
    const visibleState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      routeId: "route:/settings",
    });
    const { controller, detach, stateRef } = createControllerHarness(visibleState);
    stubWindow("https://example.com/settings");

    try {
      const redirectOptions = {
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/target", {}),
        operationLane: "navigation",
        params: {},
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/target",
      } as const;

      // A redirect render that commits is not discarded.
      const committedDiscarded = vi.fn();
      const committed = renderCurrentStateNavigationPayload(controller, {
        ...redirectOptions,
        navId: controller.getActiveNavigationId(),
        nextElements: Promise.resolve(createResolvedElements("route:/target", "/")),
        onDiscarded: committedDiscarded,
      });
      await vi.waitFor(() => expect(stateRef.current.routeId).toBe("route:/target"));
      controller.beginNavigationRenderCommit(stateRef.current.renderId);
      controller.commitNavigationRender(stateRef.current.renderId);
      await expect(committed).resolves.toBe("committed");
      expect(committedDiscarded).not.toHaveBeenCalled();
      const committedState = stateRef.current;

      // A suspended redirect render is retired by a navigation that never
      // commits anything visible (a blocked streamed redirect).
      const onDiscarded = vi.fn();
      const rendered = renderCurrentStateNavigationPayload(controller, {
        ...redirectOptions,
        navId: controller.getActiveNavigationId(),
        nextElements: Promise.resolve(createResolvedElements("route:/target/next", "/")),
        onDiscarded,
      });
      await vi.waitFor(() => expect(stateRef.current.routeId).toBe("route:/target/next"));

      controller.retireSupersededActionRedirectRenders(committedState);
      controller.beginNavigation();
      await expect(rendered).resolves.toBe("no-commit");
      expect(onDiscarded).toHaveBeenCalledTimes(1);
    } finally {
      detach();
    }
  });

  it("reports an action redirect render retired while the route manifest loads as discarded at once", async () => {
    const visibleState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      routeId: "route:/settings",
    });
    let resolveManifestLoad!: (loaded: boolean) => void;
    const manifestLoad = new Promise<boolean>((resolve) => {
      resolveManifestLoad = resolve;
    });
    let manifestLoaded = false;
    void manifestLoad.then(() => {
      manifestLoaded = true;
    });
    const { controller, detach, stateRef } = createControllerHarness(visibleState, {
      loadRouteManifest: () => (manifestLoaded ? null : manifestLoad),
    });
    stubWindow("https://example.com/settings");

    try {
      const onDiscarded = vi.fn();
      const rendered = renderCurrentStateNavigationPayload(controller, {
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/target", {}),
        navId: controller.getActiveNavigationId(),
        nextElements: Promise.resolve(createResolvedElements("route:/target", "/")),
        onDiscarded,
        operationLane: "navigation",
        params: {},
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/target",
      });

      // A raw history write retires it before the manifest has loaded.
      expect(controller.discardPendingNavigation(visibleState)).toBe(false);
      await vi.waitFor(() => expect(onDiscarded).toHaveBeenCalledTimes(1));

      resolveManifestLoad(true);
      await expect(rendered).resolves.toBe("no-commit");
      expect(onDiscarded).toHaveBeenCalledTimes(1);
      expect(stateRef.current.routeId).toBe("route:/settings");
    } finally {
      detach();
    }
  });

  it("reports an action redirect render retired while its payload loads as discarded at once", async () => {
    const visibleState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      routeId: "route:/settings",
    });
    const { controller, detach, stateRef } = createControllerHarness(visibleState);
    stubWindow("https://example.com/settings");

    try {
      // The redirect render waits on its payload (a source-page request, a
      // client module) when a navigation retires it.
      let resolvePayload!: (elements: AppElements) => void;
      const payload = new Promise<AppElements>((resolve) => {
        resolvePayload = resolve;
      });
      const onDiscarded = vi.fn();
      const rendered = renderCurrentStateNavigationPayload(controller, {
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/target", {}),
        navId: controller.getActiveNavigationId(),
        nextElements: payload,
        onDiscarded,
        operationLane: "navigation",
        params: {},
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/target",
      });
      controller.retireSupersededActionRedirectRenders(visibleState);
      controller.beginNavigation();

      // It is discarded with the retirement, not once the payload settles.
      await vi.waitFor(() => expect(onDiscarded).toHaveBeenCalledTimes(1));

      resolvePayload(createResolvedElements("route:/target", "/"));
      await expect(rendered).resolves.toBe("no-commit");
      expect(onDiscarded).toHaveBeenCalledTimes(1);
      expect(stateRef.current.routeId).toBe("route:/settings");
    } finally {
      detach();
    }
  });

  it("leaves a committed same-URL action tree alone on a raw history write", async () => {
    const visibleState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      routeId: "route:/settings",
    });
    const { controller, detach, setBrowserRouterState, stateRef } =
      createControllerHarness(visibleState);
    stubWindow("https://example.com/settings");

    try {
      await controller.commitSameUrlNavigatePayload(
        Promise.resolve(createResolvedElements("route:/settings/action", "/")),
        visibleState.navigationSnapshot,
        { data: "saved", ok: true },
        visibleState,
      );
      const actionState = stateRef.current;
      controller.beginNavigationRenderCommit(actionState.renderId);
      controller.commitNavigationRender(actionState.renderId);
      setBrowserRouterState.mockClear();

      expect(controller.discardPendingNavigation(actionState)).toBe(false);
      expect(setBrowserRouterState).not.toHaveBeenCalled();
      expect(controller.getBrowserRouterState()).toBe(actionState);
    } finally {
      detach();
    }
  });

  it("resumes a queued server action when the dev recovery boundary replaces the navigation's render", async () => {
    const initialState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      routeId: "route:/settings",
    });
    const { controller, detach, stateRef } = createControllerHarness(initialState);
    stubWindow("https://example.com/settings");

    try {
      const navId = controller.beginNavigation();
      const queued = controller.waitForUserNavigationCommit();
      let resumed = false;
      void queued!.then(() => {
        resumed = true;
      });
      const rendered = renderCurrentStateNavigationPayload(controller, {
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/broken", {}),
        navId,
        nextElements: Promise.resolve(createResolvedElements("route:/broken", "/")),
        operationLane: "navigation",
        params: {},
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/broken",
      });
      await vi.waitFor(() => expect(stateRef.current.routeId).toBe("route:/broken"));

      // The route throws while rendering: the boundary's fallback commits, but
      // none of the render's commit signals run.
      controller.recoverNavigationRender(stateRef.current.renderId);
      await queued;
      expect(resumed).toBe(true);
      expect(controller.waitForUserNavigationCommit()).toBeNull();
      // The render settles too, so the navigation can finish.
      await expect(rendered).resolves.toBe("committed");
    } finally {
      detach();
    }
  });

  it("starts a queued server action from the restored state when a history write discards the navigation", async () => {
    stubWindow("https://example.com/settings");
    const visibleState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      routeId: "route:/settings",
    });
    const controller = createAppBrowserNavigationController();
    // Like React's ref, written during render: it holds navigation B's tree,
    // which React rendered but never committed, until the restore renders.
    const stateRef = { current: visibleState };
    const detach = controller.attachBrowserRouterState(() => {}, stateRef);

    try {
      controller.beginNavigation();
      const queued = controller.waitForUserNavigationCommit();
      stateRef.current = createState({
        navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/b", {}),
        routeId: "route:/b",
      });

      expect(controller.discardPendingNavigation(visibleState)).toBe(true);
      await queued;
      expect(controller.getBrowserRouterState()).toBe(visibleState);
    } finally {
      detach();
    }
  });

  it("resumes a queued server action when the navigation settles without committing", async () => {
    const { controller, detach } = createControllerHarness(createState());
    stubWindow("https://example.com/settings");

    try {
      const refreshId = controller.beginNavigation();
      const queued = controller.waitForUserNavigationCommit();
      expect(queued).not.toBeNull();
      controller.finalizeNavigation(refreshId, null);
      await expect(queued).resolves.toBeUndefined();
    } finally {
      detach();
    }
  });

  it("keeps a queued server action waiting behind a navigation that starts while it waits", async () => {
    const { controller, detach } = createControllerHarness(createState());
    stubWindow("https://example.com/settings");

    try {
      const firstId = controller.beginNavigation();
      const queued = controller.waitForUserNavigationCommit();
      let resumed = false;
      void queued!.then(() => {
        resumed = true;
      });
      const secondId = controller.beginNavigation();
      controller.finalizeNavigation(firstId, null);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(resumed).toBe(false);

      controller.finalizeNavigation(secondId, null);
      await queued;
      expect(resumed).toBe(true);
    } finally {
      detach();
    }
  });

  it("rejects with the error of a same-URL server action a navigation superseded", async () => {
    const initialState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/settings?tab=profile",
        {},
      ),
      routeId: "route:/settings",
    });
    const { controller, detach, stateRef } = createControllerHarness(initialState);
    stubWindow("https://example.com/settings?tab=profile");
    const onDiscardedRevalidation = vi.fn();
    const thrown = new Error("save failed after revalidating");

    try {
      const actionNavigationId = controller.getActiveNavigationId();
      controller.beginNavigation();
      await expect(
        controller.commitSameUrlNavigatePayload(
          Promise.resolve(createResolvedElements("route:/settings/action", "/")),
          initialState.navigationSnapshot,
          { data: thrown, ok: false },
          stateRef.current,
          {
            onDiscardedRevalidation,
            revalidation: "dynamicOnly",
            startedNavigationId: actionNavigationId,
            targetHref: "https://example.com/settings?tab=profile",
          },
        ),
      ).rejects.toBe(thrown);
      expect(onDiscardedRevalidation).toHaveBeenCalledTimes(1);
      expect(stateRef.current.routeId).toBe("route:/settings");
    } finally {
      detach();
    }
  });

  // Next.js's action queue discards a pending action for ACTION_NAVIGATE and
  // ACTION_RESTORE, but runs ACTION_REFRESH behind it.
  it("keeps a server action's router ownership through a refresh, not a navigation", () => {
    const controller = createAppBrowserNavigationController();
    const actionNavigationId = controller.getActiveNavigationId();

    controller.beginNavigation("refresh");
    expect(controller.isCurrentNavigation(actionNavigationId)).toBe(false);
    expect(controller.ownsRouterForServerAction(actionNavigationId)).toBe(true);

    controller.beginNavigation();
    expect(controller.ownsRouterForServerAction(actionNavigationId)).toBe(false);
  });

  it("does not queue a server action dispatched after a navigation committed but before it settles", async () => {
    const initialState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/settings?tab=profile",
        {},
      ),
      routeId: "route:/settings",
    });
    const { controller, detach, stateRef } = createControllerHarness(initialState);
    stubWindow("https://example.com/settings?tab=profile");
    const onDiscardedRevalidation = vi.fn();

    try {
      const navId = controller.beginNavigation();
      const committed = renderCurrentStateNavigationPayload(controller, {
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/settings?tab=billing",
          {},
        ),
        navId,
        nextElements: Promise.resolve(createResolvedElements("route:/settings/billing", "/")),
        operationLane: "navigation",
        params: {},
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/settings?tab=billing",
      });
      await vi.waitFor(() => expect(stateRef.current.routeId).toBe("route:/settings/billing"));
      const renderId = stateRef.current.renderId;
      controller.beginNavigationRenderCommit(renderId);
      controller.commitNavigationRender(renderId);
      await expect(committed).resolves.toBe("committed");

      // The navigation is still pending (its stream has not finished), but its
      // destination is visible: an action dispatched from it runs at once.
      expect(controller.waitForUserNavigationCommit()).toBeNull();
      await expect(
        controller.commitSameUrlNavigatePayload(
          Promise.resolve(createResolvedElements("route:/settings/action", "/")),
          stateRef.current.navigationSnapshot,
          { data: "saved", ok: true },
          stateRef.current,
          {
            onDiscardedRevalidation,
            revalidation: "dynamicOnly",
            startedNavigationId: controller.getActiveNavigationId(),
            targetHref: "https://example.com/settings?tab=billing",
          },
        ),
      ).resolves.toBe("saved");

      expect(stateRef.current.routeId).toBe("route:/settings/action");
      expect(onDiscardedRevalidation).not.toHaveBeenCalled();
      controller.finalizeNavigation(navId, null);
    } finally {
      detach();
    }
  });

  it("keeps queuing server actions when an older navigation commits during a newer one", async () => {
    const initialState = createState({
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/a", {}),
      routeId: "route:/a",
    });
    const { controller, detach, stateRef } = createControllerHarness(initialState);
    stubWindow("https://example.com/a");
    const renderNavigation = (navId: number, href: string, routeId: string) =>
      renderCurrentStateNavigationPayload(controller, {
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot(href, {}),
        navId,
        nextElements: Promise.resolve(createResolvedElements(routeId, "/")),
        operationLane: "navigation",
        params: {},
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: href,
      });

    try {
      // Navigation A's tree is handed to React, then navigation B starts.
      const navA = controller.beginNavigation();
      void renderNavigation(navA, "https://example.com/b", "route:/b");
      await vi.waitFor(() => expect(stateRef.current.routeId).toBe("route:/b"));
      const renderA = stateRef.current.renderId;
      const navB = controller.beginNavigation();
      const queued = controller.waitForUserNavigationCommit();
      let resumed = false;
      void queued!.then(() => {
        resumed = true;
      });

      // React commits A only now. B's destination is still not visible, so
      // the action keeps waiting for B.
      controller.beginNavigationRenderCommit(renderA);
      controller.commitNavigationRender(renderA);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(resumed).toBe(false);
      expect(controller.waitForUserNavigationCommit()).not.toBeNull();

      controller.finalizeNavigation(navB, null);
      await queued;
      expect(resumed).toBe(true);
    } finally {
      detach();
    }
  });

  it("revalidates same-URL server action commits immediately before dispatch", async () => {
    const controller = createAppBrowserNavigationController();
    const initialState = createState({
      rootLayoutTreePath: "/",
      routeId: "route:/settings",
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {
        tab: "profile",
      }),
    });
    let currentState = initialState;
    let staleBeforeDispatch = false;
    const stateRef = {
      get current(): AppRouterState {
        if (staleBeforeDispatch) {
          staleBeforeDispatch = false;
          queueMicrotask(() => {
            currentState = createState({
              routeId: "route:/settings/newer",
              visibleCommitVersion: 1,
            });
          });
        }

        return currentState;
      },
      set current(value: AppRouterState) {
        currentState = value;
      },
    };
    const setBrowserRouterState = vi.fn((value: AppRouterState | Promise<AppRouterState>) => {
      if (!(value instanceof Promise)) {
        stateRef.current = value;
      }
    });
    const detach = controller.attachBrowserRouterState(setBrowserRouterState, stateRef);
    const { assign } = stubWindow("https://example.com/settings");
    let resolvePayload!: (elements: AppElements) => void;
    const payload = new Promise<AppElements>((resolve) => {
      resolvePayload = resolve;
    });

    try {
      const result = controller.commitSameUrlNavigatePayload(
        payload,
        stateRef.current.navigationSnapshot,
        {
          data: "older-action-result",
          ok: true,
        },
      );

      staleBeforeDispatch = true;
      resolvePayload(
        createResolvedElements("route:/settings/older", "/", null, {
          "page:/settings/older": React.createElement("main", null, "older"),
        }),
      );

      await expect(result).resolves.toBe("older-action-result");
      expect(assign).not.toHaveBeenCalled();
      expect(currentState.routeId).toBe("route:/settings/newer");
      expect(currentState.visibleCommitVersion).toBe(1);
    } finally {
      detach();
    }
  });

  it("uses the server-action initiation state when the response is processed after a newer commit", async () => {
    const initialState = createState({
      rootLayoutTreePath: "/",
      routeId: "route:/settings",
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {
        tab: "profile",
      }),
    });
    const { controller, detach, stateRef } = createControllerHarness(initialState);
    const { assign } = stubWindow("https://example.com/settings");
    const actionInitiationState = stateRef.current;

    try {
      const newerResult = await controller.commitSameUrlNavigatePayload(
        Promise.resolve(
          createResolvedElements("route:/settings/newer", "/", null, {
            "page:/settings/newer": React.createElement("main", null, "newer"),
          }),
        ),
        stateRef.current.navigationSnapshot,
        {
          data: "newer-action-result",
          ok: true,
        },
      );

      expect(newerResult).toBe("newer-action-result");
      expect(stateRef.current.routeId).toBe("route:/settings/newer");
      expect(stateRef.current.visibleCommitVersion).toBe(1);

      const olderResult = await controller.commitSameUrlNavigatePayload(
        Promise.resolve(
          createResolvedElements("route:/settings/older", "/", null, {
            "page:/settings/older": React.createElement("main", null, "older"),
          }),
        ),
        actionInitiationState.navigationSnapshot,
        {
          data: "older-action-result",
          ok: true,
        },
        actionInitiationState,
      );

      expect(olderResult).toBe("older-action-result");
      expect(assign).not.toHaveBeenCalled();
      expect(stateRef.current.routeId).toBe("route:/settings/newer");
      expect(stateRef.current.visibleCommitVersion).toBe(1);
    } finally {
      detach();
    }
  });

  // Like Next.js, which compares the rendered router trees, a payload that
  // renders another root layout loads a new document, also without a manifest.
  it("hard-navigates same-URL server action payloads that render another root layout", async () => {
    const actionTargetHref = "https://example.com/marketing?from=action";
    const initialState = createState({
      rootLayoutTreePath: "/(marketing)",
      routeId: "route:/marketing",
      navigationSnapshot: createClientNavigationRenderSnapshot(actionTargetHref, {}),
    });
    const { controller, detach, stateRef } = createControllerHarness(initialState);
    const { assign } = stubWindow("https://example.com/current");
    const nextElements = Promise.resolve(
      createResolvedElements("route:/dashboard", "/(dashboard)", null, {
        "page:/dashboard": React.createElement("main", null, "dashboard"),
      }),
    );

    try {
      const result = await controller.commitSameUrlNavigatePayload(
        nextElements,
        stateRef.current.navigationSnapshot,
        { data: "action-result", ok: true },
        undefined,
        {
          targetHref: actionTargetHref,
        },
      );

      // Like Next.js, the action settles with its result (#4836).
      expect(result).toBe("action-result");
      expect(assign).toHaveBeenCalledWith(actionTargetHref);
      expect(stateRef.current.routeId).toBe("route:/marketing");
    } finally {
      detach();
    }
  });
});

describe("app browser navigation lifecycle settlement", () => {
  it("prepares authoritative layout reuse from the state before a detached commit", async () => {
    const rootLayout = React.createElement("div", null, "root layout");
    const rootLayoutId = AppElementsWire.encodeLayoutId("/");
    const projectLayoutId = AppElementsWire.encodeLayoutId("/projects/[projectId]");
    const navigationInitiationState = createState({
      bfcacheIds: { [rootLayoutId]: "0" },
      elements: createResolvedElements(
        "route:/dashboard",
        "/",
        null,
        {
          [rootLayoutId]: rootLayout,
          "page:/dashboard": React.createElement("main", null, "dashboard"),
        },
        [rootLayoutId],
      ),
      layoutIds: [rootLayoutId],
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/dashboard", {}),
      routeId: "route:/dashboard",
    });
    const routeManifest = createTestRouteManifest([
      {
        id: "route:/dashboard",
        layoutIds: [rootLayoutId],
        pattern: "/dashboard",
        rootBoundaryId: "root-boundary:/",
      },
      {
        id: "route:/projects/[projectId]",
        layoutIds: [rootLayoutId, projectLayoutId],
        pattern: "/projects/[projectId]",
        rootBoundaryId: "root-boundary:/",
      },
    ]);
    const { controller, detach, stateRef, waitForNextVisibleCommitDispatch } =
      createControllerHarness(navigationInitiationState, {
        getRouteManifest: () => routeManifest,
      });
    const targetHref = "https://example.com/projects/b";
    const navigationSnapshot = createClientNavigationRenderSnapshot(targetHref, {
      projectId: "b",
    });

    try {
      const navId = controller.beginNavigation();
      await dispatchTestNavigationPayload({
        controller,
        navigationCommitKind: "detached",
        navigationInitiationState,
        navigationSnapshot,
        navId,
        nextElements: Promise.resolve(
          createResolvedElements(
            "route:/projects/[projectId]",
            "/",
            null,
            {
              [APP_SKIPPED_LAYOUT_IDS_KEY]: [rootLayoutId],
              [projectLayoutId]: React.createElement("section", null, "stale project a"),
              "page:/projects/[projectId]": React.createElement("main", null, "project b"),
            },
            [rootLayoutId, projectLayoutId],
          ),
        ),
        params: { projectId: "b" },
        targetHref,
        waitForNextVisibleCommitDispatch,
      });

      const detachedProjectLayoutId = stateRef.current.bfcacheIds[projectLayoutId];
      expect(stateRef.current.elements[projectLayoutId]).toMatchObject({
        props: { children: "stale project a" },
      });

      await dispatchTestNavigationPayload({
        controller,
        navigationCommitKind: "authoritative",
        navigationInitiationState,
        navigationSnapshot,
        navId,
        nextElements: Promise.resolve(
          createResolvedElements(
            "route:/projects/[projectId]",
            "/",
            null,
            {
              [APP_SKIPPED_LAYOUT_IDS_KEY]: [rootLayoutId],
              [projectLayoutId]: React.createElement("section", null, "project b layout"),
              "page:/projects/[projectId]": React.createElement("main", null, "project b"),
            },
            [rootLayoutId, projectLayoutId],
          ),
        ),
        params: { projectId: "b" },
        targetHref,
        waitForNextVisibleCommitDispatch,
      });

      expect(stateRef.current.elements[projectLayoutId]).toMatchObject({
        props: { children: "project b layout" },
      });
      expect(stateRef.current.bfcacheIds[projectLayoutId]).not.toBe(detachedProjectLayoutId);
      expect(stateRef.current.elements[rootLayoutId]).toBe(rootLayout);
      expect(stateRef.current.bfcacheIds[rootLayoutId]).toBe("0");
    } finally {
      detach();
    }
  });

  it("preserves a dynamic layout identity across detached same-param sibling payloads", async () => {
    const rootLayoutId = AppElementsWire.encodeLayoutId("/");
    const projectLayoutId = AppElementsWire.encodeLayoutId("/projects/[projectId]");
    const projectLayout = React.createElement("section", null, "project a client state");
    const navigationInitiationState = createState({
      bfcacheIds: {
        [rootLayoutId]: "0",
        [projectLayoutId]: "_b_2_",
      },
      elements: createResolvedElements(
        "route:/projects/[projectId]/overview",
        "/",
        null,
        {
          [rootLayoutId]: React.createElement("div", null, "root layout"),
          [projectLayoutId]: projectLayout,
          "page:/projects/[projectId]/overview": React.createElement("main", null, "overview"),
        },
        [rootLayoutId, projectLayoutId],
      ),
      layoutIds: [rootLayoutId, projectLayoutId],
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/projects/a/overview",
        { projectId: "a" },
      ),
      routeId: "route:/projects/[projectId]/overview",
    });
    const routeManifest = createTestRouteManifest([
      {
        id: "route:/projects/[projectId]/overview",
        layoutIds: [rootLayoutId, projectLayoutId],
        pattern: "/projects/[projectId]/overview",
        rootBoundaryId: "root-boundary:/",
      },
      {
        id: "route:/projects/[projectId]/activity",
        layoutIds: [rootLayoutId, projectLayoutId],
        pattern: "/projects/[projectId]/activity",
        rootBoundaryId: "root-boundary:/",
      },
    ]);
    const { controller, detach, stateRef, waitForNextVisibleCommitDispatch } =
      createControllerHarness(navigationInitiationState, {
        getRouteManifest: () => routeManifest,
      });
    const targetHref = "https://example.com/projects/a/activity";
    const navigationSnapshot = createClientNavigationRenderSnapshot(targetHref, {
      projectId: "a",
    });
    const createPayload = (content: string) =>
      Promise.resolve(
        createResolvedElements(
          "route:/projects/[projectId]/activity",
          "/",
          null,
          {
            [APP_SKIPPED_LAYOUT_IDS_KEY]: [rootLayoutId, projectLayoutId],
            "page:/projects/[projectId]/activity": React.createElement("main", null, content),
          },
          [rootLayoutId, projectLayoutId],
        ),
      );

    try {
      const navId = controller.beginNavigation();
      await dispatchTestNavigationPayload({
        controller,
        navigationCommitKind: "detached",
        navigationInitiationState,
        navigationSnapshot,
        navId,
        nextElements: createPayload("optimistic activity"),
        params: { projectId: "a" },
        targetHref,
        waitForNextVisibleCommitDispatch,
      });

      await dispatchTestNavigationPayload({
        controller,
        navigationCommitKind: "authoritative",
        navigationInitiationState,
        navigationSnapshot,
        navId,
        nextElements: createPayload("authoritative activity"),
        params: { projectId: "a" },
        targetHref,
        waitForNextVisibleCommitDispatch,
      });

      expect(stateRef.current.elements[projectLayoutId]).toBe(projectLayout);
      expect(stateRef.current.bfcacheIds[projectLayoutId]).toBe("_b_2_");
      expect(stateRef.current.elements["page:/projects/[projectId]/activity"]).toMatchObject({
        props: { children: "authoritative activity" },
      });
    } finally {
      detach();
    }
  });

  it("replaces a detached slot when its dynamic layout owner was introduced optimistically", async () => {
    const rootLayout = React.createElement("div", null, "root layout");
    const rootLayoutId = AppElementsWire.encodeLayoutId("/");
    const projectLayoutId = AppElementsWire.encodeLayoutId("/projects/[projectId]");
    const sidebarSlotId = AppElementsWire.encodeSlotId("sidebar", "/projects/[projectId]");
    const slotBindings: readonly AppElementsSlotBinding[] = [
      { ownerLayoutId: projectLayoutId, slotId: sidebarSlotId, state: "default" },
    ];
    const navigationInitiationState = createState({
      bfcacheIds: { [rootLayoutId]: "0" },
      elements: createResolvedElements(
        "route:/dashboard",
        "/",
        null,
        {
          [rootLayoutId]: rootLayout,
          "page:/dashboard": React.createElement("main", null, "dashboard"),
        },
        [rootLayoutId],
      ),
      layoutIds: [rootLayoutId],
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/dashboard", {}),
      routeId: "route:/dashboard",
    });
    const routeManifest = createTestRouteManifest([
      {
        id: "route:/dashboard",
        layoutIds: [rootLayoutId],
        pattern: "/dashboard",
        rootBoundaryId: "root-boundary:/",
      },
      {
        id: "route:/projects/[projectId]",
        layoutIds: [rootLayoutId, projectLayoutId],
        pattern: "/projects/[projectId]",
        rootBoundaryId: "root-boundary:/",
        slotBindings,
      },
    ]);
    const { controller, detach, stateRef, waitForNextVisibleCommitDispatch } =
      createControllerHarness(navigationInitiationState, {
        getRouteManifest: () => routeManifest,
      });
    const targetHref = "https://example.com/projects/b";
    const navigationSnapshot = createClientNavigationRenderSnapshot(targetHref, {
      projectId: "b",
    });
    const createPayload = (project: string) =>
      Promise.resolve(
        createResolvedElements(
          "route:/projects/[projectId]",
          "/",
          null,
          {
            [APP_SKIPPED_LAYOUT_IDS_KEY]: [rootLayoutId],
            [projectLayoutId]: React.createElement("section", null, `${project} layout`),
            [sidebarSlotId]: React.createElement("aside", null, `${project} sidebar`),
            "page:/projects/[projectId]": React.createElement("main", null, "project b"),
          },
          [rootLayoutId, projectLayoutId],
          slotBindings,
        ),
      );

    try {
      const navId = controller.beginNavigation();
      await dispatchTestNavigationPayload({
        controller,
        navigationCommitKind: "detached",
        navigationInitiationState,
        navigationSnapshot,
        navId,
        nextElements: createPayload("stale project a"),
        params: { projectId: "b" },
        targetHref,
        waitForNextVisibleCommitDispatch,
      });

      const detachedOwnerId = stateRef.current.bfcacheIds[projectLayoutId];
      const detachedSlotId = stateRef.current.bfcacheIds[sidebarSlotId];
      expect(stateRef.current.elements[sidebarSlotId]).toMatchObject({
        props: { children: "stale project a sidebar" },
      });

      await dispatchTestNavigationPayload({
        controller,
        navigationCommitKind: "authoritative",
        navigationInitiationState,
        navigationSnapshot,
        navId,
        nextElements: createPayload("project b"),
        params: { projectId: "b" },
        targetHref,
        waitForNextVisibleCommitDispatch,
      });

      expect(stateRef.current.elements[sidebarSlotId]).toMatchObject({
        props: { children: "project b sidebar" },
      });
      expect(stateRef.current.bfcacheIds[projectLayoutId]).not.toBe(detachedOwnerId);
      expect(stateRef.current.bfcacheIds[sidebarSlotId]).not.toBe(detachedSlotId);
      expect(stateRef.current.elements[rootLayoutId]).toBe(rootLayout);
      expect(stateRef.current.bfcacheIds[rootLayoutId]).toBe("0");
    } finally {
      detach();
    }
  });

  it("lets an authoritative payload replace a detached commit from the same navigation", async () => {
    const { controller, detach, stateRef } = createControllerHarness();

    try {
      const navId = controller.beginNavigation();
      void renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/items?filter=active",
          {},
        ),
        nextElements: Promise.resolve(
          createResolvedElements("route:/items", "/", null, {
            "page:/items": React.createElement("main", null, "optimistic"),
          }),
        ),
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/items?filter=active",
        navId,
        navigationCommitKind: "detached",
      });

      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(stateRef.current.elements["page:/items"]).toMatchObject({
        props: { children: "optimistic" },
      });

      void renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/items?filter=active",
          {},
        ),
        nextElements: Promise.resolve(
          createResolvedElements("route:/items", "/", null, {
            "page:/items": React.createElement("main", null, "authoritative"),
          }),
        ),
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/items?filter=active",
        navId,
        navigationCommitKind: "authoritative",
      });

      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(stateRef.current.elements["page:/items"]).toMatchObject({
        props: { children: "authoritative" },
      });
      expect(stateRef.current.activeOperation).toMatchObject({
        navigationId: navId,
        state: "committed",
      });

      const lateDetachedOutcome = renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/items?filter=active",
          {},
        ),
        nextElements: Promise.resolve(
          createResolvedElements("route:/items", "/", null, {
            "page:/items": React.createElement("main", null, "late detached"),
          }),
        ),
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/items?filter=active",
        navId,
        navigationCommitKind: "detached",
      });

      await expect(lateDetachedOutcome).resolves.toBe("no-commit");
      expect(stateRef.current.elements["page:/items"]).toMatchObject({
        props: { children: "authoritative" },
      });
    } finally {
      detach();
    }
  });

  it("most recent navigation commits when three are started and payloads resolve in reverse order", async () => {
    const { controller, detach, stateRef } = createControllerHarness();
    let resolveA!: (elements: AppElements) => void;
    let resolveB!: (elements: AppElements) => void;

    const payloadA = new Promise<AppElements>((r) => {
      resolveA = r;
    });
    const payloadB = new Promise<AppElements>((r) => {
      resolveB = r;
    });
    const payloadC = Promise.resolve(
      createResolvedElements("route:/c", "/", null, {
        "page:/c": React.createElement("main", null, "C"),
      }),
    );

    const effectsRun: string[] = [];

    try {
      // Start three navigations. Only C is the current (winning) one.
      const navA = controller.beginNavigation();
      void renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: () => {
          effectsRun.push("A");
          return noopCommitEffect();
        },
        historyUpdateMode: "push",
        navigationSnapshot: stateRef.current.navigationSnapshot,
        nextElements: payloadA,
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/a",
        navId: navA,
      });

      const navB = controller.beginNavigation();
      void renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: () => {
          effectsRun.push("B");
          return noopCommitEffect();
        },
        historyUpdateMode: "push",
        navigationSnapshot: stateRef.current.navigationSnapshot,
        nextElements: payloadB,
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/b",
        navId: navB,
      });

      const navC = controller.beginNavigation();
      void renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: () => {
          effectsRun.push("C");
          return noopCommitEffect();
        },
        historyUpdateMode: "push",
        navigationSnapshot: stateRef.current.navigationSnapshot,
        nextElements: payloadC,
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/c",
        navId: navC,
      });

      // Yield so C's async payload resolves and state is committed.
      // renderNavigationPayload returns a promise that settles only when
      // NavigationCommitSignal fires (a React component not mounted in
      // unit tests). The state mutation through dispatchApprovedVisibleCommit is
      // applied during React.startTransition's action, so we verify via stateRef.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(stateRef.current.routeId).toBe("route:/c");

      // B resolves after C was committed — stale, must be skipped.
      resolveB(
        createResolvedElements("route:/b", "/", null, {
          "page:/b": React.createElement("main", null, "B"),
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(stateRef.current.routeId).toBe("route:/c");

      // A resolves last — most stale, must be skipped.
      resolveA(
        createResolvedElements("route:/a", "/", null, {
          "page:/a": React.createElement("main", null, "A"),
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(stateRef.current.routeId).toBe("route:/c");

      // Only C's commit effect was queued. A and B were classified as
      // "skip" before createNavigationCommitEffect ever ran.
      expect(effectsRun).toEqual(["C"]);
    } finally {
      detach();
    }
  });

  it("stale cross-root navigation is skipped instead of hard-navigating", async () => {
    // A navigation that crosses a root-layout boundary requires a hard
    // navigation. But a stale navigation (superseded by a newer one) must NOT
    // hard-navigate, even if the payload says the roots differ. A "skip" for
    // the stale operation must take priority over a "hard-navigate" for a
    // navigation that is no longer current.
    const { controller, detach, stateRef } = createControllerHarness(
      createState({ rootLayoutTreePath: "/(marketing)" }),
    );
    const { assign } = stubWindow("https://example.com/marketing");
    let resolveCrossRoot!: (elements: AppElements) => void;
    const crossRootPayload = new Promise<AppElements>((r) => {
      resolveCrossRoot = r;
    });

    try {
      // Start cross-root navigation A (deferred, /(marketing) → /(dashboard)).
      const navA = controller.beginNavigation();
      void renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: stateRef.current.navigationSnapshot,
        nextElements: crossRootPayload,
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/dashboard",
        navId: navA,
      });

      // Start new navigation B (same root). B advances activeNavigationId past A.
      const navB = controller.beginNavigation();
      void renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: stateRef.current.navigationSnapshot,
        nextElements: Promise.resolve(
          createResolvedElements("route:/marketing/settings", "/(marketing)", null, {
            "page:/marketing/settings": React.createElement("main", null, "settings"),
          }),
        ),
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/marketing/settings",
        navId: navB,
      });

      // Yield so B's async payload resolves and state commits.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(stateRef.current.routeId).toBe("route:/marketing/settings");

      // Now resolve the stale cross-root payload. It has a different root
      // layout, but the navigation it belongs to is no longer current.
      resolveCrossRoot(
        createResolvedElements("route:/dashboard", "/(dashboard)", null, {
          "page:/dashboard": React.createElement("main", null, "dashboard"),
        }),
      );
      await Promise.resolve();
      await Promise.resolve();

      // Must NOT have hard-navigated. The stale operation is simply skipped.
      expect(assign).not.toHaveBeenCalled();
      // The visible route must be B's, not A's stale payload.
      expect(stateRef.current.routeId).toBe("route:/marketing/settings");
    } finally {
      detach();
    }
  });

  it("keeps a newer visible commit when an older refresh resolves late", async () => {
    const { controller, detach, stateRef } = createControllerHarness();
    let resolveRefresh!: (elements: AppElements) => void;
    const refreshPayload = new Promise<AppElements>((resolve) => {
      resolveRefresh = resolve;
    });

    try {
      const refreshNav = controller.beginNavigation();
      void renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: undefined,
        navigationSnapshot: stateRef.current.navigationSnapshot,
        nextElements: refreshPayload,
        operationLane: "refresh",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/initial",
        navId: refreshNav,
      });

      await controller.hmrReplaceTree(
        Promise.resolve(
          createResolvedElements("route:/hmr", "/", null, {
            "page:/hmr": React.createElement("main", null, "hmr"),
          }),
        ),
        stateRef.current.navigationSnapshot,
      );
      expect(stateRef.current.routeId).toBe("route:/hmr");

      resolveRefresh(
        createResolvedElements("route:/initial-refreshed", "/", null, {
          "page:/initial": React.createElement("main", null, "refreshed"),
        }),
      );
      await Promise.resolve();
      await Promise.resolve();

      expect(stateRef.current.routeId).toBe("route:/hmr");
      expect(stateRef.current.activeOperation).toMatchObject({
        lane: "hmr",
        state: "committed",
        visibleCommitVersion: 1,
      });
    } finally {
      detach();
    }
  });

  it("settles pending state without patching visible UI when an older traverse resolves late", async () => {
    const { controller, detach, stateRef } = createControllerHarness();
    let resolveTraverse!: (elements: AppElements) => void;
    const traversePayload = new Promise<AppElements>((resolve) => {
      resolveTraverse = resolve;
    });

    try {
      const traversePendingState = controller.beginPendingBrowserRouterState();
      const traverseNav = controller.beginNavigation();
      void renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "traverse",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: undefined,
        navigationSnapshot: stateRef.current.navigationSnapshot,
        nextElements: traversePayload,
        operationLane: "traverse",
        params: {},
        pendingRouterState: traversePendingState,
        previousNextUrl: null,
        targetHref: "https://example.com/previous",
        navId: traverseNav,
      });

      await controller.hmrReplaceTree(
        Promise.resolve(
          createResolvedElements("route:/hmr", "/", null, {
            "page:/hmr": React.createElement("main", null, "hmr"),
          }),
        ),
        stateRef.current.navigationSnapshot,
      );

      resolveTraverse(
        createResolvedElements("route:/previous", "/", null, {
          "page:/previous": React.createElement("main", null, "previous"),
        }),
      );
      await Promise.resolve();
      await Promise.resolve();

      await expect(traversePendingState.promise).resolves.toBe(stateRef.current);
      expect(traversePendingState.settled).toBe(true);
      expect(stateRef.current.routeId).toBe("route:/hmr");
      expect(stateRef.current.activeOperation).toMatchObject({
        lane: "hmr",
        state: "committed",
        visibleCommitVersion: 1,
      });
    } finally {
      detach();
    }
  });

  it("resolveAndClassifyNavigationCommit classifies skip when IDs have diverged", async () => {
    const result = await resolveAndClassifyNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      activeNavigationId: 9,
      currentState: createState(),
      navigationSnapshot: createState().navigationSnapshot,
      nextElements: Promise.resolve(createResolvedElements("route:/dashboard", "/")),
      operationLane: "navigation",
      renderId: 3,
      startedNavigationId: 5,
      targetHref: "https://example.com/dashboard",
      type: "navigate",
    });

    expect(result.decision.disposition).toBe("no-commit");
    expect(result.pending.routeId).toBe("route:/dashboard");
  });

  it("uses the active navigation getter after the payload resolves", async () => {
    const currentState = createState();
    let activeNavigationId = 5;
    let resolvePayload!: (elements: AppElements) => void;
    const payload = new Promise<AppElements>((resolve) => {
      resolvePayload = resolve;
    });

    const resultPromise = resolveAndClassifyNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      activeNavigationId,
      currentState,
      getActiveNavigationId: () => activeNavigationId,
      navigationSnapshot: currentState.navigationSnapshot,
      nextElements: payload,
      operationLane: "server-action",
      renderId: 24,
      startedNavigationId: 5,
      targetHref: "https://example.com/dashboard",
      type: "navigate",
    });

    activeNavigationId = 9;
    resolvePayload(createResolvedElements("route:/dashboard", "/"));

    const result = await resultPromise;
    expect(result.decision.disposition).toBe("no-commit");
    expect(result.approvedCommit).toBeNull();
    expect(result.trace.entries).toEqual([
      {
        code: NavigationTraceTransactionCodes.noCommit,
        fields: {
          operationLane: "server-action",
          pendingOperationId: 24,
          startedVisibleCommitVersion: 0,
        },
      },
      {
        code: NavigationTraceReasonCodes.staleOperation,
        fields: {
          activeNavigationId: 9,
          currentRootLayoutTreePath: "/",
          currentVisibleCommitVersion: 0,
          nextRootLayoutTreePath: "/",
          startedNavigationId: 5,
          startedVisibleCommitVersion: 0,
          targetHref: "https://example.com/dashboard",
        },
      },
    ]);
  });

  it("uses the approval state getter after the payload resolves", async () => {
    const startedState = createState({ visibleCommitVersion: 0 });
    let approvalState = startedState;
    let resolvePayload!: (elements: AppElements) => void;
    const payload = new Promise<AppElements>((resolve) => {
      resolvePayload = resolve;
    });

    const resultPromise = resolveAndClassifyNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      activeNavigationId: 8,
      currentState: startedState,
      getCurrentStateForApproval: () => approvalState,
      navigationSnapshot: startedState.navigationSnapshot,
      nextElements: payload,
      operationLane: "server-action",
      renderId: 25,
      startedNavigationId: 8,
      targetHref: "https://example.com/dashboard",
      type: "navigate",
    });

    approvalState = createState({
      routeId: "route:/newer",
      visibleCommitVersion: 1,
    });
    resolvePayload(createResolvedElements("route:/dashboard", "/"));

    const result = await resultPromise;
    expect(result.decision.disposition).toBe("no-commit");
    expect(result.approvedCommit).toBeNull();
    expect(result.trace.entries).toEqual([
      {
        code: NavigationTraceTransactionCodes.noCommit,
        fields: {
          operationLane: "server-action",
          pendingOperationId: 25,
          startedVisibleCommitVersion: 0,
        },
      },
      {
        code: NavigationTraceReasonCodes.staleOperation,
        fields: {
          activeNavigationId: 8,
          currentRootLayoutTreePath: "/",
          currentVisibleCommitVersion: 1,
          nextRootLayoutTreePath: "/",
          startedNavigationId: 8,
          startedVisibleCommitVersion: 0,
          targetHref: "https://example.com/dashboard",
        },
      },
    ]);
  });

  it("failed payload cleanly settles the pending router state without leaving it hanging", async () => {
    const { controller, detach } = createControllerHarness();
    const clearSpy = vi.spyOn(navigationShim, "clearPendingPathname").mockImplementation(() => {});
    const pendingRouterState = controller.beginPendingBrowserRouterState();

    try {
      const navId = controller.beginNavigation();
      const renderPromise = renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/initial", {}),
        nextElements: Promise.reject(new Error("RSC fetch failed")),
        operationLane: "navigation",
        params: {},
        pendingRouterState,
        previousNextUrl: null,
        targetHref: "https://example.com/dashboard",
        navId,
      });

      await expect(renderPromise).rejects.toThrow("RSC fetch failed");

      // The pending router promise must be settled so callers don't hang.
      await expect(pendingRouterState.promise).resolves.toBeDefined();
      expect(pendingRouterState.settled).toBe(true);
    } finally {
      clearSpy.mockRestore();
      detach();
    }
  });
});

describe("app browser hard navigation document loads", () => {
  it("hands an allowed hard navigation to navigateDocument with its history mode", () => {
    const { assign, replace } = stubWindow("https://example.com/current");
    const navigateDocument = vi.fn();
    const controller = createAppBrowserNavigationController({ navigateDocument });

    expect(controller.performHardNavigation("https://example.com/login")).toBe(true);
    expect(controller.performHardNavigation("https://example.com/login", "replace")).toBe(true);

    expect(navigateDocument.mock.calls).toEqual([
      ["https://example.com/login", "assign"],
      ["https://example.com/login", "replace"],
    ]);
    expect(assign).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it("checks the reload-loop guard before navigateDocument", () => {
    const { storage } = stubWindow("https://example.com/current");
    const navigateDocument = vi.fn();
    const controller = createAppBrowserNavigationController({ navigateDocument });
    storage.set("__vinext_hard_navigation_target__", "https://example.com/current");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      expect(controller.performHardNavigation("https://example.com/current")).toBe(false);
      expect(navigateDocument).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe("app browser root-layout hard navigation", () => {
  it("renderNavigationPayload calls window.location.assign when root layout changes", async () => {
    const { controller, detach } = createControllerHarness(
      createState({ rootLayoutTreePath: "/(marketing)" }),
      { getRouteManifest: () => createRootChangeRouteManifest() },
    );
    const { assign } = stubWindow("https://example.com/marketing");
    const createNavigationCommitEffect = vi.fn();

    try {
      const navId = controller.beginNavigation();
      const renderPromise = renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/dashboard",
          {},
        ),
        nextElements: Promise.resolve(
          createResolvedElements("route:/dashboard", "/(dashboard)", null, {
            "page:/dashboard": React.createElement("main", null, "dashboard"),
          }),
        ),
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/dashboard",
        navId,
      });

      await expect(renderPromise).resolves.toBe("hard-navigate");
      expect(assign).toHaveBeenCalledTimes(1);
      expect(assign).toHaveBeenCalledWith("https://example.com/dashboard");
      expect(createNavigationCommitEffect).not.toHaveBeenCalled();
    } finally {
      detach();
    }
  });

  it("renderNavigationPayload replaces the entry when a replace changes root layout", async () => {
    const { controller, detach } = createControllerHarness(
      createState({ rootLayoutTreePath: "/(marketing)" }),
      { getRouteManifest: () => createRootChangeRouteManifest() },
    );
    const { assign, replace } = stubWindow("https://example.com/marketing");

    try {
      const navId = controller.beginNavigation();
      const renderPromise = renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "replace",
        createNavigationCommitEffect: vi.fn(),
        historyUpdateMode: "replace",
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/dashboard",
          {},
        ),
        nextElements: Promise.resolve(
          createResolvedElements("route:/dashboard", "/(dashboard)", null, {
            "page:/dashboard": React.createElement("main", null, "dashboard"),
          }),
        ),
        operationLane: "navigation",
        params: {},
        pendingRouterState: null,
        previousNextUrl: null,
        targetHref: "https://example.com/dashboard",
        navId,
      });

      await expect(renderPromise).resolves.toBe("hard-navigate");
      expect(replace).toHaveBeenCalledWith("https://example.com/dashboard");
      expect(assign).not.toHaveBeenCalled();
    } finally {
      detach();
    }
  });

  it("hard-navigate leaves the pending router state unresolved until unload", async () => {
    const { controller, detach } = createControllerHarness(
      createState({ rootLayoutTreePath: "/(marketing)" }),
      { getRouteManifest: () => createRootChangeRouteManifest() },
    );
    const { assign } = stubWindow("https://example.com/marketing");
    const pendingRouterState = controller.beginPendingBrowserRouterState();
    const resolved = vi.fn();
    void pendingRouterState.promise.then(resolved);

    try {
      const navId = controller.beginNavigation();
      const outcome = await renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/dashboard",
          {},
        ),
        nextElements: Promise.resolve(
          createResolvedElements("route:/dashboard", "/(dashboard)", null, {
            "page:/dashboard": React.createElement("main", null, "dashboard"),
          }),
        ),
        operationLane: "navigation",
        params: {},
        pendingRouterState,
        previousNextUrl: null,
        targetHref: "https://example.com/dashboard",
        navId,
      });
      controller.finalizeNavigation(navId, pendingRouterState);
      await Promise.resolve();

      expect(outcome).toBe("hard-navigate");
      expect(assign).toHaveBeenCalledTimes(1);
      expect(pendingRouterState.settled).toBe(true);
      expect(resolved).not.toHaveBeenCalled();
    } finally {
      detach();
    }
  });

  it("settles the pending router state when the reload-loop guard blocks a hard navigation", async () => {
    const { controller, detach } = createControllerHarness(
      createState({ rootLayoutTreePath: "/(marketing)" }),
      {
        getRouteManifest: () => createRootChangeRouteManifest(),
        performHardNavigation: () => false,
      },
    );
    stubWindow("https://example.com/marketing");
    const pendingRouterState = controller.beginPendingBrowserRouterState();

    try {
      const navId = controller.beginNavigation();
      const outcome = await renderCurrentStateNavigationPayload(controller, {
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        actionType: "navigate",
        createNavigationCommitEffect: noopCommitEffect,
        historyUpdateMode: "push",
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/dashboard",
          {},
        ),
        nextElements: Promise.resolve(
          createResolvedElements("route:/dashboard", "/(dashboard)", null, {
            "page:/dashboard": React.createElement("main", null, "dashboard"),
          }),
        ),
        operationLane: "navigation",
        params: {},
        pendingRouterState,
        previousNextUrl: null,
        targetHref: "https://example.com/dashboard",
        navId,
      });

      expect(outcome).toBe("no-commit");
      await expect(pendingRouterState.promise).resolves.toBeDefined();
    } finally {
      detach();
    }
  });

  it("blocks a repeated same-target root-boundary hard navigation to prevent reload loops", async () => {
    const { controller, detach } = createControllerHarness(
      createState({ rootLayoutTreePath: "/(marketing)" }),
      { getRouteManifest: () => createRootChangeRouteManifest() },
    );
    const { assign, storage } = stubWindow("https://example.com/marketing");

    try {
      const firstNavId = controller.beginNavigation();
      await expect(
        renderCurrentStateNavigationPayload(controller, {
          payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
          actionType: "navigate",
          createNavigationCommitEffect: noopCommitEffect,
          historyUpdateMode: "push",
          navigationSnapshot: createClientNavigationRenderSnapshot(
            "https://example.com/dashboard",
            {},
          ),
          nextElements: Promise.resolve(
            createResolvedElements("route:/dashboard", "/(dashboard)", null, {
              "page:/dashboard": React.createElement("main", null, "dashboard"),
            }),
          ),
          operationLane: "navigation",
          params: {},
          pendingRouterState: null,
          previousNextUrl: null,
          targetHref: "https://example.com/dashboard",
          navId: firstNavId,
        }),
      ).resolves.toBe("hard-navigate");
      expect(assign).toHaveBeenCalledTimes(1);
      expect(storage.size).toBe(1);

      assign.mockClear();
      window.location.href = "https://example.com/dashboard";
      const secondNavId = controller.beginNavigation();
      await expect(
        renderCurrentStateNavigationPayload(controller, {
          payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
          actionType: "navigate",
          createNavigationCommitEffect: noopCommitEffect,
          historyUpdateMode: "push",
          navigationSnapshot: createClientNavigationRenderSnapshot(
            "https://example.com/dashboard",
            {},
          ),
          nextElements: Promise.resolve(
            createResolvedElements("route:/dashboard", "/(dashboard)", null, {
              "page:/dashboard": React.createElement("main", null, "dashboard"),
            }),
          ),
          operationLane: "navigation",
          params: {},
          pendingRouterState: null,
          previousNextUrl: null,
          targetHref: "https://example.com/dashboard",
          navId: secondNavId,
        }),
      ).resolves.toBe("no-commit");
      expect(assign).not.toHaveBeenCalled();
      expect(storage.size).toBe(0);
    } finally {
      detach();
    }
  });

  it("blocks a repeated same-target hard-navigation fallback outside visible commits", () => {
    const controller = createAppBrowserNavigationController();
    const { assign } = stubWindow("https://example.com/dashboard");

    expect(controller.performHardNavigation("https://example.com/dashboard")).toBe(true);
    expect(assign).toHaveBeenCalledTimes(1);

    assign.mockClear();
    expect(controller.performHardNavigation("https://example.com/dashboard")).toBe(false);
    expect(assign).not.toHaveBeenCalled();
  });

  it("allows cross-page hard navigation when the stored guard target is not the current URL", async () => {
    const { controller, detach } = createControllerHarness(
      createState({ rootLayoutTreePath: "/(marketing)" }),
      { getRouteManifest: () => createRootChangeRouteManifest() },
    );
    const { assign } = stubWindow("https://example.com/marketing");

    try {
      const firstNavId = controller.beginNavigation();
      await expect(
        renderCurrentStateNavigationPayload(controller, {
          payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
          actionType: "navigate",
          createNavigationCommitEffect: noopCommitEffect,
          historyUpdateMode: "push",
          navigationSnapshot: createClientNavigationRenderSnapshot(
            "https://example.com/dashboard",
            {},
          ),
          nextElements: Promise.resolve(
            createResolvedElements("route:/dashboard", "/(dashboard)", null, {
              "page:/dashboard": React.createElement("main", null, "dashboard"),
            }),
          ),
          operationLane: "navigation",
          params: {},
          pendingRouterState: null,
          previousNextUrl: null,
          targetHref: "https://example.com/dashboard",
          navId: firstNavId,
        }),
      ).resolves.toBe("hard-navigate");
      expect(assign).toHaveBeenCalledTimes(1);

      assign.mockClear();
      window.location.href = "https://example.com/settings";
      const secondNavId = controller.beginNavigation();
      await expect(
        renderCurrentStateNavigationPayload(controller, {
          payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
          actionType: "navigate",
          createNavigationCommitEffect: noopCommitEffect,
          historyUpdateMode: "push",
          navigationSnapshot: createClientNavigationRenderSnapshot(
            "https://example.com/dashboard",
            {},
          ),
          nextElements: Promise.resolve(
            createResolvedElements("route:/dashboard", "/(dashboard)", null, {
              "page:/dashboard": React.createElement("main", null, "dashboard"),
            }),
          ),
          operationLane: "navigation",
          params: {},
          pendingRouterState: null,
          previousNextUrl: null,
          targetHref: "https://example.com/dashboard",
          navId: secondNavId,
        }),
      ).resolves.toBe("hard-navigate");
      expect(assign).toHaveBeenCalledTimes(1);
      expect(assign).toHaveBeenCalledWith("https://example.com/dashboard");
    } finally {
      detach();
    }
  });
});

describe("app browser entry previousNextUrl helpers", () => {
  it("marks external history entries while preserving app-owned metadata", () => {
    const state = createExternalHistoryStatePreservingMetadata(
      { caller: "state" },
      createHistoryStateWithNavigationMetadata(
        { __vinext_treeSnapshotId: "doc:9" },
        {
          bfcacheIds: { "page:/feed": "_b_1_" },
          bfcacheVersion: 2,
          previousNextUrl: "/feed",
          traversalIndex: 4,
        },
      ),
    );

    expect(state).toEqual({
      __vinext_bfcacheIds: { "page:/feed": "_b_1_" },
      __vinext_bfcacheVersion: 2,
      __vinext_externalHistoryState: true,
      __vinext_historyIndex: 4,
      __vinext_previousNextUrl: "/feed",
      __vinext_treeSnapshotClaimed: true,
      __vinext_treeSnapshotId: "doc:9",
      caller: "state",
    });
    expect(isExternalHistoryState(state)).toBe(true);
  });

  it("removes the external marker when an app-owned history entry commits", () => {
    expect(
      createAppOwnedHistoryState({
        __vinext_externalHistoryState: true,
        __vinext_historyIndex: 4,
        caller: "state",
      }),
    ).toEqual({
      __vinext_historyIndex: 4,
      caller: "state",
    });
  });

  it("clears stale claim metadata when assigning a different tree snapshot id", () => {
    expect(
      createHistoryStateWithTreeSnapshotId(
        { __vinext_treeSnapshotClaimed: true, __vinext_treeSnapshotId: "doc:9" },
        "doc:10",
      ),
    ).toEqual({ __vinext_treeSnapshotId: "doc:10" });
  });

  it("stores previousNextUrl alongside existing history state", () => {
    expect(
      createHistoryStateWithPreviousNextUrl(
        {
          __vinext_scrollY: 120,
        },
        "/feed?tab=latest",
      ),
    ).toEqual({
      __vinext_previousNextUrl: "/feed?tab=latest",
      __vinext_scrollY: 120,
    });
  });

  it("drops previousNextUrl when cleared", () => {
    expect(
      createHistoryStateWithPreviousNextUrl(
        {
          __vinext_previousNextUrl: "/feed",
          __vinext_scrollY: 120,
        },
        null,
      ),
    ).toEqual({
      __vinext_scrollY: 120,
    });
  });

  it("reads previousNextUrl from history state", () => {
    expect(
      readHistoryStatePreviousNextUrl({
        __vinext_previousNextUrl: "/feed?tab=latest",
      }),
    ).toBe("/feed?tab=latest");
  });

  it("derives interception context from previousNextUrl pathname", () => {
    expect(resolveInterceptionContextFromPreviousNextUrl("/feed?tab=latest")).toBe("/feed");
  });

  it("returns null when previousNextUrl is missing", () => {
    expect(readHistoryStatePreviousNextUrl({})).toBeNull();
    expect(resolveInterceptionContextFromPreviousNextUrl(null)).toBeNull();
  });

  it("stores traversal index alongside existing history state", () => {
    const state = createHistoryStateWithNavigationMetadata(
      {
        __vinext_scrollY: 120,
      },
      {
        previousNextUrl: "/feed?tab=latest",
        traversalIndex: 4,
      },
    );

    expect(state).toEqual({
      __vinext_historyIndex: 4,
      __vinext_previousNextUrl: "/feed?tab=latest",
      __vinext_scrollY: 120,
    });
    expect(readHistoryStateTraversalIndex(state)).toBe(4);
  });

  it("stores canonical active route evidence for the history entry", () => {
    const state = createHistoryStateWithNavigationMetadata(null, {
      activeRoutePaths: ["/detail-page", "/detail-page", "/dashboard/settings"],
      previousNextUrl: null,
    });

    expect(readHistoryStateActiveRoutePaths(state)).toEqual([
      "/detail-page",
      "/dashboard/settings",
    ]);
  });

  it("rejects malformed active route evidence from history state", () => {
    for (const activeRoutePaths of [
      ["detail-page"],
      ["//other-origin.example/detail-page"],
      ["/detail-page?stale=1"],
      ["/detail-page#stale"],
      ["/detail-page\\stale"],
      ["/detail-page\0stale"],
      // A URL parser drops a tab, so this would name //other-origin.example.
      ["/\t/other-origin.example/detail-page"],
      ["/detail-page", 42],
    ]) {
      expect(
        readHistoryStateActiveRoutePaths({ __vinext_activeRoutePaths: activeRoutePaths }),
      ).toBeNull();
    }
  });

  // Next.js refetches a reused segment at the URL of the route it came from:
  // packages/next/src/client/components/router-reducer/ppr-navigations.ts
  it("records the committed URL on the slots a navigation response rendered", async () => {
    const nextElements = createResolvedElements(
      "route:/v1/p/caf%C3%A9",
      "/",
      null,
      { "slot:info:/": "info", "slot:aside:/": "kept" },
      [AppElementsWire.encodeLayoutId("/")],
      [
        {
          activeRouteId: "route:/v1/p/caf%C3%A9",
          ownerLayoutId: "layout:/",
          slotId: "slot:info:/",
          state: "active",
        },
        {
          activeRouteId: "route:/feed",
          ownerLayoutId: "layout:/",
          refreshPathname: "/feed",
          slotId: "slot:aside:/",
          state: "active",
        },
        { ownerLayoutId: "layout:/", slotId: "slot:modal:/", state: "default" },
      ],
    );
    const pending = await createPendingNavigationCommit({
      currentState: createState(),
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/p/caf%C3%A9?tab=new",
        {},
      ),
      nextElements: Promise.resolve(nextElements),
      operationLane: "navigation",
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      renderId: 1,
      type: "navigate",
    });

    const expected = [
      expect.objectContaining({ slotId: "slot:aside:/", refreshPathname: "/feed" }),
      expect.objectContaining({ slotId: "slot:info:/", refreshPathname: "/p/caf%C3%A9" }),
      expect.not.objectContaining({ refreshPathname: expect.anything() }),
    ];
    expect(pending.action.slotBindings).toEqual(expected);
    expect(AppElementsWire.readMetadata(pending.action.elements).slotBindings).toEqual(expected);
    // The response may be a cached payload, so it keeps no URL of its own.
    expect(
      AppElementsWire.readMetadata(nextElements).slotBindings.find(
        (binding) => binding.slotId === "slot:info:/",
      ),
    ).not.toHaveProperty("refreshPathname");
  });

  it("resolves back, forward, and unknown traversal intent from history state", () => {
    expect(
      resolveHistoryTraversalIntent({
        currentHistoryIndex: 5,
        historyState: { __vinext_historyIndex: 3 },
      }).direction,
    ).toBe("back");
    expect(
      resolveHistoryTraversalIntent({
        currentHistoryIndex: 5,
        historyState: { __vinext_historyIndex: 7 },
      }).direction,
    ).toBe("forward");
    expect(
      resolveHistoryTraversalIntent({
        currentHistoryIndex: 5,
        historyState: {},
      }),
    ).toEqual({
      direction: "unknown",
      historyState: {},
      targetHistoryIndex: null,
    });
    expect(
      resolveHistoryTraversalIntent({
        currentHistoryIndex: null,
        historyState: { __vinext_historyIndex: 7 },
      }),
    ).toEqual({
      direction: "unknown",
      historyState: { __vinext_historyIndex: 7 },
      targetHistoryIndex: 7,
    });
  });

  it("classifies same-url payloads that render another root layout as hard navigations", async () => {
    const currentState = createState({
      rootLayoutTreePath: "/(marketing)",
    });

    const result = await resolveAndClassifyNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      activeNavigationId: 7,
      currentState,
      navigationSnapshot: currentState.navigationSnapshot,
      nextElements: Promise.resolve(createResolvedElements("route:/dashboard", "/(dashboard)")),
      operationLane: "server-action",
      renderId: 3,
      startedNavigationId: 7,
      targetHref: "https://example.com/dashboard?action=same-url",
      type: "navigate",
    });

    expect(result.decision.disposition).toBe("hard-navigate");
    expect(result.pending.routeId).toBe("route:/dashboard");
    expect(result.pending.action.renderId).toBe(3);
    expect(result.trace.entries[0]?.code).toBe(NavigationTraceTransactionCodes.hardNavigate);
    expect(result.trace.entries[1]?.code).toBe(NavigationTraceReasonCodes.rootBoundaryChanged);
    expect(result.trace.entries[1]?.fields.targetHref).toBe(
      "https://example.com/dashboard?action=same-url",
    );
  });

  it("creates navigation trace entries without retaining field ownership", () => {
    const fields = { activeNavigationId: 1 };
    const trace = createNavigationTrace(NavigationTraceReasonCodes.commitCurrent, fields);

    fields.activeNavigationId = 2;

    expect(trace.entries).toEqual([
      {
        code: NavigationTraceReasonCodes.commitCurrent,
        fields: { activeNavigationId: 1 },
      },
    ]);
  });

  it("preserves only planner-approved same-layout ancestors on navigate commits", async () => {
    const rootLayout = React.createElement("div", null, "root layout");
    const dashboardLayout = React.createElement("div", null, "dashboard layout");
    const staleLayout = React.createElement("div", null, "stale layout");
    const stalePage = React.createElement("main", null, "stale page");
    const state = createState({
      bfcacheIds: {
        "layout:/": "0",
        "layout:/dashboard": "_b_1_",
      },
      elements: createResolvedElements(
        "route:/dashboard",
        "/",
        null,
        {
          "layout:/": rootLayout,
          "layout:/dashboard": dashboardLayout,
          "layout:/stale": staleLayout,
          "page:/stale": stalePage,
        },
        ["layout:/", "layout:/dashboard"],
      ),
      layoutIds: ["layout:/", "layout:/dashboard"],
    });

    const nextState = await applyApprovedTestCommit(state, {
      extraEntries: {
        "page:/dashboard/settings": React.createElement("main", null, "settings"),
      },
      layoutIds: ["layout:/", "layout:/dashboard", "layout:/dashboard/settings"],
      rootLayoutTreePath: "/",
      routeId: "route:/dashboard/settings",
    });

    expect(nextState.elements["layout:/"]).toBe(rootLayout);
    expect(nextState.elements["layout:/dashboard"]).toBe(dashboardLayout);
    expect(Object.hasOwn(nextState.elements, "layout:/stale")).toBe(false);
    expect(Object.hasOwn(nextState.elements, "page:/stale")).toBe(false);
    expect(nextState.layoutIds).toEqual([
      "layout:/",
      "layout:/dashboard",
      "layout:/dashboard/settings",
    ]);
  });

  // Ported from Next.js: test/e2e/app-dir/app/index.test.ts
  // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/app/index.test.ts
  it("reuses a matching server template seed when its child state identity changes", async () => {
    const previousTemplate = React.createElement("h1", null, "template seed 1");
    const nextTemplate = React.createElement("h1", null, "template seed 2");
    const templateId = "template:/template/servercomponent";
    const state = createState({
      bfcacheIds: { [templateId]: "_b_1_" },
      elements: createResolvedElements("route:/template/page", "/", null, {
        [APP_BFCACHE_SEGMENT_IDENTITIES_KEY]: {
          [templateId]: '["template","template-graph","root","index"]',
        },
        [templateId]: previousTemplate,
      }),
      routeId: "route:/template/page",
    });

    const nextState = await applyApprovedTestCommit(state, {
      extraEntries: {
        [APP_BFCACHE_SEGMENT_IDENTITIES_KEY]: {
          [templateId]: '["template","template-graph","root","other"]',
        },
        [templateId]: nextTemplate,
        "page:/template/other": React.createElement("main", null, "other"),
      },
      rootLayoutTreePath: "/",
      routeId: "route:/template/other",
    });

    expect(nextState.bfcacheIds[templateId]).not.toBe(state.bfcacheIds[templateId]);
    expect(nextState.elements[templateId]).toBe(previousTemplate);
  });

  // https://github.com/cloudflare/vinext/issues/4387
  it("keeps a reused server template seed's key stable across the next refresh", async () => {
    const templateId = "template:/template";
    const xIdentity = '["template","template-graph","root","x"]';
    const yIdentity = '["template","template-graph","root","y"]';
    const seed = React.createElement("h1", null, "template seed x");
    const state = createState({
      bfcacheIds: { [templateId]: "_b_1_" },
      elements: createResolvedElements("route:/template/x", "/", null, {
        [APP_BFCACHE_SEGMENT_IDENTITIES_KEY]: { [templateId]: xIdentity },
        [templateId]: seed,
      }),
      routeId: "route:/template/x",
    });

    const navigatedState = await applyApprovedTestCommit(state, {
      extraEntries: {
        [APP_BFCACHE_SEGMENT_IDENTITIES_KEY]: { [templateId]: yIdentity },
        [templateId]: React.createElement("h1", null, "template seed y"),
        "page:/template/y": React.createElement("main", null, "y"),
      },
      rootLayoutTreePath: "/",
      routeId: "route:/template/y",
    });

    // The seed survives, but its key follows the destination child segment.
    expect(navigatedState.elements[templateId]).toBe(seed);
    expect(createBfcacheSegmentIdentityMap({ elements: navigatedState.elements })).toEqual({
      [templateId]: yIdentity,
    });

    const refreshedTemplate = React.createElement("h1", null, "refreshed template");
    const refreshedState = await applyApprovedTestCommit(navigatedState, {
      extraEntries: {
        [APP_BFCACHE_SEGMENT_IDENTITIES_KEY]: { [templateId]: yIdentity },
        [templateId]: refreshedTemplate,
        "page:/template/y": React.createElement("main", null, "y"),
      },
      operationLane: "refresh",
      rootLayoutTreePath: "/",
      routeId: "route:/template/y",
    });

    expect(refreshedState.elements[templateId]).toBe(refreshedTemplate);
    expect(refreshedState.bfcacheIds[templateId]).toBe(navigatedState.bfcacheIds[templateId]);
    expect(createBfcacheSegmentIdentityMap({ elements: refreshedState.elements })).toEqual({
      [templateId]: yIdentity,
    });
  });

  it("installs fresh server template output when its own dynamic param changes", async () => {
    const templateId = "template:/template/[section]";
    const previousTemplate = React.createElement("h1", null, "alpha template");
    const nextTemplate = React.createElement("h1", null, "beta template");
    const state = createState({
      elements: createResolvedElements("route:/template/[section]", "/", null, {
        [templateId]: previousTemplate,
      }),
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/template/alpha",
        { section: "alpha" },
      ),
      routeId: "route:/template/[section]",
    });

    const nextState = await applyApprovedTestCommit(state, {
      extraEntries: { [templateId]: nextTemplate },
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/template/beta",
        { section: "beta" },
      ),
      rootLayoutTreePath: "/",
      routeId: "route:/template/[section]",
      targetHref: "https://example.com/template/beta",
    });

    expect(nextState.elements[templateId]).toBe(nextTemplate);
  });

  it("installs fresh same-layout output on refresh commits", async () => {
    const previousLayout = React.createElement("div", null, "previous layout");
    const nextLayout = React.createElement("div", null, "refreshed layout");
    const state = createState({
      bfcacheIds: { "layout:/": "0" },
      elements: createResolvedElements(
        "route:/dashboard",
        "/",
        null,
        { "layout:/": previousLayout },
        ["layout:/"],
      ),
      layoutIds: ["layout:/"],
      routeId: "route:/dashboard",
    });

    const nextState = await applyApprovedTestCommit(state, {
      extraEntries: {
        "layout:/": nextLayout,
        "page:/dashboard": React.createElement("main", null, "dashboard"),
      },
      layoutIds: ["layout:/"],
      operationLane: "refresh",
      rootLayoutTreePath: "/",
      routeId: "route:/dashboard",
    });

    expect(nextState.elements["layout:/"]).toBe(nextLayout);
  });

  it("installs fresh matching layouts for revalidating same-URL server actions", async () => {
    const previousLayout = React.createElement("div", null, "previous layout");
    const nextLayout = React.createElement("div", null, "revalidated layout");
    const initialState = createState({
      bfcacheIds: { "layout:/": "0" },
      elements: createResolvedElements(
        "route:/settings",
        "/",
        null,
        { "layout:/": previousLayout },
        ["layout:/"],
      ),
      layoutIds: ["layout:/"],
      rootLayoutTreePath: "/",
      routeId: "route:/settings",
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
    });
    const { controller, detach, stateRef } = createControllerHarness(initialState);
    stubWindow("https://example.com/settings");

    try {
      await controller.commitSameUrlNavigatePayload(
        Promise.resolve(
          createResolvedElements(
            "route:/settings",
            "/",
            null,
            {
              "layout:/": nextLayout,
              "page:/settings": React.createElement("main", null, "settings"),
            },
            ["layout:/"],
          ),
        ),
        stateRef.current.navigationSnapshot,
        undefined,
        stateRef.current,
        { revalidation: "staticAndDynamic" },
      );

      expect(stateRef.current.activeOperation).toMatchObject({ lane: "refresh" });
      expect(stateRef.current.elements["layout:/"]).toBe(nextLayout);
    } finally {
      detach();
    }
  });

  it("installs fresh dynamic layout output when its bound segment identity changes", async () => {
    const previousLayout = React.createElement("div", null, "hello-world layout");
    const nextLayout = React.createElement("div", null, "getting-started layout");
    const state = createState({
      bfcacheIds: {
        "layout:/": "0",
        "layout:/blog/[slug]": "_b_2_",
      },
      elements: createResolvedElements(
        "route:/blog/[slug]",
        "/",
        null,
        {
          "layout:/": React.createElement("div", null, "root layout"),
          "layout:/blog/[slug]": previousLayout,
          [APP_BFCACHE_SEGMENT_IDENTITIES_KEY]: {
            "layout:/": "/",
            "layout:/blog/[slug]": "/blog/[slug]?slug=hello-world",
          },
        },
        ["layout:/", "layout:/blog/[slug]"],
      ),
      layoutIds: ["layout:/", "layout:/blog/[slug]"],
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/blog/hello-world",
        { slug: "hello-world" },
      ),
      routeId: "route:/blog/[slug]",
    });

    const nextState = await applyApprovedTestCommit(state, {
      extraEntries: {
        "layout:/blog/[slug]": nextLayout,
        "page:/blog/[slug]": React.createElement("main", null, "getting-started"),
        [APP_BFCACHE_SEGMENT_IDENTITIES_KEY]: {
          "layout:/": "/",
          "layout:/blog/[slug]": "/blog/[slug]?slug=getting-started",
          "page:/blog/[slug]": "/blog/[slug]?slug=getting-started",
        },
      },
      layoutIds: ["layout:/", "layout:/blog/[slug]"],
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/blog/getting-started",
        { slug: "getting-started" },
      ),
      rootLayoutTreePath: "/",
      routeId: "route:/blog/[slug]",
      targetHref: "https://example.com/blog/getting-started",
    });

    expect(nextState.elements["layout:/blog/[slug]"]).toBe(nextLayout);
    expect(nextState.bfcacheIds["layout:/blog/[slug]"]).not.toBe("_b_2_");
  });

  it("does not preserve a previous default slot when its dynamic owner identity changes", async () => {
    const layoutId = "layout:/blog/[slug]";
    const slotId = AppElementsWire.encodeSlotId("sidebar", "/blog/[slug]");
    const previousSlot = React.createElement("aside", null, "hello-world sidebar");
    const nextSlot = React.createElement("aside", null, "getting-started sidebar");
    const state = createState({
      bfcacheIds: { [layoutId]: "_b_3_" },
      elements: createResolvedElements(
        "route:/blog/[slug]",
        "/",
        null,
        {
          [layoutId]: React.createElement("div", null, "hello-world layout"),
          [slotId]: previousSlot,
        },
        ["layout:/", layoutId],
        [{ ownerLayoutId: layoutId, slotId, state: "default" }],
      ),
      layoutIds: ["layout:/", layoutId],
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/blog/hello-world",
        { slug: "hello-world" },
      ),
      routeId: "route:/blog/[slug]",
      slotBindings: [{ ownerLayoutId: layoutId, slotId, state: "default" }],
    });

    const nextState = await applyApprovedTestCommit(state, {
      extraEntries: {
        [layoutId]: React.createElement("div", null, "getting-started layout"),
        [slotId]: nextSlot,
      },
      layoutIds: ["layout:/", layoutId],
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/blog/getting-started",
        { slug: "getting-started" },
      ),
      rootLayoutTreePath: "/",
      routeId: "route:/blog/[slug]",
      slotBindings: [{ ownerLayoutId: layoutId, slotId, state: "default" }],
      targetHref: "https://example.com/blog/getting-started",
    });

    expect(nextState.elements[slotId]).toBe(nextSlot);
    expect(nextState.slotBindings).toEqual([{ ownerLayoutId: layoutId, slotId, state: "default" }]);
  });

  it("does not preserve same-layout ancestors when root identity is unknown", async () => {
    const rootLayout = React.createElement("div", null, "root layout");
    const state = createState({
      elements: createResolvedElements("route:/dashboard", "/", null, { "layout:/": rootLayout }, [
        "layout:/",
      ]),
      layoutIds: ["layout:/"],
    });

    const nextState = await applyApprovedTestCommit(state, {
      extraEntries: {
        "page:/legacy": React.createElement("main", null, "legacy"),
      },
      layoutIds: [],
      rootLayoutTreePath: null,
      routeId: "route:/legacy",
    });

    expect(Object.hasOwn(nextState.elements, "layout:/")).toBe(false);
    expect(nextState.layoutIds).toEqual([]);
  });

  it("preserves explicitly skipped retained layouts on approved navigate commits", async () => {
    const rootLayout = React.createElement("div", null, "root layout");
    const currentState = createState({
      bfcacheIds: {
        "layout:/": "0",
      },
      elements: createResolvedElements(
        "route:/dashboard",
        "/",
        null,
        {
          "layout:/": rootLayout,
        },
        ["layout:/"],
      ),
      layoutIds: ["layout:/"],
    });
    const pending = await createPendingNavigationCommit({
      currentState,
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      nextElements: Promise.resolve(
        createResolvedElements(
          "route:/settings",
          "/",
          null,
          {
            [APP_SKIPPED_LAYOUT_IDS_KEY]: ["layout:/"],
            "page:/settings": React.createElement("main", null, "settings"),
          },
          ["layout:/"],
        ),
      ),
      operationLane: "navigation",
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      renderId: 1,
      type: "navigate",
    });
    const approval = approvePendingNavigationCommit({
      activeNavigationId: 1,
      currentState,
      pending,
      routeManifest: null,
      startedNavigationId: 1,
      targetHref: "https://example.com/settings",
    });

    expect(approval.approvedCommit).not.toBeNull();
    if (approval.approvedCommit === null) return;

    expect(approval.decision.preserveElementIds).toEqual(["layout:/"]);

    const nextState = applyApprovedVisibleCommit(currentState, approval.approvedCommit);

    expect(nextState.elements["layout:/"]).toBe(rootLayout);
  });

  // The navigation refetches a whole payload when its state no longer holds a
  // layout the payload left out, so one that still can't be restored loads as
  // a document instead of committing a tree missing that layout.
  it.each([
    {
      name: "the client doesn't hold",
      skipped: ["layout:/", "layout:/stale"],
      layoutIds: ["layout:/", "layout:/stale"],
      identities: undefined,
    },
    {
      name: "changed identity",
      skipped: ["layout:/"],
      layoutIds: ["layout:/"],
      identities: { "layout:/": "other-identity" },
    },
  ])("hard-navigates for a skipped layout with $name", async (testCase) => {
    const currentState = createState({
      bfcacheIds: {
        "layout:/": "0",
      },
      elements: createResolvedElements(
        "route:/dashboard",
        "/",
        null,
        {
          "layout:/": React.createElement("div", null, "root layout"),
        },
        ["layout:/"],
      ),
      layoutIds: ["layout:/"],
    });
    const pending = await createPendingNavigationCommit({
      currentState,
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      nextElements: Promise.resolve(
        createResolvedElements(
          "route:/settings",
          "/",
          null,
          {
            ...(testCase.identities
              ? { [APP_BFCACHE_SEGMENT_IDENTITIES_KEY]: testCase.identities }
              : {}),
            [APP_SKIPPED_LAYOUT_IDS_KEY]: testCase.skipped,
            "page:/settings": React.createElement("main", null, "settings"),
          },
          testCase.layoutIds,
        ),
      ),
      operationLane: "navigation",
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      renderId: 1,
      type: "navigate",
    });
    const approval = approvePendingNavigationCommit({
      activeNavigationId: 1,
      currentState,
      pending,
      routeManifest: null,
      startedNavigationId: 1,
      targetHref: "https://example.com/settings",
    });

    expect(approval.approvedCommit).toBeNull();
    expect(approval.decision.disposition).toBe("hard-navigate");
  });

  it("does not preserve skipped layouts when target bfcache ids mismatch", async () => {
    const rootLayout = React.createElement("div", null, "root layout");
    const currentState = createState({
      bfcacheIds: {
        "layout:/": "0",
      },
      elements: createResolvedElements(
        "route:/dashboard",
        "/",
        null,
        {
          "layout:/": rootLayout,
        },
        ["layout:/"],
      ),
      layoutIds: ["layout:/"],
    });
    const pending = await createPendingNavigationCommit({
      currentState,
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      nextElements: Promise.resolve(
        createResolvedElements(
          "route:/settings",
          "/",
          null,
          {
            [APP_SKIPPED_LAYOUT_IDS_KEY]: ["layout:/"],
            "page:/settings": React.createElement("main", null, "settings"),
          },
          ["layout:/"],
        ),
      ),
      operationLane: "navigation",
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      renderId: 1,
      type: "navigate",
    });
    const approval = approvePendingNavigationCommit({
      activeNavigationId: 1,
      currentState,
      pending,
      routeManifest: null,
      startedNavigationId: 1,
      targetHref: "https://example.com/settings",
    });

    expect(approval.approvedCommit).not.toBeNull();
    if (approval.approvedCommit === null) return;

    const mismatchedCommit = {
      ...approval.approvedCommit,
      action: {
        ...approval.approvedCommit.action,
        bfcacheIds: {
          ...approval.approvedCommit.action.bfcacheIds,
          "layout:/": "_b_stale_",
        },
      },
    };
    const nextState = applyApprovedVisibleCommit(currentState, mismatchedCommit);

    expect(Object.hasOwn(nextState.elements, "layout:/")).toBe(false);
    expect(nextState.elements["page:/settings"]).toBeDefined();
    expect(nextState.bfcacheIds["layout:/"]).toBe("_b_stale_");
  });

  it("does not preserve skipped layouts when current bfcache ids are stale", async () => {
    const rootLayout = React.createElement("div", null, "root layout");
    const currentState = createState({
      bfcacheIds: {
        "layout:/": "_b_4_",
      },
      elements: createResolvedElements(
        "route:/dashboard",
        "/",
        null,
        {
          "layout:/": rootLayout,
        },
        ["layout:/"],
      ),
      layoutIds: ["layout:/"],
    });
    const pending = await createPendingNavigationCommit({
      currentState,
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/settings", {}),
      nextElements: Promise.resolve(
        createResolvedElements(
          "route:/settings",
          "/",
          null,
          {
            [APP_SKIPPED_LAYOUT_IDS_KEY]: ["layout:/"],
            "page:/settings": React.createElement("main", null, "settings"),
          },
          ["layout:/"],
        ),
      ),
      operationLane: "traverse",
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      renderId: 1,
      reuseCurrentBfcacheIds: false,
      type: "traverse",
    });
    const approval = approvePendingNavigationCommit({
      activeNavigationId: 1,
      currentState,
      pending,
      routeManifest: null,
      startedNavigationId: 1,
      targetHref: "https://example.com/settings",
    });

    expect(approval.approvedCommit).not.toBeNull();
    if (approval.approvedCommit === null) return;
    expect(approval.decision.preserveElementIds).toEqual(["layout:/"]);

    const nextState = applyApprovedVisibleCommit(currentState, approval.approvedCommit);

    expect(Object.hasOwn(nextState.elements, "layout:/")).toBe(false);
    expect(nextState.elements["page:/settings"]).toBeDefined();
    expect(nextState.bfcacheIds["layout:/"]).toMatch(/^_b_\d+_$/);
    expect(nextState.bfcacheIds["layout:/"]).not.toBe("_b_4_");
  });

  it("preserves the default parallel slot owned by a skipped slot-owning layout", async () => {
    const rootLayout = React.createElement("div", null, "root layout");
    const dashboardLayout = React.createElement("div", null, "dashboard layout");
    const modalSlot = React.createElement("div", null, "modal");
    const modalSlotId = AppElementsWire.encodeSlotId("modal", "/dashboard");
    const currentModalBinding = {
      ownerLayoutId: "layout:/dashboard",
      slotId: modalSlotId,
      state: "active",
    } satisfies AppElementsSlotBinding;
    const currentState = createState({
      bfcacheIds: {
        "layout:/": "0",
        "layout:/dashboard": "_b_4_",
        [modalSlotId]: "_b_5_",
      },
      elements: createResolvedElements(
        "route:/dashboard",
        "/",
        null,
        {
          "layout:/": rootLayout,
          "layout:/dashboard": dashboardLayout,
          [modalSlotId]: modalSlot,
        },
        ["layout:/", "layout:/dashboard"],
        [currentModalBinding],
      ),
      layoutIds: ["layout:/", "layout:/dashboard"],
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/dashboard", {}),
      routeId: "route:/dashboard",
      slotBindings: [currentModalBinding],
    });
    // Sibling navigation: the server proves layout:/dashboard reusable and omits
    // it from the payload, and the modal slot resolves to its default (no active
    // content) for the target route. In the topology-unknown path the planner
    // preserves neither the layout nor its slot, so the skip merge must restore
    // both — otherwise the retained layout commits with a missing slot.
    const pending = await createPendingNavigationCommit({
      currentState,
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/dashboard/settings",
        {},
      ),
      nextElements: Promise.resolve(
        createResolvedElements(
          "route:/dashboard/settings",
          "/",
          null,
          {
            [APP_SKIPPED_LAYOUT_IDS_KEY]: ["layout:/dashboard"],
            "page:/dashboard/settings": React.createElement("main", null, "settings"),
          },
          ["layout:/", "layout:/dashboard"],
          [
            {
              ownerLayoutId: "layout:/dashboard",
              slotId: modalSlotId,
              state: "default",
            },
          ],
        ),
      ),
      operationLane: "navigation",
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      renderId: 1,
      type: "navigate",
    });
    const approval = approvePendingNavigationCommit({
      activeNavigationId: 1,
      currentState,
      pending,
      routeManifest: null,
      startedNavigationId: 1,
      targetHref: "https://example.com/dashboard/settings",
    });

    expect(approval.approvedCommit).not.toBeNull();
    if (approval.approvedCommit === null) return;
    expect(approval.decision.disposition).toBe("commit");
    if (approval.decision.disposition !== "commit") return;

    expect(approval.decision.preserveElementIds).toContain("layout:/dashboard");
    expect(approval.decision.preservePreviousSlotIds).toContain(modalSlotId);

    const nextState = applyApprovedVisibleCommit(currentState, approval.approvedCommit);
    expect(nextState.elements["layout:/dashboard"]).toBe(dashboardLayout);
    expect(nextState.elements[modalSlotId]).toBe(modalSlot);
    expect(
      AppElementsWire.readMetadata(nextState.elements).bfcacheSegmentIdentities[modalSlotId],
    ).toBe(`test-identity:${modalSlotId}`);
    expect(nextState.bfcacheIds[modalSlotId]).toBe("_b_5_");

    const followingElements = createResolvedElements(
      "route:/dashboard/profile",
      "/",
      null,
      {
        "layout:/": rootLayout,
        "layout:/dashboard": dashboardLayout,
        [modalSlotId]: modalSlot,
        "page:/dashboard/profile": React.createElement("main", null, "profile"),
      },
      ["layout:/", "layout:/dashboard"],
      [currentModalBinding],
    );
    const followingBfcacheIds = createNextBfcacheIdMap({
      current: nextState.bfcacheIds,
      currentElements: nextState.elements,
      elements: followingElements,
    });

    expect(followingBfcacheIds[modalSlotId]).toBe("_b_5_");
  });

  it("clears stale parallel slots on approved traverse commits", async () => {
    const state = createState({
      elements: createResolvedElements("route:/feed", "/", null, {
        "slot:modal:/feed": React.createElement("div", null, "modal"),
      }),
    });

    const nextState = await applyApprovedTestCommit(state, {
      previousNextUrl: null,
      rootLayoutTreePath: "/",
      routeId: "route:/feed",
      type: "traverse",
    });

    expect(Object.hasOwn(nextState.elements, "slot:modal:/feed")).toBe(false);
  });

  it("does not approve mounted parallel slots on approved traverse commits", async () => {
    const feedLayout = React.createElement("div", null, "feed layout");
    const mountedSlot = React.createElement("div", null, "modal");
    const modalSlotBinding = {
      ownerLayoutId: "layout:/feed",
      slotId: "slot:modal:/feed",
      state: "active",
    } satisfies AppElementsSlotBinding;
    const state = createState({
      bfcacheIds: {
        "layout:/": "0",
        "layout:/feed": "_b_4_",
        "slot:modal:/feed": "_b_5_",
      },
      elements: createResolvedElements(
        "route:/feed",
        "/",
        null,
        {
          "layout:/": React.createElement("div", null, "root layout"),
          "layout:/feed": feedLayout,
          "slot:modal:/feed": mountedSlot,
        },
        ["layout:/", "layout:/feed"],
        [modalSlotBinding],
      ),
      layoutIds: ["layout:/", "layout:/feed"],
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/feed", {}),
      routeId: "route:/feed",
      slotBindings: [modalSlotBinding],
    });
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState: state,
      nextElements: Promise.resolve(
        createResolvedElements(
          "route:/feed/comments",
          "/",
          null,
          {
            "page:/feed/comments": React.createElement("main", null, "comments"),
          },
          ["layout:/", "layout:/feed", "layout:/feed/comments"],
          [
            {
              ownerLayoutId: "layout:/feed",
              slotId: "slot:modal:/feed",
              state: "default",
            },
          ],
        ),
      ),
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/feed/comments",
        {},
      ),
      operationLane: "traverse",
      previousNextUrl: null,
      renderId: 1,
      type: "traverse",
    });

    const approval = approvePendingNavigationCommit({
      activeNavigationId: 1,
      currentState: state,
      pending,
      routeManifest: createRouteManifestForPendingCommit(state, pending),
      startedNavigationId: 1,
      targetHref: "https://example.com/feed/comments",
    });

    expect(approval.decision.disposition).toBe("commit");
    if (approval.decision.disposition !== "commit") {
      throw new Error("Expected visible commit approval");
    }
    expect(approval.decision.preserveElementIds).toEqual(["layout:/", "layout:/feed"]);
    expect(approval.decision.preservePreviousSlotIds).toEqual([]);
    if (approval.approvedCommit === null) {
      throw new Error("Expected approved visible commit");
    }

    const nextState = applyApprovedVisibleCommit(state, approval.approvedCommit);
    expect(nextState.elements["layout:/feed"]).toBe(feedLayout);
    expect(Object.hasOwn(nextState.elements, "slot:modal:/feed")).toBe(false);
  });

  it("traverse: preserves bfcacheIds for planner-approved layout elements", async () => {
    const modalSlotId = AppElementsWire.encodeSlotId("modal", "/feed");
    const feedLayout = React.createElement("div", null, "feed layout");
    const modalSlotBinding = {
      ownerLayoutId: "layout:/feed",
      slotId: modalSlotId,
      state: "active",
    } satisfies AppElementsSlotBinding;
    const currentIdentities = {
      "layout:/": "/",
      "layout:/feed": "/feed",
    };
    const nextIdentities = {
      ...currentIdentities,
      "page:/feed/comments": "/feed/comments",
    };
    const state = createState({
      bfcacheIds: {
        "layout:/": "0",
        "layout:/feed": "_b_4_",
        [modalSlotId]: "_b_5_",
      },
      elements: createResolvedElements(
        "route:/feed",
        "/",
        null,
        {
          "layout:/": React.createElement("div", null, "root layout"),
          "layout:/feed": feedLayout,
          [modalSlotId]: React.createElement("div", null, "modal"),
          [APP_BFCACHE_SEGMENT_IDENTITIES_KEY]: currentIdentities,
        },
        ["layout:/", "layout:/feed"],
        [modalSlotBinding],
      ),
      layoutIds: ["layout:/", "layout:/feed"],
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/feed", {}),
      routeId: "route:/feed",
      slotBindings: [modalSlotBinding],
    });
    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState: state,
      nextElements: Promise.resolve(
        createResolvedElements(
          "route:/feed/comments",
          "/",
          null,
          {
            "page:/feed/comments": React.createElement("main", null, "comments"),
            [APP_BFCACHE_SEGMENT_IDENTITIES_KEY]: nextIdentities,
          },
          ["layout:/", "layout:/feed", "layout:/feed/comments"],
          [
            {
              ownerLayoutId: "layout:/feed",
              slotId: modalSlotId,
              state: "default",
            },
          ],
        ),
      ),
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/feed/comments",
        {},
      ),
      operationLane: "traverse",
      previousNextUrl: null,
      renderId: 1,
      type: "traverse",
    });

    const approval = approvePendingNavigationCommit({
      activeNavigationId: 1,
      currentState: state,
      pending,
      routeManifest: createRouteManifestForPendingCommit(state, pending),
      startedNavigationId: 1,
      targetHref: "https://example.com/feed/comments",
    });

    expect(approval.decision.disposition).toBe("commit");
    if (approval.decision.disposition !== "commit") {
      throw new Error("Expected visible commit approval");
    }
    expect(approval.decision.preserveElementIds).toEqual(["layout:/", "layout:/feed"]);
    expect(approval.decision.preservePreviousSlotIds).toEqual([]);
    if (approval.approvedCommit === null) {
      throw new Error("Expected approved visible commit");
    }
    expect(approval.approvedCommit.action.bfcacheIds["layout:/feed"]).toBe("_b_4_");

    // Add a stale slot id to verify the merged element set bounds the map.
    const reducerBfcacheIdProbe = {
      ...approval.approvedCommit.action.bfcacheIds,
      [modalSlotId]: "_b_5_",
    };
    const commitWithoutPreservedLayoutBfcacheId = {
      ...approval.approvedCommit,
      action: {
        ...approval.approvedCommit.action,
        bfcacheIds: reducerBfcacheIdProbe,
      },
    };
    expect(commitWithoutPreservedLayoutBfcacheId.action.bfcacheIds["layout:/feed"]).toBe("_b_4_");
    expect(commitWithoutPreservedLayoutBfcacheId.action.bfcacheIds[modalSlotId]).toBe("_b_5_");

    const nextState = applyApprovedVisibleCommit(state, commitWithoutPreservedLayoutBfcacheId);
    expect(nextState.elements["layout:/feed"]).toBe(feedLayout);
    expect(nextState.bfcacheIds["layout:/"]).toBe("0");
    expect(nextState.bfcacheIds["layout:/feed"]).toBe("_b_4_");
    expect(Object.hasOwn(nextState.elements, modalSlotId)).toBe(false);
    expect(Object.hasOwn(nextState.bfcacheIds, modalSlotId)).toBe(false);
  });

  it("preserves planner-approved default parallel slots on approved navigate commits", async () => {
    const mountedSlot = React.createElement("div", null, "modal");
    const modalSlotBinding = {
      ownerLayoutId: "layout:/feed",
      slotId: "slot:modal:/feed",
      state: "active",
    } satisfies AppElementsSlotBinding;
    const state = createState({
      bfcacheIds: {
        "layout:/": "0",
        "layout:/feed": "_b_4_",
        "slot:modal:/feed": "_b_5_",
      },
      elements: createResolvedElements(
        "route:/feed",
        "/",
        null,
        {
          "layout:/": React.createElement("div", null, "root layout"),
          "layout:/feed": React.createElement("div", null, "feed layout"),
          "slot:modal:/feed": mountedSlot,
        },
        ["layout:/", "layout:/feed"],
        [modalSlotBinding],
      ),
      layoutIds: ["layout:/", "layout:/feed"],
      slotBindings: [modalSlotBinding],
    });

    const nextState = await applyApprovedTestCommit(state, {
      extraEntries: {
        "page:/feed/comments": React.createElement("main", null, "comments"),
      },
      layoutIds: ["layout:/", "layout:/feed", "layout:/feed/comments"],
      rootLayoutTreePath: "/",
      routeId: "route:/feed/comments",
      slotBindings: [
        {
          ownerLayoutId: "layout:/feed",
          slotId: "slot:modal:/feed",
          state: "default",
        },
      ],
    });

    expect(Object.hasOwn(nextState.elements, "slot:modal:/feed")).toBe(true);
    expect(nextState.elements["slot:modal:/feed"]).toBe(mountedSlot);
    expect(nextState.slotBindings).toEqual([modalSlotBinding]);
  });

  it("preserves an active children branch omitted by a nested parallel route payload", async () => {
    const childrenSlotId = AppElementsWire.encodeSlotId("children", "/");
    const childrenSlot = React.createElement("main", null, "underlying page");
    const childrenBinding = {
      activeRouteId: "route:/nested",
      ownerLayoutId: "layout:/",
      slotId: childrenSlotId,
      state: "active",
    } satisfies AppElementsSlotBinding;
    const state = createState({
      bfcacheIds: {
        "layout:/": "0",
        [childrenSlotId]: "_b_5_",
      },
      elements: createResolvedElements(
        "route:/nested",
        "/",
        null,
        {
          "layout:/": React.createElement("div", null, "root layout"),
          [childrenSlotId]: childrenSlot,
        },
        ["layout:/"],
        [childrenBinding],
      ),
      layoutIds: ["layout:/"],
      routeId: "route:/nested",
      slotBindings: [childrenBinding],
    });

    const nextState = await applyApprovedTestCommit(state, {
      extraEntries: {
        "page:/nested/modal": React.createElement("aside", null, "modal"),
      },
      layoutIds: ["layout:/"],
      navigationSnapshot: createClientNavigationRenderSnapshot(
        "https://example.com/nested/modal",
        {},
      ),
      rootLayoutTreePath: "/",
      routeId: "route:/nested/modal",
      slotBindings: [],
      targetHref: "https://example.com/nested/modal",
    });

    expect(nextState.elements[childrenSlotId]).toBe(childrenSlot);
    expect(nextState.slotBindings).toEqual([childrenBinding]);
  });

  it("preserves bfcache ids for planner-approved default parallel slots", async () => {
    const modalSlotId = AppElementsWire.encodeSlotId("modal", "/feed");
    const mountedSlot = React.createElement("div", null, "modal");
    const modalSlotBinding = {
      ownerLayoutId: "layout:/feed",
      slotId: modalSlotId,
      state: "active",
    } satisfies AppElementsSlotBinding;
    const state = createState({
      bfcacheIds: {
        "layout:/": "0",
        "layout:/feed": "_b_4_",
        [modalSlotId]: "_b_5_",
      },
      elements: createResolvedElements(
        "route:/feed",
        "/",
        null,
        {
          "layout:/": React.createElement("div", null, "root layout"),
          "layout:/feed": React.createElement("div", null, "feed layout"),
          [modalSlotId]: mountedSlot,
        },
        ["layout:/", "layout:/feed"],
        [modalSlotBinding],
      ),
      layoutIds: ["layout:/", "layout:/feed"],
      slotBindings: [modalSlotBinding],
    });

    const nextState = await applyApprovedTestCommit(state, {
      extraEntries: {
        "page:/feed/comments": React.createElement("main", null, "comments"),
      },
      layoutIds: ["layout:/", "layout:/feed", "layout:/feed/comments"],
      rootLayoutTreePath: "/",
      routeId: "route:/feed/comments",
      slotBindings: [
        {
          ownerLayoutId: "layout:/feed",
          slotId: modalSlotId,
          state: "default",
        },
      ],
    });

    expect(nextState.elements[modalSlotId]).toBe(mountedSlot);
    expect(nextState.bfcacheIds[modalSlotId]).toBe("_b_5_");
  });

  it("keeps previous slot binding proof when the target marks a preserved slot unmatched", async () => {
    const mountedSlot = React.createElement("div", null, "modal");
    const modalSlotId = "slot:modal:/feed";
    const currentIdentities = {
      "layout:/": "identity:layout:/",
      "layout:/feed": "identity:layout:/feed",
      [modalSlotId]: "identity:modal:active",
    };
    const modalSlotBinding = {
      ownerLayoutId: "layout:/feed",
      slotId: modalSlotId,
      state: "active",
    } satisfies AppElementsSlotBinding;
    const state = createState({
      bfcacheIds: {
        "layout:/": "0",
        "layout:/feed": "_b_4_",
        "slot:modal:/feed": "_b_5_",
      },
      elements: createResolvedElements(
        "route:/feed",
        "/",
        null,
        {
          [APP_BFCACHE_SEGMENT_IDENTITIES_KEY]: currentIdentities,
          "layout:/": React.createElement("div", null, "root layout"),
          "layout:/feed": React.createElement("div", null, "feed layout"),
          [modalSlotId]: mountedSlot,
        },
        ["layout:/", "layout:/feed"],
        [modalSlotBinding],
      ),
      layoutIds: ["layout:/", "layout:/feed"],
      slotBindings: [modalSlotBinding],
    });

    const nextState = await applyApprovedTestCommit(state, {
      extraEntries: {
        [APP_BFCACHE_SEGMENT_IDENTITIES_KEY]: {
          ...currentIdentities,
          [modalSlotId]: "identity:modal:unmatched",
          "page:/feed/comments": "identity:page:/feed/comments",
        },
        "page:/feed/comments": React.createElement("main", null, "comments"),
        [modalSlotId]: UNMATCHED_SLOT,
      },
      layoutIds: ["layout:/", "layout:/feed", "layout:/feed/comments"],
      rootLayoutTreePath: "/",
      routeId: "route:/feed/comments",
      slotBindings: [
        {
          ownerLayoutId: "layout:/feed",
          slotId: modalSlotId,
          state: "unmatched",
        },
      ],
    });

    expect(nextState.elements[modalSlotId]).toBe(mountedSlot);
    expect(
      AppElementsWire.readMetadata(nextState.elements).bfcacheSegmentIdentities[modalSlotId],
    ).toBe("identity:modal:active");
    expect(nextState.bfcacheIds[modalSlotId]).toBe("_b_5_");
    expect(nextState.slotBindings).toEqual([modalSlotBinding]);
  });

  it("remints a preserved slot when its previous payload had no identity proof", async () => {
    const modalSlotId = "slot:modal:/feed";
    const mountedSlot = React.createElement("div", null, "modal");
    const layoutIdentities = {
      "layout:/": "identity:layout:/",
      "layout:/feed": "identity:layout:/feed",
    };
    const modalSlotBinding = {
      ownerLayoutId: "layout:/feed",
      slotId: modalSlotId,
      state: "active",
    } satisfies AppElementsSlotBinding;
    const state = createState({
      bfcacheIds: {
        "layout:/": "0",
        "layout:/feed": "_b_4_",
        [modalSlotId]: "_b_5_",
      },
      elements: createResolvedElements(
        "route:/feed",
        "/",
        null,
        {
          [APP_BFCACHE_SEGMENT_IDENTITIES_KEY]: layoutIdentities,
          "layout:/": React.createElement("div", null, "root layout"),
          "layout:/feed": React.createElement("div", null, "feed layout"),
          [modalSlotId]: mountedSlot,
        },
        ["layout:/", "layout:/feed"],
        [modalSlotBinding],
      ),
      layoutIds: ["layout:/", "layout:/feed"],
      slotBindings: [modalSlotBinding],
    });

    const nextState = await applyApprovedTestCommit(state, {
      extraEntries: {
        [APP_BFCACHE_SEGMENT_IDENTITIES_KEY]: {
          ...layoutIdentities,
          [modalSlotId]: "identity:modal:unmatched",
          "page:/feed/comments": "identity:page:/feed/comments",
        },
        "page:/feed/comments": React.createElement("main", null, "comments"),
        [modalSlotId]: UNMATCHED_SLOT,
      },
      layoutIds: ["layout:/", "layout:/feed", "layout:/feed/comments"],
      rootLayoutTreePath: "/",
      routeId: "route:/feed/comments",
      slotBindings: [
        {
          ownerLayoutId: "layout:/feed",
          slotId: modalSlotId,
          state: "unmatched",
        },
      ],
    });

    expect(nextState.elements[modalSlotId]).toBe(mountedSlot);
    expect(
      AppElementsWire.readMetadata(nextState.elements).bfcacheSegmentIdentities[modalSlotId],
    ).toBeUndefined();
    expect(nextState.bfcacheIds[modalSlotId]).toMatch(/^_b_\d+_$/);
    expect(nextState.bfcacheIds[modalSlotId]).not.toBe("_b_5_");
  });

  it("does not infer default slot preservation from previous wire entries", async () => {
    const state = createState({
      elements: createResolvedElements(
        "route:/feed",
        "/",
        null,
        {
          "layout:/": React.createElement("div", null, "root layout"),
          "layout:/feed": React.createElement("div", null, "feed layout"),
          "slot:modal:/feed": React.createElement("div", null, "modal"),
        },
        ["layout:/", "layout:/feed"],
      ),
      layoutIds: ["layout:/", "layout:/feed"],
    });

    const nextState = await applyApprovedTestCommit(state, {
      extraEntries: {
        "page:/feed/comments": React.createElement("main", null, "comments"),
      },
      layoutIds: ["layout:/", "layout:/feed", "layout:/feed/comments"],
      rootLayoutTreePath: "/",
      routeId: "route:/feed/comments",
      slotBindings: [
        {
          ownerLayoutId: "layout:/feed",
          slotId: "slot:modal:/feed",
          state: "default",
        },
      ],
    });

    expect(Object.hasOwn(nextState.elements, "slot:modal:/feed")).toBe(false);
  });

  it("does not preserve absent parallel slots when their owner layout is not approved", async () => {
    const modalSlotId = AppElementsWire.encodeSlotId("modal", "/feed");
    const state = createState({
      bfcacheIds: {
        "layout:/": "0",
        "layout:/feed": "_b_4_",
        [modalSlotId]: "_b_5_",
      },
      elements: createResolvedElements(
        "route:/feed",
        "/",
        null,
        {
          "layout:/": React.createElement("div", null, "root layout"),
          "layout:/feed": React.createElement("div", null, "feed layout"),
          [modalSlotId]: React.createElement("div", null, "modal"),
        },
        ["layout:/", "layout:/feed"],
      ),
      layoutIds: ["layout:/", "layout:/feed"],
    });

    const nextState = await applyApprovedTestCommit(state, {
      extraEntries: {
        "page:/settings": React.createElement("main", null, "settings"),
      },
      layoutIds: ["layout:/", "layout:/settings"],
      rootLayoutTreePath: "/",
      routeId: "route:/settings",
    });

    expect(Object.hasOwn(nextState.elements, "slot:modal:/feed")).toBe(false);
    expect(Object.hasOwn(nextState.bfcacheIds, modalSlotId)).toBe(false);
  });
});

describe("app browser entry bfcacheId helpers", () => {
  const rootLayoutId = AppElementsWire.encodeLayoutId("/");
  const groupLayoutId = AppElementsWire.encodeLayoutId("/[group]");
  const nestedGroupLayoutId = AppElementsWire.encodeLayoutId(
    "/nextjs-compat/use-router-bfcache-id/[group]",
  );
  const pageX1Id = AppElementsWire.encodePageId("/x/1", null);
  const pageX2Id = AppElementsWire.encodePageId("/x/2", null);
  const pageY1Id = AppElementsWire.encodePageId("/y/1", null);

  function createDefaultBfcacheSegmentIdentities(pageId: string): Record<string, string> {
    return {
      [rootLayoutId]: `identity:${rootLayoutId}`,
      [groupLayoutId]: `identity:${groupLayoutId}`,
      [pageId]: `identity:${pageId}`,
    };
  }

  function createBfcacheElements(
    pageId: string,
    options: {
      graphVersion?: string | null;
      bfcacheSegmentIdentities?: Record<string, string> | null;
    } = {},
  ): AppElements {
    const extraEntries: Record<string, unknown> = {};
    if (options.bfcacheSegmentIdentities !== null) {
      extraEntries[APP_BFCACHE_SEGMENT_IDENTITIES_KEY] =
        options.bfcacheSegmentIdentities ?? createDefaultBfcacheSegmentIdentities(pageId);
    } else {
      extraEntries[APP_BFCACHE_SEGMENT_IDENTITIES_KEY] = undefined;
    }
    if (options.graphVersion !== undefined) {
      extraEntries[APP_ARTIFACT_COMPATIBILITY_KEY] = createArtifactCompatibilityEnvelope({
        graphVersion: options.graphVersion,
      });
    }

    return createResolvedElements(
      `route:${pageId.slice("page:".length)}`,
      "/",
      null,
      {
        [rootLayoutId]: React.createElement("div", null),
        [groupLayoutId]: React.createElement("div", null),
        [pageId]: React.createElement("main", null),
        ...extraEntries,
      },
      [rootLayoutId, groupLayoutId],
    );
  }

  it("initializes every visible segment with the hydration placeholder", () => {
    expect(createInitialBfcacheIdMap(createBfcacheElements(pageX1Id))).toEqual({
      [rootLayoutId]: "0",
      [groupLayoutId]: "0",
      [pageX1Id]: "0",
    });
  });

  it("builds initial bfcache maps from shared App Elements metadata", () => {
    const elements = createBfcacheElements(pageX1Id);
    const metadata = AppElementsWire.readMetadata(elements);
    const maps = createInitialBfcacheMaps({
      elements,
      metadata,
    });

    expect(maps.bfcacheIds).toEqual(createInitialBfcacheIdMap(elements));
    expect(maps.identities).toEqual(
      createBfcacheSegmentIdentityMap({
        elements,
      }),
    );
  });

  it("writes only history-readable bfcache segment ids", () => {
    const routeId = AppElementsWire.encodeRouteId("/x/1", null);
    const elements = createResolvedElements(routeId, "/", null, {
      [routeId]: React.createElement("main", null),
      [rootLayoutId]: React.createElement("div", null),
      [pageX1Id]: React.createElement("main", null),
    });
    const metadata = AppElementsWire.readMetadata(elements);
    const maps = createInitialBfcacheMaps({
      elements,
      metadata,
    });
    const state = createHistoryStateWithNavigationMetadata(null, {
      bfcacheIds: maps.bfcacheIds,
      bfcacheVersion: 1,
      previousNextUrl: null,
    });

    expect(maps.bfcacheIds).toEqual({
      [rootLayoutId]: "0",
      [pageX1Id]: "0",
    });
    expect(readHistoryStateBfcacheIds(state)).toEqual(maps.bfcacheIds);
  });

  it("preserves segment ids when carried BFCache identities match", () => {
    const dynamicPageId = AppElementsWire.encodePageId("/page/[n]", null);
    const bfcacheSegmentIdentities = {
      [rootLayoutId]: "identity:root:page-1",
      [groupLayoutId]: "identity:group:page-1",
      [dynamicPageId]: "identity:page-1",
    };
    const next = createNextBfcacheIdMap({
      current: {
        [rootLayoutId]: "0",
        [groupLayoutId]: "_b_4_",
        [dynamicPageId]: "_b_5_",
      },
      currentElements: createBfcacheElements(dynamicPageId, { bfcacheSegmentIdentities }),
      elements: createBfcacheElements(dynamicPageId, { bfcacheSegmentIdentities }),
    });

    expect(next[dynamicPageId]).toBe("_b_5_");
  });

  it("mints fresh segment ids when carried BFCache identities are absent", () => {
    const dynamicPageId = AppElementsWire.encodePageId("/page/[n]", null);
    const next = createNextBfcacheIdMap({
      current: {
        [rootLayoutId]: "0",
        [groupLayoutId]: "_b_4_",
        [dynamicPageId]: "_b_5_",
      },
      currentElements: createBfcacheElements(dynamicPageId, { bfcacheSegmentIdentities: null }),
      elements: createBfcacheElements(dynamicPageId, { bfcacheSegmentIdentities: null }),
    });

    expect(next[rootLayoutId]).toMatch(/^_b_\d+_$/);
    expect(next[rootLayoutId]).not.toBe("0");
    expect(next[groupLayoutId]).toMatch(/^_b_\d+_$/);
    expect(next[groupLayoutId]).not.toBe("_b_4_");
    expect(next[dynamicPageId]).toMatch(/^_b_\d+_$/);
    expect(next[dynamicPageId]).not.toBe("_b_5_");
  });

  it("does not restore history ids without destination identity proof", () => {
    const dynamicPageId = AppElementsWire.encodePageId("/page/[n]", null);
    const next = createNextBfcacheIdMap({
      current: { [dynamicPageId]: "_b_5_" },
      currentElements: createBfcacheElements(dynamicPageId),
      elements: createBfcacheElements(dynamicPageId, { bfcacheSegmentIdentities: null }),
      restored: { [dynamicPageId]: "_b_9_" },
    });

    expect(next[dynamicPageId]).toMatch(/^_b_\d+_$/);
    expect(next[dynamicPageId]).not.toBe("_b_9_");
  });

  it("mints a fresh segment id when a carried BFCache identity changes", () => {
    const dynamicPageId = AppElementsWire.encodePageId("/page/[n]", null);
    const currentIdentities = {
      [rootLayoutId]: "identity:root:page-1",
      [groupLayoutId]: "identity:group:page-1",
      [dynamicPageId]: "identity:page-1",
    };
    const nextIdentities = {
      [rootLayoutId]: "identity:root:page-1",
      [groupLayoutId]: "identity:group:page-1",
      [dynamicPageId]: "identity:page-2",
    };
    const next = createNextBfcacheIdMap({
      current: {
        [rootLayoutId]: "0",
        [groupLayoutId]: "_b_4_",
        [dynamicPageId]: "_b_5_",
      },
      currentElements: createBfcacheElements(dynamicPageId, {
        bfcacheSegmentIdentities: currentIdentities,
      }),
      elements: createBfcacheElements(dynamicPageId, {
        bfcacheSegmentIdentities: nextIdentities,
      }),
    });

    expect(next[groupLayoutId]).toBe("_b_4_");
    expect(next[dynamicPageId]).toMatch(/^_b_\d+_$/);
    expect(next[dynamicPageId]).not.toBe("_b_5_");
  });

  it("preserves segment ids when only unrelated artifact metadata changes", () => {
    const dynamicPageId = AppElementsWire.encodePageId("/page/[n]", null);
    const bfcacheSegmentIdentities = {
      [rootLayoutId]: "identity:root:page-1",
      [groupLayoutId]: "identity:group:page-1",
      [dynamicPageId]: "identity:page-1",
    };
    const next = createNextBfcacheIdMap({
      current: {
        [rootLayoutId]: "0",
        [groupLayoutId]: "_b_4_",
        [dynamicPageId]: "_b_5_",
      },
      currentElements: createBfcacheElements(dynamicPageId, {
        graphVersion: "graph:one",
        bfcacheSegmentIdentities,
      }),
      elements: createBfcacheElements(dynamicPageId, {
        graphVersion: "graph:two",
        bfcacheSegmentIdentities,
      }),
    });

    expect(next[rootLayoutId]).toBe("0");
    expect(next[groupLayoutId]).toBe("_b_4_");
    expect(next[dynamicPageId]).toBe("_b_5_");
  });

  it("does not seed hydration bfcache ids from previously minted ids", () => {
    // Next generates the public "_b_0_" hydration sentinel from an internal
    // zero cache node on both SSR and initial client hydration. Minted ids
    // (and persisted history maps) are restored only for explicit back/forward
    // traversals, never folded into the initial map.
    //
    // Mint real "_b_N_" ids for these segments first, then prove that building
    // the initial map for the same elements ignores them and resets every
    // segment to the raw "0" hydration sentinel. This would fail if
    // createInitialBfcacheIdMap ever started seeding from prior/minted state.
    const minted = createNextBfcacheIdMap({
      current: {
        [rootLayoutId]: "0",
        [groupLayoutId]: "_b_4_",
        [pageX2Id]: "_b_5_",
      },
      currentElements: createBfcacheElements(pageX2Id),
      elements: createBfcacheElements(pageX1Id),
    });
    expect(minted[pageX1Id]).toMatch(/^_b_\d+_$/);

    const initial = createInitialBfcacheIdMap(createBfcacheElements(pageX1Id));
    expect(initial).toEqual({
      [rootLayoutId]: "0",
      [groupLayoutId]: "0",
      [pageX1Id]: "0",
    });
    // No segment carries a minted "_b_N_" id into the initial map.
    expect(Object.values(initial).every((value) => value === "0")).toBe(true);
  });

  it("preserves shared segment ids and mints ids for fresh segments", () => {
    const current = {
      [rootLayoutId]: "0",
      [groupLayoutId]: "_b_4_",
      [pageX1Id]: "_b_5_",
    };

    const next = createNextBfcacheIdMap({
      current,
      currentElements: createBfcacheElements(pageX1Id),
      elements: createBfcacheElements(pageX2Id),
    });

    expect(next[rootLayoutId]).toBe("0");
    expect(next[groupLayoutId]).toBe("_b_4_");
    expect(next[pageX1Id]).toBeUndefined();
    expect(next[pageX2Id]).toMatch(/^_b_\d+_$/);
    expect(next[pageX2Id]).not.toBe("_b_5_");
  });

  it("mints a fresh layout id when its carried identity changes", () => {
    const current = {
      [rootLayoutId]: "0",
      [groupLayoutId]: "_b_4_",
      [pageX1Id]: "_b_5_",
    };

    const next = createNextBfcacheIdMap({
      current,
      currentElements: createBfcacheElements(pageX1Id, {
        bfcacheSegmentIdentities: {
          [rootLayoutId]: "identity:root",
          [groupLayoutId]: "identity:group:x",
          [pageX1Id]: "identity:page:x",
        },
      }),
      elements: createBfcacheElements(pageY1Id, {
        bfcacheSegmentIdentities: {
          [rootLayoutId]: "identity:root",
          [groupLayoutId]: "identity:group:y",
          [pageY1Id]: "identity:page:y",
        },
      }),
    });

    expect(next[rootLayoutId]).toBe("0");
    expect(next[groupLayoutId]).toMatch(/^_b_\d+_$/);
    expect(next[groupLayoutId]).not.toBe("_b_4_");
  });

  it("mints a fresh nested layout id when a dynamic layout segment changes", () => {
    const current = {
      [rootLayoutId]: "0",
      [nestedGroupLayoutId]: "0",
      [pageX1Id]: "0",
    };

    const next = createNextBfcacheIdMap({
      current,
      currentElements: createResolvedElements(
        "route:/nextjs-compat/use-router-bfcache-id/x/1",
        "/",
        null,
        {
          [pageX1Id]: React.createElement("main", null),
          [APP_BFCACHE_SEGMENT_IDENTITIES_KEY]: {
            [rootLayoutId]: "identity:root:x",
            [nestedGroupLayoutId]: "identity:nested-layout:x",
            [pageX1Id]: "identity:page:x",
          },
        },
        [rootLayoutId, nestedGroupLayoutId],
      ),
      elements: createResolvedElements(
        "route:/nextjs-compat/use-router-bfcache-id/y/1",
        "/",
        null,
        {
          [pageY1Id]: React.createElement("main", null),
          [APP_BFCACHE_SEGMENT_IDENTITIES_KEY]: {
            [rootLayoutId]: "identity:root:y",
            [nestedGroupLayoutId]: "identity:nested-layout:y",
            [pageY1Id]: "identity:page:y",
          },
        },
        [rootLayoutId, nestedGroupLayoutId],
      ),
    });

    expect(next[nestedGroupLayoutId]).toMatch(/^_b_\d+_$/);
    expect(next[nestedGroupLayoutId]).not.toBe("0");
  });

  it("serializes and restores bfcache ids through history state", () => {
    const state = createHistoryStateWithNavigationMetadata(
      { __vinext_scrollY: 120 },
      {
        bfcacheIds: { [pageX1Id]: "_b_9_" },
        bfcacheVersion: 3,
        previousNextUrl: "/feed",
      },
    );

    expect(state).toEqual({
      __vinext_bfcacheIds: { [pageX1Id]: "_b_9_" },
      __vinext_bfcacheVersion: 3,
      __vinext_previousNextUrl: "/feed",
      __vinext_scrollY: 120,
    });
    expect(readHistoryStateBfcacheIds(state)).toEqual({ [pageX1Id]: "_b_9_" });
    expect(readHistoryStateBfcacheVersion(state)).toBe(3);
  });

  it("drops bfcache version metadata when bfcache ids are cleared", () => {
    const state = createHistoryStateWithNavigationMetadata(
      {
        __vinext_bfcacheIds: { [pageX1Id]: "_b_9_" },
        __vinext_bfcacheVersion: 3,
        custom: "preserve",
      },
      {
        bfcacheIds: {},
        bfcacheVersion: 4,
        previousNextUrl: "/feed",
      },
    );

    expect(state).toEqual({
      __vinext_previousNextUrl: "/feed",
      custom: "preserve",
    });
    expect(readHistoryStateBfcacheIds(state)).toBeNull();
    expect(readHistoryStateBfcacheVersion(state)).toBeNull();
  });

  it("treats a matching stored bfcache version as current", () => {
    const state = createHistoryStateWithNavigationMetadata(null, {
      bfcacheIds: { [pageX1Id]: "_b_9_" },
      bfcacheVersion: 3,
      previousNextUrl: null,
    });

    expect(isHistoryStateBfcacheVersionCurrent(state, 3)).toBe(true);
    expect(isHistoryStateBfcacheVersionCurrent(state, 4)).toBe(false);
  });

  it("rejects a missing bfcache version even when the current version is 0", () => {
    // Regression guard: a history entry carrying bfcache ids but no version key
    // (older build / external pushState) must NOT pass the document-scoped gate
    // on a fresh document whose current version is 0. Coercing the missing
    // version to 0 would let stale ids be restored across documents.
    const unversioned = { __vinext_bfcacheIds: { [pageX1Id]: "_b_9_" } };

    expect(readHistoryStateBfcacheVersion(unversioned)).toBeNull();
    expect(isHistoryStateBfcacheVersionCurrent(unversioned, 0)).toBe(false);
    expect(isHistoryStateBfcacheVersionCurrent(null, 0)).toBe(false);
  });

  it("restores matching history snapshots and evicts the oldest entry", () => {
    const cache = new HistoryStateSnapshotCache<string>({ maxEntries: 2 });
    const entry1 = createHistoryStateWithNavigationMetadata(null, {
      previousNextUrl: null,
      traversalIndex: 1,
    });
    const entry2 = createHistoryStateWithNavigationMetadata(null, {
      previousNextUrl: null,
      traversalIndex: 2,
    });
    const entry3 = createHistoryStateWithNavigationMetadata(null, {
      previousNextUrl: null,
      traversalIndex: 3,
    });

    cache.remember({ bfcacheVersion: 7, historyIndex: 1, state: "one" });
    cache.remember({ bfcacheVersion: 7, historyIndex: 2, state: "two" });
    cache.remember({ bfcacheVersion: 7, historyIndex: 3, state: "three" });

    expect(
      cache.resolveRestore({
        currentBfcacheVersion: 7,
        guarded: false,
        historyState: entry1,
      }),
    ).toEqual({
      kind: "skip",
      reason: "missing-snapshot",
      targetHistoryIndex: 1,
    });
    expect(
      cache.resolveRestore({
        currentBfcacheVersion: 7,
        guarded: false,
        historyState: entry2,
      }),
    ).toEqual({
      kind: "restore",
      state: "two",
      targetHistoryIndex: 2,
    });
    expect(
      cache.resolveRestore({
        currentBfcacheVersion: 7,
        guarded: false,
        historyState: entry3,
      }),
    ).toEqual({
      kind: "restore",
      state: "three",
      targetHistoryIndex: 3,
    });
  });

  it("suppresses history snapshot restore while cache invalidation is guarded", () => {
    const cache = new HistoryStateSnapshotCache<string>({ maxEntries: 2 });
    const entry = createHistoryStateWithNavigationMetadata(null, {
      previousNextUrl: null,
      traversalIndex: 2,
    });

    cache.remember({ bfcacheVersion: 7, historyIndex: 2, state: "two" });

    expect(
      cache.resolveRestore({
        currentBfcacheVersion: 7,
        guarded: true,
        historyState: entry,
      }),
    ).toEqual({
      kind: "skip",
      reason: "guarded",
      targetHistoryIndex: 2,
    });
    expect(
      cache.resolveRestore({
        currentBfcacheVersion: 7,
        guarded: false,
        historyState: entry,
      }),
    ).toEqual({
      kind: "restore",
      state: "two",
      targetHistoryIndex: 2,
    });
  });

  it("deletes stale history snapshots when the bfcache epoch changes", () => {
    const cache = new HistoryStateSnapshotCache<string>({ maxEntries: 2 });
    const entry = createHistoryStateWithNavigationMetadata(null, {
      previousNextUrl: null,
      traversalIndex: 2,
    });

    cache.remember({ bfcacheVersion: 7, historyIndex: 2, state: "two" });

    expect(
      cache.resolveRestore({
        currentBfcacheVersion: 8,
        guarded: false,
        historyState: entry,
      }),
    ).toEqual({
      kind: "skip",
      reason: "stale-bfcache-version",
      targetHistoryIndex: 2,
    });
    expect(
      cache.resolveRestore({
        currentBfcacheVersion: 7,
        guarded: false,
        historyState: entry,
      }),
    ).toEqual({
      kind: "skip",
      reason: "missing-snapshot",
      targetHistoryIndex: 2,
    });
  });

  it("initializes restorable client state with a fresh document bfcache epoch", () => {
    const initialState = createHistoryStateWithNavigationMetadata(null, {
      bfcacheIds: { [pageX1Id]: "_b_9_" },
      bfcacheVersion: 3,
      previousNextUrl: null,
    });
    const controller = new RestorableClientStateController<string>({
      initialHistoryState: initialState,
      maxHistoryStateSnapshots: 2,
    });

    expect(controller.currentBfcacheVersion).toBe(4);
    expect(controller.readCurrentBfcacheVersionHistoryIds(initialState)).toBeNull();

    const currentState = createHistoryStateWithNavigationMetadata(null, {
      bfcacheIds: { [pageX1Id]: "_b_10_" },
      bfcacheVersion: controller.currentBfcacheVersion,
      previousNextUrl: null,
    });
    expect(controller.readCurrentBfcacheVersionHistoryIds(currentState)).toEqual({
      [pageX1Id]: "_b_10_",
    });
  });

  it("keeps bfcache ids and history snapshots behind the same restorable client state guard", () => {
    const controller = new RestorableClientStateController<string>({
      initialHistoryState: null,
      maxHistoryStateSnapshots: 2,
    });
    const entry = createHistoryStateWithNavigationMetadata(null, {
      bfcacheIds: { [pageX1Id]: "_b_9_" },
      bfcacheVersion: controller.currentBfcacheVersion,
      previousNextUrl: null,
      traversalIndex: 2,
    });

    controller.rememberHistoryStateSnapshot({ historyIndex: 2, state: "two" });
    const release = controller.beginCacheInvalidationGuard();

    expect(controller.readCurrentBfcacheVersionHistoryIds(entry)).toBeNull();
    expect(controller.resolveHistoryStateSnapshotRestore(entry)).toEqual({
      kind: "skip",
      reason: "guarded",
      targetHistoryIndex: 2,
    });

    release();

    expect(controller.readCurrentBfcacheVersionHistoryIds(entry)).toEqual({
      [pageX1Id]: "_b_9_",
    });
    expect(controller.resolveHistoryStateSnapshotRestore(entry)).toEqual({
      kind: "restore",
      state: "two",
      targetHistoryIndex: 2,
    });
  });

  it("keeps restorable client state guarded until nested guards are released", () => {
    const controller = new RestorableClientStateController<string>({
      initialHistoryState: null,
      maxHistoryStateSnapshots: 2,
    });
    const entry = createHistoryStateWithNavigationMetadata(null, {
      bfcacheIds: { [pageX1Id]: "_b_9_" },
      bfcacheVersion: controller.currentBfcacheVersion,
      previousNextUrl: null,
      traversalIndex: 2,
    });

    controller.rememberHistoryStateSnapshot({ historyIndex: 2, state: "two" });
    const releaseOuter = controller.beginCacheInvalidationGuard();
    const releaseInner = controller.beginCacheInvalidationGuard();

    releaseOuter();
    releaseOuter();

    expect(controller.readCurrentBfcacheVersionHistoryIds(entry)).toBeNull();
    expect(controller.resolveHistoryStateSnapshotRestore(entry)).toEqual({
      kind: "skip",
      reason: "guarded",
      targetHistoryIndex: 2,
    });

    releaseInner();
    releaseInner();

    expect(controller.readCurrentBfcacheVersionHistoryIds(entry)).toEqual({
      [pageX1Id]: "_b_9_",
    });
    expect(controller.resolveHistoryStateSnapshotRestore(entry)).toEqual({
      kind: "restore",
      state: "two",
      targetHistoryIndex: 2,
    });
  });

  it("invalidates bfcache ids and history snapshots through one restorable client state epoch", () => {
    const controller = new RestorableClientStateController<string>({
      initialHistoryState: null,
      maxHistoryStateSnapshots: 2,
    });
    const entry = createHistoryStateWithNavigationMetadata(null, {
      bfcacheIds: { [pageX1Id]: "_b_9_" },
      bfcacheVersion: controller.currentBfcacheVersion,
      previousNextUrl: null,
      traversalIndex: 2,
    });

    controller.rememberHistoryStateSnapshot({ historyIndex: 2, state: "two" });
    controller.invalidateClientState();

    expect(controller.readCurrentBfcacheVersionHistoryIds(entry)).toBeNull();
    expect(controller.resolveHistoryStateSnapshotRestore(entry)).toEqual({
      kind: "skip",
      reason: "missing-snapshot",
      targetHistoryIndex: 2,
    });
  });

  it("uses restored history bfcache ids for traversal commits", async () => {
    const currentState = createState({
      bfcacheIds: {
        [rootLayoutId]: "0",
        [groupLayoutId]: "_b_4_",
        [pageX2Id]: "_b_8_",
      },
      elements: createBfcacheElements(pageX2Id),
      layoutIds: [rootLayoutId, groupLayoutId],
      routeId: "route:/x/2",
    });

    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState,
      nextElements: Promise.resolve(createBfcacheElements(pageX1Id)),
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/x/1", {}),
      operationLane: "traverse",
      renderId: 1,
      restoredBfcacheIds: {
        [rootLayoutId]: "0",
        [groupLayoutId]: "_b_4_",
        [pageX1Id]: "_b_5_",
      },
      type: "traverse",
    });

    expect(pending.action.bfcacheIds[pageX1Id]).toBe("_b_5_");
  });

  it("mints redirected traverse target ids after restored ids are cleared", async () => {
    const currentState = createState({
      bfcacheIds: {
        [rootLayoutId]: "0",
        [groupLayoutId]: "0",
        [pageX1Id]: "_b_4_",
      },
      elements: createBfcacheElements(pageX1Id),
      layoutIds: [rootLayoutId, groupLayoutId],
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/x/1", {}),
      routeId: "route:/x/1",
    });

    const pending = await createPendingNavigationCommit({
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      currentState,
      nextElements: Promise.resolve(
        createBfcacheElements(pageY1Id, {
          bfcacheSegmentIdentities: {
            [rootLayoutId]: `identity:${rootLayoutId}`,
            [groupLayoutId]: "identity:group:y",
            [pageY1Id]: "identity:page:y",
          },
        }),
      ),
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/y/1", {}),
      operationLane: "navigation",
      renderId: 1,
      // navigateRsc clears the source entry's restored ids before committing a
      // redirected traverse target, otherwise restored ids would win over fresh
      // ids for changed dynamic segments.
      restoredBfcacheIds: null,
      type: "traverse",
    });

    expect(pending.action.bfcacheIds[rootLayoutId]).toBe("0");
    expect(pending.action.bfcacheIds[groupLayoutId]).toMatch(/^_b_\d+_$/);
    expect(pending.action.bfcacheIds[groupLayoutId]).not.toBe("0");
  });

  it("keeps future minted bfcache ids ahead of restored history state ids", () => {
    const next = createNextBfcacheIdMap({
      current: createInitialBfcacheIdMap(createBfcacheElements(pageX1Id)),
      currentElements: createBfcacheElements(pageX1Id),
      elements: createBfcacheElements(pageX2Id),
      restored: {
        [pageX1Id]: "_b_900000_",
      },
    });

    const freshIdNumber = Number(/^_b_(\d+)_$/.exec(next[pageX2Id] ?? "")?.[1]);
    expect(freshIdNumber).toBeGreaterThan(900000);
  });
});

describe("createPopstateRestoreHandler", () => {
  it("commits copied external entries without navigation while they share the visible tree", () => {
    expect(
      shouldCommitPopstateUrlWithoutNavigation({
        historyState: {
          __vinext_externalHistoryState: true,
          __vinext_historyIndex: 4,
        },
        isCurrentExternalHistoryTree: true,
        isSameAppRouteTarget: false,
      }),
    ).toBe(true);

    expect(
      shouldCommitPopstateUrlWithoutNavigation({
        historyState: {
          __vinext_externalHistoryState: true,
          __vinext_historyIndex: 4,
        },
        isCurrentExternalHistoryTree: false,
        isSameAppRouteTarget: false,
      }),
    ).toBe(false);

    expect(
      shouldCommitPopstateUrlWithoutNavigation({
        historyState: {
          __vinext_externalHistoryState: true,
          __vinext_historyIndex: 4,
        },
        isCurrentExternalHistoryTree: false,
        isSameAppRouteTarget: true,
      }),
    ).toBe(false);
  });

  it("keeps same-route hash traversals on the no-navigation path", () => {
    expect(
      shouldCommitPopstateUrlWithoutNavigation({
        historyState: { __vinext_historyIndex: 4 },
        isCurrentExternalHistoryTree: false,
        isSameAppRouteTarget: true,
      }),
    ).toBe(true);
  });

  it("guards synchronous popstate scroll retry to the active navigation", () => {
    const scrollState = { __vinext_scrollY: 10 };
    let activeNavigationId = 3;
    let consumedNavigationId: number | null = null;
    let shouldContinue: (() => boolean) | undefined;

    restoreSynchronousPopstateScrollPosition(
      {
        getActiveNavigationId: () => activeNavigationId,
        isCurrentNavigation: (navId) => navId === activeNavigationId,
        markScrollRestoreConsumed: (navId) => {
          consumedNavigationId = navId;
        },
        restorePopstateScrollPosition: (state, options) => {
          expect(state).toBe(scrollState);
          shouldContinue = options?.shouldContinue;
        },
      },
      scrollState,
    );

    expect(consumedNavigationId).toBe(3);
    expect(shouldContinue?.()).toBe(true);

    activeNavigationId = 4;
    expect(shouldContinue?.()).toBe(false);
  });

  it("restores scroll only after the latest popstate navigation commits", async () => {
    const restoreCalls: unknown[] = [];
    const firstNavigation = createDeferred();
    const secondNavigation = createDeferred();
    let popstateCalls = 0;
    const popstate = vi.fn(() => {
      popstateCalls += 1;
      if (popstateCalls === 1) {
        return firstNavigation.promise;
      }
      return secondNavigation.promise;
    });
    let activeNavigationId = 0;

    stubWindow("https://example.com/feed");
    window.__VINEXT_RSC_PENDING__ = null;

    const handler = createPopstateRestoreHandler({
      getActiveNavigationId: () => activeNavigationId,
      getNavigate: () => {
        activeNavigationId += 1;
        return () => popstate();
      },
      getPendingNavigation: () => window.__VINEXT_RSC_PENDING__,
      isCurrentNavigation: (navId) => navId === activeNavigationId,
      notifyAppRouterTransitionStart: () => {},
      restorePopstateScrollPosition: (scrollState) => {
        restoreCalls.push(scrollState);
      },
      setPendingNavigation: (pendingNavigation) => {
        window.__VINEXT_RSC_PENDING__ = pendingNavigation;
      },
      shouldSkipScrollRestore: () => false,
    });

    handler({ state: { __vinext_scrollY: 10 } } as PopStateEvent);
    handler({ state: { __vinext_scrollY: 20 } } as PopStateEvent);

    expect(window.__VINEXT_RSC_PENDING__).toBe(secondNavigation.promise);

    secondNavigation.resolve();
    await secondNavigation.promise;
    await Promise.resolve();

    expect(restoreCalls).toEqual([{ __vinext_scrollY: 20 }]);
    expect(window.__VINEXT_RSC_PENDING__).toBeNull();

    firstNavigation.resolve();
    await firstNavigation.promise;
    await Promise.resolve();

    expect(restoreCalls).toEqual([{ __vinext_scrollY: 20 }]);
    expect(window.__VINEXT_RSC_PENDING__).toBeNull();
  });

  it("clears __VINEXT_RSC_PENDING__ when a stale popstate navigation settles", async () => {
    const restoreCalls: unknown[] = [];
    const navigation = createDeferred();
    let activeNavigationId = 1;

    stubWindow("https://example.com/feed");
    window.__VINEXT_RSC_PENDING__ = null;

    const handler = createPopstateRestoreHandler({
      getActiveNavigationId: () => activeNavigationId,
      getNavigate: () => {
        activeNavigationId = 1;
        return () => navigation.promise;
      },
      getPendingNavigation: () => window.__VINEXT_RSC_PENDING__,
      isCurrentNavigation: (navId) => navId === activeNavigationId,
      notifyAppRouterTransitionStart: () => {},
      restorePopstateScrollPosition: (scrollState) => {
        restoreCalls.push(scrollState);
      },
      setPendingNavigation: (pendingNavigation) => {
        window.__VINEXT_RSC_PENDING__ = pendingNavigation;
      },
      shouldSkipScrollRestore: () => false,
    });

    handler({ state: { __vinext_scrollY: 10 } } as PopStateEvent);
    expect(window.__VINEXT_RSC_PENDING__).toBe(navigation.promise);

    activeNavigationId = 2;
    navigation.resolve();
    await navigation.promise;
    await Promise.resolve();

    expect(restoreCalls).toEqual([]);
    expect(window.__VINEXT_RSC_PENDING__).toBeNull();
  });

  it("does not reapply delayed scroll after synchronous popstate restore consumed it", async () => {
    const restoreCalls: unknown[] = [];
    const navigation = createDeferred();
    let activeNavigationId = 0;
    let synchronouslyRestoredNavigationId: number | null = null;

    stubWindow("https://example.com/feed");
    window.__VINEXT_RSC_PENDING__ = null;

    const handler = createPopstateRestoreHandler({
      getActiveNavigationId: () => activeNavigationId,
      getNavigate: () => {
        activeNavigationId += 1;
        return () => navigation.promise;
      },
      getPendingNavigation: () => window.__VINEXT_RSC_PENDING__,
      isCurrentNavigation: (navId) => navId === activeNavigationId,
      notifyAppRouterTransitionStart: () => {},
      restorePopstateScrollPosition: (scrollState) => {
        restoreCalls.push(scrollState);
      },
      setPendingNavigation: (pendingNavigation) => {
        window.__VINEXT_RSC_PENDING__ = pendingNavigation;
      },
      shouldSkipScrollRestore: (navId) => synchronouslyRestoredNavigationId === navId,
    });

    handler({ state: { __vinext_scrollY: 10 } } as PopStateEvent);
    synchronouslyRestoredNavigationId = activeNavigationId;
    restoreCalls.push({ __vinext_scrollY: 10, source: "sync" });

    await Promise.resolve();
    navigation.resolve();
    await navigation.promise;
    await Promise.resolve();

    expect(restoreCalls).toEqual([{ __vinext_scrollY: 10, source: "sync" }]);
    expect(window.__VINEXT_RSC_PENDING__).toBeNull();
  });
});

describe("app browser RSC redirect lifecycle", () => {
  it("blocks dangerous streamed redirects before browser navigation", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(
      blockDangerousStreamedRscRedirect(
        response,
        "javascript:window.location.assign('/nextjs-compat/javascript-urls/boom')",
      ),
    ).toBe(true);
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    expect(consoleError).toHaveBeenCalledWith(
      "Next.js has blocked a javascript: URL as a security precaution.",
    );
  });

  it("allows safe streamed redirects to reach the navigation planner", () => {
    const response = new Response("rsc payload");

    expect(blockDangerousStreamedRscRedirect(response, "/dashboard")).toBe(false);
    expect(response.bodyUsed).toBe(false);
  });

  it("keeps RSC redirect hops in the initiating lifecycle and preserves push history intent", () => {
    const decision = resolveRscRedirectLifecycleHop({
      currentHref: "https://example.com/start",
      historyUpdateMode: "push",
      origin: "https://example.com",
      redirectDepth: 0,
      requestPreviousNextUrl: "/feed",
      responseUrl: "https://example.com/target?tab=1&_rsc=abc",
    });

    expect(decision).toEqual({
      href: "/target?tab=1",
      historyUpdateMode: "push",
      kind: "follow",
      previousNextUrl: "/feed",
      redirectDepth: 1,
    });
  });

  it("follows and commits the canonical pathname of an RSC redirect", () => {
    const decision = resolveRscRedirectLifecycleHop({
      currentHref: "https://example.com/start",
      historyUpdateMode: "push",
      origin: "https://example.com",
      redirectDepth: 0,
      requestPreviousNextUrl: null,
      responseUrl: "https://example.com/%61bout?q=%61&_rsc=abc",
    });
    expect(decision).toMatchObject({ href: "/about?q=%61", kind: "follow" });

    const sameTarget = resolveStreamedRscRedirectLifecycleHop({
      currentHref: "https://example.com/about",
      historyUpdateMode: "push",
      origin: "https://example.com",
      redirectDepth: 0,
      requestPreviousNextUrl: null,
      streamedRedirectTarget: "/%61bout",
    });
    expect(sameTarget).toEqual({ href: "/about", kind: "no-redirect" });
  });

  it("treats same-path search changes as RSC redirects", () => {
    const decision = resolveRscRedirectLifecycleHop({
      currentHref: "https://example.com/items?sort=old",
      historyUpdateMode: "replace",
      origin: "https://example.com",
      redirectDepth: 2,
      requestPreviousNextUrl: null,
      responseUrl: "https://example.com/items?sort=new&_rsc=abc",
    });

    expect(decision).toMatchObject({
      href: "/items?sort=new",
      historyUpdateMode: "replace",
      kind: "follow",
      redirectDepth: 3,
    });
  });

  it("allows callers to model terminal traverse/refresh redirects as replace commits", () => {
    const decision = resolveRscRedirectLifecycleHop({
      currentHref: "https://example.com/old",
      historyUpdateMode: "replace",
      origin: "https://example.com",
      redirectDepth: 0,
      requestPreviousNextUrl: null,
      responseUrl: "https://example.com/new?_rsc=abc",
    });

    expect(decision).toMatchObject({
      href: "/new",
      historyUpdateMode: "replace",
      kind: "follow",
    });
  });

  it("turns external RSC redirects into terminal hard navigations", () => {
    const decision = resolveRscRedirectLifecycleHop({
      currentHref: "https://example.com/account",
      historyUpdateMode: "push",
      origin: "https://example.com",
      redirectDepth: 0,
      requestPreviousNextUrl: null,
      responseUrl: "https://idp.example/login",
    });

    expect(decision).toEqual({
      href: "https://idp.example/login",
      kind: "terminal-hard-navigation",
      reason: "externalRedirect",
      redirectDepth: 0,
    });
  });

  it("turns an over-budget redirect chain into a terminal hard navigation", () => {
    const decision = resolveRscRedirectLifecycleHop({
      currentHref: "https://example.com/a",
      historyUpdateMode: "push",
      maxRedirectDepth: 2,
      origin: "https://example.com",
      redirectDepth: 2,
      requestPreviousNextUrl: null,
      responseUrl: "https://example.com/b?_rsc=abc",
    });

    expect(decision).toEqual({
      href: "/b",
      kind: "terminal-hard-navigation",
      reason: "maxRedirectsExceeded",
      redirectDepth: 2,
    });
  });

  it("preserves streamed redirect target hashes", () => {
    const decision = resolveStreamedRscRedirectLifecycleHop({
      currentHref: "/old#old",
      historyUpdateMode: "replace",
      origin: "https://example.com",
      redirectDepth: 0,
      requestPreviousNextUrl: null,
      streamedRedirectTarget: "/new#new",
    });

    expect(decision).toEqual({
      href: "/new#new",
      historyUpdateMode: "replace",
      kind: "follow",
      previousNextUrl: null,
      redirectDepth: 1,
    });
  });

  // A same-origin path whose pathname begins with "//" must not become a
  // protocol-relative href naming another host.
  it("keeps a streamed redirect to a path beginning with // on the app origin", () => {
    const decision = resolveStreamedRscRedirectLifecycleHop({
      currentHref: "/old",
      historyUpdateMode: "replace",
      maxRedirectDepth: 0,
      origin: "https://example.com",
      redirectDepth: 0,
      requestPreviousNextUrl: null,
      streamedRedirectTarget: "/.//other.test/out",
    });

    expect(decision).toMatchObject({ href: "/.//other.test/out", reason: "maxRedirectsExceeded" });
  });

  it("keeps an RSC response URL whose path begins with // on the app origin", () => {
    const decision = resolveRscRedirectLifecycleHop({
      currentHref: "https://example.com/old",
      historyUpdateMode: "replace",
      origin: "https://example.com",
      redirectDepth: 0,
      requestPreviousNextUrl: null,
      responseUrl: "https://example.com//other.test/out?_rsc=abc",
    });

    expect(decision).toMatchObject({ href: "/.//other.test/out", kind: "follow" });
  });

  // The server sends a scheme-relative redirect() target as written, so the
  // client resolves it against the page it fetched, as the Flight digest is.
  it.each([
    ["https://example.com", "/docs/foo"],
    ["http://example.com", "https://foo/"],
  ])("resolves a streamed https:foo target from %s against the fetched page", (origin, href) => {
    const decision = resolveStreamedRscRedirectLifecycleHop({
      currentHref: "/docs/page",
      historyUpdateMode: "replace",
      origin,
      redirectDepth: 0,
      requestPreviousNextUrl: null,
      streamedRedirectTarget: "https:foo",
    });

    expect(decision).toMatchObject({ href });
  });

  it("lets explicit push redirects upgrade an initiating replace navigation", () => {
    const decision = navigationPlanner.classifyRscFetchResult({
      clientCompatibilityId: null,
      compatibilityIdHeader: null,
      currentHref: "/old",
      effectiveHistoryUpdateMode: "replace",
      hasBody: true,
      isRscContentType: true,
      origin: "https://example.com",
      redirectDepth: 0,
      requestPreviousNextUrl: null,
      responseOk: true,
      responseUrl: null,
      source: "live",
      streamedRedirectTarget: "/new",
      streamedRedirectType: "push",
    });

    expect(decision).toMatchObject({
      kind: "followRedirect",
      redirect: {
        href: "/new",
        historyUpdateMode: "push",
      },
    });
  });

  it("preserves an initiating push across a replace-style server redirect", () => {
    const decision = navigationPlanner.classifyRscFetchResult({
      clientCompatibilityId: null,
      compatibilityIdHeader: null,
      currentHref: "/source",
      effectiveHistoryUpdateMode: "push",
      hasBody: true,
      isRscContentType: true,
      origin: "https://example.com",
      redirectDepth: 0,
      requestPreviousNextUrl: null,
      responseOk: true,
      responseUrl: null,
      source: "live",
      streamedRedirectTarget: "/destination",
      streamedRedirectType: "replace",
    });

    expect(decision).toMatchObject({
      kind: "followRedirect",
      redirect: {
        href: "/destination",
        historyUpdateMode: "push",
      },
    });
  });

  it("treats streamed hash-only same-path changes as redirects", () => {
    const decision = resolveStreamedRscRedirectLifecycleHop({
      currentHref: "/same#old",
      historyUpdateMode: "push",
      origin: "https://example.com",
      redirectDepth: 0,
      requestPreviousNextUrl: "/feed",
      streamedRedirectTarget: "/same#new",
    });

    expect(decision).toEqual({
      href: "/same#new",
      historyUpdateMode: "push",
      kind: "follow",
      previousNextUrl: "/feed",
      redirectDepth: 1,
    });
  });

  it("preserves streamed redirect visible query params and hash", () => {
    const decision = resolveStreamedRscRedirectLifecycleHop({
      currentHref: "/source",
      historyUpdateMode: "replace",
      origin: "https://example.com",
      redirectDepth: 1,
      requestPreviousNextUrl: null,
      streamedRedirectTarget: "/target?visible=1&_rsc=abc#details",
    });

    expect(decision).toEqual({
      href: "/target?visible=1&_rsc=abc#details",
      historyUpdateMode: "replace",
      kind: "follow",
      previousNextUrl: null,
      redirectDepth: 2,
    });
  });

  it("turns same-target streamed redirects into no-redirect decisions", () => {
    const decision = resolveStreamedRscRedirectLifecycleHop({
      currentHref: "/same?tab=1#section",
      historyUpdateMode: "replace",
      origin: "https://example.com",
      redirectDepth: 0,
      requestPreviousNextUrl: null,
      streamedRedirectTarget: "/same?tab=1#section",
    });

    expect(decision).toEqual({ href: "/same?tab=1#section", kind: "no-redirect" });
  });

  it("turns external streamed redirects into terminal hard navigations", () => {
    const decision = resolveStreamedRscRedirectLifecycleHop({
      currentHref: "/account",
      historyUpdateMode: "replace",
      origin: "https://example.com",
      redirectDepth: 0,
      requestPreviousNextUrl: null,
      streamedRedirectTarget: "https://idp.example/login#step",
    });

    expect(decision).toEqual({
      href: "https://idp.example/login#step",
      kind: "terminal-hard-navigation",
      reason: "externalRedirect",
      redirectDepth: 0,
    });
  });

  it("maps streamed redirect history mode onto external hard navigation mode", () => {
    const replaceDecision = navigationPlanner.classifyRscFetchResult({
      clientCompatibilityId: null,
      compatibilityIdHeader: null,
      currentHref: "/account",
      effectiveHistoryUpdateMode: "push",
      hasBody: true,
      isRscContentType: true,
      origin: "https://example.com",
      redirectDepth: 0,
      requestPreviousNextUrl: null,
      responseOk: true,
      responseUrl: null,
      source: "live",
      streamedRedirectTarget: "https://idp.example/login",
      streamedRedirectType: "replace",
    });
    const pushDecision = navigationPlanner.classifyRscFetchResult({
      clientCompatibilityId: null,
      compatibilityIdHeader: null,
      currentHref: "/account",
      effectiveHistoryUpdateMode: "replace",
      hasBody: true,
      isRscContentType: true,
      origin: "https://example.com",
      redirectDepth: 0,
      requestPreviousNextUrl: null,
      responseOk: true,
      responseUrl: null,
      source: "live",
      streamedRedirectTarget: "https://idp.example/login",
      streamedRedirectType: "push",
    });

    expect(replaceDecision).toMatchObject({
      hardNavigationMode: "assign",
      kind: "hardNavigate",
    });
    expect(pushDecision).toMatchObject({
      hardNavigationMode: "assign",
      kind: "hardNavigate",
    });
  });

  it("turns over-budget streamed redirects into terminal hard navigations", () => {
    const decision = resolveStreamedRscRedirectLifecycleHop({
      currentHref: "/a",
      historyUpdateMode: "replace",
      maxRedirectDepth: 2,
      origin: "https://example.com",
      redirectDepth: 2,
      requestPreviousNextUrl: null,
      streamedRedirectTarget: "/b#target",
    });

    expect(decision).toEqual({
      href: "/b#target",
      kind: "terminal-hard-navigation",
      reason: "maxRedirectsExceeded",
      redirectDepth: 2,
    });
  });
});

describe("devOnCaughtError (hydrateRoot dev handler)", () => {
  it("routes the framework dev recovery boundary through the uncaught handler", () => {
    const onCaughtError = vi.fn();
    const onImplicitRootError = vi.fn();
    const handler = createDevOnCaughtError(onCaughtError, onImplicitRootError);
    const error = new Error("navigation render failed");
    const errorInfo = {
      componentStack: "\n    at Lazy",
      errorBoundary: { props: { isImplicitRootErrorBoundary: true } },
    };

    handler(error, errorInfo);

    expect(onImplicitRootError).toHaveBeenCalledWith(error, errorInfo);
    expect(onCaughtError).not.toHaveBeenCalled();
  });

  it("notes a catch by the implicit root or a global-error boundary", () => {
    const onRootErrorBoundaryCatch = vi.fn();
    const handler = createDevOnCaughtError(vi.fn(), vi.fn(), onRootErrorBoundaryCatch);

    handler(new Error("route error"), { errorBoundary: { props: {} } });
    expect(onRootErrorBoundaryCatch).not.toHaveBeenCalled();

    handler(new Error("global error"), {
      errorBoundary: { props: { isGlobalErrorBoundary: true } },
    });
    handler(new Error("root error"), {
      errorBoundary: { props: { isImplicitRootErrorBoundary: true } },
    });
    expect(onRootErrorBoundaryCatch).toHaveBeenCalledTimes(2);

    // The root boundary around a global-error boundary only catches the
    // global-error fallback's own throw.
    handler(new Error("global-error threw"), {
      errorBoundary: {
        props: { isImplicitRootErrorBoundary: true, wrapsGlobalErrorBoundary: true },
      },
    });
    expect(onRootErrorBoundaryCatch).toHaveBeenCalledTimes(2);

    handler(
      Object.assign(new Error("NEXT_NOT_FOUND"), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" }),
      {
        errorBoundary: { props: { isGlobalErrorBoundary: true } },
      },
    );
    expect(onRootErrorBoundaryCatch).toHaveBeenCalledTimes(2);
  });

  it("keeps explicit dev error boundaries on the caught-error path", () => {
    const onCaughtError = vi.fn();
    const onImplicitRootError = vi.fn();
    const handler = createDevOnCaughtError(onCaughtError, onImplicitRootError);
    const error = new Error("route error");
    const errorInfo = {
      componentStack: "\n    at Page",
      errorBoundary: { props: { isImplicitRootErrorBoundary: false } },
    };

    handler(error, errorInfo);

    expect(onCaughtError).toHaveBeenCalledWith(error, errorInfo);
    expect(onImplicitRootError).not.toHaveBeenCalled();
  });

  it("ignores redirect sentinels handled by RedirectBoundary", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      devOnCaughtError(
        Object.assign(new Error("NEXT_REDIRECT:/?auth=required"), {
          digest: "NEXT_REDIRECT;;%2F%3Fauth%3Drequired",
        }),
        { componentStack: "\n    at ProtectedPage" },
      );
      expect(consoleSpy).not.toHaveBeenCalled();
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("logs caught errors to console.error", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const err = new Error("Maximum update depth exceeded");
      devOnCaughtError(err, { componentStack: "\n    at List\n    at Apps" });
      expect(consoleSpy).toHaveBeenCalled();
      const loggedErrors = consoleSpy.mock.calls.map((args) => args[0]);
      expect(loggedErrors).toContain(err);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("includes the React component stack in the log when provided", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      devOnCaughtError(new Error("boom"), {
        componentStack: "\n    at List (apps/list.tsx:202)",
      });
      expect(consoleSpy).toHaveBeenCalledTimes(2);
      expect(String(consoleSpy.mock.calls[1][0])).toContain("apps/list.tsx:202");
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("does not re-dispatch a window 'error' event (would trigger Vite overlay)", () => {
    // This test runs in a Node environment where `window` is undefined, so the
    // listener registration is skipped and windowErrorCount stays 0 trivially.
    // The test still documents the contract: devOnCaughtError must not dispatch
    // window error events (which would re-trigger the Vite overlay). If a DOM
    // environment is ever added to this project, this will become a live check.
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let windowErrorCount = 0;
    const onError = (): void => {
      windowErrorCount += 1;
    };
    if (typeof window !== "undefined") {
      window.addEventListener("error", onError);
    }
    try {
      devOnCaughtError(new Error("caught by user error.tsx"), {});
      expect(windowErrorCount).toBe(0);
    } finally {
      if (typeof window !== "undefined") {
        window.removeEventListener("error", onError);
      }
      consoleSpy.mockRestore();
    }
  });

  it("is not a no-op (regression guard against `() => {}`)", () => {
    // Explicit regression guard: the original implementation was `() => {}`,
    // which silently swallowed all caught errors. This test ensures the handler
    // always calls console.error at least once.
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      devOnCaughtError(new Error("regression"), {});
      expect(consoleSpy.mock.calls.length).toBeGreaterThan(0);
    } finally {
      consoleSpy.mockRestore();
    }
  });
});

describe("devOnUncaughtError (hydrateRoot dev handler)", () => {
  it("ignores redirect sentinels handled by global redirect recovery", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      devOnUncaughtError(
        Object.assign(new Error("NEXT_REDIRECT:/?auth=required"), {
          digest: "NEXT_REDIRECT;;%2F%3Fauth%3Drequired",
        }),
        { componentStack: "\n    at ProtectedPage" },
      );
      expect(consoleSpy).not.toHaveBeenCalled();
    } finally {
      consoleSpy.mockRestore();
    }
  });
});

describe("dev overlay Shadow DOM mount", () => {
  class FakeShadowRoot {
    children: FakeElement[] = [];

    appendChild<T extends FakeElement>(node: T): T {
      this.children.push(node);
      return node;
    }

    getElementById(id: string): FakeElement | null {
      return this.children.find((child) => child.id === id) ?? null;
    }
  }

  class FakeElement {
    children: FakeElement[] = [];
    id = "";
    shadowRoot: FakeShadowRoot | null = null;
    style: Record<string, string> = {};
    attributes = new Map<string, string>();

    constructor(
      private readonly owner: FakeDocument | null,
      readonly tagName: string,
    ) {}

    appendChild<T extends FakeElement>(node: T): T {
      this.children.push(node);
      this.owner?.registerTree(node);
      return node;
    }

    attachShadow(init: { mode: "open" | "closed" }): FakeShadowRoot {
      expect(init.mode).toBe("open");
      this.shadowRoot = new FakeShadowRoot();
      return this.shadowRoot;
    }

    setAttribute(name: string, value: string): void {
      this.attributes.set(name, value);
    }
  }

  class FakeDocument {
    private readonly elementsById = new Map<string, FakeElement>();
    readonly body = new FakeElement(this, "body");
    readonly documentElement = new FakeElement(this, "html");

    createElement(tagName: string): FakeElement {
      return new FakeElement(this, tagName);
    }

    getElementById(id: string): FakeElement | null {
      return this.elementsById.get(id) ?? null;
    }

    registerTree(node: FakeElement): void {
      if (node.id) this.elementsById.set(node.id, node);
      for (const child of node.children) this.registerTree(child);
    }
  }

  it("mounts the React root inside an open shadow root", () => {
    const fakeDocument = new FakeDocument();

    const mount = createDevErrorOverlayMountNode(fakeDocument as unknown as Document);
    const host = fakeDocument.getElementById(DEV_ERROR_OVERLAY_HOST_ID);

    expect(host).not.toBeNull();
    expect(host?.shadowRoot).not.toBeNull();
    expect(mount.id).toBe(DEV_ERROR_OVERLAY_MOUNT_ID);
    expect(host?.shadowRoot?.getElementById(DEV_ERROR_OVERLAY_MOUNT_ID)).toBe(mount);
    expect(host?.children).toHaveLength(0);
  });

  it("keeps the shadow host out of normal page layout", () => {
    const fakeDocument = new FakeDocument();

    createDevErrorOverlayMountNode(fakeDocument as unknown as Document);
    const host = fakeDocument.getElementById(DEV_ERROR_OVERLAY_HOST_ID);

    expect(host?.style.position).toBe("absolute");
    expect(host?.style.width).toBe("0");
    expect(host?.style.height).toBe("0");
    expect(host?.style.overflow).toBe("visible");
    expect(host?.attributes.get("data-vinext-dev-error-overlay")).toBe("");
  });

  it("reuses the existing host and shadow mount across installs", () => {
    const fakeDocument = new FakeDocument();
    const firstMount = createDevErrorOverlayMountNode(fakeDocument as unknown as Document);
    const secondMount = createDevErrorOverlayMountNode(fakeDocument as unknown as Document);

    expect(secondMount).toBe(firstMount);
    expect(fakeDocument.body.children).toHaveLength(1);
    expect(fakeDocument.body.children[0]?.shadowRoot?.children).toHaveLength(1);
  });
});

describe("dev overlay open-in-editor helpers", () => {
  it("formats overlay display files relative to the project root", () => {
    expect(
      formatOverlayDisplayFile(
        "file:///Users/hyoban/f/vinext/apps/web/app/_components/site-footer.tsx",
        "/Users/hyoban/f/vinext/apps/web",
      ),
    ).toBe("app/_components/site-footer.tsx");

    expect(
      formatOverlayDisplayFile(
        "/Users/hyoban/f/vinext/apps/web/app/_components/site-footer.tsx",
        "/Users/hyoban/f/vinext/apps/web",
      ),
    ).toBe("app/_components/site-footer.tsx");

    expect(
      formatOverlayDisplayFile(
        "/Users/hyoban/f/vinext/packages/vinext/src/server/dev-error-overlay.tsx",
        "/Users/hyoban/f/vinext/apps/web",
      ),
    ).toBe("/Users/hyoban/f/vinext/packages/vinext/src/server/dev-error-overlay.tsx");

    expect(
      formatOverlayDisplayFile(
        "about://React/Server/file:///Users/hyoban/f/vinext/apps/web/app/_components/site-footer.tsx?9",
        "/Users/hyoban/f/vinext/apps/web/",
      ),
    ).toBe("app/_components/site-footer.tsx");
  });

  it("formats stack frames as Vite open-in-editor file payloads", () => {
    expect(
      formatViteOpenInEditorFile({
        file: "/Users/hyoban/f/vinext/apps/web/app/_components/site-footer.tsx",
        line: "9",
        col: "8",
      }),
    ).toBe("/Users/hyoban/f/vinext/apps/web/app/_components/site-footer.tsx:9:8");

    expect(
      formatViteOpenInEditorFile({
        file: "/Users/hyoban/f/vinext/apps/web/app/_components/site-footer.tsx",
        line: "9",
      }),
    ).toBe("/Users/hyoban/f/vinext/apps/web/app/_components/site-footer.tsx:9");

    expect(formatViteOpenInEditorFile({ file: "virtual:vinext-app-browser-entry" })).toBe(
      "virtual:vinext-app-browser-entry",
    );
    expect(
      formatViteOpenInEditorFile({
        file: "about://React/Server/file:///Users/hyoban/f/vinext/apps/web/app/_components/site-footer.tsx?9",
        line: "9",
        col: "8",
      }),
    ).toBe("/Users/hyoban/f/vinext/apps/web/app/_components/site-footer.tsx:9:8");
    expect(formatViteOpenInEditorFile({})).toBeNull();
  });

  it("builds the Vite dev server open-in-editor URL", () => {
    expect(
      createViteOpenInEditorUrl(
        "/Users/hyoban/f/vinext/apps/web/app/_components/site footer.tsx:9:8",
        "http://localhost:3001/@id/__x00__virtual:vinext-app-browser-entry",
      ),
    ).toBe(
      "http://localhost:3001/__open-in-editor?file=%2FUsers%2Fhyoban%2Ff%2Fvinext%2Fapps%2Fweb%2Fapp%2F_components%2Fsite%20footer.tsx%3A9%3A8",
    );
  });

  it("formats copied error info with visible stack frames and code frames", () => {
    expect(
      formatErrorInfoForClipboard(
        {
          source: "server",
          message: "vinext is not ready yet. Stay tuned!",
          projectRoot: "/Users/hyoban/f/vinext/apps/web",
          codeFrame: {
            file: "file:///Users/hyoban/f/vinext/apps/web/app/_components/site-footer.tsx",
            line: 6,
            column: 9,
            methodName: "SiteFooter",
            lines: [
              { line: 4, text: "const unused = 1;", isErrorLine: false },
              { line: 5, text: "export function SiteFooter() {", isErrorLine: false },
              {
                line: 6,
                text: '  throw new Error("vinext is not ready yet. Stay tuned!");',
                isErrorLine: true,
              },
              { line: 7, text: "  return (", isErrorLine: false },
            ],
          },
        },
        [
          {
            fn: "SiteFooter",
            displayFile: "app/_components/site-footer.tsx",
            line: "6",
            col: "9",
            ignored: false,
          },
          {
            fn: "renderFunctionComponent",
            displayFile: "node_modules/.vite/deps_rsc/react-server-dom-webpack_server__edge.js",
            line: "956",
            col: "71",
            ignored: true,
          },
        ],
      ),
    ).toBe(
      [
        "## Error Type",
        "",
        "Server Error",
        "",
        "## Error Message",
        "",
        "vinext is not ready yet. Stay tuned!",
        "",
        "## Stack",
        "",
        "    at SiteFooter (app/_components/site-footer.tsx:6:9)",
        "",
        "## Code Frame",
        "",
        "app/_components/site-footer.tsx:6:9 @ SiteFooter",
        "    4 | const unused = 1;",
        "    5 | export function SiteFooter() {",
        '>   6 |   throw new Error("vinext is not ready yet. Stay tuned!");',
        "      |         ^",
        "    7 |   return (",
      ].join("\n"),
    );
  });

  it("formats copied build errors without Vite internal stack frames", () => {
    expect(
      formatErrorInfoForClipboard(
        {
          source: "vite",
          message:
            "[plugin:vite:oxc] Transform failed with 1 error:\n\n[PARSE_ERROR] Error: Unterminated string",
          codeFrame: {
            file: "app/_components/site-footer.tsx",
            line: 7,
            column: 90,
            lines: [
              {
                line: 7,
                text: '<div className="broken>',
                isErrorLine: true,
              },
            ],
          },
        },
        [
          {
            fn: "transformWithOxc",
            displayFile: "node_modules/@voidzero-dev/vite-plus-core/dist/vite/node.js",
            line: "5987",
            col: "19",
            ignored: false,
          },
        ],
      ),
    ).toBe(
      [
        "## Error Type",
        "",
        "Build Error",
        "",
        "## Error Message",
        "",
        "[plugin:vite:oxc] Transform failed with 1 error:",
        "",
        "[PARSE_ERROR] Error: Unterminated string",
      ].join("\n"),
    );
  });
});

describe("dev overlay Vite HMR errors", () => {
  it("normalizes Vite transform errors into build-error overlay data", () => {
    const normalized = normalizeViteHmrError({
      err: {
        message:
          "Transform failed with 1 error:\napp/_components/site-footer.tsx:7:90: ERROR: Unterminated string",
        plugin: "vite:esbuild",
        frame: [
          "  5 |    return (",
          '  6 |      <footer className="mt-auto border-t">',
          '> 7 |        <div className="mx-auto flex w-full max-w-6xl items-center justify-center px-6 py-6">',
          "    |                                                                                          ^",
          "  8 |          <Text>vinext</Text>",
        ].join("\n"),
      },
    });

    expect(normalized.message).toContain("[plugin:vite:esbuild] Transform failed with 1 error");
    expect(normalized.message).toContain(
      '> 7 |        <div className="mx-auto flex w-full max-w-6xl items-center justify-center px-6 py-6">',
    );
  });

  it("normalizes OXC build error frames from Vite+", () => {
    const message = [
      "Transform failed with 1 error:",
      "",
      "[PARSE_ERROR] Error: Unterminated string",
      "   ╭─[ app/dev-overlay-hmr-toggle/server-hmr-toggle.tsx:2:55 ]",
      "   │",
      ' 2 │ ╭─▶   return <p data-testid="server-hmr-toggle" className="broken>server hmr clean</p>;',
      " 3 │ ├─▶ }",
      "   │ │       ",
      "   │ ╰─────── ",
      "───╯",
    ].join("\n");

    const normalized = normalizeViteHmrError({
      err: {
        message,
      },
    });

    expect(normalized.message).toBe(message);
  });
});

describe("dev overlay React Refresh recovery", () => {
  it("dispatches recovery before React Refresh retries failed roots", async () => {
    const callbacks: Array<() => void | Promise<void>> = [];
    const dispatchEvent = vi.fn();
    vi.stubGlobal("window", {
      __registerBeforePerformReactRefresh(cb: () => void | Promise<void>) {
        callbacks.push(cb);
      },
      dispatchEvent,
      setTimeout: vi.fn(),
    });

    installReactRefreshErrorRecovery();

    expect(callbacks).toHaveLength(1);
    await callbacks[0]?.();
    expect(dispatchEvent).toHaveBeenCalledTimes(1);
    const event = dispatchEvent.mock.calls[0]?.[0];
    expect(event).toBeInstanceOf(Event);
    expect((event as Event).type).toBe(VINEXT_DEV_ERROR_RECOVERY_EVENT);
  });

  it("does not register duplicate React Refresh recovery callbacks", () => {
    const callbacks: Array<() => void | Promise<void>> = [];
    vi.stubGlobal("window", {
      __registerBeforePerformReactRefresh(cb: () => void | Promise<void>) {
        callbacks.push(cb);
      },
      dispatchEvent: vi.fn(),
      setTimeout: vi.fn(),
    });

    installReactRefreshErrorRecovery();
    installReactRefreshErrorRecovery();

    expect(callbacks).toHaveLength(1);
  });

  it("retries until the React Refresh runtime hook is available", async () => {
    const callbacks: Array<() => void | Promise<void>> = [];
    const timeoutCallbacks: Array<() => void> = [];
    const dispatchEvent = vi.fn();
    const setTimeout = vi.fn((cb: () => void, _delay?: number) => {
      timeoutCallbacks.push(cb);
      return timeoutCallbacks.length;
    });
    const refreshWindow: {
      __registerBeforePerformReactRefresh?: (cb: () => void | Promise<void>) => void;
      dispatchEvent: typeof dispatchEvent;
      setTimeout: typeof setTimeout;
    } = {
      dispatchEvent,
      setTimeout,
    };
    vi.stubGlobal("window", refreshWindow);

    installReactRefreshErrorRecovery();
    expect(setTimeout).toHaveBeenCalledTimes(1);
    expect(setTimeout.mock.calls[0]?.[1]).toBe(0);

    await Promise.resolve();
    expect(setTimeout).toHaveBeenCalledTimes(1);

    timeoutCallbacks.shift()?.();
    expect(setTimeout).toHaveBeenCalledTimes(2);
    expect(setTimeout.mock.calls[1]?.[1]).toBe(16);

    refreshWindow.__registerBeforePerformReactRefresh = (cb) => {
      callbacks.push(cb);
    };
    timeoutCallbacks.shift()?.();

    expect(callbacks).toHaveLength(1);
    await callbacks[0]?.();
    expect(dispatchEvent).toHaveBeenCalledTimes(1);
  });
});

describe("dev overlay store", () => {
  it("does not notify subscribers when an empty overlay is dismissed", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeOverlay(listener);

    try {
      dismissOverlay();
      expect(listener).not.toHaveBeenCalled();

      reportToOverlay({
        source: "caught",
        name: undefined,
        message: "boom",
        stack: undefined,
        ignoredStackFrames: undefined,
        projectRoot: undefined,
        codeFrame: undefined,
        componentStack: undefined,
      });
      expect(listener).toHaveBeenCalledTimes(1);

      dismissOverlay();
      expect(listener).toHaveBeenCalledTimes(2);

      dismissOverlay();
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
      dismissOverlay();
    }
  });
});

describe("selectUnreportedInitialDevServerErrors", () => {
  function reported(
    source: "caught" | "window-error" | "server",
    name: string | undefined,
    message: string,
  ) {
    return {
      id: 0,
      source,
      name,
      message,
      stack: undefined,
      ignoredStackFrames: undefined,
      projectRoot: undefined,
      codeFrame: undefined,
      componentStack: undefined,
    };
  }

  it("skips an error the browser's render threw again, once for each report", () => {
    const payload = { name: "Error", message: "boom" };

    expect(
      selectUnreportedInitialDevServerErrors(
        [payload, payload],
        [reported("caught", "Error", "boom")],
      ),
    ).toEqual([payload]);
    // App Router reports an error its root boundary catches as a window error.
    expect(
      selectUnreportedInitialDevServerErrors(
        [payload],
        [reported("window-error", "Error", "boom")],
      ),
    ).toEqual([]);
  });

  it("keeps an error whose name or source differs from the browser's report", () => {
    const typeError = { name: "TypeError", message: "load failed" };
    const serverError = { name: "Error", message: "load failed" };

    expect(
      selectUnreportedInitialDevServerErrors(
        [typeError, serverError],
        [reported("caught", "Error", "other"), reported("server", "Error", "load failed")],
      ),
    ).toEqual([typeError, serverError]);
    expect(
      selectUnreportedInitialDevServerErrors(
        [typeError],
        [reported("caught", "Error", "load failed")],
      ),
    ).toEqual([typeError]);
  });

  it("replays nothing once a root-level boundary caught the browser's error", () => {
    expect(
      selectUnreportedInitialDevServerErrors(
        [{ name: "TypeError", message: "(0 , __vite_ssr_import_0__.fn) is not a function" }],
        [reported("window-error", "TypeError", "fn is not a function")],
        true,
      ),
    ).toEqual([]);
  });

  it("matches a thrown non-Error value, reported raw or coerced to an Error", () => {
    expect(
      selectUnreportedInitialDevServerErrors(
        [{ message: "plain string" }, { message: "plain string" }],
        [
          reported("caught", undefined, "plain string"),
          reported("window-error", "Error", "plain string"),
        ],
      ),
    ).toEqual([]);
  });
});

describe("createOnUncaughtError (hydrateRoot uncaught handler)", () => {
  function withFakeWindow<T>(
    fn: (spies: {
      assignSpy: ReturnType<typeof vi.fn>;
      reportErrorSpy: ReturnType<typeof vi.fn>;
    }) => T,
  ): T {
    const assignSpy = vi.fn();
    const reportErrorSpy = vi.fn();
    const originalWindow = (globalThis as { window?: unknown }).window;
    const originalReportError = Object.getOwnPropertyDescriptor(globalThis, "reportError");
    (globalThis as { window?: unknown }).window = {
      location: { assign: assignSpy },
    };
    Object.defineProperty(globalThis, "reportError", {
      configurable: true,
      value: reportErrorSpy,
      writable: true,
    });
    try {
      return fn({ assignSpy, reportErrorSpy });
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = originalWindow;
      }
      if (originalReportError) {
        Object.defineProperty(globalThis, "reportError", originalReportError);
      } else {
        delete (globalThis as { reportError?: unknown }).reportError;
      }
    }
  }

  it("reports the error globally without writing to console.error", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      withFakeWindow(({ reportErrorSpy }) => {
        const handler = createOnUncaughtError();
        const err = new Error("boom");
        handler(err, { componentStack: "\n    at Page (page.tsx:10)" });
        expect(reportErrorSpy).toHaveBeenCalledWith(err);
        expect(consoleSpy).not.toHaveBeenCalled();
      });
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("reports non-Error values as-is by default", () => {
    withFakeWindow(({ reportErrorSpy }) => {
      const handler = createOnUncaughtError();
      handler(undefined, {});
      expect(reportErrorSpy).toHaveBeenCalledWith(undefined);
    });
  });

  it("coerces non-Error values to Errors when coerceToError is set", () => {
    withFakeWindow(({ reportErrorSpy }) => {
      const handler = createOnUncaughtError({ coerceToError: true });
      const err = new Error("boom");
      handler(err, {});
      handler(undefined, {});
      handler("boom", {});
      expect(reportErrorSpy.mock.calls[0][0]).toBe(err);
      expect(reportErrorSpy.mock.calls[1][0]).toBeInstanceOf(Error);
      expect(reportErrorSpy.mock.calls[1][0].message).toBe("undefined");
      expect(reportErrorSpy.mock.calls[2][0].message).toBe("boom");
      const signal = { digest: "NEXT_NOT_FOUND" };
      handler(signal, {});
      expect(reportErrorSpy.mock.calls[3][0]).toBe(signal);
    });
  });

  it("leaves navigation failure dispatch to the global error listener", () => {
    withFakeWindow(({ assignSpy, reportErrorSpy }) => {
      const handler = createOnUncaughtError();
      const error = new Error("late error");
      handler(error, {});
      expect(reportErrorSpy).toHaveBeenCalledWith(error);
      expect(assignSpy).not.toHaveBeenCalled();
    });
  });
});

describe("app navigation failure handling", () => {
  it("hard-navigates to the latest pending URL when enabled", () => {
    vi.stubEnv("__NEXT_APP_NAV_FAIL_HANDLING", "true");
    const originalWindow = globalThis.window;
    const assign = vi.fn();
    globalThis.window = {
      location: { assign, href: "https://example.com/current" },
      next: { version: "vinext" },
    } as unknown as Window & typeof globalThis;

    try {
      stageAppNavigationFailureTarget("/first");
      stageAppNavigationFailureTarget("/latest");
      expect(handleAppNavigationFailure(new Error("boom"))).toBe(true);
      expect(assign).toHaveBeenCalledWith("https://example.com/latest");
    } finally {
      globalThis.window = originalWindow;
      vi.unstubAllEnvs();
    }
  });

  it("clears only the matching committed URL", () => {
    vi.stubEnv("__NEXT_APP_NAV_FAIL_HANDLING", "true");
    const originalWindow = globalThis.window;
    globalThis.window = {
      location: { href: "https://example.com/current" },
      next: { version: "vinext" },
    } as unknown as Window & typeof globalThis;

    try {
      stageAppNavigationFailureTarget("/latest");
      clearAppNavigationFailureTarget("/older");
      expect(window.next?.__pendingUrl?.pathname).toBe("/latest");
      clearAppNavigationFailureTarget("/latest");
      expect(window.next?.__pendingUrl).toBeUndefined();
    } finally {
      globalThis.window = originalWindow;
      vi.unstubAllEnvs();
    }
  });
});

describe("prodOnCaughtError (hydrateRoot prod handler)", () => {
  const prodOnCaughtError = createProdOnCaughtError(() => {});

  it("ignores redirect sentinels handled by RedirectBoundary", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      prodOnCaughtError(
        Object.assign(new Error("NEXT_REDIRECT:/result"), {
          digest: "NEXT_REDIRECT;;%2Fresult",
        }),
        { componentStack: "\n    at Root" },
      );
      expect(consoleSpy).not.toHaveBeenCalled();
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("ignores notFound and HTTP fallback sentinels (notFound/forbidden/unauthorized)", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      prodOnCaughtError(Object.assign(new Error("NEXT_NOT_FOUND"), { digest: "NEXT_NOT_FOUND" }), {
        componentStack: "\n    at Page",
      });
      prodOnCaughtError(
        Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;403"), {
          digest: "NEXT_HTTP_ERROR_FALLBACK;403",
        }),
        { componentStack: "\n    at Page" },
      );
      expect(consoleSpy).not.toHaveBeenCalled();
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("forwards real caught errors to console.error", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const err = new Error("Maximum update depth exceeded");
      prodOnCaughtError(err, { componentStack: "\n    at List\n    at Apps" });
      const loggedErrors = consoleSpy.mock.calls.map((args) => args[0]);
      expect(loggedErrors).toContain(err);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("routes implicit root-boundary errors through the uncaught handler", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const onImplicitRootError = vi.fn();
      const handler = createProdOnCaughtError(onImplicitRootError);
      const err = new Error("hydration mismatch");

      handler(err, {
        componentStack: "\n    at Lazy",
        errorBoundary: {
          props: { isImplicitRootErrorBoundary: true },
        },
      });

      expect(onImplicitRootError).toHaveBeenCalledWith(
        err,
        expect.objectContaining({ componentStack: "\n    at Lazy" }),
      );
      expect(consoleSpy).not.toHaveBeenCalled();
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("does not treat explicit segment boundaries as implicit", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const onImplicitRootError = vi.fn();
      const handler = createProdOnCaughtError(onImplicitRootError);
      const err = new Error("segment error");

      handler(err, {
        componentStack: "\n    at Page",
        errorBoundary: {
          props: { isImplicitRootErrorBoundary: false },
        },
      });

      expect(onImplicitRootError).not.toHaveBeenCalled();
      expect(consoleSpy.mock.calls.map((args) => args[0])).toContain(err);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("includes the React component stack in the log when provided", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      prodOnCaughtError(new Error("boom"), {
        componentStack: "\n    at List (apps/list.tsx:202)",
      });
      expect(consoleSpy).toHaveBeenCalledTimes(2);
      expect(String(consoleSpy.mock.calls[1][0])).toContain("apps/list.tsx:202");
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("logs only the error when no component stack is provided", () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const err = new Error("no stack");
      prodOnCaughtError(err, {});
      expect(consoleSpy).toHaveBeenCalledTimes(1);
      expect(consoleSpy.mock.calls[0][0]).toBe(err);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("does not swallow a plain error that merely mentions NEXT_REDIRECT (no digest)", () => {
    // Classification is digest-based; an error whose *message* contains the
    // sentinel text but has no framework digest must still be logged.
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const err = new Error("user code threw: NEXT_REDIRECT");
      prodOnCaughtError(err, {});
      expect(consoleSpy.mock.calls.map((args) => args[0])).toContain(err);
    } finally {
      consoleSpy.mockRestore();
    }
  });
});

describe("createProdOnRecoverableError (hydrateRoot prod handler)", () => {
  function withFakeReportError<T>(fn: (reportErrorSpy: ReturnType<typeof vi.fn>) => T): T {
    const reportErrorSpy = vi.fn();
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "reportError");
    Object.defineProperty(globalThis, "reportError", {
      configurable: true,
      value: reportErrorSpy,
      writable: true,
    });
    try {
      return fn(reportErrorSpy);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(globalThis, "reportError", originalDescriptor);
      } else {
        delete (globalThis as { reportError?: unknown }).reportError;
      }
    }
  }

  it("reports recoverable hydration errors through reportError", () => {
    withFakeReportError((reportErrorSpy) => {
      const onReportedError = vi.fn();
      const err = new Error("Minified React error #418");
      createProdOnRecoverableError(onReportedError)(err);
      expect(reportErrorSpy).toHaveBeenCalledWith(err);
      expect(onReportedError).toHaveBeenCalledTimes(1);
    });
  });

  it("reports the underlying cause when React provides one", () => {
    withFakeReportError((reportErrorSpy) => {
      const onReportedError = vi.fn();
      const cause = new Error("server/client text mismatch");
      const err = new Error("recoverable", { cause });
      createProdOnRecoverableError(onReportedError)(err);
      expect(reportErrorSpy).toHaveBeenCalledWith(cause);
      expect(onReportedError).toHaveBeenCalledTimes(1);
    });
  });

  it("ignores a server bail-out to client rendering", () => {
    withFakeReportError((reportErrorSpy) => {
      const onReportedError = vi.fn();
      const handler = createProdOnRecoverableError(onReportedError);
      // React's production error for a Suspense boundary the server left to
      // client-render carries the server's onError digest on the error itself.
      const clientRenderedBoundary = Object.assign(new Error("Minified React error #419"), {
        digest: "BAILOUT_TO_CLIENT_SIDE_RENDERING",
      });
      handler(clientRenderedBoundary);
      handler(new Error("recoverable", { cause: new BailoutToCSRError("useSearchParams()") }));
      expect(reportErrorSpy).not.toHaveBeenCalled();
      expect(onReportedError).not.toHaveBeenCalled();
    });
  });
});

describe("app browser form-state hydration", () => {
  it("schedules App Router hydrateRoot inside a transition", () => {
    const container = { nodeType: 1 } as Element;
    const root = { render: vi.fn(), unmount: vi.fn() };
    const callOrder: string[] = [];
    const hydrateRoot = vi.fn(() => {
      callOrder.push("hydrateRoot");
      return root;
    });
    const startTransition = vi.fn((action: () => void) => {
      callOrder.push("transition:start");
      action();
      callOrder.push("transition:end");
    });

    const result = hydrateRootInTransition({
      children: "root",
      container,
      hydrateRoot,
      options: {},
      startTransition,
    });

    expect(result).toBe(root);
    expect(startTransition).toHaveBeenCalledTimes(1);
    expect(hydrateRoot).toHaveBeenCalledWith(container, "root", {});
    expect(callOrder).toEqual(["transition:start", "hydrateRoot", "transition:end"]);
  });

  it("passes the one-shot form-state bootstrap payload to hydrateRoot options", () => {
    const formState = ["action-result", "key-path", "reference-id", 1] as never;
    const global = { [RSC_FORM_STATE_GLOBAL]: formState };
    const onCaughtError = vi.fn();
    const onRecoverableError = vi.fn();
    const onUncaughtError = vi.fn();
    const hydrateRoot = vi.fn();

    const consumedFormState = consumeInitialFormState(global);
    const hydrateOptions = createVinextHydrateRootOptions({
      formState: consumedFormState,
      onCaughtError,
      onRecoverableError,
      onUncaughtError,
    });
    hydrateRoot("document", "root", hydrateOptions);

    expect(global).not.toHaveProperty(RSC_FORM_STATE_GLOBAL);
    expect(hydrateRoot).toHaveBeenCalledWith(
      "document",
      "root",
      expect.objectContaining({ formState }),
    );
    expect(hydrateOptions).toEqual({
      formState,
      onCaughtError,
      onRecoverableError,
      onUncaughtError,
    });
  });

  it("preserves null form state as an explicit hydrateRoot option", () => {
    const onUncaughtError = vi.fn();

    expect(
      createVinextHydrateRootOptions({
        formState: consumeInitialFormState({}),
        onUncaughtError,
      }),
    ).toEqual({
      formState: null,
      onUncaughtError,
    });
  });
});

describe("fetched initial Flight payload hydration", () => {
  const location = {
    origin: "https://example.com",
    pathname: "/alias",
    search: "?q=public",
  };

  it("keeps the public pathname under a rewrite's rendered query", () => {
    // /alias rewrites to /page?q=rewritten. SSR rendered usePathname() as
    // /alias, so hydration must too, while client pages read the rewrite's query.
    expect(resolveFetchedHydrationLocation("/page?q=rewritten", location)).toEqual({
      pathname: "/alias",
      search: "?q=rewritten",
    });
  });

  it("keeps the browser URL without a rendered path header", () => {
    expect(resolveFetchedHydrationLocation(null, location)).toEqual({
      pathname: "/alias",
      search: "?q=public",
    });
  });
});

describe("mounted slot helpers", () => {
  it("collects only mounted slot ids", () => {
    const elements: AppElements = createResolvedElements("route:/dashboard", "/", null, {
      "layout:/": React.createElement("div", null, "layout"),
      "slot:children:/dashboard": React.createElement("div", null, "children"),
      "slot:modal:/": React.createElement("div", null, "modal"),
      "slot:sidebar:/": React.createElement("div", null, "sidebar"),
      "slot:ghost:/": null,
      "slot:missing:/": UNMATCHED_SLOT,
    });

    expect(getMountedSlotIds(elements)).toEqual(["slot:modal:/", "slot:sidebar:/"]);
  });

  it("serializes mounted slot ids into a stable header value", () => {
    const elements: AppElements = createResolvedElements("route:/dashboard", "/", null, {
      "slot:z:/": React.createElement("div", null, "z"),
      "slot:a:/": React.createElement("div", null, "a"),
    });

    // Each id carries the hash of its slot shell's identity.
    const identities = AppElementsWire.readMetadata(elements).bfcacheSegmentIdentities;
    expect(getMountedSlotIdsHeader(elements)).toBe(
      [
        createMountedSlotToken("slot:a:/", identities["slot:a:/"]),
        createMountedSlotToken("slot:z:/", identities["slot:z:/"]),
      ].join(" "),
    );
    expect(identities["slot:a:/"]).toBeDefined();
  });

  it("returns null when there are no mounted slots", () => {
    const elements: AppElements = createResolvedElements("route:/dashboard", "/", null, {
      "slot:ghost:/": null,
      "slot:missing:/": UNMATCHED_SLOT,
    });

    expect(getMountedSlotIdsHeader(elements)).toBeNull();
  });
});

describe("resolveServerActionRequestState", () => {
  it("includes the public Next.js action header when previousNextUrl is null and no slots are mounted", () => {
    const elements = createResolvedElements("route:/settings", "/");

    const { headers } = resolveServerActionRequestState({
      actionId: "action-abc",
      basePath: "",
      elements,
      previousNextUrl: null,
    });

    // Ported from Next.js: test/e2e/app-dir/actions/app-action.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/actions/app-action.test.ts
    expect(Array.from(headers.keys()).sort()).toEqual([
      "accept",
      "next-action",
      "rsc",
      "x-rsc-action",
    ]);
    expect(headers.get("accept")).toBe("text/x-component");
    expect(headers.get("next-action")).toBe("action-abc");
    expect(headers.get("rsc")).toBe("1");
    expect(headers.get("x-rsc-action")).toBe("action-abc");
  });

  it("derives X-Vinext-Interception-Context from previousNextUrl", () => {
    const elements = createResolvedElements("route:/photos/42", "/");
    const previousNextUrl = "/feed?tab=latest";

    const { headers } = resolveServerActionRequestState({
      actionId: "bump-likes",
      basePath: "",
      elements,
      previousNextUrl,
    });

    expect(headers.get("X-Vinext-Interception-Context")).toBe(
      resolveInterceptionContextFromPreviousNextUrl(previousNextUrl, ""),
    );
  });

  it("falls back to the active interception context for server action requests", () => {
    const elements = createResolvedElements("route:/dynamic-interception-revalidate/en", "/");

    const { headers } = resolveServerActionRequestState({
      actionId: "revalidate-photo",
      basePath: "",
      elements,
      interceptionContext: "/dynamic-interception-revalidate/en",
      previousNextUrl: null,
    });

    expect(headers.get("X-Vinext-Interception-Context")).toBe(
      "/dynamic-interception-revalidate/en",
    );
  });

  it("strips the base path when deriving the interception context", () => {
    const elements = createResolvedElements("route:/photos/42", "/");
    const previousNextUrl = "/app/feed";

    const { headers } = resolveServerActionRequestState({
      actionId: "bump-likes",
      basePath: "/app",
      elements,
      previousNextUrl,
    });

    expect(headers.get("X-Vinext-Interception-Context")).toBe(
      resolveInterceptionContextFromPreviousNextUrl(previousNextUrl, "/app"),
    );
  });

  it("derives X-Vinext-Mounted-Slots from mounted slot keys", () => {
    const elements: AppElements = createResolvedElements("route:/feed", "/", null, {
      "slot:@modal:/feed": React.createElement("div", null, "modal"),
      "slot:@sidebar:/feed": React.createElement("div", null, "sidebar"),
    });

    const { headers } = resolveServerActionRequestState({
      actionId: "action-x",
      basePath: "",
      elements,
      previousNextUrl: null,
    });

    expect(headers.get("X-Vinext-Mounted-Slots")).toBe(getMountedSlotIdsHeader(elements));
  });

  it("omits headers whose derived values are null", () => {
    const elements: AppElements = createResolvedElements("route:/settings", "/", null, {
      "slot:ghost:/": null,
      "slot:missing:/": UNMATCHED_SLOT,
    });

    const { headers } = resolveServerActionRequestState({
      actionId: "action-y",
      basePath: "",
      elements,
      previousNextUrl: null,
    });

    expect(headers.has("X-Vinext-Interception-Context")).toBe(false);
    expect(headers.has("X-Vinext-Mounted-Slots")).toBe(false);
  });
});

describe("elements an intercepted payload leaves for the client to keep", () => {
  // An intercepted soft navigation keeps the source page it shows beneath the
  // intercepting slot, as Next.js reuses the active source segment
  // (reuseActiveSegmentInDefaultSlot in client/components/router-reducer/ppr-navigations.ts).
  const ROUTE_ID = "route:/members/7";
  const PAGE_ID = "page:/members/7";
  const HEAD_ID = `${APP_ROUTE_HEAD_ID_PREFIX}${ROUTE_ID}`;
  const BODY_ID = `${APP_STREAMING_METADATA_BODY_ID_PREFIX}${ROUTE_ID}`;
  const MODAL_ID = "slot:modal:/members";
  const SIDEBAR_ID = "slot:sidebar:/members";
  const SIDEBAR_SEGMENT_ID = createNestedBfcacheSlotSegmentId(SIDEBAR_ID, 1);
  const LAYOUT_IDS = ["layout:/", "layout:/members"];
  const RETAINED_IDS = [PAGE_ID, SIDEBAR_ID, HEAD_ID];

  const interception: AppElementsInterception = {
    sourceMatchedUrl: "/members/7",
    sourceRouteId: ROUTE_ID,
    slotId: MODAL_ID,
    targetMatchedUrl: "/photos/1",
    targetRouteId: "route:/photos/1",
  };

  const sourceIdentities = {
    "layout:/": "identity:layout:/",
    "layout:/members": "identity:layout:/members",
    [MODAL_ID]: "identity:modal shell",
    [PAGE_ID]: "identity:member 7",
    [SIDEBAR_ID]: "identity:sidebar shell",
  };

  function createElements(options: {
    entries: Record<string, unknown>;
    identities?: Record<string, string>;
    interception?: AppElementsInterception | null;
    routeId?: string;
    slotBindings: readonly AppElementsSlotBinding[];
  }): AppElements {
    return normalizeAppElements({
      ...AppElementsWire.createMetadataEntries({
        bfcacheSegmentIdentities: options.identities ?? sourceIdentities,
        interception: options.interception ?? null,
        interceptionContext: options.interception ? "/members/7" : null,
        layoutIds: LAYOUT_IDS,
        rootLayoutTreePath: "/",
        routeId: options.routeId ?? ROUTE_ID,
        slotBindings: options.slotBindings,
      }),
      ...options.entries,
    });
  }

  const page = React.createElement("main", null, "member 7");
  const head = React.createElement("title", null, "member 7");
  const sidebar = React.createElement("aside", null, "member sidebar");

  function createSourceState(routeId: string = ROUTE_ID): AppRouterState {
    return {
      activeOperation: null,
      bfcacheIds: {
        "layout:/": "_b_1_",
        "layout:/members": "_b_2_",
        [MODAL_ID]: "_b_3_",
        [PAGE_ID]: "_b_4_",
        [SIDEBAR_ID]: "_b_5_",
      },
      elements: createElements({
        entries: {
          [HEAD_ID]: head,
          "layout:/": "root layout",
          "layout:/members": "members layout",
          [MODAL_ID]: null,
          [PAGE_ID]: page,
          [routeId]: "source route",
          [SIDEBAR_ID]: sidebar,
        },
        routeId,
        slotBindings: [
          { ownerLayoutId: "layout:/members", slotId: MODAL_ID, state: "default" },
          {
            activeRouteId: routeId,
            ownerLayoutId: "layout:/members",
            slotId: SIDEBAR_ID,
            state: "active",
          },
        ],
      }),
      interception: null,
      interceptionContext: null,
      layoutIds: LAYOUT_IDS,
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/members/7", {}),
      previousNextUrl: null,
      renderId: 0,
      rootLayoutTreePath: "/",
      routeId,
      slotBindings: [
        { ownerLayoutId: "layout:/members", slotId: MODAL_ID, state: "default" },
        {
          activeRouteId: routeId,
          ownerLayoutId: "layout:/members",
          slotId: SIDEBAR_ID,
          state: "active",
        },
      ],
      visibleCommitVersion: 0,
    };
  }

  function createInterceptedElements(
    options: {
      entries?: Record<string, unknown>;
      identities?: Record<string, string>;
      interception?: AppElementsInterception | null;
    } = {},
  ): AppElements {
    return createElements({
      entries: {
        [AppElementsWire.keys.retainedElementIds]: RETAINED_IDS,
        "layout:/": "fresh root layout",
        "layout:/members": "fresh members layout",
        [MODAL_ID]: "photo modal",
        [ROUTE_ID]: "intercepted route",
        ...options.entries,
      },
      identities: options.identities,
      interception: options.interception === undefined ? interception : options.interception,
      slotBindings: [
        {
          activeRouteId: "route:/photos/1",
          interceptionId: "interception:modal",
          interceptionSourceMatchedUrl: "/members/7",
          ownerLayoutId: "layout:/members",
          slotId: MODAL_ID,
          state: "active",
        },
        { ownerLayoutId: "layout:/members", slotId: SIDEBAR_ID, state: "default" },
      ],
    });
  }

  async function approve(
    currentState: AppRouterState,
    nextElements: AppElements,
    options: {
      navigationCommitKind?: "authoritative" | "detached";
      operationLane?: OperationLane;
      payloadOrigin?: AppNavigationPayloadOrigin;
      previousNextUrl?: string;
      reuseCurrentBfcacheIds?: boolean;
      suppliedInterceptionSource?: InterceptionSourceIdentity | null;
      type?: "navigate" | "replace" | "traverse";
    } = {},
  ) {
    const pending = await createPendingNavigationCommit({
      currentState,
      navigationCommitKind: options.navigationCommitKind,
      navigationSnapshot: createClientNavigationRenderSnapshot("https://example.com/photos/1", {}),
      nextElements: Promise.resolve(nextElements),
      operationLane: options.operationLane ?? "navigation",
      payloadOrigin: options.payloadOrigin ?? FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      previousNextUrl: options.previousNextUrl ?? "/members/7",
      renderId: 1,
      reuseCurrentBfcacheIds: options.reuseCurrentBfcacheIds,
      suppliedInterceptionSource: options.suppliedInterceptionSource,
      type: options.type ?? "navigate",
    });
    return approvePendingNavigationCommit({
      activeNavigationId: 1,
      currentState,
      pending,
      routeManifest: createRouteManifestForPendingCommit(currentState, pending),
      startedNavigationId: 1,
      targetHref: "https://example.com/photos/1",
    });
  }

  it.each<{ name: string; operationLane: OperationLane; type: "navigate" | "replace" }>([
    { name: "a navigation", operationLane: "navigation", type: "navigate" },
    { name: "a refresh", operationLane: "refresh", type: "replace" },
    { name: "a server action", operationLane: "server-action", type: "replace" },
  ])("keeps the source page the state shows on $name", async (testCase) => {
    const currentState = createSourceState();
    const approval = await approve(currentState, createInterceptedElements(), testCase);

    expect(approval.approvedCommit).not.toBeNull();
    if (approval.approvedCommit === null) return;
    const nextState = applyApprovedVisibleCommit(currentState, approval.approvedCommit);

    expect(nextState.elements[PAGE_ID]).toBe(page);
    expect(nextState.elements[HEAD_ID]).toBe(head);
    expect(nextState.elements[SIDEBAR_ID]).toBe(sidebar);
    expect(nextState.elements[MODAL_ID]).toBe("photo modal");
    expect(nextState.elements[ROUTE_ID]).toBe("intercepted route");
    expect(nextState.slotBindings).toContainEqual(
      expect.objectContaining({ slotId: SIDEBAR_ID, state: "active" }),
    );
    expect(nextState.slotBindings).toContainEqual(
      expect.objectContaining({ slotId: MODAL_ID, state: "active" }),
    );
    // The kept page keeps its BFCache id, so its client state survives.
    expect(nextState.bfcacheIds[PAGE_ID]).toBe("_b_4_");
    expect(nextState.bfcacheIds[SIDEBAR_ID]).toBe("_b_5_");
    expect(nextState.interception).toEqual(interception);
  });

  it("commits a payload that already carries what it retains", async () => {
    const currentState = createSourceState();
    const supplied = createInterceptedElements({
      entries: { [HEAD_ID]: "fresh head", [PAGE_ID]: "fresh page", [SIDEBAR_ID]: "fresh sidebar" },
    });
    expect(resolveHeldRetainedElementIds(currentState, supplied, "/members/7")).toEqual([]);

    const approval = await approve(currentState, supplied);
    expect(approval.approvedCommit).not.toBeNull();
    if (approval.approvedCommit === null) return;
    const nextState = applyApprovedVisibleCommit(currentState, approval.approvedCommit);

    expect(nextState.elements[PAGE_ID]).toBe("fresh page");
    expect(nextState.elements[HEAD_ID]).toBe("fresh head");
  });

  // The body holds the head's streamed tags only when the head's own render
  // placed them there, as a request-time render can and a prerender doesn't.
  it("keeps a head whose render streamed no body", async () => {
    const currentState = createSourceState();
    const nextElements = createInterceptedElements({
      entries: { [AppElementsWire.keys.retainedElementIds]: [...RETAINED_IDS, BODY_ID] },
    });
    expect(resolveHeldRetainedElementIds(currentState, nextElements, "/members/7")).toEqual(
      RETAINED_IDS,
    );

    const approval = await approve(currentState, nextElements);
    expect(approval.approvedCommit).not.toBeNull();
    if (approval.approvedCommit === null) return;
    const nextState = applyApprovedVisibleCommit(currentState, approval.approvedCommit);

    expect(nextState.elements[HEAD_ID]).toBe(head);
    expect(Object.hasOwn(nextState.elements, BODY_ID)).toBe(false);
  });

  it("keeps the streamed body beside the head it belongs to", async () => {
    const sourceState = createSourceState();
    const body = React.createElement("title", null, "streamed member 7");
    const currentState = {
      ...sourceState,
      elements: { ...sourceState.elements, [BODY_ID]: body },
    };
    const nextElements = createInterceptedElements({
      entries: { [AppElementsWire.keys.retainedElementIds]: [...RETAINED_IDS, BODY_ID] },
    });

    const approval = await approve(currentState, nextElements);
    expect(approval.approvedCommit).not.toBeNull();
    if (approval.approvedCommit === null) return;
    const nextState = applyApprovedVisibleCommit(currentState, approval.approvedCommit);

    expect(nextState.elements[HEAD_ID]).toBe(head);
    expect(nextState.elements[BODY_ID]).toBe(body);
  });

  it("keeps the source's boundary fallbacks beneath the slot owner", async () => {
    const fallbackId = AppElementsWire.encodeRouteFallbackId(ROUTE_ID, 404, 2);
    const fallback = React.createElement("p", null, "member not found");
    const sourceState = createSourceState();
    const currentState = {
      ...sourceState,
      elements: { ...sourceState.elements, [fallbackId]: fallback },
    };
    const nextElements = createInterceptedElements({
      entries: { [AppElementsWire.keys.retainedElementIds]: [...RETAINED_IDS, fallbackId] },
    });
    expect(resolveHeldRetainedElementIds(currentState, nextElements, "/members/7")).toEqual([
      ...RETAINED_IDS,
      fallbackId,
    ]);
    // A state that holds none, as after a 404 document, fetches the source.
    expect(resolveHeldRetainedElementIds(sourceState, nextElements, "/members/7")).toBeNull();

    const approval = await approve(currentState, nextElements);
    expect(approval.approvedCommit).not.toBeNull();
    if (approval.approvedCommit === null) return;
    const nextState = applyApprovedVisibleCommit(currentState, approval.approvedCommit);
    expect(nextState.elements[fallbackId]).toBe(fallback);
    // Only the source's own route keys its fallbacks.
    const otherRouteFallbackId = AppElementsWire.encodeRouteFallbackId("route:/members/8", 404, 2);
    expect(
      resolveHeldRetainedElementIds(
        {
          ...currentState,
          elements: { ...currentState.elements, [otherRouteFallbackId]: fallback },
        },
        createInterceptedElements({
          entries: {
            [AppElementsWire.keys.retainedElementIds]: [...RETAINED_IDS, otherRouteFallbackId],
          },
        }),
        "/members/7",
      ),
    ).toBeNull();
  });

  async function commitIntercepted(nextElements: AppElements): Promise<AppRouterState> {
    const sourceState = createSourceState();
    const approval = await approve(sourceState, nextElements);
    if (approval.approvedCommit === null) throw new Error("expected a commit");
    return applyApprovedVisibleCommit(sourceState, approval.approvedCommit);
  }

  it("keeps the source's head an intercepted state kept", async () => {
    const currentState = await commitIntercepted(createInterceptedElements());

    expect(currentState.elements[HEAD_ID]).toBe(head);
    expect(
      resolveHeldRetainedElementIds(currentState, createInterceptedElements(), "/members/7"),
    ).toEqual(RETAINED_IDS);
  });

  it("keeps no head an intercepted state's own payload carried", async () => {
    const currentState = await commitIntercepted(
      createInterceptedElements({
        entries: {
          [AppElementsWire.keys.retainedElementIds]: [PAGE_ID, SIDEBAR_ID],
          [HEAD_ID]: "photo head",
        },
      }),
    );

    expect(currentState.elements[HEAD_ID]).toBe("photo head");
    expect(
      resolveHeldRetainedElementIds(currentState, createInterceptedElements(), "/members/7"),
    ).toBeNull();
  });

  it("keeps no streamed body beside a head the payload carries", () => {
    const sourceState = createSourceState("route:/members/8");
    const currentState = {
      ...sourceState,
      elements: { ...sourceState.elements, [BODY_ID]: "another render's body" },
    };
    const supplied = createInterceptedElements({
      entries: {
        [AppElementsWire.keys.retainedElementIds]: [...RETAINED_IDS, BODY_ID],
        [HEAD_ID]: "fresh head",
        [PAGE_ID]: "fresh page",
        [SIDEBAR_ID]: "fresh sidebar",
      },
    });

    expect(resolveHeldRetainedElementIds(currentState, supplied, "/members/7")).toEqual([]);
  });

  it.each([
    {
      name: "shows another route",
      state: () => createSourceState("route:/members/8"),
      elements: () => createInterceptedElements(),
    },
    {
      name: "holds a page with another identity",
      state: () => createSourceState(),
      elements: () =>
        createInterceptedElements({
          identities: { ...sourceIdentities, [PAGE_ID]: "identity:member 7 elsewhere" },
        }),
    },
    {
      name: "holds a branch inside a slot with another identity",
      state: () => {
        const state = createSourceState();
        return {
          ...state,
          elements: {
            ...state.elements,
            [SIDEBAR_SEGMENT_ID]: null,
            [AppElementsWire.keys.bfcacheSegmentIdentities]: {
              ...sourceIdentities,
              [SIDEBAR_SEGMENT_ID]: "identity:sidebar members",
            },
          },
        };
      },
      elements: () =>
        createInterceptedElements({
          identities: { ...sourceIdentities, [SIDEBAR_SEGMENT_ID]: "identity:sidebar photos" },
        }),
    },
    {
      name: "doesn't hold the head",
      state: () => {
        const state = createSourceState();
        const { [HEAD_ID]: _head, ...elements } = state.elements;
        return { ...state, elements };
      },
      elements: () => createInterceptedElements(),
    },
    {
      name: "holds a loading shell's empty page",
      state: () => {
        const state = createSourceState();
        return { ...state, elements: { ...state.elements, [PAGE_ID]: null } };
      },
      elements: () => createInterceptedElements(),
    },
    {
      name: "holds a loading shell's empty children slot page",
      state: () => {
        const state = createSourceState();
        const identities = AppElementsWire.readMetadata(state.elements).bfcacheSegmentIdentities;
        return {
          ...state,
          elements: {
            ...state.elements,
            [AppElementsWire.keys.bfcacheSegmentIdentities]: {
              ...identities,
              "slot:children:/members": "identity:member 7 children",
            },
            "slot:children:/members": null,
          },
        };
      },
      elements: () =>
        createInterceptedElements({
          entries: {
            [AppElementsWire.keys.retainedElementIds]: [
              "slot:children:/members",
              SIDEBAR_ID,
              HEAD_ID,
            ],
          },
          identities: {
            ...sourceIdentities,
            "slot:children:/members": "identity:member 7 children",
          },
        }),
    },
    {
      name: "receives a payload for no interception",
      state: () => createSourceState(),
      elements: () => createInterceptedElements({ interception: null }),
    },
    {
      name: "shows the source page with another query",
      state: () => ({
        ...createSourceState(),
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/members/7?tab=b",
          {},
        ),
      }),
      elements: () => createInterceptedElements(),
      previousNextUrl: "/members/7?tab=a",
    },
    {
      name: "holds only another route's head",
      state: () => {
        const state = createSourceState();
        return {
          ...state,
          elements: { ...state.elements, [`${APP_ROUTE_HEAD_ID_PREFIX}route:/members/8`]: head },
        };
      },
      elements: () =>
        createInterceptedElements({
          entries: {
            [AppElementsWire.keys.retainedElementIds]: [
              PAGE_ID,
              SIDEBAR_ID,
              `${APP_ROUTE_HEAD_ID_PREFIX}route:/members/8`,
            ],
          },
        }),
    },
  ])("loads the document when the state $name", async (testCase) => {
    const currentState = testCase.state();
    const nextElements = testCase.elements();
    const previousNextUrl = testCase.previousNextUrl ?? "/members/7";
    expect(resolveHeldRetainedElementIds(currentState, nextElements, previousNextUrl)).toBeNull();

    const approval = await approve(currentState, nextElements, { previousNextUrl });
    expect(approval.approvedCommit).toBeNull();
    expect(approval.decision.disposition).toBe("hard-navigate");
  });

  it("leaves a detached commit it can't complete to its navigation's payload", async () => {
    const state = createSourceState();
    const { [HEAD_ID]: _head, ...elements } = state.elements;
    const approval = await approve({ ...state, elements }, createInterceptedElements(), {
      navigationCommitKind: "detached",
    });

    expect(approval.approvedCommit).toBeNull();
    expect(approval.decision.disposition).toBe("no-commit");
  });

  it("leaves the scroll intent to the navigation's payload when its shell can't commit", async () => {
    const state = createSourceState();
    const { [HEAD_ID]: _head, ...elements } = state.elements;
    const initialState = { ...state, elements };
    const nextElements = createInterceptedElements();
    const routeManifest = createRouteManifestForPendingCommit(
      initialState,
      await createPendingNavigationCommit({
        currentState: initialState,
        navigationSnapshot: createClientNavigationRenderSnapshot(
          "https://example.com/photos/1",
          {},
        ),
        nextElements: Promise.resolve(nextElements),
        operationLane: "navigation",
        payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
        previousNextUrl: "/members/7",
        renderId: 1,
        type: "navigate",
      }),
    );
    const performHardNavigation = vi.fn(() => true);
    const { controller, detach } = createControllerHarness(initialState, {
      getRouteManifest: () => routeManifest,
      performHardNavigation,
    });
    const scrollIntent = beginAppRouterScrollIntent("#photo");

    try {
      const navId = controller.beginNavigation();
      await expect(
        controller.renderNavigationPayload({
          actionType: "navigate",
          createNavigationCommitEffect: () => createCommitEffectMock(),
          historyUpdateMode: "push",
          navigationCommitKind: "detached",
          navigationInitiationState: initialState,
          navigationSnapshot: createClientNavigationRenderSnapshot(
            "https://example.com/photos/1",
            {},
          ),
          navId,
          nextElements: Promise.resolve(nextElements),
          operationLane: "navigation",
          params: {},
          payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
          pendingRouterState: null,
          previousNextUrl: "/members/7",
          scrollIntent,
          targetHref: "https://example.com/photos/1#photo",
        }),
      ).resolves.toBe("no-commit");
      expect(performHardNavigation).not.toHaveBeenCalled();
      expect(getPendingAppRouterScrollIntent()?.id).toBe(scrollIntent.id);
    } finally {
      clearAppRouterScrollIntent();
      detach();
    }
  });

  it("loads the document for a traversal that can't reuse the state's segments", async () => {
    const approval = await approve(createSourceState(), createInterceptedElements(), {
      operationLane: "traverse",
      reuseCurrentBfcacheIds: false,
      type: "traverse",
    });

    expect(approval.approvedCommit).toBeNull();
    expect(approval.decision.disposition).toBe("hard-navigate");
  });

  // A traversal whose history entry no longer holds its tree can reuse the
  // tree this client committed for the intercept, as the visited-response
  // cache stores it. Next.js returns softly to the intercept over its source
  // from any page, so the committed tree shows the source it was committed
  // with, not the page the traversal starts from.
  describe("a traversal back to a committed intercepted tree", () => {
    async function commitIntercept(): Promise<AppElements> {
      const sourceState = createSourceState();
      const approval = await approve(sourceState, createInterceptedElements());
      if (approval.approvedCommit === null) throw new Error("Expected approved visible commit");
      const state = applyApprovedVisibleCommit(sourceState, approval.approvedCommit);
      // The committed tree the visited-response cache stores for the entry.
      return {
        ...state.elements,
        [AppElementsWire.keys.layoutIds]: state.layoutIds,
        [AppElementsWire.keys.retainedElementIds]: [],
        [AppElementsWire.keys.skippedLayoutIds]: [],
        [AppElementsWire.keys.slotBindings]: state.slotBindings,
      };
    }

    it("shows the intercept over the source it was committed with", async () => {
      const committed = await commitIntercept();
      const elsewhere = createState();

      const approval = await approve(elsewhere, committed, {
        operationLane: "traverse",
        payloadOrigin: COMMITTED_CACHE_APP_NAVIGATION_PAYLOAD_ORIGIN,
        suppliedInterceptionSource: resolveCommittedInterceptionSource(committed),
        type: "traverse",
      });

      expect(approval.approvedCommit).not.toBeNull();
      if (approval.approvedCommit === null) return;
      const nextState = applyApprovedVisibleCommit(elsewhere, approval.approvedCommit);
      expect(nextState.elements[PAGE_ID]).toBe(page);
      expect(nextState.elements[MODAL_ID]).toBe("photo modal");
      expect(nextState.interception).toEqual(interception);

      // Against the page it starts from, the proof names no visible source.
      const unsupplied = await approve(elsewhere, committed, {
        operationLane: "traverse",
        payloadOrigin: COMMITTED_CACHE_APP_NAVIGATION_PAYLOAD_ORIGIN,
        type: "traverse",
      });
      expect(unsupplied.decision.disposition).toBe("hard-navigate");
    });

    it("names the proof's source only for a tree that holds the slot's layout", async () => {
      const committed = await commitIntercept();
      expect(resolveCommittedInterceptionSource(committed)).toEqual({
        matchedUrl: "/members/7",
        routeId: ROUTE_ID,
      });

      const { "layout:/members": _layout, ...withoutOwnerLayout } = committed;
      expect(resolveCommittedInterceptionSource(withoutOwnerLayout)).toBeNull();
      expect(resolveCommittedInterceptionSource(createInterceptedElements())).toBeNull();
      expect(resolveCommittedInterceptionSource(createSourceState().elements)).toBeNull();

      // Without the source the tree holds, the visible page is no source of
      // the intercept and the traversal loads the document.
      const approval = await approve(createState(), withoutOwnerLayout, {
        operationLane: "traverse",
        payloadOrigin: COMMITTED_CACHE_APP_NAVIGATION_PAYLOAD_ORIGIN,
        suppliedInterceptionSource: resolveCommittedInterceptionSource(withoutOwnerLayout),
        type: "traverse",
      });
      expect(approval.approvedCommit).toBeNull();
      expect(approval.decision.disposition).toBe("hard-navigate");
    });

    // The cache keys an intercepted tree by its source's pathname, so a later
    // intercept from the same page with another search replaces it. Next.js
    // restores each history entry's own tree, so a traversal to an entry that
    // names another source URL renders afresh instead.
    it("is reused only for the history entry's own source URL", async () => {
      const committed = await commitIntercept();
      const createEntry = (elements: AppElements | undefined, previousNextUrl: string | null) =>
        createVisitedResponseCacheEntry({
          elements,
          now: 0,
          params: {},
          previousNextUrl,
          response: {
            buffer: new ArrayBuffer(0),
            contentType: "text/x-component",
            paramsHeader: null,
            renderedPathAndSearch: null,
            url: "/photos/1.rsc",
          },
        });
      const entry = createEntry(committed, "/members/7?tab=b");

      expect(isVisitedResponseCacheEntryForPreviousNextUrl(entry, "/members/7?tab=b")).toBe(true);
      expect(isVisitedResponseCacheEntryForPreviousNextUrl(entry, "/members/7?tab=a")).toBe(false);
      expect(isVisitedResponseCacheEntryForPreviousNextUrl(entry, "/members/7")).toBe(false);
      expect(
        isVisitedResponseCacheEntryForPreviousNextUrl(createEntry(committed, null), "/members/7"),
      ).toBe(false);
      // Trees and responses without an intercept are the target's own render.
      expect(
        isVisitedResponseCacheEntryForPreviousNextUrl(
          createEntry(createSourceState().elements, null),
          "/members/7?tab=a",
        ),
      ).toBe(true);
      expect(
        isVisitedResponseCacheEntryForPreviousNextUrl(createEntry(undefined, null), "/members/7"),
      ).toBe(true);
    });
  });

  it("never classifies a payload that retains elements as complete", () => {
    expect(
      isCompleteAppPayloadMetadata(AppElementsWire.readMetadata(createInterceptedElements())),
    ).toBe(false);
  });

  it("rejects a retained id that names no element", () => {
    expect(() =>
      AppElementsWire.readMetadata({
        ...createInterceptedElements(),
        [AppElementsWire.keys.retainedElementIds]: ["__route"],
      }),
    ).toThrow(/__retainedElementIds/);
  });
});
