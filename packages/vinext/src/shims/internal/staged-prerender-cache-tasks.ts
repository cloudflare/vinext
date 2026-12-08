/**
 * The cache reads a staged prerender waits for before its task boundary.
 *
 * Next.js's final prerender reads every "use cache" and cached fetch from the
 * resume data cache its prospective render filled, so they resolve in
 * microtasks, before the task that aborts the render. vinext's reads can take
 * macrotasks (a cache handler's I/O, key hashing), so the boundary waits for
 * them, and only work that is still pending once they settled is a hole.
 *
 * The fallback shell counts its own (ppr-fallback-shell.ts,
 * `pendingCacheTasks`); this counts them for a prerender outside one.
 */
import { workUnitAsyncStorage } from "./work-unit-async-storage.js";

export type StagedPrerenderCacheTasks = {
  pending: number;
  settledWaiters: Array<() => void>;
};

export function createStagedPrerenderCacheTasks(): StagedPrerenderCacheTasks {
  return { pending: 0, settledWaiters: [] };
}

/** Counts `fn` as a pending cache read of the current staged prerender, if any. */
export function trackStagedPrerenderCacheTask<T>(fn: () => Promise<T>): Promise<T> {
  const store = workUnitAsyncStorage.getStore();
  const tasks =
    store?.type === "prerender" || store?.type === "prerender-runtime"
      ? store.cacheTasks
      : undefined;
  if (!tasks) return fn();

  tasks.pending++;
  let promise: Promise<T>;
  try {
    promise = fn();
  } catch (error) {
    settle(tasks);
    return Promise.reject(error);
  }
  return promise.finally(() => settle(tasks));
}

function settle(tasks: StagedPrerenderCacheTasks): void {
  tasks.pending--;
  if (tasks.pending !== 0) return;
  for (const resolve of tasks.settledWaiters.splice(0)) resolve();
}

/** Resolves once no cache read is pending. */
export function waitForStagedPrerenderCacheTasks(tasks: StagedPrerenderCacheTasks): Promise<void> {
  if (tasks.pending === 0) return Promise.resolve();
  return new Promise((resolve) => {
    tasks.settledWaiters.push(resolve);
  });
}
