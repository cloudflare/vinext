/**
 * Per-isolate record of App Route Handler dispatches whose last response no
 * shared cache could have kept: the handler read the request (or is
 * `force-dynamic`) and set no cache policy of its own, so vinext answered with
 * its never-cache policy. A handler's own policy never marks a dispatch, since
 * a provider policy header or the route's revalidate config can still store it.
 *
 * The request stage reads it to skip a shared response-stage lookup that can
 * only miss. Next.js decides this at build time: a handler that uses request
 * data is dynamic and is never looked up in its response cache. vinext learns
 * it from the handler's responses instead.
 *
 * It is keyed by `sharedAppRouteCacheabilityKey` (`app-worker-stages.ts`), the
 * query-free shared identity the Response Store keys a Route Handler by, so an
 * uncacheable response for one dispatch never sends another around an entry
 * the shared stage holds. The request stage reads it only when the adapter
 * keys Route Handlers by that identity.
 *
 * Unlike the known-dynamic set in `app-route-handler-runtime.ts`, a dispatch
 * is recorded again after every response, so a handler that reads the request
 * only sometimes goes back to the shared stage once a response allows it.
 *
 * The record holds at most `MAX_SHARED_UNCACHEABLE_APP_ROUTES` entries and
 * forgets the oldest first. A forgotten entry only costs one shared lookup.
 *
 * This module has no imports so the request stage can read the record without
 * loading the Route Handler runtime. The set lives on `globalThis` under a
 * `Symbol.for` key so duplicated stage modules in one isolate share it.
 */
const _SHARED_UNCACHEABLE_APP_ROUTES_KEY = Symbol.for(
  "vinext.appRouteHandler.sharedUncacheableDispatches",
);
const _g = globalThis as unknown as Record<PropertyKey, unknown>;
const sharedUncacheableAppRoutes = (_g[_SHARED_UNCACHEABLE_APP_ROUTES_KEY] ??=
  new Set<string>()) as Set<string>;

const MAX_SHARED_UNCACHEABLE_APP_ROUTES = 1000;

/** Whether the last GET/HEAD response to this dispatch could not have been kept by a shared cache. */
export function isKnownSharedUncacheableAppRoute(key: string): boolean {
  return sharedUncacheableAppRoutes.has(key);
}

/** Record whether a shared cache could have kept the latest GET/HEAD response to this dispatch. */
export function recordAppRouteSharedCacheability(key: string, sharedCacheable: boolean): void {
  // Re-adding moves the key to the end, so the oldest entry is evicted first.
  sharedUncacheableAppRoutes.delete(key);
  if (sharedCacheable) return;
  sharedUncacheableAppRoutes.add(key);
  if (sharedUncacheableAppRoutes.size > MAX_SHARED_UNCACHEABLE_APP_ROUTES) {
    const oldest = sharedUncacheableAppRoutes.values().next().value;
    if (oldest !== undefined) sharedUncacheableAppRoutes.delete(oldest);
  }
}
