import { describe, expect, it, vi } from "vite-plus/test";
import { createAppBrowserServerActionQueue } from "../packages/vinext/src/server/app-browser-server-action-queue.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

// A stand-in for the navigation controller: a navigation is pending until
// it hands React its state (dispatch).
function createNavigation() {
  let pending: ReturnType<typeof deferred<void>> | null = null;
  return {
    begin() {
      pending = deferred<void>();
    },
    dispatch() {
      const current = pending;
      pending = null;
      current?.resolve();
    },
    waitForUserNavigationDispatch: () => pending?.promise ?? null,
  };
}

describe("app browser server action queue", () => {
  it("runs an action at once when nothing is ahead of it", async () => {
    const queue = createAppBrowserServerActionQueue({
      waitForUserNavigationDispatch: () => null,
    });
    const action = vi.fn(async () => "a");

    await expect(queue.enqueueAction(action)).resolves.toBe("a");
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("starts an action only after the one ahead of it settles", async () => {
    const queue = createAppBrowserServerActionQueue({
      waitForUserNavigationDispatch: () => null,
    });
    const first = deferred<string>();
    const second = vi.fn(async () => "b");

    const firstResult = queue.enqueueAction(() => first.promise);
    const secondResult = queue.enqueueAction(second);
    await flush();
    expect(second).not.toHaveBeenCalled();

    first.resolve("a");
    await expect(firstResult).resolves.toBe("a");
    await expect(secondResult).resolves.toBe("b");
  });

  it("starts the next action after the one ahead of it rejects", async () => {
    const queue = createAppBrowserServerActionQueue({
      waitForUserNavigationDispatch: () => null,
    });
    const first = deferred<string>();
    const second = vi.fn(async () => "b");

    const firstResult = queue.enqueueAction(() => first.promise);
    const secondResult = queue.enqueueAction(second);
    first.reject(new Error("boom"));

    await expect(firstResult).rejects.toThrow("boom");
    await expect(secondResult).resolves.toBe("b");
  });

  // Next.js: actions-discarded-navigation-revert "keeps the navigation when
  // the discarded action resolves". The queued action starts from the
  // navigation's state, not from the page being left.
  it("runs the actions queued behind a discarded action once the navigation dispatches", async () => {
    const navigation = createNavigation();
    const queue = createAppBrowserServerActionQueue(navigation);
    const first = deferred<string>();
    const second = vi.fn(async () => "b");

    void queue.enqueueAction(() => first.promise);
    const secondResult = queue.enqueueAction(second);

    navigation.begin();
    queue.discardRunningAction();
    await flush();
    expect(second).not.toHaveBeenCalled();

    // The discarded action's response arrives mid-navigation.
    first.resolve("a");
    await flush();
    expect(second).not.toHaveBeenCalled();

    navigation.dispatch();
    await expect(secondResult).resolves.toBe("b");
  });

  it("holds an action called while a navigation is pending", async () => {
    const navigation = createNavigation();
    const queue = createAppBrowserServerActionQueue(navigation);
    const action = vi.fn(async () => "b");

    navigation.begin();
    const result = queue.enqueueAction(action);
    await flush();
    expect(action).not.toHaveBeenCalled();

    navigation.dispatch();
    await expect(result).resolves.toBe("b");
  });

  it("does not let a discarded action's settlement release a later action early", async () => {
    const queue = createAppBrowserServerActionQueue({
      waitForUserNavigationDispatch: () => null,
    });
    const discarded = deferred<string>();
    const running = deferred<string>();
    const last = vi.fn(async () => "c");

    void queue.enqueueAction(() => discarded.promise);
    queue.discardRunningAction();
    void queue.enqueueAction(() => running.promise);
    const lastResult = queue.enqueueAction(last);
    await flush();

    discarded.resolve("a");
    await flush();
    expect(last).not.toHaveBeenCalled();

    running.resolve("b");
    await expect(lastResult).resolves.toBe("c");
  });

  describe("refreshes", () => {
    it("lets a refresh run at once when no action is queued or in flight", () => {
      const queue = createAppBrowserServerActionQueue({
        waitForUserNavigationDispatch: () => null,
      });
      expect(queue.queueBehindActions(vi.fn())).toBe(false);
    });

    it("runs a refresh after the actions ahead of it, before the ones after it", async () => {
      const queue = createAppBrowserServerActionQueue({
        waitForUserNavigationDispatch: () => null,
      });
      const order: string[] = [];
      const first = deferred<void>();

      void queue.enqueueAction(async () => {
        await first.promise;
        order.push("first");
      });
      expect(queue.queueBehindActions(() => order.push("refresh"))).toBe(true);
      const last = queue.enqueueAction(async () => {
        order.push("last");
      });
      await flush();
      expect(order).toEqual([]);

      first.resolve();
      await last;
      expect(order).toEqual(["first", "refresh", "last"]);
    });

    it("holds the actions after a refresh until the refresh dispatches", async () => {
      const navigation = createNavigation();
      const queue = createAppBrowserServerActionQueue(navigation);
      const first = deferred<void>();
      const last = vi.fn(async () => "b");

      void queue.enqueueAction(() => first.promise);
      // The refresh starts a navigation when it runs.
      queue.queueBehindActions(() => navigation.begin());
      const lastResult = queue.enqueueAction(last);

      first.resolve();
      await flush();
      expect(last).not.toHaveBeenCalled();

      navigation.dispatch();
      await expect(lastResult).resolves.toBe("b");
    });
  });
});
