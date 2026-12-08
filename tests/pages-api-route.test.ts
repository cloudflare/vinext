import { AsyncLocalStorage } from "node:async_hooks";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  handlePagesApiRoute,
  type PagesApiRouteMatch,
} from "../packages/vinext/src/server/pages-api-route.js";
import {
  isVinextStreamedApiResponse,
  type PagesApiReqResResponse,
} from "../packages/vinext/src/server/pages-node-compat.js";
import {
  getRequestExecutionContext,
  runWithExecutionContext,
} from "../packages/vinext/src/shims/request-context.js";
import { cookies, headersContextFromRequest } from "../packages/vinext/src/shims/headers.js";
import {
  createRequestContext,
  runWithRequestContext,
} from "../packages/vinext/src/shims/unified-request-context.js";
import { cacheForRequest } from "../packages/vinext/src/shims/cache-for-request.js";
import { CACHEABILITY_REQUEST_STATE } from "../packages/vinext/src/shims/cacheability-classification.js";
import { registerFrameworkTracingIntegration } from "../packages/vinext/src/server/tracer.js";
import type {
  FrameworkTracingBackendSpan,
  ResolvedFrameworkSpanDescriptor,
} from "../packages/vinext/src/server/framework-tracer.js";

const recordedApiHandlerErrors: unknown[] = [];
let recordedApiHandlerErrorStatus = false;
let captureApiHandlerErrors = false;
registerFrameworkTracingIntegration({
  id: "pages-api-route-error-status-test",
  enterSpan<T>(
    descriptor: ResolvedFrameworkSpanDescriptor,
    callback: (span: FrameworkTracingBackendSpan) => T,
  ): T {
    if (!captureApiHandlerErrors || descriptor.type !== "Node.runHandler") {
      return callback({ setAttribute() {} });
    }
    return callback({
      recordException(error) {
        recordedApiHandlerErrors.push(error);
      },
      setAttribute() {},
      setErrorStatus() {
        recordedApiHandlerErrorStatus = true;
      },
    });
  },
});

type PagesApiRouteModule = NonNullable<PagesApiRouteMatch["route"]["module"]>;

function createMatch(
  handler: PagesApiRouteModule["default"],
  params: Record<string, string | string[]> = {},
  moduleConfig?: PagesApiRouteModule["config"],
): PagesApiRouteMatch {
  return {
    params,
    route: {
      pattern: "/api/test",
      module: {
        config: moduleConfig,
        default: handler,
      },
    },
  };
}

describe("pages api route", () => {
  describe("lazy API route modules", () => {
    function createLazyMatch(loadModule: () => Promise<PagesApiRouteModule>): PagesApiRouteMatch {
      return { params: {}, route: { pattern: "/api/lazy", module: null, loadModule } };
    }

    it("loads the module once for concurrent first requests, outside the request context", async () => {
      const contextsAtLoad: unknown[] = [];
      let releaseLoad!: () => void;
      const loadStarted = new Promise<void>((resolve) => {
        releaseLoad = resolve;
      });
      const loadModule = vi.fn(async (): Promise<PagesApiRouteModule> => {
        contextsAtLoad.push(getRequestExecutionContext());
        await loadStarted;
        return { default: (_req, res) => res.json({ ok: true }) };
      });
      const match = createLazyMatch(loadModule);
      const waitUntil = vi.fn();
      const ctx = { waitUntil, passThroughOnException() {} };
      const request = () =>
        handlePagesApiRoute({
          ctx,
          match,
          request: new Request("https://example.com/api/lazy"),
          url: "/api/lazy",
        });

      const responses = [request(), request()];
      await vi.waitFor(() => expect(loadModule).toHaveBeenCalled());
      // Before any handler runs, the only waitUntil registration is the shared
      // load, which keeps it alive past a cancelled first request on Workers.
      expect(waitUntil).toHaveBeenCalledTimes(1);
      releaseLoad();
      for (const response of await Promise.all(responses)) {
        expect(await response.json()).toEqual({ ok: true });
      }
      expect(await (await request()).json()).toEqual({ ok: true });

      expect(loadModule).toHaveBeenCalledTimes(1);
      expect(contextsAtLoad).toEqual([null]);
      expect(match.route.loading).toBeNull();
    });

    // Hybrid App/Pages dispatch can reach the loader inside the unified
    // request context, so module scope must not see that request's cookies.
    it("evaluates the module outside the unified request context", async () => {
      const request = new Request("https://example.com/api/lazy", {
        headers: { cookie: "session=victim-secret" },
      });
      const match = createLazyMatch(
        () => import("./fixtures/module-scope-request-capture.js") as Promise<PagesApiRouteModule>,
      );

      const liveCookie = await runWithRequestContext(
        createRequestContext({ headersContext: headersContextFromRequest(request) }),
        async () => {
          const live = (await cookies()).get("session")?.value;
          await handlePagesApiRoute({ match, request, url: "/api/lazy" });
          return live;
        },
      );

      expect(liveCookie).toBe("victim-secret");
      expect(
        (match.route.module as { moduleScopeCookieAccess?: string }).moduleScopeCookieAccess,
      ).toBe("rejected-no-request-context");
    });

    // An ES module that throws while evaluating stays errored, so the failed
    // load is kept and every request reports it instead of re-importing.
    it("reports a module that throws while loading on every request", async () => {
      const loadError = new Error("module evaluation failed");
      const loadModule = vi.fn<() => Promise<PagesApiRouteModule>>().mockRejectedValue(loadError);
      const match = createLazyMatch(loadModule);
      const reportRequestError = vi.fn();
      const request = () =>
        handlePagesApiRoute({
          initialResponseHeaders: new Headers({ "x-from-middleware": "present" }),
          match,
          reportRequestError,
          request: new Request("https://example.com/api/lazy"),
          url: "/api/lazy",
        });

      for (const response of [await request(), await request()]) {
        expect(response.status).toBe(500);
        expect(response.headers.get("x-from-middleware")).toBe("present");
      }
      expect(reportRequestError).toHaveBeenCalledTimes(2);
      expect(reportRequestError).toHaveBeenCalledWith(loadError, "/api/lazy");
      expect(loadModule).toHaveBeenCalledTimes(1);
    });
  });

  it("scopes cacheForRequest to the API request, like a page render", async () => {
    // A database client must not outlive its request on Workers (#537):
    // cacheForRequest gives one per request, shared by every call in it.
    let created = 0;
    const getClient = cacheForRequest(() => ({ id: ++created }));
    const handler = createMatch((_req, res) => {
      res.json({ same: getClient() === getClient(), id: getClient().id });
    });
    const request = () =>
      handlePagesApiRoute({
        match: handler,
        request: new Request("https://example.com/api/db"),
        url: "/api/db",
      }).then((response) => response.json());

    await expect(request()).resolves.toEqual({ same: true, id: 1 });
    await expect(request()).resolves.toEqual({ same: true, id: 2 });
  });

  it("lets a handler override response headers installed before user code", async () => {
    const response = await handlePagesApiRoute({
      initialResponseHeaders: new Headers({
        "Cache-Control": "public, s-maxage=60",
        Vary: "x-visitor",
        "x-config-variant": "preview",
        "x-from-middleware": "present",
      }),
      match: createMatch((_req, res) => {
        expect(res.getHeader("x-config-variant")).toBe("preview");
        expect(res.getHeader("x-from-middleware")).toBe("present");
        res.setHeader("Cache-Control", "private, no-store");
        res.json({ ok: true });
      }),
      request: new Request("https://example.com/api/policy"),
      url: "/api/policy",
    });

    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Vary")).toBe("x-visitor");
    expect(response.headers.get("x-config-variant")).toBe("preview");
    expect(response.headers.get("x-from-middleware")).toBe("present");
  });

  it("exposes all staged cookies to Node API handlers without collapsing them", async () => {
    const initialResponseHeaders = new Headers();
    initialResponseHeaders.append("Set-Cookie", "middleware=one; Path=/");
    initialResponseHeaders.append(
      "Set-Cookie",
      "config=two; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/",
    );

    const response = await handlePagesApiRoute({
      initialResponseHeaders,
      match: createMatch((_req, res) => {
        expect(res.getHeader("Set-Cookie")).toEqual(initialResponseHeaders.getSetCookie());
        res.end("ok");
      }),
      request: new Request("https://example.com/api/cookies"),
      url: "/api/cookies",
    });

    expect(response.headers.getSetCookie()).toEqual(initialResponseHeaders.getSetCookie());
  });

  // Ported from Next.js: packages/next/src/server/lib/router-server.ts writes
  // middleware response headers onto `res` before the API handler runs, and
  // packages/next/src/server/lib/patch-set-header.ts keeps middleware cookies.
  it("installs middleware headers before a Node handler so its setHeader() wins", async () => {
    const middlewareResponseHeaders = new Headers({
      "Cache-Control": "private, max-age=7",
      "Proxy-Authenticate": 'Basic realm="middleware"',
      "WWW-Authenticate": 'Basic realm="middleware"',
    });
    middlewareResponseHeaders.append("Set-Cookie", "middleware=1; Path=/");

    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        expect(res.getHeader("Cache-Control")).toBe("private, max-age=7");
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("WWW-Authenticate", 'Bearer realm="handler"');
        res.setHeader("Set-Cookie", ["handler=1; Path=/", "middleware=1; Path=/"]);
        res.status(401).end("no");
      }),
      middlewareResponseHeaders,
      request: new Request("https://example.com/api/auth"),
      url: "/api/auth",
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("WWW-Authenticate")).toBe('Bearer realm="handler"');
    expect(response.headers.get("Proxy-Authenticate")).toBe('Basic realm="middleware"');
    expect(response.headers.getSetCookie()).toEqual(["middleware=1; Path=/", "handler=1; Path=/"]);
  });

  it("lets a Node handler pass middleware cookies back without duplicating them", async () => {
    const middlewareResponseHeaders = new Headers();
    middlewareResponseHeaders.append("Set-Cookie", "middleware=1; Path=/");

    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        const existing = res.getHeader("Set-Cookie");
        res.setHeader("Set-Cookie", Array.isArray(existing) ? existing : []);
        res.end("ok");
      }),
      middlewareResponseHeaders,
      request: new Request("https://example.com/api/cookies"),
      url: "/api/cookies",
    });

    expect(response.headers.getSetCookie()).toEqual(["middleware=1; Path=/"]);
  });

  it.each([
    { name: "re-sets middleware's own value", resets: true },
    { name: "leaves middleware's value alone", resets: false },
  ])("records an explicit policy only when a Node handler $name", async ({ resets }) => {
    const state: { explicitResponseCachePolicy?: boolean } = {};
    const ctx = { waitUntil() {} };
    Reflect.set(ctx, CACHEABILITY_REQUEST_STATE, state);

    const response = await handlePagesApiRoute({
      ctx,
      match: createMatch((_req, res) => {
        if (resets) res.setHeader("Cache-Control", "public, s-maxage=60");
        res.end("ok");
      }),
      middlewareResponseHeaders: new Headers({ "Cache-Control": "public, s-maxage=60" }),
      request: new Request("https://example.com/api/policy"),
      url: "/api/policy",
    });

    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=60");
    expect(state.explicitResponseCachePolicy === true).toBe(resets);
  });

  it("installs middleware cookies ahead of expired preview cookies", async () => {
    const middlewareResponseHeaders = new Headers();
    middlewareResponseHeaders.append("Set-Cookie", "middleware=1; Path=/");

    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        res.end("ok");
      }),
      middlewareResponseHeaders,
      request: new Request("https://example.com/api/preview", {
        headers: { cookie: "__prerender_bypass=stale" },
      }),
      url: "/api/preview",
    });

    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(3);
    expect(cookies[0]).toBe("middleware=1; Path=/");
    expect(cookies[1]).toMatch(/^__prerender_bypass=;/);
    expect(cookies[2]).toMatch(/^__next_preview_data=;/);
  });

  // Ported from Next.js: packages/next/src/server/next-server.ts
  // runEdgeFunction() appends each edge response header onto the Node response
  // that already holds next.config and middleware headers.
  it("appends an edge handler's headers after next.config and middleware headers", async () => {
    const middlewareResponseHeaders = new Headers({
      "Cache-Control": "private, max-age=7",
      "Proxy-Authenticate": 'Basic realm="middleware"',
      "WWW-Authenticate": 'Basic realm="middleware"',
      "x-custom": "middleware",
    });
    middlewareResponseHeaders.append("Set-Cookie", "middleware=1; Path=/");
    const initialResponseHeaders = new Headers({ "x-config": "config", "x-custom": "config" });

    const response = await handlePagesApiRoute({
      initialResponseHeaders,
      match: createMatch(
        () => {
          const headers = new Headers({
            "Cache-Control": "no-store",
            "WWW-Authenticate": 'Bearer realm="handler"',
            "x-custom": "handler",
            "x-edge": "1",
          });
          headers.append("Set-Cookie", "handler=1; Path=/");
          return new Response("edge", { headers, status: 401 });
        },
        {},
        { runtime: "edge" },
      ),
      middlewareResponseHeaders,
      request: new Request("https://example.com/api/edge"),
      url: "/api/edge",
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("Cache-Control")).toBe("private, max-age=7, no-store");
    expect(response.headers.get("WWW-Authenticate")).toBe(
      'Basic realm="middleware", Bearer realm="handler"',
    );
    expect(response.headers.get("Proxy-Authenticate")).toBe('Basic realm="middleware"');
    expect(response.headers.get("x-custom")).toBe("middleware, handler");
    expect(response.headers.get("x-config")).toBe("config");
    expect(response.headers.get("x-edge")).toBe("1");
    expect(response.headers.get("Content-Type")).toBe("text/plain;charset=UTF-8");
    expect(response.headers.getSetCookie()).toEqual(["middleware=1; Path=/", "handler=1; Path=/"]);
    await expect(response.text()).resolves.toBe("edge");
  });

  // Ported from Next.js: packages/next/src/server/base-http/node.ts
  // NodeNextResponse.appendHeader() only adds a value the header lacks.
  it("skips edge handler header values that middleware already set", async () => {
    const middlewareResponseHeaders = new Headers({ "x-custom": "same" });
    middlewareResponseHeaders.append("Set-Cookie", "middleware=1; Path=/");

    const response = await handlePagesApiRoute({
      match: createMatch(
        () => {
          const headers = new Headers({ "x-custom": "same" });
          headers.append("Set-Cookie", "middleware=1; Path=/");
          headers.append("Set-Cookie", "handler=1; Path=/");
          headers.append("Set-Cookie", "handler=1; Path=/");
          return new Response("edge", { headers });
        },
        {},
        { runtime: "edge" },
      ),
      middlewareResponseHeaders,
      request: new Request("https://example.com/api/edge"),
      url: "/api/edge",
    });

    expect(response.headers.get("x-custom")).toBe("same");
    expect(response.headers.getSetCookie()).toEqual(["middleware=1; Path=/", "handler=1; Path=/"]);
  });

  it("records an edge handler's policy even when middleware set the same value", async () => {
    const state: { explicitResponseCachePolicy?: boolean } = {};
    const ctx = { waitUntil() {} };
    Reflect.set(ctx, CACHEABILITY_REQUEST_STATE, state);

    const response = await handlePagesApiRoute({
      ctx,
      match: createMatch(
        () => new Response("edge", { headers: { "Cache-Control": "public, s-maxage=60" } }),
        {},
        { runtime: "edge" },
      ),
      middlewareResponseHeaders: new Headers({ "Cache-Control": "public, s-maxage=60" }),
      request: new Request("https://example.com/api/edge-policy"),
      url: "/api/edge-policy",
    });

    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=60");
    expect(state.explicitResponseCachePolicy).toBe(true);
  });

  it("does not expose process environment variables on the request", async () => {
    const previousValue = process.env.VINEXT_API_REQUEST_ENV_TEST;
    process.env.VINEXT_API_REQUEST_ENV_TEST = "secret";

    try {
      const response = await handlePagesApiRoute({
        match: createMatch((req, res) => {
          res.json({ hasEnv: Object.hasOwn(req, "env") });
        }),
        request: new Request("https://example.com/api/env"),
        url: "/api/env",
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ hasEnv: false });
    } finally {
      if (previousValue === undefined) {
        delete process.env.VINEXT_API_REQUEST_ENV_TEST;
      } else {
        process.env.VINEXT_API_REQUEST_ENV_TEST = previousValue;
      }
    }
  });

  it("merges dynamic params with duplicate query-string values", async () => {
    const response = await handlePagesApiRoute({
      match: createMatch(
        (req, res) => {
          res.json(req.query);
        },
        { id: "123" },
      ),
      request: new Request("https://example.com/api/users/123?tag=a&tag=b"),
      url: "/api/users/123?tag=a&tag=b",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      id: "123",
      tag: ["a", "b"],
    });
  });

  it("keeps dynamic params ahead of same-key query-string values", async () => {
    const response = await handlePagesApiRoute({
      match: createMatch(
        (req, res) => {
          res.json(req.query);
        },
        { id: "123" },
      ),
      request: new Request("https://example.com/api/users/123?id=evil&tag=a"),
      url: "/api/users/123?id=evil&tag=a",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      id: "123",
      tag: "a",
    });
  });

  it("returns 400 with an Invalid JSON statusText for malformed JSON bodies", async () => {
    const response = await handlePagesApiRoute({
      match: createMatch((req, res) => {
        res.json(req.body ?? null);
      }),
      request: new Request("https://example.com/api/parse", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"message":Invalid"}',
      }),
      url: "/api/parse",
    });

    expect(response.status).toBe(400);
    expect(response.statusText).toBe("Invalid JSON");
    await expect(response.text()).resolves.toBe("Invalid JSON");
  });

  it("preserves duplicate urlencoded keys and parses empty JSON bodies as {}", async () => {
    const parseHandler = (req: { body: unknown }, res: { json: (data: unknown) => void }) => {
      res.json(req.body ?? null);
    };

    const urlencodedResponse = await handlePagesApiRoute({
      match: createMatch(parseHandler),
      request: new Request("https://example.com/api/parse", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "tag=a&tag=b&tag=c",
      }),
      url: "/api/parse",
    });
    await expect(urlencodedResponse.json()).resolves.toEqual({ tag: ["a", "b", "c"] });

    const emptyJsonResponse = await handlePagesApiRoute({
      match: createMatch(parseHandler),
      request: new Request("https://example.com/api/parse", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "",
      }),
      url: "/api/parse",
    });
    await expect(emptyJsonResponse.json()).resolves.toEqual({});
  });

  it("sends Buffer payloads with octet-stream content-type and content-length", async () => {
    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        res.send(Buffer.from([1, 2, 3]));
      }),
      request: new Request("https://example.com/api/send-buffer"),
      url: "/api/send-buffer",
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-length")).toBe("3");
    expect(Buffer.from(await response.arrayBuffer()).equals(Buffer.from([1, 2, 3]))).toBe(true);
  });

  // Ported from Next.js: test/e2e/opentelemetry/instrumentation/opentelemetry.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/opentelemetry/instrumentation/opentelemetry.test.ts
  it.each([
    { edgeRuntime: "node" as const, marksHandlerSpanFailed: false },
    { edgeRuntime: "worker" as const, marksHandlerSpanFailed: true },
  ])(
    "reports thrown $edgeRuntime handler errors with runtime-specific span status",
    async ({ edgeRuntime, marksHandlerSpanFailed }) => {
      const reportRequestError = vi.fn();
      recordedApiHandlerErrors.length = 0;
      recordedApiHandlerErrorStatus = false;
      captureApiHandlerErrors = true;

      try {
        const response = await handlePagesApiRoute({
          edgeRuntime,
          match: createMatch(() => {
            throw new Error("boom");
          }),
          reportRequestError,
          request: new Request("https://example.com/api/fail"),
          url: "/api/fail",
        });

        expect(response.status).toBe(500);
        await expect(response.text()).resolves.toBe("Internal Server Error");
        expect(reportRequestError).toHaveBeenCalledWith(expect.any(Error), "/api/test");
        expect(recordedApiHandlerErrors).toHaveLength(marksHandlerSpanFailed ? 1 : 0);
        expect(recordedApiHandlerErrorStatus).toBe(marksHandlerSpanFailed);
      } finally {
        captureApiHandlerErrors = false;
      }
    },
  );

  // Ported from Next.js: packages/next/src/server/api-utils/node/api-resolver.ts
  // answers a thrown handler with sendError() on the same `res`.
  it("keeps the headers a thrown Node handler set on its 500", async () => {
    const middlewareResponseHeaders = new Headers({ "x-custom": "mw" });
    middlewareResponseHeaders.append("Set-Cookie", "mw=1; Path=/");

    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        res.setHeader("x-before", "1");
        res.setHeader("Set-Cookie", "h=1; Path=/");
        res.setHeader("Cache-Control", "no-store");
        throw new Error("boom");
      }),
      middlewareResponseHeaders,
      reportRequestError: vi.fn(),
      request: new Request("https://example.com/api/throw"),
      url: "/api/throw",
    });

    expect(response.status).toBe(500);
    expect(response.headers.get("x-before")).toBe("1");
    expect(response.headers.get("x-custom")).toBe("mw");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.getSetCookie()).toEqual(["mw=1; Path=/", "h=1; Path=/"]);
    expect(response.headers.has("Content-Type")).toBe(false);
    await expect(response.text()).resolves.toBe("Internal Server Error");
  });

  it.each([
    {
      name: "an async throw replaces the status but keeps the Content-Type",
      handler: async (res: PagesApiReqResResponse) => {
        res.setHeader("Content-Type", "application/json");
        res.statusCode = 418;
        await new Promise((resolve) => setTimeout(resolve, 1));
        throw new Error("boom");
      },
      status: 500,
      contentType: "application/json",
      body: "Internal Server Error",
    },
    {
      name: "a written head keeps its status",
      handler: (res: PagesApiReqResResponse) => {
        res.writeHead(202, { "x-before": "1" });
        throw new Error("boom");
      },
      status: 202,
      contentType: null,
      body: "Internal Server Error",
    },
    {
      name: "a started body gets the message appended",
      handler: async (res: PagesApiReqResResponse) => {
        res.status(201);
        res.write("partial;");
        await new Promise((resolve) => setTimeout(resolve, 1));
        throw new Error("boom");
      },
      status: 201,
      contentType: null,
      body: "partial;Internal Server Error",
    },
    {
      name: "an ended response is left alone",
      handler: (res: PagesApiReqResResponse) => {
        res.status(201).end("ok");
        throw new Error("boom");
      },
      status: 201,
      contentType: null,
      body: "ok",
    },
  ])("answers a thrown Node handler like sendError(): $name", async (testCase) => {
    const reportRequestError = vi.fn();
    const response = await handlePagesApiRoute({
      ctx: { waitUntil() {} },
      match: createMatch((_req, res) => testCase.handler(res)),
      reportRequestError,
      request: new Request("https://example.com/api/throw"),
      url: "/api/throw",
    });

    expect(response.status).toBe(testCase.status);
    expect(response.headers.get("Content-Type")).toBe(testCase.contentType);
    await expect(response.text()).resolves.toBe(testCase.body);
    await vi.waitFor(() =>
      expect(reportRequestError).toHaveBeenCalledWith(expect.any(Error), "/api/test"),
    );
  });

  it("returns 413 when the API body exceeds the default size limit", async () => {
    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        res.status(200).json({ ok: true });
      }),
      request: new Request("https://example.com/api/parse", {
        method: "POST",
        headers: {
          "content-length": String(2 * 1024 * 1024),
          "content-type": "application/json",
        },
        body: "{}",
      }),
      url: "/api/parse",
    });

    expect(response.status).toBe(413);
    await expect(response.text()).resolves.toBe("Request body too large");
  });

  it("returns 404 when match is null", async () => {
    const response = await handlePagesApiRoute({
      match: null,
      request: new Request("https://example.com/api/not-found"),
      url: "/api/not-found",
    });

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("404 - API route not found");
  });

  it("returns 500 when the route module has no default export", async () => {
    const response = await handlePagesApiRoute({
      match: {
        params: {},
        route: {
          pattern: "/api/no-export",
          module: {},
        },
      },
      request: new Request("https://example.com/api/no-export"),
      url: "/api/no-export",
    });

    expect(response.status).toBe(500);
    await expect(response.text()).resolves.toBe("API route does not export a default function");
  });

  it("res.redirect() uses 307 by default and 2-arg form uses the given status", async () => {
    let defaultReturnedResponse: unknown;
    let defaultHandlerResponse: unknown;
    const defaultRedirectResponse = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        defaultHandlerResponse = res;
        defaultReturnedResponse = res.redirect("/new-path");
      }),
      request: new Request("https://example.com/api/redir"),
      url: "/api/redir",
    });

    expect(defaultRedirectResponse.status).toBe(307);
    expect(defaultRedirectResponse.headers.get("location")).toBe("/new-path");
    expect(defaultRedirectResponse.headers.get("content-type")).toBeNull();
    await expect(defaultRedirectResponse.text()).resolves.toBe("/new-path");
    expect(defaultReturnedResponse).toBe(defaultHandlerResponse);

    let customReturnedResponse: unknown;
    let customHandlerResponse: unknown;
    const customRedirectResponse = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        customHandlerResponse = res;
        customReturnedResponse = res.redirect(301, "/permanent");
      }),
      request: new Request("https://example.com/api/redir"),
      url: "/api/redir",
    });

    expect(customRedirectResponse.status).toBe(301);
    expect(customRedirectResponse.headers.get("location")).toBe("/permanent");
    expect(customRedirectResponse.headers.get("content-type")).toBeNull();
    await expect(customRedirectResponse.text()).resolves.toBe("/permanent");
    expect(customReturnedResponse).toBe(customHandlerResponse);
  });

  it.each([
    [null, undefined],
    [307, undefined],
    [true, "/destination"],
  ])("res.redirect() rejects invalid arguments %#", async (statusOrUrl, url) => {
    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        res.redirect(statusOrUrl as string | number, url);
      }),
      request: new Request("https://example.com/api/redir"),
      url: "/api/redir",
    });

    expect(response.status).toBe(500);
    await expect(response.text()).resolves.toBe("Internal Server Error");
  });

  it("res.revalidate() uses the trusted origin instead of the request host", async () => {
    const originalFetch = globalThis.fetch;
    let capturedUrl: URL | undefined;
    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl =
        typeof input === "string"
          ? new URL(input)
          : input instanceof URL
            ? input
            : new URL(input.url);
      expect(input instanceof Request ? input.method : init?.method).toBe("HEAD");
      return new Response(null, { status: 200 });
    };

    try {
      const response = await handlePagesApiRoute({
        match: createMatch(async (_req, res) => {
          await res.revalidate("/fixed-page");
          res.json({ revalidated: true });
        }),
        request: new Request("http://127.0.0.1:9999/api/revalidate"),
        trustedRevalidateOrigin: "http://app.local:3000",
        url: "/api/revalidate",
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ revalidated: true });
      expect(capturedUrl?.href).toBe("http://app.local:3000/fixed-page");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("res.revalidate() never sends the credential to a Fetch request's Host origin", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    let revalidateError: unknown;

    try {
      const response = await handlePagesApiRoute({
        match: createMatch(async (_req, res) => {
          try {
            await res.revalidate("/fixed-page");
          } catch (error) {
            revalidateError = error;
          }
          res.end();
        }),
        // srvx and other Node fetch hosts derive request.url from Host.
        request: new Request("http://attacker.example/api/revalidate"),
        url: "/api/revalidate",
      });

      expect(response.status).toBe(200);
      expect(String(revalidateError)).toContain("no in-process dispatcher or server-owned origin");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("res.revalidate() addresses an in-process dispatch with the Fetch request origin", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const dispatchPagesRevalidate = vi.fn(
      async (_request: Request) => new Response(null, { status: 200 }),
    );

    try {
      const response = await runWithExecutionContext(
        { waitUntil() {}, dispatchPagesRevalidate },
        () =>
          handlePagesApiRoute({
            match: createMatch(async (_req, res) => {
              await res.revalidate("/fixed-page");
              res.json({ revalidated: true });
            }),
            request: new Request("http://app.local:3000/api/revalidate", {
              headers: { host: "127.0.0.1:9999" },
            }),
            url: "/api/revalidate",
          }),
      );

      expect(response.status).toBe(200);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(dispatchPagesRevalidate.mock.calls[0]?.[0].url).toBe(
        "http://app.local:3000/fixed-page",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("res.writeHead() lowercases header keys and joins array values", async () => {
    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        res.writeHead(200, { "X-Custom": "value", "X-Multi": ["a", "b"] });
        res.end();
      }),
      request: new Request("https://example.com/api/headers"),
      url: "/api/headers",
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("x-custom")).toBe("value");
    expect(response.headers.get("x-multi")).toBe("a, b");
  });

  it("res.writeHead() replaces previously set Set-Cookie headers (Node.js parity)", async () => {
    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        res.setHeader("Set-Cookie", "existing=1");
        res.writeHead(200, {
          "Set-Cookie": ["replacement=2", "replacement-extra=3"],
        });
        res.end();
      }),
      request: new Request("https://example.com/api/cookie"),
      url: "/api/cookie",
    });

    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual(["replacement=2", "replacement-extra=3"]);
  });

  it("res.setHeader and res.getHeader round-trip correctly", async () => {
    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        res.setHeader("x-foo", "bar");
        const val = res.getHeader("x-foo");
        res.json({ val });
      }),
      request: new Request("https://example.com/api/roundtrip"),
      url: "/api/roundtrip",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ val: "bar" });
  });

  it("res.setHeader replaces set-cookie on repeated calls (Node.js parity)", async () => {
    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        res.setHeader("set-cookie", "session=abc");
        res.setHeader("set-cookie", "session=xyz"); // should replace, not append
        res.end();
      }),
      request: new Request("https://example.com/api/cookie"),
      url: "/api/cookie",
    });

    expect(response.status).toBe(200);
    // Only one set-cookie header — the replacement
    const cookies = response.headers.getSetCookie();
    expect(cookies).toEqual(["session=xyz"]);
  });

  it("preserves Set-Cookie values when a caller mutates and resets the getHeader array", async () => {
    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        // Matches next-auth v4's setCookie helper:
        // https://github.com/nextauthjs/next-auth/blob/next-auth%404.24.13/packages/next-auth/src/next/utils.ts#L5-L15
        const appendCookie = (cookie: string) => {
          let cookies = res.getHeader("Set-Cookie") ?? [];
          if (!Array.isArray(cookies)) {
            cookies = [String(cookies)];
          }
          cookies.push(cookie);
          res.setHeader("Set-Cookie", cookies);
        };

        appendCookie("a=1; Path=/");
        appendCookie("b=2; Path=/");
        res.end();
      }),
      request: new Request("https://example.com/api/cookie"),
      url: "/api/cookie",
    });

    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
  });

  it("calls edge API route handlers with a Fetch Request and returns their Response", async () => {
    // Ported from Next.js: test/e2e/edge-async-local-storage/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/edge-async-local-storage/index.test.ts
    const response = await handlePagesApiRoute({
      match: createMatch(
        (request: Request) => {
          const id = request.headers.get("req-id");
          return Response.json({ id });
        },
        {},
        { runtime: "edge" },
      ),
      request: new Request("https://example.com/api/test", {
        headers: { "req-id": "req-42" },
      }),
      url: "/api/test",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ id: "req-42" });
  });

  it("preserves multiple cookies returned by a staged edge API handler", async () => {
    const initialResponseHeaders = new Headers();
    initialResponseHeaders.append("Set-Cookie", "middleware=one; Path=/");
    const response = await handlePagesApiRoute({
      initialResponseHeaders,
      match: createMatch(
        () => {
          const headers = new Headers();
          headers.append("Set-Cookie", "middleware=one; Path=/");
          headers.append("Set-Cookie", "handler=one; Path=/");
          headers.append(
            "Set-Cookie",
            "handler=two; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/",
          );
          return new Response("edge", { headers });
        },
        {},
        { runtime: "edge" },
      ),
      request: new Request("https://example.com/api/cookies"),
      url: "/api/cookies",
    });

    // As in Next.js, the handler's copy of the staged cookie is not repeated.
    expect(response.headers.getSetCookie()).toEqual([
      "middleware=one; Path=/",
      "handler=one; Path=/",
      "handler=two; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/",
    ]);
  });

  it("removes stale encoding headers after Node fetch decodes an edge API response", async () => {
    // Ported from Next.js: packages/next/src/server/web/sandbox/sandbox.ts
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/web/sandbox/sandbox.ts
    const body = "Example Domain";
    const compressedBody = gzipSync(body);
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, {
        "content-encoding": "gzip",
        "content-length": String(compressedBody.byteLength),
        "content-type": "text/plain",
      });
      res.end(compressedBody);
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));

    try {
      const address = upstream.address() as AddressInfo;
      const response = await handlePagesApiRoute({
        edgeRuntime: "node",
        match: createMatch(
          () => fetch(`http://127.0.0.1:${address.port}`),
          {},
          { runtime: "edge" },
        ),
        request: new Request("https://example.com/api/proxy"),
        url: "/api/proxy",
      });

      expect(response.headers.get("content-encoding")).toBeNull();
      expect(response.headers.get("content-length")).toBeNull();
      await expect(response.text()).resolves.toBe(body);
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        upstream.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it.each(["node", "worker"] as const)(
    "drops staged x-middleware-set-cookie from a %s pages API response",
    async (edgeRuntime) => {
      const response = await handlePagesApiRoute({
        edgeRuntime,
        initialResponseHeaders: new Headers([
          ["set-cookie", "mw=1; Path=/; HttpOnly"],
          ["x-middleware-set-cookie", "mw=1; Path=/; HttpOnly"],
          ["x-from-middleware", "1"],
        ]),
        match: createMatch(
          () => {
            const handlerResponse = new Response("ok", {
              headers: [
                ["set-cookie", "edge=1; Path=/"],
                ["x-middleware-set-cookie", "edge=1; Path=/"],
              ],
            });
            return handlerResponse;
          },
          {},
          { runtime: "edge" },
        ),
        request: new Request("https://example.com/api/cookies"),
        url: "/api/cookies",
      });

      expect(response.headers.get("x-middleware-set-cookie")).toBeNull();
      expect(response.headers.get("x-from-middleware")).toBe("1");
      expect(response.headers.getSetCookie()).toEqual(["mw=1; Path=/; HttpOnly", "edge=1; Path=/"]);
      await expect(response.text()).resolves.toBe("ok");
    },
  );

  it("drops staged x-middleware-set-cookie from a node pages API response", async () => {
    const response = await handlePagesApiRoute({
      initialResponseHeaders: new Headers([
        ["set-cookie", "mw=1; Path=/; HttpOnly"],
        ["x-middleware-set-cookie", "mw=1; Path=/; HttpOnly"],
        ["x-from-middleware", "1"],
      ]),
      match: createMatch((_req, res) => {
        expect(res.getHeader("x-middleware-set-cookie")).toBeUndefined();
        expect(res.getHeader("x-from-middleware")).toBe("1");
        expect(res.getHeader("set-cookie")).toEqual(["mw=1; Path=/; HttpOnly"]);
        res.setHeader("x-middleware-set-cookie", "handler=1; Path=/");
        res.end("ok");
      }),
      request: new Request("https://example.com/api/cookies"),
      url: "/api/cookies",
    });

    expect(response.headers.get("x-middleware-set-cookie")).toBeNull();
    expect(response.headers.get("x-from-middleware")).toBe("1");
    expect(response.headers.getSetCookie()).toEqual(["mw=1; Path=/; HttpOnly"]);
    await expect(response.text()).resolves.toBe("ok");
  });

  it("drops x-middleware-set-cookie from a proxied Worker edge API response", async () => {
    const upstream = http.createServer((_req, res) => {
      res.setHeader("set-cookie", "session=abc; Path=/; HttpOnly");
      res.setHeader("x-middleware-set-cookie", "session=abc; Path=/; HttpOnly");
      res.writeHead(201, "Created");
      res.end("proxied");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));

    try {
      const address = upstream.address() as AddressInfo;
      const response = await handlePagesApiRoute({
        edgeRuntime: "worker",
        match: createMatch(
          () => fetch(`http://127.0.0.1:${address.port}`),
          {},
          { runtime: "edge" },
        ),
        request: new Request("https://example.com/api/proxy"),
        url: "/api/proxy",
      });

      expect(response.status).toBe(201);
      expect(response.statusText).toBe("Created");
      expect(response.headers.getSetCookie()).toEqual(["session=abc; Path=/; HttpOnly"]);
      expect(response.headers.get("x-middleware-set-cookie")).toBeNull();
      await expect(response.text()).resolves.toBe("proxied");
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        upstream.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("preserves encoded edge API responses in the Worker runtime", async () => {
    const body = gzipSync("Example Domain");
    const response = await handlePagesApiRoute({
      edgeRuntime: "worker",
      match: createMatch(
        () =>
          new Response(body, {
            headers: {
              "content-encoding": "gzip",
              "content-length": String(body.byteLength),
              "content-type": "text/plain",
            },
          }),
        {},
        { runtime: "edge" },
      ),
      request: new Request("https://example.com/api/proxy"),
      url: "/api/proxy",
    });

    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(response.headers.get("content-length")).toBe(String(body.byteLength));
    expect(Buffer.from(await response.arrayBuffer())).toEqual(body);
  });

  it("passes a NextRequest with nextUrl.searchParams to edge API handlers", async () => {
    // Ported from Next.js: test/e2e/edge-pages-support/app/pages/api/hello.js
    // https://github.com/vercel/next.js/blob/canary/test/e2e/edge-pages-support/app/pages/api/hello.js
    // Next.js wraps the request in a NextRequest before invoking the user's
    // edge API handler, so handlers can use `req.nextUrl.searchParams`.
    const response = await handlePagesApiRoute({
      match: createMatch(
        (request: Request) => {
          const nextUrl = (request as Request & { nextUrl?: URL }).nextUrl;
          if (!nextUrl) {
            return new Response("missing nextUrl", { status: 500 });
          }
          return Response.json({
            hello: "world",
            query: Object.fromEntries(nextUrl.searchParams),
          });
        },
        {},
        { runtime: "edge" },
      ),
      request: new Request("https://example.com/api/hello?a=b"),
      url: "/api/hello?a=b",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      hello: "world",
      query: { a: "b" },
    });
  });

  it("passes the resolved query while preserving the original edge API pathname", async () => {
    // Ported from Next.js: test/e2e/middleware-general/test/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-general/test/index.test.ts
    //
    // Upstream middleware mutates request.nextUrl.searchParams and rewrites to
    // the same edge Pages API route. The handler's req.nextUrl must reflect the
    // resolved rewrite URL, not the original incoming Request URL.
    const response = await handlePagesApiRoute({
      match: createMatch(
        (request: Request) => {
          const nextUrl = (request as Request & { nextUrl?: URL }).nextUrl;
          if (!nextUrl) {
            return new Response("missing nextUrl", { status: 500 });
          }
          return Response.json({
            pathname: nextUrl.pathname,
            query: Object.fromEntries(nextUrl.searchParams),
          });
        },
        {},
        { runtime: "edge" },
      ),
      request: new Request("https://example.com/public-edge-path?a=b"),
      url: "/api/edge-search-params?a=b&foo=bar",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      pathname: "/public-edge-path",
      query: {
        a: "b",
        foo: "bar",
      },
    });
  });

  it("includes dynamic route params in edge API nextUrl.searchParams", async () => {
    // Ported from Next.js: test/e2e/edge-pages-support/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/edge-pages-support/index.test.ts
    const response = await handlePagesApiRoute({
      match: createMatch(
        (request: Request) => {
          const nextUrl = (request as Request & { nextUrl?: URL }).nextUrl;
          if (!nextUrl) {
            return new Response("missing nextUrl", { status: 500 });
          }
          return Response.json(Object.fromEntries(nextUrl.searchParams));
        },
        { id: "id-1" },
        { runtime: "edge" },
      ),
      request: new Request("https://example.com/api/id-1?a=b"),
      url: "/api/id-1?a=b",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      a: "b",
      id: "id-1",
    });
  });

  it("applies basePath and i18n config to edge API nextUrl", async () => {
    const response = await handlePagesApiRoute({
      match: createMatch(
        (request: Request) => {
          const nextUrl = (
            request as Request & {
              nextUrl?: { basePath: string; locale: string; pathname: string };
            }
          ).nextUrl;
          return Response.json({
            basePath: nextUrl?.basePath,
            locale: nextUrl?.locale,
            pathname: nextUrl?.pathname,
          });
        },
        {},
        { runtime: "edge" },
      ),
      nextConfig: {
        basePath: "/docs",
        i18n: { defaultLocale: "en", locales: ["en", "fr"] },
      },
      request: new Request("https://example.com/docs/fr/api/hello?a=b"),
      url: "/fr/api/hello?a=b",
    });

    await expect(response.json()).resolves.toMatchObject({
      basePath: "/docs",
      locale: "fr",
      pathname: "/api/hello",
    });
  });

  it("preserves edge API request properties when applying the resolved URL", async () => {
    const request = new Request("https://example.com/api/edge-search-params?a=b", {
      body: "payload",
      headers: { "x-test": "1" },
      method: "POST",
    });
    Object.defineProperty(request, "cf", {
      configurable: true,
      enumerable: true,
      value: { country: "US" },
    });
    const response = await handlePagesApiRoute({
      match: createMatch(
        async (request: Request) => {
          const nextUrl = (request as Request & { nextUrl?: URL }).nextUrl;
          if (!nextUrl) {
            return new Response("missing nextUrl", { status: 500 });
          }
          return Response.json({
            body: await request.text(),
            header: request.headers.get("x-test"),
            method: request.method,
            query: Object.fromEntries(nextUrl.searchParams),
            cf: Reflect.get(request, "cf"),
          });
        },
        {},
        { runtime: "edge" },
      ),
      request,
      url: "/api/edge-search-params?a=b&foo=bar",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      body: "payload",
      cf: { country: "US" },
      header: "1",
      method: "POST",
      query: {
        a: "b",
        foo: "bar",
      },
    });
  });

  it("recognises bare \"export const runtime = 'edge'\" as an edge API route", async () => {
    // Ported from Next.js: packages/next/src/build/analysis/get-page-static-info.ts
    // Both `export const runtime = "edge"` and `export const config = { runtime: "edge" }`
    // are valid ways to mark a Pages Router API route as edge. Next.js resolves
    // via `config.runtime ?? config.config?.runtime`.
    const response = await handlePagesApiRoute({
      match: {
        params: {},
        route: {
          pattern: "/api/edge-bare",
          module: {
            runtime: "edge",
            default: (request: Request) => Response.json({ ok: true, kind: typeof request }),
          } as unknown as PagesApiRouteModule,
        },
      },
      request: new Request("https://example.com/api/edge-bare"),
      url: "/api/edge-bare",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, kind: "object" });
  });

  it("preserves nested AsyncLocalStorage state across concurrent edge API requests", async () => {
    // Ported from Next.js: test/e2e/edge-async-local-storage/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/edge-async-local-storage/index.test.ts
    const topStorage = new AsyncLocalStorage<{ id: string }>();
    const ids = Array.from({ length: 100 }, (_, i) => `req-${i}`);

    const responses = await Promise.all(
      ids.map((id) =>
        handlePagesApiRoute({
          match: createMatch(
            (request: Request) => {
              const requestId = request.headers.get("req-id") ?? "";
              return topStorage.run({ id: requestId }, async () => {
                const nestedStorage = new AsyncLocalStorage<string>();
                const nested = await nestedStorage.run(`nested-${requestId}`, async () => {
                  await Promise.resolve();
                  return { nestedId: nestedStorage.getStore() };
                });

                await Promise.resolve();
                return Response.json({ ...nested, ...topStorage.getStore() });
              });
            },
            {},
            { runtime: "experimental-edge" },
          ),
          request: new Request("https://example.com/api/test", {
            headers: { "req-id": id },
          }),
          url: "/api/test",
        }),
      ),
    );

    for (const [index, response] of responses.entries()) {
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        id: ids[index],
        nestedId: `nested-${ids[index]}`,
      });
    }
  });

  it("auto-ends the response when a handler returns a non-stream value and does not call res.end()", async () => {
    // Regression: handlers that return a plain value (e.g. a number) and
    // forget to call res.end() must not hang the request. Auto-end is
    // gated on the "pipe" event only — return values do not defer it.
    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        res.status(202);
        return 42;
      }),
      request: new Request("https://example.com/api/non-stream-return"),
      url: "/api/non-stream-return",
    });

    expect(response.status).toBe(202);
    await expect(response.text()).resolves.toBe("");
  });

  it("auto-ends when a handler returns the response object without piping or sending", async () => {
    // Regression: chainable helpers like `return res.status(202)` return
    // `this` (the response object), but that does not mean streaming is
    // in progress. Only the "pipe" event should defer auto-ending.
    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => res.status(202)),
      request: new Request("https://example.com/api/return-res-status"),
      url: "/api/return-res-status",
    });

    expect(response.status).toBe(202);
    await expect(response.text()).resolves.toBe("");
  });

  it("streams multi-chunk res.write() / res.end() through a ReadableStream body", async () => {
    let headersSentAfterWrite = false;
    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        res.write("chunk-1");
        headersSentAfterWrite = res.headersSent;
        res.write("chunk-2");
        res.write("chunk-3");
        res.end();
      }),
      request: new Request("https://example.com/api/multi-chunk"),
      url: "/api/multi-chunk",
    });

    expect(response.status).toBe(200);
    expect(headersSentAfterWrite).toBe(true);
    await expect(response.text()).resolves.toBe("chunk-1chunk-2chunk-3");
  });

  it("does not accumulate chunks after the response body is cancelled", async () => {
    let resRef: any;

    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        resRef = res;
        res.write("first");
        // Keep the stream open so the test can cancel the body before the
        // Node side finishes.
      }),
      request: new Request("https://example.com/api/cancel"),
      url: "/api/cancel",
    });

    const reader = response.body!.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toBe("first");

    await reader.cancel();

    // After the Fetch body is cancelled, the Node-compatible writable must
    // reject further writes instead of silently buffering them.
    const writeErr = await new Promise<Error | null>((resolve) => {
      resRef.write("second", (err: Error | null) => resolve(err));
    });

    expect(writeErr).toBeInstanceOf(Error);
    expect(writeErr!.message).toMatch(/Cannot call write after a stream was destroyed/);
  });

  it("returns a 500 when the response stream is destroyed with an error before any body has been written", async () => {
    let finishReporting!: () => void;
    const reportingFinished = new Promise<void>((resolve) => {
      finishReporting = resolve;
    });
    const reportRequestError = vi.fn(() => reportingFinished);
    let responseSettled = false;

    const responsePromise = handlePagesApiRoute({
      match: createMatch(
        (_req, res) => {
          // Simulate a proxy handler where the upstream errors and the
          // handler forwards the error to the response stream before
          // anything is written. In this case the responsePromise should
          // reject and the normal 500 error path in handlePagesApiRoute
          // should surface.
          res.destroy(new Error("upstream exploded"));
          return res;
        },
        {},
        { api: { bodyParser: false } },
      ),
      reportRequestError,
      request: new Request("https://example.com/api/stream-error", {
        method: "POST",
        body: "some-body",
      }),
      url: "/api/stream-error",
    }).then((response) => {
      responseSettled = true;
      return response;
    });

    // Ported from Next.js: packages/next/src/server/api-utils/node/api-resolver.ts
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/api-utils/node/api-resolver.ts
    await vi.waitFor(() => expect(reportRequestError).toHaveBeenCalledOnce());
    expect(responseSettled).toBe(false);
    finishReporting();
    const response = await responsePromise;
    expect(response.status).toBe(500);
    await expect(response.text()).resolves.toBe("Internal Server Error");
    expect(reportRequestError).toHaveBeenCalledWith(expect.any(Error), "/api/test");
  });

  // Ported from Next.js: packages/next/src/server/api-utils/node/api-resolver.ts
  // reports a failed handler once, from its catch.
  it("reports a failed pipeline once when it destroys the response before writing", async () => {
    const reportRequestError = vi.fn();
    const failure = new Error("upstream failed");
    let handlerSettled = false;

    const response = await handlePagesApiRoute({
      ctx: { waitUntil() {} },
      match: createMatch(
        async (_req, res) => {
          const source = new Readable({
            read() {
              this.destroy(failure);
            },
          });
          try {
            await pipeline(source, res);
          } finally {
            handlerSettled = true;
          }
        },
        {},
        { api: { bodyParser: false } },
      ),
      reportRequestError,
      request: new Request("https://example.com/api/pipe-fail"),
      url: "/api/pipe-fail",
    });

    expect(response.status).toBe(500);
    await vi.waitFor(() => expect(handlerSettled).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reportRequestError).toHaveBeenCalledOnce();
    expect(reportRequestError).toHaveBeenCalledWith(failure, "/api/test");
  });

  // Ported from Next.js: packages/next/src/server/api-utils/node/api-resolver.ts
  // reports the handler's error from its catch, not the stream failure behind it.
  it("reports the handler's own error when it rethrows a failed pipeline as another error", async () => {
    const reportRequestError = vi.fn();
    const streamFailure = new Error("upstream failed");
    const handlerFailure = new Error("proxy failed");
    const waitUntilPromises: Promise<unknown>[] = [];

    const response = await handlePagesApiRoute({
      ctx: {
        waitUntil(promise) {
          waitUntilPromises.push(promise);
        },
      },
      match: createMatch(
        async (_req, res) => {
          const source = new Readable({
            read() {
              this.destroy(streamFailure);
            },
          });
          try {
            await pipeline(source, res);
          } catch {
            throw handlerFailure;
          }
        },
        {},
        { api: { bodyParser: false } },
      ),
      reportRequestError,
      request: new Request("https://example.com/api/pipe-rethrow"),
      url: "/api/pipe-rethrow",
    });

    expect(response.status).toBe(500);
    await Promise.all(waitUntilPromises);
    await vi.waitFor(() => expect(reportRequestError).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reportRequestError).toHaveBeenCalledOnce();
    expect(reportRequestError).toHaveBeenCalledWith(handlerFailure, "/api/test");
  });

  it("does not hold the 500 back for a handler still running after its response stream failed", async () => {
    const reportRequestError = vi.fn();
    let finishHandler!: () => void;
    const handlerFinished = new Promise<void>((resolve) => {
      finishHandler = resolve;
    });
    const streamFailure = new Error("upstream exploded");

    const response = await handlePagesApiRoute({
      match: createMatch(
        async (_req, res) => {
          res.destroy(streamFailure);
          await handlerFinished;
        },
        {},
        { api: { bodyParser: false } },
      ),
      reportRequestError,
      request: new Request("https://example.com/api/destroy-then-wait"),
      url: "/api/destroy-then-wait",
    });

    expect(response.status).toBe(500);
    expect(reportRequestError).not.toHaveBeenCalled();
    finishHandler();
    await vi.waitFor(() =>
      expect(reportRequestError).toHaveBeenCalledWith(streamFailure, "/api/test"),
    );
    expect(reportRequestError).toHaveBeenCalledOnce();
  });

  it("does not hang when the response stream is destroyed after partial output has started", async () => {
    // Regression: after the first write, the Fetch Response has already been
    // resolved. Destroying the Node-compatible res must error the body
    // ReadableStream so the consumer sees a failure instead of an open
    // stream that never terminates.
    const response = await handlePagesApiRoute({
      match: createMatch(
        (_req, res) => {
          res.write("partial");
          res.destroy(new Error("upstream exploded"));
          return res;
        },
        {},
        { api: { bodyParser: false } },
      ),
      request: new Request("https://example.com/api/stream-error-partial"),
      url: "/api/stream-error-partial",
    });

    expect(response.status).toBe(200);
    // The body stream should reject because it was destroyed mid-stream.
    await expect(response.text()).rejects.toThrow("upstream exploded");
  });

  it("does not hang when res.destroy() is called without an error before any body is written", async () => {
    // Regression: destroy() with no error before resolveOnce() must still
    // resolve the response promise so the request does not hang.
    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        res.destroy();
        return res;
      }),
      request: new Request("https://example.com/api/destroy-no-error"),
      url: "/api/destroy-no-error",
    });

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("");
  });

  it("settles the response only once when res.destroy() is called repeatedly", async () => {
    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        res.destroy();
        res.destroy(new Error("second destroy must be ignored"));
        return res;
      }),
      request: new Request("https://example.com/api/destroy-idempotent"),
      url: "/api/destroy-idempotent",
    });

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("");
  });

  it("does not auto-end when the handler pipes into res without returning it", async () => {
    const body = "raw-body-data";
    const response = await handlePagesApiRoute({
      match: createMatch(
        (req, res) => {
          // Handler pipes req through a transform into res, matching the
          // real-world pattern: a webhook handler forwarding the raw body
          // upstream without returning the pipe chain.
          req.pipe(new PassThrough()).pipe(res);
          // Note: does NOT return res — handler returns undefined.
        },
        {},
        { api: { bodyParser: false } },
      ),
      request: new Request("https://example.com/api/pipe-no-return", {
        method: "POST",
        body,
      }),
      url: "/api/pipe-no-return",
    });

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe(body);
  });

  it("pauses a piped source until the response body is consumed", async () => {
    // Availability: a fast source (e.g. a proxied upstream) piped into `res`
    // must pause when the client is not reading, instead of queueing the
    // entire stream in memory. The write callback is held while the body's
    // queue is full, so `write()` returns false and `pipe()` pauses the source.
    const totalChunks = 20;
    const chunk = Buffer.alloc(64 * 1024, "x");
    let produced = 0;
    const source = Readable.from(
      (function* () {
        for (let i = 0; i < totalChunks; i++) {
          produced++;
          yield chunk;
        }
      })(),
    );

    const response = await handlePagesApiRoute({
      match: createMatch(
        (_req, res) => {
          source.pipe(res);
        },
        {},
        { api: { bodyParser: false } },
      ),
      request: new Request("https://example.com/api/backpressure"),
      url: "/api/backpressure",
    });

    // Let the pipe run as far as it can while nothing reads the body.
    for (let i = 0; i < 10; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    // Without backpressure the source drains completely here even though no
    // consumer has read a single byte.
    expect(produced).toBeLessThan(totalChunks);

    const body = await response.arrayBuffer();
    expect(body.byteLength).toBe(totalChunks * chunk.length);
    expect(produced).toBe(totalChunks);
  });

  it("streams while an API handler awaits a backpressured pipeline", async () => {
    // Ported from Next.js's awaited Pages API pipeline pattern:
    // https://github.com/vercel/next.js/blob/canary/test/e2e/cancel-request/pages/api/node-api.ts
    // The Node socket consumes `res` concurrently with the handler. The Fetch
    // bridge must do the same or pipeline() waits for a pull that cannot begin
    // until handlePagesApiRoute() returns.
    const totalChunks = 20;
    const chunk = Buffer.alloc(64 * 1024, "x");
    let handlerSettled = false;

    const response = await handlePagesApiRoute({
      match: createMatch(async (_req, res) => {
        await pipeline(
          Readable.from(
            (function* () {
              for (let i = 0; i < totalChunks; i++) yield chunk;
            })(),
          ),
          res,
        );
        handlerSettled = true;
      }),
      request: new Request("https://example.com/api/awaited-pipeline"),
      url: "/api/awaited-pipeline",
    });

    expect(handlerSettled).toBe(false);
    const body = await response.arrayBuffer();
    expect(body.byteLength).toBe(totalChunks * chunk.length);
    await vi.waitFor(() => expect(handlerSettled).toBe(true));
  });

  it("streams while an API handler awaits drain", async () => {
    const totalChunks = 20;
    const chunk = Buffer.alloc(64 * 1024, "x");
    let handlerSettled = false;

    const response = await handlePagesApiRoute({
      match: createMatch(async (_req, res) => {
        for (let i = 0; i < totalChunks; i++) {
          if (!res.write(chunk)) await once(res, "drain");
        }
        res.end();
        handlerSettled = true;
      }),
      request: new Request("https://example.com/api/awaited-drain"),
      url: "/api/awaited-drain",
    });

    expect(handlerSettled).toBe(false);
    const body = await response.arrayBuffer();
    expect(body.byteLength).toBe(totalChunks * chunk.length);
    await vi.waitFor(() => expect(handlerSettled).toBe(true));
  });

  it("finishes a streaming response after its handler rejects with a parked write", async () => {
    let finishReporting!: () => void;
    const reportingFinished = new Promise<void>((resolve) => {
      finishReporting = resolve;
    });
    const reportRequestError = vi.fn(() => reportingFinished);
    const failure = new Error("handler failed after writing");
    let writeSettled = false;
    let writeError: Error | null | undefined;
    const waitUntilPromises: Promise<unknown>[] = [];

    const response = await handlePagesApiRoute({
      ctx: {
        waitUntil(promise) {
          waitUntilPromises.push(promise);
        },
      },
      match: createMatch(async (_req, res) => {
        res.write(Buffer.alloc(64 * 1024), (error: Error | null | undefined) => {
          writeSettled = true;
          writeError = error;
        });
        throw failure;
      }),
      reportRequestError,
      request: new Request("https://example.com/api/reject-after-write"),
      url: "/api/reject-after-write",
    });

    expect(response.status).toBe(200);
    const body = response.text();
    await vi.waitFor(() => {
      expect(writeSettled).toBe(true);
      expect(reportRequestError).toHaveBeenCalledWith(failure, "/api/test");
    });
    expect(writeError).toBeFalsy();
    expect(waitUntilPromises).toHaveLength(1);
    let lifecycleSettled = false;
    void waitUntilPromises[0].then(() => {
      lifecycleSettled = true;
    });
    await Promise.resolve();
    expect(lifecycleSettled).toBe(false);
    // Like Next.js sendError(), the error message ends the started body once
    // the error has been reported.
    finishReporting();
    await waitUntilPromises[0];
    expect(lifecycleSettled).toBe(true);
    await expect(body).resolves.toBe("\0".repeat(64 * 1024) + "Internal Server Error");
  });

  it("registers a handler that outlives its response unless the context opts out", async () => {
    async function respondThenFinish(ctx: {
      hostRuntime: "node";
      skipsPagesApiHandlerWaitUntil?: boolean;
    }) {
      let finishHandler!: () => void;
      const handlerFinished = new Promise<void>((resolve) => {
        finishHandler = resolve;
      });
      const waitUntilPromises: Promise<unknown>[] = [];
      const response = await handlePagesApiRoute({
        ctx: {
          ...ctx,
          waitUntil(promise) {
            waitUntilPromises.push(promise);
          },
        },
        match: createMatch(async (_req, res) => {
          res.end("done");
          await handlerFinished;
        }),
        request: new Request("https://example.com/api/cleanup"),
        url: "/api/cleanup",
      });
      expect(await response.text()).toBe("done");
      finishHandler();
      return waitUntilPromises;
    }

    // Nitro's Node presets run on Node but await waitUntil when they close.
    expect(await respondThenFinish({ hostRuntime: "node" })).toHaveLength(1);
    expect(
      await respondThenFinish({ hostRuntime: "node", skipsPagesApiHandlerWaitUntil: true }),
    ).toHaveLength(0);
  });

  it("passes cancellation errors to a parked write callback", async () => {
    const cancellation = new Error("client cancelled");
    let writeError: Error | null | undefined;

    const response = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        res.write(Buffer.alloc(64 * 1024), (error: Error | null | undefined) => {
          writeError = error;
        });
      }),
      request: new Request("https://example.com/api/cancel-parked-write"),
      url: "/api/cancel-parked-write",
    });

    await response.body!.cancel(cancellation);
    await vi.waitFor(() => expect(writeError).toBe(cancellation));
  });

  it("marks a response as streamed only while its handler is still writing", async () => {
    // Contract with Node adapters (prod-server): live streams must be
    // forwarded as streams, while complete bodies stay on the buffered path
    // that preserves Content-Length.
    const upstream = new PassThrough();
    upstream.write("data");
    const streamed = await handlePagesApiRoute({
      match: createMatch(
        (_req, res) => {
          // Proxy pattern: the upstream stays open past the handler's return.
          upstream.pipe(res);
        },
        {},
        { api: { bodyParser: false } },
      ),
      request: new Request("https://example.com/api/marker-streamed"),
      url: "/api/marker-streamed",
    });
    expect(isVinextStreamedApiResponse(streamed)).toBe(true);
    upstream.end("-more");
    await expect(streamed.text()).resolves.toBe("data-more");

    const buffered = await handlePagesApiRoute({
      match: createMatch((_req, res) => {
        res.json({ ok: true });
      }),
      request: new Request("https://example.com/api/marker-buffered"),
      url: "/api/marker-buffered",
    });
    expect(isVinextStreamedApiResponse(buffered)).toBe(false);
    await expect(buffered.json()).resolves.toEqual({ ok: true });
  });

  it("streams a piped request body through to the response", async () => {
    const body = "piped-body-content";
    const response = await handlePagesApiRoute({
      match: createMatch(
        (req, res) => {
          // Handler pipes req directly to res and returns the result,
          // matching the fixture pattern in the upstream PR.
          const result = req.pipe(new PassThrough()).pipe(res);
          return result;
        },
        {},
        { api: { bodyParser: false } },
      ),
      request: new Request("https://example.com/api/pipe-with-return", {
        method: "POST",
        body,
      }),
      url: "/api/pipe-with-return",
    });

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe(body);
  });

  it("exposes the raw body as a byte-mode stream of Buffer chunks", async () => {
    // Parity: Node `IncomingMessage` is a non-objectMode stream yielding
    // `Buffer`s. Handlers routinely call `chunk.toString("utf8")` per chunk
    // (webhook signature verification etc.) — on a raw Uint8Array that
    // comma-joins byte values instead of decoding.
    const body = "buffer-parity-body";
    let objectMode: boolean | undefined;
    let allBuffers = true;

    const response = await handlePagesApiRoute({
      match: createMatch(
        async (req, res) => {
          objectMode = req.readableObjectMode;
          let text = "";
          for await (const chunk of req) {
            allBuffers &&= Buffer.isBuffer(chunk);
            text += chunk.toString("utf8");
          }
          res.send(text);
        },
        {},
        { api: { bodyParser: false } },
      ),
      request: new Request("https://example.com/api/buffer-chunks", {
        method: "POST",
        body,
      }),
      url: "/api/buffer-chunks",
    });

    expect(response.status).toBe(200);
    expect(objectMode).toBe(false);
    expect(allBuffers).toBe(true);
    await expect(response.text()).resolves.toBe(body);
  });

  it("does not auto-end when config.api.externalResolver is true and the handler responds late", async () => {
    // Parity: Next.js never auto-ends a response — `externalResolver: true`
    // is the documented contract for handlers (e.g. proxy middleware) that
    // send the response after the handler's promise settles. Without the
    // flag the auto-end safety net would resolve an empty 200 first.
    const response = await handlePagesApiRoute({
      match: createMatch(
        (_req, res) => {
          setTimeout(() => {
            res.status(201).json({ late: true });
          }, 10);
          // Returns before anything is written or piped.
        },
        {},
        { api: { externalResolver: true } },
      ),
      request: new Request("https://example.com/api/external-resolver"),
      url: "/api/external-resolver",
    });

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ late: true });
  });
});
