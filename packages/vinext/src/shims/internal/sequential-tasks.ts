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
 * Next.js also flushes its "fast setImmediate" queue at the start of each
 * task. vinext doesn't patch `setImmediate`, so that step is left out: a
 * `setImmediate` callback scheduled from a stage task runs after the group,
 * as it would in plain Node.
 */

let shouldAttemptPatching = true

function isNodeTimerRuntime(): boolean {
  return (
    typeof process !== "undefined" &&
    typeof process.versions === "object" &&
    process.versions !== null &&
    typeof process.versions.node === "string" &&
    !(typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers")
  );
}

function warnAboutTimers(): void {
  console.warn(
    "vinext cannot guarantee that Cache Components will run as expected due to the current runtime's implementation of `setTimeout()`.",
  );
}

type TimerHandle = ReturnType<typeof setTimeout>;

/**
 * Schedules timers (`setTimeout(cb, delayMs)`) that run in the same timers
 * phase of the event loop.
 */
export function createAtomicTimerGroup(delayMs = 0): (callback: () => void) => TimerHandle {
  // Outside Node there's no `_idleStart` and no timers phase to line up:
  // workerd runs zero-delay timers in the order they were scheduled.
  const canPatch = isNodeTimerRuntime();
  let isFirstCallback = true;
  let firstTimerIdleStart: number | null = null;
  let didFirstTimerRun = false;

  // Sanity check: an immediate scheduled from the first timer must not run
  // before the second one. If it did, the timers were split across phases.
  let didImmediateRun = false;
  function runFirstCallback(callback: () => void): void {
    didFirstTimerRun = true;
    if (canPatch && shouldAttemptPatching && typeof setImmediate === "function") {
      setImmediate(() => {
        didImmediateRun = true;
      });
    }
    callback();
  }

  function runSubsequentCallback(callback: () => void): void {
    if (canPatch && shouldAttemptPatching && didImmediateRun) {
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

    if (!canPatch || !shouldAttemptPatching) return timer;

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
  return new Promise((resolve, reject) => {
    const scheduleTimeout = createAtomicTimerGroup();
    const ids: TimerHandle[] = [];

    let result: R;
    ids.push(
      scheduleTimeout(() => {
        try {
          result = first();
          // A later task (the abort) may reject this promise; the caller
          // observes it through the returned promise.
          if (isThenable(result)) result.then(noop, noop);
        } catch (error) {
          for (let i = 1; i < ids.length; i++) clearTimeout(ids[i]);
          reject(error);
        }
      }),
    );

    for (const fn of rest) {
      let index = ids.length;
      ids.push(
        scheduleTimeout(() => {
          try {
            fn();
          } catch (error) {
            while (++index < ids.length) clearTimeout(ids[index]);
            reject(error);
          }
        }),
      );
    }

    ids.push(
      scheduleTimeout(() => {
        resolve(result as Awaited<R>);
      }),
    );
  });
}
