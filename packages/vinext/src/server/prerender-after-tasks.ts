/**
 * `after()` in a build prerender, as Next.js's: the prerender runs the tasks
 * once the page rendered, waits for them, and fails the page when one throws
 * ("Error occurred prerendering page", followed by the error). Next.js's
 * export worker awaits the render's `waitUntil` before it writes the page
 * (export/worker.ts), and its AfterContext reports a failed task to the
 * render (server/after/after-context.ts, `onTaskError`).
 *
 * The page's response carries the failure in its headers
 * (prerender-render-error.ts), which the build reads before the body, so the
 * body is read whole first and the tasks run against it, as they would once
 * a client received it.
 */
import {
  closeAfterResponse,
  type UnifiedRequestContext,
} from "vinext/shims/unified-request-context";
import { markFullyBufferedBody } from "./fully-buffered-response.js";
import { markPrerenderRenderError } from "./prerender-render-error.js";

export type PrerenderAfterTasks = {
  /** Runs the response's `after()` tasks and marks it failed if one threw. */
  finish(response: Response): Promise<Response>;
};

/**
 * Collects the request's `after()` work: promise-form tasks, and the errors
 * of both forms. Call before the request renders.
 */
export function collectPrerenderAfterTasks(ctx: UnifiedRequestContext): PrerenderAfterTasks {
  const promises: Promise<unknown>[] = [];
  let taskError: { error: unknown } | null = null;
  ctx.afterContext.waitUntil = (promise) => {
    promises.push(promise);
  };
  ctx.afterContext.onTaskError = (error) => {
    taskError ??= { error };
  };

  return {
    async finish(response) {
      const body = response.body ? await response.arrayBuffer() : null;
      // Function-form tasks start once the response is done; a task can
      // register more, promise-form or not, so drain until none is left.
      await closeAfterResponse(ctx);
      while (promises.length > 0) {
        await Promise.allSettled(promises.splice(0));
        await closeAfterResponse(ctx);
      }
      const buffered = markFullyBufferedBody(
        new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        }),
      );
      if (taskError === null) return buffered;
      return markPrerenderRenderError(buffered, false, taskError.error);
    },
  };
}
