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
 * A value for the page handler to mark its own `notFound` 404s with, which
 * page code can't know. The handler keeps the marker only on responses that
 * hold it (`settlePagesNotFoundRenderMarker`).
 */
export function createPagesNotFoundRenderToken(): string {
  return crypto.randomUUID();
}

/**
 * `response` marked, with the page handler's `token`, as the 404 a
 * getStaticProps or getServerSideProps `notFound` answers with.
 */
export function markPagesNotFoundRender(response: Response, token: string): Response {
  return withHeaders(response, (headers) =>
    headers.set(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER, token),
  );
}

/**
 * `response` as the page handler returns it: the marker becomes `1` when it
 * holds the handler's `token`, and a copy page code set (through
 * getServerSideProps or getInitialProps response headers) is dropped.
 */
export function settlePagesNotFoundRenderMarker(
  response: Response,
  token: string | undefined,
): Response {
  const value = response.headers.get(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER);
  if (value === null) return response;
  return withHeaders(response, (headers) =>
    token !== undefined && value === token
      ? headers.set(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER, "1")
      : headers.delete(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER),
  );
}

/**
 * Whether `response` is a marked `notFound` 404, and `response` without the
 * internal marker. A response-stage cache answers a conditional request for a
 * stored 404 page with a 304 that keeps its headers, so a marked 304 counts too.
 */
export function takePagesNotFoundRenderMarker(response: Response): {
  isNotFoundRender: boolean;
  response: Response;
} {
  if (!response.headers.has(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER)) {
    return { isNotFoundRender: false, response };
  }
  return {
    // Only the page handler's 404 counts; a copy of the header on anything
    // else is ignored.
    isNotFoundRender: response.status === 404 || response.status === 304,
    response: withHeaders(response, (headers) =>
      headers.delete(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER),
    ),
  };
}

/**
 * `response` without the page's validators (`ETag`, `Last-Modified`), for a
 * plain-text 404 that replaces its body.
 */
export function withoutPagesPageValidators(response: Response): Response {
  if (!response.headers.has("etag") && !response.headers.has("last-modified")) return response;
  return withHeaders(response, (headers) => {
    headers.delete("etag");
    headers.delete("last-modified");
  });
}
