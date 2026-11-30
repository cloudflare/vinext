import { isPromiseLike } from "../utils/promise.js";

type FrameworkSpanAttributeValue = string | number | boolean;

type FrameworkSpanDescriptor = {
  attributes?: Readonly<Record<string, FrameworkSpanAttributeValue | undefined>>;
  /**
   * Start the span only when it is first used, so `continueTraceContext` can
   * still give it another parent.
   */
  deferStart?: boolean;
  /** Backdated end time (epoch milliseconds), for work that already happened. */
  endTime?: number;
  kind?: "client" | "internal" | "server";
  name?: string;
  recordErrors?: boolean;
  /**
   * Start the span only in integrations where it is a root: those that record
   * spans and have no active span context. Others run the callback without it.
   */
  rootOnly?: boolean;
  /** Backdated start time (epoch milliseconds), for work that already happened. */
  startTime?: number;
  type: string;
};

export type ResolvedFrameworkSpanDescriptor = {
  attributes: Readonly<Record<string, FrameworkSpanAttributeValue>>;
  deferStart?: boolean;
  endTime?: number;
  kind: "client" | "internal" | "server";
  name: string;
  startTime?: number;
  type: string;
};

/** W3C trace context headers, as a propagator injects them. */
export type TraceContextHeaders = {
  traceparent: string;
  tracestate: string | undefined;
};

export type FrameworkTracingBackendSpan = {
  /**
   * Continue the trace context in `carrier` (its `traceparent` and
   * `tracestate`) instead, if a deferred span hasn't started yet.
   */
  continueTraceContext?(carrier: Headers): void;
  recordException?(error: unknown): void;
  setAttribute(key: string, value: FrameworkSpanAttributeValue): void;
  setErrorStatus?(message?: string): void;
  updateName?(name: string): void;
};

export type FrameworkTracingIntegration = {
  captureActiveContext?(): <T>(callback: () => T) => T;
  getActiveSpan?(): FrameworkTracingBackendSpan | undefined;
  /** The active context's trace context headers, if it has a span context. */
  getTraceContextHeaders?(): TraceContextHeaders | undefined;
  /** Whether the active context has a valid span context (local or remote). */
  hasActiveSpanContext?(): boolean;
  id: string;
  /** Whether the integration records spans (e.g. a tracer provider is registered). */
  isEnabled?(): boolean;
  enterSpan<T>(
    descriptor: ResolvedFrameworkSpanDescriptor,
    callback: (span: FrameworkTracingBackendSpan) => T,
  ): T;
  runWithDetachedContext?<T>(callback: () => T): T;
  withPropagatedContext?<T>(carrier: Headers, callback: () => T): T;
};

export type FrameworkSpan = {
  continueTraceContext(carrier: Headers): void;
  recordException(error: unknown): void;
  setAttribute(key: string, value: FrameworkSpanAttributeValue | undefined): void;
  setAttributes(
    attributes: Readonly<Record<string, FrameworkSpanAttributeValue | undefined>>,
  ): void;
  setErrorStatus(message?: string): void;
  updateName(name: string): void;
};

export type FrameworkTracer = {
  captureActiveContext(): <T>(callback: () => T) => T;
  getActiveScopeSpan(): FrameworkSpan | undefined;
  getTraceContextHeaders(): TraceContextHeaders | undefined;
  hasActiveSpanContext(): boolean;
  isEnabled(): boolean;
  runWithDetachedContext<T>(callback: () => T): T;
  trace<T>(descriptor: FrameworkSpanDescriptor, callback: (span: FrameworkSpan) => T): T;
  withPropagatedContext<T>(carrier: Headers, callback: () => T): T;
};

function resolveDescriptor(descriptor: FrameworkSpanDescriptor): ResolvedFrameworkSpanDescriptor {
  const name = descriptor.name ?? descriptor.type;
  const attributes: Record<string, FrameworkSpanAttributeValue> = {
    "next.span_category": "nextjs",
    "next.span_name": name,
    "next.span_type": descriptor.type,
  };
  for (const [key, value] of Object.entries(descriptor.attributes ?? {})) {
    if (value !== undefined) attributes[key] = value;
  }
  const resolved: ResolvedFrameworkSpanDescriptor = {
    attributes,
    kind: descriptor.kind ?? "internal",
    name,
    type: descriptor.type,
  };
  if (descriptor.deferStart) resolved.deferStart = true;
  if (descriptor.startTime !== undefined) resolved.startTime = descriptor.startTime;
  if (descriptor.endTime !== undefined) resolved.endTime = descriptor.endTime;
  return resolved;
}

function errorType(error: unknown): string {
  if (error instanceof Error) return error.name;
  if (error && typeof error === "object") {
    const name = (error as { constructor?: { name?: unknown } }).constructor?.name;
    if (typeof name === "string" && name) return name;
  }
  return typeof error;
}

function createCompositeSpan(spans: readonly FrameworkTracingBackendSpan[]): FrameworkSpan {
  return {
    continueTraceContext(carrier) {
      for (const span of spans) span.continueTraceContext?.(carrier);
    },
    recordException(error) {
      for (const span of spans) span.recordException?.(error);
    },
    setAttribute(key, value) {
      if (value === undefined) return;
      for (const span of spans) span.setAttribute(key, value);
    },
    setAttributes(attributes) {
      for (const [key, value] of Object.entries(attributes)) {
        if (value === undefined) continue;
        for (const span of spans) span.setAttribute(key, value);
      }
    },
    setErrorStatus(message) {
      for (const span of spans) span.setErrorStatus?.(message);
    },
    updateName(name) {
      for (const span of spans) {
        span.updateName?.(name);
        span.setAttribute("next.span_name", name);
      }
    },
  };
}

export function recordFrameworkSpanError(span: FrameworkSpan, error: unknown): void {
  span.recordException(error);
  span.setAttribute("error.type", errorType(error));
  span.setErrorStatus(error instanceof Error ? error.message : undefined);
}

export function createFrameworkTracer(
  integrations: readonly FrameworkTracingIntegration[],
): FrameworkTracer {
  return {
    captureActiveContext() {
      const snapshots = integrations.flatMap((integration) => {
        const snapshot = integration.captureActiveContext?.();
        return snapshot ? [snapshot] : [];
      });
      return <T>(callback: () => T): T => {
        const enter = (index: number): T => {
          const snapshot = snapshots[index];
          return snapshot ? snapshot(() => enter(index + 1)) : callback();
        };
        return enter(0);
      };
    },

    getActiveScopeSpan(): FrameworkSpan | undefined {
      const spans = integrations.flatMap((integration) => {
        const span = integration.getActiveSpan?.();
        return span ? [span] : [];
      });
      return spans.length ? createCompositeSpan(spans) : undefined;
    },

    getTraceContextHeaders() {
      for (const integration of integrations) {
        const headers = integration.getTraceContextHeaders?.();
        if (headers) return headers;
      }
      return undefined;
    },

    hasActiveSpanContext() {
      return integrations.some((integration) => integration.hasActiveSpanContext?.() === true);
    },

    isEnabled() {
      return integrations.some((integration) => integration.isEnabled?.() === true);
    },

    runWithDetachedContext<T>(callback: () => T): T {
      const enter = (index: number): T => {
        const integration = integrations[index];
        if (!integration) return callback();
        if (!integration.runWithDetachedContext) return enter(index + 1);
        return integration.runWithDetachedContext(() => enter(index + 1));
      };
      return enter(0);
    },

    trace<T>(descriptor: FrameworkSpanDescriptor, callback: (span: FrameworkSpan) => T): T {
      const resolved = resolveDescriptor(descriptor);
      const backendSpans: FrameworkTracingBackendSpan[] = [];
      const recordErrors = descriptor.recordErrors !== false;

      const enter = (index: number): T => {
        const integration = integrations[index];
        if (
          integration &&
          descriptor.rootOnly &&
          !(integration.isEnabled?.() === true && integration.hasActiveSpanContext?.() === false)
        ) {
          return enter(index + 1);
        }
        if (integration) {
          return integration.enterSpan(resolved, (span) => {
            backendSpans.push(span);
            return enter(index + 1);
          });
        }

        const span = createCompositeSpan(backendSpans);
        try {
          const result = callback(span);
          if (!isPromiseLike(result)) return result;
          return Promise.resolve(result).catch((error: unknown) => {
            if (recordErrors) recordFrameworkSpanError(span, error);
            throw error;
          }) as T;
        } catch (error) {
          if (recordErrors) recordFrameworkSpanError(span, error);
          throw error;
        }
      };

      return enter(0);
    },

    withPropagatedContext<T>(carrier: Headers, callback: () => T): T {
      const enter = (index: number): T => {
        const integration = integrations[index];
        if (!integration) return callback();
        if (!integration.withPropagatedContext) return enter(index + 1);
        return integration.withPropagatedContext(carrier, () => enter(index + 1));
      };
      return enter(0);
    },
  };
}
