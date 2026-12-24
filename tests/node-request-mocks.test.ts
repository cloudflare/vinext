import { createReadStream, type ReadStream } from "node:fs";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { serveNodeHostImageOptimization } from "../packages/vinext/src/server/image-source-host.js";
import {
  createNodeImageSourceHost,
  guardStaticFileMiddleware,
} from "../packages/vinext/src/server/node-request-mocks.js";

// The mocked request and response the Vite dev and preview hosts dispatch an
// image source with, ported from Next.js' createRequestResponseMocks
// (packages/next/src/server/lib/mock-request.ts).

type Handler = (req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void) => void;

const imageRequest = { headers: { host: "localhost" }, socket: {} } as unknown as IncomingMessage;

function fetchSource(handler: Handler, maximumResponseBody = 50_000_000) {
  const host = createNodeImageSourceHost(handler);
  return host(
    imageRequest,
    "/source.png",
    "GET",
    new AbortController().signal,
    maximumResponseBody,
  );
}

// A 1x1 PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

describe("createNodeImageSourceHost", () => {
  it("lets writeHead's flat header list replace headers set with setHeader", async () => {
    const response = await fetchSource((_req, res) => {
      res.setHeader("ETag", '"old"');
      res.setHeader("Cache-Control", "no-store");
      res.writeHead(200, ["ETag", '"new"', "X-Value", "a", "X-Value", "b"]);
      res.end(PNG);
    });
    expect(response?.headers.get("etag")).toBe('"new"');
    expect(response?.headers.get("cache-control")).toBe("no-store");
    // Like Node, a name the list repeats keeps every value.
    expect(response?.headers.get("x-value")).toBe("a, b");
  });

  it("lets writeHead's header pairs and object replace headers set with setHeader", async () => {
    const pairs = await fetchSource((_req, res) => {
      res.setHeader("ETag", '"old"');
      (res.writeHead as (status: number, headers: unknown) => ServerResponse)(200, [
        ["ETag", '"new"'],
      ]);
      res.end(PNG);
    });
    expect(pairs?.headers.get("etag")).toBe('"new"');

    // Like Node, a name the pairs repeat keeps every value.
    const repeated = await fetchSource((_req, res) => {
      res.setHeader("Set-Cookie", "old=1");
      (res.writeHead as (status: number, headers: unknown) => ServerResponse)(200, [
        ["Set-Cookie", "a=1"],
        ["Set-Cookie", "b=2"],
      ]);
      res.end(PNG);
    });
    expect(repeated?.headers.getSetCookie()).toEqual(["a=1", "b=2"]);

    const object = await fetchSource((_req, res) => {
      res.setHeader("ETag", '"old"');
      res.writeHead(200, { ETag: '"new"' });
      res.end(PNG);
    });
    expect(object?.headers.get("etag")).toBe('"new"');
  });

  it("keeps writeHead's headers after an undefined status message", async () => {
    const response = await fetchSource((_req, res) => {
      res.writeHead(200, undefined, { ETag: '"x"' });
      res.end(PNG);
    });
    expect(response?.headers.get("etag")).toBe('"x"');
  });

  // Like Node's and Next.js' MockedRequest, the request lists each header's
  // values in headersDistinct.
  it("exposes the request's headers as headersDistinct", async () => {
    const response = await fetchSource((req, res) => {
      res.writeHead(200, { "X-Host": req.headersDistinct.host?.join(",") ?? "" });
      res.end(PNG);
    });
    expect(response?.headers.get("x-host")).toBe("localhost");
  });

  // As Node's ServerResponse, write() calls back after it returns, so a
  // writer that writes its next chunk from the callback doesn't recurse.
  it("calls write's callback after write returns", async () => {
    const order: string[] = [];
    const response = await fetchSource((_req, res) => {
      res.writeHead(200);
      res.write(PNG, () => order.push("callback"));
      order.push("returned");
    });
    expect(response?.status).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual(["returned", "callback"]);
  });

  it("lets a writer pump its chunks from write's callback", async () => {
    const chunks = 50_000;
    const response = await fetchSource((_req, res) => {
      res.writeHead(200);
      let written = 0;
      const pump = (error?: Error | null) => {
        if (error) return;
        if (written === chunks) {
          res.end();
          return;
        }
        written++;
        res.write("x", pump);
      };
      pump();
    });
    const body = await response!.text();
    expect(body.length).toBe(chunks);
  });

  it("calls write's callback with an error once the response is destroyed", async () => {
    let callbackError: NodeJS.ErrnoException | null | undefined;
    let returned: boolean | undefined;
    const response = await fetchSource((_req, res) => {
      res.writeHead(200);
      // Past maximumResponseBody, which destroys the response.
      returned = res.write(Buffer.alloc(200), (error) => {
        callbackError = error as NodeJS.ErrnoException | null | undefined;
      });
    }, 100);
    await response!.arrayBuffer();
    await new Promise((resolve) => setImmediate(resolve));
    expect(returned).toBe(false);
    expect(callbackError?.code).toBe("ERR_STREAM_DESTROYED");
  });

  // As Node's ServerResponse, a callback whose write was taken still reports
  // the response destroyed before it ran, so the writer stops there.
  it("calls write's callback with an error when the image request aborts before it runs", async () => {
    const controller = new AbortController();
    let callbackError: NodeJS.ErrnoException | null | undefined;
    let called = false;
    const response = await createNodeImageSourceHost((_req, res) => {
      res.writeHead(200);
      res.write(PNG, (error) => {
        called = true;
        callbackError = error as NodeJS.ErrnoException | null | undefined;
      });
      // Aborted after write() returns, before its callback runs.
      controller.abort();
    })(imageRequest, "/source.png", "GET", controller.signal, 50_000_000);
    expect(response?.status).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));
    expect(called).toBe(true);
    expect(callbackError?.code).toBe("ERR_STREAM_DESTROYED");
  });

  // Like Next.js' check of `mocked.res.buffers.length`, a source that writes an
  // empty chunk goes on to type checking, unlike one that writes nothing.
  it("passes an empty write on as a chunk", async () => {
    const serve = (write: boolean) => {
      const host = createNodeImageSourceHost((_req, res) => {
        res.writeHead(200);
        if (write) res.write(Buffer.alloc(0));
        res.end();
      });
      return serveNodeHostImageOptimization(
        new Request("http://localhost/_next/image?url=%2Fsource.png&w=64&q=75"),
        {
          allowedWidths: [64],
          imageConfig: undefined,
          isDev: true,
          basePath: "",
          fetchSource: (sourceUrl, method, signal, maximumResponseBody) =>
            host(imageRequest, sourceUrl, method, signal, maximumResponseBody),
        },
      );
    };
    const empty = await serve(true);
    expect(empty.status).toBe(400);
    expect(await empty.text()).toBe("The requested resource isn't a valid image.");
    const none = await serve(false);
    expect(none.status).toBe(400);
    expect(await none.text()).not.toBe("The requested resource isn't a valid image.");
  });

  it("holds no more than one byte past maximumResponseBody and stops the writer", async () => {
    const writable: boolean[] = [];
    let destroyed = false;
    const response = await fetchSource((_req, res) => {
      res.writeHead(200);
      // Written synchronously, before anything reads the body.
      const chunk = Buffer.alloc(64, 1);
      for (let i = 0; i < 1000; i++) {
        res.write(chunk);
        writable.push(!res.destroyed);
      }
      destroyed = res.destroyed;
      res.end();
    }, 100);
    expect(response?.status).toBe(200);
    expect(destroyed).toBe(true);
    // The second write crosses the limit; nothing after it is taken.
    expect(writable.slice(0, 3)).toEqual([true, false, false]);
    const body = new Uint8Array(await response!.arrayBuffer());
    expect(body.byteLength).toBe(101);
  });

  // Vite's static middleware serves a file with fs.createReadStream(file)
  // .pipe(res). Destroying a writable only unpipes its sources, which would
  // leave the file open.
  const FILE = path.join(import.meta.dirname, "fixtures/pages-basic/public/heart.png");

  // Like Next.js' router-server.ts, a static file answers GET and HEAD only,
  // where Vite's static middlewares serve it to any method.
  describe("a static file source", () => {
    // Runs handlers in order, as a Connect stack does.
    const stack =
      (...handlers: Handler[]): Handler =>
      (req, res, done) => {
        const run = (index: number, error?: unknown) => {
          const handler = handlers[index];
          if (error || !handler) done(error);
          else handler(req, res, (nextError) => run(index + 1, nextError));
        };
        run(0);
      };
    const sources: ReadStream[] = [];
    // As sirv's send() serves a file: the head, then the file piped.
    const serveFile: Handler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "image/png" });
      const source = createReadStream(FILE);
      sources.push(source);
      source.pipe(res);
    };
    const staticMiddleware = guardStaticFileMiddleware((req, res, next) => {
      if (req.url === "/heart.png") serveFile(req, res, next);
      else if (req.url === "/denied.png") {
        // As Vite's respondWithAccessDenied answers a file outside
        // server.fs.allow, synchronously inside the static middleware.
        res.statusCode = 403;
        res.write("<h1>403 Restricted</h1>");
        res.end();
      } else next();
    });
    const fetchWith = (handler: Handler, sourceUrl: string, method: string) =>
      createNodeImageSourceHost(handler)(
        imageRequest,
        sourceUrl,
        method,
        new AbortController().signal,
        50_000_000,
      );

    // The Cloudflare dev module URL plugin finds Vite's middlewares by name.
    it("keeps the name of the middleware it wraps", () => {
      function viteServeStaticMiddleware(): void {}
      expect(guardStaticFileMiddleware(viteServeStaticMiddleware).name).toBe(
        "viteServeStaticMiddleware",
      );
    });

    it("answers 405 to another method when a static file middleware serves it", async () => {
      sources.length = 0;
      const response = await fetchWith(stack(staticMiddleware), "/heart.png", "POST");
      expect(response?.status).toBe(405);
      expect(response?.headers.get("allow")).toBe("GET, HEAD");
      expect(sources.map((source) => source.destroyed)).toEqual([true]);

      const get = await fetchWith(stack(staticMiddleware), "/heart.png", "GET");
      expect(get?.status).toBe(200);
      const file = await fs.readFile(FILE);
      expect(Buffer.from(await get!.arrayBuffer()).equals(file)).toBe(true);
    });

    // Only a file the middleware serves is refused; its other answers stay,
    // as for a direct request.
    it("keeps the static file middleware's own 403 for another method", async () => {
      const response = await fetchWith(stack(staticMiddleware), "/denied.png", "POST");
      expect(response?.status).toBe(403);
      expect(await response!.text()).toBe("<h1>403 Restricted</h1>");
    });

    // A proxy or middleware that answers before the static middleware is the
    // source, as it is for a direct request, even when it pipes the same file.
    it("keeps what answers before the static file middleware", async () => {
      const proxy: Handler = (_req, res) => {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(PNG);
      };
      const proxied = await fetchWith(stack(proxy, staticMiddleware), "/heart.png", "POST");
      expect(proxied?.status).toBe(200);
      expect(new Uint8Array(await proxied!.arrayBuffer())).toEqual(new Uint8Array(PNG));

      const piped = await fetchWith(stack(serveFile, staticMiddleware), "/heart.png", "POST");
      expect(piped?.status).toBe(200);
      await piped!.arrayBuffer();
    });

    it("keeps what answers after the static file middleware passes", async () => {
      const route: Handler = (_req, res) => {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(PNG);
      };
      const response = await fetchWith(stack(staticMiddleware, route), "/api/image", "POST");
      expect(response?.status).toBe(200);
      await response!.arrayBuffer();
    });
  });

  it("destroys a source piped into it once it passes maximumResponseBody", async () => {
    let source: ReadStream | undefined;
    const response = await fetchSource((_req, res) => {
      res.writeHead(200);
      source = createReadStream(FILE, { highWaterMark: 8 });
      source.pipe(res);
    }, 10);
    expect(new Uint8Array(await response!.arrayBuffer()).byteLength).toBe(11);
    expect(source!.destroyed).toBe(true);
    if (!source!.closed) await new Promise((resolve) => source!.once("close", resolve));
    expect(source!.closed).toBe(true);
  });

  it("destroys a source piped into it when the image request is aborted", async () => {
    let source: ReadStream | undefined;
    const host = createNodeImageSourceHost((_req, res) => {
      res.writeHead(200);
      source = createReadStream(FILE);
      source.pipe(res);
      // Held before it writes anything, as a slow source would be.
      source.pause();
    });
    const controller = new AbortController();
    const response = await host(imageRequest, "/source.png", "GET", controller.signal, 50_000_000);
    expect(response?.status).toBe(200);
    controller.abort();
    expect(source!.destroyed).toBe(true);
    await expect(response!.arrayBuffer()).rejects.toThrow();
  });

  it("destroys a response, and a source piped into it, with an invalid status", async () => {
    let response: ServerResponse | undefined;
    let source: ReadStream | undefined;
    const result = await fetchSource((_req, res) => {
      response = res;
      source = createReadStream(FILE);
      source.pipe(res);
      res.writeHead(600);
    });
    expect(result).toBeNull();
    expect(response!.destroyed).toBe(true);
    expect(source!.destroyed).toBe(true);
  });

  // As in Node, an invalid header name or value throws to the caller, which
  // may recover from it.
  it("throws an invalid header to the caller", async () => {
    const thrown: string[] = [];
    const response = await fetchSource((_req, res) => {
      for (const set of [
        () => res.setHeader("X-Invalid", "a\nb"),
        () => res.setHeader("X-Invalid", ["a", "b\nc"]),
        () => res.setHeader("Bad Name", "a"),
        () => res.appendHeader("X-Invalid", "a\nb"),
      ]) {
        try {
          set();
        } catch (error) {
          thrown.push((error as NodeJS.ErrnoException).code ?? "");
        }
      }
      res.setHeader("X-Valid", "a");
      res.end(PNG);
    });
    expect(thrown).toEqual([
      "ERR_INVALID_CHAR",
      "ERR_INVALID_CHAR",
      "ERR_INVALID_HTTP_TOKEN",
      "ERR_INVALID_CHAR",
    ]);
    expect(response?.status).toBe(200);
    expect(response?.headers.get("x-valid")).toBe("a");
    expect(response?.headers.has("x-invalid")).toBe(false);
  });

  // As Node's writeHead, an invalid status message throws before the head is
  // sent, so the caller may repair it and send the response.
  it("throws an invalid status message to the caller before sending the head", async () => {
    let thrown: string | undefined;
    const response = await fetchSource((_req, res) => {
      try {
        res.writeHead(200, "bad\nstatus");
      } catch (error) {
        thrown = (error as NodeJS.ErrnoException).code;
        res.statusMessage = "OK";
      }
      res.end(PNG);
    });
    expect(thrown).toBe("ERR_INVALID_CHAR");
    expect(response?.status).toBe(200);
    expect(response?.statusText).toBe("OK");
    expect(new Uint8Array(await response!.arrayBuffer())).toEqual(new Uint8Array(PNG));
  });

  // As Node's end(), its callback runs on an error, here a final chunk past
  // maximumResponseBody, which destroys the response.
  it("calls end's callback when its chunk passes maximumResponseBody", async () => {
    let ended: Promise<unknown> | undefined;
    const response = await fetchSource((_req, res) => {
      res.writeHead(200);
      ended = new Promise((resolve) =>
        res.end(Buffer.alloc(200), (error?: Error | null) => resolve(error)),
      );
    }, 100);
    expect(response?.status).toBe(200);
    expect(new Uint8Array(await response!.arrayBuffer()).byteLength).toBe(101);
    await expect(ended).resolves.toMatchObject({ code: "ERR_STREAM_DESTROYED" });
  });

  it("destroys a source piped into it after the image request was aborted", async () => {
    let response: ServerResponse | undefined;
    // A middleware still resolving the source when the request is aborted.
    const host = createNodeImageSourceHost((_req, res) => {
      response = res;
    });
    const controller = new AbortController();
    const pending = host(imageRequest, "/source.png", "GET", controller.signal, 50_000_000);
    controller.abort();
    expect(await pending).toBeNull();
    const source = createReadStream(FILE);
    source.pipe(response!);
    expect(source.destroyed).toBe(true);
  });

  it("answers 413 for a source past images.maximumResponseBody", async () => {
    const host = createNodeImageSourceHost((_req, res) => {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.write(PNG);
      res.end(Buffer.alloc(1_000_000));
    });
    const response = await serveNodeHostImageOptimization(
      new Request("http://localhost/_next/image?url=%2Fsource.png&w=64&q=75"),
      {
        allowedWidths: [64],
        imageConfig: { maximumResponseBody: 1000 },
        isDev: true,
        basePath: "",
        fetchSource: (sourceUrl, method, signal, maximumResponseBody) =>
          host(imageRequest, sourceUrl, method, signal, maximumResponseBody),
      },
    );
    expect(response.status).toBe(413);
  });

  it("serves a source within images.maximumResponseBody", async () => {
    const host = createNodeImageSourceHost((_req, res) => {
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(PNG);
    });
    const response = await serveNodeHostImageOptimization(
      new Request("http://localhost/_next/image?url=%2Fsource.png&w=64&q=75"),
      {
        allowedWidths: [64],
        imageConfig: { maximumResponseBody: PNG.byteLength },
        isDev: true,
        basePath: "",
        fetchSource: (sourceUrl, method, signal, maximumResponseBody) =>
          host(imageRequest, sourceUrl, method, signal, maximumResponseBody),
      },
    );
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array(PNG));
  });
});
