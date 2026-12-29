import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  handleResponseStage,
  invokeCacheFunction,
} from "../packages/vinext/src/server/app-response-stage-entry.js";
import {
  APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
  isAppWorkerResponseStageProps,
  type AppWorkerResponseStageProps,
} from "../packages/vinext/src/server/app-worker-stages.js";
import {
  DefaultCdnCacheAdapter,
  setCdnCacheAdapter,
  type CdnCacheAdapter,
} from "../packages/vinext/src/shims/cdn-cache.js";
import {
  VINEXT_EXPECTED_WORKER_VERSION_HEADER,
  VINEXT_PARAMS_HEADER,
  VINEXT_PRERENDER_READINESS_HEADER,
  VINEXT_RENDERED_PATH_AND_SEARCH_HEADER,
  VINEXT_ROUTE_MISS_HEADER,
} from "../packages/vinext/src/server/headers.js";
import { markFrameworkLinkHeaders } from "../packages/vinext/src/server/app-response-header-provenance.js";
import { setFrameworkRequestRoute } from "../packages/vinext/src/server/request-tracing.js";
import {
  getRequestExecutionContext,
  type ExecutionContextLike,
} from "../packages/vinext/src/shims/request-context.js";

const stages = vi.hoisted(() => ({
  ensureHybridPagesApplication: vi.fn(),
  ensureInstrumentation: vi.fn(),
  invokeCacheFunction: vi.fn(),
  loadServerAction: vi.fn(),
  renderFullRequest: vi.fn(),
  registerCacheAdapters: vi.fn(),
  registerImageOptimizer: vi.fn(),
  renderResponse: vi.fn(),
}));

vi.mock("virtual:vinext-cache-adapters", () => ({
  registerConfiguredCacheAdapters: stages.registerCacheAdapters,
}));

vi.mock("virtual:vinext-image-adapters", () => ({
  registerConfiguredImageOptimizer: stages.registerImageOptimizer,
}));

vi.mock("virtual:vinext-app-response-entry", () => ({
  __cacheabilityManifest: null,
  __ensureHybridPagesApplication: stages.ensureHybridPagesApplication,
  __ensureInstrumentation: stages.ensureInstrumentation,
  default: { handleResponseStage: stages.renderResponse },
}));

vi.mock("@vitejs/plugin-rsc/core/rsc", () => ({
  loadServerAction: stages.loadServerAction,
}));

vi.mock("vinext/shims/cache-callable-runtime", () => ({
  invokeCacheFunction: stages.invokeCacheFunction,
}));

vi.mock("virtual:vinext-rsc-entry", () => ({
  default: stages.renderFullRequest,
}));

const notFoundStage = {
  buildId: null,
  cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/missing" },
  canonicalPathname: "/missing",
  cleanPathname: "/missing",
  draftModeCookie: null,
  isRscRequest: false,
  kind: "app-not-found" as const,
  middlewareCookieOverlay: null,
  mountedSlotsHeader: null,
  protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
  requestOrigin: "https://example.com",
  renderMode: "navigation" as const,
  resolvedUrl: "/missing",
  scriptNonce: null,
} satisfies AppWorkerResponseStageProps;

describe("App Worker response stage", () => {
  beforeEach(() => {
    setCdnCacheAdapter(new DefaultCdnCacheAdapter());
    stages.ensureHybridPagesApplication.mockReset();
    stages.ensureInstrumentation.mockReset();
    stages.invokeCacheFunction.mockReset();
    stages.loadServerAction.mockReset();
    stages.registerCacheAdapters.mockReset();
    stages.registerImageOptimizer.mockReset();
    stages.renderFullRequest.mockReset();
    stages.renderResponse.mockReset();
  });

  it("initializes instrumentation before targeted cache-function invocation", async () => {
    const ctx = { waitUntil: vi.fn() };
    await invokeCacheFunction(
      {
        encryptedArgs: "[]",
        fetchCacheMode: null,
        forceDynamicFetchDefault: false,
        referenceId: "test#cached",
        rootParams: {},
        route: null,
        softTags: [],
      },
      undefined,
      ctx,
      async () => new Response(),
    );

    // The stage runs outside the request's execution-context scope, so the
    // initialization it may start needs the platform ctx to stay alive.
    expect(stages.ensureInstrumentation).toHaveBeenCalledExactlyOnceWith(ctx);
    expect(stages.invokeCacheFunction).toHaveBeenCalledWith(
      expect.objectContaining({ referenceId: "test#cached" }),
      stages.loadServerAction,
    );
    expect(stages.ensureInstrumentation.mock.invocationCallOrder[0]).toBeLessThan(
      stages.invokeCacheFunction.mock.invocationCallOrder[0]!,
    );
  });

  // Next.js restores the work store before regenerating a cache entry.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/use-cache/use-cache-wrapper.ts
  it("replays a targeted cache function in the work store scope", async () => {
    const { isInsideWorkStoreScope } =
      await import("../packages/vinext/src/shims/internal/work-store-scope.js");
    const { getCurrentFetchRoute } =
      await import("../packages/vinext/src/shims/fetch-cache-state.js");
    let inScope: boolean | undefined;
    let route: string | null | undefined;
    stages.invokeCacheFunction.mockImplementation(async () => {
      inScope = isInsideWorkStoreScope();
      route = getCurrentFetchRoute();
    });

    await invokeCacheFunction(
      {
        encryptedArgs: "[]",
        fetchCacheMode: null,
        forceDynamicFetchDefault: false,
        referenceId: "test#cached",
        rootParams: {},
        route: "/blog/[slug]",
        softTags: [],
      },
      undefined,
      undefined,
      async () => new Response(),
    );

    expect(inScope).toBe(true);
    // The route of the work that stored the entry, which a fetch's errors name.
    expect(route).toBe("/blog/[slug]");
  });

  // Next.js validates a fetch's next.revalidate after the route's fetchCache
  // and force-dynamic overrides, so a replay needs the settings the original
  // call ran under. Rule: createPatchedFetcher in
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/patch-fetch.ts
  it("replays a targeted cache function with the route's fetch settings", async () => {
    const { getFetchCacheState } =
      await import("../packages/vinext/src/shims/fetch-cache-state.js");
    const replay = (fetchCacheMode: "force-no-store" | null, forceDynamicFetchDefault: boolean) => {
      let settings: { mode: unknown; forceDynamic: unknown } | undefined;
      let fetched: Promise<string> | undefined;
      stages.invokeCacheFunction.mockImplementation(async () => {
        const state = getFetchCacheState();
        settings = {
          mode: state.currentFetchCacheMode,
          forceDynamic: state.currentForceDynamicFetchDefault,
        };
        fetched = fetch("data:text/plain,replayed", {
          next: { revalidate: -1 },
        }).then((response) => response.text());
        await fetched.catch(() => {});
      });
      return invokeCacheFunction(
        {
          encryptedArgs: "[]",
          fetchCacheMode,
          forceDynamicFetchDefault,
          referenceId: "test#cached",
          rootParams: {},
          route: "/feed",
          softTags: [],
        },
        undefined,
        undefined,
        async () => new Response(),
      ).then(() => ({ settings, fetched: fetched! }));
    };

    // Under force-no-store, Next.js validates 0 in its place, so the replayed
    // fetch runs as the original did.
    const noStore = await replay("force-no-store", true);
    expect(noStore.settings).toEqual({ mode: "force-no-store", forceDynamic: true });
    await expect(noStore.fetched).resolves.toBe("replayed");
    // Without it, the value is rejected.
    const defaults = await replay(null, false);
    expect(defaults.settings).toEqual({ mode: null, forceDynamic: false });
    await expect(defaults.fetched).rejects.toThrow('Invalid revalidate value "-1" on "/feed"');
  });

  it("validates readiness from inside the App response stage", async () => {
    const validateRequest = vi.fn(() => null);
    const adapter: CdnCacheAdapter = {
      ownsBackgroundRevalidation: false,
      async get() {
        return null;
      },
      async set() {},
      buildResponseHeaders() {
        return {};
      },
      validateRequest,
      async revalidateTag() {},
    };
    stages.registerCacheAdapters.mockImplementation(() => setCdnCacheAdapter(adapter));
    const request = new Request(
      "https://example.com/__vinext/prerender/readiness?attempt=response-stage",
      { headers: { [VINEXT_EXPECTED_WORKER_VERSION_HEADER]: "version-a" } },
    );
    const props = {
      buildId: null,
      cacheability: {
        policyHeaders: null,
        probeMode: null,
        resolvedRoutePathname: "/__vinext/prerender/readiness",
      },
      draftModeCookie: null,
      headRequest: false,
      kind: "app-full-request" as const,
      middlewareCookieOverlay: null,
      prerenderDiscovery: true,
      protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
      requestOrigin: "https://example.com",
      scriptNonce: null,
      staticFileSignalToken: "00000000-0000-4000-8000-000000000000",
      trustedPrerenderState: null,
    } satisfies AppWorkerResponseStageProps;

    const ctx = { waitUntil: vi.fn() };
    const response = await handleResponseStage(
      request,
      { binding: "value" },
      ctx,
      props,
      async () => new Response("request-stage"),
      { cache: "bypass" },
    );

    expect(response.status).toBe(204);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get(VINEXT_PRERENDER_READINESS_HEADER)).toBe("1");
    expect(stages.ensureHybridPagesApplication).toHaveBeenCalledExactlyOnceWith(ctx);
    expect(stages.ensureInstrumentation).toHaveBeenCalledExactlyOnceWith(ctx);
    expect(stages.registerCacheAdapters).toHaveBeenCalledWith({ binding: "value" });
    expect(validateRequest).toHaveBeenCalledWith(request);
    expect(stages.renderResponse).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "hybrid-pages" as const, regeneratesStoredEntry: true, expected: true },
    { kind: "hybrid-pages" as const, regeneratesStoredEntry: undefined, expected: undefined },
    { kind: "app-not-found" as const, regeneratesStoredEntry: true, expected: undefined },
  ])(
    "marks a $kind stored-entry regeneration: $regeneratesStoredEntry",
    async ({ kind, regeneratesStoredEntry, expected }) => {
      stages.renderResponse.mockResolvedValueOnce(new Response("rendered"));
      const props: AppWorkerResponseStageProps =
        kind === "app-not-found"
          ? notFoundStage
          : {
              allowRscDocumentFallback: false,
              appRouteMatch: null,
              buildId: null,
              cacheability: {
                policyHeaders: null,
                probeMode: null,
                resolvedRoutePathname: "/posts/one",
              },
              canonicalPathname: "/posts/one",
              cleanPathname: "/posts/one",
              draftModeCookie: null,
              isDataRequest: false,
              isRscRequest: false,
              kind,
              matchKind: "dynamic",
              middlewareCookieOverlay: null,
              preHandlerHeaders: null,
              protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
              requestOrigin: "https://example.com",
              requestUrl: "https://example.com/posts/one",
              resolvedUrl: "/posts/one",
              resourceKind: "page",
              scriptNonce: null,
              sharedAcrossHosts: false,
            };

      await handleResponseStage(
        new Request("https://example.com/posts/one"),
        undefined,
        undefined,
        props,
        async () => new Response("request-stage"),
        { cache: "shared", regeneratesStoredEntry },
      );

      const context = stages.renderResponse.mock.calls[0]?.[1] as {
        isStoredEntryRegeneration?: boolean;
      };
      expect(context.isStoredEntryRegeneration).toBe(expected);
    },
  );

  it("re-enters the request stage through the adapter-owned reverse transport", async () => {
    const dispatchRequestStage = vi.fn(async () => new Response("revalidated"));
    stages.renderResponse.mockImplementationOnce(async (_request, ctx) =>
      ctx.dispatchPagesRevalidate(new Request("https://example.com/missing")),
    );

    const response = await handleResponseStage(
      new Request("https://example.com/missing"),
      { binding: "value" },
      undefined,
      notFoundStage,
      dispatchRequestStage,
      { cache: "shared" },
    );

    await expect(response.text()).resolves.toBe("revalidated");
    expect(dispatchRequestStage).toHaveBeenCalledOnce();
    expect(stages.renderResponse).toHaveBeenCalledWith(
      expect.any(Request),
      expect.anything(),
      notFoundStage,
      { cache: "shared" },
    );
  });

  it("serializes renderer Link provenance across the response-stage boundary", async () => {
    stages.renderResponse.mockImplementationOnce(async () => {
      const response = new Response("rendered", {
        headers: { Link: '</framework.woff2>; rel="preload"; as="font"' },
      });
      markFrameworkLinkHeaders(response.headers, response.headers.get("link"));
      return response;
    });

    const response = await handleResponseStage(
      new Request("https://example.com/missing"),
      undefined,
      undefined,
      notFoundStage,
      async () => new Response("request-stage"),
      { cache: "shared" },
    );

    expect(response.headers.get("x-vinext-app-stage-post-config-link")).toBe("1");
  });

  it("drops the request-scoped headers of a shared App page RSC response", async () => {
    const pageStage = {
      ...notFoundStage,
      bypassInterceptionContextCache: false,
      cachePathname: "/missing",
      canUseCanonicalLoadingShell: false,
      interceptionContext: null,
      interceptionId: null,
      kind: "app-page" as const,
      matchKind: "request" as const,
      params: {},
      routePattern: "/missing",
      routePathname: "/missing",
    } satisfies AppWorkerResponseStageProps;
    const rendered = () =>
      new Response("rsc", {
        headers: {
          [VINEXT_PARAMS_HEADER]: encodeURIComponent("{}"),
          [VINEXT_RENDERED_PATH_AND_SEARCH_HEADER]: encodeURIComponent("/missing?q=1"),
        },
      });
    const render = (props: AppWorkerResponseStageProps, cache: "bypass" | "shared") => {
      stages.renderResponse.mockImplementationOnce(async () => rendered());
      return handleResponseStage(
        new Request("https://example.com/missing?q=1"),
        undefined,
        undefined,
        props,
        async () => new Response("request-stage"),
        { cache },
      );
    };

    const shared = await render({ ...pageStage, isRscRequest: true }, "shared");
    expect(shared.headers.has(VINEXT_PARAMS_HEADER)).toBe(false);
    expect(shared.headers.has(VINEXT_RENDERED_PATH_AND_SEARCH_HEADER)).toBe(false);
    await expect(shared.text()).resolves.toBe("rsc");

    // Bypassed responses reach no shared cache, and HTML responses and
    // not-found renders are not recomposed by the request stage.
    for (const response of [
      await render({ ...pageStage, isRscRequest: true }, "bypass"),
      await render(pageStage, "shared"),
      await render({ ...notFoundStage, isRscRequest: true }, "shared"),
    ]) {
      expect(response.headers.get(VINEXT_RENDERED_PATH_AND_SEARCH_HEADER)).toBe(
        encodeURIComponent("/missing?q=1"),
      );
    }
  });

  it("returns a dynamicParams = false rejection to the request stage unprobed", async () => {
    // The request stage routes on past the rejection, so a cacheability probe
    // classifies the route that answers, as for a Pages `fallback: false` one.
    const pageStage = {
      ...notFoundStage,
      bypassInterceptionContextCache: false,
      cacheability: { policyHeaders: null, probeMode: "probe", resolvedRoutePathname: "/closed/x" },
      cachePathname: "/closed/x",
      canUseCanonicalLoadingShell: false,
      interceptionContext: null,
      interceptionId: null,
      kind: "app-page" as const,
      matchKind: "request" as const,
      params: { slug: "x" },
      routePattern: "/closed/:slug",
      routePathname: "/closed/x",
    } satisfies AppWorkerResponseStageProps;
    const render = (props: AppWorkerResponseStageProps) => {
      stages.renderResponse.mockImplementationOnce(
        async () =>
          new Response(null, { status: 404, headers: { [VINEXT_ROUTE_MISS_HEADER]: "1" } }),
      );
      return handleResponseStage(
        new Request("https://example.com/closed/x"),
        undefined,
        undefined,
        props,
        async () => new Response("request-stage"),
        { cache: "bypass" },
      );
    };

    const rejection = await render({ ...pageStage, reportRouteMiss: true });
    expect(rejection.status).toBe(404);
    expect(rejection.headers.get(VINEXT_ROUTE_MISS_HEADER)).toBe("1");

    // Without a route to resume to, the 404 is the request's answer.
    const answer = await render(pageStage);
    expect(answer.headers.has(VINEXT_ROUTE_MISS_HEADER)).toBe(false);
    await expect(answer.json()).resolves.toMatchObject({ status: 404 });
  });

  it("rejects matched-stage payloads missing interception cache-safety fields", () => {
    const matchedStage = {
      ...notFoundStage,
      bypassInterceptionContextCache: false,
      cachePathname: "/missing",
      canUseCanonicalLoadingShell: false,
      interceptionContext: null,
      interceptionId: null,
      kind: "app-page" as const,
      matchKind: "request" as const,
      params: {},
      routePattern: "/missing",
      routePathname: "/missing",
    } satisfies AppWorkerResponseStageProps;
    const { bypassInterceptionContextCache: _bypass, ...withoutBypassProof } = matchedStage;
    const { cachePathname: _cachePathname, ...withoutCachePathname } = matchedStage;
    const { canUseCanonicalLoadingShell: _loading, ...withoutLoadingCapability } = matchedStage;
    const { interceptionId: _interceptionId, ...withoutInterceptionId } = matchedStage;

    expect(isAppWorkerResponseStageProps(matchedStage)).toBe(true);
    expect(isAppWorkerResponseStageProps(withoutBypassProof)).toBe(false);
    expect(isAppWorkerResponseStageProps(withoutCachePathname)).toBe(false);
    expect(isAppWorkerResponseStageProps(withoutLoadingCapability)).toBe(false);
    expect(isAppWorkerResponseStageProps(withoutInterceptionId)).toBe(false);
  });

  // A Response Store data entry replays the stored props of the build that
  // wrote it; one from an older protocol is incompatible, not invalid.
  it("rejects response-stage payloads from the previous protocol as incompatible", async () => {
    const response = await handleResponseStage(
      new Request("https://example.com/missing"),
      undefined,
      undefined,
      { ...notFoundStage, protocolVersion: 9 } as unknown as AppWorkerResponseStageProps,
      async () => new Response("request-stage"),
      { cache: "shared" },
    );

    expect(response.status).toBe(409);
    expect(stages.ensureInstrumentation).not.toHaveBeenCalled();
    expect(stages.renderResponse).not.toHaveBeenCalled();
  });

  it.each([
    { name: "missing", requestOrigin: undefined },
    { name: "relative", requestOrigin: "example.com" },
    { name: "non-HTTP", requestOrigin: "ftp://example.com" },
    { name: "non-canonical", requestOrigin: "https://example.com/" },
  ])("rejects a $name request origin", ({ requestOrigin }) => {
    expect(isAppWorkerResponseStageProps({ ...notFoundStage, requestOrigin })).toBe(false);
  });

  it.each([
    "https://second.example/missing",
    "http://example.com/missing",
    "https://example.com:8443/missing",
  ])("rejects a response-stage origin mismatch before rendering: %s", async (requestUrl) => {
    const response = await handleResponseStage(
      new Request(requestUrl),
      { binding: "value" },
      undefined,
      notFoundStage,
      async () => new Response("request-stage"),
      { cache: "shared" },
    );

    expect(response.status).toBe(400);
    expect(stages.registerImageOptimizer).not.toHaveBeenCalled();
    expect(stages.registerCacheAdapters).not.toHaveBeenCalled();
    expect(stages.renderResponse).not.toHaveBeenCalled();
  });

  it("rejects a stale response-stage build before initializing user modules", async () => {
    const currentBuildId = process.env.__VINEXT_BUILD_ID ?? null;
    const response = await handleResponseStage(
      new Request("https://example.com/missing"),
      { binding: "value" },
      undefined,
      { ...notFoundStage, buildId: currentBuildId === "stale" ? "older" : "stale" },
      async () => new Response("request-stage"),
      { cache: "shared" },
    );

    expect(response.status).toBe(409);
    expect(stages.ensureInstrumentation).not.toHaveBeenCalled();
    expect(stages.ensureHybridPagesApplication).not.toHaveBeenCalled();
    expect(stages.registerImageOptimizer).not.toHaveBeenCalled();
    expect(stages.registerCacheAdapters).not.toHaveBeenCalled();
    expect(stages.renderResponse).not.toHaveBeenCalled();
  });

  it("requires a transport proof on full-request stage payloads", () => {
    const fullStage = {
      buildId: null,
      cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/" },
      draftModeCookie: null,
      headRequest: false,
      kind: "app-full-request" as const,
      middlewareCookieOverlay: null,
      prerenderDiscovery: false,
      protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
      requestOrigin: "https://example.com",
      scriptNonce: null,
      staticFileSignalToken: "00000000-0000-4000-8000-000000000000",
      trustedPrerenderState: null,
    } satisfies AppWorkerResponseStageProps;
    const { staticFileSignalToken: _token, ...withoutToken } = fullStage;
    const { headRequest: _headRequest, ...withoutHeadRequest } = fullStage;

    expect(isAppWorkerResponseStageProps(fullStage)).toBe(true);
    expect(isAppWorkerResponseStageProps(withoutToken)).toBe(false);
    expect(isAppWorkerResponseStageProps(withoutHeadRequest)).toBe(false);
  });

  it("passes only authenticated prerender state into the full response graph", async () => {
    let renderContext: ExecutionContextLike | null = null;
    stages.renderFullRequest.mockImplementation(async () => {
      renderContext = getRequestExecutionContext();
      setFrameworkRequestRoute("/post/[slug]");
      return new Response("rendered", { headers: { "X-Vinext-Trace-Error": "forged" } });
    });
    const trustedPrerenderState = {
      routeParams: { params: { slug: "hello" }, routePattern: "/post/:slug" },
      speculative: true,
    } as const;
    const props = {
      buildId: null,
      cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/post/hello" },
      draftModeCookie: null,
      headRequest: false,
      kind: "app-full-request" as const,
      middlewareCookieOverlay: null,
      prerenderDiscovery: false,
      protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
      requestOrigin: "https://example.com",
      scriptNonce: null,
      staticFileSignalToken: "00000000-0000-4000-8000-000000000000",
      trustedPrerenderState,
    } satisfies AppWorkerResponseStageProps;
    const request = new Request("https://example.com/post/hello");

    const response = await handleResponseStage(
      request,
      undefined,
      undefined,
      props,
      async () => new Response("request-stage"),
      { cache: "bypass" },
    );

    await expect(response.text()).resolves.toBe("rendered");
    expect(response.headers.get("X-Vinext-Trace-Route")).toBe(encodeURIComponent("/post/[slug]"));
    expect(response.headers.get("X-Vinext-Trace-Error")).toBeNull();
    expect(stages.renderFullRequest).toHaveBeenCalledWith(
      request,
      expect.anything(),
      false,
      undefined,
      null,
      trustedPrerenderState,
    );
    // The request stage stripped the secret, so a hybrid Pages render admits
    // the build's listed path from the restored context, not the header.
    expect(renderContext).toMatchObject({
      isBuildPrerender: true,
      prerenderRouteParams: trustedPrerenderState.routeParams,
    });
  });

  it("restores a full HEAD request dispatched as GET", async () => {
    stages.renderFullRequest.mockImplementation(async () => new Response(null));
    const props = {
      buildId: null,
      cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/logo.svg" },
      draftModeCookie: null,
      headRequest: true,
      kind: "app-full-request" as const,
      middlewareCookieOverlay: null,
      prerenderDiscovery: false,
      protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
      requestOrigin: "https://example.com",
      scriptNonce: null,
      staticFileSignalToken: "00000000-0000-4000-8000-000000000000",
      trustedPrerenderState: null,
    } satisfies AppWorkerResponseStageProps;

    const request = new Request("https://example.com/logo.svg", {
      headers: { "if-none-match": '"v1"' },
    });
    const cf = { country: "NZ" };
    Object.defineProperty(request, "cf", { value: cf, enumerable: true, configurable: true });
    await handleResponseStage(
      request,
      undefined,
      undefined,
      props,
      async () => new Response("request-stage"),
      { cache: "bypass" },
    );

    const [renderedRequest] = stages.renderFullRequest.mock.calls[0];
    expect(renderedRequest.method).toBe("HEAD");
    expect(renderedRequest.headers.get("if-none-match")).toBe('"v1"');
    expect(Reflect.get(renderedRequest, "cf")).toBe(cf);
  });

  it("returns a captured route when the full response graph rejects", async () => {
    stages.renderFullRequest.mockImplementation(async () => {
      setFrameworkRequestRoute("/broken/[slug]");
      throw new Error("route load failed");
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const props = {
      buildId: null,
      cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/broken/test" },
      draftModeCookie: null,
      headRequest: false,
      kind: "app-full-request" as const,
      middlewareCookieOverlay: null,
      prerenderDiscovery: false,
      protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
      requestOrigin: "https://example.com",
      scriptNonce: null,
      staticFileSignalToken: "00000000-0000-4000-8000-000000000000",
      trustedPrerenderState: null,
    } satisfies AppWorkerResponseStageProps;

    try {
      const response = await handleResponseStage(
        new Request("https://example.com/broken/test"),
        undefined,
        undefined,
        props,
        async () => new Response("request-stage"),
      );

      expect(response.status).toBe(500);
      expect(response.headers.get("X-Vinext-Trace-Route")).toBe(
        encodeURIComponent("/broken/[slug]"),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});
