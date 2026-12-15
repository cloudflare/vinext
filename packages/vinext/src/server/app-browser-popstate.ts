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

// Adds the App Router's popstate listener as hydration starts, so a Back/Forward
// press during hydration is still handled. Listeners on window run in the order
// they were added, so moveLast() is how the listener is put behind the ones the
// app adds while hydrating, the order Next.js gets from adding its listener in
// the root AppRouter's passive effect (client/components/app-router.tsx).
//
// A listener removed while an event is dispatched is skipped for that event, and
// one added during the dispatch is not invoked either. moveLast() runs from a
// passive effect, which an earlier popstate listener can flush mid-dispatch (with
// flushSync, say), so moving then would drop the traversal. While a popstate the
// router has not handled yet is being dispatched, the move waits: the listener
// moves itself when it runs, or after the dispatch if it never runs.
type PopstateListenerTarget = {
  addEventListener(type: "popstate", listener: (event: Event) => void): void;
  removeEventListener(type: "popstate", listener: (event: Event) => void): void;
};

export function registerAppRouterPopstateListener(
  target: PopstateListenerTarget,
  listener: (event: PopStateEvent) => void,
  getDispatchingEvent: () => Event | undefined,
): AppRouterPopstateListenerRegistration {
  let lastHandledEvent: Event | null = null;
  let movePending = false;

  const move = () => {
    movePending = false;
    target.removeEventListener("popstate", registeredListener);
    target.addEventListener("popstate", registeredListener);
  };

  function registeredListener(event: Event): void {
    lastHandledEvent = event;
    // This listener is already being invoked for this event, so moving it now
    // cannot skip it.
    if (movePending) move();
    listener(event as PopStateEvent);
  }

  target.addEventListener("popstate", registeredListener);

  return {
    moveLast() {
      const dispatchingEvent = getDispatchingEvent();
      if (dispatchingEvent?.type === "popstate" && dispatchingEvent !== lastHandledEvent) {
        if (movePending) return;
        movePending = true;
        // Covers an earlier listener that stops immediate propagation, so this
        // listener never runs for the event being dispatched.
        setTimeout(() => {
          if (movePending) move();
        }, 0);
        return;
      }
      move();
    },
  };
}
