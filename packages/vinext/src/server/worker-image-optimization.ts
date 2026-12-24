/**
 * Image optimization for Worker hosts. A local source is fetched as an
 * anonymous direct request would receive it, like Next.js' fetchInternalImage
 * (packages/next/src/server/image-optimizer.ts), so middleware that denies or
 * redirects a direct request also denies the optimizer.
 */
import { isNextStaticPath } from "../utils/asset-prefix.js";
import { resolveClientBuildFile } from "./client-build-files.js";
import {
  handleConfiguredImageOptimization,
  IMAGE_REPRESENTATION_HEADER_NAMES,
  imageSourceMethod,
  internalResponseStatusOnly,
  invalidImageSourceResponse,
  isImageSourceBodyStatus,
  isRouteImageSource,
  isRouteImageSourceStatus,
  isStaticImageSource,
  markImageBuildAsset,
  markImageStaticSource,
  routeResponseImageSource,
  type ImageConfig,
  type ImageOptimizationSignal,
} from "./image-optimization.js";
import { VINEXT_PRERENDER_SPECIAL_ERROR_HEADER } from "./headers.js";
import type { VinextAssetFetcher } from "./multi-stage.js";
import { attachRequestCfMetadata } from "./request-pipeline.js";
import { readStaticFileSignal, readStaticFileSignalRequestHeaders } from "./static-file-signal.js";
import { createStaticAssetRequest, mergeHeaders } from "./worker-utils.js";

export type WorkerImageSourceOptions = {
  assets: VinextAssetFetcher;
  basePath: string;
  assetPathPrefix: string;
  clientBuildFiles: ReadonlySet<string>;
  /**
   * Run `sourceRequest`, a GET without the caller's headers, through the
   * application pipeline and return what it serves with a 2xx outcome (the
   * public file it selects, or what a route sends), a response carrying the
   * pipeline's status when that is outside 200-299, or null.
   */
  fetchPipelineSource(sourceRequest: Request): Promise<Response | null>;
};

// Representation headers belong to the image, not to middleware's response,
// and only a page's special error carries the internal header.
const OMITTED_MIDDLEWARE_HEADERS = new Set([
  ...IMAGE_REPRESENTATION_HEADER_NAMES,
  "content-type",
  VINEXT_PRERENDER_SPECIAL_ERROR_HEADER,
]);

function cancelResponseBody(response: Response): void {
  const body = response.body;
  if (!body || body.locked) return;
  void body.cancel().catch(() => {
    /* ignore cancellation failures on discarded bodies */
  });
}

/**
 * Return the pathname of the `_next/static` file a source's decoded pathname
 * names, or null. Next.js matches the decoded pathname against its
 * `.next/static` files literally, so a `.`, `..` or empty segment names no
 * file. The asset binding decodes each segment once, so each segment is
 * encoded once from the name checked here. Parsing the decoded pathname as a
 * URL again would resolve a segment that decoded to `%2E%2E` as `..`, outside
 * `_next/static`.
 */
function resolveNextStaticFile(
  decodedPathname: string,
  options: WorkerImageSourceOptions,
): string | null {
  if (!isNextStaticPath(decodedPathname, options.basePath, options.assetPathPrefix)) return null;
  const segments = decodedPathname.split("/").slice(1);
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  return "/" + segments.map(encodeURIComponent).join("/");
}

/**
 * Fetch a local image source. Build output is fetched from the asset binding,
 * which serves it before the Worker and its middleware. Any other source is
 * what the application pipeline serves for it with a 2xx outcome.
 */
export async function fetchWorkerImageSource(
  imageUrl: string,
  request: Request,
  options: WorkerImageSourceOptions,
): Promise<Response> {
  const sourceUrl = new URL(imageUrl, request.url);
  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(sourceUrl.pathname);
  } catch {
    return invalidImageSourceResponse();
  }

  // Next.js keeps the image request's method for every local source, but runs
  // HEAD as GET.
  const method = imageSourceMethod(request);
  const nextStaticFile = resolveNextStaticFile(decodedPathname, options);
  // Next.js serves a static file to GET and HEAD only: router-server.ts
  // answers any other method with 405 once a file matched, and a path no file
  // matches keeps its 404. So build output requested with another method is a
  // 405 source, which the image handler reports with that status, when the
  // asset binding has the file, and otherwise the binding's own answer.
  if (nextStaticFile !== null) {
    const asset = markImageBuildAsset(
      await options.assets.fetch(new Request(new URL(nextStaticFile, request.url))),
    );
    if (method !== "GET" && asset.ok) {
      cancelResponseBody(asset);
      return internalResponseStatusOnly(405);
    }
    // Like Next.js, only a static media href is immutable; other build output
    // keeps the larger of minimumCacheTTL and the asset's max-age.
    return isStaticImageSource(imageUrl, options.basePath) ? markImageStaticSource(asset) : asset;
  }
  const clientBuildFile = resolveClientBuildFile(
    sourceUrl.pathname,
    options.basePath,
    options.clientBuildFiles,
  );
  // A client build file is one the build emitted, so it always matches.
  if (clientBuildFile !== null) {
    if (method !== "GET") return internalResponseStatusOnly(405);
    return options.assets.fetch(new Request(new URL(clientBuildFile, request.url)));
  }

  // Without the caller's headers, but with the connection's Cloudflare
  // metadata, as Next.js keeps the caller's socket.
  const sourceResponse = await options.fetchPipelineSource(
    attachRequestCfMetadata(new Request(sourceUrl, { method, signal: request.signal }), request),
  );
  // A route's response is kept on any 2xx, for the optimizer to refuse an
  // empty body as Next.js does.
  if (
    sourceResponse &&
    (isImageSourceBodyStatus(sourceResponse.status) || isRouteImageSource(sourceResponse))
  ) {
    return sourceResponse;
  }
  if (sourceResponse) cancelResponseBody(sourceResponse);
  // A status outside 200-299 is the pipeline's own answer, which the image
  // handler reports with that status, or follows when it is a redirect.
  if (sourceResponse && !sourceResponse.ok) {
    return internalResponseStatusOnly(
      sourceResponse.status,
      sourceResponse.headers.get("Location"),
    );
  }
  return invalidImageSourceResponse();
}

/**
 * Give a public-file source the Cache-Control and ETag middleware or
 * `headers()` staged for it, which a direct request receives in place of the
 * asset's own and Next.js' internal source fetch reads. Like Next.js's `send`,
 * which keeps a preset ETag only when it is non-empty, an empty staged ETag
 * leaves the asset's.
 */
export function withStagedSourceHeaders(asset: Response, staged: Headers): Response {
  const cacheControl = staged.get("Cache-Control");
  const etag = staged.get("ETag");
  if (cacheControl === null && !etag) return asset;
  const headers = new Headers(asset.headers);
  if (cacheControl !== null) headers.set("Cache-Control", cacheControl);
  if (etag) headers.set("ETag", etag);
  return new Response(asset.body, {
    status: asset.status,
    statusText: asset.statusText,
    headers,
  });
}

/**
 * Return the image source the pipeline served for a source request, provided
 * it answered with a 2xx outcome. A framework static-file signal with a
 * body-bearing status selects a public file, fetched with middleware's request
 * header overrides, as resolveStaticAssetSignal fetches it, and kept with the
 * Cache-Control and ETag the pipeline staged. Any other 2xx response is what a Route
 * Handler, API route or page sent, which Next.js' fetchInternalImage optimizes
 * like a file, and refuses as an invalid internal response when it is empty.
 * A status outside 200-299 is returned as a bodiless response with that
 * status, and a redirect's Location.
 */
export function resolvePipelineImageSource(
  response: Response,
  sourceRequest: Request,
  assets: VinextAssetFetcher,
): Promise<Response> | Response | null {
  if (!isRouteImageSourceStatus(response.status)) {
    cancelResponseBody(response);
    return internalResponseStatusOnly(response.status, response.headers.get("Location"));
  }
  const signal = readStaticFileSignal(response);
  if (signal === null) return routeResponseImageSource(response);
  if (!isImageSourceBodyStatus(response.status)) {
    cancelResponseBody(response);
    return null;
  }
  const requestHeaders = readStaticFileSignalRequestHeaders(response);
  const staged = response.headers;
  cancelResponseBody(response);
  return Promise.resolve(
    assets.fetch(createStaticAssetRequest(signal, sourceRequest, requestHeaders)),
  ).then((asset) => withStagedSourceHeaders(asset, staged));
}

/**
 * Serve the App Router image endpoint once the request handler admitted it
 * through middleware and rewrites. Config and middleware response headers are
 * sent with the image, as Next.js does.
 */
export async function serveWorkerImageOptimization(
  request: Request,
  signal: ImageOptimizationSignal,
  allowedWidths: number[] | undefined,
  imageConfig: ImageConfig | undefined,
  options: WorkerImageSourceOptions,
): Promise<Response> {
  // The query middleware and rewrites selected, which the handler validated.
  const imageUrl = new URL(request.url);
  imageUrl.search = signal.search;
  // The image endpoint never reads the request's body, which the handler may
  // have read already for a POST, so the image request is made without it.
  const imageRequest = attachRequestCfMetadata(
    new Request(imageUrl, {
      method: request.method,
      headers: request.headers,
      signal: request.signal,
    }),
    request,
  );
  const response = await handleConfiguredImageOptimization(
    // Format negotiation reads the request headers after middleware's overrides.
    signal.requestHeaders
      ? new Request(imageRequest, { headers: signal.requestHeaders })
      : imageRequest,
    (sourceUrl) => fetchWorkerImageSource(sourceUrl, imageRequest, options),
    allowedWidths,
    imageConfig,
  );
  return withImageSignalHeaders(response, signal);
}

/**
 * Send the config and middleware response headers an image signal carries
 * with the image endpoint's response, as Next.js does.
 */
export function withImageSignalHeaders(
  response: Response,
  signal: ImageOptimizationSignal,
): Response {
  const middlewareHeaders: Record<string, string | string[]> = {};
  signal.middlewareHeaders.forEach((value, name) => {
    if (name === "set-cookie" || OMITTED_MIDDLEWARE_HEADERS.has(name)) return;
    middlewareHeaders[name] = value;
  });
  const cookies = signal.middlewareHeaders.getSetCookie();
  if (cookies.length > 0) middlewareHeaders["set-cookie"] = cookies;
  const merged = mergeHeaders(response, middlewareHeaders);
  if (response.status < 400) return merged;
  // Next.js sets config and middleware headers before the image handler, so
  // only an image replaces their Content-Type and Content-Encoding.
  const errorHeaders = new Headers(merged.headers);
  let replaced = false;
  for (const name of ["content-type", "content-encoding"]) {
    const value = signal.middlewareHeaders.get(name);
    if (value === null) continue;
    errorHeaders.set(name, value);
    replaced = true;
  }
  if (!replaced) return merged;
  return new Response(merged.body, {
    headers: errorHeaders,
    status: merged.status,
    statusText: merged.statusText,
  });
}
