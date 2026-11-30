import {
  MIDDLEWARE_OVERRIDE_HEADERS,
  MIDDLEWARE_REQUEST_HEADER_PREFIX,
} from "../utils/protocol-headers.js";
import type { TraceContextHeaders } from "./framework-tracer.js";
import { MIDDLEWARE_NEXT_HEADER, MIDDLEWARE_REWRITE_HEADER } from "./headers.js";
import {
  continueFrameworkRequestTrace,
  getFrameworkRequestStartTime,
  runInFrameworkRequestParentContext,
} from "./request-tracing.js";
import { frameworkTracer } from "./tracer.js";

/**
 * The trace context the middleware span and the downstream request (the
 * render) share as their parent, unless the middleware sets the render's
 * `traceparent` itself, and the request headers as the middleware received
 * them.
 */
export type MiddlewareTraceContext = {
  /** Whether the middleware inserted the `Next.request` root span. */
  insertedRoot: boolean;
  requestHeaders: Headers;
  traceContext: TraceContextHeaders;
};

type MiddlewareTraceOptions = {
  execute: () => unknown;
  method: string;
  /** The request the middleware receives. */
  request: Request;
  /** The pathname the middleware sees (`request.nextUrl.pathname`). */
  target: string;
};

/**
 * Run middleware in its `Middleware.execute` span, as Next.js's middleware
 * adapter does (`server/web/adapter.ts`): beside the render rather than inside
 * it, under an active host span or the request's incoming `traceparent`.
 * Without either, a `Next.request` root span is inserted, so the middleware
 * and the render are siblings in one trace instead of two root spans.
 * Like the adapter, it throws if the middleware returns anything other than
 * a `Response` (or nothing).
 */
export async function traceMiddlewareExecution(
  options: MiddlewareTraceOptions,
): Promise<{ result: Response | undefined; trace: MiddlewareTraceContext | undefined }> {
  const { method, request, target } = options;
  let trace: MiddlewareTraceContext | undefined;
  const run = (insertedRoot: boolean) => {
    const activeTraceContext = frameworkTracer.getTraceContextHeaders();
    if (activeTraceContext) {
      // Snapshot before the middleware can change `request.headers`.
      const requestHeaders = new Headers(request.headers);
      trace = {
        insertedRoot,
        requestHeaders,
        traceContext: getSharedParentTraceContext(requestHeaders, activeTraceContext),
      };
    }
    return frameworkTracer.trace(
      {
        attributes: { "http.method": method, "http.target": target },
        name: `middleware ${method}`,
        type: "Middleware.execute",
      },
      options.execute,
    );
  };
  const traced = () =>
    runInFrameworkRequestParentContext(request.headers, () => {
      if (frameworkTracer.isEnabled() && !frameworkTracer.hasActiveSpanContext()) {
        // Named after the method only, like the request span before its route
        // is known, and backdated to when the request was received.
        return frameworkTracer.trace(
          {
            attributes: { "http.method": method, "http.target": target },
            kind: "server",
            name: method,
            // Not beneath a span of an integration that has one, e.g. Workers
            // tracing's request span.
            rootOnly: true,
            startTime: getFrameworkRequestStartTime(),
            type: "Next.request",
          },
          () => run(true),
        );
      }
      return run(false);
    });
  try {
    const result = await traced();
    if (!result) return { result: undefined, trace };
    if (!(result instanceof Response)) {
      throw new TypeError("Expected an instance of Response to be returned");
    }
    return { result, trace };
  } catch (error) {
    // The request span still answers a failed middleware (with an error
    // response): keep it under the middleware's parent, like a direct response.
    if (trace) continueRequestTrace(trace, trace.traceContext);
    throw error;
  }
}

/**
 * Forward the middleware span's parent trace context to the downstream
 * request (see `forwardTraceContextToRequest`), and make the request span
 * continue the trace context that request carries. A middleware that returns
 * nothing continues the request, like `NextResponse.next()`.
 */
export function forwardMiddlewareTraceContext(
  response: Response | undefined,
  trace: MiddlewareTraceContext | undefined,
): Response | undefined {
  if (!trace) return response;
  const { requestHeaders, traceContext } = trace;

  let forwarded = response;
  if (forwarded) {
    try {
      forwardTraceContextToRequest(forwarded.headers, requestHeaders, traceContext);
    } catch {
      // A response with immutable headers (e.g. returned by `fetch()`).
      forwarded = new Response(forwarded.body, forwarded);
      forwardTraceContextToRequest(forwarded.headers, requestHeaders, traceContext);
    }
  } else {
    const headers = new Headers({ [MIDDLEWARE_NEXT_HEADER]: "1" });
    forwardTraceContextToRequest(headers, requestHeaders, traceContext);
    if (headers.has(MIDDLEWARE_OVERRIDE_HEADERS)) forwarded = new Response(null, { headers });
  }

  const downstream = getDownstreamTraceContext(
    forwarded?.headers ?? new Headers({ [MIDDLEWARE_NEXT_HEADER]: "1" }),
    requestHeaders,
    traceContext,
  );
  if (downstream) continueRequestTrace(trace, downstream);
  return forwarded;
}

/**
 * Make the request span continue `downstream`. It only changes parent when the
 * middleware inserted the root span or set another `traceparent`: otherwise it
 * already continues the request's own trace context or the host span.
 */
function continueRequestTrace(trace: MiddlewareTraceContext, downstream: TraceContextHeaders) {
  if (!trace.insertedRoot && downstream.traceparent === trace.traceContext.traceparent) return;
  const carrier = new Headers({ traceparent: downstream.traceparent });
  if (downstream.tracestate) carrier.set("tracestate", downstream.tracestate);
  continueFrameworkRequestTrace(carrier);
}

/**
 * The trace context the downstream request continues: the one the middleware
 * lists as a request-header override, or the request's own. Redirects and
 * direct responses have no downstream request, so vinext's request span
 * stays beside the middleware span, under their shared parent.
 */
function getDownstreamTraceContext(
  responseHeaders: Headers,
  requestHeaders: Headers,
  traceContext: TraceContextHeaders,
): TraceContextHeaders | undefined {
  if (!continuesRequest(responseHeaders)) return traceContext;
  const overrides = responseHeaders.get(MIDDLEWARE_OVERRIDE_HEADERS);
  const keys = overrides?.split(",").map((key) => key.trim()) ?? [];
  const traceparent = keys.includes("traceparent")
    ? responseHeaders.get(MIDDLEWARE_REQUEST_HEADER_PREFIX + "traceparent")
    : requestHeaders.get("traceparent");
  if (!traceparent) return undefined;
  const tracestate = keys.includes("traceparent")
    ? keys.includes("tracestate")
      ? responseHeaders.get(MIDDLEWARE_REQUEST_HEADER_PREFIX + "tracestate")
      : null
    : requestHeaders.get("tracestate");
  return { traceparent, tracestate: tracestate ?? undefined };
}

function continuesRequest(responseHeaders: Headers): boolean {
  return (
    responseHeaders.has(MIDDLEWARE_NEXT_HEADER) || responseHeaders.has(MIDDLEWARE_REWRITE_HEADER)
  );
}

// Ported from Next.js: packages/next/src/server/web/forward-trace-context.ts
// https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/server/web/forward-trace-context.ts

// The trace ID and parent ID of a W3C `traceparent`
// (`version-traceid-parentid-flags`), lower-cased.
function getTraceparentIds(traceparent: string | null | undefined) {
  const [, traceId, parentId] = traceparent?.toLowerCase().split("-") ?? [];
  return traceId && parentId ? `${traceId}-${parentId}` : undefined;
}

/**
 * The trace context of the span that the middleware span and the downstream
 * request (the render) share as their parent, given the middleware's active
 * context (before the middleware span starts).
 *
 * When the active context is the one the request carries (an incoming
 * `traceparent`), the received `traceparent` / `tracestate` are returned
 * verbatim, so the middleware never changes them. Otherwise (an active host
 * span, or the inserted `Next.request` root span) the active context is
 * returned.
 */
export function getSharedParentTraceContext(
  requestHeaders: Headers,
  activeTraceContext: TraceContextHeaders,
): TraceContextHeaders {
  const receivedTraceparent = requestHeaders.get("traceparent");
  const receivedIds = getTraceparentIds(receivedTraceparent);
  if (
    receivedTraceparent &&
    receivedIds &&
    receivedIds === getTraceparentIds(activeTraceContext.traceparent)
  ) {
    const receivedTracestate = requestHeaders.get("tracestate");
    return { traceparent: receivedTraceparent, tracestate: receivedTracestate ?? undefined };
  }
  return activeTraceContext;
}

/**
 * Makes sure the downstream request of a middleware response that continues
 * the request (`NextResponse.next()` or a rewrite) carries the trace context
 * of the middleware span's parent, so the render is a sibling of the
 * middleware span in the same trace. It is passed as `traceparent` /
 * `tracestate` request-header overrides.
 *
 * `traceparent` and `tracestate` are forwarded as a pair: the downstream
 * request never carries one trace context's `traceparent` with another's
 * `tracestate`. Request-header overrides replace the whole downstream request
 * header set, so:
 * - Without user overrides (or with an empty list, which is ignored):
 *   nothing is added when the request already carries that trace context.
 *   Otherwise every request header the middleware received is listed
 *   (unchanged) alongside the trace context, except a received `tracestate`
 *   when the trace context has none.
 * - With user overrides, they are kept and the trace context headers are
 *   added. A `traceparent` the user explicitly set (to a value other than the
 *   one the middleware received) wins, together with whatever `tracestate`
 *   the user set (if any). Otherwise (`traceparent` copied unchanged from the
 *   request, e.g. via `new Headers(request.headers)`, or omitted) both are set
 *   to the trace context, dropping a user `tracestate` when it has none.
 */
export function forwardTraceContextToRequest(
  responseHeaders: Headers,
  requestHeaders: Headers,
  traceContext: TraceContextHeaders,
): void {
  // Redirects and direct responses have no downstream request.
  if (!continuesRequest(responseHeaders)) return;

  const userOverrides = responseHeaders.get(MIDDLEWARE_OVERRIDE_HEADERS);
  if (!userOverrides) {
    if (
      requestHeaders.get("traceparent") === traceContext.traceparent &&
      requestHeaders.get("tracestate") === (traceContext.tracestate ?? null)
    ) {
      // The downstream request already carries the trace context.
      return;
    }

    const keys: string[] = [];
    for (const [key, value] of requestHeaders) {
      if (!isTraceHeader(key)) {
        responseHeaders.set(MIDDLEWARE_REQUEST_HEADER_PREFIX + key, value);
        keys.push(key);
      }
    }
    setTraceContextOverrides(responseHeaders, keys, traceContext);
    return;
  }

  const keys = userOverrides
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean);
  if (
    keys.includes("traceparent") &&
    responseHeaders.get(MIDDLEWARE_REQUEST_HEADER_PREFIX + "traceparent") !==
      requestHeaders.get("traceparent")
  ) {
    // The user explicitly set the `traceparent`: keep both trace headers as
    // the user set them.
    return;
  }
  setTraceContextOverrides(
    responseHeaders,
    keys.filter((key) => !isTraceHeader(key)),
    traceContext,
  );
}

function isTraceHeader(key: string) {
  return key === "traceparent" || key === "tracestate";
}

// Lists the trace context's `traceparent` and `tracestate` (or no
// `tracestate`, if it has none) as request-header overrides, after `keys`
// (the other overridden headers).
function setTraceContextOverrides(
  responseHeaders: Headers,
  keys: string[],
  traceContext: TraceContextHeaders,
) {
  responseHeaders.set(MIDDLEWARE_REQUEST_HEADER_PREFIX + "traceparent", traceContext.traceparent);
  keys.push("traceparent");
  if (traceContext.tracestate) {
    responseHeaders.set(MIDDLEWARE_REQUEST_HEADER_PREFIX + "tracestate", traceContext.tracestate);
    keys.push("tracestate");
  } else {
    responseHeaders.delete(MIDDLEWARE_REQUEST_HEADER_PREFIX + "tracestate");
  }
  responseHeaders.set(MIDDLEWARE_OVERRIDE_HEADERS, keys.join(","));
}
