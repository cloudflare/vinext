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
 * {@link VINEXT_PRERENDER_AFTER_ERROR_HEADER}, and the build fails the route.
 *
 * A dynamic response, which the build doesn't store, is returned as it is:
 * Next.js' prerender of such a route stops at its dynamic API, before any of
 * its `after()` work runs.
 */
export async function finishBuildPrerenderResponse(
  response: Response,
  runner: AfterTaskRunner,
): Promise<Response> {
  if ((response.headers.get("cache-control") ?? "").includes("no-store")) return response;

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
