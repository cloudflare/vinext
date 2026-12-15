// A GET Route Handler that reads the request (`cookies()`) and sets no cache
// policy of its own answers with vinext's never-cache policy, so a shared
// response-stage lookup for it can only miss. After its first response, the
// request stage stops sending it to the shared stage, as it does for
// `dynamic = "force-dynamic"`. Next.js knows such a handler is dynamic at
// build time and never looks it up in its response cache.
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createAppRscHandler } from "../packages/vinext/src/server/app-rsc-combined-handler.js";
import { dispatchAppRouteHandler } from "../packages/vinext/src/server/app-route-handler-dispatch.js";
import { isKnownDynamicAppRoute } from "../packages/vinext/src/server/app-route-handler-runtime.js";
import { SHARED_UNCACHEABLE_TTL_MS } from "../packages/vinext/src/server/app-route-handler-shared-cacheability.js";
import type {
  AppWorkerResponseStageProps,
  DispatchAppWorkerResponseStage,
} from "../packages/vinext/src/server/app-worker-stages.js";
import { cookies, headers } from "../packages/vinext/src/shims/headers.js";
import { permanentRedirect } from "../packages/vinext/src/shims/navigation-errors.js";
import {
  DefaultCdnCacheAdapter,
  setCdnCacheAdapter,
} from "../packages/vinext/src/shims/cdn-cache.js";

type TestRoute = {
  __loadRouteHandler?: unknown;
  isDynamic: boolean;
  page: null;
  pattern: string;
  routeHandler: Record<string, unknown> | null;
  routeSegments: readonly string[];
};

function createHandler(route: TestRoute) {
  return createAppRscHandler<TestRoute>({
    basePath: "",
    buildId: "build-id",
    clearRequestContext: () => {},
    configHeaders: [],
    configRedirects: [],
    configRewrites: { afterFiles: [], beforeFiles: [], fallback: [] },
    draftModeSecret: "test-draft-secret",
    devForwardedMiddlewareContextKey: null,
    dispatchMatchedPage: async () => new Response("page"),
    dispatchMatchedRouteHandler: ({
      bypassInterceptionContextCache,
      cleanPathname,
      middlewareContext,
      params,
      request,
      route: matched,
      searchParams,
      sharedCacheability,
    }) =>
      dispatchAppRouteHandler({
        bypassSharedCache: bypassInterceptionContextCache,
        sharedCacheability,
        cleanPathname,
        clearRequestContext() {},
        draftModeSecret: "test-draft-secret",
        isDevelopment: false,
        isProduction: true,
        isrGet: async () => null,
        isrRouteKey: (p) => p,
        isrSet: async () => {},
        middlewareContext,
        middlewareRequestHeaders: middlewareContext.requestHeaders,
        params,
        request,
        route: {
          pattern: matched.pattern,
          routeHandler: matched.routeHandler as never,
          routeSegments: [...matched.routeSegments],
        },
        scheduleBackgroundRegeneration() {},
        searchParams,
      }),
    handleProgressiveActionRequest: async () => null,
    handleServerActionRequest: async () => null,
    i18nConfig: null,
    isDev: false,
    hasInterceptionId: () => false,
    matchRoute: (pathname) => (pathname === route.pattern ? { params: {}, route } : null),
    publicFiles: new Set<string>(),
    registerCacheAdapters: () => {},
    renderNotFound: async () => null,
    setNavigationContext: () => {},
    staticParamsMap: {},
    trailingSlash: false,
    validateDevRequestOrigin: () => null,
  });
}

describe("shared response stage for request-reading Route Handlers", () => {
  // The Workers Response Store keys a Route Handler by its query-free identity.
  beforeEach(() => {
    setCdnCacheAdapter({
      buildResponseHeaders: ({ cacheControl }) => ({ "Cache-Control": cacheControl }),
      ownsBackgroundRevalidation: false,
      requiresCompletedResponseAdmission: true,
      responseStageCacheIdentity: "query-free",
      async get() {
        return null;
      },
      async revalidateTag() {},
      async set() {},
    });
  });
  afterEach(() => setCdnCacheAdapter(new DefaultCdnCacheAdapter()));

  it("stops sending a cookie-reading GET handler to the shared stage after its first response", async () => {
    const route: TestRoute = {
      isDynamic: false,
      page: null,
      pattern: "/api/inbox",
      routeHandler: {
        async GET() {
          const session = (await cookies()).get("session")?.value ?? "anon";
          return Response.json({ session });
        },
      },
      routeSegments: ["api", "inbox"],
    };
    const handler = createHandler(route);
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
      (stageRequest: Request, props: AppWorkerResponseStageProps, options) =>
        handler.handleResponseStage(stageRequest, null, props, options),
    );
    const request = () =>
      new Request("https://example.test/api/inbox", { headers: { Cookie: "session=abc" } });

    const first = await handler(request(), null, false, dispatchResponseStage);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ session: "abc" });
    // The handler answers with the never-cache policy, so no shared cache
    // may keep it, and vinext has learned the route is dynamic.
    expect(first.headers.get("cache-control")).toMatch(/no-store|private/);
    expect(isKnownDynamicAppRoute("/api/inbox")).toBe(true);

    const second = await handler(request(), null, false, dispatchResponseStage);
    expect(await second.json()).toEqual({ session: "abc" });

    // A bypassed response still records that no shared cache could keep it.
    const third = await handler(request(), null, false, dispatchResponseStage);
    expect(await third.json()).toEqual({ session: "abc" });

    expect(dispatchResponseStage).toHaveBeenCalledTimes(3);
    // Nothing is known about the route before its first response.
    expect(dispatchResponseStage.mock.calls[0]?.[2]?.cache).toBe("shared");
    // Later requests could only miss in the shared store, so they bypass it.
    expect(dispatchResponseStage.mock.calls[1]?.[2]?.cache).toBe("bypass");
    expect(dispatchResponseStage.mock.calls[2]?.[2]?.cache).toBe("bypass");
  });
  it("stops sending a GET handler whose own policy opts out of storage to the shared stage", async () => {
    // The handler reads nothing, but its own policy is one the adapter never
    // stores, so a shared lookup for it can only miss too.
    const route: TestRoute = {
      isDynamic: false,
      page: null,
      pattern: "/api/own-private",
      routeHandler: {
        GET() {
          return Response.json(
            { ok: true },
            { headers: { "Cache-Control": "private, max-age=0" } },
          );
        },
      },
      routeSegments: ["api", "own-private"],
    };
    const handler = createHandler(route);
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
      (stageRequest: Request, props: AppWorkerResponseStageProps, options) =>
        handler.handleResponseStage(stageRequest, null, props, options),
    );
    const request = () => new Request("https://example.test/api/own-private");

    await handler(request(), null, false, dispatchResponseStage);
    const second = await handler(request(), null, false, dispatchResponseStage);
    // A handler's own policy is kept when the record bypassed the shared stage.
    expect(second.headers.get("cache-control")).toBe("private, max-age=0");
    expect(dispatchResponseStage.mock.calls[0]?.[2]?.cache).toBe("shared");
    expect(dispatchResponseStage.mock.calls[1]?.[2]?.cache).toBe("bypass");
  });
  it("keeps a request-dependent redirect private after the request stage bypassed the shared stage", async () => {
    let redirectNext = false;
    const route: TestRoute = {
      isDynamic: false,
      page: null,
      pattern: "/api/host-redirect",
      routeHandler: {
        async GET() {
          const tenant = (await headers()).get("x-tenant") ?? "unknown";
          if (redirectNext) permanentRedirect(`/${tenant}/moved`);
          return Response.json({ tenant });
        },
      },
      routeSegments: ["api", "host-redirect"],
    };
    const handler = createHandler(route);
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
      (stageRequest: Request, props: AppWorkerResponseStageProps, options) =>
        handler.handleResponseStage(stageRequest, null, props, options),
    );
    const request = () =>
      new Request("https://example.test/api/host-redirect", { headers: { "x-tenant": "acme" } });

    const first = await handler(request(), null, false, dispatchResponseStage);
    expect(first.status).toBe(200);

    redirectNext = true;
    const second = await handler(request(), null, false, dispatchResponseStage);
    expect(dispatchResponseStage.mock.calls[1]?.[2]?.cache).toBe("bypass");
    expect(second.status).toBe(308);
    expect(second.headers.get("location")).toBe("/acme/moved");
    // No shared stage admission ran, so the request-derived redirect carries
    // the never-cache policy itself.
    expect(second.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
  });
  it("never sends requests around a stored entry after a regeneration that isn't cacheable", async () => {
    let readsRequest = false;
    const route: TestRoute = {
      isDynamic: false,
      page: null,
      pattern: "/api/regenerated",
      routeHandler: {
        async GET() {
          // The stored entry was public; its regeneration now reads a cookie.
          if (readsRequest) await cookies();
          return Response.json({ ok: true });
        },
      },
      routeSegments: ["api", "regenerated"],
    };
    const handler = createHandler(route);
    let regenerate: (() => Promise<Response>) | undefined;
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
      (stageRequest: Request, props: AppWorkerResponseStageProps, options) => {
        // The store replays the stored dispatch, as its regenerate callback does.
        regenerate = () =>
          handler.handleResponseStage(stageRequest.clone(), null, props, {
            cache: "shared",
            regeneratesStoredEntry: true,
          });
        return handler.handleResponseStage(stageRequest, null, props, options);
      },
    );
    const request = () => new Request("https://example.test/api/regenerated");

    await handler(request(), null, false, dispatchResponseStage);
    readsRequest = true;
    const regenerated = await regenerate!();
    // The store discards this and keeps serving its entry.
    expect(regenerated.headers.get("cache-control")).toMatch(/no-store/);

    await handler(request(), null, false, dispatchResponseStage);
    expect(dispatchResponseStage.mock.calls[1]?.[2]?.cache).toBe("shared");
  });
  it("gives a bypassed response without a policy of its own the never-cache policy admission would", async () => {
    let answer: "dynamic" | "notFound" | "own-policy" | "redirect" | "throws" = "dynamic";
    const route: TestRoute = {
      isDynamic: false,
      page: null,
      pattern: "/api/branching",
      routeHandler: {
        async GET() {
          if (answer === "dynamic") {
            return Response.json({ tenant: (await headers()).get("x-tenant") });
          }
          // These branches read nothing and set no policy.
          if (answer === "redirect") permanentRedirect("/moved");
          if (answer === "notFound") return new Response(null, { status: 404 });
          if (answer === "throws") throw new Error("handler failed");
          return Response.json({}, { headers: { "Cache-Control": "public, max-age=60" } });
        },
      },
      routeSegments: ["api", "branching"],
    };
    const handler = createHandler(route);
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
      (stageRequest: Request, props: AppWorkerResponseStageProps, options) =>
        handler.handleResponseStage(stageRequest, null, props, options),
    );
    const request = () => new Request("https://example.test/api/branching");
    const answerAfterDynamic = async (next: typeof answer) => {
      answer = "dynamic";
      await handler(request(), null, false, dispatchResponseStage);
      answer = next;
      const response = await handler(request(), null, false, dispatchResponseStage);
      const calls = dispatchResponseStage.mock.calls;
      expect(calls.at(-1)?.[2]?.cache).toBe("bypass");
      expect(calls.at(-1)?.[1]).toMatchObject({ knownSharedUncacheable: true });
      return response;
    };
    const never = "private, no-cache, no-store, max-age=0, must-revalidate";

    // A 308 or 404 without Cache-Control is cacheable by heuristic, and no
    // admission ran to add the policy the shared stage would have.
    const redirect = await answerAfterDynamic("redirect");
    expect(redirect.status).toBe(308);
    expect(redirect.headers.get("cache-control")).toBe(never);
    const notFound = await answerAfterDynamic("notFound");
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get("cache-control")).toBe(never);
    // So does the 500 of a handler that throws.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failed = await answerAfterDynamic("throws");
      expect(failed.status).toBe(500);
      expect(failed.headers.get("cache-control")).toBe(never);
    } finally {
      errorSpy.mockRestore();
    }
    // A handler's own policy is the browser's, and it keeps it.
    const ownPolicy = await answerAfterDynamic("own-policy");
    expect(ownPolicy.headers.get("cache-control")).toBe("public, max-age=60");
    // Those answers read nothing, so the next request is shared again.
    await handler(request(), null, false, dispatchResponseStage);
    expect(dispatchResponseStage.mock.calls.at(-1)?.[2]?.cache).toBe("shared");
    expect(dispatchResponseStage.mock.calls.at(-1)?.[1]).not.toHaveProperty(
      "knownSharedUncacheable",
    );
  });
  it("looks a marked dispatch up again once its mark expires", async () => {
    const route: TestRoute = {
      isDynamic: false,
      page: null,
      pattern: "/api/expiring",
      routeHandler: {
        async GET() {
          return Response.json({ session: (await cookies()).get("session")?.value ?? null });
        },
      },
      routeSegments: ["api", "expiring"],
    };
    const handler = createHandler(route);
    const dispatchResponseStage = vi.fn<DispatchAppWorkerResponseStage>(
      (stageRequest: Request, props: AppWorkerResponseStageProps, options) =>
        handler.handleResponseStage(stageRequest, null, props, options),
    );
    const request = () => new Request("https://example.test/api/expiring");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await handler(request(), null, false, dispatchResponseStage);
      await handler(request(), null, false, dispatchResponseStage);
      // Another isolate may have stored an entry meanwhile: the mark is one
      // isolate's view of the store, so it holds only for a while.
      clock.mockReturnValue(now + SHARED_UNCACHEABLE_TTL_MS);
      await handler(request(), null, false, dispatchResponseStage);
      await handler(request(), null, false, dispatchResponseStage);
    } finally {
      clock.mockRestore();
    }
    expect(dispatchResponseStage.mock.calls.map((call) => call[2]?.cache)).toEqual([
      "shared",
      "bypass",
      // The bypassed answer didn't extend the mark; the lookup that missed
      // after it expired sets it again.
      "shared",
      "bypass",
    ]);
  });
});
