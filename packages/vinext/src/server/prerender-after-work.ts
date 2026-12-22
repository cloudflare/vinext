import {
  ensureRenderDynamicLatch,
  type UnifiedRequestContext,
} from "vinext/shims/unified-request-context";
import {
  AfterWorkTimeoutError,
  DEFAULT_STATIC_PAGE_GENERATION_TIMEOUT,
  executeAfterWithin,
  type AfterTaskRunner,
} from "./after-task-runner.js";
import { markFullyBufferedBody } from "./fully-buffered-response.js";
import {
  VINEXT_PRERENDER_AFTER_ERROR_HEADER,
  VINEXT_PRERENDER_AFTER_TIMEOUT_HEADER,
} from "./headers.js";

// Installed on a build prerender's request context before the route renders.
export { installAfterTaskRunner } from "./after-task-runner.js";

/** Longest task error message, in UTF-16 code units, the header carries. */
const MAX_AFTER_ERROR_MESSAGE_LENGTH = 500;
const FALLBACK_AFTER_ERROR_MESSAGE = "An after() task failed";
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Like Next.js' export of a page or route handler
 * (export/routes/app-page.ts, export/routes/app-route.ts), reads the whole
 * response, then waits for the route's `after()` work before the build uses
 * it. A failed task marks the response with
 * {@link VINEXT_PRERENDER_AFTER_ERROR_HEADER}.
 *
 * A render that used a dynamic API has its `after()` work dropped, never
 * awaited: in Next.js that API interrupts the route's prerender
 * (`isDynamicUsageError`), before `executeAfter()`. The request's render
 * dynamic latch is that signal, not the response's Cache-Control: a stored
 * metadata route or a middleware response can carry `no-store` of its own.
 * Next.js still awaits `executeAfter()` for a page whose dynamic API ran
 * only inside a Suspense boundary (the error is digested there). vinext's
 * dynamic APIs don't throw, so it can't tell that page from one that used the
 * API in its shell, and drops the work of both (a known limitation).
 *
 * A page whose segment config makes it dynamic (`force-dynamic`, or
 * `revalidate = 0` without `force-static`) has its `after()` work dropped too:
 * the page dispatch cancels the context's `after()` work, as Next.js'
 * createComponentTree throws for that config before any component renders.
 *
 * A route handler's response (`isRouteHandler`, set for a metadata route) also
 * has its `after()` work dropped when its status is 400 or more, other than
 * 404: Next.js' exportAppRoute leaves such a route dynamic before it reads the
 * body or waits for that work. A page waits for it whatever its status.
 *
 * The wait is bounded by next.config `staticPageGenerationTimeout`, in
 * seconds: work still running then fails the route with Next.js' message for
 * `page`, instead of hanging the build, and is marked with
 * {@link VINEXT_PRERENDER_AFTER_TIMEOUT_HEADER} so the build retries it.
 */
export async function finishBuildPrerenderResponse(
  response: Response,
  runner: AfterTaskRunner,
  ctx: UnifiedRequestContext,
  isRouteHandler: boolean,
  page: string,
  timeoutSeconds: number = DEFAULT_STATIC_PAGE_GENERATION_TIMEOUT,
): Promise<Response> {
  if (
    // The page's segment config left it dynamic (app-page-dispatch.ts).
    ctx.afterContext.cancelled === true ||
    ensureRenderDynamicLatch(ctx).dynamic ||
    (isRouteHandler && response.status >= 400 && response.status !== 404)
  ) {
    runner.cancel();
    if (
      !response.headers.has(VINEXT_PRERENDER_AFTER_ERROR_HEADER) &&
      !response.headers.has(VINEXT_PRERENDER_AFTER_TIMEOUT_HEADER)
    ) {
      return response;
    }
    const headers = new Headers(response.headers);
    headers.delete(VINEXT_PRERENDER_AFTER_ERROR_HEADER);
    headers.delete(VINEXT_PRERENDER_AFTER_TIMEOUT_HEADER);
    return new Response(response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  }

  // Reading the body to its end closes the response, which starts the
  // route's after() callbacks.
  const body = response.body ? await response.arrayBuffer() : null;
  let taskError: { error: unknown } | null = null;
  try {
    await executeAfterWithin(runner, timeoutSeconds, page);
  } catch (error) {
    taskError = { error };
  }
  const headers = new Headers(response.headers);
  // Only the runner reports a task error: drop a value next.config headers
  // or middleware put on the response.
  headers.delete(VINEXT_PRERENDER_AFTER_ERROR_HEADER);
  headers.delete(VINEXT_PRERENDER_AFTER_TIMEOUT_HEADER);
  if (taskError) {
    headers.set(VINEXT_PRERENDER_AFTER_ERROR_HEADER, encodeAfterErrorMessage(taskError.error));
    if (taskError.error instanceof AfterWorkTimeoutError) {
      headers.set(VINEXT_PRERENDER_AFTER_TIMEOUT_HEADER, String(taskError.error.timeoutSeconds));
    }
  }
  return markFullyBufferedBody(
    new Response(body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    }),
  );
}

/**
 * The task error's message as a header value the build can always read: cut
 * to a bounded length, with lone surrogates (which `encodeURIComponent`
 * rejects) replaced, and never empty, since the header itself marks the
 * failure.
 */
function encodeAfterErrorMessage(error: unknown): string {
  let message: string;
  try {
    message = error instanceof Error ? String(error.message) : String(error);
  } catch {
    message = "";
  }
  if (message.length > MAX_AFTER_ERROR_MESSAGE_LENGTH) {
    message = `${message.slice(0, MAX_AFTER_ERROR_MESSAGE_LENGTH)}…`;
  }
  message = message.replace(LONE_SURROGATE, String.fromCodePoint(0xfffd));
  return encodeURIComponent(message || FALLBACK_AFTER_ERROR_MESSAGE);
}
