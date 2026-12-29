/**
 * The App Router's queue for Server Actions, ported from the action queue in
 * Next.js' `app-router-instance.ts` (`dispatchAction`, `runAction` and
 * `runRemainingActions`).
 *
 * - Actions run one at a time, in dispatch order.
 * - A navigation discards the action in flight and takes its place at the
 *   head of the queue. So does a URL-only navigation (a hash change, a raw
 *   history write, a same-route traversal), which Next.js also dispatches as
 *   ACTION_NAVIGATE / ACTION_RESTORE. The discarded action's result is not
 *   applied; its caller still settles.
 * - Like Next.js' navigate reducer, a navigation holds the queue until its
 *   new router state is known: here, until its payload is dispatched (or it
 *   settles without one). The waiting actions then run against that state,
 *   while React may still be rendering it. A newer navigation takes the place
 *   of an older one, as it does at the head of Next.js' queue.
 * - Like a reducer resolving, an action leaves the head once its router state
 *   is known, which can be before or after its caller settles: a tree it
 *   dispatched while its thrown value still streams, or a redirect whose
 *   state follows the caller's rejection.
 * - A refresh requested by a discarded action that revalidated runs once,
 *   when nothing is in flight, nothing waits and the latest navigation has
 *   settled: the refresh re-renders the URL the page shows.
 */

/** What a running action can tell, and ask, the queue. */
export type ServerActionQueueControl = {
  /** Keeps the action at the head of the queue, after its caller settles, until the promise settles. */
  hold: (until: Promise<unknown>) => void;
  /** The action's router state is known: the next action may start. */
  release: () => void;
  /** A navigation discarded the action: its result must not be applied. */
  isDiscarded: () => boolean;
};

type QueuedServerAction = {
  discarded: boolean;
  start: (control: ServerActionQueueControl) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
};

export type ServerActionQueue = {
  /** Starts the action once every action before it and the pending navigation let it. */
  run<T>(start: (control: ServerActionQueueControl) => Promise<T>): Promise<T>;
  /** A URL-only navigation discards the action in flight, which leaves the head. */
  discardInFlight(): void;
  /**
   * A URL-only navigation discarded the pending navigation too: it takes its
   * place, as ACTION_RESTORE replaces the pending node in Next.js' queue, so
   * the discarded one no longer holds the queue or the deferred refresh. Like
   * discardInFlight, it discards the action in flight, before the next one
   * starts: that one runs against the URL-only navigation's state.
   */
  discardNavigation(): void;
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
  // The latest navigation, until it settles: it holds the deferred refresh. A
  // newer navigation replaces it, as at the head of Next.js' queue, so a
  // superseded one that never settles doesn't hold the refresh forever.
  let activeNavigation: number | null = null;
  let refreshPending = false;
  let flushQueued = false;

  function isIdle(): boolean {
    return activeNavigation === null && inFlight === null && waiting.length === 0;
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

  /** The action leaves the head of the queue, if it is still there. */
  function leaveHead(action: QueuedServerAction): void {
    if (inFlight === action) {
      inFlight = null;
      runNext();
    } else if (isIdle()) {
      queueRefreshFlush();
    }
  }

  function discardHead(): void {
    if (inFlight === null) return;
    inFlight.discarded = true;
    inFlight = null;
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
    const control: ServerActionQueueControl = {
      hold: (until) => {
        holds.push(until);
      },
      release: () => leaveHead(action),
      isDiscarded: () => action.discarded,
    };
    let result: Promise<unknown>;
    try {
      result = action.start(control);
    } catch (error) {
      result = Promise.reject(error);
    }
    // The caller settles with the action's result; the action leaves the head
    // then, unless it already did, or once the holds it registered settle.
    const settleCaller = (settle: () => void) => {
      if (holds.length === 0) {
        leaveHead(action);
        settle();
        return;
      }
      settle();
      void Promise.allSettled(holds).then(() => leaveHead(action));
    };
    result.then(
      (value) => settleCaller(() => action.resolve(value)),
      (error: unknown) => settleCaller(() => action.reject(error)),
    );
  }

  return {
    run<T>(start: (control: ServerActionQueueControl) => Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        waiting.push({
          discarded: false,
          start,
          resolve: resolve as (value: unknown) => void,
          reject,
        });
        runNext();
      });
    },
    discardInFlight() {
      if (inFlight === null) return;
      discardHead();
      runNext();
    },
    discardNavigation() {
      holdingNavigation = null;
      activeNavigation = null;
      discardHead();
      runNext();
    },
    markNavigationStart(navigationId) {
      holdingNavigation = navigationId;
      activeNavigation = navigationId;
      discardHead();
    },
    markNavigationDispatched(navigationId) {
      if (holdingNavigation !== navigationId) return;
      holdingNavigation = null;
      runNext();
    },
    markNavigationSettled(navigationId) {
      if (holdingNavigation === navigationId) holdingNavigation = null;
      if (activeNavigation === navigationId) activeNavigation = null;
      runNext();
    },
    scheduleRefresh() {
      refreshPending = true;
      queueRefreshFlush();
    },
  };
}
