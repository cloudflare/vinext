export type AppBrowserServerActionQueue = {
  /**
   * Runs `action` once the server actions ahead of it settled and no user
   * navigation is waiting to hand React its state. `action` takes its router
   * snapshot when it starts, so one queued behind a navigation starts from
   * the destination.
   */
  enqueueAction<T>(action: () => Promise<T>): Promise<T>;
  /**
   * Runs `work` (a refresh) behind the server actions queued or in flight and
   * returns true, or returns false when there are none and the caller should
   * run it now.
   */
  queueBehindActions(work: () => void): boolean;
  /**
   * A navigation started: it discards the action in flight, whose settlement
   * no longer holds the queue. The actions queued behind it wait for the
   * navigation instead.
   */
  discardRunningAction(): void;
};

type QueueEntry =
  | { kind: "action"; start: () => Promise<unknown> }
  | { kind: "work"; run: () => void };

/**
 * Orders server actions like Next.js's App Router action queue
 * (packages/next/src/client/components/app-router-instance.ts):
 *
 * - Actions run one at a time. One called while another is in flight sends
 *   no request until that one settles, so it can't start from the router
 *   state the earlier one is about to replace.
 * - A navigation discards the action in flight (the browser entry drops its
 *   tree by navigation id) and takes the head of the queue: the actions
 *   queued behind it keep their place (`newAction.next = pending.next`) and
 *   run once the navigation hands React its state, as Next.js runs them once
 *   the navigate reducer returns. Run earlier, they would read the page being
 *   left and put it back over the navigation.
 * - An action called while a navigation is pending waits for it the same way.
 * - A refresh, including the deferred refresh of a discarded action that
 *   revalidated, queues behind the actions instead of discarding them, as
 *   Next.js queues ACTION_REFRESH behind ACTION_SERVER_ACTION.
 */
export function createAppBrowserServerActionQueue(options: {
  /** See BrowserNavigationController.waitForUserNavigationDispatch. */
  waitForUserNavigationDispatch: () => Promise<void> | null;
}): AppBrowserServerActionQueue {
  const waiting: QueueEntry[] = [];
  // The action whose settlement holds the queue, if any.
  let running: object | null = null;
  let pumping = false;

  async function pump(): Promise<void> {
    if (pumping) return;
    pumping = true;
    try {
      while (running === null && waiting.length > 0) {
        const navigation = options.waitForUserNavigationDispatch();
        if (navigation !== null) {
          await navigation;
          continue;
        }
        const entry = waiting.shift()!;
        if (entry.kind === "work") {
          // A refresh starts a navigation the next iteration waits for.
          entry.run();
          continue;
        }
        const token = {};
        running = token;
        const settle = (): void => {
          if (running !== token) return;
          running = null;
          void pump();
        };
        entry.start().then(settle, settle);
      }
    } finally {
      pumping = false;
    }
  }

  return {
    enqueueAction<T>(action: () => Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        waiting.push({
          kind: "action",
          start() {
            let result: Promise<T>;
            try {
              result = Promise.resolve(action());
            } catch (error) {
              result = Promise.reject(error);
            }
            result.then(resolve, reject);
            return result;
          },
        });
        void pump();
      });
    },
    queueBehindActions(work) {
      if (running === null && waiting.length === 0) return false;
      waiting.push({ kind: "work", run: work });
      void pump();
      return true;
    },
    discardRunningAction() {
      if (running === null) return;
      running = null;
      void pump();
    },
  };
}
