import {
  startTransition,
  useInsertionEffect,
  useLayoutEffect,
  type Dispatch,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import {
  activateNavigationSnapshot,
  clearPendingPathname,
  commitClientNavigationState,
  createSnapshotPathAndSearch,
  type ClientNavigationRenderSnapshot,
} from "vinext/shims/navigation";
import {
  claimAppRouterScrollIntentForCommit,
  clearAppRouterScrollIntent,
  consumeAppRouterScrollIntent,
  getPendingAppRouterScrollIntent,
  type AppRouterScrollIntent,
} from "vinext/shims/app-router-scroll-state";
import { withBasePath } from "vinext/shims/url-utils";
import { addNavigationTransitionTypes } from "vinext/shims/internal/navigation-transition-types";
import type { BrowserRouteManifest } from "../routing/browser-route-manifest.js";
import { stripBasePath } from "../utils/base-path.js";
import {
  FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
  createPendingNavigationCommit,
  createPendingNavigationCommitFromElements,
  resolveActiveRoutePaths,
  type AppNavigationPayloadOrigin,
  type AppRouterState,
  type OperationLane,
  type PendingNavigationCommit,
  type PendingOperationRecord,
} from "./app-browser-state.js";
import {
  applyApprovedVisibleCommit,
  approveHmrVisibleCommit,
  approvePendingNavigationCommit,
  resolveAndClassifyNavigationCommit,
  type ApprovedVisibleCommit,
} from "./app-browser-visible-commit.js";
import {
  resolveServerActionOperationLane,
  resolveServerActionReturnValue,
  shouldScheduleRefreshForDiscardedServerAction,
  type ServerActionRevalidationKind,
} from "./app-browser-action-result.js";
import type { AppElements } from "./app-elements.js";
import type { InterceptionSourceIdentity } from "./navigation-planner.js";
import type { NavigationRuntimeVisibleCommitMode } from "../client/navigation-runtime.js";
import {
  clearAppNavigationFailureTarget,
  getAppNavigationFailureTarget,
} from "../client/app-nav-failure-handler.js";

export type HistoryUpdateMode = "push" | "replace";

export type PendingBrowserRouterState = {
  promise: Promise<AppRouterState>;
  resolve: (state: AppRouterState) => void;
  settled: boolean;
};
export type NavigationPayloadOutcome = "committed" | "no-commit" | "hard-navigate";
type HardNavigationMode = "assign" | "replace";

type BrowserNavigationCommitEffect = {
  // Runs when React starts committing the render, before it changes the route
  // tree's DOM, so the browser records the scroll position of the page being
  // left with the entry. Next.js writes history in HistoryUpdater's insertion
  // effect, which runs before the route tree's DOM mutations too.
  writeHistory(options: {
    // Keep the current URL instead of writing the navigation's own, because a
    // raw history write has replaced it since the optimistic shell committed.
    keepCurrentUrl: boolean;
  }): void;
  // Runs in the layout phase, since it notifies navigation listeners and
  // React does not allow updates from an insertion effect.
  publish(options: {
    // Whether this render still holds an active render snapshot to release.
    releaseSnapshot: boolean;
  }): void;
};

type QueuedNavigationCommitEffect = {
  // Null once the history write has run.
  writeHistory: (() => void) | null;
  publish: () => void;
};

type BrowserNavigationCommitEffectFactory = (options: {
  activeRoutePaths: readonly string[];
  bfcacheIds: Readonly<Record<string, string>>;
  href: string;
  historyUpdateMode: HistoryUpdateMode | undefined;
  navId: number;
  params: Record<string, string | string[]>;
  previousNextUrl: string | null;
  targetHistoryIndex?: number | null;
}) => BrowserNavigationCommitEffect;

type BrowserRouterStateRef = {
  current: AppRouterState;
};

type SameUrlServerActionLifecycleOptions = {
  onDiscardedRevalidation?: () => void;
  revalidation?: ServerActionRevalidationKind;
  startedNavigationId?: number;
  targetHref?: string;
};

type BrowserNavigationControllerDeps = {
  basePath?: string;
  commitClientNavigationState?: typeof commitClientNavigationState;
  // Loads a URL as a new document once the reload-loop guard allows it.
  navigateDocument?: (href: string, mode: HardNavigationMode) => void;
  performHardNavigation?: (href: string, mode?: HardNavigationMode) => boolean;
  getRouteManifest?: () => BrowserRouteManifest | null;
  // Starts or joins the RouteManifest load; null once it is loaded.
  loadRouteManifest?: () => Promise<boolean> | null;
  syncHistoryStatePreviousNextUrl?: (
    previousNextUrl: string | null,
    bfcacheIds?: Readonly<Record<string, string>> | null,
  ) => void;
};

type BrowserNavigationPayloadOptions = {
  actionType: "navigate" | "replace" | "traverse";
  createNavigationCommitEffect: BrowserNavigationCommitEffectFactory;
  historyUpdateMode: HistoryUpdateMode | undefined;
  navigationCommitKind?: "authoritative" | "detached";
  navigationInitiationState: AppRouterState;
  navigationResponseCompletion?: Promise<unknown>;
  navigationSnapshot: ClientNavigationRenderSnapshot;
  navId: number;
  nextElements: Promise<AppElements> | AppElements;
  onCommittedState?: (state: AppRouterState) => void;
  /**
   * Runs once when the render settles without committing: it was not
   * approved, or a navigation, a later commit or a raw history write retired
   * it, then even while its payload is still being prepared. An action
   * redirect's render refreshes for what its action revalidated here.
   */
  onDiscarded?: () => void;
  operationLane: OperationLane;
  params: Record<string, string | string[]>;
  payloadOrigin: AppNavigationPayloadOrigin;
  pendingRouterState: PendingBrowserRouterState | null;
  previousNextUrl: string | null;
  restoredBfcacheIds?: Readonly<Record<string, string>> | null;
  reuseCurrentBfcacheIds?: boolean;
  scrollIntent?: AppRouterScrollIntent | null;
  suppliedInterceptionSource?: InterceptionSourceIdentity | null;
  targetHistoryIndex?: number | null;
  targetHref: string;
  /**
   * Takes the view transition types of the navigation (`<Link
   * transitionTypes>`, `router.push(href, { transitionTypes })`), which a
   * navigation hands to React once (see `takeTransitionTypes` in
   * `navigateRsc`). Its visible commit runs in a later Transition than the one
   * that started it, so the dispatch takes them when it runs and tags that
   * Transition with them.
   */
  takeTransitionTypes?: () => readonly string[] | undefined;
  visibleCommitMode?: NavigationRuntimeVisibleCommitMode;
};

type BrowserNavigationController = {
  beginNavigation(kind?: "navigation" | "refresh"): number;
  getActiveNavigationId(): number;
  hasBrowserRouterState(): boolean;
  getBrowserRouterState(): AppRouterState;
  isCurrentNavigation(navId: number): boolean;
  /** Whether no navigation other than a refresh started after the action's. */
  ownsRouterForServerAction(navId: number): boolean;
  waitForUserNavigationCommit(): Promise<void> | null;
  waitForUserNavigationDispatch(): Promise<void> | null;
  getUncommittedUserNavigationState(): { href: string; state: AppRouterState } | null;
  performHardNavigation(href: string, mode?: HardNavigationMode): boolean;
  waitForBrowserRouterStateReady(): Promise<void>;
  attachBrowserRouterState(
    setter: Dispatch<AppRouterState | Promise<AppRouterState>>,
    stateRef: BrowserRouterStateRef,
  ): () => void;
  beginPendingBrowserRouterState(): PendingBrowserRouterState;
  abandonPendingBrowserRouterState(pending: PendingBrowserRouterState | null | undefined): void;
  finalizeNavigation(navId: number, pending: PendingBrowserRouterState | null | undefined): void;
  discardPendingNavigation(visibleState: AppRouterState | null): boolean;
  retireSupersededActionRedirectRenders(visibleState: AppRouterState | null): void;
  flushCommittingNavigationUrl(): void;
  restoreHistorySnapshotVisibleState(options: {
    restoreCopiedExternalHistoryEntry?: boolean;
    beforeCommit?: () => void;
    navId: number;
    state: AppRouterState;
    targetHref: string;
  }): boolean;
  renderNavigationPayload(
    options: BrowserNavigationPayloadOptions,
  ): Promise<NavigationPayloadOutcome>;
  commitSameUrlNavigatePayload(
    nextElements: Promise<AppElements>,
    navigationSnapshot: ClientNavigationRenderSnapshot,
    returnValue?: { ok: boolean; data: unknown },
    actionInitiationState?: AppRouterState,
    lifecycleOptions?: SameUrlServerActionLifecycleOptions,
  ): Promise<unknown>;
  hmrReplaceTree(
    nextElements: Promise<AppElements>,
    navigationSnapshot: ClientNavigationRenderSnapshot | Promise<ClientNavigationRenderSnapshot>,
  ): Promise<void>;
  /**
   * Force-drain the queued pre-paint effect for the given renderId without
   * waiting for NavigationCommitSignal to commit. Used by the dev recovery
   * boundary in app-browser-entry.ts: when a render error replaces
   * NavigationCommitSignal with the boundary's null fallback, its
   * useLayoutEffect never fires, so the URL update for the in-flight
   * navigation would otherwise be lost.
   */
  drainPrePaintEffects(renderId: number): void;
  recoverNavigationRender(renderId: number): void;
  beginNavigationRenderCommit(renderId: number): void;
  commitNavigationRender(renderId: number): void;
  clearCommittedNavigationFailureTargets(renderId: number): void;
  NavigationCommitSignal(
    this: void,
    {
      renderId,
      children,
    }: {
      renderId: number;
      children?: ReactNode;
    },
  ): ReactNode;
  NavigationHistoryCommit(this: void, { renderId }: { renderId: number }): null;
};

const HARD_NAVIGATION_LOOP_GUARD_KEY = "__vinext_hard_navigation_target__";

function normalizeBrowserHref(href: string): string {
  try {
    return new URL(href, window.location.href).href;
  } catch {
    return href;
  }
}

function readHardNavigationLoopGuard(): string | null {
  try {
    return window.sessionStorage.getItem(HARD_NAVIGATION_LOOP_GUARD_KEY);
  } catch {
    return null;
  }
}

function writeHardNavigationLoopGuard(targetHref: string): boolean {
  try {
    window.sessionStorage.setItem(HARD_NAVIGATION_LOOP_GUARD_KEY, targetHref);
    return window.sessionStorage.getItem(HARD_NAVIGATION_LOOP_GUARD_KEY) === targetHref;
  } catch {
    return false;
  }
}

export function clearHardNavigationLoopGuard(): void {
  try {
    window.sessionStorage.removeItem(HARD_NAVIGATION_LOOP_GUARD_KEY);
  } catch {
    // sessionStorage is unavailable (privacy mode): there is no guard to clear.
  }
}

export function navigateDocumentDirectly(href: string, mode: HardNavigationMode): void {
  if (mode === "replace") {
    window.location.replace(href);
  } else {
    window.location.assign(href);
  }
}

function performHardNavigationWithLoopGuard(
  href: string,
  mode: HardNavigationMode = "assign",
  navigateDocument: (href: string, mode: HardNavigationMode) => void = navigateDocumentDirectly,
): boolean {
  const targetHref = normalizeBrowserHref(href);
  const currentHref = normalizeBrowserHref(window.location.href);

  if (readHardNavigationLoopGuard() === targetHref && currentHref === targetHref) {
    clearHardNavigationLoopGuard();
    console.error(
      `[vinext] Prevented repeated hard navigation to ${targetHref}; ` +
        "leaving the current document in place to avoid a reload loop.",
    );
    return false;
  }

  const guardPersisted = writeHardNavigationLoopGuard(targetHref);
  if (!guardPersisted && currentHref === targetHref) {
    console.error(
      `[vinext] Hard navigation to ${targetHref} requires a reload-loop guard, ` +
        "but sessionStorage is unavailable; leaving the current document in place.",
    );
    return false;
  }
  // If storage is unavailable but the target is a different URL, the browser
  // can still make forward progress. Only same-target reloads need a persisted
  // guard because they can re-enter this exact recovery path indefinitely.

  navigateDocument(href, mode);
  return true;
}

export { createSnapshotPathAndSearch };

export function createBasePathStrippedPathAndSearch(url: URL, basePath: string): string {
  const pathname = stripBasePath(url.pathname, basePath);
  const query = new URLSearchParams(url.search).toString();
  return query === "" ? pathname : `${pathname}?${query}`;
}

function isSnapshotTargetHref(
  basePath: string,
  snapshot: ClientNavigationRenderSnapshot,
  targetHref: string,
): boolean {
  try {
    const baseHref = typeof window === "undefined" ? "http://localhost" : window.location.href;
    const targetUrl = new URL(targetHref, baseHref);
    return (
      createBasePathStrippedPathAndSearch(targetUrl, basePath) ===
      createSnapshotPathAndSearch(snapshot)
    );
  } catch {
    return false;
  }
}

export function createAppBrowserNavigationController(
  deps: BrowserNavigationControllerDeps = {},
): BrowserNavigationController {
  const basePath = deps.basePath ?? "";
  const commitClientNavigationStateImpl =
    deps.commitClientNavigationState ?? commitClientNavigationState;
  const performHardNavigation =
    deps.performHardNavigation ??
    ((href: string, mode?: HardNavigationMode) =>
      performHardNavigationWithLoopGuard(href, mode, deps.navigateDocument));
  const getRouteManifest = deps.getRouteManifest ?? (() => null);
  const loadRouteManifest = deps.loadRouteManifest ?? (() => null);
  const syncHistoryStatePreviousNextUrl = deps.syncHistoryStatePreviousNextUrl ?? (() => {});

  // These are plain module-level variables (inside the controller closure),
  // unlike ClientNavigationState which uses Symbol.for to survive multiple
  // Vite module instances. The browser entry is loaded exactly once (via the
  // RSC plugin's generated bootstrap), so the controller running in a single
  // module instance is safe. If that assumption ever changes, these should be
  // migrated to a Symbol.for-backed global.
  //
  // The most severe consequence of multiple instances would be Map fragmentation:
  // pendingNavigationCommits and pendingNavigationPrePaintEffects would split
  // across instances, so drainPrePaintEffects in one instance could never drain
  // effects queued by the other, permanently leaking navigationSnapshotActiveCount
  // and causing hooks to prefer stale snapshot values indefinitely.
  let nextNavigationRenderId = 0;
  let activeNavigationId = 0;
  // The latest navigation that discards server actions started before it.
  let latestActionDiscardingNavigationId = 0;
  let pendingUserNavigationId: number | null = null;
  let pendingUserNavigationLane: OperationLane | null = null;
  // Set between a navigation render's insertion and layout effects, while
  // React commits it but before its URL update has been published.
  let committingNavigationRenderId: number | null = null;
  // Whether a render has started committing since the pending user navigation
  // began. From then on it is visible and can no longer be discarded.
  let pendingUserNavigationCommitStarted = false;
  // Whether a render of the pending user navigation itself (its optimistic
  // shell included) has started committing. An older navigation's render can
  // still commit after it began, but does not make its destination visible.
  let pendingUserNavigationOwnCommitStarted = false;
  // Server actions waiting for the pending user navigation to commit.
  let userNavigationCommitWaiters: Array<() => void> = [];
  // The render a history-snapshot restore dispatched for the pending user
  // navigation. It is not in pendingNavigationCommits, but is its own commit.
  let pendingUserNavigationRestoreRenderId: number | null = null;
  // The state the pending user navigation handed to React, before it commits.
  // Like the state Next.js's navigate reducer returns, server actions
  // dispatched from then on run on it.
  let pendingUserNavigationDispatch: { href: string; state: AppRouterState } | null = null;
  // Same-URL server action trees handed to React, by render id, until a render
  // at or after one commits. They are not in pendingNavigationCommits.
  const pendingSameUrlActionRenders = new Map<
    number,
    { notifyDiscarded: () => void; state: AppRouterState }
  >();
  let latestHmrUpdateId = 0;
  const pendingNavigationCommits = new Map<
    number,
    {
      committedState: AppRouterState | null;
      onCommittedState?: (state: AppRouterState) => void;
      resolve: (committed: boolean) => void;
      targetHref: string;
    }
  >();
  const pendingNavigationFailureTargets = new Map<number, URL>();
  const pendingNavigationPrePaintEffects = new Map<number, QueuedNavigationCommitEffect>();
  // Renders whose activateNavigationSnapshot() has not been balanced yet.
  const snapshotRenderIds = new Set<number>();
  // The visible URL of the pending user navigation's optimistic shell, once
  // that detached render has committed.
  let pendingUserNavigationShellHref: string | null = null;
  // A raw history write after the optimistic shell committed retires the
  // navigation's own URL: its authoritative render still commits, but keeps
  // the URL the write set, as in Next.js.
  let retiredNavigationUrl: { navigationId: number; href: string } | null = null;

  let setBrowserRouterState: Dispatch<AppRouterState | Promise<AppRouterState>> | null = null;
  let browserRouterStateRef: BrowserRouterStateRef | null = null;
  let activePendingBrowserRouterState: PendingBrowserRouterState | null = null;
  let resolveBrowserRouterStateReady: (() => void) | null = null;
  let browserRouterStateReadyPromise: Promise<void> | null = null;
  let browserRouterStateHasCommitted = false;

  function getBrowserRouterStateSetter(): Dispatch<AppRouterState | Promise<AppRouterState>> {
    if (!setBrowserRouterState) {
      throw new Error("[vinext] Browser router state setter is not initialized");
    }
    return setBrowserRouterState;
  }

  function getBrowserRouterState(): AppRouterState {
    if (!browserRouterStateRef) {
      throw new Error("[vinext] Browser router state is not initialized");
    }
    return browserRouterStateRef.current;
  }

  function waitForBrowserRouterStateReady(): Promise<void> {
    if (browserRouterStateRef || browserRouterStateHasCommitted) {
      return Promise.resolve();
    }

    if (!browserRouterStateReadyPromise) {
      browserRouterStateReadyPromise = new Promise((resolve) => {
        resolveBrowserRouterStateReady = resolve;
      });
    }

    return browserRouterStateReadyPromise;
  }

  function markBrowserRouterStateReady(): void {
    browserRouterStateHasCommitted = true;
    const resolveReady = resolveBrowserRouterStateReady;
    resolveBrowserRouterStateReady = null;
    browserRouterStateReadyPromise = null;
    resolveReady?.();
  }

  function beginNavigation(kind: "navigation" | "refresh" = "navigation"): number {
    // User navigation owns the next visible result. Revoke any HMR payload
    // already suspended on RSC resolution so it cannot commit first and make
    // the still-current navigation look stale by advancing visible state.
    latestHmrUpdateId += 1;
    activeNavigationId += 1;
    // Like Next.js's action queue, which discards pending actions for
    // ACTION_NAVIGATE and ACTION_RESTORE but runs ACTION_REFRESH behind them.
    if (kind !== "refresh") latestActionDiscardingNavigationId = activeNavigationId;
    pendingUserNavigationId = activeNavigationId;
    pendingUserNavigationLane = null;
    pendingUserNavigationCommitStarted = false;
    pendingUserNavigationOwnCommitStarted = false;
    pendingUserNavigationRestoreRenderId = null;
    pendingUserNavigationDispatch = null;
    pendingUserNavigationShellHref = null;
    retiredNavigationUrl = null;
    // A same-URL action tree waiting for the superseded navigation's commit
    // stops waiting: the new navigation discards it.
    notifyUserNavigationCommitWaiters();
    return activeNavigationId;
  }

  function getActiveNavigationId(): number {
    return activeNavigationId;
  }

  function allocateRenderId(): number {
    nextNavigationRenderId += 1;
    return nextNavigationRenderId;
  }

  function hasBrowserRouterState(): boolean {
    return browserRouterStateRef !== null;
  }

  function isCurrentNavigation(navId: number): boolean {
    return navId === activeNavigationId;
  }

  function ownsRouterForServerAction(navId: number): boolean {
    return latestActionDiscardingNavigationId <= navId;
  }

  /**
   * Whether a user navigation (including a refresh or history restore) is
   * pending and none of its own authoritative renders has committed yet.
   */
  function isUserNavigationUncommitted(): boolean {
    return pendingUserNavigationId !== null && !pendingUserNavigationOwnCommitStarted;
  }

  /** Whether the pending user navigation has not handed its state to React yet. */
  function isUserNavigationUndispatched(): boolean {
    return isUserNavigationUncommitted() && pendingUserNavigationDispatch === null;
  }

  function notifyUserNavigationCommitWaiters(): void {
    if (userNavigationCommitWaiters.length === 0) return;
    const waiters = userNavigationCommitWaiters;
    userNavigationCommitWaiters = [];
    // Each waiter checks its own condition again and re-queues if it still holds.
    for (const resolve of waiters) resolve();
  }

  function waitWhile(condition: () => boolean): Promise<void> | null {
    if (!condition()) return null;
    return new Promise<void>((resolve) => {
      userNavigationCommitWaiters.push(resolve);
    }).then(() => waitWhile(condition) ?? undefined);
  }

  /**
   * Like Next.js's action queue, a server action dispatched while a user
   * navigation is pending starts once the navigation's state is known (the
   * navigate reducer has returned), and runs on that state. Returns null when
   * nothing is pending, so the action starts synchronously as before. A
   * navigation that starts while the action waits queues it behind that one.
   */
  function waitForUserNavigationDispatch(): Promise<void> | null {
    return waitWhile(isUserNavigationUndispatched);
  }

  /**
   * Resolves once the pending user navigation's own render has committed (or
   * the navigation settled or was discarded). A same-URL action tree built on
   * that navigation's state waits for it, so it lands on top of the
   * navigation's commit instead of replacing its uncommitted render.
   */
  function waitForUserNavigationCommit(): Promise<void> | null {
    return waitWhile(isUserNavigationUncommitted);
  }

  /** The pending user navigation's dispatched state, while it is not yet committed. */
  function getUncommittedUserNavigationState(): { href: string; state: AppRouterState } | null {
    return isUserNavigationUncommitted() ? pendingUserNavigationDispatch : null;
  }

  function recordUserNavigationDispatch(navId: number, href: string, state: AppRouterState): void {
    if (navId !== pendingUserNavigationId || pendingUserNavigationOwnCommitStarted) return;
    pendingUserNavigationDispatch = { href, state };
    notifyUserNavigationCommitWaiters();
  }

  function beginPendingBrowserRouterState(): PendingBrowserRouterState {
    const setter = getBrowserRouterStateSetter();

    if (activePendingBrowserRouterState && !activePendingBrowserRouterState.settled) {
      activePendingBrowserRouterState.settled = true;
      activePendingBrowserRouterState.resolve(getBrowserRouterState());
    }

    let resolvePending: ((state: AppRouterState) => void) | undefined;
    const promise = new Promise<AppRouterState>((resolve) => {
      resolvePending = resolve;
    });

    if (!resolvePending) {
      throw new Error("[vinext] Failed to initialize browser router promise");
    }

    const pending: PendingBrowserRouterState = {
      promise,
      resolve: resolvePending,
      settled: false,
    };

    activePendingBrowserRouterState = pending;
    setter(promise);

    return pending;
  }

  function settlePendingBrowserRouterState(
    pending: PendingBrowserRouterState | null | undefined,
  ): void {
    if (!pending || pending.settled) return;

    pending.settled = true;
    pending.resolve(getBrowserRouterState());

    if (activePendingBrowserRouterState === pending) {
      activePendingBrowserRouterState = null;
    }
  }

  // A started hard navigation leaves its pending state unresolved, like
  // Next.js's MPA navigation: resolving it would commit the old tree and the
  // navigation's transition (dropping useTransition's isPending) before unload.
  function abandonPendingBrowserRouterState(
    pending: PendingBrowserRouterState | null | undefined,
  ): void {
    if (!pending || pending.settled) return;

    pending.settled = true;
    if (activePendingBrowserRouterState === pending) {
      activePendingBrowserRouterState = null;
    }
  }

  function finalizeNavigation(
    navId: number,
    pending: PendingBrowserRouterState | null | undefined,
  ): void {
    settlePendingBrowserRouterState(pending);

    if (isCurrentNavigation(navId)) {
      pendingUserNavigationId = null;
      pendingUserNavigationLane = null;
      // Server action redirects reuse this navigation id without
      // beginNavigation(), so its retired URL must not outlive it.
      pendingUserNavigationShellHref = null;
      pendingUserNavigationDispatch = null;
      retiredNavigationUrl = null;
      clearPendingPathname(navId);
      notifyUserNavigationCommitWaiters();
    }
  }

  /**
   * Discard the user navigation that has not committed yet, keeping
   * `visibleState` (the committed tree) on screen. Next.js does the same when
   * a raw history.pushState/replaceState dispatches ACTION_RESTORE: the
   * pending action is marked discarded and the restore commits the current
   * tree in a transition, which replaces the navigation's suspended one.
   * Returns whether a navigation was discarded.
   */
  function discardPendingNavigation(visibleState: AppRouterState | null): boolean {
    if (pendingUserNavigationId === null) {
      // Like Next.js's ACTION_RESTORE, the write still discards server actions
      // in flight: their trees and redirects must not land over its URL.
      // A render React is committing right now (an action's or an HMR
      // update's: the write comes from its layout effects) is already
      // visible, so it stays, and the restore sets its tree, not the
      // previous one.
      const committing = readCommittingRender();
      const keptRenderId = committing?.renderId ?? null;
      const retiresActionRender = hasUncommittedActionRender(keptRenderId);
      activeNavigationId += 1;
      latestActionDiscardingNavigationId = activeNavigationId;
      // Any other internal redirect's render or same-URL tree React already
      // has (suspended) would still commit: the restore replaces it, as it
      // does a pending navigation's render below.
      if (retiresActionRender) {
        retireDispatchedRenders(committing ? committing.state : visibleState, keptRenderId);
      }
      return false;
    }
    // Once a render of the navigation starts committing, the destination is
    // visible and later history writes (including from its own layout
    // effects) land on top of it, so there is nothing left to discard.
    if (pendingUserNavigationCommitStarted) return false;

    if (pendingUserNavigationShellHref !== null) {
      // The optimistic shell is already visible. Next.js treats its commit as
      // the navigation's, so the write lands on top of it and the content
      // still streams in. Keep the navigation but retire its URL, and release
      // its pending renders' snapshots so hooks read the URL just written.
      retiredNavigationUrl = {
        navigationId: pendingUserNavigationId,
        href: pendingUserNavigationShellHref,
      };
      for (const renderId of pendingNavigationPrePaintEffects.keys()) {
        releaseRenderSnapshot(renderId);
      }
      return false;
    }

    activeNavigationId += 1;
    latestActionDiscardingNavigationId = activeNavigationId;
    pendingUserNavigationId = null;
    pendingUserNavigationLane = null;
    pendingUserNavigationDispatch = null;
    retireDispatchedRenders(visibleState);
    notifyUserNavigationCommitWaiters();
    return true;
  }

  /**
   * Called before a navigation starts. It supersedes every internal action
   * redirect render dispatched before it, but React still holds their updates
   * (suspended): one would commit later under the source URL, its history
   * write skipped, if the navigation renders nothing (a blocked redirect).
   * The committed tree is set again first, as the raw history write does, so
   * the navigation also starts from it. Same-URL trees alone are left alone:
   * they commit under the URL they were posted from.
   */
  function retireSupersededActionRedirectRenders(visibleState: AppRouterState | null): void {
    if (pendingUserNavigationId !== null) return;
    const committing = readCommittingRender();
    const keptRenderId = committing?.renderId ?? null;
    let retiresRedirectRender = false;
    for (const renderId of pendingNavigationCommits.keys()) {
      if (renderId !== keptRenderId) retiresRedirectRender = true;
    }
    if (!retiresRedirectRender) return;
    retireDispatchedRenders(committing ? committing.state : visibleState, keptRenderId, true);
  }

  /**
   * The render React is committing right now (between its insertion and layout
   * effects), with the state it commits: an internal action redirect's render,
   * a same-URL action tree, or a render neither tracks (an HMR update).
   */
  function readCommittingRender(): {
    renderId: number;
    state: AppRouterState | null;
  } | null {
    const renderId = committingNavigationRenderId;
    if (renderId === null) return null;
    const pendingCommit = pendingNavigationCommits.get(renderId);
    if (pendingCommit) return { renderId, state: pendingCommit.committedState };
    const sameUrlActionRender = pendingSameUrlActionRenders.get(renderId);
    if (sameUrlActionRender) return { renderId, state: sameUrlActionRender.state };
    // Another render is already visible too: it stays. The state ref holds
    // it, as it moves during render.
    return { renderId, state: browserRouterStateRef?.current ?? null };
  }

  /**
   * Whether an internal action redirect's render or a same-URL action tree,
   * other than `keptRenderId`, has been dispatched (or, for a redirect, is
   * preparing) and has not committed.
   */
  function hasUncommittedActionRender(keptRenderId: number | null): boolean {
    for (const renderId of pendingNavigationCommits.keys()) {
      if (renderId !== keptRenderId) return true;
    }
    for (const renderId of pendingSameUrlActionRenders.keys()) {
      if (renderId !== keptRenderId) return true;
    }
    return false;
  }

  /**
   * Replace every dispatched, uncommitted render with `visibleState` (the
   * committed tree, or the one committing), after the navigation id moved on.
   * `keptRenderId` is a render React is committing right now: it stays.
   * `keepScrollIntent` is for a navigation starting: the intent is its own.
   */
  function retireDispatchedRenders(
    visibleState: AppRouterState | null,
    keptRenderId: number | null = null,
    keepScrollIntent = false,
  ): void {
    // The discarded destination never shows, so neither its hash target nor
    // the top-of-page fallback that navigateClientSide schedules may scroll.
    // A committing render's own scroll still runs.
    if (keepScrollIntent) {
      // The intent belongs to the navigation that supersedes the renders.
    } else if (keptRenderId === null) {
      clearAppRouterScrollIntent();
    } else {
      const pendingScrollIntent = getPendingAppRouterScrollIntent();
      if (pendingScrollIntent !== null && pendingScrollIntent.commitId !== keptRenderId) {
        clearAppRouterScrollIntent();
      }
    }

    // These renders will never mount their NavigationCommitSignal, so release
    // their render snapshots here; hooks then read the URL the history write
    // just committed. Their commit effects would only do the same, since the
    // navigation id above is no longer current.
    for (const renderId of pendingNavigationPrePaintEffects.keys()) {
      if (renderId === keptRenderId) continue;
      pendingNavigationPrePaintEffects.delete(renderId);
      releaseRenderSnapshot(renderId);
    }
    clearCommittedNavigationFailureTargets(nextNavigationRenderId);
    if (keptRenderId === null) {
      settleNavigationCommits(nextNavigationRenderId, false);
    } else {
      for (const [renderId, pendingCommit] of pendingNavigationCommits) {
        if (renderId === keptRenderId) continue;
        pendingNavigationCommits.delete(renderId);
        pendingCommit.resolve(false);
      }
    }
    // A retired same-URL tree drops what its action revalidated, so the
    // action's discarded revalidation refreshes once navigations settle, as
    // for an action discarded before its tree was dispatched.
    const discardedSameUrlActionRenders: Array<() => void> = [];
    for (const [renderId, sameUrlActionRender] of pendingSameUrlActionRenders) {
      if (renderId === keptRenderId) continue;
      pendingSameUrlActionRenders.delete(renderId);
      discardedSameUrlActionRenders.push(sameUrlActionRender.notifyDiscarded);
    }

    if (visibleState && setBrowserRouterState) {
      const setter = setBrowserRouterState;
      startTransition(() => {
        setter(visibleState);
      });
      // The state ref moves during render, so it can still hold the discarded
      // tree. The restore replaces it, so the server actions that waited for
      // the navigation start from the restored state.
      if (browserRouterStateRef) browserRouterStateRef.current = visibleState;
      // A same-URL tree writes its history metadata when it is dispatched,
      // and a raw write copies it into the entry it adds. The current entry
      // describes the restored tree again.
      if (discardedSameUrlActionRenders.length > 0) {
        syncHistoryStatePreviousNextUrl(visibleState.previousNextUrl, visibleState.bfcacheIds);
      }
    }
    for (const notifyDiscarded of discardedSameUrlActionRenders) notifyDiscarded();
  }

  /**
   * Publish the URL update of a navigation render React is committing right
   * now. Its history entry is already written, but publishing normally runs in
   * NavigationCommitSignal's layout effect, after the route's own layout
   * effects. Called before a raw history write from such an effect, so the
   * write is published on top of the destination's.
   */
  function flushCommittingNavigationUrl(): void {
    if (committingNavigationRenderId !== null) {
      drainPrePaintEffects(committingNavigationRenderId);
    }
  }

  function releaseRenderSnapshot(renderId: number): void {
    if (snapshotRenderIds.delete(renderId)) {
      commitClientNavigationStateImpl(undefined, { releaseSnapshot: true });
    }
  }

  function isRetiredNavigationUrl(navId: number, targetHref: string): boolean {
    // A redirect hop renders a different URL, including one that only adds a
    // hash, which still becomes visible.
    return (
      retiredNavigationUrl !== null &&
      retiredNavigationUrl.navigationId === navId &&
      retiredNavigationUrl.href === normalizeBrowserHref(targetHref)
    );
  }

  function writeNavigationRenderHistory(renderId: number): void {
    const effect = pendingNavigationPrePaintEffects.get(renderId);
    const writeHistory = effect?.writeHistory;
    if (!effect || !writeHistory) {
      return;
    }
    effect.writeHistory = null;
    writeHistory();
  }

  /**
   * Run all queued pre-paint effects for renderIds up to and including the
   * given renderId. When React supersedes a startTransition update (rapid
   * clicks on same-route links), the superseded NavigationCommitSignal never
   * mounts, so its pre-paint effect never fires. By draining all effects
   * <= the committed renderId here, the winning transition cleans up after
   * any superseded ones, keeping the counter balanced.
   *
   * Invariant: each superseded navigation gets a commitClientNavigationState()
   * to balance the activateNavigationSnapshot() from its renderNavigationPayload call.
   */
  function drainPrePaintEffects(upToRenderId: number): void {
    for (const [id, effect] of pendingNavigationPrePaintEffects) {
      if (id > upToRenderId) {
        continue;
      }

      pendingNavigationPrePaintEffects.delete(id);
      if (id === upToRenderId) {
        // The history write has already run unless React never started
        // committing this render (the dev recovery boundary replaced it).
        effect.writeHistory?.();
        effect.publish();
      } else {
        // Superseded navigations still need to balance the snapshot counter.
        releaseRenderSnapshot(id);
      }
    }
  }

  /**
   * Settle all pending navigation renders through the supplied renderId. Only
   * the exact render whose layout effect ran is a successful commit; older
   * superseded renders and cleanup-only settlements resolve as no-commit.
   */
  function settleNavigationCommits(renderId: number, committed: boolean): void {
    for (const [pendingId, pendingCommit] of pendingNavigationCommits) {
      if (pendingId > renderId) {
        continue;
      }

      pendingNavigationCommits.delete(pendingId);
      const didCommit = committed && pendingId === renderId;
      if (didCommit && pendingCommit.committedState !== null) {
        pendingCommit.onCommittedState?.(pendingCommit.committedState);
      }
      pendingCommit.resolve(didCommit);
    }
  }

  /**
   * Runs when React starts committing a render, before it changes the route
   * tree's DOM, and writes the render's history entry.
   */
  function beginNavigationRenderCommit(renderId: number): void {
    committingNavigationRenderId = renderId;
    markNavigationRenderVisible(renderId);
    clearCommittedNavigationFailureTargets(renderId);
    writeNavigationRenderHistory(renderId);
  }

  /** Records that a render is now visible, ending its navigation's wait. */
  function markNavigationRenderVisible(renderId: number): void {
    // The optimistic shell is a detached commit: the authoritative render
    // that follows is still pending, so it does not end discardability.
    const committingCommit = pendingNavigationCommits.get(renderId);
    const committingOperation = committingCommit?.committedState?.activeOperation;
    if (
      committingCommit &&
      committingOperation?.navigationCommitKind === "detached" &&
      committingOperation.navigationId === pendingUserNavigationId
    ) {
      pendingUserNavigationShellHref = normalizeBrowserHref(committingCommit.targetHref);
      // Next.js's action queue completes the navigation once its shell state
      // commits and streams the deferred data afterward: server actions run
      // on the visible shell from here on.
      pendingUserNavigationOwnCommitStarted = true;
    } else {
      pendingUserNavigationCommitStarted = true;
      if (
        (committingOperation?.navigationId !== undefined &&
          committingOperation.navigationId === pendingUserNavigationId) ||
        (pendingUserNavigationRestoreRenderId !== null &&
          renderId === pendingUserNavigationRestoreRenderId)
      ) {
        pendingUserNavigationOwnCommitStarted = true;
      }
    }
  }

  /**
   * Dev only: the recovery boundary replaced a render's subtree, so its commit
   * signals never run. The error fallback is what became visible: the render
   * settles as committed, its URL update runs, its navigation can finish, and
   * the server actions that waited for it resume.
   */
  function recoverNavigationRender(renderId: number): void {
    markNavigationRenderVisible(renderId);
    commitNavigationRender(renderId);
  }

  function commitNavigationRender(renderId: number): void {
    committingNavigationRenderId = null;
    for (const sameUrlActionRenderId of pendingSameUrlActionRenders.keys()) {
      if (sameUrlActionRenderId <= renderId)
        pendingSameUrlActionRenders.delete(sameUrlActionRenderId);
    }
    drainPrePaintEffects(renderId);
    settleNavigationCommits(renderId, true);
    notifyUserNavigationCommitWaiters();
  }

  function clearCommittedNavigationFailureTargets(renderId: number): void {
    for (const [pendingId, targetHref] of pendingNavigationFailureTargets) {
      if (pendingId > renderId) {
        continue;
      }

      pendingNavigationFailureTargets.delete(pendingId);
      clearAppNavigationFailureTarget(targetHref);
    }
  }

  async function hmrReplaceTree(
    nextElements: Promise<AppElements>,
    pendingNavigationSnapshot:
      | ClientNavigationRenderSnapshot
      | Promise<ClientNavigationRenderSnapshot>,
  ): Promise<void> {
    // Claim the generation before the snapshot (read from the response
    // headers) resolves, so an older update still decoding cannot commit.
    const hmrUpdateId = ++latestHmrUpdateId;
    const startedDuringUserNavigation = pendingUserNavigationLane === "navigation";
    if (!hasBrowserRouterState()) return;

    const currentState = getBrowserRouterState();
    const renderId = allocateRenderId();
    // Await both so a failed response does not leave either rejection unobserved.
    // Approval below reads the RouteManifest, so its load joins them.
    const [navigationSnapshot, , routeManifestLoaded] = await Promise.all([
      pendingNavigationSnapshot,
      nextElements,
      loadRouteManifest(),
    ]);
    const pending = await createPendingNavigationCommit({
      currentState,
      nextElements,
      navigationSnapshot,
      operationLane: "hmr",
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      renderId,
      type: "replace",
    });

    if (hmrUpdateId !== latestHmrUpdateId || startedDuringUserNavigation) return;

    // createPendingNavigationCommit awaits the new RSC payload. While
    // suspended, the prior broken render can unmount BrowserRoot. Re-check
    // before dispatching so a racing unmount doesn't surface as an
    // initialized-setter error.
    if (!hasBrowserRouterState()) return;

    // Without the RouteManifest the update cannot be classified; reload it.
    // The snapshot path has basePath stripped.
    if (routeManifestLoaded === false) {
      performHardNavigation(
        withBasePath(createSnapshotPathAndSearch(navigationSnapshot), basePath),
      );
      return;
    }

    const approval = approveHmrVisibleCommit({
      currentState: getBrowserRouterState(),
      pending,
      routeManifest: deps.getRouteManifest?.() ?? null,
      targetHref: createSnapshotPathAndSearch(navigationSnapshot),
    });
    if (approval.approvedCommit) {
      // Commit as a transition, like Next.js's hmrRefresh. An urgent update
      // that suspends replaces revealed content with the nearest Suspense
      // fallback, which shrinks the document and clamps the scroll position.
      const approvedHmrCommit = approval.approvedCommit;
      startTransition(() => {
        dispatchVisibleCommit(approvedHmrCommit);
      });
    } else if (approval.decision.disposition === "hard-navigate") {
      performHardNavigation(createSnapshotPathAndSearch(navigationSnapshot));
    }
  }

  /**
   * Rendered before the route tree (see createAppRouteTree). Insertion effects
   * run in the mutation phase, in tree order, after each component's own
   * subtree mutations, so this one runs before React changes the route tree's
   * DOM. An effect on NavigationCommitSignal itself would run after them.
   */
  function NavigationHistoryCommit(this: void, { renderId }: { renderId: number }): null {
    useInsertionEffect(() => {
      beginNavigationRenderCommit(renderId);
    }, [renderId]);

    return null;
  }

  function NavigationCommitSignal(
    this: void,
    {
      renderId,
      children,
    }: {
      renderId: number;
      children?: ReactNode;
    },
  ): ReactNode {
    useLayoutEffect(() => {
      commitNavigationRender(renderId);

      return () => {
        // Settle pending renders without publishing their candidate state when
        // React unmounts this component before its layout effect commits (for
        // example, when an error boundary replaces the navigation subtree).
        settleNavigationCommits(renderId, false);
      };
    }, [renderId]);

    return children;
  }

  function dispatchApprovedVisibleCommit(
    renderId: number,
    commit: ApprovedVisibleCommit,
    pendingRouterState: PendingBrowserRouterState | null,
    visibleCommitMode: NavigationRuntimeVisibleCommitMode,
    republishPendingRouterState: boolean,
    takeTransitionTypes: (() => readonly string[] | undefined) | undefined,
  ): void {
    const setter = getBrowserRouterStateSetter();
    // Every dispatch takes the types, whichever branch it runs. React claims
    // the queued types when it starts the next Transition commit, so adding
    // them again later (for instance from the response-completion recovery
    // below, while the first commit's view transition is still starting) would
    // tag another commit. A pending router state was published in the
    // Transition that started the navigation, which already added them.
    const transitionTypes = takeTransitionTypes?.();
    const pendingCommit = pendingNavigationCommits.get(renderId);

    const captureCandidateState = (state: AppRouterState): AppRouterState => {
      if (pendingCommit) {
        pendingCommit.committedState = state;
      }
      return state;
    };

    if (pendingRouterState) {
      // Programmatic navigation already runs inside React.startTransition, so
      // resolving the deferred promise is normally sufficient. A same-path
      // search+hash response whose visible tree is unchanged can be retained by
      // React without mounting the new NavigationCommitSignal, though. In that
      // narrow case, publish the resolved state directly as well; the signal's
      // commit effects remain the authority for URL and scroll effects,
      // including when the response suspends or changes the tree. The publish
      // stays a transition: the payload can still be resolving, and a sync
      // render that suspends replaces the visible page with the nearest
      // Suspense fallback. This branch ignores visibleCommitMode: its only
      // "synchronous" caller (gesture push) never has a pending router state.
      if (pendingRouterState.settled) return;
      const committedState = captureCandidateState(
        applyApprovedVisibleCommit(getBrowserRouterState(), commit),
      );
      pendingRouterState.settled = true;
      pendingRouterState.resolve(committedState);
      if (activePendingBrowserRouterState === pendingRouterState) {
        activePendingBrowserRouterState = null;
      }
      if (republishPendingRouterState) {
        startTransition(() => {
          addNavigationTransitionTypes(transitionTypes);
          setter(committedState);
        });
      }
      return;
    }

    // This is intentionally distinct from dispatchVisibleCommit
    // below: that helper leaves priority to its callers (history traversal
    // calls it inside its own flushSync; HMR and same-URL action revalidation
    // wrap it in startTransition), whereas the gesture commit fires after an
    // `await` inside a held async transition and must be forced out here with
    // flushSync. Don't consolidate the two.
    if (visibleCommitMode === "synchronous") {
      flushSync(() => {
        const committedState = captureCandidateState(
          applyApprovedVisibleCommit(getBrowserRouterState(), commit),
        );
        setter(committedState);
      });
      return;
    }

    startTransition(() => {
      addNavigationTransitionTypes(transitionTypes);
      const committedState = captureCandidateState(
        applyApprovedVisibleCommit(getBrowserRouterState(), commit),
      );
      setter(committedState);
    });
  }

  /** Calls the setter directly; the caller chooses the update's priority. */
  function dispatchVisibleCommit(commit: ApprovedVisibleCommit): void {
    const setter = getBrowserRouterStateSetter();
    setter(applyApprovedVisibleCommit(getBrowserRouterState(), commit));
  }

  function createRestoredHistorySnapshotCommit(options: {
    currentState: AppRouterState;
    renderId: number;
    restoredState: AppRouterState;
  }): PendingNavigationCommit {
    const operation: PendingOperationRecord = {
      id: options.renderId,
      lane: "traverse",
      startedVisibleCommitVersion: options.currentState.visibleCommitVersion,
      state: "pending",
    };

    return {
      action: {
        bfcacheIds: options.restoredState.bfcacheIds,
        elements: options.restoredState.elements,
        interception: options.restoredState.interception,
        interceptionContext: options.restoredState.interceptionContext,
        layoutIds: options.restoredState.layoutIds,
        navigationSnapshot: options.restoredState.navigationSnapshot,
        operation,
        previousNextUrl: options.restoredState.previousNextUrl,
        renderId: options.renderId,
        rootLayoutTreePath: options.restoredState.rootLayoutTreePath,
        reuseCurrentBfcacheIds: false,
        routeId: options.restoredState.routeId,
        skippedLayoutIds: [],
        slotBindings: options.restoredState.slotBindings,
        type: "traverse",
      },
      interception: options.restoredState.interception,
      interceptionContext: options.restoredState.interceptionContext,
      previousNextUrl: options.restoredState.previousNextUrl,
      rootLayoutTreePath: options.restoredState.rootLayoutTreePath,
      routeId: options.restoredState.routeId,
      restoredHistorySnapshot: true,
      skippedLayoutIds: [],
    };
  }

  function restoreHistorySnapshotVisibleState(options: {
    restoreCopiedExternalHistoryEntry?: boolean;
    beforeCommit?: () => void;
    navId: number;
    state: AppRouterState;
    targetHref: string;
  }): boolean {
    if (
      !options.restoreCopiedExternalHistoryEntry &&
      !isSnapshotTargetHref(basePath, options.state.navigationSnapshot, options.targetHref)
    ) {
      return false;
    }

    // A user pushState entry copies the current App Router tree while exposing a
    // different URL to navigation hooks. Approve restoration against the copied
    // tree's route, then let commitClientNavigationState publish the browser URL.
    const approvalTargetHref = options.restoreCopiedExternalHistoryEntry
      ? createSnapshotPathAndSearch(options.state.navigationSnapshot)
      : options.targetHref;

    const currentState = getBrowserRouterState();
    const renderId = allocateRenderId();
    const pending = createRestoredHistorySnapshotCommit({
      currentState,
      renderId,
      restoredState: options.state,
    });
    const approval = approvePendingNavigationCommit({
      activeNavigationId,
      currentState,
      pending,
      routeManifest: getRouteManifest(),
      startedNavigationId: options.navId,
      targetHref: approvalTargetHref,
    });

    if (approval.approvedCommit === null) {
      return false;
    }

    options.beforeCommit?.();
    if (options.navId === pendingUserNavigationId) {
      pendingUserNavigationRestoreRenderId = renderId;
    }
    dispatchVisibleCommit(approval.approvedCommit);
    recordUserNavigationDispatch(options.navId, options.targetHref, options.state);
    return true;
  }

  function notifyDiscardedServerActionRevalidation(
    lifecycleOptions: SameUrlServerActionLifecycleOptions | undefined,
  ): void {
    const revalidation = lifecycleOptions?.revalidation ?? "none";
    if (!shouldScheduleRefreshForDiscardedServerAction(revalidation)) return;

    lifecycleOptions?.onDiscardedRevalidation?.();
  }

  function isSamePathSearchHashCommit(targetHref: string): boolean {
    if (typeof window === "undefined") return false;

    try {
      const currentUrl = new URL(window.location.href);
      const targetUrl = new URL(targetHref, currentUrl.href);
      return (
        targetUrl.origin === currentUrl.origin &&
        targetUrl.pathname === currentUrl.pathname &&
        targetUrl.search !== currentUrl.search &&
        targetUrl.hash !== ""
      );
    } catch {
      return false;
    }
  }

  function shouldRepublishPendingRouterState(options: BrowserNavigationPayloadOptions): boolean {
    if (options.actionType === "traverse") return false;
    if (options.historyUpdateMode === undefined) return false;
    if (options.scrollIntent?.hash == null) return false;
    return isSamePathSearchHashCommit(options.targetHref);
  }

  async function renderNavigationPayload(
    options: BrowserNavigationPayloadOptions,
  ): Promise<NavigationPayloadOutcome> {
    let discarded = false;
    const notifyDiscarded = () => {
      if (discarded) return;
      discarded = true;
      options.onDiscarded?.();
    };
    const outcome = await renderNavigationPayloadOutcome(options, notifyDiscarded);
    if (outcome === "no-commit") notifyDiscarded();
    return outcome;
  }

  async function renderNavigationPayloadOutcome(
    options: BrowserNavigationPayloadOptions,
    notifyDiscarded: () => void,
  ): Promise<NavigationPayloadOutcome> {
    // The render is pending from the start, before the RouteManifest and its
    // payload load, so a navigation or a raw history write that supersedes it
    // during either wait retires it.
    const renderId = allocateRenderId();
    let resolveCommitted: ((committed: boolean) => void) | undefined;
    const committed = new Promise<boolean>((resolve) => {
      resolveCommitted = resolve;
      pendingNavigationCommits.set(renderId, {
        committedState: null,
        onCommittedState: options.onCommittedState,
        // A retirement or a later commit settles the render here, possibly
        // while it is still being prepared: it is discarded now, not once that
        // preparation returns.
        resolve: (didCommit) => {
          if (!didCommit) notifyDiscarded();
          resolve(didCommit);
        },
        targetHref: options.targetHref,
      });
    });

    // Approval reads the RouteManifest. Without it the commit cannot be
    // classified: the navigation that still owns the router loads as a
    // document instead, and a superseded one commits nothing.
    const routeManifestLoad = loadRouteManifest();
    if (routeManifestLoad !== null && !(await routeManifestLoad)) {
      pendingNavigationCommits.delete(renderId);
      resolveCommitted?.(false);
      settlePendingBrowserRouterState(options.pendingRouterState);
      consumeAppRouterScrollIntent(options.scrollIntent ?? null);
      if (isCurrentNavigation(options.navId)) {
        performHardNavigation(
          options.targetHref,
          options.historyUpdateMode === "push" ? "assign" : "replace",
        );
      }
      return "no-commit";
    }

    if (options.navId === pendingUserNavigationId) {
      pendingUserNavigationLane = options.operationLane;
    }

    const failureTarget = getAppNavigationFailureTarget(options.targetHref);
    if (failureTarget) {
      pendingNavigationFailureTargets.set(renderId, failureTarget);
    }

    try {
      // Preparation is historical: identities and the started commit version
      // come from the initiating state. Approval below intentionally stays live
      // so superseding navigations and unrelated visible commits still reject.
      const pendingOptions = {
        currentState: options.navigationInitiationState,
        navigationCommitKind: options.navigationCommitKind,
        navigationId: options.navId,
        navigationSnapshot: options.navigationSnapshot,
        operationLane: options.operationLane,
        payloadOrigin: options.payloadOrigin,
        previousNextUrl: options.previousNextUrl,
        renderId,
        restoredBfcacheIds: options.restoredBfcacheIds,
        reuseCurrentBfcacheIds: options.reuseCurrentBfcacheIds,
        suppliedInterceptionSource: options.suppliedInterceptionSource,
        type: options.actionType,
      };
      const pending =
        options.nextElements instanceof Promise
          ? await createPendingNavigationCommit({
              ...pendingOptions,
              nextElements: options.nextElements,
            })
          : createPendingNavigationCommitFromElements({
              ...pendingOptions,
              nextElements: options.nextElements,
            });

      const approval = approvePendingNavigationCommit({
        activeNavigationId,
        currentState: getBrowserRouterState(),
        pending,
        routeManifest: getRouteManifest(),
        startedNavigationId: options.navId,
        targetHref: options.targetHref,
      });

      if (approval.decision.disposition === "no-commit") {
        settlePendingBrowserRouterState(options.pendingRouterState);
        pendingNavigationFailureTargets.delete(renderId);
        if (failureTarget) {
          clearAppNavigationFailureTarget(failureTarget);
        }
        pendingNavigationCommits.delete(renderId);
        resolveCommitted?.(false);
        // A detached shell shares its navigation's scroll intent, which the
        // navigation's own payload commits or consumes.
        if (options.navigationCommitKind !== "detached") {
          consumeAppRouterScrollIntent(options.scrollIntent ?? null);
        }
        return "no-commit";
      }

      if (approval.decision.disposition === "hard-navigate") {
        pendingNavigationFailureTargets.delete(renderId);
        pendingNavigationCommits.delete(renderId);
        consumeAppRouterScrollIntent(options.scrollIntent ?? null);
        // Like Next.js's completeHardNavigation, only a push adds a history entry.
        if (
          performHardNavigation(
            options.targetHref,
            options.historyUpdateMode === "push" ? "assign" : "replace",
          )
        ) {
          abandonPendingBrowserRouterState(options.pendingRouterState);
          return "hard-navigate";
        }
        settlePendingBrowserRouterState(options.pendingRouterState);
        if (failureTarget) {
          clearAppNavigationFailureTarget(failureTarget);
        }
        return "no-commit";
      }

      const approvedCommit = approval.approvedCommit;
      if (approvedCommit === null) {
        throw new Error("[vinext] Commit decision did not approve a visible commit");
      }
      // History metadata describes the tree that will actually become visible,
      // including planner-approved retained slots and BFCache identities. The
      // raw response action can mark those slots default/unmatched even though
      // the reducer preserves their active content.
      const approvedVisibleState = applyApprovedVisibleCommit(
        getBrowserRouterState(),
        approvedCommit,
      );

      const commitEffect = options.createNavigationCommitEffect({
        activeRoutePaths: resolveActiveRoutePaths(approvedVisibleState.slotBindings),
        bfcacheIds: approvedVisibleState.bfcacheIds,
        href: options.targetHref,
        historyUpdateMode: options.historyUpdateMode,
        navId: options.navId,
        params: options.params,
        previousNextUrl: approvedCommit.previousNextUrl,
        targetHistoryIndex: options.targetHistoryIndex,
      });
      pendingNavigationPrePaintEffects.set(renderId, {
        writeHistory: () => {
          // Decided at commit: the URL can be retired while this render is pending.
          commitEffect.writeHistory({
            keepCurrentUrl: isRetiredNavigationUrl(options.navId, options.targetHref),
          });
        },
        publish: () => {
          commitEffect.publish({ releaseSnapshot: snapshotRenderIds.delete(renderId) });
        },
      });
      claimAppRouterScrollIntentForCommit(options.scrollIntent, renderId);
      // The render snapshot gives hooks this navigation's URL while it renders.
      // A retired URL is not becoming visible, so hooks read the current one.
      if (!isRetiredNavigationUrl(options.navId, options.targetHref)) {
        activateNavigationSnapshot();
        snapshotRenderIds.add(renderId);
      }
      dispatchApprovedVisibleCommit(
        renderId,
        approvedCommit,
        options.pendingRouterState,
        options.visibleCommitMode ?? "transition",
        shouldRepublishPendingRouterState(options),
        options.takeTransitionTypes,
      );
      // The optimistic shell is detached: the navigation's own state follows.
      if (options.navigationCommitKind !== "detached") {
        recordUserNavigationDispatch(options.navId, options.targetHref, approvedVisibleState);
      }
      if (options.navigationResponseCompletion) {
        // Keep the live Flight branch streaming. If React commits it normally,
        // NavigationCommitSignal removes this render from the pending map
        // before the cache tee reaches EOF. A retained optimistic subtree can
        // otherwise leave the fully received candidate uncommitted; publish it
        // again only as that terminal recovery path. The update must stay a
        // transition: the cache tee can end while the payload is still
        // resolving (a client module still loading, or a busy main thread),
        // and a sync render that suspends replaces the visible page with the
        // nearest Suspense fallback. It adds no view transition types: the
        // dispatch above already handed them to React.
        void options.navigationResponseCompletion.then(
          () => {
            if (!isCurrentNavigation(options.navId) || !hasBrowserRouterState()) return;
            const pendingCommit = pendingNavigationCommits.get(renderId);
            const committedState = pendingCommit?.committedState;
            if (!committedState) return;
            startTransition(() => {
              getBrowserRouterStateSetter()(committedState);
            });
          },
          () => {},
        );
      }
    } catch (error) {
      pendingNavigationFailureTargets.delete(renderId);
      pendingNavigationPrePaintEffects.delete(renderId);
      pendingNavigationCommits.delete(renderId);
      if (snapshotRenderIds.delete(renderId)) {
        commitClientNavigationStateImpl(options.navId);
      }
      settlePendingBrowserRouterState(options.pendingRouterState);
      resolveCommitted?.(false);
      throw error;
    }

    return committed.then((didCommit) => (didCommit ? "committed" : "no-commit"));
  }

  async function commitSameUrlNavigatePayload(
    nextElements: Promise<AppElements>,
    navigationSnapshot: ClientNavigationRenderSnapshot,
    returnValue?: { ok: boolean; data: unknown },
    actionInitiationState?: AppRouterState,
    lifecycleOptions?: SameUrlServerActionLifecycleOptions,
  ): Promise<unknown> {
    const currentState = actionInitiationState ?? getBrowserRouterState();
    const startedNavigationId = lifecycleOptions?.startedNavigationId ?? activeNavigationId;
    const targetHref = lifecycleOptions?.targetHref ?? window.location.href;
    // An action that started on a navigation's uncommitted state applies its
    // tree once that navigation commits, on top of it, as Next.js applies the
    // action's state after the navigation's.
    // It waits for that navigation only: once a later one supersedes it, the
    // tree is discarded below instead of waiting behind the later one.
    await waitWhile(
      () =>
        startedNavigationId === pendingUserNavigationId &&
        getUncommittedUserNavigationState() !== null,
    );
    const routeManifestLoad = loadRouteManifest();
    if (routeManifestLoad !== null && !(await routeManifestLoad)) {
      // The commit cannot be classified without the RouteManifest. An action
      // that still owns the router reloads, like a hard-navigate decision
      // below; a superseded one is discarded like a no-commit decision.
      // Either way the action ran, so its caller gets its result.
      if (isCurrentNavigation(startedNavigationId)) {
        performHardNavigation(targetHref);
      } else {
        notifyDiscardedServerActionRevalidation(lifecycleOptions);
      }
      return resolveServerActionReturnValue(returnValue);
    }
    const {
      approvedCommit,
      decision,
      pending,
      // Intentionally retained as #726-OPS-01 trace-shell scaffolding. The
      // same-URL action path can consume this trace once later lifecycle gates
      // need an observable commit explanation.
      trace: _navigationTrace,
    } = await resolveAndClassifyNavigationCommit({
      activeNavigationId,
      currentState,
      getActiveNavigationId: () => activeNavigationId,
      getCurrentStateForApproval: getBrowserRouterState,
      navigationSnapshot,
      nextElements,
      renderId: allocateRenderId(),
      operationLane: resolveServerActionOperationLane(lifecycleOptions?.revalidation ?? "none"),
      payloadOrigin: FRESH_APP_NAVIGATION_PAYLOAD_ORIGIN,
      startedNavigationId,
      routeManifest: getRouteManifest(),
      targetHref,
      type: "navigate",
    });

    // A navigation that superseded the action owns what loads next, so the
    // action neither commits nor reloads its page. A discarded revalidation is
    // refreshed once navigations settle.
    if (!isCurrentNavigation(startedNavigationId)) {
      notifyDiscardedServerActionRevalidation(lifecycleOptions);
      return resolveServerActionReturnValue(returnValue);
    }

    if (decision.disposition === "hard-navigate") {
      // Same-URL action hard navigations do not expose a navigation outcome to
      // callers. Like Next.js, the action still settles with its own result:
      // the loop guard can block the navigation, so the document may stay.
      performHardNavigation(targetHref);
      return resolveServerActionReturnValue(returnValue);
    }

    if (approvedCommit) {
      // The helper approval and this continuation are separated by a microtask
      // boundary, so re-check lifecycle authority before mutating visible UI.
      const latestApproval = approvePendingNavigationCommit({
        activeNavigationId,
        currentState: getBrowserRouterState(),
        pending,
        routeManifest: getRouteManifest(),
        startedNavigationId,
        targetHref,
      });

      if (latestApproval.decision.disposition === "hard-navigate") {
        // See the same-URL hard-navigation note above. The guard result is
        // deliberately not surfaced through the server-action return channel.
        performHardNavigation(targetHref);
        return resolveServerActionReturnValue(returnValue);
      }

      if (latestApproval.approvedCommit) {
        const approvedRevalidationCommit = latestApproval.approvedCommit;
        startTransition(() => {
          const state = applyApprovedVisibleCommit(
            getBrowserRouterState(),
            approvedRevalidationCommit,
          );
          pendingSameUrlActionRenders.set(approvedRevalidationCommit.action.renderId, {
            notifyDiscarded: () => notifyDiscardedServerActionRevalidation(lifecycleOptions),
            state,
          });
          getBrowserRouterStateSetter()(state);
        });
        syncHistoryStatePreviousNextUrl(
          approvedRevalidationCommit.previousNextUrl,
          approvedRevalidationCommit.action.bfcacheIds,
        );
      } else {
        notifyDiscardedServerActionRevalidation(lifecycleOptions);
      }
    } else if (decision.disposition === "no-commit") {
      notifyDiscardedServerActionRevalidation(lifecycleOptions);
    }

    // Same-URL server actions still return their action value even if the UI
    // update was skipped due to a superseding navigation. That preserves the
    // existing caller contract; a future Phase 2 router state model could make
    // skipped UI updates observable to the caller without conflating them here.
    return resolveServerActionReturnValue(returnValue);
  }

  function attachBrowserRouterState(
    setter: Dispatch<AppRouterState | Promise<AppRouterState>>,
    stateRef: BrowserRouterStateRef,
  ): () => void {
    setBrowserRouterState = setter;
    browserRouterStateRef = stateRef;
    markBrowserRouterStateReady();

    return () => {
      if (setBrowserRouterState === setter) {
        setBrowserRouterState = null;
      }
      if (browserRouterStateRef === stateRef) {
        browserRouterStateRef = null;
        browserRouterStateHasCommitted = false;
      }
    };
  }

  return {
    beginNavigation,
    getActiveNavigationId,
    hasBrowserRouterState,
    getBrowserRouterState,
    isCurrentNavigation,
    ownsRouterForServerAction,
    waitForUserNavigationCommit,
    waitForUserNavigationDispatch,
    getUncommittedUserNavigationState,
    performHardNavigation,
    waitForBrowserRouterStateReady,
    attachBrowserRouterState,
    beginPendingBrowserRouterState,
    abandonPendingBrowserRouterState,
    finalizeNavigation,
    discardPendingNavigation,
    retireSupersededActionRedirectRenders,
    flushCommittingNavigationUrl,
    restoreHistorySnapshotVisibleState,
    renderNavigationPayload,
    commitSameUrlNavigatePayload,
    hmrReplaceTree,
    drainPrePaintEffects,
    recoverNavigationRender,
    beginNavigationRenderCommit,
    commitNavigationRender,
    clearCommittedNavigationFailureTargets,
    NavigationCommitSignal,
    NavigationHistoryCommit,
  };
}
