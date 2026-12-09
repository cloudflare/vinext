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
import type { StagedRenderingController } from "./staged-rendering.js";
import type { StagedPrerenderCacheTasks } from "./staged-prerender-cache-tasks.js";

// ── WorkUnitStore discriminated union ───────────────────────────────────

export type RequestStore = {
  readonly type: "request";
  /**
   * A staged render's stage controller (Next.js's
   * `requestStore.stagedRendering`): request APIs wait on its stages and sync
   * IO interrupts the current one.
   */
  readonly stagedRendering?: StagedRenderingController | null;
  /** Aborted on sync IO in an abortable staged render (Next.js's validation render). */
  readonly controller?: AbortController;
  /**
   * In a staged render, the params the build's prerender left to the
   * fallback shell for this path, which resolve after the static stage
   * (Next.js's `requestStore.stagedFallbackParams`).
   */
  readonly stagedFallbackParams?: ReadonlySet<string> | null;
  /**
   * The "use cache" and cached fetch fills a staged navigation counts: a
   * stage waits for them, and its embedded runtime prefetch starts once they
   * settled (Next.js's `requestStore.cacheSignal`, app-render.tsx:1028-1055,
   * v16.4.6). Absent outside a staged navigation.
   */
  readonly cacheTasks?: StagedPrerenderCacheTasks;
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
   * The final prerender's stage controller (Next.js's
   * `prerenderStore.stagedRendering`). Absent in a prospective render.
   */
  readonly stagedRendering?: StagedRenderingController | null;
  /**
   * The render's React abort controller, which sync IO aborts (Next.js's
   * `prerenderStore.controller`). Absent where sync IO isn't tracked, like a
   * prospective render.
   */
  readonly controller?: AbortController;
  /**
   * Records sync IO that cut the prerender short; the owner fails the route
   * with it, as Next.js's `throwIfSyncIOUsed`.
   */
  readonly onSyncIO?: (error: Error) => void;
  /**
   * Whether sync IO still counts. vinext's first Cache Components prerender
   * resolves `connection()` and request data instead of leaving holes, so
   * once it turned dynamic, sync IO after them isn't the static render's;
   * the shell rendered next decides. Next.js has no such render.
   */
  readonly isSyncIOTracked?: () => boolean;
  /**
   * The "use cache" and cached fetch reads a staged prerender waits for
   * before its task boundary cuts it off, as vinext's reads can outlast the
   * microtasks Next.js's prefilled ones resolve in.
   */
  readonly cacheTasks?: StagedPrerenderCacheTasks;
  /**
   * A client prerender's input that never settles (`io()` in a Client
   * Component): its owner then ends the HTML render on a later task, as
   * Next.js aborts its final client prerender after the task it started in.
   */
  readonly onHangingInput?: () => void;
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
