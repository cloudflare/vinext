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

/** `response` marked as the 404 a getStaticProps or getServerSideProps `notFound` answers with. */
export function markPagesNotFoundRender(response: Response): Response {
  return withHeaders(response, (headers) => headers.set(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER, "1"));
}

/** Whether `response` is a marked `notFound` 404, and `response` without the internal marker. */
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
    isNotFoundRender: response.status === 404,
    response: withHeaders(response, (headers) =>
      headers.delete(VINEXT_PAGES_NOT_FOUND_RENDER_HEADER),
    ),
  };
}
