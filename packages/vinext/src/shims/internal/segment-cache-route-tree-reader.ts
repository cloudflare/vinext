/**
 * The global slot through which the segment cache (app-segment-cache.ts)
 * publishes its route-tree lookup to the prefetch policy
 * (app-route-prefetch-policy.ts). The policy is part of the Pages Router's
 * `next/link` graph, which must stay free of the segment cache and the
 * AppElements codec it imports, so it reads the lookup here instead of
 * importing it. Dependency-free on purpose.
 */
import type { PrefetchedRouteTree } from "./app-prefetched-route-tree.js";

export const SEGMENT_CACHE_ROUTE_TREE_READER = Symbol.for("vinext.segmentCacheRouteTreeReader");

export type SegmentCacheRouteTreeReader = (key: {
  nextUrl: string | null;
  pathname: string;
  search: string;
}) => PrefetchedRouteTree | null;

export type SegmentCacheRouteTreeReaderScope = typeof globalThis & {
  [SEGMENT_CACHE_ROUTE_TREE_READER]?: SegmentCacheRouteTreeReader;
};
