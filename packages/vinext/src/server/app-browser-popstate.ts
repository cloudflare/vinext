import {
  isExternalHistoryState,
  readHistoryStateTraversalIndex,
  type HistoryTraversalIntent,
} from "./app-browser-state.js";
import type { NavigationRuntimeNavigate } from "../client/navigation-runtime.js";
import { getClientNavigationState } from "vinext/shims/navigation";

type NavigationEntryLike = { key: string; url: string | null };
type NavigationLike = {
  activation?: { entry?: NavigationEntryLike | null } | null;
  currentEntry?: NavigationEntryLike | null;
};

function readNavigationApi(): NavigationLike | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { navigation?: NavigationLike }).navigation;
}

/**
 * The activation entry's URL when a Back/Forward press moved the browser off
 * the entry this document was activated on before the App Router's popstate
 * listener heard it, and null otherwise.
 *
 * Ported from Next.js `hasMissedTraversal()`
 * (packages/next/src/client/components/app-router.tsx, vercel/next.js#96252):
 * the activation entry is fixed for the document's lifetime and entry keys are
 * stable across replaceState, so until the listener is installed a key
 * mismatch means a traversal went unobserved. Only entries carrying App Router
 * metadata can be restored (Next.js's `__NA === true`): entries the router
 * wrote, and raw History API entries that copied the router's metadata from
 * the entry they replaced, as Next.js's copyNextJsInternalHistoryState copies
 * `__NA`. On any other entry the traversal is left unhandled. Browsers without
 * the Navigation API keep the traversal unhandled too.
 *
 * Next.js patches the History API only in the effect that replays a missed
 * traversal, so a raw write made in this document before then leaves its entry
 * without `__NA`, and the check fails while the browser is on that entry.
 * vinext's patch is installed when its runtime loads and copies the router's
 * metadata onto every raw write, so the entries raw writes landed on fail the
 * check the same way. A traversal onto any other App Router entry is still a
 * missed one.
 */
export function readMissedTraversalActivationHref(): string | null {
  const navigation = readNavigationApi();
  if (navigation === undefined) return null;
  const activationEntry = navigation.activation?.entry;
  const currentEntry = navigation.currentEntry;
  if (
    activationEntry == null ||
    currentEntry == null ||
    activationEntry.key === currentEntry.key ||
    getClientNavigationState()?.rawHistoryEntryKeys?.has(currentEntry.key) === true ||
    readHistoryStateTraversalIndex(window.history.state) === null
  ) {
    return null;
  }
  return activationEntry.url ?? window.location.href;
}

export function hasMissedTraversal(): boolean {
  return readMissedTraversalActivationHref() !== null;
}

/** Ends the raw-write tracking the check needs, once it no longer runs. */
export function stopTrackingRawHistoryEntries(): void {
  const state = getClientNavigationState();
  if (state) state.rawHistoryEntryKeys = null;
}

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
): (historyState: unknown) => void {
  return (historyState) => {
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
        createPopstateTraversalIntent(historyState),
      ) ?? Promise.resolve();
    const popstateNavId = deps.getActiveNavigationId();

    deps.setPendingNavigation(pendingNavigation);
    const shouldRestoreSavedScroll = hasSavedScrollPosition(historyState);
    const shouldRestoreScrollForNavigation = () =>
      deps.isCurrentNavigation(popstateNavId) && !deps.shouldSkipScrollRestore(popstateNavId);

    if (shouldRestoreSavedScroll) {
      scheduleAfterFrame(() => {
        if (shouldRestoreScrollForNavigation()) {
          deps.restorePopstateScrollPosition(historyState, {
            shouldContinue: shouldRestoreScrollForNavigation,
          });
        }
      });
    }

    void pendingNavigation.finally(() => {
      if (shouldRestoreScrollForNavigation() && !shouldRestoreSavedScroll) {
        deps.restorePopstateScrollPosition(historyState);
      }

      if (deps.getPendingNavigation() === pendingNavigation) {
        deps.setPendingNavigation(null);
      }
    });
  };
}
