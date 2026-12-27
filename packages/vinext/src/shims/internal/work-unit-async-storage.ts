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
};

export type PrerenderStore = {
  readonly type: "prerender" | "prerender-client" | "prerender-runtime";
  /** AbortSignal that fires when the prerender is cancelled or completed. */
  readonly renderSignal: AbortSignal;
  /** Optional route identifier for debugging and error messages. */
  readonly route?: string;
  /**
   * Interrupts the owning prerender without exposing a catchable error to user
   * code. The owner calls `onBailout(true)` if the interruption ends the
   * prerender, not when a render error already under way fails it first, and
   * `onBailout(false)` for a read that comes once the render has answered,
   * which can't end it any more.
   */
  readonly signalPrerenderBailout?: (
    expression: string,
    onBailout?: (ended: boolean) => void,
  ) => void;
  /**
   * Fails the owning prerender with `error`, whatever user code does with it,
   * like Next.js's `workStore.invalidDynamicUsageError`.
   */
  readonly signalPrerenderError?: (error: Error) => void;
  /**
   * Holds a bailout signaled meanwhile until `settled` resolves, so the
   * render's answer to an error it is still reporting (a Route Handler's 500
   * after an async `onRequestError`) isn't hidden by a request API read next
   * to the error.
   */
  readonly holdPrerenderBailout?: (settled: Promise<unknown>) => void;
  /**
   * Marks that a Route Handler answered: it returned its Response, or threw
   * an error the route answers with. A request API read before then doesn't
   * end the prerender, as Next.js accepts a Route Handler response completed
   * in its prerender task. A probe deadline reached after the answer fails
   * the probe, unless the route is still reading its body
   * (`trackPrerenderBodyRead`).
   */
  readonly markPrerenderAnswer?: (answer: "response" | "error") => void;
  /**
   * Tracks the route reading its handler's response body, until `reading`
   * settles. A body a request API read left unfinished at a probe deadline
   * makes the route dynamic.
   */
  readonly trackPrerenderBodyRead?: (reading: Promise<unknown>) => void;
  /**
   * Marks that a handler body the route streams ended or failed on its own,
   * while the route may still wait on its cleanup (such as revalidations).
   */
  readonly markPrerenderBodyEnded?: () => void;
  /**
   * Keeps the owning prerender open until `settled` resolves, so a `"use
   * cache"` call that times out fails it even when the page didn't wait on the
   * call, like the `cacheSignal` reads Next.js waits for (`cacheReady()`)
   * before it accepts a prerender.
   */
  readonly trackPrerenderCacheRead?: (settled: Promise<void>) => void;
  /**
   * Counts a `"use cache"` call's read from once its key is built until
   * `settled` resolves, like Next.js's `cacheSignal.beginRead()` and
   * `endRead()`, for `prerenderCacheInputReady`.
   */
  readonly trackPrerenderCacheLookup?: (settled: Promise<void>) => void;
  /**
   * Resolves once no read counted by `trackPrerenderCacheLookup` is pending,
   * after a microtask and a tick, like Next.js's `cacheSignal.inputReady()`.
   */
  readonly prerenderCacheInputReady?: () => Promise<void>;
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

// A dev program reload re-evaluates this module in the same Vite module
// runner, whose `import.meta.hot.data` outlives the re-evaluation. Reuse that
// runner's store so a reload doesn't enrol a new one below every time. Copies
// without `import.meta.hot` (builds, Node's native copy behind an externalized
// handler) and other runners' copies each keep a store of their own.
// The type is spelled out here so the shim type-checks without Vite's HMR
// declarations (scripts/check-shim-types.mjs compiles shims without them).
type WorkUnitHotData = { workUnitAsyncStorage?: WorkUnitAsyncStorage };
const hotData = (import.meta as ImportMeta & { readonly hot?: { readonly data: WorkUnitHotData } })
  .hot?.data;

export const workUnitAsyncStorage: WorkUnitAsyncStorage = hotData
  ? (hotData.workUnitAsyncStorage ??= new AsyncLocalStorage())
  : new AsyncLocalStorage();

// Stays module-local (Sentry resolves this module by specifier), so enrol it
// for scope exit explicitly instead of creating it via `getOrCreateAls`.
registerAlsForScopeExit(workUnitAsyncStorage as unknown as AsyncLocalStorage<never>);

// Legacy name (Next 13.x–14.x)
export const requestAsyncStorage = workUnitAsyncStorage;
