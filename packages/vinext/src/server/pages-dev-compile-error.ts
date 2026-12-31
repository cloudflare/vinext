import { VINEXT_PAGES_DEV_COMPILE_ERROR_HEADER } from "./headers.js";
import { withHeaders } from "./pages-not-found-render.js";

/**
 * Development: `response`, the page handler's answer for a page that fails to
 * compile, marked with the handler's `token` (see
 * VINEXT_PAGES_DEV_COMPILE_ERROR_HEADER).
 */
export function markPagesDevCompileError(response: Response, token: string): Response {
  return withHeaders(response, (headers) =>
    headers.set(VINEXT_PAGES_DEV_COMPILE_ERROR_HEADER, token),
  );
}

/**
 * `response` as the page handler returns it: the marker stays when it holds
 * the handler's `token`, and a copy page code set is dropped.
 */
export function settlePagesDevCompileErrorMarker(
  response: Response,
  token: string | undefined,
): Response {
  const value = response.headers.get(VINEXT_PAGES_DEV_COMPILE_ERROR_HEADER);
  if (value === null || (token !== undefined && value === token)) return response;
  return withHeaders(response, (headers) => headers.delete(VINEXT_PAGES_DEV_COMPILE_ERROR_HEADER));
}

/** Whether the page handler marked `response`, and `response` without the marker. */
export function takePagesDevCompileErrorMarker(response: Response): {
  compileError: boolean;
  response: Response;
} {
  if (!response.headers.has(VINEXT_PAGES_DEV_COMPILE_ERROR_HEADER)) {
    return { compileError: false, response };
  }
  return {
    compileError: true,
    response: withHeaders(response, (headers) =>
      headers.delete(VINEXT_PAGES_DEV_COMPILE_ERROR_HEADER),
    ),
  };
}
