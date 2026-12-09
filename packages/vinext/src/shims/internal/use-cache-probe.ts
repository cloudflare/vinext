/**
 * The dev-only `"use cache"` deadlock probe, shared by the cache runtime (which
 * schedules it) and the dev server (which runs it).
 *
 * Ported from Next.js 16.4.6: packages/next/src/server/use-cache/
 * use-cache-probe-globals.ts and use-cache-probe-scheduler.ts
 * https://github.com/vercel/next.js/pull/93500
 *
 * When a fill has made no progress for `USE_CACHE_PROBE_IDLE_MS`, the cache
 * runtime asks the dev server to run the same call again with a fresh module
 * scope. If it completes there, the hang comes from state the outer render
 * shares with the cache body, most often a module-scoped `Map` of promises
 * used to dedupe fetches, and the fill fails with `UseCacheDeadlockError`
 * instead of waiting out the generic timeout. Next.js runs the probe in a
 * worker thread; vinext runs it in a new Vite ModuleRunner for the RSC
 * environment, which evaluates every module again in the same process.
 * vinext's own AsyncLocalStorage instances live on `globalThis`, so they are
 * shared with that scope, and so is the marker below that keeps a probe from
 * starting another one.
 */
import type { CacheFlightArguments } from "../cache-flight-arguments.js";
import type { HeadersContext } from "../headers.js";
import type { RootParams } from "../root-params.js";
import { getOrCreateAls } from "./als-registry.js";

/** Idle time before a fill is probed (Next.js's `PROBE_THRESHOLD_MS`). */
export const USE_CACHE_PROBE_IDLE_MS = 10_000;
/** Least time a probe needs before the fill timeout (`MIN_PROBE_BUDGET_MS`). */
export const USE_CACHE_PROBE_MIN_BUDGET_MS = 3_000;

export type UseCacheProbeRequest = {
  /** The cache function's server reference: `<module id>#<export name>`. */
  referenceId: string;
  /** The call's arguments, as the cache key encodes them. */
  args: CacheFlightArguments;
  /** The outer request's data, so a private cache reads what it would in the fill. */
  headersContext: HeadersContext | null;
  draftModeCookieHeader: string | null;
  rootParams: RootParams | null;
  /** Time left before the outer fill times out, less a margin. */
  timeoutMs: number;
};

/** Resolves `true` only when the call completed in the fresh scope. */
export type UseCacheProbe = (request: UseCacheProbeRequest) => Promise<boolean>;

const PROBE_KEY = Symbol.for("vinext.useCacheProbe");
const globalWithProbe = globalThis as typeof globalThis & { [PROBE_KEY]?: UseCacheProbe };

/** Installed by the Node dev server; absent in production and in Workers. */
export function getUseCacheProbe(): UseCacheProbe | undefined {
  return globalWithProbe[PROBE_KEY];
}

export function setUseCacheProbe(probe: UseCacheProbe | undefined): void {
  if (probe) globalWithProbe[PROBE_KEY] = probe;
  else delete globalWithProbe[PROBE_KEY];
}

const probeScopeAls = getOrCreateAls<true>("vinext.useCacheProbe.scope.als");

/** Run a probe's call. Fills inside it are neither timed nor probed again. */
export function runInUseCacheProbeScope<T>(fn: () => T): T {
  return probeScopeAls.run(true, fn);
}

export function isInsideUseCacheProbeScope(): boolean {
  return probeScopeAls.getStore() === true;
}
