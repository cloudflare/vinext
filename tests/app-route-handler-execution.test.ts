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
import {
  isKnownDynamicAppRoute,
  isPrivateAppRoute,
} from "../packages/vinext/src/server/app-route-handler-runtime.js";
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

  async function runRouteInOwner(
    handlerFn: () => Promise<Response>,
    reportRequestError: (error: unknown) => void | Promise<void>,
    probeDeadlineMs?: number,
    dynamic: "auto" | "force-dynamic" = "auto",
  ): Promise<{ response: Response; probe?: Record<string, unknown> }> {
    const { runWithPrerenderWorkUnit } =
      await import("../packages/vinext/src/server/prerender-work-unit-setup.js");
    const { headersContextFromRequest } = await import("../packages/vinext/src/shims/headers.js");
    const request = new Request("https://example.com/api/report", {
      headers: { "x-test": "from-header" },
    });
    // The response stage finalizes a probe inside the request's context.
    const run = (finalize: (response: Response) => Promise<Response> = async (r) => r) =>
      runWithRequestContext(
        createRequestContext({ headersContext: headersContextFromRequest(request) }),
        async () =>
          finalize(
            await runWithPrerenderWorkUnit(
              () =>
                executeAppRouteHandler({
                  buildPageCacheTags: (pathname, extraTags) => [pathname, ...extraTags],
                  cleanPathname: "/api/report",
                  clearRequestContext() {},
                  consumeDynamicUsage: () => false,
                  executionContext: null,
                  getAndClearPendingCookies: () => [],
                  getCollectedFetchTags: () => [],
                  getDraftModeCookieHeader: () => null,
                  handler: { dynamic },
                  handlerFn,
                  isAutoHead: false,
                  isProduction: true,
                  isrRouteKey: (pathname) => "route:" + pathname,
                  async isrSet() {},
                  markDynamicUsage() {},
                  method: "GET",
                  middlewareContext: { headers: null, status: null },
                  params: {},
                  reportRequestError,
                  request,
                  revalidateSeconds: null,
                  routePattern: "/api/report-" + Date.now(),
                  setHeadersAccessPhase: () => "render",
                }),
              { cacheComponents: true, route: "/api/report" },
            ),
          ),
      );
    if (probeDeadlineMs === undefined) {
      const previous = process.env.VINEXT_PRERENDER;
      process.env.VINEXT_PRERENDER = "1";
      try {
        return { response: await run() };
      } finally {
        if (previous === undefined) delete process.env.VINEXT_PRERENDER;
        else process.env.VINEXT_PRERENDER = previous;
      }
    }
    const ctx = {
      [CACHEABILITY_REQUEST_STATE]: {
        captureDeadlineAt: Date.now() + probeDeadlineMs,
        mode: "probe" as const,
        route: { kind: "app-route" as const, pattern: "/api/report" },
      },
      waitUntil() {},
    };
    return runWithExecutionContext(ctx, async () => {
      let response!: Response;
      const finalized = await run((owned) => {
        response = owned;
        return finalizeWorkerCacheabilityResponse(owned, ctx);
      });
      return { response, probe: (await finalized.json()) as Record<string, unknown> };
    });
  }

  it("keeps a handler's 500 over a headers() read next to its error while onRequestError is still reporting", async () => {
    const reported: unknown[] = [];
    const { response } = await runRouteInOwner(
      async () => {
        await Promise.all([headers(), Promise.reject(new Error("route-boom"))]);
        return new Response("unreachable");
      },
      async (error) => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        reported.push(error);
      },
    );
    expect(response.status).toBe(500);
    expect(reported).toHaveLength(1);
  });

  it("keeps a handler's 500 over a headers() read next to its error while its revalidations drain", async () => {
    const previousHandler = getDataCacheHandler();
    setDataCacheHandler({
      get: previousHandler.get.bind(previousHandler),
      set: previousHandler.set.bind(previousHandler),
      async revalidateTag() {
        await new Promise((resolve) => setTimeout(resolve, 25));
      },
    });
    try {
      const { response } = await runRouteInOwner(
        async () => {
          revalidateTag("drained", { expire: 0 });
          await Promise.all([headers(), Promise.reject(new Error("route-boom"))]);
          return new Response("unreachable");
        },
        () => {},
      );
      expect(response.status).toBe(500);
    } finally {
      setDataCacheHandler(previousHandler);
    }
  });

  it.each([
    { api: "cookies", read: () => cookies() },
    { api: "headers", read: () => headers() },
  ])(
    "records a probe dynamic when a handler that answered despite a headers() read reads $api() from its body",
    async ({ api, read }) => {
      const { probe } = await runRouteInOwner(
        () =>
          Promise.all([headers(), Promise.reject(new Error("caught"))]).then(
            () => new Response("unreachable"),
            () =>
              new Response(
                new ReadableStream<Uint8Array>({
                  async start(controller) {
                    controller.enqueue(new TextEncoder().encode("start"));
                    await new Promise((resolve) => setTimeout(resolve, 10));
                    await read();
                    controller.close();
                  },
                }),
              ),
          ),
        () => {},
        200,
      );
      expect(probe).toMatchObject({
        reason: `\`${api}()\` requires request-time execution`,
        state: "dynamic",
      });
    },
  );

  it("keeps a probe's 500 when a handler that answered with it reads headers() again from its body", async () => {
    const { probe } = await runRouteInOwner(
      () =>
        Promise.all([headers(), Promise.reject(new Error("caught"))]).then(
          () => new Response("unreachable"),
          () =>
            new Response(
              new ReadableStream<Uint8Array>({
                async start(controller) {
                  controller.enqueue(new TextEncoder().encode("failed"));
                  await new Promise((resolve) => setTimeout(resolve, 10));
                  await headers();
                  controller.close();
                },
              }),
              { status: 500 },
            ),
        ),
      () => {},
      200,
    );
    expect(probe).toMatchObject({ reason: "route returned HTTP 500", state: "probe-failed" });
  });

  it("records a probe dynamic when a handler that answered despite a headers() read never finishes its body", async () => {
    const { probe } = await runRouteInOwner(
      () =>
        Promise.all([headers(), Promise.reject(new Error("caught"))]).then(
          () => new Response("unreachable"),
          () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode("start"));
                },
              }),
            ),
        ),
      () => {},
      200,
    );
    expect(probe).toMatchObject({
      reason: "`headers()` requires request-time execution",
      state: "dynamic",
    });
  });

  it("fails a probe whose streamed body errors after the handler answered despite a headers() read", async () => {
    const { probe } = await runRouteInOwner(
      () =>
        Promise.all([headers(), Promise.reject(new Error("caught"))]).then(
          () => new Response("unreachable"),
          () =>
            new Response(
              new ReadableStream<Uint8Array>({
                async start(controller) {
                  controller.enqueue(new TextEncoder().encode("start"));
                  await new Promise((resolve) => setTimeout(resolve, 10));
                  controller.error(new Error("body-boom"));
                },
              }),
            ),
        ),
      () => {},
      500,
      // Streams the body instead of completing it inside the handler.
      "force-dynamic",
    );
    expect(probe).toMatchObject({ reason: "body-boom", state: "probe-failed" });
  });

  it("keeps a probe's 500 when the handler's body reads headers() while the route completes it", async () => {
    const { probe } = await runRouteInOwner(
      async () =>
        new Response(
          // Pulled only once the route consumes it, after the handler answered.
          new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                void headers().then(() => {});
                await new Promise((resolve) => setTimeout(resolve, 10));
                controller.enqueue(new TextEncoder().encode("failed"));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
          { status: 500 },
        ),
      () => {},
      200,
    );
    expect(probe).toMatchObject({
      reason: "route returned HTTP 500",
      state: "probe-failed",
      status: 500,
    });
  });

  it("fails a probe whose handler returned NextResponse.next() after a headers() read while onRequestError never finishes reporting it", async () => {
    const { probe } = await runRouteInOwner(
      () =>
        Promise.all([headers(), Promise.reject(new Error("caught"))]).then(
          () => new Response("unreachable"),
          () => new Response(null, { headers: { "x-middleware-next": "1" } }),
        ),
      () => new Promise<void>(() => {}),
      50,
    );
    expect(probe).toMatchObject({
      reason: "response body did not complete before the probe deadline",
      state: "probe-failed",
    });
  });

  it("fails a probe whose body read headers() and failed while onRequestError never finishes reporting it", async () => {
    const { probe } = await runRouteInOwner(
      async () =>
        new Response(
          // Pulled only once the route consumes it, after the handler answered.
          new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                await Promise.all([headers(), Promise.reject(new Error("body-boom"))]).catch(
                  (error: unknown) => controller.error(error),
                );
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      () => new Promise<void>(() => {}),
      50,
    );
    expect(probe).toMatchObject({
      reason: "response body did not complete before the probe deadline",
      state: "probe-failed",
    });
  });

  it("fails a probe whose body read headers() and failed while the revalidations it queued drain past the deadline", async () => {
    const { _queuePendingRevalidation } =
      await import("../packages/vinext/src/shims/cache-request-state.js");
    const { probe } = await runRouteInOwner(
      async () =>
        new Response(
          // Pulled only once the route consumes it, after the handler answered.
          new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                _queuePendingRevalidation(new Promise((resolve) => setTimeout(resolve, 100)));
                await Promise.all([headers(), Promise.reject(new Error("body-boom"))]).catch(
                  (error: unknown) => controller.error(error),
                );
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      () => {},
      50,
    );
    expect(probe).toMatchObject({
      reason: "response body did not complete before the probe deadline",
      state: "probe-failed",
    });
  });

  it("fails a probe whose handler answered despite a headers() read while a failed revalidation waits for a slower one past the deadline", async () => {
    const { _queuePendingRevalidation } =
      await import("../packages/vinext/src/shims/cache-request-state.js");
    const { probe } = await runRouteInOwner(
      () =>
        Promise.all([headers(), Promise.reject(new Error("caught"))]).then(
          () => new Response("unreachable"),
          () => {
            const failed = Promise.reject(new Error("revalidation-boom"));
            failed.catch(() => {});
            _queuePendingRevalidation(failed);
            _queuePendingRevalidation(new Promise((resolve) => setTimeout(resolve, 100)));
            return new Response("caught");
          },
        ),
      () => {},
      50,
    );
    expect(probe).toMatchObject({
      reason: "response body did not complete before the probe deadline",
      state: "probe-failed",
    });
  });

  it("fails a probe whose handler body ended after a late headers() read while a detached cache fill runs past the deadline", async () => {
    const { workUnitAsyncStorage } =
      await import("../packages/vinext/src/shims/internal/work-unit-async-storage.js");
    const { probe } = await runRouteInOwner(
      async () => {
        const workUnit = workUnitAsyncStorage.getStore();
        if (workUnit?.type === "prerender")
          workUnit.trackPrerenderCacheRead?.(new Promise(() => {}));
        return new Response(
          // Pulled only once the route consumes it, after the handler answered.
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                void headers().then(() => {});
                controller.enqueue(new TextEncoder().encode("ok"));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
        );
      },
      () => {},
      50,
    );
    expect(probe).toMatchObject({
      reason: "response body did not complete before the probe deadline",
      state: "probe-failed",
    });
  });

  it("fails a probe whose streamed handler body ended after a late headers() read while a failed revalidation waits for a slower one", async () => {
    const { _queuePendingRevalidation } =
      await import("../packages/vinext/src/shims/cache-request-state.js");
    let pulls = 0;
    const { probe } = await runRouteInOwner(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                pulls += 1;
                if (pulls > 1) {
                  controller.close();
                  return;
                }
                void headers().then(() => {});
                const failed = Promise.reject(new Error("revalidation-boom"));
                failed.catch(() => {});
                _queuePendingRevalidation(failed);
                _queuePendingRevalidation(new Promise((resolve) => setTimeout(resolve, 200)));
                // Over the capture limit, so the route streams the rest.
                controller.enqueue(new Uint8Array(17 * 1024 * 1024));
              },
            },
            { highWaterMark: 0 },
          ),
        ),
      () => {},
      100,
    );
    expect(probe).toMatchObject({
      reason: "response body did not complete before the probe deadline",
      state: "probe-failed",
    });
  });

  it("ends a build prerender as dynamic when a handler's body waits on headers() after it answered", async () => {
    const { VINEXT_PRERENDER_CACHE_LIFE_HEADER } =
      await import("../packages/vinext/src/server/headers.js");
    const { response } = await runRouteInOwner(
      async () =>
        new Response(
          // Pulled only once the route consumes it, after the handler answered.
          new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                await headers();
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
          { headers: { "Cache-Control": "public, max-age=60" } },
        ),
      () => {},
    );
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get(VINEXT_PRERENDER_CACHE_LIFE_HEADER)).toContain('"revalidate":0');
    expect(await response.text()).toBe("");
  }, 5_000);

  it("ends a build prerender as dynamic when a handler that answered despite a headers() read has a body waiting on headers()", async () => {
    const { VINEXT_PRERENDER_CACHE_LIFE_HEADER } =
      await import("../packages/vinext/src/server/headers.js");
    const { response } = await runRouteInOwner(
      () =>
        Promise.all([headers(), Promise.reject(new Error("caught"))]).then(
          () => new Response("unreachable"),
          () =>
            new Response(
              // Pulled only once the route consumes it, after the handler answered.
              new ReadableStream<Uint8Array>(
                {
                  async pull(controller) {
                    await headers();
                    controller.close();
                  },
                },
                { highWaterMark: 0 },
              ),
              { headers: { "Cache-Control": "public, max-age=60" } },
            ),
        ),
      () => {},
    );
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get(VINEXT_PRERENDER_CACHE_LIFE_HEADER)).toContain('"revalidate":0');
  }, 5_000);

  it("ends a build prerender as dynamic soon when a handler body's start() read headers() before the handler answered", async () => {
    const { VINEXT_PRERENDER_CACHE_LIFE_HEADER } =
      await import("../packages/vinext/src/server/headers.js");
    const { response } = await runRouteInOwner(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            // Runs while the handler builds its Response, so the read signals
            // before the handler answers.
            async start(controller) {
              await headers();
              controller.close();
            },
          }),
          { headers: { "Cache-Control": "public, max-age=60" } },
        ),
      () => {},
    );
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get(VINEXT_PRERENDER_CACHE_LIFE_HEADER)).toContain('"revalidate":0');
    expect(await response.text()).toBe("");
  }, 5_000);

  it("ends a build prerender as dynamic for a handler body the route streams past its bounded capture", async () => {
    const { VINEXT_PRERENDER_CACHE_LIFE_HEADER } =
      await import("../packages/vinext/src/server/headers.js");
    let pulls = 0;
    const { response } = await runRouteInOwner(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                pulls += 1;
                if (pulls === 1) {
                  // Over the capture limit, so the route streams the rest.
                  controller.enqueue(new Uint8Array(17 * 1024 * 1024));
                  return;
                }
                await headers();
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
          { headers: { "Cache-Control": "public, max-age=60" } },
        ),
      () => {},
    );
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get(VINEXT_PRERENDER_CACHE_LIFE_HEADER)).toContain('"revalidate":0');
    expect(await response.text()).toBe("");
  }, 5_000);

  it("keeps a build prerender's whole handler body that runs past its bounded capture without reading request data", async () => {
    let pulls = 0;
    const { response } = await runRouteInOwner(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                pulls += 1;
                if (pulls > 1) {
                  controller.close();
                  return;
                }
                // Over the capture limit, so the route streams the rest.
                controller.enqueue(new Uint8Array(17 * 1024 * 1024).fill(97));
              },
            },
            { highWaterMark: 0 },
          ),
          { headers: { "Cache-Control": "public, max-age=60" } },
        ),
      () => {},
    );
    expect(response.headers.get("cache-control")).toBe("public, max-age=60");
    expect((await response.arrayBuffer()).byteLength).toBe(17 * 1024 * 1024);
  }, 5_000);

  it.each([
    { label: "never ends", rest: () => new Promise<void>(() => {}) },
    { label: "always has more", rest: async () => {} },
  ])(
    "ends a build prerender as dynamic for a handler body past its bounded capture that $label",
    async ({ rest }) => {
      const { VINEXT_PRERENDER_CACHE_LIFE_HEADER } =
        await import("../packages/vinext/src/server/headers.js");
      let pulls = 0;
      const { response } = await runRouteInOwner(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>(
              {
                async pull(controller) {
                  pulls += 1;
                  if (pulls === 1) {
                    // Over the capture limit, so the route streams the rest.
                    controller.enqueue(new Uint8Array(17 * 1024 * 1024));
                    return;
                  }
                  await rest();
                  controller.enqueue(new Uint8Array(1));
                },
              },
              { highWaterMark: 0 },
            ),
            { headers: { "Cache-Control": "public, max-age=60" } },
          ),
        () => {},
      );
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(response.headers.get(VINEXT_PRERENDER_CACHE_LIFE_HEADER)).toContain('"revalidate":0');
    },
    5_000,
  );

  it("keeps a build prerender's whole handler body past its bounded capture while its revalidations drain", async () => {
    const { _queuePendingRevalidation } =
      await import("../packages/vinext/src/shims/cache-request-state.js");
    let pulls = 0;
    const { response } = await runRouteInOwner(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                pulls += 1;
                if (pulls > 1) {
                  controller.close();
                  return;
                }
                // The route drains it once the body ends.
                _queuePendingRevalidation(new Promise((resolve) => setTimeout(resolve, 50)));
                // Over the capture limit, so the route streams the rest.
                controller.enqueue(new Uint8Array(17 * 1024 * 1024).fill(97));
              },
            },
            { highWaterMark: 0 },
          ),
          { headers: { "Cache-Control": "public, max-age=60" } },
        ),
      () => {},
    );
    expect(response.headers.get("cache-control")).toBe("public, max-age=60");
    expect((await response.arrayBuffer()).byteLength).toBe(17 * 1024 * 1024);
  }, 5_000);

  it("fails a probe whose body yields more past its deadline after a late headers() read", async () => {
    const ctx = {
      [CACHEABILITY_REQUEST_STATE]: {
        captureDeadlineAt: Date.now() - 1,
        mode: "probe" as const,
        probeBailout: {
          kind: "late-request-api" as const,
          outcome: {
            cacheable: false,
            dynamicUsage: true,
            reason: "`headers()` requires request-time execution",
          },
        },
        route: { kind: "app-route" as const, pattern: "/api/report" },
      },
      waitUntil() {},
    };
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(new Uint8Array([1]));
          controller.error(new Error("body-boom"));
        },
      },
      { highWaterMark: 0 },
    );
    const finalized = await finalizeWorkerCacheabilityResponse(new Response(body), ctx);
    expect(await finalized.json()).toMatchObject({ reason: "body-boom", state: "probe-failed" });
  });

  it("records a probe dynamic whose body still has more past its deadline after a late headers() read", async () => {
    const ctx = {
      [CACHEABILITY_REQUEST_STATE]: {
        captureDeadlineAt: Date.now() - 1,
        mode: "probe" as const,
        probeBailout: {
          kind: "late-request-api" as const,
          outcome: {
            cacheable: false,
            dynamicUsage: true,
            reason: "`headers()` requires request-time execution",
          },
        },
        route: { kind: "app-route" as const, pattern: "/api/report" },
      },
      waitUntil() {},
    };
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // More chunks than the reads one task past the deadline gets.
        for (let i = 0; i < 300; i++) controller.enqueue(new Uint8Array([i % 256]));
      },
    });
    const finalized = await finalizeWorkerCacheabilityResponse(new Response(body), ctx);
    expect(await finalized.json()).toMatchObject({
      reason: "`headers()` requires request-time execution",
      state: "dynamic",
    });
  });

  it("fails a probe whose body already failed when its deadline passed after a late headers() read", async () => {
    const ctx = {
      [CACHEABILITY_REQUEST_STATE]: {
        captureDeadlineAt: Date.now() - 1,
        mode: "probe" as const,
        probeBailout: {
          kind: "late-request-api" as const,
          outcome: {
            cacheable: false,
            dynamicUsage: true,
            reason: "`headers()` requires request-time execution",
          },
        },
        route: { kind: "app-route" as const, pattern: "/api/report" },
      },
      waitUntil() {},
    };
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("body-boom"));
      },
    });
    const finalized = await finalizeWorkerCacheabilityResponse(new Response(body), ctx);
    expect(await finalized.json()).toMatchObject({ reason: "body-boom", state: "probe-failed" });
  });

  it("stops a probe at its deadline while onRequestError never finishes reporting", async () => {
    const { probe } = await runRouteInOwner(
      async () => {
        await Promise.all([headers(), Promise.reject(new Error("route-boom"))]);
        return new Response("unreachable");
      },
      () => new Promise<void>(() => {}),
      50,
    );
    expect(probe).toMatchObject({
      reason: "response body did not complete before the probe deadline",
      state: "probe-failed",
    });
  });

  it.each([
    { label: "an empty 204", init: { status: 204 }, body: null },
    { label: "a 200 with a body", init: { status: 200 }, body: "caught" },
  ])(
    "keeps $label a handler answers despite a headers() read next to a caught rejection",
    async ({ init, body }) => {
      const { response } = await runRouteInOwner(
        () =>
          Promise.all([headers(), Promise.reject(new Error("caught"))]).then(
            () => new Response("unreachable"),
            () => new Response(body, init),
          ),
        () => {},
      );
      expect(response.status).toBe(init.status);
      expect(await response.text()).toBe(body ?? "");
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

  it("remembers whether a route handler's last response could only stay private", async () => {
    const routePattern = "/api/private-" + Date.now();
    const respond = (handlerFn: (request: Request) => Response) => {
      const dynamicUsage = createDynamicUsageState();
      return executeAppRouteHandler({
        buildPageCacheTags(pathname, extraTags) {
          return [pathname, ...extraTags];
        },
        cleanPathname: routePattern,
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
        handlerFn,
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
        request: new Request(`https://example.com${routePattern}`, {
          headers: { "x-test": "from-header" },
        }),
        revalidateSeconds: null,
        routePattern,
        setHeadersAccessPhase() {
          return "render";
        },
      });
    };

    // Read the request and set no policy: no shared cache can keep it.
    await respond((request) => Response.json({ ping: request.headers.get("x-test") }));
    expect(isPrivateAppRoute(routePattern)).toBe(true);

    // Its own shared policy keeps it storable, as Next.js keeps that policy.
    await respond((request) =>
      Response.json(
        { ping: request.headers.get("x-test") },
        { headers: { "Cache-Control": "public, s-maxage=60" } },
      ),
    );
    expect(isPrivateAppRoute(routePattern)).toBe(false);

    // Its own policy can also opt out, without reading the request.
    await respond(() =>
      Response.json({ ping: "static" }, { headers: { "Cache-Control": "private, max-age=300" } }),
    );
    expect(isPrivateAppRoute(routePattern)).toBe(true);

    // Neither read the request nor opted out: it could be stored.
    await respond(() => Response.json({ ping: "static" }));
    expect(isPrivateAppRoute(routePattern)).toBe(false);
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
