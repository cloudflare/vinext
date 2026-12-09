/**
 * Port of Next.js's "fast setImmediate" patch
 * (packages/next/src/server/node-environment-extensions/fast-set-immediate.external.ts,
 * v16.4.6), Node.js only.
 *
 * A staged prerender advances one stage per timer (sequential-tasks.ts). An
 * immediate scheduled in stage N would normally run after every stage timer,
 * so React's Node work (`setImmediate` in its Node Fizz and Flight builds)
 * and any user `setImmediate` would land in a later stage. While capturing,
 * `setImmediate` queues its callback instead, and the queue runs at the end
 * of the current task, after its nextTicks and microtasks, before the next
 * timer: `setImmediate` isn't treated as I/O.
 *
 * `runPendingImmediatesAfterCurrentTask` starts capturing for one task; each
 * stage task calls it, and the task after the last calls
 * `expectNoPendingImmediates` (Next.js's app-render-render-utils.ts:18-87).
 *
 * The patch is installed on first use (Next.js installs it when its server
 * starts), through `process.getBuiltinModule`, so nothing is imported where
 * the runtime isn't Node.js. Next.js's debug logging and its
 * `ImmediateTracker` are left out: the tracker only feeds
 * `CacheSignal.cacheReady()` in Next.js's restart-on-cache-miss renders,
 * and vinext's stage runner waits on its cache tasks instead
 * (runStagesSettlingOutput).
 */
import { AsyncLocalStorage } from "node:async_hooks";

type Execution = {
  state: ExecutionState;
  queuedImmediates: QueueItem[];
};

const enum ExecutionState {
  Waiting = 1,
  Working = 2,
  Finished = 3,
  Abandoned = 4,
}

type Callback = (...args: unknown[]) => unknown;

type FastSetImmediateOriginals = {
  setImmediate: typeof globalThis.setImmediate;
  clearImmediate: typeof globalThis.clearImmediate;
  nextTick: typeof process.nextTick;
};

const ORIGINALS_KEY = Symbol.for("vinext.fast-set-immediate.originals");
const INSTALLED_KEY = Symbol.for("vinext.fast-set-immediate.installed");
const g = globalThis as unknown as Record<PropertyKey, unknown>;

function isNodeRuntime(): boolean {
  return (
    typeof process !== "undefined" &&
    typeof process.versions?.node === "string" &&
    typeof globalThis.setImmediate === "function" &&
    !(typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers")
  );
}

// Re-evaluations (dev, several module instances) share the base functions.
const originals = (g[ORIGINALS_KEY] ??= isNodeRuntime()
  ? {
      setImmediate: globalThis.setImmediate,
      clearImmediate: globalThis.clearImmediate,
      nextTick: process.nextTick.bind(process),
    }
  : null) as FastSetImmediateOriginals | null;

/** `setImmediate` as the platform has it, bypassing the patch. */
export const unpatchedSetImmediate: typeof globalThis.setImmediate | undefined =
  originals?.setImmediate;

let wasEnabledAtLeastOnce = false;
let pendingNextTicks = 0;
let currentExecution: Execution | null = null;

type TimersModule = {
  setImmediate: typeof globalThis.setImmediate;
  clearImmediate: typeof globalThis.clearImmediate;
};
type TimersPromisesModule = { setImmediate: unknown };

function getBuiltin<T>(name: string): T | null {
  const getBuiltinModule = (process as unknown as { getBuiltinModule?: (id: string) => unknown })
    .getBuiltinModule;
  return typeof getBuiltinModule === "function" ? (getBuiltinModule(name) as T) : null;
}

function bindSnapshot(callback: Callback): Callback {
  return typeof AsyncLocalStorage.bind === "function"
    ? (AsyncLocalStorage.bind(callback) as Callback)
    : callback;
}

/** Whether the patch is in place: Node.js, with its timers modules. */
export function installFastSetImmediate(): boolean {
  if (!originals) return false;
  if (g[INSTALLED_KEY] === true) return true;
  const nodeTimers = getBuiltin<TimersModule>("node:timers");
  const nodeTimersPromises = getBuiltin<TimersPromisesModule>("node:timers/promises");
  if (!nodeTimers || !nodeTimersPromises) return false;
  g[INSTALLED_KEY] = true;
  globalThis.setImmediate = nodeTimers.setImmediate =
    patchedSetImmediate as unknown as typeof setImmediate;
  globalThis.clearImmediate = nodeTimers.clearImmediate =
    patchedClearImmediate as typeof clearImmediate;
  nodeTimersPromises.setImmediate = patchedSetImmediatePromise;
  process.nextTick = patchedNextTick as typeof process.nextTick;
  return true;
}

class InvariantError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(`Invariant: ${message} This is a bug in vinext.`, options);
    this.name = "InvariantError";
  }
}

/**
 * Starts capturing `setImmediate` calls to run them after the current task
 * (after its nextTicks and microtasks), before the next timer. Call it again
 * in each task that needs this. Recursive immediates run the same way, with
 * nextTicks and microtasks between them.
 */
export function runPendingImmediatesAfterCurrentTask(): void {
  if (!installFastSetImmediate()) return;
  const execution = startCapturingImmediates();
  try {
    scheduleWorkAfterNextTicksAndMicrotasks(execution);
  } catch (error) {
    if (execution.state === ExecutionState.Abandoned) throw error;
    bail(
      execution,
      new InvariantError("An unexpected error occurred while starting to capture immediates.", {
        cause: error,
      }),
    );
  }
}

/**
 * Called a task after `runPendingImmediatesAfterCurrentTask`, to make sure
 * every captured immediate ran.
 */
export function expectNoPendingImmediates(): void {
  if (currentExecution !== null) {
    bail(
      currentExecution,
      new InvariantError(
        `Expected all captured immediates to have been executed (state: ${currentExecution.state}).`,
      ),
    );
  }
}

/**
 * Wait until the current task's nextTicks and microtasks are done, then run
 * the immediates they queued.
 *
 * The order within a task is: sync code, nextTicks, microtasks, nextTicks
 * scheduled from microtasks. This runs in that last step; any other nextTick
 * pending there went through the patched `process.nextTick`, so it shows in
 * `pendingNextTicks`, and this yields to it and tries again.
 */
function scheduleWorkAfterNextTicksAndMicrotasks(execution: Execution): void {
  if (execution.state !== ExecutionState.Waiting) {
    throw new InvariantError(
      `scheduleWorkAfterNextTicksAndMicrotasks can only be called while waiting (state: ${execution.state}).`,
    );
  }
  queueMicrotask(() => {
    originals!.nextTick(() => {
      try {
        if (execution.state === ExecutionState.Abandoned || currentExecution !== execution) {
          return;
        }
        if (pendingNextTicks > 0) {
          scheduleWorkAfterNextTicksAndMicrotasks(execution);
          return;
        }
        performWork(execution);
      } catch (error) {
        const executionAfterWork = execution as Execution;
        if (executionAfterWork.state === ExecutionState.Abandoned) throw error;
        queueMicrotask(() => {
          bail(
            execution,
            new InvariantError("An unexpected error occurred while executing immediates.", {
              cause: error,
            }),
          );
        });
      }
    });
  });
}

/** Run one immediate, then check for more. */
function performWork(execution: Execution): void {
  if (execution.state === ExecutionState.Abandoned) return;
  if (execution.state !== ExecutionState.Waiting) {
    throw new InvariantError(
      `performWork can only be called while waiting (state: ${execution.state}).`,
    );
  }
  execution.state = ExecutionState.Working;

  const queueItem = takeNextActiveQueueItem(execution);
  if (queueItem === null) {
    stopCapturingImmediates(execution);
    return;
  }

  const { immediateObject, callback, args } = queueItem;
  immediateObject[INTERNALS].queueItem = null;
  clearQueueItem(queueItem);

  // A sync error inside a nextTick would break out of Node's tick loop and
  // skip to the next timer, so it's rethrown from a microtask instead, which
  // still raises `uncaughtException` before the next immediate.
  let didThrow = false;
  let thrownValue: unknown;
  queueMicrotask(() => {
    if (didThrow) throw thrownValue;
  });
  try {
    if (args !== null) callback(...args);
    else callback();
  } catch (error) {
    didThrow = true;
    thrownValue = error;
  }

  // More immediates may still be queued from an upcoming nextTick or
  // microtask, so check again after them.
  execution.state = ExecutionState.Waiting;
  scheduleWorkAfterNextTicksAndMicrotasks(execution);
}

function takeNextActiveQueueItem(execution: Execution): ActiveQueueItem | null {
  const { queuedImmediates } = execution;
  const index = queuedImmediates.findIndex((item) => !item.isCleared);
  if (index === -1) {
    queuedImmediates.length = 0;
    return null;
  }
  const item = queuedImmediates[index] as ActiveQueueItem;
  queuedImmediates.splice(0, index + 1);
  return item;
}

function startCapturingImmediates(): Execution {
  if (currentExecution !== null) {
    bail(
      currentExecution,
      new InvariantError(
        `Cannot start capturing immediates again without finishing the previous task (state: ${currentExecution.state}).`,
      ),
    );
  }
  wasEnabledAtLeastOnce = true;
  const execution: Execution = { state: ExecutionState.Waiting, queuedImmediates: [] };
  currentExecution = execution;
  return execution;
}

function stopCapturingImmediates(execution: Execution): void {
  if (execution.state === ExecutionState.Abandoned) return;
  // performWork must have run once, after the task's nextTicks and microtasks.
  if (execution.state !== ExecutionState.Working) {
    throw new InvariantError(
      `Cannot stop capturing immediates before execution is finished (state: ${execution.state}).`,
    );
  }
  execution.state = ExecutionState.Finished;
  if (currentExecution === execution) currentExecution = null;
}

/**
 * Resets what it can and hands the queued immediates to the native
 * `setImmediate`, so none is dropped (a `new Promise((r) => setImmediate(r))`
 * would hang), then throws.
 */
function bail(execution: Execution, error: Error): never {
  if (currentExecution === execution) currentExecution = null;
  execution.state = ExecutionState.Abandoned;
  for (const queueItem of execution.queuedImmediates) {
    if (queueItem.isCleared) continue;
    scheduleQueuedImmediateAsNativeImmediate(queueItem);
  }
  execution.queuedImmediates.length = 0;
  // `pendingNextTicks` resets on its own as the pending nextTicks run.
  throw error;
}

function scheduleQueuedImmediateAsNativeImmediate(queueItem: ActiveQueueItem): void {
  const { callback, args, immediateObject } = queueItem;
  const hasRef = immediateObject[INTERNALS].hasRef;
  clearQueueItem(queueItem);
  const nativeImmediate =
    args !== null ? originals!.setImmediate(callback, ...args) : originals!.setImmediate(callback);
  if (!hasRef) nativeImmediate.unref();
  immediateObject[INTERNALS] = { hasRef: null, queueItem: null, nativeImmediate };
}

type QueueItem = ActiveQueueItem | ClearedQueueItem;
type ActiveQueueItem = {
  isCleared: false;
  callback: Callback;
  args: unknown[] | null;
  immediateObject: VinextImmediate;
};
type ClearedQueueItem = {
  isCleared: true;
  callback: null;
  args: null;
  immediateObject: null;
};

function clearQueueItem(originalQueueItem: QueueItem): void {
  const queueItem = originalQueueItem as unknown as ClearedQueueItem;
  queueItem.isCleared = true;
  queueItem.callback = null;
  queueItem.args = null;
  queueItem.immediateObject = null;
}

function patchedNextTick(this: unknown, ...callArgs: unknown[]): void {
  if (currentExecution === null) {
    return Reflect.apply(originals!.nextTick, process, callArgs) as void;
  }
  if (callArgs.length === 0 || typeof callArgs[0] !== "function") {
    // The original throws Node's own error for invalid arguments.
    Reflect.apply(originals!.nextTick, process, callArgs);
    bail(
      currentExecution,
      new InvariantError("Expected process.nextTick to reject invalid arguments."),
    );
  }
  const callback = callArgs[0] as Callback;
  const args = callArgs.length > 1 ? callArgs.slice(1) : null;
  pendingNextTicks += 1;
  originals!.nextTick(safelyRunNextTickCallback, callback, args);
}

function safelyRunNextTickCallback(callback: Callback, args: unknown[] | null): void {
  pendingNextTicks -= 1;
  // A sync error would break out of Node's tick loop, see performWork.
  try {
    if (args !== null) callback(...args);
    else callback();
  } catch (error) {
    queueMicrotask(() => {
      throw error;
    });
  }
}

function patchedSetImmediate(...callArgs: unknown[]): unknown {
  if (currentExecution === null) {
    return Reflect.apply(originals!.setImmediate, globalThis, callArgs);
  }
  if (callArgs.length === 0 || typeof callArgs[0] !== "function") {
    Reflect.apply(originals!.setImmediate, globalThis, callArgs);
    bail(
      currentExecution,
      new InvariantError("Expected setImmediate to reject invalid arguments."),
    );
  }
  const callback = callArgs[0] as Callback;
  const args = callArgs.length > 1 ? callArgs.slice(1) : null;
  // Node would carry the async context to the immediate; this queue has to.
  const immediateObject = new VinextImmediate();
  const queueItem: ActiveQueueItem = {
    isCleared: false,
    callback: bindSnapshot(callback),
    args,
    immediateObject,
  };
  currentExecution.queuedImmediates.push(queueItem);
  immediateObject[INTERNALS].queueItem = queueItem;
  return immediateObject;
}

function patchedSetImmediatePromise<T = void>(
  value?: T,
  options?: { signal?: AbortSignal; ref?: boolean },
): Promise<T> {
  if (currentExecution === null) {
    return new Promise<T>((resolve, reject) => {
      const signal = options?.signal;
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const immediate = originals!.setImmediate(() => resolve(value as T));
      if (options?.ref === false) immediate.unref();
      signal?.addEventListener(
        "abort",
        () => {
          originals!.clearImmediate(immediate);
          reject(signal.reason);
        },
        { once: true },
      );
    });
  }
  return new Promise<T>((resolve, reject) => {
    const signal = options?.signal;
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const immediate = patchedSetImmediate(resolve, value) as VinextImmediate;
    if (options?.ref === false) immediate.unref();
    signal?.addEventListener(
      "abort",
      () => {
        patchedClearImmediate(immediate);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

function patchedClearImmediate(immediateObject: unknown): void {
  // A patched immediate can outlive the capture, so check for one whenever
  // the patch was ever enabled.
  if (
    wasEnabledAtLeastOnce &&
    immediateObject !== null &&
    typeof immediateObject === "object" &&
    INTERNALS in immediateObject
  ) {
    (immediateObject as VinextImmediate)[Symbol.dispose]();
  } else {
    originals!.clearImmediate(immediateObject as NodeJS.Immediate);
  }
}

const INTERNALS: unique symbol = Symbol.for("vinext.Immediate.internals");

type VinextImmediateInternals =
  | { hasRef: boolean; queueItem: ActiveQueueItem | null; nativeImmediate: null }
  | { hasRef: null; queueItem: null; nativeImmediate: NodeJS.Immediate };

/** Stands in for the native `Immediate` the patched `setImmediate` returns. */
class VinextImmediate {
  [INTERNALS]: VinextImmediateInternals = { queueItem: null, hasRef: true, nativeImmediate: null };

  hasRef(): boolean {
    const internals = this[INTERNALS];
    if (internals.queueItem) return internals.hasRef === true;
    if (internals.nativeImmediate) return internals.nativeImmediate.hasRef();
    // No longer queued (cleared or run).
    return false;
  }

  ref(): this {
    const internals = this[INTERNALS];
    if (internals.queueItem) internals.hasRef = true;
    else internals.nativeImmediate?.ref();
    return this;
  }

  unref(): this {
    const internals = this[INTERNALS];
    if (internals.queueItem) internals.hasRef = false;
    else internals.nativeImmediate?.unref();
    return this;
  }

  /** Node calls this on a native immediate; a no-op here, for parity. */
  _onImmediate(): void {}

  [Symbol.dispose](): void {
    const internals = this[INTERNALS];
    if (internals.queueItem) {
      const queueItem = internals.queueItem;
      internals.queueItem = null;
      clearQueueItem(queueItem);
    } else if (internals.nativeImmediate) {
      originals!.clearImmediate(internals.nativeImmediate);
    }
  }
}
