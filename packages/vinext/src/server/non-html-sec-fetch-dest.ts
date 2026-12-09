/**
 * `Sec-Fetch-Dest` values for subresource requests that can never render an
 * HTML response. Excludes destinations that can display HTML (`document`,
 * `iframe`, etc.) and `empty` (`fetch()`/XHR, including RSC requests).
 *
 * Ported from Next.js: packages/next/src/server/lib/is-non-html-sec-fetch-dest.ts
 */
const NON_HTML_SEC_FETCH_DESTS = new Set([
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

export function isNonHtmlSecFetchDest(value: string | null | undefined): boolean {
  return typeof value === "string" && NON_HTML_SEC_FETCH_DESTS.has(value);
}

/**
 * Whether a route miss gets the plain-text `"Not Found"` 404 instead of the
 * rendered not-found page: a GET or HEAD for a subresource that can't display
 * HTML (an image, a font, a manifest...). Next.js's router-server.ts checks
 * this before rendering the 404 route, and before its `_next/data` miss.
 */
export function isNonHtmlSubresourceRequest(
  method: string | undefined,
  secFetchDest: string | string[] | null | undefined,
): boolean {
  return (
    (method === "GET" || method === "HEAD") &&
    typeof secFetchDest === "string" &&
    isNonHtmlSecFetchDest(secFetchDest)
  );
}
