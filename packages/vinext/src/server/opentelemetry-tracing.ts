import { isPromiseLike } from "../utils/promise.js";
import type {
  FrameworkTracingBackendSpan,
  FrameworkTracingIntegration,
  ResolvedFrameworkSpanDescriptor,
} from "./framework-tracer.js";
import {
  getOpenTelemetryApi,
  getOpenTelemetryRootContext,
  type OpenTelemetryApi,
  type OpenTelemetryContext,
  type OpenTelemetrySpan,
} from "./opentelemetry-api.js";

const headersGetter = {
  get(carrier: Headers, key: string): string | undefined {
    return carrier.get(key) ?? undefined;
  },
  keys(carrier: Headers): string[] {
    return [...carrier.keys()];
  },
};

const recordSetter = {
  set(carrier: Record<string, string>, key: string, value: string): void {
    carrier[key] = value;
  },
};

function now(): number {
  return performance.timeOrigin + performance.now();
}

function isValidSpanContext(spanContext: unknown): boolean {
  if (!spanContext || typeof spanContext !== "object") return false;
  const { spanId, traceId } = spanContext as { spanId?: unknown; traceId?: unknown };
  return (
    typeof traceId === "string" &&
    /^[0-9a-f]{32}$/i.test(traceId) &&
    !/^0+$/.test(traceId) &&
    typeof spanId === "string" &&
    /^[0-9a-f]{16}$/i.test(spanId) &&
    !/^0+$/.test(spanId)
  );
}

const spanKinds = {
  client: 2,
  internal: 0,
  server: 1,
} as const;

function isEnabled(api: OpenTelemetryApi): boolean {
  if (api.trace.getSpan(api.context.active())?.isRecording()) return true;

  const provider = api.trace.getTracerProvider();
  if (!("getDelegate" in provider)) return true;
  const delegate = provider.getDelegate?.() as { constructor?: { name?: string } } | undefined;
  return delegate?.constructor?.name !== "NoopTracerProvider";
}

function backendSpan(span: OpenTelemetrySpan): FrameworkTracingBackendSpan {
  return {
    recordException: (error) => span.recordException(error),
    setAttribute: (key, value) => span.setAttribute(key, value),
    setErrorStatus: (message) => span.setStatus({ code: 2, message }),
    updateName: (name) => span.updateName(name),
  };
}

const noopSpan: FrameworkTracingBackendSpan = {
  setAttribute() {},
};

/**
 * Enter a span that starts only when it is first used: when a child span reads
 * its context, or when it is changed or ended. Until then,
 * `continueTraceContext` can still give it another parent, e.g. the trace
 * context that middleware forwards to the render.
 */
function enterDeferredSpan<T>(
  api: OpenTelemetryApi,
  descriptor: ResolvedFrameworkSpanDescriptor,
  callback: (span: FrameworkTracingBackendSpan) => T,
): T {
  const tracer = api.trace.getTracer("next.js", "0.0.1");
  let parentContext: OpenTelemetryContext = api.context.active();
  let startTime = descriptor.startTime ?? now();
  let started: OpenTelemetrySpan | undefined;
  const start = (): OpenTelemetrySpan =>
    (started ??= tracer.startSpan(
      descriptor.name,
      {
        attributes: descriptor.attributes,
        kind: spanKinds[descriptor.kind],
        startTime,
      },
      parentContext,
    ));
  // Forward every method of the OpenTelemetry span interface (including ones
  // this file doesn't use, for application code that reads the active span),
  // starting the span first. Before it starts, it reports itself as recording.
  // Property writes and reflection are forwarded too: SDKs such as Sentry's
  // record child spans and scopes as properties of the parent span object
  // they find in the context, which is this one.
  const deferred = new Proxy({} as OpenTelemetrySpan, {
    defineProperty: (_target, key, descriptor) => Reflect.defineProperty(start(), key, descriptor),
    deleteProperty: (_target, key) => Reflect.deleteProperty(start(), key),
    getOwnPropertyDescriptor(_target, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(start(), key);
      // A proxy can't report a property its target lacks as non-configurable.
      return descriptor && { ...descriptor, configurable: true };
    },
    getPrototypeOf: () => Reflect.getPrototypeOf(start()),
    has: (_target, key) => Reflect.has(start(), key),
    ownKeys: () => Reflect.ownKeys(start()),
    set: (_target, key, value) => Reflect.set(start(), key, value),
    get(_target, key) {
      if (key === "isRecording") return () => started?.isRecording() ?? true;
      const span = start();
      const value: unknown = Reflect.get(span, key);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const result: unknown = value.apply(span, args);
        return result === span ? deferred : result;
      };
    },
  });

  const { endTime } = descriptor;
  return api.context.with(api.trace.setSpan(parentContext, deferred), () => {
    const span: FrameworkTracingBackendSpan = {
      ...backendSpan(deferred),
      continueTraceContext(carrier) {
        if (started) return;
        parentContext = api.propagation.extract(parentContext, carrier, headersGetter);
        startTime = now();
      },
    };
    try {
      const result = callback(span);
      if (!isPromiseLike(result)) {
        deferred.end(endTime);
        return result;
      }
      return Promise.resolve(result).finally(() => deferred.end(endTime)) as unknown as T;
    } catch (error) {
      deferred.end(endTime);
      throw error;
    }
  });
}

/** Standard OpenTelemetry backend using the provider registered by the app. */
export const openTelemetryTracingIntegration: FrameworkTracingIntegration = {
  captureActiveContext() {
    const api = getOpenTelemetryApi();
    const context = api?.context.active();
    return <T>(callback: () => T): T =>
      api && context ? api.context.with(context, callback) : callback();
  },
  getActiveSpan() {
    const api = getOpenTelemetryApi();
    const span = api?.trace.getSpan(api.context.active());
    return span ? backendSpan(span) : undefined;
  },
  id: "opentelemetry",
  enterSpan<T>(
    descriptor: ResolvedFrameworkSpanDescriptor,
    callback: (span: FrameworkTracingBackendSpan) => T,
  ): T {
    const api = getOpenTelemetryApi();
    if (!api || !isEnabled(api)) return callback(noopSpan);
    if (descriptor.deferStart) return enterDeferredSpan(api, descriptor, callback);

    const { endTime } = descriptor;
    return api.trace.getTracer("next.js", "0.0.1").startActiveSpan(
      descriptor.name,
      {
        attributes: descriptor.attributes,
        kind: spanKinds[descriptor.kind],
        startTime: descriptor.startTime,
      },
      (span) => {
        try {
          const result = callback(backendSpan(span));
          if (!isPromiseLike(result)) {
            span.end(endTime);
            return result;
          }
          return Promise.resolve(result).finally(() => span.end(endTime)) as unknown as T;
        } catch (error) {
          span.end(endTime);
          throw error;
        }
      },
    );
  },

  getTraceContextHeaders() {
    const api = getOpenTelemetryApi();
    if (!api || !isEnabled(api)) return undefined;
    const active = api.context.active();
    if (!isValidSpanContext(api.trace.getSpanContext(active))) return undefined;
    const carrier: Record<string, string> = {};
    api.propagation.inject(active, carrier, recordSetter);
    const { traceparent, tracestate } = carrier;
    return traceparent ? { traceparent, tracestate } : undefined;
  },

  hasActiveSpanContext() {
    const api = getOpenTelemetryApi();
    return api ? isValidSpanContext(api.trace.getSpanContext(api.context.active())) : false;
  },

  isEnabled() {
    const api = getOpenTelemetryApi();
    return api ? isEnabled(api) : false;
  },

  runWithDetachedContext(callback) {
    const api = getOpenTelemetryApi();
    return api ? api.context.with(getOpenTelemetryRootContext(), callback) : callback();
  },

  withPropagatedContext(carrier, callback) {
    const api = getOpenTelemetryApi();
    if (!api) return callback();

    const active = api.context.active();
    if (!isEnabled(api) && !api.trace.getSpanContext(active)) return callback();
    if (api.trace.getSpanContext(active)) return callback();
    const extracted = api.propagation.extract(active, carrier, headersGetter);
    return api.context.with(extracted, callback);
  },
};
