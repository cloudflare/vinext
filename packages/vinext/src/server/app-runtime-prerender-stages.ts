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
import { installSyncIOTracking } from "vinext/shims/internal/sync-io";
import {
  FlightWorkQueue,
  isFlightSchedulerPatched,
  runWithFlightWorkQueue,
} from "vinext/shims/internal/flight-scheduler";
import { anyAbortSignal } from "../utils/any-abort-signal.js";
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
export function getRuntimePrerenderMode(
  stage: PprFallbackShellPrefetchStage,
): RuntimePrerenderMode {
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
   * Settles once every step ran or the render ended before them. Never
   * rejects. The shell's abort waits for it (ppr-fallback-shell.ts).
   */
  done: Promise<void>;
  /**
   * Run the Flight render in the stages, in a `prerender-runtime` work unit
   * holding the controller, so request APIs resolve in their stage. The stream
   * holds what the render wrote before `abortSignal` aborted it: the rows React
   * writes for the aborted holes are left out, so they stay holes.
   */
  render(
    renderFlight: (signal: AbortSignal) => ReadableStream<Uint8Array>,
  ): ReadableStream<Uint8Array>;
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

export type StageStep = {
  run: () => void;
  /**
   * Whether the step runs after an unexpected abort. Next.js skips every step
   * but the accumulators' (`checkUnexpectedAbort`, app-render.tsx:1874-2018).
   */
  runsAfterAbort?: boolean;
};

/**
 * The fallback for a Flight build vinext:flight-scheduler didn't rewrite
 * (React loaded outside vinext's pipeline, as unit tests do): consecutive
 * empty tasks after which Flight is taken to have written what a stage
 * released. The rule rests on the FIFO order of zero-delay timers:
 *
 * - Flight's edge build (react-server-dom-webpack-server.edge.production.js,
 *   19.3.1) pings a task whose data resolved with `setTimeout(performWork, 0)`
 *   (`pingTask`, line 1317), and `performWork` flushes what it completed
 *   synchronously (line 2236). One React round is one timer, queued behind
 *   whatever was queued before the release's microtasks ran.
 * - A round can write nothing and ping again (an async component awaiting
 *   promises that resolve within microtasks), so one empty task doesn't prove
 *   Flight is done; a run of them does in practice, hence the count.
 *
 * It's a bound, not an observation: the ping's timer is an anonymous closure
 * on the global `setTimeout`, indistinguishable from a user's zero-delay
 * timer. A rewritten build makes it observable instead: both calls go
 * through the FlightWorkQueue the steps run in (flight-scheduler.ts), and the
 * stage drains it exactly.
 */
const FLIGHT_QUIET_TASKS = 4;
/** An upper bound on the tasks a stage waits for Flight to go quiet. */
const FLIGHT_SETTLE_MAX_TASKS = 200;

function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Run `steps` in order, one per task, as Next.js's `runInSequentialTasks`
 * (app-render.tsx:1913-2043), and let each stage's output reach the stream
 * before the next stage starts:
 *
 * - Next.js's Flight (its Node build) flushes on `setImmediate`, which
 *   Next.js's fast-immediate queue drains inside the stage's task, so the
 *   bytes it collects for a stage are the ones that stage released (see its
 *   comment before `finishAccumulatingVaryParams`, app-render.tsx:1997-2000).
 *   vinext's Flight (the edge build in dev and on workerd) pings and flushes
 *   on `setTimeout(0)`, after the task. The steps run in a FlightWorkQueue,
 *   so the render a step starts schedules into it, and before the next step
 *   the stage drains it: React's pinged work and flushes run, and the ones
 *   they queue, until none is left (FLIGHT_QUIET_TASKS for an unrewritten
 *   build). The drain only waits on microtasks, so after the first step the
 *   steps share one task, as a single-task timer group runs them
 *   (sequential-tasks.ts): a user's timer or I/O started in a stage lands
 *   after the last one, as in Next.js's timers phase.
 * - A pending cache fill is waited for too, for the same reason
 *   (RuntimePrerenderCacheTasks).
 *
 * Once `signal` aborts, only `runsAfterAbort` steps run and nothing waits;
 * once `waitSignal` does, nothing waits. A step that throws rejects the run.
 */
export async function runStagesSettlingOutput(
  steps: StageStep[],
  options: {
    cacheTasks: RuntimePrerenderCacheTasks | null;
    signal: AbortSignal;
    waitSignal: AbortSignal;
    bytesWritten: () => number;
  },
): Promise<void> {
  const { cacheTasks, signal, waitSignal, bytesWritten } = options;
  const whenAborted = new Promise<void>((resolve) => {
    if (waitSignal.aborted) resolve();
    else waitSignal.addEventListener("abort", () => resolve(), { once: true });
  });
  const flightWork = new FlightWorkQueue();
  const settleExactly = async () => {
    while (!waitSignal.aborted) {
      await flightWork.drain();
      if (!cacheTasks?.hasPending()) return;
      // A fill's I/O takes as long as it takes; the shell's own cache
      // timeout and its abort end it. What it resolves pings Flight again.
      await Promise.race([cacheTasks.waitForSettled(), whenAborted]);
    }
  };
  const settle = async () => {
    if (isFlightSchedulerPatched()) return settleExactly();
    let quietTasks = 0;
    for (let task = 0; task < FLIGHT_SETTLE_MAX_TASKS && !waitSignal.aborted; task++) {
      if (cacheTasks?.hasPending()) {
        // A fill's I/O takes as long as it takes; the shell's own cache
        // timeout and its abort end it.
        await Promise.race([cacheTasks.waitForSettled(), whenAborted]);
        quietTasks = 0;
        continue;
      }
      const before = bytesWritten();
      await nextTask();
      if (bytesWritten() !== before) quietTasks = 0;
      else if (++quietTasks >= FLIGHT_QUIET_TASKS) return;
    }
  };

  for (let index = 0; index < steps.length; index++) {
    const step = steps[index]!;
    if (index > 0) await settle();
    else await nextTask();
    if (signal.aborted && !step.runsAfterAbort) continue;
    runWithFlightWorkQueue(flightWork, step.run);
  }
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
  /**
   * Called once when the render ends before its stages did: sync IO or a
   * failed stage. Next.js's `onUnexpectedAbort` marks the result partial
   * (app-render.tsx:1888-1903).
   */
  onUnexpectedAbort: ((reason: unknown) => void) | null = null,
): RuntimePrerenderStages {
  const finalStage = getFinalStageForRuntimePrerenderMode(mode);
  // Next.js's `finalServerController`: sync IO and a failed stage abort the
  // render through it, along with the shell's own abort.
  const renderController = new AbortController();
  const renderSignal = abortSignal
    ? anyAbortSignal(abortSignal, renderController.signal)
    : renderController.signal;
  const controller = new StagedRenderingController({
    abortSignal: renderSignal,
    abandonController: null,
    // A runtime prerender never allows sync IO before Dynamic
    // (app-render.tsx:1807-1816).
    syncIO: SyncIOMode.AllowedInDynamic,
    finalStage,
  });
  const byteLengths = createStageByteLengths();
  let bytesWritten = 0;

  // Like Next.js's deferreds, `w` and `a` resolve only from their step. A
  // render that aborted before it never resolves them, so the client never
  // reads an unmeasured shell as one without session data.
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

  let syncIOError: Error | null = null;
  let didHandleUnexpectedAbort = false;
  // `checkUnexpectedAbort` (app-render.tsx:1874-1903): the render aborted
  // before the shell's own abort, which only comes after the last stage.
  const handleUnexpectedAbort = (reason: unknown) => {
    if (didHandleUnexpectedAbort) return;
    didHandleUnexpectedAbort = true;
    console.error(
      syncIOError ??
        (reason instanceof Error
          ? reason
          : new Error("A runtime prefetch's prerender was aborted before its stages ran.")),
    );
    onUnexpectedAbort?.(syncIOError ?? reason);
  };
  renderController.signal.addEventListener(
    "abort",
    () => handleUnexpectedAbort(renderController.signal.reason),
    { once: true },
  );

  const advance = (stage: AdvanceableRenderStage) => {
    if (stage > finalStage) return;
    controller.advanceStage(stage);
  };
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  return {
    controller,
    finalStage,
    shellUsedSessionData,
    shellByteLength,
    done,
    render(renderFlight) {
      // Like Next.js's Node.js server, which extends the platform at startup.
      installSyncIOTracking();
      const parentStore = workUnitAsyncStorage.getStore();
      // Next.js's `finalServerPrerenderStore` (app-render.tsx:1820-1850): sync
      // IO before Dynamic aborts the render through `controller`.
      const store: PrerenderStore = {
        ...(parentStore?.type === "prerender-runtime" ? parentStore : {}),
        type: "prerender-runtime",
        renderSignal,
        stagedRendering: controller,
        controller: renderController,
        onSyncIO: (error) => {
          syncIOError ??= error;
        },
      };
      let output!: ReadableStreamDefaultController<Uint8Array>;
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        output.close();
      };
      const fail = (error: unknown) => {
        if (closed) return;
        closed = true;
        output.error(error);
      };
      renderSignal.addEventListener("abort", close, { once: true });

      const pump = async (stream: ReadableStream<Uint8Array>) => {
        const reader = stream.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            // `collectPrerenderChunk`: what comes after the abort is the
            // aborted holes' error rows, which must not reach the client.
            if (renderSignal.aborted || closed) continue;
            increaseChunkByteLengths(byteLengths, controller.currentStage, value.byteLength);
            bytesWritten += value.byteLength;
            output.enqueue(value);
          }
          close();
        } catch (error) {
          if (renderSignal.aborted) close();
          else fail(error);
        } finally {
          reader.releaseLock();
        }
      };

      const steps: StageStep[] = [
        {
          run: () => {
            controller.advanceStage(RenderStage.ShellStatic);
            const stream = workUnitAsyncStorage.run(store, () => renderFlight(renderSignal));
            void pump(stream);
          },
        },
        // PrefetchStatic_prefetchApi folds into PrefetchStatic.
        { run: () => advance(RenderStage.PrefetchStatic) },
        { run: () => advance(RenderStage.NavigationStatic) },
        { run: () => advance(RenderStage.Static) },
        { run: () => advance(RenderStage.ShellRuntime) },
        // PrefetchRuntime_prefetchApi folds into PrefetchRuntime.
        { run: () => advance(RenderStage.PrefetchRuntime) },
        {
          run: () => {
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
        },
        { run: () => advance(RenderStage.NavigationRuntime) },
        ...(finishAccumulating ? [{ run: finishAccumulating, runsAfterAbort: true }] : []),
      ];
      runStagesSettlingOutput(steps, {
        cacheTasks,
        // Only an unexpected abort skips the steps. The shell's own abort
        // waits for them (`done`), as Next.js's comes in the task after.
        signal: renderController.signal,
        waitSignal: renderSignal,
        bytesWritten: () => bytesWritten,
      })
        .catch((error: unknown) => {
          // A failed stage fails the response: the render is aborted, so its
          // stages and `w`/`a` never resolve and the shell ends, and the
          // stream errors instead of passing for a complete one.
          fail(error);
          if (!renderController.signal.aborted) renderController.abort(error);
        })
        .finally(resolveDone);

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
