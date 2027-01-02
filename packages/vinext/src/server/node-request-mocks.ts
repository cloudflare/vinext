/**
 * Mocked Node request and response for dispatching an internal request
 * through a Connect middleware stack in-process, as Next.js'
 * createRequestResponseMocks (packages/next/src/server/lib/mock-request.ts)
 * does for its image optimizer's local sources. The response streams what is
 * written to it into a Fetch Response.
 */
import {
  validateHeaderName,
  validateHeaderValue,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import { Readable, Writable } from "node:stream";
import { markStaticFileSource, type NodeImageSourceHost } from "./image-source-host.js";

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

  // As Node's, and Next.js' MockedRequest: each header's values as a list.
  get headersDistinct(): NodeJS.Dict<string[]> {
    const headers: NodeJS.Dict<string[]> = {};
    for (const [name, value] of Object.entries(this.headers)) {
      if (!value) continue;
      headers[name] = Array.isArray(value) ? value : [value];
    }
    return headers;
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

  // Whether a Vite static file middleware is handling this request: a file it
  // serves is a 405 for a method other than GET or HEAD, as in Next.js, and
  // otherwise a source marked as a file.
  #inStaticFileMiddleware = false;

  constructor(
    req: MockedRequest,
    maximumResponseBody: number,
    onHead: (response: Response | null) => void,
  ) {
    super();
    this.req = req;
    this.#maximumResponseBody = maximumResponseBody;
    this.#onHead = onHead;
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
    // As in Node, an invalid name or value throws to the caller.
    validateHeaderName(name);
    if (Array.isArray(value)) {
      for (const item of value) validateHeaderValue(name, item);
    } else {
      validateHeaderValue(name, String(value));
    }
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
        // A list of [name, value] pairs, which may repeat a name: as for a
        // flat list, Node removes the names it lists, then appends each value.
        const pairs = (headers as [string, HeaderValue][]).filter(([name]) => name);
        for (const [name] of pairs) this.removeHeader(name);
        for (const [name, value] of pairs) {
          this.appendHeader(
            name,
            Array.isArray(value) ? value.map(String) : String(value as string | number),
          );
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
    // As Node's ServerResponse, the callback runs after write() returns, never
    // inside it, with an error once the response was destroyed by then, such
    // as by an aborted image request or a write past maximumResponseBody.
    if (callback) {
      const done = callback;
      process.nextTick(() => {
        if (!this.destroyed) {
          done();
          return;
        }
        const error: NodeJS.ErrnoException = new Error(
          "Cannot call write after a stream was destroyed",
        );
        error.code = "ERR_STREAM_DESTROYED";
        done(error);
      });
    }
    return !this.destroyed;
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
    encoding?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ): this {
    if (typeof chunk === "function") {
      callback = chunk as (error?: Error | null) => void;
      chunk = undefined;
    } else if (typeof encoding === "function") {
      callback = encoding;
      encoding = undefined;
    }
    if (this.finished && !this.destroyed) {
      super.end(callback);
      return this;
    }
    if (!this.destroyed && chunk != null) this.write(chunk, encoding);
    if (!this.destroyed) this.#commit();
    if (this.destroyed) {
      // As Node's end(), the callback runs on an error too, such as a final
      // chunk past maximumResponseBody, which destroys the response. Writable
      // would hold it until a finish that never comes.
      if (callback) {
        const error: NodeJS.ErrnoException = new Error(
          "Cannot call end after a stream was destroyed",
        );
        error.code = "ERR_STREAM_DESTROYED";
        process.nextTick(callback, error);
      }
      return this;
    }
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

  /** See guardStaticFileMiddleware. */
  setInStaticFileMiddleware(value: boolean): void {
    this.#inStaticFileMiddleware = value;
  }

  #commit(): void {
    if (this.headersSent) return;
    // As Node's writeHead, an invalid status message throws to the caller
    // before the head is sent, so the caller may repair it.
    validateHeaderValue("statusMessage", this.statusMessage);
    this.headersSent = true;
    const servesFile =
      this.#inStaticFileMiddleware && this.statusCode >= 200 && this.statusCode < 300;
    if (servesFile && this.req.method !== "GET" && this.req.method !== "HEAD") {
      // Like Next.js' router (router-server.ts), a static file answers GET and
      // HEAD only, where Vite's static middlewares serve it to any method.
      // Only a file it serves is replaced: its own answers, such as the 403
      // for a file outside `server.fs.allow`, stay as for a direct request.
      this.#onHead(new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } }));
      this.#closeBody();
      this.destroy();
      return;
    }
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
    let response: Response;
    try {
      response = new Response(isNullBodyStatus(status) ? null : this.#body, {
        status,
        statusText: this.statusMessage,
        headers,
      });
    } catch {
      this.#fail();
      return;
    }
    this.#onHead(servesFile ? markStaticFileSource(response) : response);
  }
}

type ConnectHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  next: (error?: unknown) => void,
) => void;

/**
 * Wrap one of Vite's static file middlewares (sirv over its public directory,
 * root or `/@fs/` in dev, over the client build in preview), which serve a
 * file to any method. Like Next.js' router (router-server.ts), which answers a
 * static file to GET and HEAD only, an image source dispatched with another
 * method that this middleware serves a file to is a 405, and a file it serves
 * to GET is marked as one. Whatever answers before it (a proxy, a middleware, a
 * route), and any other answer of its own, such as Vite's 403 for a denied
 * file, is the source, as for a direct request.
 */
export function guardStaticFileMiddleware(handle: ConnectHandler): ConnectHandler {
  const guarded: ConnectHandler = (req, res, next) => {
    const mocked: unknown = res;
    if (!(mocked instanceof MockedResponse)) {
      handle(req, res, next);
      return;
    }
    mocked.setInStaticFileMiddleware(true);
    try {
      handle(req, res, (error) => {
        mocked.setInStaticFileMiddleware(false);
        next(error);
      });
    } finally {
      mocked.setInStaticFileMiddleware(false);
    }
  };
  // Vite's middlewares are found in the Connect stack by name, here and by the
  // Cloudflare dev module URL plugin, so the wrapper keeps it.
  Object.defineProperty(guarded, "name", { value: handle.name });
  return guarded;
}

/**
 * Dispatch local image sources through a Connect middleware stack, such as a
 * Vite dev or preview server's, as Next.js' fetchInternalImage dispatches them
 * through its router. The request carries no header but Host, which Vite's
 * host check and the URL the handlers build read.
 */
export function createNodeImageSourceHost(handler: ConnectHandler): NodeImageSourceHost {
  return (req, sourceUrl, method, signal, maximumResponseBody) =>
    new Promise<Response | null>((resolve) => {
      if (signal.aborted) {
        resolve(null);
        return;
      }
      const headers: IncomingHttpHeaders = {};
      if (req.headers.host) headers.host = req.headers.host;
      const mockedReq = new MockedRequest(sourceUrl, method, headers, req.socket);
      const mockedRes = new MockedResponse(mockedReq, maximumResponseBody, resolve);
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
