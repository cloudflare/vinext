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
import type { AsyncLocalStorage } from "node:async_hooks";
import { getOrCreateAls } from "./als-registry.js";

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
  /** Interrupts the owning prerender without exposing a catchable error to user code. */
  readonly signalPrerenderBailout?: (expression: string) => void;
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

// Anchored to a global symbol, as Next.js anchors its storage instances
// (getOrCreateGlobalAsyncLocalStorage in app-render/async-local-storage.ts,
// vercel/next.js#97255). A module evaluated twice in one realm (the RSC and
// SSR environments, or a specifier @sentry/nextjs resolves to another copy)
// otherwise holds a storage of its own, and a store entered through one copy
// reads as none through the other.
export const workUnitAsyncStorage: WorkUnitAsyncStorage = getOrCreateAls<WorkUnitStore>(
  "vinext.workUnitAsyncStorage.als",
);

// Legacy name (Next 13.x–14.x)
export const requestAsyncStorage = workUnitAsyncStorage;
