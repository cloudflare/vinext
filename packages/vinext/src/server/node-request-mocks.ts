/**
 * Mocked Node request and response for dispatching an internal request
 * through a Connect middleware stack in-process, as Next.js'
 * createRequestResponseMocks (packages/next/src/server/lib/mock-request.ts)
 * does for its image optimizer's local sources. The response streams what is
 * written to it into a Fetch Response.
 */
import { ReadStream, statSync } from "node:fs";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { Readable, Writable } from "node:stream";
import path from "pathslash";
import type { NodeImageSourceHost } from "./image-source-host.js";

class MockedRequest extends Readable {
  url: string;
  method: string;
  headers: IncomingHttpHeaders;
  rawHeaders: string[];
  readonly httpVersion = "1.1";
  readonly httpVersionMajor = 1;
  readonly httpVersionMinor = 1;
  // The request has no body, so it is complete as soon as it is made. srvx
  // aborts the request's signal when an incomplete request closes.
  readonly complete = true;
  readonly aborted = false;
  readonly trailers = {};
  readonly rawTrailers: string[] = [];
  // Like Next.js' mocked request, it keeps the requester's socket, so the
  // protocol and remote address are the requester's.
  socket: Socket;

  constructor(url: string, method: string, headers: IncomingHttpHeaders, socket: Socket) {
    super();
    this.url = url;
    this.method = method;
    this.headers = headers;
    this.rawHeaders = Object.entries(headers).flatMap(([name, value]) =>
      typeof value === "string" ? [name, value] : [],
    );
    this.socket = socket;
  }

  get connection(): Socket {
    return this.socket;
  }

  override _read(): void {
    this.push(null);
  }

  setTimeout(): this {
    return this;
  }
}

type HeaderValue = number | string | readonly string[];

function isNullBodyStatus(status: number): boolean {
  return status === 101 || status === 204 || status === 205 || status === 304;
}

/**
 * A ServerResponse whose head and body become a Fetch Response, settled once
 * the head is committed: at writeHead, the first write, or the end. Like
 * Next.js' MockedResponse, it references no socket, so nothing watching the
 * requester's connection ends it early, and it holds no more of the body than
 * `maximumResponseBody` allows: once a write crosses it, the body ends with
 * one byte past the limit, for the reader to answer 413, and the response is
 * destroyed, which stops the writer.
 */
class MockedResponse extends Writable {
  statusCode = 200;
  statusMessage = "";
  headersSent = false;
  finished = false;
  sendDate = false;
  readonly socket = null;
  readonly req: MockedRequest;
  readonly #headers = new Map<string, { name: string; value: HeaderValue }>();
  #controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  readonly #body: ReadableStream<Uint8Array>;
  readonly #onHead: (response: Response | null) => void;
  readonly #maximumResponseBody: number;
  #bodySize = 0;
  #bodyClosed = false;
  // Readables piped into the response, such as the file stream Vite's static
  // middleware pipes. Destroying a writable only unpipes them, which would
  // leave a file open.
  readonly #sources = new Set<Readable>();

  // The file a static middleware would serve for this request's URL, when its
  // method is one Next.js answers a static file with 405.
  readonly #staticFile: string | null;
  #servesStaticFile = false;

  constructor(
    req: MockedRequest,
    maximumResponseBody: number,
    onHead: (response: Response | null) => void,
    staticFile: string | null = null,
  ) {
    super();
    this.req = req;
    this.#maximumResponseBody = maximumResponseBody;
    this.#onHead = onHead;
    this.#staticFile = staticFile;
    this.#body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.#controller = controller;
      },
      // The reader stopped, for example past the most it reads of a source.
      cancel: () => {
        this.destroy();
      },
    });
    this.on("pipe", (source: Readable) => {
      // Vite's static middlewares (sirv) write the head, then pipe the file.
      if (
        this.#staticFile !== null &&
        source instanceof ReadStream &&
        path.resolve(String(source.path)) === this.#staticFile
      ) {
        this.#servesStaticFile = true;
      }
      // Piped after an abort destroyed the response, while a middleware was
      // still resolving the source.
      if (this.destroyed) source.destroy();
      else this.#sources.add(source);
    });
    this.on("unpipe", (source: Readable) => this.#sources.delete(source));
    // A destroy with an error is reported to the reader, never thrown.
    this.on("error", () => {});
    this.on("close", () => {
      if (this.finished || this.#bodyClosed) return;
      this.#onHead(null);
      try {
        this.#controller?.error(new Error("The internal response was closed before it ended"));
      } catch {
        /* the body was already closed */
      }
    });
  }

  get connection(): null {
    return null;
  }

  setHeader(name: string, value: HeaderValue): this {
    this.#headers.set(name.toLowerCase(), { name, value });
    return this;
  }

  appendHeader(name: string, value: string | readonly string[]): this {
    const existing = this.#headers.get(name.toLowerCase())?.value;
    const values = Array.isArray(value) ? value : [value as string];
    const merged =
      existing === undefined
        ? values
        : [...(Array.isArray(existing) ? existing : [String(existing)]), ...values];
    return this.setHeader(name, merged);
  }

  getHeader(name: string): HeaderValue | undefined {
    return this.#headers.get(name.toLowerCase())?.value;
  }

  getHeaders(): Record<string, HeaderValue> {
    const headers: Record<string, HeaderValue> = {};
    for (const [key, { value }] of this.#headers) headers[key] = value;
    return headers;
  }

  getHeaderNames(): string[] {
    return [...this.#headers.keys()];
  }

  hasHeader(name: string): boolean {
    return this.#headers.has(name.toLowerCase());
  }

  removeHeader(name: string): void {
    this.#headers.delete(name.toLowerCase());
  }

  writeHead(
    statusCode: number,
    statusMessage?: string | Record<string, HeaderValue> | readonly unknown[],
    headers?: Record<string, HeaderValue> | readonly unknown[],
  ): this {
    // As in Node, a status message in the headers' place stands for them only
    // when no headers follow it: writeHead(200, undefined, headers) keeps them.
    if (typeof statusMessage === "string") {
      this.statusMessage = statusMessage;
    } else {
      headers ??= statusMessage;
    }
    // As in Node, headers passed to writeHead replace those set with
    // setHeader.
    if (Array.isArray(headers)) {
      if (headers.length > 0 && Array.isArray(headers[0])) {
        // A list of [name, value] pairs.
        for (const [name, value] of headers as [string, HeaderValue][]) {
          if (name) this.setHeader(name, value);
        }
      } else {
        // A flat [name, value, ...] list, which may repeat a name: Node
        // removes the names it lists, then appends each value.
        for (let i = 0; i + 1 < headers.length; i += 2) {
          this.removeHeader(String(headers[i]));
        }
        for (let i = 0; i + 1 < headers.length; i += 2) {
          this.appendHeader(String(headers[i]), String(headers[i + 1]));
        }
      }
    } else if (headers) {
      for (const [name, value] of Object.entries(headers as Record<string, HeaderValue>)) {
        if (value !== undefined) this.setHeader(name, value);
      }
    }
    this.statusCode = statusCode;
    this.#commit();
    return this;
  }

  flushHeaders(): void {
    this.#commit();
  }

  writeContinue(): void {}

  writeEarlyHints(): void {}

  _implicitHeader(): void {
    this.#commit();
  }

  setTimeout(): this {
    return this;
  }

  override write(
    chunk: unknown,
    encoding?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ): boolean {
    if (typeof encoding === "function") {
      callback = encoding;
      encoding = undefined;
    }
    this.#commit();
    if (!this.destroyed && !this.#bodyClosed && chunk != null) {
      const bytes =
        typeof chunk === "string"
          ? Buffer.from(chunk, encoding)
          : ArrayBuffer.isView(chunk)
            ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : new Uint8Array(chunk as ArrayBuffer);
      // Like Next.js' MockedResponse, an empty write is still a chunk: the
      // reader tells a body that emits none from one that emits an empty one.
      if (!isNullBodyStatus(this.statusCode)) {
        const room = this.#maximumResponseBody + 1 - this.#bodySize;
        const overLimit = bytes.byteLength >= room;
        // A copy, since a writer may reuse its buffer.
        const held = bytes.slice(0, overLimit ? room : bytes.byteLength);
        this.#bodySize += held.byteLength;
        try {
          this.#controller?.enqueue(held);
        } catch {
          /* the reader stopped */
        }
        if (overLimit) {
          // Past the limit: end the body with what the reader needs to answer
          // 413, and stop the writer, as Next.js destroys its response.
          this.#closeBody();
          this.destroy();
        }
      }
    }
    callback?.();
    return true;
  }

  #closeBody(): void {
    this.#bodyClosed = true;
    try {
      this.#controller?.close();
    } catch {
      /* the reader stopped */
    }
  }

  override end(
    chunk?: unknown,
    encoding?: BufferEncoding | (() => void),
    callback?: () => void,
  ): this {
    if (typeof chunk === "function") {
      callback = chunk as () => void;
      chunk = undefined;
    } else if (typeof encoding === "function") {
      callback = encoding;
      encoding = undefined;
    }
    if (this.destroyed || this.finished) return this;
    if (chunk != null) this.write(chunk, encoding);
    if (this.destroyed) return this;
    this.#commit();
    if (this.destroyed) return this;
    this.finished = true;
    this.#closeBody();
    super.end(callback);
    return this;
  }

  // Runs before the pipes' own close handlers unpipe their sources.
  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    for (const source of this.#sources) source.destroy();
    this.#sources.clear();
    callback(error);
  }

  override _write(chunk: unknown, encoding: BufferEncoding, callback: () => void): void {
    this.write(chunk, encoding);
    callback();
  }

  // A response that can't be committed is no source: stop its writer, as an
  // aborted image request does, so nothing outlives the image request.
  #fail(): void {
    this.#onHead(null);
    this.#closeBody();
    this.destroy();
  }

  #commit(): void {
    if (this.headersSent) return;
    this.headersSent = true;
    const status = this.statusCode;
    if (!Number.isInteger(status) || status < 200 || status > 599) {
      this.#fail();
      return;
    }
    const headers = new Headers();
    try {
      for (const { name, value } of this.#headers.values()) {
        if (Array.isArray(value)) {
          for (const item of value) headers.append(name, String(item));
        } else {
          headers.set(name, String(value));
        }
      }
    } catch {
      this.#fail();
      return;
    }
    const response = new Response(isNullBodyStatus(status) ? null : this.#body, {
      status,
      statusText: this.statusMessage,
      headers,
    });
    if (this.#staticFile === null) {
      this.#onHead(response);
      return;
    }
    // Whether the static middleware wins is known once it pipes the file,
    // right after it writes the head.
    queueMicrotask(() => {
      if (!this.#servesStaticFile) {
        this.#onHead(response);
        return;
      }
      // Like Next.js' router (router-server.ts), a static file answers GET and
      // HEAD only, where Vite's static middlewares serve it to any method.
      this.#onHead(new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } }));
      this.#closeBody();
      this.destroy();
    });
  }
}

type ConnectHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  next: (error?: unknown) => void,
) => void;

export type StaticFileCheckOptions = {
  /** Directories Vite's static middlewares serve files from. */
  roots: readonly string[];
  /** Vite's `base`, which its base middleware strips before them. */
  base: string;
  /** Whether `/@fs/<absolute path>` serves a file, as in Vite's dev server. */
  rawFs: boolean;
};

/**
 * The file Vite's static middlewares (sirv over its public directory and root
 * in dev, over the client build in preview) would serve for `sourceUrl`, or
 * null. They serve it to any method.
 */
export function createViteStaticFileResolver(
  options: StaticFileCheckOptions,
): (sourceUrl: string) => string | null {
  const base = options.base.endsWith("/") ? options.base.slice(0, -1) : options.base;
  const roots = options.roots.map((root) => path.resolve(root));
  const isFile = (file: string): boolean => {
    try {
      return statSync(file).isFile();
    } catch {
      return false;
    }
  };
  return (sourceUrl) => {
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(sourceUrl, "http://vinext.invalid").pathname);
    } catch {
      return null;
    }
    if (base && (pathname === base || pathname.startsWith(`${base}/`))) {
      pathname = pathname.slice(base.length) || "/";
    }
    if (options.rawFs && pathname.startsWith("/@fs/")) {
      const file = pathname.slice("/@fs".length);
      // `/@fs/C:/...` on Windows.
      const resolved = path.resolve(/^\/[A-Za-z]:/.test(file) ? file.slice(1) : file);
      return isFile(resolved) ? resolved : null;
    }
    for (const root of roots) {
      const file = path.resolve(root, `.${pathname}`);
      if (file.startsWith(`${root}/`) && isFile(file)) return file;
    }
    return null;
  };
}

/**
 * Dispatch local image sources through a Connect middleware stack, such as a
 * Vite dev or preview server's, as Next.js' fetchInternalImage dispatches them
 * through its router. The request carries no header but Host, which Vite's
 * host check and the URL the handlers build read.
 *
 * Like Next.js' router, which answers a static file to GET and HEAD only
 * (router-server.ts), a source is a 405 to any other method when a static
 * middleware serves it the file `resolveStaticFile` names: Vite's serve a
 * file to any method. Whatever answers first (a proxy, a middleware, a
 * route) is the source, as for a direct request.
 */
export function createNodeImageSourceHost(
  handler: ConnectHandler,
  resolveStaticFile?: (sourceUrl: string) => string | null,
): NodeImageSourceHost {
  return (req, sourceUrl, method, signal, maximumResponseBody) =>
    new Promise<Response | null>((resolve) => {
      if (signal.aborted) {
        resolve(null);
        return;
      }
      const headers: IncomingHttpHeaders = {};
      if (req.headers.host) headers.host = req.headers.host;
      const mockedReq = new MockedRequest(sourceUrl, method, headers, req.socket);
      const staticFile =
        method !== "GET" && method !== "HEAD" ? (resolveStaticFile?.(sourceUrl) ?? null) : null;
      const mockedRes = new MockedResponse(mockedReq, maximumResponseBody, resolve, staticFile);
      // Like Next.js, an aborted image request stops whatever is writing the
      // source.
      const onAbort = () => mockedRes.destroy();
      signal.addEventListener("abort", onAbort, { once: true });
      mockedRes.once("close", () => signal.removeEventListener("abort", onAbort));
      try {
        handler(
          mockedReq as unknown as IncomingMessage,
          mockedRes as unknown as ServerResponse,
          (error) => {
            if (error) console.error("[vinext] Image source request failed:", error);
            resolve(null);
            mockedRes.destroy();
          },
        );
      } catch (error) {
        console.error("[vinext] Image source request failed:", error);
        resolve(null);
        mockedRes.destroy();
      }
    });
}
