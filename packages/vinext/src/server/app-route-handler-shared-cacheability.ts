/**
 * Per-isolate record of App Route Handler dispatches whose shared lookup
 * recently missed and whose response no shared cache could have kept: the
 * handler read the request (or is `force-dynamic`) and set no cache policy of
 * its own, so vinext answered with its never-cache policy. A handler's own
 * policy never marks a dispatch, since a provider policy header or the route's
 * revalidate config can still store it.
 *
 * The request stage reads it to skip a shared response-stage lookup that would
 * only miss. Next.js decides this at build time: a handler that uses request
 * data is dynamic and is never looked up in its response cache. vinext learns
 * it from the handler's responses instead.
 *
 * It is keyed by `sharedAppRouteCacheabilityKey` (`app-worker-stages.ts`), the
 * query-free shared identity the Response Store keys a Route Handler by, so an
 * uncacheable response for one dispatch never sends another around an entry
 * the shared stage holds. The request stage reads it only when the adapter
 * keys Route Handlers by that identity alone.
 *
 * The record is one isolate's view of a store every isolate shares, so it
 * claims only what it saw and only for a while:
 * - Only an execution whose shared lookup just missed marks a dispatch. A
 *   bypassed execution saw nothing of the store, and a regeneration of a
 *   stored entry is for an entry the store holds.
 * - Any execution whose response a shared cache could keep clears the mark,
 *   so a handler that reads the request only sometimes goes back to the shared
 *   stage. Clearing only costs a lookup.
 * - A mark expires after `SHARED_UNCACHEABLE_TTL_MS`. Another isolate, or a
 *   concurrent request, may store an entry for the dispatch meanwhile, and the
 *   next lookup after the mark expires finds it.
 *
 * The record holds at most `MAX_SHARED_UNCACHEABLE_APP_ROUTES` marks and
 * forgets the oldest first. A forgotten mark only costs one shared lookup.
 * A key repeats the request's path in its URL, props and params, so a
 * catch-all can make one as long as the URL several times over. A key longer
 * than `MAX_SHARED_UNCACHEABLE_KEY_LENGTH` is never marked, which bounds what
 * the record retains, and costs that dispatch its lookup as without a record.
 *
 * This module has no imports so the request stage can read the record without
 * loading the Route Handler runtime. The map lives on `globalThis` under a
 * `Symbol.for` key so duplicated stage modules in one isolate share it.
 */
const _SHARED_UNCACHEABLE_APP_ROUTES_KEY = Symbol.for(
  "vinext.appRouteHandler.sharedUncacheableDispatchMarks",
);
const _g = globalThis as unknown as Record<PropertyKey, unknown>;
/** Each marked key, with the time its mark expires. */
const sharedUncacheableAppRoutes = (_g[_SHARED_UNCACHEABLE_APP_ROUTES_KEY] ??= new Map<
  string,
  number
>()) as Map<string, number>;

const MAX_SHARED_UNCACHEABLE_APP_ROUTES = 1000;
export const MAX_SHARED_UNCACHEABLE_KEY_LENGTH = 4096;
export const SHARED_UNCACHEABLE_TTL_MS = 10_000;

/** What the response stage knows of a Route Handler dispatch's shared cacheability. */
export type AppRouteSharedCacheabilityDispatch = {
  /** The dispatch's key in the record. */
  key: string;
  /** The dispatch was sent to the shared stage, whose lookup missed. */
  lookedUp: boolean;
  /**
   * The request stage sent it around the shared stage because of the record,
   * so no admission runs for its response.
   */
  bypassedByRecord: boolean;
};

/** Whether a recent shared lookup for this dispatch missed and its response could not have been kept. */
export function isKnownSharedUncacheableAppRoute(key: string): boolean {
  const expiresAt = sharedUncacheableAppRoutes.get(key);
  if (expiresAt === undefined) return false;
  if (Date.now() < expiresAt) return true;
  sharedUncacheableAppRoutes.delete(key);
  return false;
}

/** Record whether a shared cache could have kept a GET/HEAD response to this dispatch. */
export function recordAppRouteSharedCacheability(
  dispatch: AppRouteSharedCacheabilityDispatch,
  sharedCacheable: boolean,
): void {
  if (sharedCacheable) {
    sharedUncacheableAppRoutes.delete(dispatch.key);
    return;
  }
  // Only a lookup that just missed shows the store holds no entry.
  if (!dispatch.lookedUp) return;
  if (dispatch.key.length > MAX_SHARED_UNCACHEABLE_KEY_LENGTH) return;
  // Re-adding moves the key to the end, so the oldest mark is evicted first.
  sharedUncacheableAppRoutes.delete(dispatch.key);
  sharedUncacheableAppRoutes.set(dispatch.key, Date.now() + SHARED_UNCACHEABLE_TTL_MS);
  if (sharedUncacheableAppRoutes.size > MAX_SHARED_UNCACHEABLE_APP_ROUTES) {
    const oldest = sharedUncacheableAppRoutes.keys().next().value;
    if (oldest !== undefined) sharedUncacheableAppRoutes.delete(oldest);
  }
}
