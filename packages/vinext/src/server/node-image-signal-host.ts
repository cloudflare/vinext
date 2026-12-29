/**
 * The hook through which the Vite dev and preview servers serve the App
 * Router's image endpoint. @vitejs/plugin-rsc writes the App entry's response
 * as is, so those servers attach a host to the Node request that replaces the
 * image endpoint's response with the image. The host, and the image serving
 * it runs, live in the Vite server's process, so production entries, which
 * only look the host up here, don't carry them.
 */
import type { IncomingMessage } from "node:http";
import type { ImageConfig } from "./image-optimization.js";

const NODE_IMAGE_SIGNAL_HOST = Symbol.for("vinext.node-image-signal-host");

export type NodeImageSignalOptions = {
  allowedWidths: number[];
  imageConfig: ImageConfig | undefined;
  /** The dev server's endpoint, with Next.js' dev rules. */
  isDev: boolean;
  basePath: string;
  /** next.config `assetPrefix`, under whose path the build output is served. */
  assetPrefix?: string;
};

/**
 * Replace the image endpoint response the App entry sent for `request`, which
 * srvx made from `req`, with the image.
 */
export type NodeImageSignalHost = (
  request: Request,
  response: Response,
  req: IncomingMessage,
  options: NodeImageSignalOptions,
) => Promise<Response>;

/**
 * srvx, which serves @vitejs/plugin-rsc's dev and preview handlers, exposes
 * the Node request it wraps.
 */
type SrvxNodeRequest = Request & {
  runtime?: { node?: { req?: IncomingMessage } };
};

/** Let the App entry's image endpoint response to this Node request be replaced with the image. */
export function attachNodeImageSignalHost(req: IncomingMessage, host: NodeImageSignalHost): void {
  Object.defineProperty(req, NODE_IMAGE_SIGNAL_HOST, { configurable: true, value: host });
}

/**
 * Serve an image endpoint response through the host attached to the srvx
 * request it answers. A request with no host keeps the response.
 */
export function serveImageSignalOnNodeHost(
  request: Request,
  response: Response,
  options: () => NodeImageSignalOptions,
): Promise<Response> | Response {
  const req = (request as SrvxNodeRequest).runtime?.node?.req;
  const host: unknown = req ? Reflect.get(req, NODE_IMAGE_SIGNAL_HOST) : undefined;
  if (typeof host !== "function" || !req) return response;
  return (host as NodeImageSignalHost)(request, response, req, options());
}
