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
import { assetPrefixPathname, isNextStaticPath } from "../utils/asset-prefix.js";
import {
  DEFAULT_MAXIMUM_RESPONSE_BODY,
  handleImageOptimization,
  imageSourceMethod,
  invalidImageSourceResponse,
  isRouteImageSourceStatus,
  markImageBuildAsset,
  readImageOptimizationSignal,
  routeResponseImageSource,
  type ImageConfig,
} from "./image-optimization.js";
import { withImageSignalHeaders } from "./worker-image-optimization.js";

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
  assetPrefix: string;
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

/**
 * Serve the image endpoint for `imageRequest`, whose URL holds the image query
 * middleware and rewrites selected and whose headers are the request's after
 * middleware's overrides. Like Next.js' fetchInternalImage, a source runs with
 * the image request's method (HEAD as GET), any 2xx answer is the source, and
 * a build asset is served immutably.
 */
export function serveNodeHostImageOptimization(
  imageRequest: Request,
  options: NodeHostImageOptions,
): Promise<Response> {
  const assetPathPrefix = assetPrefixPathname(options.assetPrefix);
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
        if (!isRouteImageSourceStatus(response.status)) {
          cancelResponseBody(response);
          return invalidImageSourceResponse();
        }
        const source = routeResponseImageSource(response);
        let pathname: string;
        try {
          pathname = decodeURIComponent(new URL(imageUrl, "http://localhost").pathname);
        } catch {
          return source;
        }
        return isNextStaticPath(pathname, options.basePath, assetPathPrefix)
          ? markImageBuildAsset(source)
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
