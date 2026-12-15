import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  consumeDynamicUsage,
  cookies,
  draftMode,
  getActiveDraftModeState,
  getAndClearPendingCookies,
  getDraftModeCookieHeader,
  headers,
  markDynamicUsage,
  setHeadersAccessPhase,
  setHeadersContext,
} from "../packages/vinext/src/shims/headers.js";
import { CloudflareCdnCacheAdapter } from "../packages/cloudflare/src/cache/cdn-adapter.runtime.js";
import { hasPostConfigLinkHeaders } from "../packages/vinext/src/server/app-response-header-provenance.js";
import { isKnownDynamicAppRoute } from "../packages/vinext/src/server/app-route-handler-runtime.js";
import {
  isKnownSharedUncacheableAppRoute,
  MAX_SHARED_UNCACHEABLE_KEY_LENGTH,
  recordAppRouteSharedCacheability,
  SHARED_UNCACHEABLE_TTL_MS,
} from "../packages/vinext/src/server/app-route-handler-shared-cacheability.js";
import {
  executeAppRouteHandler,
  runAppRouteHandler,
} from "../packages/vinext/src/server/app-route-handler-execution.js";
import { getRootParam, runWithRootParamsScope } from "../packages/vinext/src/shims/root-params.js";
import {
  getDataCacheHandler,
  setDataCacheHandler,
} from "../packages/vinext/src/shims/cache-handler.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";
import { runWithExecutionContext } from "../packages/vinext/src/shims/request-context.js";
import {
  createWorkerCacheabilityAdmissionContext,
  finalizeWorkerCacheabilityResponse,
} from "../packages/vinext/src/server/cacheability-request.js";
import {
  CACHEABILITY_REQUEST_STATE,
  type RouteCacheabilityState,
} from "../packages/vinext/src/shims/cacheability-classification.js";
import {
  DefaultCdnCacheAdapter,
  setCdnCacheAdapter,
  type CdnCacheAdapter,
} from "../packages/vinext/src/shims/cdn-cache.js";
import { registerFrameworkTracingIntegration } from "../packages/vinext/src/server/tracer.js";
import type {
  FrameworkTracingBackendSpan,
  ResolvedFrameworkSpanDescriptor,
} from "../packages/vinext/src/server/framework-tracer.js";
import { isPromiseLike } from "../packages/vinext/src/utils/promise.js";

type RecordedRouteSpan = {
  errors: unknown[];
  status?: string;
  type: string;
};

const recordedRouteSpans: RecordedRouteSpan[] = [];
let activeRouteSpanCount = 0;
registerFrameworkTracingIntegration({
  id: "app-route-handler-execution-test",
  enterSpan<T>(
    descriptor: ResolvedFrameworkSpanDescriptor,
    callback: (span: FrameworkTracingBackendSpan) => T,
  ): T {
    const recorded: RecordedRouteSpan = { errors: [], type: descriptor.type };
    recordedRouteSpans.push(recorded);
    activeRouteSpanCount++;
    let result: T;
    try {
      result = callback({
        recordException: (error) => recorded.errors.push(error),
        setAttribute() {},
        setErrorStatus: (message) => {
          recorded.status = message ?? "error";
        },
      });
    } catch (error) {
      activeRouteSpanCount--;
      throw error;
    }
    if (isPromiseLike(result)) {
      return Promise.resolve(result).finally(() => activeRouteSpanCount--) as T;
    }
    activeRouteSpanCount--;
    return result;
  },
});

// The fetch-cache shim captures `originalFetch` from globalThis at import
// time, so stub fetch BEFORE importing it (same pattern as
// tests/fetch-cache.test.ts). None of the static imports above pull
// fetch-cache.js into the runtime module graph — its only reference there is
// the type-only `FetchCacheState` re-export — so the stub is in place before
// the capture happens.
const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
  Response.json({ ok: true }),
);
vi.stubGlobal("fetch", fetchMock);
const { withFetchCache } = await import("../packages/vinext/src/shims/fetch-cache.js");
const { revalidateTag } = await import("../packages/vinext/src/shims/cache.js");

afterEach(() => setCdnCacheAdapter(new DefaultCdnCacheAdapter()));

function createDynamicUsageState(): {
  consumeDynamicUsage: () => boolean;
  markDynamicUsage: () => void;
} {
  let didUseDynamic = false;

  return {
    consumeDynamicUsage() {
      const used = didUseDynamic;
      didUseDynamic = false;
      return used;
    },
    markDynamicUsage() {
      didUseDynamic = true;
    },
  };
}

describe("app route handler execution helpers", () => {
  it("runs route handlers with tracked requests and returns dynamic usage", async () => {
    const dynamicUsage = createDynamicUsageState();
    let receivedParams: Record<string, string | string[]> | null = null;

    const { dynamicUsedInHandler, response } = await runAppRouteHandler({
      consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
      handlerFn(request, context) {
        receivedParams = context.params;
        return Response.json({
          header: request.headers.get("x-test"),
        });
      },
      markDynamicUsage: dynamicUsage.markDynamicUsage,
      params: { slug: "demo" },
      request: new Request("https://example.com/api/demo", {
        headers: { "x-test": "pong" },
      }),
    });

    expect(receivedParams).toEqual({ slug: "demo" });
    expect(dynamicUsedInHandler).toBe(true);
    await expect(response.json()).resolves.toEqual({ header: "pong" });
  });

  // Ported from Next.js: test/e2e/app-dir/app-root-params-getters/simple.test.ts
  // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/app-root-params-getters/simple.test.ts
  it("rejects next/root-params inside route handlers", async () => {
    const dynamicUsage = createDynamicUsageState();

    await expect(
      runAppRouteHandler({
        consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
        async handlerFn() {
          await getRootParam("lang");
          return new Response("unreachable");
        },
        markDynamicUsage: dynamicUsage.markDynamicUsage,
        params: { lang: "en", locale: "us" },
        request: new Request("https://example.com/en/us/route-handler"),
        routePattern: "/[lang]/[locale]/route-handler",
      }),
    ).rejects.toThrow(
      "Route /[lang]/[locale]/route-handler used `import('next/root-params').lang()` inside a Route Handler. Support for this API in Route Handlers is planned for a future version of Next.js.",
    );
  });

  it("keeps route-handler root params restrictions for deferred work", async () => {
    const dynamicUsage = createDynamicUsageState();
    let deferredRead!: Promise<string | string[] | undefined>;
    let releaseDeferred!: () => void;
    const deferred = new Promise<void>((resolve) => {
      releaseDeferred = resolve;
    });

    await runWithRootParamsScope({ lang: "en" }, () =>
      runAppRouteHandler({
        consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
        async handlerFn() {
          deferredRead = deferred.then(() => getRootParam("lang"));
          return new Response("ok");
        },
        markDynamicUsage: dynamicUsage.markDynamicUsage,
        params: { lang: "en" },
        request: new Request("https://example.com/en/route-handler"),
        routePattern: "/[lang]/route-handler",
      }),
    );

    releaseDeferred();
    await expect(deferredRead).rejects.toThrow("inside a Route Handler");
  });

  it("runs force-static route handlers with empty request APIs without marking dynamic usage", async () => {
    const dynamicUsage = createDynamicUsageState();

    try {
      const { dynamicUsedInHandler, response } = await runAppRouteHandler({
        consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
        dynamicConfig: "force-static",
        async handlerFn(request) {
          const headerStore = await headers();
          const cookieStore = await cookies();
          const draft = await draftMode();
          const draftModeInitiallyEnabled = draft.isEnabled;
          draft.disable();
          return Response.json({
            cookie: cookieStore.get("session")?.value ?? null,
            draftMode: draftModeInitiallyEnabled,
            draftModeAfterDisable: draft.isEnabled,
            geo: request.geo ?? null,
            header: headerStore.get("x-test"),
            ip: request.ip ?? null,
            requestCookie: request.cookies.get("session")?.value ?? null,
            requestHeader: request.headers.get("x-test"),
            requestUrl: request.url,
            search: request.nextUrl.search,
            searchParam: request.nextUrl.searchParams.get("token"),
          });
        },
        markDynamicUsage: dynamicUsage.markDynamicUsage,
        params: {},
        request: new Request("https://tenant.example.com/api/static?token=secret", {
          headers: {
            "cf-connecting-ip": "203.0.113.10",
            "cf-ipcountry": "AU",
            cookie: "session=abc; __prerender_bypass=draft-secret",
            "x-test": "pong",
          },
        }),
        routePattern: "/api/static",
        draftModeSecret: "draft-secret",
        setHeadersAccessPhase() {
          return "render";
        },
      });

      expect(dynamicUsedInHandler).toBe(false);
      await expect(response.json()).resolves.toEqual({
        cookie: null,
        draftMode: true,
        draftModeAfterDisable: false,
        geo: null,
        header: null,
        ip: null,
        requestCookie: null,
        requestHeader: null,
        requestUrl: "http://localhost:3000/api/static",
        search: "",
        searchParam: null,
      });
    } finally {
      setHeadersContext(null);
    }
  });

  it("finalizes static route handler responses and schedules cache writes", async () => {
    const dynamicUsage = createDynamicUsageState();
    const waitUntilPromises: Promise<unknown>[] = [];
    const isrSetCalls: Array<{
      key: string;
      expireSeconds: number | undefined;
      revalidateSeconds: number | false;
      tags: string[];
    }> = [];
    const phaseCalls: string[] = [];
    const reportCalls: unknown[] = [];
    let didClearRequestContext = false;

    const response = await executeAppRouteHandler({
      buildPageCacheTags(pathname, extraTags) {
        return [pathname, ...extraTags];
      },
      cleanPathname: "/api/static-data",
      clearRequestContext() {
        didClearRequestContext = true;
      },
      consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
      executionContext: {
        waitUntil(promise) {
          waitUntilPromises.push(promise);
        },
      },
      getAndClearPendingCookies() {
        return [];
      },
      getCollectedFetchTags() {
        return ["tag:demo"];
      },
      getDraftModeCookieHeader() {
        return null;
      },
      handler: { dynamic: "auto" },
      handlerFn() {
        return new Response("ok", {
          status: 201,
          headers: {
            "content-type": "text/plain",
          },
        });
      },
      isAutoHead: false,
      isProduction: true,
      isrDebug() {},
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet(key, value, policy) {
        expect(value.kind).toBe("APP_ROUTE");
        isrSetCalls.push({
          key,
          expireSeconds: policy.cacheControl.expire,
          revalidateSeconds: policy.cacheControl.revalidate,
          tags: policy.tags ?? [],
        });
      },
      markDynamicUsage: dynamicUsage.markDynamicUsage,
      method: "GET",
      middlewareContext: {
        headers: new Headers([["x-middleware", "present"]]),
        status: 202,
      },
      params: { slug: "demo" },
      reportRequestError(error) {
        reportCalls.push(error);
      },
      request: new Request("https://example.com/api/static-data"),
      expireSeconds: 300,
      revalidateSeconds: 60,
      routePattern: "/api/static-data",
      setHeadersAccessPhase(phase) {
        phaseCalls.push(phase);
        return "render";
      },
    });

    await Promise.all(waitUntilPromises);

    expect(response.status).toBe(202);
    expect(response.headers.get("cache-control")).toBe("s-maxage=60, stale-while-revalidate=240");
    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
    expect(response.headers.get("x-middleware")).toBe("present");
    expect(response.headers.getSetCookie?.()).toEqual([]);
    await expect(response.text()).resolves.toBe("ok");
    expect(isrSetCalls).toEqual([
      {
        key: "route:/api/static-data",
        expireSeconds: 300,
        revalidateSeconds: 60,
        tags: ["/api/static-data", "tag:demo"],
      },
    ]);
    expect(phaseCalls).toEqual(["route-handler", "render"]);
    expect(didClearRequestContext).toBe(true);
    expect(reportCalls).toEqual([]);
  });

  it("stores the full GET body for an auto-implemented HEAD while sending none", async () => {
    const dynamicUsage = createDynamicUsageState();
    const waitUntilPromises: Promise<unknown>[] = [];
    const cachedBodies: string[] = [];

    const response = await executeAppRouteHandler({
      buildPageCacheTags(pathname, extraTags) {
        return [pathname, ...extraTags];
      },
      cleanPathname: "/api/static-stream",
      clearRequestContext() {},
      consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
      executionContext: {
        waitUntil(promise) {
          waitUntilPromises.push(promise);
        },
      },
      getAndClearPendingCookies() {
        return [];
      },
      getCollectedFetchTags() {
        return [];
      },
      getDraftModeCookieHeader() {
        return null;
      },
      handler: { dynamic: "auto" },
      handlerFn() {
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode("first "));
            controller.enqueue(encoder.encode("second"));
            controller.close();
          },
        });
        return new Response(body, { headers: { "content-type": "text/plain" } });
      },
      isAutoHead: true,
      isProduction: true,
      isrDebug() {},
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet(_key, value) {
        if (value.kind !== "APP_ROUTE") throw new Error("Expected an APP_ROUTE cache value");
        cachedBodies.push(new TextDecoder().decode(value.body));
      },
      markDynamicUsage: dynamicUsage.markDynamicUsage,
      method: "HEAD",
      middlewareContext: { headers: null, status: null },
      params: {},
      reportRequestError(error) {
        throw error;
      },
      request: new Request("https://example.com/api/static-stream", { method: "HEAD" }),
      revalidateSeconds: 60,
      routePattern: "/api/static-stream",
      setHeadersAccessPhase() {
        return "render";
      },
    });

    await Promise.all(waitUntilPromises);

    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(response.headers.get("x-vinext-cache")).toBe("MISS");
    expect(cachedBodies).toEqual(["first second"]);
  });

  it.each(["CDN-Cache-Control", "Cloudflare-CDN-Cache-Control"])(
    "preserves handler-owned %s instead of applying framework revalidation",
    async (policyHeader) => {
      const adapter: CdnCacheAdapter = {
        buildResponseHeaders: ({ cacheControl }) => ({ "Cache-Control": cacheControl }),
        async get() {
          return null;
        },
        responsePolicy: {
          hasExplicitNonCacheablePolicy(headers) {
            return headers.get(policyHeader)?.includes("no-store") === true;
          },
          isHeader(name) {
            return name.toLowerCase() === policyHeader.toLowerCase();
          },
          readCacheControl(headers) {
            return headers.get(policyHeader) ?? headers.get("Cache-Control");
          },
        },
        ownsBackgroundRevalidation: false,
        async revalidateTag() {},
        async set() {},
      };
      setCdnCacheAdapter(adapter);
      const dynamicUsage = createDynamicUsageState();
      const isrSet = vi.fn();
      const response = await executeAppRouteHandler({
        buildPageCacheTags() {
          return [];
        },
        cleanPathname: "/api/provider-private",
        clearRequestContext() {},
        consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
        executionContext: null,
        getAndClearPendingCookies() {
          return [];
        },
        getCollectedFetchTags() {
          return [];
        },
        getDraftModeCookieHeader() {
          return null;
        },
        handler: { dynamic: "auto", revalidate: 60 },
        handlerFn() {
          return new Response("private", {
            headers: { [policyHeader]: "private, no-store" },
          });
        },
        isAutoHead: false,
        isProduction: true,
        isrRouteKey(pathname) {
          return pathname;
        },
        isrSet,
        markDynamicUsage: dynamicUsage.markDynamicUsage,
        method: "GET",
        middlewareContext: { headers: null, status: null },
        params: null,
        reportRequestError() {},
        request: new Request("https://example.com/api/provider-private"),
        revalidateSeconds: 60,
        routePattern: "/api/provider-private",
        setHeadersAccessPhase() {
          return "render";
        },
      });

      expect(response.headers.get(policyHeader)).toBe("private, no-store");
      expect(response.headers.get("cache-control")).toBeNull();
      expect(isrSet).not.toHaveBeenCalled();
      await expect(response.text()).resolves.toBe("private");
    },
  );

  it.each([
    { enabled: true, initialDraftMode: false, expectedCookie: "__prerender_bypass=draft-secret" },
    { enabled: false, initialDraftMode: true, expectedCookie: "__prerender_bypass=;" },
  ])(
    "does not cache a force-static handler draft transition (enabled: $enabled)",
    async ({ enabled, initialDraftMode, expectedCookie }) => {
      const waitUntilPromises: Promise<unknown>[] = [];
      const isrSet = vi.fn();
      const routePattern = `/api/force-static-draft-${enabled}-${Date.now()}`;
      const request = new Request(`https://example.com${routePattern}`, {
        headers: initialDraftMode ? { cookie: "__prerender_bypass=draft-secret" } : undefined,
      });

      setHeadersContext({
        headers: request.headers,
        cookies: new Map(initialDraftMode ? [["__prerender_bypass", "draft-secret"]] : []),
        draftModeSecret: "draft-secret",
      });

      try {
        const response = await executeAppRouteHandler({
          buildPageCacheTags(pathname, extraTags) {
            return [pathname, ...extraTags];
          },
          cleanPathname: routePattern,
          clearRequestContext() {
            setHeadersContext(null);
          },
          consumeDynamicUsage,
          draftModeSecret: "draft-secret",
          executionContext: {
            waitUntil(promise) {
              waitUntilPromises.push(promise);
            },
          },
          getActiveDraftModeState,
          getAndClearPendingCookies,
          getCollectedFetchTags() {
            return [];
          },
          getDraftModeCookieHeader,
          handler: { dynamic: "force-static", revalidate: 60 },
          async handlerFn() {
            const draft = await draftMode();
            if (enabled) draft.enable();
            else draft.disable();
            return Response.json({ draftMode: draft.isEnabled });
          },
          isAutoHead: false,
          isProduction: true,
          isrRouteKey(pathname) {
            return "route:" + pathname;
          },
          isrSet,
          markDynamicUsage,
          method: "GET",
          middlewareContext: { headers: null, status: null },
          params: null,
          reportRequestError() {},
          request,
          revalidateSeconds: 60,
          routePattern,
          setHeadersAccessPhase() {
            return "render";
          },
        });

        expect(waitUntilPromises).toEqual([]);
        expect(isrSet).not.toHaveBeenCalled();
        expect(isKnownDynamicAppRoute(routePattern)).toBe(true);
        expect(await response.json()).toEqual({ draftMode: enabled });
        expect(response.headers.get("set-cookie")).toContain(expectedCookie);
        expect(response.headers.get("cache-control")).toContain("no-store");
        expect(response.headers.get("x-vinext-cache")).toBeNull();
      } finally {
        setHeadersContext(null);
        consumeDynamicUsage();
      }
    },
  );

  // Next.js commits mutable cookies for redirect control flow, but access-fallback
  // responses omit them and ordinary errors are rethrown without finalization.
  // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/route-modules/app-route/module.ts#L712-L747
  it.each([
    {
      kind: "redirect",
      commitsCookies: true,
      expectedStatus: 307,
      throwValue: { digest: "NEXT_REDIRECT;replace;%2Ftarget;307" },
    },
    {
      kind: "not-found",
      commitsCookies: false,
      expectedStatus: 404,
      throwValue: { digest: "NEXT_NOT_FOUND" },
    },
    {
      kind: "error",
      commitsCookies: false,
      expectedStatus: 500,
      throwValue: new Error("draft failure"),
    },
  ])(
    "applies the draft policy on $kind responses",
    async ({ commitsCookies, expectedStatus, throwValue }) => {
      const routePattern = `/api/draft-error-${expectedStatus}-${Date.now()}`;
      const isrSet = vi.fn();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      setHeadersContext({
        headers: new Headers(),
        cookies: new Map(),
        draftModeSecret: "draft-secret",
      });

      try {
        const response = await executeAppRouteHandler({
          buildPageCacheTags(pathname, extraTags) {
            return [pathname, ...extraTags];
          },
          cleanPathname: routePattern,
          clearRequestContext() {
            setHeadersContext(null);
          },
          consumeDynamicUsage,
          draftModeSecret: "draft-secret",
          executionContext: null,
          getActiveDraftModeState,
          getAndClearPendingCookies,
          getCollectedFetchTags() {
            return [];
          },
          getDraftModeCookieHeader,
          handler: { dynamic: "auto", revalidate: 60 },
          async handlerFn() {
            (await cookies()).set("pending", "value");
            (await draftMode()).enable();
            throw throwValue;
          },
          isAutoHead: false,
          isProduction: true,
          isrRouteKey(pathname) {
            return "route:" + pathname;
          },
          isrSet,
          markDynamicUsage,
          method: "GET",
          middlewareContext: { headers: null, status: null },
          params: null,
          reportRequestError() {},
          request: new Request(`https://example.com${routePattern}`),
          revalidateSeconds: 60,
          routePattern,
          setHeadersAccessPhase,
        });

        expect(response.status).toBe(expectedStatus);
        if (commitsCookies) {
          expect(response.headers.get("set-cookie")).toContain("pending=value");
          expect(response.headers.get("set-cookie")).toContain("__prerender_bypass=draft-secret");
        } else {
          expect(response.headers.get("set-cookie")).toBeNull();
        }
        expect(response.headers.get("cache-control")).toContain("no-store");
        expect(isrSet).not.toHaveBeenCalled();
        expect(isKnownDynamicAppRoute(routePattern)).toBe(true);
      } finally {
        errorSpy.mockRestore();
        setHeadersContext(null);
        consumeDynamicUsage();
      }
    },
  );

  it("marks dynamic route handlers and skips cache writes when request data is read", async () => {
    const dynamicUsage = createDynamicUsageState();
    const routePattern = "/api/dynamic-" + Date.now();
    let wroteCache = false;

    const response = await executeAppRouteHandler({
      buildPageCacheTags(pathname, extraTags) {
        return [pathname, ...extraTags];
      },
      cleanPathname: "/api/dynamic",
      clearRequestContext() {},
      consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
      executionContext: null,
      getAndClearPendingCookies() {
        return [];
      },
      getCollectedFetchTags() {
        return [];
      },
      getDraftModeCookieHeader() {
        return null;
      },
      handler: { dynamic: "auto" },
      handlerFn(request) {
        return Response.json({
          ping: request.headers.get("x-test"),
        });
      },
      isAutoHead: false,
      isProduction: true,
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {
        wroteCache = true;
      },
      markDynamicUsage: dynamicUsage.markDynamicUsage,
      method: "GET",
      middlewareContext: { headers: null, status: null },
      params: {},
      reportRequestError() {},
      request: new Request("https://example.com/api/dynamic", {
        headers: { "x-test": "from-header" },
      }),
      revalidateSeconds: 60,
      routePattern,
      setHeadersAccessPhase() {
        return "render";
      },
    });

    expect(isKnownDynamicAppRoute(routePattern)).toBe(true);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    expect(wroteCache).toBe(false);
    await expect(response.json()).resolves.toEqual({ ping: "from-header" });
  });

  it("preserves a handler-owned public policy outside CDN admission", async () => {
    const dynamicUsage = createDynamicUsageState();
    const response = await executeAppRouteHandler({
      buildPageCacheTags() {
        return [];
      },
      cleanPathname: "/api/custom-cache-late-dynamic",
      clearRequestContext() {},
      consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
      executionContext: null,
      getAndClearPendingCookies() {
        return [];
      },
      getCollectedFetchTags() {
        return [];
      },
      getDraftModeCookieHeader() {
        return null;
      },
      handler: { dynamic: "auto", revalidate: 60 },
      handlerFn(request) {
        return new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                controller.enqueue(
                  new TextEncoder().encode(request.headers.get("x-tenant") ?? "missing"),
                );
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
          { headers: { "Cache-Control": "public, s-maxage=60" } },
        );
      },
      isAutoHead: false,
      isProduction: true,
      isrRouteKey(pathname) {
        return pathname;
      },
      async isrSet() {
        throw new Error("dynamic response must not be persisted");
      },
      markDynamicUsage: dynamicUsage.markDynamicUsage,
      method: "GET",
      middlewareContext: { headers: null, status: null },
      params: null,
      reportRequestError() {},
      request: new Request("https://example.com/api/custom-cache-late-dynamic", {
        headers: { "x-tenant": "tenant-a" },
      }),
      revalidateSeconds: 60,
      routePattern: "/api/custom-cache-late-dynamic",
      setHeadersAccessPhase() {
        return "render";
      },
    });

    expect(response.headers.get("cache-control")).toBe("public, s-maxage=60");
    await expect(response.text()).resolves.toBe("tenant-a");
  });

  it("records clean completion for an otherwise unconfigured GET during adapter admission", async () => {
    const request = new Request("https://example.com/api/config-cache", {
      headers: { "x-tenant": "tenant-a" },
    });
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      null,
      "build-a",
      true,
    );
    const state = Reflect.get(context, CACHEABILITY_REQUEST_STATE) as RouteCacheabilityState;
    const dynamicUsage = createDynamicUsageState();

    const response = await runWithExecutionContext(context, () =>
      executeAppRouteHandler({
        buildPageCacheTags() {
          return [];
        },
        cleanPathname: "/api/config-cache",
        clearRequestContext() {},
        consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
        executionContext: null,
        getAndClearPendingCookies() {
          return [];
        },
        getCollectedFetchTags() {
          return [];
        },
        getDraftModeCookieHeader() {
          return null;
        },
        handler: { dynamic: "auto" },
        handlerFn() {
          return new Response(
            new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  controller.enqueue(new TextEncoder().encode("reusable"));
                  controller.close();
                },
              },
              { highWaterMark: 0 },
            ),
          );
        },
        isAutoHead: false,
        isProduction: true,
        isrRouteKey(pathname) {
          return pathname;
        },
        async isrSet() {
          throw new Error("dynamic response must not be persisted");
        },
        markDynamicUsage: dynamicUsage.markDynamicUsage,
        method: "GET",
        middlewareContext: { headers: null, status: null },
        params: null,
        reportRequestError() {},
        request,
        revalidateSeconds: null,
        routePattern: "/api/config-cache",
        setHeadersAccessPhase() {
          return "render";
        },
      }),
    );

    expect(state.completedResponseBody).toBe(true);
    expect(state.finalResponseVetoReason).toBeUndefined();
    await expect(response.text()).resolves.toBe("reusable");
  });

  it.each(["public, s-maxage=60", "private, max-age=300"])(
    "preserves explicit %s after dynamic reads during admission",
    async (policy) => {
      setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
      const request = new Request("https://example.com/api/explicit-dynamic", {
        headers: { "x-tenant": "tenant-a" },
      });
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        request,
        null,
        "build-a",
        true,
      );
      const state = Reflect.get(context, CACHEABILITY_REQUEST_STATE) as RouteCacheabilityState;
      state.route = { kind: "app-route", pattern: "/api/explicit-dynamic" };
      const dynamicUsage = createDynamicUsageState();

      const executed = await runWithExecutionContext(context, () =>
        executeAppRouteHandler({
          buildPageCacheTags() {
            return [];
          },
          cleanPathname: "/api/explicit-dynamic",
          clearRequestContext() {},
          consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
          executionContext: null,
          getAndClearPendingCookies() {
            return [];
          },
          getCollectedFetchTags() {
            return [];
          },
          getDraftModeCookieHeader() {
            return null;
          },
          handler: { dynamic: "auto", revalidate: 60 },
          handlerFn(trackedRequest) {
            return Response.json(
              { tenant: trackedRequest.headers.get("x-tenant") },
              { headers: { "Cache-Control": policy } },
            );
          },
          isAutoHead: false,
          isProduction: true,
          isrRouteKey(pathname) {
            return pathname;
          },
          async isrSet() {
            throw new Error("dynamic response must not enter origin ISR");
          },
          markDynamicUsage: dynamicUsage.markDynamicUsage,
          method: "GET",
          middlewareContext: { headers: null, status: null },
          params: null,
          reportRequestError() {},
          request,
          revalidateSeconds: 60,
          routePattern: "/api/explicit-dynamic",
          setHeadersAccessPhase() {
            return "render";
          },
        }),
      );

      expect(state.explicitResponseCachePolicy).toBe(true);
      expect(state.completedResponseBody).toBeUndefined();
      const response = await finalizeWorkerCacheabilityResponse(executed, context);
      expect(response.headers.get("cache-control")).toBe(policy);
      await expect(response.json()).resolves.toEqual({ tenant: "tenant-a" });
    },
  );

  it("records handler-owned public policy separately from framework revalidate policy", async () => {
    async function executeWithHeaders(headers?: HeadersInit) {
      const request = new Request("https://example.com/api/mixed-methods");
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        request,
        JSON.stringify({ buildId: "build-a", routes: {}, version: 1 }),
        "build-a",
      );
      const state = Reflect.get(context, CACHEABILITY_REQUEST_STATE) as RouteCacheabilityState;
      const dynamicUsage = createDynamicUsageState();

      await runWithExecutionContext(context, () =>
        executeAppRouteHandler({
          buildPageCacheTags() {
            return [];
          },
          cleanPathname: "/api/mixed-methods",
          clearRequestContext() {},
          consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
          executionContext: null,
          getAndClearPendingCookies() {
            return [];
          },
          getCollectedFetchTags() {
            return [];
          },
          getDraftModeCookieHeader() {
            return null;
          },
          handler: { dynamic: "auto", revalidate: 60 },
          handlerFn() {
            return new Response("reusable", { headers });
          },
          isAutoHead: false,
          isProduction: true,
          isrRouteKey(pathname) {
            return pathname;
          },
          async isrSet() {},
          markDynamicUsage: dynamicUsage.markDynamicUsage,
          method: "GET",
          middlewareContext: { headers: null, status: null },
          params: null,
          reportRequestError() {},
          request,
          revalidateSeconds: 60,
          routePattern: "/api/mixed-methods",
          setHeadersAccessPhase() {
            return "render";
          },
        }),
      );
      return state;
    }

    await expect(executeWithHeaders()).resolves.not.toHaveProperty("explicitResponseCachePolicy");
    await expect(
      executeWithHeaders({ "Cache-Control": "public, s-maxage=60" }),
    ).resolves.toHaveProperty("explicitResponseCachePolicy", true);
  });

  // Initial errors are dynamic in Next; an existing ISR entry is handled by the
  // separate regeneration path (covered in app-route-handler-cache.test.ts).
  // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/export/routes/app-route.ts
  it.each([400, 500])("does not initially store a status %s route", async (status) => {
    for (const revalidateSeconds of [2, Infinity]) {
      const writes = vi.fn();
      const request = new Request("https://example.com/api/mixed-methods");
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        request,
        JSON.stringify({ buildId: "build-a", routes: {}, version: 1 }),
        "build-a",
        true,
      );
      const state = Reflect.get(context, CACHEABILITY_REQUEST_STATE) as RouteCacheabilityState;
      state.route = { kind: "app-route", pattern: "/api/mixed-methods" };
      const dynamicUsage = createDynamicUsageState();

      await runWithExecutionContext(context, () =>
        executeAppRouteHandler({
          buildPageCacheTags() {
            return [];
          },
          cleanPathname: "/api/mixed-methods",
          clearRequestContext() {},
          consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
          executionContext: null,
          getAndClearPendingCookies() {
            return [];
          },
          getCollectedFetchTags() {
            return [];
          },
          getDraftModeCookieHeader() {
            return null;
          },
          handler: {
            dynamic: "auto",
            revalidate: revalidateSeconds === Infinity ? false : revalidateSeconds,
          },
          handlerFn() {
            return new Response("initial error", {
              status,
              headers: { "Cache-Control": "private, max-age=300" },
            });
          },
          isAutoHead: false,
          isProduction: true,
          isrRouteKey(pathname) {
            return pathname;
          },
          isrSet: writes,
          markDynamicUsage: dynamicUsage.markDynamicUsage,
          method: "GET",
          middlewareContext: { headers: null, status: null },
          params: null,
          reportRequestError() {},
          request,
          revalidateSeconds,
          routePattern: "/api/mixed-methods",
          setHeadersAccessPhase() {
            return "render";
          },
        }),
      );
      expect(state.outcome?.cacheable).toBe(false);
      expect(writes).not.toHaveBeenCalled();
    }
  });

  it.each([
    [undefined, "private, max-age=300"],
    ["public, max-age=1", "private, max-age=300"],
    ["public, max-age=1", undefined],
  ])("stores completed stream policy from %s to %s", async (initialPolicy, finalPolicy) => {
    const revalidateSeconds = 60;
    const writes = vi.fn();
    const request = new Request("https://example.com/api/mixed-methods");
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      JSON.stringify({ buildId: "build-a", routes: {}, version: 1 }),
      "build-a",
      true,
    );
    const state = Reflect.get(context, CACHEABILITY_REQUEST_STATE) as RouteCacheabilityState;
    state.route = { kind: "app-route", pattern: "/api/mixed-methods" };
    const dynamicUsage = createDynamicUsageState();

    const response = await runWithExecutionContext(context, () =>
      executeAppRouteHandler({
        buildPageCacheTags() {
          return [];
        },
        cleanPathname: "/api/mixed-methods",
        clearRequestContext() {},
        consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
        executionContext: null,
        getAndClearPendingCookies() {
          return [];
        },
        getCollectedFetchTags() {
          return [];
        },
        getDraftModeCookieHeader() {
          return null;
        },
        handler: {
          dynamic: "auto",
          revalidate: revalidateSeconds,
        },
        handlerFn() {
          const streamed = new Response(
            new ReadableStream(
              {
                pull(controller) {
                  if (finalPolicy) streamed.headers.set("Cache-Control", finalPolicy);
                  else streamed.headers.delete("Cache-Control");
                  controller.enqueue(new TextEncoder().encode("streamed"));
                  controller.close();
                },
              },
              { highWaterMark: 0 },
            ),
            {
              headers: initialPolicy ? { "Cache-Control": initialPolicy } : {},
            },
          );
          return streamed;
        },
        isAutoHead: false,
        isProduction: true,
        isrRouteKey(pathname) {
          return pathname;
        },
        isrSet: writes,
        markDynamicUsage: dynamicUsage.markDynamicUsage,
        method: "GET",
        middlewareContext: { headers: null, status: null },
        params: null,
        reportRequestError() {},
        request,
        revalidateSeconds,
        routePattern: "/api/mixed-methods",
        setHeadersAccessPhase() {
          return "render";
        },
      }),
    );
    if (finalPolicy) expect(response.headers.get("Cache-Control")).toBe(finalPolicy);
    else expect(response.headers.get("Cache-Control")).toContain("s-maxage=60");
    await expect.poll(() => writes.mock.calls.length).toBe(1);
    expect(writes.mock.calls[0][1].headers["cache-control"]).toBe(finalPolicy);
    expect(state.explicitResponseCachePolicy === true).toBe(finalPolicy !== undefined);
  });

  it.each([false, true])(
    "records a redirect after a request read as dynamic (read: %s)",
    async (readRequest) => {
      const request = new Request("https://example.com/api/redirect");
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        request,
        JSON.stringify({ buildId: "build-a", routes: {}, version: 1 }),
        "build-a",
        true,
      );
      const state = Reflect.get(context, CACHEABILITY_REQUEST_STATE) as RouteCacheabilityState;
      state.route = { kind: "app-route", pattern: "/api/redirect" };
      const dynamicUsage = createDynamicUsageState();

      const response = await runWithExecutionContext(context, () =>
        executeAppRouteHandler({
          buildPageCacheTags() {
            return [];
          },
          cleanPathname: "/api/redirect",
          clearRequestContext() {},
          consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
          executionContext: null,
          getAndClearPendingCookies() {
            return [];
          },
          getCollectedFetchTags() {
            return [];
          },
          getDraftModeCookieHeader() {
            return null;
          },
          handler: { dynamic: "auto", revalidate: 60 },
          handlerFn() {
            if (readRequest) dynamicUsage.markDynamicUsage();
            throw { digest: "NEXT_REDIRECT;replace;/target;307;" };
          },
          isAutoHead: false,
          isProduction: true,
          isrRouteKey(pathname) {
            return pathname;
          },
          async isrSet() {},
          markDynamicUsage: dynamicUsage.markDynamicUsage,
          method: "GET",
          middlewareContext: { headers: null, status: null },
          params: null,
          reportRequestError() {},
          request,
          revalidateSeconds: 60,
          routePattern: "/api/redirect",
          setHeadersAccessPhase() {
            return "render";
          },
        }),
      );

      expect(response.status).toBe(307);
      expect(state.outcome).toEqual(
        readRequest ? { cacheable: false, dynamicUsage: true } : undefined,
      );
    },
  );

  it("falls back to private streaming and defers cleanup when completion times out", async () => {
    const request = new Request("https://example.com/api/large", {
      headers: { Accept: "*/*" },
    });
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      null,
      "build-a",
      true,
    );
    const state = Reflect.get(context, CACHEABILITY_REQUEST_STATE) as RouteCacheabilityState;
    state.captureDeadlineAt = Date.now() + 5;
    let cleared = false;
    const phaseCalls: string[] = [];

    const response = await runWithExecutionContext(context, () =>
      executeAppRouteHandler({
        buildPageCacheTags() {
          return [];
        },
        cleanPathname: "/api/large",
        clearRequestContext() {
          cleared = true;
        },
        consumeDynamicUsage() {
          return false;
        },
        executionContext: null,
        getAndClearPendingCookies() {
          return [];
        },
        getCollectedFetchTags() {
          return [];
        },
        getDraftModeCookieHeader() {
          return null;
        },
        handler: { dynamic: "auto", revalidate: 60 },
        handlerFn() {
          return new Response(
            new ReadableStream<Uint8Array>({
              async pull(controller) {
                await new Promise((resolve) => setTimeout(resolve, 20));
                controller.enqueue(new TextEncoder().encode("slow"));
                controller.close();
              },
            }),
          );
        },
        isAutoHead: false,
        isProduction: true,
        isrRouteKey(pathname) {
          return pathname;
        },
        async isrSet() {
          throw new Error("incomplete response must not be persisted");
        },
        markDynamicUsage() {},
        method: "GET",
        middlewareContext: { headers: null, status: null },
        params: null,
        reportRequestError() {},
        request,
        revalidateSeconds: 60,
        routePattern: "/api/large",
        setHeadersAccessPhase(phase) {
          phaseCalls.push(phase);
          return "render";
        },
      }),
    );

    expect(cleared).toBe(false);
    expect(response.headers.get("cache-control")).toContain("no-store");
    await expect(response.text()).resolves.toBe("slow");
    expect(cleared).toBe(true);
    expect(phaseCalls).toEqual(["route-handler", "render"]);
  });

  it("applies the draft cache policy to responses with immutable headers", async () => {
    const dynamicUsage = createDynamicUsageState();
    let wroteCache = false;

    const response = await executeAppRouteHandler({
      buildPageCacheTags(pathname, extraTags) {
        return [pathname, ...extraTags];
      },
      cleanPathname: "/api/draft-redirect",
      clearRequestContext() {},
      consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
      executionContext: null,
      getAndClearPendingCookies() {
        return [];
      },
      getCollectedFetchTags() {
        return [];
      },
      getDraftModeCookieHeader() {
        return null;
      },
      handler: { dynamic: "auto" },
      handlerFn() {
        return Response.redirect("https://example.com/target");
      },
      isAutoHead: false,
      isDraftMode: true,
      isProduction: true,
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {
        wroteCache = true;
      },
      markDynamicUsage: dynamicUsage.markDynamicUsage,
      method: "GET",
      middlewareContext: { headers: null, status: null },
      params: {},
      reportRequestError() {},
      request: new Request("https://example.com/api/draft-redirect"),
      revalidateSeconds: 60,
      routePattern: "/api/draft-redirect",
      setHeadersAccessPhase() {
        return "render";
      },
    });

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://example.com/target");
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(response.headers.get("x-vinext-cache")).toBeNull();
    expect(wroteCache).toBe(false);
  });

  // Route Handler revalidation is finalized by Next.js' App Route module:
  // packages/next/src/server/route-modules/app-route/module.ts
  it.each([
    { handlerFails: false, expectedStatus: 200 },
    { handlerFails: true, expectedStatus: 500 },
  ])(
    "finishes tag invalidation before finalizing a route handler response ($handlerFails)",
    async ({ handlerFails, expectedStatus }) => {
      const dynamicUsage = createDynamicUsageState();
      const previousHandler = getDataCacheHandler();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      let markInvalidationStarted!: () => void;
      const invalidationStarted = new Promise<void>((resolve) => {
        markInvalidationStarted = resolve;
      });
      let releaseInvalidation!: () => void;
      const invalidationGate = new Promise<void>((resolve) => {
        releaseInvalidation = resolve;
      });
      let invalidationFinished = false;
      let didClearRequestContext = false;

      setDataCacheHandler({
        get: previousHandler.get.bind(previousHandler),
        set: previousHandler.set.bind(previousHandler),
        async revalidateTag() {
          markInvalidationStarted();
          await invalidationGate;
          expect(activeRouteSpanCount).toBe(0);
          invalidationFinished = true;
        },
      });

      try {
        const responsePromise = runWithRequestContext(createRequestContext(), () =>
          executeAppRouteHandler({
            buildPageCacheTags(pathname, extraTags) {
              return [pathname, ...extraTags];
            },
            cleanPathname: "/api/revalidate",
            clearRequestContext() {
              expect(invalidationFinished).toBe(true);
              didClearRequestContext = true;
            },
            consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
            executionContext: null,
            getAndClearPendingCookies() {
              return [];
            },
            getCollectedFetchTags() {
              return [];
            },
            getDraftModeCookieHeader() {
              return null;
            },
            handler: { dynamic: "auto" },
            handlerFn() {
              expect(revalidateTag("dashboard", { expire: 0 })).toBeUndefined();
              if (handlerFails) throw new Error("handler failed after revalidation");
              return new Response("revalidated");
            },
            isAutoHead: false,
            isProduction: true,
            isrRouteKey(pathname) {
              return "route:" + pathname;
            },
            async isrSet() {},
            markDynamicUsage: dynamicUsage.markDynamicUsage,
            method: "POST",
            middlewareContext: { headers: null, status: null },
            params: {},
            reportRequestError() {},
            request: new Request("https://example.com/api/revalidate", { method: "POST" }),
            revalidateSeconds: null,
            routePattern: "/api/revalidate",
            setHeadersAccessPhase() {
              return "render";
            },
          }),
        );

        await invalidationStarted;
        await expect.poll(() => activeRouteSpanCount).toBe(0);
        expect(didClearRequestContext).toBe(false);
        releaseInvalidation();

        const response = await responsePromise;
        expect(didClearRequestContext).toBe(true);
        expect(response.status).toBe(expectedStatus);
        await expect(response.text()).resolves.toBe(handlerFails ? "" : "revalidated");
      } finally {
        releaseInvalidation();
        errorSpy.mockRestore();
        setDataCacheHandler(previousHandler);
      }
    },
  );

  it("purges CDN tags queued while the completed response body is produced", async () => {
    const dynamicUsage = createDynamicUsageState();
    const cdnCalls: string[][] = [];
    let cdnCallsAtClear: string[][] | undefined;
    setCdnCacheAdapter(
      Object.assign(new DefaultCdnCacheAdapter(), {
        async revalidateTag(tags: string | string[]) {
          cdnCalls.push(Array.isArray(tags) ? tags : [tags]);
        },
      }),
    );

    const response = await runWithRequestContext(createRequestContext(), () =>
      executeAppRouteHandler({
        buildPageCacheTags(pathname, extraTags) {
          return [pathname, ...extraTags];
        },
        cleanPathname: "/api/body-revalidate",
        clearRequestContext() {
          cdnCallsAtClear = [...cdnCalls];
        },
        consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
        executionContext: null,
        getAndClearPendingCookies() {
          return [];
        },
        getCollectedFetchTags() {
          return [];
        },
        getDraftModeCookieHeader() {
          return null;
        },
        handler: { dynamic: "auto", revalidate: 60 },
        handlerFn() {
          return new Response(
            new ReadableStream<Uint8Array>({
              async pull(controller) {
                // Run after the handler's eager drain, while completion reads.
                await new Promise((resolve) => setTimeout(resolve, 0));
                revalidateTag("from-body");
                controller.enqueue(new TextEncoder().encode("done"));
                controller.close();
              },
            }),
          );
        },
        isAutoHead: false,
        isProduction: true,
        isrRouteKey(pathname) {
          return "route:" + pathname;
        },
        async isrSet() {},
        markDynamicUsage: dynamicUsage.markDynamicUsage,
        method: "GET",
        middlewareContext: { headers: null, status: null },
        params: {},
        reportRequestError() {},
        request: new Request("https://example.com/api/body-revalidate"),
        revalidateSeconds: 60,
        routePattern: "/api/body-revalidate",
        setHeadersAccessPhase,
      }),
    );

    await expect(response.text()).resolves.toBe("done");
    expect(cdnCallsAtClear).toEqual([["from-body"]]);
  });

  it("purges CDN tags queued by a response body that fails during completion", async () => {
    const dynamicUsage = createDynamicUsageState();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const cdnCalls: string[][] = [];
    let cdnCallsAtClear: string[][] | undefined;
    setCdnCacheAdapter(
      Object.assign(new DefaultCdnCacheAdapter(), {
        async revalidateTag(tags: string | string[]) {
          cdnCalls.push(Array.isArray(tags) ? tags : [tags]);
        },
      }),
    );

    try {
      const response = await runWithRequestContext(createRequestContext(), () =>
        executeAppRouteHandler({
          buildPageCacheTags(pathname, extraTags) {
            return [pathname, ...extraTags];
          },
          cleanPathname: "/api/body-fails",
          clearRequestContext() {
            cdnCallsAtClear = [...cdnCalls];
          },
          consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
          executionContext: null,
          getAndClearPendingCookies() {
            return [];
          },
          getCollectedFetchTags() {
            return [];
          },
          getDraftModeCookieHeader() {
            return null;
          },
          handler: { dynamic: "auto", revalidate: 60 },
          handlerFn() {
            return new Response(
              new ReadableStream<Uint8Array>({
                async pull(controller) {
                  // Run after the handler's eager drain, while completion reads.
                  await new Promise((resolve) => setTimeout(resolve, 0));
                  revalidateTag("from-failed-body");
                  controller.error(new Error("body failed"));
                },
              }),
            );
          },
          isAutoHead: false,
          isProduction: true,
          isrRouteKey(pathname) {
            return "route:" + pathname;
          },
          async isrSet() {},
          markDynamicUsage: dynamicUsage.markDynamicUsage,
          method: "GET",
          middlewareContext: { headers: null, status: null },
          params: {},
          reportRequestError() {},
          request: new Request("https://example.com/api/body-fails"),
          revalidateSeconds: 60,
          routePattern: "/api/body-fails",
          setHeadersAccessPhase,
        }),
      );

      expect(response.status).toBe(500);
      expect(cdnCallsAtClear).toEqual([["from-failed-body"]]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("skips cache writes and marks the route dynamic when a revalidating handler fetches with no-store", async () => {
    // Regression test for the patched fetch's explicit no-store branch
    // calling markDynamicUsage() (upstream patch-fetch parity, where
    // markCurrentScopeAsDynamic bails ISR for the surrounding scope): a route
    // handler with `revalidate = 60` that performs
    // `fetch(url, { cache: "no-store" })` must not write its ISR entry and
    // must be marked known-dynamic. Uses the real headers-shim
    // consumeDynamicUsage/markDynamicUsage pair — the same wiring as
    // app-route-handler-dispatch — so the mark set by the fetch shim flows
    // into `dynamicUsedInHandler`.
    const routePattern = "/api/no-store-fetch-" + Date.now();
    const waitUntilPromises: Promise<unknown>[] = [];
    let wroteCache = false;
    const restoreFetchCache = withFetchCache();

    try {
      // Clear any dynamic usage left over from earlier tests.
      consumeDynamicUsage();

      const response = await executeAppRouteHandler({
        buildPageCacheTags(pathname, extraTags) {
          return [pathname, ...extraTags];
        },
        cleanPathname: "/api/no-store-fetch",
        clearRequestContext() {},
        consumeDynamicUsage,
        executionContext: {
          waitUntil(promise) {
            waitUntilPromises.push(promise);
          },
        },
        getAndClearPendingCookies() {
          return [];
        },
        getCollectedFetchTags() {
          return [];
        },
        getDraftModeCookieHeader() {
          return null;
        },
        handler: { dynamic: "auto" },
        async handlerFn() {
          const upstream = await fetch("https://api.example.com/live", {
            cache: "no-store",
          });
          return Response.json(await upstream.json());
        },
        isAutoHead: false,
        isProduction: true,
        isrRouteKey(pathname) {
          return "route:" + pathname;
        },
        async isrSet() {
          wroteCache = true;
        },
        markDynamicUsage,
        method: "GET",
        middlewareContext: { headers: null, status: null },
        params: {},
        reportRequestError() {},
        request: new Request("https://example.com/api/no-store-fetch"),
        revalidateSeconds: 60,
        routePattern,
        setHeadersAccessPhase() {
          return "render";
        },
      });

      await Promise.all(waitUntilPromises);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.example.com/live");
      expect(fetchMock.mock.calls[0]?.[1]?.cache).toBe("no-store");
      expect(isKnownDynamicAppRoute(routePattern)).toBe(true);
      expect(wroteCache).toBe(false);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(response.headers.get("x-vinext-cache")).toBeNull();
      await expect(response.json()).resolves.toEqual({ ok: true });
    } finally {
      consumeDynamicUsage();
      restoreFetchCache();
    }
  });

  it("maps special route handler errors and reports generic failures", async () => {
    const dynamicUsage = createDynamicUsageState();
    const reportedErrors: unknown[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    recordedRouteSpans.length = 0;
    const redirectResponse = await executeAppRouteHandler({
      buildPageCacheTags(pathname, extraTags) {
        return [pathname, ...extraTags];
      },
      cleanPathname: "/api/redirect",
      clearRequestContext() {},
      consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
      executionContext: null,
      getAndClearPendingCookies() {
        return [];
      },
      getCollectedFetchTags() {
        return [];
      },
      getDraftModeCookieHeader() {
        return null;
      },
      handler: { dynamic: "auto" },
      handlerFn() {
        throw { digest: "NEXT_REDIRECT;replace;%2Ftarget;308" };
      },
      isAutoHead: false,
      isDraftMode: true,
      isProduction: true,
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {},
      markDynamicUsage: dynamicUsage.markDynamicUsage,
      method: "GET",
      middlewareContext: { headers: null, status: null },
      params: {},
      reportRequestError(error) {
        expect(activeRouteSpanCount).toBe(0);
        reportedErrors.push(error);
      },
      request: new Request("https://example.com/api/redirect"),
      revalidateSeconds: 60,
      routePattern: "/api/redirect",
      setHeadersAccessPhase() {
        return "render";
      },
    });

    expect(redirectResponse.status).toBe(308);
    expect(redirectResponse.headers.get("location")).toBe("/target");
    expect(redirectResponse.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(reportedErrors).toEqual([]);
    expect(recordedRouteSpans).toContainEqual({
      errors: [],
      type: "AppRouteRouteHandlers.runHandler",
    });

    let finishReporting!: () => void;
    const reportingFinished = new Promise<void>((resolve) => {
      finishReporting = resolve;
    });
    const reportRequestError = vi.fn(() => reportingFinished);
    const failure = new Error("boom");
    recordedRouteSpans.length = 0;
    let responseSettled = false;
    const errorResponsePromise = executeAppRouteHandler({
      buildPageCacheTags(pathname, extraTags) {
        return [pathname, ...extraTags];
      },
      cleanPathname: "/api/error",
      clearRequestContext() {},
      consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
      executionContext: null,
      getAndClearPendingCookies() {
        return [];
      },
      getCollectedFetchTags() {
        return [];
      },
      getDraftModeCookieHeader() {
        return null;
      },
      handler: { dynamic: "auto" },
      handlerFn() {
        throw failure;
      },
      isAutoHead: false,
      isProduction: true,
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {},
      markDynamicUsage: dynamicUsage.markDynamicUsage,
      method: "GET",
      middlewareContext: { headers: null, status: null },
      params: {},
      reportRequestError,
      request: new Request("https://example.com/api/error"),
      revalidateSeconds: 60,
      revalidateReason: "on-demand",
      routePattern: "/api/error",
      setHeadersAccessPhase() {
        return "render";
      },
    }).then((response) => {
      responseSettled = true;
      return response;
    });

    // Ported from Next.js: packages/next/src/build/templates/app-route.ts
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/build/templates/app-route.ts
    await vi.waitFor(() => expect(reportRequestError).toHaveBeenCalledOnce());
    expect(responseSettled).toBe(false);
    finishReporting();
    const errorResponse = await errorResponsePromise;

    expect(errorResponse.status).toBe(500);
    expect(reportRequestError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "boom" }),
      expect.objectContaining({ path: "/api/error" }),
      {
        routerKind: "App Router",
        routePath: "/api/error",
        routeType: "route",
        revalidateReason: "on-demand",
      },
    );
    expect(recordedRouteSpans).toContainEqual({
      errors: [failure],
      status: "boom",
      type: "AppRouteRouteHandlers.runHandler",
    });

    errorSpy.mockRestore();
  });

  it("rejects middleware control responses returned from route handlers", async () => {
    // The NextResponse.next() case is ported from Next.js:
    // test/e2e/app-dir/app-routes/app-custom-routes.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-routes/app-custom-routes.test.ts
    // The NextResponse.rewrite() case mirrors the adjacent App Route module validation.
    const cases = [
      {
        headerName: "x-middleware-next",
        headerValue: "1",
        message:
          "NextResponse.next() was used in a app route handler, this is not supported. See here for more info: https://nextjs.org/docs/messages/next-response-next-in-app-route-handler",
      },
      {
        headerName: "x-middleware-rewrite",
        headerValue: "https://example.com/rewritten",
        message:
          "NextResponse.rewrite() was used in a app route handler, this is not currently supported. Please remove the invocation to continue.",
      },
    ];

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      for (const testCase of cases) {
        const dynamicUsage = createDynamicUsageState();
        const reportedErrors: unknown[] = [];
        let wroteCache = false;
        let didClearRequestContext = false;

        recordedRouteSpans.length = 0;
        const response = await executeAppRouteHandler({
          buildPageCacheTags(pathname, extraTags) {
            return [pathname, ...extraTags];
          },
          cleanPathname: "/api/middleware-control",
          clearRequestContext() {
            didClearRequestContext = true;
          },
          consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
          executionContext: null,
          getAndClearPendingCookies() {
            return [];
          },
          getCollectedFetchTags() {
            return [];
          },
          getDraftModeCookieHeader() {
            return null;
          },
          handler: { dynamic: "auto" },
          handlerFn() {
            return new Response("should not be sent", {
              headers: { [testCase.headerName]: testCase.headerValue },
            });
          },
          isAutoHead: false,
          isProduction: true,
          isrRouteKey(pathname) {
            return "route:" + pathname;
          },
          async isrSet() {
            wroteCache = true;
          },
          markDynamicUsage: dynamicUsage.markDynamicUsage,
          method: "GET",
          middlewareContext: { headers: null, status: null },
          params: {},
          reportRequestError(error) {
            expect(activeRouteSpanCount).toBe(0);
            reportedErrors.push(error);
          },
          request: new Request("https://example.com/api/middleware-control"),
          revalidateSeconds: 60,
          routePattern: "/api/middleware-control",
          setHeadersAccessPhase() {
            return "render";
          },
        });

        expect(response.status).toBe(500);
        await expect(response.text()).resolves.toBe("");
        expect(
          reportedErrors.map((error) => (error instanceof Error ? error.message : String(error))),
        ).toEqual([testCase.message]);
        expect(wroteCache).toBe(false);
        expect(recordedRouteSpans).toContainEqual({
          errors: [],
          type: "AppRouteRouteHandlers.runHandler",
        });
        expect(didClearRequestContext).toBe(true);
      }
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("app route handler shared cacheability record", () => {
  async function execute(options: {
    bypassSharedCache?: boolean;
    cacheControl?: string;
    /** More headers the handler sets on its response. */
    responseHeaders?: HeadersInit;
    dynamic?: "auto" | "force-dynamic";
    method?: string;
    pathname?: string;
    readsRequest: boolean;
    routePattern: string;
    /** The key the response stage passes; `null` for none, as for a regeneration. */
    sharedCacheabilityKey?: string | null;
    /** Whether the dispatch's shared lookup missed (default) or it was bypassed. */
    lookedUp?: boolean;
    sharedStageBypassedByRecord?: boolean;
    status?: number;
    special?: "notFound" | "permanentRedirect" | "throws";
    middlewareContext?: { headers: Headers | null; status: number | null };
    link?: string;
    /** The route's own `revalidate`; `Infinity` for `revalidate = false`. */
    revalidateSeconds?: number | null;
    runtime?: "edge";
  }): Promise<Response> {
    const dynamicUsage = createDynamicUsageState();
    const pathname = options.pathname ?? options.routePattern;
    return executeAppRouteHandler({
      buildPageCacheTags() {
        return [];
      },
      bypassSharedCache: options.bypassSharedCache,
      cleanPathname: pathname,
      clearRequestContext() {},
      consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
      executionContext: null,
      getAndClearPendingCookies() {
        return [];
      },
      getCollectedFetchTags() {
        return [];
      },
      getDraftModeCookieHeader() {
        return null;
      },
      handler: { dynamic: options.dynamic ?? "auto", runtime: options.runtime },
      handlerFn() {
        // What `cookies()` or `headers()` report when a handler reads them.
        if (options.readsRequest) dynamicUsage.markDynamicUsage();
        if (options.special === "permanentRedirect") {
          throw { digest: "NEXT_REDIRECT;replace;%2Ftarget;308" };
        }
        if (options.special === "notFound") throw { digest: "NEXT_NOT_FOUND" };
        if (options.special === "throws") throw new Error("handler failed");
        const headers = new Headers(options.responseHeaders);
        if (options.cacheControl) headers.set("Cache-Control", options.cacheControl);
        if (options.link) headers.set("Link", options.link);
        return new Response("body", {
          headers,
          status: options.status ?? 200,
        });
      },
      isAutoHead: false,
      isProduction: true,
      isrRouteKey(pathname) {
        return pathname;
      },
      async isrSet() {},
      markDynamicUsage: dynamicUsage.markDynamicUsage,
      method: options.method ?? "GET",
      middlewareContext: options.middlewareContext ?? { headers: null, status: null },
      params: {},
      reportRequestError() {},
      request: new Request(`https://example.com${pathname}`, {
        method: options.method ?? "GET",
      }),
      revalidateSeconds: options.revalidateSeconds ?? null,
      routePattern: options.routePattern,
      setHeadersAccessPhase() {
        return "render";
      },
      sharedCacheability:
        options.sharedCacheabilityKey === null
          ? undefined
          : {
              key: options.sharedCacheabilityKey ?? keyFor(options.method ?? "GET", pathname),
              lookedUp: options.lookedUp ?? true,
              bypassedByRecord: options.sharedStageBypassedByRecord === true,
            },
    });
  }
  const dispatchOf = (key: string, lookedUp = true) => ({
    key,
    lookedUp,
    bypassedByRecord: false,
  });
  // The response stage keys a dispatch by its shared identity; any string
  // stands in for it here.
  const keyFor = (method: string, pathname: string) => `${method} ${pathname}`;

  // vinext's own never-cache answer marks a dispatch, and so does a policy of
  // the handler's own that the adapter reads as opting out of storage.
  it.each([
    {
      name: "reads the request and sets no policy",
      readsRequest: true,
      cacheControl: undefined,
      sharedUncacheable: true,
    },
    {
      name: "is force-dynamic and sets no policy",
      dynamic: "force-dynamic" as const,
      readsRequest: false,
      cacheControl: undefined,
      sharedUncacheable: true,
    },
    {
      name: "reads the request and sets a public policy",
      readsRequest: true,
      cacheControl: "public, s-maxage=60",
      sharedUncacheable: false,
    },
    {
      name: "reads the request and sets a private policy",
      readsRequest: true,
      cacheControl: "private, max-age=60",
      sharedUncacheable: true,
    },
    {
      name: "sets a private policy without reading the request",
      readsRequest: false,
      cacheControl: "private, max-age=60",
      sharedUncacheable: true,
    },
    {
      name: "sets a no-store policy without reading the request",
      readsRequest: false,
      cacheControl: "no-store",
      sharedUncacheable: true,
    },
    {
      name: "sets a browser-only max-age without reading the request",
      readsRequest: false,
      cacheControl: "max-age=60",
      sharedUncacheable: false,
    },
    {
      name: "neither reads the request nor sets a policy",
      readsRequest: false,
      cacheControl: undefined,
      sharedUncacheable: false,
    },
  ])(
    "records a GET handler that $name",
    async ({ name, dynamic, readsRequest, cacheControl, sharedUncacheable }) => {
      const routePattern = `/api/shared-record/${name.replaceAll(" ", "-")}`;
      await execute({ cacheControl, dynamic, readsRequest, routePattern });
      expect(isKnownSharedUncacheableAppRoute(keyFor("GET", routePattern))).toBe(sharedUncacheable);
      // A bypassed execution of the same answer leaves the record as it was.
      await execute({
        bypassSharedCache: true,
        cacheControl,
        dynamic,
        lookedUp: false,
        readsRequest,
        routePattern,
      });
      expect(isKnownSharedUncacheableAppRoute(keyFor("GET", routePattern))).toBe(sharedUncacheable);
      recordAppRouteSharedCacheability(dispatchOf(keyFor("GET", routePattern)), true);
    },
  );

  it.each<{
    name: string;
    headers: Record<string, string>;
    middlewareHeaders?: Record<string, string>;
    sharedUncacheable: boolean;
  }>([
    {
      name: "a private browser policy with a cacheable provider policy from middleware",
      headers: { "Cache-Control": "private, max-age=10" },
      middlewareHeaders: { "Cloudflare-CDN-Cache-Control": "max-age=3600" },
      sharedUncacheable: false,
    },
    {
      name: "a private browser policy beside a cacheable provider policy",
      headers: {
        "Cache-Control": "private, max-age=10",
        "Cloudflare-CDN-Cache-Control": "max-age=3600",
      },
      sharedUncacheable: false,
    },
    {
      name: "a no-store browser policy beside a cacheable provider policy",
      headers: {
        "Cache-Control": "no-store",
        "Cloudflare-CDN-Cache-Control": "public, max-age=1, stale-while-revalidate=60",
      },
      sharedUncacheable: false,
    },
    {
      name: "a private browser policy alone",
      headers: { "Cache-Control": "private, max-age=10" },
      sharedUncacheable: true,
    },
    {
      name: "a no-store provider policy",
      headers: {
        "Cache-Control": "public, max-age=10",
        "Cloudflare-CDN-Cache-Control": "no-store",
      },
      sharedUncacheable: true,
    },
  ])(
    "reads a handler's own policy as the Cloudflare adapter does: $name",
    async ({ name, headers, middlewareHeaders, sharedUncacheable }) => {
      // The Workers Response Store reads its provider headers before the
      // browser's Cache-Control, so only what it can never store marks.
      setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
      const routePattern = `/api/shared-record/cloudflare-${name.replaceAll(" ", "-")}`;
      await execute({
        middlewareContext: {
          headers: middlewareHeaders ? new Headers(middlewareHeaders) : null,
          status: null,
        },
        readsRequest: false,
        responseHeaders: headers,
        routePattern,
      });
      expect(isKnownSharedUncacheableAppRoute(keyFor("GET", routePattern))).toBe(sharedUncacheable);
      recordAppRouteSharedCacheability(dispatchOf(keyFor("GET", routePattern)), true);
    },
  );

  // Next.js stores a Route Handler's revalidation apart from its response
  // headers, so the framework stores a response with route `revalidate` (or
  // `revalidate = false`) whatever its browser policy; only a provider policy
  // that opts out of storage keeps it from a shared cache.
  it.each<{
    name: string;
    revalidateSeconds: number;
    headers: Record<string, string>;
    sharedUncacheable: boolean;
  }>([
    {
      name: "revalidate false with a no-store browser policy",
      revalidateSeconds: Infinity,
      headers: { "Cache-Control": "no-store" },
      sharedUncacheable: false,
    },
    {
      name: "revalidate 60 with a no-store browser policy",
      revalidateSeconds: 60,
      headers: { "Cache-Control": "no-store" },
      sharedUncacheable: false,
    },
    {
      name: "revalidate 60 with a private browser policy",
      revalidateSeconds: 60,
      headers: { "Cache-Control": "private, max-age=300" },
      sharedUncacheable: false,
    },
    {
      name: "revalidate 60 with a no-store provider policy",
      revalidateSeconds: 60,
      headers: {
        "Cache-Control": "public, max-age=10",
        "Cloudflare-CDN-Cache-Control": "no-store",
      },
      sharedUncacheable: true,
    },
  ])(
    "reads a framework-stored handler's own policy as admission does: $name",
    async ({ name, revalidateSeconds, headers, sharedUncacheable }) => {
      setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
      const routePattern = `/api/shared-record/framework-${name.replaceAll(" ", "-")}`;
      await execute({
        readsRequest: false,
        responseHeaders: headers,
        revalidateSeconds,
        routePattern,
      });
      expect(isKnownSharedUncacheableAppRoute(keyFor("GET", routePattern))).toBe(sharedUncacheable);
      recordAppRouteSharedCacheability(dispatchOf(keyFor("GET", routePattern)), true);
    },
  );

  it("sends a handler back after a response a shared cache could keep", async () => {
    const routePattern = "/api/shared-record/request-dependent-policy";
    const response = await execute({ readsRequest: true, routePattern });
    expect(response.headers.get("cache-control")).toMatch(/no-store/);
    expect(isKnownSharedUncacheableAppRoute(keyFor("GET", routePattern))).toBe(true);
    // Its policy depends on the request: this time it allows a shared cache.
    await execute({ cacheControl: "public, s-maxage=60", readsRequest: true, routePattern });
    expect(isKnownSharedUncacheableAppRoute(keyFor("GET", routePattern))).toBe(false);
  });

  it("records nothing without a key, as for a regeneration of a stored entry", async () => {
    // A store discards a non-cacheable regeneration and keeps serving the
    // entry it holds, so the regeneration never sends requests around it.
    const routePattern = "/api/shared-record/regeneration";
    await execute({ readsRequest: true, routePattern, sharedCacheabilityKey: null });
    expect(isKnownSharedUncacheableAppRoute(keyFor("GET", routePattern))).toBe(false);
    await execute({
      readsRequest: true,
      routePattern,
      sharedCacheabilityKey: null,
      special: "permanentRedirect",
    });
    expect(isKnownSharedUncacheableAppRoute(keyFor("GET", routePattern))).toBe(false);
  });

  it("records only GET and HEAD responses", async () => {
    const routePattern = "/api/shared-record/post";
    await execute({ method: "POST", readsRequest: true, routePattern });
    expect(isKnownSharedUncacheableAppRoute(keyFor("POST", routePattern))).toBe(false);
  });

  it.each(["permanentRedirect", "notFound"] as const)(
    "records a %s response, leaving its policy as Next.js does unless the record bypassed",
    async (special) => {
      const routePattern = `/api/shared-record/special-${special}`;
      // A normal response that read the request marks the route, so the
      // request stage sends the next request around the shared stage.
      await execute({ readsRequest: true, routePattern });
      expect(isKnownSharedUncacheableAppRoute(keyFor("GET", routePattern))).toBe(true);

      // Next.js sends a special response with no Cache-Control, and on the
      // shared stage admission adds its policy, so execution adds none.
      const sharedSpecial = await execute({ readsRequest: true, routePattern, special });
      expect(sharedSpecial.status).toBe(special === "notFound" ? 404 : 308);
      expect(sharedSpecial.headers.get("cache-control")).toBeNull();
      expect(isKnownSharedUncacheableAppRoute(keyFor("GET", routePattern))).toBe(true);
      // Without a response stage, nothing is recorded and nothing is added.
      const unstagedSpecial = await execute({
        readsRequest: true,
        routePattern,
        sharedCacheabilityKey: null,
        special,
      });
      expect(unstagedSpecial.headers.get("cache-control")).toBeNull();

      // A request the record sent around the shared stage reads the request
      // again and answers specially. No admission runs for it, so it says
      // no-store itself.
      const bypassedSpecial = await execute({
        lookedUp: false,
        readsRequest: true,
        routePattern,
        sharedStageBypassedByRecord: true,
        special,
      });
      expect(bypassedSpecial.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(isKnownSharedUncacheableAppRoute(keyFor("GET", routePattern))).toBe(true);

      // A special response that read nothing clears the record, and keeps
      // its headers as they were.
      const staticSpecial = await execute({ readsRequest: false, routePattern, special });
      expect(staticSpecial.headers.get("cache-control")).toBeNull();
      expect(isKnownSharedUncacheableAppRoute(keyFor("GET", routePattern))).toBe(false);
    },
  );

  it.each([
    { name: "a 404", status: 404, special: undefined },
    { name: "a 200", status: 200, special: undefined },
    { name: "a permanentRedirect", status: 308, special: "permanentRedirect" as const },
    { name: "a notFound", status: 404, special: "notFound" as const },
  ])(
    "gives $name without a policy the never-cache policy when the record bypassed the shared stage",
    async ({ status, special }) => {
      const routePattern = `/api/shared-record/bypassed-${status}-${special ?? "response"}`;
      const options = { readsRequest: false, routePattern, special, status };
      const shared = await execute(options);
      expect(shared.status).toBe(status);
      // On the shared stage, execution leaves its policy to admission.
      expect(shared.headers.get("cache-control")).toBeNull();
      const bypassed = await execute({ ...options, sharedStageBypassedByRecord: true });
      expect(bypassed.status).toBe(status);
      expect(bypassed.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
    },
  );

  it.each([
    { name: "its 500", middlewareContext: undefined, status: 500 },
    // Middleware may set the status, which makes the error look like a success.
    {
      name: "the 200 middleware gives it",
      middlewareContext: { headers: null, status: 200 },
      status: 200,
    },
  ])(
    "gives a handler that throws $name the never-cache policy when the record bypassed the shared stage",
    async ({ middlewareContext, status }) => {
      const options = {
        middlewareContext,
        readsRequest: false,
        routePattern: `/api/shared-record/bypassed-throws-${status}`,
        special: "throws" as const,
      };
      const shared = await execute(options);
      expect(shared.status).toBe(status);
      expect(shared.headers.get("cache-control")).toBeNull();
      const bypassed = await execute({ ...options, sharedStageBypassedByRecord: true });
      expect(bypassed.status).toBe(status);
      expect(bypassed.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
    },
  );

  it("keeps a middleware policy on a handler's error when the record bypassed the shared stage", async () => {
    const response = await execute({
      middlewareContext: {
        headers: new Headers({ "Cache-Control": "public, max-age=5" }),
        status: null,
      },
      readsRequest: false,
      routePattern: "/api/shared-record/bypassed-throws-middleware-policy",
      sharedStageBypassedByRecord: true,
      special: "throws",
    });
    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe("public, max-age=5");
  });

  it("keeps an Edge handler's Link provenance when the record bypassed the shared stage", async () => {
    // Middleware's Link makes finalization rebuild the response, so only the
    // rebuilt headers carry the mark that has outer config precede the
    // handler's Link instead of replacing it.
    const response = await execute({
      link: "</handler.css>; rel=preload; as=style",
      middlewareContext: {
        headers: new Headers({ Link: "</middleware.css>; rel=preload; as=style" }),
        status: null,
      },
      readsRequest: false,
      routePattern: "/api/shared-record/bypassed-edge-link",
      runtime: "edge",
      sharedStageBypassedByRecord: true,
    });
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(response.headers.get("link")).toBe(
      "</middleware.css>; rel=preload; as=style, </handler.css>; rel=preload; as=style",
    );
    expect(hasPostConfigLinkHeaders(response.headers)).toBe(true);
  });

  it("keeps a handler's own policy when the record bypassed the shared stage", async () => {
    const response = await execute({
      cacheControl: "public, max-age=60",
      readsRequest: false,
      routePattern: "/api/shared-record/bypassed-own-policy",
      sharedStageBypassedByRecord: true,
    });
    expect(response.headers.get("cache-control")).toBe("public, max-age=60");
  });

  it("marks a dispatch only from an execution whose shared lookup missed", async () => {
    // A bypassed execution saw nothing of the shared store, which another
    // isolate may have filled, so it can't say the store holds no entry.
    const routePattern = "/api/shared-record/bypassed-only";
    await execute({ lookedUp: false, readsRequest: true, routePattern });
    expect(isKnownSharedUncacheableAppRoute(keyFor("GET", routePattern))).toBe(false);
    await execute({
      lookedUp: false,
      readsRequest: true,
      routePattern,
      special: "permanentRedirect",
    });
    expect(isKnownSharedUncacheableAppRoute(keyFor("GET", routePattern))).toBe(false);
    // Clearing only costs a lookup, so a bypassed execution may clear a mark.
    await execute({ readsRequest: true, routePattern });
    expect(isKnownSharedUncacheableAppRoute(keyFor("GET", routePattern))).toBe(true);
    await execute({ lookedUp: false, readsRequest: false, routePattern });
    expect(isKnownSharedUncacheableAppRoute(keyFor("GET", routePattern))).toBe(false);
  });

  it("forgets a mark once it expires, so a lookup checks the shared store again", () => {
    vi.useFakeTimers();
    try {
      recordAppRouteSharedCacheability(dispatchOf("expiring"), false);
      vi.advanceTimersByTime(SHARED_UNCACHEABLE_TTL_MS - 1);
      expect(isKnownSharedUncacheableAppRoute("expiring")).toBe(true);
      vi.advanceTimersByTime(1);
      expect(isKnownSharedUncacheableAppRoute("expiring")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgets the oldest request once the record is full", () => {
    recordAppRouteSharedCacheability(dispatchOf("oldest"), false);
    for (let i = 0; i < 1000; i++) {
      recordAppRouteSharedCacheability(dispatchOf(`bulk/${i}`), false);
    }
    expect(isKnownSharedUncacheableAppRoute("oldest")).toBe(false);
    expect(isKnownSharedUncacheableAppRoute("bulk/999")).toBe(true);
    for (let i = 0; i < 1000; i++) {
      recordAppRouteSharedCacheability(dispatchOf(`bulk/${i}`), true);
    }
  });

  it("never marks a key longer than the record keeps", async () => {
    // A catch-all repeats a long path several times in its key, so the cap on
    // marks alone wouldn't bound what the record retains.
    const longest = "k".repeat(MAX_SHARED_UNCACHEABLE_KEY_LENGTH);
    recordAppRouteSharedCacheability(dispatchOf(longest), false);
    expect(isKnownSharedUncacheableAppRoute(longest)).toBe(true);
    recordAppRouteSharedCacheability(dispatchOf(longest), true);

    const oversized = `${longest}k`;
    recordAppRouteSharedCacheability(dispatchOf(oversized), false);
    expect(isKnownSharedUncacheableAppRoute(oversized)).toBe(false);

    // A request-reading handler whose key is oversized still gets its
    // never-cache answer, and is looked up again next time.
    const routePattern = "/api/shared-record/oversized";
    const response = await execute({
      readsRequest: true,
      routePattern,
      sharedCacheabilityKey: oversized,
    });
    expect(response.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
    expect(isKnownSharedUncacheableAppRoute(oversized)).toBe(false);
  });
});
