import type { IncomingMessage, ServerResponse } from "node:http";
import { notFoundResponse } from "./http-error-responses.js";

const STATIC_FILE_SIGNAL = Symbol.for("vinext.static-file-signal");
const STATIC_FILE_REQUEST_HEADERS = Symbol.for("vinext.static-file-request-headers");
const NODE_STATIC_FILE_HOST = Symbol.for("vinext.node-static-file-host");
const STATIC_FILE_SIGNAL_TRANSPORT_HEADER = "x-vinext-stage-static-file";
const STATIC_FILE_REQUEST_HEADERS_TRANSPORT_HEADER = "x-vinext-stage-static-file-request-headers";
const STATIC_FILE_REPRESENTATION_HEADERS = [
  "content-encoding",
  "content-length",
  "content-type",
  "transfer-encoding",
] as const;

export type StaticFileSignalContext = {
  headers: Headers | null;
  status: number | null;
};

/**
 * Mark a response created by vinext's public-file router.
 *
 * The symbol carries the file's URL pathname across the built RSC module
 * boundary before the host runtime can fetch the asset. Application response
 * headers remain ordinary metadata and cannot alter framework control flow.
 */
function markStaticFileSignal(
  response: Response,
  urlPathname: string,
  requestHeaders: Headers | null,
): Response {
  Object.defineProperty(response, STATIC_FILE_SIGNAL, {
    value: urlPathname,
  });
  if (requestHeaders) {
    Object.defineProperty(response, STATIC_FILE_REQUEST_HEADERS, { value: requestHeaders });
  }
  return response;
}

function withoutTransportHeader(response: Response): Response {
  if (
    !response.headers.has(STATIC_FILE_SIGNAL_TRANSPORT_HEADER) &&
    !response.headers.has(STATIC_FILE_REQUEST_HEADERS_TRANSPORT_HEADER)
  ) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.delete(STATIC_FILE_SIGNAL_TRANSPORT_HEADER);
  headers.delete(STATIC_FILE_REQUEST_HEADERS_TRANSPORT_HEADER);
  if (response.status < 200 || response.status > 599) {
    // Non-standard responses such as Worker WebSocket upgrades cannot be
    // reconstructed with the standard Response constructor. They can never be
    // static-file signals, so leave the untrusted header inert.
    return response;
  }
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

/**
 * Create the only response shape that host runtimes may resolve as an asset.
 * `urlPathname` is the file's URL pathname, which hosts fetch or decode once
 * as they would a request for the file. `requestHeaders` are the request
 * headers after middleware's overrides, which the asset fetch uses in place
 * of the original request's headers.
 */
export function createStaticFileSignal(
  urlPathname: string,
  context: StaticFileSignalContext,
  requestHeaders: Headers | null = null,
): Response {
  const headers = new Headers();
  if (context.headers) {
    for (const [key, value] of context.headers) {
      headers.append(key, value);
    }
  }
  return markStaticFileSignal(
    new Response(null, {
      status: context.status ?? 200,
      headers,
    }),
    urlPathname,
    requestHeaders,
  );
}

/**
 * Carry a static-file signal from `source` over to `target`, a response
 * rebuilt from it, so a host still serves the file. `target` is returned
 * unchanged when `source` isn't a signal.
 */
export function preserveStaticFileSignal(source: Response, target: Response): Response {
  const urlPathname = readStaticFileSignal(source);
  if (urlPathname === null) return target;
  return markStaticFileSignal(target, urlPathname, readStaticFileSignalRequestHeaders(source));
}

/** Whether this response was created by vinext's public-file router. */
export function isStaticFileSignal(response: Response): boolean {
  return typeof Reflect.get(response, STATIC_FILE_SIGNAL) === "string";
}

/** Return the asset's URL pathname only for a framework-created signal. */
export function readStaticFileSignal(response: Response): string | null {
  const signal = Reflect.get(response, STATIC_FILE_SIGNAL);
  return typeof signal === "string" ? signal : null;
}

/** Return the post-middleware request headers a framework-created signal carries. */
export function readStaticFileSignalRequestHeaders(response: Response): Headers | null {
  const headers = Reflect.get(response, STATIC_FILE_REQUEST_HEADERS);
  return headers instanceof Headers ? headers : null;
}

/** The public file a static-file signal names, as a Node host serves it. */
type NodeStaticFile = {
  /** The file's URL pathname, which the host decodes once to the file's name. */
  urlPathname: string;
  /** Config and middleware response headers, without representation headers. */
  headers: Headers;
  /** The status middleware set for the rewrite; 200 when it set none. */
  status: number;
  /** The request headers after middleware's overrides, when it set any. */
  requestHeaders: Headers | null;
};

/**
 * Serves a static-file signal's file on the Node response. Resolves true once
 * the response is written, or false, leaving it untouched, when no file
 * answered.
 */
export type NodeStaticFileHost = (
  req: IncomingMessage,
  res: ServerResponse,
  file: NodeStaticFile,
) => Promise<boolean>;

/**
 * srvx, which serves @vitejs/plugin-rsc's dev and preview handlers, exposes
 * the Node request and response it wraps.
 */
type SrvxNodeRequest = Request & {
  runtime?: { node?: { req?: IncomingMessage; res?: ServerResponse } };
};

/**
 * Let the entry's response to this Node request serve a public file. Vite's
 * dev and preview servers attach one, since @vitejs/plugin-rsc writes the
 * entry's response as is, where the production server and the Workers entry
 * resolve static-file signals themselves.
 */
export function attachNodeStaticFileHost(req: IncomingMessage, host: NodeStaticFileHost): void {
  Object.defineProperty(req, NODE_STATIC_FILE_HOST, { configurable: true, value: host });
}

/**
 * Serve a static-file signal through the host attached to the srvx request it
 * answers, as the production server does with its own static file server.
 * Any other response, or a request with no host, is returned unchanged.
 */
export async function serveStaticFileSignalOnNodeHost(
  request: Request,
  response: Response,
): Promise<Response> {
  const urlPathname = readStaticFileSignal(response);
  if (urlPathname === null) return response;
  const node = (request as SrvxNodeRequest).runtime?.node;
  const host: unknown = node?.req ? Reflect.get(node.req, NODE_STATIC_FILE_HOST) : undefined;
  if (typeof host !== "function" || !node?.req || !node.res) return response;

  const headers = new Headers(response.headers);
  for (const name of STATIC_FILE_REPRESENTATION_HEADERS) headers.delete(name);
  const served = await (host as NodeStaticFileHost)(node.req, node.res, {
    urlPathname,
    headers,
    status: response.status,
    requestHeaders: readStaticFileSignalRequestHeaders(response),
  });
  if (!served) {
    // Like the production server, a file gone since the public-file scan is
    // a 404 that keeps config and middleware headers.
    return notFoundResponse({ headers });
  }
  // srvx skips the head of a response whose head the host already sent, and
  // ending an ended response is a no-op.
  return new Response(null, { status: node.res.statusCode });
}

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
 * Encode a framework-authenticated signal for a standards-only stage transport.
 * Post-middleware request headers travel in the body, which has no platform
 * size limit, rather than in a response header. Their marker header carries
 * the real status, since the body needs a status that allows one.
 */
export function serializeStaticFileSignalForTransport(response: Response, token: string): Response {
  const signal = readStaticFileSignal(response);
  if (signal === null) return response;
  const headers = new Headers(response.headers);
  for (const name of STATIC_FILE_REPRESENTATION_HEADERS) headers.delete(name);
  // Middleware response headers ride on the signal, so an application value
  // under the reserved marker name must not reach the restoring stage.
  headers.delete(STATIC_FILE_REQUEST_HEADERS_TRANSPORT_HEADER);
  headers.set(STATIC_FILE_SIGNAL_TRANSPORT_HEADER, `${token}:${signal}`);
  const requestHeaders = readStaticFileSignalRequestHeaders(response);
  if (!requestHeaders) {
    return new Response(null, {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  }
  headers.set(STATIC_FILE_REQUEST_HEADERS_TRANSPORT_HEADER, `${token}:${response.status}`);
  return new Response(JSON.stringify([...requestHeaders]), { headers });
}

/** Restore and consume a signal returned by the trusted response-stage wrapper. */
export async function restoreStaticFileSignalFromTransport(
  response: Response,
  token: string,
): Promise<Response> {
  const transported = response.headers.get(STATIC_FILE_SIGNAL_TRANSPORT_HEADER);
  const requestHeadersMarker = response.headers.get(STATIC_FILE_REQUEST_HEADERS_TRANSPORT_HEADER);
  const cleaned = withoutTransportHeader(response);
  const prefix = `${token}:`;
  if (transported === null || !transported.startsWith(prefix)) return cleaned;
  const urlPathname = transported.slice(prefix.length);
  try {
    if (!decodeURIComponent(urlPathname).startsWith("/")) return cleaned;
  } catch {
    return cleaned;
  }
  if (requestHeadersMarker === null) {
    return markStaticFileSignal(cleaned, urlPathname, null);
  }
  const status = Number(
    requestHeadersMarker.startsWith(prefix) ? requestHeadersMarker.slice(prefix.length) : NaN,
  );
  if (!Number.isInteger(status) || status < 200 || status > 599) return cleaned;
  // The token authenticates this body as the response stage's own output.
  const entries: unknown = JSON.parse(await cleaned.text());
  if (!isHeaderEntries(entries)) {
    throw new Error("Invalid static-file request headers from the response stage");
  }
  return markStaticFileSignal(
    new Response(null, { headers: cleaned.headers, status }),
    urlPathname,
    new Headers(entries),
  );
}
