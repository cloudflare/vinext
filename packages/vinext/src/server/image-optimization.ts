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
import {
  HELD_SOURCE_LIMIT,
  ImageSourceReader,
  ImageSourceTooLargeError,
  LimitedImageSource,
} from "./image-source-reader.js";
import { hasLocalMatch, type LocalPattern } from "./image-local-patterns.js";
import { hasRemoteMatch, type RemotePattern } from "vinext/shims/image-config";
import { decodePercentEncodedUnreserved } from "../routing/utils.js";
import { setCacheStateHeaders } from "./cache-headers.js";
import { badRequestResponse } from "./http-error-responses.js";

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
   * The remote fetch of the Node.js server checks every address a hostname
   * resolves to; a Worker checks IP literals and `localhost` names, and
   * leaves resolved addresses to the platform (worker-remote-image.ts).
   */
  dangerouslyAllowLocalIP?: boolean;
  /** Content-Disposition header value. Default: "inline". */
  contentDispositionType?: "inline" | "attachment";
  /** Content-Security-Policy header value. Default: "script-src 'none'; frame-src 'none'; sandbox;" */
  contentSecurityPolicy?: string;
  /**
   * Output formats the optimizer may choose from the Accept header, in
   * preference order. Default: ["image/webp"], as in Next.js.
   */
  formats?: string[];
  /**
   * Remote sources the image endpoint may fetch and optimize, as in Next.js:
   * on Node.js through node-remote-image.ts, on Workers through
   * worker-remote-image.ts.
   */
  remotePatterns?: RemotePattern[];
  /** Deprecated Next.js allow-list of remote hostnames. */
  domains?: string[];
  /** Redirects a remote source may follow. Default: 3. */
  maximumRedirects?: number;
  /**
   * Bytes of optimized images the Node.js server keeps on disk; 0 disables
   * the cache, as in Next.js.
   */
  maximumDiskCacheSize?: number;
  /** Least max-age, in seconds, of an image served as-is. Default: 14400. */
  minimumCacheTTL?: number;
  /**
   * Most bytes of a GIF, PNG or WebP source read for optimization before
   * answering 413. Default: 50000000.
   */
  maximumResponseBody?: number;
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
  /**
   * Accept an absolute http(s) source these patterns allow, as Next.js does.
   * Only hosts that fetch remote sources safely (the Node.js server) pass it.
   */
  remote?: { remotePatterns?: RemotePattern[]; domains?: string[] };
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
  // A remote source images.remotePatterns allows: hosts that optimize remote
  // images (the Node.js server) answer the signal, and the rest redirect.
  if (options.remote && /^https?:\/\//i.test(params.imageUrl)) return params.imageUrl;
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
 * Body Next.js answers, with a 400, for a local source that yields no image:
 * bytes of no image type, such as a page's HTML, or a source never routed.
 */
export const INVALID_IMAGE_SOURCE_MESSAGE = "The requested resource isn't a valid image.";

const IMAGE_SOURCE_ERROR = Symbol.for("vinext.imageSourceError");

function markImageSourceError(response: Response): Response {
  Reflect.set(response, IMAGE_SOURCE_ERROR, true);
  return response;
}

/** The image endpoint's error for a source, answered as-is by the handler. */
export function imageSourceErrorResponse(status: number, message: string): Response {
  return markImageSourceError(new Response(message, { status }));
}

/** Whether a source fetch already answered with the image endpoint's error. */
export function isImageSourceErrorResponse(response: Response): boolean {
  return Reflect.get(response, IMAGE_SOURCE_ERROR) === true;
}

export function invalidImageSourceResponse(): Response {
  return markImageSourceError(new Response(INVALID_IMAGE_SOURCE_MESSAGE, { status: 400 }));
}

/** Body Next.js answers for a local source the application did not serve. */
export const INVALID_INTERNAL_IMAGE_RESPONSE_MESSAGE =
  '"url" parameter is valid but internal response is invalid';

/**
 * The status Next.js answers for a local source the application answered
 * with `status` and no file, as `fetchInternalImage` in
 * packages/next/src/server/image-optimizer.ts throws it: the source's own
 * error status, 500 in place of any status below 400 (`ImageError`), and 400
 * for a success without a body. A success with a body that is no image is
 * rejected later, with {@link invalidImageSourceResponse}.
 */
export function internalImageSourceErrorStatus(status: number): number {
  if (status >= 200 && status < 300) return 400;
  return status >= 400 ? status : 500;
}

/**
 * Next.js' answer for a local source the application answered with `status`
 * instead of a file. See {@link internalImageSourceErrorStatus}.
 */
export function imageSourceStatusResponse(status: number): Response {
  if (isImageSourceBodyStatus(status)) return invalidImageSourceResponse();
  return markImageSourceError(
    new Response(INVALID_INTERNAL_IMAGE_RESPONSE_MESSAGE, {
      status: internalImageSourceErrorStatus(status),
    }),
  );
}

const INTERNAL_IMAGE_UPSTREAM = Symbol.for("vinext.internalImageUpstream");

/**
 * Mark a local source the application answered itself with a 2xx, rather than
 * with a public file: an external rewrite's proxied response, a route
 * handler's or API route's body, or middleware's own response. Next.js'
 * fetchInternalImage (packages/next/src/server/image-optimizer.ts) runs the
 * whole router for a local source and optimizes whatever 2xx body it answers,
 * read whole up to `images.maximumResponseBody`. The image handler reads a
 * marked source the same way, with {@link readInternalImageSource}.
 */
export function markInternalImageUpstream(response: Response): Response {
  Reflect.set(response, INTERNAL_IMAGE_UPSTREAM, true);
  return response;
}

function isInternalImageUpstream(response: Response): boolean {
  return Reflect.get(response, INTERNAL_IMAGE_UPSTREAM) === true;
}

/** A source the application answered itself, read whole. */
export type InternalImageUpstream = { bytes: Uint8Array<ArrayBuffer>; headers: Headers };

/**
 * Read a source the application answered itself whole, as Next.js'
 * fetchInternalImage does: past `maximumResponseBody` bytes it answers 413,
 * an empty body 400, and a body that fails to read 500. The source is kept
 * as an image upstream: its bytes, Content-Type and Cache-Control (Next.js
 * reads nothing else of the response). An error is returned as the image
 * endpoint's answer.
 */
export async function readInternalImageSource(
  source: Response,
  maximumResponseBody: number,
): Promise<InternalImageUpstream | Response> {
  // Like Next.js, the limit holds the bytes read, never the declared length.
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (source.body) {
    const reader = source.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > maximumResponseBody) {
          reader.cancel().catch(() => {});
          return imageSourceErrorResponse(413, INVALID_INTERNAL_IMAGE_RESPONSE_MESSAGE);
        }
        chunks.push(value);
      }
    } catch (error) {
      console.error("[vinext] Failed to read internal image source", error);
      return imageSourceErrorResponse(
        500,
        '"url" parameter is valid but upstream response is invalid',
      );
    }
  }
  if (length === 0) {
    return imageSourceErrorResponse(400, INVALID_INTERNAL_IMAGE_RESPONSE_MESSAGE);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const headers = new Headers();
  // Next.js types the bytes alone, so a body labelled as no image (a route's
  // JSON or text) is no valid image, rather than an image type not allowed.
  // An image label still names a format the signatures here don't know.
  const contentType = source.headers.get("Content-Type");
  if (contentType !== null && imageMediaType(contentType).startsWith("image/")) {
    headers.set("Content-Type", contentType);
  }
  const cacheControl = source.headers.get("Cache-Control");
  if (cacheControl !== null) headers.set("Cache-Control", cacheControl);
  return { bytes, headers };
}

/** A fresh response for a source read whole, to read it again. */
export function internalImageUpstreamResponse(upstream: InternalImageUpstream): Response {
  return new Response(upstream.bytes.slice(), { headers: upstream.headers });
}

/**
 * Wrap a host's source fetch so a source the application answered itself
 * ({@link markInternalImageUpstream}) is read whole once, as Next.js reads it,
 * and replayed from memory when the handler reads the source again (an
 * animated source too large to hold, or the fallback after a failed
 * transform) instead of running the application twice.
 */
function bufferingInternalImageSources(
  fetchAsset: ImageHandlers["fetchAsset"],
  maximumResponseBody: number,
): ImageHandlers["fetchAsset"] {
  const buffered = new Map<string, InternalImageUpstream>();
  return async (path, request) => {
    const replay = buffered.get(path);
    if (replay) return internalImageUpstreamResponse(replay);
    const response = await fetchAsset(path, request);
    if (!isInternalImageUpstream(response)) return response;
    const upstream = await readInternalImageSource(response, maximumResponseBody);
    if (upstream instanceof Response) return upstream;
    buffered.set(path, upstream);
    return internalImageUpstreamResponse(upstream);
  };
}

/** The image endpoint's answer for a source fetch without an image body. */
function failedImageSourceResponse(source: Response): Response {
  if (isImageSourceErrorResponse(source)) return source;
  source.body?.cancel().catch(() => {});
  // A success without a body is an empty response, like a 204.
  return imageSourceStatusResponse(source.ok ? 204 : source.status);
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

  // Like Next.js' validateUrlParam, an absolute source must be http(s) and
  // match images.remotePatterns (or images.domains).
  if (options.remote && /^https?:\/\//i.test(imageUrl)) {
    let remoteUrl: URL;
    try {
      remoteUrl = new URL(imageUrl);
    } catch {
      return null;
    }
    if (remoteUrl.protocol !== "http:" && remoteUrl.protocol !== "https:") return null;
    if (
      !hasRemoteMatch(options.remote.domains ?? [], options.remote.remotePatterns ?? [], remoteUrl)
    ) {
      return null;
    }
    return { imageUrl: remoteUrl.href, width, quality };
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

/** Next.js's default `images.formats`. */
export const DEFAULT_IMAGE_FORMATS: readonly string[] = ["image/webp"];

/** The q-value an Accept header gives a media type, or 0 when it names none. */
function acceptQuality(acceptHeader: string, mediaType: string): number {
  let best = 0;
  for (const range of acceptHeader.split(",")) {
    const [name, ...params] = range.split(";");
    if (name.trim().toLowerCase() !== mediaType) continue;
    let quality = 1;
    for (const param of params) {
      const [key, value] = param.split("=", 2);
      if (key.trim().toLowerCase() === "q") quality = Number.parseFloat(value ?? "");
    }
    if (Number.isFinite(quality)) best = Math.max(best, quality);
  }
  return best;
}

/**
 * The `images.formats` entry the Accept header prefers, or "" when it accepts
 * none, like Next.js' getSupportedMimeType (part of its image cache key).
 */
export function supportedImageFormat(
  acceptHeader: string | null,
  formats: readonly string[] = DEFAULT_IMAGE_FORMATS,
): string {
  let selected = "";
  let selectedQuality = 0;
  for (const format of formats) {
    const quality = acceptHeader ? acceptQuality(acceptHeader, format) : 0;
    if (quality > selectedQuality) {
      selected = format;
      selectedQuality = quality;
    }
  }
  return selected;
}

/**
 * Negotiate the output format like Next.js: the `images.formats` entry the
 * Accept header prefers (listed order breaks ties), else the source's own
 * type, with a WebP or AVIF source sent as JPEG to a client that accepts
 * neither. Next.js only names an `images.formats` entry the Accept header
 * spells out, so a wildcard alone selects none. Returns an IANA media type.
 *
 * Ported from Next.js: packages/next/src/server/image-optimizer.ts
 * (getSupportedMimeType) and image-optimizer/transform.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/image-optimizer/transform.ts
 */
export function negotiateImageFormat(
  acceptHeader: string | null,
  formats: readonly string[] = DEFAULT_IMAGE_FORMATS,
  sourceMediaType: string | null = null,
): string {
  const selected = supportedImageFormat(acceptHeader, formats);
  if (selected) return selected;
  if (!sourceMediaType || sourceMediaType === "image/webp" || sourceMediaType === "image/avif") {
    return "image/jpeg";
  }
  return sourceMediaType;
}

/**
 * Cache-Control of an image made from a `_next/static` build asset, whose
 * hashed URL never changes content. Other sources, optimized or not, follow
 * {@link sourceImageCacheControl}, as in Next.js.
 */
export const IMAGE_CACHE_CONTROL = "public, max-age=31536000, immutable";

/** Next.js's default `images.minimumCacheTTL`, in seconds. */
const DEFAULT_MINIMUM_CACHE_TTL = 14400;

/**
 * Next.js's default `images.maximumResponseBody`: the most it reads of a
 * source before answering 413.
 */
const DEFAULT_MAXIMUM_RESPONSE_BODY = 50_000_000;

/** The most of a source the image endpoint reads before answering 413. */
export function imageSourceLimit(imageConfig: ImageConfig | undefined): number {
  return imageConfig?.maximumResponseBody ?? DEFAULT_MAXIMUM_RESPONSE_BODY;
}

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
]);

/**
 * Formats Next.js serves as-is instead of optimizing (`BYPASS_TYPES` in
 * packages/next/src/server/image-optimizer.ts), with ICO's registered name.
 */
const BYPASS_IMAGE_CONTENT_TYPES = new Set([
  "image/svg+xml",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/x-icns",
  "image/bmp",
  "image/jxl",
  "image/heic",
]);

/** Formats Next.js serves as-is when animated (`ANIMATABLE_TYPES`). */
const ANIMATABLE_IMAGE_CONTENT_TYPES = new Set(["image/webp", "image/png", "image/gif"]);

/** Next.js's 400 body for a source whose type it does not serve, such as SVG. */
export const IMAGE_TYPE_NOT_ALLOWED_MESSAGE =
  '"url" parameter is valid but image type is not allowed';

function imageTypeNotAllowedResponse(): Response {
  return new Response(IMAGE_TYPE_NOT_ALLOWED_MESSAGE, { status: 400 });
}

function imageMediaType(contentType: string | null): string {
  return contentType?.split(";")[0].trim().toLowerCase() ?? "";
}

/** An ISOBMFF `ftyp` box with the given major brand, as Next.js' `hasFtypBox`. */
type FtypBrand = { readonly ftypBrand: readonly [number, number, number, number] };

/**
 * Next.js's image signatures (`detectContentType` in
 * packages/next/src/server/image-optimizer/detect-content-type.ts); a null
 * byte matches any value.
 */
const IMAGE_SIGNATURES: ReadonlyArray<readonly [string, ReadonlyArray<number | null> | FtypBrand]> =
  [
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
    ["image/bmp", [0x42, 0x4d]],
    ["image/jxl", [0xff, 0x0a]],
    ["image/jxl", [0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a]],
    ["image/heic", { ftypBrand: [0x68, 0x65, 0x69, 0x63] }],
  ];

/** The bytes every signature fits in. */
const IMAGE_SIGNATURE_LENGTH = 12;

/**
 * The most of a source read to identify it: Next.js looks for an SVG root
 * element in the first 1000 bytes.
 */
export const IMAGE_DETECTION_LENGTH = 1000;

/**
 * Whether `text` has an SVG root element, as Next.js' image detector checks
 * with image-size's `/<svg\s([^>"']|"[^"]*"|'[^']*')*>/`. Its alternatives
 * start with distinct characters, so a single scan from each `<svg` matches
 * what the expression matches, without its backtracking.
 */
function hasSvgRootElement(text: string): boolean {
  for (let start = text.indexOf("<svg"); start !== -1; start = text.indexOf("<svg", start + 1)) {
    if (!/\s/.test(text.charAt(start + 4))) continue;
    for (let i = start + 5; i < text.length; i++) {
      const char = text[i];
      if (char === ">") return true;
      if (char === '"' || char === "'") {
        const end = text.indexOf(char, i + 1);
        if (end === -1) break;
        i = end;
      }
    }
  }
  return false;
}

/**
 * Whether `bytes`, the first of a source `length` bytes long, start with an
 * `ftyp` box of `brand`: a big-endian box size of at least 16 that the source
 * holds, then `ftyp` and the major brand. The size keeps text from matching
 * the brand at offset 4.
 */
function hasFtypBox(bytes: Uint8Array, brand: FtypBrand["ftypBrand"], length: number): boolean {
  const boxSize = ftypBoxSize(bytes, brand);
  return boxSize !== null && boxSize <= length;
}

/** The declared size of an `ftyp` box of `brand` that `bytes` start with, or null. */
function ftypBoxSize(bytes: Uint8Array, brand: FtypBrand["ftypBrand"]): number | null {
  if (bytes.byteLength < IMAGE_SIGNATURE_LENGTH) return null;
  const boxSize = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
  return boxSize >= 16 &&
    [0x66, 0x74, 0x79, 0x70].every((byte, i) => bytes[i + 4] === byte) &&
    brand.every((byte, i) => bytes[i + 8] === byte)
    ? boxSize
    : null;
}

/**
 * The image type Next.js detects from a source's first bytes, or null, given
 * the source's length.
 */
export function sniffImageContentType(
  bytes: Uint8Array,
  length: number = bytes.byteLength,
): string | null {
  for (const [type, signature] of IMAGE_SIGNATURES) {
    if (
      "ftypBrand" in signature
        ? hasFtypBox(bytes, signature.ftypBrand, length)
        : signature.every((byte, i) => byte === null || bytes[i] === byte)
    ) {
      return type;
    }
  }
  return null;
}

/**
 * How many of a source's first bytes detection reads, given the first
 * `IMAGE_SIGNATURE_LENGTH`: those for a signature, enough to know the source
 * holds a whole `ftyp` box, as Next.js checks it against the source it read
 * whole, and otherwise enough to find an SVG root element. Never more than
 * `maxLength`, and never an `ftyp` box past `HELD_SOURCE_LIMIT`, since the bytes
 * read are held to replay: such a source is checked for markup, then typed by
 * its label.
 */
function imageDetectionLength(bytes: Uint8Array, maxLength: number): number {
  for (const [, signature] of IMAGE_SIGNATURES) {
    if ("ftypBrand" in signature) {
      const boxSize = ftypBoxSize(bytes, signature.ftypBrand);
      if (boxSize !== null && boxSize <= HELD_SOURCE_LIMIT) return Math.min(boxSize, maxLength);
    } else if (signature.every((byte, i) => byte === null || bytes[i] === byte)) {
      return IMAGE_SIGNATURE_LENGTH;
    }
  }
  return Math.min(IMAGE_DETECTION_LENGTH, maxLength);
}

/**
 * Whether `bytes` are text markup: they start with `<` after a UTF-8 byte
 * order mark and whitespace, or with a UTF-16 byte order mark.
 */
function startsWithMarkup(bytes: Uint8Array): boolean {
  if ((bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0xff && bytes[1] === 0xfe)) {
    return true;
  }
  let i = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d) i++;
  return bytes[i] === 0x3c;
}

/**
 * The type of a source `length` bytes long from its first
 * `IMAGE_DETECTION_LENGTH` bytes, as Next.js types every source by its bytes
 * rather than its label, so an SVG is an SVG whatever its name or
 * Content-Type. Bytes that match no signature keep `label`, since Next.js
 * identifies formats these signatures don't, except markup, which is never
 * an image unless it is an SVG (null).
 */
export function detectImageContentType(
  bytes: Uint8Array,
  label: string | null,
  length: number = bytes.byteLength,
): string | null {
  const type = sniffImageContentType(bytes, length);
  if (type !== null) return type;
  if (hasSvgRootElement(new TextDecoder().decode(bytes.subarray(0, IMAGE_DETECTION_LENGTH)))) {
    return "image/svg+xml";
  }
  return startsWithMarkup(bytes) ? null : label;
}

/** The first `length` bytes of `chunks`, which hold at least that many. */
function concatBytes(chunks: Uint8Array[], length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    if (offset === length) break;
    const part = chunk.subarray(0, length - offset);
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

/**
 * Type a source by its first bytes, replacing its Content-Type, as Next.js
 * types every source. Null, with the source cancelled, once the bytes read
 * pass `maxLength`. Workers static assets have no type for some formats
 * Next.js serves, such as ICNS, and label any file by its name.
 */
async function withDetectedImageContentType(
  source: Response,
  maxLength: number,
): Promise<Response | null> {
  if (!source.ok || !source.body) return source;
  const reader = source.body.getReader();
  // Replay the chunks read, copying only the bytes detection reads.
  const head: Uint8Array[] = [];
  let length = 0;
  let target = IMAGE_SIGNATURE_LENGTH;
  while (length < target) {
    const { done, value } = await reader.read();
    if (done) break;
    head.push(value);
    length += value.byteLength;
    if (target === IMAGE_SIGNATURE_LENGTH && length >= target) {
      target = imageDetectionLength(concatBytes(head, IMAGE_SIGNATURE_LENGTH), maxLength);
    }
  }
  if (length > maxLength) {
    reader.cancel().catch(() => {});
    return null;
  }
  // Detect from no more than detection asked for, however the source is
  // chunked: a box past it is never whole. Copy only what the SVG scan reads,
  // since a whole `ftyp` box needs only its length.
  const known = Math.min(length, target);
  const detected = concatBytes(head, Math.min(known, IMAGE_DETECTION_LENGTH));
  const body = new ReadableStream<Uint8Array>(
    {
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
    },
    // Read the source only as the body is read.
    { highWaterMark: 0 },
  );
  const headers = new Headers(source.headers);
  const type = detectImageContentType(detected, source.headers.get("Content-Type"), known);
  if (type === null) headers.delete("Content-Type");
  else headers.set("Content-Type", type);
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

/** The `s-maxage` or `max-age` of a Cache-Control value, like Next.js' getMaxAge. */
export function cacheControlMaxAge(cacheControl: string | null): number {
  const directives = new Map<string, string | undefined>();
  for (const directive of cacheControl?.split(",") ?? []) {
    const [key, value] = directive.trim().split("=", 2);
    directives.set(key.toLowerCase(), value?.toLowerCase());
  }
  let age = directives.get("s-maxage") || directives.get("max-age") || "";
  if (age.startsWith('"') && age.endsWith('"')) age = age.slice(1, -1);
  const seconds = Number.parseInt(age, 10);
  return Number.isNaN(seconds) ? 0 : seconds;
}

const IMAGE_BUILD_ASSET = Symbol.for("vinext.imageBuildAsset");

/**
 * Mark a source the host fetched from its `_next/static` build output, which
 * is served immutably like Next.js' `isStatic` sources. A public file is never
 * marked, whatever its path.
 */
export function markImageBuildAsset(response: Response): Response {
  Reflect.set(response, IMAGE_BUILD_ASSET, true);
  return response;
}

function isImageBuildAsset(response: Response): boolean {
  return Reflect.get(response, IMAGE_BUILD_ASSET) === true;
}

/**
 * Next.js's Cache-Control for a source it serves as-is: a build asset stays
 * immutable, and any other source is revalidated after the larger of
 * `images.minimumCacheTTL` and the source's own max-age. Next.js ignores the
 * source's max-age when it falls back after a failed transform, so that
 * fallback passes null.
 */
export function sourceImageCacheControl(
  isBuildAsset: boolean,
  upstreamCacheControl: string | null,
  config?: ImageConfig,
): string {
  if (isBuildAsset) return IMAGE_CACHE_CONTROL;
  const maxAge = Math.max(
    config?.minimumCacheTTL ?? DEFAULT_MINIMUM_CACHE_TTL,
    cacheControlMaxAge(upstreamCacheControl),
  );
  return `public, max-age=${maxAge}, must-revalidate`;
}

function createPassthroughImageResponse(
  source: Response,
  body: BodyInit | null,
  cacheControl: string,
  config?: ImageConfig,
  readLength: number | null = null,
): Response {
  const headers = new Headers(source.headers);
  setImageResponseHeaders(headers, cacheControl, config);
  // A source read whole is sent at the length read, whatever it declared.
  if (readLength !== null) headers.set("Content-Length", String(readLength));
  return new Response(body, { status: 200, headers });
}

const DEFAULT_IMAGE_MAXIMUM_REDIRECTS = 3;

const IMAGE_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TOO_MANY_INTERNAL_REDIRECTS_MESSAGE =
  '"url" parameter is valid but internal response is invalid';

/**
 * Fetch a source, following the redirects an internal source answers with,
 * as Next.js' `fetchInternalImage` does (packages/next/src/server/image-optimizer.ts,
 * vercel/next.js#100005), for #4564:
 *
 * - Only 301, 302, 303, 307 and 308 with a parseable Location are followed;
 *   any other response is the source's answer, as before.
 * - With no redirects left, the endpoint answers 508.
 * - The Location is validated like a `url` parameter, without matching
 *   localPatterns/remotePatterns again (Next.js' `isRedirect`); an invalid
 *   one answers 400.
 * - A relative Location is fetched again through the internal path; an
 *   absolute one goes through the host's remote fetch (node-remote-image.ts
 *   on Node.js, worker-remote-image.ts on Workers). A host that fetches no
 *   remote sources answers 400 for an absolute redirect target.
 */
export async function fetchImageSourceFollowingRedirects(
  handlers: Pick<ImageHandlers, "allowRemote" | "fetchAsset">,
  imageUrl: string,
  request: Request,
  maximumRedirects: number,
): Promise<Response> {
  let response = await handlers.fetchAsset(imageUrl, request);
  let remaining = maximumRedirects;
  while (IMAGE_REDIRECT_STATUSES.has(response.status)) {
    const location = response.headers.get("Location");
    if (!location || !URL.canParse(location, "http://n")) return response;
    response.body?.cancel().catch(() => {});
    if (remaining === 0) {
      return imageSourceErrorResponse(508, TOO_MANY_INTERNAL_REDIRECTS_MESSAGE);
    }
    remaining--;
    const target = validateImageRedirectLocation(location);
    if (target === null) return imageSourceErrorResponse(400, '"url" parameter is invalid');
    if (target.isAbsolute && !handlers.allowRemote) {
      return imageSourceErrorResponse(400, '"url" parameter is not allowed');
    }
    response = await handlers.fetchAsset(target.href, request);
  }
  return response;
}

/**
 * Next.js' `validateUrlParam` for a redirect Location: a path starting with
 * a single `/`, or an http(s) URL. Pattern lists are not consulted again.
 */
function validateImageRedirectLocation(
  location: string,
): { href: string; isAbsolute: boolean } | null {
  if (location.startsWith("/")) {
    if (location.startsWith("//") || location.startsWith("/\\")) return null;
    return { href: location, isAbsolute: false };
  }
  try {
    const url = new URL(location);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return { href: url.href, isAbsolute: true };
  } catch {
    return null;
  }
}

/** Next.js's 413 for a source larger than `images.maximumResponseBody`. */
function sourceTooLargeResponse(): Response {
  return new Response(INVALID_INTERNAL_IMAGE_RESPONSE_MESSAGE, { status: 413 });
}

/** A source admitted to the image endpoint, typed by its bytes. */
type AdmittedImageSource = {
  source: Response;
  body: ReadableStream<Uint8Array>;
  contentType: string;
};

/**
 * Admit a fetched source as Next.js does, which reads it whole before typing
 * it (fetchInternalImage in packages/next/src/server/image-optimizer.ts): a
 * 413 past `images.maximumResponseBody`, then a 400 for one that is no image
 * or of a type not allowed. A rejected source is read on to the limit to tell
 * the two apart, counting its bytes without holding them. The limit holds the
 * bytes read, whatever length the source declares.
 */
async function admitImageSource(
  fetched: Response,
  limit: number,
  imageConfig: ImageConfig | undefined,
): Promise<AdmittedImageSource | Response> {
  const source = await withDetectedImageContentType(fetched, limit);
  if (source === null) return sourceTooLargeResponse();
  if (!source.ok || !source.body) return failedImageSourceResponse(source);
  const body = source.body;
  // Block unsafe Content-Types (e.g., SVG which can contain embedded
  // scripts). SVG is only allowed when dangerouslyAllowSVG is enabled. Like
  // Next.js, a source of no detected type isn't an image at all.
  const contentType = source.headers.get("Content-Type");
  if (
    contentType !== null &&
    isSafeImageContentType(contentType, imageConfig?.dangerouslyAllowSVG)
  ) {
    return { source, body, contentType };
  }
  const counted = new LimitedImageSource(body, limit);
  const reader = counted.body.getReader();
  try {
    while (!(await reader.read()).done);
  } catch {
    // Past the limit, or a source that failed to read.
  }
  if (counted.tooLarge) return sourceTooLargeResponse();
  return contentType === null ? invalidImageSourceResponse() : imageTypeNotAllowedResponse();
}

/**
 * Serve an admitted source as-is within the limit. One a read proved
 * `withinLimit` is streamed, erroring should it run past the limit; any other
 * is read to its end first, as Next.js reads every source whole, so it gets a
 * 413 rather than a response cut short, whatever length it declares. Only its
 * first bytes are held to replay, so a longer one is fetched again.
 */
async function servePassthroughWithinLimit(
  { source, body }: AdmittedImageSource,
  cacheControl: string,
  imageConfig: ImageConfig | undefined,
  limit: number,
  refetch: () => Promise<Response>,
  withinLimit = false,
): Promise<Response> {
  if (withinLimit) {
    const limited = new LimitedImageSource(body, limit).body;
    return createPassthroughImageResponse(source, limited, cacheControl, imageConfig);
  }
  const reader = new ImageSourceReader(body, limit);
  try {
    await reader.byte(limit);
  } catch (e) {
    if (reader.tooLarge) return sourceTooLargeResponse();
    throw e;
  }
  const held = reader.body();
  if (held) {
    const length = reader.completeLength;
    return createPassthroughImageResponse(source, held, cacheControl, imageConfig, length);
  }
  const refetched = await admitImageSource(await refetch(), limit, imageConfig);
  if (refetched instanceof Response) return refetched;
  return servePassthroughWithinLimit(refetched, cacheControl, imageConfig, limit, refetch, true);
}

/**
 * Handlers for image optimization I/O operations.
 * Workers provide these callbacks to adapt their specific bindings.
 */
export type ImageHandlers = {
  /**
   * Accept absolute sources images.remotePatterns allows, which `fetchAsset`
   * then fetches with the host's SSRF guard: node-remote-image.ts on Node.js,
   * worker-remote-image.ts on Workers.
   */
  allowRemote?: boolean;
  /** Fetch the source image from storage (e.g., Cloudflare ASSETS binding). */
  fetchAsset: (path: string, request: Request) => Promise<Response>;
  /** Optional: Transform the image (resize, format, quality). */
  transformImage?: (
    body: ReadableStream,
    options: { width: number; format: string; quality: number },
  ) => Promise<Response>;
};

/**
 * Handle image optimization requests.
 *
 * Parses and validates the request, fetches the source image via the provided
 * handlers, optionally transforms it, and returns the response with appropriate
 * cache headers.
 */
export async function handleImageOptimization(
  request: Request,
  handlers: ImageHandlers,
  allowedWidths?: number[],
  imageConfig?: ImageConfig,
): Promise<Response> {
  const url = new URL(request.url);
  const params = parseImageParams(url, allowedWidths, imageConfig?.qualities, {
    localPatterns: imageConfig?.localPatterns,
    remote: handlers.allowRemote
      ? { remotePatterns: imageConfig?.remotePatterns, domains: imageConfig?.domains }
      : undefined,
  });

  if (!params) {
    return badRequestResponse();
  }

  const { imageUrl, width, quality } = params;

  const limit = imageSourceLimit(imageConfig);
  const fetchAsset = bufferingInternalImageSources(handlers.fetchAsset, limit);

  // Fetch the source image and admit it as Next.js does: the limit holds for
  // every type, ahead of the type check.
  const fetchedSource = await fetchImageSourceFollowingRedirects(
    { allowRemote: handlers.allowRemote, fetchAsset },
    imageUrl,
    request,
    imageConfig?.maximumRedirects ?? DEFAULT_IMAGE_MAXIMUM_REDIRECTS,
  );
  const isBuildAsset = isImageBuildAsset(fetchedSource);
  const admitted = await admitImageSource(fetchedSource, limit, imageConfig);
  if (admitted instanceof Response) return admitted;
  const { source, contentType: sourceContentType } = admitted;
  const refetch = () => fetchAsset(imageUrl, request);

  // Like Next.js, serve a format it does not optimize as-is, SVG included
  // once dangerouslyAllowSVG admitted it above.
  const sourceMediaType = imageMediaType(sourceContentType);
  const sourceCacheControl = sourceImageCacheControl(
    isBuildAsset,
    source.headers.get("Cache-Control"),
    imageConfig,
  );
  if (BYPASS_IMAGE_CONTENT_TYPES.has(sourceMediaType)) {
    const response = await servePassthroughWithinLimit(
      admitted,
      sourceCacheControl,
      imageConfig,
      limit,
      refetch,
    );
    // Next.js labels an ICO by its detected type, `image/x-icon`, where
    // Workers static assets use the registered `image/vnd.microsoft.icon`.
    // The response served may be a source fetched again, so its own type decides.
    if (
      response.ok &&
      imageMediaType(response.headers.get("Content-Type")) === "image/vnd.microsoft.icon"
    ) {
      response.headers.set("Content-Type", "image/x-icon");
    }
    return response;
  }

  // Negotiate the output format from the Accept header and images.formats.
  const format = negotiateImageFormat(
    request.headers.get("Accept"),
    imageConfig?.formats,
    sourceMediaType,
  );

  // Transform if handler provided, otherwise serve original
  let reader: ImageSourceReader | null = null;
  // The optimizer reads a still source through this, within the limit too.
  let limitedSource: LimitedImageSource | null = null;
  if (handlers.transformImage) {
    try {
      let body: ReadableStream<Uint8Array>;
      // Next.js serves an animated image as-is rather than flattening it to
      // one frame, and answers 413 past the most it reads of a source.
      if (ANIMATABLE_IMAGE_CONTENT_TYPES.has(sourceMediaType)) {
        // Detect animation as the source streams in, then replay the bytes
        // read, or fetch the source again when too many were read to hold.
        reader = new ImageSourceReader(admitted.body, limit);
        const animated = await isAnimatedImage(reader);
        // Next.js reads the whole source before serving it as-is, so an
        // animated one gets a 413 rather than a response cut short.
        if (animated) {
          try {
            await reader.byte(limit);
          } catch (e) {
            if (reader.tooLarge) return sourceTooLargeResponse();
            throw e;
          }
          const held = reader.body();
          if (held) {
            const length = reader.completeLength;
            return createPassthroughImageResponse(
              source,
              held,
              sourceCacheControl,
              imageConfig,
              length,
            );
          }
          reader.cancel();
          const refetched = await admitImageSource(await refetch(), limit, imageConfig);
          if (refetched instanceof Response) return refetched;
          return servePassthroughWithinLimit(
            refetched,
            sourceCacheControl,
            imageConfig,
            limit,
            refetch,
            reader.readWhole,
          );
        }
        let sourceBody = reader.body();
        if (!sourceBody) {
          reader.cancel();
          const refetched = await refetch();
          if (!refetched.ok || !refetched.body) return failedImageSourceResponse(refetched);
          reader = new ImageSourceReader(refetched.body, limit);
          sourceBody = reader.body()!;
        }
        body = sourceBody;
      } else {
        limitedSource = new LimitedImageSource(admitted.body, limit);
        body = limitedSource.body;
      }
      const transformed = await handlers.transformImage(body, {
        width,
        format,
        quality,
      });
      if (limitedSource?.tooLarge || reader?.tooLarge) {
        transformed.body?.cancel().catch(() => {});
        return sourceTooLargeResponse();
      }
      const headers = new Headers(transformed.headers);
      setImageResponseHeaders(headers, sourceCacheControl, imageConfig);

      // Verify the transformed response also has a safe Content-Type.
      // A malicious or buggy transform handler could return HTML.
      if (!isSafeImageContentType(headers.get("Content-Type"), imageConfig?.dangerouslyAllowSVG)) {
        headers.set("Content-Type", format);
      }

      return new Response(transformed.body, { status: 200, headers });
    } catch (e) {
      if (e instanceof ImageSourceTooLargeError || limitedSource?.tooLarge || reader?.tooLarge) {
        return sourceTooLargeResponse();
      }
      console.error("[vinext] Image optimization error:", e);
    }
  }

  // Fallback: serve original image with cache headers. Without an optimizer
  // the source is served as-is; after a failed transform Next.js keeps it
  // for the minimum TTL only.
  const fallbackCacheControl = handlers.transformImage
    ? sourceImageCacheControl(isBuildAsset, null, imageConfig)
    : sourceCacheControl;
  // A source the optimizer never read is served as it is.
  if (!handlers.transformImage || (limitedSource && !limitedSource.disturbed)) {
    return servePassthroughWithinLimit(admitted, fallbackCacheControl, imageConfig, limit, refetch);
  }
  // One it read whole replays.
  const readLength = reader?.completeLength ?? null;
  const replayed = readLength !== null ? reader?.body() : null;
  if (replayed) {
    return createPassthroughImageResponse(
      source,
      replayed,
      fallbackCacheControl,
      imageConfig,
      readLength,
    );
  }
  // Any other is fetched again, and streamed once a read proved it fits. That
  // proof is of the first fetch, so a source that grows past the limit between
  // the two fetches errors its body rather than getting a 413.
  reader?.cancel();
  // One the optimizer let go of is cancelled too, before it is fetched again.
  if (limitedSource && !limitedSource.body.locked) {
    limitedSource.body.cancel().catch(() => {});
  }
  const refetched = await admitImageSource(await refetch(), limit, imageConfig);
  if (refetched instanceof Response) return refetched;
  const withinLimit = limitedSource?.readWhole ?? reader?.readWhole ?? false;
  return servePassthroughWithinLimit(
    refetched,
    fallbackCacheControl,
    imageConfig,
    limit,
    refetch,
    withinLimit,
  );
}

// ---------------------------------------------------------------------------
// Configured image optimizer registry.
//
// The image optimizer is the pluggable transform backend (e.g. Cloudflare
// Images via `env.IMAGES`). It is configured declaratively through the
// `images` option on the `vinext()` plugin — see `image/image-adapters-virtual.ts`
// — and created by the generated `virtual:vinext-image-adapters` module.
// Workers register it on the first request; a Node server creates its own at
// startup and keeps it (prod-server.ts).
//
// The registered optimizer is stored on `globalThis` via `Symbol.for` so a
// single registration is visible across the separate RSC and SSR Vite
// environments (they load distinct module instances), mirroring the data-cache
// handler resolution in `shims/cache.ts`. A Node server's own backend does not
// overwrite it. Without a backend (no adapter configured, or the adapter
// factory threw on a runtime without the required binding), image requests
// fall back to serving the original asset unoptimized, or to `sharp` on Node.
// ---------------------------------------------------------------------------

/**
 * A server-side image optimizer: the transform backend that resizes/transcodes
 * a source image. Produced by an adapter factory (e.g. `imagesOptimizer()` from
 * `@vinext/cloudflare/images/images-optimizer`) and registered via
 * {@link setImageOptimizer}.
 */
export type ImageOptimizer = {
  /**
   * Transform the source image (resize, format, quality). `body` errors past
   * `images.maximumResponseBody`. Read it whole before resolving, as Cloudflare
   * Images does, for a source past the limit to get a 413: the endpoint cannot
   * tell a body left unread from one streamed later into the response, which
   * can only error that response's body.
   */
  transformImage: (
    body: ReadableStream,
    options: { width: number; format: string; quality: number },
  ) => Promise<Response>;
};

const _IMAGE_OPTIMIZER_KEY = Symbol.for("vinext.imageOptimizer");
const _IMAGE_OPTIMIZER_REVISION_KEY = Symbol.for("vinext.imageOptimizerRevision");
const _gImageOptimizer = globalThis as unknown as Record<PropertyKey, ImageOptimizer | undefined>;
const _gImageOptimizerRevision = globalThis as unknown as Record<PropertyKey, number | undefined>;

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
 * Workers register the configured optimizer through this setter, so you don't
 * have to wire `env.IMAGES` into a custom worker entry. A Node server keeps
 * its build's backend separately; a later call to this setter overrides it,
 * `null` included.
 */
export function setImageOptimizer(optimizer: ImageOptimizer | null): void {
  _gImageOptimizer[_IMAGE_OPTIMIZER_KEY] = optimizer ?? undefined;
  _gImageOptimizerRevision[_IMAGE_OPTIMIZER_REVISION_KEY] = getImageOptimizerRevision() + 1;
}

/**
 * Get the process-wide registered optimizer, or `null` when none is
 * registered. A Node server's own configured backend is not registered here.
 */
export function getImageOptimizer(): ImageOptimizer | null {
  return _gImageOptimizer[_IMAGE_OPTIMIZER_KEY] ?? null;
}

/**
 * @internal Counts every {@link setImageOptimizer} call, repeated values and
 * null included, so a Node server can tell a registration made after it
 * started from the one it started with.
 */
export function getImageOptimizerRevision(): number {
  return _gImageOptimizerRevision[_IMAGE_OPTIMIZER_REVISION_KEY] ?? 0;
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
  options: Pick<ImageHandlers, "allowRemote"> = {},
): Promise<Response> {
  const optimizer = getImageOptimizer();
  return handleImageOptimization(
    request,
    {
      allowRemote: options.allowRemote,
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
