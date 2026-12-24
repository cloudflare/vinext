import { restoreBasePath, stripBasePath } from "../utils/base-path.js";
import type { BrowserRouteManifest } from "../routing/browser-route-manifest.js";
import {
  AppElementsWire,
  bindAppElementsSlotRefreshPathAndSearch,
  getMountedSlotIds,
  getMountedSlotIdsHeader,
  type AppElements,
  type AppElementsInterception,
  type AppElementsSlotBinding,
} from "./app-elements.js";
import { holdsSkippedLayouts } from "./app-mounted-layouts.js";
import { resolveHeldRetainedElementIds } from "./app-retained-elements.js";
import { createRscRequestHeaders } from "./app-rsc-cache-busting.js";
import {
  NEXT_ACTION_HEADER,
  RSC_ACTION_HEADER,
  VINEXT_INTERCEPTION_CONTEXT_HEADER,
  VINEXT_MOUNTED_SLOTS_HEADER,
} from "./headers.js";
import {
  NavigationTraceReasonCodes,
  createNavigationLifecycleTraceFields,
  createNavigationTrace,
  type NavigationTrace,
  type NavigationTraceFields,
} from "./navigation-trace.js";
import { createCacheEntryReuseProof, type CacheEntryReuseProof } from "./cache-proof.js";
import {
  navigationPlanner,
  resolveDefaultOrUnmatchedSlotPersistenceForLayouts,
  type InterceptionSourceIdentity,
  type MountedParallelSlotSnapshot,
  type NavigationDecision,
  type OperationLane,
  type OperationToken,
  type RouteSnapshot,
} from "./navigation-planner.js";
import { verifyOperationTokenForCommit, type VerifiedOperationToken } from "./operation-token.js";
import {
  createSnapshotPathAndSearch,
  type ClientNavigationRenderSnapshot,
} from "vinext/shims/navigation";
import { bindAppElementsRenderedSearch } from "vinext/shims/slot";
import { normalizePathnameForRouteMatch } from "../routing/utils.js";
import { normalizePath } from "./normalize-path.js";
import type { BfcacheIdMap } from "./app-history-state.js";
import { createNextBfcacheIdMap } from "./app-bfcache-identity.js";

export {
  createBfcacheSegmentIdentityMap,
  createInitialBfcacheIdMap,
  createNextBfcacheIdMap,
  preserveBfcacheIdsForMergedElements,
} from "./app-bfcache-identity.js";

export {
  createAppOwnedHistoryState,
  createExternalHistoryStatePreservingMetadata,
  createHistoryStateWithTreeSnapshotId,
  createHistoryStateWithNavigationMetadata,
  createHistoryStateWithPreviousNextUrl,
  isExternalHistoryState,
  isHistoryStateBfcacheVersionCurrent,
  readHistoryStateBfcacheIds,
  readHistoryStateBfcacheVersion,
  readHistoryStateActiveSlotPaths,
  readHistoryStatePreviousNextUrl,
  readHistoryStateTraversalIndex,
  readHistoryStateTraversalKeptSlotPaths,
  readHistoryStateTraversalSourcePaths,
  resolveActiveSlotPaths,
  resolveHistoryTraversalIntent,
  type ActiveSlotPath,
  type HistoryTraversalIntent,
} from "./app-history-state.js";

export type { OperationLane } from "./navigation-planner.js";

type OperationRecordBase = {
  id: number;
  lane: OperationLane;
  navigationCommitKind?: "authoritative" | "detached";
  navigationId?: number;
  startedVisibleCommitVersion: number;
};

export type PendingOperationRecord = OperationRecordBase & {
  state: "pending";
};

export type CommittedOperationRecord = OperationRecordBase & {
  state: "committed";
  visibleCommitVersion: number;
};

type OperationRecord = PendingOperationRecord | CommittedOperationRecord;

export type AppRouterState = {
  activeOperation: OperationRecord | null;
  bfcacheIds: BfcacheIdMap;
  elements: AppElements;
  interception: AppElementsInterception | null;
  interceptionContext: string | null;
  layoutIds: readonly string[];
  previousNextUrl: string | null;
  renderId: number;
  navigationSnapshot: ClientNavigationRenderSnapshot;
  rootLayoutTreePath: string | null;
  routeId: string;
  slotBindings: readonly AppElementsSlotBinding[];
  visibleCommitVersion: number;
};

export type AppRouterAction = {
  bfcacheIds: BfcacheIdMap;
  cacheEntryReuseProof?: CacheEntryReuseProof;
  elements: AppElements;
  interception: AppElementsInterception | null;
  interceptionContext: string | null;
  layoutIds: readonly string[];
  navigationSnapshot: ClientNavigationRenderSnapshot;
  operation: PendingOperationRecord;
  previousNextUrl: string | null;
  renderId: number;
  rootLayoutTreePath: string | null;
  reuseCurrentBfcacheIds: boolean;
  routeId: string;
  skippedLayoutIds: readonly string[];
  slotBindings: readonly AppElementsSlotBinding[];
  type: "navigate" | "replace" | "traverse";
};

export type PendingNavigationCommit = {
  action: AppRouterAction;
  cacheEntryReuseProof?: CacheEntryReuseProof;
  interception: AppElementsInterception | null;
  interceptionContext: string | null;
  previousNextUrl: string | null;
  rootLayoutTreePath: string | null;
  routeId: string;
  restoredHistorySnapshot?: boolean;
  skippedLayoutIds: readonly string[];
  // The source beneath the intercepted tree a traversal restores, which this
  // client committed over that source.
  suppliedInterceptionSource?: InterceptionSourceIdentity;
};

export type AppNavigationPayloadOrigin = Readonly<
  { origin: "committed-cache" } | { origin: "fresh" } | { origin: "visited-cache" }
>;

export const COMMITTED_CACHE_APP_NAVIGATION_PAYLOAD_ORIGIN: AppNavigationPayloadOrigin = {
  origin: "committed-cache",
};

export const FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN: AppNavigationPayloadOrigin = {
  origin: "fresh",
};
export const VISITED_CACHE_APP_NAVIGATION_PAYLOAD_ORIGIN: AppNavigationPayloadOrigin = {
  origin: "visited-cache",
};

type PendingNavigationCommitDisposition = "dispatch" | "hard-navigate" | "skip";
type CacheRestorableAppPayloadMetadata = Readonly<{
  cacheEntryReuseProof?: CacheEntryReuseProof;
  dynamicStaleTimeSeconds?: number;
  retainedElementIds: readonly string[];
  skippedLayoutIds: readonly string[];
}>;
type DispatchPendingNavigationCommitDispositionDecision = {
  disposition: "dispatch";
  preserveAbsentSlots: boolean;
  preserveElementIds: readonly string[];
  preservePreviousSlotIds: readonly string[];
  // Elements the payload left for the client to keep, kept from the current
  // state whatever the lane's own preservation rules would keep.
  retainedElementIds?: readonly string[];
  trace: NavigationTrace;
};
type NonDispatchPendingNavigationCommitDispositionDecision = {
  disposition: Exclude<PendingNavigationCommitDisposition, "dispatch">;
  preserveElementIds: readonly [];
  trace: NavigationTrace;
};
type PendingNavigationCommitDispositionDecision =
  | DispatchPendingNavigationCommitDispositionDecision
  | NonDispatchPendingNavigationCommitDispositionDecision;

function createOperationRecord(options: {
  id: number;
  lane: OperationLane;
  navigationCommitKind?: "authoritative" | "detached";
  navigationId?: number;
  startedVisibleCommitVersion: number;
}): PendingOperationRecord {
  return {
    id: options.id,
    lane: options.lane,
    ...(options.navigationCommitKind !== undefined
      ? { navigationCommitKind: options.navigationCommitKind }
      : {}),
    ...(options.navigationId !== undefined ? { navigationId: options.navigationId } : {}),
    startedVisibleCommitVersion: options.startedVisibleCommitVersion,
    state: "pending",
  };
}

export function isCompleteAppPayloadMetadata(metadata: CacheRestorableAppPayloadMetadata): boolean {
  return metadata.skippedLayoutIds.length === 0 && metadata.retainedElementIds.length === 0;
}

export function isCacheRestorableAppPayloadMetadata(
  metadata: CacheRestorableAppPayloadMetadata,
): metadata is CacheRestorableAppPayloadMetadata & { cacheEntryReuseProof: CacheEntryReuseProof } {
  return metadata.cacheEntryReuseProof !== undefined && isCompleteAppPayloadMetadata(metadata);
}

function requiresCacheEntryReuseProof(origin: AppNavigationPayloadOrigin): boolean {
  switch (origin.origin) {
    case "committed-cache":
    case "fresh":
      return false;
    case "visited-cache":
      return true;
    default: {
      const _exhaustive: never = origin;
      throw new Error("[vinext] Unknown App Router payload origin: " + String(_exhaustive));
    }
  }
}

function normalizeNavigationSnapshotMatchedUrl(pathname: string): string {
  return normalizePath(normalizePathnameForRouteMatch(pathname));
}

function createRouteSnapshotRouteId(options: {
  interception: AppElementsInterception | null;
  routeId: string;
}): string {
  if (options.interception !== null) return options.routeId;

  const parsed = AppElementsWire.parseElementKey(options.routeId);
  if (parsed?.kind !== "route" || parsed.interceptionContext === null) {
    return options.routeId;
  }

  // A context suffix keeps AppElements render keys partitioned, but without
  // explicit interception proof it is not semantic route authority.
  return AppElementsWire.encodeRouteId(parsed.path, null);
}

export function resolveInterceptionContextFromPreviousNextUrl(
  previousNextUrl: string | null,
  basePath: string = "",
): string | null {
  if (previousNextUrl === null) {
    return null;
  }

  const parsedUrl = new URL(previousNextUrl, "http://localhost");
  return stripBasePath(parsedUrl.pathname, basePath);
}

type ResolveServerActionRequestStateOptions = {
  actionId: string;
  basePath: string;
  elements: AppElements;
  interceptionContext?: string | null;
  previousNextUrl: string | null;
};

type ResolveServerActionRequestStateResult = {
  headers: Headers;
};

/**
 * Pure: builds the fetch Headers for a server-action POST. Carries the same
 * interception-context and mounted-slots headers the refresh path already
 * sends, so the server-action re-render can rebuild the intercepted tree
 * instead of replacing it with the direct route.
 *
 * Next.js sends `Next-URL: state.previousNextUrl || state.nextUrl` on action
 * POSTs when `hasInterceptionRouteInCurrentTree(state.tree)`. Vinext's
 * X-Vinext-Interception-Context is the equivalent signal for the server-side
 * `findIntercept` lookup.
 */
export function resolveServerActionRequestState(
  options: ResolveServerActionRequestStateOptions,
): ResolveServerActionRequestStateResult {
  const headers = createRscRequestHeaders();
  headers.set(RSC_ACTION_HEADER, options.actionId);
  headers.set(NEXT_ACTION_HEADER, options.actionId);

  const interceptionContext =
    resolveInterceptionContextFromPreviousNextUrl(options.previousNextUrl, options.basePath) ??
    options.interceptionContext ??
    null;
  if (interceptionContext !== null) {
    headers.set(VINEXT_INTERCEPTION_CONTEXT_HEADER, interceptionContext);
  }

  const mountedSlotsHeader = getMountedSlotIdsHeader(options.elements);
  if (mountedSlotsHeader !== null) {
    headers.set(VINEXT_MOUNTED_SLOTS_HEADER, mountedSlotsHeader);
  }

  return { headers };
}

export function resolvePendingNavigationCommitDispositionDecision(options: {
  activeNavigationId: number;
  currentState: AppRouterState;
  pending: PendingNavigationCommit;
  routeManifest?: BrowserRouteManifest | null;
  startedNavigationId: number;
  targetHref?: string;
}): PendingNavigationCommitDispositionDecision {
  const traceFields = createPendingNavigationTraceFields(options);
  const targetSnapshot = createPendingRouteSnapshot(options.pending);
  const token = createPendingNavigationOperationToken({
    pending: options.pending,
    routeManifest: options.routeManifest ?? null,
    startedNavigationId: options.startedNavigationId,
    targetSnapshot,
  });

  if (
    options.pending.action.operation.navigationCommitKind === "detached" &&
    options.currentState.activeOperation?.navigationId === options.startedNavigationId &&
    options.currentState.activeOperation.navigationCommitKind === "authoritative"
  ) {
    return {
      disposition: "skip",
      preserveElementIds: [],
      trace: createNavigationTrace(NavigationTraceReasonCodes.staleOperation, traceFields),
    };
  }

  // OperationToken is the single eligibility authority for commit approval: a
  // result may enter commit approval only if its token proves it belongs to the
  // active navigation and the visible commit version it started from is still
  // current. The token verifies; ApprovedVisibleCommit (downstream) mutates.
  // A detached/optimistic payload and the authoritative payload that follows
  // are two renders in one navigation lifecycle. The first visible commit may
  // advance the version, but it does not supersede its own authoritative data.
  const isAuthoritativeSameNavigationHandoff =
    options.currentState.activeOperation?.navigationId === options.startedNavigationId &&
    options.currentState.activeOperation.navigationCommitKind === "detached" &&
    options.pending.action.operation.navigationCommitKind === "authoritative";
  // A commit approved under an older navigation id can still advance the
  // version: React may render a superseded navigation's tree, or a server
  // action's revalidation, only after this navigation started. Commits are
  // approved only while their navigation id is active, so that state was
  // dispatched before this navigation began. As in Next.js, the latest
  // navigation commits on top of it. HMR passes its render id as
  // startedNavigationId, so only a pending navigation compares ids.
  const isOlderNavigationCommit =
    options.pending.action.operation.navigationId === options.startedNavigationId &&
    options.currentState.activeOperation?.navigationId !== undefined &&
    options.currentState.activeOperation.navigationId < options.startedNavigationId;
  const visibleCommitVersion =
    isAuthoritativeSameNavigationHandoff || isOlderNavigationCommit
      ? options.pending.action.operation.startedVisibleCommitVersion
      : options.currentState.visibleCommitVersion;
  const verdict = verifyOperationTokenForCommit(token, {
    activeNavigationId: options.activeNavigationId,
    visibleCommitVersion,
  });
  if (!verdict.authorized) {
    // staleOperation — the navigation that created `pending` was superseded, or
    // visible state advanced after it started. The latter happens when a
    // synchronous history snapshot restore (restoreHistoryStateSnapshot, see
    // app-browser-entry.ts popstate handler) bumps visibleCommitVersion before
    // an in-flight async RSC traverse resolves. The authoritative commit wins;
    // the stale async payload is intentionally discarded.
    return {
      disposition: "skip",
      preserveElementIds: [],
      trace: createNavigationTrace(NavigationTraceReasonCodes.staleOperation, traceFields),
    };
  }

  const decision = mapNavigationDecisionToPendingDisposition(
    planPendingRootBoundaryFlightResponse({
      currentState: options.currentState,
      pending: options.pending,
      routeManifest: options.routeManifest ?? null,
      targetHref: options.targetHref,
      targetSnapshot,
      token: verdict.token,
      traceFields,
    }),
  );

  return mergeRetainedElementPreservation({
    currentState: options.currentState,
    decision: mergeSkippedLayoutPreservation({
      currentState: options.currentState,
      decision,
      pending: options.pending,
    }),
    pending: options.pending,
  });
}

function createPendingNavigationTraceFields(options: {
  activeNavigationId: number;
  currentState: AppRouterState;
  pending: PendingNavigationCommit;
  startedNavigationId: number;
  targetHref?: string;
}): NavigationTraceFields {
  return {
    ...createNavigationLifecycleTraceFields({
      activeNavigationId: options.activeNavigationId,
      currentRootLayoutTreePath: options.currentState.rootLayoutTreePath,
      currentVisibleCommitVersion: options.currentState.visibleCommitVersion,
      nextRootLayoutTreePath: options.pending.rootLayoutTreePath,
      startedNavigationId: options.startedNavigationId,
      startedVisibleCommitVersion: options.pending.action.operation.startedVisibleCommitVersion,
    }),
    ...(options.targetHref !== undefined ? { targetHref: options.targetHref } : {}),
  };
}

function createMountedParallelSlotSnapshots(
  elements: AppElements,
): readonly MountedParallelSlotSnapshot[] {
  const snapshots: MountedParallelSlotSnapshot[] = [];
  for (const slotId of getMountedSlotIds(elements)) {
    const parsed = AppElementsWire.parseElementKey(slotId);
    if (parsed?.kind !== "slot") continue;
    snapshots.push({
      ownerLayoutId: AppElementsWire.encodeLayoutId(parsed.treePath),
      slotId,
    });
  }
  return snapshots;
}

function createVisibleRouteSnapshot(state: AppRouterState): RouteSnapshot {
  const displayUrl = createSnapshotPathAndSearch(state.navigationSnapshot);
  const matchedUrl =
    state.interception?.targetMatchedUrl ??
    normalizeNavigationSnapshotMatchedUrl(state.navigationSnapshot.pathname);
  return {
    displayUrl,
    interception: state.interception,
    interceptionContext: state.interceptionContext,
    layoutIds: state.layoutIds,
    // `displayUrl` preserves the browser-visible URL for decisions and traces.
    // `matchedUrl` uses the route-state canonical pathname, matching the
    // server's segment-decoded representation without changing user-facing
    // navigation state such as usePathname().
    matchedUrl,
    mountedParallelSlots: createMountedParallelSlotSnapshots(state.elements),
    rootBoundaryId: state.rootLayoutTreePath,
    routeId: createRouteSnapshotRouteId({
      interception: state.interception,
      routeId: state.routeId,
    }),
    slotBindings: state.slotBindings,
    wholeInterceptionSource: AppElementsWire.readMetadata(state.elements).wholeInterceptionSource,
  };
}

function createPendingRouteSnapshot(pending: PendingNavigationCommit): RouteSnapshot {
  const displayUrl = createSnapshotPathAndSearch(pending.action.navigationSnapshot);
  const matchedUrl =
    pending.action.interception?.targetMatchedUrl ??
    normalizeNavigationSnapshotMatchedUrl(pending.action.navigationSnapshot.pathname);
  return {
    displayUrl,
    interception: pending.action.interception,
    interceptionContext: pending.action.interceptionContext,
    layoutIds: pending.action.layoutIds,
    // See createVisibleRouteSnapshot: matchedUrl intentionally models the route
    // identity, not the address bar URL.
    matchedUrl,
    mountedParallelSlots: createMountedParallelSlotSnapshots(pending.action.elements),
    rootBoundaryId: pending.rootLayoutTreePath,
    routeId: createRouteSnapshotRouteId({
      interception: pending.action.interception,
      routeId: pending.routeId,
    }),
    slotBindings: pending.action.slotBindings,
    wholeInterceptionSource: AppElementsWire.readMetadata(pending.action.elements)
      .wholeInterceptionSource,
  };
}

function createPendingNavigationOperationToken(options: {
  pending: PendingNavigationCommit;
  routeManifest: BrowserRouteManifest | null;
  startedNavigationId: number;
  targetSnapshot: RouteSnapshot;
}): OperationToken {
  return {
    baseVisibleCommitVersion: options.pending.action.operation.startedVisibleCommitVersion,
    deploymentVersion: null,
    graphVersion: options.routeManifest?.graphVersion ?? null,
    lane: options.pending.action.operation.lane,
    // The lifecycle navigation id the operation started under. operationId
    // (renderId) cannot answer "belongs to the active navigation?" because it is
    // a per-render counter; navigationId carries that lifecycle authority.
    navigationId: options.startedNavigationId,
    operationId: options.pending.action.operation.id,
    targetSnapshotFingerprint: createRootBoundarySnapshotFingerprint(options.targetSnapshot),
  };
}

function createRootBoundarySnapshotFingerprint(snapshot: RouteSnapshot): string {
  return `${snapshot.routeId}|root:${snapshot.rootBoundaryId ?? "unknown"}`;
}

function planPendingRootBoundaryFlightResponse(options: {
  currentState: AppRouterState;
  pending: PendingNavigationCommit;
  routeManifest: BrowserRouteManifest | null;
  targetHref?: string;
  // The token has already passed commit eligibility (verifyOperationTokenForCommit)
  // in the disposition gate above. Requiring the verified brand here makes that
  // ordering a compile-time guarantee: the planner cannot be reached with an
  // unverified token.
  token: VerifiedOperationToken;
  targetSnapshot: RouteSnapshot;
  traceFields: NavigationTraceFields;
}): NavigationDecision {
  const cacheEntryReuseProof = options.pending.cacheEntryReuseProof;

  // #726-CORE-07/08 keeps the browser state layer as the lifecycle gate and
  // only translates committed AppElements metadata into planner snapshots.
  // RouteManifest now supplies graph-owned route topology while snapshots
  // continue to carry runtime state such as visible slot content.
  return navigationPlanner.plan({
    routeManifest: options.routeManifest,
    state: {
      nextOperationToken: options.token,
      traceFields: options.traceFields,
      visibleCommitVersion: options.currentState.visibleCommitVersion,
      visibleSnapshot: createVisibleRouteSnapshot(options.currentState),
    },
    event: {
      kind: "flightResponseArrived",
      result: {
        ...(cacheEntryReuseProof ? { cacheEntryReuseProof } : {}),
        ...(options.pending.restoredHistorySnapshot ? { restoredHistorySnapshot: true } : {}),
        ...(options.pending.suppliedInterceptionSource
          ? { suppliedInterceptionSource: options.pending.suppliedInterceptionSource }
          : {}),
        // Approval call sites must pass the executor's targetHref so the
        // planner trace and future hard-nav executor agree with the browser
        // URL. The fallback remains for lower-level tests and direct disposition
        // callers that exercise only snapshot-derived planner semantics.
        href: options.targetHref ?? options.targetSnapshot.displayUrl,
        targetSnapshot: options.targetSnapshot,
      },
      token: options.token,
    },
  });
}

function mapNavigationDecisionToPendingDisposition(
  decision: NavigationDecision,
): PendingNavigationCommitDispositionDecision {
  switch (decision.kind) {
    case "proposeCommit":
      return {
        disposition: "dispatch",
        preserveAbsentSlots: decision.proposal.preserveAbsentSlots,
        preserveElementIds: decision.proposal.preserveElementIds,
        preservePreviousSlotIds: decision.proposal.preservePreviousSlotIds,
        trace: decision.trace,
      };
    case "hardNavigate":
      return { disposition: "hard-navigate", preserveElementIds: [], trace: decision.trace };
    case "noCommit":
      return { disposition: "skip", preserveElementIds: [], trace: decision.trace };
    case "requestWork":
      throw new Error(
        `[vinext] Root-boundary commit planning returned requestWork (${decision.work.kind}); flightResponseArrived should never request work`,
      );
    default: {
      const _exhaustive: never = decision;
      throw new Error("[vinext] Unknown navigation decision: " + String(_exhaustive));
    }
  }
}

function mergeSkippedLayoutPreservation(options: {
  currentState: AppRouterState;
  decision: PendingNavigationCommitDispositionDecision;
  pending: PendingNavigationCommit;
}): PendingNavigationCommitDispositionDecision {
  if (options.decision.disposition !== "dispatch") return options.decision;
  if (options.pending.skippedLayoutIds.length === 0) return options.decision;
  // A payload left out layouts this navigation's client named. The navigation
  // refetches a whole payload when its state no longer holds one, so one that
  // still can't be restored commits as a document navigation, never as a tree
  // missing a layout.
  if (!holdsSkippedLayouts(options.currentState, options.pending.action.elements)) {
    return { disposition: "hard-navigate", preserveElementIds: [], trace: options.decision.trace };
  }

  const currentLayoutIds = new Set(options.currentState.layoutIds);
  const targetLayoutIds = new Set(options.pending.action.layoutIds);
  const preserveElementIds = [...options.decision.preserveElementIds];
  const seenPreservedIds = new Set(preserveElementIds);
  const newlyPreservedLayoutIds: string[] = [];

  for (const id of options.pending.skippedLayoutIds) {
    if (seenPreservedIds.has(id)) continue;
    if (AppElementsWire.parseElementKey(id)?.kind !== "layout") continue;
    // Set membership here is intentionally broader than the planner's
    // prefix-based persistence (resolveSameLayoutAncestorPersistenceForTopologies
    // breaks at the first divergence). The server only leaves out layouts the
    // client named with the same segment identity, checked above, so
    // preserving each one, together with its owned slots derived below, is
    // sound regardless of ancestor-chain position.
    if (!currentLayoutIds.has(id) || !targetLayoutIds.has(id)) continue;
    if (!Object.hasOwn(options.currentState.elements, id)) continue;

    preserveElementIds.push(id);
    seenPreservedIds.add(id);
    newlyPreservedLayoutIds.push(id);
  }

  if (newlyPreservedLayoutIds.length === 0) {
    return options.decision;
  }

  // Restoring a skipped layout into preserveElementIds without restoring the
  // default/unmatched parallel slots it owns would break the planner invariant
  // documented at resolveCurrentRootBoundaryCommitElementPersistence: every
  // preserved slot's owner layout is present in preserveElementIds, and vice
  // versa. The topology-unknown path returns empty slot persistence, so a
  // slot-owning layout skipped server-side would otherwise commit with a
  // missing slot (mergeElements starts from the next payload and, with
  // preserveAbsentSlots: false, never restores it). Derive the owned slots the
  // same way the planner does so the preserved layout keeps its slot content.
  const preservePreviousSlotIds = mergeSkippedLayoutSlotPreservation({
    currentSlotBindings: options.currentState.slotBindings,
    preservePreviousSlotIds: options.decision.preservePreviousSlotIds,
    skippedLayoutIds: newlyPreservedLayoutIds,
    targetSlotBindings: options.pending.action.slotBindings,
  });

  return {
    ...options.decision,
    preserveElementIds,
    preservePreviousSlotIds,
  };
}

function mergeRetainedElementPreservation(options: {
  currentState: AppRouterState;
  decision: PendingNavigationCommitDispositionDecision;
  pending: PendingNavigationCommit;
}): PendingNavigationCommitDispositionDecision {
  if (options.decision.disposition !== "dispatch") return options.decision;
  const retainedElementIds = resolveHeldRetainedElementIds(
    options.currentState,
    options.pending.action.elements,
    options.pending.previousNextUrl,
  );
  if (retainedElementIds?.length === 0) return options.decision;
  // The navigation fetches what its state doesn't hold before it commits, so
  // a payload that still names elements the state can't keep commits as a
  // document navigation, never as a tree missing them. A detached commit only
  // shows early what its navigation's own payload commits, so it leaves that
  // payload to decide.
  if (retainedElementIds === null || !options.pending.action.reuseCurrentBfcacheIds) {
    return {
      disposition:
        options.pending.action.operation.navigationCommitKind === "detached"
          ? "skip"
          : "hard-navigate",
      preserveElementIds: [],
      trace: options.decision.trace,
    };
  }
  return { ...options.decision, retainedElementIds };
}

function mergeSkippedLayoutSlotPreservation(options: {
  currentSlotBindings: readonly AppElementsSlotBinding[];
  preservePreviousSlotIds: readonly string[];
  skippedLayoutIds: readonly string[];
  targetSlotBindings: readonly AppElementsSlotBinding[];
}): readonly string[] {
  const ownedSlotIds = resolveDefaultOrUnmatchedSlotPersistenceForLayouts({
    currentSlotBindings: options.currentSlotBindings,
    preservedLayoutIds: options.skippedLayoutIds,
    targetSlotBindings: options.targetSlotBindings,
  });
  if (ownedSlotIds.length === 0) return options.preservePreviousSlotIds;

  const preservePreviousSlotIds = [...options.preservePreviousSlotIds];
  const seenSlotIds = new Set(preservePreviousSlotIds);
  for (const slotId of ownedSlotIds) {
    if (seenSlotIds.has(slotId)) continue;
    preservePreviousSlotIds.push(slotId);
    seenSlotIds.add(slotId);
  }
  return preservePreviousSlotIds;
}

type CreatePendingNavigationCommitOptions = {
  // Baseline for bfcacheId diffing, skip-preservation, and
  // startedVisibleCommitVersion — not necessarily the live router state.
  // Navigation callers must pass the state captured when the navigation
  // began, not a live read, or a later hop's preparation can reuse identities
  // from a state a detached commit already replaced. HMR is the one caller
  // that legitimately wants the live state, since it has no prior navigation
  // start to anchor to.
  currentState: AppRouterState;
  navigationCommitKind?: "authoritative" | "detached";
  navigationId?: number;
  navigationSnapshot: ClientNavigationRenderSnapshot;
  operationLane: OperationLane;
  payloadOrigin: AppNavigationPayloadOrigin;
  // Advisory: non-intercepted responses clear this even when callers pass the
  // current visible previousNextUrl.
  previousNextUrl?: string | null;
  renderId: number;
  restoredBfcacheIds?: BfcacheIdMap | null;
  reuseCurrentBfcacheIds?: boolean;
  suppliedInterceptionSource?: InterceptionSourceIdentity | null;
  type: "navigate" | "replace" | "traverse";
};

// Next.js's interception markers, which only an intercepting route's
// segments start with.
const INTERCEPTION_MARKERS = ["(..)(..)", "(.)", "(..)", "(...)"] as const;

function isInterceptionMarkerSegment(segment: string): boolean {
  return INTERCEPTION_MARKERS.some((marker) => segment.startsWith(marker));
}

/** Whether a payload renders a sibling intercept, the intercepting route's own page. */
export function rendersSiblingIntercept(metadata: {
  interceptionContext: string | null;
  sourcePage: string | null;
}): boolean {
  return (
    metadata.interceptionContext !== null &&
    metadata.sourcePage !== null &&
    metadata.sourcePage.split("/").some(isInterceptionMarkerSegment)
  );
}

export type NavigationInterceptionSource = {
  /** The source the entry keeps, which its navigations send. */
  previousNextUrl: string | null;
  /**
   * The path of the intercepting route's tree the entry renders, which decides
   * whether a navigation intercepts, or null when the kept source decides.
   */
  pathname: string | null;
};

/**
 * Where navigations and prefetches from an entry take their interception
 * context. An intercepted entry sends the source it keeps. One that renders an
 * intercepting route's own tree, a sibling intercept or a whole intercepting
 * route, intercepts only the targets that tree's path intercepts, as Next.js's
 * `nextUrl` stops at the interception marker: the path of the folders above
 * the marker, with the source's values for their params. Those navigations
 * still send the source it keeps, a page the server can check, and its
 * refreshes and traversals send it whatever their target.
 */
export function resolveNavigationInterceptionSource(
  state: Pick<AppRouterState, "elements" | "previousNextUrl">,
  basePath: string,
): NavigationInterceptionSource {
  const source = resolveInterceptionContextFromPreviousNextUrl(state.previousNextUrl, basePath);
  const metadata = AppElementsWire.readMetadata(state.elements);
  const segments = metadata.sourcePage?.slice(1).split("/") ?? [];
  const markerIndex = segments.findIndex(isInterceptionMarkerSegment);
  // A whole intercepting route's source page runs through the slot's folders
  // to the marker; one without a marker stops at the owner.
  const ownerSegments =
    source === null
      ? null
      : metadata.wholeInterceptionSource !== null
        ? segments.slice(0, markerIndex === -1 ? -1 : markerIndex)
        : rendersSiblingIntercept(metadata)
          ? segments.slice(0, markerIndex)
          : null;
  if (source === null || ownerSegments === null) {
    return { previousNextUrl: state.previousNextUrl, pathname: null };
  }
  const pathSegments = ownerSegments.filter((segment) => !/^\(.*\)$/.test(segment));
  const ownerPath = pathSegments.some((segment) => /^\[{1,2}\.\.\./.test(segment))
    ? source
    : `/${source.split("/").filter(Boolean).slice(0, pathSegments.length).join("/")}`;
  return { previousNextUrl: state.previousNextUrl, pathname: restoreBasePath(ownerPath, basePath) };
}

export function createPendingNavigationCommitFromElements(
  options: CreatePendingNavigationCommitOptions & { nextElements: AppElements },
): PendingNavigationCommit {
  // The slots this response rendered are refetched at the URL it was
  // committed for, the snapshot's pathname and search.
  const elements = bindAppElementsSlotRefreshPathAndSearch(
    options.nextElements,
    createSnapshotPathAndSearch(options.navigationSnapshot),
  );
  // Before any merge into the visible tree: a page still streaming when a
  // later navigation keeps its branch first renders under that navigation,
  // but reads the query of the response that delivered it.
  bindAppElementsRenderedSearch(elements, options.navigationSnapshot);
  const metadata = AppElementsWire.readMetadata(elements);
  const cacheEntryReuseProof =
    metadata.cacheEntryReuseProof ??
    (requiresCacheEntryReuseProof(options.payloadOrigin)
      ? createCacheEntryReuseProof(null)
      : undefined);
  const requestedPreviousNextUrl =
    options.previousNextUrl !== undefined
      ? options.previousNextUrl
      : options.currentState.previousNextUrl;
  // A payload of the whole intercepting route carries no interception proof,
  // but still renders for its source, so a refresh or traversal sends that
  // source again, as Next.js re-sends `previousNextUrl`. So does a sibling
  // intercept's, whose page is the intercepting route's own, as Next.js does
  // while its tree holds an interception route.
  const previousNextUrl =
    metadata.interception === null &&
    metadata.wholeInterceptionSource === null &&
    !rendersSiblingIntercept(metadata)
      ? null
      : requestedPreviousNextUrl;

  return {
    action: {
      bfcacheIds: createNextBfcacheIdMap({
        current: options.currentState.bfcacheIds,
        currentElements: options.currentState.elements,
        elements,
        restored: options.restoredBfcacheIds,
        reuseCurrent: options.reuseCurrentBfcacheIds,
      }),
      ...(cacheEntryReuseProof ? { cacheEntryReuseProof } : {}),
      elements,
      interception: metadata.interception,
      interceptionContext: metadata.interceptionContext,
      layoutIds: metadata.layoutIds,
      slotBindings: metadata.slotBindings,
      navigationSnapshot: options.navigationSnapshot,
      operation: createOperationRecord({
        id: options.renderId,
        lane: options.operationLane,
        navigationCommitKind: options.navigationCommitKind,
        navigationId: options.navigationId,
        startedVisibleCommitVersion: options.currentState.visibleCommitVersion,
      }),
      previousNextUrl,
      renderId: options.renderId,
      rootLayoutTreePath: metadata.rootLayoutTreePath,
      reuseCurrentBfcacheIds: options.reuseCurrentBfcacheIds ?? true,
      routeId: metadata.routeId,
      skippedLayoutIds: metadata.skippedLayoutIds,
      type: options.type,
    },
    // Convenience aliases — always equal their action.* counterparts.
    ...(cacheEntryReuseProof ? { cacheEntryReuseProof } : {}),
    interception: metadata.interception,
    interceptionContext: metadata.interceptionContext,
    previousNextUrl,
    rootLayoutTreePath: metadata.rootLayoutTreePath,
    routeId: metadata.routeId,
    skippedLayoutIds: metadata.skippedLayoutIds,
    ...(options.suppliedInterceptionSource
      ? { suppliedInterceptionSource: options.suppliedInterceptionSource }
      : {}),
  };
}

export async function createPendingNavigationCommit(
  options: CreatePendingNavigationCommitOptions & { nextElements: Promise<AppElements> },
): Promise<PendingNavigationCommit> {
  return createPendingNavigationCommitFromElements({
    ...options,
    nextElements: await options.nextElements,
  });
}
