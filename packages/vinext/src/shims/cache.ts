/**
 * next/cache shim
 *
 * Provides the Next.js caching API surface: revalidateTag, revalidatePath,
 * unstable_cache. Backed by a pluggable CacheHandler that defaults to
 * in-memory but can be swapped for Cloudflare KV, Redis, DynamoDB, etc.
 *
 * The CacheHandler interface matches Next.js 16's CacheHandler class, so
 * existing community adapters (@neshca/cache-handler, @opennextjs/aws, etc.)
 * can be used directly.
 *
 * Recommended configuration is declarative, via the `cache` option on the
 * `vinext()` plugin in vite.config.ts:
 *   import { kvDataAdapter } from '@vinext/cloudflare/cache/kv-data-adapter';
 *   vinext({ cache: { data: kvDataAdapter({ binding: 'VINEXT_KV_CACHE' }) } })
 *
 * The imperative `setCacheHandler` / `setDataCacheHandler` setters are
 * deprecated for consumers and retained for backwards compatibility.
 */

import {
  getAfterPhaseRequestApiError,
  getHeadersAccessPhase,
  isDraftModeEnabled,
  isInsideAnyCacheScope,
  markDynamicUsage as _markDynamic,
} from "./headers.js";
import { getOrCreateAls } from "./internal/als-registry.js";
import {
  getCacheScopeRoute,
  isInsideUncachedUseCacheExport,
  isInsideUseCacheFunction,
  recordUseCacheInvalidDynamicUsageError,
} from "./internal/headers-state.js";
import { isInPageRenderPhase } from "./internal/request-api-phase.js";
import {
  createCacheLifeOutsideUseCacheError,
  createCacheTagOutsideUseCacheError,
  createRevalidateDuringRenderError,
  createRevalidateInBuildTimeGeneratorError,
  createRevalidateInCachedFunctionError,
} from "./internal/cache-scope-messages.js";
import { sha256Hex } from "../utils/hash.js";
import { isInsideUnifiedScope, getRequestContext } from "./unified-request-context.js";
import { cacheForRequest } from "./cache-for-request.js";
import { workUnitAsyncStorage, type WorkUnitStore } from "./internal/work-unit-async-storage.js";
import { makeHangingPromise } from "./internal/make-hanging-promise.js";
import { isInsideWorkStoreScope } from "./internal/work-store-scope.js";
import { encodeCacheTag, encodeCacheTags } from "../utils/encode-cache-tag.js";
import {
  getDataCacheHandler,
  getUseCacheHandlers,
  type CachedFetchValue,
  type CacheHandlerValue,
} from "./cache-handler.js";
import { getRequestExecutionContext } from "./request-context.js";
import { isStagedCacheabilityProbeActive } from "./cacheability-classification.js";
import { isPathKnownNotEdgeCached } from "./cdn-purge-routes.js";
import {
  addCollectedRequestTags,
  getCurrentFetchSoftTags,
  runWithDetachedFetchObservations,
} from "./fetch-cache-state.js";
import {
  ACTION_DID_REVALIDATE_DYNAMIC_ONLY,
  ACTION_DID_REVALIDATE_STATIC_AND_DYNAMIC,
  _hasPendingRevalidatedTag,
  _isOnDemandRevalidate,
  _markPendingRevalidatedTag,
  _queuePendingCdnTagInvalidation,
  _queuePendingRevalidation,
  _revalidateCdnTags,
  _setRequestScopedCacheLife,
  cacheLifeProfiles,
  getRegisteredCacheContext,
  markActionRevalidation,
  runWithDetachedCacheObservations,
  shouldServeStaleUnstableCacheEntry,
  type CacheLifeConfig,
} from "./cache-request-state.js";

export * from "./cache-handler.js";
export * from "./cache-request-state.js";

const _g = globalThis as unknown as Record<PropertyKey, unknown>;

// ---------------------------------------------------------------------------
// Request-scoped ExecutionContext ALS
//
// Re-exported from request-context.ts — the canonical implementation.
// These exports are kept here for backward compatibility with any code that
// imports them from "next/cache".
// ---------------------------------------------------------------------------

export type { ExecutionContextLike } from "./request-context.js";
export { runWithExecutionContext, getRequestExecutionContext } from "./request-context.js";

function scheduleRevalidation(promise: Promise<void>): undefined {
  const executionContext = getRequestExecutionContext();
  const queued = _queuePendingRevalidation(promise);
  if (executionContext) {
    executionContext.waitUntil(promise);
  } else if (!queued) {
    void promise.catch((error) => {
      console.error("[vinext] cache revalidation failed:", error);
    });
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Public API — what app code imports from 'next/cache'
// ---------------------------------------------------------------------------

function isInsideCachedFunction(): boolean {
  const type = workUnitAsyncStorage.getStore()?.type;
  return (
    type === "cache" ||
    type === "private-cache" ||
    type === "unstable-cache" ||
    isInsideAnyCacheScope()
  );
}

// Next.js rejects revalidation inside a cached function, inside
// `generateStaticParams` and while a page renders, checking the innermost
// work unit first: a cached function the generator calls gets the cached
// function's error. Server Actions, Route Handlers, middleware and `after()`
// callbacks may revalidate.
// Ported from Next.js: revalidate() in
// packages/next/src/server/web/spec-extension/revalidate.ts
function throwIfRevalidationNotAllowed(expression: string): void {
  if (isInsideCachedFunction()) {
    throw createRevalidateInCachedFunctionError(getCacheScopeRoute(), expression);
  }
  if (!isInsideUnifiedScope()) return;
  const state = getRequestContext();
  if (state.headersContext?.staticParamsRoute !== undefined) {
    throw createRevalidateInBuildTimeGeneratorError(
      getCacheScopeRoute(state),
      expression,
      "generateStaticParams",
    );
  }
  if (isInPageRenderPhase()) {
    throw createRevalidateDuringRenderError(getCacheScopeRoute(state), expression);
  }
}

/**
 * Revalidate cached data associated with a specific cache tag.
 *
 * Works with both `fetch(..., { next: { tags: ['myTag'] } })` and
 * `unstable_cache(fn, keys, { tags: ['myTag'] })`.
 *
 * Next.js 16 updated signature: accepts a cacheLife profile as second argument
 * for stale-while-revalidate (SWR) behavior. The single-argument form is
 * deprecated but still supported for backward compatibility.
 *
 * @param tag - Cache tag to revalidate
 * @param profile - cacheLife profile name (e.g. 'max', 'hours') or inline { expire: number }
 */
export function revalidateTag(tag: string, profile?: string | { expire?: number }): undefined {
  throwIfRevalidationNotAllowed(`revalidateTag(${JSON.stringify(tag)})`);
  if (isStagedCacheabilityProbeActive()) {
    _markDynamic();
    return undefined;
  }
  // Resolve the profile to durations for the handler
  let durations: { expire?: number } | undefined;
  if (typeof profile === "string") {
    const resolved = cacheLifeProfiles[profile];
    if (resolved) {
      durations = { expire: resolved.expire };
    }
  } else if (profile && typeof profile === "object") {
    durations = profile;
  }
  // Notify the client router whenever the server-side cache is fully
  // invalidated (no SWR window). An unknown profile name resolves to no
  // durations, in which case the handler treats it as a full invalidation —
  // so we mark here too, matching what actually happens server-side.
  if (!profile || !durations || durations.expire === 0) {
    markActionRevalidation(ACTION_DID_REVALIDATE_STATIC_AND_DYNAMIC);
  }
  const encodedTag = encodeCacheTag(tag);
  _markPendingRevalidatedTag(encodedTag);
  return scheduleTagInvalidation(encodedTag, durations);
}

/**
 * Invalidate one already-encoded tag across both cache layers.
 *
 * Ordering is intentional and load-bearing: invalidate the data cache store
 * FIRST (covers fetch data, `"use cache"`, and page entries stored there by the
 * default CDN adapter), THEN ask the CDN adapter to purge its edge (a no-op for
 * the default adapter). Purging the edge before the store is invalidated would
 * let the edge re-fetch and re-cache stale data.
 *
 * The data cache is invalidated right away, so reads later in the same action
 * see it. Inside a Server Action or Route Handler the purge waits for the
 * request boundary, which sends one batched adapter call per profile.
 */
function scheduleTagInvalidation(encoded: string, durations?: { expire?: number }): undefined {
  const dataInvalidation = invalidateDataCacheTag(encoded, durations);
  if (_queuePendingCdnTagInvalidation(encoded, durations, dataInvalidation)) {
    return scheduleRevalidation(dataInvalidation);
  }
  return scheduleRevalidation(dataInvalidation.then(() => _revalidateCdnTags(encoded, durations)));
}

async function invalidateDataCacheTag(
  encoded: string,
  durations?: { expire?: number },
): Promise<void> {
  // Plain "use cache" entries may live in an isolate-local handler of their own,
  // next to the data cache adapter; Next.js revalidates every cache handler.
  await Promise.all(
    getUseCacheHandlers().map((handler) => handler.revalidateTag(encoded, durations)),
  );
}

/**
 * Revalidate cached data associated with a specific path.
 *
 * Invalidation works through implicit tags generated at render time by
 * `buildAppPageCacheTags`, matching Next.js's getDerivedTags:
 *
 * - `type: "layout"` → invalidates `_N_T_<path>/layout`, cascading to all
 *   descendant pages (they carry ancestor layout tags from render time).
 * - `type: "page"` → invalidates `_N_T_<path>/page`, targeting only the
 *   exact route's page component.
 * - No type → invalidates `_N_T_<path>` (broader, exact path).
 *
 * The `type` parameter is App Router only — Pages Router does not generate
 * layout/page hierarchy tags, so only no-type invalidation applies there.
 */
export function revalidatePath(path: string, type?: "page" | "layout"): undefined {
  throwIfRevalidationNotAllowed(`revalidatePath(${JSON.stringify(path)})`);
  if (isStagedCacheabilityProbeActive()) {
    _markDynamic();
    return undefined;
  }
  markActionRevalidation(ACTION_DID_REVALIDATE_STATIC_AND_DYNAMIC);
  // Strip trailing slash so root "/" becomes "" — avoids double-slash in _N_T_//layout
  const stem = path.endsWith("/") ? path.slice(0, -1) : path;
  const tag = type ? `_N_T_${stem}/${type}` : `_N_T_${stem || "/"}`;
  const encodedTag = encodeCacheTag(tag);
  _markPendingRevalidatedTag(encodedTag);
  if (isPathKnownNotEdgeCached(stem || "/")) {
    // Only force-dynamic routes serve this path, so no edge entry carries the
    // tag. Skip the rate-limited CDN purge; the data cache still needs it.
    return scheduleRevalidation(invalidateDataCacheTag(encodedTag));
  }
  return scheduleTagInvalidation(encodedTag);
}

/**
 * No-op shim for API compatibility.
 *
 * In Next.js, calling `refresh()` inside a Server Action triggers a
 * client-side router refresh so the user immediately sees updated data.
 * vinext reports the dynamic-only invalidation through the Server Action
 * response header that the client router already understands.
 */
export function refresh(): void {
  markActionRevalidation(ACTION_DID_REVALIDATE_DYNAMIC_ONLY);
}

/**
 * Expire a cache tag immediately (Next.js 16).
 *
 * Server Actions-only API that expires a tag so the next request
 * fetches fresh data. Unlike `revalidateTag`, which uses stale-while-revalidate,
 * `updateTag` invalidates synchronously within the same request context.
 *
 * Throws if called outside a Server Action — e.g. from a Route Handler or
 * during render — matching Next.js's enforcement. For Route Handlers, callers
 * should use `revalidateTag` instead.
 *
 * @see https://nextjs.org/docs/app/api-reference/functions/updateTag
 */
export function updateTag(tag: string): undefined {
  if (getHeadersAccessPhase() !== "action") {
    throw new Error(
      "updateTag can only be called from within a Server Action. " +
        "To invalidate cache tags in Route Handlers or other contexts, use revalidateTag instead. " +
        "See more info here: https://nextjs.org/docs/app/api-reference/functions/updateTag",
    );
  }
  markActionRevalidation(ACTION_DID_REVALIDATE_STATIC_AND_DYNAMIC);
  // Expire the tag immediately (same as revalidateTag without SWR)
  const encodedTag = encodeCacheTag(tag);
  _markPendingRevalidatedTag(encodedTag);
  return scheduleTagInvalidation(encodedTag);
}

/**
 * Opt out of static rendering and indicate a particular component should not be cached.
 *
 * Without Cache Components this marks the render dynamic, so the page is not
 * stored. With Cache Components it does nothing, as in Next.js: its prerenders
 * ignore it, and on a request it doesn't make the page dynamic, so the page
 * stays static and cacheable.
 * Source: https://github.com/vercel/next.js/blob/canary/packages/next/src/server/web/spec-extension/unstable-no-store.ts
 */
export function unstable_noStore(): void {
  if (isInsideUnstableCacheScope()) {
    return;
  }
  if (String(process.env.__NEXT_CACHE_COMPONENTS) === "true") {
    return;
  }
  // Signal dynamic usage so ISR-configured routes bypass the cache
  _markDynamic();
}

// Also export as `noStore` (Next.js 15+ naming)
export { unstable_noStore as noStore };

/**
 * A fulfilled thenable that React can unwrap synchronously via `use()`
 * without ever suspending. Reusing a single instance avoids allocating
 * on every call — matching Next.js's browser/client implementation.
 *
 * @see https://github.com/vercel/next.js/blob/canary/packages/next/src/client/request/io.browser.ts
 */
const _resolvedIOPromise: Promise<void> = Promise.resolve(undefined);
(_resolvedIOPromise as unknown as Record<string, unknown>).status = "fulfilled";
(_resolvedIOPromise as unknown as Record<string, unknown>).value = undefined;

/**
 * Marks an IO boundary in server components by returning a resolved promise
 * during requests and a hanging promise during prerendering.
 *
 * See: https://github.com/vercel/next.js/pull/92521
 * Guard removed: https://github.com/vercel/next.js/pull/92923
 * Stabilized (renamed from unstable_io): https://github.com/vercel/next.js/pull/93621
 *
 * Ported from Next.js: packages/next/src/server/request/io.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/request/io.ts
 *
 * Behavior by work unit type:
 * - request → resolve immediately (no delay needed for dynamic SSR)
 * - prerender / prerender-client / prerender-runtime → hang (prevent
 *   execution past IO boundary during static generation)
 * - cache / private-cache / unstable-cache → resolve immediately
 *   (caches capture IO results at fill time)
 * - generate-static-params → resolve immediately (build time, no prerender to stall)
 * - prerender-legacy → resolve immediately (no cache components)
 *
 * When no work unit store is present (e.g. client-side, standalone script),
 * resolves immediately — matching the browser/client implementation.
 */
export function io(): Promise<void> {
  // Like Next.js, io() throws in the after() work of a page render.
  const afterPhaseError = getAfterPhaseRequestApiError("io");
  if (afterPhaseError) throw afterPhaseError;
  const workUnitStore = workUnitAsyncStorage.getStore();

  if (workUnitStore) {
    switch (workUnitStore.type) {
      case "request":
        return _resolvedIOPromise;
      case "prerender":
      case "prerender-client":
      case "prerender-runtime":
        // Prevent execution past the IO boundary during prerendering.
        // The hanging promise suspends React's render indefinitely until
        // the prerender is aborted or completed.
        return makeHangingPromise(
          workUnitStore.renderSignal,
          /* route */ workUnitStore.route ?? "unknown",
          "`io()`",
        );
      case "cache":
      case "private-cache":
      case "unstable-cache":
      case "generate-static-params":
      case "prerender-legacy":
        return _resolvedIOPromise;
      default:
        workUnitStore satisfies never;
        return _resolvedIOPromise;
    }
  }

  // No work store — outside rendering context (client, standalone script).
  return _resolvedIOPromise;
}

/**
 * @deprecated Use `io` instead. Kept as a transitional alias since vinext
 * shipped the unstable name longer than upstream Next.js (see #805). Will be
 * removed in a future minor.
 */
export function unstable_io(): Promise<void> {
  if (!_unstableIoWarned) {
    _unstableIoWarned = true;
    console.warn("[vinext] `unstable_io` is deprecated. Import `io` from 'next/cache' instead.");
  }
  return io();
}

let _unstableIoWarned = false;

// ---------------------------------------------------------------------------
// navigation / prefetch — Cache Components render-stage boundaries
// ---------------------------------------------------------------------------

type RenderStageApi = "navigation" | "prefetch";

// What each boundary holds content back for, in Next.js's messages.
const RENDER_STAGE_WORDING: Record<RenderStageApi, { purpose: string; reached: string }> = {
  navigation: {
    purpose: "the subsequent code must only run during an actual navigation",
    reached: "a navigation",
  },
  prefetch: {
    purpose: "the subsequent code must not run in the app shell",
    reached: "a prefetch",
  },
};

// Next.js names `workStore.route`; vinext's prerender store carries it, and a
// request has its pathname (or the route whose `generateStaticParams` runs).
function renderStageRoute(workUnitStore: WorkUnitStore | undefined): string {
  if (workUnitStore && "route" in workUnitStore && workUnitStore.route) {
    return workUnitStore.route;
  }
  if (isInsideUnifiedScope()) {
    const ctx = getRequestContext();
    const route = ctx.headersContext?.staticParamsRoute ?? ctx.serverContext?.pathname;
    if (route) return route;
  }
  return "unknown";
}

function createMissingRequestStoreError(api: RenderStageApi): Error {
  return new Error(
    `\`${api}\` was called outside a request scope. Read more: https://nextjs.org/docs/messages/next-dynamic-api-wrong-context`,
  );
}

// Whether the innermost cache scope is an unstable_cache() callback, which
// Next.js tracks as its `unstable-cache` work unit. vinext marks it with its
// own scope; a "use cache" function the callback calls is a `cache` work unit.
function isInnermostUnstableCacheScope(): boolean {
  const callback = _unstableCacheCallbackAls.getStore();
  return callback !== undefined && callback.useCacheContext === _useCacheContextAls.getStore();
}

/**
 * Shared implementation of `navigation()` and `prefetch()`.
 *
 * Ported from Next.js: packages/next/src/server/request/cache-stages.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/request/cache-stages.ts
 *
 * vinext has no staged rendering yet (App Shells and runtime prefetches,
 * #1614), so the branches Next.js takes without `stagedRendering` apply: a
 * request and a static prerender resolve at once, and a runtime prerender
 * hangs, as it does in a runtime shell that never reaches the stage.
 */
function renderStageBoundary(api: RenderStageApi, caller: () => Promise<void>): Promise<void> {
  // Like Next.js's browser build of next/cache (packages/next/cache.js).
  if (typeof window !== "undefined") {
    throw new Error(`\`${api}\` is only available in a Server Component.`);
  }
  if (!isInsideWorkStoreScope()) throw createMissingRequestStoreError(api);

  const workUnitStore = workUnitAsyncStorage.getStore();
  const route = renderStageRoute(workUnitStore);
  const { purpose, reached } = RENDER_STAGE_WORDING[api];
  const requiresCacheComponents = () =>
    new Error(
      `Route ${route} used \`${api}()\`, which requires Cache Components to be enabled. Learn more: https://nextjs.org/docs/app/api-reference/config/next-config-js/cacheComponents`,
    );
  // vinext runs requests without a work unit when Cache Components is off.
  if (String(process.env.__NEXT_CACHE_COMPONENTS) !== "true") throw requiresCacheComponents();
  if (!workUnitStore) throw createMissingRequestStoreError(api);
  // Like Next.js, it throws in the after() work of a page render, before the
  // checks of its work unit.
  const afterPhaseError = getAfterPhaseRequestApiError(api);
  if (afterPhaseError) throw afterPhaseError;

  if (isInnermostUnstableCacheScope()) {
    throw createUnstableCacheStageError(api, route, purpose, reached);
  }

  switch (workUnitStore.type) {
    case "request":
    case "prerender":
      return Promise.resolve(undefined);
    case "prerender-runtime":
      return makeHangingPromise(workUnitStore.renderSignal, route, `\`${api}()\``);
    case "cache":
    case "private-cache": {
      const directive = workUnitStore.type === "cache" ? '"use cache"' : '"use cache: private"';
      const error = new Error(
        `Route ${route} used \`${api}()\` inside ${directive}. This is not currently supported. Instead, move the "use cache" directive to a function that's called below \`await ${api}()\`, so that the cached content is deferred to the ${api} without caching the stage boundary itself. See more info here: https://nextjs.org/docs/messages/next-request-in-use-cache`,
      );
      Error.captureStackTrace?.(error, caller);
      recordUseCacheInvalidDynamicUsageError(error);
      throw error;
    }
    case "unstable-cache":
      throw createUnstableCacheStageError(api, route, purpose, reached);
    case "generate-static-params":
      throw new Error(
        `Route ${route} used \`${api}()\` inside \`generateStaticParams\`. This is not supported because \`generateStaticParams\` runs at build time without ${reached}. Read more: https://nextjs.org/docs/messages/next-dynamic-api-wrong-context`,
      );
    case "prerender-client":
      // Next.js throws its InvariantError here.
      throw new Error(
        `Invariant: \`${api}\` must not be used within a Client Component. Next.js should be preventing \`${api}\` from being included in Client Components statically, but did not in this case. This is a bug in Next.js.`,
      );
    case "prerender-legacy":
      // Not reachable with Cache Components on, as in Next.js.
      throw requiresCacheComponents();
    default:
      workUnitStore satisfies never;
      return Promise.resolve(undefined);
  }
}

function createUnstableCacheStageError(
  api: RenderStageApi,
  route: string,
  purpose: string,
  reached: string,
): Error {
  return new Error(
    `Route ${route} used \`${api}()\` inside a function cached with \`unstable_cache()\`. The \`${api}()\` function is used to indicate ${purpose}, but \`unstable_cache()\` caches must be able to be produced before ${reached}, so this function is not allowed in this scope. See more info here: https://nextjs.org/docs/app/api-reference/functions/unstable_cache`,
  );
}

/**
 * Marks that the code below it should be deferred to an actual navigation
 * rather than rendered in a runtime prefetch. It resolves at once in a request
 * render and a static prerender. Requires Cache Components.
 *
 * Ported from Next.js: packages/next/src/server/request/cache-stages.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/request/cache-stages.ts
 */
export function navigation(): Promise<void> {
  return renderStageBoundary("navigation", navigation);
}

/**
 * Marks that the code below it should be excluded from the app shell and
 * deferred to a prefetch or a navigation. It resolves at once in a request
 * render and a static prerender. Requires Cache Components.
 *
 * Ported from Next.js: packages/next/src/server/request/cache-stages.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/request/cache-stages.ts
 */
export function prefetch(): Promise<void> {
  return renderStageBoundary("prefetch", prefetch);
}

// ---------------------------------------------------------------------------
// cacheLife / cacheTag — Next.js 15+ "use cache" APIs
// ---------------------------------------------------------------------------

/**
 * Set the cache lifetime for a "use cache" function.
 *
 * Accepts either a profile name (a built-in like "hours", or one configured
 * in next.config `cacheLife`) or a custom configuration object; an unknown
 * profile name throws, like Next.js. In Next.js, this only works inside
 * "use cache" functions.
 *
 * When called inside a "use cache" function, this sets the cache TTL.
 * The "minimum-wins" rule applies: if called multiple times, the shortest
 * duration for each field wins. Like Next.js, only the fields a call sets are
 * explicit: the others resolve from the default profile and any nested caches
 * (see `resolveCacheLife` in cache-runtime.ts).
 *
 * Like Next.js, it throws outside a "use cache" or "use cache: private"
 * function, also inside an unstable_cache() callback. A file-level
 * "use cache" layout or template, which vinext renders uncached, keeps it as
 * the request's life instead.
 * Ported from Next.js: packages/next/src/server/use-cache/cache-life.ts
 */
export function cacheLife(profile: string | CacheLifeConfig): void {
  const ctx = isInsideUseCacheFunction() ? getRegisteredCacheContext() : null;
  if (!ctx && !isInsideUncachedUseCacheExport()) {
    throw createCacheLifeOutsideUseCacheError(getCacheScopeRoute());
  }
  let resolvedConfig: CacheLifeConfig;

  if (typeof profile === "string") {
    // Ported from Next.js: packages/next/src/server/use-cache/cache-life.ts
    const configuredProfile = Object.hasOwn(cacheLifeProfiles, profile)
      ? cacheLifeProfiles[profile]
      : undefined;
    if (configuredProfile === undefined) {
      if (Object.hasOwn(cacheLifeProfiles, profile.trim())) {
        throw new Error(
          `Unknown \`cacheLife()\` profile "${profile}" is not configured in next.config.js\n` +
            `Did you mean "${profile.trim()}" without the spaces?`,
        );
      }
      throw new Error(
        `Unknown \`cacheLife()\` profile "${profile}" is not configured in next.config.js\n` +
          "module.exports = {\n" +
          "  cacheLife: {\n" +
          `    "${profile}": ...\n` +
          "  }\n" +
          "}",
      );
    }
    resolvedConfig = { ...configuredProfile };
  } else if (typeof profile === "object" && profile !== null) {
    // Validate the config shape
    if (
      profile.expire !== undefined &&
      profile.revalidate !== undefined &&
      profile.expire < profile.revalidate
    ) {
      console.warn("[vinext] cacheLife: expire must be >= revalidate");
    }
    resolvedConfig = { ...profile };
  } else {
    return;
  }

  // Push the config on the cache scope. It propagates its resolved life to its
  // parent scope or the request once it finishes, like Next.js's
  // `explicitRevalidate`/`explicitExpire`/`explicitStale`.
  if (ctx) {
    ctx.lifeConfigs.push(resolvedConfig);
    // Per field, like Next.js's `hasExplicitRevalidate`/`hasExplicitExpire`:
    // `cacheLife({ expire: 3600 })` leaves a nested zero `revalidate` in
    // charge of the entry's revalidate, so it does not suppress that error.
    if (resolvedConfig.revalidate !== undefined) ctx.hasExplicitRevalidate = true;
    if (resolvedConfig.expire !== undefined) ctx.hasExplicitExpire = true;
    return;
  }

  // An uncached file-level "use cache" layout or template: store it as
  // request-scoped so the server can read it after rendering.
  _setRequestScopedCacheLife(
    typeof profile === "string" ? resolvedConfig : { ...cacheLifeProfiles.default, ...profile },
  );
}

/**
 * Tag a "use cache" function's cached result for on-demand revalidation.
 *
 * Tags set here can be invalidated via revalidateTag(). In Next.js, this only
 * works inside "use cache" functions.
 *
 * When called inside a "use cache" function, tags are attached to the cached
 * entry. They can later be invalidated via revalidateTag().
 *
 * Like Next.js, it throws outside a "use cache" or "use cache: private"
 * function, also inside an unstable_cache() callback. In a file-level
 * "use cache" layout or template, which vinext renders uncached, it does
 * nothing.
 * Ported from Next.js: packages/next/src/server/use-cache/cache-tag.ts
 */
export function cacheTag(...tags: string[]): void {
  const ctx = isInsideUseCacheFunction() ? getRegisteredCacheContext() : null;
  if (ctx) {
    ctx.tags.push(...encodeCacheTags(tags));
    return;
  }
  if (isInsideUncachedUseCacheExport()) return;
  throw createCacheTagOutsideUseCacheError(getCacheScopeRoute());
}

/**
 * @deprecated Use `cacheLife` instead. `unstable_cacheLife` was stabilized
 * upstream and the `unstable_`-prefixed name will be removed in a future
 * version of Next.js. Kept as a delegating alias for parity.
 *
 * Emits a one-time deprecation warning via `console.error` (matching Next.js),
 * then delegates to `cacheLife`.
 *
 * Ported from Next.js: packages/next/cache.js
 * https://github.com/vercel/next.js/blob/canary/packages/next/cache.js
 *
 * Asserted by Next.js test:
 * test/e2e/app-dir/cache-components-errors/cache-components-unstable-deprecations.test.ts
 */
let _unstableCacheLifeWarned = false;
export function unstable_cacheLife(profile: string | CacheLifeConfig): void {
  if (!_unstableCacheLifeWarned) {
    _unstableCacheLifeWarned = true;
    const error = new Error(
      "`unstable_cacheLife` was recently stabilized and should be imported as `cacheLife`. The `unstable` prefixed form will be removed in a future version of Next.js.",
    );
    console.error(error);
  }
  return cacheLife(profile);
}

/**
 * @deprecated Use `cacheTag` instead. `unstable_cacheTag` was stabilized
 * upstream and the `unstable_`-prefixed name will be removed in a future
 * version of Next.js. Kept as a delegating alias for parity.
 *
 * Emits a one-time deprecation warning via `console.error` (matching Next.js),
 * then delegates to `cacheTag`.
 *
 * Ported from Next.js: packages/next/cache.js
 * https://github.com/vercel/next.js/blob/canary/packages/next/cache.js
 *
 * Asserted by Next.js test:
 * test/e2e/app-dir/cache-components-errors/cache-components-unstable-deprecations.test.ts
 */
let _unstableCacheTagWarned = false;
export function unstable_cacheTag(...tags: string[]): void {
  if (!_unstableCacheTagWarned) {
    _unstableCacheTagWarned = true;
    const error = new Error(
      "`unstable_cacheTag` was recently stabilized and should be imported as `cacheTag`. The `unstable` prefixed form will be removed in a future version of Next.js.",
    );
    console.error(error);
  }
  return cacheTag(...tags);
}

// ---------------------------------------------------------------------------
// unstable_cache — the older caching API
// ---------------------------------------------------------------------------

// Version the physical namespace whenever a runtime security invariant makes
// entries produced by an older implementation unsafe to reuse. Version 2
// prevents results created before private-in-unstable-cache validation from
// bypassing the new synchronous boundary check after an application upgrade.
// Version 3 drops results that read a Route Handler's request before those
// reads were rejected inside unstable_cache(). Version 4 drops results that
// read root params before those reads were rejected inside unstable_cache().
const UNSTABLE_CACHE_KEY_PREFIX = "unstable_cache:v4";

/**
 * AsyncLocalStorage to track whether we're inside an unstable_cache() callback.
 * Stored on globalThis via Symbol so headers.ts can detect the scope without
 * a direct import (avoiding circular dependencies).
 */
const _unstableCacheAls = getOrCreateAls<boolean>("vinext.unstableCache.als");
// The "use cache" scope registered by cache-runtime.ts, read without importing it.
const _useCacheContextAls = getOrCreateAls<unknown>("vinext.cacheRuntime.contextAls");
// The "use cache" scope an unstable_cache callback started in, so a call made
// from it can tell that no "use cache" function sits between the two.
const _unstableCacheCallbackAls = getOrCreateAls<{ useCacheContext: unknown }>(
  "vinext.unstableCache.callbackAls",
);

/**
 * Wrapper used to serialize `unstable_cache` results so that `undefined` can
 * round-trip through JSON without confusion.  Using a structural wrapper
 * avoids any sentinel-string collision risk.
 */
type CacheResultWrapper = { v: unknown } | { undef: true };

function serializeUnstableCacheResult(value: unknown): string {
  const wrapper: CacheResultWrapper = value === undefined ? { undef: true } : { v: value };
  return JSON.stringify(wrapper);
}

function deserializeUnstableCacheResult(body: string): unknown {
  const wrapper: unknown = JSON.parse(body);
  if (wrapper === null || typeof wrapper !== "object") {
    throw new TypeError("Invalid unstable_cache entry");
  }
  if ("undef" in wrapper) return undefined;
  return "v" in wrapper ? wrapper.v : undefined;
}

type UnstableCacheReadResult = { ok: true; value: unknown } | { ok: false };

function tryDeserializeUnstableCacheResult(body: string): UnstableCacheReadResult {
  try {
    return { ok: true, value: deserializeUnstableCacheResult(body) };
  } catch {
    return { ok: false };
  }
}

/**
 * Check if the current execution context is inside an unstable_cache() callback.
 * Used by headers(), cookies(), and connection() to throw errors when
 * dynamic request APIs are called inside a cache scope.
 */
export function isInsideUnstableCacheScope(): boolean {
  return _unstableCacheAls.getStore() === true;
}

/**
 * Whether an unstable_cache call is nested in another one's callback, as
 * Next.js's `isNestedUnstableCache` decides: only where Next.js has a work
 * store (not in Pages Router or outside a render), and only when the
 * innermost cache scope is that callback rather than a "use cache" function
 * it called.
 * Source: https://github.com/vercel/next.js/blob/canary/packages/next/src/server/web/spec-extension/unstable-cache.ts
 */
function isNestedUnstableCacheCall(): boolean {
  const callback = _unstableCacheCallbackAls.getStore();
  return (
    callback !== undefined &&
    callback.useCacheContext === _useCacheContextAls.getStore() &&
    isInsideWorkStoreScope()
  );
}

type UnstableCacheOptions = {
  revalidate?: number | false;
  tags?: string[];
};

const _UNSTABLE_CACHE_PENDING_REVALIDATIONS_KEY = Symbol.for(
  "vinext.unstableCache.pendingRevalidations",
);

function getPendingUnstableCacheRevalidations(): Map<string, Promise<void>> {
  const existing = _g[_UNSTABLE_CACHE_PENDING_REVALIDATIONS_KEY];
  if (existing instanceof Map) return existing;

  const pending = new Map<string, Promise<void>>();
  _g[_UNSTABLE_CACHE_PENDING_REVALIDATIONS_KEY] = pending;
  return pending;
}

function waitUntilUnstableCacheRevalidation(promise: Promise<void>): void {
  if (!isInsideUnifiedScope()) return;
  getRequestContext().executionContext?.waitUntil(promise);
}

// The request's refreshes of stale unstable_cache entries, by key, background
// and foreground alike, like Next.js's `workStore.pendingRevalidates`. Each
// resolves to the fresh value, or to the stale value if the refresh fails.
const getRequestUnstableCacheRefreshes = cacheForRequest(() => new Map<string, Promise<unknown>>());

function startUnstableCacheRefresh(
  cacheKey: string,
  staleValue: unknown,
  refresh: () => Promise<unknown>,
  failureMessage: string,
): Promise<unknown> {
  const refreshing = refresh().catch((err: unknown) => {
    console.error(`[vinext] ${failureMessage} for ${cacheKey}:`, err);
    return staleValue;
  });
  getRequestUnstableCacheRefreshes().set(cacheKey, refreshing);
  return refreshing;
}

function scheduleUnstableCacheBackgroundRevalidation(
  cacheKey: string,
  staleValue: unknown,
  refresh: () => Promise<unknown>,
): void {
  // Isolate-wide, so concurrent requests don't each refresh the entry.
  const pending = getPendingUnstableCacheRevalidations();
  if (pending.has(cacheKey) || getRequestUnstableCacheRefreshes().has(cacheKey)) return;

  // As with a "use cache" regeneration (regenerateInBackground), the refresh
  // feeds neither its cache life nor its tags back into the request, a layout
  // probe, or an enclosing cache that served the stale value.
  const revalidation = startUnstableCacheRefresh(
    cacheKey,
    staleValue,
    () =>
      runWithDetachedCacheObservations(() =>
        runWithDetachedFetchObservations(() => _useCacheContextAls.exit(refresh)),
      ),
    "unstable_cache background revalidation failed",
  );
  const trackedRevalidation = revalidation
    .then(() => undefined)
    .finally(() => {
      if (pending.get(cacheKey) === trackedRevalidation) {
        pending.delete(cacheKey);
      }
    });

  pending.set(cacheKey, trackedRevalidation);
  waitUntilUnstableCacheRevalidation(trackedRevalidation);
}

/**
 * Refresh a stale entry before returning it, as Next.js does inside a work
 * store when the entry's consumer will persist the result: the request's
 * reads of the entry share one refresh, including one a read outside a cache
 * scope started in the background, and if it fails they get the stale value,
 * with the error logged.
 * Source: https://github.com/vercel/next.js/blob/canary/packages/next/src/server/web/spec-extension/unstable-cache.ts
 */
function refreshStaleUnstableCacheEntryInForeground(
  cacheKey: string,
  staleValue: unknown,
  refresh: () => Promise<unknown>,
): Promise<unknown> {
  return (
    getRequestUnstableCacheRefreshes().get(cacheKey) ??
    startUnstableCacheRefresh(
      cacheKey,
      staleValue,
      refresh,
      "unstable_cache revalidation failed; using the stale value",
    )
  );
}

function runUnstableCacheCallback<Args extends unknown[], Result>(
  fn: (...args: Args) => Promise<Result>,
  args: Args,
): Promise<Result> {
  return _unstableCacheAls.run(true, () =>
    _unstableCacheCallbackAls.run({ useCacheContext: _useCacheContextAls.getStore() }, () =>
      fn(...args),
    ),
  );
}

async function refreshUnstableCacheResult<Args extends unknown[], Result>(
  fn: (...args: Args) => Promise<Result>,
  args: Args,
  keyedArgs: string,
  cacheKey: string,
  tags: string[],
  revalidateSeconds: number | false | undefined,
  staleEntry: CacheHandlerValue | undefined,
  cacheRead: object,
  deferWrite: boolean,
): Promise<Result> {
  // As in Next.js, the callback gets the caller's arguments, which are keyed
  // when the cached function is called but read only after the cache is.
  // Unlike Next.js, a result for arguments changed in the meantime isn't
  // stored under the key built from the old ones.
  const argsUnchanged = serializeArgsOrNull(args) === keyedArgs;
  const result = await runUnstableCacheCallback(fn, args);
  if (!argsUnchanged) return result;

  const cacheValue: CachedFetchValue = {
    kind: "FETCH",
    data: {
      headers: {},
      body: serializeUnstableCacheResult(result),
      url: cacheKey,
    },
    tags,
    // revalidate: false means "cache indefinitely" (no time-based expiry).
    // A positive number means time-based revalidation in seconds.
    // When unset (undefined), default to false (indefinite) matching
    // Next.js behavior for unstable_cache without explicit revalidate.
    revalidate: typeof revalidateSeconds === "number" ? revalidateSeconds : false,
  };

  // A failed write skips caching but must not replace a successful result with
  // an error, matching fetch() caching here and Next.js's IncrementalCache.set.
  // The executor runs now, so the write starts before this returns, and a
  // handler whose set() throws synchronously is caught too.
  const write = new Promise<void>((resolve) => {
    resolve(
      getDataCacheHandler().set(cacheKey, cacheValue, {
        fetchCache: true,
        tags,
        revalidate: revalidateSeconds,
        // The token its read was passed, and the stale entry it found, so a handler can
        // tell a fill of what that read missed, or a refresh, from a write.
        cacheRead,
        ...(staleEntry ? { staleEntry } : {}),
      }),
    );
  }).catch((err) => {
    console.error("[vinext] unstable_cache write error:", err);
  });
  if (deferWrite) {
    getRequestExecutionContext()?.waitUntil(write);
  } else {
    await write;
  }

  return result;
}

function serializeArgsOrNull(args: unknown[]): string | null {
  try {
    return JSON.stringify(args);
  } catch {
    return null;
  }
}

/**
 * Wrap an async function with caching.
 *
 * Returns a new function that caches results. The cache key is a SHA-256
 * digest of the callback source, keyParts and serialized arguments.
 */
// oxlint-disable-next-line @typescript-eslint/no-explicit-any
export function unstable_cache<T extends (...args: any[]) => Promise<any>>(
  fn: T,
  keyParts?: string[],
  options?: UnstableCacheOptions,
): T {
  // Like Next.js's browser build of next/cache, Client Components get a
  // pass-through that only calls the callback, without server internals.
  // Source: https://github.com/vercel/next.js/blob/canary/packages/next/cache.js
  if (typeof window !== "undefined") {
    return function cached(this: unknown, ...args: Parameters<T>) {
      return fn.apply(this, args);
    } as T;
  }

  // Like Next.js, the key covers the callback source as well as keyParts and
  // arguments, and is a SHA-256 digest so its size stays fixed. Next.js joins
  // keyParts with "," (a known TODO), so ["a,b", "c"] and ["a", "b,c"] share
  // an entry there; encoding the tuple as JSON keeps them apart. The fixed
  // part is a complete JSON array, so appending the arguments stays
  // unambiguous. As in Next.js, it is captured here, so later changes to the
  // keyParts array don't move the entry. The source is minification-sensitive,
  // so the same callback may key differently across builds.
  // Source: https://github.com/vercel/next.js/blob/canary/packages/next/src/server/web/spec-extension/unstable-cache.ts
  const fixedKey = JSON.stringify([fn.toString(), keyParts ?? null]);
  const tags = encodeCacheTags(options?.tags ?? []);
  const revalidateSeconds = options?.revalidate;

  const cachedFn = async (...args: Parameters<T>) => {
    const keyedArgs = JSON.stringify(args);
    const invocationKey = `${fixedKey}${keyedArgs}`;
    addCollectedRequestTags(tags);
    // Web Crypto, as Next.js uses on its edge runtime, so the shim pulls no
    // Node.js builtin into the client graphs that import next/cache.
    const cacheKey = `${UNSTABLE_CACHE_KEY_PREFIX}:${await sha256Hex(invocationKey)}`;

    const isDraftMode = isDraftModeEnabled();
    let staleEntry: CacheHandlerValue | undefined;
    const cacheRead = {};
    // Like Next.js, an unstable_cache nested in another's callback skips the
    // read and reruns, so regenerating the outer entry also refreshes what it
    // calls, and so does an on-demand revalidation (`res.revalidate()`). The
    // fresh result is still stored.
    if (!isDraftMode && !isNestedUnstableCacheCall() && !_isOnDemandRevalidate()) {
      // Try to get from cache. Stale entries are usable in normal App Router
      // requests, but foreground-refresh inside revalidation scopes and inside
      // an enclosing "use cache", so what stores the result stores fresh data.
      const softTags = getCurrentFetchSoftTags();
      const existing = _hasPendingRevalidatedTag([...tags, ...softTags])
        ? null
        : await getDataCacheHandler().get(cacheKey, {
            kind: "FETCH",
            tags,
            softTags,
            cacheRead,
          });
      if (existing?.value && existing.value.kind === "FETCH") {
        const cached = tryDeserializeUnstableCacheResult(existing.value.data.body);
        if (existing.cacheState === "stale") staleEntry = existing;
        if (cached.ok) {
          if (existing.cacheState === "stale") {
            if (shouldServeStaleUnstableCacheEntry()) {
              scheduleUnstableCacheBackgroundRevalidation(cacheKey, cached.value, () =>
                refreshUnstableCacheResult(
                  fn,
                  args,
                  keyedArgs,
                  cacheKey,
                  tags,
                  revalidateSeconds,
                  staleEntry,
                  cacheRead,
                  false,
                ),
              );
              return cached.value;
            }
            if (isInsideWorkStoreScope()) {
              return await refreshStaleUnstableCacheEntryInForeground(cacheKey, cached.value, () =>
                refreshUnstableCacheResult(
                  fn,
                  args,
                  keyedArgs,
                  cacheKey,
                  tags,
                  revalidateSeconds,
                  staleEntry,
                  cacheRead,
                  false,
                ),
              );
            }
            // Like Next.js without a work store (Pages Router, outside a
            // render), the refresh below runs on its own and its failure
            // propagates.
          } else {
            return cached.value;
          }
        }
        // Corrupted entries fall through to a foreground refresh.
      }
    }

    // Cache miss — call the function inside the unstable_cache ALS scope
    // so that headers()/cookies()/connection() can detect they're in a
    // cache scope and throw an appropriate error.
    if (isDraftMode) {
      return await runUnstableCacheCallback(fn, args);
    }
    // Like Next.js, a miss in a render, Server Action or route handler returns
    // without waiting for the write, which the request keeps alive. A stale
    // entry refreshed in the foreground, and a call outside one (Pages Router),
    // still wait for it.
    return await refreshUnstableCacheResult(
      fn,
      args,
      keyedArgs,
      cacheKey,
      tags,
      revalidateSeconds,
      staleEntry,
      cacheRead,
      !staleEntry && isInsideWorkStoreScope(),
    );
  };

  return cachedFn as T;
}

// `next/cache` is CommonJS in Next.js, so a default import receives its
// `module.exports`: the entry's public API (packages/next/cache.js).
export default {
  unstable_cache,
  updateTag,
  revalidateTag,
  revalidatePath,
  refresh,
  unstable_noStore,
  io,
  cacheLife,
  cacheTag,
  unstable_cacheLife,
  unstable_cacheTag,
  navigation,
  prefetch,
};
