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
 * `pendingCacheTasks`); this counts them for a prerender outside one, and for
 * a staged navigation, whose stages wait for them the same way and whose
 * embedded runtime prefetch starts once they settled (`waitForStagedCacheReady`).
 */
import { workUnitAsyncStorage } from "./work-unit-async-storage.js";

export type StagedPrerenderCacheTasks = {
  pending: number;
  settledWaiters: Array<() => void>;
};

export function createStagedPrerenderCacheTasks(): StagedPrerenderCacheTasks {
  return { pending: 0, settledWaiters: [] };
}

/**
 * Counts `fn` as a pending cache read of the current staged prerender, or of
 * the staged navigation that counts them, if any.
 */
export function trackStagedPrerenderCacheTask<T>(fn: () => Promise<T>): Promise<T> {
  const store = workUnitAsyncStorage.getStore();
  const tasks =
    store?.type === "prerender" || store?.type === "prerender-runtime" || store?.type === "request"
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

/**
 * Next.js's `CacheSignal.cacheReady()` (cache-signal.ts:29-105, v16.4.6): once
 * no cache read is pending and a task passed with none started, as a settled
 * read can let the render go on and start more. Like Next.js's, it waits at
 * least one task even when nothing is pending, so the render's first reads
 * can start.
 */
export async function waitForStagedCacheReady(tasks: StagedPrerenderCacheTasks): Promise<void> {
  for (;;) {
    await waitForStagedPrerenderCacheTasks(tasks);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (tasks.pending === 0) return;
  }
}

function noop(): void {}

/**
 * Next.js's `createHangingInputAbortSignal` (dynamic-rendering.ts) for a
 * staged final prerender: a "use cache" function's arguments that are still
 * encoding once the render reached its final stage never will, so their
 * encoding is aborted a tick later and the function gets the arguments as
 * they are. One that awaits a missing argument then hangs until its fill
 * timeout, which fails the build, as in Next.js.
 *
 * Undefined outside a staged final prerender: a prospective render (the
 * shell's warmup) waits for inputs another cache produces and halts the rest
 * itself (ppr-fallback-shell.ts, `waitForPprFallbackShellCacheInput`).
 */
export function createHangingInputAbortSignal(): AbortSignal | undefined {
  const store = workUnitAsyncStorage.getStore();
  if (store?.type !== "prerender" && store?.type !== "prerender-runtime") return undefined;
  const stagedRendering = store.stagedRendering;
  if (!stagedRendering || stagedRendering.finalStage === null) return undefined;
  const controller = new AbortController();
  // Next.js's scheduleOnNextTick: after the microtasks still pending at the
  // stage, which may resolve the input, but before the next task.
  stagedRendering.waitForStage(stagedRendering.finalStage).then(() => {
    void Promise.resolve().then(() => {
      if (typeof process !== "undefined" && typeof process.nextTick === "function") {
        process.nextTick(() => controller.abort());
      } else {
        setTimeout(() => controller.abort(), 0);
      }
    });
  }, noop);
  return controller.signal;
}
