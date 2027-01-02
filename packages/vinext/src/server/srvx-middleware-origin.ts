import type { IncomingMessage } from "node:http";
import type { TLSSocket } from "node:tls";
import { resolveRequestProtocol, resolveTrustedForwardedHost } from "./proxy-trust.js";

/**
 * srvx, which serves Nitro's Node presets and @vitejs/plugin-rsc's dev and
 * preview handlers, exposes the Node request it wraps.
 */
type SrvxNodeRequest = Request & {
  runtime?: { node?: { req?: Pick<IncomingMessage, "socket"> } };
};

// A property, not a module-level map: the request may be dispatched to an
// entry built for another Vite environment, with its own copy of this module.
const SRVX_MIDDLEWARE_ORIGIN = Symbol.for("vinext.srvx-middleware-origin");

/**
 * The server-owned origin middleware runs against when srvx serves the
 * request on Node. srvx builds `request.url` from the client's Host and
 * `X-Forwarded-Proto` headers, which must not decide whether a rewrite to
 * another host is external, so like the Node production server (and Next.js,
 * which uses its hostname and port) this uses the socket's TLS state and
 * local port, or a trusted `X-Forwarded-Proto` and `X-Forwarded-Host`.
 * Undefined on other hosts, and on Vercel, which routes by hostname like
 * Workers; they keep the request URL's origin. A request made in-process for
 * a srvx request ({@link withSrvxMiddlewareOrigin}) gets that request's.
 */
export function resolveSrvxMiddlewareOrigin(request: Request): string | undefined {
  const carried: unknown = Reflect.get(request, SRVX_MIDDLEWARE_ORIGIN);
  if (typeof carried === "string") return carried;
  const socket = (request as SrvxNodeRequest).runtime?.node?.req?.socket;
  if (!socket || process.env.VERCEL) return undefined;
  const encrypted = (socket as Partial<TLSSocket>).encrypted === true;
  const protocol =
    encrypted || resolveRequestProtocol(request.headers) === "https" ? "https:" : "http:";
  const host =
    resolveTrustedForwardedHost(request.headers) ??
    (socket.localPort === undefined ? "localhost" : `localhost:${socket.localPort}`);
  return `${protocol}//${host}`;
}

/**
 * Give `target`, a request made in-process to dispatch through the entry,
 * such as an image source, the server-owned origin middleware runs against for
 * `source`, the srvx request it was made for. `target` has no Node request of
 * its own, and its URL takes its origin from the client's Host header.
 */
export function withSrvxMiddlewareOrigin(target: Request, source: Request): Request {
  const origin = resolveSrvxMiddlewareOrigin(source);
  if (origin !== undefined) {
    Object.defineProperty(target, SRVX_MIDDLEWARE_ORIGIN, { configurable: true, value: origin });
  }
  return target;
}
