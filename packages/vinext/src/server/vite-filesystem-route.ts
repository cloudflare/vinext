import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import type { Connect } from "vite";
import type { NodeStaticFileHost } from "./static-file-signal.js";

/**
 * Serve `requestPathname` through Vite's own public and static file
 * middlewares, with `stagedHeaders` set on the response. Resolves true once one
 * of them wrote the response, or false, with the request and response
 * restored, when none matched.
 */
export async function serveViteFilesystemRoute(
  middlewares: readonly Connect.NextHandleFunction[],
  req: IncomingMessage,
  res: ServerResponse,
  requestPathname: string,
  stagedHeaders: Record<string, string | string[]>,
): Promise<boolean> {
  const originalUrl = req.url;
  const originalStatusCode = res.statusCode;
  const originalStatusMessage = res.statusMessage;
  const originalHeaders = res.getHeaders();

  req.url = requestPathname;
  for (const [key, value] of Object.entries(stagedHeaders)) {
    res.setHeader(key, value);
  }

  const restore = () => {
    req.url = originalUrl;
    res.statusCode = originalStatusCode;
    res.statusMessage = originalStatusMessage;
    for (const key of Object.keys(res.getHeaders())) res.removeHeader(key);
    for (const [key, value] of Object.entries(originalHeaders)) {
      if (value !== undefined) res.setHeader(key, value);
    }
  };

  try {
    for (const middleware of middlewares) {
      const outcome = await new Promise<"next" | "served">((resolve, reject) => {
        let settled = false;
        const settle = (value: "next" | "served", error?: unknown) => {
          if (settled) return;
          settled = true;
          res.off("finish", onServed);
          res.off("close", onServed);
          if (error) reject(error);
          else resolve(value);
        };
        const onServed = () => settle("served");
        res.once("finish", onServed);
        res.once("close", onServed);
        middleware(req, res, (error?: unknown) => settle("next", error));
        if (res.writableEnded) settle("served");
      });
      if (outcome === "served") {
        req.url = originalUrl;
        return true;
      }
    }
  } catch (error) {
    restore();
    throw error;
  }

  restore();
  return false;
}

// The production server ignores Range and validators when middleware set a
// status other than 200, and sends the file with that status.
const NO_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

const STATUS_OVERRIDE_IGNORED_REQUEST_HEADERS = [
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "if-unmodified-since",
  "range",
];

function toIncomingHeaders(headers: Headers): IncomingHttpHeaders {
  const incoming: IncomingHttpHeaders = {};
  for (const [name, value] of headers) incoming[name] = value;
  return incoming;
}

function toStagedHeaders(headers: Headers): Record<string, string | string[]> {
  const staged: Record<string, string | string[]> = {};
  for (const [name, value] of headers) {
    if (name !== "set-cookie") staged[name] = value;
  }
  const cookies = headers.getSetCookie();
  if (cookies.length > 0) staged["set-cookie"] = cookies;
  return staged;
}

function toWebHeaders(headers: IncomingHttpHeaders): Headers {
  const web = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || name.startsWith(":")) continue;
    if (Array.isArray(value)) for (const item of value) web.append(name, item);
    else web.set(name, value);
  }
  return web;
}

/**
 * Serve the public files that static-file signals name through Vite's file
 * middlewares, with the signal's response headers, status and post-middleware
 * request headers, as the production server serves them from its build output.
 */
export function createViteStaticFileHost(
  middlewares: readonly Connect.NextHandleFunction[],
): NodeStaticFileHost {
  return async (req, res, file) => {
    if (NO_BODY_STATUSES.has(file.status)) {
      // Like the production server, a no-body status from middleware ends
      // without the file's body, which Vite's middlewares would always send.
      // Node frames 204 and 304 without a body itself; an explicit empty
      // length keeps it from framing a 205 as chunked.
      const headers = toStagedHeaders(file.headers);
      if (file.status === 205) headers["content-length"] = "0";
      res.writeHead(file.status, headers);
      res.end();
      return true;
    }
    const overridesStatus = file.status !== 200;
    let requestHeaders = file.requestHeaders;
    if (overridesStatus) {
      requestHeaders = new Headers(requestHeaders ?? toWebHeaders(req.headers));
      for (const name of STATUS_OVERRIDE_IGNORED_REQUEST_HEADERS) requestHeaders.delete(name);
    }

    const originalRequestHeaders = req.headers;
    const writeHead = res.writeHead.bind(res);
    if (requestHeaders) req.headers = toIncomingHeaders(requestHeaders);
    if (overridesStatus) {
      // Vite's file middlewares send 200 for a whole file.
      res.writeHead = ((statusCode: number, ...args: unknown[]) =>
        Reflect.apply(writeHead, res, [
          statusCode === 200 ? file.status : statusCode,
          ...args,
        ])) as ServerResponse["writeHead"];
    }
    try {
      return await serveViteFilesystemRoute(
        middlewares,
        req,
        res,
        file.urlPathname,
        toStagedHeaders(file.headers),
      );
    } finally {
      req.headers = originalRequestHeaders;
      if (overridesStatus) res.writeHead = writeHead;
    }
  };
}
