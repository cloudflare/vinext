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

// The parts of the Navigation API (window.navigation) hasMissedTraversal()
// reads.
export type NavigationLike = {
  readonly activation?: {
    readonly entry?: { readonly key: string; readonly url?: string | null } | null;
  } | null;
  readonly currentEntry?: { readonly key: string } | null;
};

// Ported from Next.js's hasMissedTraversal() (client/components/app-router.tsx).
// A Back/Forward press before the router's popstate listener exists moves the
// browser to a different history entry than the one the document was activated
// on, and its popstate fires with nobody listening. The activation entry is
// fixed for the document's lifetime and entry keys are stable across
// replaceState, so until the listener is added a key mismatch means a
// traversal went unobserved. Only entries the App Router wrote can be restored
// (Next.js checks __NA); on any other entry the traversal is left unhandled.
// A shallow-history entry (an app's own pushState/replaceState) counts as
// one: Next.js's patched History API copies __NA onto it, as vinext's copies
// the App Router's traversal index next to its external marker, and the
// router restores such entries on a normal popstate.
//
// `writtenEntryKeys` are the entries this document wrote before the replay
// check: the one the hydration-time history write landed on, and those an
// app's own pushState/replaceState wrote with data of its own. Both copy App
// Router state onto the entry, but a traversal onto one isn't a missed one: a
// pushState made before hydration also moves currentEntry off the activation
// entry. Next.js patches history in the same effect that replays, so an app's
// earlier write never carries __NA, and its replay of an entry its first
// history write stored restores the same tree; vinext's handler would
// navigate, so it isn't run there.
export function hasMissedAppRouterTraversal(
  navigation: NavigationLike | undefined,
  historyState: unknown,
  writtenEntryKeys: ReadonlySet<string> = new Set(),
): boolean {
  if (navigation === undefined) return false;
  const activationEntry = navigation.activation?.entry;
  const currentEntry = navigation.currentEntry;
  return (
    activationEntry != null &&
    currentEntry != null &&
    activationEntry.key !== currentEntry.key &&
    !writtenEntryKeys.has(currentEntry.key) &&
    readHistoryStateTraversalIndex(historyState) !== null
  );
}
