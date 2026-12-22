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
  VINEXT_PRERENDER_AFTER_DYNAMIC_HEADER,
  VINEXT_PRERENDER_AFTER_ERROR_HEADER,
  VINEXT_PRERENDER_AFTER_TIMEOUT_HEADER,
} from "./headers.js";
import { isBailoutToCSRError, isDynamicServerError } from "vinext/shims/navigation-errors";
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
    if (!BUILD_AFTER_HEADERS.some((name) => response.headers.has(name))) {
      return response;
    }
    const headers = new Headers(response.headers);
    for (const name of BUILD_AFTER_HEADERS) headers.delete(name);
    return new Response(response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  }

  // Reading the body to its end closes the response, which starts the
  // route's after() callbacks.
  const body = response.body ? await response.arrayBuffer() : null;
  try {
    await executeAfterWithin(runner, timeoutSeconds, page);
  } catch (error) {
    if (isAfterDynamicUsageError(error, isRouteHandler)) return afterDynamicResponse(response);
    return afterErrorResponse(response, error);
  }
  const headers = new Headers(response.headers);
  // Only the runner reports a task's outcome: drop a value next.config
  // headers or middleware put on the response.
  for (const name of BUILD_AFTER_HEADERS) headers.delete(name);
  return markFullyBufferedBody(
    new Response(body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    }),
  );
}

/** The headers only this module sets on a build prerender's response. */
const BUILD_AFTER_HEADERS = [
  VINEXT_PRERENDER_AFTER_DYNAMIC_HEADER,
  VINEXT_PRERENDER_AFTER_ERROR_HEADER,
  VINEXT_PRERENDER_AFTER_TIMEOUT_HEADER,
] as const;

/**
 * Next.js' `isDynamicUsageError` (export/helpers/is-dynamic-usage-error.ts),
 * which exportAppPage and exportAppRoute catch from `executeAfter()` to leave
 * the route dynamic. exportAppPage rethrows a client-side rendering bailout,
 * failing the page; exportAppRoute doesn't. Its `isNextRouterError` validates
 * the digest (a redirect's type and status, an access fallback's 401, 403 or
 * 404), so an error with a malformed one fails the route: the strict
 * isValidNavigationSignalError, not the prefix check of vinext's
 * isNextRouterError.
 */
function isAfterDynamicUsageError(error: unknown, isRouteHandler: boolean): boolean {
  return (
    (isValidNavigationSignalError(error) &&
      !isLegacyNotFound(error) &&
      !isUntypedCanonicalRedirect(error)) ||
    isDynamicServerError(error) ||
    (isRouteHandler && isBailoutToCSRError(error))
  );
}

/**
 * The legacy `NEXT_NOT_FOUND` digest. isValidNavigationSignalError still
 * accepts it, but Next.js' isHTTPAccessFallbackError
 * (client/components/http-access-fallback/http-access-fallback.ts) accepts
 * only `NEXT_HTTP_ERROR_FALLBACK;<401|403|404>`, the digest vinext's own
 * notFound() throws, so this one isn't an access fallback.
 */
function isLegacyNotFound(error: unknown): boolean {
  return (error as { digest: string }).digest === "NEXT_NOT_FOUND";
}

/**
 * A canonical, semicolon-terminated redirect digest with an empty type, such
 * as `NEXT_REDIRECT;;/target;307;`. isValidNavigationSignalError accepts an
 * empty type for vinext's own redirect() digest, whose type the catch site
 * picks, but that form is URI-encoded and never ends with a semicolon (an
 * empty target, `NEXT_REDIRECT;;`, included). Next.js' isRedirectError
 * (client/components/redirect-error.ts) requires a canonical digest's type to
 * be push or replace, so this one isn't a redirect.
 */
function isUntypedCanonicalRedirect(error: unknown): boolean {
  const digest = (error as { digest: string }).digest;
  return (
    digest.startsWith(UNTYPED_REDIRECT_PREFIX) &&
    digest.length > UNTYPED_REDIRECT_PREFIX.length &&
    digest.endsWith(";")
  );
}

const UNTYPED_REDIRECT_PREFIX = "NEXT_REDIRECT;;";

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
 * on the 500 it sends when the handler throws, which never gets here, so one
 * here came from next.config headers, middleware or the route itself.
 */
function afterErrorResponse(response: Response, error: unknown): Response {
  const headers = new Headers();
  headers.set(VINEXT_PRERENDER_AFTER_ERROR_HEADER, encodeAfterErrorMessage(error));
  if (error instanceof AfterWorkTimeoutError) {
    headers.set(VINEXT_PRERENDER_AFTER_TIMEOUT_HEADER, String(error.timeoutSeconds));
  }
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
