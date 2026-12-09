/**
 * The App Router's client segment cache, as Next.js's
 * (client/components/segment-cache/cache.ts and cache-map.ts): one route entry
 * per URL with the route's hint tree and skeleton, and one segment entry per
 * request key and vary path holding that segment's elements.
 *
 * A segment is reused for every URL that agrees with it on the values it read.
 * Its vary path stores a param it didn't read as `FALLBACK`, which matches any
 * value, so `/$d$teamSlug/$d$project` rendered for `/acme/dashboard` with only
 * `project` read serves `/globex/dashboard` but not `/globex/portal`
 * (test/e2e/app-dir/segment-cache/vary-params).
 *
 * Every payload that brings elements is written through one function,
 * `writeElementsIntoSegmentCache`, so the cache never holds two answers for
 * one segment from two paths.
 */

import {
  AppElementsWire,
  APP_DYNAMIC_STALE_TIME_KEY,
  APP_ROUTE_FALLBACK_ID_PREFIX,
  APP_ROUTE_HEAD_ID_PREFIX,
  APP_ROUTE_KEY,
  APP_STREAMING_METADATA_BODY_ID_PREFIX,
  APP_STREAMING_METADATA_OUTLET_ID_PREFIX,
  type AppElements,
} from "../../server/app-elements.js";
import { createAppElementsWireSlotIdFromWireTreePath } from "../../server/app-elements-wire-key.js";
import {
  HEAD_SEGMENT_REQUEST_KEY,
  ROOT_SEGMENT_REQUEST_KEY,
  appendSegmentRequestKeyPart,
  createSegmentRequestKeyPart,
  getSegmentParam,
  parseSegmentRequestKeyPart,
} from "../../server/app-segment-request-key.js";
import type { PrefetchedRouteTree } from "./app-prefetched-route-tree.js";
import {
  SEGMENT_CACHE_ROUTE_TREE_READER,
  type SegmentCacheRouteTreeReaderScope,
} from "./segment-cache-route-tree-reader.js";

/** A stored vary path part that matches any value (Next's `Fallback`). */
export const FALLBACK: unique symbol = Symbol.for("vinext.segmentCache.fallback");
export type VaryPathPart = string | typeof FALLBACK;
export type VaryPath = readonly VaryPathPart[];

/** Role keys a segment stores per-URL elements under (app-segment-data.ts). */
export const SEGMENT_PAGE_ROLE = "__PAGE__";
export const SEGMENT_HEAD_ROLE = "__HEAD__";
export const SEGMENT_HEAD_BODY_ROLE = "__HEAD_BODY__";
export const SEGMENT_HEAD_OUTLET_ROLE = "__HEAD_OUTLET__";
export const SEGMENT_FALLBACK_ROLE_PREFIX = "__FALLBACK__:";

/** The meta key the server puts the route's hint tree under (design §4.6). */
export const APP_ROUTE_TREE_KEY = "__routeTree";

const PAGE_SEGMENT = "__PAGE__";
const DEFAULT_SEGMENT = "__DEFAULT__";
/** Next's `PrefetchHint.InlinedIntoChild`: the node's data travels with its child's. */
const INLINED_INTO_CHILD = 0b1000000;
/**
 * Next's `PrefetchHint.PrefetchDisabled` (`StaticPrefetchDisabled`,
 * shared/lib/app-router-types.ts:324): the segment exports
 * `prefetch = 'force-disabled'`, so it has no static response.
 */
const PREFETCH_DISABLED = 0b10000000000;

export type SegmentFetchStrategy = "static" | "runtime" | "loading" | "full" | "navigation";

export type RouteParamRef = { name: string; type: "d" | "c" | "oc" };

/** One node of a route's tree, as a segment request. */
export type RouteTreeSegment = {
  /** Request key (`""` for the root, sent as `/_index`). */
  key: string;
  /** The node's prefetch hints. */
  hints: number;
  /** The dynamic params from the root to this node, nearest first. */
  paramChain: readonly RouteParamRef[];
  /** Whether the node is a page or a slot's default leaf, which hold the page's elements. */
  leaf: "page" | "default" | null;
};

export type RouteTreeSegments = {
  segments: readonly RouteTreeSegment[];
  /** The children branch's page leaf key, null when the tree has none. */
  page: string | null;
  /** The children branch's keys above the page, by tree position (0 is the root). */
  childrenBranch: readonly string[];
  /** A parallel slot's leaf key, by wire slot id. */
  bySlotId: ReadonlyMap<string, string>;
  /** Every dynamic param of the route, by name. */
  params: ReadonlyMap<string, RouteParamRef>;
};

export type RouteEntryKey = { pathname: string; search: string; nextUrl: string | null };

export type RouteEntry = {
  key: RouteEntryKey;
  status: "pending" | "fulfilled" | "rejected";
  tree: PrefetchedRouteTree | null;
  /** Structural entries (`route:`, `__layoutIds`, slot bindings...) of the URL. */
  skeleton: AppElements | null;
  segments: RouteTreeSegments | null;
  rootParamNames: readonly string[];
  couldBeIntercepted: boolean;
  staleAt: number;
  buildId: string | null;
  /** The deployment the tree came from (`x-vinext-rsc-compatibility-id`). */
  compatibilityId: string | null;
  /** Settles when a pending entry does. */
  pending?: Promise<void>;
};

export type SegmentEntry = {
  key: string;
  varyPath: VaryPath;
  status: "pending" | "partial" | "fulfilled" | "rejected";
  /** The segment's elements, page and head entries under their role key. */
  elements: Record<string, unknown>;
  /**
   * The params the elements' segment state keys and segment maps are bound
   * to. A segment response's are unset tokens (`{}`); a navigation's are its
   * own params. Assembly rebinds them to the target's.
   */
  boundParams: Readonly<Record<string, string | string[]>>;
  varyParams: ReadonlySet<string> | null;
  fetchStrategy: SegmentFetchStrategy;
  staleAt: number;
  size: number;
  pending?: Promise<void>;
};

/** Route entries kept, least recently used dropped first. */
const MAX_ROUTE_ENTRIES = 1000;

/** Next's segment cache budget (cache-map.ts, 50 MB). */
export const SEGMENT_CACHE_MAX_BYTES = 50 * 1024 * 1024;

type CacheMapNode<V> = { path: VaryPath; value: V; size: number };

function varyPathMatches(stored: VaryPath, target: VaryPath): boolean {
  if (stored.length !== target.length) return false;
  for (let index = 0; index < stored.length; index++) {
    const part = stored[index];
    if (part === FALLBACK) continue;
    if (part !== target[index]) return false;
  }
  return true;
}

function varyPathEquals(left: VaryPath, right: VaryPath): boolean {
  return left.length === right.length && left.every((part, index) => part === right[index]);
}

function countFallbacks(path: VaryPath): number {
  let count = 0;
  for (const part of path) if (part === FALLBACK) count++;
  return count;
}

/**
 * Next's CacheMap semantics: keys are arrays, a stored `FALLBACK` matches any
 * value of the lookup, the most specific stored path wins, and the whole map
 * is LRU over a byte budget. Bucketed by the first part (the request key or
 * pathname), which is never a fallback.
 */
export class CacheMap<V> {
  private readonly buckets = new Map<string, CacheMapNode<V>[]>();
  /** Insertion order is recency: a read moves its node to the end. */
  private readonly lru = new Set<CacheMapNode<V>>();
  private bytes = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly onEvict?: (value: V) => void,
  ) {}

  get size(): number {
    return this.lru.size;
  }

  get byteSize(): number {
    return this.bytes;
  }

  /** Every stored value whose path matches `target`, most specific first. */
  matchAll(target: VaryPath): V[] {
    const bucket = this.buckets.get(String(target[0]));
    if (!bucket) return [];
    return bucket
      .filter((node) => varyPathMatches(node.path, target))
      .sort((left, right) => countFallbacks(left.path) - countFallbacks(right.path))
      .map((node) => {
        this.touch(node);
        return node.value;
      });
  }

  /** The value stored under exactly `path`. */
  getExact(path: VaryPath): V | undefined {
    return this.buckets.get(String(path[0]))?.find((node) => varyPathEquals(node.path, path))
      ?.value;
  }

  set(path: VaryPath, value: V, size: number): void {
    const key = String(path[0]);
    const bucket = this.buckets.get(key) ?? [];
    const existingIndex = bucket.findIndex((node) => varyPathEquals(node.path, path));
    if (existingIndex !== -1) this.removeNode(key, bucket[existingIndex]!, false);
    const node: CacheMapNode<V> = { path, value, size };
    const current = this.buckets.get(key) ?? bucket;
    current.push(node);
    this.buckets.set(key, current);
    this.lru.add(node);
    this.bytes += size;
    this.evict(node);
  }

  delete(path: VaryPath): void {
    const key = String(path[0]);
    const node = this.buckets.get(key)?.find((candidate) => varyPathEquals(candidate.path, path));
    if (node) this.removeNode(key, node, false);
  }

  /**
   * Every stored value, most recently used first, without touching recency:
   * optimistic routing scans them for another URL of a route.
   */
  valuesByRecency(): V[] {
    return [...this.lru].reverse().map((node) => node.value);
  }

  /** Drop every value `predicate` selects. */
  deleteWhere(predicate: (value: V) => boolean): void {
    // A snapshot: removing a node, or `onEvict`, changes the set.
    for (const node of Array.from(this.lru)) {
      if (predicate(node.value)) this.removeNode(String(node.path[0]), node, false);
    }
  }

  /** Update a stored value's byte size, then evict if the budget is exceeded. */
  resize(path: VaryPath, size: number): void {
    const node = this.buckets
      .get(String(path[0]))
      ?.find((candidate) => varyPathEquals(candidate.path, path));
    if (!node) return;
    this.bytes += size - node.size;
    node.size = size;
    this.evict(node);
  }

  clear(): void {
    this.buckets.clear();
    this.lru.clear();
    this.bytes = 0;
  }

  private touch(node: CacheMapNode<V>): void {
    this.lru.delete(node);
    this.lru.add(node);
  }

  private removeNode(key: string, node: CacheMapNode<V>, evicted: boolean): void {
    const bucket = this.buckets.get(key);
    if (bucket) {
      const index = bucket.indexOf(node);
      if (index !== -1) bucket.splice(index, 1);
      if (bucket.length === 0) this.buckets.delete(key);
    }
    if (this.lru.delete(node)) this.bytes -= node.size;
    if (evicted) this.onEvict?.(node.value);
  }

  /** Evict the least recently used values, never `keep`, until within budget. */
  private evict(keep: CacheMapNode<V>): void {
    if (this.bytes <= this.maxBytes) return;
    // A snapshot: `onEvict` may touch or add values, which reorders the set.
    for (const node of Array.from(this.lru)) {
      if (this.bytes <= this.maxBytes) return;
      if (node === keep) continue;
      this.removeNode(String(node.path[0]), node, true);
    }
  }
}

export type SegmentCache = {
  routes: CacheMap<RouteEntry>;
  segments: CacheMap<SegmentEntry>;
  /**
   * Bumped by each clear. A request started before a refresh, a revalidation
   * or an action carries data from before it, so its writes are dropped when
   * the generation moved meanwhile, as Next.js's segment cache drops writes
   * from before an invalidation.
   */
  generation: number;
};

type SegmentCacheWindow = typeof globalThis & { __VINEXT_SEGMENT_CACHE__?: SegmentCache };

export function createSegmentCache(maxBytes = SEGMENT_CACHE_MAX_BYTES): SegmentCache {
  return {
    // Route entries hold no data, only a tree and a skeleton: each counts as
    // one, so the budget is a number of routes, LRU like the segments.
    routes: new CacheMap<RouteEntry>(MAX_ROUTE_ENTRIES),
    segments: new CacheMap<SegmentEntry>(maxBytes),
    generation: 0,
  };
}

/**
 * The page's segment cache, shared on the global so every module instance
 * (link, router, browser entry) reads the same one.
 */
export function getSegmentCache(): SegmentCache {
  const scope = globalThis as SegmentCacheWindow;
  scope.__VINEXT_SEGMENT_CACHE__ ??= createSegmentCache();
  return scope.__VINEXT_SEGMENT_CACHE__;
}

/** Drop everything, as a refresh, a revalidation or a server action does. */
export function clearSegmentCache(cache: SegmentCache = getSegmentCache()): void {
  cache.routes.clear();
  cache.segments.clear();
  cache.generation++;
}

// ---------------------------------------------------------------------------
// Route tree → segment keys
// ---------------------------------------------------------------------------

function nodeKeyPart(node: PrefetchedRouteTree): string {
  return createSegmentRequestKeyPart(
    node.param === null ? node.name : [node.name, "", node.param.type],
  );
}

/** The wire tree path a layout, template or slot id carries for a request key. */
export function requestKeyToWireTreePath(key: string): string {
  return key === ROOT_SEGMENT_REQUEST_KEY ? "/" : key;
}

/**
 * Every segment of a route's tree, with its request key, as the server's
 * `describeAppRouteSegmentKeys` names them from the route, so the client
 * needs only the tree `/_tree` (or a payload's `__routeTree`) carries.
 */
export function describeRouteTreeSegments(tree: PrefetchedRouteTree): RouteTreeSegments {
  const segments: RouteTreeSegment[] = [];
  const bySlotId = new Map<string, string>();
  const params = new Map<string, RouteParamRef>();
  const childrenBranch: string[] = [];
  let page: string | null = null;

  const visit = (
    node: PrefetchedRouteTree,
    key: string,
    chain: readonly RouteParamRef[],
    onChildrenBranch: boolean,
  ): string | null => {
    const ownChain =
      node.param === null ? chain : [{ name: node.name, type: node.param.type }, ...chain];
    if (node.param !== null) params.set(node.name, { name: node.name, type: node.param.type });
    const leaf =
      node.name === PAGE_SEGMENT ? "page" : node.name === DEFAULT_SEGMENT ? "default" : null;
    segments.push({ hints: node.prefetchHints, key, leaf, paramChain: ownChain });
    if (leaf === "page" && onChildrenBranch && page === null) page = key;
    if (leaf === null && onChildrenBranch) childrenBranch.push(key);
    let branchLeaf: string | null = leaf === null ? null : key;
    for (const [slotName, child] of Object.entries(node.slots ?? {})) {
      const childKey = appendSegmentRequestKeyPart(key, slotName, nodeKeyPart(child));
      const childLeaf = visit(
        child,
        childKey,
        ownChain,
        onChildrenBranch && slotName === "children",
      );
      if (slotName === "children") {
        branchLeaf ??= childLeaf;
      } else if (childLeaf !== null) {
        // The slot id names its owner's tree path, which is the owner's key.
        bySlotId.set(
          createAppElementsWireSlotIdFromWireTreePath(slotName, requestKeyToWireTreePath(key)),
          childLeaf,
        );
      }
    }
    return branchLeaf;
  };

  visit(tree, ROOT_SEGMENT_REQUEST_KEY, [], true);
  return { bySlotId, childrenBranch, page, params, segments };
}

/** Every node of the tree by its request key, as `describeRouteTreeSegments` keys them. */
export function listRouteTreeNodesByKey(
  tree: PrefetchedRouteTree,
): Map<string, PrefetchedRouteTree> {
  const nodes = new Map<string, PrefetchedRouteTree>();
  const visit = (node: PrefetchedRouteTree, key: string, depth: number) => {
    if (depth > 256) return;
    nodes.set(key, node);
    for (const [slotName, child] of Object.entries(node.slots ?? {})) {
      visit(child, appendSegmentRequestKeyPart(key, slotName, nodeKeyPart(child)), depth + 1);
    }
  };
  visit(tree, ROOT_SEGMENT_REQUEST_KEY, 0);
  return nodes;
}

/** Whether the segment has prefetching disabled, so no static response exists for it. */
export function isPrefetchDisabledSegment(segment: RouteTreeSegment): boolean {
  return (segment.hints & PREFETCH_DISABLED) !== 0;
}

/**
 * The keys a prefetch requests: every node but those whose data rides with
 * their child, and those with prefetching disabled. Like Next's client
 * (segment-cache/scheduler.ts:2456-2469), a disabled segment never gets an
 * entry or a request: it's a transparent link in the inlining chain, so a
 * parent that inlined through it (InlinedIntoChild) rides with the
 * descendant that accepted it (server/app-render/collect-segment-data.tsx:
 * 655-661, 786-800), never with the disabled segment itself.
 */
export function listRouteSegmentRequestKeys(described: RouteTreeSegments): string[] {
  const keys = described.segments
    .filter(
      (segment) =>
        (segment.hints & INLINED_INTO_CHILD) === 0 && !isPrefetchDisabledSegment(segment),
    )
    .map((segment) => segment.key);
  keys.push(HEAD_SEGMENT_REQUEST_KEY);
  return keys;
}

/** The param names at or above the root layout, which stay concrete in every vary path. */
export function resolveRootParamNames(rootLayoutTreePath: string | null): string[] {
  if (rootLayoutTreePath === null) return [];
  const names: string[] = [];
  for (const folder of rootLayoutTreePath.split("/")) {
    const param = folder === "" ? null : getSegmentParam(folder);
    if (param) names.push(param.paramName);
  }
  return names;
}

// ---------------------------------------------------------------------------
// Vary paths
// ---------------------------------------------------------------------------

export type TargetParams = Readonly<Record<string, string | string[] | undefined>>;

function formatParamValue(value: string | string[] | undefined): string {
  if (value === undefined) return "";
  return Array.isArray(value) ? value.join("/") : value;
}

function isSearchSegment(key: string): boolean {
  return (
    key === HEAD_SEGMENT_REQUEST_KEY || key.endsWith(`/${PAGE_SEGMENT}`) || key === PAGE_SEGMENT
  );
}

/**
 * The vary path a segment is stored under: its request key, the search
 * string for a page or head that may read it, then its param chain nearest
 * first, a param it didn't read as `FALLBACK` (design §4.2). With
 * `varyParams === null` (not tracked) every param is concrete, and so is the
 * search string. A root param is always concrete, as Next's `isRootParam`.
 */
export function createSegmentVaryPath(options: {
  key: string;
  /**
   * The route's page request key. The head's vary path starts with it and the
   * head's own key: the server knows one head per URL, so its bare key would
   * let two param-less pages share one head (Next.js's getHeadRequestKey,
   * segment-cache/cache.ts, v16.4.6).
   */
  pageKey?: string | null;
  paramChain: readonly RouteParamRef[];
  params: TargetParams;
  rootParamNames: readonly string[];
  search: string;
  varyParams: ReadonlySet<string> | null;
}): VaryPath {
  const { key, pageKey, paramChain, params, rootParamNames, search, varyParams } = options;
  const path: VaryPathPart[] = [
    key === HEAD_SEGMENT_REQUEST_KEY && pageKey ? `${pageKey}${HEAD_SEGMENT_REQUEST_KEY}` : key,
  ];
  if (isSearchSegment(key)) {
    // A static segment never renders search params (they're holes in a
    // static shell), so it serves every query string; an untracked one may
    // have read them.
    path.push(varyParams === null || varyParams.has("?") ? search : FALLBACK);
  }
  for (const param of paramChain) {
    const concrete =
      varyParams === null || varyParams.has(param.name) || rootParamNames.includes(param.name);
    path.push(concrete ? formatParamValue(params[param.name]) : FALLBACK);
  }
  return path;
}

/** The path a lookup for `target` matches stored paths against: every part concrete. */
export function createSegmentLookupPath(options: {
  key: string;
  pageKey?: string | null;
  paramChain: readonly RouteParamRef[];
  params: TargetParams;
  search: string;
}): VaryPath {
  return createSegmentVaryPath({ ...options, rootParamNames: [], varyParams: null });
}

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

const COMPLETENESS: Record<SegmentEntry["status"], number> = {
  rejected: 0,
  pending: 1,
  partial: 2,
  fulfilled: 3,
};

/**
 * Next's `isExistingSegmentEntryPreferred`: the more complete entry wins; at
 * the same completeness a runtime render beats a static one, then the one
 * that stays fresh longer does.
 */
export function isExistingSegmentEntryPreferred(
  existing: SegmentEntry,
  candidate: SegmentEntry,
  now = Date.now(),
): boolean {
  if (existing.staleAt <= now || existing.status === "rejected") return false;
  const existingRank = COMPLETENESS[existing.status];
  const candidateRank = COMPLETENESS[candidate.status];
  if (existingRank !== candidateRank) return existingRank > candidateRank;
  const existingRuntime = existing.fetchStrategy !== "static";
  const candidateRuntime = candidate.fetchStrategy !== "static";
  if (existingRuntime !== candidateRuntime) return existingRuntime;
  return existing.staleAt > candidate.staleAt;
}

/** Store `entry` unless a stored one at the same path is preferred. Returns the kept entry. */
export function upsertSegmentEntry(
  entry: SegmentEntry,
  cache: SegmentCache = getSegmentCache(),
  now = Date.now(),
): SegmentEntry {
  const existing = cache.segments.getExact(entry.varyPath);
  if (existing && existing !== entry && isExistingSegmentEntryPreferred(existing, entry, now)) {
    return existing;
  }
  cache.segments.set(entry.varyPath, entry, entry.size);
  return entry;
}

/**
 * The best fresh entry for `lookupPath`: the most complete, then the most
 * specific. A pending one is returned only when nothing settled matches, so
 * a caller can wait for it.
 */
export function readSegmentEntry(
  lookupPath: VaryPath,
  cache: SegmentCache = getSegmentCache(),
  now = Date.now(),
): SegmentEntry | null {
  let best: SegmentEntry | null = null;
  for (const entry of cache.segments.matchAll(lookupPath)) {
    if (entry.status === "rejected" || entry.staleAt <= now) continue;
    if (best === null || COMPLETENESS[entry.status] > COMPLETENESS[best.status]) best = entry;
  }
  return best;
}

function routeEntryPath(key: RouteEntryKey, couldBeIntercepted: boolean): VaryPath {
  return [key.pathname, key.search, couldBeIntercepted ? (key.nextUrl ?? "") : FALLBACK];
}

export function upsertRouteEntry(entry: RouteEntry, cache: SegmentCache = getSegmentCache()): void {
  cache.routes.set(routeEntryPath(entry.key, entry.couldBeIntercepted), entry, 1);
}

/** The fresh route entry for a URL, from the source page `nextUrl` when it intercepts. */
export function readRouteEntry(
  key: RouteEntryKey,
  cache: SegmentCache = getSegmentCache(),
  now = Date.now(),
): RouteEntry | null {
  for (const entry of cache.routes.matchAll([key.pathname, key.search, key.nextUrl ?? ""])) {
    if (entry.status === "rejected") continue;
    if (entry.status === "fulfilled" && entry.staleAt <= now) continue;
    return entry;
  }
  return null;
}

// The prefetch policy plans a route's static attempts from its cached tree,
// and reads it through this slot (see segment-cache-route-tree-reader.ts).
(globalThis as SegmentCacheRouteTreeReaderScope)[SEGMENT_CACHE_ROUTE_TREE_READER] = (key) =>
  readRouteEntry(key)?.tree ?? null;

export function deleteRouteEntry(entry: RouteEntry, cache: SegmentCache = getSegmentCache()): void {
  cache.routes.delete(routeEntryPath(entry.key, entry.couldBeIntercepted));
}

// ---------------------------------------------------------------------------
// The single writer
// ---------------------------------------------------------------------------

/** The role key an element is stored under in its segment, and the segment's key. */
export type ElementPlacement = { key: string; role: string };

function routeIdSuffix(id: string, prefix: string): string | null {
  return id.startsWith(prefix) ? id.slice(prefix.length) : null;
}

/**
 * Where an element of a payload for `routeId` belongs: its segment's request
 * key and the key it's stored under, a role for the URL's own concrete ids
 * (design §5.3). Null for route-level entries (`route:`, metadata), which are
 * the skeleton, and for elements the tree doesn't place.
 */
export function placeAppElement(
  id: string,
  routeId: string,
  described: RouteTreeSegments | null,
): ElementPlacement | null {
  if (id.startsWith("__") && !id.startsWith("__vinext_")) return null;
  if (routeIdSuffix(id, APP_ROUTE_HEAD_ID_PREFIX) === routeId) {
    return { key: HEAD_SEGMENT_REQUEST_KEY, role: SEGMENT_HEAD_ROLE };
  }
  if (routeIdSuffix(id, APP_STREAMING_METADATA_BODY_ID_PREFIX) === routeId) {
    return { key: HEAD_SEGMENT_REQUEST_KEY, role: SEGMENT_HEAD_BODY_ROLE };
  }
  if (routeIdSuffix(id, APP_STREAMING_METADATA_OUTLET_ID_PREFIX) === routeId) {
    return { key: HEAD_SEGMENT_REQUEST_KEY, role: SEGMENT_HEAD_OUTLET_ROLE };
  }
  const fallback = routeIdSuffix(id, APP_ROUTE_FALLBACK_ID_PREFIX);
  if (fallback !== null) {
    const [status, position, ...rest] = fallback.split(":");
    if (rest.join(":") !== routeId || status === undefined || position === undefined) return null;
    const role = `${SEGMENT_FALLBACK_ROLE_PREFIX}${status}:${position}`;
    if (position === "page") return described?.page ? { key: described.page, role } : null;
    // A position is a depth on the children branch.
    const depth = Number(position);
    const key = described ? childrenBranchKeyAt(described, depth) : null;
    return key === null ? null : { key, role };
  }
  const parsed = AppElementsWire.parseElementKey(id);
  if (parsed === null) return null;
  switch (parsed.kind) {
    case "layout":
    case "template": {
      const wire = id.slice(id.indexOf(":") + 1);
      return { key: wire === "/" ? ROOT_SEGMENT_REQUEST_KEY : wire, role: id };
    }
    case "page":
      if (
        parsed.interceptionContext !== null ||
        AppElementsWire.encodeRouteId(parsed.path, null) !== routeId
      ) {
        return null;
      }
      return described?.page ? { key: described.page, role: SEGMENT_PAGE_ROLE } : null;
    case "slot": {
      const leaf =
        described?.bySlotId.get(id) ?? (parsed.name === "children" ? described?.page : undefined);
      return leaf === undefined || leaf === null ? null : { key: leaf, role: id };
    }
    case "route":
      return null;
  }
}

function childrenBranchKeyAt(described: RouteTreeSegments, depth: number): string | null {
  if (!Number.isInteger(depth) || depth < 0) return null;
  return described.childrenBranch[depth] ?? null;
}

export type WriteElementsOptions = {
  /** The URL's params, which the elements' state keys are bound to. */
  params: TargetParams;
  /** The URL the payload is for. */
  url: string;
  strategy: SegmentFetchStrategy;
  /** The route tree, when the payload has none of its own. */
  tree?: PrefetchedRouteTree | null;
  /** Whether a part of the payload is still a hole (a partial shell). */
  isPartial?: boolean;
  /** Stale time in seconds; the payload's `__dynamicStaleTime` otherwise. */
  staleTimeSeconds?: number;
  /** Fallback lifetime when neither carries one. */
  fallbackTtlMs: number;
  /** Params each element read, by request key; null when not tracked. */
  varyParamsByKey?: ReadonlyMap<string, ReadonlySet<string> | null>;
  rootParamNames?: readonly string[];
  now?: number;
  cache?: SegmentCache;
};

function readPayloadRouteTree(
  payload: Readonly<Record<string, unknown>>,
): PrefetchedRouteTree | null {
  const value = payload[APP_ROUTE_TREE_KEY];
  return typeof value === "object" && value !== null && "name" in value
    ? (value as PrefetchedRouteTree)
    : null;
}

/** The route tree an elements payload carries as meta, if any (design §4.6). */
export function readAppElementsRouteTree(
  payload: Readonly<Record<string, unknown>>,
): PrefetchedRouteTree | null {
  return readPayloadRouteTree(payload);
}

function estimateSize(elements: Record<string, unknown>): number {
  // Decoded React trees have no byte size; count entries so the LRU still
  // orders them. A server response's bytes are used when known.
  return 1024 * Math.max(1, Object.keys(elements).length);
}

/**
 * Split an elements payload by segment and upsert one entry per segment, so
 * a navigation, a prefetch, a refresh or the hydration payload all feed the
 * same cache (design §4.3). Returns the entries written.
 */
export function writeElementsIntoSegmentCache(
  payload: Readonly<Record<string, unknown>>,
  options: WriteElementsOptions,
): SegmentEntry[] {
  const routeId = payload[APP_ROUTE_KEY];
  if (typeof routeId !== "string") return [];
  const tree = readPayloadRouteTree(payload) ?? options.tree ?? null;
  const described = tree ? describeRouteTreeSegments(tree) : null;
  const url = new URL(options.url, "http://n");
  const now = options.now ?? Date.now();
  const carried = payload[APP_DYNAMIC_STALE_TIME_KEY];
  const staleTimeSeconds =
    options.staleTimeSeconds ??
    (typeof carried === "number" && Number.isFinite(carried) && carried >= 0 ? carried : undefined);
  const staleAt =
    staleTimeSeconds === undefined ? now + options.fallbackTtlMs : now + staleTimeSeconds * 1000;
  if (staleAt <= now) return [];

  const groups = new Map<string, Record<string, unknown>>();
  for (const [id, value] of Object.entries(payload)) {
    const placement = placeAppElement(id, routeId, described);
    if (placement === null) continue;
    const group = groups.get(placement.key) ?? {};
    group[placement.role] = value;
    groups.set(placement.key, group);
  }

  const chainByKey = new Map<string, readonly RouteParamRef[]>();
  for (const segment of described?.segments ?? []) chainByKey.set(segment.key, segment.paramChain);
  const allParams = [...(described?.params.values() ?? [])];
  const boundParams: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(options.params)) {
    if (value !== undefined) boundParams[name] = value;
  }

  const written: SegmentEntry[] = [];
  for (const [key, elements] of groups) {
    const paramChain =
      key === HEAD_SEGMENT_REQUEST_KEY ? [...allParams].reverse() : chainByKey.get(key);
    // Without the tree a layout's chain is read off its key, nearest first.
    const chain = paramChain ?? paramChainFromKey(key);
    const varyParams = options.varyParamsByKey?.get(key) ?? null;
    const entry: SegmentEntry = {
      boundParams,
      elements,
      fetchStrategy: options.strategy,
      key,
      size: estimateSize(elements),
      staleAt,
      status: options.isPartial === true ? "partial" : "fulfilled",
      varyParams,
      varyPath: createSegmentVaryPath({
        key,
        pageKey: described?.page ?? null,
        paramChain: chain,
        params: options.params,
        rootParamNames: options.rootParamNames ?? [],
        search: url.search,
        varyParams,
      }),
    };
    written.push(upsertSegmentEntry(entry, options.cache, now));
  }
  return written;
}

/** The dynamic params a request key names, nearest first (`/$d$team/$c$slug` → slug, team). */
export function paramChainFromKey(key: string): RouteParamRef[] {
  const chain: RouteParamRef[] = [];
  for (const part of key.split("/")) {
    if (!part.startsWith("$")) continue;
    const folderName = parseSegmentRequestKeyPart(part);
    const param = folderName === null ? null : getSegmentParam(folderName);
    if (param === null) continue;
    // Interception params (`di(..)`) bind like their plain type.
    const type = param.paramType.startsWith("c") ? "c" : param.paramType === "oc" ? "oc" : "d";
    chain.unshift({ name: param.paramName, type });
  }
  return chain;
}
