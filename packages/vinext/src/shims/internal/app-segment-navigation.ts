/**
 * The segment cache's two seams with the App Router's prefetch and navigation
 * paths:
 *
 * - after a prefetch's `/_tree` arrives, its route entry is stored and the
 *   route's segments are requested (`prefetchRouteSegmentsAfterTree`);
 * - a navigation with no prefetch of its own assembles the URL's payload from
 *   the cache (`assembleSegmentCacheNavigation`), whole when every segment is
 *   fulfilled, a shell when one is partial.
 */

import { getNavigationRuntime } from "../../client/navigation-runtime.js";
import { VINEXT_RSC_CONTENT_TYPE } from "../../server/app-rsc-cache-busting.js";
import { APP_ROUTE_KEY, AppElementsWire, type AppElements } from "../../server/app-elements.js";
import { assembleFromSegmentCache, rebindRouteSkeleton } from "./app-segment-assemble.js";
import {
  getSegmentCache,
  readRouteEntry,
  writeElementsIntoSegmentCache,
  type RouteEntry,
  type RouteEntryKey,
  type SegmentCache,
} from "./app-segment-cache.js";
import {
  decodeRouteTreeBody,
  fetchRouteSegments,
  parseRouteTreeRow,
  resolveRouteTreeParams,
  toAppPathname,
  writeRouteEntryFromTree,
  type DecodeFlight,
} from "./app-segment-fetch.js";
import type { PrefetchedRouteTree } from "./app-prefetched-route-tree.js";
import {
  PREFETCH_HINT_IS_CLOSED_PARAM,
  PREFETCH_HINT_SUBTREE_HAS_CLOSED_PARAMS,
} from "./closed-param-hints.js";
import { normalizePathnameForRouteMatch } from "../../routing/utils.js";
import { normalizePath } from "../../server/normalize-path.js";

/** A response the prefetch's buffer cache drops: the segment cache holds the page. */
export const SEGMENT_CACHE_SERVED_STATUS = 204;

/**
 * Store the route entry of a `/_tree` response and fetch the segments the
 * cache misses for the URL. Resolves true when the segment cache now holds
 * every segment, so the whole-page prefetch isn't needed. False when the
 * route has no skeleton, or a segment wasn't served per segment (Next's
 * `wasServedFromPerSegmentCache`), and the caller sends the whole-page
 * prefetch.
 *
 * The route entry is written from row 0 before anything is awaited, so the
 * tree is there for the navigation's history entry and the prefetch policy
 * whether or not the segments follow.
 */
export async function prefetchRouteSegmentsAfterTree(options: {
  href: string;
  /**
   * Where the route's segments are requested, when not `href`: an export's
   * page after a proxy redirect (`resolveStaticExportRouteHref`). The route
   * entry stays keyed by `href`, as Next.js keys it by the URL asked for and
   * requests segments from its canonical URL.
   */
  requestHref?: string;
  interceptionContext: string | null;
  treeBody: ArrayBuffer;
  treeHeaders: Headers;
  compatibilityId: string | null;
  baseHeaders: Headers;
  send: (rscUrl: string, headers: Headers) => Promise<Response>;
  fallbackTtlMs: number;
  decode?: DecodeFlight;
  cache?: SegmentCache;
  /** The cache generation the `/_tree` request was sent in, if not the current one. */
  generation?: number;
}): Promise<boolean> {
  const decode = options.decode ?? getNavigationRuntime()?.functions.decodeFlightResponse;
  const body = new TextDecoder().decode(options.treeBody);
  const row = parseRouteTreeRow(body);
  if (row === null) return false;
  const url = new URL(options.href, "http://n");
  const cache = options.cache ?? getSegmentCache();
  const generation = options.generation ?? cache.generation;
  const entryOptions = {
    cache,
    generation,
    compatibilityId: options.compatibilityId,
    couldBeIntercepted: options.interceptionContext !== null,
    fallbackTtlMs: options.fallbackTtlMs,
    key: { nextUrl: options.interceptionContext, pathname: url.pathname, search: url.search },
  };
  writeRouteEntryFromTree({ ...row, skeleton: null }, entryOptions);
  if (!decode) return false;
  const decoded = await decodeRouteTreeBody(options.treeBody, options.treeHeaders, decode);
  if (decoded === null || decoded.skeleton === null) return false;
  // A clear while the tree decoded voided it: nothing of it is stored.
  if (cache.generation !== generation) return false;
  const route = writeRouteEntryFromTree(decoded, entryOptions);
  return fetchRouteSegments({
    baseHeaders: options.baseHeaders,
    cache,
    generation,
    decode,
    fallbackTtlMs: options.fallbackTtlMs,
    href: options.requestHref ?? options.href,
    route,
    send: options.send,
  });
}

export type SegmentCacheNavigation = {
  /** Every segment fulfilled: the navigation needs no request. */
  complete: boolean;
  /**
   * Built on a route entry predicted from another URL of the route
   * (`predictRouteEntry`): only a shell, as the server may resolve the URL
   * to another route (a rewrite), so the navigation always renders it.
   */
  predicted: boolean;
  elements: AppElements;
  params: Record<string, string | string[]>;
  compatibilityId: string | null;
  /** When the first segment or the route entry it was built from goes stale. */
  staleAt: number;
};

/**
 * The payload the segment cache holds for `href`, or null when it lacks the
 * route entry or a segment. A partial segment's holes suspend at its loading
 * boundaries, so an incomplete payload is only a shell to show while the
 * page's own request renders.
 */
export function assembleSegmentCacheNavigation(
  href: string,
  interceptionContext: string | null,
  cache: SegmentCache = getSegmentCache(),
  now = Date.now(),
  predict?: (key: RouteEntryKey) => RouteEntry | null,
): SegmentCacheNavigation | null {
  const url = new URL(href, "http://n");
  const key = { nextUrl: interceptionContext, pathname: url.pathname, search: url.search };
  const cached = readRouteEntry(key, cache, now);
  // Like Next.js's readRouteCacheEntry, a miss falls back to a prediction
  // from a known route (matchKnownRoute), which never covers an
  // interception: its tree depends on the page navigated from.
  const predicted =
    cached === null && interceptionContext === null && predict !== undefined ? predict(key) : null;
  const route = cached ?? predicted;
  if (route === null || route.status !== "fulfilled" || route.tree === null) return null;
  // A navigation that may intercept renders the intercepting route, which a
  // tree prefetched without that source page doesn't describe.
  if (interceptionContext !== null && route.key.nextUrl !== interceptionContext) return null;
  const params = resolveRouteTreeParams(route.tree, url.pathname);
  const assembly = assembleFromSegmentCache({ cache, now, params, route, search: url.search });
  if (assembly === null || assembly.missingKeys.length > 0) return null;
  return {
    compatibilityId: route.compatibilityId,
    complete: assembly.complete && predicted === null,
    elements: assembly.elements,
    params,
    predicted: predicted !== null,
    staleAt: assembly.staleAt,
  };
}

const CLOSED_PARAM_HINTS = PREFETCH_HINT_IS_CLOSED_PARAM | PREFETCH_HINT_SUBTREE_HAS_CLOSED_PARAMS;

/**
 * Whether any node of the tree, in any slot, has a closed param or one below
 * it. Next.js refuses such a route outright (optimistic-routes.ts:779-784,
 * v16.4.6, "Closed parameters affect whether the route exists"): a closed
 * param's values can depend on the params above it, so one value matching
 * says nothing about the target existing. Every node is read, not only the
 * root's subtree bit, so a named slot's closed param counts too.
 */
function hasClosedParams(tree: PrefetchedRouteTree, depth = 0): boolean {
  if (depth > 256 || (tree.prefetchHints & CLOSED_PARAM_HINTS) !== 0) return true;
  return Object.values(tree.slots ?? {}).some((child) => hasClosedParams(child, depth + 1));
}

/** A URL pathname as the server builds a route id from it: decoded, no trailing slash. */
function toRouteIdPathname(pathname: string): string {
  const normalized = normalizePath(normalizePathnameForRouteMatch(toAppPathname(pathname)));
  // `trailingSlash` URLs match the route without it.
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

/**
 * The route entry of `target` predicted from `source`, a fulfilled entry of
 * another URL the route manifest matches to the same route, as Next.js's
 * optimistic routing reifies a known route's tree for a new URL
 * (optimistic-routes.ts, `matchKnownRoute` and `reifyRouteTree`). The tree
 * is the same: vinext's names params, never values. The skeleton gets the
 * target's concrete ids and param values (design §5.3), so segments are then
 * read by the target's vary paths.
 *
 * Null when the source can't stand for the target:
 * - it could be intercepted, so its tree depends on the page navigated from;
 * - its tree has a closed param (`IsClosedParam`, only build-time values),
 *   so the target may not exist at all, as Next.js refuses it;
 * - its skeleton's route id isn't its own URL's, as when middleware
 *   rewrote it: the URL's shape says nothing about the route it renders.
 */
export function predictRouteEntry(source: RouteEntry, target: RouteEntryKey): RouteEntry | null {
  if (
    source.status !== "fulfilled" ||
    source.couldBeIntercepted ||
    source.tree === null ||
    source.skeleton === null ||
    source.segments === null ||
    target.nextUrl !== null
  ) {
    return null;
  }
  if (hasClosedParams(source.tree)) return null;
  // Both ids from the pathname the way the server builds them, so a
  // trailing slash or a percent-encoded part doesn't read as a rewrite.
  const fromRouteId = source.skeleton[APP_ROUTE_KEY];
  if (
    typeof fromRouteId !== "string" ||
    fromRouteId !== AppElementsWire.encodeRouteId(toRouteIdPathname(source.key.pathname), null)
  ) {
    return null;
  }
  const from = resolveRouteTreeParams(source.tree, source.key.pathname);
  const to = resolveRouteTreeParams(source.tree, target.pathname);
  const skeleton = rebindRouteSkeleton(source.skeleton, {
    from,
    fromRouteId,
    params: source.segments.params.values(),
    to,
    toRouteId: AppElementsWire.encodeRouteId(toRouteIdPathname(target.pathname), null),
    tree: source.tree,
  });
  return { ...source, key: { ...target }, skeleton: skeleton as AppElements };
}

/**
 * The buffer-cache snapshot a navigation consumes for an assembled payload.
 * Its buffer is empty: like a dynamic-on-hover prefetch filled from its
 * shell (`layoutsFromShell`), only its prepared elements are whole, and the
 * visited cache stores the committed tree instead of replaying the bytes.
 */
export function createSegmentCacheSnapshotFields(
  assembled: SegmentCacheNavigation,
  rscUrl: string,
) {
  return {
    buffer: new ArrayBuffer(0),
    compatibilityIdHeader: assembled.compatibilityId,
    contentType: VINEXT_RSC_CONTENT_TYPE,
    layoutsFromShell: true as const,
    paramsHeader: encodeURIComponent(JSON.stringify(assembled.params)),
    preparedElements: assembled.elements,
    receivedAt: Date.now(),
    renderedPathAndSearch: null,
    staticShell: assembled.complete ? ("complete" as const) : ("partial" as const),
    url: rscUrl,
  };
}

/**
 * Write a committed payload (a navigation's, a refresh's, the hydration
 * payload) into the segment cache, through the single writer. Its segments
 * are dynamic data bound to the URL's params: they live for the dynamic stale
 * time and vary on every param and the search string, so they serve another
 * URL only where it shares the same values (a layout above the changed
 * param). A full prefetch's payload (`prefetch={true}`, `/_full`) is the same
 * kind of data, written with the `full` strategy as Next.js's
 * `writeDynamicRenderResponseIntoCache` does for `FetchStrategy.Full`.
 */
/**
 * Write a navigation's committed payload into the segment cache, unless it
 * didn't come whole from this response. One assembled from the segment cache
 * (`assembledFromSegmentCache`) is already in it. One whose response left
 * held layouts out (`responseSkippedLayouts`) holds layouts filled from the
 * cache, which keep their own entries and lifetimes; Next.js caches only a
 * navigation response rendered whole (fetch-server-response.ts:403-412).
 * Returns whether it wrote.
 */
export function writeCommittedNavigationIntoSegmentCache(
  elements: Readonly<Record<string, unknown>>,
  options: {
    href: string;
    params: Readonly<Record<string, string | string[]>>;
    dynamicStaleTimeMs: number;
    interceptionContext: string | null;
    assembledFromSegmentCache: boolean;
    responseSkippedLayouts: boolean;
  },
): boolean {
  if (options.assembledFromSegmentCache || options.responseSkippedLayouts) return false;
  writeCommittedPayloadIntoSegmentCache(
    elements,
    options.href,
    options.params,
    options.dynamicStaleTimeMs,
    options.interceptionContext,
  );
  return true;
}

export function writeCommittedPayloadIntoSegmentCache(
  elements: Readonly<Record<string, unknown>>,
  href: string,
  params: Readonly<Record<string, string | string[]>>,
  dynamicStaleTimeMs: number,
  interceptionContext: string | null = null,
  strategy: "navigation" | "full" = "navigation",
): void {
  // An intercepted render is the source page's tree with the target's page in
  // a slot: its segments don't belong to the URL's own route.
  if (interceptionContext !== null || dynamicStaleTimeMs <= 0) return;
  const url = new URL(href, "http://n");
  const route = readRouteEntry({ nextUrl: null, pathname: url.pathname, search: url.search });
  writeElementsIntoSegmentCache(elements, {
    fallbackTtlMs: dynamicStaleTimeMs,
    params,
    rootParamNames: route?.rootParamNames ?? [],
    strategy,
    tree: route?.tree ?? null,
    url: href,
  });
}
