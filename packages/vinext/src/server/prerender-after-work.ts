import type { AfterTaskRunner } from "./after-task-runner.js";
import { markFullyBufferedBody } from "./fully-buffered-response.js";
import { VINEXT_PRERENDER_AFTER_ERROR_HEADER } from "./headers.js";

// Installed on a build prerender's request context before the route renders.
export { installAfterTaskRunner } from "./after-task-runner.js";

/**
 * Like Next.js' export of a page or route handler
 * (export/routes/app-page.ts, export/routes/app-route.ts), reads the whole
 * response, then waits for the route's `after()` work before the build uses
 * it. A failed task marks the response with
 * {@link VINEXT_PRERENDER_AFTER_ERROR_HEADER}.
 *
 * Every completed render is drained, whatever its Cache-Control: a no-store
 * response can still be stored (the 404 page, a metadata route). The build
 * decides, from what it stores, whether the error fails the route; it ignores
 * it on a render it leaves dynamic, whose `after()` work Next.js' prerender
 * never reaches.
 */
export async function finishBuildPrerenderResponse(
  response: Response,
  runner: AfterTaskRunner,
): Promise<Response> {
  // Reading the body to its end closes the response, which starts the
  // route's after() callbacks.
  const body = response.body ? await response.arrayBuffer() : null;
  let taskError: { error: unknown } | null = null;
  try {
    await runner.executeAfter();
  } catch (error) {
    taskError = { error };
  }
  const headers = new Headers(response.headers);
  // Only the runner reports a task error: drop a value next.config headers
  // or middleware put on the response.
  headers.delete(VINEXT_PRERENDER_AFTER_ERROR_HEADER);
  if (taskError) {
    const { error } = taskError;
    const message = error instanceof Error ? error.message : String(error);
    headers.set(VINEXT_PRERENDER_AFTER_ERROR_HEADER, encodeURIComponent(message));
  }
  return markFullyBufferedBody(
    new Response(body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    }),
  );
}
