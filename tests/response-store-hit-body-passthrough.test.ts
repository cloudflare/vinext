/**
 * A Response Store HIT must reach the runtime without vinext reading its body
 * chunk by chunk from JS, so the work done per HIT doesn't grow with the
 * stored body's size.
 *
 * The test runs the real Response Store Worker handler with an in-memory
 * store that answers every lookup as a stored page, and the real App Router
 * request-stage handler wrapped in `traceFrameworkRequest`, as
 * `app-request-stage-independent-entry.ts` does. It counts how many times
 * vinext reads the stored body from JS while the response is sent.
 */
import { describe, expect, it, vi } from "vite-plus/test";
import { createVinextResponseStoreHandler } from "../packages/cloudflare/src/cache/response-store-adapter.worker.js";
import { createAppRscHandler } from "../packages/vinext/src/server/app-rsc-combined-handler.js";
import { traceFrameworkRequest } from "../packages/vinext/src/server/request-tracing.js";

const stages = vi.hoisted(() => ({
  request: vi.fn(),
  response: vi.fn(),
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
      throw new Error("a stored HIT must not render the page");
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

/**
 * A stored body as the runtime hands it over. Reads vinext makes through a
 * reader it takes from this stream are counted; the test drains the final
 * response with the prototype's reader so its own reads never count.
 */
function storedBody(chunks: number) {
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

async function serveHit(chunks: number): Promise<{ jsReads: number; bytes: number }> {
  const { stream, counter } = storedBody(chunks);
  const store = {
    fetch: vi.fn(
      async () =>
        new Response(stream, {
          headers: {
            "Cache-Control": "s-maxage=31536000",
            "Content-Type": "text/html; charset=utf-8",
            "X-Workers-Response-Store": "BLOB-FRESH",
          },
        }),
    ),
    getTagExpiration: vi.fn(async () => 0),
    purge: vi.fn(),
    put: vi.fn(),
    invalidate: vi.fn(),
    refresh: vi.fn(),
  };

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

  const response = await createVinextResponseStoreHandler(store as never).fetch(
    new Request("https://example.test/stored"),
    {} as never,
    { passThroughOnException: vi.fn(), waitUntil: vi.fn() } as never,
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("X-Vinext-Cache")).toBe("HIT");
  expect(store.fetch).toHaveBeenCalledTimes(1);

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
  return { jsReads: counter.jsReads, bytes };
}

describe("Response Store HIT body", () => {
  it("returns the stored body without pumping it through JS, whatever its size", async () => {
    const small = await serveHit(8);
    const large = await serveHit(64);
    expect(small.bytes).toBe(8 * CHUNK.byteLength);
    expect(large.bytes).toBe(64 * CHUNK.byteLength);

    // The work vinext does on a stored body must not grow with the body.
    // Wrapping it in `observeStreamConsumption` would read every chunk from
    // JS: 9 reads for 8 chunks, 65 for 64.
    expect({ small: small.jsReads, large: large.jsReads }).toEqual({ small: 0, large: 0 });
  });
});
