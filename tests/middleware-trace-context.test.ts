import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { NextResponse } from "../packages/vinext/src/shims/server.js";
import { executeMiddleware } from "../packages/vinext/src/server/middleware-runtime.js";
import {
  forwardTraceContextToRequest,
  getSharedParentTraceContext,
} from "../packages/vinext/src/server/middleware-tracing.js";
import { traceFrameworkRequest } from "../packages/vinext/src/server/request-tracing.js";
import { frameworkTracer } from "../packages/vinext/src/server/tracer.js";

// Ported from Next.js: packages/next/src/server/web/forward-trace-context.test.ts
// https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/web/forward-trace-context.test.ts

const TRACEPARENT = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
const TRACESTATE = "vendor=value";
const RECEIVED_TRACEPARENT = "00-11111111111111111111111111111111-2222222222222222-01";

function requestOverrides(headers: Headers) {
  const list = headers.get("x-middleware-override-headers");
  if (list === null) return undefined;
  return Object.fromEntries(
    list
      .split(",")
      .filter(Boolean)
      .map((key) => [key, headers.get(`x-middleware-request-${key}`)]),
  );
}

describe("getSharedParentTraceContext", () => {
  it("uses the received trace headers verbatim when they are the active context", () => {
    const received = new Headers({
      traceparent: RECEIVED_TRACEPARENT,
      // Not normalized by the propagator.
      tracestate: "a=1 ,b=2",
    });
    expect(
      getSharedParentTraceContext(received, {
        traceparent: RECEIVED_TRACEPARENT,
        tracestate: "a=1,b=2",
      }),
    ).toEqual({ traceparent: RECEIVED_TRACEPARENT, tracestate: "a=1 ,b=2" });
  });

  it("keeps the tracestate key when the received trace headers have none", () => {
    const received = new Headers({ traceparent: RECEIVED_TRACEPARENT });
    expect(
      getSharedParentTraceContext(received, {
        traceparent: RECEIVED_TRACEPARENT,
        tracestate: undefined,
      }),
    ).toStrictEqual({ traceparent: RECEIVED_TRACEPARENT, tracestate: undefined });
  });

  it("uses the active context when the request carries none", () => {
    expect(
      getSharedParentTraceContext(new Headers(), {
        traceparent: TRACEPARENT,
        tracestate: TRACESTATE,
      }),
    ).toEqual({ traceparent: TRACEPARENT, tracestate: TRACESTATE });
  });
});

describe("forwardTraceContextToRequest", () => {
  const requestHeaders = () =>
    new Headers({ accept: "text/html", cookie: "a=b", "x-custom": "custom" });

  it("adds nothing when the request already carries the trace context", () => {
    const received = requestHeaders();
    received.set("traceparent", RECEIVED_TRACEPARENT);
    received.set("tracestate", "received=1");
    const response = NextResponse.next();
    forwardTraceContextToRequest(response.headers, received, {
      traceparent: RECEIVED_TRACEPARENT,
      tracestate: "received=1",
    });

    expect([...response.headers.keys()]).toEqual(["x-middleware-next"]);
  });

  it("lists every request header plus the trace context when the request carries none", () => {
    const response = NextResponse.next();
    forwardTraceContextToRequest(response.headers, requestHeaders(), {
      traceparent: TRACEPARENT,
      tracestate: TRACESTATE,
    });

    expect(requestOverrides(response.headers)).toEqual({
      accept: "text/html",
      cookie: "a=b",
      "x-custom": "custom",
      traceparent: TRACEPARENT,
      tracestate: TRACESTATE,
    });
  });

  it("appends the trace context to user overrides that omit it", () => {
    const userHeaders = new Headers({ "x-user": "user" });
    const response = NextResponse.next({ request: { headers: userHeaders } });
    forwardTraceContextToRequest(response.headers, requestHeaders(), {
      traceparent: TRACEPARENT,
      tracestate: TRACESTATE,
    });

    expect(requestOverrides(response.headers)).toEqual({
      "x-user": "user",
      traceparent: TRACEPARENT,
      tracestate: TRACESTATE,
    });
  });

  it("drops a received tracestate when the trace context has none", () => {
    const received = requestHeaders();
    received.set("tracestate", "received=1");
    const response = NextResponse.next();
    forwardTraceContextToRequest(response.headers, received, {
      traceparent: TRACEPARENT,
      tracestate: undefined,
    });

    expect(requestOverrides(response.headers)).toEqual({
      accept: "text/html",
      cookie: "a=b",
      "x-custom": "custom",
      traceparent: TRACEPARENT,
    });
  });

  it("drops a tracestate copied into user overrides when the trace context has none", () => {
    const received = requestHeaders();
    received.set("traceparent", RECEIVED_TRACEPARENT);
    received.set("tracestate", "received=1");
    const response = NextResponse.next({
      request: { headers: new Headers(received) },
    });
    forwardTraceContextToRequest(response.headers, received, {
      traceparent: TRACEPARENT,
      tracestate: undefined,
    });

    expect(requestOverrides(response.headers)).toEqual({
      accept: "text/html",
      cookie: "a=b",
      "x-custom": "custom",
      traceparent: TRACEPARENT,
    });
  });

  it("replaces a tracestate set by the user when the traceparent is forwarded", () => {
    const response = NextResponse.next({
      request: { headers: new Headers({ tracestate: "user=1" }) },
    });
    forwardTraceContextToRequest(response.headers, requestHeaders(), {
      traceparent: TRACEPARENT,
      tracestate: TRACESTATE,
    });

    expect(requestOverrides(response.headers)).toEqual({
      traceparent: TRACEPARENT,
      tracestate: TRACESTATE,
    });
  });

  it("keeps a traceparent explicitly set by the user without a forwarded tracestate", () => {
    const userTraceparent = "00-33333333333333333333333333333333-4444444444444444-01";
    const response = NextResponse.next({
      request: { headers: new Headers({ traceparent: userTraceparent }) },
    });
    forwardTraceContextToRequest(response.headers, requestHeaders(), {
      traceparent: TRACEPARENT,
      tracestate: TRACESTATE,
    });

    expect(requestOverrides(response.headers)).toEqual({ traceparent: userTraceparent });
  });

  it("keeps the trace headers explicitly set by the user", () => {
    const userTraceparent = "00-33333333333333333333333333333333-4444444444444444-01";
    const received = requestHeaders();
    received.set("tracestate", "received=1");
    const response = NextResponse.next({
      request: {
        headers: new Headers({ traceparent: userTraceparent, tracestate: "user=1" }),
      },
    });
    forwardTraceContextToRequest(response.headers, received, {
      traceparent: TRACEPARENT,
      tracestate: TRACESTATE,
    });

    expect(requestOverrides(response.headers)).toEqual({
      traceparent: userTraceparent,
      tracestate: "user=1",
    });
  });
});

// The span trees of test/e2e/app-dir/otel-middleware-trace/otel-middleware-trace.test.ts
// (Next.js 16.4.6, deployed without the adapter), recorded with a real
// OpenTelemetry SDK.
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/otel-middleware-trace/otel-middleware-trace.test.ts

type OtelContext = {
  getValue(key: symbol): unknown;
  setValue(key: symbol, value: unknown): OtelContext;
  deleteValue(key: symbol): OtelContext;
};
type OtelSpanContext = { spanId: string; traceId: string };
type SdkSpan = {
  attributes: Record<string, unknown>;
  name: string;
  /** `[seconds, nanoseconds]` since the epoch. */
  startTime: [number, number];
  spanContext(): OtelSpanContext;
};
type OtelApi = {
  ROOT_CONTEXT: OtelContext;
  context: {
    disable(): void;
    setGlobalContextManager(manager: unknown): boolean;
    with<T>(context: OtelContext, callback: () => T): T;
    active(): OtelContext;
  };
  propagation: { disable(): void; setGlobalPropagator(propagator: unknown): boolean };
  trace: {
    disable(): void;
    getSpanContext(context: OtelContext): OtelSpanContext | undefined;
    getSpan(context: OtelContext): { isRecording(): boolean } | undefined;
    getTracer(name: string): {
      startActiveSpan<T>(name: string, callback: (span: { end(): void }) => T): T;
    };
    setGlobalTracerProvider(provider: unknown): boolean;
  };
};

const requireFromSentry = createRequire(import.meta.resolve("@sentry/nextjs/package.json"));
const api = requireFromSentry("@opentelemetry/api") as OtelApi;
const { AlwaysOffSampler, BasicTracerProvider } = requireFromSentry(
  "@opentelemetry/sdk-trace-base",
) as {
  AlwaysOffSampler: new () => unknown;
  BasicTracerProvider: new (config: { sampler?: unknown; spanProcessors: unknown[] }) => unknown;
};
const { W3CTraceContextPropagator } = requireFromSentry("@opentelemetry/core") as {
  W3CTraceContextPropagator: new () => unknown;
};

class AsyncLocalStorageContextManager {
  private readonly storage = new AsyncLocalStorage<OtelContext>();
  active(): OtelContext {
    return this.storage.getStore() ?? api.ROOT_CONTEXT;
  }
  with<A extends unknown[], R>(
    context: OtelContext,
    callback: (...args: A) => R,
    thisArg?: unknown,
    ...args: A
  ): R {
    return this.storage.run(context, () => callback.apply(thisArg, args));
  }
  bind<T>(_context: OtelContext, target: T): T {
    return target;
  }
  enable(): this {
    return this;
  }
  disable(): this {
    this.storage.disable();
    return this;
  }
}

type Recorded = { id: string; parentId: string | undefined; span: SdkSpan };
const recorded: Recorded[] = [];
const spanRecorder = {
  onStart(span: SdkSpan, parentContext: OtelContext) {
    recorded.push({
      id: span.spanContext().spanId,
      parentId: api.trace.getSpanContext(parentContext)?.spanId,
      span,
    });
  },
  onEnd() {},
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
};

const INCOMING_TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
const USER_TRACEPARENT = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

function spanType(span: SdkSpan): string {
  const type = span.attributes["next.span_type"];
  return typeof type === "string" ? type : span.name;
}

/** Each span as `type (parent)`, the parent being a recorded span's type, a remote span ID, or `root`. */
function spanTree(): string[] {
  const byId = new Map(recorded.map((entry) => [entry.id, entry]));
  return recorded.map(({ parentId, span }) => {
    const parentSpan = parentId ? byId.get(parentId)?.span : undefined;
    const parent = parentSpan ? spanType(parentSpan) : parentId ? `remote ${parentId}` : "root";
    return `${spanType(span)} (${parent})`;
  });
}

async function serve(
  middleware: (request: Request) => Response | undefined,
  headers: Record<string, string> = {},
  receivedAt?: number,
) {
  const request = new Request("https://example.com/page", { headers });
  let responseHeaders: Headers | undefined;
  await traceFrameworkRequest({
    callback: async () => {
      const result = await executeMiddleware({
        isProxy: true,
        module: { config: { matcher: ["/page"] }, proxy: middleware },
        request,
      });
      responseHeaders = result.responseHeaders;
      if (!result.continue) return result.response ?? new Response(null, { status: 500 });
      // The render, after middleware continued the request.
      await frameworkTracer.trace({ type: "AppRender.getBodyResult" }, async () => {});
      return new Response("rendered");
    },
    getStatus: (response) => response?.status,
    headers: request.headers,
    method: "GET",
    receivedAt,
    target: "/page",
  });
  return { responseHeaders };
}

describe("middleware and render trace context", () => {
  const useTracerProvider = (sampler?: unknown) => {
    api.trace.disable();
    api.trace.setGlobalTracerProvider(
      new BasicTracerProvider({ sampler, spanProcessors: [spanRecorder] }),
    );
  };

  beforeAll(() => {
    api.context.disable();
    api.propagation.disable();
    api.context.setGlobalContextManager(new AsyncLocalStorageContextManager());
    api.propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    useTracerProvider();
  });

  afterAll(() => {
    api.trace.disable();
    api.context.disable();
    api.propagation.disable();
  });

  beforeEach(() => {
    recorded.length = 0;
  });

  it("inserts a Next.request root span shared by the middleware and the render", async () => {
    const { responseHeaders } = await serve(() => NextResponse.next());

    expect(spanTree()).toEqual([
      "Next.request (root)",
      "Middleware.execute (Next.request)",
      "BaseServer.handleRequest (Next.request)",
      "AppRender.getBodyResult (BaseServer.handleRequest)",
    ]);
    const root = recorded[0]!.span;
    expect(root.name).toBe("GET");
    expect(root.attributes).toMatchObject({ "http.method": "GET", "http.target": "/page" });
    // The render's request carries the root span's trace context, as in Next.js.
    expect(requestOverrides(responseHeaders!)?.traceparent).toBe(
      `00-${root.spanContext().traceId}-${root.spanContext().spanId}-01`,
    );
  });

  it("keeps what an SDK records on the active request span on the started span", async () => {
    // Sentry records child spans and scopes as properties of the parent span it
    // finds in the context, before the request span starts.
    const key = Symbol("child spans");
    let active: object | undefined;
    await traceFrameworkRequest({
      callback: async () => {
        active = api.trace.getSpan(api.context.active());
        Object.defineProperty(active!, key, { configurable: true, value: "children" });
        return new Response("rendered");
      },
      getStatus: (response) => response?.status,
      headers: new Headers(),
      method: "GET",
      target: "/page",
    });

    expect(spanTree()).toEqual(["BaseServer.handleRequest (root)"]);
    const requestSpan = recorded[0]!.span;
    expect(Reflect.get(requestSpan, key)).toBe("children");
    expect(Object.getPrototypeOf(active)).toBe(Object.getPrototypeOf(requestSpan));
    expect(Object.keys(active!)).toEqual(Object.keys(requestSpan));
  });

  it("backdates the Next.request root span to when the request was received", async () => {
    // e.g. before the request waited for `instrumentation.ts` to register.
    const receivedAt = Date.now() - 1000;
    await serve(() => NextResponse.next(), {}, receivedAt);

    const startMs = ({ startTime: [seconds, nanos] }: SdkSpan) => seconds * 1000 + nanos / 1e6;
    const root = recorded[0]!.span;
    expect(spanType(root)).toBe("Next.request");
    expect(startMs(root)).toBeCloseTo(receivedAt, 0);
    const requestSpan = recorded.find(
      (entry) => spanType(entry.span) === "BaseServer.handleRequest",
    );
    expect(startMs(requestSpan!.span)).toBeGreaterThan(receivedAt + 500);
  });

  it("forwards the trace context when the middleware returns nothing", async () => {
    const { responseHeaders } = await serve(() => undefined);

    expect(spanTree()).toEqual([
      "Next.request (root)",
      "Middleware.execute (Next.request)",
      "BaseServer.handleRequest (Next.request)",
      "AppRender.getBodyResult (BaseServer.handleRequest)",
    ]);
    expect(requestOverrides(responseHeaders!)?.traceparent).toContain(
      recorded[0]!.span.spanContext().spanId,
    );
  });

  it("puts the middleware and the render under an incoming traceparent", async () => {
    const { responseHeaders } = await serve(() => NextResponse.next(), {
      traceparent: INCOMING_TRACEPARENT,
    });

    expect(spanTree()).toEqual([
      "Middleware.execute (remote 00f067aa0ba902b7)",
      "BaseServer.handleRequest (remote 00f067aa0ba902b7)",
      "AppRender.getBodyResult (BaseServer.handleRequest)",
    ]);
    // The request already carries the trace context.
    expect(responseHeaders?.has("x-middleware-override-headers")).toBe(false);
  });

  it("continues a traceparent the middleware sets for the render", async () => {
    await serve((request) => {
      const headers = new Headers(request.headers);
      headers.set("traceparent", USER_TRACEPARENT);
      return NextResponse.next({ request: { headers } });
    });

    expect(spanTree()).toEqual([
      "Next.request (root)",
      "Middleware.execute (Next.request)",
      "BaseServer.handleRequest (remote b7ad6b7169203331)",
      "AppRender.getBodyResult (BaseServer.handleRequest)",
    ]);
  });

  it("keeps the request span of a throwing middleware in the middleware's trace", async () => {
    await serve(() => {
      throw new Error("middleware failed");
    });

    expect(spanTree()).toEqual([
      "Next.request (root)",
      "Middleware.execute (Next.request)",
      "BaseServer.handleRequest (Next.request)",
    ]);
  });

  it("reports the sampler's decision from the request span before it starts", async () => {
    useTracerProvider(new AlwaysOffSampler());
    try {
      let recording: boolean | undefined;
      await traceFrameworkRequest({
        callback: async () => {
          recording = api.trace.getSpan(api.context.active())?.isRecording();
          return new Response("rendered");
        },
        getStatus: (response) => response?.status,
        headers: new Headers(),
        method: "GET",
        target: "/page",
      });
      expect(recording).toBe(false);
    } finally {
      useTracerProvider();
    }
  });

  it("keeps a middleware redirect's request span in the middleware's trace", async () => {
    await serve(() => NextResponse.redirect("https://example.com/elsewhere"));

    expect(spanTree()).toEqual([
      "Next.request (root)",
      "Middleware.execute (Next.request)",
      "BaseServer.handleRequest (Next.request)",
    ]);
  });

  it("puts the middleware beside the render under an active host span", async () => {
    await api.trace.getTracer("host").startActiveSpan("host", async (host) => {
      await serve(() => NextResponse.next());
      host.end();
    });

    expect(spanTree()).toEqual([
      "host (root)",
      "Middleware.execute (host)",
      "BaseServer.handleRequest (host)",
      "AppRender.getBodyResult (BaseServer.handleRequest)",
    ]);
  });

  it("inserts no root span when the middleware does not match", async () => {
    const request = new Request("https://example.com/unmatched");
    await traceFrameworkRequest({
      callback: async () => {
        await executeMiddleware({
          isProxy: true,
          module: { config: { matcher: ["/page"] }, proxy: () => NextResponse.next() },
          request,
        });
        await frameworkTracer.trace({ type: "AppRender.getBodyResult" }, async () => {});
        return new Response("rendered");
      },
      getStatus: (response) => response?.status,
      headers: request.headers,
      method: "GET",
      target: "/unmatched",
    });

    expect(spanTree()).toEqual([
      "BaseServer.handleRequest (root)",
      "AppRender.getBodyResult (BaseServer.handleRequest)",
    ]);
  });
});
