import { EventEmitter } from "node:events";
import { decode as decodeQueryString } from "node:querystring";
import { Readable, Writable, Stream } from "node:stream";
import { parseCookieHeader } from "../utils/parse-cookie.js";
import { readStreamAsTextWithLimit } from "../utils/text-stream.js";
import { DEFAULT_PAGES_API_BODY_SIZE_LIMIT } from "./pages-body-parser-config.js";
import {
  PagesBodyParseError,
  createPagesBodyDecoder,
  isJsonMediaType,
  type PagesBodyDecoder,
} from "./pages-media-type.js";
import { fromFetchRequestMethod } from "./fetch-forbidden-method.js";
import { performOnDemandRevalidate, type RevalidateOptions } from "./pages-revalidate.js";
import { getRequestExecutionContext } from "vinext/shims/request-context";
import { ResponseAborted, responseDestroyedError } from "./node-response-signal.js";
import {
  clearPagesPreviewData,
  getPagesPreviewState,
  setPagesDraftMode,
  setPagesPreviewData,
  type PagesPreviewData,
} from "./pages-preview.js";

const MAX_PAGES_API_BODY_SIZE = DEFAULT_PAGES_API_BODY_SIZE_LIMIT;
// Next.js's Node sendData() strips bodies for 204/304. Fetch additionally
// forbids a body for 205, so the Worker adapter must normalize that status too.
const NO_BODY_RESPONSE_STATUSES = new Set([204, 205, 304]);

/**
 * @deprecated Use PagesBodyParseError from pages-media-type.ts instead.
 * Kept for backwards compatibility.
 */
export { PagesBodyParseError as PagesApiBodyParseError };

export type PagesRequestQuery = Record<string, string | string[]>;

export type PagesReqResSocket = EventEmitter & {
  destroyed: boolean;
};

export type PagesReqResRequest = Readable & {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  query: PagesRequestQuery;
  body: unknown;
  cookies: Record<string, string>;
  aborted: boolean;
  socket: PagesReqResSocket;
  preview?: true;
  draftMode?: true;
  previewData: PagesPreviewData | false;
};

// Like @types/node's OutgoingHttpHeader, arrays are typed as string[] even
// though appending to a number or boolean keeps that scalar in the list.
type PagesReqResHeaderValue = string | number | boolean | string[];

type PagesReqResHeaders = {
  [key: string]: PagesReqResHeaderValue;
};

// Node's http validateHeaderName/validateHeaderValue rules.
const HTTP_TOKEN_PATTERN = /^[\^_`a-zA-Z\-0-9!#$%&'*+.|~]+$/;
const INVALID_HEADER_VALUE_CHAR_PATTERN = /[^\t\x20-\x7e\x80-\xff]/;

function createNodeTypeError(code: string, message: string): TypeError {
  return Object.assign(new TypeError(message), { code });
}

function validateAppendedHeader(name: string, value: string | readonly string[]): void {
  if (typeof name !== "string" || !name || !HTTP_TOKEN_PATTERN.test(name)) {
    throw createNodeTypeError(
      "ERR_INVALID_HTTP_TOKEN",
      `Header name must be a valid HTTP token ["${String(name)}"]`,
    );
  }
  for (const item of Array.isArray(value) ? value : [value]) {
    if (item === undefined) {
      throw createNodeTypeError(
        "ERR_HTTP_INVALID_HEADER_VALUE",
        `Invalid value "undefined" for header "${name}"`,
      );
    }
    if (INVALID_HEADER_VALUE_CHAR_PATTERN.test(String(item))) {
      throw createNodeTypeError(
        "ERR_INVALID_CHAR",
        `Invalid character in header content ["${name}"]`,
      );
    }
  }
}

export type PagesReqResResponse = Writable & {
  statusCode: number;
  readonly headersSent: boolean;
  readonly socket: PagesReqResSocket;
  writeHead: (code: number, headers?: PagesReqResHeaders) => PagesReqResResponse;
  setHeader: (name: string, value: PagesReqResHeaderValue) => PagesReqResResponse;
  appendHeader: (name: string, value: string | readonly string[]) => PagesReqResResponse;
  getHeader: (name: string) => PagesReqResHeaderValue | undefined;
  status: (code: number) => PagesReqResResponse;
  json: (data: unknown) => void;
  send: (data: unknown) => void;
  redirect: (statusOrUrl: number | string, url?: string) => PagesReqResResponse;
  getHeaders: () => PagesReqResHeaders;
  setPreviewData: (
    data: object | string,
    options?: { maxAge?: number; path?: string },
  ) => PagesReqResResponse;
  clearPreviewData: (options?: { path?: string }) => PagesReqResResponse;
  setDraftMode: (options?: { enable?: boolean }) => PagesReqResResponse;
};

export type PagesApiReqResResponse = PagesReqResResponse & {
  revalidate: (urlPath: string, opts?: RevalidateOptions) => Promise<void>;
};

type PagesRequestCookiesCarrier = {
  headers: {
    cookie?: string | string[] | null | undefined;
  };
  cookies?: unknown;
};

type CreatePagesReqResOptions = {
  body: unknown;
  initialResponseHeaders?: Headers;
  query: PagesRequestQuery;
  request: Request;
  url: string;
};

type CreatePagesApiReqResOptions = CreatePagesReqResOptions & {
  allowedRevalidateHeaderKeys?: readonly string[];
  trustedRevalidateOrigin?: string;
};

type CreatePagesReqResResult<Res extends PagesReqResResponse = PagesReqResResponse> = {
  req: PagesReqResRequest;
  res: Res;
  responsePromise: Promise<Response>;
};

/** The decoded body, or undefined when the request carried no body bytes. */
async function readPagesRequestBodyWithLimit(
  request: Request,
  maxBytes: number,
  decoder: PagesBodyDecoder,
): Promise<string | undefined> {
  if (!request.body) {
    return undefined;
  }

  let byteLength = 0;
  const text = await readStreamAsTextWithLimit(
    request.body,
    maxBytes,
    () => {
      throw new PagesBodyParseError("Request body too large", 413);
    },
    {
      decode(input, options) {
        byteLength += input?.byteLength ?? 0;
        return decoder.decode(input, options);
      },
    },
  );
  return byteLength > 0 ? text : undefined;
}

/**
 * Read and parse a Pages Router API request body for the Workers/prod path.
 *
 * `maxBytes` defaults to the 1 MB Next.js default but may be overridden by
 * `export const config = { api: { bodyParser: { sizeLimit: '4mb' } } }` on
 * the route module. Handlers that opt out entirely (`bodyParser: false`)
 * MUST skip this function so the body stream stays intact for user code.
 *
 * @see https://nextjs.org/docs/pages/building-your-application/routing/api-routes#custom-config
 */
export async function parsePagesApiBody(
  request: Request,
  maxBytes = MAX_PAGES_API_BODY_SIZE,
): Promise<unknown> {
  // Like Next.js (raw-body), an undecodable charset is rejected before the size.
  const { mediaType, decoder } = await createPagesBodyDecoder(request.headers.get("content-type"));
  const contentLength = Number.parseInt(request.headers.get("content-length") || "0", 10);
  if (contentLength > maxBytes) {
    throw new PagesBodyParseError("Request body too large", 413);
  }

  let rawBody: string | undefined;
  try {
    rawBody = await readPagesRequestBodyWithLimit(request, maxBytes, decoder);
  } catch (err) {
    if (err instanceof PagesBodyParseError) {
      throw err;
    }
    throw new PagesBodyParseError("Request body too large", 413);
  }

  if (!rawBody) {
    // A body that decodes to nothing, such as a lone BOM, stays "" like in
    // Next.js; only a request without body bytes gets undefined.
    return isJsonMediaType(mediaType)
      ? {}
      : mediaType === "application/x-www-form-urlencoded"
        ? decodeQueryString("")
        : rawBody;
  }

  if (isJsonMediaType(mediaType)) {
    try {
      return JSON.parse(rawBody);
    } catch {
      throw new PagesBodyParseError("Invalid JSON", 400);
    }
  }

  if (mediaType === "application/x-www-form-urlencoded") {
    return decodeQueryString(rawBody);
  }

  return rawBody;
}

function createRequestReadable(request: Request): Readable {
  const body = request.bodyUsed ? null : request.body;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  // A byte stream like `IncomingMessage` (`setEncoding()`/`read(n)` byte
  // semantics, byte-based highWaterMark). The body is only locked on the
  // first read: a handler that never consumes it must not observe a client
  // abort as an unhandled `error` event, and `Readable.fromWeb` would attach
  // to the body eagerly. `destroy()` cancels a pending read directly, so a
  // stalled upload still emits `close`.
  return new Readable({
    read() {
      if (!body) {
        this.push(null);
        return;
      }
      reader ??= body.getReader();
      reader.read().then(
        ({ value, done }) => {
          if (this.destroyed) return;
          if (done) {
            this.push(null);
            return;
          }
          // Node `IncomingMessage` yields `Buffer` chunks, not `Uint8Array`:
          // handler code routinely calls `chunk.toString("utf8")`, which on a
          // raw Uint8Array comma-joins the byte values instead of decoding.
          // Buffer.from(buffer, offset, length) is a zero-copy view.
          this.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        },
        (error: unknown) => this.destroy(error as Error),
      );
    },
    destroy(error, callback) {
      const cancelled = reader
        ? reader.cancel(error ?? undefined)
        : body?.cancel(error ?? undefined);
      if (!cancelled) {
        callback(error);
        return;
      }
      // Cancellation errors from the upstream source are not the consumer's.
      cancelled.then(
        () => callback(error),
        () => callback(error),
      );
    },
  });
}

function parsePagesRequestCookies(cookieHeader: string | string[] | null | undefined) {
  return parseCookieHeader(Array.isArray(cookieHeader) ? cookieHeader.join("; ") : cookieHeader);
}

export function attachPagesRequestCookies(req: PagesRequestCookiesCarrier): void {
  if (Object.hasOwn(req, "cookies")) return;

  Object.defineProperty(req, "cookies", {
    configurable: true,
    enumerable: true,
    get() {
      const cookies = parsePagesRequestCookies(req.headers.cookie);
      Object.defineProperty(req, "cookies", {
        configurable: true,
        enumerable: true,
        value: cookies,
        writable: true,
      });
      return cookies;
    },
    set(value: unknown) {
      Object.defineProperty(req, "cookies", {
        configurable: true,
        enumerable: true,
        value,
        writable: true,
      });
    },
  });
}

export function attachPagesPreviewApi(req: PagesReqResRequest, res: PagesReqResResponse): void {
  const preview = getPagesPreviewState(req.headers.cookie);
  req.previewData = preview.data;
  if (preview.data !== false) {
    req.preview = true;
    req.draftMode = true;
  }
  res.setPreviewData = (data, options = {}) => {
    setPagesPreviewData(res, data, options);
    return res;
  };
  res.clearPreviewData = (options = {}) => {
    clearPagesPreviewData(res, options);
    return res;
  };
  res.setDraftMode = (options = { enable: true }) => {
    setPagesDraftMode(res, options.enable !== false);
    return res;
  };
  if (preview.shouldClear) clearPagesPreviewData(res);
}

type WriteCallback = (error: Error | null | undefined) => void;
type EndCallback = () => void;

/**
 * The response for one torn down before the handler wrote anything: the
 * client disconnected, or the handler called `res.destroy()`. Nobody reads
 * it, but every layer above must still handle it safely: its status and
 * `no-store` keep caches from admitting it, and its body errors so no
 * consumer treats it as a complete, empty response. The handler's own status
 * cannot be kept, because a 204 or 304 has no body to error.
 */
function abortedResponse(reason: Error): Response {
  const body = new ReadableStream({
    start(controller) {
      controller.error(reason);
    },
  });
  return new Response(body, { status: 500, headers: { "cache-control": "no-store" } });
}

class PagesResponseStream extends Writable {
  private resStatusCode = 200;
  // Null-prototype like Node's header map, so names such as `constructor` or
  // `__proto__` are ordinary headers.
  private readonly resHeaders: PagesReqResHeaders = Object.create(null);
  private resolved = false;
  // Track whether headers were actually committed by a write/end (as opposed
  // to teardown from a premature client disconnect before any write).
  private headersCommitted = false;
  // Set when the client disconnects before the response finished. The Fetch
  // body errors with it, so no consumer (a shared cache fill above all)
  // mistakes a truncated response for a complete one.
  private clientAbortReason: Error | null = null;
  // Node still marks a disconnected response finished when the handler ends
  // it, and page rendering reads that to know user code answered.
  private endedAfterClientAbort = false;
  // Node's ServerResponse commits its head on writeHead(), not only on the
  // first body write.
  private headWritten = false;
  private controller: ReadableStreamDefaultController | null = null;
  private readonly bufferedChunks: Buffer[] = [];
  private streamEnded = false;
  private pendingWrite: ((error?: Error | null) => void) | null = null;
  private discardBody = false;

  constructor(
    private readonly resolveResponse: (value: Response) => void,
    private readonly rejectResponse: (error: Error) => void,
    readonly socket: PagesReqResSocket,
  ) {
    super();
    this.once("error", (err) => {
      if (!this.resolved) {
        this.resolved = true;
        this.rejectResponse(err);
      }
    });
  }

  get statusCode(): number {
    return this.resStatusCode;
  }

  set statusCode(code: number) {
    this.resStatusCode = code;
  }

  get headersSent(): boolean {
    return this.writableEnded || this.headersCommitted || this.endedAfterClientAbort;
  }

  /**
   * Tear down the response after a client disconnect (`request.signal` abort).
   * Like Node's `http.ServerResponse` on a closed socket, `res` emits `close`
   * but no `error`, and later writes and ends from a handler that ignores the
   * disconnect do nothing. The Fetch body errors with `reason` instead of
   * ending cleanly, unless the handler already ended it: like Node's socket,
   * the body then holds everything the handler sent.
   */
  abortFromClient(reason: Error): void {
    if (this.writableFinished || this.clientAbortReason) return;
    this.clientAbortReason = reason;
    if (!this.destroyed) {
      this.destroy();
    }
  }

  // Node's overloads move the callback into the encoding's place, and end's
  // into the chunk's. Normalize the arguments as Writable does so every form
  // reaches the stream, and a disconnected one can still answer the callback.
  override write(
    chunk: unknown,
    encoding?: BufferEncoding | WriteCallback,
    callback?: WriteCallback,
  ): boolean {
    if (typeof encoding === "function") {
      callback = encoding;
      encoding = undefined;
    }
    if (this.clientAbortReason) {
      // Node fails a write to a destroyed socket through its callback, on a
      // later tick, without emitting `error`.
      if (callback) {
        const onWritten = callback;
        const error = Object.assign(new Error("Cannot call write after a stream was destroyed"), {
          code: "ERR_STREAM_DESTROYED",
        });
        queueMicrotask(() => onWritten(error));
      }
      return false;
    }
    return encoding === undefined
      ? super.write(chunk, callback)
      : super.write(chunk, encoding, callback);
  }

  override end(
    chunk?: unknown,
    encoding?: BufferEncoding | EndCallback,
    callback?: EndCallback,
  ): this {
    if (typeof chunk === "function") {
      callback = chunk as EndCallback;
      chunk = undefined;
    } else if (typeof encoding === "function") {
      callback = encoding;
    }
    const chunkEncoding = typeof encoding === "string" ? encoding : undefined;
    if (this.clientAbortReason) {
      this.endedAfterClientAbort = true;
      // Node never calls it, which strands a handler awaiting `res.end(cb)`.
      if (callback) queueMicrotask(callback);
      return this;
    }
    if (chunk === undefined || chunk === null) {
      super.end(callback);
    } else if (chunkEncoding === undefined) {
      super.end(chunk, callback);
    } else {
      super.end(chunk, chunkEncoding, callback);
    }
    return this;
  }

  writeHead(code: number, headers?: PagesReqResHeaders): PagesReqResResponse {
    this.resStatusCode = code;
    if (headers) {
      for (const [key, value] of Object.entries(headers)) {
        this.setHeaderValue(key, value, { append: false });
      }
    }
    this.headWritten = true;
    return this as PagesReqResResponse;
  }

  setHeader(name: string, value: PagesReqResHeaderValue): PagesReqResResponse {
    this.setHeaderValue(name, value, { append: false });
    return this as PagesReqResResponse;
  }

  // Node's ServerResponse.appendHeader (Node 18.3+): adds to any existing
  // value instead of replacing it.
  appendHeader(name: string, value: string | readonly string[]): PagesReqResResponse {
    if (this.headWritten || this.headersSent) {
      // The Response headers were snapshotted on the first write, so a late
      // append would be silently dropped. Node throws here.
      throw Object.assign(new Error("Cannot append headers after they are sent to the client"), {
        code: "ERR_HTTP_HEADERS_SENT",
      });
    }
    // Node validates at the call site, so handlers can catch the error.
    validateAppendedHeader(name, value);
    this.setHeaderValue(name, value, { append: true });
    return this as PagesReqResResponse;
  }

  getHeader(name: string): PagesReqResHeaderValue | undefined {
    return this.resHeaders[name.toLowerCase()];
  }

  status(code: number): PagesReqResResponse {
    this.resStatusCode = code;
    return this as PagesReqResResponse;
  }

  json(data: unknown): void {
    this.resHeaders["content-type"] = "application/json; charset=utf-8";
    this.end(JSON.stringify(data));
  }

  send(data: unknown): void {
    // Next.js ends a nullish send without a body.
    if (data === null || data === undefined) {
      this.end();
      return;
    }

    // Next.js's sendData() ends 204/304 responses before it inspects the data,
    // so a stream is never piped into them. Fetch also forbids a 205 body.
    // resolveOnce() strips the headers.
    if (NO_BODY_RESPONSE_STATUSES.has(this.resStatusCode)) {
      this.end();
      return;
    }

    if (data instanceof Stream) {
      if (!this.resHeaders["content-type"]) {
        this.resHeaders["content-type"] = "application/octet-stream";
      }
      data.pipe(this);
      return;
    }

    if (Buffer.isBuffer(data)) {
      if (!this.resHeaders["content-type"]) {
        this.resHeaders["content-type"] = "application/octet-stream";
      }
      this.resHeaders["content-length"] = String(data.length);
      this.end(data);
      return;
    }

    if (typeof data === "object" || typeof data === "number" || typeof data === "boolean") {
      this.resHeaders["content-type"] = "application/json; charset=utf-8";
      this.end(JSON.stringify(data));
      return;
    }

    if (!this.resHeaders["content-type"]) {
      this.resHeaders["content-type"] = "text/plain";
    }
    this.end(String(data as unknown));
  }

  redirect(statusOrUrl: number | string, url?: string): PagesReqResResponse {
    if (typeof statusOrUrl === "string") {
      url = statusOrUrl;
      statusOrUrl = 307;
    }
    if (typeof statusOrUrl !== "number" || typeof url !== "string") {
      throw new Error(
        "Invalid redirect arguments. Please use a single argument URL, e.g. res.redirect('/destination') or use a status code and URL, e.g. res.redirect(307, '/destination').",
      );
    }
    this.writeHead(statusOrUrl, { Location: url });
    this.write(url);
    this.end();
    return this as PagesReqResResponse;
  }

  getHeaders(): PagesReqResHeaders {
    return { ...this.resHeaders };
  }

  setPreviewData(
    data: object | string,
    options: { maxAge?: number; path?: string } = {},
  ): PagesReqResResponse {
    setPagesPreviewData(this, data, options);
    return this as PagesReqResResponse;
  }

  clearPreviewData(options: { path?: string } = {}): PagesReqResResponse {
    clearPagesPreviewData(this, options);
    return this as PagesReqResResponse;
  }

  setDraftMode(options: { enable?: boolean } = { enable: true }): PagesReqResResponse {
    setPagesDraftMode(this, options.enable !== false);
    return this as PagesReqResResponse;
  }

  override _write(
    chunk: Uint8Array | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    if (this.discardBody) {
      callback();
      return;
    }
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, encoding) : Buffer.from(chunk);
    if (this.controller && !this.streamEnded) {
      try {
        this.controller.enqueue(buffer);
      } catch {
        // Controller closed — consumer cancelled or stream finished
      }
    } else {
      this.bufferedChunks.push(buffer);
    }
    this.resolveOnce();
    // Propagate consumer backpressure to the Node source: while the response
    // body's queue is full, hold the write callback until the consumer pulls.
    // A held callback makes `write()` return false, which pauses any piped
    // source (e.g. a proxied upstream) instead of queueing chunks without
    // bound. `end(data)` writes can park here too because Node sets
    // writableEnded after _write returns; the adapter's first body pull
    // releases them, and the completed response remains on the buffered path.
    if (
      this.controller &&
      !this.streamEnded &&
      !this.writableEnded &&
      (this.controller.desiredSize ?? 1) <= 0
    ) {
      this.pendingWrite = callback;
    } else {
      callback();
    }
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.streamEnded = true;
    if (this.controller) {
      try {
        this.controller.close();
      } catch {
        // Already closed
      }
    }
    this.resolveOnce();
    callback();
  }

  override destroy(error?: Error): this {
    // A handler that ended the response has handed Node's socket the whole
    // body, so destroy() after end() still delivers it. Here a write parked
    // for backpressure holds the rest in Writable's buffer, which destroy()
    // would discard: release it so the buffered writes reach the body first.
    // Once ended, _write parks nothing, so they flush synchronously.
    if (!error && this.writableEnded && !this.destroyed) {
      this.releasePendingWrite();
    }
    return super.destroy(error);
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    // Every byte the handler ended with has reached _write, so the body is
    // complete even when _final has not run yet.
    const finished = this.streamEnded || (this.writableEnded && this.writableLength === 0);
    this.streamEnded = true;
    // A write parked for backpressure would otherwise never complete; release
    // it so piped sources unwind instead of waiting on a dead stream.
    this.releasePendingWrite(error);
    // On Node, destroy() before the body finished drops the connection, so
    // the client never gets a complete response, whoever destroyed it.
    const destroyedBeforeEnd = () => this.clientAbortReason ?? responseDestroyedError();
    if (!this.resolved) {
      if (error) {
        this.resolved = true;
        this.rejectResponse(error);
      } else if (finished) {
        // An empty end(): resolve the response it sent, already closed.
        this.resolveOnce();
      } else {
        this.resolved = true;
        // The handler took the response over by destroying it, so a
        // getServerSideProps caller must use this Response, not render the
        // page. A client disconnect leaves that to whether the handler ends.
        if (!this.clientAbortReason) this.headersCommitted = true;
        this.resolveResponse(abortedResponse(destroyedBeforeEnd()));
      }
    }
    if (this.controller) {
      try {
        const bodyError = error ?? (finished ? null : destroyedBeforeEnd());
        if (bodyError) {
          this.controller.error(bodyError);
        } else {
          this.controller.close();
        }
      } catch {
        // Already closed or errored
      }
    }
    callback(error);
  }

  private setHeaderValue(
    name: string,
    value: PagesReqResHeaderValue | readonly string[],
    options: { append: boolean },
  ): void {
    const key = name.toLowerCase();
    // Like Node, keep header arrays (and appended values) as a list of the
    // original values so getHeader() returns every value in its own type.
    const existing = this.resHeaders[key];
    if (!options.append || existing === undefined) {
      // Node keeps the caller's array itself, so later pushes to it (and later
      // appends) are emitted too.
      this.resHeaders[key] = value as PagesReqResHeaderValue;
      return;
    }
    const values = (Array.isArray(existing) ? existing : [existing]) as string[];
    values.push(...((Array.isArray(value) ? value : [value]) as string[]));
    this.resHeaders[key] = values;
  }

  private releasePendingWrite(error?: Error | null): void {
    const callback = this.pendingWrite;
    this.pendingWrite = null;
    callback?.(error);
  }

  private resolveOnce(): void {
    if (this.resolved) {
      return;
    }
    this.resolved = true;
    this.headersCommitted = true;

    const headers = new Headers();
    for (const [key, value] of Object.entries(this.resHeaders)) {
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, String(item));
      } else {
        headers.set(key, String(value));
      }
    }

    // Fetch rejects a Response that pairs 204/205/304 with any body, including
    // an empty ReadableStream. Node's ServerResponse accepts `res.status(204).end()`,
    // so preserve that API while matching Next.js's sendData() cleanup for
    // bodyless statuses.
    if (NO_BODY_RESPONSE_STATUSES.has(this.resStatusCode)) {
      this.discardBody = true;
      this.bufferedChunks.length = 0;
      headers.delete("content-length");
      headers.delete("content-type");
      headers.delete("transfer-encoding");
      this.resolveResponse(new Response(null, { status: this.resStatusCode, headers }));
      return;
    }

    const stream = new ReadableStream({
      start: (controller) => {
        this.controller = controller;
        for (const buffer of this.bufferedChunks) {
          try {
            controller.enqueue(buffer);
          } catch {
            // Controller closed, ignore
          }
        }
        this.bufferedChunks.length = 0;
        if (this.streamEnded) {
          try {
            controller.close();
          } catch {
            // Already closed
          }
        }
      },
      pull: () => {
        this.releasePendingWrite();
      },
      cancel: (reason) => {
        this.bufferedChunks.length = 0;
        this.destroy(reason instanceof Error ? reason : new Error("Response body cancelled"));
      },
    });

    this.resolveResponse(new Response(stream, { status: this.resStatusCode, headers }));
  }
}

type ResponseWithVinextStreamedApiBody = Response & {
  __vinextStreamedApiResponse?: boolean;
};

/**
 * Marks a Pages API Response whose body was still being written when the
 * handler settled (streaming/piping), so Node adapters forward it as a stream.
 * Buffering a live stream would defer delivery until the source closes and
 * hold the whole body in memory. Complete bodies (`res.json`, `res.send`,
 * `res.end(data)`) are not marked and keep the buffered path, which preserves
 * Content-Length.
 */
export function markVinextStreamedApiResponse(response: Response): void {
  (response as ResponseWithVinextStreamedApiBody).__vinextStreamedApiResponse = true;
}

export function isVinextStreamedApiResponse(response: Response): boolean {
  return (response as ResponseWithVinextStreamedApiBody).__vinextStreamedApiResponse === true;
}

export function createPagesReqRes(options: CreatePagesReqResOptions): CreatePagesReqResResult {
  const headersObj: Record<string, string | string[]> = {};
  for (const [key, value] of options.request.headers) {
    headersObj[key.toLowerCase()] = value;
  }
  // Iteration yields each Set-Cookie separately. Like Next.js's
  // toNodeOutgoingHttpHeaders, keep several of them as an array.
  const setCookies = options.request.headers.getSetCookie();
  if (setCookies.length > 1) headersObj["set-cookie"] = setCookies;

  const signal = options.request.signal;
  // Expose a minimal Node-compatible socket shim so handlers checking
  // `req.socket.destroyed` or `req.socket.once("close", ...)` behave like
  // Node's `IncomingMessage` / `ServerResponse` instead of throwing TypeError.
  const socket: PagesReqResSocket = Object.assign(new EventEmitter(), {
    destroyed: signal.aborted,
  });

  // Next.js Pages API routes receive Node IncomingMessage/ServerResponse
  // objects. The Workers/prod adapter starts from a Fetch Request, so expose a
  // real Readable here instead of a plain object. That keeps both documented
  // raw-body iteration and legacy stream proxying (`req.pipe(...)`) working.
  const req = Object.assign(createRequestReadable(options.request), {
    method: fromFetchRequestMethod(options.request.method),
    url: options.url,
    headers: headersObj,
    query: options.query,
    body: options.body,
    aborted: false,
    socket,
  }) as PagesReqResRequest;
  attachPagesRequestCookies(req);

  let resolveResponse!: (value: Response) => void;
  let rejectResponse!: (error: Error) => void;
  const responsePromise = new Promise<Response>((resolve, reject) => {
    resolveResponse = resolve;
    rejectResponse = reject;
  });
  const responseStream = new PagesResponseStream(resolveResponse, rejectResponse, socket);
  const res: PagesReqResResponse = responseStream as PagesReqResResponse;
  for (const [name, value] of options.initialResponseHeaders ?? []) {
    if (name.toLowerCase() === "set-cookie") continue;
    res.setHeader(name, value);
  }
  const initialCookies = options.initialResponseHeaders?.getSetCookie() ?? [];
  if (initialCookies.length > 0) res.setHeader("Set-Cookie", initialCookies);
  attachPagesPreviewApi(req, res);

  const onAbort = () => {
    if (res.writableFinished) return;
    const wasDestroyed = socket.destroyed;
    socket.destroyed = true;
    if (!req.readableEnded && !req.destroyed) {
      req.aborted = true;
      req.emit("aborted");
      req.destroy();
    }
    responseStream.abortFromClient(
      signal.reason instanceof Error ? signal.reason : new ResponseAborted(),
    );
    if (!wasDestroyed) {
      socket.emit("close", true);
    }
  };

  if (signal.aborted) {
    onAbort();
  } else {
    const detachSignal = () => {
      signal.removeEventListener("abort", onAbort);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    res.once("finish", detachSignal);
    res.once("close", () => {
      detachSignal();
      if (!res.writableFinished && !socket.destroyed) {
        socket.destroyed = true;
        socket.emit("close", Boolean(res.errored));
      }
    });
  }

  return { req, res, responsePromise };
}

/**
 * Create the req/res pair for a Pages API route. Only API responses get
 * `res.revalidate()`: Next.js attaches it in apiResolver
 * (`packages/next/src/server/api-utils/node/api-resolver.ts`), so a page's
 * getServerSideProps `res` never carries the revalidation secret.
 */
export function createPagesApiReqRes(
  options: CreatePagesApiReqResOptions,
): CreatePagesReqResResult<PagesApiReqResResponse> {
  const { req, res, responsePromise } = createPagesReqRes(options);
  const apiRes = Object.assign(res, {
    async revalidate(urlPath: string, opts?: RevalidateOptions): Promise<void> {
      // Fetch runtimes do not expose a listening socket origin. An in-process
      // dispatcher addresses its internal request with the Request URL origin,
      // but that origin must never receive the credential over the network:
      // Node fetch hosts such as srvx derive it from the client Host header.
      const trustedRevalidateOrigin =
        options.trustedRevalidateOrigin ??
        (getRequestExecutionContext()?.dispatchPagesRevalidate
          ? new URL(options.request.url).origin
          : undefined);
      await performOnDemandRevalidate(
        options.request.headers,
        urlPath,
        opts,
        trustedRevalidateOrigin,
        options.allowedRevalidateHeaderKeys,
      );
    },
  });
  return { req, res: apiRes, responsePromise };
}
