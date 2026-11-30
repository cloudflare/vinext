import { afterEach, describe, expect, it } from "vite-plus/test";
import { ensureInstrumentationRegistered } from "../packages/vinext/src/server/instrumentation-runtime.js";

// Ported from Next.js: test/e2e/app-dir/otel-middleware-trace ("traces
// instrumentation registration in the triggering request"). Next.js emits
// `load instrumentation module` and `register instrumentation` after
// register(), which commonly installs the tracer provider, backdated to when
// each step ran: packages/next/src/server/lib/router-utils/instrumentation-globals.external.ts

type RecordedSpan = {
  attributes: Record<string, unknown>;
  endTime?: number;
  name: string;
  parentContext: unknown;
  startTime?: number;
};

const apiSymbol = Symbol.for("opentelemetry.js.api.1");
const originalApi = (globalThis as Record<symbol, unknown>)[apiSymbol];

afterEach(() => {
  if (originalApi === undefined) delete (globalThis as Record<symbol, unknown>)[apiSymbol];
  else (globalThis as Record<symbol, unknown>)[apiSymbol] = originalApi;
});

/** Install a tracer provider that records spans, as an app's register() does. */
function installRecordingProvider(spans: RecordedSpan[]): void {
  (globalThis as Record<symbol, unknown>)[apiSymbol] = {
    trace: {
      getTracer: () => ({
        startSpan(
          name: string,
          options: { attributes: Record<string, unknown>; startTime?: number },
          parentContext: unknown,
        ) {
          const recorded: RecordedSpan = {
            attributes: { ...options.attributes },
            name,
            parentContext,
            startTime: options.startTime,
          };
          spans.push(recorded);
          return {
            end(endTime?: number) {
              recorded.endTime = endTime;
            },
            isRecording: () => true,
            recordException() {},
            setAttribute(key: string, value: unknown) {
              recorded.attributes[key] = value;
            },
            setStatus() {},
            spanContext: () => ({}),
          };
        },
      }),
    },
  };
}

describe("instrumentation lifecycle spans", () => {
  it("emits Next.js's load and register spans once register() installs a provider", async () => {
    delete (globalThis as Record<symbol, unknown>)[apiSymbol];
    const spans: RecordedSpan[] = [];
    let registerCalls = 0;
    const before = performance.timeOrigin + performance.now();
    await ensureInstrumentationRegistered(
      {
        register() {
          registerCalls++;
          installRecordingProvider(spans);
        },
      },
      `lifecycle-spans-${Math.random()}`,
    );

    expect(registerCalls).toBe(1);
    expect(spans.map((span) => [span.name, span.attributes["next.span_type"]])).toEqual([
      ["load instrumentation module", "Instrumentation.loadModule"],
      ["register instrumentation", "Instrumentation.register"],
    ]);
    const register = spans[1]!;
    // Backdated to register() itself, not to when the spans were emitted.
    expect(register.startTime).toBeGreaterThanOrEqual(before);
    expect(register.endTime).toBeGreaterThanOrEqual(register.startTime!);
    // Roots, like `next start`'s registration at startup.
    expect(spans.every((span) => span.parentContext !== undefined)).toBe(true);
  });
});
