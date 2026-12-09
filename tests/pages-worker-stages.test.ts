import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { handleResponseStage } from "../packages/vinext/src/server/pages-response-stage-entry.js";
import {
  isPagesResponseStageProps,
  PAGES_RESPONSE_STAGE_POLICY_OWNER_HEADER,
  PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
  type PagesPageResponseStageProps,
} from "../packages/vinext/src/server/worker-stages.js";
import {
  DefaultCdnCacheAdapter,
  setCdnCacheAdapter,
  type CdnCacheAdapter,
} from "../packages/vinext/src/shims/cdn-cache.js";
import {
  CACHEABILITY_REQUEST_STATE,
  type RouteCacheabilityState,
} from "../packages/vinext/src/shims/cacheability-classification.js";
import {
  VINEXT_EXPECTED_WORKER_VERSION_HEADER,
  VINEXT_PRERENDER_READINESS_HEADER,
} from "../packages/vinext/src/server/headers.js";
import { finalizePagesPreviewResponse } from "../packages/vinext/src/server/pages-page-handler.js";
import { getCloudflarePlatform } from "../packages/vinext/src/shims/request-context.js";

const stages = vi.hoisted(() => ({
  api: vi.fn(),
  ensureInstrumentation: vi.fn(),
  getRuntimePageDataKind: vi.fn(
    (_url: string, _request: Request, _excluded?: ReadonlySet<string>): string => "none",
  ),
  registerCacheAdapters: vi.fn(),
  registerImageOptimizer: vi.fn(),
  renderPage: vi.fn(),
}));

const dispatchRequestStage = async () => new Response("request-stage");

vi.mock("virtual:vinext-cache-adapters", () => ({
  registerConfiguredCacheAdapters: stages.registerCacheAdapters,
}));

vi.mock("virtual:vinext-image-adapters", () => ({
  registerConfiguredImageOptimizer: stages.registerImageOptimizer,
}));

vi.mock("virtual:vinext-pages-response-entry", () => ({
  __ensureInstrumentation: stages.ensureInstrumentation,
  authorizeOnDemandRevalidate: vi.fn(() => false),
  buildId: "test-build",
  getRuntimePageDataKind: stages.getRuntimePageDataKind,
  handleApiRoute: stages.api,
  hasMiddleware: false,
  matchPageRoute: null,
  normalizeDataRequest: vi.fn(),
  publicFiles: new Set(),
  renderPage: stages.renderPage,
  runMiddleware: null,
  vinextConfig: {},
}));

vi.mock("virtual:vinext-cacheability-manifest", () => ({ default: null }));

describe("Pages Worker response stage", () => {
  beforeEach(() => {
    setCdnCacheAdapter(new DefaultCdnCacheAdapter());
    stages.api.mockReset();
    stages.ensureInstrumentation.mockReset();
    stages.getRuntimePageDataKind.mockReset();
    stages.getRuntimePageDataKind.mockReturnValue("none");
    stages.registerCacheAdapters.mockReset();
    stages.registerImageOptimizer.mockReset();
    stages.renderPage.mockReset();
  });

  it("owns the policy of a render past a rejecting fallback: false page by that render's route", async () => {
    stages.getRuntimePageDataKind.mockImplementation((_url, _request, excluded) =>
      excluded?.has("/[slug]") ? "server" : "static",
    );
    stages.renderPage.mockResolvedValue(new Response("catch-all"));

    const response = await handleResponseStage(
      new Request("https://example.com/unlisted"),
      undefined,
      undefined,
      {
        buildId: "test-build",
        cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/unlisted" },
        kind: "pages-page",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        renderOptions: { noFallbackRoutes: ["/[slug]"], reportNoFallback: true },
        resolvedUrl: "/unlisted",
        sharedAcrossHosts: false,
        stagedHeaders: null,
      },
      dispatchRequestStage,
      { cache: "shared" },
    );

    expect(response.headers.get(PAGES_RESPONSE_STAGE_POLICY_OWNER_HEADER)).toBe("request-time");
  });

  it("returns a fallback: false rejection to the request stage while probing", async () => {
    // The request stage resumes routing on the rejection, so the probe
    // envelope belongs to the route that answers, not the rejecting page.
    stages.renderPage.mockResolvedValue(
      new Response(null, { status: 404, headers: { "x-vinext-pages-no-fallback": "/[slug]" } }),
    );

    const response = await handleResponseStage(
      new Request("https://example.com/unlisted"),
      undefined,
      undefined,
      {
        buildId: "test-build",
        cacheability: {
          policyHeaders: null,
          probeMode: "probe",
          resolvedRoutePathname: "/unlisted",
        },
        kind: "pages-page",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        renderOptions: { reportNoFallback: true },
        resolvedUrl: "/unlisted",
        sharedAcrossHosts: false,
        stagedHeaders: null,
      },
      dispatchRequestStage,
      { cache: "bypass" },
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("x-vinext-pages-no-fallback")).toBe("/[slug]");
  });

  it("stamps trusted request-time policy ownership from loaded Pages modules", async () => {
    stages.getRuntimePageDataKind.mockReturnValue("initial");
    stages.renderPage.mockResolvedValue(new Response("gip"));

    const response = await handleResponseStage(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      {
        buildId: "test-build",
        cacheability: {
          policyHeaders: null,
          probeMode: null,
          resolvedRoutePathname: "/page",
        },
        kind: "pages-page",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        renderOptions: null,
        resolvedUrl: "/page",
        sharedAcrossHosts: false,
        stagedHeaders: null,
      },
      dispatchRequestStage,
      { cache: "shared" },
    );

    expect(response.headers.get(PAGES_RESPONSE_STAGE_POLICY_OWNER_HEADER)).toBe("request-time");
  });

  it("rejects malformed stage descriptions before dispatch", async () => {
    const response = await handleResponseStage(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      { kind: "pages-api" } as never,
      dispatchRequestStage,
      { cache: "shared" },
    );

    expect(response.status).toBe(400);
    expect(stages.api).not.toHaveBeenCalled();
    expect(stages.renderPage).not.toHaveBeenCalled();
  });

  it("validates readiness from inside the response stage", async () => {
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

    const ctx = { waitUntil: vi.fn() };
    const response = await handleResponseStage(
      request,
      { binding: "value" },
      ctx,
      {
        buildId: "test-build",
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
      dispatchRequestStage,
      { cache: "bypass" },
    );

    expect(response.status).toBe(204);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get(VINEXT_PRERENDER_READINESS_HEADER)).toBe("1");
    expect(stages.ensureInstrumentation).toHaveBeenCalledExactlyOnceWith(ctx);
    expect(stages.registerCacheAdapters).toHaveBeenCalledWith({ binding: "value" });
    expect(validateRequest).toHaveBeenCalledWith(request);
    expect(stages.renderPage).not.toHaveBeenCalled();
  });

  it("renders a page with no outer middleware response headers", async () => {
    const request = new Request("https://example.com/original", {
      headers: { "x-post-middleware": "kept" },
    });
    const response = new Response("page");
    stages.renderPage.mockResolvedValue(response);

    const rendered = await handleResponseStage(
      request,
      { binding: "value" },
      undefined,
      {
        buildId: "test-build",
        cacheability: {
          policyHeaders: null,
          probeMode: null,
          resolvedRoutePathname: "/rewritten",
        },
        kind: "pages-page",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        renderOptions: { isDataReq: true },
        resolvedUrl: "/rewritten?slug=one",
        sharedAcrossHosts: false,
        stagedHeaders: null,
      },
      dispatchRequestStage,
      { cache: "shared" },
    );

    await expect(rendered.text()).resolves.toBe("page");
    expect(rendered.headers.get(PAGES_RESPONSE_STAGE_POLICY_OWNER_HEADER)).toBe("static");

    expect(stages.registerCacheAdapters).toHaveBeenCalledWith({ binding: "value" });
    expect(stages.registerImageOptimizer).toHaveBeenCalledWith({ binding: "value" });
    expect(stages.renderPage).toHaveBeenCalledExactlyOnceWith(
      request,
      "/rewritten?slug=one",
      null,
      expect.any(Object),
      expect.any(Headers),
      { isDataReq: true },
      expect.any(Headers),
    );
    const stagedHeaders = stages.renderPage.mock.calls[0]?.[4] as Headers;
    expect([...stagedHeaders]).toEqual([]);
  });

  // The prerender's not-found endpoint asks the response stage for the 404
  // page itself, the way `next build` prerenders `/404` without routing.
  it.each([
    { notFoundPage: true, status: 200 },
    { notFoundPage: "yes", status: 400 },
  ])("transports the 404-page render option ($notFoundPage)", async ({ notFoundPage, status }) => {
    stages.renderPage.mockResolvedValue(new Response("custom 404"));
    const renderOptions = { notFoundPage, originalUrl: "/fr/404" };

    const response = await handleResponseStage(
      new Request("https://example.com/fr/404"),
      undefined,
      undefined,
      {
        buildId: "test-build",
        cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/fr/404" },
        kind: "pages-page",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        renderOptions: renderOptions as never,
        resolvedUrl: "/fr/404",
        sharedAcrossHosts: false,
        stagedHeaders: null,
      },
      dispatchRequestStage,
      { cache: "bypass" },
    );

    expect(response.status).toBe(status);
    if (status === 400) {
      expect(stages.renderPage).not.toHaveBeenCalled();
    } else {
      expect(stages.renderPage.mock.calls[0]?.[5]).toEqual(renderOptions);
    }
  });

  it.each([undefined, true])(
    "marks a page render as a stored-entry regeneration only when the adapter says so (%s)",
    async (regeneratesStoredEntry) => {
      stages.renderPage.mockResolvedValue(new Response("page"));
      await handleResponseStage(
        new Request("https://example.com/posts/one"),
        {},
        undefined,
        {
          buildId: "test-build",
          cacheability: {
            policyHeaders: null,
            probeMode: null,
            resolvedRoutePathname: "/posts/one",
          },
          kind: "pages-page",
          protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
          requestHost: "example.com",
          renderOptions: null,
          resolvedUrl: "/posts/one",
          sharedAcrossHosts: false,
          stagedHeaders: null,
        },
        dispatchRequestStage,
        { cache: "shared", regeneratesStoredEntry },
      );
      const context = stages.renderPage.mock.calls[0]?.[3] as {
        isStoredEntryRegeneration?: boolean;
      };
      expect(context.isStoredEntryRegeneration).toBe(regeneratesStoredEntry);
    },
  );

  it("strips stale Content-Length before a streamed page crosses the stage transport", async () => {
    const streamed = new Response("streamed page", {
      headers: {
        "Content-Length": "1",
        "Content-Type": "text/html; charset=utf-8",
      },
    }) as Response & { __vinextStreamedHtmlResponse?: boolean };
    streamed.__vinextStreamedHtmlResponse = true;
    stages.renderPage.mockResolvedValue(streamed);

    const response = await handleResponseStage(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      {
        buildId: "test-build",
        cacheability: {
          policyHeaders: null,
          probeMode: null,
          resolvedRoutePathname: "/page",
        },
        kind: "pages-page",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        renderOptions: null,
        resolvedUrl: "/page",
        sharedAcrossHosts: false,
        stagedHeaders: null,
      },
      dispatchRequestStage,
      { cache: "bypass" },
    );

    expect(response.headers.get("Content-Length")).toBeNull();
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    await expect(response.text()).resolves.toBe("streamed page");
  });

  it("strips stale Content-Length after preview response finalization", async () => {
    // Next.js preview renders still flow through its normal HTML sender; applying
    // the preview no-store policy must not turn a streamed body into a fixed-length one.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/send-payload.ts
    const streamed = new Response("preview page", {
      headers: { "Content-Length": "1", "Content-Type": "text/html; charset=utf-8" },
    }) as Response & { __vinextStreamedHtmlResponse?: boolean };
    streamed.__vinextStreamedHtmlResponse = true;
    stages.renderPage.mockResolvedValue(
      finalizePagesPreviewResponse(streamed, { data: { enabled: true }, shouldClear: false }),
    );

    const response = await handleResponseStage(
      new Request("https://example.com/page", {
        headers: { Cookie: "__prerender_bypass=preview" },
      }),
      undefined,
      undefined,
      {
        buildId: "test-build",
        cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/page" },
        kind: "pages-page",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        renderOptions: null,
        resolvedUrl: "/page",
        sharedAcrossHosts: false,
        stagedHeaders: [],
      },
      dispatchRequestStage,
      { cache: "bypass" },
    );

    expect(response.headers.get("Content-Length")).toBeNull();
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    await expect(response.text()).resolves.toBe("preview page");
  });

  it("preserves the dynamic Pages data short-circuit without an HTML render", async () => {
    const response = new Response('{"pageProps":{"dynamic":true}}', {
      headers: { "Content-Type": "application/json" },
    });
    stages.renderPage.mockResolvedValue(response);

    await expect(
      handleResponseStage(
        new Request("https://example.com/page"),
        undefined,
        undefined,
        {
          buildId: "test-build",
          cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/page" },
          kind: "pages-page",
          protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
          requestHost: "example.com",
          renderOptions: { isDataReq: true },
          resolvedUrl: "/page",
          sharedAcrossHosts: false,
          stagedHeaders: null,
        },
        dispatchRequestStage,
        { cache: "shared" },
      ).then((result) => result.text()),
    ).resolves.toBe('{"pageProps":{"dynamic":true}}');
    expect(stages.renderPage).toHaveBeenCalledExactlyOnceWith(
      expect.any(Request),
      "/page",
      null,
      expect.any(Object),
      expect.any(Headers),
      { isDataReq: true },
      expect.any(Headers),
    );
  });

  it("admits normalized Pages data using its trusted representation", async () => {
    const adapter: CdnCacheAdapter = {
      buildResponseHeaders: ({ cacheControl }) => ({ "Cache-Control": cacheControl }),
      ownsBackgroundRevalidation: false,
      requiresCompletedResponseAdmission: true,
      async get() {
        return null;
      },
      async revalidateTag() {},
      async set() {},
    };
    stages.registerCacheAdapters.mockImplementation(() => setCdnCacheAdapter(adapter));
    stages.renderPage.mockImplementation(async (...args: unknown[]) => {
      const context = args[3] as Record<PropertyKey, unknown>;
      const initialHeaders = args[6] as Headers;
      const state = context[CACHEABILITY_REQUEST_STATE] as RouteCacheabilityState;
      expect(state.admission?.representation).toBe("pages-data");
      state.route = { kind: "pages-page", pattern: "/page" };
      state.outcome = { cacheable: true, cacheControl: "s-maxage=60" };
      return new Response('{"pageProps":{"cached":true}}', { headers: initialHeaders });
    });

    const response = await handleResponseStage(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      {
        buildId: "test-build",
        cacheability: {
          policyHeaders: null,
          probeMode: null,
          representation: "pages-data",
          resolvedRoutePathname: "/page",
        },
        kind: "pages-page",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        renderOptions: { isDataReq: true },
        resolvedUrl: "/page",
        sharedAcrossHosts: false,
        stagedHeaders: [
          ["set-cookie", "middleware=one; Path=/"],
          ["set-cookie", "config=two; Path=/"],
        ],
      },
      dispatchRequestStage,
      { cache: "shared" },
    );

    expect(response.headers.get("Cache-Control")).toBe("s-maxage=60");
    expect(response.headers.getSetCookie()).toEqual([]);
    await expect(response.json()).resolves.toEqual({ pageProps: { cached: true } });
  });

  // A page the build found static can still run a getInitialProps that reads
  // the request, host included, so an entry every host shares cannot store it.
  it.each([
    [false, "public, s-maxage=60"],
    [true, "no-store, must-revalidate"],
  ])(
    "admits an explicitly public getInitialProps render when shared across hosts is %s",
    async (sharedAcrossHosts, cacheControl) => {
      const adapter: CdnCacheAdapter = {
        buildResponseHeaders: ({ cacheControl }) => ({ "CDN-Cache-Control": cacheControl }),
        ownsBackgroundRevalidation: false,
        requiresCompletedResponseAdmission: true,
        responsePolicy: {
          isHeader: (name) => name.toLowerCase() === "cdn-cache-control",
          readCacheControl: (headers) => headers.get("CDN-Cache-Control"),
          readCacheControlHeaderName: (headers) =>
            headers.has("CDN-Cache-Control") ? "CDN-Cache-Control" : null,
          hasExplicitNonCacheablePolicy: () => false,
        },
        async get() {
          return null;
        },
        async revalidateTag() {},
        async set() {},
      };
      stages.registerCacheAdapters.mockImplementation(() => setCdnCacheAdapter(adapter));
      stages.getRuntimePageDataKind.mockReturnValue("initial");
      stages.renderPage.mockImplementation(async (...args: unknown[]) => {
        const context = args[3] as Record<PropertyKey, unknown>;
        const state = context[CACHEABILITY_REQUEST_STATE] as RouteCacheabilityState;
        state.route = { kind: "pages-page", pattern: "/page" };
        state.outcome = { cacheable: false };
        state.explicitResponseCachePolicy = true;
        return new Response("host: tenant-a.example", {
          headers: { "CDN-Cache-Control": "public, s-maxage=60" },
        });
      });

      const response = await handleResponseStage(
        new Request("https://example.com/page"),
        undefined,
        undefined,
        {
          buildId: "test-build",
          cacheability: {
            policyHeaders: null,
            probeMode: null,
            resolvedRoutePathname: "/page",
          },
          kind: "pages-page",
          protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
          requestHost: "example.com",
          renderOptions: null,
          resolvedUrl: "/page",
          sharedAcrossHosts,
          stagedHeaders: null,
        },
        dispatchRequestStage,
        { cache: "shared" },
      );

      expect(response.headers.get("CDN-Cache-Control")).toBe(cacheControl);
      await expect(response.text()).resolves.toBe("host: tenant-a.example");
    },
  );

  it("dispatches a Pages API with its resolved URL and no outer composition", async () => {
    const request = new Request("https://example.com/original");
    const response = new Response("api");
    stages.api.mockResolvedValue(response);

    await expect(
      handleResponseStage(
        request,
        undefined,
        undefined,
        {
          apiUrl: "/api/rewritten?slug=one",
          buildId: "test-build",
          cacheability: {
            policyHeaders: null,
            probeMode: null,
            resolvedRoutePathname: "/api/rewritten",
          },
          kind: "pages-api",
          protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
          requestHost: "example.com",
          stagedHeaders: null,
        },
        dispatchRequestStage,
        { cache: "shared" },
      ),
    ).resolves.toBe(response);

    expect(stages.api).toHaveBeenCalledExactlyOnceWith(
      request,
      "/api/rewritten?slug=one",
      expect.any(Object),
      "https://example.com",
      "node",
      expect.any(Headers),
      undefined,
      undefined,
    );
    expect(stages.renderPage).not.toHaveBeenCalled();
  });

  it("installs complete request-stage headers before Pages API user code", async () => {
    stages.api.mockImplementation(async (...args: unknown[]) => {
      const initialHeaders = args[5] as Headers;
      expect(initialHeaders.get("x-config-variant")).toBe("preview");
      expect(initialHeaders.get("x-from-middleware")).toBe("present");
      return new Response("api");
    });

    await handleResponseStage(
      new Request("https://example.com/api/headers"),
      undefined,
      undefined,
      {
        apiUrl: "/api/headers",
        buildId: "test-build",
        cacheability: {
          policyHeaders: [["Cache-Control", "public, s-maxage=60"]],
          probeMode: null,
          resolvedRoutePathname: "/api/headers",
        },
        kind: "pages-api",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        stagedHeaders: [
          ["cache-control", "public, s-maxage=60"],
          ["x-config-variant", "preview"],
          ["x-from-middleware", "present"],
        ],
      },
      dispatchRequestStage,
      { cache: "shared" },
    );
  });

  it("installs middleware and config headers before a staged GSSP render", async () => {
    // Ported from Next.js:
    // test/e2e/middleware-custom-matchers/app/pages/index.js
    // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-custom-matchers/app/pages/index.js
    stages.renderPage.mockImplementation(async (...args: unknown[]) => {
      const initialHeaders = args[6] as Headers;
      expect(initialHeaders.get("x-config-variant")).toBe("preview");
      expect(initialHeaders.get("x-from-middleware")).toBe("present");
      return new Response("page");
    });

    await handleResponseStage(
      new Request("https://example.com/gssp"),
      undefined,
      undefined,
      {
        buildId: "test-build",
        cacheability: {
          policyHeaders: [["Cache-Control", "public, s-maxage=60"]],
          probeMode: null,
          resolvedRoutePathname: "/gssp",
        },
        kind: "pages-page",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        renderOptions: null,
        resolvedUrl: "/gssp",
        sharedAcrossHosts: false,
        stagedHeaders: [
          ["cache-control", "public, s-maxage=60"],
          ["x-config-variant", "preview"],
          ["x-from-middleware", "present"],
        ],
      },
      dispatchRequestStage,
      { cache: "shared" },
    );
  });

  it("returns staged cookies once while preserving handler-authored cookies and lengths", async () => {
    // Next.js composes middleware/config headers once around the final Pages
    // response. The response stage may expose them to user code, but must not
    // replay that inherited snapshot across the stage boundary.
    stages.renderPage.mockImplementation(async (...args: unknown[]) => {
      const renderHeaders = args[4] as Headers;
      const initialHeaders = args[6] as Headers;
      expect(renderHeaders.get("Content-Length")).toBeNull();
      expect(initialHeaders.get("Content-Length")).toBeNull();
      expect(initialHeaders.getSetCookie()).toEqual(["middleware=one; Path=/"]);

      const headers = new Headers(initialHeaders);
      headers.append("Set-Cookie", "middleware=one; Path=/");
      headers.append("Set-Cookie", "handler=two; Path=/");
      headers.set("Content-Length", "4");
      return new Response("page", { headers });
    });

    const response = await handleResponseStage(
      new Request("https://example.com/gssp"),
      undefined,
      undefined,
      {
        buildId: "test-build",
        cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/gssp" },
        kind: "pages-page",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        renderOptions: null,
        resolvedUrl: "/gssp",
        sharedAcrossHosts: false,
        stagedHeaders: [
          ["content-length", "999"],
          ["set-cookie", "middleware=one; Path=/"],
        ],
      },
      dispatchRequestStage,
      { cache: "bypass" },
    );

    expect(response.headers.getSetCookie()).toEqual([
      "middleware=one; Path=/",
      "handler=two; Path=/",
    ]);
    expect(response.headers.get("Content-Length")).toBe("4");
  });

  it("does not replay inherited staged cookies from Pages API responses", async () => {
    stages.api.mockImplementation(async (...args: unknown[]) => {
      const initialHeaders = args[5] as Headers;
      expect(initialHeaders.get("Content-Length")).toBeNull();
      return new Response("api", { headers: initialHeaders });
    });

    const response = await handleResponseStage(
      new Request("https://example.com/api/headers"),
      undefined,
      undefined,
      {
        apiUrl: "/api/headers",
        buildId: "test-build",
        cacheability: {
          policyHeaders: null,
          probeMode: null,
          resolvedRoutePathname: "/api/headers",
        },
        kind: "pages-api",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        stagedHeaders: [
          ["content-length", "999"],
          ["set-cookie", "middleware=one; Path=/"],
        ],
      },
      dispatchRequestStage,
      { cache: "bypass" },
    );

    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.get("Content-Length")).toBeNull();
  });

  it("preserves an explicitly public Pages API browser policy without storing it", async () => {
    const buildResponseHeaders = vi.fn(({ cacheControl, browserCacheControl }) => ({
      "Cache-Control": browserCacheControl ?? cacheControl,
    }));
    const adapter: CdnCacheAdapter = {
      buildResponseHeaders,
      ownsBackgroundRevalidation: false,
      requiresCompletedResponseAdmission: true,
      responseVary: "verbatim",
      async get() {
        return null;
      },
      async revalidateTag() {},
      async set() {},
    };
    stages.registerCacheAdapters.mockImplementation(() => setCdnCacheAdapter(adapter));
    stages.api.mockResolvedValue(
      new Response("public api", { headers: { "Cache-Control": "public, s-maxage=60" } }),
    );

    const response = await handleResponseStage(
      new Request("https://example.com/api/public", {
        headers: { Accept: "text/html" },
      }),
      undefined,
      undefined,
      {
        apiUrl: "/api/public",
        buildId: "test-build",
        cacheability: {
          policyHeaders: null,
          probeMode: null,
          resolvedRoutePathname: "/api/public",
        },
        kind: "pages-api",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        stagedHeaders: null,
      },
      dispatchRequestStage,
      { cache: "shared" },
    );

    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=60");
    expect(buildResponseHeaders).toHaveBeenLastCalledWith({
      cacheControl: "no-store, must-revalidate",
      browserCacheControl: "public, s-maxage=60",
    });
    await expect(response.text()).resolves.toBe("public api");
  });

  it("does not let config public policy overwrite a Pages API private response", async () => {
    const adapter: CdnCacheAdapter = {
      buildResponseHeaders: ({ cacheControl }) => ({ "Cache-Control": cacheControl }),
      ownsBackgroundRevalidation: false,
      requiresCompletedResponseAdmission: true,
      responseVary: "verbatim",
      async get() {
        return null;
      },
      async revalidateTag() {},
      async set() {},
    };
    stages.registerCacheAdapters.mockImplementation(() => setCdnCacheAdapter(adapter));
    stages.api.mockImplementation(async (...args: unknown[]) => {
      const initialHeaders = args[5] as Headers;
      expect(initialHeaders.get("Cache-Control")).toBe("public, s-maxage=60");
      return new Response("private api", {
        headers: { "Cache-Control": "private, no-store" },
      });
    });

    const response = await handleResponseStage(
      new Request("https://example.com/api/private"),
      undefined,
      undefined,
      {
        apiUrl: "/api/private",
        buildId: "test-build",
        cacheability: {
          policyHeaders: [["Cache-Control", "public, s-maxage=60"]],
          probeMode: null,
          resolvedRoutePathname: "/api/private",
        },
        kind: "pages-api",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        stagedHeaders: null,
      },
      dispatchRequestStage,
      { cache: "shared" },
    );

    expect(response.headers.get("Cache-Control")).toBe("no-store, must-revalidate");
    await expect(response.text()).resolves.toBe("private api");
  });

  it("preserves an adapter-supplied Worker runtime for Pages API responses", async () => {
    const request = new Request("https://example.com/original");
    stages.api.mockResolvedValue(new Response("api"));

    await handleResponseStage(
      request,
      undefined,
      { hostRuntime: "worker", waitUntil() {} },
      {
        apiUrl: "/api/worker",
        buildId: "test-build",
        cacheability: {
          policyHeaders: null,
          probeMode: null,
          resolvedRoutePathname: "/api/worker",
        },
        kind: "pages-api",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        stagedHeaders: null,
      },
      dispatchRequestStage,
      { cache: "shared" },
    );

    expect(stages.api.mock.calls[0]?.[4]).toBe("worker");
  });

  it("rejects a response-stage deployment mismatch before rendering", async () => {
    const response = await handleResponseStage(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      {
        buildId: "older-build",
        cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/page" },
        kind: "pages-page",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        renderOptions: null,
        resolvedUrl: "/page",
        sharedAcrossHosts: false,
        stagedHeaders: null,
      },
      dispatchRequestStage,
      { cache: "shared" },
    );

    expect(response.status).toBe(409);
    expect(stages.api).not.toHaveBeenCalled();
    expect(stages.renderPage).not.toHaveBeenCalled();
  });

  // A Response Store data entry replays the stored props of the build that
  // wrote it; one from an older protocol is incompatible, not invalid.
  it("rejects a previous protocol's response-stage props as incompatible", async () => {
    const response = await handleResponseStage(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      {
        buildId: "test-build",
        kind: "pages-page",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION - 1,
        requestHost: "example.com",
        resolvedUrl: "/page",
      } as unknown as Parameters<typeof handleResponseStage>[3],
      dispatchRequestStage,
      { cache: "shared" },
    );

    expect(response.status).toBe(409);
    expect(stages.renderPage).not.toHaveBeenCalled();
  });

  it("rejects a response-stage host mismatch before rendering", async () => {
    const response = await handleResponseStage(
      new Request("https://second.example/page"),
      undefined,
      undefined,
      {
        buildId: "test-build",
        cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/page" },
        kind: "pages-page",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        renderOptions: null,
        requestHost: "first.example",
        resolvedUrl: "/page",
        sharedAcrossHosts: false,
        stagedHeaders: null,
      },
      dispatchRequestStage,
      { cache: "shared" },
    );

    expect(response.status).toBe(400);
    expect(stages.renderPage).not.toHaveBeenCalled();
  });

  it("reconstructs bypass-stage headers for nonce and cookie-sensitive page renders", async () => {
    stages.renderPage.mockResolvedValue(new Response("page"));
    const stagedHeaders: Array<[string, string]> = [
      ["content-security-policy", "script-src 'nonce-stage'"],
      ["set-cookie", "first=one; Path=/"],
      ["set-cookie", "second=two; Path=/"],
    ];

    await handleResponseStage(
      new Request("https://example.com/page"),
      undefined,
      undefined,
      {
        buildId: "test-build",
        cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/page" },
        kind: "pages-page",
        protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestHost: "example.com",
        renderOptions: null,
        resolvedUrl: "/page",
        sharedAcrossHosts: false,
        stagedHeaders,
      },
      dispatchRequestStage,
      { cache: "bypass" },
    );

    const reconstructed = stages.renderPage.mock.calls[0]?.[4] as Headers;
    expect(reconstructed.get("content-security-policy")).toBe("script-src 'nonce-stage'");
    expect(reconstructed.getSetCookie()).toEqual(["first=one; Path=/", "second=two; Path=/"]);
  });
});

describe("Pages response stage props", () => {
  const props = (renderOptions: Record<string, unknown>) => ({
    buildId: "test-build",
    cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/unlisted" },
    kind: "pages-page",
    protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
    requestHost: "example.com",
    renderOptions,
    resolvedUrl: "/unlisted",
    sharedAcrossHosts: false,
    stagedHeaders: null,
  });

  it("carries the fallback: false routes a render resumes past", () => {
    expect(
      isPagesResponseStageProps(props({ noFallbackRoutes: ["/[slug]"], reportNoFallback: true })),
    ).toBe(true);
    expect(isPagesResponseStageProps(props({ noFallbackRoutes: [1] }))).toBe(false);
    expect(isPagesResponseStageProps(props({ noFallbackRoutes: "/[slug]" }))).toBe(false);
    expect(isPagesResponseStageProps(props({ reportNoFallback: "yes" }))).toBe(false);
  });
});

describe("Pages response stage Cloudflare platform", () => {
  function pageProps(): PagesPageResponseStageProps {
    return {
      buildId: "test-build",
      cacheability: { policyHeaders: null, probeMode: null, resolvedRoutePathname: "/geo" },
      kind: "pages-page" as const,
      protocolVersion: PAGES_RESPONSE_STAGE_PROTOCOL_VERSION,
      requestHost: "example.com",
      renderOptions: null,
      resolvedUrl: "/geo",
      sharedAcrossHosts: false,
      stagedHeaders: null,
    };
  }

  /** A response-stage request the way the Workers Cache adapter restores it: `cf` behind an accessor. */
  function restoredRequest(cf: unknown) {
    const request = new Request("https://example.com/geo");
    let reads = 0;
    Object.defineProperty(request, "cf", {
      configurable: true,
      enumerable: true,
      get() {
        reads++;
        return cf;
      },
    });
    return { reads: () => reads, request };
  }

  beforeEach(() => {
    setCdnCacheAdapter(new DefaultCdnCacheAdapter());
    stages.renderPage.mockReset();
  });

  it("gives a Worker response stage the client's cf and the bindings, reading cf only when asked", async () => {
    const cf = { colo: "GRU", country: "BR" };
    const env = { KV: "binding" };
    const { reads, request } = restoredRequest(cf);
    let seen: { cf: unknown; env: unknown; readsBeforeCf: number } | null = null;
    stages.renderPage.mockImplementation(async () => {
      const platform = getCloudflarePlatform();
      const readsBeforeCf = reads();
      seen = { env: platform?.env, readsBeforeCf, cf: platform?.cf };
      return new Response("geo");
    });

    await handleResponseStage(
      request,
      env,
      { hostRuntime: "worker", waitUntil() {}, passThroughOnException() {} },
      pageProps(),
      dispatchRequestStage,
      { cache: "bypass" },
    );

    // Reading the platform must not read `cf`: the Workers Cache adapter keeps
    // a response out of the shared cache once the application reads it.
    expect(seen).toEqual({ cf, env, readsBeforeCf: 0 });
  });

  it("gives a Node host's response stage no Cloudflare platform", async () => {
    let platform: unknown = "unset";
    stages.renderPage.mockImplementation(async () => {
      platform = getCloudflarePlatform();
      return new Response("geo");
    });

    await handleResponseStage(
      restoredRequest({ country: "BR" }).request,
      { KV: "binding" },
      { waitUntil() {} },
      pageProps(),
      dispatchRequestStage,
      { cache: "bypass" },
    );

    expect(platform).toBeNull();
  });
});
