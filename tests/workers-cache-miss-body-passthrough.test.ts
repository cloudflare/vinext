/**
 * A Workers Cache MISS is rendered in the cached response entrypoint, a
 * separate invocation, so the body the CDN gateway's request stage gets back
 * from `binding.fetch` has no producer in the request stage. vinext should
 * hand it to the runtime without reading it chunk by chunk from JS, as it
 * does for a HIT, so the request stage's work doesn't grow with the body.
 *
 * The test runs the real CDN gateway (`cdn-adapter.worker.ts`) with a cached
 * entrypoint binding that answers with a runtime-like body and the given
 * `CF-Cache-Status`, and the real App Router request-stage handler wrapped in
 * `traceFrameworkRequest`. It counts how many times vinext reads the body
 * from JS while the response is sent.
 */
import { describe, expect, it, vi } from "vite-plus/test";
import worker from "../packages/cloudflare/src/cache/cdn-adapter.worker.js";
import { createAppRscHandler } from "../packages/vinext/src/server/app-rsc-combined-handler.js";
import { traceFrameworkRequest } from "../packages/vinext/src/server/request-tracing.js";

const stages = vi.hoisted(() => ({
  request: vi.fn(),
  response: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
  tracing: undefined,
  WorkerEntrypoint: class<Env, Props> {
    protected ctx: { props: Props };
    protected env: Env;
    constructor(ctx: { props: Props }, env: Env) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

vi.mock("virtual:vinext-request-stage", () => ({
  handleRequestStage: stages.request,
}));

vi.mock("virtual:vinext-response-stage", () => ({
  handleResponseStage: stages.response,
}));

type TestRoute = {
  __loadPage?: unknown;
  isDynamic: boolean;
  page?: { default?: unknown } | null;
  pattern: string;
  routeSegments: readonly string[];
};

const route: TestRoute = {
  __loadPage() {},
  isDynamic: false,
  page: { default() {} },
  pattern: "/stored",
  routeSegments: ["stored"],
};

function createRequestStageHandler() {
  return createAppRscHandler<TestRoute>({
    basePath: "",
    buildId: "build-id",
    clearRequestContext: () => {},
    configHeaders: [],
    configRedirects: [],
    configRewrites: { afterFiles: [], beforeFiles: [], fallback: [] },
    draftModeSecret: "draft-secret",
    devForwardedMiddlewareContextKey: "forwarded-key",
    dispatchMatchedPage: async () => {
      throw new Error("the request stage must not render the page itself");
    },
    dispatchMatchedRouteHandler: async () => new Response("route"),
    handleProgressiveActionRequest: async () => null,
    handleServerActionRequest: async () => null,
    i18nConfig: null,
    isDev: false,
    hasInterceptionId: () => false,
    matchRoute: (pathname: string) => (pathname === "/stored" ? { params: {}, route } : null),
    publicFiles: new Set<string>(),
    registerCacheAdapters: () => {},
    renderNotFound: async () => null,
    setNavigationContext: () => {},
    staticParamsMap: {},
    trailingSlash: false,
    validateDevRequestOrigin: () => null,
  } as never);
}

const CHUNK = new Uint8Array(16 * 1024).fill(0x61);

/** A body as the runtime hands it over from another entrypoint, with vinext's JS reads counted. */
function entrypointBody(chunks: number) {
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent === chunks) {
        controller.close();
        return;
      }
      sent++;
      controller.enqueue(CHUNK);
    },
  });
  const counter = { jsReads: 0 };
  const getReader = stream.getReader.bind(stream);
  Object.defineProperty(stream, "getReader", {
    value: (...args: unknown[]) => {
      const reader = getReader(...(args as [])) as ReadableStreamDefaultReader<Uint8Array>;
      const read = reader.read.bind(reader);
      reader.read = () => {
        counter.jsReads++;
        return read();
      };
      return reader;
    },
  });
  return { stream, counter };
}

async function serve(
  cacheStatus: string,
  chunks: number,
): Promise<{ jsReads: number; bytes: number; cache: string | null }> {
  const { stream, counter } = entrypointBody(chunks);
  let entrypointCalls = 0;
  const binding = vi.fn(() => ({
    fetch: vi.fn(async () => {
      entrypointCalls++;
      // Only the first call is the page; a stored other part gets its own body.
      const body = entrypointCalls === 1 ? stream : "other part";
      return new Response(body, {
        headers: {
          "Cache-Control": "s-maxage=31536000",
          "CF-Cache-Status": cacheStatus,
          "Content-Type": "text/html; charset=utf-8",
        },
      });
    }),
  }));

  const appHandler = createRequestStageHandler();
  stages.request.mockImplementation((request: Request, _env, ctx, dispatch) => {
    const url = new URL(request.url);
    return traceFrameworkRequest({
      callback: () => appHandler(request, ctx, false, dispatch),
      getStatus: (response: Response | undefined) => response?.status,
      headers: request.headers,
      isRsc: false,
      method: request.method,
      target: url.pathname + url.search,
    });
  });

  const response = await worker.fetch(
    new Request("https://example.test/stored", {
      headers: { Accept: "text/html" },
    }),
    {},
    {
      exports: { VinextCachedResponse: binding },
      passThroughOnException: vi.fn(),
      waitUntil: vi.fn(),
    } as never,
  );
  expect(response.status).toBe(200);
  expect(entrypointCalls).toBeGreaterThanOrEqual(1);

  // Drain as the runtime would, without going through the counted reader.
  const reader = ReadableStream.prototype.getReader.call(
    response.body!,
  ) as ReadableStreamDefaultReader<Uint8Array>;
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
  }
  return { jsReads: counter.jsReads, bytes, cache: response.headers.get("X-Vinext-Cache") };
}

describe("Workers Cache entrypoint body through the CDN gateway", () => {
  it.each(["HIT", "MISS"])(
    "returns a %s body without pumping it through JS, whatever its size",
    async (cacheStatus) => {
      const small = await serve(cacheStatus, 8);
      const large = await serve(cacheStatus, 64);
      expect(small.cache).toBe(cacheStatus);
      expect(small.bytes).toBe(8 * CHUNK.byteLength);
      expect(large.bytes).toBe(64 * CHUNK.byteLength);

      // The request stage produces none of this body, so the work it does on
      // it must not grow with the body's size.
      expect({ small: small.jsReads, large: large.jsReads }).toEqual({ small: 0, large: 0 });
    },
  );
});
