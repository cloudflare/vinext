import { createServer } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vite-plus/test";
import { dispatchAppRouteHandler } from "../packages/vinext/src/server/app-route-handler-dispatch.js";
import type { CachedRouteValue } from "../packages/vinext/src/shims/cache.js";
import { io, revalidatePath, revalidateTag } from "../packages/vinext/src/shims/cache.js";
import { workUnitAsyncStorage } from "../packages/vinext/src/shims/internal/work-unit-async-storage.js";
import { cacheForRequest } from "../packages/vinext/src/shims/cache-for-request.js";
import {
  getDataCacheHandler,
  setDataCacheHandler,
} from "../packages/vinext/src/shims/cache-handler.js";
import type { ISRCacheEntry } from "../packages/vinext/src/server/isr-cache.js";
import {
  DefaultCdnCacheAdapter,
  getCdnCacheAdapter,
  setCdnCacheAdapter,
} from "../packages/vinext/src/shims/cdn-cache.js";
import {
  cookies,
  draftMode,
  getDraftModeCookieHeader,
  headers,
  headersContextFromRequest,
  markDynamicUsage,
  setHeadersContext,
} from "../packages/vinext/src/shims/headers.js";
import {
  runWithExecutionContext,
  type ExecutionContextLike,
} from "../packages/vinext/src/shims/request-context.js";
import {
  CACHEABILITY_REQUEST_STATE,
  type RouteCacheabilityState,
} from "../packages/vinext/src/shims/cacheability-classification.js";
import {
  createRequestContext,
  getRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";
import {
  ensureFetchPatch,
  setCurrentFetchSoftTags,
} from "../packages/vinext/src/shims/fetch-cache.js";
import { getRootParam } from "../packages/vinext/src/shims/root-params.js";
import { notFound, redirect } from "../packages/vinext/src/shims/navigation-errors.js";
import { withResponseStageCacheability } from "../packages/vinext/src/server/response-stage-cacheability.js";
import {
  VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER,
  VINEXT_ROUTE_MISS_HEADER,
} from "../packages/vinext/src/server/headers.js";
import { CloudflareCdnCacheAdapter } from "../packages/cloudflare/src/cache/cdn-adapter.runtime.js";
import { after, connection } from "../packages/vinext/src/shims/server.js";
import { registerCachedFunction } from "../packages/vinext/src/shims/cache-runtime.js";
import { _isOnDemandRevalidate } from "../packages/vinext/src/shims/cache-request-state.js";
import {
  getRevalidateSecret,
  PRERENDER_REVALIDATE_HEADER,
} from "../packages/vinext/src/server/revalidation-request.js";

function buildCachedRouteValue(body: string): CachedRouteValue {
  return {
    kind: "APP_ROUTE",
    body: new TextEncoder().encode(body).buffer,
    status: 200,
    headers: {
      "content-type": "text/plain",
    },
  };
}

function buildISRCacheEntry(value: CachedRouteValue, isStale = false): ISRCacheEntry {
  return {
    isStale,
    value: {
      lastModified: Date.now(),
      value,
    },
  };
}

describe("app route handler dispatch", () => {
  it.each([400, 500])(
    "retains established ISR eligibility after hard expiry for status %s",
    async (status) => {
      const write = vi.fn();
      const response = await dispatchAppRouteHandler({
        cleanPathname: "/api/expired-status",
        clearRequestContext() {},
        draftModeSecret: "test-secret",
        isDevelopment: false,
        isProduction: true,
        isrGet: async () => ({
          ...buildISRCacheEntry(buildCachedRouteValue("old")),
          isExpired: true,
        }),
        isrRouteKey: (path) => path,
        isrSet: write,
        middlewareContext: { headers: null, status: null },
        params: null,
        request: new Request("https://example.com/api/expired-status"),
        route: {
          pattern: "/api/expired-status",
          routeSegments: ["api", "expired-status"],
          routeHandler: {
            revalidate: 2,
            GET: () =>
              new Response("regenerated error", {
                status,
                headers: { "Cache-Control": "private, max-age=300" },
              }),
          },
        },
        scheduleBackgroundRegeneration() {
          throw new Error("expired entries regenerate in the foreground");
        },
        searchParams: new URLSearchParams(),
      });
      expect(response.status).toBe(status);
      expect(response.headers.get("Cache-Control")).toBe("private, max-age=300");
      await expect.poll(() => write.mock.calls.length).toBe(1);
      expect(write.mock.calls[0][1].status).toBe(status);
    },
  );

  // Ported from Next.js: test/e2e/on-request-error/isr/isr.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/on-request-error/isr/isr.test.ts
  it.each([
    { reason: "stale" as const, onDemand: false },
    { reason: "on-demand" as const, onDemand: true },
  ])("reports $reason App Route revalidation errors", async ({ reason, onDemand }) => {
    let markReportingStarted!: () => void;
    const reportingStarted = new Promise<void>((resolve) => {
      markReportingStarted = resolve;
    });
    let releaseReporting!: () => void;
    const reportingGate = new Promise<void>((resolve) => {
      releaseReporting = resolve;
    });
    const onRequestError = vi.fn(async () => {
      markReportingStarted();
      await reportingGate;
    });
    globalThis.__VINEXT_onRequestErrorHandler__ = onRequestError;

    try {
      let dispatchSettled = false;
      const responsePromise = dispatchAppRouteHandler({
        cleanPathname: "/api/failed/123",
        clearRequestContext() {},
        draftModeSecret: "test-draft-secret",
        i18n: null,
        isDevelopment: false,
        isProduction: true,
        async isrGet() {
          return null;
        },
        isrRouteKey(pathname) {
          return "route:" + pathname;
        },
        async isrSet() {},
        middlewareContext: { headers: null, status: null },
        middlewareRequestHeaders: null,
        params: { id: "123" },
        request: new Request("https://example.com/api/failed/123", {
          headers: onDemand ? { [PRERENDER_REVALIDATE_HEADER]: getRevalidateSecret() } : undefined,
        }),
        route: {
          pattern: "/api/failed/[id]",
          routeHandler: {
            GET() {
              throw new Error("route revalidation failed");
            },
            revalidate: 60,
          },
          routeSegments: ["api", "failed", "[id]"],
        },
        scheduleBackgroundRegeneration() {},
        searchParams: new URLSearchParams(),
      }).then((response) => {
        dispatchSettled = true;
        return response;
      });
      await reportingStarted;
      expect(dispatchSettled).toBe(false);
      releaseReporting();

      const response = await responsePromise;
      expect(response.status).toBe(500);
      expect(onRequestError).toHaveBeenCalledWith(
        expect.objectContaining({ message: "route revalidation failed" }),
        expect.objectContaining({ path: "/api/failed/123" }),
        {
          routerKind: "App Router",
          routePath: "/api/failed/[id]",
          routeType: "route",
          revalidateReason: reason,
        },
      );
    } finally {
      delete globalThis.__VINEXT_onRequestErrorHandler__;
    }
  });

  it.each([
    { label: "revalidate = 0", revalidate: 0 },
    { label: "revalidate = false", revalidate: false },
    { dynamic: "force-dynamic", label: "force-dynamic", revalidate: 60 },
    { draft: true, label: "draft mode", revalidate: 60 },
  ])(
    "does not label $label App Route errors as stale",
    async ({ draft = false, dynamic, revalidate }) => {
      const onRequestError = vi.fn();
      globalThis.__VINEXT_onRequestErrorHandler__ = onRequestError;
      const isrGet = vi.fn(async () => null);

      try {
        const response = await dispatchAppRouteHandler({
          cleanPathname: "/api/uncached",
          clearRequestContext() {},
          draftModeSecret: "test-draft-secret",
          i18n: null,
          isDevelopment: false,
          isProduction: true,
          isrGet,
          isrRouteKey(pathname) {
            return "route:" + pathname;
          },
          async isrSet() {},
          middlewareContext: { headers: null, status: null },
          middlewareRequestHeaders: null,
          params: null,
          request: new Request("https://example.com/api/uncached", {
            headers: draft ? { cookie: "__prerender_bypass=test-draft-secret" } : undefined,
          }),
          route: {
            pattern: "/api/uncached",
            routeHandler: {
              dynamic,
              GET() {
                throw new Error("uncached route failed");
              },
              revalidate,
            },
            routeSegments: ["api", "uncached"],
          },
          scheduleBackgroundRegeneration() {},
          searchParams: new URLSearchParams(),
        });

        expect(response.status).toBe(500);
        expect(isrGet).toHaveBeenCalledTimes(revalidate === false ? 1 : 0);
        expect(onRequestError.mock.calls[0]?.[2]).toEqual({
          routerKind: "App Router",
          routePath: "/api/uncached",
          routeType: "route",
          revalidateReason: undefined,
        });
      } finally {
        delete globalThis.__VINEXT_onRequestErrorHandler__;
      }
    },
  );

  it.each([
    {
      enabled: true,
      expectedDraftMode: true,
      expectedCookie: "__prerender_bypass=test-draft-secret",
    },
    { enabled: false, expectedDraftMode: false, expectedCookie: "__prerender_bypass=;" },
  ])(
    "bypasses a prewarmed cache and preserves a pending draft transition (enabled: $enabled)",
    async ({ enabled, expectedDraftMode, expectedCookie }) => {
      const cookies = new Map<string, string>();
      if (!enabled) cookies.set("__prerender_bypass", "test-draft-secret");
      setHeadersContext({
        headers: new Headers(),
        cookies,
        draftModeSecret: "test-draft-secret",
      });

      const draft = await draftMode();
      if (enabled) draft.enable();
      else draft.disable();

      const isrGet = vi.fn(async () =>
        buildISRCacheEntry(buildCachedRouteValue("prewarmed-public-response")),
      );
      const isrSet = vi.fn();

      try {
        const response = await dispatchAppRouteHandler({
          cleanPathname: "/api/middleware-draft",
          clearRequestContext() {
            setHeadersContext(null);
          },
          draftModeSecret: "test-draft-secret",
          i18n: null,
          isDevelopment: false,
          isProduction: true,
          isrGet,
          isrRouteKey(pathname) {
            return "route:" + pathname;
          },
          isrSet,
          middlewareContext: { headers: null, status: null },
          middlewareRequestHeaders: null,
          params: null,
          request: new Request("https://example.com/api/middleware-draft"),
          route: {
            pattern: `/api/middleware-draft-${enabled}`,
            routeHandler: {
              async GET() {
                return Response.json({ draftMode: (await draftMode()).isEnabled });
              },
              revalidate: 60,
            },
            routeSegments: ["api", "middleware-draft"],
          },
          scheduleBackgroundRegeneration() {},
          searchParams: new URLSearchParams(),
        });

        expect(isrGet).not.toHaveBeenCalled();
        expect(isrSet).not.toHaveBeenCalled();
        expect(await response.json()).toEqual({ draftMode: expectedDraftMode });
        expect(response.headers.get("set-cookie")).toContain(expectedCookie);
        expect(response.headers.get("cache-control")).toContain("no-store");
        expect(response.headers.get("x-vinext-cache")).toBeNull();
      } finally {
        setHeadersContext(null);
      }
    },
  );

  it("rejects invalid HTTP methods with 400 before auto-OPTIONS/405 logic", async () => {
    // Ported from Next.js: test/e2e/app-dir/app-routes/app-custom-routes.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-routes/app-custom-routes.test.ts#L531-L538
    const route = {
      pattern: "/api/status",
      routeHandler: {
        GET() {
          throw new Error("GET should not run for invalid methods");
        },
      },
      routeSegments: ["api", "status"],
    };
    let clearCount = 0;

    const invalidMethodResponse = await dispatchAppRouteHandler({
      cleanPathname: "/api/status",
      clearRequestContext() {
        clearCount += 1;
      },
      draftModeSecret: "test-draft-secret",
      i18n: null,
      isDevelopment: false,
      isProduction: false,
      async isrGet() {
        throw new Error("invalid method should not read route cache");
      },
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {
        throw new Error("invalid method should not write route cache");
      },
      middlewareContext: {
        headers: new Headers([["x-middleware", "present"]]),
        status: null,
      },
      middlewareRequestHeaders: null,
      params: {},
      request: new Request("https://example.com/api/status", { method: "HEADER" }),
      route,
      scheduleBackgroundRegeneration() {
        throw new Error("invalid method should not schedule regeneration");
      },
      searchParams: new URLSearchParams(),
    });

    expect(invalidMethodResponse.status).toBe(400);
    expect(invalidMethodResponse.headers.get("x-middleware")).toBe("present");
    await expect(invalidMethodResponse.text()).resolves.toBe("");
    expect(clearCount).toBe(1);
  });

  // Ported from Next.js: test/e2e/app-dir/app-routes/app-custom-routes.test.ts
  // https://github.com/vercel/next.js/pull/102709
  it("rejects TRACE with 405 on runtimes whose Request can carry it", async () => {
    // workerd delivers TRACE to the Worker; Node's Request constructor refuses
    // it, so stand in for a workerd Request.
    const request = new Request("https://example.com/api/status");
    Object.defineProperty(request, "method", { value: "TRACE" });
    let clearCount = 0;

    const response = await dispatchAppRouteHandler({
      cleanPathname: "/api/status",
      clearRequestContext() {
        clearCount += 1;
      },
      draftModeSecret: "test-draft-secret",
      i18n: null,
      isDevelopment: false,
      isProduction: true,
      async isrGet() {
        throw new Error("TRACE should not read route cache");
      },
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {
        throw new Error("TRACE should not write route cache");
      },
      middlewareContext: {
        headers: new Headers([["x-middleware", "present"]]),
        status: null,
      },
      middlewareRequestHeaders: null,
      params: {},
      request,
      route: {
        pattern: "/api/status",
        routeHandler: {
          GET() {
            throw new Error("GET should not run for TRACE");
          },
        },
        routeSegments: ["api", "status"],
      },
      scheduleBackgroundRegeneration() {
        throw new Error("TRACE should not schedule regeneration");
      },
      searchParams: new URLSearchParams(),
    });

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBeNull();
    expect(response.headers.get("x-middleware")).toBe("present");
    await expect(response.text()).resolves.toBe("");
    expect(clearCount).toBe(1);
  });

  it("handles framework-generated OPTIONS responses and unsupported methods at the dispatch boundary", async () => {
    const route = {
      pattern: "/api/demo",
      routeHandler: {
        GET() {
          throw new Error("GET should not run for OPTIONS or DELETE");
        },
        POST() {
          throw new Error("POST should not run for OPTIONS or DELETE");
        },
      },
      routeSegments: ["api", "demo"],
    };
    let clearCount = 0;

    const optionsResponse = await dispatchAppRouteHandler({
      cleanPathname: "/api/demo",
      clearRequestContext() {
        clearCount += 1;
      },
      draftModeSecret: "test-draft-secret",
      i18n: null,
      isDevelopment: false,
      isProduction: false,
      async isrGet() {
        throw new Error("OPTIONS should not read route cache");
      },
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {
        throw new Error("OPTIONS should not write route cache");
      },
      middlewareContext: {
        headers: new Headers([["x-middleware", "present"]]),
        status: null,
      },
      middlewareRequestHeaders: null,
      params: {},
      request: new Request("https://example.com/api/demo", { method: "OPTIONS" }),
      route,
      scheduleBackgroundRegeneration() {
        throw new Error("OPTIONS should not schedule regeneration");
      },
      searchParams: new URLSearchParams(),
    });

    expect(optionsResponse.status).toBe(204);
    expect(optionsResponse.headers.get("allow")).toBe("GET, HEAD, OPTIONS, POST");
    expect(optionsResponse.headers.get("x-middleware")).toBe("present");
    await expect(optionsResponse.text()).resolves.toBe("");

    const unsupportedResponse = await dispatchAppRouteHandler({
      cleanPathname: "/api/demo",
      clearRequestContext() {
        clearCount += 1;
      },
      draftModeSecret: "test-draft-secret",
      i18n: null,
      isDevelopment: false,
      isProduction: false,
      async isrGet() {
        throw new Error("DELETE should not read route cache");
      },
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {
        throw new Error("DELETE should not write route cache");
      },
      middlewareContext: {
        headers: new Headers([["x-middleware-delete", "present"]]),
        status: null,
      },
      middlewareRequestHeaders: null,
      params: {},
      request: new Request("https://example.com/api/demo", { method: "DELETE" }),
      route,
      scheduleBackgroundRegeneration() {
        throw new Error("DELETE should not schedule regeneration");
      },
      searchParams: new URLSearchParams(),
    });

    expect(unsupportedResponse.status).toBe(405);
    expect(unsupportedResponse.headers.get("x-middleware-delete")).toBe("present");
    await expect(unsupportedResponse.text()).resolves.toBe("");
    expect(clearCount).toBe(2);
  });

  it("cancels a streaming GET body when answering an auto-implemented HEAD", async () => {
    // A HEAD request to a route that exports only GET runs GET. The stream it
    // returns is never sent, so it must be cancelled rather than left with a
    // producer that keeps running after the HEAD response has completed.
    const cancel = vi.fn();
    const route = {
      pattern: "/api/stream",
      routeHandler: {
        dynamic: "force-dynamic",
        GET() {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(16).fill(65));
            },
            cancel,
          });
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        },
      },
      routeSegments: ["api", "stream"],
    };

    const response = await dispatchAppRouteHandler({
      cleanPathname: "/api/stream",
      clearRequestContext() {},
      draftModeSecret: "test-draft-secret",
      i18n: null,
      isDevelopment: false,
      isProduction: true,
      async isrGet() {
        return null;
      },
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {
        throw new Error("force-dynamic HEAD should not write route cache");
      },
      middlewareContext: { headers: null, status: null },
      middlewareRequestHeaders: null,
      params: {},
      request: new Request("https://example.com/api/stream", { method: "HEAD" }),
      route,
      scheduleBackgroundRegeneration() {
        throw new Error("force-dynamic HEAD should not schedule regeneration");
      },
      searchParams: new URLSearchParams(),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.body).toBeNull();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("reads eligible ISR route handler responses before executing user code", async () => {
    const handlerSpy = vi.fn(() => new Response("should not run"));
    let didClearRequestContext = false;
    let requestedCacheKey: string | null = null;

    const response = await dispatchAppRouteHandler({
      cleanPathname: "/api/static",
      clearRequestContext() {
        didClearRequestContext = true;
      },
      draftModeSecret: "test-draft-secret",
      i18n: null,
      isDevelopment: false,
      isProduction: true,
      async isrGet(key) {
        requestedCacheKey = key;
        return buildISRCacheEntry(buildCachedRouteValue("from-cache"));
      },
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {
        throw new Error("cache hit should not write route cache");
      },
      middlewareContext: { headers: null, status: null },
      middlewareRequestHeaders: null,
      params: {},
      request: new Request("https://example.com/api/static"),
      route: {
        pattern: "/api/static",
        routeHandler: {
          GET: handlerSpy,
          revalidate: 60,
        },
        routeSegments: ["api", "static"],
      },
      scheduleBackgroundRegeneration() {
        throw new Error("fresh cache hit should not schedule regeneration");
      },
      searchParams: new URLSearchParams(),
    });

    expect(requestedCacheKey).toBe("route:/api/static");
    expect(response.status).toBe(200);
    expect(response.headers.get("x-vinext-cache")).toBe("HIT");
    await expect(response.text()).resolves.toBe("from-cache");
    expect(handlerSpy).not.toHaveBeenCalled();
    expect(didClearRequestContext).toBe(true);
  });

  it("keeps route-identity-divergent handlers out of the origin cache", async () => {
    const isrGet = vi.fn(async () => buildISRCacheEntry(buildCachedRouteValue("victim")));
    const isrSet = vi.fn();
    const handlerSpy = vi.fn(
      () =>
        new Response("encoded catch-all", {
          headers: { "Cache-Control": "public, s-maxage=3600" },
        }),
    );

    const response = await dispatchAppRouteHandler({
      bypassSharedCache: true,
      cleanPathname: "/api/about",
      clearRequestContext() {},
      draftModeSecret: "test-draft-secret",
      i18n: null,
      isDevelopment: false,
      isProduction: true,
      isrGet,
      isrRouteKey: (pathname) => `route:${pathname}`,
      isrSet,
      middlewareContext: { headers: null, status: null },
      middlewareRequestHeaders: null,
      params: { slug: ["about"] },
      request: new Request("https://example.com/api/%61bout"),
      route: {
        pattern: "/api/:slug+",
        routeHandler: { GET: handlerSpy, revalidate: 3600 },
        routeSegments: ["api", "[...slug]"],
      },
      scheduleBackgroundRegeneration() {},
      searchParams: new URLSearchParams(),
    });

    expect(isrGet).not.toHaveBeenCalled();
    expect(isrSet).not.toHaveBeenCalled();
    expect(handlerSpy).toHaveBeenCalledOnce();
    // Like Next.js's app-route template, the handler's own policy is sent as is.
    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=3600");
    expect(response.headers.get(VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER)).toBe("1");
    await expect(response.text()).resolves.toBe("encoded catch-all");
  });

  it("sends the never-cache policy for a bypassed handler without a policy of its own", async () => {
    const isrGet = vi.fn(async () => buildISRCacheEntry(buildCachedRouteValue("victim")));
    const isrSet = vi.fn();
    const response = await dispatchAppRouteHandler({
      bypassSharedCache: true,
      cleanPathname: "/api/about",
      clearRequestContext() {},
      draftModeSecret: "test-draft-secret",
      i18n: null,
      isDevelopment: false,
      isProduction: true,
      isrGet,
      isrRouteKey: (pathname) => `route:${pathname}`,
      isrSet,
      middlewareContext: { headers: null, status: null },
      middlewareRequestHeaders: null,
      params: { slug: ["about"] },
      request: new Request("https://example.com/api/%61bout"),
      route: {
        pattern: "/api/:slug+",
        routeHandler: { GET: () => new Response("encoded catch-all"), revalidate: 3600 },
        routeSegments: ["api", "[...slug]"],
      },
      scheduleBackgroundRegeneration() {},
      searchParams: new URLSearchParams(),
    });

    expect(isrGet).not.toHaveBeenCalled();
    expect(isrSet).not.toHaveBeenCalled();
    expect(response.headers.get("Cache-Control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(response.headers.has(VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER)).toBe(false);
    await expect(response.text()).resolves.toBe("encoded catch-all");
  });

  it("keeps a bypassed handler's proxied fetch() response policy when identity headers rebuild it", async () => {
    // A raw reply without Content-Length or Transfer-Encoding, so the
    // handler's immutable fetch() response reaches dispatch unrebuilt.
    const upstream = createNetServer((socket) => {
      socket.once("data", () => {
        socket.end(
          "HTTP/1.1 200 OK\r\nCache-Control: private, max-age=60\r\nConnection: close\r\n\r\nproxied",
        );
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/`;
    setCdnCacheAdapter(new DefaultCdnCacheAdapter("build-a"));
    try {
      const response = await dispatchAppRouteHandler({
        bypassSharedCache: true,
        cleanPathname: "/api/proxy",
        clearRequestContext() {},
        draftModeSecret: "test-draft-secret",
        i18n: null,
        isDevelopment: false,
        isProduction: true,
        isrGet: vi.fn(async () => null),
        isrRouteKey: (pathname) => `route:${pathname}`,
        isrSet: vi.fn(),
        middlewareContext: { headers: null, status: null },
        middlewareRequestHeaders: null,
        params: null,
        request: new Request("https://example.com/rewritten-proxy"),
        route: {
          pattern: "/api/proxy",
          // fetch() responses have immutable headers.
          routeHandler: { GET: () => fetch(upstreamUrl) },
          routeSegments: ["api", "proxy"],
        },
        scheduleBackgroundRegeneration() {},
        searchParams: new URLSearchParams(),
      });

      expect(response.headers.get("X-Vinext-Build-Id")).toBe("build-a");
      expect(response.headers.get("Cache-Control")).toBe("private, max-age=60");
      expect(response.headers.get(VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER)).toBe("1");
      await expect(response.text()).resolves.toBe("proxied");
    } finally {
      setCdnCacheAdapter(new DefaultCdnCacheAdapter());
      await new Promise((resolve) => upstream.close(resolve));
    }
  });

  it("drops a middleware copy of the own-policy marker from a bypassed handler's response", async () => {
    const response = await dispatchAppRouteHandler({
      bypassSharedCache: true,
      cleanPathname: "/api/about",
      clearRequestContext() {},
      draftModeSecret: "test-draft-secret",
      i18n: null,
      isDevelopment: false,
      isProduction: true,
      isrGet: vi.fn(async () => null),
      isrRouteKey: (pathname) => `route:${pathname}`,
      isrSet: vi.fn(),
      middlewareContext: {
        headers: new Headers({
          "Cache-Control": "public, max-age=3600",
          [VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER]: "1",
        }),
        status: null,
      },
      middlewareRequestHeaders: null,
      params: null,
      request: new Request("https://example.com/api/%61bout", { method: "OPTIONS" }),
      route: {
        pattern: "/api/about",
        routeHandler: { GET: () => new Response("unused") },
        routeSegments: ["api", "about"],
      },
      scheduleBackgroundRegeneration() {},
      searchParams: new URLSearchParams(),
    });

    expect(response.status).toBe(204);
    // Only dispatch marks a kept handler policy, so the request stage still
    // reasserts the never-cache policy on this automatic response.
    expect(response.headers.has(VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER)).toBe(false);
  });

  it("leaves a bypassed handler's draft response unmarked", async () => {
    const response = await dispatchAppRouteHandler({
      bypassSharedCache: true,
      cleanPathname: "/api/about",
      clearRequestContext() {},
      draftModeSecret: "test-draft-secret",
      i18n: null,
      isDevelopment: false,
      isProduction: true,
      isrGet: vi.fn(async () => null),
      isrRouteKey: (pathname) => `route:${pathname}`,
      isrSet: vi.fn(),
      middlewareContext: { headers: null, status: null },
      middlewareRequestHeaders: null,
      params: null,
      request: new Request("https://example.com/api/%61bout", {
        headers: { cookie: "__prerender_bypass=test-draft-secret" },
      }),
      route: {
        pattern: "/api/about",
        routeHandler: {
          GET: () =>
            new Response("draft", { headers: { "Cache-Control": "public, max-age=3600" } }),
        },
        routeSegments: ["api", "about"],
      },
      scheduleBackgroundRegeneration() {},
      searchParams: new URLSearchParams(),
    });

    // Draft mode replaced the handler's own policy, so the request stage
    // reasserts it after next.config headers, as Next.js's app-route does.
    expect(response.headers.get("Cache-Control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(response.headers.has(VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER)).toBe(false);
  });

  it.each([
    ["an automatic OPTIONS response", "OPTIONS", () => new Response("unused"), 204],
    [
      "a thrown redirect()",
      "GET",
      () => {
        redirect("/login");
      },
      307,
    ],
    [
      "a thrown notFound()",
      "GET",
      () => {
        notFound();
      },
      404,
    ],
    [
      "a handler error",
      "GET",
      () => {
        throw new Error("bypassed handler failed");
      },
      500,
    ],
  ])(
    "leaves %s of a bypassed handler unmarked for the request stage",
    async (_label, method, GET, status) => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const response = await dispatchAppRouteHandler({
          bypassSharedCache: true,
          cleanPathname: "/api/about",
          clearRequestContext() {},
          draftModeSecret: "test-draft-secret",
          i18n: null,
          isDevelopment: false,
          isProduction: true,
          isrGet: vi.fn(async () => null),
          isrRouteKey: (pathname) => `route:${pathname}`,
          isrSet: vi.fn(),
          middlewareContext: { headers: null, status: null },
          middlewareRequestHeaders: null,
          params: null,
          request: new Request("https://example.com/api/%61bout", { method }),
          route: {
            pattern: "/api/about",
            routeHandler: { GET },
            routeSegments: ["api", "about"],
          },
          scheduleBackgroundRegeneration() {},
          searchParams: new URLSearchParams(),
        });

        expect(response.status).toBe(status);
        // The request stage reasserts the never-cache policy after config headers.
        expect(response.headers.has(VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER)).toBe(false);
      } finally {
        consoleError.mockRestore();
      }
    },
  );

  it("keeps mixed-method handlers out of the normal ISR cache path", async () => {
    const isrGet = vi.fn(async () => buildISRCacheEntry(buildCachedRouteValue("unsafe-hit")));
    const isrSet = vi.fn();
    const response = await dispatchAppRouteHandler({
      cleanPathname: "/api/mixed",
      clearRequestContext() {},
      draftModeSecret: "test-draft-secret",
      i18n: null,
      isDevelopment: false,
      isProduction: true,
      isrGet,
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      isrSet,
      middlewareContext: { headers: null, status: null },
      middlewareRequestHeaders: null,
      params: null,
      request: new Request("https://example.com/api/mixed"),
      route: {
        pattern: "/api/mixed",
        routeHandler: {
          GET() {
            return new Response("fresh");
          },
          POST() {
            return new Response(null, { status: 204 });
          },
          revalidate: 60,
        },
        routeSegments: ["api", "mixed"],
      },
      scheduleBackgroundRegeneration() {},
      searchParams: new URLSearchParams(),
    });

    expect(isrGet).not.toHaveBeenCalled();
    expect(isrSet).not.toHaveBeenCalled();
    expect(response.headers.get("cache-control")).toBeNull();
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    await expect(response.text()).resolves.toBe("fresh");
  });

  describe("dynamicParams = false", () => {
    function dispatchClosedRoute(options: {
      cached?: boolean;
      generateStaticParams?: () => Record<string, unknown>[] | Promise<Record<string, unknown>[]>;
      handlerConfig?: Record<string, unknown>;
      isProduction?: boolean;
      method?: string;
      params: Record<string, string | string[]>;
      pathname: string;
      pattern: string;
      renderNotFound?: () => Promise<Response>;
      resumeRoutingAfterMiss?: () => boolean;
    }) {
      const handlerCalls: unknown[] = [];
      const renderNotFound = vi.fn(
        options.renderNotFound ?? (async () => new Response("not found page", { status: 404 })),
      );
      const response = dispatchAppRouteHandler({
        cleanPathname: options.pathname,
        clearRequestContext() {},
        draftModeSecret: "test-draft-secret",
        isDevelopment: options.isProduction === false,
        isProduction: options.isProduction ?? true,
        async isrGet() {
          return options.cached ? buildISRCacheEntry(buildCachedRouteValue("cached")) : null;
        },
        isrRouteKey: (pathname) => pathname,
        async isrSet() {},
        middlewareContext: { headers: null, status: null },
        params: options.params,
        renderNotFound,
        request: new Request(`https://example.com${options.pathname}`, {
          method: options.method,
        }),
        route: {
          pattern: options.pattern,
          routeHandler: {
            ...options.handlerConfig,
            dynamicParams: false,
            generateStaticParams: options.generateStaticParams,
            async GET(_request: Request, context: { params: Promise<unknown> }) {
              handlerCalls.push(await context.params);
              return new Response("handler");
            },
          },
          routeSegments: options.pattern.split("/").filter(Boolean),
        },
        scheduleBackgroundRegeneration() {},
        searchParams: new URLSearchParams(),
        resumeRoutingAfterMiss: options.resumeRoutingAfterMiss,
      });
      return { handlerCalls, renderNotFound, response };
    }

    // Verified against next@16.2.7 `next build` / `next start`: a POST export
    // takes the route out of static generation once it lists a param.
    it("serves a mixed-method route without running its generator in production", async () => {
      const POST = () => new Response("post");
      const generator = vi.fn(() => [{ slug: "listed" }]);
      const production = dispatchClosedRoute({
        generateStaticParams: generator,
        handlerConfig: { POST },
        params: { slug: "unlisted" },
        pathname: "/posts/unlisted",
        pattern: "/posts/:slug",
      });
      expect((await production.response).status).toBe(200);
      expect(production.handlerCalls).toEqual([{ slug: "unlisted" }]);
      expect(generator).not.toHaveBeenCalled();

      // Dev checks every dynamicParams = false route with generateStaticParams.
      const development = dispatchClosedRoute({
        generateStaticParams: generator,
        handlerConfig: { POST },
        isProduction: false,
        params: { slug: "unlisted" },
        pathname: "/posts/unlisted",
        pattern: "/posts/:slug",
      });
      expect((await development.response).status).toBe(404);
      expect(development.handlerCalls).toEqual([]);
    });

    // Next.js's app-route template answers the dynamicParams 404 before the
    // forbidden-method 405. On Node, TRACE arrives under its Fetch stand-in.
    it("answers an unlisted param with 404 before the TRACE 405", async () => {
      const generateStaticParams = () => [{ slug: "listed" }];
      const unlisted = dispatchClosedRoute({
        generateStaticParams,
        method: "VINEXT-FORBIDDEN-TRACE",
        params: { slug: "unlisted" },
        pathname: "/posts/unlisted",
        pattern: "/posts/:slug",
      });
      expect((await unlisted.response).status).toBe(404);
      expect(unlisted.handlerCalls).toEqual([]);

      const listed = dispatchClosedRoute({
        generateStaticParams,
        method: "VINEXT-FORBIDDEN-TRACE",
        params: { slug: "listed" },
        pathname: "/posts/listed",
        pattern: "/posts/:slug",
      });
      expect((await listed.response).status).toBe(405);
      expect(listed.handlerCalls).toEqual([]);
    });

    it("admits a listed param named __proto__", async () => {
      const ownProto = (value: string) =>
        JSON.parse(`{"__proto__":${JSON.stringify(value)}}`) as Record<string, string>;
      const generateStaticParams = () => [ownProto("listed")];
      const listed = dispatchClosedRoute({
        generateStaticParams,
        params: ownProto("listed"),
        pathname: "/x/listed",
        pattern: "/x/:__proto__",
      });
      expect((await listed.response).status).toBe(200);

      const unlisted = dispatchClosedRoute({
        generateStaticParams,
        params: ownProto("unlisted"),
        pathname: "/x/unlisted",
        pattern: "/x/:__proto__",
      });
      expect((await unlisted.response).status).toBe(404);
    });

    it("leaves a rejected param to the fallback rewrites when routing resumes", async () => {
      const ctx = createRequestContext({
        headersContext: {
          headers: new Headers(),
          cookies: new Map([["__prerender_bypass", "test-draft-secret"]]),
          draftModeSecret: "test-draft-secret",
        },
      });
      const cacheability: RouteCacheabilityState = {
        captureDeadlineAt: Date.now() + 10_000,
        mode: "admit",
      };
      const executionContext: ExecutionContextLike = { waitUntil() {} };
      Reflect.set(executionContext, CACHEABILITY_REQUEST_STATE, cacheability);
      const result = await runWithExecutionContext(executionContext, () =>
        runWithRequestContext(ctx, async () => {
          (await draftMode()).disable();
          const rejected = dispatchClosedRoute({
            generateStaticParams: () => [{ slug: "listed" }],
            handlerConfig: { fetchCache: "only-cache" },
            params: { slug: "unlisted" },
            pathname: "/posts/unlisted",
            pattern: "/posts/:slug",
            resumeRoutingAfterMiss: () => true,
          });
          const response = await rejected.response;
          return {
            fetchCacheMode: getRequestContext().currentFetchCacheMode,
            handlerCalls: rejected.handlerCalls,
            // The fallback rewrite's response sends the draft-mode transition.
            pendingDraftCookie: getDraftModeCookieHeader(),
            renderedNotFound: rejected.renderNotFound.mock.calls.length,
            response,
          };
        }),
      );
      expect(result.response.status).toBe(404);
      // Routing discards the response, so nothing keeps the fallback rewrite's
      // response out of the shared cache.
      expect(result.response.headers.has(VINEXT_ROUTE_MISS_HEADER)).toBe(false);
      expect(cacheability.finalResponseVetoReason).toBeUndefined();
      expect(result.response.headers.has("set-cookie")).toBe(false);
      expect(result.handlerCalls).toEqual([]);
      expect(result.renderedNotFound).toBe(0);
      expect(result.fetchCacheMode).toBeNull();
      expect(result.pendingDraftCookie).toContain("__prerender_bypass=;");
    });

    it("runs generateStaticParams with the route's fetchCache before an auto-OPTIONS response", async () => {
      let fetchStateAtGenerateTime: unknown = "unset";
      const result = await runWithRequestContext(createRequestContext(), async () => {
        const closed = dispatchClosedRoute({
          generateStaticParams() {
            const ctx = getRequestContext();
            fetchStateAtGenerateTime = {
              mode: ctx.currentFetchCacheMode,
              revalidate: ctx.currentFetchRevalidate,
            };
            return [{ slug: "listed" }];
          },
          // Next.js applies only the segment's fetchCache to the generator.
          handlerConfig: { fetchCache: "only-cache", revalidate: 60 },
          method: "OPTIONS",
          params: { slug: "listed" },
          pathname: "/posts/listed",
          pattern: "/posts/:slug",
        });
        return (await closed.response).status;
      });
      expect(result).toBe(204);
      expect(fetchStateAtGenerateTime).toEqual({
        mode: "only-cache",
        revalidate: null,
      });
    });

    // Next.js runs a route handler's generator in a generate-static-params
    // work unit with no root params, so a root param getter fails there.
    it("runs generateStaticParams without the request's root params", async () => {
      let rootParamError: unknown;
      const result = await runWithRequestContext(
        createRequestContext({ rootParams: { lang: "fr" } }),
        async () => {
          const closed = dispatchClosedRoute({
            async generateStaticParams() {
              try {
                return [{ lang: await getRootParam("lang") }];
              } catch (error) {
                rootParamError = error;
                return [];
              }
            },
            params: { lang: "fr" },
            pathname: "/fr/data",
            pattern: "/:lang/data",
          });
          return { status: (await closed.response).status, handlerCalls: closed.handlerCalls };
        },
      );
      expect(result).toEqual({ status: 404, handlerCalls: [] });
      expect(String(rootParamError)).toContain(
        "Route /[lang]/data used `import('next/root-params').lang()` inside `generateStaticParams`, but the `lang` parameter was not provided",
      );
    });

    it("keeps generateStaticParams' fetch state out of the request", async () => {
      const ctx = createRequestContext();
      await runWithRequestContext(ctx, async () => {
        const result = dispatchClosedRoute({
          generateStaticParams() {
            // What a tagged no-store fetch records.
            getRequestContext().currentRequestTags.push("generator-tag");
            getRequestContext().dynamicFetchUrls.add("https://example.com/generator");
            return [{ slug: "listed" }];
          },
          params: { slug: "listed" },
          pathname: "/posts/listed",
          pattern: "/posts/:slug",
        });
        expect((await result.response).status).toBe(200);
      });
      expect(ctx.currentRequestTags).not.toContain("generator-tag");
      expect([...ctx.dynamicFetchUrls]).toEqual([]);
    });

    it("keeps generateStaticParams' dynamic usage out of the request", async () => {
      const ctx = createRequestContext();
      await runWithRequestContext(ctx, async () => {
        const result = dispatchClosedRoute({
          generateStaticParams() {
            // What a no-store fetch records.
            markDynamicUsage();
            return [{ slug: "listed" }];
          },
          params: { slug: "listed" },
          pathname: "/posts/listed",
          pattern: "/posts/:slug",
        });
        expect((await result.response).status).toBe(200);
      });
      expect(ctx.dynamicUsageDetected).toBe(false);
      expect(ctx.renderDynamicLatch?.dynamic).toBe(false);
    });

    it("rejects request APIs in generateStaticParams, as Next.js does", async () => {
      const errors: string[] = [];
      const ctx = createRequestContext({
        headersContext: {
          headers: new Headers({ "x-listed-slug": "unlisted" }),
          cookies: new Map([["slug", "unlisted"]]),
        },
      });
      const result = await runWithRequestContext(ctx, async () => {
        const closed = dispatchClosedRoute({
          async generateStaticParams() {
            // A generator must not list the requested param from the request.
            const fromHeader = await headers().then(
              (requestHeaders) => requestHeaders.get("x-listed-slug"),
              (error: Error) => (errors.push(error.message), null),
            );
            const fromCookie = await cookies().then(
              (requestCookies) => requestCookies.get("slug")?.value,
              (error: Error) => (errors.push(error.message), null),
            );
            const fromConnection = await connection().then(
              () => "unlisted",
              (error: Error) => (errors.push(error.message), null),
            );
            const fromDraftMode = await draftMode().then(
              (draft) => (draft.isEnabled ? "listed" : "unlisted"),
              (error: Error) => (errors.push(error.message), null),
            );
            return [
              { slug: fromHeader ?? fromCookie ?? fromConnection ?? fromDraftMode ?? "listed" },
            ];
          },
          params: { slug: "unlisted" },
          pathname: "/posts/unlisted",
          pattern: "/posts/:slug",
        });
        return { status: (await closed.response).status, handlerCalls: closed.handlerCalls };
      });
      expect(result).toEqual({ status: 404, handlerCalls: [] });
      expect(errors).toHaveLength(4);
      for (const message of errors) {
        expect(message).toContain("inside `generateStaticParams`");
      }
    });

    it("resolves io() and rejects revalidation in generateStaticParams, as Next.js does", async () => {
      const errors: string[] = [];
      const renderSignal = new AbortController().signal;
      // A Cache Components prerender would otherwise hang the generator's io().
      const result = await runWithRequestContext(createRequestContext(), () =>
        workUnitAsyncStorage.run({ type: "prerender", renderSignal }, async () => {
          const closed = dispatchClosedRoute({
            async generateStaticParams() {
              await io();
              for (const revalidate of [
                () => revalidateTag("posts"),
                () => revalidatePath("/posts"),
                // A cached function the generator calls runs in a cache work unit.
                () => workUnitAsyncStorage.run({ type: "cache" }, () => revalidateTag("cached")),
              ]) {
                try {
                  revalidate();
                } catch (error) {
                  errors.push((error as Error).message);
                }
              }
              return [{ slug: "listed" }];
            },
            params: { slug: "unlisted" },
            pathname: "/posts/unlisted",
            pattern: "/posts/:slug",
          });
          return (await closed.response).status;
        }),
      );
      expect(result).toBe(404);
      // Next.js: revalidate() in packages/next/src/server/web/spec-extension/revalidate.ts
      const learnMore = "Learn more: https://nextjs.org/docs/messages/revalidate-in-use-cache";
      expect(errors).toEqual([
        `Route "/posts/[slug]": \`revalidateTag("posts")\` can't be called inside \`generateStaticParams\`. Call it from a Server Action or Route Handler instead.\n${learnMore}`,
        `Route "/posts/[slug]": \`revalidatePath("/posts")\` can't be called inside \`generateStaticParams\`. Call it from a Server Action or Route Handler instead.\n${learnMore}`,
        // The cached function's work unit is the innermost, so its error wins.
        `Route "/posts/[slug]": \`revalidateTag("cached")\` can't be called inside a cached function. Call it from a Server Action or Route Handler instead.\n${learnMore}`,
      ]);
    });

    it("finishes generateStaticParams' after() work before checking its params, as Next.js does", async () => {
      const finished: string[] = [];
      const status = await runWithRequestContext(createRequestContext(), async () => {
        const closed = dispatchClosedRoute({
          generateStaticParams() {
            after(() => {
              finished.push("callback");
            });
            after(
              new Promise<void>((resolve) => setTimeout(resolve, 5)).then(() => {
                finished.push("promise");
              }),
            );
            return [{ slug: "listed" }];
          },
          params: { slug: "unlisted" },
          pathname: "/posts/unlisted",
          pattern: "/posts/:slug",
        });
        return (await closed.response).status;
      });
      expect(status).toBe(404);
      expect(finished.sort()).toEqual(["callback", "promise"]);
    });

    it("fails generateStaticParams when its after() work fails, as Next.js does", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const result = await runWithRequestContext(createRequestContext(), async () => {
          const closed = dispatchClosedRoute({
            generateStaticParams() {
              after(() => {
                throw new Error("after task failed");
              });
              return [{ slug: "listed" }];
            },
            params: { slug: "unlisted" },
            pathname: "/posts/unlisted",
            pattern: "/posts/:slug",
          });
          return closed.response.then(
            (response) => ({ status: response.status }),
            (error: unknown) => ({ error: (error as Error).message }),
          );
        });
        expect(result).toEqual({ error: "after task failed" });
      } finally {
        consoleError.mockRestore();
      }
    });

    it("drops a failed generateStaticParams' after() callbacks, as Next.js does", async () => {
      const waitUntil: Promise<unknown>[] = [];
      const callback = vi.fn();
      const ctx = createRequestContext({
        executionContext: { waitUntil: (promise) => waitUntil.push(promise) },
      });
      const error = await runWithRequestContext(ctx, () => {
        const closed = dispatchClosedRoute({
          generateStaticParams() {
            after(callback);
            // One registered by an after() promise once the generator failed.
            after(
              new Promise<void>((resolve) => setTimeout(resolve, 5)).then(() => after(callback)),
            );
            throw new Error("generation failed");
          },
          params: { slug: "unlisted" },
          pathname: "/posts/unlisted",
          pattern: "/posts/:slug",
        });
        return closed.response.then(
          () => null,
          (reason: unknown) => (reason as Error).message,
        );
      });
      expect(error).toBe("generation failed");
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Nothing the generator registered keeps the request waiting.
      const settled = await Promise.race([
        Promise.all(waitUntil).then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 50)),
      ]);
      expect(settled).toBe(true);
      expect(callback).not.toHaveBeenCalled();
    });

    it("keeps generateStaticParams' cacheForRequest values out of the request", async () => {
      const readSlug = cacheForRequest(() => ({ slug: "unlisted" }));
      const ctx = createRequestContext();
      const result = await runWithRequestContext(ctx, async () => {
        // The request computed a value before routing checked its params.
        const requestValue = readSlug();
        let generatorValue: unknown;
        const closed = dispatchClosedRoute({
          generateStaticParams() {
            generatorValue = readSlug();
            return [{ slug: "listed" }];
          },
          params: { slug: "unlisted" },
          pathname: "/posts/unlisted",
          pattern: "/posts/:slug",
        });
        const status = (await closed.response).status;
        return { generatorValue, readsAfter: readSlug() === requestValue, requestValue, status };
      });
      expect(result.status).toBe(404);
      expect(result.generatorValue).not.toBe(result.requestValue);
      expect(result.readsAfter).toBe(true);
    });

    async function withCountingServer(run: (url: string) => Promise<void>): Promise<number> {
      // The request handler installs it before user code runs.
      ensureFetchPatch();
      let hits = 0;
      const server = createServer((_request, response) => {
        hits += 1;
        response.end(String(hits));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/slugs`);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
      return hits;
    }

    it("memoizes a route generator's repeated fetches", async () => {
      const hits = await withCountingServer(async (url) => {
        const response = await runWithRequestContext(
          createRequestContext(),
          async () =>
            dispatchClosedRoute({
              async generateStaticParams() {
                await (await fetch(url)).text();
                await (await fetch(url)).text();
                return [{ slug: "listed" }];
              },
              params: { slug: "unlisted" },
              pathname: "/posts/unlisted",
              pattern: "/posts/:slug",
            }).response,
        );
        expect(response.status).toBe(404);
      });
      expect(hits).toBe(1);
    });

    it("keeps an on-demand revalidation from refreshing generateStaticParams' cached data", async () => {
      const hits = await withCountingServer(async (url) => {
        for (const isOnDemandRevalidate of [false, true]) {
          const response = await runWithRequestContext(
            createRequestContext({ isOnDemandRevalidate }),
            async () =>
              dispatchClosedRoute({
                async generateStaticParams() {
                  await (await fetch(url, { cache: "force-cache" })).text();
                  return [{ slug: "listed" }];
                },
                params: { slug: "unlisted" },
                pathname: "/posts/unlisted",
                pattern: "/posts/:slug",
              }).response,
          );
          expect(response.status).toBe(404);
        }
      });
      // Next.js runs generateStaticParams outside the revalidation, so the
      // generator reads its cached fetch.
      expect(hits).toBe(1);
    });

    it("tags generateStaticParams' fetches with the route's implicit tags, as Next.js does", async () => {
      const hits = await withCountingServer(async (url) => {
        for (let request = 0; request < 2; request++) {
          const response = await runWithRequestContext(
            createRequestContext(),
            async () =>
              dispatchClosedRoute({
                async generateStaticParams() {
                  await (await fetch(url, { cache: "force-cache" })).text();
                  return [{ slug: "listed" }];
                },
                params: { slug: "unlisted" },
                pathname: "/tagged-posts/unlisted",
                pattern: "/tagged-posts/:slug",
              }).response,
          );
          expect(response.status).toBe(404);
          // revalidatePath() expires the cached fetch through a layout's tag.
          if (request === 0) revalidatePath("/tagged-posts", "layout");
        }
      });
      expect(hits).toBe(2);
    });

    it("lets a cached function generateStaticParams calls read draft mode, as Next.js does", async () => {
      const readDraftMode = registerCachedFunction(
        async () => (await draftMode()).isEnabled,
        "test:static-params-draft-mode",
      );
      let isEnabled: unknown;
      const status = await runWithRequestContext(createRequestContext(), async () => {
        const listed = dispatchClosedRoute({
          async generateStaticParams() {
            isEnabled = await readDraftMode();
            return [{ slug: "listed" }];
          },
          params: { slug: "listed" },
          pathname: "/posts/listed",
          pattern: "/posts/:slug",
        });
        return (await listed.response).status;
      });
      expect(status).toBe(200);
      // Without a request, draft mode is disabled.
      expect(isEnabled).toBe(false);
    });

    it("fails a cached function that catches connection() in generateStaticParams, as Next.js does", async () => {
      const readConnection = registerCachedFunction(async () => {
        try {
          await connection();
        } catch {
          // Catching the error does not make the result cacheable.
        }
        return "cached";
      }, "test:static-params-caught-connection");
      let outcome = "";
      const status = await runWithRequestContext(createRequestContext(), async () => {
        const listed = dispatchClosedRoute({
          async generateStaticParams() {
            outcome = await readConnection().then(
              () => "stored",
              (error: Error) => error.message,
            );
            return [{ slug: "listed" }];
          },
          params: { slug: "listed" },
          pathname: "/posts/listed",
          pattern: "/posts/:slug",
        });
        return (await listed.response).status;
      });
      expect(status).toBe(200);
      expect(outcome).toBe(
        'Route "/posts/[slug]": `connection()` can\'t be called inside `"use cache"` because cached functions may run during prerendering, without an incoming request. Call it outside the cached function.\nLearn more: https://nextjs.org/docs/messages/next-request-in-use-cache',
      );
    });

    it('rejects "use cache: private" in generateStaticParams, as Next.js does', async () => {
      let calls = 0;
      const readPrivate = registerCachedFunction(
        async () => `private ${++calls}`,
        "test:static-params-private-cache",
        "private",
      );
      let outcome = "";
      const status = await runWithRequestContext(createRequestContext(), async () => {
        // The request's own private cache entry.
        expect(await readPrivate()).toBe("private 1");
        const listed = dispatchClosedRoute({
          async generateStaticParams() {
            try {
              outcome = await readPrivate();
            } catch (error) {
              outcome = (error as Error).message;
            }
            return [{ slug: "listed" }];
          },
          params: { slug: "listed" },
          pathname: "/posts/listed",
          pattern: "/posts/:slug",
        });
        return (await listed.response).status;
      });
      expect(status).toBe(200);
      expect(outcome).toBe(
        'Route "/posts/[slug]": `"use cache: private"` needs an active request, so it can\'t be used during `generateStaticParams` or other build-time contexts. Move it to a request-time component or function.\nLearn more: https://nextjs.org/docs/messages/use-cache-private-composition',
      );
      expect(calls).toBe(1);
    });

    it("keeps middleware's draft-mode disable on a rejected param's rendered 404", async () => {
      const ctx = createRequestContext({
        headersContext: {
          headers: new Headers(),
          cookies: new Map([["__prerender_bypass", "test-draft-secret"]]),
          draftModeSecret: "test-draft-secret",
        },
      });
      const response = await runWithRequestContext(ctx, async () => {
        (await draftMode()).disable();
        return dispatchClosedRoute({
          generateStaticParams: () => [{ slug: "listed" }],
          params: { slug: "unlisted" },
          pathname: "/posts/unlisted",
          pattern: "/posts/:slug",
        }).response;
      });
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("not found page");
      expect(response.headers.get("set-cookie")).toContain("__prerender_bypass=;");
    });

    it("compares decoded params as Next.js does", async () => {
      const generateStaticParams = () => [{ slug: "public post" }];
      const listed = dispatchClosedRoute({
        generateStaticParams,
        params: { slug: "public post" },
        pathname: "/posts/public%20post",
        pattern: "/posts/:slug",
      });
      expect((await listed.response).status).toBe(200);
      expect(listed.handlerCalls).toEqual([{ slug: "public post" }]);

      // `/posts/public%2520post` decodes to an unlisted value.
      const unlisted = dispatchClosedRoute({
        generateStaticParams,
        params: { slug: "public%20post" },
        pathname: "/posts/public%2520post",
        pattern: "/posts/:slug",
      });
      const unlistedResponse = await unlisted.response;
      expect(unlistedResponse.status).toBe(404);
      expect(await unlistedResponse.text()).toBe("not found page");
      expect(unlistedResponse.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(unlisted.handlerCalls).toEqual([]);
    });

    it("rejects a missing optional catch-all the generated params do not list", async () => {
      const generateStaticParams = () => [{ slug: ["a"] }];
      const missing = dispatchClosedRoute({
        generateStaticParams,
        params: {},
        pathname: "/docs",
        pattern: "/docs/:slug*",
      });
      expect((await missing.response).status).toBe(404);
      expect(missing.handlerCalls).toEqual([]);

      const listed = dispatchClosedRoute({
        generateStaticParams,
        params: { slug: ["a"] },
        pathname: "/docs/a",
        pattern: "/docs/:slug*",
      });
      expect((await listed.response).status).toBe(200);
    });

    it("serves a cached response without calling generateStaticParams", async () => {
      const generateStaticParams = vi.fn(() => [{ slug: "listed" }]);
      const cached = dispatchClosedRoute({
        cached: true,
        generateStaticParams,
        params: { slug: "listed" },
        pathname: "/posts/listed",
        pattern: "/posts/:slug",
      });
      const response = await cached.response;
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("cached");
      expect(generateStaticParams).not.toHaveBeenCalled();
    });

    it("admits any param without generateStaticParams in dev, as Next.js does", async () => {
      const result = dispatchClosedRoute({
        isProduction: false,
        params: { slug: "anything" },
        pathname: "/posts/anything",
        pattern: "/posts/:slug",
      });
      expect((await result.response).status).toBe(200);
      expect(result.renderNotFound).not.toHaveBeenCalled();
    });

    it("drops a route-miss marker from a stored route response", async () => {
      const stored = buildCachedRouteValue("cached");
      stored.headers[VINEXT_ROUTE_MISS_HEADER] = "1";
      const response = await dispatchAppRouteHandler({
        cleanPathname: "/api/stored",
        clearRequestContext() {},
        draftModeSecret: "test-secret",
        isDevelopment: false,
        isProduction: true,
        isrGet: async () => buildISRCacheEntry(stored),
        isrRouteKey: (path) => path,
        isrSet: async () => {},
        middlewareContext: { headers: null, status: null },
        params: null,
        request: new Request("https://example.com/api/stored"),
        route: {
          pattern: "/api/stored",
          routeSegments: ["api", "stored"],
          routeHandler: { revalidate: 60, GET: () => new Response("live") },
        },
        scheduleBackgroundRegeneration() {},
        searchParams: new URLSearchParams(),
      });
      await expect(response.text()).resolves.toBe("cached");
      expect(response.headers.has(VINEXT_ROUTE_MISS_HEADER)).toBe(false);
    });

    it.each([
      {
        name: "mutable headers",
        GET: () => new Response("ok", { headers: { [VINEXT_ROUTE_MISS_HEADER]: "1" } }),
      },
      {
        // As on a proxied fetch() response.
        name: "immutable headers",
        GET: () => {
          const response = new Response("ok", { headers: { [VINEXT_ROUTE_MISS_HEADER]: "1" } });
          response.headers.delete = () => {
            throw new TypeError("immutable");
          };
          return response;
        },
      },
      {
        name: "headers its body's producer sets",
        GET: () => {
          let response: Response;
          const body = new ReadableStream(
            {
              pull(controller) {
                response.headers.set(VINEXT_ROUTE_MISS_HEADER, "1");
                controller.enqueue(new TextEncoder().encode("ok"));
                controller.close();
              },
            },
            // Pull only once the body is read.
            { highWaterMark: 0 },
          );
          response = new Response(body);
          return response;
        },
      },
    ])("drops a route-miss marker a handler sets on $name", async ({ GET }) => {
      const response = await dispatchAppRouteHandler({
        cleanPathname: "/api/forged",
        clearRequestContext() {},
        draftModeSecret: "test-secret",
        isDevelopment: false,
        isProduction: true,
        isrGet: async () => null,
        isrRouteKey: (path) => path,
        isrSet: async () => {},
        middlewareContext: { headers: null, status: null },
        params: null,
        request: new Request("https://example.com/api/forged"),
        route: {
          pattern: "/api/forged",
          routeSegments: ["api", "forged"],
          // Cacheable, so the response is completed before it's returned.
          routeHandler: { revalidate: 60, GET },
        },
        scheduleBackgroundRegeneration() {},
        searchParams: new URLSearchParams(),
      });
      await expect(response.text()).resolves.toBe("ok");
      expect(response.headers.has(VINEXT_ROUTE_MISS_HEADER)).toBe(false);
    });

    it("stores a regenerated response without a route-miss marker the handler set", async () => {
      let scheduledRender: (() => Promise<void>) | undefined;
      const write = vi.fn();
      await dispatchAppRouteHandler({
        cleanPathname: "/api/forged-stale",
        clearRequestContext() {},
        draftModeSecret: "test-secret",
        isDevelopment: false,
        isProduction: true,
        isrGet: async () => buildISRCacheEntry(buildCachedRouteValue("stale"), true),
        isrRouteKey: (path) => path,
        isrSet: write,
        middlewareContext: { headers: null, status: null },
        params: null,
        request: new Request("https://example.com/api/forged-stale"),
        route: {
          pattern: "/api/forged-stale",
          routeSegments: ["api", "forged-stale"],
          routeHandler: {
            revalidate: 60,
            GET: () => {
              let response: Response;
              const body = new ReadableStream(
                {
                  pull(controller) {
                    response.headers.set(VINEXT_ROUTE_MISS_HEADER, "1");
                    controller.enqueue(new TextEncoder().encode("regenerated"));
                    controller.close();
                  },
                },
                { highWaterMark: 0 },
              );
              response = new Response(body, { headers: { [VINEXT_ROUTE_MISS_HEADER]: "1" } });
              return response;
            },
          },
        },
        scheduleBackgroundRegeneration(_key, renderFn) {
          scheduledRender = renderFn;
        },
        searchParams: new URLSearchParams(),
      });
      await scheduledRender?.();
      expect(write).toHaveBeenCalledTimes(1);
      expect(write.mock.calls[0][1].headers).not.toHaveProperty(VINEXT_ROUTE_MISS_HEADER);
    });

    it("renders the 404 without the route's fetch defaults or tags", async () => {
      let fetchState: unknown = null;
      await runWithRequestContext(createRequestContext(), async () => {
        setCurrentFetchSoftTags(["_N_T_/posts/unlisted"]);
        const rejected = dispatchClosedRoute({
          generateStaticParams: () => [{ slug: "listed" }],
          handlerConfig: { fetchCache: "force-cache", revalidate: 60 },
          params: { slug: "unlisted" },
          pathname: "/posts/unlisted",
          pattern: "/posts/:slug",
          async renderNotFound() {
            const context = getRequestContext();
            fetchState = {
              cacheMode: context.currentFetchCacheMode,
              forceDynamic: context.currentForceDynamicFetchDefault,
              revalidate: context.currentFetchRevalidate,
              softTags: context.currentFetchSoftTags,
            };
            return new Response("not found page", { status: 404 });
          },
        });
        expect((await rejected.response).status).toBe(404);
      });

      // As for an unmatched URL.
      expect(fetchState).toEqual({
        cacheMode: null,
        forceDynamic: false,
        revalidate: null,
        softTags: [],
      });
    });

    it("keeps the 404 out of a split stage's shared cache under a public config policy", async () => {
      setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
      try {
        let rejected: ReturnType<typeof dispatchClosedRoute> | undefined;
        const response = await withResponseStageCacheability(
          {
            buildId: "build-a",
            cache: "shared",
            context: { waitUntil() {} },
            policyHeaders: [["Cloudflare-CDN-Cache-Control", "public, s-maxage=3600"]],
            rawManifest: null,
            registerCacheAdapters() {},
            request: new Request("https://example.com/posts/unlisted"),
            resolvedRoutePathname: "/posts/unlisted",
          },
          (context) =>
            runWithExecutionContext(context, () => {
              rejected = dispatchClosedRoute({
                generateStaticParams: () => [{ slug: "listed" }],
                params: { slug: "unlisted" },
                pathname: "/posts/unlisted",
                pattern: "/posts/:slug",
              });
              return rejected.response;
            }),
        );

        expect(response.status).toBe(404);
        expect(rejected?.handlerCalls).toEqual([]);
        expect(response.headers.get("cloudflare-cdn-cache-control")).toBeNull();
        expect(response.headers.get("cache-control")).toBe("no-store, must-revalidate");
        // The request stage reads the marker to reassert the never-cache policy.
        expect(response.headers.get(VINEXT_ROUTE_MISS_HEADER)).toBe("1");
      } finally {
        setCdnCacheAdapter(new DefaultCdnCacheAdapter());
      }
    });
  });

  // Matches Next.js behavior: route handlers on non-dynamic routes receive
  // `context.params` as null (not `{}`). User code typically does
  // `const resolved = params ? await params : null`, and the resolved value
  // is observable through tests like `expect(meta.params).toEqual(null)`.
  // Ported from Next.js: test/e2e/app-dir/app-routes/app-custom-routes.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-routes/app-custom-routes.test.ts#L424-L431
  it("passes params: null to route handlers on non-dynamic routes", async () => {
    let receivedParams: unknown = "untouched";
    const route = {
      pattern: "/api/static",
      routeHandler: {
        GET(_request: Request, context: { params: unknown }) {
          receivedParams = context.params;
          return new Response("ok");
        },
      },
      routeSegments: ["api", "static"],
    };

    await dispatchAppRouteHandler({
      cleanPathname: "/api/static",
      clearRequestContext() {},
      draftModeSecret: "test-draft-secret",
      i18n: null,
      isDevelopment: false,
      isProduction: true,
      async isrGet() {
        return null;
      },
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {},
      middlewareContext: { headers: null, status: null },
      middlewareRequestHeaders: null,
      params: null,
      request: new Request("https://example.com/api/static"),
      route,
      scheduleBackgroundRegeneration() {},
      searchParams: new URLSearchParams(),
    });

    expect(receivedParams).toBeNull();
  });

  it("names the route in cache-scope errors during stale regeneration, as Next.js does", async () => {
    // Next.js restores the route's work store for the regeneration, so its
    // cache-scope errors name the route: use-cache-messages.ts.
    const connectInCache = registerCachedFunction(async () => {
      await connection();
      return "connected";
    }, "test:route-handler-regeneration-connection");
    let message = "";
    let scheduledRender: (() => Promise<void>) | undefined;
    await dispatchAppRouteHandler({
      cleanPathname: "/api/posts/1",
      clearRequestContext() {},
      draftModeSecret: "test-draft-secret",
      isDevelopment: false,
      isProduction: true,
      isrGet: async () => buildISRCacheEntry(buildCachedRouteValue("stale"), true),
      isrRouteKey: (path) => path,
      async isrSet() {},
      middlewareContext: { headers: null, status: null },
      params: { id: "1" },
      request: new Request("https://example.com/api/posts/1"),
      route: {
        pattern: "/api/posts/:id",
        routeSegments: ["api", "posts", "[id]"],
        routeHandler: {
          revalidate: 60,
          async GET() {
            message = await connectInCache().then(
              () => "stored",
              (error: Error) => error.message,
            );
            return new Response("regenerated");
          },
        },
      },
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRender = renderFn;
      },
      searchParams: new URLSearchParams(),
    });
    expect(message).toBe("");
    await scheduledRender?.();
    expect(message).toBe(
      'Route "/api/posts/[id]": `connection()` can\'t be called inside `"use cache"` because cached functions may run during prerendering, without an incoming request. Call it outside the cached function.\nLearn more: https://nextjs.org/docs/messages/next-request-in-use-cache',
    );
  });

  it("attaches App Router route context when stale route handler cache schedules regeneration", async () => {
    const handlerSpy = vi.fn(() => new Response("regenerated"));
    let scheduledContext:
      | {
          routerKind: "App Router";
          routePath: string;
          routeType: "route";
        }
      | undefined;

    const response = await dispatchAppRouteHandler({
      cleanPathname: "/api/stale",
      clearRequestContext() {},
      draftModeSecret: "test-draft-secret",
      i18n: null,
      isDevelopment: false,
      isProduction: true,
      async isrGet() {
        return buildISRCacheEntry(buildCachedRouteValue("stale"), true);
      },
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {
        throw new Error("stale response should not synchronously write route cache");
      },
      middlewareContext: { headers: null, status: null },
      middlewareRequestHeaders: null,
      params: {},
      request: new Request("https://example.com/api/stale"),
      route: {
        pattern: "/api/stale",
        routeHandler: {
          GET: handlerSpy,
          revalidate: 60,
        },
        routeSegments: ["api", "stale"],
      },
      scheduleBackgroundRegeneration(_key, _renderFn, errorContext) {
        scheduledContext = errorContext;
      },
      searchParams: new URLSearchParams(),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("x-vinext-cache")).toBe("STALE");
    await expect(response.text()).resolves.toBe("stale");
    expect(handlerSpy).not.toHaveBeenCalled();
    expect(scheduledContext).toEqual({
      routerKind: "App Router",
      routePath: "/api/stale",
      routeType: "route",
    });
  });

  // Parity with upstream's app-route module: `dynamic = "force-dynamic"` sets
  // `workStore.forceDynamic`, which patch-fetch turns into a no-store default
  // for fetches without explicit cache config — for route handlers as well as
  // pages.
  it("applies the force-dynamic fetch default before invoking the route handler", async () => {
    const fetchCacheShims = await import("../packages/vinext/src/shims/fetch-cache.js");
    const modeSpy = vi.spyOn(fetchCacheShims, "setCurrentFetchCacheMode");
    const revalidateSpy = vi.spyOn(fetchCacheShims, "setCurrentFetchRevalidate");
    const forceDynamicSpy = vi.spyOn(fetchCacheShims, "setCurrentForceDynamicFetchDefault");

    let forceDynamicDefaultAtHandlerTime: boolean | undefined;
    let fetchCacheModeAtHandlerTime: unknown = "unset";

    const response = await dispatchAppRouteHandler({
      cleanPathname: "/api/force-dynamic",
      clearRequestContext() {},
      draftModeSecret: "test-draft-secret",
      i18n: null,
      isDevelopment: false,
      isProduction: true,
      async isrGet() {
        throw new Error("force-dynamic handler should not read route cache");
      },
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {
        throw new Error("force-dynamic handler should not write route cache");
      },
      middlewareContext: { headers: null, status: null },
      middlewareRequestHeaders: null,
      params: {},
      request: new Request("https://example.com/api/force-dynamic"),
      route: {
        pattern: "/api/force-dynamic",
        routeHandler: {
          dynamic: "force-dynamic",
          GET() {
            forceDynamicDefaultAtHandlerTime = forceDynamicSpy.mock.calls.at(-1)?.[0];
            fetchCacheModeAtHandlerTime = modeSpy.mock.calls.at(-1)?.[0];
            return new Response("dynamic");
          },
        },
        routeSegments: ["api", "force-dynamic"],
      },
      scheduleBackgroundRegeneration() {
        throw new Error("force-dynamic handler should not schedule regeneration");
      },
      searchParams: new URLSearchParams(),
    });

    expect(response.status).toBe(200);
    expect(forceDynamicDefaultAtHandlerTime).toBe(true);
    expect(fetchCacheModeAtHandlerTime).toBeNull();
    expect(revalidateSpy).toHaveBeenCalledWith(null);

    modeSpy.mockRestore();
    revalidateSpy.mockRestore();
    forceDynamicSpy.mockRestore();
  });

  it("applies the handler's explicit fetchCache export without the force-dynamic default", async () => {
    const fetchCacheShims = await import("../packages/vinext/src/shims/fetch-cache.js");
    const modeSpy = vi.spyOn(fetchCacheShims, "setCurrentFetchCacheMode");
    const revalidateSpy = vi.spyOn(fetchCacheShims, "setCurrentFetchRevalidate");
    const forceDynamicSpy = vi.spyOn(fetchCacheShims, "setCurrentForceDynamicFetchDefault");

    let forceDynamicDefaultAtHandlerTime: boolean | undefined;
    let fetchCacheModeAtHandlerTime: unknown = "unset";

    const response = await dispatchAppRouteHandler({
      cleanPathname: "/api/segment-fetch-cache",
      clearRequestContext() {},
      draftModeSecret: "test-draft-secret",
      i18n: null,
      isDevelopment: false,
      isProduction: false,
      async isrGet() {
        return null;
      },
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {},
      middlewareContext: { headers: null, status: null },
      middlewareRequestHeaders: null,
      params: {},
      request: new Request("https://example.com/api/segment-fetch-cache"),
      route: {
        pattern: "/api/segment-fetch-cache",
        routeHandler: {
          fetchCache: "force-cache",
          GET() {
            forceDynamicDefaultAtHandlerTime = forceDynamicSpy.mock.calls.at(-1)?.[0];
            fetchCacheModeAtHandlerTime = modeSpy.mock.calls.at(-1)?.[0];
            return new Response("cached-fetches");
          },
        },
        routeSegments: ["api", "segment-fetch-cache"],
      },
      scheduleBackgroundRegeneration() {
        throw new Error("uncached handler should not schedule regeneration");
      },
      searchParams: new URLSearchParams(),
    });

    expect(response.status).toBe(200);
    expect(forceDynamicDefaultAtHandlerTime).toBe(false);
    expect(fetchCacheModeAtHandlerTime).toBe("force-cache");
    expect(revalidateSpy).toHaveBeenCalledWith(null);

    modeSpy.mockRestore();
    revalidateSpy.mockRestore();
    forceDynamicSpy.mockRestore();
  });

  it("re-applies the handler's fetch cache mode inside the background regeneration context", async () => {
    const fetchCacheShims = await import("../packages/vinext/src/shims/fetch-cache.js");
    const modeSpy = vi.spyOn(fetchCacheShims, "setCurrentFetchCacheMode");
    const revalidateSpy = vi.spyOn(fetchCacheShims, "setCurrentFetchRevalidate");
    const forceDynamicSpy = vi.spyOn(fetchCacheShims, "setCurrentForceDynamicFetchDefault");

    let scheduledRender: (() => Promise<void>) | undefined;
    let forceDynamicDefaultAtRegenTime: boolean | undefined;
    let fetchCacheModeAtRegenTime: unknown = "unset";
    let afterRan = false;

    const response = await dispatchAppRouteHandler({
      cleanPathname: "/api/stale-fetch-cache",
      clearRequestContext() {},
      draftModeSecret: "test-draft-secret",
      i18n: null,
      isDevelopment: false,
      isProduction: true,
      async isrGet() {
        return buildISRCacheEntry(buildCachedRouteValue("stale"), true);
      },
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {},
      middlewareContext: { headers: null, status: null },
      middlewareRequestHeaders: null,
      params: {},
      request: new Request("https://example.com/api/stale-fetch-cache"),
      route: {
        pattern: "/api/stale-fetch-cache",
        routeHandler: {
          fetchCache: "force-cache",
          revalidate: 60,
          GET() {
            forceDynamicDefaultAtRegenTime = forceDynamicSpy.mock.calls.at(-1)?.[0];
            fetchCacheModeAtRegenTime = modeSpy.mock.calls.at(-1)?.[0];
            after(() => {
              afterRan = true;
            });
            return new Response("regenerated");
          },
        },
        routeSegments: ["api", "stale-fetch-cache"],
      },
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRender = renderFn;
      },
      searchParams: new URLSearchParams(),
    });

    expect(response.headers.get("x-vinext-cache")).toBe("STALE");
    expect(typeof scheduledRender).toBe("function");
    if (typeof scheduledRender !== "function") {
      throw new Error("expected stale route handler cache to schedule regeneration");
    }

    await scheduledRender();

    expect(forceDynamicDefaultAtRegenTime).toBe(false);
    expect(fetchCacheModeAtRegenTime).toBe("force-cache");
    expect(revalidateSpy).toHaveBeenLastCalledWith(60);
    expect(afterRan).toBe(true);

    modeSpy.mockRestore();
    revalidateSpy.mockRestore();
    forceDynamicSpy.mockRestore();
  });

  // Next.js's ResponseCache doesn't resolve the previous entry for an
  // on-demand revalidation, so the handler runs in the foreground and is stored.
  it.each([
    { isStale: false, name: "fresh" },
    { isStale: true, name: "stale" },
  ])(
    "regenerates a $name entry in the foreground for an on-demand revalidation",
    async ({ isStale }) => {
      const readPolicy: boolean[] = [];
      const isrGet = vi.fn(async () =>
        buildISRCacheEntry(buildCachedRouteValue("stored"), isStale),
      );
      let releaseWrite!: () => void;
      const writeReleased = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      const isrSet = vi.fn((_key: string, ..._rest: unknown[]) => writeReleased);
      const scheduleBackgroundRegeneration = vi.fn();

      await runWithRequestContext(
        createRequestContext({ isOnDemandRevalidate: true }),
        async () => {
          let dispatched = false;
          const pending = dispatchAppRouteHandler({
            cleanPathname: "/api/on-demand",
            clearRequestContext() {},
            draftModeSecret: "test-draft-secret",
            i18n: null,
            isDevelopment: false,
            isProduction: true,
            isrGet,
            isrRouteKey(pathname) {
              return "route:" + pathname;
            },
            isrSet,
            middlewareContext: { headers: null, status: null },
            middlewareRequestHeaders: null,
            params: {},
            request: new Request("https://example.com/api/on-demand", {
              headers: { [PRERENDER_REVALIDATE_HEADER]: getRevalidateSecret() },
            }),
            route: {
              pattern: "/api/on-demand",
              routeHandler: {
                revalidate: 60,
                GET() {
                  readPolicy.push(_isOnDemandRevalidate());
                  return new Response("regenerated");
                },
              },
              routeSegments: ["api", "on-demand"],
            },
            scheduleBackgroundRegeneration,
            searchParams: new URLSearchParams(),
          }).then((response) => {
            dispatched = true;
            return response;
          });
          // Like Next.js, it answers only once the regenerated entry is stored.
          await vi.waitFor(() => expect(isrSet).toHaveBeenCalled());
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(dispatched).toBe(false);
          releaseWrite();
          const response = await pending;
          expect(await response.text()).toBe("regenerated");
        },
      );

      expect(isrGet).not.toHaveBeenCalled();
      expect(scheduleBackgroundRegeneration).not.toHaveBeenCalled();
      expect(readPolicy).toEqual([true]);
      expect(isrSet).toHaveBeenCalledTimes(1);
      expect(isrSet.mock.calls[0]?.[0]).toBe("route:/api/on-demand");
    },
  );

  // Next.js stores an ISR route's regenerated response whatever its status.
  it.each([400, 500])("stores a %s response from an on-demand revalidation", async (status) => {
    const isrSet = vi.fn(async (_key: string, ..._rest: unknown[]) => {});
    const response = await runWithRequestContext(
      createRequestContext({ isOnDemandRevalidate: true }),
      () =>
        dispatchAppRouteHandler({
          cleanPathname: "/api/on-demand",
          clearRequestContext() {},
          draftModeSecret: "test-draft-secret",
          i18n: null,
          isDevelopment: false,
          isProduction: true,
          isrGet: async () => null,
          isrRouteKey(pathname) {
            return "route:" + pathname;
          },
          isrSet,
          middlewareContext: { headers: null, status: null },
          middlewareRequestHeaders: null,
          params: {},
          request: new Request("https://example.com/api/on-demand", {
            headers: { [PRERENDER_REVALIDATE_HEADER]: getRevalidateSecret() },
          }),
          route: {
            pattern: "/api/on-demand",
            routeHandler: {
              revalidate: 60,
              GET: () => new Response("regenerated error", { status }),
            },
            routeSegments: ["api", "on-demand"],
          },
          scheduleBackgroundRegeneration: vi.fn(),
          searchParams: new URLSearchParams(),
        }),
    );

    expect(response.status).toBe(status);
    await expect.poll(() => isrSet.mock.calls.length).toBe(1);
    expect((isrSet.mock.calls[0]?.[1] as { status?: number } | undefined)?.status).toBe(status);
  });

  // Next.js batches ResponseCache work by its key and isOnDemandRevalidate, so
  // concurrent on-demand revalidations of one route share a run and a write.
  it("shares one handler run between concurrent on-demand revalidations", async () => {
    let runs = 0;
    let releaseRun!: () => void;
    const runReleased = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    const isrSet = vi.fn(async (_key: string, ..._rest: unknown[]) => {});
    const revalidate = () =>
      runWithRequestContext(createRequestContext({ isOnDemandRevalidate: true }), () =>
        dispatchAppRouteHandler({
          cleanPathname: "/api/on-demand",
          clearRequestContext() {},
          draftModeSecret: "test-draft-secret",
          i18n: null,
          isDevelopment: false,
          isProduction: true,
          isrGet: async () => null,
          isrRouteKey(pathname) {
            return "route:" + pathname;
          },
          isrSet,
          middlewareContext: { headers: null, status: null },
          middlewareRequestHeaders: null,
          params: {},
          request: new Request("https://example.com/api/on-demand", {
            headers: { [PRERENDER_REVALIDATE_HEADER]: getRevalidateSecret() },
          }),
          route: {
            pattern: "/api/on-demand",
            routeHandler: {
              revalidate: 60,
              async GET() {
                runs++;
                await runReleased;
                return new Response("regenerated");
              },
            },
            routeSegments: ["api", "on-demand"],
          },
          scheduleBackgroundRegeneration: vi.fn(),
          searchParams: new URLSearchParams(),
        }),
      );

    const pending = [revalidate(), revalidate()];
    await vi.waitFor(() => expect(runs).toBe(1));
    releaseRun();
    const responses = await Promise.all(pending);

    expect(runs).toBe(1);
    expect(isrSet).toHaveBeenCalledTimes(1);
    expect(await Promise.all(responses.map((response) => response.text()))).toEqual([
      "regenerated",
      "regenerated",
    ]);
  });

  it("drains tag invalidation during stale route background regeneration", async () => {
    const previousHandler = getDataCacheHandler();
    let markInvalidationStarted!: () => void;
    const invalidationStarted = new Promise<void>((resolve) => {
      markInvalidationStarted = resolve;
    });
    let releaseInvalidation!: () => void;
    const invalidationGate = new Promise<void>((resolve) => {
      releaseInvalidation = resolve;
    });
    let invalidationFinished = false;
    let routeCacheWritten = false;
    let scheduledRender: (() => Promise<void>) | undefined;

    setDataCacheHandler({
      get: previousHandler.get.bind(previousHandler),
      set: previousHandler.set.bind(previousHandler),
      async revalidateTag() {
        markInvalidationStarted();
        await invalidationGate;
        invalidationFinished = true;
      },
    });

    try {
      const response = await dispatchAppRouteHandler({
        cleanPathname: "/api/stale-revalidate",
        clearRequestContext() {},
        draftModeSecret: "test-draft-secret",
        i18n: null,
        isDevelopment: false,
        isProduction: true,
        async isrGet() {
          return buildISRCacheEntry(buildCachedRouteValue("stale"), true);
        },
        isrRouteKey(pathname) {
          return "route:" + pathname;
        },
        async isrSet() {
          expect(invalidationFinished).toBe(true);
          routeCacheWritten = true;
        },
        middlewareContext: { headers: null, status: null },
        middlewareRequestHeaders: null,
        params: {},
        request: new Request("https://example.com/api/stale-revalidate"),
        route: {
          pattern: "/api/stale-revalidate",
          routeHandler: {
            revalidate: 60,
            GET() {
              expect(revalidateTag("dashboard", { expire: 0 })).toBeUndefined();
              return new Response("regenerated");
            },
          },
          routeSegments: ["api", "stale-revalidate"],
        },
        scheduleBackgroundRegeneration(_key, renderFn) {
          scheduledRender = renderFn;
        },
        searchParams: new URLSearchParams(),
      });

      expect(response.headers.get("x-vinext-cache")).toBe("STALE");
      if (!scheduledRender) {
        throw new Error("expected stale route handler cache to schedule regeneration");
      }

      const regenerationPromise = scheduledRender();
      await invalidationStarted;
      expect(routeCacheWritten).toBe(false);
      releaseInvalidation();
      await regenerationPromise;
      expect(routeCacheWritten).toBe(true);
    } finally {
      releaseInvalidation();
      setDataCacheHandler(previousHandler);
    }
  });

  // Next.js's patch-fetch waits for fresh data when a stale fetch entry is read
  // by a render whose result is stored ("wait for fresh data so it doesn't
  // persist a stale value"), so a regenerated route stores the fresh response.
  it("refetches a stale fetch entry in the foreground during stale route background regeneration", async () => {
    let hits = 0;
    const server = createServer((_request, response) => {
      hits += 1;
      response.end(`fresh-${hits}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/data`;
    const previousHandler = getDataCacheHandler();
    setDataCacheHandler({
      async get(_key, ctx) {
        if (ctx?.kind !== "FETCH") return null;
        return {
          lastModified: Date.now() - 120_000,
          cacheState: "stale",
          value: {
            kind: "FETCH",
            data: { headers: {}, body: Buffer.from("stale-data").toString("base64"), url },
            revalidate: 60,
          },
        };
      },
      async set() {},
      async revalidateTag() {},
    });
    let scheduledRender: (() => Promise<void>) | undefined;
    const isrSet = vi.fn();

    try {
      const response = await dispatchAppRouteHandler({
        cleanPathname: "/api/stale-fetch-regeneration",
        clearRequestContext() {},
        draftModeSecret: "test-draft-secret",
        i18n: null,
        isDevelopment: false,
        isProduction: true,
        async isrGet() {
          return buildISRCacheEntry(buildCachedRouteValue("stale"), true);
        },
        isrRouteKey(pathname) {
          return "route:" + pathname;
        },
        isrSet,
        middlewareContext: { headers: null, status: null },
        middlewareRequestHeaders: null,
        params: {},
        request: new Request("https://example.com/api/stale-fetch-regeneration"),
        route: {
          pattern: "/api/stale-fetch-regeneration",
          routeHandler: {
            revalidate: 60,
            async GET() {
              const upstream = await fetch(url, { next: { revalidate: 60 } });
              return new Response(await upstream.text());
            },
          },
          routeSegments: ["api", "stale-fetch-regeneration"],
        },
        scheduleBackgroundRegeneration(_key, renderFn) {
          scheduledRender = renderFn;
        },
        searchParams: new URLSearchParams(),
      });

      expect(response.headers.get("x-vinext-cache")).toBe("STALE");
      if (!scheduledRender) {
        throw new Error("expected stale route handler cache to schedule regeneration");
      }
      await scheduledRender();

      expect(isrSet).toHaveBeenCalledTimes(1);
      const stored = isrSet.mock.calls[0][1] as CachedRouteValue;
      expect(new TextDecoder().decode(stored.body)).toBe("fresh-1");
    } finally {
      setDataCacheHandler(previousHandler);
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("batches CDN purges queued during stale route background regeneration", async () => {
    const previousAdapter = getCdnCacheAdapter();
    const cdnCalls: string[][] = [];
    setCdnCacheAdapter(
      Object.assign(new DefaultCdnCacheAdapter(), {
        async revalidateTag(tags: string | string[]) {
          cdnCalls.push(Array.isArray(tags) ? tags : [tags]);
        },
      }),
    );
    let scheduledRender: (() => Promise<void>) | undefined;

    try {
      await dispatchAppRouteHandler({
        cleanPathname: "/api/stale-batch",
        clearRequestContext() {},
        draftModeSecret: "test-draft-secret",
        i18n: null,
        isDevelopment: false,
        isProduction: true,
        async isrGet() {
          return buildISRCacheEntry(buildCachedRouteValue("stale"), true);
        },
        isrRouteKey(pathname) {
          return "route:" + pathname;
        },
        async isrSet() {},
        middlewareContext: { headers: null, status: null },
        middlewareRequestHeaders: null,
        params: {},
        request: new Request("https://example.com/api/stale-batch"),
        route: {
          pattern: "/api/stale-batch",
          routeHandler: {
            revalidate: 60,
            GET() {
              revalidateTag("posts");
              revalidateTag("feed");
              return new Response("regenerated");
            },
          },
          routeSegments: ["api", "stale-batch"],
        },
        scheduleBackgroundRegeneration(_key, renderFn) {
          scheduledRender = renderFn;
        },
        searchParams: new URLSearchParams(),
      });

      if (!scheduledRender) {
        throw new Error("expected stale route handler cache to schedule regeneration");
      }
      await scheduledRender();
      expect(cdnCalls).toEqual([["posts", "feed"]]);
    } finally {
      setCdnCacheAdapter(previousAdapter);
    }
  });

  it("purges CDN tags revalidated by after() callbacks during stale route regeneration", async () => {
    const previousAdapter = getCdnCacheAdapter();
    const cdnCalls: string[][] = [];
    setCdnCacheAdapter(
      Object.assign(new DefaultCdnCacheAdapter(), {
        async revalidateTag(tags: string | string[]) {
          cdnCalls.push(Array.isArray(tags) ? tags : [tags]);
        },
      }),
    );
    let scheduledRender: (() => Promise<void>) | undefined;

    try {
      await dispatchAppRouteHandler({
        cleanPathname: "/api/stale-after",
        clearRequestContext() {},
        draftModeSecret: "test-draft-secret",
        i18n: null,
        isDevelopment: false,
        isProduction: true,
        async isrGet() {
          return buildISRCacheEntry(buildCachedRouteValue("stale"), true);
        },
        isrRouteKey(pathname) {
          return "route:" + pathname;
        },
        async isrSet() {},
        middlewareContext: { headers: null, status: null },
        middlewareRequestHeaders: null,
        params: {},
        request: new Request("https://example.com/api/stale-after"),
        route: {
          pattern: "/api/stale-after",
          routeHandler: {
            revalidate: 60,
            GET() {
              after(() => revalidateTag("late"));
              return new Response("regenerated");
            },
          },
          routeSegments: ["api", "stale-after"],
        },
        scheduleBackgroundRegeneration(_key, renderFn) {
          scheduledRender = renderFn;
        },
        searchParams: new URLSearchParams(),
      });

      if (!scheduledRender) {
        throw new Error("expected stale route handler cache to schedule regeneration");
      }
      await scheduledRender();
      await expect.poll(() => cdnCalls).toEqual([["late"]]);
    } finally {
      setCdnCacheAdapter(previousAdapter);
    }
  });
});

// Under Cache Components, Next.js prerenders a Route Handler it stores after a
// prospective pass whose errors it ignores (route-modules/app-route/module.ts).
describe("Cache Components Route Handler regeneration retry", () => {
  function dispatchThrowingFirstCall(options: {
    isrGet: Parameters<typeof dispatchAppRouteHandler>[0]["isrGet"];
    onCall?: (call: number, request: Request) => void;
    request: Request;
  }) {
    const state = { calls: 0 };
    const isrSet = vi.fn(async (_key: string, _value: CachedRouteValue, _policy: unknown) => {});
    const response = dispatchAppRouteHandler({
      cleanPathname: "/api/flaky",
      clearRequestContext() {},
      draftModeSecret: "test-secret",
      isDevelopment: false,
      isProduction: true,
      isrGet: options.isrGet,
      isrRouteKey: (path) => path,
      isrSet,
      middlewareContext: { headers: null, status: null },
      params: null,
      request: options.request,
      route: {
        pattern: "/api/flaky",
        routeSegments: ["api", "flaky"],
        routeHandler: {
          revalidate: 60,
          GET(request: Request) {
            state.calls += 1;
            options.onCall?.(state.calls, request);
            if (state.calls === 1) throw new Error("BOOM (first call)");
            return new Response(`call-${state.calls}`);
          },
        },
      },
      scheduleBackgroundRegeneration() {
        throw new Error("these entries regenerate in the foreground");
      },
      searchParams: new URLSearchParams(),
    });
    return { isrSet, response, state };
  }

  async function withCacheComponents<T>(run: () => Promise<T>): Promise<T> {
    vi.stubEnv("__NEXT_CACHE_COMPONENTS", "true");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      return await run();
    } finally {
      consoleError.mockRestore();
      vi.unstubAllEnvs();
    }
  }

  it("calls the handler again when its first call throws while regenerating an expired entry", async () => {
    await withCacheComponents(async () => {
      const { isrSet, answered, state } = await runWithRequestContext(
        createRequestContext(),
        async () => {
          const dispatched = dispatchThrowingFirstCall({
            isrGet: async () => ({
              ...buildISRCacheEntry(buildCachedRouteValue("old")),
              isExpired: true,
            }),
            request: new Request("https://example.com/api/flaky"),
          });
          return { ...dispatched, answered: await dispatched.response };
        },
      );

      expect(state.calls).toBe(2);
      expect(answered.status).toBe(200);
      expect(await answered.text()).toBe("call-2");
      await vi.waitFor(() => expect(isrSet).toHaveBeenCalledTimes(1));
      expect(new TextDecoder().decode(isrSet.mock.calls[0][1].body)).toBe("call-2");
    });
  });

  it("doesn't store a background regeneration whose body finishes only after its task", async () => {
    // Under Cache Components, the body gets one task to finish, as in
    // Next.js's final pass (`prerenderToResponse` in
    // route-modules/app-route/module.ts). The regeneration reuses the
    // attempt's read of it rather than reading it again.
    await withCacheComponents(async () => {
      const isrSet = vi.fn(async (_key: string, _value: CachedRouteValue, _policy: unknown) => {});
      let scheduledRender: (() => Promise<void>) | undefined;
      await runWithRequestContext(createRequestContext(), async () => {
        const response = await dispatchAppRouteHandler({
          cleanPathname: "/api/late-body",
          clearRequestContext() {},
          draftModeSecret: "test-secret",
          isDevelopment: false,
          isProduction: true,
          isrGet: async () => buildISRCacheEntry(buildCachedRouteValue("old"), true),
          isrRouteKey: (path) => path,
          isrSet,
          middlewareContext: { headers: null, status: null },
          params: null,
          request: new Request("https://example.com/api/late-body"),
          route: {
            pattern: "/api/late-body",
            routeSegments: ["api", "late-body"],
            routeHandler: {
              revalidate: 60,
              GET() {
                return new Response(
                  new ReadableStream<Uint8Array>({
                    start(controller) {
                      controller.enqueue(new TextEncoder().encode("late"));
                      // Closes after the read's one-task deadline, unless the
                      // regeneration cancelled it by then.
                      setImmediate(() =>
                        setImmediate(() => {
                          try {
                            controller.close();
                          } catch {}
                        }),
                      );
                    },
                  }),
                );
              },
            },
          },
          scheduleBackgroundRegeneration(_key, renderFn) {
            scheduledRender = renderFn;
          },
          searchParams: new URLSearchParams(),
        });
        expect(await response.text()).toBe("old");
      });

      if (!scheduledRender) throw new Error("expected a background regeneration");
      await scheduledRender();
      expect(isrSet).not.toHaveBeenCalled();
    });
  });

  it("keeps the request from a discarded on-demand call's queued work", async () => {
    // Work the first call queued runs once it is discarded. Reading the
    // request there could leave request data in module state for the second
    // call to return as static.
    await withCacheComponents(async () => {
      const request = new Request("https://example.com/api/flaky", {
        headers: { [PRERENDER_REVALIDATE_HEADER]: getRevalidateSecret(), "x-secret": "s" },
      });
      let lateRead: Promise<string | null> | undefined;
      await runWithRequestContext(
        createRequestContext({
          headersContext: headersContextFromRequest(request),
          isOnDemandRevalidate: true,
        }),
        async () => {
          const { response, state } = dispatchThrowingFirstCall({
            isrGet: async () => buildISRCacheEntry(buildCachedRouteValue("old")),
            onCall(call, handlerRequest) {
              if (call !== 1) return;
              lateRead = new Promise((resolve) => {
                setImmediate(() => {
                  try {
                    resolve(handlerRequest.headers.get("x-secret"));
                  } catch {
                    resolve("rejected");
                  }
                });
              });
            },
            request,
          });
          expect(await (await response).text()).toBe("call-2");
          expect(state.calls).toBe(2);
        },
      );

      expect(await lateRead).toBe("rejected");
    });
  });
});
