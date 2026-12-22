import { createReadStream, type ReadStream } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { serveNodeHostImageOptimization } from "../packages/vinext/src/server/image-source-host.js";
import {
  createNodeImageSourceHost,
  createViteStaticFileCheck,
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
  it("answers 405 for a static file source with another method, without dispatching it", async () => {
    const dispatched: string[] = [];
    const host = createNodeImageSourceHost(
      (req, res) => {
        dispatched.push(`${req.method} ${req.url}`);
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(PNG);
      },
      createViteStaticFileCheck({
        roots: [path.dirname(FILE)],
        base: "/base/",
        rawFs: true,
      }),
    );
    const fetchWith = (sourceUrl: string, method: string) =>
      host(imageRequest, sourceUrl, method, new AbortController().signal, 50_000_000);

    for (const sourceUrl of ["/base/heart.png", "/base/heart.png?v=1", `/@fs${FILE}`]) {
      const response = await fetchWith(sourceUrl, "POST");
      expect(response?.status, sourceUrl).toBe(405);
      expect(response?.headers.get("allow"), sourceUrl).toBe("GET, HEAD");
    }
    expect(dispatched).toEqual([]);

    expect((await fetchWith("/base/heart.png", "GET"))?.status).toBe(200);
    // A route is dispatched with its method.
    expect((await fetchWith("/base/api/image", "POST"))?.status).toBe(200);
    expect(dispatched).toEqual(["GET /base/heart.png", "POST /base/api/image"]);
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

  it("destroys a response with an invalid header", async () => {
    let response: ServerResponse | undefined;
    const result = await fetchSource((_req, res) => {
      response = res;
      res.setHeader("X-Invalid", "a\nb");
      res.end(PNG);
    });
    expect(result).toBeNull();
    expect(response!.destroyed).toBe(true);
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
