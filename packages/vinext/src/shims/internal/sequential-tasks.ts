/**
 * Port of Next.js's `runInSequentialTasks` (app-render-render-utils.ts) and
 * `createAtomicTimerGroup` (app-render-scheduling.ts).
 *
 * The staged prerender advances one render stage per task. Each stage only
 * means something if no other macrotask (I/O callback, user `setTimeout`)
 * runs between two stage tasks, so all of them are scheduled on the same
 * queue at the same time.
 *
 * Node.js does not guarantee that two `setTimeout(fn, 0)` calls made back to
 * back expire in the same timers phase: each timer stores the libuv
 * millisecond timestamp it was scheduled at in `_idleStart`, and a timer
 * whose `_idleStart` is newer than the one the phase started with waits for
 * the next loop iteration. Copying the first timer's `_idleStart` onto the
 * rest makes them all expire together.
 *
 * On Node, as in Next.js, each task starts capturing `setImmediate` calls
 * and runs them at the end of that task (fast-set-immediate.ts), so React's
 * Node work and a user's immediate stay in the stage that scheduled them; the
 * task after the last checks that none is left.
 *
 * workerd has no equivalent of a timers phase. Its TimerQueue arms only the
 * earliest timer and arms the next once that callback is done
 * (src/workerd/io/timer-queue.c++:25-52, `armNextTimeout`), so each timer is a
 * separate event-loop turn and an I/O completion (a fetch, a KV or cache
 * read) can run between two zero-delay timers scheduled back to back. Next.js
 * refuses to stage on edge for this reason. What workerd does guarantee is
 * that a callback's microtasks all run before the event loop continues
 * (io-context.c++, `IoContext::runImpl`: "Always clear out all pending V8
 * events before leaving the scope"). So outside Node the group runs all its
 * callbacks inside one timer callback, in order, with a microtask drain
 * between them: no I/O can land between two stages, and I/O started in a
 * stage lands after the group, as it does in Node, where the I/O poll phase
 * only comes after the timers phase. The one approximation is the drain
 * itself: Node drains the microtask queue fully between two timers, while
 * here a cascade longer than MICROTASK_DRAIN_HOPS promise hops carries on into
 * the next stage (JavaScript can't observe an empty microtask queue).
 */
import {
  expectNoPendingImmediates,
  runPendingImmediatesAfterCurrentTask,
  unpatchedSetImmediate,
} from "./fast-set-immediate.js";

let shouldAttemptPatching = true;

function isNodeTimerRuntime(): boolean {
  return (
    typeof process !== "undefined" &&
    typeof process.versions === "object" &&
    process.versions !== null &&
    typeof process.versions.node === "string" &&
    !(typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers")
  );
}

function defaultTimerGroupMode(): AtomicTimerGroupMode {
  return isNodeTimerRuntime() ? "timers-phase" : "single-task";
}

function warnAboutTimers(): void {
  console.warn(
    "vinext cannot guarantee that Cache Components will run as expected due to the current runtime's implementation of `setTimeout()`.",
  );
}

type TimerHandle = ReturnType<typeof setTimeout>;

/**
 * How a group keeps other macrotasks out from between its callbacks:
 * "timers-phase" lines its timers up in one Node timers phase,
 * "single-task" runs them all in one task (workerd, see above).
 */
export type AtomicTimerGroupMode = "timers-phase" | "single-task";

/**
 * Promise hops between two callbacks of a single-task group. Each hop lets
 * every microtask queued before it run, so a stage's pings and the user code
 * they resume settle before the next stage, as long as the cascade is shorter
 * than this. A hop costs one promise job.
 */
export const MICROTASK_DRAIN_HOPS = 1000;

export async function drainMicrotasks(): Promise<void> {
  for (let hop = 0; hop < MICROTASK_DRAIN_HOPS; hop++) await Promise.resolve();
}

/**
 * The group as one timer: every callback runs in its task. Each scheduled
 * callback gets that timer's handle, so `clearTimeout` on it after the group
 * started cancels nothing; callers stop later callbacks with a flag of their
 * own, as runInSequentialTasks does.
 */
function createSingleTaskTimerGroup(delayMs: number): (callback: () => void) => TimerHandle {
  const callbacks: Array<() => void> = [];
  let timer: TimerHandle | null = null;
  let didRun = false;

  async function runGroup(): Promise<void> {
    for (let index = 0; index < callbacks.length; index++) {
      if (index > 0) await drainMicrotasks();
      try {
        callbacks[index]!();
      } catch (error) {
        // A throwing timer callback is an uncaught exception, as in Node.
        setTimeout(() => {
          throw error;
        }, 0);
      }
    }
  }

  return function scheduleTimeout(callback: () => void): TimerHandle {
    if (didRun) {
      throw new Error("Invariant: Cannot schedule more timers into a group that already executed");
    }
    callbacks.push(callback);
    timer ??= setTimeout(() => {
      didRun = true;
      void runGroup();
    }, delayMs);
    return timer;
  };
}

/**
 * Schedules timers (`setTimeout(cb, delayMs)`) that run in the same timers
 * phase of the event loop, or, outside Node, in one task (see above).
 */
export function createAtomicTimerGroup(
  delayMs = 0,
  mode: AtomicTimerGroupMode = defaultTimerGroupMode(),
): (callback: () => void) => TimerHandle {
  if (mode === "single-task") return createSingleTaskTimerGroup(delayMs);
  let isFirstCallback = true;
  let firstTimerIdleStart: number | null = null;
  let didFirstTimerRun = false;

  // Sanity check: an immediate scheduled from the first timer must not run
  // before the second one. If it did, the timers were split across phases.
  let didImmediateRun = false;
  function runFirstCallback(callback: () => void): void {
    didFirstTimerRun = true;
    // The native one: a captured immediate runs inside this task.
    if (shouldAttemptPatching && unpatchedSetImmediate) {
      unpatchedSetImmediate(() => {
        didImmediateRun = true;
      });
    }
    callback();
  }

  function runSubsequentCallback(callback: () => void): void {
    if (shouldAttemptPatching && didImmediateRun) {
      shouldAttemptPatching = false;
      warnAboutTimers();
    }
    callback();
  }

  return function scheduleTimeout(callback: () => void): TimerHandle {
    if (didFirstTimerRun) {
      throw new Error("Invariant: Cannot schedule more timers into a group that already executed");
    }

    const timer = setTimeout(
      isFirstCallback ? runFirstCallback : runSubsequentCallback,
      delayMs,
      callback,
    );
    isFirstCallback = false;

    if (!shouldAttemptPatching) return timer;

    try {
      const nodeTimer = timer as unknown as { _idleStart?: unknown };
      if (typeof nodeTimer._idleStart === "number") {
        if (firstTimerIdleStart === null) {
          firstTimerIdleStart = nodeTimer._idleStart;
        } else {
          nodeTimer._idleStart = firstTimerIdleStart;
        }
      } else {
        shouldAttemptPatching = false;
        warnAboutTimers();
      }
    } catch (error) {
      console.error(
        new Error(
          "Invariant: An unexpected error occurred while adjusting `_idleStart` on an atomic timer",
          { cause: error },
        ),
      );
      shouldAttemptPatching = false;
      warnAboutTimers();
    }

    return timer;
  };
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function noop(): void {}

/**
 * Runs `first` in one task and each of `rest` in its own task right after,
 * with nothing else in between. Resolves with `first`'s result one task
 * after the last function ran.
 */
export function runInSequentialTasks<R>(
  first: () => R,
  ...rest: Array<() => void>
): Promise<Awaited<R>> {
  return runInSequentialTasksWithMode(undefined, first, ...rest);
}

/** runInSequentialTasks with the group's mode chosen, for tests. */
export function runInSequentialTasksWithMode<R>(
  mode: AtomicTimerGroupMode | undefined,
  first: () => R,
  ...rest: Array<() => void>
): Promise<Awaited<R>> {
  return new Promise((resolve, reject) => {
    const scheduleTimeout = createAtomicTimerGroup(0, mode);
    // Fast immediates need Node's timers phase: in a single-task group the
    // stages share one task, so an immediate couldn't run between them.
    const capturesImmediates = (mode ?? defaultTimerGroupMode()) === "timers-phase";
    const ids: TimerHandle[] = [];
    // A single-task group shares one handle, so a failure stops the rest
    // with this flag as well as clearTimeout.
    let stopped = false;

    let result: R;
    ids.push(
      scheduleTimeout(() => {
        try {
          if (capturesImmediates) runPendingImmediatesAfterCurrentTask();
          result = first();
          // A later task (the abort) may reject this promise; the caller
          // observes it through the returned promise.
          if (isThenable(result)) result.then(noop, noop);
        } catch (error) {
          stopped = true;
          for (let i = 1; i < ids.length; i++) clearTimeout(ids[i]);
          reject(error);
        }
      }),
    );

    for (const fn of rest) {
      let index = ids.length;
      ids.push(
        scheduleTimeout(() => {
          if (stopped) return;
          try {
            if (capturesImmediates) runPendingImmediatesAfterCurrentTask();
            fn();
          } catch (error) {
            stopped = true;
            while (++index < ids.length) clearTimeout(ids[index]);
            reject(error);
          }
        }),
      );
    }

    ids.push(
      scheduleTimeout(() => {
        if (stopped) return;
        if (capturesImmediates) {
          try {
            expectNoPendingImmediates();
          } catch (error) {
            reject(error);
            return;
          }
        }
        resolve(result as Awaited<R>);
      }),
    );
  });
}
