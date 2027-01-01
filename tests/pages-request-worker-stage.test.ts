import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  handleRequestStage,
  handleRequestStageLocally,
} from "../packages/vinext/src/server/pages-request-stage-entry.js";
import worker from "../packages/vinext/src/server/pages-router-entry.js";
import {
  PAGES_RESPONSE_STAGE_POLICY_OWNER_HEADER,
  PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
} from "../packages/vinext/src/server/worker-stages.js";
import {
  VINEXT_CACHEABILITY_PROBE_HEADER,
  VINEXT_CACHEABILITY_PROBE_ROUTE_HEADER,
  VINEXT_EXPECTED_WORKER_VERSION_HEADER,
  VINEXT_PRERENDER_SECRET_HEADER,
} from "../packages/vinext/src/server/headers.js";
import { serializeWorkerCacheabilityProbeRoute } from "../packages/vinext/src/server/cacheability-request.js";
import { VINEXT_CACHE_IDENTITY_ORIGIN } from "../packages/vinext/src/server/multi-stage.js";
import { withRequestStageBypassCacheState } from "../packages/vinext/src/server/cache-headers.js";
import { traceCachedResponseStart } from "../packages/vinext/src/server/response-start-tracing.js";
import type { DispatchWorkerResponseStage } from "../packages/vinext/src/server/worker-stages.js";
import type { MiddlewareResult } from "../packages/vinext/src/server/pages-request-pipeline.js";
import {
  getRequestExecutionContext,
  runWithExecutionContext,
  type ExecutionContextLike,
} from "../packages/vinext/src/shims/request-context.js";
import {
  beginRouteCacheability,
  CACHEABILITY_REQUEST_STATE,
  readRouteCacheabilityState,
  type RouteCacheabilityState,
} from "../packages/vinext/src/shims/cacheability-classification.js";
import {
  DefaultCdnCacheAdapter,
  setCdnCacheAdapter,
  type CdnCacheAdapter,
} from "../packages/vinext/src/shims/cdn-cache.js";
import {
  getDataCacheHandler,
  registerDataCacheHandler,
  type CacheHandler,
} from "../packages/vinext/src/shims/cache-handler.js";

const mocks = vi.hoisted(() => ({
  authorizeOnDemandRevalidate: vi.fn<(value: string | null) => boolean>(() => false),
  configHeaders: [] as Array<Record<string, unknown>>,
  configRedirects: [] as Array<Record<string, unknown>>,
  configRewrites: {
    afterFiles: [] as Array<Record<string, unknown>>,
    beforeFiles: [] as Array<Record<string, unknown>>,
    fallback: [] as Array<Record<string, unknown>>,
  },
  ensureInstrumentation: vi.fn(),
  i18n: { defaultLocale: "en", locales: ["en", "fr"] } as {
    defaultLocale: string;
    domains?: Array<{ defaultLocale: string; domain: string; http?: true }>;
    locales: string[];
  },
  ensureResponseInstrumentation: vi.fn(),
  matchApiRoute: vi.fn((url: string) =>
    url === "/api/hello"
      ? { route: { dataKind: "dynamic", isDynamic: false, pattern: "/api/hello" } }
      : null,
  ),
  matchPageRoute: vi.fn<
    (
      url: string,
      request?: Request,
      excludedPatterns?: ReadonlySet<string>,
    ) => {
      route: { dataKind: string; isDynamic: boolean; pattern: string };
    } | null
  >((url: string) => ({
    route: {
      dataKind: url.startsWith("/gssp") ? "server" : "static",
      isDynamic: false,
      pattern: url.startsWith("/gssp") ? "/gssp" : "/page",
    },
  })),
  registerCacheAdapters: vi.fn(),
  registerAllCacheAdapters: vi.fn(),
  registerImageOptimizer: vi.fn(),
  renderResponse: vi.fn(),
  normalizeDataRequest: vi.fn((request: Request) => ({
    isDataReq: false,
    normalizedPathname: null as string | null,
    notFoundResponse: null,
    request,
  })),
  runMiddleware: vi.fn<() => Promise<MiddlewareResult>>(async () => ({ continue: true })),
}));

function cacheabilityContext(state: RouteCacheabilityState): ExecutionContextLike {
  const context: ExecutionContextLike = { waitUntil() {} };
  Reflect.set(context, CACHEABILITY_REQUEST_STATE, state);
  return context;
}

vi.mock("virtual:vinext-cdn-cache-adapter", () => ({
  hasConfiguredDataCache: true,
  registerConfiguredCacheAdapters: mocks.registerCacheAdapters,
}));

vi.mock("virtual:vinext-cache-adapters", () => ({
  registerConfiguredCacheAdapters: mocks.registerAllCacheAdapters,
}));

vi.mock("virtual:vinext-image-adapters", () => ({
  registerConfiguredImageOptimizer: mocks.registerImageOptimizer,
}));

vi.mock("virtual:vinext-cacheability-manifest", () => ({ default: null }));

vi.mock("virtual:vinext-pages-request-entry", () => ({
  __ensureInstrumentation: mocks.ensureInstrumentation,
  authorizeOnDemandRevalidate: mocks.authorizeOnDemandRevalidate,
  buildId: "request-build",
  clientBuildFiles: new Set([
    "/remoteEntry.js",
    "/plugin file.js",
    "/literal%name.js",
    "/literal%2Fname.js",
  ]),
  hasMiddleware: false,
  hasRequestAwareDocument: false,
  isDev: false,
  matchApiRoute: mocks.matchApiRoute,
  matchPageRoute: mocks.matchPageRoute,
  normalizeDataRequest: mocks.normalizeDataRequest,
  prerenderSecret: "prerender-secret",
  publicFiles: new Set(),
  runMiddleware: mocks.runMiddleware,
  vinextConfig: {
    headers: mocks.configHeaders,
    i18n: mocks.i18n,
    redirects: mocks.configRedirects,
    rewrites: mocks.configRewrites,
  },
}));

vi.mock("virtual:vinext-pages-response-entry", () => ({
  __ensureInstrumentation: mocks.ensureResponseInstrumentation,
}));

vi.mock("../packages/vinext/src/server/pages-response-stage-entry.js", () => ({
  renderPagesResponse: mocks.renderResponse,
}));

describe("Pages Worker request stage", () => {
  beforeEach(() => {
    const globals = globalThis as unknown as Record<PropertyKey, unknown>;
    for (const key of [
      Symbol.for("vinext.cacheHandler"),
      Symbol.for("vinext.configuredCacheHandler"),
      Symbol.for("vinext.explicitCacheHandler"),
      Symbol.for("vinext.lazyCacheHandler"),
    ]) {
      delete globals[key];
    }
    setCdnCacheAdapter(new DefaultCdnCacheAdapter());
    mocks.authorizeOnDemandRevalidate.mockReset();
    mocks.authorizeOnDemandRevalidate.mockReturnValue(false);
    mocks.ensureInstrumentation.mockReset();
    mocks.ensureResponseInstrumentation.mockReset();
    mocks.matchApiRoute.mockReset();
    mocks.matchPageRoute.mockReset();
    mocks.matchPageRoute.mockImplementation((url: string) => ({
      route: {
        dataKind: url.startsWith("/gssp") ? "server" : "static",
        isDynamic: false,
        pattern: url.startsWith("/gssp") ? "/gssp" : "/page",
      },
    }));
    mocks.configHeaders.length = 0;
    mocks.configRedirects.length = 0;
    mocks.configRewrites.afterFiles.length = 0;
    mocks.configRewrites.beforeFiles.length = 0;
    mocks.configRewrites.fallback.length = 0;
    mocks.matchApiRoute.mockImplementation((url: string) =>
      url === "/api/hello"
        ? { route: { dataKind: "dynamic", isDynamic: false, pattern: "/api/hello" } }
        : null,
    );
    mocks.registerCacheAdapters.mockReset();
    mocks.registerAllCacheAdapters.mockReset();
    mocks.registerImageOptimizer.mockReset();
    mocks.renderResponse.mockReset();
    mocks.renderResponse.mockResolvedValue(new Response("local"));
    mocks.normalizeDataRequest.mockReset();
    mocks.normalizeDataRequest.mockImplementation((request: Request) => ({
      isDataReq: false,
      normalizedPathname: null,
      notFoundResponse: null,
      request,
    }));
    mocks.runMiddleware.mockReset();
    mocks.runMiddleware.mockResolvedValue({ continue: true });
  });

  it("loads the configured data adapter only when middleware uses the data cache", async () => {
    const get = vi.fn(async () => null);
    const configured: CacheHandler = {
      get,
      async set() {},
      async revalidateTag() {},
    };
    mocks.registerAllCacheAdapters.mockImplementation(() =>
      registerDataCacheHandler(() => configured),
    );
    mocks.runMiddleware.mockImplementation(async () => {
      await getDataCacheHandler().get("middleware-key");
      return { continue: false, response: new Response("terminal middleware") };
    });
    const dispatch = vi.fn<DispatchWorkerResponseStage>();

    const response = await handleRequestStage(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      dispatch,
    );

    expect(await response.text()).toBe("terminal middleware");
    expect(mocks.registerAllCacheAdapters).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledWith("middleware-key", undefined);
    expect(dispatch).not.toHaveBeenCalled();
  });

  // Ported from Next.js: fetchInternalImage runs the route a local source
  // reaches and rejects its status outside 200-299
  // (packages/next/src/server/image-optimizer.ts).
  it("keeps the status a page or API route answers an image source with", async () => {
    const fetchAsset = vi.fn(async () => new Response(null, { status: 404 }));
    const dispatch = vi.fn<DispatchWorkerResponseStage>(
      async (_request, props) =>
        new Response("source", { status: props.kind === "pages-api" ? 403 : 404 }),
    );
    const results = [];
    for (const source of ["/gssp-missing", "/api/hello"]) {
      const response = await handleRequestStage(
        new Request(`https://example.com/_next/image?url=${encodeURIComponent(source)}&w=640&q=75`),
        undefined,
        { waitUntil() {}, assets: { fetch: fetchAsset } },
        dispatch,
      );
      results.push({ source, status: response.status, body: await response.text() });
    }

    const body = '"url" parameter is valid but internal response is invalid';
    expect(results).toEqual([
      { source: "/gssp-missing", status: 404, body },
      { source: "/api/hello", status: 403, body },
    ]);
    // The source runs outside the image request's shared cache.
    expect(dispatch.mock.calls.map(([, props, options]) => [props.kind, options])).toEqual([
      ["pages-page", { cache: "bypass" }],
      ["pages-api", { cache: "bypass" }],
    ]);
  });

  // The single-entry Worker classifies the image response with the context it
  // admits or probes the request through. A source route rendered for the
  // image handler must not classify that response as its own.
  it.each(["probe", "admission"] as const)(
    "keeps an image source route out of the single-entry %s state",
    async (mode) => {
      if (mode === "admission") {
        setCdnCacheAdapter({
          buildResponseHeaders: ({ cacheControl }) => ({ "Cache-Control": cacheControl }),
          ownsBackgroundRevalidation: false,
          requiresCompletedResponseAdmission: true,
          async get() {
            return null;
          },
          async revalidateTag() {},
          async set() {},
        });
      }
      const sourceStates: Array<RouteCacheabilityState | null> = [];
      // Like the response stage, the route begins classification in the
      // context it is dispatched with.
      mocks.renderResponse.mockImplementation(
        async (_request: Request, _env: unknown, stageCtx: ExecutionContextLike, props) =>
          runWithExecutionContext(stageCtx, () => {
            beginRouteCacheability(props.kind, props.cacheability.resolvedRoutePathname);
            sourceStates.push(readRouteCacheabilityState());
            return new Response("source", { status: props.kind === "pages-api" ? 403 : 404 });
          }),
      );
      const fetchAsset = vi.fn(async () => new Response(null, { status: 404 }));

      const results = [];
      for (const source of ["/gssp-missing", "/api/hello"]) {
        const response = await worker.fetch(
          new Request(
            `https://example.com/_next/image?url=${encodeURIComponent(source)}&w=640&q=75`,
            mode === "probe"
              ? {
                  headers: {
                    [VINEXT_CACHEABILITY_PROBE_HEADER]: "identity",
                    [VINEXT_PRERENDER_SECRET_HEADER]: "prerender-secret",
                  },
                }
              : undefined,
          ),
          { ASSETS: { fetch: fetchAsset } },
          { waitUntil() {} },
        );
        results.push(
          mode === "probe"
            ? await response.json()
            : { status: response.status, body: await response.text() },
        );
      }

      expect(sourceStates).toEqual([null, null]);
      const body = '"url" parameter is valid but internal response is invalid';
      const probeFailed = {
        reason: "request did not resolve to a probeable page route",
        state: "probe-failed",
        version: 1,
      };
      expect(results).toEqual(
        mode === "probe"
          ? [
              { ...probeFailed, status: 404 },
              { ...probeFailed, status: 403 },
            ]
          : [
              { status: 404, body },
              { status: 403, body },
            ],
      );
    },
  );

  it("dispatches an ordinary page with a versioned build envelope", async () => {
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => new Response("remote"));
    const response = await handleRequestStage(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      dispatch,
    );

    await expect(response.text()).resolves.toBe("remote");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.any(Request),
      {
        buildId: "request-build",
        cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/page" },
        kind: "pages-page",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        renderOptions: null,
        resolvedUrl: "/page",
        sharedAcrossHosts: false,
        stagedHeaders: null,
      },
      { cache: "shared" },
    );
    expect(mocks.renderResponse).not.toHaveBeenCalled();
  });

  // The shared response-stage key doesn't include Sec-Fetch-Dest, so the
  // getStaticProps `notFound` 404 page a document request stores answers an
  // image request too. Next.js's base-server.ts `is404Page` check runs after
  // its response cache, so the request stage makes it on the stored 404.
  it("answers an image request with the plain-text 404 from a stored notFound 404 page", async () => {
    const stored = new Map<string, { body: string; headers: [string, string][] }>();
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async (request, props, options) => {
      expect(options.cache).toBe("shared");
      const key = `${request.method} ${request.url} ${JSON.stringify(props)}`;
      let entry = stored.get(key);
      if (!entry) {
        entry = {
          body: "<html>404</html>",
          headers: [
            ["content-type", "text/html; charset=utf-8"],
            ["x-vinext-pages-not-found-render", "page"],
          ],
        };
        stored.set(key, entry);
      }
      return new Response(entry.body, { status: 404, headers: entry.headers });
    });

    const document = await handleRequestStage(
      new Request("https://example.com/page", { headers: { "sec-fetch-dest": "document" } }),
      undefined,
      undefined,
      dispatch,
    );
    expect(document.status).toBe(404);
    expect(document.headers.has("x-vinext-pages-not-found-render")).toBe(false);
    await expect(document.text()).resolves.toBe("<html>404</html>");

    const image = await handleRequestStage(
      new Request("https://example.com/page", { headers: { "sec-fetch-dest": "image" } }),
      undefined,
      undefined,
      dispatch,
    );
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(stored.size).toBe(1);
    expect(image.status).toBe(404);
    expect(image.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(image.headers.has("x-vinext-pages-not-found-render")).toBe(false);
    await expect(image.text()).resolves.toBe("Not Found");
  });

  // Next.js sets the plain-text 404's no-store Cache-Control after
  // middleware's (base-server.ts), so the request stage doesn't put
  // middleware's policy back over it, while a stored page still gets it.
  it("keeps the plain-text 404's Cache-Control over middleware's after a shared response stage", async () => {
    mocks.runMiddleware.mockResolvedValue({
      continue: true,
      responseHeaders: new Headers({ "cache-control": "public, max-age=60", "x-mw": "1" }),
    });
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async (_request, _props, options) => {
      expect(options.cache).toBe("shared");
      return new Response("<html>404</html>", {
        status: 404,
        headers: {
          "cache-control": "s-maxage=31536000",
          "content-type": "text/html; charset=utf-8",
          "x-vinext-pages-not-found-render": "page",
        },
      });
    });

    const image = await handleRequestStage(
      new Request("https://example.com/page", { headers: { "sec-fetch-dest": "image" } }),
      undefined,
      undefined,
      dispatch,
    );
    expect(image.status).toBe(404);
    expect(image.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(image.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(image.headers.get("x-mw")).toBe("1");

    const document = await handleRequestStage(
      new Request("https://example.com/page", { headers: { "sec-fetch-dest": "document" } }),
      undefined,
      undefined,
      dispatch,
    );
    expect(document.status).toBe(404);
    expect(document.headers.get("cache-control")).toBe("public, max-age=60");
  });

  // Next.js checks a /404 subresource request before it renders the page, so
  // whatever a document request stored for /404 (with the page handler's
  // marker) never answers an image.
  it("answers an image request for /404 with the plain-text 404 over a stored redirect", async () => {
    mocks.matchPageRoute.mockImplementation((url: string) => ({
      route: {
        dataKind: "static",
        isDynamic: false,
        pattern: url.endsWith("/404") ? "/404" : "/page",
      },
    }));
    const stored = new Map<string, { status: number; headers: [string, string][] }>();
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async (request, props, options) => {
      expect(options.cache).toBe("shared");
      const key = `${request.method} ${request.url} ${JSON.stringify(props)}`;
      let entry = stored.get(key);
      if (!entry) {
        entry = {
          status: 307,
          headers: [
            ["location", "/elsewhere"],
            ["refresh", "0;url=/elsewhere"],
            ["x-vinext-pages-not-found-render", "page"],
          ],
        };
        stored.set(key, entry);
      }
      return new Response(null, { status: entry.status, headers: entry.headers });
    });

    const document = await handleRequestStage(
      new Request("https://example.com/404", { headers: { "sec-fetch-dest": "document" } }),
      undefined,
      undefined,
      dispatch,
    );
    expect(document.status).toBe(307);
    expect(document.headers.get("location")).toBe("/elsewhere");

    const image = await handleRequestStage(
      new Request("https://example.com/404", { headers: { "sec-fetch-dest": "image" } }),
      undefined,
      undefined,
      dispatch,
    );
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(stored.size).toBe(1);
    expect(image.status).toBe(404);
    expect(image.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(image.headers.has("location")).toBe(false);
    expect(image.headers.has("refresh")).toBe(false);
    expect(image.headers.has("x-vinext-pages-not-found-render")).toBe(false);
    await expect(image.text()).resolves.toBe("Not Found");
  });

  it("returns a cache replay's body without reading it", async () => {
    const stored = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("stored"));
        controller.close();
      },
    });
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async (_request, props) =>
      traceCachedResponseStart(
        new Response(stored, { headers: { "Content-Type": "text/html" } }),
        "HIT",
        props,
        "GET",
      ),
    );

    const response = await handleRequestStage(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      dispatch,
    );

    expect(dispatch).toHaveBeenCalledOnce();
    expect(response.body).toBe(stored);
    await expect(response.text()).resolves.toBe("stored");
  });

  it("returns a cache replay's body unread when middleware and next.config add headers", async () => {
    mocks.runMiddleware.mockResolvedValue({
      continue: true,
      responseHeaders: new Headers({ "x-middleware": "1" }),
    });
    mocks.configHeaders.push({
      source: "/en/page",
      headers: [{ key: "x-config", value: "1" }],
    });
    const stored = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("stored"));
        controller.close();
      },
    });
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async (_request, props) =>
      traceCachedResponseStart(
        new Response(stored, { headers: { "Content-Type": "text/html" } }),
        "HIT",
        props,
        "GET",
      ),
    );

    const response = await handleRequestStage(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      dispatch,
    );

    expect(dispatch).toHaveBeenCalledOnce();
    expect(response.headers.get("x-middleware")).toBe("1");
    expect(response.headers.get("x-config")).toBe("1");
    expect(response.body).toBe(stored);
    await expect(response.text()).resolves.toBe("stored");
  });

  // A Node multi-stage adapter can keep a `#fragment` sent on the request
  // line; Next.js never shows one to middleware or a page.
  it("drops a request-line fragment before middleware and dispatch", async () => {
    let middlewareUrl: string | undefined;
    mocks.runMiddleware.mockImplementation(async (...args: unknown[]) => {
      middlewareUrl = (args[0] as Request).url;
      return { continue: true };
    });
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => new Response("remote"));
    await handleRequestStage(
      new Request("https://example.com/page?q=1#planted"),
      undefined,
      undefined,
      dispatch,
    );

    expect(middlewareUrl).toBe("https://example.com/page?q=1");
    expect(dispatch.mock.calls[0]?.[0].url).toBe("https://example.com/page?q=1");
  });

  // Next.js keys a static page's response cache entry by its path, so every
  // host shares one entry. Response Store asks for a query-free identity and
  // Workers Cache a host-free one; a Pages identity keeps the query in both.
  it.each(["query-free", "host-free"] as const)(
    "names one origin for every host of a static page behind completed %s admission",
    async (responseStageCacheIdentity) => {
      setCdnCacheAdapter({
        buildResponseHeaders: ({ cacheControl }) => ({ "Cache-Control": cacheControl }),
        ownsBackgroundRevalidation: false,
        requiresCompletedResponseAdmission: true,
        responseStageCacheIdentity,
        async get() {
          return null;
        },
        async revalidateTag() {},
        async set() {},
      });
      const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => new Response("remote"));
      const dispatchFor = async (url: string) => {
        dispatch.mockClear();
        await handleRequestStage(new Request(url), undefined, undefined, dispatch);
        const [request, props, options] = dispatch.mock.calls[0]!;
        expect(request.url).toBe(url);
        expect(props).toMatchObject({ requestHost: new URL(url).host });
        return { props, options };
      };

      for (const dataKind of ["static", "none"]) {
        mocks.matchPageRoute.mockImplementation(() => ({
          route: { dataKind, isDynamic: false, pattern: "/page" },
        }));
        const identities = [];
        for (const url of [
          "https://tenant-a.example/page?tab=latest",
          "http://tenant-b.example:8080/page?tab=latest",
        ]) {
          const { props, options } = await dispatchFor(url);
          expect(props).toMatchObject({ sharedAcrossHosts: true });
          expect(options.cache).toBe("shared");
          expect(options.cacheIdentity!.regenerateFromDispatch).toBe(true);
          identities.push({
            method: options.cacheIdentity!.request.method,
            props: options.cacheIdentity!.props,
            url: options.cacheIdentity!.request.url,
          });
        }
        expect(identities[0]).toEqual(identities[1]);
        expect(identities[0]).toMatchObject({
          method: "GET",
          props: {
            requestHost: new URL(VINEXT_CACHE_IDENTITY_ORIGIN).host,
            sharedAcrossHosts: true,
          },
          url: `${VINEXT_CACHE_IDENTITY_ORIGIN}/page?tab=latest`,
        });
      }

      // vinext's Pages ISR key keeps a configured i18n domain, so the identity
      // names that domain without the request's port.
      mocks.i18n.domains = [{ defaultLocale: "fr", domain: "example.fr", http: true }];
      try {
        const { options } = await dispatchFor("https://example.fr:8443/page");
        expect(options.cacheIdentity!.request.url).toBe("http://example.fr/page");
        expect(options.cacheIdentity!.props).toMatchObject({ requestHost: "example.fr" });
      } finally {
        delete mocks.i18n.domains;
      }

      // A getServerSideProps page, or one whose getInitialProps runs, renders
      // per request and keeps the host in its key.
      for (const route of [
        { dataKind: "server", isDynamic: false, pattern: "/gssp" },
        { dataKind: "none", isDynamic: false, pattern: "/gip", runsInitialProps: true },
      ]) {
        mocks.matchPageRoute.mockImplementation(() => ({ route }));
        const { props, options } = await dispatchFor(`https://tenant-a.example${route.pattern}`);
        expect(props).toMatchObject({ sharedAcrossHosts: false });
        expect(options).toEqual({ cache: "shared" });
      }
    },
  );

  it("activates a derived cacheability context inside an outer Worker context", async () => {
    const outerContext: ExecutionContextLike = { waitUntil() {} };
    const state: RouteCacheabilityState = {
      captureDeadlineAt: Date.now() + 1_000,
      mode: "admit",
    };
    const derivedContext = cacheabilityContext(state);
    mocks.runMiddleware.mockImplementation(async () => {
      expect(getRequestExecutionContext()).toBe(derivedContext);
      return { continue: true };
    });
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => new Response("remote"));

    await runWithExecutionContext(outerContext, () =>
      handleRequestStage(
        new Request("https://example.com/page"),
        undefined,
        derivedContext,
        dispatch,
      ),
    );

    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("keeps single-stage cacheability classification outside the request pipeline", async () => {
    const outerContext: ExecutionContextLike = { waitUntil() {} };
    const derivedContext = cacheabilityContext({
      captureDeadlineAt: Date.now() + 1_000,
      mode: "admit",
    });
    mocks.runMiddleware.mockImplementation(async () => {
      expect(getRequestExecutionContext()).toBe(outerContext);
      return { continue: true };
    });

    await runWithExecutionContext(outerContext, () =>
      handleRequestStageLocally(
        new Request("https://example.com/page"),
        undefined,
        derivedContext,
        async () => new Response("local"),
      ),
    );
  });

  it("keeps multi-stage dispatch inside the Worker execution context", async () => {
    const ctx = { waitUntil: vi.fn() };
    let activeContext: ExecutionContextLike | null = null;
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => {
      activeContext = getRequestExecutionContext();
      return new Response("remote");
    });

    await handleRequestStage(new Request("https://example.com/page"), undefined, ctx, dispatch);

    expect(activeContext).toBe(ctx);
  });

  it("replays POST bodies across speculative miss and error-page dispatches", async () => {
    mocks.matchPageRoute.mockImplementationOnce(() => null);
    const bodies: string[] = [];
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async (stageRequest, props) => {
      bodies.push(await stageRequest.text());
      return new Response(
        props.kind === "pages-page" && props.renderOptions?.renderErrorPageOnMiss === false
          ? "miss"
          : "error page",
        { status: 404 },
      );
    });

    const response = await handleRequestStage(
      new Request("https://example.com/missing/nested", {
        body: "payload",
        method: "POST",
      }),
      undefined,
      undefined,
      dispatch,
    );

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("error page");
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(bodies).toEqual(["payload", "payload"]);
  });

  it("dispatches authenticated readiness through the response stage", async () => {
    // No Next.js test port applies: independently hosted response stages are
    // a vinext deployment contract.
    const dispatch = vi.fn<DispatchWorkerResponseStage>(
      async () =>
        new Response(null, {
          status: 204,
          headers: { "Cache-Control": "no-store", "X-Vinext-Prerender-Readiness": "1" },
        }),
    );
    const ctx = { waitUntil: vi.fn() };
    const response = await handleRequestStage(
      new Request("https://example.com/__vinext/prerender/readiness?attempt=one", {
        headers: {
          [VINEXT_EXPECTED_WORKER_VERSION_HEADER]: "version-a",
          [VINEXT_PRERENDER_SECRET_HEADER]: "prerender-secret",
        },
      }),
      undefined,
      ctx,
      dispatch,
    );

    expect(response.status).toBe(204);
    // Initialization starts before the request's execution-context scope, so
    // it needs the platform ctx to keep the request alive.
    expect(mocks.ensureInstrumentation).toHaveBeenCalledExactlyOnceWith(ctx);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.any(Request),
      {
        buildId: "request-build",
        cacheability: {
          policyHeaders: null,
          probeMode: null,
          resolvedRoutePathname: "/__vinext/prerender/readiness",
        },
        kind: "pages-prerender-discovery",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        stagedHeaders: null,
      },
      { cache: "bypass" },
    );
    const stageRequest = dispatch.mock.calls[0]?.[0];
    expect(stageRequest?.headers.get(VINEXT_EXPECTED_WORKER_VERSION_HEADER)).toBe("version-a");
    expect(stageRequest?.headers.get(VINEXT_PRERENDER_SECRET_HEADER)).toBeNull();
  });

  it("keeps pathname-eligible middleware outside shared-stage classification", async () => {
    mocks.runMiddleware.mockResolvedValue({ continue: true, pathnameEligible: true });
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => new Response("remote"));
    const state: RouteCacheabilityState = {
      captureDeadlineAt: Date.now() + 1_000,
      mode: "admit",
    };

    await runWithExecutionContext(cacheabilityContext(state), () =>
      handleRequestStage(new Request("https://example.com/page"), undefined, undefined, dispatch),
    );

    expect(dispatch.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
    expect(state.forcedDynamicReason).toBeUndefined();
  });

  // Issue #4702: deploy warming reads X-Vinext-Cache, and a response that
  // middleware answers never reaches the response stage's shared cache.
  it.each([
    [
      "a redirect",
      { continue: false, redirectStatus: 307, redirectUrl: "https://example.com/login" },
      307,
    ],
    ["its own response", { continue: false, response: new Response(null, { status: 403 }) }, 403],
    [
      "an immutable Response.redirect()",
      { continue: false, response: Response.redirect("https://example.com/login", 307) },
      307,
    ],
  ] satisfies Array<[string, MiddlewareResult, number]>)(
    "labels %s that middleware answers itself BYPASS",
    async (_name, result, status) => {
      mocks.runMiddleware.mockResolvedValue({ ...result, pathnameEligible: true });
      const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => new Response("unused"));

      const response = await handleRequestStage(
        new Request("https://example.com/page"),
        undefined,
        undefined,
        dispatch,
      );

      expect(dispatch).not.toHaveBeenCalled();
      expect(response.status).toBe(status);
      expect(response.headers.get("X-Vinext-Cache")).toBe("BYPASS");
    },
  );

  // A Route Handler warm request sends Accept: */*, so only this label can
  // stamp the build identity deploy warming checks first.
  it("stamps the build identity on a middleware answer for any representation", async () => {
    setCdnCacheAdapter(
      new (class extends DefaultCdnCacheAdapter {
        override buildResponseIdentityHeaders() {
          return { "X-Vinext-Build-Id": "build-a" };
        }
      })(),
    );
    mocks.runMiddleware.mockResolvedValue({
      continue: false,
      pathnameEligible: true,
      response: Response.redirect("https://example.com/login", 307),
    });

    const response = await handleRequestStage(
      new Request("https://example.com/api/dashboard", { headers: { Accept: "*/*" } }),
      undefined,
      undefined,
      vi.fn<DispatchWorkerResponseStage>(async () => new Response("unused")),
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("X-Vinext-Cache")).toBe("BYPASS");
    expect(response.headers.get("X-Vinext-Build-Id")).toBe("build-a");
  });

  it("rebuilds an immutable middleware answer from the response itself", () => {
    const original = Response.redirect("https://example.com/login", 307);
    // Workerd copies cf, webSocket and encodeBody only from a Response init.
    const inits: unknown[] = [];
    const NativeResponse = Response;
    vi.stubGlobal(
      "Response",
      class extends NativeResponse {
        constructor(body?: BodyInit | null, init?: ResponseInit) {
          inits.push(init);
          super(body, init);
        }
      },
    );

    try {
      const labelled = withRequestStageBypassCacheState(original);

      expect(inits).toHaveLength(1);
      expect(inits[0]).toBe(original);
      expect(labelled.status).toBe(307);
      expect(labelled.headers.get("Location")).toBe("https://example.com/login");
      expect(labelled.headers.get("X-Vinext-Cache")).toBe("BYPASS");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("labels a middleware external rewrite BYPASS", async () => {
    mocks.runMiddleware.mockResolvedValue({
      continue: true,
      pathnameEligible: true,
      rewriteUrl: "https://upstream.example/page",
    });
    const upstream = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("upstream", {
        headers: {
          "Cache-Control": "max-age=60",
          // Another deployment's cache status and RSC identity.
          "CF-Cache-Status": "HIT",
          "X-Vinext-RSC-Build-Id": "upstream-rsc-build",
        },
      }),
    );
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => new Response("unused"));

    try {
      const response = await handleRequestStage(
        new Request("https://example.com/page"),
        undefined,
        undefined,
        dispatch,
      );

      expect(upstream).toHaveBeenCalledOnce();
      expect(dispatch).not.toHaveBeenCalled();
      expect(await response.text()).toBe("upstream");
      expect(response.headers.get("X-Vinext-Cache")).toBe("BYPASS");
      expect(response.headers.get("CF-Cache-Status")).toBeNull();
      expect(response.headers.get("X-Vinext-RSC-Build-Id")).toBeNull();
    } finally {
      upstream.mockRestore();
    }
  });

  // Issue #4705: a next.config redirect also answers in the request stage.
  it("labels a next.config redirect BYPASS only in the staged request stage", async () => {
    // The i18n config's default locale prefixes config sources.
    mocks.configRedirects.push({ source: "/en/page", destination: "/login", permanent: false });
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => new Response("unused"));

    const staged = await handleRequestStage(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      dispatch,
    );
    expect(dispatch).not.toHaveBeenCalled();
    expect(staged.status).toBe(307);
    expect(staged.headers.get("Location")).toBe("/login");
    expect(staged.headers.get("X-Vinext-Cache")).toBe("BYPASS");

    const local = await handleRequestStageLocally(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      vi.fn(async () => new Response("unused")),
    );
    expect(local.status).toBe(307);
    expect(local.headers.get("X-Vinext-Cache")).toBeNull();
  });

  // Issue #5577: the root locale redirect depends on request headers and the
  // cookie, so it must answer before the shared response stage can replay a
  // cached default-locale root page.
  it("answers the root locale redirect before consulting the shared response stage", async () => {
    const stored = new Map<string, string>();
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async (request) => {
      const pathname = new URL(request.url).pathname;
      let body = stored.get(pathname);
      if (body === undefined) {
        body = "default locale root";
        stored.set(pathname, body);
      }
      return new Response(body, { status: 200 });
    });

    const plain = await handleRequestStage(
      new Request("https://example.com/"),
      undefined,
      undefined,
      dispatch,
    );
    expect(plain.status).toBe(200);
    await expect(plain.text()).resolves.toBe("default locale root");
    expect(dispatch).toHaveBeenCalledTimes(1);

    const localeHints: Array<Record<string, string>> = [
      { "accept-language": "fr-FR,fr;q=0.9,en;q=0.8" },
      { cookie: "NEXT_LOCALE=fr" },
    ];
    for (const headers of localeHints) {
      const redirected = await handleRequestStage(
        new Request("https://example.com/", { headers }),
        undefined,
        undefined,
        dispatch,
      );
      expect(redirected.status).toBe(307);
      expect(redirected.headers.get("location")).toBe("/fr");
      expect(redirected.headers.get("x-vinext-cache")).toBe("BYPASS");
    }

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(mocks.runMiddleware).toHaveBeenCalledTimes(1);
  });

  // Issue #4705: each phase's external rewrite proxies in the request stage.
  it.each(["beforeFiles", "afterFiles", "fallback"] as const)(
    "labels a next.config %s external rewrite BYPASS",
    async (phase) => {
      // afterFiles and fallback rules only apply to a path no page matches.
      if (phase !== "beforeFiles") mocks.matchPageRoute.mockReturnValue(null);
      mocks.configRewrites[phase].push({
        source: "/en/page",
        destination: "https://upstream.example/page",
      });
      const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(
        async () =>
          new Response("upstream", {
            headers: {
              // Another deployment's cache status and RSC identity.
              "CF-Cache-Status": "HIT",
              "X-Vinext-RSC-Build-Id": "upstream-rsc-build",
            },
          }),
      );
      // A fallback rule applies once the response stage renders a miss.
      const miss = () => new Response("missing", { status: 404 });
      const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => miss());

      try {
        const response = await handleRequestStage(
          new Request("https://example.com/page"),
          undefined,
          undefined,
          dispatch,
        );

        expect(upstream).toHaveBeenCalledOnce();
        expect(dispatch).toHaveBeenCalledTimes(phase === "fallback" ? 1 : 0);
        expect(await response.text()).toBe("upstream");
        expect(response.headers.get("X-Vinext-Cache")).toBe("BYPASS");
        expect(response.headers.get("CF-Cache-Status")).toBeNull();
        expect(response.headers.get("X-Vinext-RSC-Build-Id")).toBeNull();

        const local = await handleRequestStageLocally(
          new Request("https://example.com/page"),
          undefined,
          undefined,
          vi.fn(async () => miss()),
        );
        expect(await local.text()).toBe("upstream");
        expect(local.headers.get("X-Vinext-Cache")).toBeNull();
        expect(local.headers.get("CF-Cache-Status")).toBe("HIT");
      } finally {
        upstream.mockRestore();
      }
    },
  );

  it("leaves the cache status of a page middleware lets through to the response stage", async () => {
    mocks.runMiddleware.mockResolvedValue({ continue: true, pathnameEligible: true });
    const dispatch = vi.fn<DispatchWorkerResponseStage>(
      async () => new Response("remote", { headers: { "X-Vinext-Cache": "MISS" } }),
    );

    const response = await handleRequestStage(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      dispatch,
    );

    expect(dispatch).toHaveBeenCalledOnce();
    expect(response.headers.get("X-Vinext-Cache")).toBe("MISS");
  });

  it("sends no cache status on a middleware redirect from the single-entry Worker", async () => {
    mocks.runMiddleware.mockResolvedValue({
      continue: false,
      pathnameEligible: true,
      redirectStatus: 307,
      redirectUrl: "https://example.com/login",
    });

    const response = await handleRequestStageLocally(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      mocks.renderResponse,
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("X-Vinext-Cache")).toBeNull();
  });

  it("classifies a terminal middleware probe without dispatching the response stage", async () => {
    mocks.runMiddleware.mockResolvedValue({
      continue: false,
      pathnameEligible: true,
      redirectStatus: 307,
      redirectUrl: "https://example.com/login",
    });
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => new Response("unused"));
    const response = await handleRequestStage(
      new Request("https://example.com/page?__vinext_cacheability_probe=one", {
        headers: {
          [VINEXT_CACHEABILITY_PROBE_HEADER]: "1",
          [VINEXT_CACHEABILITY_PROBE_ROUTE_HEADER]: serializeWorkerCacheabilityProbeRoute({
            kind: "pages-page",
            pattern: "/page",
          }),
          [VINEXT_PRERENDER_SECRET_HEADER]: "prerender-secret",
        },
      }),
      undefined,
      undefined,
      dispatch,
    );

    expect(dispatch).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      kind: "pages-page",
      pattern: "/page",
      scope: "identity",
      state: "dynamic",
      status: 307,
      version: 1,
    });
  });

  it.each(["/page", "/api/hello"])(
    "bypasses shared %s rendering when middleware changes downstream request headers",
    async (pathname) => {
      // Ported from Next.js:
      // test/e2e/middleware-request-header-overrides/test/index.test.ts
      // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-request-header-overrides/test/index.test.ts
      mocks.runMiddleware.mockResolvedValue({
        continue: true,
        responseHeaders: new Headers({
          "x-middleware-override-headers": "x-visitor",
          "x-middleware-request-x-visitor": "visitor-a",
        }),
      });
      const dispatch = vi.fn<DispatchWorkerResponseStage>(async (request) =>
        Response.json({ visitor: request.headers.get("x-visitor") }),
      );

      const response = await handleRequestStage(
        new Request(`https://example.com${pathname}`),
        undefined,
        undefined,
        dispatch,
      );

      expect(dispatch.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
      await expect(response.json()).resolves.toEqual({ visitor: "visitor-a" });
    },
  );

  it.each(["/page", "/api/hello"])(
    "keeps shared %s rendering when middleware response headers reach the request",
    async (pathname) => {
      // Next.js copies ordinary middleware response headers onto the request,
      // replacing the client's. Like client headers, they keep the shared stage.
      const responseHeaders = new Headers({ "x-viewer-role": "visitor" });
      responseHeaders.append("set-cookie", "a=1; Path=/");
      responseHeaders.append("set-cookie", "b=2; Path=/");
      mocks.runMiddleware.mockResolvedValue({ continue: true, responseHeaders });
      const dispatch = vi.fn<DispatchWorkerResponseStage>(async (request) =>
        Response.json({
          role: request.headers.get("x-viewer-role"),
          cookies: request.headers.getSetCookie(),
        }),
      );

      const response = await handleRequestStage(
        new Request(`https://example.com${pathname}`, { headers: { "x-viewer-role": "staff" } }),
        undefined,
        undefined,
        dispatch,
      );

      expect(dispatch.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
      await expect(response.json()).resolves.toEqual({
        role: "visitor",
        cookies: ["a=1; Path=/", "b=2; Path=/"],
      });
    },
  );

  it("keeps shared rendering when middleware and next.config both set Vary", async () => {
    // Staged headers combine both Vary values; only middleware's reaches the request.
    mocks.runMiddleware.mockResolvedValue({
      continue: true,
      responseHeaders: new Headers({ Vary: "Accept-Language" }),
    });
    mocks.configHeaders.push({
      source: "/en/page",
      headers: [{ key: "Vary", value: "x-visitor" }],
    });
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async (request) =>
      Response.json({ vary: request.headers.get("vary") }),
    );

    const response = await handleRequestStage(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      dispatch,
    );

    expect(dispatch.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
    await expect(response.json()).resolves.toEqual({ vary: "Accept-Language" });
  });

  it("dispatches a preview request through the non-shared response stage", async () => {
    const request = new Request("https://example.com/page", {
      headers: { Cookie: "__prerender_bypass=preview" },
    });
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => new Response("remote"));

    const response = await handleRequestStage(request, undefined, undefined, dispatch);

    await expect(response.text()).resolves.toBe("remote");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.any(Request),
      {
        buildId: "request-build",
        cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/page" },
        kind: "pages-page",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        renderOptions: null,
        resolvedUrl: "/page",
        sharedAcrossHosts: false,
        stagedHeaders: [],
      },
      { cache: "bypass" },
    );
    expect(mocks.renderResponse).not.toHaveBeenCalled();
  });

  it("authenticates probes before filtering and bypasses the shared transport", async () => {
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => new Response("probe"));
    const response = await handleRequestStage(
      new Request("https://example.com/page?__vinext_cacheability_probe=retry", {
        headers: {
          "X-Vinext-Cacheability-Probe": "1",
          "X-Vinext-Prerender-Secret": "prerender-secret",
        },
      }),
      undefined,
      undefined,
      dispatch,
    );

    await expect(response.text()).resolves.toBe("probe");
    expect(dispatch).toHaveBeenCalledOnce();
    const [request, props, options] = dispatch.mock.calls[0]!;
    expect(new URL(request.url).searchParams.has("__vinext_cacheability_probe")).toBe(false);
    expect(request.headers.has("X-Vinext-Cacheability-Probe")).toBe(false);
    expect(request.headers.has("X-Vinext-Prerender-Secret")).toBe(false);
    expect(props.cacheability).toMatchObject({
      policyHeaders: null,
      probeMode: "probe",
      resolvedRoutePathname: "/page",
    });
    expect(options).toEqual({ cache: "bypass" });
  });

  // Workers Cache warms what a probe finds cacheable. A probe renders as the
  // shared dispatch, so a page whose shared entry refuses a request-time
  // getInitialProps is classified as uncacheable rather than warmed forever.
  it("marks a probe of a page shared across hosts as the shared dispatch would be", async () => {
    setCdnCacheAdapter({
      buildResponseHeaders: ({ cacheControl }) => ({ "Cache-Control": cacheControl }),
      ownsBackgroundRevalidation: false,
      requiresCompletedResponseAdmission: true,
      responseStageCacheIdentity: "host-free",
      async get() {
        return null;
      },
      async revalidateTag() {},
      async set() {},
    });
    mocks.matchPageRoute.mockImplementation(() => ({
      route: { dataKind: "none", isDynamic: false, pattern: "/page" },
    }));
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => new Response("probe"));
    await handleRequestStage(
      new Request("https://example.com/page?__vinext_cacheability_probe=retry", {
        headers: {
          "X-Vinext-Cacheability-Probe": "1",
          "X-Vinext-Prerender-Secret": "prerender-secret",
        },
      }),
      undefined,
      undefined,
      dispatch,
    );

    const [, props, options] = dispatch.mock.calls[0]!;
    expect(props).toMatchObject({
      cacheability: { probeMode: "probe" },
      sharedAcrossHosts: true,
    });
    expect(options).toEqual({ cache: "bypass" });
  });

  it("transports matched positive config cache policy using the i18n match path", async () => {
    setCdnCacheAdapter({
      buildResponseHeaders: ({ cacheControl }) => ({ "Cache-Control": cacheControl }),
      ownsBackgroundRevalidation: false,
      responsePolicy: {
        isHeader: (name) => name.toLowerCase() === "cdn-cache-control",
        readCacheControl: (headers) =>
          headers.get("CDN-Cache-Control") ?? headers.get("Cache-Control"),
        hasExplicitNonCacheablePolicy: () => false,
      },
      async get() {
        return null;
      },
      async revalidateTag() {},
      async set() {},
    });
    mocks.configHeaders.push(
      {
        source: "/en/gssp",
        headers: [
          { key: "Cache-Control", value: "public, s-maxage=60" },
          { key: "Vary", value: "x-visitor" },
        ],
      },
      {
        source: "/en/gssp",
        has: [{ type: "cookie", key: "preview", value: "1" }],
        headers: [
          { key: "CDN-Cache-Control", value: "public, s-maxage=120" },
          { key: "x-config-variant", value: "preview" },
        ],
      },
    );
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => new Response("page"));

    const state: RouteCacheabilityState = {
      captureDeadlineAt: Date.now() + 1_000,
      mode: "admit",
    };
    await runWithExecutionContext(cacheabilityContext(state), () =>
      handleRequestStage(
        new Request("https://example.com/gssp", { headers: { Cookie: "preview=1" } }),
        undefined,
        undefined,
        dispatch,
      ),
    );

    expect(dispatch.mock.calls[0]?.[1].cacheability.policyHeaders).toEqual([
      ["Cache-Control", "public, s-maxage=60"],
      ["CDN-Cache-Control", "public, s-maxage=120"],
      ["Vary", "x-visitor"],
    ]);
    expect(new Headers(dispatch.mock.calls[0]?.[1].stagedHeaders ?? [])).toEqual(
      new Headers({
        "Cache-Control": "public, s-maxage=60",
        "CDN-Cache-Control": "public, s-maxage=120",
        Vary: "x-visitor",
        "x-config-variant": "preview",
      }),
    );
    expect(state.forcedDynamicReason).toBeUndefined();
  });

  it("keeps static-page Vary and Link composition outside the shared artifact", async () => {
    mocks.runMiddleware.mockResolvedValue({
      continue: true,
      responseHeaders: new Headers({
        Link: '</middleware.css>; rel="preload"; as="style"',
        Vary: "x-visitor",
      }),
    });
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () =>
      Promise.resolve(
        new Response("page", {
          headers: {
            Link: '</framework.woff2>; rel="preload"; as="font"',
            Vary: "RSC, Next-Router-State-Tree",
          },
        }),
      ),
    );

    const response = await handleRequestStage(
      new Request("https://example.com/page", { headers: { "x-visitor": "one" } }),
      undefined,
      undefined,
      dispatch,
    );

    expect(dispatch.mock.calls[0]?.[1].cacheability.policyHeaders).toBeNull();
    expect(dispatch.mock.calls[0]?.[1].stagedHeaders).toBeNull();
    expect(dispatch.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
    expect(response.headers.get("Vary")).toBe("x-visitor, RSC, Next-Router-State-Tree");
    expect(response.headers.get("Link")).toBe(
      '</middleware.css>; rel="preload"; as="style", </framework.woff2>; rel="preload"; as="font"',
    );
  });

  it("classifies a render past a rejecting fallback: false page by the route it renders", async () => {
    mocks.matchPageRoute.mockImplementation((_url, _request, excluded) =>
      excluded?.has("/[slug]")
        ? { route: { dataKind: "server", isDynamic: true, pattern: "/[[...path]]" } }
        : { route: { dataKind: "static", isDynamic: true, pattern: "/[slug]" } },
    );
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async (_request, props) => {
      const rejected = props.kind === "pages-page" && !props.renderOptions?.noFallbackRoutes;
      return new Response(rejected ? "rejected" : "catch-all", {
        status: rejected ? 404 : 200,
        headers: rejected ? { "x-vinext-pages-no-fallback": encodeURIComponent("/[slug]") } : {},
      });
    });

    const response = await handleRequestStage(
      new Request("https://example.com/unlisted"),
      undefined,
      undefined,
      dispatch,
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("catch-all");
    expect(response.headers.has("x-vinext-pages-no-fallback")).toBe(false);
    expect(dispatch).toHaveBeenCalledTimes(2);
    const [first, second] = dispatch.mock.calls.map((call) => call[1]);
    if (first?.kind !== "pages-page" || second?.kind !== "pages-page") {
      throw new Error("expected page dispatches");
    }
    expect(first.renderOptions).toEqual({ reportNoFallback: true });
    expect(first.stagedHeaders).toBeNull();
    expect(second.renderOptions).toEqual({
      noFallbackRoutes: ["/[slug]"],
      reportNoFallback: true,
    });
    // The getServerSideProps catch-all keeps its request headers in the stage.
    expect(second.stagedHeaders).not.toBeNull();
  });

  it("hands the request body to the page that answers past a rejecting page", async () => {
    mocks.matchPageRoute.mockImplementation((_url, _request, excluded) =>
      excluded?.has("/[slug]")
        ? { route: { dataKind: "server", isDynamic: true, pattern: "/[[...path]]" } }
        : { route: { dataKind: "static", isDynamic: true, pattern: "/[slug]" } },
    );
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async (request, props) => {
      // A remote transport reads the body while sending each render.
      const body = await request.text();
      const rejected = props.kind === "pages-page" && !props.renderOptions?.noFallbackRoutes;
      return rejected
        ? new Response(null, {
            status: 404,
            headers: { "x-vinext-pages-no-fallback": encodeURIComponent("/[slug]") },
          })
        : new Response(`catch-all: ${body}`);
    });

    const response = await handleRequestStage(
      new Request("https://example.com/unlisted", { body: "payload", method: "POST" }),
      undefined,
      undefined,
      dispatch,
    );

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("catch-all: payload");
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("releases a copied body the rejecting dispatch leaves unread", async () => {
    mocks.matchPageRoute.mockImplementation((_url, _request, excluded) =>
      excluded?.has("/[slug]")
        ? { route: { dataKind: "server", isDynamic: true, pattern: "/[[...path]]" } }
        : { route: { dataKind: "static", isDynamic: true, pattern: "/[slug]" } },
    );
    const unread: Request[] = [];
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async (request, props) => {
      if (props.kind === "pages-page" && !props.renderOptions?.noFallbackRoutes) {
        // Answers without reading the body, as a cache hit does.
        unread.push(request);
        return new Response(null, {
          status: 404,
          headers: { "x-vinext-pages-no-fallback": encodeURIComponent("/[slug]") },
        });
      }
      return new Response(`catch-all: ${await request.text()}`);
    });

    const response = await handleRequestStage(
      new Request("https://example.com/unlisted", { body: "payload", method: "POST" }),
      undefined,
      undefined,
      dispatch,
    );

    await expect(response.text()).resolves.toBe("catch-all: payload");
    expect(unread).toHaveLength(1);
    await expect(unread[0]!.body?.getReader().read()).resolves.toEqual({
      done: true,
      value: undefined,
    });
  });

  it("releases the retained request body once a page that may reject answers", async () => {
    mocks.matchPageRoute.mockImplementation(() => ({
      route: { dataKind: "static", isDynamic: true, pattern: "/[slug]" },
    }));
    const dispatch = vi.fn<DispatchWorkerResponseStage>(
      async (request) => new Response(`slug: ${await request.text()}`),
    );
    const cancel = vi.spyOn(ReadableStream.prototype, "cancel");

    try {
      const response = await handleRequestStage(
        new Request("https://example.com/listed", { body: "payload", method: "POST" }),
        undefined,
        undefined,
        dispatch,
      );

      await expect(response.text()).resolves.toBe("slug: payload");
      // The page read its copy; the retained source branch is cancelled.
      expect(cancel).toHaveBeenCalled();
    } finally {
      cancel.mockRestore();
    }
  });

  it("classifies a probe that resumes past a rejecting page to an external rewrite", async () => {
    // The rejection is internal transport, so routing that then ends in this
    // stage still answers the probe with its envelope.
    mocks.matchPageRoute.mockImplementation((_url, _request, excluded) =>
      excluded?.has("/[slug]")
        ? null
        : { route: { dataKind: "static", isDynamic: true, pattern: "/[slug]" } },
    );
    mocks.configRewrites.fallback.push({
      source: "/en/unlisted",
      destination: "https://upstream.example/unlisted",
    });
    const upstream = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("upstream"));
    const dispatch = vi.fn<DispatchWorkerResponseStage>(
      async () =>
        new Response(null, {
          status: 404,
          headers: { "x-vinext-pages-no-fallback": encodeURIComponent("/[slug]") },
        }),
    );

    try {
      const response = await handleRequestStage(
        new Request("https://example.com/unlisted?__vinext_cacheability_probe=one", {
          headers: {
            [VINEXT_CACHEABILITY_PROBE_HEADER]: "1",
            [VINEXT_CACHEABILITY_PROBE_ROUTE_HEADER]: serializeWorkerCacheabilityProbeRoute({
              kind: "pages-page",
              pattern: "/[slug]",
            }),
            [VINEXT_PRERENDER_SECRET_HEADER]: "prerender-secret",
          },
        }),
        undefined,
        undefined,
        dispatch,
      );

      expect(dispatch).toHaveBeenCalledOnce();
      expect(upstream).toHaveBeenCalledOnce();
      await expect(response.json()).resolves.toMatchObject({
        scope: "identity",
        state: "dynamic",
        status: 200,
        version: 1,
      });
    } finally {
      upstream.mockRestore();
    }
  });

  it("keeps the rejecting page's policy off an external rewrite routing resumes to", async () => {
    // proxyConfigRewrite() sends the upstream without the staged config
    // headers; the rejection must not carry them in through the shared policy.
    mocks.matchPageRoute.mockImplementation((_url, _request, excluded) =>
      excluded?.has("/[slug]")
        ? null
        : { route: { dataKind: "static", isDynamic: true, pattern: "/[slug]" } },
    );
    mocks.configHeaders.push({
      source: "/en/unlisted",
      headers: [{ key: "Cache-Control", value: "private, no-store" }],
    });
    mocks.configRewrites.fallback.push({
      source: "/en/unlisted",
      destination: "https://upstream.example/unlisted",
    });
    const upstream = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        async () =>
          new Response("upstream", { headers: { "Cache-Control": "public, max-age=300" } }),
      );
    const dispatch = vi.fn<DispatchWorkerResponseStage>(
      async () =>
        new Response(null, {
          status: 404,
          headers: { "x-vinext-pages-no-fallback": encodeURIComponent("/[slug]") },
        }),
    );

    try {
      const response = await handleRequestStage(
        new Request("https://example.com/unlisted"),
        undefined,
        undefined,
        dispatch,
      );

      expect(dispatch.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
      expect(upstream).toHaveBeenCalledOnce();
      await expect(response.text()).resolves.toBe("upstream");
      expect(response.headers.get("cache-control")).toBe("public, max-age=300");
    } finally {
      upstream.mockRestore();
    }
  });

  it("drops a policy an earlier render captured once a page rejects the path", async () => {
    // A route miss renders 404 and captures the config policy, a fallback
    // rewrite reaches a rejecting page, and routing resumes to an external
    // rewrite, which proxyConfigRewrite() sends without the staged config
    // headers.
    mocks.matchPageRoute.mockImplementation((url, _request, excluded) => {
      if (String(url).includes("second")) {
        return excluded?.has("/[slug]")
          ? null
          : { route: { dataKind: "static", isDynamic: true, pattern: "/[slug]" } };
      }
      return null;
    });
    mocks.configHeaders.push({
      source: "/en/unlisted",
      headers: [{ key: "Cache-Control", value: "private, no-store" }],
    });
    mocks.configRewrites.fallback.push(
      { source: "/en/unlisted", destination: "/second" },
      { source: "/:path*", destination: "https://upstream.example/unlisted" },
    );
    const upstream = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        async () =>
          new Response("upstream", { headers: { "Cache-Control": "public, max-age=300" } }),
      );
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async (_request, props) =>
      props.kind === "pages-page" && String(props.resolvedUrl).includes("second")
        ? new Response(null, {
            status: 404,
            headers: { "x-vinext-pages-no-fallback": encodeURIComponent("/[slug]") },
          })
        : new Response("missing", { status: 404 }),
    );

    try {
      const response = await handleRequestStage(
        new Request("https://example.com/unlisted"),
        undefined,
        undefined,
        dispatch,
      );

      expect(dispatch).toHaveBeenCalledTimes(2);
      expect(upstream).toHaveBeenCalledOnce();
      await expect(response.text()).resolves.toBe("upstream");
      expect(response.headers.get("cache-control")).toBe("public, max-age=300");
    } finally {
      upstream.mockRestore();
    }
  });

  it("applies an outer private browser policy without changing shared Pages storage", async () => {
    const adapter: CdnCacheAdapter = {
      ownsBackgroundRevalidation: false,
      responsePolicy: {
        isHeader: (name) => name.toLowerCase() === "cdn-cache-control",
        readCacheControl: (headers) =>
          headers.get("CDN-Cache-Control") ?? headers.get("Cache-Control"),
        hasExplicitNonCacheablePolicy: () => false,
      },
      buildResponseHeaders({ cacheControl }) {
        return {
          "Cache-Control": cacheControl,
          "CDN-Cache-Control": null,
        };
      },
      async get() {
        return null;
      },
      async revalidateTag() {},
      async set() {},
    };
    setCdnCacheAdapter(adapter);
    mocks.configHeaders.push({
      source: "/en/page",
      headers: [{ key: "Cache-Control", value: "private, no-store" }],
    });
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () =>
      Promise.resolve(
        new Response("cached page", {
          headers: {
            "Cache-Control": "public, max-age=0, must-revalidate",
            "CDN-Cache-Control": "public, max-age=60",
          },
        }),
      ),
    );

    const response = await handleRequestStage(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      dispatch,
    );

    expect(dispatch.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("cdn-cache-control")).toBe("public, max-age=60");
    await expect(response.text()).resolves.toBe("cached page");
  });

  // Next.js applies middleware/config response headers before rendering, and
  // its Pages sender only generates Cache-Control when one is not already set.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/send-payload.ts
  it("preserves a positive middleware cache policy outside a shared static artifact", async () => {
    mocks.runMiddleware.mockResolvedValue({
      continue: true,
      responseHeaders: new Headers({ "Cache-Control": "public, s-maxage=45" }),
    });
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () =>
      Promise.resolve(
        new Response("cached page", {
          headers: { "Cache-Control": "public, max-age=0, must-revalidate" },
        }),
      ),
    );

    const response = await handleRequestStage(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      dispatch,
    );

    expect(dispatch.mock.calls[0]?.[1].stagedHeaders).toBeNull();
    expect(dispatch.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=45");
  });

  // Next.js installs custom-route headers before invoking Pages handlers, so
  // getServerSideProps remains authoritative when it writes the same header.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/router-server.ts
  it("lets getServerSideProps override an earlier private config policy", async () => {
    mocks.configHeaders.push({
      source: "/en/gssp",
      headers: [{ key: "Cache-Control", value: "private, no-store" }],
    });
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () =>
      Promise.resolve(
        new Response("gssp", {
          headers: { "Cache-Control": "public, s-maxage=30" },
        }),
      ),
    );

    const response = await handleRequestStage(
      new Request("https://example.com/gssp"),
      undefined,
      undefined,
      dispatch,
    );

    expect(dispatch.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=30");
  });

  it.each([
    ["private, no-store", "public, s-maxage=30"],
    ["public, s-maxage=60", "private, no-store"],
  ])(
    "lets getInitialProps replace config policy %s with %s",
    async (configPolicy, renderedPolicy) => {
      // Next.js applies custom-route headers before Pages rendering, so page
      // and _app getInitialProps response writes remain authoritative.
      // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/router-server.ts
      mocks.matchPageRoute.mockReturnValue({
        route: { dataKind: "none", isDynamic: false, pattern: "/gip" },
      });
      mocks.configHeaders.push({
        source: "/en/gip",
        headers: [{ key: "Cache-Control", value: configPolicy }],
      });
      const dispatch = vi.fn<DispatchWorkerResponseStage>(async () =>
        Promise.resolve(
          new Response("gip", {
            headers: {
              "Cache-Control": renderedPolicy,
              [PAGES_RESPONSE_STAGE_POLICY_OWNER_HEADER]: "request-time",
            },
          }),
        ),
      );

      const response = await handleRequestStage(
        new Request("https://example.com/gip"),
        undefined,
        undefined,
        dispatch,
      );

      expect(dispatch.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
      expect(response.headers.get("Cache-Control")).toBe(renderedPolicy);
      expect(response.headers.has(PAGES_RESPONSE_STAGE_POLICY_OWNER_HEADER)).toBe(false);
    },
  );

  it("dispatches authenticated revalidation through the uncached response stage", async () => {
    mocks.authorizeOnDemandRevalidate.mockImplementation((value) => value === "build-secret");
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () =>
      Promise.resolve(
        new Response(null, {
          headers: { [PAGES_RESPONSE_STAGE_POLICY_OWNER_HEADER]: "static" },
        }),
      ),
    );

    const response = await handleRequestStage(
      new Request("https://example.com/page", {
        headers: {
          "x-prerender-revalidate": "build-secret",
          "x-prerender-revalidate-if-generated": "1",
        },
        method: "HEAD",
      }),
      undefined,
      undefined,
      dispatch,
    );

    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0]?.[0].method).toBe("HEAD");
    expect(dispatch.mock.calls[0]?.[0].headers.get("x-prerender-revalidate-if-generated")).toBe(
      "1",
    );
    expect(response.headers.has(PAGES_RESPONSE_STAGE_POLICY_OWNER_HEADER)).toBe(false);
    expect(dispatch.mock.calls[0]?.[1]).toMatchObject({
      kind: "pages-page",
      stagedHeaders: [],
    });
    expect(dispatch.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
  });

  it("preserves shared Pages HEAD request semantics and strips the body", async () => {
    const dispatch = vi.fn<DispatchWorkerResponseStage>(
      async () => new Response("cached-html", { headers: { "x-generation": "one" } }),
    );

    const response = await handleRequestStage(
      new Request("https://example.com/page", { method: "HEAD" }),
      undefined,
      undefined,
      dispatch,
    );

    expect(dispatch.mock.calls[0]?.[0].method).toBe("HEAD");
    expect(dispatch.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
    expect(response.headers.get("x-generation")).toBe("one");
    expect(response.body).toBeNull();
  });

  it("preserves request-stage URL normalization for data requests", async () => {
    mocks.normalizeDataRequest.mockImplementation((request: Request) => {
      const url = new URL(request.url);
      url.pathname = "/page";
      return {
        isDataReq: true,
        normalizedPathname: "/page",
        notFoundResponse: null,
        request: new Request(url, request),
      };
    });
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => new Response("data"));

    await handleRequestStage(
      new Request("https://example.com/_next/data/request-build/page.json?from=data"),
      undefined,
      undefined,
      dispatch,
    );

    expect(new URL(dispatch.mock.calls[0]![0].url).pathname).toBe("/page");
    expect(dispatch.mock.calls[0]?.[1]).toMatchObject({
      cacheability: { representation: "pages-data" },
      renderOptions: { isDataReq: true },
      resolvedUrl: "/page?from=data",
    });
    expect(dispatch.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
  });

  // A /404 page without data methods answers its `_next/data` URL with 404,
  // but 200 to an RSC request (Next.js base-server.ts `!isRSCRequest`). The
  // shared response-stage key holds the URL and stage props, not the `RSC`
  // header, so the stage props carry the RSC classification of a data request.
  it.each([
    ["an RSC request first", [true, false]],
    ["a plain request first", [false, true]],
  ])(
    "keeps a /404 data request's RSC classification apart in the shared stage (%s)",
    async (_name, order) => {
      mocks.matchPageRoute.mockImplementation(() => ({
        route: { dataKind: "static", isDynamic: false, pattern: "/404" },
      }));
      mocks.normalizeDataRequest.mockImplementation((request: Request) => {
        const url = new URL(request.url);
        url.pathname = "/404";
        return {
          isDataReq: true,
          normalizedPathname: "/404",
          notFoundResponse: null,
          request: new Request(url, request),
        };
      });
      const stored = new Map<string, number>();
      const dispatch = vi.fn<DispatchWorkerResponseStage>(async (request, props, options) => {
        expect(options.cache).toBe("shared");
        const key = `${request.method} ${request.url} ${JSON.stringify(props)}`;
        let status = stored.get(key);
        if (status === undefined) {
          // The page handler's classification of this render.
          const renderOptions = props.kind === "pages-page" ? props.renderOptions : null;
          const isRsc = renderOptions?.isRscRequest ?? request.headers.get("rsc") === "1";
          status = isRsc ? 200 : 404;
          stored.set(key, status);
        }
        return new Response('{"pageProps":{}}', {
          status,
          headers: { "content-type": "application/json" },
        });
      });

      for (const isRsc of order) {
        const response = await handleRequestStage(
          new Request("https://example.com/_next/data/request-build/404.json", {
            headers: isRsc ? { rsc: "1" } : {},
          }),
          undefined,
          undefined,
          dispatch,
        );
        expect(response.status).toBe(isRsc ? 200 : 404);
      }
      expect(stored.size).toBe(2);
    },
  );

  // Ported from Next.js: test/e2e/getserversideprops/test/index.test.ts
  // ("should have original req.url for /_next/data request")
  // https://github.com/vercel/next.js/blob/canary/test/e2e/getserversideprops/test/index.test.ts
  it("transports the pre-normalization URL as req.url for data requests", async () => {
    mocks.normalizeDataRequest.mockImplementation((request: Request) => {
      const url = new URL(request.url);
      url.pathname = "/page";
      return {
        isDataReq: true,
        normalizedPathname: "/page",
        notFoundResponse: null,
        request: new Request(url, request),
      };
    });
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => new Response("data"));

    await handleRequestStage(
      new Request("https://example.com/_next/data/request-build/page.json?from=data"),
      undefined,
      undefined,
      dispatch,
    );

    expect(dispatch.mock.calls[0]?.[1]).toMatchObject({
      renderOptions: {
        isDataReq: true,
        originalUrl: "/_next/data/request-build/page.json?from=data",
      },
      resolvedUrl: "/page?from=data",
    });
  });

  it("dispatches a GET API with the same deployment envelope", async () => {
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => new Response("api"));

    await handleRequestStage(
      new Request("https://example.com/api/hello"),
      undefined,
      undefined,
      dispatch,
    );

    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.any(Request),
      {
        apiUrl: "/api/hello",
        buildId: "request-build",
        cacheability: {
          policyHeaders: null,
          probeMode: null,
          resolvedRoutePathname: "/api/hello",
        },
        kind: "pages-api",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        stagedHeaders: [],
      },
      { cache: "shared" },
    );
  });

  it("bypasses shared dispatch without reconstructing WebSocket responses", async () => {
    const webSocket = {};
    const sharedDispatch = vi.fn();
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async (_request, _props, options) => {
      if (options.cache === "shared") sharedDispatch();
      const response = new Response(null) as Response & { webSocket?: object };
      response.webSocket = webSocket;
      return response;
    });

    const response = (await handleRequestStage(
      new Request("https://example.com/api/hello", {
        headers: { Upgrade: "websocket" },
      }),
      undefined,
      undefined,
      dispatch,
    )) as Response & { webSocket?: object };

    expect(dispatch.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
    expect(sharedDispatch).not.toHaveBeenCalled();
    expect(response.webSocket).toBe(webSocket);
  });

  it("dispatches non-idempotent APIs with cache bypass", async () => {
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => new Response("api"));

    await handleRequestStage(
      new Request("https://example.com/api/hello", { method: "POST", body: "payload" }),
      undefined,
      undefined,
      dispatch,
    );

    expect(dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.any(Request),
      {
        apiUrl: "/api/hello",
        buildId: "request-build",
        cacheability: {
          policyHeaders: null,
          probeMode: null,
          resolvedRoutePathname: "/api/hello",
        },
        kind: "pages-api",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        stagedHeaders: [],
      },
      { cache: "bypass" },
    );
    expect(mocks.renderResponse).not.toHaveBeenCalled();
  });

  it("carries nonce-sensitive staged headers through bypass dispatch", async () => {
    const responseHeaders = new Headers({
      "Content-Security-Policy": "script-src 'nonce-request-stage'",
      "Set-Cookie": "middleware=one; Path=/",
    });
    responseHeaders.append("Set-Cookie", "second=two; Path=/");
    mocks.runMiddleware.mockResolvedValue({ continue: true, responseHeaders });
    const dispatch = vi.fn<DispatchWorkerResponseStage>(async () => new Response("remote"));

    const response = await handleRequestStage(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      dispatch,
    );

    expect(dispatch).toHaveBeenCalledOnce();
    const props = dispatch.mock.calls[0]?.[1];
    expect(props).toMatchObject({ kind: "pages-page" });
    expect(new Headers(props?.stagedHeaders ?? [])).toEqual(responseHeaders);
    expect(dispatch.mock.calls[0]?.[2]).toEqual({ cache: "bypass" });
    expect(response.headers.get("content-security-policy")).toBe(
      "script-src 'nonce-request-stage'",
    );
    expect(response.headers.getSetCookie()).toEqual([
      "middleware=one; Path=/",
      "second=two; Path=/",
    ]);
    expect(mocks.renderResponse).not.toHaveBeenCalled();
  });

  it("keeps the default Pages worker behavior via lazy local rendering", async () => {
    const response = await worker.fetch(new Request("https://example.com/page"));

    await expect(response.text()).resolves.toBe("local");
    expect(mocks.renderResponse).toHaveBeenCalledOnce();
  });

  it("serves client build files from ASSETS before middleware", async () => {
    const fetchAsset = vi.fn(
      async (request: Request) => new Response(new URL(request.url).pathname),
    );

    const response = await worker.fetch(new Request("https://example.com/remoteEntry.js"), {
      ASSETS: { fetch: fetchAsset },
    });

    await expect(response.text()).resolves.toBe("/remoteEntry.js");
    expect(fetchAsset).toHaveBeenCalledOnce();
    expect(mocks.runMiddleware).not.toHaveBeenCalled();
    expect(mocks.renderResponse).not.toHaveBeenCalled();
  });

  it("matches percent-encoded client build file names", async () => {
    const fetchAsset = vi.fn(
      async (request: Request) => new Response(new URL(request.url).pathname),
    );

    const response = await worker.fetch(new Request("https://example.com/plugin%20file.js"), {
      ASSETS: { fetch: fetchAsset },
    });

    await expect(response.text()).resolves.toBe("/plugin%20file.js");

    // A literal `%` in the file name reaches ASSETS encoded exactly once.
    const literal = await worker.fetch(new Request("https://example.com/literal%25name.js"), {
      ASSETS: { fetch: fetchAsset },
    });
    await expect(literal.text()).resolves.toBe("/literal%25name.js");
    const encodedDelimiter = await worker.fetch(
      new Request("https://example.com/literal%252Fname.js"),
      { ASSETS: { fetch: fetchAsset } },
    );
    await expect(encodedDelimiter.text()).resolves.toBe("/literal%252Fname.js");
    expect(mocks.runMiddleware).not.toHaveBeenCalled();
  });

  it("keeps the ASSETS cache policy of client build files under completed admission", async () => {
    setCdnCacheAdapter({
      buildResponseHeaders: ({ cacheControl }) => ({ "Cache-Control": cacheControl }),
      ownsBackgroundRevalidation: false,
      requiresCompletedResponseAdmission: true,
      async get() {
        return null;
      },
      async revalidateTag() {},
      async set() {},
    });
    const fetchAsset = vi.fn(
      async () =>
        new Response("export {};", {
          headers: { "Cache-Control": "public, max-age=0, must-revalidate" },
        }),
    );

    const response = await worker.fetch(
      new Request("https://example.com/remoteEntry.js"),
      { ASSETS: { fetch: fetchAsset } },
      { waitUntil() {} },
    );

    expect(response.headers.get("Cache-Control")).toBe("public, max-age=0, must-revalidate");
    await expect(response.text()).resolves.toBe("export {};");
  });
});
