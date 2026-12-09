import { isBailoutToCSRError, isDynamicServerError } from "vinext/shims/navigation-errors";
import { isPprFallbackShellAbortError } from "vinext/shims/ppr-fallback-shell";
import { isValidNavigationSignalError } from "../utils/navigation-signal.js";
import { isAppRenderAbortError } from "./app-render-abort-error.js";
import { copyLinkHeaderProvenance } from "./app-response-header-provenance.js";
import {
  VINEXT_PRERENDER_NOT_FOUND_RENDER_ERROR,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
} from "./headers.js";
import { isPrerenderBindingsUnavailableError } from "./prerender-bindings-unavailable.js";

/**
 * Whether an error that a render reports fails a static render: the build's
 * prerender, or a regeneration that would store the page. As in Next.js,
 * every error does except the ones it expects: a redirect or HTTP access
 * fallback, a bail-out to client rendering, dynamic usage and an aborted
 * render. This includes an error an error boundary catches, or one thrown
 * inside Suspense. A binding that the build's prerender can't provide doesn't
 * fail it either.
 *
 * Ported from Next.js 16.4.6: packages/next/src/server/app-render/create-error-handler.tsx
 * (getDigestForWellKnownError, isUserLandError), whose unexpected errors
 * app-render.tsx collects (digestErrorsMap, ssrErrors) to fail the render.
 */
export function isPrerenderBuildFailingError(error: unknown): boolean {
  return (
    !isValidNavigationSignalError(error) &&
    !isBailoutToCSRError(error) &&
    !isDynamicServerError(error) &&
    !isAppRenderAbortError(error) &&
    !isPprFallbackShellAbortError(error) &&
    !isPrerenderBindingsUnavailableError(error)
  );
}

// Throws of a slot's not-found, forbidden or unauthorized file that the RSC
// render reports before anything shows it, counted per error: a render's
// request API errors are one object, so a throw elsewhere in the same render
// must still count.
const unreadSlotFallbackErrors = new WeakMap<object, number>();

/**
 * Notes that a slot's not-found, forbidden or unauthorized file threw while
 * the RSC render built it ahead of time. vinext renders these files as their
 * boundaries' fallbacks before the slot calls `notFound()`, `forbidden()` or
 * `unauthorized()`; the layout that owns a slot in Next.js passes these
 * elements only to its `children` parallel route, never to the slot. Such a
 * throw fails a static render only if the document reads it, when the slot
 * did call the signal.
 *
 * Ported from Next.js 16.4.6: packages/next/src/server/app-render/create-component-tree.tsx
 * (notFoundComponent, forbiddenComponent and unauthorizedComponent, set only
 * when `isChildrenRouteKey`)
 */
export function markUnreadSlotFallbackError(error: unknown): void {
  if (typeof error !== "object" || error === null) return;
  unreadSlotFallbackErrors.set(error, (unreadSlotFallbackErrors.get(error) ?? 0) + 1);
}

/**
 * Whether this report of an error is a slot fallback file's throw that
 * `markUnreadSlotFallbackError` noted. Each note answers one report.
 */
export function consumeUnreadSlotFallbackError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const count = unreadSlotFallbackErrors.get(error) ?? 0;
  if (count === 0) return false;
  if (count === 1) unreadSlotFallbackErrors.delete(error);
  else unreadSlotFallbackErrors.set(error, count - 1);
  return true;
}

/**
 * Marks a prerender response whose render reported a build-failing error, as
 * the not-found page's own render with `isNotFoundPage`.
 */
export function markPrerenderRenderError(
  response: Response,
  isNotFoundPage = false,
  error?: unknown,
): Response {
  response.headers.set(
    VINEXT_PRERENDER_RENDER_ERROR_HEADER,
    isNotFoundPage ? VINEXT_PRERENDER_NOT_FOUND_RENDER_ERROR : "1",
  );
  // Only the build's prerender reads the error itself, so a runtime render,
  // such as a fallback shell's, never sends it to a client.
  if (error !== undefined && process.env.VINEXT_PRERENDER === "1") {
    response.headers.set(
      VINEXT_PRERENDER_RENDER_ERROR_DETAIL_HEADER,
      encodeURIComponent(formatPrerenderRenderErrorDetail(error)),
    );
  }
  return response;
}

/**
 * Carries the error that failed a build prerender to the build, which prints
 * it under Next.js's `Error occurred prerendering page` line.
 */
export const VINEXT_PRERENDER_RENDER_ERROR_DETAIL_HEADER = "x-vinext-prerender-render-error-detail";

// Bounded, as the build may read it over HTTP from a Worker.
const MAX_RENDER_ERROR_DETAIL_LENGTH = 4096;

/**
 * The error as Next.js's export worker prints it with `console.error(err)`:
 * an Error's stack, which starts with its name and message, else the value.
 */
export function formatPrerenderRenderErrorDetail(error: unknown): string {
  const detail =
    error instanceof Error
      ? (error.stack ?? `${error.name}: ${error.message}`)
      : typeof error === "string"
        ? error
        : (() => {
            try {
              return JSON.stringify(error) ?? String(error);
            } catch {
              return String(error);
            }
          })();
  return detail.length > MAX_RENDER_ERROR_DETAIL_LENGTH
    ? detail.slice(0, MAX_RENDER_ERROR_DETAIL_LENGTH)
    : detail;
}

/** The failing error a build prerender's response carries, if any. */
export function readPrerenderRenderErrorDetail(headers: Headers): string | null {
  const encoded = headers.get(VINEXT_PRERENDER_RENDER_ERROR_DETAIL_HEADER);
  if (encoded === null) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

export type PrerenderRenderErrorTracker = {
  /** Notes an error the render reports. */
  note(error: unknown): void;
  /**
   * Whether the render reported an error that fails a prerender, dynamic or
   * not. A render that turned dynamic doesn't fail, so a caller reads this only
   * once it has checked the render's dynamic usage, or uses `failsBuild`.
   */
  reported: () => boolean;
  /** Whether a noted error fails the build, as the render didn't turn dynamic. */
  failsBuild(isDynamic: () => boolean): boolean;
  /** Marks the response when the render fails the build. */
  finalize(response: Response, isDynamic: () => boolean): Response;
};

/**
 * Tracks the errors a render reports, while `isTracking()` holds, for the
 * not-found page's own render with `isNotFoundPage`.
 */
export function createPrerenderRenderErrorTracker(
  isTracking: () => boolean,
  isNotFoundPage = false,
): PrerenderRenderErrorTracker {
  let reported = false;
  // The first such error, which the build prints.
  let firstError: unknown;
  const failsBuild = (isDynamic: () => boolean): boolean => reported && !isDynamic();
  return {
    note(error) {
      if (!reported && isTracking() && isPrerenderBuildFailingError(error)) {
        reported = true;
        firstError = error;
      }
    },
    reported: () => reported,
    failsBuild,
    finalize(response, isDynamic) {
      return failsBuild(isDynamic)
        ? markPrerenderRenderError(response, isNotFoundPage, firstError)
        : response;
    },
  };
}

/**
 * Reads a prerender response's whole body first, so its render has reported
 * every error by the time the response is finalized.
 */
export async function bufferPrerenderResponse(response: Response): Promise<Response> {
  const buffered = new Response(await response.arrayBuffer(), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  copyLinkHeaderProvenance(response.headers, buffered.headers);
  return buffered;
}
