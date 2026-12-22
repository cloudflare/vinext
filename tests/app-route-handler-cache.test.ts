import {
  createWorkerCacheabilityAdmissionContext,
  createCacheabilityAdmissionCaptureBudget,
} from "../packages/vinext/src/server/cacheability-request.js";
import {
  CACHEABILITY_REQUEST_STATE,
  type RouteCacheabilityState,
} from "../packages/vinext/src/shims/cacheability-classification.js";
import { runWithExecutionContext } from "../packages/vinext/src/shims/request-context.js";
import { describe, expect, it, vi } from "vite-plus/test";
import { readAppRouteHandlerCacheResponse } from "../packages/vinext/src/server/app-route-handler-cache.js";
import { isKnownDynamicAppRoute } from "../packages/vinext/src/server/app-route-handler-runtime.js";
import type { ISRCacheEntry } from "../packages/vinext/src/server/isr-cache.js";
import type { CachedRouteValue } from "../packages/vinext/src/shims/cache.js";
import type { HeadersAccessPhase } from "../packages/vinext/src/shims/headers.js";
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
  id: "app-route-handler-cache-test",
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

function buildISRCacheEntry(value: CachedRouteValue, isStale = false): ISRCacheEntry {
  return {
    isStale,
    value: {
      lastModified: Date.now(),
      value,
    },
  };
}

function buildCachedRouteValue(
  body: string,
  headers: Record<string, string> = {},
): CachedRouteValue {
  return {
    kind: "APP_ROUTE",
    body: new TextEncoder().encode(body).buffer,
    status: 200,
    headers,
  };
}

type ReadAppRouteHandlerCacheOptions = Parameters<typeof readAppRouteHandlerCacheResponse>[0];

function createReadOptions(
  overrides: Partial<ReadAppRouteHandlerCacheOptions> = {},
): ReadAppRouteHandlerCacheOptions {
  return {
    buildPageCacheTags(pathname, extraTags) {
      return [pathname, ...extraTags];
    },
    cleanPathname: "/api/cached",
    clearRequestContext() {},
    consumeDynamicUsage() {
      return false;
    },
    getCollectedFetchTags() {
      return [];
    },
    async handlerFn() {
      return new Response("fresh");
    },
    isAutoHead: false,
    async isrGet() {
      return null;
    },
    isrRouteKey(pathname) {
      return `route:${pathname}`;
    },
    async isrSet() {},
    markDynamicUsage() {},
    middlewareContext: { headers: null, status: null },
    params: {},
    requestUrl: "https://example.com/api/cached",
    revalidateSearchParams: new URLSearchParams(),
    revalidateSeconds: 60,
    routePattern: "/api/cached",
    async runInRevalidationContext(renderFn) {
      await renderFn();
    },
    scheduleBackgroundRegeneration() {},
    setHeadersAccessPhase() {
      return "render";
    },
    setNavigationContext() {},
    ...overrides,
  };
}

describe("app route handler cache helpers", () => {
  it("does not serve or background-regenerate hard-expired route handlers", async () => {
    const scheduleBackgroundRegeneration = vi.fn();
    const clearRequestContext = vi.fn();
    const response = await readAppRouteHandlerCacheResponse(
      createReadOptions({
        clearRequestContext,
        async isrGet() {
          return {
            ...buildISRCacheEntry(buildCachedRouteValue("expired"), true),
            isExpired: true,
          };
        },
        scheduleBackgroundRegeneration,
      }),
    );

    expect(response).toBeNull();
    expect(scheduleBackgroundRegeneration).not.toHaveBeenCalled();
    expect(clearRequestContext).not.toHaveBeenCalled();
  });

  it("returns HIT responses from cached APP_ROUTE entries", async () => {
    let didClearRequestContext = false;

    const response = await readAppRouteHandlerCacheResponse({
      buildPageCacheTags(pathname, extraTags) {
        return [pathname, ...extraTags];
      },
      cleanPathname: "/api/cached",
      clearRequestContext() {
        didClearRequestContext = true;
      },
      consumeDynamicUsage() {
        return false;
      },
      getCollectedFetchTags() {
        return [];
      },
      handlerFn() {
        throw new Error("should not run");
      },
      isAutoHead: false,
      async isrGet() {
        return buildISRCacheEntry(
          buildCachedRouteValue("from-cache", { "content-type": "text/plain" }),
        );
      },
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {},
      markDynamicUsage() {},
      middlewareContext: {
        headers: new Headers([["x-middleware", "present"]]),
        status: 202,
      },
      params: {},
      requestUrl: "https://example.com/api/cached",
      revalidateSearchParams: new URLSearchParams("a=1"),
      revalidateSeconds: 60,
      routePattern: "/api/cached",
      async runInRevalidationContext(renderFn) {
        await renderFn();
      },
      scheduleBackgroundRegeneration() {
        throw new Error("should not schedule regeneration");
      },
      setHeadersAccessPhase() {
        return "render";
      },
      setNavigationContext() {},
    });

    expect(response?.status).toBe(202);
    expect(response?.headers.get("x-vinext-cache")).toBe("HIT");
    expect(response?.headers.get("x-middleware")).toBe("present");
    await expect(response?.text()).resolves.toBe("from-cache");
    expect(didClearRequestContext).toBe(true);
  });

  // Next caches error responses produced after a successful initial prerender.
  // https://github.com/vercel/next.js/blob/v16.2.7/packages/next/src/build/templates/app-route.ts
  it.each([400, 500])("stores status %s during existing route ISR regeneration", async (status) => {
    const writes = vi.fn();
    let regenerate: (() => Promise<void>) | undefined;
    await readAppRouteHandlerCacheResponse(
      createReadOptions({
        isrGet: async () => buildISRCacheEntry(buildCachedRouteValue("original"), true),
        handlerFn: () => new Response("regenerated error", { status }),
        isrSet: writes,
        scheduleBackgroundRegeneration: (_key, render) => {
          regenerate = render;
        },
      }),
    );
    await regenerate!();
    expect(writes).toHaveBeenCalledOnce();
    expect(writes.mock.calls[0][1].status).toBe(status);
  });

  it("does not store a regeneration that reads request data while streaming", async () => {
    const usage = createDynamicUsageState();
    const writes = vi.fn();
    let regenerate: (() => Promise<void>) | undefined;
    const response = await readAppRouteHandlerCacheResponse(
      createReadOptions({
        ...usage,
        routePattern: "/api/late-dynamic-regeneration",
        isrGet: async () =>
          buildISRCacheEntry(
            buildCachedRouteValue("original", { "cache-control": "private, max-age=300" }),
            true,
          ),
        handlerFn: (request) =>
          new Response(
            new ReadableStream({
              async pull(controller) {
                await Promise.resolve();
                controller.enqueue(
                  new TextEncoder().encode(request.headers.get("x-visitor") ?? "anonymous"),
                );
                controller.close();
              },
            }),
            { headers: { "Cache-Control": "public, max-age=3600" } },
          ),
        isrSet: writes,
        scheduleBackgroundRegeneration: (_key, render) => {
          regenerate = render;
        },
      }),
    );
    expect(response?.headers.get("Cache-Control")).toBe("private, max-age=300");
    await expect(response?.text()).resolves.toBe("original");
    await regenerate!();
    expect(writes).not.toHaveBeenCalled();
    expect(isKnownDynamicAppRoute("/api/late-dynamic-regeneration")).toBe(true);
  });

  it.each(["dynamic", "capture-limit"])(
    "releases rejected regeneration captures: %s",
    async (reason) => {
      const budget = createCacheabilityAdmissionCaptureBudget(
        reason === "capture-limit" ? 1 : 1024,
      );
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        new Request("https://example.com/api/cleanup"),
        null,
        "build",
        true,
      );
      (Reflect.get(context, CACHEABILITY_REQUEST_STATE) as RouteCacheabilityState).captureBudget =
        budget;
      const writes = vi.fn();
      const routePattern = `/api/regeneration-cleanup-${reason}`;
      let regenerate: (() => Promise<void>) | undefined;
      const response = await readAppRouteHandlerCacheResponse(
        createReadOptions({
          routePattern,
          isrGet: async () => buildISRCacheEntry(buildCachedRouteValue("previous"), true),
          handlerFn: (request) =>
            new Response(
              new ReadableStream({
                pull(controller) {
                  if (reason === "dynamic") request.headers.get("x-visitor");
                  controller.enqueue(new TextEncoder().encode("body"));
                  controller.close();
                },
              }),
            ),
          isrSet: writes,
          runInRevalidationContext: (render) => runWithExecutionContext(context, render),
          scheduleBackgroundRegeneration: (_key, render) => {
            regenerate = render;
          },
        }),
      );
      await response?.body?.cancel();
      await regenerate!();
      expect(writes).not.toHaveBeenCalled();
      expect(budget.reservedBytes).toBe(0);
      expect(isKnownDynamicAppRoute(routePattern)).toBe(reason === "dynamic");
    },
  );

  it("returns STALE responses and regenerates cached route handlers in the background", async () => {
    const dynamicUsage = createDynamicUsageState();
    const scheduledRegenerations: Array<() => Promise<void>> = [];
    const isrSetCalls: Array<{
      key: string;
      expireSeconds: number | undefined;
      revalidateSeconds: number | false;
      tags: string[];
    }> = [];
    const navigationCalls: Array<string | null> = [];

    const response = await readAppRouteHandlerCacheResponse({
      basePath: "/base",
      buildPageCacheTags(pathname, extraTags) {
        return [pathname, ...extraTags];
      },
      cleanPathname: "/api/stale",
      clearRequestContext() {},
      consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
      getCollectedFetchTags() {
        return ["tag:regen"];
      },
      handlerFn() {
        return Response.json({
          ok: true,
        });
      },
      i18n: { locales: ["en"], defaultLocale: "en" },
      isAutoHead: false,
      async isrGet() {
        return buildISRCacheEntry(buildCachedRouteValue("from-stale"), true);
      },
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet(key, value, policy) {
        expect(activeRouteSpanCount).toBe(0);
        expect(value.kind).toBe("APP_ROUTE");
        isrSetCalls.push({
          key,
          expireSeconds: policy.cacheControl.expire,
          revalidateSeconds: policy.cacheControl.revalidate,
          tags: policy.tags ?? [],
        });
      },
      markDynamicUsage: dynamicUsage.markDynamicUsage,
      middlewareContext: { headers: null, status: null },
      params: { slug: "demo" },
      requestUrl: "https://example.com/base/api/stale?ping=pong",
      revalidateSearchParams: new URLSearchParams("ping=pong"),
      expireSeconds: 300,
      revalidateSeconds: 60,
      routePattern: "/api/stale",
      async runInRevalidationContext(renderFn) {
        await renderFn();
      },
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRegenerations.push(renderFn);
      },
      setHeadersAccessPhase() {
        return "render";
      },
      setNavigationContext(context) {
        navigationCalls.push(context?.pathname ?? null);
      },
    });

    expect(response?.headers.get("x-vinext-cache")).toBe("STALE");
    await expect(response?.text()).resolves.toBe("from-stale");
    expect(scheduledRegenerations).toHaveLength(1);

    await scheduledRegenerations[0]();

    expect(isrSetCalls).toEqual([
      {
        key: "route:/api/stale",
        expireSeconds: 300,
        revalidateSeconds: 60,
        tags: ["/api/stale", "tag:regen"],
      },
    ]);
    expect(navigationCalls).toEqual(["/api/stale", null]);
  });

  it("sets the route-handler header access phase while stale route handlers regenerate", async () => {
    const dynamicUsage = createDynamicUsageState();
    const scheduledRegens: Array<() => Promise<void>> = [];
    const phases: string[] = [];
    const options = {
      buildPageCacheTags(pathname: string, extraTags: string[]) {
        return [pathname, ...extraTags];
      },
      cleanPathname: "/api/stale-force-static",
      clearRequestContext() {},
      consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
      dynamicConfig: "force-static",
      getCollectedFetchTags() {
        return [];
      },
      handlerFn() {
        return new Response("regenerated");
      },
      isAutoHead: false,
      async isrGet() {
        return buildISRCacheEntry(buildCachedRouteValue("from-stale"), true);
      },
      isrRouteKey(pathname: string) {
        return "route:" + pathname;
      },
      async isrSet() {},
      markDynamicUsage: dynamicUsage.markDynamicUsage,
      middlewareContext: { headers: null, status: null },
      params: {},
      requestUrl: "https://example.com/api/stale-force-static",
      revalidateSearchParams: new URLSearchParams(),
      revalidateSeconds: 60,
      routePattern: "/api/stale-force-static",
      async runInRevalidationContext(renderFn: () => Promise<void>) {
        await renderFn();
      },
      scheduleBackgroundRegeneration(_key: string, renderFn: () => Promise<void>) {
        scheduledRegens.push(renderFn);
      },
      setHeadersAccessPhase(phase: HeadersAccessPhase): HeadersAccessPhase {
        phases.push(phase);
        return "render";
      },
      setNavigationContext() {},
    };

    await readAppRouteHandlerCacheResponse(options);

    const scheduledRegenRun = scheduledRegens[0];
    expect(scheduledRegens).toHaveLength(1);
    if (!scheduledRegenRun) {
      throw new Error("Expected scheduled route regeneration");
    }
    await scheduledRegenRun();

    expect(phases).toEqual(["route-handler"]);
  });

  it("skips regeneration writes when the stale handler reads dynamic request data", async () => {
    const dynamicUsage = createDynamicUsageState();
    const routePattern = "/api/stale-dynamic-" + Date.now();
    const scheduledRegens: Array<() => Promise<void>> = [];
    let wroteCache = false;

    await readAppRouteHandlerCacheResponse({
      buildPageCacheTags(pathname, extraTags) {
        return [pathname, ...extraTags];
      },
      cleanPathname: "/api/stale-dynamic",
      clearRequestContext() {},
      consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
      getCollectedFetchTags() {
        return [];
      },
      handlerFn(request) {
        return Response.json({
          ping: request.headers.get("x-test"),
        });
      },
      isAutoHead: false,
      async isrGet() {
        return buildISRCacheEntry(buildCachedRouteValue("from-stale"), true);
      },
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {
        wroteCache = true;
      },
      markDynamicUsage: dynamicUsage.markDynamicUsage,
      middlewareContext: { headers: null, status: null },
      params: {},
      requestUrl: "https://example.com/api/stale-dynamic",
      revalidateSearchParams: new URLSearchParams(),
      revalidateSeconds: 60,
      routePattern,
      async runInRevalidationContext(renderFn) {
        await renderFn();
      },
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRegens.push(renderFn);
      },
      setHeadersAccessPhase() {
        return "render";
      },
      setNavigationContext() {},
    });

    const scheduledRegenRun = scheduledRegens[0];
    expect(scheduledRegens).toHaveLength(1);
    if (!scheduledRegenRun) {
      throw new Error("Expected scheduled route regeneration");
    }
    await scheduledRegenRun();

    expect(wroteCache).toBe(false);
    expect(isKnownDynamicAppRoute(routePattern)).toBe(true);
  });

  // The handler gets a real request whose cf is served from its prototype, so
  // enumerating it can't tell a request with Workers metadata from one without:
  // cf never appears, and the regeneration may store what it renders.
  it("keeps cf out of a stale handler's enumeration of a request without cf", async () => {
    const dynamicUsage = createDynamicUsageState();
    const routePattern = "/api/stale-cf-reflection-" + Date.now();
    const scheduledRegens: Array<() => Promise<void>> = [];
    const writtenBodies: string[] = [];

    await readAppRouteHandlerCacheResponse(
      createReadOptions({
        cleanPathname: "/api/stale-cf-reflection",
        consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
        handlerFn(request) {
          return Response.json({ hasCf: Object.keys(request).includes("cf") });
        },
        async isrGet() {
          return buildISRCacheEntry(buildCachedRouteValue("from-stale"), true);
        },
        async isrSet(_key, value) {
          if (value.kind === "APP_ROUTE") writtenBodies.push(new TextDecoder().decode(value.body));
        },
        markDynamicUsage: dynamicUsage.markDynamicUsage,
        routePattern,
        scheduleBackgroundRegeneration(_key, renderFn) {
          scheduledRegens.push(renderFn);
        },
      }),
    );

    expect(scheduledRegens).toHaveLength(1);
    await scheduledRegens[0]!();

    expect(writtenBodies).toEqual([JSON.stringify({ hasCf: false })]);
    expect(isKnownDynamicAppRoute(routePattern)).toBe(false);
  });

  it("skips regeneration writes when a stale handler reads cf on a request without cf", async () => {
    const dynamicUsage = createDynamicUsageState();
    const routePattern = "/api/stale-cf-read-" + Date.now();
    const scheduledRegens: Array<() => Promise<void>> = [];
    let wroteCache = false;

    await readAppRouteHandlerCacheResponse(
      createReadOptions({
        cleanPathname: "/api/stale-cf-read",
        consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
        handlerFn(request) {
          return Response.json({ hasCf: Reflect.get(request, "cf") !== undefined });
        },
        async isrGet() {
          return buildISRCacheEntry(buildCachedRouteValue("from-stale"), true);
        },
        async isrSet() {
          wroteCache = true;
        },
        markDynamicUsage: dynamicUsage.markDynamicUsage,
        routePattern,
        scheduleBackgroundRegeneration(_key, renderFn) {
          scheduledRegens.push(renderFn);
        },
      }),
    );

    expect(scheduledRegens).toHaveLength(1);
    await scheduledRegens[0]!();

    expect(wroteCache).toBe(false);
    expect(isKnownDynamicAppRoute(routePattern)).toBe(true);
  });

  it("rejects invalid route handler responses during background regeneration", async () => {
    const dynamicUsage = createDynamicUsageState();
    const scheduledRegens: Array<() => Promise<void>> = [];
    let wroteCache = false;

    const response = await readAppRouteHandlerCacheResponse({
      buildPageCacheTags(pathname, extraTags) {
        return [pathname, ...extraTags];
      },
      cleanPathname: "/api/stale-invalid",
      clearRequestContext() {},
      consumeDynamicUsage: dynamicUsage.consumeDynamicUsage,
      getCollectedFetchTags() {
        return [];
      },
      handlerFn() {
        return new Response("should not be cached", {
          headers: { "x-middleware-next": "1" },
        });
      },
      isAutoHead: false,
      async isrGet() {
        return buildISRCacheEntry(buildCachedRouteValue("from-stale"), true);
      },
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {
        wroteCache = true;
      },
      markDynamicUsage: dynamicUsage.markDynamicUsage,
      middlewareContext: { headers: null, status: null },
      params: {},
      requestUrl: "https://example.com/api/stale-invalid",
      revalidateSearchParams: new URLSearchParams(),
      revalidateSeconds: 60,
      routePattern: "/api/stale-invalid",
      async runInRevalidationContext(renderFn) {
        await renderFn();
      },
      scheduleBackgroundRegeneration(_key, renderFn) {
        scheduledRegens.push(renderFn);
      },
      setHeadersAccessPhase() {
        return "render";
      },
      setNavigationContext() {},
    });

    expect(response?.headers.get("x-vinext-cache")).toBe("STALE");
    await expect(response?.text()).resolves.toBe("from-stale");
    expect(scheduledRegens).toHaveLength(1);

    const scheduledRegenRun = scheduledRegens[0];
    if (!scheduledRegenRun) {
      throw new Error("Expected scheduled route regeneration");
    }

    recordedRouteSpans.length = 0;
    await expect(scheduledRegenRun()).rejects.toThrow(
      "NextResponse.next() was used in a app route handler",
    );
    expect(wroteCache).toBe(false);
    expect(recordedRouteSpans).toContainEqual({
      errors: [],
      type: "AppRouteRouteHandlers.runHandler",
    });
  });

  it("keeps stale regeneration control responses successful", async () => {
    const scheduledRegens: Array<() => Promise<void>> = [];
    await readAppRouteHandlerCacheResponse(
      createReadOptions({
        handlerFn() {
          throw { digest: "NEXT_REDIRECT;replace;%2Ftarget;307" };
        },
        async isrGet() {
          return buildISRCacheEntry(buildCachedRouteValue("from-stale"), true);
        },
        scheduleBackgroundRegeneration(_key, renderFn) {
          scheduledRegens.push(renderFn);
        },
      }),
    );

    recordedRouteSpans.length = 0;
    await expect(scheduledRegens[0]!()).resolves.toBeUndefined();
    expect(recordedRouteSpans).toContainEqual({
      errors: [],
      type: "AppRouteRouteHandlers.runHandler",
    });
  });

  it("fails stale handler spans when user code throws a validation-message lookalike", async () => {
    const scheduledRegens: Array<() => Promise<void>> = [];
    const failure = new Error(
      "NextResponse.next() was used in a app route handler, this is not supported. See here for more info: https://nextjs.org/docs/messages/next-response-next-in-app-route-handler",
    );
    await readAppRouteHandlerCacheResponse(
      createReadOptions({
        handlerFn() {
          throw failure;
        },
        async isrGet() {
          return buildISRCacheEntry(buildCachedRouteValue("from-stale"), true);
        },
        scheduleBackgroundRegeneration(_key, renderFn) {
          scheduledRegens.push(renderFn);
        },
      }),
    );

    recordedRouteSpans.length = 0;
    await expect(scheduledRegens[0]!()).rejects.toBe(failure);
    expect(recordedRouteSpans).toContainEqual({
      errors: [failure],
      status: failure.message,
      type: "AppRouteRouteHandlers.runHandler",
    });
  });

  it("falls through on cache read errors", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await readAppRouteHandlerCacheResponse({
      buildPageCacheTags(pathname, extraTags) {
        return [pathname, ...extraTags];
      },
      cleanPathname: "/api/cache-error",
      clearRequestContext() {},
      consumeDynamicUsage() {
        return false;
      },
      getCollectedFetchTags() {
        return [];
      },
      handlerFn() {
        throw new Error("should not run");
      },
      isAutoHead: false,
      async isrGet() {
        throw new Error("cache blew up");
      },
      isrRouteKey(pathname) {
        return "route:" + pathname;
      },
      async isrSet() {},
      markDynamicUsage() {},
      middlewareContext: { headers: null, status: null },
      params: {},
      requestUrl: "https://example.com/api/cache-error",
      revalidateSearchParams: new URLSearchParams(),
      revalidateSeconds: 60,
      routePattern: "/api/cache-error",
      async runInRevalidationContext(renderFn) {
        await renderFn();
      },
      scheduleBackgroundRegeneration() {},
      setHeadersAccessPhase() {
        return "render";
      },
      setNavigationContext() {},
    });

    expect(response).toBeNull();
    expect(errorSpy).toHaveBeenCalledOnce();
    errorSpy.mockRestore();
  });
});
