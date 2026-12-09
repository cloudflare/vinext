/**
 * The render stages of a Cache Components render, and the controller that
 * advances a render through them.
 *
 * One controller drives both the build's final prerender (which advances
 * through the static stages in sequential tasks and aborts after `Static`) and
 * a staged navigation render (which advances up to `Dynamic`). Request APIs
 * and caches wait on a stage with `delayUntilStage` / `waitForStage`; sync IO
 * (`Date.now()`, `Math.random()`, crypto) interrupts the current stage through
 * `syncInterruptCurrentStageWithReason` (see sync-io.ts).
 *
 * The controller lives on the work unit store, as Next.js's
 * `prerenderStore.stagedRendering` / `requestStore.stagedRendering`.
 *
 * Ported from Next.js: packages/next/src/server/app-render/staged-rendering.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/app-render/staged-rendering.ts
 * plus the stage byte and chunk accounting of app-render.tsx
 * (`createStageChunksAccumulator`, `collectStageChunk`,
 * `countShellAndStaticStageBytes`) and `RENDER_STAGES_BY_DATA_KIND` from
 * dynamic-rendering-utils.ts.
 */

export class InvariantError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(
      `Invariant: ${message.endsWith(".") ? message : message + "."} This is a bug in vinext.`,
      options,
    );
    this.name = "InvariantError";
  }
}

export enum RenderStage {
  Before = 1,
  //
  ShellStatic = 10,
  /** Discrimination-only stage: `prefetch()` in validation renders (static) */
  PrefetchStatic_prefetchApi = 11,
  PrefetchStatic = 12,
  NavigationStatic = 13,
  Static = 14,
  //
  ShellRuntime = 20,
  /** Discrimination-only stage: `prefetch()` in validation renders (runtime) */
  PrefetchRuntime_prefetchApi = 21,
  PrefetchRuntime = 22,
  NavigationRuntime = 23,
  //
  Dynamic = 30,
  Abandoned = 40,
}

export type AdvanceableRenderStage = Exclude<
  RenderStage,
  RenderStage.Before | RenderStage.Abandoned
>;

export const RENDER_STAGE_ADVANCE_ORDER: AdvanceableRenderStage[] = [
  RenderStage.ShellStatic,
  RenderStage.PrefetchStatic_prefetchApi,
  RenderStage.PrefetchStatic,
  RenderStage.NavigationStatic,
  RenderStage.Static,
  //
  RenderStage.ShellRuntime,
  RenderStage.PrefetchRuntime_prefetchApi,
  RenderStage.PrefetchRuntime,
  RenderStage.NavigationRuntime,
  //
  RenderStage.Dynamic,
];

export function getNextStage(
  stage: Exclude<AdvanceableRenderStage, RenderStage.Dynamic>,
): AdvanceableRenderStage {
  return RENDER_STAGE_ADVANCE_ORDER[RENDER_STAGE_ADVANCE_ORDER.indexOf(stage) + 1];
}

export function isAdvanceableRenderStage(stage: RenderStage): stage is AdvanceableRenderStage {
  return RenderStage.Before < stage && stage <= RenderStage.Dynamic;
}

/** The stage each kind of request data resolves in (dynamic-rendering-utils.ts). */
export const RENDER_STAGES_BY_DATA_KIND = {
  sessionData: RenderStage.ShellRuntime as const,
  /**
   * Statically-prerenderable URL data, like static `params`. It may need to be
   * pushed to a runtime stage in a runtime prerender, but it's semantically
   * distinct from `runtimeUrlData` like `searchParams`, which is always
   * excluded from static prerenders.
   */
  staticUrlData: {
    prefetchApi: {
      static: RenderStage.PrefetchStatic_prefetchApi as const,
      runtime: RenderStage.PrefetchRuntime_prefetchApi as const,
    },
    static: RenderStage.PrefetchStatic as const,
    runtime: RenderStage.PrefetchRuntime as const,
  },
  /** URL data that is never statically-prerenderable, like `searchParams`. */
  runtimeUrlData: RenderStage.PrefetchRuntime as const,
};

export enum SyncIOMode {
  /** Sync IO does not error in any stage. */
  Untracked = 1,
  /** Before `partialPrefetching`: Sync IO errors in static stages, and is allowed otherwise. */
  AllowedInRuntimeOrDynamic = 2,
  /** After `partialPrefetching`: Sync IO errors in all stages other than dynamic. */
  AllowedInDynamic = 3,
}

type StageTrigger = {
  state: "pending" | "triggered" | "cancelled";
  triggeredAt: number | null;
  promise: Promise<void>;
  _listeners: Array<() => void>;
  _resolvePromise: () => void;
  _rejectPromise: (reason: unknown) => void;
};

function ignoreReject(): void {}

export class StagedRenderingController {
  private abortSignal: AbortSignal | null;
  private abandonController: AbortController | null;
  private syncIOMode: SyncIOMode;
  public readonly finalStage: AdvanceableRenderStage | null;

  currentStage: RenderStage = RenderStage.Before;

  syncInterruptReason: Error | null = null;

  triggers: Record<AdvanceableRenderStage, StageTrigger> = createAdvanceableStageTriggers();

  constructor({
    abortSignal,
    abandonController,
    syncIO,
    finalStage,
  }: {
    abortSignal: AbortSignal | null;
    abandonController: AbortController | null;
    syncIO: SyncIOMode;
    finalStage: AdvanceableRenderStage | null;
  }) {
    this.abortSignal = abortSignal;
    this.abandonController = abandonController;
    this.syncIOMode = syncIO;
    this.finalStage = finalStage;

    if (abortSignal) {
      abortSignal.addEventListener(
        "abort",
        () => {
          // Reject every stage promise that hasn't resolved yet.
          // `cancelStageTrigger` is a no-op for a trigger that already fired.
          const { reason } = abortSignal;
          for (const trigger of Object.values(this.triggers)) {
            cancelStageTrigger(trigger, reason);
          }
        },
        { once: true },
      );
    }

    if (abandonController) {
      abandonController.signal.addEventListener(
        "abort",
        () => {
          this.abandonRender();
        },
        { once: true },
      );
    }
  }

  /**
   * Schedules a callback that runs synchronously when the controller advances
   * to `stage` or past it, before any promise for that stage resolves. If the
   * controller is already past `stage`, the callback runs immediately.
   */
  onStage(stage: AdvanceableRenderStage, callback: () => void): void {
    addSyncTriggerListener(this.triggers[stage], callback);
  }

  shouldTrackSyncInterrupt(): boolean {
    const { syncIOMode, currentStage } = this;
    switch (syncIOMode) {
      case SyncIOMode.Untracked:
        return false;
      case SyncIOMode.AllowedInRuntimeOrDynamic:
        // Legacy: track sync IO only in static stages, not before the render
        // or in runtime/dynamic stages.
        return currentStage > RenderStage.Before && currentStage <= RenderStage.Static;
      case SyncIOMode.AllowedInDynamic:
        // Track sync IO in every cacheable stage: all but before the render
        // and the dynamic stage.
        return currentStage > RenderStage.Before && currentStage < RenderStage.Dynamic;
    }
  }

  /** Only call this when `shouldTrackSyncInterrupt()` returned true. */
  syncInterruptCurrentStageWithReason(reason: Error): void {
    const { currentStage } = this;
    if (
      currentStage === RenderStage.Before ||
      currentStage === RenderStage.Dynamic ||
      currentStage === RenderStage.Abandoned
    ) {
      // Not interruptible. Defensive no-op.
      return;
    }

    // Sync IO in an abandonable render abandons it. The abandon listener
    // advances through the stages so caches fill before marking it Abandoned.
    if (this.abandonController) {
      this.abandonController.abort();
      return;
    }

    if (this.abortSignal) {
      // An abortable render captures the reason and stops advancing, without
      // releasing more promises. The caller is expected to abort the signal.
      this.syncInterruptReason = reason;
      this.currentStage = RenderStage.Abandoned;
      return;
    }

    // A render that can be neither abandoned nor aborted advances to Dynamic
    // and keeps the reason.
    this.syncInterruptReason = reason;
    this.advanceStage(RenderStage.Dynamic);
  }

  getSyncInterruptReason(): Error | null {
    return this.syncInterruptReason;
  }

  getStageEndTime(stage: Exclude<AdvanceableRenderStage, RenderStage.Dynamic>): number {
    return this.triggers[getNextStage(stage)].triggeredAt ?? Infinity;
  }

  private abandonRender(): void {
    // Only the initial render of a staged render is abandonable: on a cache
    // miss, or on sync IO. Another render follows, so only the stages before
    // Dynamic are released; releasing Dynamic would waste uncached IO.
    const { currentStage } = this;

    if (currentStage === RenderStage.Before) {
      throw new InvariantError("A render that hasn't started yet cannot be abandoned");
    }
    if (currentStage === RenderStage.Dynamic || currentStage === RenderStage.Abandoned) {
      // Never triggered in these. Defensive no-op.
      return;
    }

    const nextStageIx = RENDER_STAGE_ADVANCE_ORDER.indexOf(currentStage) + 1;
    const dynamicStageIx = RENDER_STAGE_ADVANCE_ORDER.indexOf(RenderStage.Dynamic);
    for (let i = nextStageIx; i < dynamicStageIx; i++) {
      this.resolveStage(RENDER_STAGE_ADVANCE_ORDER[i]);
    }

    this.currentStage = RenderStage.Abandoned;
  }

  advanceStage(targetStage: AdvanceableRenderStage): void {
    if (this.finalStage !== null && targetStage > this.finalStage) {
      throw new InvariantError(
        `Attempted to advance to stage ${RenderStage[targetStage]} but the render is limited to ${RenderStage[this.finalStage]}`,
      );
    }
    const { currentStage } = this;

    if (currentStage === RenderStage.Dynamic || currentStage === RenderStage.Abandoned) {
      // Terminal stages, nowhere left to advance.
      return;
    }

    if (targetStage <= currentStage) {
      return;
    }

    this.currentStage = targetStage;

    // Resolve every stage between the current one and the target.
    const nextStageIx =
      currentStage === RenderStage.Before
        ? 0
        : RENDER_STAGE_ADVANCE_ORDER.indexOf(currentStage) + 1;
    const targetStageIx = RENDER_STAGE_ADVANCE_ORDER.indexOf(targetStage);
    for (let i = nextStageIx; i <= targetStageIx; i++) {
      this.resolveStage(RENDER_STAGE_ADVANCE_ORDER[i]);
    }
  }

  private resolveStage(stage: AdvanceableRenderStage): void {
    fireStageTrigger(this.triggers[stage]);
  }

  waitForStage(stage: AdvanceableRenderStage): Promise<void> {
    return this.triggers[stage].promise;
  }

  delayUntilStage<T>(
    stage: AdvanceableRenderStage,
    displayName: string | undefined,
    resolvedValue: T,
  ): Promise<T> {
    const stagePromise = this.triggers[stage].promise;
    // As Next.js's dev path, name the promise so React DevTools shows the API
    // as what the component suspended on, not the stage's timer.
    const promise = new Promise<T>((resolve, reject) => {
      stagePromise.then(() => resolve(resolvedValue), reject);
    });
    if (displayName !== undefined) {
      (promise as Promise<T> & { displayName?: string }).displayName = displayName;
    }
    // Like a hanging promise, this rejects when the signal aborts a render
    // that won't reach the stage; that isn't an unhandled rejection.
    if (this.abortSignal) {
      promise.catch(ignoreReject);
    }
    return promise;
  }
}

function createAdvanceableStageTriggers(): Record<AdvanceableRenderStage, StageTrigger> {
  const triggers: Partial<Record<AdvanceableRenderStage, StageTrigger>> = {};
  for (const stage of RENDER_STAGE_ADVANCE_ORDER) {
    triggers[stage] = createStageTrigger();
  }
  return triggers as Record<AdvanceableRenderStage, StageTrigger>;
}

function addSyncTriggerListener(trigger: StageTrigger, listener: () => void): void {
  if (trigger.state === "pending") {
    trigger._listeners.push(listener);
  } else {
    listener();
  }
}

function createStageTrigger(): StageTrigger {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {
    state: "pending",
    triggeredAt: null,
    promise,
    _listeners: [],
    _resolvePromise: resolve,
    _rejectPromise: reject,
  };
}

function fireStageTrigger(trigger: StageTrigger): void {
  if (trigger.state !== "pending") return;
  trigger.state = "triggered";
  trigger.triggeredAt = performance.now() + performance.timeOrigin;
  try {
    const { _listeners: listeners } = trigger;
    for (let i = 0; i < listeners.length; i++) {
      listeners[i]();
    }
    listeners.length = 0;
  } finally {
    trigger._resolvePromise();
  }
}

function cancelStageTrigger(trigger: StageTrigger, reason: unknown): void {
  if (trigger.state !== "pending") return;
  trigger.state = "cancelled";
  // Not triggered, so no `triggeredAt`. The listeners won't fire.
  trigger._listeners.length = 0;
  // Nobody may be awaiting it.
  trigger.promise.catch(ignoreReject);
  trigger._rejectPromise(reason);
}

// ── Stage chunk and byte accounting (app-render.tsx) ───────────────────────

/** Each stage's chunks: stage N+1 holds all of stages 1..N's too. */
export type AccumulatedStreamChunks = Record<AdvanceableRenderStage, Uint8Array[]>;

export function createStageChunksAccumulator(): AccumulatedStreamChunks {
  const result: Partial<AccumulatedStreamChunks> = {};
  for (const stage of RENDER_STAGE_ADVANCE_ORDER) {
    result[stage] = [];
  }
  return result as AccumulatedStreamChunks;
}

export function collectStageChunk(
  accumulator: AccumulatedStreamChunks,
  currentStage: RenderStage,
  value: Uint8Array,
): void {
  if (currentStage === RenderStage.Before) {
    throw new InvariantError("Unexpected stream chunk while in Before stage");
  }
  // Add the chunk to the current stage and every stage after it. Starting at
  // the end avoids finding the current stage in the order first.
  for (let i = RENDER_STAGE_ADVANCE_ORDER.length - 1; i >= 0; i--) {
    const stage = RENDER_STAGE_ADVANCE_ORDER[i];
    if (stage < currentStage) break;
    accumulator[stage].push(value);
  }
}

/** Each stage's byte length: stage N+1 counts all of stages 1..N's too. */
export type StageByteLengths = Record<AdvanceableRenderStage, number>;

export function createStageByteLengths(): StageByteLengths {
  const result: Partial<StageByteLengths> = {};
  for (const stage of RENDER_STAGE_ADVANCE_ORDER) {
    result[stage] = 0;
  }
  return result as StageByteLengths;
}

export function increaseChunkByteLengths(
  byteLengths: StageByteLengths,
  currentStage: RenderStage,
  length: number,
): void {
  if (!isAdvanceableRenderStage(currentStage)) return;
  for (let i = RENDER_STAGE_ADVANCE_ORDER.length - 1; i >= 0; i--) {
    const stage = RENDER_STAGE_ADVANCE_ORDER[i];
    if (stage < currentStage) break;
    byteLengths[stage] += length;
  }
}

/**
 * Counts the bytes a Flight stream emits in each stage up to `Static`, and
 * stops reading when the controller advances past it (Next.js's
 * `countShellAndStaticStageBytes`, for a web stream: the caller passes a tee'd
 * branch, which this cancels at the switch).
 */
export async function countShellAndStaticStageBytes(
  stream: ReadableStream<Uint8Array>,
  stageController: StagedRenderingController,
): Promise<Pick<StageByteLengths, RenderStage.ShellStatic | RenderStage.Static>> {
  const byteLengths = createStageByteLengths();
  const reader = stream.getReader();
  let cancelled = false;
  stageController.onStage(getNextStage(RenderStage.Static), () => {
    cancelled = true;
    reader.cancel().catch(ignoreReject);
  });
  try {
    while (!cancelled) {
      const { done, value } = await reader.read();
      if (done || cancelled) break;
      increaseChunkByteLengths(byteLengths, stageController.currentStage, value.byteLength);
    }
  } catch (error) {
    if (!cancelled) throw error;
  } finally {
    reader.releaseLock();
  }
  return byteLengths;
}
