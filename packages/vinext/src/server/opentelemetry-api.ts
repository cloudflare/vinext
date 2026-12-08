/**
 * The OpenTelemetry API stores its registered context, propagation, and trace
 * APIs in a versioned global registry. Reading that registry lets vinext join
 * an application-owned provider without requiring OpenTelemetry to be
 * installed alongside vinext itself.
 */

export type OpenTelemetryContext = {
  deleteValue(key: symbol): OpenTelemetryContext;
  getValue(key: symbol): unknown;
  setValue(key: symbol, value: unknown): OpenTelemetryContext;
};

export type OpenTelemetrySpan = {
  end(endTime?: number): void;
  isRecording(): boolean;
  recordException(error: unknown): void;
  setAttribute(key: string, value: OpenTelemetryAttributeValue): void;
  setStatus(status: { code: number; message?: string }): void;
  spanContext(): unknown;
  updateName(name: string): void;
};

type OpenTelemetrySpanOptions = {
  attributes: Record<string, OpenTelemetryAttributeValue>;
  kind?: number;
  startTime?: number;
};

export type OpenTelemetryTracer = {
  startActiveSpan<T>(
    name: string,
    options: OpenTelemetrySpanOptions,
    callback: (span: OpenTelemetrySpan) => T,
  ): T;
  startSpan(
    name: string,
    options: OpenTelemetrySpanOptions,
    context?: OpenTelemetryContext,
  ): OpenTelemetrySpan;
};

type OpenTelemetryTracerProvider = {
  getDelegate?: () => unknown;
  getDelegateTracer?: (...args: unknown[]) => OpenTelemetryTracer | undefined;
  getTracer(...args: [name: string, version?: string, options?: unknown]): OpenTelemetryTracer;
};

type OpenTelemetryAttributeValue =
  | string
  | number
  | boolean
  | readonly string[]
  | readonly number[]
  | readonly boolean[];

type OpenTelemetryCarrierSetter = {
  set(carrier: Record<string, string>, key: string, value: string): void;
};

export type OpenTelemetryApi = {
  context: {
    active(): OpenTelemetryContext;
    with<T>(context: OpenTelemetryContext, callback: () => T): T;
  };
  propagation: {
    extract(
      context: OpenTelemetryContext,
      carrier: Headers,
      getter: {
        get(carrier: Headers, key: string): string | undefined;
        keys(carrier: Headers): string[];
      },
    ): OpenTelemetryContext;
    inject(
      context: OpenTelemetryContext,
      carrier: Record<string, string>,
      setter: OpenTelemetryCarrierSetter,
    ): void;
  };
  trace: {
    getSpan(context: OpenTelemetryContext): OpenTelemetrySpan | undefined;
    getSpanContext(context: OpenTelemetryContext): unknown;
    getTracer(name: string, version?: string): OpenTelemetryTracer;
    getTracerProvider(): OpenTelemetryTracerProvider;
    setSpan(context: OpenTelemetryContext, span: OpenTelemetrySpan): OpenTelemetryContext;
  };
};

const OPEN_TELEMETRY_API_SYMBOL = Symbol.for("opentelemetry.js.api.1");
const OPEN_TELEMETRY_SPAN_SYMBOL = Symbol.for("OpenTelemetry Context Key SPAN");

class RootContext implements OpenTelemetryContext {
  constructor(private readonly values = new Map<symbol, unknown>()) {}

  deleteValue(key: symbol): OpenTelemetryContext {
    const values = new Map(this.values);
    values.delete(key);
    return new RootContext(values);
  }

  getValue(key: symbol): unknown {
    return this.values.get(key);
  }

  setValue(key: symbol, value: unknown): OpenTelemetryContext {
    const values = new Map(this.values);
    values.set(key, value);
    return new RootContext(values);
  }
}

const ROOT_CONTEXT = new RootContext();

export function getOpenTelemetryRootContext(): OpenTelemetryContext {
  return ROOT_CONTEXT;
}

type OpenTelemetryRegistry = {
  context?: {
    active(): OpenTelemetryContext;
    with<T>(context: OpenTelemetryContext, callback: () => T): T;
  };
  propagation?: {
    extract(
      context: OpenTelemetryContext,
      carrier: Headers,
      getter: {
        get(carrier: Headers, key: string): string | undefined;
        keys(carrier: Headers): string[];
      },
    ): OpenTelemetryContext;
    inject?(
      context: OpenTelemetryContext,
      carrier: Record<string, string>,
      setter: OpenTelemetryCarrierSetter,
    ): void;
  };
  trace?: {
    getDelegate?: () => unknown;
    getDelegateTracer?: (...args: unknown[]) => OpenTelemetryTracer | undefined;
    getTracer(...args: [name: string, version?: string, options?: unknown]): OpenTelemetryTracer;
  };
  version?: string;
};

function apiFromRegistry(value: unknown): OpenTelemetryApi | undefined {
  if (!value || typeof value !== "object") return undefined;
  const registry = value as OpenTelemetryRegistry;
  const provider = registry.trace;
  if (typeof provider?.getTracer !== "function") return undefined;

  return {
    context: {
      active: () => registry.context?.active() ?? ROOT_CONTEXT,
      with: (context, callback) =>
        registry.context ? registry.context.with(context, callback) : callback(),
    },
    propagation: {
      extract: (context, carrier, getter) =>
        registry.propagation?.extract(context, carrier, getter) ?? context,
      inject: (context, carrier, setter) =>
        registry.propagation?.inject?.(context, carrier, setter),
    },
    trace: {
      getSpan: (context) =>
        context.getValue(OPEN_TELEMETRY_SPAN_SYMBOL) as OpenTelemetrySpan | undefined,
      getSpanContext: (context) => {
        const span = context.getValue(OPEN_TELEMETRY_SPAN_SYMBOL) as OpenTelemetrySpan | undefined;
        return span?.spanContext();
      },
      getTracer: (name, version) => provider.getTracer(name, version),
      getTracerProvider: () => provider,
      setSpan: (context, span) => context.setValue(OPEN_TELEMETRY_SPAN_SYMBOL, span),
    },
  };
}

/** Resolve the API registered by the application, if any. */
export function getOpenTelemetryApi(): OpenTelemetryApi | undefined {
  const registered = (globalThis as Record<symbol, unknown>)[OPEN_TELEMETRY_API_SYMBOL];
  return apiFromRegistry(registered);
}
