import type { ClientNavigationRenderSnapshot } from "vinext/shims/navigation";
import type { BrowserRouteManifest } from "../routing/browser-route-manifest.js";
import { mergeElements } from "vinext/shims/slot";
import { resolveAppPageRouteStateKey } from "./app-page-segment-state.js";
import {
  APP_ROUTE_HEAD_ID_PREFIX,
  AppElementsWire,
  normalizeAppElementsSlotBindings,
  type AppElements,
  type AppElementsSlotBinding,
} from "./app-elements.js";
import {
  createBfcacheSegmentIdentityMap,
  createPendingNavigationCommit,
  preserveBfcacheIdsForMergedElements,
  resolvePendingNavigationCommitDispositionDecision,
  type AppNavigationPayloadOrigin,
  type AppRouterAction,
  type AppRouterState,
  type CommittedOperationRecord,
  type OperationLane,
  type PendingNavigationCommit,
  type PendingOperationRecord,
} from "./app-browser-state.js";
import {
  NavigationTraceReasonCodes,
  NavigationTraceTransactionCodes,
  createNavigationTrace,
  prependNavigationTraceEntry,
  type NavigationTrace,
  type NavigationTraceFields,
  type NavigationTraceTransactionCode,
} from "./navigation-trace.js";

type VisibleCommitDecision = {
  disposition: "commit";
  preserveAbsentSlots: boolean;
  preserveElementIds: readonly string[];
  preservePreviousSlotIds: readonly string[];
  retainedElementIds: readonly string[];
  trace: NavigationTrace;
};
type HardNavigateCommitDecision = {
  disposition: "hard-navigate";
  trace: NavigationTrace;
};
type NoCommitDecision = {
  disposition: "no-commit";
  trace: NavigationTrace;
};
type CommitDecision = VisibleCommitDecision | HardNavigateCommitDecision | NoCommitDecision;
const approvedVisibleCommitBrand: unique symbol = Symbol("ApprovedVisibleCommit");
export type ApprovedVisibleCommit = {
  readonly [approvedVisibleCommitBrand]: true;
  readonly action: AppRouterAction;
  readonly decision: VisibleCommitDecision;
  readonly interception: AppRouterAction["interception"];
  readonly interceptionContext: string | null;
  readonly previousNextUrl: string | null;
  readonly rootLayoutTreePath: string | null;
  readonly routeId: string;
};
/**
 * Whether a commit leaves the page where it was and changes only parallel
 * slots, so the changed slots own its scroll: an intercepted route, or a URL
 * whose `children` has only a `default` and keeps the previous page on a soft
 * navigation. Next.js's scroll handler acts only on the segments a navigation
 * changed; a retained page neither scrolls nor blurs.
 * Ref: test/e2e/app-dir/parallel-routes-and-interception ("should only scroll
 * to the parallel route that was navigated to").
 */
export function isParallelSlotOwnedCommit(
  commit: Pick<ApprovedVisibleCommit, "decision" | "interception">,
): boolean {
  if (commit.interception !== null) return true;
  return commit.decision.preservePreviousSlotIds.some((slotId) => {
    const parsed = AppElementsWire.parseElementKey(slotId);
    return parsed?.kind === "slot" && parsed.name === "children";
  });
}

type VisibleCommitApproval = {
  approvedCommit: ApprovedVisibleCommit;
  decision: VisibleCommitDecision;
};
type NonVisibleCommitApproval = {
  approvedCommit: null;
  decision: HardNavigateCommitDecision | NoCommitDecision;
};
type CommitApproval = VisibleCommitApproval | NonVisibleCommitApproval;
type ClassifiedPendingNavigationCommit = {
  approvedCommit: ApprovedVisibleCommit | null;
  decision: CommitDecision;
  pending: PendingNavigationCommit;
  trace: NavigationTrace;
};

function hasSameServerTemplateSeedIdentity(
  id: string,
  currentSnapshot: ClientNavigationRenderSnapshot,
  nextSnapshot: ClientNavigationRenderSnapshot,
): boolean {
  const parsed = AppElementsWire.parseElementKey(id);
  if (parsed?.kind !== "template") return false;

  const templateSegments = parsed.treePath.split("/").filter(Boolean);
  return (
    resolveAppPageRouteStateKey(templateSegments, currentSnapshot.params) ===
    resolveAppPageRouteStateKey(templateSegments, nextSnapshot.params)
  );
}

export function applyApprovedVisibleCommit(
  state: AppRouterState,
  commit: ApprovedVisibleCommit,
): AppRouterState {
  assertApprovedVisibleCommit(commit);
  return reduceApprovedVisibleCommitState(state, commit);
}

function assertApprovedVisibleCommit(commit: ApprovedVisibleCommit): void {
  if (commit[approvedVisibleCommitBrand] !== true) {
    throw new Error("[vinext] Visible router state mutation requires ApprovedVisibleCommit");
  }
}

function commitOperationRecord(
  operation: PendingOperationRecord,
  visibleCommitVersion: number,
): CommittedOperationRecord {
  return {
    id: operation.id,
    lane: operation.lane,
    ...(operation.navigationCommitKind !== undefined
      ? { navigationCommitKind: operation.navigationCommitKind }
      : {}),
    ...(operation.navigationId !== undefined ? { navigationId: operation.navigationId } : {}),
    startedVisibleCommitVersion: operation.startedVisibleCommitVersion,
    state: "committed",
    visibleCommitVersion,
  };
}

function commitVisibleRouterState(
  state: AppRouterState,
  nextState: Omit<AppRouterState, "activeOperation" | "visibleCommitVersion">,
  operation: PendingOperationRecord,
): AppRouterState {
  // Single owner for visibleCommitVersion: only an ApprovedVisibleCommit may
  // advance it, and every accepted visible mutation advances it exactly once.
  const visibleCommitVersion = state.visibleCommitVersion + 1;
  return {
    ...nextState,
    activeOperation: commitOperationRecord(operation, visibleCommitVersion),
    visibleCommitVersion,
  };
}

function mergeSlotBindings(
  previousBindings: readonly AppElementsSlotBinding[],
  nextBindings: readonly AppElementsSlotBinding[],
  nextElements: AppElements,
  layoutIds: readonly string[],
  preserveAbsentSlots: boolean,
  preservePreviousSlotIds: readonly string[],
): readonly AppElementsSlotBinding[] {
  const preservedSlotIds = new Set(preservePreviousSlotIds);
  const previousBindingsBySlotId = new Map<string, AppElementsSlotBinding>();
  for (const binding of previousBindings) {
    if (
      !preservedSlotIds.has(binding.slotId) &&
      !(
        preserveAbsentSlots &&
        binding.state === "active" &&
        !Object.hasOwn(nextElements, binding.slotId)
      )
    ) {
      continue;
    }
    previousBindingsBySlotId.set(binding.slotId, binding);
  }

  if (previousBindingsBySlotId.size === 0) return nextBindings;

  const mergedBindings: AppElementsSlotBinding[] = [];
  const seenSlotIds = new Set<string>();
  for (const binding of nextBindings) {
    const previousBinding = previousBindingsBySlotId.get(binding.slotId);
    mergedBindings.push(previousBinding ?? binding);
    seenSlotIds.add(binding.slotId);
  }
  for (const slotId of preservePreviousSlotIds) {
    if (seenSlotIds.has(slotId)) continue;
    const previousBinding = previousBindingsBySlotId.get(slotId);
    if (previousBinding) mergedBindings.push(previousBinding);
  }
  return normalizeAppElementsSlotBindings(mergedBindings, { layoutIds });
}

function reduceApprovedVisibleCommitState(
  state: AppRouterState,
  commit: ApprovedVisibleCommit,
): AppRouterState {
  const { action } = commit;
  switch (action.type) {
    case "traverse":
    case "navigate":
    case "replace": {
      const bfcacheCompatiblePreserveElementIds =
        action.reuseCurrentBfcacheIds && action.operation.lane !== "refresh"
          ? commit.decision.preserveElementIds.filter((id) => {
              const previousBfcacheId = state.bfcacheIds[id];
              return previousBfcacheId !== undefined && action.bfcacheIds[id] === previousBfcacheId;
            })
          : [];
      const preservedSlotOwnerElementIdSet = new Set(bfcacheCompatiblePreserveElementIds);
      const preservePreviousSlotIds = action.reuseCurrentBfcacheIds
        ? commit.decision.preservePreviousSlotIds.filter((slotId) => {
            const targetBinding =
              action.slotBindings.find((binding) => binding.slotId === slotId) ??
              state.slotBindings.find((binding) => binding.slotId === slotId);
            // A refresh installs fresh layouts, but a slot its payload left out
            // for this state to keep stays as it is shown, as Next.js keeps a
            // default segment's content, while its owner renders for the same
            // params.
            if (action.operation.lane === "refresh") {
              const ownerLayoutId = targetBinding?.ownerLayoutId;
              return (
                !Object.hasOwn(action.elements, slotId) &&
                ownerLayoutId != null &&
                state.bfcacheIds[ownerLayoutId] !== undefined &&
                action.bfcacheIds[ownerLayoutId] === state.bfcacheIds[ownerLayoutId]
              );
            }
            return (
              targetBinding?.ownerLayoutId !== null &&
              targetBinding?.ownerLayoutId !== undefined &&
              preservedSlotOwnerElementIdSet.has(targetBinding.ownerLayoutId)
            );
          })
        : [];
      // A refresh fan-out supplies fresh active content for every mounted
      // branch. Those authoritative slot values must win over ordinary
      // default/unmatched preservation from the primary response.
      const suppliedActiveSlotIds =
        action.operation.lane === "refresh"
          ? new Set(
              action.slotBindings
                .filter(
                  (binding) =>
                    binding.state === "active" && Object.hasOwn(action.elements, binding.slotId),
                )
                .map((binding) => binding.slotId),
            )
          : new Set<string>();
      // Elements the payload left for this state to keep stay whatever the
      // lane: the commit gate checked the state holds each one unchanged.
      const retainedElementIds = commit.decision.retainedElementIds;
      const retainedSlotIds = retainedElementIds.filter(
        (id) => AppElementsWire.isSlotId(id) && !preservePreviousSlotIds.includes(id),
      );
      const effectivePreservePreviousSlotIds = [
        ...preservePreviousSlotIds.filter((slotId) => !suppliedActiveSlotIds.has(slotId)),
        ...retainedSlotIds,
      ];
      const previousBfcacheIdentities = createBfcacheSegmentIdentityMap({
        elements: state.elements,
      });
      const preservePreviousBfcacheIdIds = [
        ...effectivePreservePreviousSlotIds,
        ...retainedElementIds.filter((id) => !AppElementsWire.isSlotId(id)),
      ].filter((id) => previousBfcacheIdentities[id] !== undefined);
      const hmrPreservedSlotOwnerLayoutIds =
        action.operation.lane === "hmr"
          ? bfcacheCompatiblePreserveElementIds.filter((id) =>
              effectivePreservePreviousSlotIds.some((slotId) => {
                const targetBinding = action.slotBindings.find(
                  (binding) => binding.slotId === slotId,
                );
                return targetBinding?.ownerLayoutId === id;
              }),
            )
          : [];
      const hmrPreservesRoute =
        action.operation.lane === "hmr" &&
        state.routeId === action.routeId &&
        Object.hasOwn(state.elements, state.routeId);
      // The kept route renders its head and its boundary fallbacks from
      // separate entries, so a payload without them (a boundary error's)
      // keeps the ones the route had.
      const hmrRouteHeadId = `${APP_ROUTE_HEAD_ID_PREFIX}${state.routeId}`;
      const hmrPreserveElementIds = hmrPreservesRoute
        ? [
            state.routeId,
            ...Object.keys(state.elements).filter(
              (id) =>
                (id === hmrRouteHeadId ||
                  AppElementsWire.isRouteFallbackIdFor(id, state.routeId)) &&
                !Object.hasOwn(action.elements, id),
            ),
            ...hmrPreservedSlotOwnerLayoutIds,
          ]
        : hmrPreservedSlotOwnerLayoutIds;
      const hmrUniquePreserveElementIds =
        hmrPreserveElementIds.length > 1
          ? [...new Set(hmrPreserveElementIds)]
          : hmrPreserveElementIds;
      const lanePreserveElementIds =
        action.operation.lane === "hmr"
          ? hmrUniquePreserveElementIds
          : bfcacheCompatiblePreserveElementIds;
      const preserveElementIds =
        retainedElementIds.length === 0
          ? lanePreserveElementIds
          : [...new Set([...lanePreserveElementIds, ...retainedElementIds])];
      // Next stores a server template's rendered seed on the persistent layout
      // router. The template's child-segment state key may change to remount
      // client state without replacing that seed, so only the element is kept:
      // its identity follows the destination. Compare only params bound by the
      // template's own route prefix; refresh/HMR or a changed owner param
      // still installs fresh server output.
      const preserveTemplateIds =
        action.reuseCurrentBfcacheIds &&
        (action.operation.lane === "navigation" ||
          action.operation.lane === "traverse" ||
          action.operation.lane === "server-action")
          ? Object.keys(state.elements).filter(
              (id) =>
                Object.hasOwn(action.elements, id) &&
                hasSameServerTemplateSeedIdentity(
                  id,
                  state.navigationSnapshot,
                  action.navigationSnapshot,
                ),
            )
          : [];
      const mergedElements = mergeElements(state.elements, action.elements, {
        clearAbsentSlots: action.type === "traverse" || !action.reuseCurrentBfcacheIds,
        preserveAbsentSlots: action.reuseCurrentBfcacheIds && commit.decision.preserveAbsentSlots,
        preserveElementIds,
        preserveElementSeedIds: preserveTemplateIds,
        preservePreviousSlotIds: effectivePreservePreviousSlotIds,
      });
      return commitVisibleRouterState(
        state,
        {
          bfcacheIds: preserveBfcacheIdsForMergedElements({
            elements: mergedElements,
            next: action.bfcacheIds,
            previous: action.reuseCurrentBfcacheIds ? state.bfcacheIds : {},
            preservedElementIds: effectivePreservePreviousSlotIds,
            preservePreviousIds: preservePreviousBfcacheIdIds,
          }),
          elements: mergedElements,
          interception: action.interception,
          interceptionContext: action.interceptionContext,
          layoutIds: action.layoutIds,
          navigationSnapshot: action.navigationSnapshot,
          previousNextUrl: action.previousNextUrl,
          renderId: action.renderId,
          rootLayoutTreePath: action.rootLayoutTreePath,
          routeId: action.routeId,
          slotBindings: mergeSlotBindings(
            state.slotBindings,
            action.slotBindings,
            action.elements,
            action.layoutIds,
            action.reuseCurrentBfcacheIds && commit.decision.preserveAbsentSlots,
            effectivePreservePreviousSlotIds,
          ),
        },
        action.operation,
      );
    }
    default: {
      const _exhaustive: never = action.type;
      throw new Error("[vinext] Unknown router action: " + String(_exhaustive));
    }
  }
}

function resolvePendingNavigationCommitDecision(options: {
  activeNavigationId: number;
  currentState: AppRouterState;
  pending: PendingNavigationCommit;
  routeManifest?: BrowserRouteManifest | null;
  startedNavigationId: number;
  targetHref: string;
}): CommitDecision {
  const decision = resolvePendingNavigationCommitDispositionDecision(options);

  switch (decision.disposition) {
    case "skip":
      return { disposition: "no-commit", trace: decision.trace };
    case "hard-navigate":
      return { disposition: "hard-navigate", trace: decision.trace };
    case "dispatch":
      return createVisibleCommitDecision(
        decision.trace,
        decision.preserveElementIds,
        decision.preserveAbsentSlots,
        decision.preservePreviousSlotIds,
        decision.retainedElementIds,
      );
    default: {
      const _exhaustive: never = decision;
      throw new Error("[vinext] Unknown navigation commit disposition: " + String(_exhaustive));
    }
  }
}

function createVisibleCommitDecision(
  trace: NavigationTrace = createNavigationTrace(NavigationTraceReasonCodes.commitCurrent),
  preserveElementIds: readonly string[] = [],
  preserveAbsentSlots: boolean = false,
  preservePreviousSlotIds: readonly string[] = [],
  retainedElementIds: readonly string[] = [],
): VisibleCommitDecision {
  return {
    disposition: "commit",
    preserveAbsentSlots,
    preserveElementIds: [...preserveElementIds],
    preservePreviousSlotIds: [...preservePreviousSlotIds],
    retainedElementIds: [...retainedElementIds],
    trace,
  };
}

function createApprovedVisibleCommit(options: {
  decision: VisibleCommitDecision;
  pending: PendingNavigationCommit;
}): ApprovedVisibleCommit {
  return {
    [approvedVisibleCommitBrand]: true,
    action: options.pending.action,
    decision: options.decision,
    interception: options.pending.interception,
    interceptionContext: options.pending.interceptionContext,
    previousNextUrl: options.pending.previousNextUrl,
    rootLayoutTreePath: options.pending.rootLayoutTreePath,
    routeId: options.pending.routeId,
  };
}

function createCommitTransactionFields(pending: PendingNavigationCommit): NavigationTraceFields {
  return {
    operationLane: pending.action.operation.lane,
    pendingOperationId: pending.action.operation.id,
    startedVisibleCommitVersion: pending.action.operation.startedVisibleCommitVersion,
  };
}

function prependCommitTransactionTrace(
  trace: NavigationTrace,
  code: NavigationTraceTransactionCode,
  pending: PendingNavigationCommit,
): NavigationTrace {
  return prependNavigationTraceEntry(trace, code, createCommitTransactionFields(pending));
}

function addCommitTransactionTrace(
  decision: CommitDecision,
  pending: PendingNavigationCommit,
): CommitDecision {
  switch (decision.disposition) {
    case "commit":
      return {
        ...decision,
        trace: prependCommitTransactionTrace(
          decision.trace,
          NavigationTraceTransactionCodes.visibleCommit,
          pending,
        ),
      };
    case "hard-navigate":
      return {
        ...decision,
        trace: prependCommitTransactionTrace(
          decision.trace,
          NavigationTraceTransactionCodes.hardNavigate,
          pending,
        ),
      };
    case "no-commit":
      return {
        ...decision,
        trace: prependCommitTransactionTrace(
          decision.trace,
          NavigationTraceTransactionCodes.noCommit,
          pending,
        ),
      };
    default: {
      const _exhaustive: never = decision;
      throw new Error("[vinext] Unknown commit decision: " + String(_exhaustive));
    }
  }
}

export function approveHmrVisibleCommit(options: {
  currentState: AppRouterState;
  pending: PendingNavigationCommit;
  routeManifest?: BrowserRouteManifest | null;
  targetHref: string;
}): CommitApproval {
  const { currentState, pending } = options;
  if (pending.action.operation.lane !== "hmr") {
    throw new Error("[vinext] HMR visible commit approval requires an HMR pending operation");
  }

  const decision = resolvePendingNavigationCommitDecision({
    activeNavigationId: pending.action.operation.id,
    currentState,
    pending,
    routeManifest: options.routeManifest,
    startedNavigationId: pending.action.operation.id,
    targetHref: options.targetHref,
  });
  const tracedDecision = addCommitTransactionTrace(decision, pending);
  if (tracedDecision.disposition === "commit") {
    return {
      approvedCommit: createApprovedVisibleCommit({ decision: tracedDecision, pending }),
      decision: tracedDecision,
    };
  }

  return {
    approvedCommit: null,
    decision: tracedDecision,
  };
}

export function approvePendingNavigationCommit(options: {
  activeNavigationId: number;
  currentState: AppRouterState;
  pending: PendingNavigationCommit;
  routeManifest?: BrowserRouteManifest | null;
  startedNavigationId: number;
  targetHref: string;
}): CommitApproval {
  const decision = addCommitTransactionTrace(
    resolvePendingNavigationCommitDecision({
      activeNavigationId: options.activeNavigationId,
      currentState: options.currentState,
      pending: options.pending,
      routeManifest: options.routeManifest ?? null,
      startedNavigationId: options.startedNavigationId,
      targetHref: options.targetHref,
    }),
    options.pending,
  );

  switch (decision.disposition) {
    case "commit":
      return {
        approvedCommit: createApprovedVisibleCommit({
          decision,
          pending: options.pending,
        }),
        decision,
      };
    case "hard-navigate":
    case "no-commit":
      return {
        approvedCommit: null,
        decision,
      };
    default: {
      const _exhaustive: never = decision;
      throw new Error("[vinext] Unknown commit decision: " + String(_exhaustive));
    }
  }
}

export async function resolveAndClassifyNavigationCommit(options: {
  activeNavigationId: number;
  currentState: AppRouterState;
  // When provided, these getters are called after awaiting nextElements so
  // approval uses the latest lifecycle authority instead of the call snapshot.
  getActiveNavigationId?: () => number;
  getCurrentStateForApproval?: () => AppRouterState;
  navigationSnapshot: ClientNavigationRenderSnapshot;
  nextElements: Promise<AppElements>;
  operationLane: OperationLane;
  payloadOrigin: AppNavigationPayloadOrigin;
  previousNextUrl?: string | null;
  renderId: number;
  routeManifest?: BrowserRouteManifest | null;
  startedNavigationId: number;
  targetHref: string;
  type: "navigate" | "replace" | "traverse";
}): Promise<ClassifiedPendingNavigationCommit> {
  const pending = await createPendingNavigationCommit({
    currentState: options.currentState,
    navigationCommitKind: undefined,
    navigationId: options.startedNavigationId,
    nextElements: options.nextElements,
    navigationSnapshot: options.navigationSnapshot,
    operationLane: options.operationLane,
    payloadOrigin: options.payloadOrigin,
    previousNextUrl: options.previousNextUrl,
    renderId: options.renderId,
    type: options.type,
  });

  const approvalState = options.getCurrentStateForApproval?.() ?? options.currentState;
  const approval = approvePendingNavigationCommit({
    activeNavigationId: options.getActiveNavigationId?.() ?? options.activeNavigationId,
    currentState: approvalState,
    pending,
    routeManifest: options.routeManifest ?? null,
    startedNavigationId: options.startedNavigationId,
    targetHref: options.targetHref,
  });

  return {
    approvedCommit: approval.approvedCommit,
    decision: approval.decision,
    pending,
    trace: approval.decision.trace,
  };
}

/**
 * True when `next` is a navigation started from a visible tree that a history
 * restore (Back/Forward) has since replaced. Its state was computed when its
 * commit was approved, but a queued transition can apply it after the restore
 * committed; applying it would put the departed route back on screen under
 * the restored URL (#3013). Next.js's traverse action supersedes it the same way.
 */
export function isSupersededByHistoryRestore(
  current: AppRouterState,
  next: AppRouterState,
): boolean {
  const restore = current.activeOperation;
  const operation = next.activeOperation;
  return (
    restore?.lane === "traverse" &&
    // Only a navigation is superseded by the traversal. A refresh, an HMR
    // update or a Server Action result still applies on top of the restored
    // tree, as in Next.js.
    operation?.lane === "navigation" &&
    operation.startedVisibleCommitVersion < current.visibleCommitVersion
  );
}
