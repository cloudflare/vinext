// A GET Route Handler that reads the request (`cookies()`) and sets no cache
// policy of its own answers with vinext's never-cache policy, so a shared
// response-stage lookup for it can only miss. After its first response, the
// request stage stops sending it to the shared stage, as it does for
// `dynamic = "force-dynamic"`. Next.js knows such a handler is dynamic at
// build time and never looks it up in its response cache.
import { describe, expect, it, vi } from "vite-plus/test";
import { createAppRscHandler } from "../packages/vinext/src/server/app-rsc-combined-handler.js";
import { dispatchAppRouteHandler } from "../packages/vinext/src/server/app-route-handler-dispatch.js";
import { isKnownDynamicAppRoute } from "../packages/vinext/src/server/app-route-handler-runtime.js";
import type {
  AppWorkerResponseStageProps,
  DispatchAppWorkerResponseStage,
} from "../packages/vinext/src/server/app-worker-stages.js";
import { cookies, headers } from "../packages/vinext/src/shims/headers.js";
import { permanentRedirect } from "../packages/vinext/src/shims/navigation-errors.js";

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
    }) =>
      dispatchAppRouteHandler({
        bypassSharedCache: bypassInterceptionContextCache,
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
      (stageRequest: Request, props: AppWorkerResponseStageProps) =>
        handler.handleResponseStage(stageRequest, null, props),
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
    expect(dispatchResponseStage.mock.calls[0]?.[2]).toEqual({ cache: "shared" });
    // Later requests could only miss in the shared store, so they bypass it.
    expect(dispatchResponseStage.mock.calls[1]?.[2]).toEqual({ cache: "bypass" });
    expect(dispatchResponseStage.mock.calls[2]?.[2]).toEqual({ cache: "bypass" });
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
      (stageRequest: Request, props: AppWorkerResponseStageProps) =>
        handler.handleResponseStage(stageRequest, null, props),
    );
    const request = () =>
      new Request("https://example.test/api/host-redirect", { headers: { "x-tenant": "acme" } });

    const first = await handler(request(), null, false, dispatchResponseStage);
    expect(first.status).toBe(200);

    redirectNext = true;
    const second = await handler(request(), null, false, dispatchResponseStage);
    expect(dispatchResponseStage.mock.calls[1]?.[2]).toEqual({ cache: "bypass" });
    expect(second.status).toBe(308);
    expect(second.headers.get("location")).toBe("/acme/moved");
    // No shared stage admission ran, so the request-derived redirect carries
    // the never-cache policy itself.
    expect(second.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, max-age=0, must-revalidate",
    );
  });
});
