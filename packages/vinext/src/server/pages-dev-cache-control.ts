import { DEV_DOCUMENT_CACHE_CONTROL, NEVER_CACHE_CONTROL } from "./cache-control.js";
import { VINEXT_PAGES_OWN_CACHE_CONTROL_HEADER } from "./headers.js";
import { isNonHtmlSubresourceRequest } from "./http-error-responses.js";
import { getPagesPreviewState, PAGES_PREVIEW_CACHE_CONTROL } from "./pages-preview.js";
import {
  isOnDemandRevalidateRequest,
  PRERENDER_REVALIDATE_HEADER,
} from "./revalidation-request.js";

// The marker's value: random per isolate, generated on first use (Workers
// don't allow random values in global scope), so a header user code sets
// under the marker's name (from getServerSideProps, next.config or
// middleware) never counts as the handler's own mark.
let ownCacheControlToken: string | undefined;

/**
 * Mark a Pages response that keeps its own Cache-Control in development, as
 * Next.js's pages-handler.ts sends it before its development `no-store`: a
 * redirect result, a `notFound` data response, or a response user code sent.
 * The page handler strips the marker.
 */
export function markPagesOwnCacheControl(headers: Headers): void {
  ownCacheControlToken ??= crypto.randomUUID();
  headers.set(VINEXT_PAGES_OWN_CACHE_CONTROL_HEADER, ownCacheControlToken);
}

function hasPagesOwnCacheControl(headers: Headers): boolean {
  return (
    ownCacheControlToken !== undefined &&
    headers.get(VINEXT_PAGES_OWN_CACHE_CONTROL_HEADER) === ownCacheControlToken
  );
}

/**
 * The Cache-Control a Pages response gets in development, or null to keep the
 * one it has.
 *
 * Next.js's pages-handler.ts sends every page it renders in development, a
 * document or a data response, with `no-store` over any value already set,
 * then the private draft-mode policy under a preview; base-server.ts does the
 * same for its error renders, including the /404 router-server.ts renders for
 * a route or `_next/data` miss. A redirect result, a `notFound` data response,
 * a response user code sent and base-server.ts's 405 leave before that, with
 * their own Cache-Control (marked with {@link markPagesOwnCacheControl}), and
 * a subresource miss keeps router-server.ts's never-cache policy.
 */
export function pagesDevCacheControl(response: Response, request: Request): string | null {
  if (hasPagesOwnCacheControl(response.headers)) return null;
  const preview = getPagesPreviewState(request.headers.get("cookie"), {
    isOnDemandRevalidate: isOnDemandRevalidateRequest(
      request.headers.get(PRERENDER_REVALIDATE_HEADER),
    ),
  });
  if (
    (preview.data !== false || preview.shouldClear) &&
    response.headers.get("cache-control") === PAGES_PREVIEW_CACHE_CONTROL
  ) {
    // The draft-mode or cookie-cleanup policy the page handler applied.
    return null;
  }
  if (
    response.status === 404 &&
    isNonHtmlSubresourceRequest(request.method, request.headers.get("sec-fetch-dest"))
  ) {
    return NEVER_CACHE_CONTROL;
  }
  if ((response.status === 404 || response.status === 500) && preview.data !== false) {
    return PAGES_PREVIEW_CACHE_CONTROL;
  }
  return DEV_DOCUMENT_CACHE_CONTROL;
}
