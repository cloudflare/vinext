/**
 * The task-staged final prerender of a Cache Components page, as Next.js's
 * prerenderToStream (server/app-render/app-render.tsx, v16.4.6):
 *
 * - The render starts in one task, under a work unit store holding a
 *   StagedRenderingController and the render's abort controller.
 * - Each following task advances one render stage (PrefetchStatic,
 *   NavigationStatic, Static), with no other macrotask in between
 *   (sequential-tasks.ts).
 * - In the task after the last stage, whatever the render still waits on is
 *   a hole: a `setTimeout`, uncached I/O. Next.js aborts the render there.
 *
 * Sync IO (`Math.random()`, `Date.now()`, `crypto.randomUUID()`) aborts the
 * render through the store's controller and records the error the build
 * fails with (shims/internal/sync-io.ts).
 *
 * vinext's cache reads can take tasks where Next.js's prefilled ones take
 * microtasks, so the boundary waits for them to settle and checks again.
 */
import {
  RenderStage,
  StagedRenderingController,
  SyncIOMode,
} from "vinext/shims/internal/staged-rendering";
import { runInSequentialTasks } from "vinext/shims/internal/sequential-tasks";
import { installSyncIOTracking } from "vinext/shims/internal/sync-io";
import {
  createStagedPrerenderCacheTasks,
  waitForStagedPrerenderCacheTasks,
  type StagedPrerenderCacheTasks,
} from "vinext/shims/internal/staged-prerender-cache-tasks";
import {
  workUnitAsyncStorage,
  type PrerenderStore,
} from "vinext/shims/internal/work-unit-async-storage";

const FINAL_PRERENDER_STAGES = [
  RenderStage.PrefetchStatic,
  RenderStage.NavigationStatic,
  RenderStage.Static,
] as const;

export type StagedPrerenderOptions<T> = {
  /** Starts the render; runs in the first task, inside the staged store. */
  render: (signal: AbortSignal) => T;
  /** Whether the render finished, checked at the task boundary. */
  isComplete: () => boolean;
  /**
   * Called at the task boundary while the render is still pending. With
   * `waitsForCacheTasks`, only once no cache read is pending.
   */
  onTaskBoundary: () => void;
  /** Runs after the first stage task, as the old `setTimeout(fn, 0)` did. */
  afterFirstTask?: () => void;
  /** The render's abort controller, which sync IO aborts. */
  controller: AbortController;
  /** Records sync IO that cut the render short. */
  onSyncIO: (error: Error) => void;
  /** See PrerenderStore.isSyncIOTracked. */
  isSyncIOTracked?: () => boolean;
  /**
   * Whether the boundary waits for this store's cache reads. A fallback
   * shell counts its own and waits for them itself.
   */
  waitsForCacheTasks: boolean;
};

/**
 * Returns null when the current work unit isn't a Cache Components
 * prerender, which this render can't stage.
 */
export function runStagedPrerender<T>(
  options: StagedPrerenderOptions<T>,
): Promise<Awaited<T>> | null {
  const outerStore = workUnitAsyncStorage.getStore();
  if (outerStore?.type !== "prerender" && outerStore?.type !== "prerender-runtime") return null;
  // Like Next.js's Node.js server, which extends the platform at startup.
  installSyncIOTracking();

  const stagedRendering = new StagedRenderingController({
    abortSignal: options.controller.signal,
    abandonController: null,
    // Next.js's final static prerender: sync IO is an error in every stage
    // before Dynamic.
    syncIO: SyncIOMode.AllowedInDynamic,
    finalStage: RenderStage.Static,
  });
  const cacheTasks: StagedPrerenderCacheTasks | undefined = options.waitsForCacheTasks
    ? createStagedPrerenderCacheTasks()
    : undefined;
  const store: PrerenderStore = {
    ...outerStore,
    stagedRendering,
    controller: options.controller,
    onSyncIO: options.onSyncIO,
    ...(options.isSyncIOTracked ? { isSyncIOTracked: options.isSyncIOTracked } : {}),
    ...(cacheTasks ? { cacheTasks } : {}),
  };

  const checkBoundary = (): void => {
    if (options.controller.signal.aborted || options.isComplete()) return;
    if (cacheTasks && cacheTasks.pending > 0) {
      // The render goes on once its cache reads settle; it is cut off only
      // at the task boundary after them.
      void waitForStagedPrerenderCacheTasks(cacheTasks).then(() =>
        workUnitAsyncStorage.run(store, () => {
          void runInSequentialTasks(() => {}, ...stageTasks(stagedRendering), checkBoundary);
        }),
      );
      return;
    }
    options.onTaskBoundary();
  };

  return workUnitAsyncStorage.run(store, () =>
    runInSequentialTasks(
      () => {
        stagedRendering.advanceStage(RenderStage.ShellStatic);
        return options.render(options.controller.signal);
      },
      ...stageTasks(stagedRendering, options.afterFirstTask),
      checkBoundary,
    ),
  );
}

function stageTasks(
  stagedRendering: StagedRenderingController,
  afterFirstTask?: () => void,
): Array<() => void> {
  return FINAL_PRERENDER_STAGES.map((stage, index) => () => {
    // A stage already passed (a repeated check after cache reads) is a no-op.
    stagedRendering.advanceStage(stage);
    if (index === 0) afterFirstTask?.();
  });
}

/**
 * Reads `stream` eagerly, so its end is known as soon as the render
 * finishes, whether or not anything consumes it yet.
 */
export function trackStreamCompletion(stream: ReadableStream<Uint8Array>): {
  stream: ReadableStream<Uint8Array>;
  isComplete: () => boolean;
} {
  let complete = false;
  let canceled = false;
  const reader = stream.getReader();
  // The loop buffers what the render produced before anything reads it: it
  // enqueues without waiting for demand, so the default strategy serves. An
  // unbounded `highWaterMark` would throw in workerd, which accepts only an
  // integer there, and prerenders run in workerd for Cloudflare builds.
  const tracked = new ReadableStream<Uint8Array>({
    start(controller) {
      void (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) {
              complete = true;
              // A canceled stream can't be closed.
              if (!canceled) controller.close();
              return;
            }
            if (!canceled) controller.enqueue(value);
          }
        } catch (error) {
          complete = true;
          if (!canceled) controller.error(error);
        }
      })();
    },
    cancel(reason) {
      canceled = true;
      return reader.cancel(reason);
    },
  });
  return { stream: tracked, isComplete: () => complete };
}
