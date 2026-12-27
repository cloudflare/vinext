import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  appRequestUsesFullResponseGraph,
  dispatchAppRequestStage,
  type AppRequestStageDispatchOptions,
} from "../packages/vinext/src/server/app-request-stage-dispatch.js";
import type { AppRscRequestHandler } from "../packages/vinext/src/server/app-rsc-handler.js";
import { APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION } from "../packages/vinext/src/server/app-worker-stages.js";
import {
  markImageOptimizationSignal,
  readImageOptimizationSignal,
  serializeImageOptimizationSignalForTransport,
} from "../packages/vinext/src/server/image-optimization.js";
import {
  createStaticFileSignal,
  isStaticFileSignal,
  readStaticFileSignal,
  readStaticFileSignalRequestHeaders,
  serializeStaticFileSignalForTransport,
} from "../packages/vinext/src/server/static-file-signal.js";

function createOptions(
  overrides: Partial<AppRequestStageDispatchOptions> = {},
): AppRequestStageDispatchOptions {
  return {
    basePath: "/docs",
    buildId: "build-1",
    draftModeSecret: "draft-secret",
    handleRequest: async () => new Response("request stage"),
    prerenderDiscovery: false,
    probeMode: null,
    ...overrides,
  };
}

describe("App request-stage dispatch", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    {
      name: "non-read method",
      request: new Request("https://example.test/docs/page", { method: "POST" }),
    },
    {
      name: "websocket upgrade",
      request: new Request("https://example.test/docs/page", {
        headers: { Upgrade: "h2c, WebSocket" },
      }),
    },
    {
      name: "valid draft mode cookie",
      request: new Request("https://example.test/docs/page", {
        headers: { Cookie: "__prerender_bypass=draft-secret" },
      }),
    },
    {
      name: "trusted prerender route params",
      request: new Request("https://example.test/docs/page", {
        headers: { "x-vinext-prerender-route-params": "payload" },
      }),
    },
    {
      name: "CSP nonce",
      request: new Request("https://example.test/docs/page", {
        headers: { "Content-Security-Policy": "script-src 'nonce-request-stage'" },
      }),
    },
    {
      name: "route-tree prefetch",
      request: new Request("https://example.test/docs/page", {
        headers: {
          RSC: "1",
          "Next-Router-Prefetch": "1",
          "Next-Router-Segment-Prefetch": "/_tree",
        },
      }),
    },
    {
      name: "internal path below the base path",
      request: new Request("https://example.test/docs/__vinext/revalidate"),
    },
    {
      // Routing canonicalizes `%69` to `i`, so this is the reserved namespace.
      name: "unreserved-escaped internal path",
      request: new Request("https://example.test/%64ocs/__v%69next/revalidate"),
    },
  ])("uses the complete graph for a $name", ({ request }) => {
    expect(appRequestUsesFullResponseGraph(request, createOptions())).toBe(true);
  });

  it("uses the complete graph during prerender execution", () => {
    vi.stubEnv("VINEXT_PRERENDER", "1");

    expect(
      appRequestUsesFullResponseGraph(
        new Request("https://example.test/docs/page"),
        createOptions(),
      ),
    ).toBe(true);
  });

  it("uses the complete graph for authenticated transported prerender state", () => {
    expect(
      appRequestUsesFullResponseGraph(
        new Request("https://example.test/docs/page"),
        createOptions({
          trustedPrerenderState: { routeParams: null, speculative: true },
        }),
      ),
    ).toBe(true);
  });

  it("uses the complete graph for authenticated prerender discovery", () => {
    // Readiness is answered by the response stage it verifies, in any spelling.
    expect(
      appRequestUsesFullResponseGraph(
        new Request("https://example.test/docs/__v%69next/prerender/readiness"),
        createOptions({ prerenderDiscovery: true }),
      ),
    ).toBe(true);
    expect(
      appRequestUsesFullResponseGraph(
        new Request("https://example.test/docs/page"),
        createOptions({ prerenderDiscovery: true }),
      ),
    ).toBe(true);
  });

  it("keeps ordinary GET/HEAD requests in the request-only graph", () => {
    expect(
      appRequestUsesFullResponseGraph(
        new Request("https://example.test/docs/page"),
        createOptions(),
      ),
    ).toBe(false);
    expect(
      appRequestUsesFullResponseGraph(
        new Request("https://example.test/docs/page", { method: "HEAD" }),
        createOptions(),
      ),
    ).toBe(false);
  });

  it.each(["no-cache", "NO-STORE", "max-age=0, no-cache"])(
    "keeps production request Cache-Control %s in the request-only graph",
    (cacheControl) => {
      expect(
        appRequestUsesFullResponseGraph(
          new Request("https://example.test/docs/page", {
            headers: { "Cache-Control": cacheControl },
          }),
          createOptions(),
        ),
      ).toBe(false);
    },
  );

  it("allows an authenticated cacheability probe to classify a no-cache request", () => {
    const request = new Request("https://example.test/docs/page", {
      headers: { "Cache-Control": "no-cache" },
    });

    expect(appRequestUsesFullResponseGraph(request, createOptions({ probeMode: "probe" }))).toBe(
      false,
    );
    expect(appRequestUsesFullResponseGraph(request, createOptions({ probeMode: "identity" }))).toBe(
      false,
    );
  });

  it("delegates ordinary requests to the request-only handler", async () => {
    const request = new Request("https://example.test/docs/page");
    const ctx = { waitUntil() {} };
    const dispatchResponseStage = vi.fn(async () => new Response("response stage"));
    const handleRequest = vi.fn<AppRscRequestHandler>(async () => new Response("request stage"));

    const response = await dispatchAppRequestStage(request, ctx, dispatchResponseStage, {
      ...createOptions(),
      handleRequest,
      probeMode: "identity",
    });

    await expect(response.text()).resolves.toBe("request stage");
    expect(handleRequest).toHaveBeenCalledWith(
      request,
      ctx,
      false,
      dispatchResponseStage,
      "identity",
    );
    expect(dispatchResponseStage).not.toHaveBeenCalled();
  });

  it("sends an encoded authenticated readiness request to the response stage", async () => {
    const request = new Request("https://example.test/docs/__v%69next/prerender/readiness");
    const handleRequest = vi.fn<AppRscRequestHandler>();
    const dispatchResponseStage = vi.fn(async () => new Response(null, { status: 204 }));

    const response = await dispatchAppRequestStage(request, null, dispatchResponseStage, {
      ...createOptions(),
      handleRequest,
      prerenderDiscovery: true,
    });

    expect(response.status).toBe(204);
    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchResponseStage).toHaveBeenCalledWith(
      request,
      expect.objectContaining({ kind: "app-full-request", prerenderDiscovery: true }),
      { cache: "bypass" },
    );
    expect(handleRequest).not.toHaveBeenCalled();
  });

  it("builds a bypass envelope for full requests and restores static-file signals", async () => {
    const request = new Request("https://example.test/docs/upload?view=1", { method: "POST" });
    const handleRequest = vi.fn<AppRscRequestHandler>();
    const dispatchResponseStage = vi.fn(async (_request, props) => {
      if (props.kind !== "app-full-request") throw new Error("unexpected stage kind");
      return serializeStaticFileSignalForTransport(
        createStaticFileSignal("/public/logo.svg", { headers: null, status: 200 }),
        props.staticFileSignalToken,
      );
    });

    const response = await dispatchAppRequestStage(request, null, dispatchResponseStage, {
      ...createOptions(),
      handleRequest,
      prerenderDiscovery: true,
      probeMode: "probe",
      trustedPrerenderState: {
        routeParams: { params: { slug: "hello" }, routePattern: "/docs/:slug" },
        speculative: true,
      },
    });

    expect(dispatchResponseStage).toHaveBeenCalledOnce();
    expect(dispatchResponseStage).toHaveBeenCalledWith(
      request,
      {
        buildId: "build-1",
        cacheability: {
          policyHeaders: null,
          probeMode: "probe",
          resolvedRoutePathname: "/docs/upload",
        },
        draftModeCookie: null,
        headRequest: false,
        kind: "app-full-request",
        middlewareCookieOverlay: null,
        prerenderDiscovery: true,
        protocolVersion: APP_WORKER_RESPONSE_STAGE_PROTOCOL_VERSION,
        requestOrigin: "https://example.test",
        scriptNonce: null,
        staticFileSignalToken: expect.any(String),
        trustedPrerenderState: {
          routeParams: { params: { slug: "hello" }, routePattern: "/docs/:slug" },
          speculative: true,
        },
      },
      { cache: "bypass" },
    );
    expect(handleRequest).not.toHaveBeenCalled();
    expect(isStaticFileSignal(response)).toBe(true);
    expect(readStaticFileSignal(response)).toBe("/public/logo.svg");
    expect(response.headers.has("x-vinext-stage-static-file")).toBe(false);
  });

  it("dispatches a full HEAD request as GET so a HEAD transport keeps the signal body", async () => {
    const request = new Request("https://example.test/docs/logo.svg", {
      method: "HEAD",
      headers: { Cookie: "__prerender_bypass=draft-secret" },
    });
    const cf = { country: "NZ" };
    Object.defineProperty(request, "cf", { value: cf, enumerable: true, configurable: true });
    const dispatchResponseStage = vi.fn(async (stageRequest: Request, props) => {
      if (props.kind !== "app-full-request") throw new Error("unexpected stage kind");
      const response = serializeStaticFileSignalForTransport(
        createStaticFileSignal(
          "/logo.svg",
          { headers: null, status: 200 },
          new Headers({ "if-none-match": '"v1"' }),
        ),
        props.staticFileSignalToken,
      );
      // A transport with HTTP HEAD semantics drops the response body.
      return stageRequest.method === "HEAD"
        ? new Response(null, { headers: response.headers, status: response.status })
        : response;
    });

    const response = await dispatchAppRequestStage(request, null, dispatchResponseStage, {
      ...createOptions(),
    });

    const [stageRequest, props] = dispatchResponseStage.mock.calls[0];
    expect(stageRequest.method).toBe("GET");
    expect(Reflect.get(stageRequest, "cf")).toBe(cf);
    expect(stageRequest.headers.get("cookie")).toBe("__prerender_bypass=draft-secret");
    expect(props).toMatchObject({ headRequest: true, kind: "app-full-request" });
    expect(readStaticFileSignal(response)).toBe("/logo.svg");
    expect(readStaticFileSignalRequestHeaders(response)?.get("if-none-match")).toBe('"v1"');
  });

  it("restores an image optimization signal from a full HEAD request", async () => {
    const request = new Request("https://example.test/docs/_next/image?url=%2Fa.png&w=64&q=75", {
      method: "HEAD",
      headers: { Cookie: "__prerender_bypass=draft-secret" },
    });
    const dispatchResponseStage = vi.fn(async (_request: Request, props) => {
      if (props.kind !== "app-full-request") throw new Error("unexpected stage kind");
      const middlewareHeaders = new Headers({ "x-mw": "1" });
      middlewareHeaders.append("set-cookie", "a=1");
      middlewareHeaders.append("set-cookie", "b=2");
      return serializeImageOptimizationSignalForTransport(
        markImageOptimizationSignal(Response.redirect("https://example.test/a.png", 302), {
          middlewareHeaders,
          requestHeaders: new Headers({ accept: "image/avif" }),
          search: "?url=%2Fa.png&w=64&q=75",
        }),
        props.staticFileSignalToken,
      );
    });

    const response = await dispatchAppRequestStage(request, null, dispatchResponseStage, {
      ...createOptions(),
    });

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://example.test/a.png");
    expect(response.headers.has("x-vinext-stage-image-optimization")).toBe(false);
    const signal = readImageOptimizationSignal(response);
    expect(signal?.search).toBe("?url=%2Fa.png&w=64&q=75");
    expect(signal?.middlewareHeaders.get("x-mw")).toBe("1");
    expect(signal?.middlewareHeaders.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(signal?.requestHeaders?.get("accept")).toBe("image/avif");
  });

  it("keeps an application's image transport header inert", async () => {
    const request = new Request("https://example.test/docs/upload", { method: "POST" });
    const response = await dispatchAppRequestStage(
      request,
      null,
      async () =>
        new Response("app body", {
          headers: { "x-vinext-stage-image-optimization": "forged:302" },
        }),
      createOptions(),
    );

    expect(readImageOptimizationSignal(response)).toBeNull();
    expect(response.headers.has("x-vinext-stage-image-optimization")).toBe(false);
    await expect(response.text()).resolves.toBe("app body");
  });

  it("requires the adapter-owned response-stage dispatcher", async () => {
    await expect(
      dispatchAppRequestStage(
        new Request("https://example.test/docs/page"),
        null,
        undefined,
        createOptions(),
      ),
    ).rejects.toThrow("App request stage requires a response-stage dispatcher");
  });
});
