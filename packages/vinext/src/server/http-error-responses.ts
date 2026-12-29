/**
 * Shared HTTP error response builders.
 *
 * Centralizes the canonical `new Response("...", { status: 4xx | 5xx })` patterns
 * that previously were scattered across server modules. Each helper standardizes
 * the canonical body for its status; the optional `headers` argument lets callers
 * merge middleware/middleware-context headers without re-implementing the
 * `new Response(...)` boilerplate.
 *
 * Sites with route-specific bodies (e.g. `"404 - API route not found"`,
 * generated worker templates) intentionally remain inline
 * because their bodies are either tested-against fixtures or run inside template
 * strings that have no access to runtime imports.
 *
 * Follow-up to #1058 / #1071 / #1078, which extracted the first batch of these
 * helpers (action/page error responses, `forbiddenResponse`, `payloadTooLargeResponse`).
 */

type ErrorResponseInit = {
  headers?: HeadersInit;
};

const METHOD_NOT_ALLOWED_BODY_HEADERS = [
  "content-encoding",
  "content-length",
  "content-range",
  "content-type",
  "transfer-encoding",
] as const;

export function sanitizeMethodNotAllowedHeaders(headers: Headers, allowedMethods: string): void {
  for (const name of METHOD_NOT_ALLOWED_BODY_HEADERS) headers.delete(name);
  headers.set("Allow", allowedMethods);
  headers.set("Content-Type", "text/plain; charset=utf-8");
}

/**
 * Build a 400 Bad Request plain-text response.
 *
 * Used for malformed percent-encoding, invalid HTTP methods (where Next.js
 * returns 400), and other request-shape validation failures.
 */
export function badRequestResponse(init?: ErrorResponseInit): Response {
  return new Response("Bad Request", { status: 400, headers: init?.headers });
}

/**
 * Build a 403 Forbidden plain-text response.
 *
 * Used by CSRF origin validation and dev-server origin checks.
 */
export function forbiddenResponse(): Response {
  return new Response("Forbidden", { status: 403, headers: { "Content-Type": "text/plain" } });
}

/**
 * Build a 404 Not Found plain-text response.
 *
 * The body matches Next.js's plain-text 404 response exactly. Next.js writes
 * `res.end('This page could not be found')` (no trailing period) for the
 * fallback 404 path; see in `.nextjs-ref`:
 *   - packages/next/src/server/route-modules/pages/pages-handler.ts L121, L535
 *   - packages/next/src/build/templates/app-route.ts L170, L349
 *   - packages/next/src/build/templates/app-page.ts L701, L1043
 * (The React-rendered not-found component in `packages/next/src/client/components/builtin/not-found.tsx`
 * uses the same text with a trailing period — that variant is rendered as HTML,
 * not returned as the plain-text body.)
 *
 * The `headers` option lets call sites merge middleware response headers into
 * the 404, matching the pattern used by `app-rsc-handler` after a route match
 * fails but middleware has already contributed headers.
 */
export function notFoundResponse(init?: ErrorResponseInit): Response {
  return new Response("This page could not be found", {
    status: 404,
    headers: init?.headers,
  });
}

/**
 * Build a 404 plain-text response for invalid `_next/static/*` paths.
 *
 * Next.js short-circuits invalid `_next/static/*` requests with a plain-text
 * `"Not Found"` body (NOT the rendered HTML 404 page) — saves bandwidth on
 * what is almost certainly a misbehaving client requesting a stale chunk.
 *
 * Body and content-type match Next.js exactly:
 *   res.statusCode = 404
 *   res.setHeader('Content-Type', 'text/plain; charset=utf-8')
 *   res.end('Not Found')
 *
 * Pass the request `method` to answer a HEAD request without a body: a
 * Worker returns the Response as built, and its split stages drop HEAD bodies.
 *
 * @see packages/next/src/server/lib/router-server.ts in `.nextjs-ref`
 */
export function notFoundStaticAssetResponse(headers?: HeadersInit, method?: string): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.delete("content-encoding");
  responseHeaders.delete("content-length");
  responseHeaders.delete("transfer-encoding");
  responseHeaders.set("Content-Type", "text/plain; charset=utf-8");
  responseHeaders.set("Cache-Control", "private, no-cache, no-store, max-age=0, must-revalidate");
  return new Response(method?.toUpperCase() === "HEAD" ? null : "Not Found", {
    status: 404,
    headers: responseHeaders,
  });
}

/**
 * `Sec-Fetch-Dest` values for subresource requests that can never render an
 * HTML response. Excludes destinations that can display HTML (`document`,
 * `iframe`, etc.) and `empty` (`fetch()`/XHR, including RSC requests).
 *
 * @see packages/next/src/server/lib/is-non-html-sec-fetch-dest.ts in `.nextjs-ref`
 */
const NON_HTML_SEC_FETCH_DESTS: ReadonlySet<string> = new Set([
  "audio",
  "audioworklet",
  "font",
  "image",
  "json",
  "manifest",
  "paintworklet",
  "report",
  "script",
  "serviceworker",
  "sharedworker",
  "style",
  "track",
  "video",
  "webidentity",
  "worker",
  "xslt",
]);

/**
 * Whether a route miss should get the plain-text `"Not Found"` 404 instead of
 * the rendered not-found page: a GET or HEAD whose `Sec-Fetch-Dest` names a
 * subresource that can't display HTML (an image, a font, a manifest...).
 * Next.js checks this in router-server.ts before rendering the 404 route,
 * and answers with the same response as an invalid `_next/static/*` path.
 *
 * @see packages/next/src/server/lib/router-server.ts in `.nextjs-ref`
 */
export function isNonHtmlSubresourceRequest(
  method: string | undefined,
  secFetchDest: string | string[] | null | undefined,
): boolean {
  return (
    (method === "GET" || method === "HEAD") &&
    typeof secFetchDest === "string" &&
    NON_HTML_SEC_FETCH_DESTS.has(secFetchDest)
  );
}

/**
 * Whether a render of the Pages `/404` page should get the plain-text 404
 * instead, as in Next.js base-server.ts: `is404Page && !isNextDataRequest &&
 * !isRSCRequest`, then `isNonHtmlSecFetchDest()`. A `_next/data` request is a
 * data request there only for a page with getStaticProps or
 * getServerSideProps (`isSSG || hasServerProps`), so `isPageDataRequest` is
 * that. `isRscRequest` is whether the request had `RSC: 1` before or after
 * middleware.
 *
 * @see packages/next/src/server/base-server.ts in `.nextjs-ref`
 */
export function isPages404SubresourceRequest(
  method: string | undefined,
  secFetchDest: string | string[] | null | undefined,
  isRscRequest: boolean,
  isPageDataRequest: boolean,
): boolean {
  return !isPageDataRequest && !isRscRequest && isNonHtmlSubresourceRequest(method, secFetchDest);
}

/**
 * Build a 405 Method Not Allowed plain-text response with the `Allow` header set.
 *
 * `allowedMethods` is rendered as the comma-separated `Allow` header value.
 * Existing headers (e.g. middleware response headers) can be merged via `init.headers`;
 * the `Allow` header takes precedence and overwrites any colliding entry.
 */
export function methodNotAllowedResponse(
  allowedMethods: string,
  init?: ErrorResponseInit,
): Response {
  const headers = new Headers(init?.headers);
  sanitizeMethodNotAllowedHeaders(headers, allowedMethods);
  return new Response("Method Not Allowed", { status: 405, headers });
}

/**
 * Build a 413 Payload Too Large plain-text response.
 *
 * Used by server action body-size enforcement.
 */
export function payloadTooLargeResponse(): Response {
  return new Response("Payload Too Large", { status: 413 });
}

/**
 * Build a 500 Internal Server Error plain-text response.
 *
 * The `message` argument lets dev-mode handlers surface failure details while
 * production paths fall back to the canonical body. Pass `undefined` (or omit)
 * to use the canonical "Internal Server Error" body.
 */
export function internalServerErrorResponse(message?: string, init?: ErrorResponseInit): Response {
  return new Response(message ?? "Internal Server Error", {
    status: 500,
    headers: init?.headers,
  });
}

/**
 * Dev: a Pages css-global error (a compilation error of the page `next dev`
 * reports) as plain text, for a response no error page renders it in.
 */
export function pagesDevGlobalCssImportErrorResponse(message: string): Response {
  return new Response(message, {
    status: 500,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}
