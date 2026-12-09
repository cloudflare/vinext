/**
 * Per-isolate record of App Route Handlers whose last GET/HEAD response no
 * shared cache could have kept: the handler read the request (or is
 * `force-dynamic`) and set no cache policy of its own, so vinext answered with
 * its never-cache policy. A handler's own policy never marks a route, since a
 * provider policy header or the route's revalidate config can still store it.
 *
 * The request stage reads it to skip a shared response-stage lookup that can
 * only miss. Next.js decides this at build time: a handler that uses request
 * data is dynamic and is never looked up in its response cache. vinext learns
 * it from the handler's responses instead.
 *
 * Unlike the known-dynamic set in `app-route-handler-runtime.ts`, a route is
 * recorded again after every response, so a handler that reads the request
 * only sometimes goes back to the shared stage once a response allows it.
 *
 * This module has no imports so the request stage can read the record without
 * loading the Route Handler runtime. The set lives on `globalThis` under a
 * `Symbol.for` key so duplicated stage modules in one isolate share it.
 */
const _SHARED_UNCACHEABLE_APP_ROUTES_KEY = Symbol.for(
  "vinext.appRouteHandler.sharedUncacheableRoutes",
);
const _g = globalThis as unknown as Record<PropertyKey, unknown>;
const sharedUncacheableAppRoutes = (_g[_SHARED_UNCACHEABLE_APP_ROUTES_KEY] ??=
  new Set<string>()) as Set<string>;

/** Whether the route's last GET/HEAD response could not have been kept by a shared cache. */
export function isKnownSharedUncacheableAppRoute(pattern: string): boolean {
  return sharedUncacheableAppRoutes.has(pattern);
}

/** Record whether a shared cache could have kept the route's latest GET/HEAD response. */
export function recordAppRouteSharedCacheability(pattern: string, sharedCacheable: boolean): void {
  if (sharedCacheable) {
    sharedUncacheableAppRoutes.delete(pattern);
  } else {
    sharedUncacheableAppRoutes.add(pattern);
  }
}
