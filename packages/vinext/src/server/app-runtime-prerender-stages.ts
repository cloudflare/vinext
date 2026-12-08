/**
 * A runtime prefetch's render, staged as Next.js's final runtime prerender
 * stages it, on the shared stage controller (shims/internal/staged-rendering).
 *
 * The render advances one stage per task: the static stages, then
 * `ShellRuntime`, where cookies() and headers() resolve, then
 * `PrefetchRuntime`, where params and search params resolve. The bytes Flight
 * writes in each stage tell the client two things, which the payload carries
 * as promises Flight sends once known:
 *
 * - `w`: whether session data unblocked content in the shell (the
 *   `ShellRuntime` stage wrote more than the static ones), so the shell is the
 *   requester's own;
 * - `a`: where the session shell ends in the response, or null when the link's
 *   data added nothing after it, so the whole response is the shell. Only a
 *   prefetch that renders past the shell has one.
 *
 * vinext's fallback-shell state still owns the render's end: it aborts once the
 * render's caches settle around its holes. It waits for the last stage
 * (`PprFallbackShellState.stagedRendering`), as Next.js aborts in the task
 * after it, so nothing resolved by a stage is cut off.
 *
 * Ported from Next.js 16.4.6: packages/next/src/server/app-render/app-render.tsx
 * (`generateRuntimePrefetchResult` 1492-1594, `finalRuntimeServerPrerender`
 * 1782-2043, `getFinalStageForRuntimePrerenderMode` 2045-2056,
 * `collectPrerenderChunk` for the chunks after the abort).
 */
import {
  RenderStage,
  StagedRenderingController,
  SyncIOMode,
  createStageByteLengths,
  increaseChunkByteLengths,
  type AdvanceableRenderStage,
} from "vinext/shims/internal/staged-rendering";
import { createAtomicTimerGroup } from "vinext/shims/internal/sequential-tasks";
import {
  workUnitAsyncStorage,
  type PrerenderStore,
} from "vinext/shims/internal/work-unit-async-storage";
import type { PprFallbackShellPrefetchStage } from "vinext/shims/ppr-fallback-shell";

/**
 * - `session-shell-only`: an App Shell (`Next-Router-Prefetch: 3`), which ends
 *   at `ShellRuntime`.
 * - `rewindable-session-shell`: a runtime prefetch (`2`), which ends at
 *   `PrefetchRuntime` and tells where its shell ends.
 * - `navigation`: a prefetch through the navigation stage
 *   (`<Link prefetch="navigation">`), which ends at `NavigationRuntime`.
 */
export type RuntimePrerenderMode = "session-shell-only" | "rewindable-session-shell" | "navigation";

/** The mode of a runtime prefetch that renders to `stage`. */
export function getRuntimePrerenderMode(stage: PprFallbackShellPrefetchStage): RuntimePrerenderMode {
  switch (stage) {
    case "shell":
      return "session-shell-only";
    case "prefetch":
      return "rewindable-session-shell";
    case "navigation":
      return "navigation";
    default:
      stage satisfies never;
      return "rewindable-session-shell";
  }
}

/** app-render.tsx:2045-2056. */
export function getFinalStageForRuntimePrerenderMode(
  mode: RuntimePrerenderMode,
): AdvanceableRenderStage {
  switch (mode) {
    case "session-shell-only":
      return RenderStage.ShellRuntime;
    case "rewindable-session-shell":
      return RenderStage.PrefetchRuntime;
    case "navigation":
      return RenderStage.NavigationRuntime;
    default:
      mode satisfies never;
      return RenderStage.PrefetchRuntime;
  }
}

export type RuntimePrerenderStages = {
  controller: StagedRenderingController;
  finalStage: AdvanceableRenderStage;
  /** Next.js's `w`. */
  shellUsedSessionData: Promise<boolean>;
  /** Next.js's `a`; absent for an App Shell, as Next.js sends none. */
  shellByteLength: Promise<number | null> | undefined;
  /**
   * Run the Flight render in the stages, in a `prerender-runtime` work unit
   * holding the controller, so request APIs resolve in their stage. The stream
   * holds what the render wrote before `abortSignal` aborted it: the rows React
   * writes for the aborted holes are left out, so they stay holes.
   */
  render(renderFlight: () => ReadableStream<Uint8Array>): ReadableStream<Uint8Array>;
};

/**
 * The render's pending cache fills. A stage is only released once none is
 * pending, so a fill slower than a task is counted in the stage that started
 * it: Next.js's final runtime prerender reads every cache from the resume data
 * cache its prospective render filled (app-render.tsx:1533-1538, settled by
 * `cacheSignal.cacheReady()`), so its fills resolve within their stage's task.
 */
export type RuntimePrerenderCacheTasks = {
  hasPending(): boolean;
  waitForSettled(): Promise<void>;
};

/**
 * Run `steps` one per task, as `runInSequentialTasks` does, except that a step
 * found with cache fills pending waits for them, then the rest run as a new
 * group. Once the render is aborted, nothing waits.
 */
export function runStagesAfterCacheFills(
  steps: Array<() => void>,
  cacheTasks: RuntimePrerenderCacheTasks | null,
  abortSignal: AbortSignal | null,
): Promise<void> {
  const isAborted = () => abortSignal?.aborted === true;
  const whenAborted = () =>
    new Promise<void>((resolve) => {
      if (!abortSignal) return;
      if (abortSignal.aborted) resolve();
      else abortSignal.addEventListener("abort", () => resolve(), { once: true });
    });
  return new Promise((resolve, reject) => {
    let next = 0;
    const scheduleRest = () => {
      const schedule = createAtomicTimerGroup();
      const ids: Array<ReturnType<typeof setTimeout>> = [];
      let isPaused = false;
      for (let index = next; index < steps.length; index++) {
        ids.push(
          schedule(() => {
            if (isPaused) return;
            // The first step starts the render; it has nothing to wait for.
            if (index > 0 && cacheTasks?.hasPending() && !isAborted()) {
              isPaused = true;
              for (const id of ids) clearTimeout(id);
              next = index;
              // An abort (the shell gave up on its caches) ends the wait: the
              // remaining steps then only settle `w` and `a`.
              Promise.race([cacheTasks.waitForSettled(), whenAborted()]).then(scheduleRest, reject);
              return;
            }
            try {
              steps[index]!();
            } catch (error) {
              isPaused = true;
              for (const id of ids) clearTimeout(id);
              reject(error);
              return;
            }
            next = index + 1;
            if (next === steps.length) resolve();
          }),
        );
      }
    };
    if (steps.length === 0) resolve();
    else scheduleRest();
  });
}

export function createRuntimePrerenderStages(
  mode: RuntimePrerenderMode,
  abortSignal: AbortSignal | null,
  cacheTasks: RuntimePrerenderCacheTasks | null = null,
  /**
   * Runs in its own task after the last stage, before the abort, as Next.js
   * finishes its stale time and vary params accumulators there
   * (app-render.tsx:1997-2003, v16.4.6): Flight has flushed what the stages
   * resolved, and what it reads still reaches the payload.
   */
  finishAccumulating: (() => void) | null = null,
): RuntimePrerenderStages {
  const finalStage = getFinalStageForRuntimePrerenderMode(mode);
  const controller = new StagedRenderingController({
    abortSignal,
    abandonController: null,
    // A runtime prerender never allows sync IO before Dynamic
    // (app-render.tsx:1807-1816).
    syncIO: SyncIOMode.AllowedInDynamic,
    finalStage,
  });
  const byteLengths = createStageByteLengths();

  let resolveSessionData!: (value: boolean) => void;
  const shellUsedSessionData = new Promise<boolean>((resolve) => {
    resolveSessionData = resolve;
  });
  let resolveShellByteLength: ((value: number | null) => void) | null = null;
  const shellByteLength =
    mode === "session-shell-only"
      ? undefined
      : new Promise<number | null>((resolve) => {
          resolveShellByteLength = resolve;
        });
  // Nothing measured, such as a render that failed before its stages ran:
  // nothing is known to be session-dependent, and no shell boundary is known.
  const settleUnmeasured = () => {
    resolveSessionData(false);
    resolveShellByteLength?.(null);
  };

  const isAborted = () => abortSignal?.aborted === true;
  // `checkUnexpectedAbort` (app-render.tsx:1874-1886): once the render is
  // aborted, no later stage is released.
  const advance = (stage: AdvanceableRenderStage) => {
    if (isAborted() || stage > finalStage) return;
    controller.advanceStage(stage);
  };

  return {
    controller,
    finalStage,
    shellUsedSessionData,
    shellByteLength,
    render(renderFlight) {
      const parentStore = workUnitAsyncStorage.getStore();
      const store: PrerenderStore =
        parentStore?.type === "prerender-runtime"
          ? { ...parentStore, stagedRendering: controller }
          : {
              type: "prerender-runtime",
              renderSignal: abortSignal ?? new AbortController().signal,
              stagedRendering: controller,
            };
      let output!: ReadableStreamDefaultController<Uint8Array>;
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        output.close();
      };
      abortSignal?.addEventListener("abort", close, { once: true });

      const pump = async (stream: ReadableStream<Uint8Array>) => {
        const reader = stream.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            // `collectPrerenderChunk`: what comes after the abort is the
            // aborted holes' error rows, which must not reach the client.
            if (isAborted() || closed) continue;
            increaseChunkByteLengths(byteLengths, controller.currentStage, value.byteLength);
            output.enqueue(value);
          }
          close();
        } catch (error) {
          if (closed || isAborted()) {
            close();
          } else {
            closed = true;
            output.error(error);
          }
        } finally {
          reader.releaseLock();
        }
      };

      const sequence = runStagesAfterCacheFills(
        [
        () => {
          controller.advanceStage(RenderStage.ShellStatic);
          const stream = workUnitAsyncStorage.run(store, renderFlight);
          void pump(stream);
        },
        // PrefetchStatic_prefetchApi folds into PrefetchStatic.
        () => advance(RenderStage.PrefetchStatic),
        () => advance(RenderStage.NavigationStatic),
        () => advance(RenderStage.Static),
        () => advance(RenderStage.ShellRuntime),
        // PrefetchRuntime_prefetchApi folds into PrefetchRuntime.
        () => advance(RenderStage.PrefetchRuntime),
        () => {
          // app-render.tsx:1966-1988.
          resolveSessionData(
            byteLengths[RenderStage.ShellRuntime] > byteLengths[RenderStage.Static],
          );
          resolveShellByteLength?.(
            byteLengths[RenderStage.PrefetchRuntime] > byteLengths[RenderStage.ShellRuntime]
              ? byteLengths[RenderStage.ShellRuntime]
              : null,
          );
        },
        () => advance(RenderStage.NavigationRuntime),
        ...(finishAccumulating ? [finishAccumulating] : []),
        ],
        cacheTasks,
        abortSignal,
      );
      sequence.catch(settleUnmeasured);

      return new ReadableStream<Uint8Array>({
        start(streamController) {
          output = streamController;
        },
        cancel() {
          closed = true;
        },
      });
    },
  };
}
