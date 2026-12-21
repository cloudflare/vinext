/**
 * Shim for next/dist/server/app-render/work-unit-async-storage.external
 * and next/dist/client/components/request-async-storage.external
 *
 * Tracks the current rendering context type so that dynamic APIs
 * (io, headers, cookies, etc.) can branch on whether they're
 * inside a request, prerender, cache scope, or other context.
 *
 * Used by: @sentry/nextjs (runtime resolve for request context injection),
 * io() for hanging-promise behavior during prerendering.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { registerAlsForScopeExit } from "./als-registry.js";

// ── WorkUnitStore discriminated union ───────────────────────────────────

export type RequestStore = {
  readonly type: "request";
  /** Optional route identifier for error messages, resolved when read. */
  readonly route?: string | (() => string);
  /**
   * Set for a dev page render, like the `cacheSignal` and render stage Next.js
   * puts on the request store of its staged dev render. Only such a render arms
   * the `"use cache"` fill timeout: route handlers, Server Actions and the
   * render after an action don't. `dynamic` is set once the render reaches what
   * Next.js calls the Dynamic stage, where a fill arms no timeout. Each page
   * render starts with its own, so what middleware did earlier in the request
   * doesn't count.
   */
  readonly devRenderStage?: { dynamic: boolean };
};

export type PrerenderStore = {
  readonly type: "prerender" | "prerender-client" | "prerender-runtime";
  /** AbortSignal that fires when the prerender is cancelled or completed. */
  readonly renderSignal: AbortSignal;
  /** Optional route identifier for debugging and error messages. */
  readonly route?: string;
  /** Interrupts the owning prerender without exposing a catchable error to user code. */
  readonly signalPrerenderBailout?: (expression: string) => void;
  /**
   * Fails the owning prerender with `error`, whatever user code does with it,
   * like Next.js's `workStore.invalidDynamicUsageError`.
   */
  readonly signalPrerenderError?: (error: Error) => void;
  /**
   * Keeps the owning prerender open until `settled` resolves, so a `"use
   * cache"` call that times out fails it even when the page didn't wait on the
   * call, like the `cacheSignal` reads Next.js waits for (`cacheReady()`)
   * before it accepts a prerender.
   */
  readonly trackPrerenderCacheRead?: (settled: Promise<void>) => void;
};

export type CacheStore = {
  readonly type: "cache" | "private-cache" | "unstable-cache";
};

export type GenerateStaticParamsStore = {
  readonly type: "generate-static-params";
};

export type PrerenderLegacyStore = {
  readonly type: "prerender-legacy";
};

/**
 * Discriminated union of all known work unit types.
 * Matches Next.js's WorkUnitStore: packages/next/src/server/app-render/work-unit-async-storage.external.ts
 */
export type WorkUnitStore =
  | RequestStore
  | PrerenderStore
  | CacheStore
  | GenerateStaticParamsStore
  | PrerenderLegacyStore;

export type WorkUnitAsyncStorage = AsyncLocalStorage<WorkUnitStore>;

export const workUnitAsyncStorage: WorkUnitAsyncStorage = new AsyncLocalStorage();

// Stays module-local (Sentry resolves this module by specifier), so enrol it
// for scope exit explicitly instead of creating it via `getOrCreateAls`.
registerAlsForScopeExit(workUnitAsyncStorage as unknown as AsyncLocalStorage<never>);

/** The stage of the dev page render running here, if any. */
export function getDevRenderStage(): { dynamic: boolean } | undefined {
  const store = workUnitAsyncStorage.getStore();
  return store?.type === "request" ? store.devRenderStage : undefined;
}

/**
 * Moves the dev page render running here, if any, into the Dynamic stage:
 * what the resolution of `connection()` or of an uncached fetch means in
 * Next.js.
 */
export function enterDevDynamicRenderStage(): void {
  const stage = getDevRenderStage();
  if (stage) stage.dynamic = true;
}

// Legacy name (Next 13.x–14.x)
export const requestAsyncStorage = workUnitAsyncStorage;
