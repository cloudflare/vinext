import { describe, expect, it, vi } from "vite-plus/test";
import {
  isAppRouteHandlerStaticGenEnabled,
  prerenderAppRouteHandler,
  prerenderCacheComponentsAppRouteHandler,
  shouldPrerenderAppRouteHandler,
} from "../packages/vinext/src/server/app-route-handler-prerender.js";
import { _setRequestScopedCacheLife } from "../packages/vinext/src/shims/cache-request-state.js";
import {
  NEXT_CACHE_TAGS_HEADER,
  VINEXT_PRERENDER_CACHE_LIFE_HEADER,
  VINEXT_PRERENDER_RENDER_ERROR_HEADER,
  VINEXT_PRERENDER_ROUTE_CACHE_CONTROL_HEADER,
} from "../packages/vinext/src/server/headers.js";
import type { AppRouteHandlerModule } from "../packages/vinext/src/server/app-route-handler-policy.js";

// Build-time prerendering of App Route Handlers, ported from Next.js 16.4.6:
// - packages/next/src/export/routes/app-route.ts (what is stored)
// - packages/next/src/server/route-modules/app-route/module.ts
//   (prerenderToResponse: the prospective pass, then a final pass with a
//   one-task window)
// - packages/next/src/server/route-modules/app-route/helpers/is-static-gen-enabled.ts

function noDynamicUsage() {
  return false;
}

function cacheComponentsRun(run: () => unknown) {
  return prerenderCacheComponentsAppRouteHandler({
    route: "/routes/test",
    run,
    consumeDynamicUsage: noDynamicUsage,
    prospectiveTimeoutMs: 1_000,
  });
}

describe("prerenderCacheComponentsAppRouteHandler", () => {
  it("stores a handler that returns synchronously", async () => {
    const result = await cacheComponentsRun(() => new Response("sync"));
    expect(result.kind).toBe("static");
    if (result.kind === "static") expect(await result.response.text()).toBe("sync");
  });

  it("stores a handler that only awaits microtasks", async () => {
    const result = await cacheComponentsRun(async () => {
      await Promise.resolve();
      await Promise.resolve();
      return new Response("microtask");
    });
    expect(result.kind).toBe("static");
  });

  it("stores a stream that enqueues its chunks synchronously", async () => {
    const result = await cacheComponentsRun(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("a"));
              controller.enqueue(new TextEncoder().encode("b"));
              controller.close();
            },
          }),
        ),
    );
    expect(result.kind).toBe("static");
    if (result.kind === "static") expect(await result.response.text()).toBe("ab");
  });

  // Next.js 16.4.6 test/e2e/app-dir/cache-components/cache-components.routes.test.ts:
  // "should not prerender GET route handlers that complete in a new Task".
  it("leaves a handler that waits for a timer dynamic", async () => {
    const result = await cacheComponentsRun(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return new Response("task");
    });
    expect(result.kind).toBe("dynamic");
  });

  it("leaves a handler that waits for setImmediate dynamic", async () => {
    const result = await cacheComponentsRun(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return new Response("immediate");
    });
    expect(result.kind).toBe("dynamic");
  });

  it("leaves a stream that enqueues in a new task dynamic", async () => {
    const result = await cacheComponentsRun(
      () =>
        new Response(
          new ReadableStream({
            async pull(controller) {
              await new Promise((resolve) => setTimeout(resolve, 5));
              controller.enqueue(new TextEncoder().encode("late"));
              controller.close();
            },
          }),
        ),
    );
    expect(result.kind).toBe("dynamic");
  });

  it("skips the final pass when the prospective pass read request data", async () => {
    const run = vi.fn(() => new Response("headers"));
    let used = false;
    const result = await prerenderCacheComponentsAppRouteHandler({
      route: "/routes/dynamic-headers",
      run: () => {
        used = true;
        return run();
      },
      consumeDynamicUsage() {
        const value = used;
        used = false;
        return value;
      },
      prospectiveTimeoutMs: 1_000,
    });
    expect(result).toEqual({ kind: "dynamic", reason: "used request data" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("leaves a handler that never settles dynamic after the timeout", async () => {
    const result = await prerenderCacheComponentsAppRouteHandler({
      route: "/routes/hang",
      run: () => new Promise<Response>(() => {}),
      consumeDynamicUsage: noDynamicUsage,
      prospectiveTimeoutMs: 20,
    });
    expect(result).toEqual({ kind: "dynamic", reason: "did not finish" });
  });

  it("rethrows the final pass's own error", async () => {
    await expect(
      cacheComponentsRun(() => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
  });
});

function handlerModule(
  config: Partial<AppRouteHandlerModule> & Record<string, unknown> = {},
): AppRouteHandlerModule {
  return { GET: () => new Response("ok"), ...config } as AppRouteHandlerModule;
}

function prerender(
  handler: AppRouteHandlerModule,
  run: () => Response | Promise<Response>,
  options: { cacheComponents?: boolean; tags?: string[]; reportError?: () => void } = {},
) {
  return prerenderAppRouteHandler({
    cacheComponents: options.cacheComponents ?? false,
    handler,
    hasHandlerFn: typeof handler.GET === "function",
    routePattern: "/api/test",
    run: async () => ({ dynamicUsedInHandler: false, response: await run() }),
    consumeDynamicUsage: noDynamicUsage,
    getCollectedFetchTags: () => options.tags ?? [],
    reportError: options.reportError ?? (() => {}),
    prospectiveTimeoutMs: 1_000,
  });
}

function isDynamicMarker(response: Response) {
  return (
    !response.headers.has(VINEXT_PRERENDER_ROUTE_CACHE_CONTROL_HEADER) &&
    JSON.parse(response.headers.get(VINEXT_PRERENDER_CACHE_LIFE_HEADER) ?? "{}").revalidate === 0
  );
}

describe("which Route Handlers prerender", () => {
  it("matches is-static-gen-enabled without Cache Components", () => {
    expect(isAppRouteHandlerStaticGenEnabled({})).toBe(false);
    expect(isAppRouteHandlerStaticGenEnabled({ dynamic: "force-static" })).toBe(true);
    expect(isAppRouteHandlerStaticGenEnabled({ dynamic: "error" })).toBe(true);
    expect(isAppRouteHandlerStaticGenEnabled({ revalidate: false })).toBe(true);
    expect(isAppRouteHandlerStaticGenEnabled({ revalidate: 60 })).toBe(true);
    expect(isAppRouteHandlerStaticGenEnabled({ revalidate: 0 })).toBe(false);
    expect(isAppRouteHandlerStaticGenEnabled({ generateStaticParams: () => [] })).toBe(true);
  });

  it("never prerenders edge, force-dynamic, revalidate 0 or mutating handlers", () => {
    expect(shouldPrerenderAppRouteHandler(handlerModule({ runtime: "edge" }), true)).toBe(false);
    expect(shouldPrerenderAppRouteHandler(handlerModule({ dynamic: "force-dynamic" }), true)).toBe(
      false,
    );
    expect(shouldPrerenderAppRouteHandler(handlerModule({ revalidate: 0 }), true)).toBe(false);
    expect(
      shouldPrerenderAppRouteHandler(handlerModule({ POST: () => new Response() }), true),
    ).toBe(false);
    expect(shouldPrerenderAppRouteHandler(handlerModule(), true)).toBe(true);
    expect(shouldPrerenderAppRouteHandler(handlerModule(), false)).toBe(false);
  });

  it("answers the dynamic marker for a config-less handler without Cache Components", async () => {
    const run = vi.fn(() => new Response("ok"));
    const response = await prerender(handlerModule(), run);
    expect(isDynamicMarker(response)).toBe(true);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("prerenderAppRouteHandler", () => {
  it("stores a force-static handler with its own Cache-Control", async () => {
    const response = await prerender(
      handlerModule({ dynamic: "force-static" }),
      () => new Response("static", { headers: { "cache-control": "public, max-age=10" } }),
      { tags: ["a", "b"] },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("static");
    expect(response.headers.get(VINEXT_PRERENDER_ROUTE_CACHE_CONTROL_HEADER)).toBe(
      "public, max-age=10",
    );
    expect(response.headers.get(NEXT_CACHE_TAGS_HEADER)).toBe("a,b");
  });

  it("carries the handler's revalidate in the cache life", async () => {
    const response = await prerender(handlerModule({ revalidate: 60 }), () => new Response("r"));
    expect(
      JSON.parse(response.headers.get(VINEXT_PRERENDER_CACHE_LIFE_HEADER) ?? "{}"),
    ).toMatchObject({ revalidate: 60 });
  });

  it("lowers the revalidate to a shorter cache life the handler read", async () => {
    const response = await prerender(handlerModule({ revalidate: 60 }), () => {
      _setRequestScopedCacheLife({ revalidate: 5, expire: 100 });
      return new Response("r");
    });
    expect(
      JSON.parse(response.headers.get(VINEXT_PRERENDER_CACHE_LIFE_HEADER) ?? "{}"),
    ).toMatchObject({ revalidate: 5, expire: 100 });
  });

  it("does not store a 500", async () => {
    const response = await prerender(
      handlerModule({ dynamic: "force-static" }),
      () => new Response("err", { status: 500 }),
    );
    expect(isDynamicMarker(response)).toBe(true);
  });

  it("stores a 404", async () => {
    const response = await prerender(
      handlerModule({ dynamic: "force-static" }),
      () => new Response("missing", { status: 404 }),
    );
    expect(response.status).toBe(404);
    expect(response.headers.has(VINEXT_PRERENDER_ROUTE_CACHE_CONTROL_HEADER)).toBe(true);
  });

  it("stores a redirect() as its 307 response", async () => {
    const response = await prerender(handlerModule({ dynamic: "force-static" }), () => {
      throw Object.assign(new Error("NEXT_REDIRECT"), {
        digest: "NEXT_REDIRECT;replace;/target;307;",
      });
    });
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("/target");
  });

  it("reports a thrown error and marks the response as a render error", async () => {
    const reportError = vi.fn();
    const response = await prerender(
      handlerModule({ dynamic: "force-static" }),
      () => {
        throw new Error("boom");
      },
      { reportError },
    );
    expect(response.status).toBe(500);
    expect(response.headers.get(VINEXT_PRERENDER_RENDER_ERROR_HEADER)).toBe("1");
    expect(reportError).toHaveBeenCalledOnce();
  });

  it("leaves a legacy handler that read request data dynamic", async () => {
    const response = await prerenderAppRouteHandler({
      cacheComponents: false,
      handler: handlerModule({ revalidate: 60 }),
      hasHandlerFn: true,
      routePattern: "/api/test",
      run: async () => ({ dynamicUsedInHandler: true, response: new Response("h") }),
      consumeDynamicUsage: noDynamicUsage,
      getCollectedFetchTags: () => [],
      reportError: () => {},
    });
    expect(isDynamicMarker(response)).toBe(true);
  });

  it("stores a config-less handler under Cache Components when it finishes in time", async () => {
    const response = await prerender(handlerModule(), () => new Response("cc"), {
      cacheComponents: true,
    });
    expect(await response.text()).toBe("cc");
    expect(response.headers.has(VINEXT_PRERENDER_ROUTE_CACHE_CONTROL_HEADER)).toBe(true);
  });
});
