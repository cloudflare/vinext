/**
 * When instrumentation.ts loaded, for Next.js's `load instrumentation module`
 * span (see instrumentation-runtime.ts).
 *
 * A production entry imports instrumentation.ts statically, so it loads with
 * the entry. The entry imports `instrumentation-load-start` right before it
 * and `instrumentation-load-end` right after: ES modules evaluate static
 * imports in order, so the two marks bracket the module's own evaluation and
 * its dependencies'. In development the runtime imports it through the module
 * runner and times that import directly.
 */

export type InstrumentationLoadTiming = { endTime: number; startTime: number };

const TIMING_KEY = Symbol.for("vinext.instrumentation.loadTiming");

type TimingGlobal = typeof globalThis & {
  [TIMING_KEY]?: { endTime?: number; startTime?: number };
};

export function getInstrumentationTimestamp(): number {
  // Date.now() counts as synchronous I/O while Cache Components render.
  return performance.timeOrigin + performance.now();
}

export function markInstrumentationLoad(edge: "end" | "start"): void {
  const timing = ((globalThis as TimingGlobal)[TIMING_KEY] ??= {});
  if (edge === "start") timing.startTime = getInstrumentationTimestamp();
  else timing.endTime = getInstrumentationTimestamp();
}

/** The timing the entry's marks recorded, once; null without both marks. */
export function takeInstrumentationLoadTiming(): InstrumentationLoadTiming | null {
  const global = globalThis as TimingGlobal;
  const timing = global[TIMING_KEY];
  if (timing?.startTime === undefined || timing.endTime === undefined) return null;
  delete global[TIMING_KEY];
  return { endTime: timing.endTime, startTime: timing.startTime };
}
