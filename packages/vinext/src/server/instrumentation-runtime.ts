/**
 * Idempotent instrumentation initialisation.
 *
 * Generated production entries call this before evaluating user route,
 * middleware, and boundary modules. Request handlers call it again so
 * development and split-stage entry points keep the same guarantee. Keeping
 * the shared-promise bookkeeping here leaves generated entries as wiring and
 * makes concurrent initialization directly testable.
 *
 * ## Why idempotent?
 *
 * The same handler may be invoked concurrently (e.g. on a warm Worker).
 * Process-wide state keyed by the imported instrumentation module, plus a
 * shared promise, ensures that `register()` is called exactly once even when
 * multiple requests or bundled runtime copies race. Keying by module avoids
 * suppressing registration for another app loaded in the same process.
 *
 * ## Next.js semantics
 *
 * Next.js calls `register()` once before user server modules are evaluated and
 * before request handling. Production entries await this helper from a cached
 * request-time initializer before dynamically importing those user modules.
 *
 * References:
 * - https://nextjs.org/docs/app/building-your-application/optimizing/instrumentation
 */

import type { OnRequestErrorHandler } from "./instrumentation.js";
import { getOpenTelemetryApi, getOpenTelemetryRootContext } from "./opentelemetry-api.js";
import { extendTracerProviderForCacheComponents } from "./otel-tracer-extension.js";
import {
  getInstrumentationTimestamp,
  takeInstrumentationLoadTiming,
  type InstrumentationLoadTiming,
} from "./instrumentation-load-timing.js";

type InstrumentationLifecycleSpan = {
  endTime: number;
  error?: unknown;
  name: string;
  startTime: number;
  type: "Instrumentation.loadModule" | "Instrumentation.register";
};

/**
 * Emit the `instrumentation.ts` lifecycle spans Next.js emits, backdated to
 * when each step ran. They go out after `register()`, which commonly installs
 * the tracer provider, and as roots: like `next start`, which registers at
 * startup, outside any request.
 * Ref: packages/next/src/server/lib/router-utils/instrumentation-globals.external.ts
 */
function traceInstrumentationLifecycleSpans(spans: readonly InstrumentationLifecycleSpan[]): void {
  const api = getOpenTelemetryApi();
  if (!api) return;
  const tracer = api.trace.getTracer("next.js", "0.0.1");
  for (const { endTime, error, name, startTime, type } of spans) {
    const span = tracer.startSpan(
      name,
      { attributes: { "next.span_name": name, "next.span_type": type }, startTime },
      getOpenTelemetryRootContext(),
    ) as ReturnType<typeof tracer.startSpan> & { end(endTime?: number): void };
    if (error !== undefined) {
      span.recordException(error);
      if (error instanceof Error) span.setAttribute("error.type", error.name);
      span.setStatus({ code: 2, message: error instanceof Error ? error.message : undefined });
    }
    span.end(endTime);
  }
}

type InstrumentationState = {
  initialized: boolean;
  initPromise: Promise<void> | null;
};

type InstrumentationStates = {
  byId: Map<string, InstrumentationState>;
  byModule: WeakMap<Record<string, unknown>, InstrumentationState>;
};

const INSTRUMENTATION_STATE_KEY = Symbol.for("vinext.instrumentation.state");

function getInstrumentationState(
  instrumentationModule: Record<string, unknown>,
  instrumentationId: string | undefined,
): InstrumentationState {
  const globals = globalThis as typeof globalThis & {
    [INSTRUMENTATION_STATE_KEY]?: InstrumentationStates;
  };
  const states = (globals[INSTRUMENTATION_STATE_KEY] ??= {
    byId: new Map(),
    byModule: new WeakMap(),
  });
  const existing = instrumentationId
    ? states.byId.get(instrumentationId)
    : states.byModule.get(instrumentationModule);
  if (existing) return existing;
  const state = {
    initialized: false,
    initPromise: null,
  };
  if (instrumentationId) states.byId.set(instrumentationId, state);
  else states.byModule.set(instrumentationModule, state);
  return state;
}

function isOnRequestErrorHandler(value: unknown): value is OnRequestErrorHandler {
  return typeof value === "function";
}

/**
 * Ensure the instrumentation module's `register()` and `onRequestError`
 * hooks have been applied exactly once.
 *
 * After `register()` runs, we extend the OTel tracer provider so that spans
 * created inside Cache Component renders (warmup / fallback-resume phases) use
 * a fresh OTel context rather than inheriting the prerender work unit store.
 * This mirrors Next.js's `afterRegistration()` call in
 * `instrumentation-node-extensions.ts`.
 *
 * @param instrumentationModule - The imported `instrumentation.ts` module.
 *   Passed as an argument so the generated entry can import it normally
 *   without this helper needing to know the module path.
 * @param instrumentationId - Stable source path used to deduplicate the same
 *   instrumentation file when Vite evaluates it in separate environments.
 */
export async function ensureInstrumentationRegistered(
  instrumentationModule: Record<string, unknown>,
  instrumentationId?: string,
  /** How long loading instrumentation.ts took, when the caller timed it. */
  loadTiming?: InstrumentationLoadTiming,
): Promise<void> {
  if (process.env.VINEXT_PRERENDER === "1") return;
  const state = getInstrumentationState(instrumentationModule, instrumentationId);
  if (state.initialized) return;
  if (state.initPromise) return state.initPromise;

  state.initPromise = (async () => {
    // Timed by the caller (dev), or by the marks the production entry
    // imports around instrumentation.ts (instrumentation-load-timing.ts).
    const timing = loadTiming ?? takeInstrumentationLoadTiming();
    const lifecycleSpans: InstrumentationLifecycleSpan[] = timing
      ? [{ ...timing, name: "load instrumentation module", type: "Instrumentation.loadModule" }]
      : [];
    if (typeof instrumentationModule.register === "function") {
      const startTime = getInstrumentationTimestamp();
      let error: unknown;
      try {
        await instrumentationModule.register();
      } catch (err) {
        error = err;
        throw err;
      } finally {
        lifecycleSpans.push({
          endTime: getInstrumentationTimestamp(),
          error,
          name: "register instrumentation",
          startTime,
          type: "Instrumentation.register",
        });
        traceInstrumentationLifecycleSpans(lifecycleSpans);
      }
    } else {
      traceInstrumentationLifecycleSpans(lifecycleSpans);
    }

    // Extend the OTel tracer provider after register() so that span creation
    // inside Cache Component renders exits the workUnitAsyncStorage context.
    // Without this, spans created during prerender / fallback-resume phases
    // would inherit the frozen prerender work unit store, causing span IDs to
    // be reused across requests or not generated at all.
    // Mirrors Next.js's afterRegistration() in
    // packages/next/src/server/lib/router-utils/instrumentation-node-extensions.ts.
    extendTracerProviderForCacheComponents();

    // Store the onRequestError handler on globalThis so it is visible to
    // reportRequestError() regardless of which Vite environment module graph
    // it is called from. With @vitejs/plugin-rsc the RSC and SSR environments
    // run in the same Node.js process and share globalThis. With
    // @cloudflare/vite-plugin everything runs inside the Worker so globalThis
    // is the Worker's global — also correct.
    if (isOnRequestErrorHandler(instrumentationModule.onRequestError)) {
      globalThis.__VINEXT_onRequestErrorHandler__ = instrumentationModule.onRequestError;
    }

    state.initialized = true;
  })();

  return state.initPromise;
}
