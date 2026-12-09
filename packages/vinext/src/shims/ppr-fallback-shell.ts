import { makeHangingPromise } from "./internal/make-hanging-promise.js";
import { getOrCreateAls } from "./internal/als-registry.js";
import { trackStagedPrerenderCacheTask } from "./internal/staged-prerender-cache-tasks.js";

export type PprFallbackShellState = {
  abortController: AbortController;
  reactAbortController: AbortController;
  // Incremented on every warmup->final transition so that cache tasks tracked
  // in an earlier phase no longer touch the (reset) `pendingCacheTasks` counter
  // when they settle late.
  cacheEpoch: number;
  cacheReadyResolvers: Array<() => void>;
  fallbackParamNames: ReadonlySet<string>;
  hasDynamicBoundary: boolean;
  /**
   * Whether a "use cache" ran with a fallback param's placeholder among its
   * arguments. Its result is in the shell but not in the resume data cache,
   * whose keys hold the request's params, so the shell's document can't be
   * resumed: a request would render that cache again and its payload would
   * disagree with the document.
   */
  hasPlaceholderParamCache: boolean;
  /**
   * Whether the render left a hole for request data (`cookies()`,
   * `headers()`, a private cache), which a runtime prefetch would render, as
   * Next.js's `trackSessionDataAccessed`. Unlike `connection()`, which only a
   * navigation fills, such a hole means a runtime request returns more than
   * this render did.
   */
  hasRuntimeDataAccess: boolean;
  /**
   * Whether the render left a hole for URL data (`searchParams`, a fallback
   * param), as Next.js's `PrerenderDataKind.UrlData`
   * (dynamic-rendering-utils.ts:463-477, v16.4.6). It deopts a static prefetch
   * past the shell (`ShouldAttemptStaticPrefetch`) and makes its static
   * response ask for a runtime request; the App Shell never reads URL data.
   */
  hasUrlDataAccess: boolean;
  isFinalRenderStarted: boolean;
  isAbortScheduled: boolean;
  /**
   * A runtime prefetch's render, as Next.js's `prerender-runtime`: the
   * request's cookies, headers and private caches are rendered, and only
   * `connection()` and caches about to go stale leave holes.
   */
  isRuntimePrefetch: boolean;
  pendingAbortCleanup: (() => void) | null;
  pendingCacheReadyCleanup: (() => void) | null;
  pendingCacheTasks: number;
  /**
   * The final render's task-boundary check, put off until its cache reads
   * settle (see `cutOffPprFallbackShellFinalRender`). Returns whether the
   * render completed.
   */
  pendingTaskCutoff: (() => boolean) | null;
  phase: "warmup" | "final";
  /**
   * Settles once a runtime prefetch's render stages all ran, or the render
   * ended before them (app-runtime-prerender-stages.ts). The abort waits for
   * it, as Next.js aborts a runtime prerender in the task after its last step
   * (app-render.tsx:2030-2043, v16.4.6): what the stages render, and what
   * Flight still flushes for them, must not become a hole.
   */
  stagedRenderingDone: Promise<void> | null;
  /**
   * How far the render goes, as Next.js's render stages: `shell` is an App
   * Shell, which leaves out what follows `prefetch()` and `navigation()` and
   * caches that go stale within five minutes; `prefetch` renders what follows
   * `prefetch()`; `navigation` renders what follows both. A static shell (the
   * whole static prerender) goes to `navigation`, a runtime prefetch to
   * `prefetch`.
   */
  prefetchStage: PprFallbackShellPrefetchStage;
  routePattern: string;
  /**
   * The params the render reads, `?` for search params, when it records them
   * for the client to reuse its payload for other URLs, as Next.js's
   * `varyParams` does. Null when it doesn't.
   */
  varyParams: Set<string> | null;
  /**
   * With `varyParams`, the same reads split by the element that made them
   * (`ThenableParamsOptions.elementId`), so each segment response varies only
   * on its own (server/app-segment-data.ts). An element's set exists from its
   * params thenable's creation on, so one that read nothing has an empty set.
   * Reads no element claimed, such as root params and `use cache` replays, go
   * to `unattributedVaryParams`.
   */
  varyParamsByElement: Map<string, Set<string>> | null;
  unattributedVaryParams: Set<string> | null;
};

export type PprFallbackShellPrefetchStage = "shell" | "prefetch" | "navigation";

const PREFETCH_STAGE_ORDER: Record<PprFallbackShellPrefetchStage, number> = {
  shell: 0,
  prefetch: 1,
  navigation: 2,
};

/** Whether a render that goes to `stage` renders what follows a `reached` boundary. */
export function reachesPprFallbackShellPrefetchStage(
  stage: PprFallbackShellPrefetchStage,
  reached: PprFallbackShellPrefetchStage,
): boolean {
  return PREFETCH_STAGE_ORDER[stage] >= PREFETCH_STAGE_ORDER[reached];
}

type CreatePprFallbackShellStateOptions = {
  fallbackParamNames: readonly string[];
  isRuntimePrefetch?: boolean;
  prefetchStage?: PprFallbackShellPrefetchStage;
  routePattern: string;
  varyParams?: Set<string>;
};

type PprFallbackShellCacheTask = {
  // The `cacheEpoch` the task was created in. A task that settles in a later
  // epoch (after a warmup->final transition) must not decrement the counter.
  epoch: number;
  // Uncounted while the task waits for its encoded arguments, see
  // `waitForPprFallbackShellCacheInput`.
  isAwaitingInput: boolean;
  isIgnored: boolean;
  isPending: boolean;
};

const pprFallbackShellAls = getOrCreateAls<PprFallbackShellState>("vinext.pprFallbackShell.als");
const pprFallbackShellCacheTaskStackAls = getOrCreateAls<PprFallbackShellCacheTask[]>(
  "vinext.pprFallbackShell.cacheTaskStack.als",
);

function scheduleAfterTask(callback: () => void): () => void {
  let firstTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    firstTimer = null;
    secondTimer = setTimeout(() => {
      secondTimer = null;
      callback();
    }, 0);
  }, 0);
  let secondTimer: ReturnType<typeof setTimeout> | null = null;

  return () => {
    if (firstTimer !== null) {
      clearTimeout(firstTimer);
      firstTimer = null;
    }
    if (secondTimer !== null) {
      clearTimeout(secondTimer);
      secondTimer = null;
    }
  };
}

function resolveCacheReadyIfSettled(state: PprFallbackShellState): void {
  if (state.pendingCacheTasks !== 0) return;

  const resolvers = state.cacheReadyResolvers.splice(0);
  for (const resolve of resolvers) {
    resolve();
  }
}

function cancelPendingCacheReady(state: PprFallbackShellState): void {
  if (state.pendingCacheReadyCleanup === null) return;
  state.pendingCacheReadyCleanup();
  state.pendingCacheReadyCleanup = null;
}

function scheduleCacheReadyIfSettled(state: PprFallbackShellState): void {
  if (state.pendingCacheTasks !== 0 || state.pendingCacheReadyCleanup !== null) {
    return;
  }

  state.pendingCacheReadyCleanup = scheduleAfterTask(() => {
    state.pendingCacheReadyCleanup = null;
    resolveCacheReadyIfSettled(state);
    if (state.phase === "final") {
      const isComplete = state.pendingTaskCutoff;
      if (isComplete !== null) {
        state.pendingTaskCutoff = null;
        cutOffPprFallbackShellFinalRender(state, isComplete);
      }
      scheduleAbortIfReady(state);
    }
  });
}

function scheduleAbortIfReady(state: PprFallbackShellState): void {
  if (
    state.phase !== "final" ||
    !state.isFinalRenderStarted ||
    !state.hasDynamicBoundary ||
    state.pendingCacheTasks > 0 ||
    state.pendingCacheReadyCleanup !== null ||
    state.isAbortScheduled
  ) {
    return;
  }
  const stagesDone = state.stagedRenderingDone;
  if (stagesDone) {
    state.isAbortScheduled = true;
    void stagesDone.then(() => {
      state.isAbortScheduled = false;
      if (state.stagedRenderingDone === stagesDone) state.stagedRenderingDone = null;
      scheduleAbortIfReady(state);
    });
    return;
  }

  state.isAbortScheduled = true;
  state.pendingAbortCleanup = scheduleAfterTask(() => {
    state.pendingAbortCleanup = null;
    state.isAbortScheduled = false;
    if (
      state.phase === "final" &&
      state.hasDynamicBoundary &&
      state.pendingCacheTasks === 0 &&
      state.pendingCacheReadyCleanup === null &&
      !state.reactAbortController.signal.aborted
    ) {
      state.reactAbortController.abort();
      state.abortController.abort();
    }
  });
}

function completeCacheTask(state: PprFallbackShellState, task: PprFallbackShellCacheTask): void {
  if (!task.isPending) return;
  task.isPending = false;
  if (task.isAwaitingInput) {
    task.isAwaitingInput = false;
    return;
  }
  // A task created in an earlier epoch was already accounted for when
  // `preparePprFallbackShellFinalRender` reset `pendingCacheTasks` to 0, so a
  // late settle must not decrement the freshly-reset counter below zero (which
  // would permanently block `resolveCacheReadyIfSettled`).
  if (task.epoch !== state.cacheEpoch) return;
  state.pendingCacheTasks--;
  scheduleCacheReadyIfSettled(state);
}

function ignoreCacheTask(state: PprFallbackShellState, task: PprFallbackShellCacheTask): void {
  if (!task.isPending || task.isIgnored) return;
  task.isIgnored = true;
  completeCacheTask(state, task);
}

export function createPprFallbackShellState(
  options: CreatePprFallbackShellStateOptions,
): PprFallbackShellState {
  const abortController = new AbortController();
  return {
    abortController,
    reactAbortController: abortController,
    cacheEpoch: 0,
    cacheReadyResolvers: [],
    fallbackParamNames: new Set(options.fallbackParamNames),
    hasDynamicBoundary: false,
    hasPlaceholderParamCache: false,
    hasRuntimeDataAccess: false,
    hasUrlDataAccess: false,
    isFinalRenderStarted: false,
    isAbortScheduled: false,
    isRuntimePrefetch: options.isRuntimePrefetch === true,
    pendingAbortCleanup: null,
    pendingCacheReadyCleanup: null,
    pendingCacheTasks: 0,
    pendingTaskCutoff: null,
    phase: "warmup",
    stagedRenderingDone: null,
    prefetchStage:
      options.prefetchStage ?? (options.isRuntimePrefetch === true ? "prefetch" : "navigation"),
    routePattern: options.routePattern,
    varyParams: options.varyParams ?? null,
    // The page and its head are in every render; their params are only read
    // through generateMetadata, generateViewport or the page's own props, so
    // a route without those (static metadata) reads none, as its elements
    // didn't register themselves.
    varyParamsByElement: options.varyParams
      ? new Map([
          ["__PAGE__", new Set<string>()],
          ["__HEAD__", new Set<string>()],
        ])
      : null,
    unattributedVaryParams: options.varyParams ? new Set() : null,
  };
}

/** Start tracking an element's reads: it read nothing until it records one. */
export function registerPprFallbackShellVaryElement(
  state: PprFallbackShellState | null,
  elementId: string,
): void {
  const byElement = state?.varyParamsByElement;
  if (byElement && !byElement.has(elementId)) byElement.set(elementId, new Set());
}

/**
 * Records a read of route params into the render's vary params: `?` for
 * search params, else the param names.
 */
export function recordPprFallbackShellVaryParams(
  state: PprFallbackShellState | null,
  names: Iterable<string>,
  elementId?: string,
): void {
  const varyParams = state?.varyParams;
  if (!varyParams || !state) return;
  let elementVaryParams: Set<string> | undefined;
  if (elementId !== undefined && state.varyParamsByElement) {
    elementVaryParams = state.varyParamsByElement.get(elementId);
    if (!elementVaryParams) {
      elementVaryParams = new Set();
      state.varyParamsByElement.set(elementId, elementVaryParams);
    }
  }
  const attributed = elementVaryParams ?? state.unattributedVaryParams;
  for (const name of names) {
    varyParams.add(name);
    attributed?.add(name);
  }
}

export function runWithPprFallbackShellState<T>(state: PprFallbackShellState, fn: () => T): T {
  return pprFallbackShellAls.run(state, fn);
}

export function getPprFallbackShellState(): PprFallbackShellState | null {
  return pprFallbackShellAls.getStore() ?? null;
}

export function trackPprFallbackShellCacheTask<T>(
  fn: () => Promise<T>,
  cacheVariant: string,
): Promise<T> {
  const state = getPprFallbackShellState();
  // Outside a shell, a staged prerender's task boundary still waits for it.
  if (state === null) return trackStagedPrerenderCacheTask(fn);
  // A runtime prefetch renders private caches, so the shell waits for them.
  if (cacheVariant === "private" && !state.isRuntimePrefetch) {
    return fn();
  }

  cancelPendingCacheReady(state);
  state.pendingCacheTasks++;
  const task: PprFallbackShellCacheTask = {
    epoch: state.cacheEpoch,
    isAwaitingInput: false,
    isIgnored: false,
    isPending: true,
  };
  const parentStack = pprFallbackShellCacheTaskStackAls.getStore() ?? [];
  let promise: Promise<T>;
  try {
    promise = pprFallbackShellCacheTaskStackAls.run([...parentStack, task], fn);
  } catch (error) {
    completeCacheTask(state, task);
    return Promise.reject(error);
  }

  return promise.finally(() => {
    if (!task.isIgnored) {
      completeCacheTask(state, task);
    }
  });
}

/**
 * Wait for a cache function's arguments without holding the shell open.
 *
 * Like Next.js's `createHangingInputAbortSignal`, a cache function only counts
 * as pending once its arguments are encoded: an argument derived from fallback
 * `params` never resolves, and the shell must still settle and abort around it.
 * An argument that another cache produces still resolves before the shell
 * settles, because that cache is itself pending.
 */
export function waitForPprFallbackShellCacheInput<T>(input: Promise<T>): Promise<T> {
  const state = getPprFallbackShellState();
  const task = pprFallbackShellCacheTaskStackAls.getStore()?.at(-1);
  if (state === null || task === undefined || !task.isPending || task.isAwaitingInput) {
    return input;
  }
  // Whether the task may continue: one from an aborted render stays halted, so
  // it can't fetch or fill the resume data cache while the final render runs.
  const renderSignal = state.abortController.signal;
  const isHalted = () => renderSignal.aborted || task.epoch !== state.cacheEpoch;
  if (isHalted()) return new Promise<T>(() => {});

  task.isAwaitingInput = true;
  state.pendingCacheTasks--;
  scheduleCacheReadyIfSettled(state);
  const resumeTask = () => {
    task.isAwaitingInput = false;
    // An ignored task reads fallback params, so it stays halted, uncounted.
    if (isHalted() || task.isIgnored) return false;
    cancelPendingCacheReady(state);
    state.pendingCacheTasks++;
    return true;
  };
  return input.then(
    (value) => (resumeTask() ? value : new Promise<T>(() => {})),
    (error: unknown) => (resumeTask() ? Promise.reject(error) : new Promise<T>(() => {})),
  );
}

export function createPprFallbackShellSuspensePromiseForState<T>(
  state: PprFallbackShellState,
  expression: string,
): Promise<T> {
  markPprFallbackShellDynamicBoundaryForState(state);
  if (state.phase === "final") {
    scheduleAbortIfReady(state);
  }
  // Like Next.js's, these reject once the shell is aborted. A rejection user
  // code derived and left unhandled (`params.then(...)`) is dropped by the
  // process filter for aborted prerenders (aborted-prerender-rejection.ts).
  return makeHangingPromise<T>(state.abortController.signal, state.routePattern, expression);
}

function markPprFallbackShellDynamicBoundaryForState(state: PprFallbackShellState): void {
  state.hasDynamicBoundary = true;
  for (const task of pprFallbackShellCacheTaskStackAls.getStore() ?? []) {
    ignoreCacheTask(state, task);
  }
  // Re-evaluate cache-ready settling even when there is no in-scope cache task
  // to ignore (e.g. a bare `headers()`/`cookies()` access outside any tracked
  // cache task). `ignoreCacheTask` only drives `scheduleCacheReadyIfSettled`
  // when it actually completes a task, so without this call a dynamic boundary
  // hit with an empty cache-task stack would never re-schedule the warmup
  // `waitForPprFallbackShellCacheReady` settle. The call is a no-op while
  // `pendingCacheTasks > 0`, so in-scope work still holds the shell open.
  scheduleCacheReadyIfSettled(state);
}

export function markPprFallbackShellDynamicBoundary(): void {
  const state = getPprFallbackShellState();
  if (state === null || state.fallbackParamNames.size === 0) return;
  markPprFallbackShellDynamicBoundaryForState(state);
}

/**
 * A promise that runs `onAwait` the first time something awaits it or chains
 * from it. Promises it derives are plain ones.
 */
class AwaitTrackingPromise<T> extends Promise<T> {
  static override get [Symbol.species](): PromiseConstructor {
    return Promise;
  }

  #onAwait: (() => void) | null = null;

  static track<T>(promise: Promise<T>, onAwait: () => void): Promise<T> {
    const tracked = new AwaitTrackingPromise<T>((resolve, reject) => {
      promise.then(resolve, reject);
    });
    tracked.#onAwait = onAwait;
    return tracked;
  }

  // oxlint-disable-next-line unicorn/no-thenable
  override then<TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    const onAwait = this.#onAwait;
    this.#onAwait = null;
    onAwait?.();
    return super.then(onfulfilled, onrejected);
  }
}

/**
 * A shell's hole for a call whose promise may go unawaited, like a `fetch()`
 * fired and forgotten. Like Next.js's untracked hanging promise for a
 * prerendered `fetch()` (server/lib/patch-fetch.ts), it marks the shell's
 * dynamic boundary only once the call's promise is awaited, so an ignored call
 * leaves no hole.
 */
export type PprFallbackShellAwaitedHole = {
  /** The hole's hanging promise. */
  create<T>(expression: string): Promise<T>;
  /** The call's promise, which marks the boundary of a hole it creates once awaited. */
  track<T>(promise: Promise<T>): Promise<T>;
};

export function createPprFallbackShellAwaitedHole(): PprFallbackShellAwaitedHole | null {
  const state = getPprFallbackShellState();
  if (state === null) return null;
  let isAwaited = false;
  let isCreated = false;
  let isMarked = false;
  const mark = () => {
    if (isMarked || !isAwaited || !isCreated) return;
    isMarked = true;
    markPprFallbackShellDynamicBoundaryForState(state);
    if (state.phase === "final") {
      scheduleAbortIfReady(state);
    }
  };
  return {
    create<T>(expression: string) {
      isCreated = true;
      mark();
      return makeHangingPromise<T>(state.abortController.signal, state.routePattern, expression);
    },
    track<T>(promise: Promise<T>) {
      return AwaitTrackingPromise.track(promise, () => {
        isAwaited = true;
        mark();
      });
    },
  };
}

export function createPprFallbackShellSuspensePromise<T>(expression: string): Promise<T> | null {
  const state = getPprFallbackShellState();
  if (state === null) return null;
  return createPprFallbackShellSuspensePromiseForState<T>(state, expression);
}

/**
 * The hole a request-data API (`cookies()`, `headers()`, a private cache)
 * leaves in a shell, or null when it renders: outside a shell, and in a runtime
 * prefetch, which renders the request's data.
 */
export function createPprFallbackShellRequestDataSuspensePromise<T>(
  expression: string,
): Promise<T> | null {
  const state = getPprFallbackShellState();
  if (state === null || state.isRuntimePrefetch) return null;
  state.hasRuntimeDataAccess = true;
  return createPprFallbackShellSuspensePromiseForState<T>(state, expression);
}

export function waitForPprFallbackShellCacheReady(state: PprFallbackShellState): Promise<void> {
  if (state.phase !== "warmup") {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    state.cacheReadyResolvers.push(resolve);
    scheduleCacheReadyIfSettled(state);
  });
}

/**
 * Resolves once none of the shell's cache reads is pending, in either phase:
 * a staged render waits for them before it advances a stage, so a slow fill
 * is counted in the stage that started it.
 */
export function waitForPprFallbackShellCacheTasks(state: PprFallbackShellState): Promise<void> {
  if (state.pendingCacheTasks === 0) return Promise.resolve();
  return new Promise((resolve) => {
    state.cacheReadyResolvers.push(resolve);
    scheduleCacheReadyIfSettled(state);
  });
}

/**
 * A runtime prefetch's render ended before its stages did (sync IO, a failed
 * stage): its result is partial, as Next.js's `onUnexpectedAbort` marks it
 * (app-render.tsx:1888-1903), and the shell ends its holes.
 */
export function markPprFallbackShellUnexpectedAbort(state: PprFallbackShellState): void {
  state.hasDynamicBoundary = true;
  scheduleAbortIfReady(state);
}

export function preparePprFallbackShellFinalRender(state: PprFallbackShellState): void {
  cancelPendingCacheReady(state);
  if (state.pendingAbortCleanup !== null) {
    state.pendingAbortCleanup();
    state.pendingAbortCleanup = null;
  }
  state.abortController = new AbortController();
  state.reactAbortController = new AbortController();
  // Bump the epoch so any warmup cache task still in flight no longer
  // decrements the reset counter when it settles.
  state.cacheEpoch++;
  state.cacheReadyResolvers.length = 0;
  state.hasDynamicBoundary = false;
  state.hasPlaceholderParamCache = false;
  state.hasRuntimeDataAccess = false;
  state.hasUrlDataAccess = false;
  state.isFinalRenderStarted = false;
  state.isAbortScheduled = false;
  state.pendingCacheTasks = 0;
  state.pendingTaskCutoff = null;
  state.phase = "final";
}

export function beginPprFallbackShellFinalRender(state: PprFallbackShellState): void {
  if (state.phase !== "final") return;
  state.isFinalRenderStarted = true;
  scheduleAbortIfReady(state);
}

/**
 * The final render's task boundary, as Next.js's final prerender: once its
 * render stages ran (staged-rendering.ts), whatever the render still waits on
 * is a hole and the render is aborted. `isComplete` tells whether it finished.
 *
 * Next.js's cache reads resolve before that boundary, from the resume data
 * cache the warmup filled. vinext's can take tasks, so while any is pending
 * the check waits for them to settle, and runs then.
 */
export function cutOffPprFallbackShellFinalRender(
  state: PprFallbackShellState,
  isComplete: () => boolean,
): void {
  if (state.phase !== "final" || state.reactAbortController.signal.aborted) return;
  if (isComplete()) return;
  if (state.pendingCacheTasks > 0 || state.pendingCacheReadyCleanup !== null) {
    state.pendingTaskCutoff = isComplete;
    return;
  }
  markPprFallbackShellDynamicBoundaryForState(state);
  scheduleAbortIfReady(state);
}

export function isPprFallbackShellAbortError(error: unknown): boolean {
  if (
    typeof DOMException !== "undefined" &&
    error instanceof DOMException &&
    error.name === "AbortError"
  ) {
    return true;
  }
  return error instanceof Error && error.name === "HangingPromiseRejectionError";
}
