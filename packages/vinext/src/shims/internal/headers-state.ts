/**
 * Request state behind next/headers' dynamic-usage tracking.
 *
 * Kept apart from the headers()/cookies() implementation in ../headers.ts so
 * the SSR environment, which only marks and observes dynamic usage, does not
 * load it. The state lives on globalThis (see the note below), so every copy of
 * this module shares it.
 */

import type { RenderRequestApiKind } from "../../server/cache-proof.js";
import type { HeadersContext } from "../headers.js";
import { patternToNextRoute } from "../../routing/route-pattern.js";
import { getOrCreateAls } from "./als-registry.js";
import { getAfterPhaseRoute } from "./request-api-phase.js";
import {
  createRequestApiInPrivateUseCacheError,
  createRequestApiInUnstableCacheError,
  createRequestApiInUseCacheError,
  createRouteHandlerRequestInUnstableCacheError,
  createRouteHandlerRequestInUseCacheError,
  type CacheScopeRequestApi,
} from "./cache-scope-messages.js";
import {
  ensureRenderDynamicLatch,
  getRequestContext,
  isInsideUnifiedScope,
} from "../unified-request-context.js";

export type HeadersAccessPhase = "render" | "action" | "route-handler";

/**
 * Whether the current render has used a dynamic API. Unlike
 * `dynamicUsageDetected`, nothing clears it, and one object is shared by every
 * child scope of the request, so usage inside isolated scopes (such as the
 * layout probe) stays visible to later readers.
 */
export type RenderDynamicLatch = {
  dynamic: boolean;
  listeners: Set<() => void>;
};

export function createRenderDynamicLatch(): RenderDynamicLatch {
  return { dynamic: false, listeners: new Set() };
}

export type VinextHeadersShimState = {
  headersContext: HeadersContext | null;
  dynamicUsageDetected: boolean;
  renderDynamicLatch: RenderDynamicLatch;
  renderRequestApiUsage: Set<RenderRequestApiKind>;
  connectionProbe: ConnectionProbeState | null;
  /** Error recorded by throwIfInsideCacheScope for dev diagnostics, persists even if caught by user code. */
  invalidDynamicUsageError: unknown;
  pendingSetCookies: string[];
  draftModeCookieHeader: string | null;
  phase: HeadersAccessPhase;
  /**
   * The pattern of the App Router route the request renders, such as
   * `/blog/:slug`, which cache-scope errors name, like Next.js's
   * `workStore.route`. Null until routing matches one.
   */
  routePattern: string | null;
};

export type ConnectionProbeState = {
  active: boolean;
  dynamicUsageTarget: VinextHeadersShimState;
  interrupted: boolean;
  interrupt: () => void;
};

export type ConnectionProbeResult<T> =
  | {
      completed: true;
      result: T;
    }
  | {
      completed: false;
    };

// NOTE:
// - This shim can be loaded under multiple module specifiers in Vite's
//   multi-environment setup (RSC/SSR). Store the AsyncLocalStorage on
//   globalThis so `connection()` (next/server) and `consumeDynamicUsage()`
//   (next/headers) always share it.
// - We use AsyncLocalStorage so concurrent requests don't stomp each other's
//   headers/cookies/dynamic-usage state.
const _FALLBACK_KEY = Symbol.for("vinext.nextHeadersShim.fallback");
const _g = globalThis as unknown as Record<PropertyKey, unknown>;
export const headersShimAls = getOrCreateAls<VinextHeadersShimState>("vinext.nextHeadersShim.als");

const _fallbackState = (_g[_FALLBACK_KEY] ??= {
  headersContext: null,
  dynamicUsageDetected: false,
  renderDynamicLatch: createRenderDynamicLatch(),
  renderRequestApiUsage: new Set<RenderRequestApiKind>(),
  connectionProbe: null,
  invalidDynamicUsageError: null,
  pendingSetCookies: [],
  draftModeCookieHeader: null,
  phase: "render",
  routePattern: null,
} satisfies VinextHeadersShimState) as VinextHeadersShimState;

export function getHeadersShimState(): VinextHeadersShimState {
  if (isInsideUnifiedScope()) {
    return getRequestContext();
  }
  return headersShimAls.getStore() ?? _fallbackState;
}

/**
 * Dynamic usage flag — set when a component calls connection(), cookies(),
 * headers(), or noStore() during rendering. When true, ISR caching is
 * bypassed and the response gets Cache-Control: no-store.
 */
// (stored on _state)

/**
 * Mark the current render as requiring dynamic (uncached) rendering.
 * Called by connection(), cookies(), headers(), and noStore().
 */
export function markDynamicUsage(): void {
  const state = getHeadersShimState();
  if (state.headersContext?.forceStatic) {
    return;
  }
  state.dynamicUsageDetected = true;
  // A probe scope cloned before an HMR update may not share its parent's
  // latch, so latch each propagation target too. Set every flag before any
  // listener runs.
  const latches = [ensureRenderDynamicLatch(state)];
  forEachConnectionProbeTarget(state, (target) => {
    target.dynamicUsageDetected = true;
    latches.push(ensureRenderDynamicLatch(target));
  });
  for (const latch of latches) {
    latchRenderDynamic(latch);
  }
}

function latchRenderDynamic(latch: RenderDynamicLatch): void {
  if (latch.dynamic) return;
  latch.dynamic = true;
  const listeners = [...latch.listeners];
  latch.listeners.clear();
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      // Listeners are never notified again, so one failing must not skip the
      // rest, and its error isn't the dynamic API caller's to handle.
      console.error(error);
    }
  }
}

/** Whether the current render has used a dynamic API at any point so far. */
export function isRenderDynamicLatched(): boolean {
  return ensureRenderDynamicLatch(getHeadersShimState()).dynamic;
}

/**
 * Call `listener` once when the current render first uses a dynamic API.
 * Returns an unsubscribe function. The listener never runs if the render is
 * already latched; check `isRenderDynamicLatched()` first.
 */
export function onRenderDynamicLatched(listener: () => void): () => void {
  const latch = ensureRenderDynamicLatch(getHeadersShimState());
  if (latch.dynamic) return () => {};
  latch.listeners.add(listener);
  return () => {
    latch.listeners.delete(listener);
  };
}

function forEachConnectionProbeTarget(
  state: VinextHeadersShimState,
  visit: (target: VinextHeadersShimState) => void,
): void {
  let target = state.connectionProbe?.dynamicUsageTarget ?? null;
  const seen = new Set<VinextHeadersShimState>([state]);
  while (target && !seen.has(target)) {
    seen.add(target);
    visit(target);
    target = target.connectionProbe?.dynamicUsageTarget ?? null;
  }
}

function propagateInvalidDynamicUsageError(state: VinextHeadersShimState, error: unknown): void {
  forEachConnectionProbeTarget(state, (target) => {
    if (target.invalidDynamicUsageError == null) {
      target.invalidDynamicUsageError = error;
    }
  });
}

/**
 * Record an invalid dynamic API use on `state`, keeping the first one, like
 * Next.js's `workStore.invalidDynamicUsageError ??= error`.
 */
export function recordInvalidDynamicUsageError(
  state: VinextHeadersShimState,
  error: unknown,
): void {
  state.invalidDynamicUsageError ??= error;
  propagateInvalidDynamicUsageError(state, error);
}

export function markRenderRequestApiUsage(kind: RenderRequestApiKind): void {
  getHeadersShimState().renderRequestApiUsage.add(kind);
}

export function throwIfStaticGenerationAccessError(): void {
  const accessError = getHeadersShimState().headersContext?.accessError;
  if (accessError) {
    throw accessError;
  }
}

/** Whether `error` is the error a `dynamic = "error"` render throws on a dynamic API read. */
export function isStaticGenerationAccessError(error: unknown): error is Error {
  const accessError = getHeadersShimState().headersContext?.accessError;
  return accessError !== undefined && error === accessError;
}

// ---------------------------------------------------------------------------
// Cache scope detection — checks whether we're inside "use cache" or
// unstable_cache() by reading ALS instances stored on globalThis via Symbols.
// This avoids circular imports between headers.ts, cache.ts, and cache-runtime.ts.
// The ALS instances are registered by cache-runtime.ts and cache.ts respectively.
// ---------------------------------------------------------------------------

/** Symbol used by cache-runtime.ts to store the "use cache" ALS on globalThis */
const _USE_CACHE_ALS_KEY = Symbol.for("vinext.cacheRuntime.contextAls");
/** Symbol used by cache.ts to store the unstable_cache ALS on globalThis */
const _UNSTABLE_CACHE_ALS_KEY = Symbol.for("vinext.unstableCache.als");
/** Symbol used by cache.ts for the "use cache" scope an unstable_cache callback started in */
const _UNSTABLE_CACHE_CALLBACK_ALS_KEY = Symbol.for("vinext.unstableCache.callbackAls");

type UseCacheGuardContext = {
  variant?: unknown;
  invalidDynamicUsageError?: unknown;
  requestCookies?: Map<string, string>;
  requestHeaders?: Headers;
};

/** A "use cache: private" execution's context, as the request APIs read it. */
export type PrivateUseCacheScope = {
  /** The request's cookies, copied when the invocation began. */
  requestCookies?: Map<string, string>;
  /** The request's headers, as `headers()` reads them, taken with the cookies. */
  requestHeaders?: Headers;
};

function _getGlobalCacheScopeStore(key: symbol): unknown {
  const value = Reflect.get(globalThis, key);
  if (!value || typeof value !== "object") return null;

  const getStore = Reflect.get(value, "getStore");
  if (typeof getStore !== "function") return null;

  return getStore.call(value);
}

function _getUseCacheGuardContext(): UseCacheGuardContext | null {
  const store = _getGlobalCacheScopeStore(_USE_CACHE_ALS_KEY);
  if (!store || typeof store !== "object") return null;
  return store;
}

/**
 * The active "use cache: private" scope's context, one object per execution,
 * or null. Like Next.js's private-cache work unit, which runs in the render
 * phase, it reads request cookies read-only, even inside a Server Action or
 * Route Handler.
 */
export function getPrivateUseCacheScope(): PrivateUseCacheScope | null {
  const ctx = _getUseCacheGuardContext();
  return ctx?.variant === "private" ? ctx : null;
}

function _isInsideUnstableCache(): boolean {
  return _getGlobalCacheScopeStore(_UNSTABLE_CACHE_ALS_KEY) === true;
}

/**
 * Whether an unstable_cache() callback is the innermost cache scope: no
 * "use cache" function was entered from it. Next.js's request APIs switch on
 * the innermost work unit, so this callback inside a "use cache" function
 * gets the unstable_cache() error.
 */
function _isInnermostUnstableCache(cacheCtx: UseCacheGuardContext | null): boolean {
  if (!_isInsideUnstableCache()) return false;
  const callback = _getGlobalCacheScopeStore(_UNSTABLE_CACHE_CALLBACK_ALS_KEY);
  if (!callback || typeof callback !== "object") return cacheCtx === null;
  return (Reflect.get(callback, "useCacheContext") ?? null) === cacheCtx;
}

/** Whether work is executing inside a cache boundary that owns its reuse. */
export function isInsideAnyCacheScope(): boolean {
  return _getUseCacheGuardContext() !== null || _isInsideUnstableCache();
}

/**
 * Whether the innermost cache scope is a "use cache" or "use cache: private"
 * function, like Next.js's `cache`/`private-cache` work unit. An
 * unstable_cache() callback is its own work unit, also inside one.
 */
export function isInsideUseCacheFunction(): boolean {
  const cacheCtx = _getUseCacheGuardContext();
  return cacheCtx !== null && !_isInnermostUnstableCache(cacheCtx);
}

/**
 * True while a file-level "use cache" layout or template renders. Vinext
 * renders their default export uncached (use-cache-callable.ts), so, unlike in
 * Next.js, `cacheLife()`/`cacheTag()` there run outside a cache scope: they
 * keep their request-scoped life and no-op instead of throwing.
 */
const uncachedUseCacheExportAls = getOrCreateAls<boolean>("vinext.uncachedUseCacheExport.als");

export function runInUncachedUseCacheExport<T>(fn: () => T): T {
  return uncachedUseCacheExportAls.run(true, fn);
}

export function isInsideUncachedUseCacheExport(): boolean {
  return uncachedUseCacheExportAls.getStore() === true;
}

/** Name the App Router route the request renders in cache-scope errors. */
export function setRequestRoutePattern(pattern: string | null): void {
  getHeadersShimState().routePattern = pattern;
}

/** The App Router route recorded for cache-scope errors, or null. */
export function getRequestRoutePattern(): string | null {
  return getHeadersShimState().routePattern;
}

/**
 * The route cache-scope and revalidation errors name, in Next.js route syntax
 * (`/blog/[slug]`), as Next.js names its work store's route: the route whose
 * `generateStaticParams` runs, else the App Router route the request renders.
 * Undefined when neither is known.
 */
export function getCacheScopeRoute(
  state: VinextHeadersShimState = getHeadersShimState(),
): string | undefined {
  const pattern = state.headersContext?.staticParamsRoute ?? state.routePattern;
  return pattern == null ? undefined : patternToNextRoute(pattern);
}

/**
 * Record an error thrown by a request API inside a "use cache" scope on that
 * scope and on the request, so it survives user try/catch (the scope does not
 * store its result) and can be forwarded to the dev overlay on client-side
 * navigations.
 * Ported from Next.js: workStore.invalidDynamicUsageError assignment in
 * packages/next/src/server/app-render/app-render.tsx
 * https://github.com/vercel/next.js/commit/f5e54c06726b571a042fce67417e40a29f6b8689
 */
export function recordUseCacheInvalidDynamicUsageError(error: Error): void {
  try {
    // The first violation wins, as Next.js keeps it with
    // `workStore.invalidDynamicUsageError ??= error`.
    const cacheCtx = _getUseCacheGuardContext();
    if (cacheCtx) cacheCtx.invalidDynamicUsageError ??= error;
    const ctx = getRequestContext();
    if (ctx) ctx.invalidDynamicUsageError ??= error;
    propagateInvalidDynamicUsageError(getHeadersShimState(), error);
  } catch {
    // Ignore — best-effort recording for dev diagnostics
  }
}

function throwUseCacheError(error: Error): never {
  recordUseCacheInvalidDynamicUsageError(error);
  throw error;
}

function throwUnstableCacheError(error: Error): never {
  try {
    const ctx = getRequestContext();
    if (ctx) ctx.invalidDynamicUsageError = error;
    propagateInvalidDynamicUsageError(getHeadersShimState(), error);
  } catch {
    // Ignore — best-effort recording for dev diagnostics
  }
  throw error;
}

/**
 * Throw if the current execution is inside a cache scope that rejects `api`:
 * a public "use cache" or unstable_cache() rejects every request API, and
 * "use cache: private" rejects `connection()` and draft mode toggles. Keeps
 * request-specific data from being frozen into cached results. The innermost
 * scope decides the error, as Next.js switches on its innermost work unit.
 */
export function throwIfInsideCacheScope(api: CacheScopeRequestApi): void {
  const cacheCtx = _getUseCacheGuardContext();
  if (_isInnermostUnstableCache(cacheCtx)) {
    throwUnstableCacheError(createRequestApiInUnstableCacheError(api, getCacheScopeRoute()));
  }
  if (cacheCtx === null) return;
  if (cacheCtx.variant !== "private") {
    throwUseCacheError(createRequestApiInUseCacheError(api, getCacheScopeRoute()));
  }
  // Next.js checks `dynamic = "error"` before the private-cache work unit
  // (request/connection.ts, request/draft-mode.ts), so its bailout wins.
  if (getHeadersShimState().headersContext?.accessError) return;
  const error = createRequestApiInPrivateUseCacheError(api, getCacheScopeRoute());
  if (error) throwUseCacheError(error);
}

/**
 * Throw if a Route Handler reads request data (`expression`, such as
 * `request.cookies`) inside "use cache", "use cache: private" or
 * unstable_cache(). Unlike `cookies()`/`headers()`, the request object's
 * reads are rejected in a private cache too. As in Next.js, the error is
 * thrown without being recorded, so a cached function that catches it can
 * still return.
 * Ported from Next.js: trackDynamic() in
 * packages/next/src/server/route-modules/app-route/module.ts
 */
export function throwIfRouteHandlerRequestInsideCacheScope(expression: string): void {
  const cacheCtx = _getUseCacheGuardContext();
  if (_isInnermostUnstableCache(cacheCtx)) {
    throw createRouteHandlerRequestInUnstableCacheError(getCacheScopeRoute(), expression);
  }
  if (cacheCtx !== null) {
    throw createRouteHandlerRequestInUseCacheError(getCacheScopeRoute(), expression);
  }
}

const AFTER_DOCS = "See more info here: https://nextjs.org/docs/app/api-reference/functions/after";

/**
 * The error a request API throws in the `after()` work of a page render once
 * its response has closed, or null where the API is allowed. Inside a cache
 * scope the API keeps the scope's own errors, as Next.js's cache stores run in
 * the `render` phase.
 *
 * Ported from Next.js: isRequestApiAllowedInCurrentPhase in
 * packages/next/src/server/request/utils.ts, with the messages of
 * request/headers.ts, request/cookies.ts, request/connection.ts, request/io.ts and
 * request/cache-stages.ts.
 */
export function getAfterPhaseRequestApiError(
  api: "headers" | "cookies" | "connection" | "io" | "prefetch" | "navigation",
): Error | null {
  const route = getAfterPhaseRoute();
  if (route === null || isInsideAnyCacheScope()) return null;
  const used = `Route ${route} used \`${api}()\` inside \`after()\` while rendering.`;
  switch (api) {
    case "headers":
    case "cookies":
      return new Error(
        `${used} This is not supported. If you need this data inside an \`after()\` callback, use \`${api}()\` outside of the callback. ${AFTER_DOCS}`,
      );
    case "connection":
      return new Error(
        `${used} The \`connection()\` function is used to indicate the subsequent code must only run when there is an actual Request, but \`after()\` executes after the request, so this function is not allowed in this scope. ${AFTER_DOCS}`,
      );
    case "io":
      return new Error(`${used} The \`io()\` function is not allowed in this scope. ${AFTER_DOCS}`);
    case "prefetch":
      return new Error(
        `${used} The \`prefetch()\` function is used to indicate the subsequent code must not run in the app shell, but \`after()\` executes after the request, so this function is not allowed in this scope. ${AFTER_DOCS}`,
      );
    case "navigation":
      return new Error(
        `${used} The \`navigation()\` function is used to indicate the subsequent code must only run during an actual navigation, but \`after()\` executes after the request, so this function is not allowed in this scope. ${AFTER_DOCS}`,
      );
  }
}

export function getHeadersAccessPhase(): HeadersAccessPhase {
  return getHeadersShimState().phase;
}
