/**
 * Helpers for the Pages Router `/_next/data/{buildId}/{...page}.json` endpoint.
 *
 * Next.js uses this endpoint for client-side navigations in the Pages Router:
 * `next/link` and `router.push()` fetch `pageProps` from this URL instead of
 * doing a full HTML navigation. The server must:
 *   1. Match the URL pattern and extract the page pathname (with the buildId
 *      and `.json` extension removed, locale prefix preserved).
 *   2. Normalize the URL BEFORE middleware runs so middleware sees the page
 *      path (e.g. `/about`) rather than the raw `/_next/data/.../about.json`.
 *   3. Invoke the same `getServerSideProps` / `getStaticProps` machinery as
 *      the HTML page and serialize the resulting props as a JSON envelope:
 *      `{ pageProps: ... }` with `Content-Type: application/json`.
 *
 * Ported from Next.js:
 *   - `packages/next/src/server/normalizers/request/next-data.ts` — prefix/suffix matcher.
 *   - `packages/next/src/server/base-server.ts` (`handleNextDataRequest`) — pipeline normalization.
 *   - `packages/next/src/server/render.tsx` — JSON envelope emission (`isNextDataRequest`).
 */

import { NEXTJS_DEPLOYMENT_ID_HEADER } from "./headers.js";
import {
  isNonHtmlSubresourceRequest,
  notFoundStaticAssetResponse,
} from "./http-error-responses.js";
import { hasBasePath, restoreBasePath, stripBasePath } from "../utils/base-path.js";
import { MIDDLEWARE_SKIP_HEADER } from "../utils/protocol-headers.js";
import {
  cloneRequestWithHeaders,
  cloneRequestWithUrl,
  hasUrlParserDotSegment,
} from "./request-pipeline.js";

const NEXT_DATA_PREFIX = "/_next/data/";
const NEXT_DATA_SUFFIX = ".json";

type NextDataMatch = {
  /**
   * The normalized page pathname (with leading slash, no trailing slash,
   * `.json` stripped, buildId stripped). For locale-prefixed requests like
   * `/_next/data/<buildId>/en/about.json` this is `/en/about` — locale
   * handling is done downstream by the existing `resolvePagesI18nRequest`
   * pipeline so this helper does not need to know about i18n config.
   */
  pagePathname: string;
};

/**
 * Returns true if the pathname looks like a `_next/data` request, regardless
 * of buildId. Used by the request pipeline to short-circuit before middleware
 * even when the buildId is wrong (so we can still return a 404 JSON response).
 */
export function isNextDataPathname(pathname: string): boolean {
  return pathname.startsWith(NEXT_DATA_PREFIX) && pathname.endsWith(NEXT_DATA_SUFFIX);
}

/**
 * WHATWG URL parsing removes TAB, LF, and CR characters. Reject paths where
 * that normalization would manufacture the internal Pages data namespace.
 */
export function urlParserCreatesPagesDataPath(pathname: string): boolean {
  const parsedPathname = pathname.replaceAll("\t", "").replaceAll("\n", "").replaceAll("\r", "");
  return (
    pathname !== parsedPathname &&
    !isNextDataPathname(pathname) &&
    isNextDataPathname(parsedPathname)
  );
}

/**
 * Keep URL-parser-ignored characters encoded until route matching decodes the
 * captured parameter. Passing them literally to `new URL()` would remove them.
 */
export function encodeUrlParserIgnoredCharacters(pathname: string): string {
  return pathname.replaceAll("\t", "%09").replaceAll("\n", "%0A").replaceAll("\r", "%0D");
}

/**
 * Parse `/_next/data/<buildId>/<...page>.json` and return the normalized page
 * pathname. Returns `null` if the pathname does not match the pattern or if
 * the buildId segment does not match the server's buildId.
 *
 * The returned `pagePathname` is the page route path Next.js would render for
 * the equivalent HTML navigation — including any locale prefix, which is then
 * stripped by `resolvePagesI18nRequest` downstream.
 *
 * `/_next/data/<buildId>/about.json`         → `/about`
 * `/_next/data/<buildId>/en/about.json`      → `/en/about`
 * `/_next/data/<buildId>/index.json`         → `/`
 * `/_next/data/<buildId>/en.json`            → `/en`
 * `/_next/data/<wrong-id>/about.json`        → null
 * `/_next/data/<buildId>/about`              → null  (missing .json suffix)
 * `/_next/data/<buildId>/blog/...json`       → null  (strips to a dot segment)
 *
 * `decoded` marks a percent-decoded copy of a pathname whose raw form already
 * parsed: a `%2e` left in it was `%252e` on the wire, an ordinary character.
 */
export function parseNextDataPathname(
  pathname: string,
  buildId: string,
  decoded = false,
): NextDataMatch | null {
  if (!buildId) return null;
  if (!isNextDataPathname(pathname)) return null;

  const expectedPrefix = `${NEXT_DATA_PREFIX}${buildId}/`;
  // `/_next/data/<buildId>.json` (no trailing slash) is not a valid data req.
  if (!pathname.startsWith(expectedPrefix)) return null;

  const rest = pathname.slice(expectedPrefix.length, -NEXT_DATA_SUFFIX.length);
  // The URL was canonicalized with `.json` attached, so removing it can leave
  // a dot segment (`blog/...json` -> `blog/..`). The page URL built from it
  // would resolve to another page than the one config rules and middleware
  // matchers see. No page's data URL strips to one.
  if (!decoded && hasUrlParserDotSegment(rest)) return null;
  return pageFromNextDataRest(rest);
}

/**
 * The page pathname a `_next/data` URL addresses, whatever its buildId. Next.js
 * compiles every middleware matcher with an optional `/_next/data/<buildId>`
 * prefix and `.json` suffix, so a matcher written for `/admin` also guards that
 * page's data URL, even one with a stale buildId. Middleware matching uses this
 * when the request reaches middleware with its raw data URL
 * (`skipProxyUrlNormalize`).
 * https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/analysis/get-page-static-info.ts
 */
export function nextDataMiddlewareMatchPathname(pathname: string): string | null {
  if (!isNextDataPathname(pathname)) return null;
  const buildIdEnd = pathname.indexOf("/", NEXT_DATA_PREFIX.length);
  if (buildIdEnd <= NEXT_DATA_PREFIX.length) return null;
  const rest = pathname.slice(buildIdEnd + 1, -NEXT_DATA_SUFFIX.length);
  if (hasUrlParserDotSegment(rest)) return null;
  return pageFromNextDataRest(rest)?.pagePathname ?? null;
}

function pageFromNextDataRest(rest: string): NextDataMatch | null {
  // Empty rest (`/_next/data/<buildId>/.json`) is not a valid page path.
  if (rest.length === 0) return null;

  // Next.js denormalizes `index` to `/` to mirror file-system page paths
  // (`pages/index.tsx` → `/`). See `denormalizePagePath` in Next.js.
  if (rest === "index") return { pagePathname: "/" };
  if (rest.endsWith("/index")) return { pagePathname: `/${rest.slice(0, -"/index".length)}` };

  // The encoder (`getAssetPathFromRoute` in Next.js / `buildPagesDataPath` in
  // vinext) prefixes any path beginning with `index` with an extra `index/`
  // segment so an explicit `pages/index/foo.tsx` page (route `/index/foo`)
  // round-trips through the data URL without colliding with `/foo`. Strip
  // that prefix here.
  if (rest.startsWith("index/")) return { pagePathname: `/${rest.slice("index/".length)}` };

  return { pagePathname: `/${rest}` };
}

export function normalizeNextDataPagePathname(pagePathname: string, trailingSlash = false): string {
  if (!trailingSlash || pagePathname === "/" || pagePathname.endsWith("/")) return pagePathname;
  return `${pagePathname}/`;
}

/**
 * Next.js only applies `trailingSlash` while normalizing a data URL for
 * middleware when proxy URL normalization is enabled. With
 * `skipProxyUrlNormalize`, the data route must retain the page's canonical
 * pathname without adding a slash.
 */
export function shouldAddTrailingSlashToPagesDataPath(
  hasMiddleware: boolean,
  trailingSlash: boolean,
  skipProxyUrlNormalize: boolean,
): boolean {
  return hasMiddleware && trailingSlash && !skipProxyUrlNormalize;
}

/**
 * Build a `_next/data` JSON response from the full Pages props object returned
 * through `_app.getInitialProps`. Next.js serializes the same outer props
 * object that would be passed to `<App />`, so custom app-level props remain
 * siblings of `pageProps` in the data envelope.
 */
export function buildNextDataPropsJsonResponse(
  props: Record<string, unknown>,
  safeJsonStringify: (value: unknown) => string,
  init?: ResponseInit,
): Response {
  // Serialize even when the body is dropped below: Next.js builds the JSON
  // payload first, so props it can't serialize still fail the request.
  const json = safeJsonStringify(props);
  const status = init?.status ?? 200;
  const headers = new Headers(init?.headers);
  headers.set("Content-Type", "application/json");
  // Fetch rejects any body with these statuses. Next.js sends the payload on a
  // Node response, which drops it for 204 and 304, so keep the status (as the
  // Pages Node compat layer does for 205 too) and send no body. Framing headers
  // getServerSideProps set would describe bytes that never arrive.
  const body = status === 204 || status === 205 || status === 304 ? null : json;
  if (body === null) {
    headers.delete("content-encoding");
    headers.delete("content-length");
    headers.delete("transfer-encoding");
  }
  return new Response(body, {
    status,
    statusText: init?.statusText,
    headers,
  });
}

/**
 * Whether a render for a `_next/data` request answered with the JSON data
 * representation, judged from the response itself. A page that answers a
 * data URL with its HTML document (`/500`) carries an HTML content type.
 */
export function isNextDataJsonResponse(response: Response): boolean {
  const contentType = response.headers.get("content-type");
  if (!contentType) return false;
  const semicolon = contentType.indexOf(";");
  const mediaType = semicolon === -1 ? contentType : contentType.slice(0, semicolon);
  return mediaType.trim().toLowerCase() === "application/json";
}

/**
 * Build the 404 response Next.js returns for an unknown `_next/data` page.
 * Next.js renders this as a normal 404 page, but the body shape that clients
 * see for a missing page-data endpoint is the literal string `"{ }"` for the
 * body and a 404 status with `application/json` so client-side hard-navigation
 * fallback fires (see `__N_SSP` handling in `router.ts`).
 *
 * We match Next.js' behavior: 404 status + JSON content type. The body is an
 * empty JSON object so clients that blindly call `res.json()` do not throw
 * before checking the status code.
 */
export function buildNextDataNotFoundResponse(): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  // Mirror Next.js pages-handler.ts: always include x-nextjs-deployment-id so
  // the client router can detect a new deployment and trigger a hard navigation
  // instead of silently rendering stale data (deployment-skew protection).
  // Fixes #1829.
  const deploymentId = process.env.__VINEXT_DEPLOYMENT_ID || process.env.NEXT_DEPLOYMENT_ID;
  if (deploymentId) {
    headers[NEXTJS_DEPLOYMENT_ID_HEADER] = deploymentId;
  }
  return new Response("{}", { status: 404, headers });
}

/**
 * The 404 for a `_next/data` URL with another buildId (or a malformed one).
 * Next.js doesn't normalize such a URL (resolve-routes.ts), so it reaches
 * router-server.ts's 404 case, where a subresource (an image, a font...) gets
 * the plain-text 404 (`isNonHtmlSecFetchDest()`). Anything else keeps the
 * JSON miss.
 */
export function buildStaleNextDataNotFoundResponse(
  method: string | undefined,
  secFetchDest: string | string[] | null | undefined,
): Response {
  return isNonHtmlSubresourceRequest(method, secFetchDest)
    ? notFoundStaticAssetResponse(undefined, method)
    : buildNextDataNotFoundResponse();
}

/**
 * The request a Route Handler sees for a `_next/data` request it answers.
 * resolve-routes.ts normalizes the data path only for routing and sets
 * `x-nextjs-data` on the request. A Node handler's request.url is the raw
 * data URL (NextRequestAdapter builds it from `initURL`), while an edge
 * handler sees the normalized page URL (next-server.ts `runEdgeFunction`, then
 * web/adapter.ts). `dataPathname` is the raw data pathname.
 */
export function nextDataRouteHandlerRequest(
  request: Request,
  routeHandlerUrl: URL,
  dataPathname: string,
  runtime: "edge" | "node",
): Request {
  const url = new URL(routeHandlerUrl);
  if (runtime === "node") url.pathname = dataPathname;
  const headers = new Headers(request.headers);
  headers.set("x-nextjs-data", "1");
  return cloneRequestWithHeaders(cloneRequestWithUrl(request, url.href), headers);
}

export function buildMiddlewarePrefetchSkipResponse(matchedPathname: string): Response {
  return new Response("{}", {
    headers: {
      "Content-Type": "application/json",
      "x-matched-path": matchedPathname,
      [MIDDLEWARE_SKIP_HEADER]: "1",
      "Cache-Control": "private, no-cache, no-store, max-age=0, must-revalidate",
    },
  });
}

// ---------------------------------------------------------------------------
// normalizePagesDataRequest
// ---------------------------------------------------------------------------

type NormalizePagesDataRequestResult =
  | {
      isDataReq: false;
      request: Request;
      normalizedPathname: null;
      search: "";
      notFoundResponse: null;
    }
  | {
      isDataReq: true;
      request: Request;
      normalizedPathname: null;
      search: string;
      notFoundResponse: Response;
    }
  | {
      isDataReq: true;
      request: Request;
      normalizedPathname: string;
      search: string;
      notFoundResponse: null;
    };

/**
 * Detect and normalize `/_next/data/<buildId>/<page>.json` requests in one
 * place so the Pages Router pipeline and middleware shim do not need to know
 * about the data-endpoint protocol.
 *
 * Returns:
 * - `isDataReq: false, notFoundResponse: null` — not a data request.
 * - `isDataReq: true, normalizedPathname: null` — looks like a data URL but
 *   the buildId does not match. Callers may defer `notFoundResponse` until
 *   after middleware so `skipProxyUrlNormalize` middleware can intercept the
 *   original URL.
 * - `isDataReq: true` — valid data request; `request` is re-pointed at the
 *   normalized page path, `normalizedPathname` carries the bare page path, and
 *   `search` carries the original query string for callers that need to
 *   preserve it.
 *
 * Extracted from `entries/pages-server-entry.ts` so both `renderPage` and
 * `runMiddleware` share a single implementation.
 */
export function normalizePagesDataRequest(
  request: Request,
  buildId: string | null,
  basePath = "",
  trailingSlash = false,
): NormalizePagesDataRequestResult {
  const reqUrl = new URL(request.url);
  const hadBasePath = !!basePath && hasBasePath(reqUrl.pathname, basePath);
  const dataPathname = basePath ? stripBasePath(reqUrl.pathname, basePath) : reqUrl.pathname;
  if (!isNextDataPathname(dataPathname)) {
    return {
      isDataReq: false,
      request,
      normalizedPathname: null,
      search: "",
      notFoundResponse: null,
    };
  }
  const dataMatch = buildId ? parseNextDataPathname(dataPathname, buildId) : null;
  if (!dataMatch) {
    return {
      isDataReq: true,
      request,
      normalizedPathname: null,
      search: reqUrl.search,
      notFoundResponse: buildStaleNextDataNotFoundResponse(
        request.method,
        request.headers.get("sec-fetch-dest"),
      ),
    };
  }
  const pagePathname = normalizeNextDataPagePathname(dataMatch.pagePathname, trailingSlash);
  const normalizedUrl = new URL(reqUrl);
  normalizedUrl.pathname = hadBasePath ? restoreBasePath(pagePathname, basePath) : pagePathname;
  return {
    isDataReq: true,
    request: cloneRequestWithUrl(request, normalizedUrl.href),
    normalizedPathname: pagePathname,
    search: reqUrl.search,
    notFoundResponse: null,
  };
}
