/**
 * Image endpoint for the Vite dev and preview hosts, which have no image
 * optimizer. Like Next.js' fetchInternalImage
 * (packages/next/src/server/image-optimizer.ts), a local source is fetched by
 * dispatching a mocked request through the server's own request handling, so
 * it is whatever a direct request receives: a file Vite serves, a public file,
 * or what a route sends after middleware. The source is then typed by its
 * bytes and served with the image headers, its ETag and a 304 for a fresh
 * conditional request.
 */
import type { IncomingMessage } from "node:http";
import {
  DEFAULT_MAXIMUM_RESPONSE_BODY,
  handleImageOptimization,
  imageSourceMethod,
  internalResponseStatusOnly,
  invalidImageSourceResponse,
  isRouteImageSourceStatus,
  isStaticImageSource,
  markImageBuildAsset,
  markImageStaticSource,
  readImageOptimizationSignal,
  routeResponseImageSource,
  type ImageConfig,
} from "./image-optimization.js";
import { withImageSignalHeaders } from "./worker-image-optimization.js";
import { assetPrefixPathname, isNextStaticPath } from "../utils/asset-prefix.js";

const NODE_IMAGE_SOURCE_HOST = Symbol.for("vinext.node-image-source-host");

/**
 * Dispatch a request for a local image source through the server's own
 * request handling, as a mocked request on the image request's socket, with no
 * header but Host. Resolves to what it answered, or null when nothing did.
 * Like Next.js' MockedResponse, it holds at most `maximumResponseBody` bytes
 * and one more, so the reader answers 413, and stops the writer there.
 */
export type NodeImageSourceHost = (
  req: IncomingMessage,
  sourceUrl: string,
  method: string,
  signal: AbortSignal,
  maximumResponseBody: number,
) => Promise<Response | null>;

/**
 * Let the App Router entry's image endpoint response to this Node request be
 * replaced with the image. Vite's dev and preview servers attach one, since
 * @vitejs/plugin-rsc writes the entry's response as is.
 */
export function attachNodeImageSourceHost(req: IncomingMessage, host: NodeImageSourceHost): void {
  Object.defineProperty(req, NODE_IMAGE_SOURCE_HOST, { configurable: true, value: host });
}

const STATIC_FILE_SOURCE = Symbol.for("vinext.node-static-file-source");

/**
 * Mark a source that one of Vite's static file middlewares served from a file,
 * as opposed to what a proxy, a middleware or a route answered for its URL.
 */
export function markStaticFileSource(response: Response): Response {
  Reflect.set(response, STATIC_FILE_SOURCE, true);
  return response;
}

function isStaticFileSource(response: Response): boolean {
  return Reflect.get(response, STATIC_FILE_SOURCE) === true;
}

function cancelResponseBody(response: Response): void {
  const body = response.body;
  if (!body || body.locked) return;
  body.cancel().catch(() => {
    /* the source is discarded either way */
  });
}

export type NodeHostImageOptions = {
  allowedWidths: number[];
  imageConfig: ImageConfig | undefined;
  /** The dev server's endpoint, with Next.js' dev rules. */
  isDev: boolean;
  basePath: string;
  /** next.config `assetPrefix`, under whose path the build output is served. */
  assetPrefix?: string;
  /**
   * Fetch a source: `sourceUrl` is its path and query, `method` the method to
   * run it with, and `maximumResponseBody` the most of its body to hold.
   */
  fetchSource(
    sourceUrl: string,
    method: string,
    signal: AbortSignal,
    maximumResponseBody: number,
  ): Promise<Response | null>;
};

/** Whether a source's path is under the build output's `_next/static`. */
function isBuildOutputPath(
  sourceUrl: string,
  options: Pick<NodeHostImageOptions, "basePath" | "assetPrefix">,
): boolean {
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(sourceUrl, "http://localhost").pathname);
  } catch {
    return false;
  }
  return isNextStaticPath(
    pathname,
    options.basePath,
    assetPrefixPathname(options.assetPrefix ?? ""),
  );
}

/**
 * Serve the image endpoint for `imageRequest`, whose URL holds the image query
 * middleware and rewrites selected and whose headers are the request's after
 * middleware's overrides. Like Next.js' fetchInternalImage, a source runs with
 * the image request's method (HEAD as GET), any 2xx answer is the source, and
 * a status outside 200-299 is reported, a redirect is followed, and a static
 * media source is served immutably.
 */
export function serveNodeHostImageOptimization(
  imageRequest: Request,
  options: NodeHostImageOptions,
): Promise<Response> {
  const maximumResponseBody =
    options.imageConfig?.maximumResponseBody ?? DEFAULT_MAXIMUM_RESPONSE_BODY;
  return handleImageOptimization(
    imageRequest,
    {
      fetchAsset: async (imageUrl) => {
        const response = await options.fetchSource(
          imageUrl,
          imageSourceMethod(imageRequest),
          imageRequest.signal,
          maximumResponseBody,
        );
        if (response === null) return invalidImageSourceResponse();
        let source: Response;
        if (isRouteImageSourceStatus(response.status)) {
          // In `vite preview`, Vite serves the client build output with
          // `no-cache`. As the Worker marks what its asset binding serves, a
          // `_next/static` file Vite served, and nothing else answered for that
          // path, keeps the immutable max-age Next.js' static server sends it
          // with when a redirect reaches it. Dev serves no build output, and
          // revalidates a source that isn't static.
          const buildAsset =
            !options.isDev && isStaticFileSource(response) && isBuildOutputPath(imageUrl, options);
          source = routeResponseImageSource(response);
          if (buildAsset) {
            markImageBuildAsset(source);
          }
        } else {
          // A status outside 200-299 is reported, and a redirect followed, by
          // the image handler, as on the production hosts.
          cancelResponseBody(response);
          source = internalResponseStatusOnly(response.status, response.headers.get("Location"));
        }
        // Like Next.js, only a static media href is immutable, read from the
        // URL requested before any redirect is followed.
        return isStaticImageSource(imageUrl, options.basePath)
          ? markImageStaticSource(source)
          : source;
      },
    },
    options.allowedWidths,
    options.imageConfig,
    { isDev: options.isDev },
  );
}

/**
 * srvx, which serves @vitejs/plugin-rsc's dev and preview handlers, exposes
 * the Node request it wraps.
 */
type SrvxNodeRequest = Request & {
  runtime?: { node?: { req?: IncomingMessage } };
};

export type NodeImageSignalOptions = Omit<NodeHostImageOptions, "fetchSource">;

/**
 * Replace the App Router's image endpoint response with the image, through
 * the source host attached to the srvx request it answers. Any other response,
 * or a request with no host, is returned unchanged.
 */
export async function serveImageSignalOnNodeHost(
  request: Request,
  response: Response,
  options: NodeImageSignalOptions,
): Promise<Response> {
  const signal = readImageOptimizationSignal(response);
  if (signal === null) return response;
  const req = (request as SrvxNodeRequest).runtime?.node?.req;
  const host: unknown = req ? Reflect.get(req, NODE_IMAGE_SOURCE_HOST) : undefined;
  if (typeof host !== "function" || !req) return response;
  cancelResponseBody(response);

  const imageUrl = new URL(request.url);
  imageUrl.search = signal.search;
  // The image endpoint never reads the request's body, and format negotiation
  // and the ETag check read the request headers after middleware's overrides.
  const imageRequest = new Request(imageUrl, {
    method: request.method,
    headers: signal.requestHeaders ?? request.headers,
    signal: request.signal,
  });
  const image = await serveNodeHostImageOptimization(imageRequest, {
    ...options,
    fetchSource: (sourceUrl, method, abortSignal, maximumResponseBody) =>
      (host as NodeImageSourceHost)(req, sourceUrl, method, abortSignal, maximumResponseBody),
  });
  return withImageSignalHeaders(image, signal);
}
