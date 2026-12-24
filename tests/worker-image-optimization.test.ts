import { describe, expect, it, vi } from "vite-plus/test";
import {
  handleImageOptimization,
  IMAGE_TYPE_NOT_ALLOWED_MESSAGE as IMAGE_TYPE_NOT_ALLOWED,
  type ImageHandlers,
  INVALID_IMAGE_SOURCE_MESSAGE as INVALID_IMAGE,
  markImageStaticSource,
  routeResponseImageSource,
} from "../packages/vinext/src/server/image-optimization.js";
import { createStaticFileSignal } from "../packages/vinext/src/server/static-file-signal.js";
import {
  resolvePipelineImageSource,
  fetchWorkerImageSource,
  type WorkerImageSourceOptions,
} from "../packages/vinext/src/server/worker-image-optimization.js";

// Next.js' image optimizer fetches a local source through the router as a GET
// without the caller's headers (fetchInternalImage in
// packages/next/src/server/image-optimizer.ts).
// E2E coverage: tests/e2e/cloudflare-workers/image-middleware.spec.ts and
// tests/e2e/cloudflare-pages-router/image-middleware.spec.ts.

const callerRequest = () =>
  new Request("https://example.com/_next/image?url=%2Fa.png&w=64&q=75", {
    headers: { cookie: "session=1", authorization: "Bearer token" },
  });

function sourceOptions(overrides: Partial<WorkerImageSourceOptions> = {}) {
  const assets = { fetch: vi.fn(async (_request: Request) => new Response("asset")) };
  const fetchPipelineSource = vi.fn(
    async (_request: Request): Promise<Response | null> => new Response("public"),
  );
  const options: WorkerImageSourceOptions = {
    assets,
    basePath: "",
    assetPathPrefix: "",
    clientBuildFiles: new Set(),
    fetchPipelineSource,
    ...overrides,
  };
  return { options, assets, fetchPipelineSource };
}

// Node and Workers can't build a Response with a 1xx status (a Worker's 101
// upgrade carries its webSocket), so the test sets it on a built one.
function withUnconstructibleStatus(status: number): Response {
  const response = new Response(null, { status: 500 });
  Object.defineProperty(response, "status", { value: status });
  return response;
}

describe("fetchWorkerImageSource", () => {
  it("fetches build output from the asset binding without the caller's headers", async () => {
    const { options, assets, fetchPipelineSource } = sourceOptions();

    const response = await fetchWorkerImageSource(
      "/_next/static/media/a.png",
      callerRequest(),
      options,
    );

    expect(await response.text()).toBe("asset");
    expect(fetchPipelineSource).not.toHaveBeenCalled();
    const assetRequest = assets.fetch.mock.calls[0][0];
    expect(new URL(assetRequest.url).pathname).toBe("/_next/static/media/a.png");
    expect([...assetRequest.headers]).toEqual([]);
  });

  it("fetches build output under a path assetPrefix at its emitted URL", async () => {
    const { options, assets, fetchPipelineSource } = sourceOptions({
      basePath: "/docs",
      assetPathPrefix: "/cdn",
    });

    await fetchWorkerImageSource("/cdn/_next/static/media/a.png", callerRequest(), options);

    expect(fetchPipelineSource).not.toHaveBeenCalled();
    expect(new URL(assets.fetch.mock.calls[0][0].url).pathname).toBe(
      "/cdn/_next/static/media/a.png",
    );
  });

  it("fetches build output by the name it checked, encoded once", async () => {
    // The binding decodes each segment once. A segment that decodes to `%2E%2E`
    // must stay a literal name rather than resolve as `..`.
    for (const [source, pathname] of [
      ["/_next/static/%252E%252E/%252E%252E/a.png", "/_next/static/%252E%252E/%252E%252E/a.png"],
      ["/_next/static/%252e%252E/.%252E/a.png", "/_next/static/%252e%252E/.%252E/a.png"],
      ["/_next/static/media/logo%402x%20a.png", "/_next/static/media/logo%402x%20a.png"],
      ["/_next/static/media/logo@2x.png", "/_next/static/media/logo%402x.png"],
      ["/_next/static/media/100%25.png", "/_next/static/media/100%25.png"],
    ]) {
      const { options, assets, fetchPipelineSource } = sourceOptions();

      await fetchWorkerImageSource(source, callerRequest(), options);

      expect(fetchPipelineSource, source).not.toHaveBeenCalled();
      expect(new URL(assets.fetch.mock.calls[0][0].url).pathname, source).toBe(pathname);
    }
  });

  it("fetches build output a decoded slash names", async () => {
    const { options, assets } = sourceOptions();

    await fetchWorkerImageSource("/_next/static/media%2Fa.png", callerRequest(), options);

    expect(new URL(assets.fetch.mock.calls[0][0].url).pathname).toBe("/_next/static/media/a.png");
  });

  it("does not fetch build output for a decoded dot or empty segment", async () => {
    // Next.js matches the decoded pathname literally, without resolving it.
    for (const source of [
      "/_next/static/a%2F..%2F..%2Fa.png",
      "/_next/static/media%2F..%2Fmedia%2Fa.png",
      "/_next/static/media%2F.%2Fa.png",
      "/_next/static/media%2F%2Fa.png",
      "/_next/static//media/a.png",
    ]) {
      const { options, assets, fetchPipelineSource } = sourceOptions();

      await fetchWorkerImageSource(source, callerRequest(), options);

      expect(assets.fetch, source).not.toHaveBeenCalled();
      expect(new URL(fetchPipelineSource.mock.calls[0][0].url).pathname, source).toBe(source);
    }
  });

  it("keeps an encoded dot segment under a path assetPrefix a literal name", async () => {
    const { options, assets } = sourceOptions({ basePath: "/docs", assetPathPrefix: "/cdn" });

    await fetchWorkerImageSource("/cdn/_next/static/%252E%252E/a.png", callerRequest(), options);

    expect(new URL(assets.fetch.mock.calls[0][0].url).pathname).toBe(
      "/cdn/_next/static/%252E%252E/a.png",
    );
  });

  it("runs any other source through the pipeline as a GET without the caller's headers", async () => {
    const { options, assets, fetchPipelineSource } = sourceOptions({ basePath: "/docs" });

    const response = await fetchWorkerImageSource("/docs/a.png?v=1", callerRequest(), options);

    expect(await response.text()).toBe("public");
    expect(assets.fetch).not.toHaveBeenCalled();
    const sourceRequest = fetchPipelineSource.mock.calls[0][0];
    expect(sourceRequest.method).toBe("GET");
    expect(sourceRequest.url).toBe("https://example.com/docs/a.png?v=1");
    expect([...sourceRequest.headers]).toEqual([]);
  });

  // Next.js' fetchInternalImage keeps the image request's method, with HEAD
  // run as GET.
  it("runs the source with the image request's method, and HEAD as GET", async () => {
    for (const [method, sourceMethod] of [
      ["POST", "POST"],
      ["HEAD", "GET"],
    ]) {
      const { options, fetchPipelineSource } = sourceOptions();
      const request = new Request("https://example.com/_next/image?url=%2Fa&w=64&q=75", {
        method,
      });

      await fetchWorkerImageSource("/a", request, options);

      expect(fetchPipelineSource.mock.calls[0][0].method, method).toBe(sourceMethod);
    }
  });

  // Next.js serves a static file to GET and HEAD only (router-server.ts
  // answers any other method with 405), and fetchInternalImage keeps that
  // status (packages/next/src/server/image-optimizer.ts).
  it("answers build output requested with another method with 405", async () => {
    for (const source of ["/_next/static/media/a.png", "/client-build.png"]) {
      const { options, assets, fetchPipelineSource } = sourceOptions({
        clientBuildFiles: new Set(["/client-build.png"]),
      });
      const request = new Request("https://example.com/_next/image?url=%2Fa&w=64&q=75", {
        method: "POST",
      });

      const response = await fetchWorkerImageSource(source, request, options);

      expect(response.status, source).toBe(405);
      expect(response.body, source).toBeNull();
      // Only a `_next/static` file is looked up, to tell it from a missing one;
      // a client build file is one the build emitted.
      expect(assets.fetch.mock.calls.length, source).toBe(source === "/client-build.png" ? 0 : 1);
      expect(fetchPipelineSource, source).not.toHaveBeenCalled();

      const image = await handleImageOptimization(
        new Request(`https://example.com/_next/image?url=${encodeURIComponent(source)}&w=64&q=75`, {
          method: "POST",
        }),
        { fetchAsset: (path, imageRequest) => fetchWorkerImageSource(path, imageRequest, options) },
        [64],
      );
      expect(image.status, source).toBe(405);
      expect(await image.text(), source).toBe(
        '"url" parameter is valid but internal response is invalid',
      );
    }
  });

  // Next.js answers 405 only once a file matched (router-server.ts), so a
  // `_next/static` path no file matches keeps its 404 for any method.
  it("keeps the 404 of missing build output requested with another method", async () => {
    const { options, fetchPipelineSource } = sourceOptions({
      assets: { fetch: vi.fn(async () => new Response("Not Found", { status: 404 })) },
    });
    const source = "/_next/static/missing.png";

    const image = await handleImageOptimization(
      new Request(`https://example.com/_next/image?url=${encodeURIComponent(source)}&w=64&q=75`, {
        method: "POST",
      }),
      { fetchAsset: (path, imageRequest) => fetchWorkerImageSource(path, imageRequest, options) },
      [64],
    );

    expect(image.status).toBe(404);
    expect(await image.text()).toBe('"url" parameter is valid but internal response is invalid');
    expect(fetchPipelineSource).not.toHaveBeenCalled();
  });

  it("fetches build output as a GET for a GET or HEAD image request", async () => {
    for (const method of ["HEAD", "GET"]) {
      for (const source of ["/_next/static/media/a.png", "/client-build.png"]) {
        const { options, assets } = sourceOptions({
          clientBuildFiles: new Set(["/client-build.png"]),
        });
        const request = new Request("https://example.com/_next/image?url=%2Fa&w=64&q=75", {
          method,
        });

        await fetchWorkerImageSource(source, request, options);

        expect(assets.fetch.mock.calls[0][0].method, `${method} ${source}`).toBe("GET");
      }
    }
  });

  it("keeps the connection's Cloudflare metadata on the source request", async () => {
    const { options, fetchPipelineSource } = sourceOptions();
    const request = callerRequest();
    const cf = { country: "NZ" };
    Object.defineProperty(request, "cf", { value: cf, enumerable: true });

    await fetchWorkerImageSource("/a.png", request, options);

    expect(Reflect.get(fetchPipelineSource.mock.calls[0][0], "cf")).toBe(cf);
  });

  it("answers 400 when the pipeline serves nothing or a no-body outcome", async () => {
    for (const result of [null, new Response(null, { status: 204 })]) {
      const { options } = sourceOptions({ fetchPipelineSource: async () => result });

      const response = await fetchWorkerImageSource("/a.png", callerRequest(), options);

      expect(response.status).toBe(400);
      expect(await response.text()).toBe("The requested resource isn't a valid image.");
    }
  });

  // Next.js rejects a local source whose internal response is outside 200-299
  // with that status, and follows a redirect's Location (fetchInternalImage in
  // packages/next/src/server/image-optimizer.ts), so the pipeline's status and
  // a redirect's Location reach the image handler without the body.
  it("keeps the status of a non-2xx pipeline outcome without its body", async () => {
    const cancel = vi.fn();
    const denied = new Response(new ReadableStream({ cancel }), { status: 403 });
    for (const [result, status] of [
      [denied, 403],
      [new Response("missing", { status: 404 }), 404],
      [new Response(null, { status: 307, headers: { Location: "/b.png" } }), 307],
      // A status a Response can't be built with becomes the 500 it maps to.
      [Response.error(), 500],
      [withUnconstructibleStatus(101), 500],
    ] as const) {
      const { options } = sourceOptions({ fetchPipelineSource: async () => result });

      const response = await fetchWorkerImageSource("/a.png", callerRequest(), options);

      expect(response.status).toBe(status);
      expect(response.body).toBeNull();
      expect(response.headers.get("location")).toBe(status === 307 ? "/b.png" : null);
    }
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe("Worker image source Cache-Control", () => {
  // Next.js reads `isStatic`, which makes the image immutable, from the
  // requested URL in validateParams, before fetchInternalImage follows a
  // redirect (packages/next/src/server/image-optimizer.ts). A URL that
  // redirects to a build asset is revalidated after the max-age of the
  // immutable Cache-Control Next.js' static server sends the asset with.
  it.each([
    ["without an optimizer", undefined],
    [
      "with an optimizer",
      async () => new Response("optimized", { headers: { "Content-Type": "image/webp" } }),
    ],
  ] as const)(
    "keeps a build asset a redirect reaches out of the immutable policy %s",
    async (_label, transformImage) => {
      const asset = "/_next/static/media/a.png";
      const { options } = sourceOptions({
        // Workers Static Assets sends this with every file.
        assets: {
          fetch: vi.fn(
            async () =>
              new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
                headers: {
                  "Cache-Control": "public, max-age=0, must-revalidate",
                  "Content-Type": "image/png",
                },
              }),
          ),
        },
        fetchPipelineSource: async () =>
          new Response(null, { status: 307, headers: { Location: asset } }),
      });
      const optimize = (source: string) =>
        handleImageOptimization(
          new Request(
            `https://example.com/_next/image?url=${encodeURIComponent(source)}&w=64&q=75`,
            { headers: { Accept: "image/webp" } },
          ),
          {
            fetchAsset: (path, request) => fetchWorkerImageSource(path, request, options),
            transformImage,
          },
          [64],
        );

      const direct = await optimize(asset);
      expect(direct.status).toBe(200);
      expect(direct.headers.get("cache-control")).toBe("public, max-age=315360000, immutable");
      await direct.arrayBuffer();

      const redirected = await optimize("/avatar");
      expect(redirected.status).toBe(200);
      expect(redirected.headers.get("cache-control")).toBe(
        "public, max-age=31536000, must-revalidate",
      );
      await redirected.arrayBuffer();
    },
  );

  // Next.js serves only its `_next/static` output immutably (`isStatic` in
  // packages/next/src/server/image-optimizer.ts); a public file keeps the
  // larger of minimumCacheTTL and the max-age a direct request receives.
  const icon = (cacheControl?: string) =>
    new Response("icon", {
      headers: {
        "Content-Type": "image/x-icon",
        ...(cacheControl ? { "Cache-Control": cacheControl } : {}),
      },
    });
  const serve = (source: string, options: WorkerImageSourceOptions) =>
    handleImageOptimization(
      new Request(`https://example.com/_next/image?url=${encodeURIComponent(source)}&w=64&q=75`),
      { fetchAsset: (url, request) => fetchWorkerImageSource(url, request, options) },
    );

  it("keeps build output immutable", async () => {
    const { options } = sourceOptions({ assets: { fetch: async () => icon() } });
    const response = await serve("/_next/static/media/a.ico", options);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=315360000, immutable");
  });

  // Next.js's `isStatic` is an href under `${basePath}/_next/static/media` or
  // `${basePath}/_next/static/immutable/media`.
  it("keeps a static media href under basePath immutable", async () => {
    const { options } = sourceOptions({ basePath: "/docs", assets: { fetch: async () => icon() } });
    for (const source of [
      "/docs/_next/static/media/a.ico",
      "/docs/_next/static/immutable/media/a.ico",
    ]) {
      const response = await serve(source, options);
      expect(response.headers.get("Cache-Control"), source).toBe(
        "public, max-age=315360000, immutable",
      );
    }
  });

  it("revalidates build output outside _next/static/media", async () => {
    const { options } = sourceOptions({
      assets: { fetch: async () => icon("public, max-age=31536000, immutable") },
    });
    const response = await serve("/_next/static/chunks/a.ico", options);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, must-revalidate");
  });

  it("revalidates build output under a path assetPrefix", async () => {
    const fetchAsset = vi.fn(async () => icon("public, max-age=31536000, immutable"));
    const { options } = sourceOptions({ assetPathPrefix: "/cdn", assets: { fetch: fetchAsset } });
    const response = await serve("/cdn/_next/static/media/a.ico", options);
    expect(fetchAsset).toHaveBeenCalledOnce();
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, must-revalidate");
  });

  it("revalidates a client build file", async () => {
    const { options } = sourceOptions({
      clientBuildFiles: new Set(["/client-build.ico"]),
      assets: { fetch: async () => icon("public, max-age=0") },
    });
    const response = await serve("/client-build.ico", options);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=14400, must-revalidate");
  });

  it("revalidates a public file under a _next/static folder", async () => {
    const { options } = sourceOptions({ fetchPipelineSource: async () => icon() });
    const response = await serve("/avatars/_next/static/a.ico", options);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=14400, must-revalidate");
  });

  it("keeps the max-age staged for a signalled public file", async () => {
    const assets = { fetch: async () => icon("public, max-age=0, must-revalidate") };
    const { options } = sourceOptions({
      assets,
      fetchPipelineSource: async (sourceRequest) =>
        resolvePipelineImageSource(
          createStaticFileSignal("/a.ico", {
            headers: new Headers({ "Cache-Control": "public, max-age=86400" }),
            status: null,
          }),
          sourceRequest,
          assets,
        ),
    });
    const response = await serve("/a.ico", options);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=86400, must-revalidate");
  });

  // Next.js's static handler (`send`) keeps an ETag middleware or headers()
  // set when it is non-empty (`!res.getHeader("ETag")`), and extractEtag
  // encodes the one the response carries.
  const serveStagedEtag = (stagedEtag: string) => {
    const assets = {
      fetch: async () =>
        new Response("icon", { headers: { "Content-Type": "image/x-icon", ETag: '"asset"' } }),
    };
    const { options } = sourceOptions({
      assets,
      fetchPipelineSource: async (sourceRequest) =>
        resolvePipelineImageSource(
          createStaticFileSignal("/a.ico", {
            headers: new Headers({ ETag: stagedEtag }),
            status: null,
          }),
          sourceRequest,
          assets,
        ),
    });
    return serve("/a.ico", options);
  };

  it("encodes the ETag staged for a signalled public file", async () => {
    const response = await serveStagedEtag('"staged"');
    expect(response.headers.get("ETag")).toBe(Buffer.from('"staged"').toString("base64url"));
  });

  it("keeps the asset's ETag when the staged one is empty", async () => {
    const response = await serveStagedEtag("");
    expect(response.headers.get("ETag")).toBe(Buffer.from('"asset"').toString("base64url"));
  });
});

describe("resolvePipelineImageSource", () => {
  it("fetches the decoded public file a 2xx static-file signal selects", async () => {
    const assets = { fetch: vi.fn(async (_request: Request) => new Response("file")) };
    const sourceRequest = new Request("https://example.com/members%20only/a.png");

    const response = await resolvePipelineImageSource(
      createStaticFileSignal("/members%20only/a.png", { headers: null, status: null }),
      sourceRequest,
      assets,
    );

    expect(await response?.text()).toBe("file");
    expect(new URL(assets.fetch.mock.calls[0][0].url).pathname).toBe("/members%20only/a.png");
  });

  it("fetches the file with middleware's request header overrides", async () => {
    const assets = { fetch: vi.fn(async (_request: Request) => new Response("file")) };
    const sourceRequest = new Request("https://example.com/a.png");

    await resolvePipelineImageSource(
      createStaticFileSignal(
        "/a.png",
        { headers: null, status: null },
        new Headers({ "x-from-middleware": "1" }),
      ),
      sourceRequest,
      assets,
    );

    const assetRequest = assets.fetch.mock.calls[0][0];
    expect(assetRequest.method).toBe("GET");
    expect([...assetRequest.headers]).toEqual([["x-from-middleware", "1"]]);
  });

  it("returns null for a no-body public file", async () => {
    const assets = { fetch: vi.fn(async (_request: Request) => new Response("file")) };
    const sourceRequest = new Request("https://example.com/a.png");

    for (const response of [createStaticFileSignal("/a.png", { headers: null, status: 204 })]) {
      expect(resolvePipelineImageSource(response, sourceRequest, assets)).toBeNull();
    }
    expect(assets.fetch).not.toHaveBeenCalled();
  });

  it("returns only the status, and a redirect's Location, of a non-2xx signal or response", async () => {
    const assets = { fetch: vi.fn(async (_request: Request) => new Response("file")) };
    const sourceRequest = new Request("https://example.com/a.png");

    for (const [response, status] of [
      [createStaticFileSignal("/a.png", { headers: null, status: 404 }), 404],
      [new Response("blocked by middleware", { status: 403 }), 403],
      [Response.redirect("https://example.com/b.png", 307), 307],
      [Response.error(), 500],
      [withUnconstructibleStatus(101), 500],
    ] as const) {
      const result = await resolvePipelineImageSource(response, sourceRequest, assets);
      expect(result?.status).toBe(status);
      expect(result?.body).toBeNull();
      expect(result?.headers.get("location")).toBe(
        status === 307 ? "https://example.com/b.png" : null,
      );
    }
    expect(assets.fetch).not.toHaveBeenCalled();
  });

  // Next.js' fetchInternalImage reads any 2xx a route sends, and refuses an
  // empty one as an invalid internal response.
  it("keeps a route's no-body 2xx response, which the optimizer refuses", async () => {
    const assets = { fetch: vi.fn(async (_request: Request) => new Response("file")) };
    const source = resolvePipelineImageSource(
      new Response(null, { status: 205 }),
      new Request("https://example.com/empty"),
      assets,
    ) as Response;
    expect(source.status).toBe(205);
    expect(assets.fetch).not.toHaveBeenCalled();

    const response = await handleImageOptimization(
      new Request("https://example.com/_next/image?url=%2Fempty&w=64&q=75"),
      { fetchAsset: async () => source },
      [64],
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('"url" parameter is valid but internal response is invalid');
  });

  // Next.js' MockedResponse keeps every chunk written, a zero-length one too,
  // and refuses the source as an invalid internal response only when it holds
  // none (`mocked.res.buffers.length === 0`). A route that emits an empty chunk
  // reaches image-type validation instead.
  it("tells a route's emitted empty chunk from a body that emits nothing", async () => {
    const optimize = async (chunks: Uint8Array[]) =>
      handleImageOptimization(
        new Request("https://example.com/_next/image?url=%2Fempty&w=64&q=75"),
        {
          fetchAsset: async () =>
            routeResponseImageSource(
              new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    for (const chunk of chunks) controller.enqueue(chunk);
                    controller.close();
                  },
                }),
              ),
            ),
        },
        [64],
      );

    const nothing = await optimize([]);
    expect(nothing.status).toBe(400);
    expect(await nothing.text()).toBe('"url" parameter is valid but internal response is invalid');

    for (const chunks of [[new Uint8Array(0)], [new Uint8Array(0), new Uint8Array(0)]]) {
      const emptyChunk = await optimize(chunks);
      expect(emptyChunk.status).toBe(400);
      expect(await emptyChunk.text()).toBe(INVALID_IMAGE);
    }
  });

  // Next.js' fetchInternalImage optimizes the body any route sends for a local
  // source (test/e2e/og-api/index.test.ts, a Route Handler's PNG).
  it("keeps the body, Cache-Control and ETag of a 2xx response a route sent", async () => {
    const assets = { fetch: vi.fn(async (_request: Request) => new Response("file")) };
    const sourceRequest = new Request("https://example.com/pixel/1");
    const headers = new Headers({
      "Cache-Control": "public, max-age=60",
      "Content-Length": "5",
      "Content-Type": "image/png",
      ETag: '"route"',
      "X-Route": "1",
    });
    headers.append("Set-Cookie", "route=1");

    const response = await resolvePipelineImageSource(
      new Response("bytes", { headers }),
      sourceRequest,
      assets,
    );

    expect(response?.status).toBe(200);
    expect(Object.fromEntries(response?.headers ?? [])).toEqual({
      "cache-control": "public, max-age=60",
      etag: '"route"',
    });
    expect(await response?.text()).toBe("bytes");
    expect(assets.fetch).not.toHaveBeenCalled();
  });
});

describe("route-served image sources", () => {
  // Next.js buffers an internal source (MockedResponse), answers 413 past
  // images.maximumResponseBody, types it by its bytes (detectContentType) and
  // derives its ETag from it (extractEtag). It fetches it once.
  const PNG = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X8mN6QAAAABJRU5ErkJggg==",
    ),
    (char) => char.charCodeAt(0),
  );
  const imageRequest = () => new Request("https://example.com/_next/image?url=%2Fpixel&w=64&q=75");
  const routeSource = (body: BodyInit, headers: HeadersInit = {}) =>
    routeResponseImageSource(new Response(body, { headers }));

  it("labels the source with the length read, not the length it declared", async () => {
    const transformImage = vi.fn(async (body: ReadableStream) => new Response(body));
    const response = await handleImageOptimization(
      imageRequest(),
      {
        fetchAsset: async () => routeSource(PNG, { "Content-Length": "999999" }),
        transformImage,
      },
      [64],
      { maximumResponseBody: 1000 },
    );
    expect(response.status).toBe(200);
    expect(transformImage).toHaveBeenCalledOnce();

    const passthrough = await handleImageOptimization(
      imageRequest(),
      { fetchAsset: async () => routeSource(PNG, { "Content-Length": "999999" }) },
      [64],
    );
    expect(passthrough.headers.get("content-length")).toBe(String(PNG.byteLength));
    // extractEtag's bare base64url value, unquoted, as Next.js sends it.
    expect(passthrough.headers.get("etag")).toMatch(/^[\w-]+$/);
    const upstream = await handleImageOptimization(
      imageRequest(),
      { fetchAsset: async () => routeSource(PNG, { ETag: '"v1"' }) },
      [64],
    );
    expect(upstream.headers.get("etag")).toBe(btoa('"v1"').replace(/=+$/, ""));
  });

  it("answers 413 for a source past images.maximumResponseBody without an optimizer", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(PNG);
      },
      cancel,
    });
    const response = await handleImageOptimization(
      imageRequest(),
      { fetchAsset: async () => routeSource(body) },
      [64],
      { maximumResponseBody: PNG.byteLength * 3 },
    );
    expect(response.status).toBe(413);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("cancels a stalled source when the image request is aborted", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(PNG);
        // Never closes.
      },
      cancel,
    });
    const controller = new AbortController();
    const request = new Request(imageRequest(), { signal: controller.signal });
    const pending = handleImageOptimization(
      request,
      { fetchAsset: async () => routeSource(body) },
      [64],
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort(new Error("client disconnected"));

    const response = await pending;
    expect(response.status).toBe(500);
    expect(cancel).toHaveBeenCalledOnce();
    expect(cancel.mock.calls[0][0]).toEqual(new Error("client disconnected"));
  });

  it("cancels a stalled optimized image when the image request is aborted", async () => {
    const cancel = vi.fn();
    const transformImage = async (source: ReadableStream) => {
      await new Response(source).arrayBuffer();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(PNG);
            // Never closes.
          },
          cancel,
        }),
        { headers: { "Content-Type": "image/png" } },
      );
    };
    const controller = new AbortController();
    const request = new Request(imageRequest(), { signal: controller.signal });
    const pending = handleImageOptimization(
      request,
      { fetchAsset: async () => routeSource(PNG), transformImage },
      [64],
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort(new Error("client disconnected"));

    const response = await pending;
    expect(response.status).toBe(500);
    expect(cancel).toHaveBeenCalledOnce();
    expect(cancel.mock.calls[0][0]).toEqual(new Error("client disconnected"));
  });

  it("types big-endian TIFF and BigTIFF sources by their bytes", async () => {
    for (const signature of [
      [0x4d, 0x4d, 0x00, 0x2a],
      [0x49, 0x49, 0x2b, 0x00],
      [0x4d, 0x4d, 0x00, 0x2b],
    ]) {
      const tiff = Uint8Array.from([...signature, 0, 0, 0, 8, 0, 0, 0, 0]);
      const response = await handleImageOptimization(
        imageRequest(),
        { fetchAsset: async () => routeSource(tiff, { "Content-Type": "text/plain" }) },
        [64],
      );
      expect(response.status, String(signature)).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/tiff");
    }
  });

  it("types the source by its bytes, whatever its Content-Type says", async () => {
    // Next.js' imageOptimizerTransform (image-optimizer/transform.ts) refuses
    // SVG without dangerouslyAllowSVG as a type not allowed, and bytes it
    // types as no image, or as a non-image such as a PDF, as no valid image.
    const cases = [
      ['<svg xmlns="http://www.w3.org/2000/svg"/>', IMAGE_TYPE_NOT_ALLOWED],
      ["<!DOCTYPE html><html><body>not an image</body></html>", INVALID_IMAGE],
      ["%PDF-1.7\n", INVALID_IMAGE],
    ] as const;
    for (const [body, message] of cases) {
      const response = await handleImageOptimization(
        imageRequest(),
        { fetchAsset: async () => routeSource(body, { "Content-Type": "image/png" }) },
        [64],
      );
      expect(response.status, body).toBe(400);
      expect(await response.text(), body).toBe(message);
    }
    const untyped = await handleImageOptimization(
      imageRequest(),
      { fetchAsset: async () => routeSource(PNG, { "Content-Type": "text/html" }) },
      [64],
    );
    expect(untyped.status).toBe(200);
    expect(untyped.headers.get("content-type")).toBe("image/png");
  });

  it("types an SVG source with a leading BOM, whitespace or comment as SVG", async () => {
    // detectContentType's fallback detector finds an <svg ...> element in the
    // source's first bytes, wherever it starts.
    const svg =
      '\uFEFF\n  <!-- a comment --><svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>';
    const allowed = await handleImageOptimization(
      imageRequest(),
      { fetchAsset: async () => routeSource(svg, { "Content-Type": "text/plain" }) },
      [64],
      { dangerouslyAllowSVG: true },
    );
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("content-type")).toBe("image/svg+xml");
    expect(new Uint8Array(await allowed.arrayBuffer())).toEqual(new TextEncoder().encode(svg));

    const refused = await handleImageOptimization(
      imageRequest(),
      { fetchAsset: async () => routeSource(svg) },
      [64],
    );
    expect(refused.status).toBe(400);
    expect(await refused.text()).toBe('"url" parameter is valid but image type is not allowed');
  });

  it("caps a route's max-age at RFC 9111's delta-seconds limit", async () => {
    // Next.js' getMaxAge clamps the age to 2 ** 31.
    const response = await handleImageOptimization(
      imageRequest(),
      {
        fetchAsset: async () =>
          routeSource(PNG, { "Cache-Control": "public, max-age=999999999999" }),
      },
      [64],
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=2147483648, must-revalidate",
    );
  });

  it("serves a JP2 source, which Next.js accepts", async () => {
    const jp2 = Uint8Array.from([
      0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a, 0, 0, 0, 0,
    ]);
    const response = await handleImageOptimization(
      imageRequest(),
      { fetchAsset: async () => routeSource(jp2) },
      [64],
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jp2");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(jp2);
  });

  it("serves a TIFF source as-is with an optimizer configured", async () => {
    // Next.js' BYPASS_TYPES includes TIFF (image-optimizer/transform.ts).
    const tiff = Uint8Array.from([0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0, 0, 0, 0, 0]);
    const transformImage = vi.fn(async () => new Response(PNG));
    const response = await handleImageOptimization(
      new Request(imageRequest(), { headers: { Accept: "image/avif,image/webp,*/*" } }),
      { fetchAsset: async () => routeSource(tiff), transformImage },
      [64],
    );
    expect(response.status).toBe(200);
    expect(transformImage).not.toHaveBeenCalled();
    expect(response.headers.get("content-type")).toBe("image/tiff");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(tiff);
  });

  it("gives a transformed source the ETag of its optimized bytes and answers it with 304", async () => {
    // Next.js: etag = getImageEtag(optimizedBuffer) (image-optimizer/transform.ts),
    // checked by sendEtagResponse.
    const optimized = new TextEncoder().encode("optimized");
    const transformImage = async (body: ReadableStream) => {
      await body.cancel();
      return new Response(optimized, { headers: { "Content-Type": "image/webp" } });
    };
    const expectedEtag = btoa(
      String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", optimized))),
    )
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
    const first = await handleImageOptimization(
      imageRequest(),
      { fetchAsset: async () => routeSource(PNG, { ETag: '"v1"' }), transformImage },
      [64],
    );
    expect(first.status).toBe(200);
    expect(first.headers.get("etag")).toBe(expectedEtag);
    expect(first.headers.get("content-length")).toBe(String(optimized.byteLength));
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(optimized);
    for (const ifNoneMatch of [expectedEtag, "*"]) {
      const response = await handleImageOptimization(
        new Request(imageRequest(), { headers: { "If-None-Match": ifNoneMatch } }),
        { fetchAsset: async () => routeSource(PNG, { ETag: '"v1"' }), transformImage },
        [64],
      );
      expect(response.status, ifNoneMatch).toBe(304);
      expect(response.headers.get("etag"), ifNoneMatch).toBe(expectedEtag);
    }
  });

  it("revalidates a transformed source after the route's max-age, not a year", async () => {
    // Next.js: max(images.minimumCacheTTL, upstream max-age), must-revalidate
    // (image-optimizer/transform.ts, setResponseHeaders in image-optimizer.ts).
    const transformImage = async () =>
      new Response(PNG, { headers: { "Content-Type": "image/webp" } });
    const routeMaxAge = await handleImageOptimization(
      imageRequest(),
      {
        fetchAsset: async () => routeSource(PNG, { "Cache-Control": "public, max-age=86400" }),
        transformImage,
      },
      [64],
    );
    expect(routeMaxAge.status).toBe(200);
    expect(routeMaxAge.headers.get("cache-control")).toBe("public, max-age=86400, must-revalidate");
    const minimumTtl = await handleImageOptimization(
      imageRequest(),
      { fetchAsset: async () => routeSource(PNG, { "Cache-Control": "no-store" }), transformImage },
      [64],
      { minimumCacheTTL: 60 },
    );
    expect(minimumTtl.headers.get("cache-control")).toBe("public, max-age=60, must-revalidate");
  });

  it("answers 304 when If-None-Match holds the image's ETag", async () => {
    // Next.js' sendEtagResponse, which every optimized image goes through.
    const first = await handleImageOptimization(
      imageRequest(),
      { fetchAsset: async () => routeSource(PNG) },
      [64],
    );
    const etag = first.headers.get("etag")!;
    await first.arrayBuffer();
    for (const ifNoneMatch of [etag, `W/${etag}`, `"other", ${etag}`]) {
      const response = await handleImageOptimization(
        new Request(imageRequest(), { headers: { "If-None-Match": ifNoneMatch } }),
        { fetchAsset: async () => routeSource(PNG) },
        [64],
      );
      expect(response.status, ifNoneMatch).toBe(304);
      expect(response.body).toBeNull();
      expect([...response.headers.keys()].sort()).toEqual(["cache-control", "etag", "vary"]);
      expect(response.headers.get("etag")).toBe(etag);
    }
    const stale = await handleImageOptimization(
      new Request(imageRequest(), { headers: { "If-None-Match": '"other"' } }),
      { fetchAsset: async () => routeSource(PNG) },
      [64],
    );
    expect(stale.status).toBe(200);
    await stale.arrayBuffer();
  });

  it("replays the source instead of fetching it again after a failed transform", async () => {
    const fetchAsset = vi.fn(async () => routeSource(PNG));
    const response = await handleImageOptimization(
      imageRequest(),
      {
        fetchAsset,
        transformImage: async (body) => {
          await body.cancel();
          throw new Error("transform failed");
        },
      },
      [64],
    );
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);
    expect(fetchAsset).toHaveBeenCalledOnce();
  });
});

describe("public-file image sources", () => {
  // Next.js gives every source that isn't its `_next/static/media` output
  // `public, max-age=max(minimumCacheTTL, upstream max-age), must-revalidate`
  // (setResponseHeaders in packages/next/src/server/image-optimizer.ts), and
  // runs sendEtagResponse on every image it sends: an optimized image's ETag
  // hashes its bytes (getImageEtag), and an image served as-is carries the
  // source's ETag, base64url-encoded (extractEtag, `etag: upstreamEtag`).
  const PNG = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X8mN6QAAAABJRU5ErkJggg==",
    ),
    (char) => char.charCodeAt(0),
  );
  const imageRequest = (headers: HeadersInit = {}) =>
    new Request("https://example.com/_next/image?url=%2Fhero.png&w=64&q=75", { headers });
  const publicFile = (headers: Record<string, string> = {}) =>
    new Response(PNG, { headers: { "Content-Type": "image/png", ...headers } });
  const optimized = new TextEncoder().encode("optimized");
  const transformImage = async (body: ReadableStream) => {
    await body.cancel();
    return new Response(optimized, { headers: { "Content-Type": "image/webp" } });
  };
  const base64url = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
  // A Workers static asset's ETag, as the source sends it.
  const ASSET_ETAG = '"0123abcd"';
  const sentAssetEtag = base64url(new TextEncoder().encode(ASSET_ETAG));

  it("revalidates a transformed public file after minimumCacheTTL or its max-age, not a year", async () => {
    const defaultTtl = await handleImageOptimization(
      imageRequest(),
      { fetchAsset: async () => publicFile(), transformImage },
      [64],
    );
    expect(defaultTtl.status).toBe(200);
    expect(defaultTtl.headers.get("cache-control")).toBe("public, max-age=14400, must-revalidate");

    const fileMaxAge = await handleImageOptimization(
      imageRequest(),
      {
        fetchAsset: async () => publicFile({ "Cache-Control": "public, max-age=86400" }),
        transformImage,
      },
      [64],
    );
    expect(fileMaxAge.headers.get("cache-control")).toBe("public, max-age=86400, must-revalidate");

    const minimumTtl = await handleImageOptimization(
      imageRequest(),
      {
        fetchAsset: async () =>
          publicFile({ "Cache-Control": "public, max-age=0, must-revalidate" }),
        transformImage,
      },
      [64],
      { minimumCacheTTL: 60 },
    );
    expect(minimumTtl.headers.get("cache-control")).toBe("public, max-age=60, must-revalidate");
  });

  it("keeps a transformed build asset immutable", async () => {
    const response = await handleImageOptimization(
      imageRequest(),
      { fetchAsset: async () => markImageStaticSource(publicFile()), transformImage },
      [64],
    );
    expect(response.headers.get("cache-control")).toBe("public, max-age=315360000, immutable");
  });

  it("gives a transformed public file the ETag of its optimized bytes and answers it with 304", async () => {
    const expectedEtag = base64url(
      new Uint8Array(await crypto.subtle.digest("SHA-256", optimized)),
    );
    const first = await handleImageOptimization(
      imageRequest(),
      { fetchAsset: async () => publicFile({ ETag: ASSET_ETAG }), transformImage },
      [64],
    );
    expect(first.status).toBe(200);
    expect(first.headers.get("etag")).toBe(expectedEtag);
    expect(first.headers.get("content-length")).toBe(String(optimized.byteLength));
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(optimized);

    const revalidated = await handleImageOptimization(
      imageRequest({ "If-None-Match": expectedEtag }),
      { fetchAsset: async () => publicFile({ ETag: ASSET_ETAG }), transformImage },
      [64],
    );
    expect(revalidated.status).toBe(304);
    expect(revalidated.body).toBeNull();
    expect([...revalidated.headers.keys()].sort()).toEqual(["cache-control", "etag", "vary"]);
    expect(revalidated.headers.get("etag")).toBe(expectedEtag);
    expect(revalidated.headers.get("cache-control")).toBe("public, max-age=14400, must-revalidate");
  });

  it("answers the source's encoded ETag with 304 for a public file served as-is", async () => {
    const icon = () =>
      new Response("icon", { headers: { "Content-Type": "image/x-icon", ETag: ASSET_ETAG } });
    const failingTransform = async (body: ReadableStream) => {
      await body.cancel();
      throw new Error("transform failed");
    };
    const cases: [string, () => Response, ImageHandlers["transformImage"]][] = [
      ["bypass type", icon, transformImage],
      ["no optimizer", () => publicFile({ ETag: ASSET_ETAG }), undefined],
      ["failed transform", () => publicFile({ ETag: ASSET_ETAG }), failingTransform],
    ];
    for (const [label, source, transform] of cases) {
      const first = await handleImageOptimization(
        imageRequest(),
        { fetchAsset: async () => source(), transformImage: transform },
        [64],
      );
      expect(first.status, label).toBe(200);
      expect(first.headers.get("etag"), label).toBe(sentAssetEtag);
      await first.arrayBuffer();

      const revalidated = await handleImageOptimization(
        imageRequest({ "If-None-Match": sentAssetEtag }),
        { fetchAsset: async () => source(), transformImage: transform },
        [64],
      );
      expect(revalidated.status, label).toBe(304);
      expect(revalidated.headers.get("etag"), label).toBe(sentAssetEtag);

      // The source's own ETag isn't the one the image is sent with.
      const staleEtag = await handleImageOptimization(
        imageRequest({ "If-None-Match": ASSET_ETAG }),
        { fetchAsset: async () => source(), transformImage: transform },
        [64],
      );
      expect(staleEtag.status, label).toBe(200);
      await staleEtag.arrayBuffer();
    }
  });

  it("hashes the bytes of a public file served as-is that sent no ETag, and answers it with 304", async () => {
    // Next.js' extractEtag: getImageEtag(buffer) when the source has no ETag.
    const iconBytes = new TextEncoder().encode("icon");
    const icon = () => new Response(iconBytes, { headers: { "Content-Type": "image/x-icon" } });
    const failingTransform = async (body: ReadableStream) => {
      await body.cancel();
      throw new Error("transform failed");
    };
    const cases: [
      string,
      () => Response,
      Uint8Array<ArrayBuffer>,
      ImageHandlers["transformImage"],
    ][] = [
      ["bypass type", icon, iconBytes, transformImage],
      ["no optimizer", () => publicFile(), PNG, undefined],
      ["failed transform", () => publicFile(), PNG, failingTransform],
      // extractEtag checks the upstream ETag's truthiness.
      ["empty ETag", () => publicFile({ ETag: "" }), PNG, undefined],
    ];
    for (const [label, source, bytes, transform] of cases) {
      const expectedEtag = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
      const first = await handleImageOptimization(
        imageRequest(),
        { fetchAsset: async () => source(), transformImage: transform },
        [64],
      );
      expect(first.status, label).toBe(200);
      expect(first.headers.get("etag"), label).toBe(expectedEtag);
      expect(first.headers.get("content-length"), label).toBe(String(bytes.byteLength));
      expect(new Uint8Array(await first.arrayBuffer()), label).toEqual(bytes);

      const revalidated = await handleImageOptimization(
        imageRequest({ "If-None-Match": expectedEtag }),
        { fetchAsset: async () => source(), transformImage: transform },
        [64],
      );
      expect(revalidated.status, label).toBe(304);
      expect(revalidated.headers.get("etag"), label).toBe(expectedEtag);
    }
  });

  it("answers 413 for a public file without an ETag past images.maximumResponseBody", async () => {
    const response = await handleImageOptimization(
      imageRequest(),
      {
        fetchAsset: async () =>
          new Response("icon-bytes", { headers: { "Content-Type": "image/x-icon" } }),
      },
      [64],
      { maximumResponseBody: 4 },
    );
    expect(response.status).toBe(413);
    expect(await response.text()).toBe('"url" parameter is valid but internal response is invalid');
  });
});
