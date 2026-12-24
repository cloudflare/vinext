import { DEV_DOCUMENT_CACHE_CONTROL } from "./cache-control.js";
import { getPagesPreviewState, PAGES_PREVIEW_CACHE_CONTROL } from "./pages-preview.js";
import {
  isOnDemandRevalidateRequest,
  PRERENDER_REVALIDATE_HEADER,
} from "./revalidation-request.js";

/**
 * The Cache-Control a rendered Pages response gets in development, or null to
 * keep the one it has.
 *
 * Next.js's pages-handler.ts sends every page it renders in development, a
 * document or a data response, with `no-store` over any value already set,
 * then the private draft-mode policy under a preview; base-server.ts does the
 * same for its error renders, including the /404 router-server.ts renders for
 * a route or `_next/data` miss. Callers apply it only where a page or error
 * page is rendered: a redirect result, a `notFound` data response, a response
 * user code sent and base-server.ts's 405 leave before that, with their own
 * Cache-Control, as does the plain-text 404 router-server.ts sends a
 * subresource no route matches.
 */
export function pagesDevCacheControl(response: Response, request: Request): string | null {
  const preview = getPagesPreviewState(request.headers.get("cookie"), {
    isOnDemandRevalidate: isOnDemandRevalidateRequest(
      request.headers.get(PRERENDER_REVALIDATE_HEADER),
    ),
  });
  if (
    preview.data !== false &&
    response.headers.get("cache-control") === PAGES_PREVIEW_CACHE_CONTROL
  ) {
    // The draft-mode policy the page handler applied. An invalid preview
    // cookie's cleanup isn't draft mode (tryGetPreviewData() returns false),
    // so it gets `no-store`.
    return null;
  }
  if ((response.status === 404 || response.status === 500) && preview.data !== false) {
    return PAGES_PREVIEW_CACHE_CONTROL;
  }
  return DEV_DOCUMENT_CACHE_CONTROL;
}
