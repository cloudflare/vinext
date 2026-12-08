/**
 * Flight's own scheduling, made observable to the stage runner.
 *
 * React's Flight server schedules two things on a macrotask: a pinged task's
 * work (`pingTask` → `performWork`) and the flush of what it completed
 * (`enqueueFlush` → `flushCompletedChunks`). Its edge build does both with
 * `setTimeout(fn, 0)` (react-server-dom-webpack-server.edge.production.js,
 * 19.3.1, lines 1317 and 2339), its Node build with `setImmediate`. A stage
 * only measures the bytes it released if that work runs before the next
 * stage starts, and an anonymous zero-delay timer can't be told apart from a
 * user's.
 *
 * vinext:flight-scheduler (plugins/flight-scheduler.ts) rewrites exactly those
 * two calls in every Flight server build to go through the hook installed
 * here. Outside a stage runner the hook schedules the callback as React
 * asked. Inside one (`runWithFlightWorkQueue`), each callback is also queued,
 * with its async context, so the runner can drain the render's Flight work
 * exactly (`FlightWorkQueue.drain`): it runs what is queued, in order, lets
 * the microtasks that follow run, and stops once nothing more was queued. A
 * callback the runner already ran is skipped when its own timer fires, so the
 * work runs once, at the earlier of the two.
 *
 * A user's `setTimeout(0)` never goes through the hook: only React's two
 * call sites are rewritten.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { getOrCreateAls } from "./als-registry.js";
import { drainMicrotasks } from "./sequential-tasks.js";

/** The global slot the rewritten Flight builds call. */
export const FLIGHT_SCHEDULER_HOOK_KEY = "vinext.flightScheduler";
/** Counts the rewritten Flight builds evaluated in this process. */
export const FLIGHT_SCHEDULER_PATCHED_BUILDS_KEY = "vinext.flightScheduler.patchedBuilds";

type Schedule = (callback: () => void, ...args: unknown[]) => unknown;

type QueuedWork = { run: (() => void) | null };

export class FlightWorkQueue {
  private queue: QueuedWork[] = [];
  /** Callbacks scheduled through the hook, for tests and diagnostics. */
  scheduled = 0;

  /** Queue React's callback, and still schedule it as React asked. */
  add(schedule: Schedule, callback: () => void, args: unknown[]): unknown {
    // The drain runs it outside the context it was scheduled in, so keep
    // that context. Without snapshots, leave it to its own timer.
    const snapshot =
      typeof AsyncLocalStorage.snapshot === "function" ? AsyncLocalStorage.snapshot() : null;
    if (!snapshot) return Reflect.apply(schedule, globalThis, [callback, ...args]);
    const work: QueuedWork = {
      run: () => snapshot(callback),
    };
    this.queue.push(work);
    this.scheduled++;
    return Reflect.apply(schedule, globalThis, [() => this.runOne(work), ...args]);
  }

  /** Whether React has work queued that hasn't run. */
  hasPending(): boolean {
    return this.queue.some((work) => work.run !== null);
  }

  private runOne(work: QueuedWork): void {
    const run = work.run;
    if (!run) return;
    work.run = null;
    const index = this.queue.indexOf(work);
    if (index !== -1) this.queue.splice(index, 1);
    run();
  }

  /**
   * Run the render's queued Flight work now, and the work it queues in turn,
   * until a microtask drain after the last one queued nothing more. A
   * callback that throws is reported as its timer would report it.
   */
  async drain(): Promise<void> {
    for (;;) {
      await drainMicrotasks();
      const next = this.queue.find((work) => work.run !== null);
      if (!next) return;
      try {
        this.runOne(next);
      } catch (error) {
        setTimeout(() => {
          throw error;
        }, 0);
      }
    }
  }
}

const flightWorkAls = getOrCreateAls<FlightWorkQueue>("vinext.flightWork.als");

/** Run `fn`, whose Flight render's scheduling `queue` then sees. */
export function runWithFlightWorkQueue<T>(queue: FlightWorkQueue, fn: () => T): T {
  installFlightSchedulerHook();
  return flightWorkAls.run(queue, fn);
}

function flightSchedulerHook(
  schedule: Schedule,
  callback: () => void,
  ...args: unknown[]
): unknown {
  const queue = flightWorkAls.getStore();
  if (!queue) return Reflect.apply(schedule, globalThis, [callback, ...args]);
  return queue.add(schedule, callback, args);
}

/** Installs the hook the rewritten Flight builds call. Idempotent. */
export function installFlightSchedulerHook(): void {
  const g = globalThis as unknown as Record<PropertyKey, unknown>;
  g[Symbol.for(FLIGHT_SCHEDULER_HOOK_KEY)] ??= flightSchedulerHook;
}

/**
 * Whether a Flight build rewritten by vinext:flight-scheduler was evaluated in
 * this process. One loaded outside vinext's pipeline (React imported straight
 * from node_modules, as unit tests do) schedules on its own timers, which no
 * queue can see.
 */
export function isFlightSchedulerPatched(): boolean {
  const g = globalThis as unknown as Record<PropertyKey, unknown>;
  return typeof g[Symbol.for(FLIGHT_SCHEDULER_PATCHED_BUILDS_KEY)] === "number";
}

installFlightSchedulerHook();
