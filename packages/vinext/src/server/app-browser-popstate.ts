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
};

type PopstateListenerTarget = {
  addEventListener(type: "popstate", listener: (event: Event) => void): void;
};

// Adds the App Router's popstate listener as hydration starts, so a Back/Forward
// press during hydration is still handled. Listeners on window run in the order
// they were added, so moveLast() is how the listener is put behind the ones the
// app adds while hydrating, the order Next.js gets from adding its listener in
// the root AppRouter's passive effect (client/components/app-router.tsx).
//
// moveLast() runs from a passive effect, which an earlier popstate listener can
// flush while a popstate is dispatched (with flushSync, or by dispatching an
// event React handles synchronously). The DOM skips a listener removed during a
// dispatch and doesn't invoke one added during it, so moving the listener by
// removing it would drop that traversal. Instead the early listener stays, and
// moveLast() adds a late one, which handles every popstate it is invoked for.
//
// After the move the early listener never runs the router itself. That
// in-flight dispatch is part of the task moveLast() ran in, so it ends before a
// task queued by moveLast() runs. Until then, the early listener records each
// popstate created by the time of the move (the in-flight one is among them),
// and the late listener claims it if that dispatch reaches it. The queued task
// runs the router for the dispatches left unclaimed: the in-flight one, which
// the late listener wasn't invoked for. A popstate created after the move is
// left to the late listener alone, so a guard that stops its propagation keeps
// the router from running. A microtask can't mark the end of that task: the
// browser runs microtasks after each listener of a popstate it dispatches, so
// one queued by a move flushed in an earlier listener would run before the
// early listener.
export function registerAppRouterPopstateListener(
  target: PopstateListenerTarget,
  listener: (event: PopStateEvent) => void,
  deps: {
    // The clock event.timeStamp is measured on (performance.now()).
    now: () => number;
    queueTask: (callback: () => void) => void;
  },
): AppRouterPopstateListenerRegistration {
  let isMoved = false;
  let moveTime = 0;
  // One entry per dispatch the early listener recorded, until the move's task.
  let unclaimedDispatches: Event[] | null = null;

  target.addEventListener("popstate", (event) => {
    if (!isMoved) {
      listener(event as PopStateEvent);
    } else if (unclaimedDispatches && event.timeStamp <= moveTime) {
      unclaimedDispatches.push(event);
    }
  });

  const lateListener = (event: Event): void => {
    // The same event can't be dispatched while it is being dispatched, so the
    // last entry for it is this dispatch's.
    const index = unclaimedDispatches?.lastIndexOf(event) ?? -1;
    if (index !== -1) unclaimedDispatches?.splice(index, 1);
    listener(event as PopStateEvent);
  };

  return {
    moveLast() {
      if (isMoved) return;
      isMoved = true;
      moveTime = deps.now();
      unclaimedDispatches = [];
      deps.queueTask(() => {
        const unclaimed = unclaimedDispatches ?? [];
        unclaimedDispatches = null;
        for (const event of unclaimed) listener(event as PopStateEvent);
      });
      target.addEventListener("popstate", lateListener);
    },
  };
}
