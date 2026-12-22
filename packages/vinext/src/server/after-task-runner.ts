import {
  closeAfterResponse,
  runWithUnifiedStateMutation,
  type UnifiedRequestContext,
} from "vinext/shims/unified-request-context";

export type AfterTaskRunner = {
  /**
   * Starts the context's `after()` callbacks, waits for them and for its
   * `after()` promises, also those registered while they run, then rejects
   * with the first task error.
   */
  executeAfter(): Promise<void>;
  /** Drops the `after()` callbacks registered so far and from now on. */
  cancel(): void;
};

/**
 * Collects the `after()` work of `ctx` and its task errors, like Next.js'
 * AfterRunner, whose `executeAfter()` the build awaits before it uses a
 * prerendered page, a route handler's response or generateStaticParams' params.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/after/run-with-after.ts
 *
 * Install it before the work that calls `after()` runs: promise-form tasks go
 * to the runner instead of the request's `waitUntil`.
 */
export function installAfterTaskRunner(ctx: UnifiedRequestContext): AfterTaskRunner {
  const afterPromises: Promise<unknown>[] = [];
  let taskError: { error: unknown } | null = null;
  const state = ctx.afterContext;
  state.waitUntil = (promise) => {
    afterPromises.push(promise);
  };
  state.onTaskError = (error) => {
    taskError ??= { error };
  };
  return {
    async executeAfter() {
      await closeAfterResponse(ctx);
      while (afterPromises.length > 0) {
        await Promise.all(afterPromises.splice(0));
        await closeAfterResponse(ctx);
      }
      if (taskError) throw taskError.error;
    },
    cancel() {
      state.cancelled = true;
      state.callbacks.length = 0;
      void closeAfterResponse(ctx);
    },
  };
}

/** The rejection of {@link executeAfterWithin} once its time runs out. */
export class AfterWorkTimeoutError extends Error {
  constructor(
    page: string,
    readonly timeoutSeconds: number,
  ) {
    super(`Failed to build ${page} because it took more than ${timeoutSeconds} seconds.`);
  }
}

/** Next.js' default `staticPageGenerationTimeout`, in seconds. */
export const DEFAULT_STATIC_PAGE_GENERATION_TIMEOUT = 60;

/**
 * Like `runner.executeAfter()`, but gives up after `timeoutSeconds`, as
 * Next.js' export worker bounds a page's export, `executeAfter()` included, by
 * `staticPageGenerationTimeout` (export/worker.ts). It then drops the
 * remaining callbacks and rejects with Next.js' message for `page`, so work
 * that never settles can't hang the build. The build retries the route, as
 * Next.js' export retries a timed-out page.
 */
export async function executeAfterWithin(
  runner: AfterTaskRunner,
  timeoutSeconds: number,
  page: string,
): Promise<void> {
  // Like Next.js, no time limit with a debugger attached (also
  // `--inspect-brk`): a paused callback could take any time.
  if (typeof process !== "undefined" && process.env.NODE_OPTIONS?.includes("--inspect")) {
    await runner.executeAfter();
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      runner.cancel();
      reject(new AfterWorkTimeoutError(page, timeoutSeconds));
    }, timeoutSeconds * 1000);
  });
  try {
    await Promise.race([runner.executeAfter(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs `fn` in a child of the current request context with `after()` work of
 * its own, as Next.js runs generateStaticParams at build
 * (build/static-paths/app.ts): the work finishes before `fn`'s result is used,
 * a failed task rejects, and when `fn` throws its callbacks never run, also
 * those its `after()` promises register later. `mutate` sets the child's other
 * state. Outside a request context, `fn` just runs. As in Next.js, the wait
 * has no time limit: `staticPageGenerationTimeout` bounds a page's export
 * (export/worker.ts), not static path collection.
 */
export async function runWithOwnAfterWork<T>(
  mutate: (ctx: UnifiedRequestContext) => void,
  fn: () => Promise<T>,
): Promise<T> {
  let runner: AfterTaskRunner | undefined;
  const result = await runWithUnifiedStateMutation(
    (ctx) => {
      ctx.afterContext = {
        callbacks: [],
        responseClosed: false,
        pendingCallbacks: 0,
        pendingPromises: 0,
        completion: null,
        resolveCompletion: null,
      };
      runner = installAfterTaskRunner(ctx);
      mutate(ctx);
    },
    async () => {
      try {
        return await fn();
      } catch (error) {
        runner?.cancel();
        throw error;
      }
    },
  );
  if (runner) await runner.executeAfter();
  return result;
}
