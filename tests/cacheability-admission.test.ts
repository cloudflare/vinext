import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  applyResponseStageCachePolicy,
  captureCacheabilityAdmissionBody,
  createCacheabilityAdmissionCaptureBudget,
  createWorkerCacheabilityAdmissionContext,
  createWorkerCacheabilityContext,
  finalizeWorkerCacheabilityResponse,
} from "../packages/vinext/src/server/cacheability-request.js";
import {
  CACHEABILITY_REQUEST_STATE,
  markRouteCacheabilityFinalResponseUncacheable,
  type RouteCacheabilityState,
} from "../packages/vinext/src/shims/cacheability-classification.js";
import {
  cacheabilityManifestRouteKey,
  type CacheabilityManifestRoute,
} from "../packages/vinext/src/server/cacheability-manifest.js";
import {
  DefaultCdnCacheAdapter,
  setCdnCacheAdapter,
  type CdnCacheAdapter,
} from "../packages/vinext/src/shims/cdn-cache.js";
import {
  NEXT_ROUTER_STALE_TIME_HEADER,
  VINEXT_SPECIAL_ERROR_STATUS_HEADER,
  VINEXT_STALE_TIME_PENDING_HEADER,
} from "../packages/vinext/src/server/headers.js";
import { runWithExecutionContext } from "../packages/vinext/src/shims/request-context.js";
import { setPrerenderedAppRoutePatterns } from "../packages/vinext/src/server/pregenerated-concrete-paths.js";
import { finalizeAppPageCacheabilityEvaluationResponse } from "../packages/vinext/src/server/app-page-cache-finalizer.js";
import type { AppPageRenderObservationState } from "../packages/vinext/src/server/app-page-render-observation.js";
import { applyCdnResponseHeaders } from "../packages/vinext/src/server/cache-control.js";
import { applyRouteHandlerRevalidateHeader } from "../packages/vinext/src/server/app-route-handler-response.js";
import { finalizeAppRscResponse } from "../packages/vinext/src/server/app-rsc-response-finalizer.js";
import { requestContextFromRequest } from "../packages/vinext/src/config/request-context.js";
import { CloudflareCdnCacheAdapter } from "../packages/cloudflare/src/cache/cdn-adapter.runtime.js";
import {
  markClientTraceMetadataBlock,
  renderClientTraceMetadataTags,
} from "../packages/vinext/src/server/client-trace-metadata.js";

const encoder = new TextEncoder();
afterEach(() => setCdnCacheAdapter(new DefaultCdnCacheAdapter()));

describe("cacheability admission capture", () => {
  it("preserves all bytes when the bounded capture limit is exceeded", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("first"));
        controller.enqueue(encoder.encode("second"));
        controller.close();
      },
    });

    const captured = await captureCacheabilityAdmissionBody(body, Date.now() + 1_000, 5);
    expect(captured.kind).toBe("fallback");
    await expect(new Response(captured.body).text()).resolves.toBe("firstsecond");
  });

  it("falls back to the private stream without cancelling a slow response", async () => {
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        controller.enqueue(encoder.encode("slow"));
        controller.close();
      },
    });

    const captured = await captureCacheabilityAdmissionBody(body, Date.now() + 5);
    expect(captured.kind).toBe("fallback");
    await expect(new Response(captured.body).text()).resolves.toBe("slow");
  });

  it("does not wait for user stream cancellation after a completion timeout", async () => {
    const body = new ReadableStream<Uint8Array>({
      cancel: () => new Promise<void>(() => {}),
      pull: () => new Promise<void>(() => {}),
    });

    const captured = await captureCacheabilityAdmissionBody(body, Date.now() + 5);
    expect(captured.kind).toBe("fallback");
    await expect(captured.body?.cancel()).resolves.toBeUndefined();
  });

  it("bounds completed captures across concurrent isolate requests", async () => {
    const budget = createCacheabilityAdmissionCaptureBudget(5);
    const first = await captureCacheabilityAdmissionBody(
      new Response("first").body,
      Date.now() + 1_000,
      10,
      budget,
    );
    expect(first.kind).toBe("captured");
    expect(budget.reservedBytes).toBe(5);

    const second = await captureCacheabilityAdmissionBody(
      new Response("second").body,
      Date.now() + 1_000,
      10,
      budget,
    );
    expect(second.kind).toBe("fallback");
    await expect(new Response(second.body).text()).resolves.toBe("second");
    expect(budget.reservedBytes).toBe(5);

    await expect(new Response(first.body).text()).resolves.toBe("first");
    expect(budget.reservedBytes).toBe(0);
  });

  it("releases the isolate reservation when a captured response is cancelled", async () => {
    const budget = createCacheabilityAdmissionCaptureBudget(5);
    const captured = await captureCacheabilityAdmissionBody(
      new Response("first").body,
      Date.now() + 1_000,
      10,
      budget,
    );
    expect(captured.kind).toBe("captured");
    expect(budget.reservedBytes).toBe(5);

    await captured.body?.cancel();
    expect(budget.reservedBytes).toBe(0);
  });

  it("does not wait for user stream cancellation after a read failure", async () => {
    const budget = createCacheabilityAdmissionCaptureBudget(5);
    let readCount = 0;
    const reader = {
      cancel: () => new Promise<void>(() => {}),
      read: () =>
        readCount++ === 0
          ? Promise.resolve({ done: false as const, value: encoder.encode("first") })
          : Promise.reject(new Error("read failed")),
      releaseLock() {},
    };
    const body = { getReader: () => reader } as unknown as ReadableStream<Uint8Array>;

    await expect(
      captureCacheabilityAdmissionBody(body, Date.now() + 1_000, 5, budget),
    ).rejects.toThrow("read failed");
    expect(budget.reservedBytes).toBe(0);
  });
});

function cacheabilityState(context: object): RouteCacheabilityState {
  return Reflect.get(context, CACHEABILITY_REQUEST_STATE) as RouteCacheabilityState;
}

function staticManifestRoute(): { raw: string; route: CacheabilityManifestRoute } {
  const route: CacheabilityManifestRoute = {
    kind: "app-page",
    pattern: "/page",
    state: "static-candidate",
  };
  const key = cacheabilityManifestRouteKey(route.kind, route.pattern);
  return {
    raw: JSON.stringify({ buildId: "build-a", routes: { [key]: route }, version: 1 }),
    route,
  };
}

function staticPagesManifestRoute(): { raw: string; route: CacheabilityManifestRoute } {
  const route: CacheabilityManifestRoute = {
    kind: "pages-page",
    pattern: "/pages-route",
    state: "static-candidate",
  };
  const key = cacheabilityManifestRouteKey(route.kind, route.pattern);
  return {
    raw: JSON.stringify({ buildId: "build-a", routes: { [key]: route }, version: 1 }),
    route,
  };
}

function staticAppRouteManifest(): { raw: string; route: CacheabilityManifestRoute } {
  const route: CacheabilityManifestRoute = {
    kind: "app-route",
    pattern: "/api/data",
    state: "static-candidate",
  };
  const key = cacheabilityManifestRouteKey(route.kind, route.pattern);
  return {
    raw: JSON.stringify({ buildId: "build-a", routes: { [key]: route }, version: 1 }),
    route,
  };
}

describe("single-request cacheability admission", () => {
  const request = new Request("https://example.com/page", {
    headers: { Accept: "text/html" },
  });

  it.each(
    (["app-route", "app-page", "pages-page"] as const).flatMap((kind) =>
      ["public, max-age=1", "public, max-age=3600", "private, max-age=300", "no-store"].map(
        (policy) => ({ kind, policy }),
      ),
    ),
  )("uses framework storage independently of $kind browser $policy", async ({ kind, policy }) => {
    const adapter = new CloudflareCdnCacheAdapter();
    setCdnCacheAdapter(adapter);
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      null,
      "build-a",
      true,
    );
    const state = cacheabilityState(context);
    state.route = { kind, pattern: "/page" };
    state.explicitResponseCachePolicy = true;
    state.outcome = {
      cacheable: true,
      cacheControl: "s-maxage=60, stale-while-revalidate=540",
      searchParamsUnread: true,
    };
    const response = await finalizeWorkerCacheabilityResponse(
      new Response("static", { headers: { "Cache-Control": policy } }),
      context,
    );
    expect(response.headers.get("Cache-Control")).toBe(policy);
    expect(adapter.responsePolicy.readCacheControl(response.headers)).toBe(
      "public, max-age=60, stale-while-revalidate=540",
    );
    await expect(response.text()).resolves.toBe("static");
  });

  it.each(["app-route", "app-page", "pages-page", "pages-api"] as const)(
    "does not opt %s into framework storage through browser headers",
    async (kind) => {
      const adapter = new CloudflareCdnCacheAdapter();
      setCdnCacheAdapter(adapter);
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        request,
        null,
        "build-a",
        true,
      );
      const state = cacheabilityState(context);
      state.route = { kind, pattern: "/page" };
      state.explicitResponseCachePolicy = true;
      state.outcome = { cacheable: false };
      const response = await finalizeWorkerCacheabilityResponse(
        new Response("dynamic", { headers: { "Cache-Control": "public, max-age=3600" } }),
        context,
      );
      expect(response.headers.get("Cache-Control")).toBe("public, max-age=3600");
      expect(adapter.responsePolicy.readCacheControl(response.headers)).toContain("no-store");
      await expect(response.text()).resolves.toBe("dynamic");
    },
  );

  it("retains canonical adapter tag inputs across completed-response admission", async () => {
    const calls: string[][] = [];
    const adapter = {
      buildResponseHeaders({
        cacheControl,
        tags,
      }: {
        cacheControl: string;
        tags?: readonly string[];
      }) {
        if (tags) calls.push([...tags]);
        return {
          "Cache-Control": cacheControl,
          "Cache-Tag": tags?.map((tag) => `platform:${tag}`).join(",") ?? null,
        };
      },
      async get() {
        return null;
      },
      ownsBackgroundRevalidation: false,
      async revalidateTag() {},
      requiresCompletedResponseAdmission: true,
      async set() {},
    };
    setCdnCacheAdapter(adapter);
    try {
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        request,
        null,
        "build-a",
        true,
      );
      const state = cacheabilityState(context);
      state.route = { kind: "pages-page", pattern: "/page" };
      state.outcome = {
        cacheable: true,
        cacheControl: "s-maxage=60",
        tags: ["posts", "platform:posts"],
      };
      const headers = new Headers();
      await runWithExecutionContext(context, () =>
        applyCdnResponseHeaders(headers, {
          cacheControl: "s-maxage=60",
          tags: ["posts", "platform:posts"],
        }),
      );

      const response = await finalizeWorkerCacheabilityResponse(
        new Response("static", { headers }),
        context,
      );

      expect(calls).toEqual([
        ["posts", "platform:posts"],
        ["posts", "platform:posts"],
      ]);
      expect(response.headers.get("Cache-Tag")).toBe("platform:posts,platform:platform:posts");
    } finally {
      setCdnCacheAdapter(new DefaultCdnCacheAdapter());
    }
  });

  it("admits a completed static response without a build manifest", async () => {
    const base = { waitUntil() {} };
    const context = createWorkerCacheabilityAdmissionContext(base, request, null, "build-a", true);
    expect(context).not.toBe(base);
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: "/page" };
    state.outcome = {
      cacheable: true,
      searchParamsUnread: true,
      cacheControl: "s-maxage=60, stale-while-revalidate=540",
    };
    state.frameworkResponseCachePolicy = new Headers({ "Cache-Control": "no-store" });

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("static", { headers: { "Cache-Control": "no-store" } }),
      context,
    );
    expect(response.headers.get("Cache-Control")).toBe("s-maxage=60, stale-while-revalidate=540");
    await expect(response.text()).resolves.toBe("static");
  });

  it("removes request trace metadata only from admitted shared HTML", async () => {
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      null,
      "build-a",
      true,
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: "/page" };
    state.outcome = { cacheable: true, searchParamsUnread: true, cacheControl: "s-maxage=60" };
    const marker = "2d533650-6016-42c8-baf4-3f7e4e65e65c";
    state.clientTraceMetadataMarker = marker;
    const authored = '<meta name="baggage" content="application-policy"/>';
    const authoredMarker = "c4490dbd-8e67-4971-8622-7b10731db1e7";
    const authoredMarkedBlock = markClientTraceMetadataBlock(
      '<meta name="author-trace" content="keep"/>',
      authoredMarker,
    );
    const injected = markClientTraceMetadataBlock(
      renderClientTraceMetadataTags([{ key: "baggage", value: "tenant=alice" }]),
      marker,
    );

    const response = await finalizeWorkerCacheabilityResponse(
      new Response(`<head>${authored}${authoredMarkedBlock}${injected}</head>`, {
        headers: { "Content-Length": "999" },
      }),
      context,
    );

    expect(response.headers.get("Cache-Control")).toBe("s-maxage=60");
    expect(response.headers.get("Content-Length")).toBeNull();
    await expect(response.text()).resolves.toBe(`<head>${authored}${authoredMarkedBlock}</head>`);
  });

  // Next.js sends an App page it stores as the string it stored, with that
  // string's ETag, and answers a request it matches with a 304
  // (server/response-cache/utils.ts, server/send-payload.ts).
  it("sends admitted App Page HTML with the stored string's ETag and a 304 when it matches", async () => {
    const { generateETag } = await import("../packages/vinext/src/server/http-conditional.js");
    const marker = "2d533650-6016-42c8-baf4-3f7e4e65e65c";
    const injected = markClientTraceMetadataBlock(
      renderClientTraceMetadataTags([{ key: "baggage", value: "tenant=alice" }]),
      marker,
    );
    const admit = async (headers: Record<string, string>) => {
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        new Request("https://example.com/page", { headers: { Accept: "text/html", ...headers } }),
        null,
        "build-a",
        true,
      );
      const state = cacheabilityState(context);
      state.route = { kind: "app-page", pattern: "/page" };
      state.outcome = { cacheable: true, searchParamsUnread: true, cacheControl: "s-maxage=60" };
      state.clientTraceMetadataMarker = marker;
      return finalizeWorkerCacheabilityResponse(
        new Response(`<head>${injected}</head>`, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
        context,
      );
    };
    const etag = generateETag("<head></head>");

    const sent = await admit({});
    expect(sent.status).toBe(200);
    expect(sent.headers.get("ETag")).toBe(etag);
    await expect(sent.text()).resolves.toBe("<head></head>");

    const notModified = await admit({ "If-None-Match": etag });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("ETag")).toBe(etag);
    expect(notModified.headers.get("Cache-Control")).toBe("s-maxage=60");
    expect(notModified.headers.has("Content-Type")).toBe(false);
    await expect(notModified.text()).resolves.toBe("");
  });

  // Next.js answers a prerender whose render reported an error with a 500 it
  // never stores: a document keeps the error boundary output it rendered, a
  // Flight response is empty (build/templates/app-page-runtime.ts, `'error' in
  // cacheEntry`). The adapter is told, so it sends that 500 too.
  it.each([
    ["document", { Accept: "text/html" }, "<html>error.tsx</html>"],
    ["RSC payload", { Accept: "text/x-component", RSC: "1" }, ""],
  ])(
    "answers an App page %s whose render reported an error with an uncached 500",
    async (_name, headers, body) => {
      const told: string[] = [];
      setCdnCacheAdapter(
        Object.assign(new DefaultCdnCacheAdapter(), {
          captureFailedRender: () => told.push("failed"),
        }),
      );
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        new Request("https://example.com/page", { headers }),
        null,
        "build-a",
        true,
      );
      const state = cacheabilityState(context);
      state.route = { kind: "app-page", pattern: "/page" };
      state.outcome = { cacheable: false, reason: "render reported an error", renderError: true };

      const response = await finalizeWorkerCacheabilityResponse(
        new Response("<html>error.tsx</html>", {
          headers: { "Cache-Control": "s-maxage=60", "X-Vinext-Cache": "MISS" },
        }),
        context,
      );

      expect(told).toEqual(["failed"]);
      expect(response.status).toBe(500);
      expect(response.headers.get("Cache-Control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.has("X-Vinext-Cache")).toBe(false);
      expect(response.headers.has("ETag")).toBe(false);
      await expect(response.text()).resolves.toBe(body);
    },
  );

  it("does not scan admitted HTML without an exact framework trace marker", async () => {
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      null,
      "build-a",
      true,
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: "/page" };
    state.outcome = { cacheable: true, searchParamsUnread: true, cacheControl: "s-maxage=60" };
    const authoredMarkedBlock = markClientTraceMetadataBlock(
      '<meta name="author-trace" content="keep"/>',
      "2d533650-6016-42c8-baf4-3f7e4e65e65c",
    );

    const response = await finalizeWorkerCacheabilityResponse(
      new Response(`<head>${authoredMarkedBlock}</head>`, {
        headers: { "Content-Length": "999" },
      }),
      context,
    );

    // The admitted document is sent as the string it's stored as, with its
    // ETag, as Next.js's sendPayload sends a cache entry with that string's
    // own length (send-payload.ts:64-79), so the render's framing header
    // doesn't carry over; the runtime frames the string.
    expect(response.headers.get("Content-Length")).toBeNull();
    await expect(response.text()).resolves.toBe(`<head>${authoredMarkedBlock}</head>`);
  });

  it("admits a completed static response larger than the former 4 MiB probe limit", async () => {
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      null,
      "build-a",
      true,
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: "/page" };
    state.outcome = {
      cacheable: true,
      searchParamsUnread: true,
      cacheControl: "s-maxage=60, stale-while-revalidate=540",
    };
    const body = new Uint8Array(4 * 1024 * 1024 + 1);

    const response = await finalizeWorkerCacheabilityResponse(new Response(body), context);

    expect(response.headers.get("Cache-Control")).toBe("s-maxage=60, stale-while-revalidate=540");
    expect((await response.arrayBuffer()).byteLength).toBe(body.byteLength);
  });

  it("honors a final public App Page cache policy", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/custom-cache-control/custom-cache-control.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/custom-cache-control/custom-cache-control.test.ts
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      null,
      "build-a",
      true,
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: "/page" };
    // Browser headers do not replace the renderer's storage decision.
    state.outcome = {
      cacheable: true,
      searchParamsUnread: true,
      cacheControl: "s-maxage=120, stale-while-revalidate=31535880",
    };
    state.frameworkResponseCachePolicy = new Headers({ "Cache-Control": "no-store" });

    const response = await finalizeWorkerCacheabilityResponse(
      applyResponseStageCachePolicy(
        new Response("static", { headers: { "Cache-Control": "no-store" } }),
        context,
        [["Cache-Control", "s-maxage=30"]],
      ),
      context,
    );

    expect(response.headers.get("Cache-Control")).toBe("s-maxage=30");
    await expect(response.text()).resolves.toBe("static");
  });

  describe("an App page RSC render whose special error rejected its shell", () => {
    // Next.js sends a buffered ISR entry with its stored status, so a completed
    // RSC response takes the status its render resolved, with the redirect's
    // `location`.
    const rscRequest = new Request("https://example.com/page", {
      headers: { Accept: "text/x-component", RSC: "1" },
    });

    function rscAdmissionContext(
      outcome: NonNullable<ReturnType<typeof cacheabilityState>["outcome"]>,
    ) {
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        rscRequest,
        null,
        "build-a",
        true,
      );
      const state = cacheabilityState(context);
      state.route = { kind: "app-page", pattern: "/page" };
      state.outcome = outcome;
      return { context, state };
    }

    const rscResponse = () =>
      new Response("flight-with-digest", {
        headers: { "Cache-Control": "no-store, must-revalidate" },
      });

    // The request stage sends a marked status to a Link's segment prefetch as
    // a 200, as Next.js does.
    it.each([401, 403, 404])("sends a completed render with its %s, marked", async (status) => {
      const { context } = rscAdmissionContext({
        cacheable: true,
        cacheControl: "s-maxage=60, stale-while-revalidate=31535940",
        searchParamsUnread: true,
        status,
      });

      const response = await finalizeWorkerCacheabilityResponse(rscResponse(), context);

      expect(response.status).toBe(status);
      expect(response.headers.get(VINEXT_SPECIAL_ERROR_STATUS_HEADER)).toBe(String(status));
      expect(response.headers.get("Cache-Control")).toBe(
        "s-maxage=60, stale-while-revalidate=31535940",
      );
      await expect(response.text()).resolves.toBe("flight-with-digest");
    });

    it("sends a completed redirect() render as a 200 with its location", async () => {
      const { context } = rscAdmissionContext({
        cacheable: true,
        cacheControl: "s-maxage=60, stale-while-revalidate=31535940",
        headers: { location: "/target" },
        searchParamsUnread: true,
        status: 200,
      });

      const response = await finalizeWorkerCacheabilityResponse(rscResponse(), context);

      expect(response.status).toBe(200);
      expect(response.headers.get("Location")).toBe("/target");
      expect(response.headers.has(VINEXT_SPECIAL_ERROR_STATUS_HEADER)).toBe(false);
      await expect(response.text()).resolves.toBe("flight-with-digest");
    });

    // As on a fresh render or an ISR replay, middleware's Location wins.
    it("keeps middleware's Location over a completed redirect() render's", async () => {
      const { context } = rscAdmissionContext({
        cacheable: true,
        cacheControl: "s-maxage=60, stale-while-revalidate=31535940",
        headers: { location: "/target" },
        searchParamsUnread: true,
        status: 200,
      });

      const response = await finalizeWorkerCacheabilityResponse(
        new Response("flight-with-digest", {
          headers: { "Cache-Control": "no-store, must-revalidate", Location: "/middleware" },
        }),
        context,
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("Location")).toBe("/middleware");
    });

    it("keeps the streamed status when the response could not be captured", async () => {
      const { context, state } = rscAdmissionContext({
        cacheable: true,
        cacheControl: "s-maxage=60, stale-while-revalidate=31535940",
        searchParamsUnread: true,
        status: 404,
      });
      state.captureBudget = createCacheabilityAdmissionCaptureBudget(3);

      const response = await finalizeWorkerCacheabilityResponse(rscResponse(), context);

      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toContain("no-store");
      expect(response.headers.has(VINEXT_SPECIAL_ERROR_STATUS_HEADER)).toBe(false);
      await expect(response.text()).resolves.toBe("flight-with-digest");
    });
  });

  it("keeps a completed dynamic response private without a build manifest", async () => {
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      null,
      "build-a",
      true,
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: "/page" };
    state.outcome = { cacheable: false, dynamicUsage: true };

    const markedDynamic = markClientTraceMetadataBlock(
      renderClientTraceMetadataTags([{ key: "sentry-trace", value: "abc-def-1" }]),
      "2d533650-6016-42c8-baf4-3f7e4e65e65c",
    );
    const response = await finalizeWorkerCacheabilityResponse(
      new Response(`dynamic${markedDynamic}`),
      context,
    );
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    await expect(response.text()).resolves.toContain('name="sentry-trace"');
  });

  it("honors a final public config policy for a completed dynamic App Page", async () => {
    // Ported from Next.js:
    // test/e2e/app-dir/custom-cache-control/custom-cache-control.test.ts
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      null,
      "build-a",
      true,
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: "/page" };
    state.frameworkResponseCachePolicy = new Headers({ "Cache-Control": "no-store" });
    state.completion = Promise.resolve({ cacheable: false, dynamicUsage: true });
    const marker = "2d533650-6016-42c8-baf4-3f7e4e65e65c";
    state.clientTraceMetadataMarker = marker;
    const tracedHtml = markClientTraceMetadataBlock(
      renderClientTraceMetadataTags([{ key: "sentry-trace", value: "abc-def-1" }]),
      marker,
    );

    const response = await finalizeWorkerCacheabilityResponse(
      applyResponseStageCachePolicy(
        new Response(`<head>${tracedHtml}</head><main>dynamic</main>`, {
          headers: { "Cache-Control": "no-store" },
        }),
        context,
        [["Cache-Control", "s-maxage=32"]],
      ),
      context,
    );
    expect(response.headers.get("Cache-Control")).toBe("s-maxage=32");
    await expect(response.text()).resolves.toBe(`<head>${tracedHtml}</head><main>dynamic</main>`);
  });

  it("never stores a cookie-reading App Page under a public config policy with Vary: Cookie", async () => {
    // The request stage applies the config Vary above the response stage, so
    // the shared entry has no cookie variance. Storing it would serve one
    // session's page to every other session.
    setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/page", { headers: { cookie: "session=alice" } }),
      null,
      "build-a",
      true,
      undefined,
      undefined,
      undefined,
      { applyCompletedResponsePolicy: true },
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: "/page" };
    state.frameworkResponseCachePolicy = new Headers({ "Cache-Control": "no-store" });
    state.completion = Promise.resolve({ cacheable: false, dynamicUsage: true });

    const response = await finalizeWorkerCacheabilityResponse(
      applyResponseStageCachePolicy(
        new Response("<main>session=alice</main>", { headers: { "Cache-Control": "no-store" } }),
        context,
        [["Cache-Control", "public, s-maxage=300"]],
      ),
      context,
    );

    expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBe("no-store");
    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=300");
    await expect(response.text()).resolves.toBe("<main>session=alice</main>");
  });

  it("probes a dynamic App Page with a final public config policy as dynamic", async () => {
    const context = createWorkerCacheabilityContext(
      { waitUntil() {} },
      new Request("https://example.com/page", {
        headers: {
          "X-Vinext-Cacheability-Probe": "1",
          "X-Vinext-Prerender-Secret": "probe-secret",
        },
      }),
      "probe-secret",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: "/page" };
    state.frameworkResponseCachePolicy = new Headers({ "Cache-Control": "no-store" });
    state.completion = Promise.resolve({ cacheable: false, dynamicUsage: true });

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("dynamic", { headers: { "Cache-Control": "s-maxage=32" } }),
      context,
    );
    await expect(response.json()).resolves.toMatchObject({
      kind: "app-page",
      pattern: "/page",
      state: "dynamic",
      status: 200,
    });
  });

  it("answers a probe of a Route Handler that returns a WebSocket upgrade with its envelope", async () => {
    const context = createWorkerCacheabilityContext(
      { waitUntil() {} },
      new Request("https://example.com/api/socket", {
        headers: {
          "X-Vinext-Cacheability-Probe": "1",
          "X-Vinext-Prerender-Secret": "probe-secret",
        },
      }),
      "probe-secret",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-route", pattern: "/api/socket" };
    // Node cannot construct a status 101 Response; workerd can.
    const upgrade = new Response(null);
    Object.defineProperty(upgrade, "status", { value: 101 });

    const response = await finalizeWorkerCacheabilityResponse(upgrade, context);
    expect(response).not.toBe(upgrade);
    await expect(response.json()).resolves.toMatchObject({
      kind: "app-route",
      pattern: "/api/socket",
      status: 101,
    });
  });

  it("drains a probe response larger than 4 MiB without retaining its body", async () => {
    const context = createWorkerCacheabilityContext(
      { waitUntil() {} },
      new Request("https://example.com/page", {
        headers: {
          "X-Vinext-Cacheability-Probe": "1",
          "X-Vinext-Prerender-Secret": "probe-secret",
        },
      }),
      "probe-secret",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: "/page" };
    state.outcome = { cacheable: true, cacheControl: "s-maxage=60" };

    const response = await finalizeWorkerCacheabilityResponse(
      new Response(new Uint8Array(4 * 1024 * 1024 + 1)),
      context,
    );

    await expect(response.json()).resolves.toMatchObject({
      cacheControl: "s-maxage=60",
      kind: "app-page",
      pattern: "/page",
      state: "static-candidate",
      status: 200,
    });
  });

  it("returns after the probe deadline when stream cancellation never settles", async () => {
    const context = createWorkerCacheabilityContext(
      { waitUntil() {} },
      new Request("https://example.com/page", {
        headers: {
          "X-Vinext-Cacheability-Probe": "1",
          "X-Vinext-Prerender-Secret": "probe-secret",
        },
      }),
      "probe-secret",
    );
    const state = cacheabilityState(context);
    state.captureDeadlineAt = Date.now() + 10;
    state.route = { kind: "app-page", pattern: "/page" };
    state.outcome = { cacheable: true, cacheControl: "s-maxage=60" };
    const body = new ReadableStream<Uint8Array>({
      cancel: () => new Promise<void>(() => {}),
      pull: () => new Promise<void>(() => {}),
    });

    const response = await finalizeWorkerCacheabilityResponse(new Response(body), context);

    await expect(response.json()).resolves.toMatchObject({
      reason: "response body did not complete before the probe deadline",
      retryable: true,
      state: "probe-failed",
      status: 200,
    });
  });

  it.each([undefined, "*/*", "application/json"])(
    "creates fail-closed request state without an HTML Accept header (%s)",
    (accept) => {
      const base = { waitUntil() {} };
      const headers = new Headers();
      if (accept !== undefined) headers.set("Accept", accept);
      const context = createWorkerCacheabilityAdmissionContext(
        base,
        new Request("https://example.com/page", { headers }),
        null,
        "build-a",
        true,
      );

      expect(context).not.toBe(base);
      expect(cacheabilityState(context).admission).toEqual({
        policy: "runtime",
        representation: "app-route",
        requestKey: "/page",
        routePathname: "/page",
      });
    },
  );

  it.each([undefined, "*/*", "application/json"])(
    "uses the resolved App Page kind for a non-RSC request with Accept: %s",
    async (accept) => {
      const { raw } = staticManifestRoute();
      const headers = new Headers();
      if (accept !== undefined) headers.set("Accept", accept);
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        new Request("https://example.com/page", { headers }),
        raw,
        "build-a",
      );
      const state = cacheabilityState(context);
      state.route = { kind: "app-page", pattern: "/page" };
      state.outcome = {
        cacheable: true,
        searchParamsUnread: true,
        cacheControl: "s-maxage=60, stale-while-revalidate=540",
      };
      state.frameworkResponseCachePolicy = new Headers({ "Cache-Control": "no-store" });

      const response = await finalizeWorkerCacheabilityResponse(
        new Response("static", { headers: { "Cache-Control": "no-store" } }),
        context,
      );

      expect(response.headers.get("Cache-Control")).toBe("s-maxage=60, stale-while-revalidate=540");
      await expect(response.text()).resolves.toBe("static");
    },
  );

  it("applies a pre-dispatch veto to an otherwise public Route Handler response", async () => {
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/api/data", { headers: { Accept: "*/*" } }),
      null,
      "build-a",
      true,
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-route", pattern: "/api/data" };
    state.forcedDynamicReason = "middleware is eligible for this pathname";

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("private", { headers: { "Cache-Control": "public, s-maxage=60" } }),
      context,
    );

    expect(response.headers.get("Cache-Control")).toContain("no-store");
    await expect(response.text()).resolves.toBe("private");
  });

  it.each(
    (["app-route", "pages-api"] as const).flatMap((kind) =>
      ["none", "authorization", "cookie", "proxy-authorization", "x-api-key"].map((credential) => ({
        kind,
        credential,
      })),
    ),
  )(
    "admits an explicit $kind provider policy only without credentials ($credential)",
    async ({ kind, credential }) => {
      const adapter = new CloudflareCdnCacheAdapter();
      setCdnCacheAdapter(adapter);
      const headers = new Headers({ Accept: "*/*" });
      if (credential !== "none") headers.set(credential, "secret");
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        new Request("https://example.com/api/data", { headers }),
        null,
        "build-a",
        true,
      );
      const state = cacheabilityState(context);
      state.route = { kind, pattern: "/api/data" };
      state.explicitResponseCachePolicy = true;

      const response = await finalizeWorkerCacheabilityResponse(
        new Response("public", {
          headers: {
            "Cache-Control": "public, max-age=10",
            "Cloudflare-CDN-Cache-Control": "max-age=3600",
          },
        }),
        context,
      );

      expect(response.headers.get("Cache-Control")).toBe("public, max-age=10");
      expect(adapter.responsePolicy.readCacheControl(response.headers)).toBe(
        credential === "none" ? "public, max-age=3600" : "no-store",
      );
      await expect(response.text()).resolves.toBe("public");
    },
  );

  it("preserves a safely completed Route Handler public policy", async () => {
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/api/data", { headers: { Accept: "*/*" } }),
      null,
      "build-a",
      true,
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-route", pattern: "/api/data" };
    state.explicitResponseCachePolicy = true;

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("public", { headers: { "Cache-Control": "public, s-maxage=60" } }),
      context,
    );

    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=60");
    await expect(response.text()).resolves.toBe("public");
  });

  it("admits a completed Route Handler with an exported revalidate policy", async () => {
    setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
    try {
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        new Request("https://example.com/api/data", { headers: { Accept: "*/*" } }),
        null,
        "build-a",
        true,
        undefined,
        undefined,
        undefined,
        { applyCompletedResponsePolicy: true },
      );
      const state = cacheabilityState(context);
      state.route = { kind: "app-route", pattern: "/api/data" };
      state.completedResponseBody = true;
      state.outcome = { cacheable: true, cacheControl: "s-maxage=60, stale-while-revalidate=540" };

      const response = await runWithExecutionContext(context, async () => {
        const rendered = new Response("public");
        applyRouteHandlerRevalidateHeader(rendered, 60, 600);
        return finalizeWorkerCacheabilityResponse(rendered, context);
      });

      expect(response.headers.get("Cache-Control")).toBe("private, max-age=0, must-revalidate");
      expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBe(
        "public, max-age=60, stale-while-revalidate=540",
      );
    } finally {
      setCdnCacheAdapter(new DefaultCdnCacheAdapter());
    }
  });

  it("preserves an unmanifested Route Handler browser policy without admitting it", async () => {
    setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
    const raw = JSON.stringify({ buildId: "build-a", routes: {}, version: 1 });
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/api/mixed-methods", { headers: { Accept: "*/*" } }),
      raw,
      "build-a",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-route", pattern: "/api/mixed-methods" };
    state.explicitResponseCachePolicy = true;
    state.completedResponseBody = true;

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("public", { headers: { "Cache-Control": "public, s-maxage=60" } }),
      context,
    );

    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=60");
    expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toContain("no-store");
    await expect(response.text()).resolves.toBe("public");
  });

  it("normalizes a completed Route Handler policy only at a shared response stage", async () => {
    const previousNextDeployPolicy = process.env.VINEXT_NEXT_DEPLOY_CACHE_CONTROL;
    process.env.VINEXT_NEXT_DEPLOY_CACHE_CONTROL = "1";
    setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
    try {
      const finalize = async (applyCompletedResponsePolicy: boolean) => {
        const context = createWorkerCacheabilityAdmissionContext(
          { waitUntil() {} },
          new Request("https://example.com/api/mixed-methods", {
            headers: { Accept: "application/json" },
          }),
          JSON.stringify({ buildId: "build-a", routes: {}, version: 1 }),
          "build-a",
          true,
          undefined,
          undefined,
          undefined,
          { applyCompletedResponsePolicy },
        );
        const state = cacheabilityState(context);
        state.route = { kind: "app-route", pattern: "/api/mixed-methods" };
        state.explicitResponseCachePolicy = true;
        state.completedResponseBody = true;
        state.outcome = { cacheable: true, cacheControl: "public, s-maxage=60" };
        return finalizeWorkerCacheabilityResponse(
          new Response("public", {
            headers: { "Cache-Control": "public, s-maxage=60" },
          }),
          context,
        );
      };

      const legacyResponse = await finalize(false);
      expect(legacyResponse.headers.get("Cache-Control")).toBe("public, s-maxage=60");
      expect(legacyResponse.headers.get("CDN-Cache-Control")).toBeNull();

      const stagedResponse = await finalize(true);
      expect(stagedResponse.headers.get("Cache-Control")).toBe("public, s-maxage=60");
      expect(stagedResponse.headers.get("CDN-Cache-Control")).toBeNull();
    } finally {
      setCdnCacheAdapter(new DefaultCdnCacheAdapter());
      if (previousNextDeployPolicy === undefined) {
        delete process.env.VINEXT_NEXT_DEPLOY_CACHE_CONTROL;
      } else {
        process.env.VINEXT_NEXT_DEPLOY_CACHE_CONTROL = previousNextDeployPolicy;
      }
    }
  });

  it("uses the Cloudflare edge policy rather than browser policy for Pages admission", async () => {
    const previousNextDeployPolicy = process.env.VINEXT_NEXT_DEPLOY_CACHE_CONTROL;
    delete process.env.VINEXT_NEXT_DEPLOY_CACHE_CONTROL;
    const adapter = new CloudflareCdnCacheAdapter();
    setCdnCacheAdapter(adapter);
    try {
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        request,
        null,
        "build-a",
        true,
      );
      const state = cacheabilityState(context);
      state.route = { kind: "pages-page", pattern: "/page" };
      state.explicitResponseCachePolicy = true;

      const response = await finalizeWorkerCacheabilityResponse(
        new Response("page", {
          headers: {
            "Cache-Control": "private, max-age=0, must-revalidate",
            "CDN-Cache-Control": "public, max-age=60",
          },
        }),
        context,
      );

      expect(response.headers.get("Cache-Control")).toBe("private, max-age=0, must-revalidate");
      expect(adapter.responsePolicy.readCacheControl(response.headers)).toBe("public, max-age=60");
    } finally {
      setCdnCacheAdapter(new DefaultCdnCacheAdapter());
      if (previousNextDeployPolicy === undefined) {
        delete process.env.VINEXT_NEXT_DEPLOY_CACHE_CONTROL;
      } else {
        process.env.VINEXT_NEXT_DEPLOY_CACHE_CONTROL = previousNextDeployPolicy;
      }
    }
  });

  it("does not treat framework revalidate policy as an explicit unmanifested opt-in", async () => {
    const raw = JSON.stringify({ buildId: "build-a", routes: {}, version: 1 });
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/api/mixed-methods", { headers: { Accept: "*/*" } }),
      raw,
      "build-a",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-route", pattern: "/api/mixed-methods" };
    state.completedResponseBody = true;

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("private", { headers: { "Cache-Control": "s-maxage=60" } }),
      context,
    );

    expect(response.headers.get("Cache-Control")).toContain("no-store");
    await expect(response.text()).resolves.toBe("private");
  });

  it("preserves an unmanifested Route Handler config policy without admitting it", async () => {
    setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
    const raw = JSON.stringify({ buildId: "build-a", routes: {}, version: 1 });
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/api/mixed-methods", { headers: { Accept: "*/*" } }),
      raw,
      "build-a",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-route", pattern: "/api/mixed-methods" };
    state.explicitConfigCachePolicy = true;
    state.configCdnCachePolicy = new Map([["cache-control", "public, s-maxage=60"]]);

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("public", { headers: { "Cache-Control": "public, s-maxage=60" } }),
      context,
    );

    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=60");
    expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toContain("no-store");
    await expect(response.text()).resolves.toBe("public");
  });

  it("still completes a manifest-backed handler after runtime storage rejection", async () => {
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/api/data"),
      staticAppRouteManifest().raw,
      "build-a",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-route", pattern: "/api/data" };
    state.outcome = { cacheable: false, dynamicUsage: true };
    state.configCdnCachePolicy = new Map([["cache-control", "public, s-maxage=60"]]);
    const response = await finalizeWorkerCacheabilityResponse(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("late failure"));
          },
        }),
        { headers: { "Cache-Control": "public, s-maxage=60" } },
      ),
      context,
    );
    expect(response.status).toBe(500);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
  });

  it("rejects a late-failing Route Handler made public by final config headers", async () => {
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/api/config-public", { headers: { Accept: "*/*" } }),
      null,
      "build-a",
      true,
    );
    const state = cacheabilityState(context);
    const captureBudget = createCacheabilityAdmissionCaptureBudget(7);
    state.captureBudget = captureBudget;
    state.route = { kind: "app-route", pattern: "/api/config-public" };
    state.explicitConfigCachePolicy = true;
    state.outcome = { cacheable: true, cacheControl: "public, s-maxage=60" };

    const response = await finalizeWorkerCacheabilityResponse(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode("partial"));
            controller.error(new Error("late failure"));
          },
        }),
        { headers: { "Cache-Control": "public, s-maxage=60" } },
      ),
      context,
    );

    expect(response.status).toBe(500);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(captureBudget.reservedBytes).toBe(0);
    expect(response.headers.get("CDN-Cache-Control")).toBeNull();
  });

  it.each(["*/*", "text/html"])(
    "admits a manifest-backed Route Handler pattern with custom Vary for Accept: %s",
    async (accept) => {
      // Ported from Next.js:
      // test/e2e/vary-header/test/index.test.ts
      // https://github.com/vercel/next.js/blob/canary/test/e2e/vary-header/test/index.test.ts
      const { raw } = staticAppRouteManifest();
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        new Request("https://example.com/api/data", { headers: { Accept: accept } }),
        raw,
        "build-a",
        true,
        "verbatim",
      );
      cacheabilityState(context).route = { kind: "app-route", pattern: "/api/data" };
      cacheabilityState(context).outcome = { cacheable: true, cacheControl: "public, s-maxage=60" };

      const response = await finalizeWorkerCacheabilityResponse(
        new Response("public", {
          headers: { "Cache-Control": "public, s-maxage=60", Vary: "User-Agent" },
        }),
        context,
      );

      expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=60");
      expect(response.headers.get("Vary")).toBe("User-Agent");
    },
  );

  it("lets the final completed render determine a pattern-backed response status", async () => {
    const { raw } = staticAppRouteManifest();
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/api/data", { headers: { Accept: "*/*" } }),
      raw,
      "build-a",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-route", pattern: "/api/data" };
    state.explicitResponseCachePolicy = true;
    state.completedResponseBody = true;

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("redirected", {
        headers: { "Cache-Control": "public, s-maxage=60", Location: "/elsewhere" },
        status: 302,
      }),
      context,
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=60");
  });

  it("admits another query identity only after its completed pattern-backed render", async () => {
    const { raw } = staticAppRouteManifest();
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/api/data?user=one"),
      raw,
      "build-a",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-route", pattern: "/api/data" };
    state.explicitResponseCachePolicy = true;

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("private", { headers: { "Cache-Control": "public, s-maxage=60" } }),
      context,
    );

    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=60");
  });

  it("preserves an independently classified hybrid Pages response", async () => {
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      null,
      "build-a",
      true,
    );
    cacheabilityState(context).preserveResponseCachePolicy = true;

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("pages", { headers: { "Cache-Control": "public, s-maxage=300" } }),
      context,
    );

    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=300");
    await expect(response.text()).resolves.toBe("pages");
  });

  it("admits custom Vary fields when the CDN keys them verbatim", async () => {
    // Next.js preserves application Vary fields alongside its RSC selectors.
    // The Cloudflare adapter's responseVary capability guarantees that the
    // Workers Cache uses each named request header in the cache key.
    // Ported from Next.js:
    // test/e2e/vary-header/test/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/vary-header/test/index.test.ts
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      null,
      "build-a",
      true,
      "verbatim",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: "/page" };
    state.outcome = {
      cacheable: true,
      searchParamsUnread: true,
      cacheControl: "s-maxage=60, stale-while-revalidate=540",
    };

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("contextual", { headers: { Vary: "RSC, Cookie" } }),
      context,
    );

    expect(response.headers.get("Cache-Control")).toContain("s-maxage=60");
    expect(response.headers.get("Vary")).toBe("RSC, Cookie");
    await expect(response.text()).resolves.toBe("contextual");
  });

  it("keeps custom Vary fields private when the CDN cannot key them", async () => {
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      null,
      "build-a",
      true,
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: "/page" };
    state.outcome = {
      cacheable: true,
      searchParamsUnread: true,
      cacheControl: "s-maxage=60, stale-while-revalidate=540",
    };

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("contextual", { headers: { Vary: "RSC, Cookie" } }),
      context,
    );

    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.get("Vary")).toBe("RSC, Cookie");
  });

  it("keeps Vary wildcard responses private for verbatim caches", async () => {
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      null,
      "build-a",
      true,
      "verbatim",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: "/page" };
    state.outcome = {
      cacheable: true,
      searchParamsUnread: true,
      cacheControl: "s-maxage=60, stale-while-revalidate=540",
    };

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("wildcard", { headers: { Vary: "*" } }),
      context,
    );

    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.get("Vary")).toBe("*");
  });

  it("serves an intentionally private certified response without treating it as static-to-dynamic", async () => {
    // Next.js bypasses the Full Route Cache in draft mode. The HTML renderer
    // intentionally returns no-store without opening a cache-write completion,
    // so an absent outcome is not evidence that a dynamic API was used.
    // Ported from Next.js: test/e2e/app-dir/app-static/app-static.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-static/app-static.test.ts
    const { raw } = staticManifestRoute();
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      raw,
      "build-a",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: "/page" };

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("draft", { headers: { "Cache-Control": "no-store" } }),
      context,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    await expect(response.text()).resolves.toBe("draft");
  });

  it("still rejects an observed static-to-dynamic transition", async () => {
    const { raw } = staticManifestRoute();
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      raw,
      "build-a",
    );
    const state = cacheabilityState(context);
    const captureBudget = createCacheabilityAdmissionCaptureBudget(7);
    state.captureBudget = captureBudget;
    state.route = { kind: "app-page", pattern: "/page" };
    state.outcome = { cacheable: false, dynamicUsage: true };

    const response = await finalizeWorkerCacheabilityResponse(new Response("dynamic"), context);
    expect(response.status).toBe(500);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(captureBudget.reservedBytes).toBe(0);
    await expect(response.text()).resolves.toContain("changed from static to dynamic");
  });

  // Next.js fails on the render's `cacheControl.revalidate === 0`
  // (build/templates/app-page-runtime.ts in 16.4.6), which a zero cacheLife
  // gives with no dynamic API used.
  it("rejects a static App page whose render's revalidate reached 0", async () => {
    const { raw } = staticManifestRoute();
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      raw,
      "build-a",
    );
    cacheabilityState(context).route = { kind: "app-page", pattern: "/page" };
    const rendered = runWithExecutionContext(context, () =>
      finalizeAppPageCacheabilityEvaluationResponse(new Response("static"), {
        consumeDynamicUsage: () => false,
        consumeRenderObservationState: () => ({ dynamicFetches: [], requestApis: [] }),
        getPageTags: () => ["/page"],
        getRequestCacheLife: () => ({ revalidate: 0 }),
        isStaticEligible: true,
        revalidateSeconds: 60,
      }),
    );

    const response = await finalizeWorkerCacheabilityResponse(await rendered, context);

    expect(response.status).toBe(500);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    await expect(response.text()).resolves.toContain("changed from static to dynamic");
  });

  it.each<{ name: string; observation?: AppPageRenderObservationState; admitted: boolean }>([
    {
      name: "left searchParams unread",
      observation: { dynamicFetches: [], requestApis: [] },
      admitted: true,
    },
    {
      name: "read searchParams",
      observation: { dynamicFetches: [], requestApis: ["searchParams"] },
      admitted: false,
    },
    { name: "has no observation", admitted: false },
  ])("admits a rendered App page only when its render $name", async ({ observation, admitted }) => {
    const { raw } = staticManifestRoute();
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      raw,
      "build-a",
    );
    cacheabilityState(context).route = { kind: "app-page", pattern: "/page" };
    const rendered = runWithExecutionContext(context, () =>
      finalizeAppPageCacheabilityEvaluationResponse(new Response("static"), {
        consumeDynamicUsage: () => false,
        ...(observation ? { consumeRenderObservationState: () => observation } : {}),
        getPageTags: () => ["/page"],
        isStaticEligible: true,
        revalidateSeconds: 60,
      }),
    );

    const response = await finalizeWorkerCacheabilityResponse(await rendered, context);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain(admitted ? "s-maxage=60" : "no-store");
    await expect(response.text()).resolves.toBe("static");
  });

  // An ISR replay carries the stored render's stale time, never the pending
  // marker its live stream committed before cacheLife settled.
  it.each([
    { name: "with a cacheLife stale time", cacheLife: { stale: 120 }, staleTime: "120" },
    { name: "without a cacheLife stale time", cacheLife: undefined, staleTime: null },
  ])("admits a rendered App page $name", async ({ cacheLife, staleTime }) => {
    const { raw } = staticManifestRoute();
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      raw,
      "build-a",
    );
    cacheabilityState(context).route = { kind: "app-page", pattern: "/page" };
    const rendered = runWithExecutionContext(context, () =>
      finalizeAppPageCacheabilityEvaluationResponse(
        new Response("flight", { headers: { [VINEXT_STALE_TIME_PENDING_HEADER]: "1" } }),
        {
          consumeDynamicUsage: () => false,
          consumeRenderObservationState: () => ({ dynamicFetches: [], requestApis: [] }),
          getPageTags: () => ["/page"],
          getRequestCacheLife: () => cacheLife ?? null,
          isStaticEligible: true,
          revalidateSeconds: 60,
        },
      ),
    );

    const response = await finalizeWorkerCacheabilityResponse(await rendered, context);

    expect(response.headers.get("Cache-Control")).toContain("s-maxage=60");
    expect(response.headers.has(VINEXT_STALE_TIME_PENDING_HEADER)).toBe(false);
    expect(response.headers.get(NEXT_ROUTER_STALE_TIME_HEADER)).toBe(staleTime);
  });

  it("keeps middleware's stale time on an admitted App page, as an ISR replay does", async () => {
    const { raw } = staticManifestRoute();
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      raw,
      "build-a",
    );
    cacheabilityState(context).route = { kind: "app-page", pattern: "/page" };
    const rendered = runWithExecutionContext(context, () =>
      finalizeAppPageCacheabilityEvaluationResponse(
        new Response("flight", {
          headers: {
            [NEXT_ROUTER_STALE_TIME_HEADER]: "45",
            [VINEXT_STALE_TIME_PENDING_HEADER]: "1",
          },
        }),
        {
          consumeDynamicUsage: () => false,
          consumeRenderObservationState: () => ({ dynamicFetches: [], requestApis: [] }),
          getPageTags: () => ["/page"],
          getRequestCacheLife: () => ({ stale: 120 }),
          isStaticEligible: true,
          revalidateSeconds: 60,
        },
      ),
    );

    const response = await finalizeWorkerCacheabilityResponse(await rendered, context);

    expect(response.headers.get("Cache-Control")).toContain("s-maxage=60");
    expect(response.headers.has(VINEXT_STALE_TIME_PENDING_HEADER)).toBe(false);
    expect(response.headers.get(NEXT_ROUTER_STALE_TIME_HEADER)).toBe("45");
  });

  it("keeps the pending stale time on a rendered App page it doesn't admit", async () => {
    const { raw } = staticManifestRoute();
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      raw,
      "build-a",
    );
    cacheabilityState(context).route = { kind: "app-page", pattern: "/page" };
    const rendered = runWithExecutionContext(context, () =>
      finalizeAppPageCacheabilityEvaluationResponse(
        new Response("flight", { headers: { [VINEXT_STALE_TIME_PENDING_HEADER]: "1" } }),
        {
          consumeDynamicUsage: () => false,
          consumeRenderObservationState: () => ({
            dynamicFetches: [],
            requestApis: ["searchParams"],
          }),
          getPageTags: () => ["/page"],
          getRequestCacheLife: () => ({ stale: 120 }),
          isStaticEligible: true,
          revalidateSeconds: 60,
        },
      ),
    );

    const response = await finalizeWorkerCacheabilityResponse(await rendered, context);

    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.get(VINEXT_STALE_TIME_PENDING_HEADER)).toBe("1");
    expect(response.headers.has(NEXT_ROUTER_STALE_TIME_HEADER)).toBe(false);
  });

  it.each([true, false])(
    "requires a searchParams proof when config adds only Vary (proof: %s)",
    async (searchParamsUnread) => {
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        request,
        null,
        "build-a",
        true,
        "verbatim",
      );
      const state = cacheabilityState(context);
      state.route = { kind: "app-page", pattern: "/page" };
      const cacheControl = "s-maxage=60, stale-while-revalidate=540";
      state.outcome = {
        cacheable: true,
        cacheControl,
        ...(searchParamsUnread ? { searchParamsUnread: true as const } : {}),
      };
      state.frameworkResponseCachePolicy = new Headers({ "Cache-Control": cacheControl });
      const rendered = applyResponseStageCachePolicy(
        new Response("static", { headers: { "Cache-Control": cacheControl } }),
        context,
        [["Vary", "Accept-Language"]],
      );

      const response = await finalizeWorkerCacheabilityResponse(rendered, context);

      expect(response.headers.get("Cache-Control")).toContain(
        searchParamsUnread ? "s-maxage=60" : "no-store",
      );
      expect(response.headers.get("Vary")).toBe("Accept-Language");
    },
  );

  it("preserves a matching browser policy without granting a searchParams proof", async () => {
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      null,
      "build-a",
      true,
      "verbatim",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: "/page" };
    const cacheControl = "s-maxage=60";
    state.outcome = { cacheable: true, cacheControl };
    state.frameworkResponseCachePolicy = new Headers({ "Cache-Control": cacheControl });
    const rendered = applyResponseStageCachePolicy(
      new Response("static", { headers: { "Cache-Control": cacheControl } }),
      context,
      [["Cache-Control", cacheControl]],
    );

    const response = await finalizeWorkerCacheabilityResponse(rendered, context);

    expect(response.headers.get("Cache-Control")).toBe(cacheControl);
    await expect(response.text()).resolves.toBe("static");
  });

  it.each([
    {
      name: "a matching cache policy",
      header: "Cache-Control",
      value: "s-maxage=60",
      proof: false,
      admitted: true,
    },
    { name: "only Vary", header: "Vary", value: "Accept-Language", proof: false, admitted: false },
    { name: "only Vary", header: "Vary", value: "Accept-Language", proof: true, admitted: true },
  ])(
    "admits a single-stage render when config sets $name (proof: $proof)",
    async ({ header, value, proof, admitted }) => {
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        request,
        null,
        "build-a",
        true,
        "verbatim",
      );
      const state = cacheabilityState(context);
      state.route = { kind: "app-page", pattern: "/page" };
      const cacheControl = "s-maxage=60";
      state.outcome = {
        cacheable: true,
        cacheControl,
        ...(proof ? { searchParamsUnread: true as const } : {}),
      };
      state.frameworkResponseCachePolicy = new Headers({ "Cache-Control": cacheControl });
      const rendered = runWithExecutionContext(context, () =>
        finalizeAppRscResponse(
          new Response("static", { headers: { "Cache-Control": cacheControl } }),
          request,
          {
            basePath: "",
            configHeaders: [{ source: "/page", headers: [{ key: header, value }] }],
            i18nConfig: null,
            requestContext: requestContextFromRequest(request),
          },
        ),
      );

      const response = await finalizeWorkerCacheabilityResponse(await rendered, context);

      expect(response.headers.get("Cache-Control")).toContain(admitted ? cacheControl : "no-store");
      await expect(response.text()).resolves.toBe("static");
    },
  );

  it.each(
    (["single-stage", "response-stage"] as const).flatMap((path) => [
      { path, header: "Cache-Control", value: "s-maxage=300", admitted: false },
      { path, header: "CDN-Cache-Control", value: "max-age=300", admitted: false },
      { path, header: "Cloudflare-CDN-Cache-Control", value: null, admitted: true },
      {
        path,
        header: "Cloudflare-CDN-Cache-Control",
        value: "public, max-age=300",
        admitted: true,
      },
    ]),
  )(
    "requires a searchParams proof unless config $header wins Cloudflare precedence ($path, value: $value)",
    async ({ path, header, value, admitted }) => {
      setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
      try {
        const context = createWorkerCacheabilityAdmissionContext(
          { waitUntil() {} },
          request,
          null,
          "build-a",
          true,
          "verbatim",
        );
        const state = cacheabilityState(context);
        state.route = { kind: "app-page", pattern: "/page" };
        state.outcome = { cacheable: true, cacheControl: "s-maxage=60" };
        const rendererHeaders = new Headers();
        await runWithExecutionContext(context, () =>
          applyCdnResponseHeaders(rendererHeaders, { cacheControl: "s-maxage=60" }),
        );
        state.frameworkResponseCachePolicy = new Headers(rendererHeaders);
        const rendererPolicy = rendererHeaders.get("Cloudflare-CDN-Cache-Control");
        expect(rendererPolicy).not.toBeNull();
        // A null value repeats the renderer's own edge policy.
        const configValue = value ?? rendererPolicy!;
        const rendered = new Response("static", { headers: rendererHeaders });
        const composed =
          path === "single-stage"
            ? await runWithExecutionContext(context, () =>
                finalizeAppRscResponse(rendered, request, {
                  basePath: "",
                  configHeaders: [
                    { source: "/page", headers: [{ key: header, value: configValue }] },
                  ],
                  i18nConfig: null,
                  requestContext: requestContextFromRequest(request),
                }),
              )
            : applyResponseStageCachePolicy(rendered, context, [[header, configValue]]);

        const response = await finalizeWorkerCacheabilityResponse(composed, context);

        if (admitted) {
          expect(response.headers.get("Cloudflare-CDN-Cache-Control")).not.toBeNull();
        } else {
          expect(response.headers.get("Cache-Control")).toContain(
            header === "Cache-Control" ? value! : "no-store",
          );
          expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBe(
            header === "Cache-Control" ? "no-store" : null,
          );
        }
        await expect(response.text()).resolves.toBe("static");
      } finally {
        setCdnCacheAdapter(new DefaultCdnCacheAdapter());
      }
    },
  );

  it.each(
    (["single-stage", "response-stage"] as const).flatMap((path) => [
      { path, namesHeader: true, header: "Cache-Control", value: "s-maxage=300", admitted: false },
      { path, namesHeader: true, header: "X-Example-Edge-Policy", value: "allow", admitted: true },
      { path, namesHeader: false, header: "Cache-Control", value: "s-maxage=300", admitted: false },
      {
        path,
        namesHeader: false,
        header: "X-Example-Edge-Policy",
        value: "allow",
        admitted: false,
      },
      // A differing opaque value changes the effective policy, but only the
      // adapter can say which header produced it.
      { path, namesHeader: true, header: "X-Example-Edge-Policy", value: "extend", admitted: true },
      {
        path,
        namesHeader: false,
        header: "X-Example-Edge-Policy",
        value: "extend",
        admitted: false,
      },
    ]),
  )(
    "attributes an opaque adapter policy only through the header it names ($path, names: $namesHeader, config: $header: $value)",
    async ({ path, namesHeader, header, value, admitted }) => {
      // The edge header's opaque values bypass Cache-Control, so a synthetic
      // Cache-Control-syntax value would fall back to the config header.
      const readEdgePolicy = (headers: Headers) => {
        const edge = headers.get("X-Example-Edge-Policy");
        return edge === "allow" || edge === "extend" || edge === "deny"
          ? "X-Example-Edge-Policy"
          : null;
      };
      const adapter: CdnCacheAdapter = {
        ownsBackgroundRevalidation: false,
        responsePolicy: {
          isHeader: (name) => name.toLowerCase() === "x-example-edge-policy",
          readCacheControl: (headers) =>
            headers.get("X-Example-Edge-Policy") === "allow"
              ? "public, s-maxage=60"
              : headers.get("X-Example-Edge-Policy") === "extend"
                ? "public, s-maxage=300"
                : headers.get("X-Example-Edge-Policy") === "deny"
                  ? "no-store"
                  : headers.get("Cache-Control"),
          ...(namesHeader
            ? {
                readCacheControlHeaderName: (headers: Headers) =>
                  readEdgePolicy(headers) ??
                  (headers.has("Cache-Control") ? "Cache-Control" : null),
              }
            : {}),
          hasExplicitNonCacheablePolicy: (headers) =>
            headers.get("X-Example-Edge-Policy") === "deny",
        },
        async get() {
          return null;
        },
        async set() {},
        buildResponseHeaders({ cacheControl }) {
          return cacheControl.includes("no-store")
            ? { "Cache-Control": "no-store", "X-Example-Edge-Policy": null }
            : { "Cache-Control": "max-age=0", "X-Example-Edge-Policy": "allow" };
        },
        async revalidateTag() {},
      };
      setCdnCacheAdapter(adapter);
      try {
        const context = createWorkerCacheabilityAdmissionContext(
          { waitUntil() {} },
          request,
          null,
          "build-a",
          true,
          "verbatim",
        );
        const state = cacheabilityState(context);
        state.route = { kind: "app-page", pattern: "/page" };
        state.outcome = { cacheable: true, cacheControl: "s-maxage=60" };
        const rendererHeaders = new Headers();
        await runWithExecutionContext(context, () =>
          applyCdnResponseHeaders(rendererHeaders, { cacheControl: "s-maxage=60" }),
        );
        state.frameworkResponseCachePolicy = new Headers(rendererHeaders);
        const rendered = new Response("static", { headers: rendererHeaders });
        const composed =
          path === "single-stage"
            ? await runWithExecutionContext(context, () =>
                finalizeAppRscResponse(rendered, request, {
                  basePath: "",
                  configHeaders: [{ source: "/page", headers: [{ key: header, value }] }],
                  i18nConfig: null,
                  requestContext: requestContextFromRequest(request),
                }),
              )
            : applyResponseStageCachePolicy(rendered, context, [[header, value]]);

        const response = await finalizeWorkerCacheabilityResponse(composed, context);

        expect(response.headers.get("X-Example-Edge-Policy")).toBe(admitted ? "allow" : null);
        expect(response.headers.get("Cache-Control")).toBe(admitted ? "max-age=0" : "no-store");
        await expect(response.text()).resolves.toBe("static");
      } finally {
        setCdnCacheAdapter(new DefaultCdnCacheAdapter());
      }
    },
  );

  it.each(["single-stage", "response-stage"] as const)(
    "preserves a whitespace-padded browser policy without granting a searchParams proof (%s)",
    async (path) => {
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        request,
        null,
        "build-a",
        true,
        "verbatim",
      );
      const state = cacheabilityState(context);
      state.route = { kind: "app-page", pattern: "/page" };
      const cacheControl = "s-maxage=60";
      state.outcome = { cacheable: true, cacheControl };
      state.frameworkResponseCachePolicy = new Headers({ "Cache-Control": cacheControl });
      const rendered = new Response("static", { headers: { "Cache-Control": cacheControl } });
      // Headers.set trims the padding, so the response carries config's value.
      const value = `  ${cacheControl}\t`;
      const composed =
        path === "single-stage"
          ? await runWithExecutionContext(context, () =>
              finalizeAppRscResponse(rendered, request, {
                basePath: "",
                configHeaders: [{ source: "/page", headers: [{ key: "Cache-Control", value }] }],
                i18nConfig: null,
                requestContext: requestContextFromRequest(request),
              }),
            )
          : applyResponseStageCachePolicy(rendered, context, [["Cache-Control", value]]);

      const response = await finalizeWorkerCacheabilityResponse(composed, context);

      expect(response.headers.get("Cache-Control")).toBe(cacheControl);
      await expect(response.text()).resolves.toBe("static");
    },
  );

  it("checks every sibling render against the route-pattern classification", async () => {
    const route: CacheabilityManifestRoute = {
      kind: "app-page",
      pattern: "/posts/:slug",
      state: "runtime-check",
      staticPaths: { html: ["/posts/conditional", "/posts/static"] },
    };
    const key = cacheabilityManifestRouteKey(route.kind, route.pattern);
    const raw = JSON.stringify({ buildId: "build-a", routes: { [key]: route }, version: 1 });

    const dynamicContext = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/posts/conditional", {
        headers: { Accept: "text/html" },
      }),
      raw,
      "build-a",
    );
    const dynamicState = cacheabilityState(dynamicContext);
    dynamicState.route = { kind: "app-page", pattern: route.pattern };
    dynamicState.outcome = { cacheable: false, dynamicUsage: true };
    const dynamicResponse = await finalizeWorkerCacheabilityResponse(
      new Response("private sibling"),
      dynamicContext,
    );
    expect(dynamicResponse.status).toBe(500);
    expect(dynamicResponse.headers.get("Cache-Control")).toContain("no-store");

    const staticContext = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/posts/static", { headers: { Accept: "text/html" } }),
      raw,
      "build-a",
    );
    const staticState = cacheabilityState(staticContext);
    staticState.route = { kind: "app-page", pattern: route.pattern };
    staticState.outcome = {
      cacheable: true,
      searchParamsUnread: true,
      cacheControl: "s-maxage=60",
    };
    const staticResponse = await finalizeWorkerCacheabilityResponse(
      new Response("public sibling"),
      staticContext,
    );
    expect(staticResponse.headers.get("Cache-Control")).toBe("s-maxage=60");

    const rscContext = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/posts/static?_rsc", {
        headers: { Accept: "text/x-component", RSC: "1" },
      }),
      raw,
      "build-a",
    );
    const rscState = cacheabilityState(rscContext);
    rscState.route = { kind: "app-page", pattern: route.pattern };
    rscState.outcome = { cacheable: true, searchParamsUnread: true, cacheControl: "s-maxage=60" };
    const rscResponse = await finalizeWorkerCacheabilityResponse(
      new Response("public RSC sibling"),
      rscContext,
    );
    expect(rscResponse.headers.get("Cache-Control")).toBe("s-maxage=60");
  });

  // Next.js buffers and stores a page only when its prerender manifest lists
  // the route (`isSSG`). On a Worker with both manifests, the prerender list
  // decides: a `runtime-check` path of a route it leaves out streams
  // unadmitted. Without the list, the cacheability manifest still admits it.
  it("lets the prerender list decide admission on a Worker with both manifests", async () => {
    const route: CacheabilityManifestRoute = {
      kind: "app-page",
      pattern: "/posts/:slug",
      state: "runtime-check",
    };
    const key = cacheabilityManifestRouteKey(route.kind, route.pattern);
    const raw = JSON.stringify({ buildId: "build-a", routes: { [key]: route }, version: 1 });
    const admit = async () => {
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        new Request("https://example.com/posts/hello", { headers: { Accept: "text/html" } }),
        raw,
        "build-a",
      );
      const state = cacheabilityState(context);
      state.route = { kind: "app-page", pattern: route.pattern };
      state.outcome = { cacheable: true, searchParamsUnread: true, cacheControl: "s-maxage=60" };
      const response = await finalizeWorkerCacheabilityResponse(new Response("rendered"), context);
      await expect(response.text()).resolves.toBe("rendered");
      return response.headers.get("Cache-Control");
    };

    try {
      expect(await admit()).toBe("s-maxage=60");

      setPrerenderedAppRoutePatterns(["/about"]);
      expect(await admit()).not.toBe("s-maxage=60");

      setPrerenderedAppRoutePatterns(["/posts/:slug"]);
      expect(await admit()).toBe("s-maxage=60");
    } finally {
      setPrerenderedAppRoutePatterns(null);
    }
  });

  it("renders a concrete dynamic path normally beside an exact static path", async () => {
    const route: CacheabilityManifestRoute = {
      kind: "app-page",
      pattern: "/posts/:slug",
      runtimePaths: ["/posts/conditionally-dynamic"],
      state: "runtime-check",
      staticPaths: { html: ["/posts/static"] },
    };
    const key = cacheabilityManifestRouteKey(route.kind, route.pattern);
    const raw = JSON.stringify({ buildId: "build-a", routes: { [key]: route }, version: 1 });
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/posts/conditionally-dynamic", {
        headers: { Accept: "text/html" },
      }),
      raw,
      "build-a",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: route.pattern };
    state.outcome = { cacheable: false, dynamicUsage: true };

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("private sibling"),
      context,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    await expect(response.text()).resolves.toBe("private sibling");
  });

  it("keeps a conditionally public exact path dynamic when the condition changes", async () => {
    const route: CacheabilityManifestRoute = {
      kind: "app-page",
      pattern: "/posts/:slug",
      runtimePaths: ["/posts/config-public"],
      state: "runtime-check",
    };
    const key = cacheabilityManifestRouteKey(route.kind, route.pattern);
    const raw = JSON.stringify({ buildId: "build-a", routes: { [key]: route }, version: 1 });
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/posts/config-public?preview=1", {
        headers: { Accept: "text/html" },
      }),
      raw,
      "build-a",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: route.pattern };
    state.outcome = { cacheable: false, dynamicUsage: true };

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("private preview"),
      context,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    await expect(response.text()).resolves.toBe("private preview");
  });

  it("keeps an unlisted fallback path private for a mixed pattern", async () => {
    const route: CacheabilityManifestRoute = {
      kind: "app-page",
      pattern: "/posts/:slug",
      runtimePaths: ["/posts/dynamic"],
      state: "runtime-check",
      staticPaths: { html: ["/posts/generated"] },
    };
    const key = cacheabilityManifestRouteKey(route.kind, route.pattern);
    const raw = JSON.stringify({ buildId: "build-a", routes: { [key]: route }, version: 1 });
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/posts/runtime-fallback", {
        headers: { Accept: "text/html" },
      }),
      raw,
      "build-a",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: route.pattern };
    state.outcome = { cacheable: true, searchParamsUnread: true, cacheControl: "s-maxage=60" };

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("runtime fallback"),
      context,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    await expect(response.text()).resolves.toBe("runtime fallback");
  });

  it("preserves static-to-dynamic errors for an all-static pattern fallback", async () => {
    const route: CacheabilityManifestRoute = {
      allowUnknown: true,
      kind: "app-page",
      unknownState: "static-candidate",
      pattern: "/posts/:slug",
      state: "runtime-check",
      staticPaths: { html: ["/posts/generated"] },
    };
    const key = cacheabilityManifestRouteKey(route.kind, route.pattern);
    const raw = JSON.stringify({ buildId: "build-a", routes: { [key]: route }, version: 1 });
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/posts/runtime-fallback", {
        headers: { Accept: "text/html" },
      }),
      raw,
      "build-a",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: route.pattern };
    state.outcome = { cacheable: false, dynamicUsage: true };

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("dynamic fallback"),
      context,
    );

    expect(response.status).toBe(500);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    await expect(response.text()).resolves.toContain("changed from static to dynamic");
  });

  const lateFinalPolicyCases: Array<{
    finalHeaders: Record<string, string>;
    initialPolicy: NonNullable<RouteCacheabilityState["frameworkResponseCachePolicy"]>;
    name: string;
    adapterPolicy?: true;
  }> = [
    {
      finalHeaders: { "Set-Cookie": "session=private; Path=/; HttpOnly" },
      initialPolicy: new Headers(),
      name: "Set-Cookie",
    },
    {
      finalHeaders: { "Cache-Control": "private, no-store" },
      initialPolicy: new Headers({ "Cache-Control": "public, s-maxage=60" }),
      name: "Cache-Control",
    },
    {
      finalHeaders: { "X-Example-Edge-Policy": "private, no-store" },
      initialPolicy: new Headers({ "X-Example-Edge-Policy": "public, s-maxage=60" }),
      name: "adapter-declared policy",
      adapterPolicy: true,
    },
  ];

  it.each(lateFinalPolicyCases)(
    "keeps a manifest-backed response private after late $name",
    async (testCase) => {
      const { raw } = staticManifestRoute();
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        request,
        raw,
        "build-a",
      );
      const state = cacheabilityState(context);
      state.route = { kind: "app-page", pattern: "/page" };
      state.frameworkResponseCachePolicy = testCase.initialPolicy;
      if (testCase.adapterPolicy) {
        setCdnCacheAdapter({
          buildResponseHeaders: ({ cacheControl }) => ({ "Cache-Control": cacheControl }),
          responsePolicy: {
            hasExplicitNonCacheablePolicy: (headers, baseline) => {
              const value = headers.get("X-Example-Edge-Policy");
              return (
                value !== baseline?.get("X-Example-Edge-Policy") && value === "private, no-store"
              );
            },
            isHeader: (name) => name.toLowerCase() === "x-example-edge-policy",
            readCacheControl: (headers) =>
              headers.get("X-Example-Edge-Policy") ?? headers.get("Cache-Control"),
          },
          ownsBackgroundRevalidation: false,
          async get() {
            return null;
          },
          async revalidateTag() {},
          async set() {},
        });
      }
      state.outcome = {
        cacheable: true,
        searchParamsUnread: true,
        cacheControl: "s-maxage=60, stale-while-revalidate=540",
      };

      const response = await finalizeWorkerCacheabilityResponse(
        new Response("late private response", { headers: testCase.finalHeaders }),
        context,
      );

      expect(state.finalResponseVetoReason).toBeUndefined();
      expect(response.headers.get("Cache-Control")).toContain(
        testCase.name === "Cache-Control" ? "s-maxage=60" : "no-store",
      );
      await expect(response.text()).resolves.toBe("late private response");
    },
  );

  // Adapted from cloudflare/vinext#3097 (@james-elicx). Next.js makes `io()`
  // dynamic under Cache Components and a no-op under legacy prerendering.
  // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/request/io.ts
  it("demotes post-certification io only with Cache Components enabled", async () => {
    const { io } = await import("../packages/vinext/src/shims/cache.js");
    const { setRouteCacheabilityCacheComponents } =
      await import("../packages/vinext/src/shims/cacheability-classification.js");
    const { raw } = staticManifestRoute();

    const render = async (cacheComponents: boolean) => {
      const context = createWorkerCacheabilityAdmissionContext(
        { waitUntil() {} },
        request,
        raw,
        "build-a",
      );
      const state = cacheabilityState(context);
      state.route = { kind: "app-page", pattern: "/page" };
      state.frameworkResponseCachePolicy = new Headers({ "cache-control": "no-store" });
      state.outcome = {
        cacheable: true,
        searchParamsUnread: true,
        cacheControl: "s-maxage=60, stale-while-revalidate=540",
      };

      await runWithExecutionContext(context, async () => {
        setRouteCacheabilityCacheComponents(cacheComponents);
        await io();
      });
      return finalizeWorkerCacheabilityResponse(
        new Response("conditional", { headers: { "Cache-Control": "no-store" } }),
        context,
      );
    };

    const cacheComponentsResponse = await render(true);
    expect(cacheComponentsResponse.headers.get("Cache-Control")).toContain("no-store");
    await expect(cacheComponentsResponse.text()).resolves.toBe("conditional");

    const legacyResponse = await render(false);
    expect(legacyResponse.headers.get("Cache-Control")).toContain("s-maxage=60");
    await expect(legacyResponse.text()).resolves.toBe("conditional");
  });

  it("does not add admission overhead for adapters that persist completed artifacts", () => {
    const base = { waitUntil() {} };
    expect(createWorkerCacheabilityAdmissionContext(base, request, null, "build-a", false)).toBe(
      base,
    );
  });

  it("fails closed for request identities absent from the embedded manifest", async () => {
    const base = { waitUntil() {} };
    const request = new Request("https://example.com/pages-route");
    const context = createWorkerCacheabilityAdmissionContext(
      base,
      request,
      JSON.stringify({ buildId: "build-a", routes: {}, version: 1 }),
      "build-a",
    );

    expect(context).not.toBe(base);
    const response = await finalizeWorkerCacheabilityResponse(
      new Response("pages", {
        headers: { "Cache-Control": "private, max-age=0, must-revalidate" },
      }),
      context,
    );

    expect(response.headers.get("Cache-Control")).toContain("no-store");
    await expect(response.text()).resolves.toBe("pages");
  });

  it("serves an unlisted App route normally while withholding CDN admission", async () => {
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      request,
      JSON.stringify({ buildId: "build-a", routes: {}, version: 1 }),
      "build-a",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: "/page" };
    state.outcome = { cacheable: true, searchParamsUnread: true, cacheControl: "s-maxage=60" };

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("still rendered"),
      context,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    await expect(response.text()).resolves.toBe("still rendered");
  });

  it("preserves a Pages SSR browser policy without changing its dynamic classification", async () => {
    // Ported from Next.js:
    // test/e2e/getserversideprops/test/index.test.ts
    const pagesRequest = new Request("https://example.com/pages-route", {
      headers: { Accept: "*/*" },
    });
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      pagesRequest,
      null,
      "build-a",
      true,
    );
    const state = cacheabilityState(context);
    state.route = { kind: "pages-page", pattern: "/pages-route" };
    state.outcome = { cacheable: false, dynamicUsage: true };

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("gssp", { headers: { "Cache-Control": "public, s-maxage=36" } }),
      context,
    );

    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=36");
    await expect(response.text()).resolves.toBe("gssp");
  });

  it("admits named Pages Vary fields for verbatim caches", async () => {
    const pagesRequest = new Request("https://example.com/pages-route", {
      headers: { Accept: "text/html" },
    });
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      pagesRequest,
      null,
      "build-a",
      true,
      "verbatim",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "pages-page", pattern: "/pages-route" };
    state.outcome = { cacheable: false, dynamicUsage: true };

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("localized", {
        headers: {
          "Cache-Control": "public, s-maxage=36",
          Vary: "Accept-Language",
        },
      }),
      context,
    );

    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=36");
    expect(response.headers.get("Vary")).toBe("Accept-Language");
  });

  it("keeps Pages Vary wildcard responses private for verbatim caches", async () => {
    const pagesRequest = new Request("https://example.com/pages-route", {
      headers: { Accept: "text/html" },
    });
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      pagesRequest,
      null,
      "build-a",
      true,
      "verbatim",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "pages-page", pattern: "/pages-route" };
    state.outcome = { cacheable: false, dynamicUsage: true };

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("wildcard", {
        headers: { "Cache-Control": "public, s-maxage=36", Vary: "*" },
      }),
      context,
    );

    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=36");
    expect(response.headers.get("Vary")).toBe("*");
  });

  it("keeps manifest-backed Pages responses with a late Set-Cookie private", async () => {
    const { raw } = staticPagesManifestRoute();
    const pagesRequest = new Request("https://example.com/pages-route", {
      headers: { Accept: "text/html" },
    });
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      pagesRequest,
      raw,
      "build-a",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "pages-page", pattern: "/pages-route" };
    state.outcome = {
      cacheable: true,
      cacheControl: "public, s-maxage=60, stale-while-revalidate=540",
    };
    const setCookie = "__prerender_bypass=; Max-Age=0; Path=/";

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("pages", { headers: { "Set-Cookie": setCookie } }),
      context,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.get("CDN-Cache-Control")).toBeNull();
    expect(response.headers.get("Cloudflare-CDN-Cache-Control")).toBeNull();
    expect(response.headers.get("Set-Cookie")).toBe(setCookie);
    await expect(response.text()).resolves.toBe("pages");
  });
});

describe("final-response veto recorded while the body streams", () => {
  /** A body whose second chunk records a final-response veto, as a late Suspense boundary would. */
  function streamingBodyWithLateVeto(context: object): ReadableStream<Uint8Array> {
    let step = 0;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (step === 0) {
          controller.enqueue(encoder.encode("<html>shell"));
        } else if (step === 1) {
          void runWithExecutionContext(context as never, () =>
            markRouteCacheabilityFinalResponseUncacheable("late Suspense boundary is private"),
          );
          controller.enqueue(encoder.encode("private content</html>"));
        } else {
          controller.close();
        }
        step++;
      },
    });
  }

  it("keeps an App page private", async () => {
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/page", { headers: { Accept: "text/html" } }),
      null,
      "build-a",
      true,
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: "/page" };
    state.outcome = {
      cacheable: true,
      searchParamsUnread: true,
      cacheControl: "s-maxage=60, stale-while-revalidate=540",
    };

    const response = await finalizeWorkerCacheabilityResponse(
      new Response(streamingBodyWithLateVeto(context), {
        headers: { "Content-Type": "text/html" },
      }),
      context,
    );

    expect(state.finalResponseVetoReason).toBe("late Suspense boundary is private");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.get("Cache-Control")).not.toContain("s-maxage");
    await expect(response.text()).resolves.toBe("<html>shellprivate content</html>");
  });

  it("keeps a certified static App page private instead of reporting static-to-dynamic", async () => {
    const { raw } = staticManifestRoute();
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/page", { headers: { Accept: "text/html" } }),
      raw,
      "build-a",
    );
    const state = cacheabilityState(context);
    state.route = { kind: "app-page", pattern: "/page" };
    state.outcome = { cacheable: false, dynamicUsage: true };

    const response = await finalizeWorkerCacheabilityResponse(
      new Response(streamingBodyWithLateVeto(context), {
        headers: { "Content-Type": "text/html" },
      }),
      context,
    );

    expect(state.finalResponseVetoReason).toBe("late Suspense boundary is private");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    await expect(response.text()).resolves.toBe("<html>shellprivate content</html>");
  });

  it.each(["pages-api", "app-route"] as const)("keeps a %s response private", async (kind) => {
    const adapter = new CloudflareCdnCacheAdapter();
    setCdnCacheAdapter(adapter);
    const context = createWorkerCacheabilityAdmissionContext(
      { waitUntil() {} },
      new Request("https://example.com/api/data", { headers: { Accept: "*/*" } }),
      null,
      "build-a",
      true,
    );
    const state = cacheabilityState(context);
    state.route = { kind, pattern: "/api/data" };
    state.explicitResponseCachePolicy = true;

    const response = await finalizeWorkerCacheabilityResponse(
      new Response(streamingBodyWithLateVeto(context), {
        headers: {
          "Cache-Control": "public, max-age=10",
          "Cloudflare-CDN-Cache-Control": "max-age=3600",
        },
      }),
      context,
    );

    expect(state.finalResponseVetoReason).toBe("late Suspense boundary is private");
    expect(adapter.responsePolicy.readCacheControl(response.headers)).toContain("no-store");
    await expect(response.text()).resolves.toBe("<html>shellprivate content</html>");
  });
});

describe("cacheability probe finalization", () => {
  function contextWith(state: RouteCacheabilityState) {
    return {
      [CACHEABILITY_REQUEST_STATE]: state,
      waitUntil() {},
    };
  }

  it.each(["app-page", "pages-page"] as const)(
    "classifies named Vary fields as static for verbatim %s probes",
    async (kind) => {
      const state: RouteCacheabilityState = {
        captureDeadlineAt: Date.now() + 1_000,
        mode: "probe",
        outcome: { cacheable: true, cacheControl: "public, s-maxage=60" },
        responseVary: "verbatim",
        route: { kind, pattern: "/page" },
      };
      const response = await finalizeWorkerCacheabilityResponse(
        new Response("variant", { headers: { Vary: "Accept-Language" } }),
        contextWith(state),
      );

      await expect(response.json()).resolves.toMatchObject({
        kind,
        state: "static-candidate",
      });
    },
  );

  it.each(["app-page", "pages-page"] as const)(
    "classifies Vary wildcard %s probes as dynamic",
    async (kind) => {
      const state: RouteCacheabilityState = {
        captureDeadlineAt: Date.now() + 1_000,
        mode: "probe",
        outcome: { cacheable: true, cacheControl: "public, s-maxage=60" },
        responseVary: "verbatim",
        route: { kind, pattern: "/page" },
      };
      const response = await finalizeWorkerCacheabilityResponse(
        new Response("wildcard", { headers: { Vary: "*" } }),
        contextWith(state),
      );

      await expect(response.json()).resolves.toMatchObject({
        kind,
        reason: "response uses Vary: *",
        state: "dynamic",
      });
    },
  );

  it("reports whether the renderer itself produced the public cache policy", async () => {
    const staticState: RouteCacheabilityState = {
      captureDeadlineAt: Date.now() + 1_000,
      mode: "probe",
      outcome: { cacheable: true, cacheControl: "s-maxage=60" },
      route: { kind: "app-page", pattern: "/posts/:slug" },
    };
    const staticResponse = await finalizeWorkerCacheabilityResponse(
      new Response("static"),
      contextWith(staticState),
    );
    await expect(staticResponse.json()).resolves.toMatchObject({ rendererStatic: true });

    const configuredState: RouteCacheabilityState = {
      captureDeadlineAt: Date.now() + 1_000,
      explicitConfigCachePolicy: true,
      frameworkResponseCachePolicy: new Headers({ "Cache-Control": "no-store" }),
      mode: "probe",
      outcome: { cacheable: false, dynamicUsage: true },
      route: { kind: "app-page", pattern: "/posts/:slug" },
    };
    const configuredResponse = await finalizeWorkerCacheabilityResponse(
      new Response("configured", { headers: { "Cache-Control": "s-maxage=60" } }),
      contextWith(configuredState),
    );
    await expect(configuredResponse.json()).resolves.toMatchObject({
      rendererStatic: false,
      state: "dynamic",
    });
  });

  it("reports dynamic usage and an applied next.config policy", async () => {
    const envelope = async (state: Omit<RouteCacheabilityState, "captureDeadlineAt" | "mode">) =>
      (await finalizeWorkerCacheabilityResponse(
        new Response("body", { headers: { "Cache-Control": "s-maxage=60" } }),
        contextWith({ captureDeadlineAt: Date.now() + 1_000, mode: "probe", ...state }),
      ).then((response) => response.json())) as Record<string, unknown>;
    const route = { kind: "app-page" as const, pattern: "/posts/:slug" };

    const staticEnvelope = await envelope({
      outcome: { cacheable: true, cacheControl: "s-maxage=60" },
      route,
    });
    expect(staticEnvelope).toMatchObject({ rendererStatic: true, state: "static-candidate" });
    expect(staticEnvelope).not.toHaveProperty("dynamicUsage");
    expect(staticEnvelope).not.toHaveProperty("explicitConfigCachePolicy");

    await expect(
      envelope({
        explicitConfigCachePolicy: true,
        frameworkResponseCachePolicy: new Headers({ "Cache-Control": "no-store" }),
        outcome: { cacheable: false, dynamicUsage: true },
        route,
      }),
    ).resolves.toMatchObject({
      dynamicUsage: true,
      explicitConfigCachePolicy: true,
      rendererStatic: false,
      state: "dynamic",
    });

    const outcome = {
      cacheable: false,
      dynamicUsage: true,
      reason: '"use cache: private" requires request-time execution',
    };
    await expect(
      envelope({ outcome, probeBailout: { kind: "private-cache", outcome }, route }),
    ).resolves.toMatchObject({ dynamicUsage: true, state: "dynamic" });

    await expect(
      envelope({ patternDynamicReason: 'dynamic = "force-dynamic"', route }),
    ).resolves.toMatchObject({ dynamicUsage: true, scope: "pattern", state: "dynamic" });
  });

  it("does not let ordinary dynamic usage hide a route 500", async () => {
    const state: RouteCacheabilityState = {
      captureDeadlineAt: Date.now() + 1_000,
      mode: "probe",
      outcome: { cacheable: false, dynamicUsage: true },
      route: { kind: "app-page", pattern: "/broken" },
    };

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("broken", { status: 500 }),
      contextWith(state),
    );

    await expect(response.json()).resolves.toMatchObject({
      reason: "route returned HTTP 500",
      state: "probe-failed",
      status: 500,
    });
  });

  it("recognizes only the dedicated private-cache suspension bailout", async () => {
    const outcome = {
      cacheable: false,
      dynamicUsage: true,
      reason: '"use cache: private" requires request-time execution',
    };
    const state: RouteCacheabilityState = {
      captureDeadlineAt: Date.now() + 1_000,
      mode: "probe",
      outcome,
      probeBailout: { kind: "private-cache", outcome },
      route: { kind: "app-page", pattern: "/private" },
    };

    const response = await finalizeWorkerCacheabilityResponse(
      new Response("discarded render", { status: 500 }),
      contextWith(state),
    );

    await expect(response.json()).resolves.toMatchObject({
      reason: outcome.reason,
      state: "dynamic",
      status: 500,
    });
  });

  it("preserves build identity on Route Handler probe envelopes", async () => {
    const previousBuildId = process.env.__VINEXT_BUILD_ID;
    process.env.__VINEXT_BUILD_ID = "build-a";
    setCdnCacheAdapter(new CloudflareCdnCacheAdapter());
    try {
      const state: RouteCacheabilityState = {
        captureDeadlineAt: Date.now() + 1_000,
        mode: "probe",
        responseVary: "verbatim",
        route: { kind: "app-route", pattern: "/api/data" },
      };

      const response = await finalizeWorkerCacheabilityResponse(
        new Response("static", {
          headers: { "Cache-Control": "public, s-maxage=60", Vary: "User-Agent" },
        }),
        contextWith(state),
      );

      expect(response.headers.get("X-Vinext-Build-Id")).toBe("build-a");
      await expect(response.json()).resolves.toMatchObject({
        kind: "app-route",
        state: "dynamic",
      });
    } finally {
      setCdnCacheAdapter(new DefaultCdnCacheAdapter());
      if (previousBuildId === undefined) delete process.env.__VINEXT_BUILD_ID;
      else process.env.__VINEXT_BUILD_ID = previousBuildId;
    }
  });

  it("keeps Route Handler probes that set cookies private", async () => {
    const state: RouteCacheabilityState = {
      captureDeadlineAt: Date.now() + 1_000,
      mode: "probe",
      route: { kind: "app-route", pattern: "/api/data" },
    };
    const response = await finalizeWorkerCacheabilityResponse(
      new Response("unsafe", {
        headers: {
          "Cache-Control": "public, s-maxage=60",
          "Set-Cookie": "session=private; Path=/",
        },
      }),
      contextWith(state),
    );

    await expect(response.json()).resolves.toMatchObject({
      kind: "app-route",
      reason: "response sets a cookie",
      state: "dynamic",
    });
  });

  it("keeps custom Route Handler Vary private for caches without header variants", async () => {
    const state: RouteCacheabilityState = {
      captureDeadlineAt: Date.now() + 1_000,
      mode: "probe",
      route: { kind: "app-route", pattern: "/api/data" },
    };
    const response = await finalizeWorkerCacheabilityResponse(
      new Response("unsafe", {
        headers: { "Cache-Control": "public, s-maxage=60", Vary: "User-Agent" },
      }),
      contextWith(state),
    );

    await expect(response.json()).resolves.toMatchObject({
      kind: "app-route",
      reason: "response cache does not support custom Vary fields",
      state: "dynamic",
    });
  });

  it("classifies Vary wildcard Route Handlers as dynamic for verbatim caches", async () => {
    const state: RouteCacheabilityState = {
      captureDeadlineAt: Date.now() + 1_000,
      mode: "probe",
      responseVary: "verbatim",
      route: { kind: "app-route", pattern: "/api/data" },
    };
    const response = await finalizeWorkerCacheabilityResponse(
      new Response("wildcard", {
        headers: { "Cache-Control": "public, s-maxage=60", Vary: "*" },
      }),
      contextWith(state),
    );

    await expect(response.json()).resolves.toMatchObject({
      kind: "app-route",
      reason: "response uses Vary: *",
      state: "dynamic",
    });
  });
});
