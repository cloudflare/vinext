/**
 * The App Router's queue for Server Actions, ported from the action queue in
 * Next.js' `app-router-instance.ts` (`dispatchAction`, `runAction` and
 * `runRemainingActions`).
 *
 * - Actions run one at a time, in dispatch order.
 * - A navigation discards the action in flight and takes its place at the
 *   head of the queue. (The discarded action's result is dropped where it
 *   commits, by its navigation id; its caller still settles.)
 * - Like Next.js' navigate reducer, a navigation holds the queue until its
 *   new router state is known: here, until its payload is dispatched (or it
 *   settles without one). The waiting actions then run against that state,
 *   while React may still be rendering it. A newer navigation takes the place
 *   of an older one, as it does at the head of Next.js' queue.
 * - An action can keep its place at the head after its caller settles, until
 *   the state it produces is known (a redirect's render), as Next.js rejects
 *   the caller of a redirecting action while its reducer still runs.
 * - A refresh requested by a discarded action that revalidated runs once,
 *   when nothing is in flight, nothing waits and no navigation is still
 *   pending: the refresh re-renders the URL the page shows.
 */

/** Keeps the action at the head of the queue until the promise settles. */
export type HoldServerActionQueue = (until: Promise<unknown>) => void;

type QueuedServerAction = {
  start: (holdQueue: HoldServerActionQueue) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
};

export type ServerActionQueue = {
  /** Starts the action once every action before it and every pending navigation settled. */
  run<T>(start: (holdQueue: HoldServerActionQueue) => Promise<T>): Promise<T>;
  /** Whether an action runs that no navigation has discarded. */
  hasActionInFlight(): boolean;
  hasPendingNavigation(): boolean;
  /** A navigation started: it discards the action in flight and holds the queue. */
  markNavigationStart(navigationId: number): void;
  /** The navigation's new router state was dispatched: it no longer holds the queue. */
  markNavigationDispatched(navigationId: number): void;
  markNavigationSettled(navigationId: number): void;
  /** Requests one refresh for when the queue is idle. */
  scheduleRefresh(): void;
};

type ServerActionQueueOptions = {
  queueTask?: (callback: () => void) => void;
  runRefresh: () => void;
};

export function createServerActionQueue(options: ServerActionQueueOptions): ServerActionQueue {
  const queueTask = options.queueTask ?? queueMicrotask;
  const waiting: QueuedServerAction[] = [];
  // The action at the head of the queue. A navigation takes its place, so a
  // discarded action is no longer here and doesn't advance the queue when it
  // settles.
  let inFlight: QueuedServerAction | null = null;
  // The latest navigation, while its new router state isn't known: it holds
  // the queue.
  let holdingNavigation: number | null = null;
  // Navigations that haven't settled yet: they hold the deferred refresh.
  const activeNavigations = new Set<number>();
  let refreshPending = false;
  let flushQueued = false;

  function isIdle(): boolean {
    return activeNavigations.size === 0 && inFlight === null && waiting.length === 0;
  }

  function flushRefresh(): void {
    flushQueued = false;
    if (!refreshPending || !isIdle()) return;
    refreshPending = false;
    options.runRefresh();
  }

  function queueRefreshFlush(): void {
    if (flushQueued) return;
    flushQueued = true;
    queueTask(flushRefresh);
  }

  function settle(action: QueuedServerAction): void {
    if (inFlight === action) {
      inFlight = null;
      runNext();
    } else if (isIdle()) {
      queueRefreshFlush();
    }
  }

  function runNext(): void {
    if (inFlight !== null || holdingNavigation !== null) return;
    const action = waiting.shift();
    if (action === undefined) {
      if (refreshPending && isIdle()) queueRefreshFlush();
      return;
    }
    inFlight = action;
    const holds: Promise<unknown>[] = [];
    let result: Promise<unknown>;
    try {
      result = action.start((until) => holds.push(until));
    } catch (error) {
      result = Promise.reject(error);
    }
    // The caller settles with the action's result; the queue moves on once
    // the holds the action registered settle too.
    const settleAfterHolds = (settleCaller: () => void) => {
      if (holds.length === 0) {
        settle(action);
        settleCaller();
        return;
      }
      settleCaller();
      void Promise.allSettled(holds).then(() => settle(action));
    };
    result.then(
      (value) => settleAfterHolds(() => action.resolve(value)),
      (error: unknown) => settleAfterHolds(() => action.reject(error)),
    );
  }

  return {
    run<T>(start: (holdQueue: HoldServerActionQueue) => Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        waiting.push({
          start,
          resolve: resolve as (value: unknown) => void,
          reject,
        });
        runNext();
      });
    },
    hasActionInFlight() {
      return inFlight !== null;
    },
    hasPendingNavigation() {
      return activeNavigations.size > 0;
    },
    markNavigationStart(navigationId) {
      holdingNavigation = navigationId;
      activeNavigations.add(navigationId);
      inFlight = null;
    },
    markNavigationDispatched(navigationId) {
      if (holdingNavigation !== navigationId) return;
      holdingNavigation = null;
      runNext();
    },
    markNavigationSettled(navigationId) {
      if (holdingNavigation === navigationId) holdingNavigation = null;
      activeNavigations.delete(navigationId);
      runNext();
    },
    scheduleRefresh() {
      refreshPending = true;
      queueRefreshFlush();
    },
  };
}
