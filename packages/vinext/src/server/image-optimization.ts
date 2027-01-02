/**
 * Image optimization request handler.
 *
 * Handles `/_next/image?url=...&w=...&q=...` requests. In production
 * on Cloudflare Workers, uses the Images binding (`env.IMAGES`) to
 * resize and transcode on the fly. On other runtimes (Node.js dev/prod
 * server), serves the original file as a passthrough with appropriate
 * Cache-Control headers.
 *
 * Format negotiation: inspects the `Accept` header and serves AVIF, WebP,
 * or JPEG depending on client support.
 *
 * Security: All image responses include Content-Security-Policy and
 * X-Content-Type-Options headers to prevent XSS via SVG or Content-Type
 * spoofing. SVG content is blocked by default (following Next.js behavior).
 * When `dangerouslyAllowSVG` is enabled in next.config.js, SVGs are served
 * as-is (no transformation) with security headers applied.
 *
 * Like Next.js, formats it does not optimize (SVG, ICO, ICNS, BMP, JPEG XL,
 * HEIC) and animated images are served as-is too.
 */

import { isAnimatedImage } from "./image-animation.js";
import { ImageSourceReader, ImageSourceTooLargeError } from "./image-source-reader.js";
import { hasLocalMatch, type LocalPattern } from "./image-local-patterns.js";
import { decodePercentEncodedUnreserved } from "../routing/utils.js";
import { setCacheStateHeaders } from "./cache-headers.js";
import { badRequestResponse } from "./http-error-responses.js";
import { isFreshForEtag } from "./http-conditional.js";

/** The pathname that triggers image optimization (matches Next.js). */
export const IMAGE_OPTIMIZATION_PATH = "/_next/image";

/**
 * Vinext-prefixed alias for the image optimization endpoint. Accepted
 * alongside IMAGE_OPTIMIZATION_PATH so apps that wire image URLs to the
 * vinext-prefixed path continue to work; emit IMAGE_OPTIMIZATION_PATH
 * for any newly generated URLs.
 */
export const VINEXT_IMAGE_OPTIMIZATION_PATH = "/_vinext/image";

/**
 * Representation headers belong to the image, not to the config or middleware
 * headers staged for the image endpoint's response. Next.js drops middleware's
 * Content-Encoding, Transfer-Encoding (ipcForbiddenHeaders) and Content-Length
 * (resolve-routes.ts). A configured Content-Range is kept, as the image
 * optimizer's sendResponse never replaces it.
 */
export const IMAGE_REPRESENTATION_HEADER_NAMES: ReadonlySet<string> = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
]);

/**
 * Returns true when `pathname` is either supported image optimization
 * endpoint.
 *
 * A single trailing slash is accepted (`/_next/image/`): with
 * `trailingSlash: true`, Next.js 308-redirects `/_next/image?url=...` to
 * `/_next/image/?url=...` and then serves the slashed form — its route
 * matching strips a trailing slash before matching internal paths (see
 * getItem in packages/next/src/server/lib/router-utils/filesystem.ts).
 * Rejecting the slashed form 404'd every dev-mode next/image request under
 * `trailingSlash: true`.
 */
export function isImageOptimizationPath(pathname: string): boolean {
  if (pathname.length > 1 && pathname.endsWith("/")) {
    pathname = pathname.slice(0, -1);
  }
  return pathname === IMAGE_OPTIMIZATION_PATH || pathname === VINEXT_IMAGE_OPTIMIZATION_PATH;
}

/**
 * Image security configuration from next.config.js `images` section.
 * Controls SVG handling and security headers for the image endpoint.
 */
export type ImageConfig = {
  /** Allowed device widths. Defaults to Next.js device sizes. */
  deviceSizes?: number[];
  /** Allowed fixed-image widths. Defaults to Next.js image sizes. */
  imageSizes?: number[];
  /**
   * Allowed output qualities. When set, only the listed qualities are
   * accepted, as in Next.js. When unset, any quality from 1-100 is accepted.
   *
   * Intentional divergence from Next.js 16, which defaults this to `[75]`:
   * vinext keeps the Next.js 14/15 behaviour for an unset list so apps that
   * adopt vinext from those versions and pass `quality={N}` keep working
   * instead of getting 400s. Apps opt into Next.js 16's strict list by
   * configuring `images.qualities`.
   */
  qualities?: number[];
  /**
   * Local sources the endpoint may serve, resolved like Next.js: an app list
   * gains the static-import pattern, and an unset list becomes
   * DEFAULT_LOCAL_PATTERNS when checked.
   */
  localPatterns?: LocalPattern[];
  /** Allow SVG through the image optimization endpoint. Default: false. */
  dangerouslyAllowSVG?: boolean;
  /**
   * Allow image optimization for hostnames that resolve to private IP addresses.
   * Default: false.
   *
   * Note: This field is currently reserved for future server-side remote-image
   * fetching. vinext's image optimization endpoint only serves local files, so
   * there is no active server-side SSRF vector — the flag is consumed client-side
   * via the image shim instead.
   */
  dangerouslyAllowLocalIP?: boolean;
  /** Content-Disposition header value. Default: "inline". */
  contentDispositionType?: "inline" | "attachment";
  /** Content-Security-Policy header value. Default: "script-src 'none'; frame-src 'none'; sandbox;" */
  contentSecurityPolicy?: string;
  /** Least max-age, in seconds, of an image served as-is. Default: 14400. */
  minimumCacheTTL?: number;
  /**
   * Most bytes of a GIF, PNG or WebP source read for optimization before
   * answering 413. Default: 50000000.
   */
  maximumResponseBody?: number;
  /** Most redirects of a local source followed before answering 508. Default: 3. */
  maximumRedirects?: number;
};

/**
 * Next.js default device sizes and image sizes.
 * These are the allowed widths for image optimization when no custom
 * config is provided. Matches Next.js defaults exactly.
 */
export const DEFAULT_DEVICE_SIZES = [640, 750, 828, 1080, 1200, 1920, 2048, 3840];
export const DEFAULT_IMAGE_SIZES = [32, 48, 64, 96, 128, 256, 384];
const DEV_BLUR_MAX_WIDTH = 8;
const DEV_BLUR_QUALITY = 70;

export type ParseImageParamsOptions = {
  isDev?: boolean;
  /** `images.localPatterns`; DEFAULT_LOCAL_PATTERNS when unset. */
  localPatterns?: LocalPattern[];
};

export function resolveDevImageRedirect(
  requestUrl: URL,
  allowedWidths: number[] = [...DEFAULT_DEVICE_SIZES, ...DEFAULT_IMAGE_SIZES],
  allowedQualities?: number[],
  options: ParseImageParamsOptions = { isDev: true },
): string | null {
  const params = parseImageParams(requestUrl, allowedWidths, allowedQualities, options);
  if (!params) return null;
  if (
    params.imageUrl.startsWith("/@") ||
    params.imageUrl.startsWith("/__vite") ||
    params.imageUrl.startsWith("/node_modules")
  ) {
    return null;
  }
  const resolved = new URL(params.imageUrl, requestUrl.origin);
  if (resolved.origin !== requestUrl.origin) return null;
  return resolved.pathname + resolved.search;
}

const IMAGE_OPTIMIZATION_SIGNAL = Symbol.for("vinext.image-optimization-signal");

export type ImageOptimizationSignal = {
  /** next.config and middleware response headers to send with the image. */
  middlewareHeaders: Headers;
  /** The request headers after middleware's overrides, when it set any. */
  requestHeaders: Headers | null;
  /** The image query after middleware and rewrites. */
  search: string;
};

/**
 * Mark the App Router's image endpoint response once the request has passed
 * middleware and rewrites. A host that serves images itself (the Node
 * production server) replaces the response with the image; other hosts send
 * the response unchanged. The symbol carries the signal across the built RSC
 * module boundary, so response headers cannot forge it.
 */
export function markImageOptimizationSignal(
  response: Response,
  signal: ImageOptimizationSignal,
): Response {
  Object.defineProperty(response, IMAGE_OPTIMIZATION_SIGNAL, { value: signal });
  return response;
}

/** Return the signal of a framework-created image endpoint response. */
export function readImageOptimizationSignal(response: Response): ImageOptimizationSignal | null {
  const signal: unknown = Reflect.get(response, IMAGE_OPTIMIZATION_SIGNAL);
  if (typeof signal !== "object" || signal === null) return null;
  const { middlewareHeaders, requestHeaders, search } = signal as Partial<ImageOptimizationSignal>;
  return middlewareHeaders instanceof Headers &&
    (requestHeaders === null || requestHeaders instanceof Headers) &&
    typeof search === "string"
    ? { middlewareHeaders, requestHeaders, search }
    : null;
}

const IMAGE_OPTIMIZATION_SIGNAL_TRANSPORT_HEADER = "x-vinext-stage-image-optimization";

function isHeaderEntries(value: unknown): value is [string, string][] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "string" &&
        typeof entry[1] === "string",
    )
  );
}

/**
 * Carry a signal through the response-stage transport, which drops the
 * symbol. The signal rides in the body of the bodiless carrier, with the
 * carrier's status in the token-authenticated marker.
 */
export function serializeImageOptimizationSignalForTransport(
  response: Response,
  token: string,
): Response {
  const signal = readImageOptimizationSignal(response);
  if (signal === null) return response;
  const headers = new Headers(response.headers);
  headers.set(IMAGE_OPTIMIZATION_SIGNAL_TRANSPORT_HEADER, `${token}:${response.status}`);
  return new Response(
    JSON.stringify({
      middlewareHeaders: [...signal.middlewareHeaders],
      requestHeaders: signal.requestHeaders ? [...signal.requestHeaders] : null,
      search: signal.search,
    }),
    { headers },
  );
}

/** Restore and consume a signal returned by the trusted response-stage wrapper. */
export async function restoreImageOptimizationSignalFromTransport(
  response: Response,
  token: string,
): Promise<Response> {
  const marker = response.headers.get(IMAGE_OPTIMIZATION_SIGNAL_TRANSPORT_HEADER);
  // Non-standard responses such as Worker WebSocket upgrades cannot be
  // reconstructed, and can never carry the signal.
  if (marker === null || response.status < 200 || response.status > 599) return response;
  const headers = new Headers(response.headers);
  headers.delete(IMAGE_OPTIMIZATION_SIGNAL_TRANSPORT_HEADER);
  const prefix = `${token}:`;
  const status = marker.startsWith(prefix) ? Number(marker.slice(prefix.length)) : NaN;
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    // An application value under the reserved name stays inert.
    const body =
      response.status === 204 || response.status === 205 || response.status === 304
        ? null
        : response.body;
    return new Response(body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  }
  // The token authenticates this body as the response stage's own output.
  const transported: unknown = JSON.parse(await response.text());
  const { middlewareHeaders, requestHeaders, search } = (transported ?? {}) as Record<
    string,
    unknown
  >;
  if (
    !isHeaderEntries(middlewareHeaders) ||
    (requestHeaders !== null && !isHeaderEntries(requestHeaders)) ||
    typeof search !== "string"
  ) {
    throw new Error("Invalid image optimization signal from the response stage");
  }
  return markImageOptimizationSignal(new Response(null, { headers, status }), {
    middlewareHeaders: new Headers(middlewareHeaders),
    requestHeaders: requestHeaders ? new Headers(requestHeaders) : null,
    search,
  });
}

/**
 * Whether a local source's pipeline status carries the file's bytes. A no-body
 * success such as 204 serves no file, which Next.js rejects as an invalid
 * image.
 */
export function isImageSourceBodyStatus(status: number): boolean {
  return status >= 200 && status < 300 && status !== 204 && status !== 205;
}

/**
 * Whether a Route Handler's, API route's or page's pipeline status makes its
 * response the image source: any 2xx, as Next.js' fetchInternalImage reads it.
 * An empty body, such as a 204's, is then refused as an invalid internal
 * response.
 */
export function isRouteImageSourceStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

/**
 * The method Next.js' fetchInternalImage runs a local source with: the image
 * request's own, with HEAD run as GET.
 */
export function imageSourceMethod(request: Request): string {
  return request.method === "HEAD" ? "GET" : request.method;
}

const ROUTE_IMAGE_SOURCE = Symbol.for("vinext.routeImageSource");
const BUFFERED_IMAGE_SOURCE = Symbol.for("vinext.bufferedImageSource");

/**
 * Take the 2xx response a Route Handler, API route or page sent for a local
 * source as the image source, as Next.js' fetchInternalImage does. It keeps
 * only the body, the Cache-Control and the ETag: cookies and other headers the
 * route or middleware set are not sent with the image, and the declared
 * Content-Type and Content-Length are not trusted. handleImageOptimization
 * reads the body once, within `images.maximumResponseBody`, and types it by
 * its bytes.
 */
export function routeResponseImageSource(response: Response): Response {
  const headers = new Headers();
  for (const name of ["cache-control", "etag"]) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const source = new Response(response.body, { status: response.status, headers });
  Reflect.set(source, ROUTE_IMAGE_SOURCE, true);
  return source;
}

/** Whether a source is a route's response, taken by routeResponseImageSource. */
export function isRouteImageSource(source: Response): boolean {
  return Reflect.get(source, ROUTE_IMAGE_SOURCE) === true;
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Next.js's `getImageEtag`: a base64url SHA-256 of the image's bytes. */
async function imageEtag(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

/**
 * Next.js's `extractEtag`: the upstream ETag, base64url-encoded, or a SHA-256
 * of the bytes. Like Next.js, the value is sent as is, unquoted.
 */
async function routeImageSourceEtag(upstreamEtag: string | null, bytes: Uint8Array<ArrayBuffer>) {
  return upstreamEtag ? encodeUpstreamEtag(upstreamEtag) : imageEtag(bytes);
}

/** Next.js's `extractEtag` for a source that sent an ETag: it base64url-encodes it. */
export function encodeUpstreamEtag(upstreamEtag: string): string {
  return base64url(new TextEncoder().encode(upstreamEtag));
}

/**
 * Read a route's source whole, as Next.js' MockedResponse buffers it: a body
 * past `limit` answers 413, as Next.js does. The source is typed by its bytes
 * alone, as Next.js' detectContentType types it, and labelled with the length
 * read. Returns the buffered source, or the error response for the request.
 * Like Next.js, which destroys its mocked response when the image request is
 * aborted, an abort cancels the source, so a stalled or endless route stops.
 */
async function bufferRouteImageSource(
  source: Response,
  limit: number,
  signal: AbortSignal,
): Promise<Response> {
  // Like Next.js, a route that sends no body is an invalid internal response.
  if (!source.body) return invalidInternalResponse(400);
  let read: StreamRead | null;
  try {
    read = await readStreamWhole(source.body, signal, limit);
  } catch (error) {
    console.error("[vinext] Image source response failed:", error);
    return upstreamImageSourceFailedResponse();
  }
  // Nobody receives the response to an aborted request.
  if (signal.aborted) return upstreamImageSourceFailedResponse();
  if (read === null) return sourceTooLargeResponse();
  // Like Next.js' check of `mocked.res.buffers.length`, only a body that emits
  // no chunk is empty: an emitted zero-length chunk goes on to type checking.
  if (read.chunkCount === 0) return invalidInternalResponse(400);
  const { bytes } = read;
  const length = bytes.byteLength;
  const type = sniffImageContentType(bytes) ?? detectSvgContentType(bytes);
  // Like Next.js' imageOptimizerTransform, a source whose bytes are not one
  // image type, such as a page's HTML or a PDF, is not a valid image.
  if (type === null || !type.startsWith("image/")) return invalidImageSourceResponse();
  const headers = new Headers();
  headers.set("Content-Type", type);
  headers.set("Content-Length", String(length));
  const cacheControl = source.headers.get("Cache-Control");
  if (cacheControl !== null) headers.set("Cache-Control", cacheControl);
  headers.set("ETag", await routeImageSourceEtag(source.headers.get("ETag"), bytes));
  return replayBufferedImageSource({ bytes, headers });
}

/**
 * The SVG validator Next.js' detectContentType falls back to (its compiled
 * image-detector, from image-size) when no signature matches: an `<svg ...>`
 * element anywhere in the first 1000 bytes, decoded as UTF-8. It types an SVG
 * that starts with a BOM, whitespace or a comment. Next.js' other fallback
 * detectors are not ported.
 */
const SVG_DETECTION_LENGTH = 1000;
function detectSvgContentType(bytes: Uint8Array): string | null {
  return hasSvgRootElement(new TextDecoder().decode(bytes.subarray(0, SVG_DETECTION_LENGTH)))
    ? "image/svg+xml"
    : null;
}

/**
 * Whether `text` matches image-size's SVG root pattern,
 * `/<svg\s([^>"']|"[^"]*"|'[^']*')*>/`, in one pass: every `<svg` and
 * whitespace starts a scan outside quotes, and the scans are kept as the set
 * of quote states they are in, so overlapping starts cost nothing extra.
 */
function hasSvgRootElement(text: string): boolean {
  let outside = false;
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (outside && char === ">") return true;
    const nextOutside: boolean =
      (outside && char !== '"' && char !== "'") ||
      (inDouble && char === '"') ||
      (inSingle && char === "'") ||
      (i >= 4 && text.startsWith("<svg", i - 4) && /\s/.test(char));
    inDouble = (outside && char === '"') || (inDouble && char !== '"');
    inSingle = (outside && char === "'") || (inSingle && char !== "'");
    outside = nextOutside;
  }
  return false;
}

type StreamRead = { bytes: Uint8Array<ArrayBuffer>; chunkCount: number };

/**
 * Read a stream whole, with the number of chunks it emitted, zero-length ones
 * included. An abort of `signal` cancels it, and a pending read then settles
 * as done, so a stalled stream stops: null is returned without copying what
 * was read, and callers check `signal.aborted`. Past `limit` bytes the stream
 * is cancelled and null returned.
 */
async function readStreamWhole(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  limit = Infinity,
): Promise<StreamRead | null> {
  const reader = stream.getReader();
  const cancel = (reason?: unknown) => {
    reader.cancel(reason).catch(() => {
      /* the stream is discarded either way */
    });
  };
  const onAbort = () => cancel(signal.reason);
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  if (signal.aborted) return null;
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, chunkCount: chunks.length };
}

function upstreamImageSourceFailedResponse(): Response {
  return new Response('"url" parameter is valid but upstream response is invalid', {
    status: 500,
  });
}

type BufferedImageSource = { bytes: Uint8Array<ArrayBuffer>; headers: Headers };

function replayBufferedImageSource(buffered: BufferedImageSource): Response {
  const response = new Response(buffered.bytes, {
    status: 200,
    headers: new Headers(buffered.headers),
  });
  Reflect.set(response, BUFFERED_IMAGE_SOURCE, buffered);
  return response;
}

/** A fresh copy of a buffered route source, so it is never fetched twice. */
function replayImageSource(source: Response): Response | null {
  const buffered: unknown = Reflect.get(source, BUFFERED_IMAGE_SOURCE);
  return buffered ? replayBufferedImageSource(buffered as BufferedImageSource) : null;
}

/**
 * Body Next.js answers, with a 400, for a local source that answers 2xx with
 * no image: bytes that are not an image, or no file to serve.
 */
export const INVALID_IMAGE_SOURCE_MESSAGE = "The requested resource isn't a valid image.";

const INVALID_IMAGE_SOURCE = Symbol.for("vinext.invalidImageSource");

/**
 * The invalid-image 400. A source fetcher can return it for a source that
 * answers 2xx without an image file, and the image handler sends it as is.
 */
export function invalidImageSourceResponse(): Response {
  const response = new Response(INVALID_IMAGE_SOURCE_MESSAGE, { status: 400 });
  Reflect.set(response, INVALID_IMAGE_SOURCE, true);
  return response;
}

/**
 * Body Next.js answers for a local source whose internal response is not
 * usable: a status outside 200-299, or a body past the size limit.
 */
export const INTERNAL_RESPONSE_INVALID_MESSAGE =
  '"url" parameter is valid but internal response is invalid';

/**
 * The status Next.js answers a local source's non-2xx status with: the
 * source's own status from 400 up, and 500 below it, such as for a redirect
 * (`ImageError` in packages/next/src/server/image-optimizer/image-error.ts).
 */
export function internalResponseErrorStatus(sourceStatus: number): number {
  return sourceStatus >= 400 ? sourceStatus : 500;
}

/**
 * A bodiless response that carries a source's status outside 200-299 to the
 * image handler, which reports it, with the Location of a redirect, which the
 * handler follows. A status a Response can't be built with (0 from
 * `Response.error()`, a 101 upgrade) becomes the 500 it maps to.
 */
export function internalResponseStatusOnly(
  sourceStatus: number,
  location: string | null = null,
): Response {
  return new Response(null, {
    status:
      sourceStatus >= 200 && sourceStatus <= 599
        ? sourceStatus
        : internalResponseErrorStatus(sourceStatus),
    headers: location !== null && isImageRedirectStatus(sourceStatus) ? { Location: location } : {},
  });
}

/** Default of `images.maximumRedirects`, as in Next.js' image config. */
export const DEFAULT_MAXIMUM_REDIRECTS = 3;

/** Base a local source's Location resolves against (fetchInternalImage). */
const INTERNAL_IMAGE_BASE_URL = "http://n";

function isImageRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/**
 * What the image endpoint does with a local source that answered a redirect,
 * ported from fetchInternalImage and validateUrlParam (with `isRedirect`) in
 * packages/next/src/server/image-optimizer.ts:
 *
 * - `null`: not a redirect it follows (no or unparseable Location), so the
 *   status is reported like any other outside 200-299.
 * - `{ url }`: a local path to fetch next. Like Next.js, it skips
 *   `images.localPatterns`.
 * - `{ status, message }`: the error to answer with: 508 once
 *   `remainingRedirects` is spent, 400 for a Location Next.js rejects.
 *
 * An absolute http(s) Location, which Next.js fetches as a remote image, is
 * also `null`: vinext's endpoint fetches only local sources.
 */
export function resolveImageSourceRedirect(
  status: number,
  location: string | null,
  remainingRedirects: number,
): { url: string } | { status: number; message: string } | null {
  if (!isImageRedirectStatus(status) || !location) return null;
  if (!URL.canParse(location, INTERNAL_IMAGE_BASE_URL)) return null;
  if (remainingRedirects <= 0) {
    return { status: 508, message: INTERNAL_RESPONSE_INVALID_MESSAGE };
  }
  if (location.length > 3072) {
    return { status: 400, message: '"url" parameter is too long' };
  }
  if (location.startsWith("//")) {
    return { status: 400, message: PROTOCOL_RELATIVE_URL_MESSAGE };
  }
  if (location.startsWith("/")) {
    // As for the `url` parameter (parseImageParams), a backslash or dot
    // segment must not turn the path into another origin.
    const normalized = location.replaceAll("\\", "/");
    const resolved = new URL(normalized, INTERNAL_IMAGE_BASE_URL);
    if (
      normalized.startsWith("//") ||
      resolved.origin !== INTERNAL_IMAGE_BASE_URL ||
      resolved.pathname.startsWith("//")
    ) {
      return { status: 400, message: PROTOCOL_RELATIVE_URL_MESSAGE };
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(resolved.pathname);
    } catch {
      return { status: 500, message: '"url" parameter is valid but upstream response is invalid' };
    }
    if (RECURSIVE_IMAGE_URL_RE.test(pathname)) {
      return { status: 400, message: '"url" parameter cannot be recursive' };
    }
    return { url: normalized };
  }
  let protocol: string;
  try {
    protocol = new URL(location).protocol;
  } catch {
    return { status: 400, message: '"url" parameter is invalid' };
  }
  if (protocol !== "http:" && protocol !== "https:") {
    return { status: 400, message: '"url" parameter is invalid' };
  }
  return null;
}

const PROTOCOL_RELATIVE_URL_MESSAGE = '"url" parameter cannot be a protocol-relative URL (//)';

/**
 * Next.js's error for a local source it cannot use: a status outside 200-299,
 * which it rejects before reading the source as an image (fetchInternalImage
 * in packages/next/src/server/image-optimizer.ts), a route's empty body (400)
 * or a source larger than `images.maximumResponseBody` (413).
 */
function invalidInternalResponse(sourceStatus: number): Response {
  return new Response(INTERNAL_RESPONSE_INVALID_MESSAGE, {
    status: internalResponseErrorStatus(sourceStatus),
  });
}

/**
 * Answer a local source that yields no image: its status when that is
 * outside 200-299, otherwise the invalid-image 400.
 */
function rejectedImageSourceResponse(source: Response): Response {
  if (Reflect.get(source, INVALID_IMAGE_SOURCE) === true) return source;
  source.body?.cancel().catch(() => {});
  return source.ok ? invalidImageSourceResponse() : invalidInternalResponse(source.status);
}

const RECURSIVE_IMAGE_URL_RE = /\/_(?:next|vinext)\/image(?:$|\/)/;

/**
 * Next.js applies this when `images.localPatterns` is unset: every local path,
 * but no query string.
 */
export const DEFAULT_LOCAL_PATTERNS: LocalPattern[] = [{ pathname: "**", search: "" }];

/**
 * Parse and validate image optimization query parameters.
 * Returns null if the request is malformed.
 *
 * Ported from Next.js:
 * test/integration/image-optimizer/test/index.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/integration/image-optimizer/test/index.test.ts
 */
export function parseImageParams(
  url: URL,
  allowedWidths: number[] = [...DEFAULT_DEVICE_SIZES, ...DEFAULT_IMAGE_SIZES],
  allowedQualities?: number[],
  options: ParseImageParamsOptions = {},
): { imageUrl: string; width: number; quality: number } | null {
  // Intentional hardening divergence from Next.js: reject duplicate and unknown
  // parameters so semantically identical transforms cannot occupy distinct
  // cache keys and amplify image transformation work.
  const allowedParamNames = new Set(["url", "w", "q", "dpl"]);
  for (const name of url.searchParams.keys()) {
    if (!allowedParamNames.has(name) || url.searchParams.getAll(name).length !== 1) return null;
  }

  const imageUrl = url.searchParams.get("url");
  if (!imageUrl) return null;
  if (imageUrl.length > 3072) return null;

  const widthParam = url.searchParams.get("w");
  const qualityParam = url.searchParams.get("q");
  if (!widthParam || !/^[0-9]+$/.test(widthParam)) return null;
  if (!qualityParam || !/^[0-9]+$/.test(qualityParam)) return null;

  const width = Number.parseInt(widthParam, 10);
  const quality = Number.parseInt(qualityParam, 10);
  if (String(width) !== widthParam || String(quality) !== qualityParam) return null;

  const isDevBlurWidth = options.isDev && width <= DEV_BLUR_MAX_WIDTH;
  const isDevBlurQuality = options.isDev && quality === DEV_BLUR_QUALITY;
  if (width <= 0 || (!allowedWidths.includes(width) && !isDevBlurWidth)) return null;
  if (quality < 1 || quality > 100) return null;
  // Only enforce the quality allowlist when `images.qualities` is configured.
  // Deliberately generous when unset: Next.js 16 defaults the list to [75],
  // but vinext accepts any quality 1-100 like Next.js 14/15 so apps migrating
  // from those versions don't break (see ImageConfig.qualities).
  if (allowedQualities && !allowedQualities.includes(quality) && !isDevBlurQuality) {
    return null;
  }

  // Prevent open redirect / SSRF — only allow path-relative URLs.
  // Normalize backslashes to forward slashes first: browsers and the URL
  // constructor treat /\evil.com as protocol-relative (//evil.com).
  const normalizedUrl = imageUrl.replaceAll("\\", "/");
  // The URL must start with "/" (but not "//") to be a valid relative path.
  // This blocks absolute URLs (http://, https://), protocol-relative (//),
  // backslash variants (/\), and exotic schemes (data:, javascript:, ftp:, etc.).
  if (!normalizedUrl.startsWith("/") || normalizedUrl.startsWith("//")) {
    return null;
  }
  // Double-check: after URL construction, the origin must not change.
  // This catches any remaining parser differentials.
  try {
    const base = "https://localhost";
    const resolved = new URL(normalizedUrl, base);
    if (resolved.origin !== base) {
      return null;
    }
    // A dot segment can resolve to a protocol-relative pathname without
    // changing the origin ("/a/..//evil.com" -> "//evil.com"), which a host
    // would send as an off-site redirect.
    if (resolved.pathname.startsWith("//")) {
      return null;
    }
    // Hosts fetch a local source through the application, so a source that is
    // itself the image endpoint would recurse. Next.js rejects it the same way
    // (`"url" parameter cannot be recursive` in validateParams).
    if (RECURSIVE_IMAGE_URL_RE.test(decodeURIComponent(resolved.pathname))) {
      return null;
    }
    // Next.js then requires a match in `images.localPatterns` (`"url"
    // parameter is not allowed`). Dev skips it: Vite serves statically
    // imported images from their source paths, which no pattern names.
    // Patterns match the pathname the source request is routed as, whose
    // unreserved escapes are decoded, so `/%70hotos/a.png` is `/photos/a.png`.
    if (!options.isDev) {
      const patternUrl = new URL(resolved);
      patternUrl.pathname = decodePercentEncodedUnreserved(resolved.pathname);
      if (!hasLocalMatch(options.localPatterns ?? DEFAULT_LOCAL_PATTERNS, patternUrl)) {
        return null;
      }
    }
  } catch {
    return null;
  }

  return { imageUrl: normalizedUrl, width, quality };
}

/**
 * Negotiate the best output format based on the Accept header.
 * Returns an IANA media type.
 */
export function negotiateImageFormat(acceptHeader: string | null): string {
  if (!acceptHeader) return "image/jpeg";
  if (acceptHeader.includes("image/avif")) return "image/avif";
  if (acceptHeader.includes("image/webp")) return "image/webp";
  return "image/jpeg";
}

/**
 * Cache-Control for an image made from a static source
 * ({@link isStaticImageSource}), served as-is or transformed. Like Next.js's `isStatic` image response
 * (setResponseHeaders in packages/next/src/server/image-optimizer.ts), it is
 * immutable for ten years: the source's URL carries its content hash.
 */
export const IMAGE_CACHE_CONTROL = "public, max-age=315360000, immutable";

/** Next.js's default `images.minimumCacheTTL`, in seconds. */
const DEFAULT_MINIMUM_CACHE_TTL = 14400;

/**
 * Next.js's default `images.maximumResponseBody`: the most it reads of a
 * source before answering 413.
 */
export const DEFAULT_MAXIMUM_RESPONSE_BODY = 50_000_000;

/**
 * Content-Security-Policy for image optimization responses.
 * Blocks script execution and framing to prevent XSS via SVG or other
 * active content that might be served through the image endpoint.
 * Matches Next.js default: script-src 'none'; frame-src 'none'; sandbox;
 */
export const IMAGE_CONTENT_SECURITY_POLICY = "script-src 'none'; frame-src 'none'; sandbox;";

/**
 * Allowlist of Content-Types that are safe to serve from the image endpoint.
 * SVG is intentionally excluded — it can contain embedded JavaScript and is
 * essentially an XML document, not a safe raster image format.
 */
const SAFE_IMAGE_CONTENT_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/x-icns",
  "image/bmp",
  "image/tiff",
  "image/jxl",
  "image/heic",
  "image/jp2",
]);

/**
 * Formats Next.js serves as-is instead of optimizing (`BYPASS_TYPES` in
 * canary's packages/next/src/server/image-optimizer/transform.ts, which adds
 * TIFF), with ICO's registered name.
 */
const BYPASS_IMAGE_CONTENT_TYPES = new Set([
  "image/svg+xml",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/x-icns",
  "image/bmp",
  "image/jxl",
  "image/heic",
  "image/tiff",
]);

/** Formats Next.js serves as-is when animated (`ANIMATABLE_TYPES`). */
const ANIMATABLE_IMAGE_CONTENT_TYPES = new Set(["image/webp", "image/png", "image/gif"]);

/** Next.js's 400 body for a source whose type it does not serve, such as SVG. */
export const IMAGE_TYPE_NOT_ALLOWED_MESSAGE =
  '"url" parameter is valid but image type is not allowed';

function imageMediaType(contentType: string | null): string {
  return contentType?.split(";")[0].trim().toLowerCase() ?? "";
}

/**
 * Next.js's 400 body for a source of a type vinext refuses to serve. Like
 * Next.js' imageOptimizerTransform (image-optimizer/transform.ts), a source
 * that is no image, such as a text file, a PDF or a page's HTML, is not a
 * valid image; an image type vinext refuses, such as SVG without
 * dangerouslyAllowSVG, is a type not allowed.
 */
export function refusedImageSourceMessage(contentType: string | null): string {
  return imageMediaType(contentType).startsWith("image/")
    ? IMAGE_TYPE_NOT_ALLOWED_MESSAGE
    : INVALID_IMAGE_SOURCE_MESSAGE;
}

/** How many of a refused source's first bytes its type is detected from. */
export const REFUSED_IMAGE_SOURCE_PROBE_LENGTH = SVG_DETECTION_LENGTH;

/**
 * Next.js's 400 body for a refused source, from the type its first bytes have,
 * as Next.js' detectContentType types every source by its bytes, whatever type
 * it was declared or named with: its signatures, then the SVG validator, which
 * types an SVG whose root element follows a BOM, whitespace or a comment.
 * `sourceLength` is the whole source's length, or Infinity when unknown.
 */
export function refusedImageSourceMessageForBytes(head: Uint8Array, sourceLength: number): string {
  return refusedImageSourceMessage(
    sniffImageContentType(head, sourceLength) ?? detectSvgContentType(head),
  );
}

/**
 * The 400 for a source `isSafeImageContentType` refused, typed by its first
 * bytes, which only this error path reads: at most
 * REFUSED_IMAGE_SOURCE_PROBE_LENGTH of them are kept. A head that declares an
 * `ftyp` box past them is counted on, up to the box's size within `limit`, so
 * the box is checked against the source's length as Next.js checks it against
 * the whole source; a source read past `limit` answers 413, as Next.js does
 * before typing it. An abort of `signal` cancels the source, so a stalled one
 * stops, and nobody receives the answer.
 */
async function refusedImageSourceResponse(
  source: Response,
  signal: AbortSignal,
  limit: number,
): Promise<Response> {
  const head = new Uint8Array(REFUSED_IMAGE_SOURCE_PROBE_LENGTH);
  let length = 0;
  let total = 0;
  // Like the reader of a source bound for the optimizer, stop once the source
  // crosses `limit`, even within the probe's bytes.
  let needed = Math.min(head.byteLength, limit + 1);
  let done = !source.body;
  let failed = false;
  let failure: unknown;
  if (source.body) {
    const reader = source.body.getReader();
    const cancel = (reason?: unknown) => {
      reader.cancel(reason).catch(() => {
        /* the source is discarded either way */
      });
    };
    const onAbort = () => cancel(signal.reason);
    try {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      while (total < needed) {
        const read = await reader.read();
        if (read.done) {
          done = true;
          break;
        }
        if (length < head.byteLength) {
          const prefix = read.value.subarray(0, head.byteLength - length);
          head.set(prefix, length);
          length += prefix.byteLength;
          if (length === head.byteLength) {
            needed = Math.max(needed, Math.min(ftypBoxSize(head), limit + 1));
          }
        }
        total += read.value.byteLength;
      }
    } catch (error) {
      // Like a source bound for the optimizer, one that fails while it is
      // read is an invalid upstream response.
      failed = true;
      failure = error;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
    if (!done) cancel();
  }
  if (signal.aborted) return upstreamImageSourceFailedResponse();
  if (failed) {
    console.error("[vinext] Image source response failed:", failure);
    return upstreamImageSourceFailedResponse();
  }
  // Next.js reads a source within `limit` before typing it, so one that
  // crosses it is too large, whatever its type.
  if (total > limit) return sourceTooLargeResponse();
  return new Response(
    refusedImageSourceMessageForBytes(
      head.subarray(0, length),
      done ? total : Number.POSITIVE_INFINITY,
    ),
    { status: 400 },
  );
}

/**
 * Next.js's image signatures, in the order its `detectContentType`
 * (packages/next/src/server/image-optimizer/detect-content-type.ts) tests
 * them; a null byte matches any value. AVIF and HEIC are matched by their
 * `ftyp` box instead.
 */
type ImageSignature = ReadonlyArray<number | null> | { readonly ftypBrand: readonly number[] };
const IMAGE_SIGNATURES: ReadonlyArray<readonly [string, ImageSignature]> = [
  ["image/jpeg", [0xff, 0xd8, 0xff]],
  ["image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ["image/gif", [0x47, 0x49, 0x46, 0x38]],
  ["image/webp", [0x52, 0x49, 0x46, 0x46, null, null, null, null, 0x57, 0x45, 0x42, 0x50]],
  ["image/svg+xml", [0x3c, 0x3f, 0x78, 0x6d, 0x6c]],
  ["image/svg+xml", [0x3c, 0x73, 0x76, 0x67]],
  ["image/avif", { ftypBrand: [0x61, 0x76, 0x69, 0x66] }],
  ["image/x-icon", [0x00, 0x00, 0x01, 0x00]],
  ["image/x-icns", [0x69, 0x63, 0x6e, 0x73]],
  ["image/tiff", [0x49, 0x49, 0x2a, 0x00]],
  ["image/tiff", [0x4d, 0x4d, 0x00, 0x2a]],
  ["image/tiff", [0x49, 0x49, 0x2b, 0x00]],
  ["image/tiff", [0x4d, 0x4d, 0x00, 0x2b]],
  ["image/bmp", [0x42, 0x4d]],
  ["image/jxl", [0xff, 0x0a]],
  ["image/jxl", [0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a]],
  ["image/heic", { ftypBrand: [0x68, 0x65, 0x69, 0x63] }],
  ["application/pdf", [0x25, 0x50, 0x44, 0x46, 0x2d]],
  ["image/jp2", [0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a]],
];
const IMAGE_SIGNATURE_LENGTH = 12;

/**
 * Next.js's `hasFtypBox`: a big-endian box size of at least 16 bytes that fits
 * in the source, the box type `ftyp`, then the brand. The size check keeps a
 * text document, such as an SVG starting `<!--ftypavif-->`, from matching.
 */
function hasFtypBox(bytes: Uint8Array, sourceLength: number, brand: readonly number[]): boolean {
  const boxSize = ftypBoxSize(bytes);
  if (boxSize < 16 || boxSize > sourceLength) return false;
  return brand.every((byte, i) => bytes[i + 8] === byte);
}

/** The size an `ftyp` box at the start of `bytes` declares, or 0 when there is none. */
function ftypBoxSize(bytes: Uint8Array): number {
  if (bytes.byteLength < IMAGE_SIGNATURE_LENGTH) return 0;
  if (![0x66, 0x74, 0x79, 0x70].every((byte, i) => bytes[i + 4] === byte)) return 0;
  return ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
}

/**
 * The type Next.js detects from a source's first bytes, or null.
 * `sourceLength` is the whole source's length, when `bytes` are only its first
 * bytes; when it is unknown, a box size is checked against the lower bound alone.
 */
export function sniffImageContentType(
  bytes: Uint8Array,
  sourceLength = bytes.byteLength,
): string | null {
  for (const [type, signature] of IMAGE_SIGNATURES) {
    const matches =
      "ftypBrand" in signature
        ? hasFtypBox(bytes, sourceLength, signature.ftypBrand)
        : signature.every((byte, i) => byte === null || bytes[i] === byte);
    if (matches) return type;
  }
  return null;
}

/**
 * Label a source that arrives without an image Content-Type by its first
 * bytes, as Next.js types every source. Workers static assets have no type for
 * some formats Next.js serves, such as ICNS. Returns null when the source
 * fails while its first bytes are read: like any source that fails while it
 * is read, it is an invalid upstream response.
 */
async function withSniffedImageContentType(source: Response): Promise<Response | null> {
  if (
    !source.ok ||
    !source.body ||
    imageMediaType(source.headers.get("Content-Type")).startsWith("image/")
  ) {
    return source;
  }
  const reader = source.body.getReader();
  // Replay the chunks read, copying only the signature's bytes.
  const head: Uint8Array[] = [];
  const signature = new Uint8Array(IMAGE_SIGNATURE_LENGTH);
  let length = 0;
  try {
    while (length < IMAGE_SIGNATURE_LENGTH) {
      const { done, value } = await reader.read();
      if (done) break;
      head.push(value);
      signature.set(value.subarray(0, IMAGE_SIGNATURE_LENGTH - length), length);
      length += Math.min(value.byteLength, IMAGE_SIGNATURE_LENGTH - length);
    }
  } catch (error) {
    console.error("[vinext] Image source response failed:", error);
    return null;
  }
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of head) controller.enqueue(chunk);
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  const headers = new Headers(source.headers);
  const declaredLength = Number(source.headers.get("Content-Length"));
  const type = sniffImageContentType(
    signature.subarray(0, length),
    Number.isSafeInteger(declaredLength) && declaredLength >= length
      ? declaredLength
      : Number.POSITIVE_INFINITY,
  );
  if (type !== null) headers.set("Content-Type", type);
  return new Response(body, { status: source.status, statusText: source.statusText, headers });
}

/**
 * Check if a Content-Type header value is a safe image type.
 * Returns false for SVG (unless dangerouslyAllowSVG is true), HTML, or any non-image type.
 */
export function isSafeImageContentType(
  contentType: string | null,
  dangerouslyAllowSVG = false,
): boolean {
  // Extract the media type, ignoring parameters (e.g., charset)
  const mediaType = imageMediaType(contentType);
  if (SAFE_IMAGE_CONTENT_TYPES.has(mediaType)) return true;
  if (dangerouslyAllowSVG && mediaType === "image/svg+xml") return true;
  return false;
}

/**
 * Apply security headers to an image optimization response.
 * These headers are set on every response from the image endpoint,
 * regardless of whether the image was transformed or served as-is.
 * When an ImageConfig is provided, uses its values for CSP and Content-Disposition.
 */
function setImageSecurityHeaders(headers: Headers, config?: ImageConfig): void {
  headers.set(
    "Content-Security-Policy",
    config?.contentSecurityPolicy ?? IMAGE_CONTENT_SECURITY_POLICY,
  );
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set(
    "Content-Disposition",
    config?.contentDispositionType === "attachment" ? "attachment" : "inline",
  );
}

/**
 * Cache state for a successful image response, sent as both `X-Nextjs-Cache`
 * and `X-Vinext-Cache`.
 *
 * Next.js keeps optimized images in an image cache and labels each 200 with
 * where the bytes came from: `MISS` when the optimizer ran for this request,
 * `HIT` or `STALE` when the cache served them. vinext has no image cache on any
 * runtime, so every successful response is transformed (or passed through) from
 * the source for the request that receives it. Next.js behaves the same way
 * when its image cache is disabled (`images.maximumDiskCacheSize: 0`): every
 * 200 is a `MISS`. `HIT` and `STALE` need a cache of optimized images.
 *
 * Next.js sets the header after its ETag check, so a 304 and error responses
 * go out without it. Only full image responses carry either header here too.
 */
export const IMAGE_RESPONSE_CACHE_STATE = "MISS";

/** Headers shared by every successful image response, transformed or not. */
function setImageResponseHeaders(
  headers: Headers,
  cacheControl: string,
  config?: ImageConfig,
): void {
  headers.set("Cache-Control", cacheControl);
  headers.set("Vary", "Accept");
  setImageSecurityHeaders(headers, config);
  setCacheStateHeaders(headers, IMAGE_RESPONSE_CACHE_STATE);
}

/** RFC 9111's delta-seconds limit, at which Next.js' getMaxAge caps an age. */
const MAX_DELTA_SECONDS = 2 ** 31;

/** The `s-maxage` or `max-age` of a Cache-Control value, like Next.js' getMaxAge. */
function cacheControlMaxAge(cacheControl: string | null): number {
  const directives = new Map<string, string | undefined>();
  for (const directive of cacheControl?.split(",") ?? []) {
    const [key, value] = directive.trim().split("=", 2);
    directives.set(key.toLowerCase(), value?.toLowerCase());
  }
  let age = directives.get("s-maxage") || directives.get("max-age") || "";
  if (age.startsWith('"') && age.endsWith('"')) age = age.slice(1, -1);
  const seconds = Number.parseInt(age, 10);
  return Number.isNaN(seconds) ? 0 : Math.min(seconds, MAX_DELTA_SECONDS);
}

const IMAGE_STATIC_SOURCE = Symbol.for("vinext.imageStaticSource");

/**
 * Whether Next.js classifies an image source as static (`isStatic` in
 * packages/next/src/server/image-optimizer.ts): its href, the `url` parameter,
 * starts with `${basePath}/_next/static/media` or
 * `${basePath}/_next/static/immutable/media`. Other build output, and a
 * source under a path `assetPrefix`, is not static.
 */
export function isStaticImageSource(href: string, basePath: string): boolean {
  return (
    href.startsWith(`${basePath}/_next/static/media`) ||
    href.startsWith(`${basePath}/_next/static/immutable/media`)
  );
}

/**
 * Mark a source the host fetched from its build output for an href
 * {@link isStaticImageSource} accepts, which is served immutably like
 * Next.js' `isStatic` sources. A public file is never marked, whatever its
 * path.
 */
export function markImageStaticSource(response: Response): Response {
  Reflect.set(response, IMAGE_STATIC_SOURCE, true);
  return response;
}

function isImageStaticSource(response: Response): boolean {
  return Reflect.get(response, IMAGE_STATIC_SOURCE) === true;
}

const IMAGE_BUILD_ASSET = Symbol.for("vinext.imageBuildAsset");

/**
 * Mark a source the host fetched from its `_next/static` build output. A build
 * asset a redirect reaches is revalidated after the max-age of the immutable
 * Cache-Control Next.js' static server sends it with, whatever the host's asset
 * layer sends. A public file is never marked, whatever its path.
 */
export function markImageBuildAsset(response: Response): Response {
  Reflect.set(response, IMAGE_BUILD_ASSET, true);
  return response;
}

function isImageBuildAsset(response: Response): boolean {
  return Reflect.get(response, IMAGE_BUILD_ASSET) === true;
}

/** The Cache-Control Next.js' static server sends a `_next/static` file with. */
const STATIC_FILE_CACHE_CONTROL = "public, max-age=31536000, immutable";

/**
 * Next.js's Cache-Control for a source it serves as-is: a static source stays
 * immutable, and any other source is revalidated after the larger of
 * `images.minimumCacheTTL` and the source's own max-age. Next.js ignores the
 * source's max-age when it falls back after a failed transform, so that
 * fallback passes null.
 */
export function sourceImageCacheControl(
  isStatic: boolean,
  upstreamCacheControl: string | null,
  config?: ImageConfig,
): string {
  if (isStatic) return IMAGE_CACHE_CONTROL;
  const maxAge = Math.max(
    config?.minimumCacheTTL ?? DEFAULT_MINIMUM_CACHE_TTL,
    cacheControlMaxAge(upstreamCacheControl),
  );
  return `public, max-age=${maxAge}, must-revalidate`;
}

/**
 * Next.js's `upstreamEtag` for a source that sent an ETag: the ETag,
 * base64url-encoded by extractEtag. A route's buffered source already carries
 * it. Null for a source without one, whose bytes servePassthroughImage hashes.
 */
function passthroughImageEtag(source: Response, routeSource: boolean): string | null {
  const etag = source.headers.get("ETag");
  // Like extractEtag's truthiness check, an empty ETag counts as none.
  if (!etag) return null;
  return routeSource ? etag : encodeUpstreamEtag(etag);
}

/**
 * Serve a source as-is. Like Next.js, which buffers every source and hashes
 * its bytes when it sent no ETag (extractEtag), a source without an ETag is
 * read whole, within `images.maximumResponseBody`, so the image carries a
 * validator; past the limit it answers 413, as Next.js does. A source with an
 * ETag streams, unless the request's If-None-Match holds that ETag: Next.js
 * reads the source within the limit before its ETag check, so the source is
 * read whole first, and one past the limit or that fails answers as it would
 * without the header rather than with a 304. A body that was already read
 * throws, for the caller to fetch the source again.
 */
async function servePassthroughImage(
  source: Response,
  body: ReadableStream<Uint8Array>,
  cacheControl: string,
  etag: string | null,
  options: {
    config: ImageConfig | undefined;
    limit: number;
    request: Request;
    readLength: number | null;
  },
): Promise<Response> {
  const { config, limit, request, readLength } = options;
  const { signal } = request;
  if (etag !== null && !isFreshImageRequest(request, etag)) {
    return createPassthroughImageResponse(source, body, cacheControl, etag, config, readLength);
  }
  // Like the streamed path, a body that is locked or was partly read (its
  // reader released) throws here, so the caller fetches the source again
  // rather than hashing a truncated image.
  const unread = new Response(body).body!;
  let read: StreamRead | null;
  try {
    read = await readStreamWhole(unread, signal, limit);
  } catch (error) {
    // A replayed source that grows past the limit while it is read.
    if (error instanceof ImageSourceTooLargeError) return sourceTooLargeResponse();
    console.error("[vinext] Image source response failed:", error);
    return upstreamImageSourceFailedResponse();
  }
  // Nobody receives the response to an aborted request.
  if (signal.aborted) return upstreamImageSourceFailedResponse();
  if (read === null) return sourceTooLargeResponse();
  const { bytes } = read;
  return createPassthroughImageResponse(
    source,
    bytes,
    cacheControl,
    etag ?? (await imageEtag(bytes)),
    config,
    bytes.byteLength,
  );
}

function createPassthroughImageResponse(
  source: Response,
  body: BodyInit | null,
  cacheControl: string,
  etag: string | null,
  config?: ImageConfig,
  readLength: number | null = null,
): Response {
  const headers = new Headers(source.headers);
  setImageResponseHeaders(headers, cacheControl, config);
  if (etag !== null) headers.set("ETag", etag);
  // A source read whole is sent at the length read, whatever it declared.
  if (readLength !== null) headers.set("Content-Length", String(readLength));
  return new Response(body, { status: 200, headers });
}

/** Whether a source's Content-Length is more than `limit` bytes. */
function declaresMoreThan(source: Response, limit: number): boolean {
  return Number(source.headers.get("Content-Length") ?? Number.NaN) > limit;
}

/** Next.js's 413 for a source larger than `images.maximumResponseBody`. */
function sourceTooLargeResponse(): Response {
  return invalidInternalResponse(413);
}

/**
 * Handlers for image optimization I/O operations.
 * Workers provide these callbacks to adapt their specific bindings.
 */
export type ImageHandlers = {
  /** Fetch the source image from storage (e.g., Cloudflare ASSETS binding). */
  fetchAsset: (path: string, request: Request) => Promise<Response>;
  /** Optional: Transform the image (resize, format, quality). */
  transformImage?: (
    body: ReadableStream,
    options: { width: number; format: string; quality: number },
  ) => Promise<Response>;
};

export type HandleImageOptimizationOptions = {
  /**
   * The dev server's endpoint: like Next.js in dev, it accepts the blur
   * placeholder's size and quality, skips `images.localPatterns`, and serves
   * a source that is not static with `max-age=0`.
   */
  isDev?: boolean;
};

/**
 * Next.js's dev Cache-Control for an image whose source is not static
 * (setResponseHeaders in packages/next/src/server/image-optimizer.ts).
 */
const DEV_SOURCE_IMAGE_CACHE_CONTROL = "public, max-age=0, must-revalidate";

/**
 * Fetch a local source, following the redirects it answers with up to
 * `images.maximumRedirects` (fetchInternalImage in
 * packages/next/src/server/image-optimizer.ts). Returns the source with the
 * path it was fetched from, whether a redirect was followed to it, and
 * whether the source requested is static ({@link markImageStaticSource}), or
 * the error response a redirect ends in.
 */
async function fetchImageSource(
  handlers: ImageHandlers,
  imageUrl: string,
  request: Request,
  imageConfig: ImageConfig | undefined,
): Promise<
  { url: string; response: Response; redirected: boolean; requestedStatic: boolean } | Response
> {
  let url = imageUrl;
  let remainingRedirects = imageConfig?.maximumRedirects ?? DEFAULT_MAXIMUM_REDIRECTS;
  let redirected = false;
  let requestedStatic: boolean | undefined;
  for (;;) {
    const response = await handlers.fetchAsset(url, request);
    requestedStatic ??= isImageStaticSource(response);
    const redirect = resolveImageSourceRedirect(
      response.status,
      response.headers.get("Location"),
      remainingRedirects,
    );
    if (redirect === null) return { url, response, redirected, requestedStatic };
    response.body?.cancel().catch(() => {});
    if (!("url" in redirect)) return new Response(redirect.message, { status: redirect.status });
    url = redirect.url;
    remainingRedirects--;
    redirected = true;
  }
}

/**
 * Handle image optimization requests.
 *
 * Parses and validates the request, fetches the source image via the provided
 * handlers, optionally transforms it, and returns the response with appropriate
 * cache headers. Like Next.js's sendEtagResponse, which every optimized image
 * goes through, an image answers a request whose If-None-Match holds its ETag
 * with a 304.
 */
export async function handleImageOptimization(
  request: Request,
  handlers: ImageHandlers,
  allowedWidths?: number[],
  imageConfig?: ImageConfig,
  options: HandleImageOptimizationOptions = {},
): Promise<Response> {
  const state = { routeSource: false, isDev: options.isDev === true };
  const response = await optimizeImageRequest(request, handlers, allowedWidths, imageConfig, state);
  return notModifiedImageResponse(request, response);
}

/** Whether Next.js's sendEtagResponse would answer the request with a 304. */
function isFreshImageRequest(request: Request, etag: string): boolean {
  return isFreshForEtag(
    {
      cacheControl: request.headers.get("Cache-Control") ?? undefined,
      ifModifiedSince: request.headers.get("If-Modified-Since") ?? undefined,
      ifNoneMatch: request.headers.get("If-None-Match") ?? undefined,
    },
    etag,
  );
}

/**
 * Next.js's sendEtagResponse: a 304 for a request the image's ETag keeps
 * fresh, with only the Vary, Cache-Control and ETag Next.js sets before it.
 */
function notModifiedImageResponse(request: Request, response: Response): Response {
  const etag = response.headers.get("ETag");
  if (response.status !== 200 || etag === null || !isFreshImageRequest(request, etag)) {
    return response;
  }
  response.body?.cancel().catch(() => {
    /* nobody reads a 304's body */
  });
  const headers = new Headers();
  for (const name of ["Cache-Control", "ETag", "Vary"]) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return new Response(null, { status: 304, headers });
}

async function optimizeImageRequest(
  request: Request,
  handlers: ImageHandlers,
  allowedWidths: number[] | undefined,
  imageConfig: ImageConfig | undefined,
  state: { routeSource: boolean; isDev: boolean },
): Promise<Response> {
  const url = new URL(request.url);
  const params = parseImageParams(url, allowedWidths, imageConfig?.qualities, {
    isDev: state.isDev,
    localPatterns: imageConfig?.localPatterns,
  });

  if (!params) {
    return badRequestResponse();
  }

  const { imageUrl, width, quality } = params;

  // Fetch source image, following its redirects as Next.js does.
  const limit = imageConfig?.maximumResponseBody ?? DEFAULT_MAXIMUM_RESPONSE_BODY;
  const fetched = await fetchImageSource(handlers, imageUrl, request, imageConfig);
  if (fetched instanceof Response) return fetched;
  const sourceUrl = fetched.url;
  let fetchedSource = fetched.response;
  // A route source is buffered into a response of its own below.
  const reachedBuildAsset = fetched.redirected && isImageBuildAsset(fetchedSource);
  if (isRouteImageSource(fetchedSource)) {
    state.routeSource = true;
    fetchedSource = await bufferRouteImageSource(fetchedSource, limit, request.signal);
    if (!fetchedSource.ok) return fetchedSource;
  }
  const bufferedSource = fetchedSource;
  // A route's buffered body is replayed rather than rendered again.
  const refetchSource = () =>
    replayImageSource(bufferedSource) ?? handlers.fetchAsset(sourceUrl, request);
  // Like Next.js' `isStatic`, which validateParams reads from the requested
  // URL before fetchInternalImage follows redirects, the image is immutable
  // when the source requested is static, wherever it redirects: a URL that
  // redirects to one can change where it points.
  const isStatic = fetched.requestedStatic;
  const source = await withSniffedImageContentType(fetchedSource);
  if (source === null) return upstreamImageSourceFailedResponse();
  if (!source.ok || !source.body) return rejectedImageSourceResponse(source);

  // Negotiate output format from Accept header
  const format = negotiateImageFormat(request.headers.get("Accept"));

  // Block unsafe Content-Types (e.g., SVG which can contain embedded scripts).
  // Check the source Content-Type before any processing. SVG is only allowed
  // when dangerouslyAllowSVG is explicitly enabled in next.config.js.
  const sourceContentType = source.headers.get("Content-Type");
  if (!isSafeImageContentType(sourceContentType, imageConfig?.dangerouslyAllowSVG)) {
    return refusedImageSourceResponse(source, request.signal, limit);
  }

  // Like Next.js, serve a format it does not optimize as-is, SVG included
  // once dangerouslyAllowSVG admitted it above.
  const sourceMediaType = imageMediaType(sourceContentType);
  // The Cache-Control of the image made from a response of the source. In
  // dev, Next.js revalidates every image that isn't a static source.
  const servedSourceCacheControl = (served: Response) =>
    state.isDev && !isStatic
      ? DEV_SOURCE_IMAGE_CACHE_CONTROL
      : sourceImageCacheControl(
          isStatic,
          // A build asset a redirect reaches is revalidated after the max-age of
          // the immutable Cache-Control Next.js' static server sends it with,
          // whatever the host's asset layer sends (Workers Static Assets: max-age=0).
          reachedBuildAsset ? STATIC_FILE_CACHE_CONTROL : served.headers.get("Cache-Control"),
          imageConfig,
        );
  const sourceCacheControl = servedSourceCacheControl(source);
  // Serve a source as-is, with the ETag and headers of the response whose
  // body is served.
  const passthrough = (
    served: Response,
    body: ReadableStream<Uint8Array>,
    cacheControl: string,
    readLength: number | null = null,
  ) =>
    servePassthroughImage(
      served,
      body,
      cacheControl,
      passthroughImageEtag(served, state.routeSource),
      { config: imageConfig, limit, request, readLength },
    );
  if (BYPASS_IMAGE_CONTENT_TYPES.has(sourceMediaType)) {
    const response = await passthrough(source, source.body, sourceCacheControl);
    if (response.status !== 200) return response;
    // Next.js labels an ICO by its detected type, `image/x-icon`, where
    // Workers static assets use the registered `image/vnd.microsoft.icon`.
    if (sourceMediaType === "image/vnd.microsoft.icon") {
      response.headers.set("Content-Type", "image/x-icon");
    }
    return response;
  }

  // Transform if handler provided, otherwise serve original
  let reader: ImageSourceReader | null = null;
  // The response whose body the reader reads: the source, or its refetch.
  let readSource = source;
  // The Cache-Control of the image made from the response the reader reads.
  const readSourceCacheControl = () =>
    readSource === source ? sourceCacheControl : servedSourceCacheControl(readSource);
  if (handlers.transformImage) {
    try {
      let body: ReadableStream<Uint8Array> = source.body;
      // Next.js serves an animated image as-is rather than flattening it to
      // one frame, and answers 413 past the most it reads of a source.
      if (ANIMATABLE_IMAGE_CONTENT_TYPES.has(sourceMediaType)) {
        if (declaresMoreThan(source, limit)) {
          source.body.cancel().catch(() => {});
          return sourceTooLargeResponse();
        }
        // Detect animation as the source streams in, then replay the bytes
        // read, or fetch the source again when too many were read to hold.
        reader = new ImageSourceReader(source.body, limit);
        const animated = await isAnimatedImage(reader);
        let sourceBody = reader.body();
        if (!sourceBody) {
          reader.cancel();
          const refetched = await withSniffedImageContentType(await refetchSource());
          if (refetched === null) return upstreamImageSourceFailedResponse();
          if (!refetched.ok || !refetched.body) return rejectedImageSourceResponse(refetched);
          // The refetched response is served with its own headers, so it is
          // checked like the first, as the fallback's refetch is.
          if (
            !isSafeImageContentType(
              refetched.headers.get("Content-Type"),
              imageConfig?.dangerouslyAllowSVG,
            )
          ) {
            return await refusedImageSourceResponse(refetched, request.signal, limit);
          }
          readSource = refetched;
          reader = new ImageSourceReader(refetched.body, limit);
          sourceBody = reader.body()!;
        }
        if (animated) {
          return await passthrough(
            readSource,
            sourceBody,
            readSourceCacheControl(),
            reader.completeLength,
          );
        }
        body = sourceBody;
      }
      const transformed = await handlers.transformImage(body, {
        width,
        format,
        quality,
      });
      const headers = new Headers(transformed.headers);
      // Like Next.js, a static source stays immutable, and any other transformed
      // source, a public file or a route's, is revalidated after the larger of
      // images.minimumCacheTTL and the max-age of the response it was made from.
      setImageResponseHeaders(headers, readSourceCacheControl(), imageConfig);

      // Verify the transformed response also has a safe Content-Type.
      // A malicious or buggy transform handler could return HTML.
      if (!isSafeImageContentType(headers.get("Content-Type"), imageConfig?.dangerouslyAllowSVG)) {
        headers.set("Content-Type", format);
      }

      // Like Next.js, which hashes the optimized image (getImageEtag), a
      // transformed source carries an ETag of its own bytes, so a conditional
      // request can be answered with a 304. An abort of the image request
      // cancels the optimized image while it is read.
      const bytes = transformed.body
        ? ((await readStreamWhole(transformed.body, request.signal))?.bytes ?? null)
        : new Uint8Array(0);
      // Nobody receives the response to an aborted request.
      if (request.signal.aborted || bytes === null) return upstreamImageSourceFailedResponse();
      headers.set("ETag", await imageEtag(bytes));
      headers.set("Content-Length", String(bytes.byteLength));
      return new Response(bytes, { status: 200, headers });
    } catch (e) {
      if (e instanceof ImageSourceTooLargeError || reader?.tooLarge) {
        return sourceTooLargeResponse();
      }
      console.error("[vinext] Image optimization error:", e);
    }
  }

  // Fallback: serve original image with cache headers. Without an optimizer
  // the source is served as-is; after a failed transform Next.js keeps it
  // for the minimum TTL only.
  const fallbackCacheControl = handlers.transformImage
    ? state.isDev && !isStatic
      ? DEV_SOURCE_IMAGE_CACHE_CONTROL
      : sourceImageCacheControl(isStatic, null, imageConfig)
    : sourceCacheControl;
  // A source read whole replays; any other has been read, so a locked body
  // throws and the source is fetched again.
  const readLength = reader?.completeLength ?? null;
  const replayed = readLength !== null ? reader?.body() : null;
  try {
    return await (replayed
      ? passthrough(readSource, replayed, fallbackCacheControl, readLength)
      : passthrough(source, source.body, fallbackCacheControl));
  } catch (e) {
    console.error("[vinext] Image fallback error, refetching source image:", e);
    reader?.cancel();
    const refetchedSource = await withSniffedImageContentType(await refetchSource());
    if (refetchedSource === null) return upstreamImageSourceFailedResponse();
    if (!refetchedSource.ok || !refetchedSource.body) {
      return rejectedImageSourceResponse(refetchedSource);
    }

    const refetchedContentType = refetchedSource.headers.get("Content-Type");
    if (!isSafeImageContentType(refetchedContentType, imageConfig?.dangerouslyAllowSVG)) {
      return refusedImageSourceResponse(refetchedSource, request.signal, limit);
    }

    // A source that was bound for the optimizer stays within the limit.
    let body: ReadableStream<Uint8Array> = refetchedSource.body;
    if (reader) {
      if (declaresMoreThan(refetchedSource, limit)) {
        body.cancel().catch(() => {});
        return sourceTooLargeResponse();
      }
      body = new ImageSourceReader(body, limit).body()!;
    }
    return passthrough(refetchedSource, body, fallbackCacheControl);
  }
}

// ---------------------------------------------------------------------------
// Configured image optimizer registry.
//
// The image optimizer is the pluggable transform backend (e.g. Cloudflare
// Images via `env.IMAGES`). It is configured declaratively through the
// `images` option on the `vinext()` plugin — see `image/image-adapters-virtual.ts`
// — and registered on the first request by the generated
// `virtual:vinext-image-adapters` module, which imports `setImageOptimizer`
// from here.
//
// The active optimizer is stored on `globalThis` via `Symbol.for` so a single
// registration is visible across the separate RSC and SSR Vite environments
// (they load distinct module instances), mirroring the data-cache handler
// resolution in `shims/cache.ts`. When no optimizer is registered (no adapter
// configured, or the adapter factory threw on a runtime without the required
// binding — e.g. Node.js / dev), image requests fall back to serving the
// original asset unoptimized.
// ---------------------------------------------------------------------------

/**
 * A server-side image optimizer: the transform backend that resizes/transcodes
 * a source image. Produced by an adapter factory (e.g. `imagesOptimizer()` from
 * `@vinext/cloudflare/images/images-optimizer`) and registered via
 * {@link setImageOptimizer}.
 */
export type ImageOptimizer = {
  /** Transform the source image (resize, format, quality). */
  transformImage: (
    body: ReadableStream,
    options: { width: number; format: string; quality: number },
  ) => Promise<Response>;
};

const _IMAGE_OPTIMIZER_KEY = Symbol.for("vinext.imageOptimizer");
const _gImageOptimizer = globalThis as unknown as Record<PropertyKey, ImageOptimizer | undefined>;

/**
 * Register the active image optimizer (transform backend). An explicit
 * registration always wins; passing `null` clears it (falling back to
 * unoptimized passthrough).
 *
 * Configure this declaratively via the `images.optimizer` option on the
 * `vinext()` plugin in your `vite.config.ts` rather than calling it directly.
 * On Cloudflare Workers:
 *
 * ```ts
 * import { vinext } from "vinext";
 * import { imagesOptimizer } from "@vinext/cloudflare/images/images-optimizer";
 *
 * export default defineConfig({
 *   plugins: [vinext({ images: { optimizer: imagesOptimizer() } })],
 * });
 * ```
 *
 * The plugin registers the optimizer across every runtime/router entry, so you
 * don't have to wire `env.IMAGES` into a custom worker entry. This setter
 * remains the internal registration target.
 */
export function setImageOptimizer(optimizer: ImageOptimizer | null): void {
  _gImageOptimizer[_IMAGE_OPTIMIZER_KEY] = optimizer ?? undefined;
}

/** Get the active image optimizer, or `null` when none is configured. */
export function getImageOptimizer(): ImageOptimizer | null {
  return _gImageOptimizer[_IMAGE_OPTIMIZER_KEY] ?? null;
}

/**
 * Handle an image optimization request using the configured optimizer (if any).
 *
 * This is the single entry point every runtime/router seam (App Router worker,
 * Pages worker, Node prod server) should call: it reads the registered
 * {@link ImageOptimizer} and wires its `transformImage` into
 * {@link handleImageOptimization}, with the caller supplying the runtime's
 * `fetchAsset` (e.g. the Cloudflare `ASSETS` binding, or filesystem reads on
 * Node). When no optimizer is registered, the request is served unoptimized
 * (passthrough) with the same security/cache headers.
 */
export function handleConfiguredImageOptimization(
  request: Request,
  fetchAsset: (path: string, request: Request) => Promise<Response>,
  allowedWidths?: number[],
  imageConfig?: ImageConfig,
): Promise<Response> {
  const optimizer = getImageOptimizer();
  return handleImageOptimization(
    request,
    {
      fetchAsset,
      // Wrap rather than detach the method so an optimizer implemented as a
      // class instance keeps its `this` binding.
      transformImage: optimizer
        ? (body, options) => optimizer.transformImage(body, options)
        : undefined,
    },
    allowedWidths,
    imageConfig,
  );
}
