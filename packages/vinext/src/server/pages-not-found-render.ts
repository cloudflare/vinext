import { applyCdnResponseHeaders, NO_STORE_CACHE_CONTROL } from "./cache-control.js";
import { VINEXT_PAGES_NOT_FOUND_RENDER_HEADER } from "./headers.js";
import { notFoundStaticAssetResponse } from "./http-error-responses.js";

type StreamedHtmlResponse = Response & { __vinextStreamedHtmlResponse?: boolean };

/** Copy a response whose headers are immutable (from fetch()), keeping its streamed HTML flag. */
export function withHeaders(response: Response, edit: (headers: Headers) => void): Response {
  try {
    edit(response.headers);
    return response;
  } catch {
    const copy = new Response(response.body, response) as StreamedHtmlResponse;
    edit(copy.headers);
    copy.__vinextStreamedHtmlResponse = (
      response as StreamedHtmlResponse
    ).__vinextStreamedHtmlResponse;
    return copy;
  }
}

/**
 * How the page handler answered a render that Next.js's base-server.ts
 * `is404Page` check applies to: a top-level `/404` request that isn't a page
 * data request, or a getStaticProps or getServerSideProps `notFound` (which
 * Next.js answers with render404()).
 *
 * - `page`: whatever the page render produced (the 404 page, or a redirect).
 *   A response-stage cache may store it and later serve it to a subresource
 *   request, so the check runs again on it after the cache.
 * - `plain-text`: the plain-text 404 the handler already answered a
 *   subresource request with, which is never stored.
 */
export type PagesNotFoundRenderKind = "page" | "plain-text";

const PAGES_NOT_FOUND_RENDER_KINDS: readonly PagesNotFoundRenderKind[] = ["page", "plain-text"];

/**
 * A value for the page handler to mark its own responses with, which page
 * code can't know. The handler keeps the marker only on responses that hold
 * it (`settlePagesNotFoundRenderMarker`).
 */
export function createPagesNotFoundRenderToken(): string {
  return crypto.randomUUID();
}

/** The marker value, with the page handler's `token`, for a `kind` of render. */
export function pagesNotFoundRenderMarker(token: string, kind: PagesNotFoundRenderKind): string {
  return `${kind} ${token}`;
}

/** `response` marked, with the page handler's `token`, as a `kind` of render. */
export function markPagesNotFoundRender(
  response: Response,
  token: string,
  kind: PagesNotFoundRenderKind = "page",
): Response {
  return withHeaders(response, (headers) =>
    headers.set(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER, pagesNotFoundRenderMarker(token, kind)),
  );
}

/**
 * `response` as the page handler returns it: the marker becomes its kind
 * (`page` or `plain-text`) when it holds the handler's `token`, and a copy
 * page code set (through getServerSideProps or getInitialProps response
 * headers) is dropped.
 */
export function settlePagesNotFoundRenderMarker(
  response: Response,
  token: string | undefined,
): Response {
  const value = response.headers.get(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER);
  if (value === null) return response;
  const kind =
    token === undefined
      ? undefined
      : PAGES_NOT_FOUND_RENDER_KINDS.find(
          (candidate) => value === pagesNotFoundRenderMarker(token, candidate),
        );
  return withHeaders(response, (headers) =>
    kind !== undefined
      ? headers.set(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER, kind)
      : headers.delete(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER),
  );
}

/**
 * Which render the page handler marked `response` as, or `null`. Any status
 * counts: a response-stage cache answers a conditional request with a 304
 * that keeps the stored headers, and the stored render may be a redirect,
 * which Next.js never reaches because it makes the check first.
 */
export function readPagesNotFoundRender(response: Response): PagesNotFoundRenderKind | null {
  const value = response.headers.get(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER);
  return PAGES_NOT_FOUND_RENDER_KINDS.find((kind) => kind === value) ?? null;
}

/** Which render `response` is marked as, and `response` without the internal marker. */
export function takePagesNotFoundRenderMarker(response: Response): {
  notFoundRender: PagesNotFoundRenderKind | null;
  response: Response;
} {
  if (!response.headers.has(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER)) {
    return { notFoundRender: null, response };
  }
  return {
    notFoundRender: readPagesNotFoundRender(response),
    response: withHeaders(response, (headers) =>
      headers.delete(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER),
    ),
  };
}

/**
 * `response`, a render marked as `notFoundRender` and about to become the
 * plain-text 404 for a subresource request, without what only the page render
 * produced. Next.js makes the `is404Page` check before the page runs and
 * answers with `res.body('Not Found').send()` (base-server.ts), so a stored
 * `page` render loses its validators (`ETag`, `Last-Modified`) and a stored
 * redirect's target (`Location`, `Refresh`). Every other header stays, as
 * Next.js's check only overwrites the status, `Cache-Control` and
 * `Content-Type`. That includes `Link`, which may be one the source page set
 * before it returned `notFound`; the stored response doesn't say whether it is
 * that or vinext's font preload. Callers merge middleware's and `next.config`
 * headers after this, so values those set survive. The page handler's own
 * `plain-text` 404 already holds only what Next.js sends, and a route miss's
 * 404 was never a page render.
 */
export function withoutStoredPagesRenderHeaders(
  response: Response,
  notFoundRender: PagesNotFoundRenderKind | null,
): Response {
  if (notFoundRender !== "page") return response;
  const isRedirect = response.status >= 300 && response.status < 400 && response.status !== 304;
  const hasRedirectTarget =
    isRedirect && (response.headers.has("location") || response.headers.has("refresh"));
  if (
    !hasRedirectTarget &&
    !response.headers.has("etag") &&
    !response.headers.has("last-modified")
  ) {
    return response;
  }
  return withHeaders(response, (headers) => {
    if (hasRedirectTarget) {
      headers.delete("location");
      headers.delete("refresh");
    }
    headers.delete("etag");
    headers.delete("last-modified");
  });
}

/**
 * The plain-text 404 for a subresource request, over `headers` (middleware's,
 * and those a stored render carried). Next.js's check sets its no-store
 * `Cache-Control` last; the active CDN adapter first clears the cacheable
 * provider policy and tags it owns (`Cloudflare-CDN-Cache-Control`,
 * `Cache-Tag`...), which a stored artifact or middleware may carry and which
 * a CDN would otherwise honour over `Cache-Control`.
 */
export function pagesSubresourceNotFoundResponse(headers: Headers, method: string): Response {
  const responseHeaders = new Headers(headers);
  applyCdnResponseHeaders(responseHeaders, { cacheControl: NO_STORE_CACHE_CONTROL });
  return notFoundStaticAssetResponse(responseHeaders, method);
}
