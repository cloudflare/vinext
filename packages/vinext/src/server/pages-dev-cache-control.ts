import { DEV_DOCUMENT_CACHE_CONTROL, NEVER_CACHE_CONTROL } from "./cache-control.js";
import { VINEXT_PAGES_OWN_CACHE_CONTROL_HEADER } from "./headers.js";
import { isNonHtmlSubresourceRequest } from "./http-error-responses.js";
import { getPagesPreviewState, PAGES_PREVIEW_CACHE_CONTROL } from "./pages-preview.js";
import {
  isOnDemandRevalidateRequest,
  PRERENDER_REVALIDATE_HEADER,
} from "./revalidation-request.js";

const PAGES_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * The Cache-Control a Pages response gets in development, or null to keep the
 * one it has.
 *
 * Next.js's pages-handler.ts sends every page it renders in development, a
 * document or a data response, with `no-store` over any value already set,
 * then the private draft-mode policy under a preview; base-server.ts does the
 * same for its error renders, including the /404 router-server.ts renders for
 * a route or `_next/data` miss. A redirect, a `notFound` data response and a
 * response user code sent leave before that, with their own Cache-Control
 * (marked with {@link VINEXT_PAGES_OWN_CACHE_CONTROL_HEADER}), and a
 * subresource miss keeps router-server.ts's never-cache policy.
 */
export function pagesDevCacheControl(response: Response, request: Request): string | null {
  if (response.headers.has(VINEXT_PAGES_OWN_CACHE_CONTROL_HEADER)) return null;
  if (PAGES_REDIRECT_STATUSES.has(response.status)) return null;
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
