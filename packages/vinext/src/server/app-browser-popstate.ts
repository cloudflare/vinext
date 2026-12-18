import { isAppOwnedHistoryState } from "./app-history-state.js";
import {
  isExternalHistoryState,
  readHistoryStateTraversalIndex,
  type HistoryTraversalIntent,
} from "./app-browser-state.js";
import type { NavigationRuntimeNavigate } from "../client/navigation-runtime.js";

type RestoreScrollPosition = (
  state: unknown,
  options?: {
    shouldContinue?: () => boolean;
  },
) => void;

type BrowserPopstateRestoreDeps = {
  getActiveNavigationId: () => number;
  getPendingNavigation: () => Promise<void> | null | undefined;
  getNavigate: () => NavigationRuntimeNavigate | undefined;
  isCurrentNavigation: (navId: number) => boolean;
  notifyAppRouterTransitionStart: (href: string) => void;
  restorePopstateScrollPosition: RestoreScrollPosition;
  setPendingNavigation: (pendingNavigation: Promise<void> | null) => void;
  shouldSkipScrollRestore: (navId: number) => boolean;
};

type SynchronousPopstateScrollRestoreDeps = {
  getActiveNavigationId: () => number;
  isCurrentNavigation: (navId: number) => boolean;
  markScrollRestoreConsumed: (navId: number) => void;
  restorePopstateScrollPosition: RestoreScrollPosition;
};

function hasSavedScrollPosition(state: unknown): boolean {
  return Boolean(state && typeof state === "object" && "__vinext_scrollY" in state);
}

export function restoreSynchronousPopstateScrollPosition(
  deps: SynchronousPopstateScrollRestoreDeps,
  state: unknown,
): void {
  const navId = deps.getActiveNavigationId();
  deps.markScrollRestoreConsumed(navId);
  deps.restorePopstateScrollPosition(state, {
    shouldContinue: () => deps.isCurrentNavigation(navId),
  });
}

function scheduleAfterFrame(callback: () => void): void {
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(callback);
    return;
  }

  queueMicrotask(callback);
}

function createPopstateTraversalIntent(historyState: unknown): HistoryTraversalIntent {
  return {
    direction: "unknown",
    historyState,
    targetHistoryIndex: readHistoryStateTraversalIndex(historyState),
  };
}

export function shouldCommitPopstateUrlWithoutNavigation(options: {
  historyState: unknown;
  isCurrentExternalHistoryTree: boolean;
  isSameAppRouteTarget: boolean;
}): boolean {
  if (isExternalHistoryState(options.historyState)) {
    return options.isCurrentExternalHistoryTree;
  }
  return options.isSameAppRouteTarget;
}

export function createPopstateRestoreHandler(
  deps: BrowserPopstateRestoreDeps,
): (event: PopStateEvent) => void {
  return (event) => {
    deps.notifyAppRouterTransitionStart(window.location.href);
    const navigate = deps.getNavigate();
    const pendingNavigation =
      navigate?.(
        window.location.href,
        0,
        "traverse",
        undefined,
        undefined,
        false,
        createPopstateTraversalIntent(event.state),
      ) ?? Promise.resolve();
    const popstateNavId = deps.getActiveNavigationId();

    deps.setPendingNavigation(pendingNavigation);
    const shouldRestoreSavedScroll = hasSavedScrollPosition(event.state);
    const shouldRestoreScrollForNavigation = () =>
      deps.isCurrentNavigation(popstateNavId) && !deps.shouldSkipScrollRestore(popstateNavId);

    if (shouldRestoreSavedScroll) {
      scheduleAfterFrame(() => {
        if (shouldRestoreScrollForNavigation()) {
          deps.restorePopstateScrollPosition(event.state, {
            shouldContinue: shouldRestoreScrollForNavigation,
          });
        }
      });
    }

    void pendingNavigation.finally(() => {
      if (shouldRestoreScrollForNavigation() && !shouldRestoreSavedScroll) {
        deps.restorePopstateScrollPosition(event.state);
      }

      if (deps.getPendingNavigation() === pendingNavigation) {
        deps.setPendingNavigation(null);
      }
    });
  };
}

export type AppRouterPopstateListenerRegistration = {
  // Moves the listener behind every popstate listener added since it was
  // registered.
  moveLast(): void;
  // Whether a traversal the router hasn't handled is pending until moveLast()
  // replays it. The router's state-only history writes skip while it is: they
  // would overwrite the traversed-to entry (Next.js's HistoryUpdater skips its
  // first write on hasMissedTraversal() the same way). Always false once moved.
  hasMissedTraversal(): boolean;
};

type PopstateListenerTarget = {
  addEventListener(type: "popstate", listener: (event: Event) => void): void;
  removeEventListener(type: "popstate", listener: (event: Event) => void): void;
};

type NavigationHistoryEntryLike = { readonly key: string };

type CurrentEntryChangeEventLike = {
  readonly isTrusted?: boolean;
  readonly navigationType?: string | null;
};

type CurrentEntryChangeListener = (event: CurrentEntryChangeEventLike) => void;

// The parts of the Navigation API (window.navigation) the missed traversal
// check reads.
export type NavigationLike = {
  readonly activation?: { readonly entry?: NavigationHistoryEntryLike | null } | null;
  readonly currentEntry?: NavigationHistoryEntryLike | null;
  entries?(): readonly NavigationHistoryEntryLike[];
  addEventListener?(type: "currententrychange", listener: CurrentEntryChangeListener): void;
  removeEventListener?(type: "currententrychange", listener: CurrentEntryChangeListener): void;
};

// Only entries the router can restore are replayed: the ones it wrote, and the
// ones vinext's patched pushState/replaceState wrote for the app (marked
// external, as Next.js's patched History API copies __NA into them). On any
// other entry the traversal is left unhandled, as in Next.js.
function isRouterHistoryState(state: unknown): boolean {
  return isAppOwnedHistoryState(state) || isExternalHistoryState(state);
}

// Tracks which history entry the router last saw, for the missed traversal
// check. It starts before main()'s first await, since vinext's History patch is
// installed at module evaluation: a pushState from that point on is no
// traversal, so its entry counts as seen. Next.js installs its History patch
// and its check in the same effect, so such a write is never replayed there
// either. Starts from the activation entry, as Next.js's hasMissedTraversal().
//
// It also knows which entries a traversal can reach: the document's entries
// when tracking starts and each time an entry is seen (so an entry a nested
// push covered before the outer push's notification is kept). A push always
// makes an entry with a new key, so one the tracker hasn't seen land is no
// traversal: a push whose currententrychange runs app code before the patch is
// notified, or one whose commit the app defers with a navigate listener's
// precommitHandler, until that commit lands.
export type AppRouterHistoryEntryTracker = {
  // Key of the last entry the router saw, or undefined without the Navigation
  // API.
  getSeenEntryKey(): string | undefined;
  // Marks the current entry as seen (a popstate the router is about to handle).
  markCurrentEntrySeen(): void;
  // Whether a traversal can have reached the entry with this key.
  isKnownEntry(key: string): boolean;
  stop(): void;
};

// vinext's History patch, as the tracker sees it (subscribeToHistoryPushes in
// shims/app-router-navigation.ts).
export type HistoryPushSource = {
  // Calls the listener as each entry pushed through the patch or a router write
  // lands; returns the unsubscribe.
  subscribe(listener: () => void): () => void;
};

export function trackAppRouterHistoryEntries(
  getNavigation: () => NavigationLike | undefined,
  historyPushes: HistoryPushSource,
): AppRouterHistoryEntryTracker {
  const navigation = getNavigation();
  let seenEntryKey = navigation?.activation?.entry?.key;
  const knownEntryKeys = new Set<string>();
  const addKnownEntries = (entries: readonly NavigationHistoryEntryLike[] | undefined): void => {
    for (const entry of entries ?? []) knownEntryKeys.add(entry.key);
  };
  addKnownEntries(navigation?.entries?.());
  let isStopped = false;
  const markCurrentEntrySeen = (): void => {
    if (isStopped) return;
    const currentNavigation = getNavigation();
    seenEntryKey = currentNavigation?.currentEntry?.key ?? seenEntryKey;
    if (seenEntryKey !== undefined) knownEntryKeys.add(seenEntryKey);
    // A push made from inside another (say, from a currententrychange listener)
    // lands its entry before the outer push is notified, which then samples the
    // inner one as current. The outer push's entry is still in session history.
    addKnownEntries(currentNavigation?.entries?.());
  };

  // Counted at the History write site rather than only from the Navigation
  // API's currententrychange, which an application listener added earlier could
  // stop with stopImmediatePropagation(). Only a push is counted: a replace
  // keeps the entry's key, and one made after an interrupted traversal
  // (BrowserRoot's layout effect, flushed by an earlier popstate listener)
  // doesn't mean the router handled that traversal.
  const unsubscribe = historyPushes.subscribe(markCurrentEntrySeen);

  // A push whose commit a navigate listener defers (precommitHandler) lands
  // after pushState returns, so the write site can't see it. Its
  // currententrychange, when it isn't stopped, marks it seen as it commits. A
  // traversal's is left alone: its popstate marks it, or the move replays it.
  const onCurrentEntryChange: CurrentEntryChangeListener = (event) => {
    if (event.isTrusted && event.navigationType === "push") markCurrentEntrySeen();
  };
  navigation?.addEventListener?.("currententrychange", onCurrentEntryChange);

  return {
    getSeenEntryKey: () => seenEntryKey,
    markCurrentEntrySeen,
    isKnownEntry: (key) => knownEntryKeys.has(key),
    stop() {
      isStopped = true;
      unsubscribe();
      navigation?.removeEventListener?.("currententrychange", onCurrentEntryChange);
    },
  };
}

// Whether the Navigation API shows a traversal the router hasn't seen, to an
// entry it can restore. Also checked before the popstate listener is added, so
// the bootstrap history write leaves an entry a startup traversal reached for
// the replay.
export function hasMissedAppRouterTraversal(
  historyEntries: AppRouterHistoryEntryTracker,
  deps: {
    getNavigation: () => NavigationLike | undefined;
    getHistoryState: () => unknown;
  },
): boolean {
  const seenEntryKey = historyEntries.getSeenEntryKey();
  const currentEntryKey = deps.getNavigation()?.currentEntry?.key;
  // A push the tracker hasn't seen land makes an unknown entry: no traversal.
  // One made over a missed traversal leaves that entry, as once it has landed.
  return (
    seenEntryKey !== undefined &&
    currentEntryKey !== undefined &&
    currentEntryKey !== seenEntryKey &&
    historyEntries.isKnownEntry(currentEntryKey) &&
    isRouterHistoryState(deps.getHistoryState())
  );
}

// Adds the App Router's popstate listener as hydration starts, so a Back/Forward
// press during hydration is still handled. Listeners on window run in the order
// they were added, so moveLast() is how the listener is put behind the ones the
// app adds while hydrating, the order Next.js gets from adding its listener in
// the root AppRouter's passive effect (client/components/app-router.tsx).
//
// moveLast() removes the early listener and adds the listener again at the end.
// It runs from a passive effect, which an earlier popstate listener can flush
// while a popstate is dispatched. That dispatch skips the removed early listener
// and doesn't invoke the one added during it. Like Next.js's
// hasMissedTraversal(), moveLast() then runs the router straight away for that
// traversal when the Navigation API shows the current entry isn't the last one
// the router saw (see trackAppRouterHistoryEntries; the early listener marks
// each popstate it handles) and the router can restore it. Without the
// Navigation API the traversal is left unhandled, as in Next.js.
export function registerAppRouterPopstateListener(
  target: PopstateListenerTarget,
  listener: (event: PopStateEvent) => void,
  deps: {
    getNavigation: () => NavigationLike | undefined;
    getHistoryState: () => unknown;
    createPopstateEvent: (state: unknown) => PopStateEvent;
    historyEntries: AppRouterHistoryEntryTracker;
  },
): AppRouterPopstateListenerRegistration {
  let isMoved = false;
  const { historyEntries } = deps;

  const earlyListener = (event: Event): void => {
    // Before the listener runs: its handling can flush the move. Only the
    // browser's own popstate is the traversal to the current entry. One the app
    // dispatches (say, from an earlier listener of the browser's) carries other
    // state, so it leaves the entry unseen, for the move to replay.
    if (event.isTrusted) historyEntries.markCurrentEntrySeen();
    listener(event as PopStateEvent);
  };
  const lateListener = (event: Event): void => {
    listener(event as PopStateEvent);
  };
  target.addEventListener("popstate", earlyListener);

  const hasMissedTraversal = (): boolean => hasMissedAppRouterTraversal(historyEntries, deps);

  return {
    moveLast() {
      if (isMoved) return;
      const missedTraversal = hasMissedTraversal();
      isMoved = true;
      historyEntries.stop();
      target.removeEventListener("popstate", earlyListener);
      target.addEventListener("popstate", lateListener);
      if (missedTraversal) {
        listener(deps.createPopstateEvent(deps.getHistoryState()));
      }
    },
    hasMissedTraversal() {
      return !isMoved && hasMissedTraversal();
    },
  };
}
