import {
  ensureRenderDynamicLatch,
  type UnifiedRequestContext,
} from "vinext/shims/unified-request-context";
import type { AfterTaskRunner } from "./after-task-runner.js";
import { markFullyBufferedBody } from "./fully-buffered-response.js";
import { markImageOptimizationSignal, readImageOptimizationSignal } from "./image-optimization.js";
import { preserveStaticFileSignal } from "./static-file-signal.js";
import {
  VINEXT_PRERENDER_AFTER_DYNAMIC_HEADER,
  VINEXT_PRERENDER_AFTER_ERROR_HEADER,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
} from "./headers.js";
import {
  isBailoutToCSRError,
  isDynamicServerError,
  isThrownNavigationError,
} from "vinext/shims/navigation-errors";
import { isValidNavigationSignalError } from "../utils/navigation-signal.js";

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
 * it. A failed task replaces the response with one that carries
 * {@link VINEXT_PRERENDER_AFTER_ERROR_HEADER} and no body (see
 * afterErrorResponse).
 *
 * A page whose dynamic API ran only inside a Suspense boundary still waits:
 * Next.js digests the error there and its export still awaits
 * `executeAfter()` before it leaves the page dynamic
 * (export/routes/app-page.ts). vinext's dynamic APIs don't throw, so such a
 * page is one whose render dynamic latch was set only after its HTML shell was
 * ready (markRenderShellReady).
 *
 * Any other render that used a dynamic API is left as it was: its `after()`
 * work still runs once the body closes, but the build doesn't wait for it, and
 * a failed task is only logged. In Next.js a dynamic API in the shell
 * interrupts the route's prerender (`isDynamicUsageError`) before
 * `executeAfter()`. That covers a route handler and an RSC-only render, which
 * have no HTML shell, and also a page whose dynamic API ran inside a Suspense
 * boundary before the shell was ready, which vinext can't tell from one in the
 * shell (a known limitation). The request's render dynamic latch is the
 * signal, not the response's Cache-Control: a stored metadata route or a
 * middleware response can carry `no-store` of its own.
 *
 * A page whose segment config makes it dynamic (`force-dynamic`, or
 * `revalidate = 0` without `force-static`) has its `after()` work dropped too:
 * the page dispatch cancels the context's `after()` work, as Next.js'
 * createComponentTree throws for that config before any component renders.
 *
 * A route handler's response (`isRouteHandler`, set for a metadata route) also
 * has its `after()` work dropped when its status is 400 or more, other than
 * 404: Next.js' exportAppRoute leaves such a route dynamic before it reads the
 * body or waits for that work. A page waits for it whatever its status,
 * unless the server marked its 500 as a failed render
 * (VINEXT_PRERENDER_RENDER_ERROR_HEADER): Next.js' export throws that render's
 * error before it waits.
 *
 * A task that throws a dynamic usage error (`redirect()`, `notFound()` and the
 * other HTTP access fallbacks, a dynamic server error, and for a route handler
 * a client-side rendering bailout) leaves the route dynamic instead, as
 * Next.js' exportAppPage and exportAppRoute catch `isDynamicUsageError` from
 * `executeAfter()`: the response then carries
 * {@link VINEXT_PRERENDER_AFTER_DYNAMIC_HEADER} and no body.
 */
export async function finishBuildPrerenderResponse(
  response: Response,
  runner: AfterTaskRunner,
  ctx: UnifiedRequestContext,
  isRouteHandler: boolean,
): Promise<Response> {
  const dropped =
    // The page's segment config left it dynamic (app-page-dispatch.ts).
    ctx.afterContext.cancelled === true ||
    (isRouteHandler && response.status >= 400 && response.status !== 404) ||
    // The render failed (a timed-out "use cache" fill,
    // prerender-work-unit-setup.ts): Next.js' export throws before
    // executeAfter() (export/routes/app-page.ts).
    (response.status >= 500 && response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER) === "1");
  const latch = ensureRenderDynamicLatch(ctx);
  // Only a render whose shell was ready before it used a dynamic API waits.
  const dynamicInShell = latch.dynamic && latch.dynamicAtShell !== false;
  if (dropped || dynamicInShell) {
    if (dropped) runner.cancel();
    const imageSignalHeaders = readImageOptimizationSignal(response)?.middlewareHeaders;
    if (
      !hasBuildAfterHeader(response.headers) &&
      (!imageSignalHeaders || !hasBuildAfterHeader(imageSignalHeaders))
    ) {
      return response;
    }
    const headers = new Headers(response.headers);
    for (const name of BUILD_AFTER_HEADERS) headers.delete(name);
    return preserveHostSignals(
      response,
      new Response(response.body, {
        headers,
        status: response.status,
        statusText: response.statusText,
      }),
    );
  }

  // Reading the body to its end closes the response, which starts the
  // route's after() callbacks.
  const body = response.body ? await response.arrayBuffer() : null;
  try {
    await runner.executeAfter();
  } catch (error) {
    if (isAfterDynamicUsageError(error, isRouteHandler)) return afterDynamicResponse(response);
    return afterErrorResponse(response, error);
  }
  const headers = new Headers(response.headers);
  // Only the runner reports a task's outcome: drop a value next.config
  // headers or middleware put on the response (or on its image signal, see
  // preserveHostSignals).
  for (const name of BUILD_AFTER_HEADERS) headers.delete(name);
  return preserveHostSignals(
    response,
    markFullyBufferedBody(
      new Response(body, {
        headers,
        status: response.status,
        statusText: response.statusText,
      }),
    ),
  );
}

/**
 * Carry the signals a host serves a response from over to `target`, a response
 * rebuilt from `source`: a public file a rewrite routed to (the static-file
 * signal) and the image endpoint a rewrite routed to (the image optimization
 * signal). The prerender server reads both from the response the handler
 * returns (prod-server.ts), so without them the build would get the empty
 * carrier instead of the file or the image.
 */
function preserveHostSignals(source: Response, target: Response): Response {
  const imageSignal = readImageOptimizationSignal(source);
  if (imageSignal !== null) {
    // The host sends the signal's next.config and middleware headers with the
    // image, so drop the after-result names from them too.
    const middlewareHeaders = new Headers(imageSignal.middlewareHeaders);
    for (const name of BUILD_AFTER_HEADERS) middlewareHeaders.delete(name);
    markImageOptimizationSignal(target, { ...imageSignal, middlewareHeaders });
  }
  return preserveStaticFileSignal(source, target);
}

function hasBuildAfterHeader(headers: Headers): boolean {
  return BUILD_AFTER_HEADERS.some((name) => headers.has(name));
}

/** The headers only this module sets on a build prerender's response. */
const BUILD_AFTER_HEADERS = [
  VINEXT_PRERENDER_AFTER_DYNAMIC_HEADER,
  VINEXT_PRERENDER_AFTER_ERROR_HEADER,
] as const;

/**
 * Next.js' `isDynamicUsageError` (export/helpers/is-dynamic-usage-error.ts),
 * which exportAppPage and exportAppRoute catch from `executeAfter()` to leave
 * the route dynamic. exportAppPage rethrows a client-side rendering bailout,
 * failing the page; exportAppRoute doesn't. Its `isNextRouterError` validates
 * the digest (a redirect's type and status, an access fallback's 401, 403 or
 * 404), so an error with a malformed one fails the route. vinext's own
 * redirect() and permanentRedirect() throw a digest of their own form
 * (URI-encoded, with no trailing delimiter, and an empty type for redirect()),
 * which Next.js' check rejects: that form counts only on an error a vinext
 * navigation function threw (isThrownNavigationError), never on an error that
 * merely carries such a digest.
 */
function isAfterDynamicUsageError(error: unknown, isRouteHandler: boolean): boolean {
  return (
    isNextRouterError(error) ||
    (isThrownNavigationError(error) && isValidNavigationSignalError(error)) ||
    isDynamicServerError(error) ||
    (isRouteHandler && isBailoutToCSRError(error))
  );
}

/**
 * Next.js' isNextRouterError (client/components/is-next-router-error.ts): its
 * isRedirectError (client/components/redirect-error.ts) or
 * isHTTPAccessFallbackError
 * (client/components/http-access-fallback/http-access-fallback.ts).
 */
function isNextRouterError(error: unknown): boolean {
  if (
    typeof error !== "object" ||
    error === null ||
    !("digest" in error) ||
    typeof error.digest !== "string"
  ) {
    return false;
  }
  const digest = error.digest.split(";");
  const [errorCode, type] = digest;
  if (errorCode === "NEXT_HTTP_ERROR_FALLBACK") {
    return HTTP_ACCESS_FALLBACK_STATUSES.has(Number(type));
  }
  return (
    errorCode === "NEXT_REDIRECT" &&
    (type === "replace" || type === "push") &&
    REDIRECT_STATUSES.has(Number(digest.at(-2)))
  );
}

const HTTP_ACCESS_FALLBACK_STATUSES = new Set([401, 403, 404]);
const REDIRECT_STATUSES = new Set([303, 307, 308]);

/**
 * The response the build gets for a route an after() task left dynamic: the
 * route's status, no body and none of its headers, as the build stores
 * nothing for it.
 */
function afterDynamicResponse(response: Response): Response {
  return markFullyBufferedBody(
    new Response(null, {
      headers: { [VINEXT_PRERENDER_AFTER_DYNAMIC_HEADER]: "1" },
      status: response.status,
      statusText: response.statusText,
    }),
  );
}

/**
 * The response the build gets for a route whose after() work failed. The
 * route fails, so its body and its own headers are dropped: the error header
 * then always fits under the build's HTTP client header limit, however much
 * of it the route's headers used. Only the status is kept. A render-error
 * marker on this response is never genuine: the prerender server sets it only
 * on a 500 for a render that failed, whose after() work is dropped above or
 * which never gets here, so one here came from next.config headers,
 * middleware or the route itself.
 */
function afterErrorResponse(response: Response, error: unknown): Response {
  const headers = new Headers();
  headers.set(VINEXT_PRERENDER_AFTER_ERROR_HEADER, encodeAfterErrorMessage(error));
  return markFullyBufferedBody(
    new Response(null, {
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
