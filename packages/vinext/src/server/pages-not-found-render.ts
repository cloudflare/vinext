import { VINEXT_PAGES_NOT_FOUND_RENDER_HEADER } from "./headers.js";

type StreamedHtmlResponse = Response & { __vinextStreamedHtmlResponse?: boolean };

/** Copy a response whose headers are immutable (from fetch()), keeping its streamed HTML flag. */
function withHeaders(response: Response, edit: (headers: Headers) => void): Response {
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
 * Which `notFound` 404 the page handler answered with: the 404 page, which a
 * response-stage cache may store and later serve to a subresource request,
 * or the plain-text 404 it already answered a subresource request with,
 * which is never stored.
 */
export type PagesNotFoundRenderKind = "page" | "plain-text";

const PAGES_NOT_FOUND_RENDER_KINDS: readonly PagesNotFoundRenderKind[] = ["page", "plain-text"];

/**
 * A value for the page handler to mark its own `notFound` 404s with, which
 * page code can't know. The handler keeps the marker only on responses that
 * hold it (`settlePagesNotFoundRenderMarker`).
 */
export function createPagesNotFoundRenderToken(): string {
  return crypto.randomUUID();
}

/** The marker value, with the page handler's `token`, for a `kind` of `notFound` 404. */
export function pagesNotFoundRenderMarker(token: string, kind: PagesNotFoundRenderKind): string {
  return `${kind} ${token}`;
}

/**
 * `response` marked, with the page handler's `token`, as the 404 page a
 * getStaticProps or getServerSideProps `notFound` answers with.
 */
export function markPagesNotFoundRender(response: Response, token: string): Response {
  return withHeaders(response, (headers) =>
    headers.set(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER, pagesNotFoundRenderMarker(token, "page")),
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
 * Which `notFound` 404 the page handler marked `response` as, or `null`. A
 * response-stage cache answers a conditional request for a stored 404 page
 * with a 304 that keeps its headers, so a marked 304 counts too. Only the
 * page handler's 404 counts; a copy of the header on anything else is ignored.
 */
export function readPagesNotFoundRender(response: Response): PagesNotFoundRenderKind | null {
  if (response.status !== 404 && response.status !== 304) return null;
  const value = response.headers.get(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER);
  return PAGES_NOT_FOUND_RENDER_KINDS.find((kind) => kind === value) ?? null;
}

/** Which `notFound` 404 `response` is marked as, and `response` without the internal marker. */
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
 * `response`, about to become the plain-text 404 for a subresource request,
 * without the headers that describe what a response-stage cache stored
 * rather than the plain-text body:
 *
 * - for a `/404` match, which Next.js answers before it runs the page, the
 *   page's validators (`ETag`, `Last-Modified`) and a stored redirect's
 *   target (`Location`, `Refresh`);
 * - for a stored `notFound` 404 page, or the cache's 304 for it, the page's
 *   validators.
 *
 * The plain-text 404 the page handler answered a `notFound` with itself keeps
 * every header already set (getServerSideProps's own among them), as
 * Next.js's `is404Page` branch only overwrites the status, `Cache-Control`
 * and `Content-Type`.
 */
export function withoutStoredPagesResponseHeaders(
  response: Response,
  is404Route: boolean,
  notFoundRender: PagesNotFoundRenderKind | null,
): Response {
  const names = is404Route
    ? ["etag", "last-modified", "location", "refresh"]
    : notFoundRender === "page"
      ? ["etag", "last-modified"]
      : [];
  if (!names.some((name) => response.headers.has(name))) return response;
  return withHeaders(response, (headers) => {
    for (const name of names) headers.delete(name);
  });
}
