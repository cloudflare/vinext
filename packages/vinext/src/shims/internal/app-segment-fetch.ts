/**
 * Segment prefetch requests and their decoding, as Next.js's segment cache
 * sends them (client/components/segment-cache/cache.ts,
 * `fetchRouteOnCacheMiss` and `fetchSegmentOnCacheMiss`):
 *
 * - the route tree: the concrete URL with `Next-Router-Segment-Prefetch: /_tree`;
 * - a segment: the same URL with its request key (`/_index` for the root,
 *   `/_head` for the head).
 *
 * The URL is the page's own, `_rsc` is the hash of these headers, and the
 * deployment id travels in a header like every other RSC request
 * (`createRscRequestHeaders`). A response without `x-nextjs-postponed: 2`
 * wasn't served from the per-segment cache (a dynamic page without Cache
 * Components): the prefetch falls back to the whole-page request, as Next's
 * `wasServedFromPerSegmentCache` does.
 *
 * In `output: "export"` a static host can't select a segment by header, so
 * each request names the file the build wrote for it
 * (`<route>/__next<key with "/" as ".">.txt`, `getStaticExportSegmentOutputPath`),
 * and any successful response counts as served per segment, since every
 * byte of an export is static (Next's `addSegmentPathToUrlInOutputExportMode`
 * and `isOutputExportMode` checks in segment-cache/cache.ts).
 */

import { isUnknownRecord } from "../../utils/record.js";
import { AppElementsWire, type AppElements } from "../../server/app-elements.js";
import {
  createRscRequestUrl,
  formatRscRequestPath,
  parseRscRequestPath,
  VINEXT_RSC_CONTENT_TYPE,
} from "../../server/app-rsc-cache-busting.js";
import {
  NEXT_ROUTER_PREFETCH_HEADER,
  NEXT_ROUTER_SEGMENT_PREFETCH_HEADER,
  VINEXT_RSC_RENDER_MODE_HEADER,
} from "../../server/headers.js";
import {
  HEAD_SEGMENT_REQUEST_KEY,
  TREE_SEGMENT_REQUEST_KEY,
  toSegmentPrefetchHeader,
} from "../../server/app-segment-request-key.js";
import { releaseAppPrefetchFetchSlot } from "./app-prefetch-fetch-queue.js";
import type { PrefetchedRouteTree } from "./app-prefetched-route-tree.js";
import {
  createSegmentLookupPath,
  createSegmentVaryPath,
  describeRouteTreeSegments,
  getSegmentCache,
  listRouteSegmentRequestKeys,
  readRouteEntry,
  readSegmentEntry,
  resolveRootParamNames,
  upsertRouteEntry,
  upsertSegmentEntry,
  type RouteEntry,
  type RouteEntryKey,
  type RouteParamRef,
  type SegmentCache,
  type SegmentEntry,
  type TargetParams,
} from "./app-segment-cache.js";

/** Next's header marking a response served from the per-segment cache. */
export const NEXT_DID_POSTPONE_HEADER = "x-nextjs-postponed";
export const SEGMENT_DATA_POSTPONED_VALUE = "2";
/** Next's floor on a server stale time (`getStaleTimeMs`). */
const MIN_STALE_TIME_SECONDS = 30;

export type DecodeFlight = (response: Response) => Promise<unknown>;

/** Whether this is a production `output: "export"` build, as Next's `isOutputExportMode`. */
function isOutputExportMode(): boolean {
  return process.env.NODE_ENV === "production" && process.env.__NEXT_CONFIG_OUTPUT === "export";
}

/** Whether the response is Flight that the per-segment cache served. */
export function wasServedFromPerSegmentCache(response: Response): boolean {
  // A static host sets neither header: a successful response is the file the
  // build wrote, and a malformed one fails to decode.
  if (isOutputExportMode()) return response.ok;
  return (
    response.ok &&
    response.headers.get(NEXT_DID_POSTPONE_HEADER) === SEGMENT_DATA_POSTPONED_VALUE &&
    response.headers.get("content-type")?.toLowerCase().startsWith(VINEXT_RSC_CONTENT_TYPE) === true
  );
}

/** The header value naming `key`: the root's empty request key is `/_index`. */
function segmentPrefetchHeaderFor(key: string): string {
  return key === TREE_SEGMENT_REQUEST_KEY || key === HEAD_SEGMENT_REQUEST_KEY
    ? key
    : toSegmentPrefetchHeader(key);
}

/** The headers of a segment request for `key` (`/_tree`, `/_head`, a request key). */
export function createSegmentRequestHeaders(base: Headers, key: string): Headers {
  const headers = new Headers(base);
  headers.set(NEXT_ROUTER_PREFETCH_HEADER, "1");
  headers.set(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER, segmentPrefetchHeaderFor(key));
  // A segment is the static render, whatever stage a whole-page prefetch
  // would ask for.
  headers.delete(VINEXT_RSC_RENDER_MODE_HEADER);
  return headers;
}

/**
 * The static file an export's client requests for `key` (a header value:
 * `/_tree`, `/_index`, `/_head`, a request key), as Next's
 * `addSegmentPathToUrlInOutputExportMode`: the file sits in the route's
 * directory, named `__next` plus the key with each "/" as ".", plus `.txt`.
 * The search string stays, as Next keeps it; a static host ignores it.
 */
export function createStaticExportSegmentUrl(href: string, key: string): string {
  const url = parseRscRequestPath(href);
  const routeDir = url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
  url.pathname = `${routeDir}/__next${key.replace(/\//g, ".")}.txt`;
  return formatRscRequestPath(url);
}

/**
 * The href an `output: "export"` route's files are requested under, ported
 * from Next.js's `fetchRouteOnCacheMiss` (segment-cache/cache.ts:1887-1902,
 * v16.4.6). A proxy in front of a static host may redirect the page without
 * redirecting its segment files, so a HEAD request finds where the page
 * really lives, and an error status (a WAF's 403, a backend's 5xx) means
 * there's nothing to prefetch. Response#ok can't be used: a 3xx isn't ok.
 *
 * Null when the page can't be prefetched: an error status, a failed request,
 * or a redirect to another origin, whose files the app's relative RSC URLs
 * can't name. Outside export mode, `href` itself.
 *
 * Like Next.js, the HEAD is sent only on a route cache miss: while the
 * cache holds a fresh route entry for `href`, its answer is reused. A refusal
 * is kept for Next's `REJECTION_BACKOFF_MS` (cache.ts:121, 1896), so links
 * to a page that can't be prefetched don't send it again meanwhile.
 */
export async function resolveStaticExportRouteHref(
  href: string,
  cache: SegmentCache = getSegmentCache(),
): Promise<string | null> {
  if (typeof window === "undefined" || !isOutputExportMode()) return href;
  let resolutions = staticExportRouteResolutions.get(cache);
  if (resolutions === undefined) {
    resolutions = new Map();
    staticExportRouteResolutions.set(cache, resolutions);
  }
  const now = Date.now();
  const known = resolutions.get(href);
  if (known !== undefined && isResolutionReusable(href, known, cache, now)) {
    return known.rejectedUntil === null || known.rejectedUntil === 0 ? known.resolved : null;
  }
  // Only answers still reusable stay: one per route the cache holds, plus the
  // refusals still backing off and the requests in flight.
  for (const [other, resolution] of resolutions) {
    if (!isResolutionReusable(other, resolution, cache, now)) resolutions.delete(other);
  }
  const resolution: StaticExportRouteResolution = {
    generation: cache.generation,
    rejectedUntil: null,
    resolved: headStaticExportRoute(href),
  };
  resolutions.set(href, resolution);
  const resolved = await resolution.resolved;
  resolution.rejectedUntil = resolved === null ? Date.now() + REJECTION_BACKOFF_MS : 0;
  return resolved;
}

/**
 * Whether a resolution still answers for `href`: it's from this generation of
 * the cache, and it's in flight, a refusal still backing off, or a success
 * whose route entry is still fresh (the HEAD is sent only on a route cache
 * miss).
 */
function isResolutionReusable(
  href: string,
  resolution: StaticExportRouteResolution,
  cache: SegmentCache,
  now: number,
): boolean {
  if (resolution.generation !== cache.generation) return false;
  if (resolution.rejectedUntil === null) return true;
  if (resolution.rejectedUntil > 0) return resolution.rejectedUntil > now;
  const keyUrl = new URL(href, "http://n");
  const route = readRouteEntry(
    { nextUrl: null, pathname: keyUrl.pathname, search: keyUrl.search },
    cache,
    now,
  );
  return route?.status === "fulfilled";
}

/** Next.js's back-off for a route it couldn't prefetch (segment-cache/cache.ts:121). */
const REJECTION_BACKOFF_MS = 10 * 1000;

type StaticExportRouteResolution = {
  generation: number;
  /** Null while the HEAD is in flight; 0 once it succeeded; else when a refusal expires. */
  rejectedUntil: number | null;
  resolved: Promise<string | null>;
};

const staticExportRouteResolutions = new WeakMap<
  SegmentCache,
  Map<string, StaticExportRouteResolution>
>();

/** Testing only: the hrefs whose HEAD answer the cache keeps, in insertion order. */
export function _getStaticExportRouteResolutionHrefsForTests(cache: SegmentCache): string[] {
  return [...(staticExportRouteResolutions.get(cache)?.keys() ?? [])];
}

async function headStaticExportRoute(href: string): Promise<string | null> {
  const url = new URL(href, window.location.href);
  let head: Response;
  try {
    head = await fetch(url, { method: "HEAD" });
  } catch {
    return null;
  }
  if (head.status < 200 || head.status >= 400) return null;
  if (!head.redirected) return href;
  const redirected = new URL(head.url);
  if (redirected.origin !== url.origin) return null;
  return `${redirected.pathname}${redirected.search}`;
}

/** The URL of a segment request for `key`, whose headers are `headers`. */
export async function createSegmentRequestUrl(
  href: string,
  headers: Headers,
  key: string,
): Promise<string> {
  if (typeof window !== "undefined" && isOutputExportMode()) {
    return createStaticExportSegmentUrl(href, segmentPrefetchHeaderFor(key));
  }
  return createRscRequestUrl(href, headers);
}

function staleAtFor(staleTimeSeconds: unknown, fallbackTtlMs: number, now: number): number {
  return typeof staleTimeSeconds === "number" &&
    Number.isFinite(staleTimeSeconds) &&
    staleTimeSeconds >= 0
    ? now + Math.max(staleTimeSeconds, MIN_STALE_TIME_SECONDS) * 1000
    : now + fallbackTtlMs;
}

export type DecodedSegmentBody = {
  buildId: string | null;
  rsc: Record<string, unknown>;
  isPartial: boolean;
  staleTime: number;
  varyParams: string[] | null;
};

/** `SegmentPrefetchBody` (server/app-segment-data.ts), or null when malformed. */
export function parseSegmentPrefetchBody(value: unknown): DecodedSegmentBody | null {
  if (!isUnknownRecord(value) || !isUnknownRecord(value.rsc)) return null;
  const varyParams = value.varyParams;
  if (
    varyParams !== null &&
    !(Array.isArray(varyParams) && varyParams.every((name) => typeof name === "string"))
  ) {
    return null;
  }
  return {
    buildId: typeof value.buildId === "string" ? value.buildId : null,
    isPartial: value.isPartial === true,
    rsc: value.rsc,
    staleTime: typeof value.staleTime === "number" ? value.staleTime : -1,
    varyParams: varyParams as string[] | null,
  };
}

export type DecodedRouteTree = {
  buildId: string | null;
  skeleton: AppElements | null;
  staleTime: number;
  tree: PrefetchedRouteTree;
};

/**
 * The `/_tree` response's row 0, `{ tree, buildId, staleTime }`, plain JSON
 * (C's `parseRouteTreePrefetchBody` reads the same row). Null when it's not a
 * route tree.
 */
export function parseRouteTreeRow(body: string): Omit<DecodedRouteTree, "skeleton"> | null {
  if (!body.startsWith("0:")) return null;
  const end = body.indexOf("\n");
  let value: unknown;
  try {
    value = JSON.parse(body.slice(2, end === -1 ? undefined : end));
  } catch {
    return null;
  }
  if (
    !isUnknownRecord(value) ||
    !isUnknownRecord(value.tree) ||
    typeof value.tree.name !== "string"
  )
    return null;
  return {
    buildId: typeof value.buildId === "string" ? value.buildId : null,
    staleTime: typeof value.staleTime === "number" ? value.staleTime : -1,
    tree: value.tree as PrefetchedRouteTree,
  };
}

/**
 * The route skeleton's Flight stream in a `/_tree` body: every byte after
 * row 0's newline. S2's server appends it as a separate, complete stream
 * (its row ids start at 0 again), so it's decoded on its own. Null when
 * nothing follows row 0: the page has no stored entry (a dynamic page without
 * Cache Components, draft mode, dev), and the prefetch falls back to the
 * whole page.
 */
export function sliceRouteTreeSkeletonStream(body: ArrayBuffer): ArrayBuffer | null {
  const bytes = new Uint8Array(body);
  const newline = bytes.indexOf(0x0a);
  if (newline === -1 || newline === bytes.length - 1) return null;
  return body.slice(newline + 1);
}

/**
 * The tree row and, when the server sent one and it decodes, the skeleton:
 * the `rsc` of the trailing stream's `SegmentPrefetchBody`, which holds the
 * URL's `route:` element and its payload metadata with the URL's own values.
 */
export async function decodeRouteTreeBody(
  body: ArrayBuffer,
  headers: Headers,
  decode: DecodeFlight | undefined,
): Promise<DecodedRouteTree | null> {
  const row = parseRouteTreeRow(new TextDecoder().decode(body));
  if (row === null) return null;
  const stream = decode ? sliceRouteTreeSkeletonStream(body) : null;
  let skeleton: AppElements | null = null;
  if (stream !== null && decode) {
    try {
      const value = parseSegmentPrefetchBody(await decode(new Response(stream, { headers })));
      if (value !== null) skeleton = value.rsc as AppElements;
    } catch {
      skeleton = null;
    }
  }
  return { ...row, skeleton };
}

/** A browser pathname without the router's basePath, as the server matches routes. */
export function toAppPathname(pathname: string): string {
  const basePath = process.env.__NEXT_ROUTER_BASEPATH ?? "";
  if (basePath === "" || (pathname !== basePath && !pathname.startsWith(`${basePath}/`))) {
    return pathname;
  }
  return pathname.slice(basePath.length) || "/";
}

/**
 * The params of `pathname` for `tree`, read the way the router state reads
 * them (`createFlightRouterStateFromRouteTree`): along the children branch, a
 * dynamic node takes one part, a catch-all the rest.
 */
export function resolveRouteTreeParams(
  tree: PrefetchedRouteTree,
  pathname: string,
): Record<string, string | string[]> {
  // The tree starts at the app's root, below the basePath a browser URL has.
  const parts = toAppPathname(pathname)
    .split("/")
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
  const params: Record<string, string | string[]> = {};
  let node: PrefetchedRouteTree | undefined = tree;
  let index = 0;
  while (node) {
    if (node.param !== null) {
      if (node.param.type === "d") {
        params[node.name] = parts[index] ?? "";
        index++;
      } else {
        const rest = parts.slice(index);
        if (rest.length > 0 || node.param.type === "c") params[node.name] = rest;
        index = parts.length;
      }
    } else if (node.name !== "" && !node.name.startsWith("(") && !node.name.startsWith("__")) {
      index++;
    }
    node = node.slots?.children;
  }
  return params;
}

export type RouteEntryFromTreeOptions = {
  key: RouteEntryKey;
  compatibilityId?: string | null;
  couldBeIntercepted: boolean;
  fallbackTtlMs: number;
  now?: number;
  cache?: SegmentCache;
  /** The cache generation the tree was requested in: a stale one isn't stored. */
  generation?: number;
};

/** Store the route entry a decoded `/_tree` response describes. */
export function writeRouteEntryFromTree(
  decoded: DecodedRouteTree,
  options: RouteEntryFromTreeOptions,
): RouteEntry {
  const now = options.now ?? Date.now();
  const skeleton = decoded.skeleton;
  const rootLayoutTreePath =
    skeleton === null ? null : (safeReadMetadata(skeleton)?.rootLayoutTreePath ?? null);
  const entry: RouteEntry = {
    buildId: decoded.buildId,
    compatibilityId: options.compatibilityId ?? null,
    couldBeIntercepted: options.couldBeIntercepted,
    key: options.key,
    rootParamNames: resolveRootParamNames(rootLayoutTreePath),
    segments: describeRouteTreeSegments(decoded.tree),
    skeleton,
    staleAt: staleAtFor(decoded.staleTime, options.fallbackTtlMs, now),
    status: "fulfilled",
    tree: decoded.tree,
  };
  const cache = options.cache ?? getSegmentCache();
  if (options.generation === undefined || options.generation === cache.generation) {
    upsertRouteEntry(entry, cache);
  }
  return entry;
}

function safeReadMetadata(elements: AppElements) {
  try {
    return AppElementsWire.readMetadata(elements);
  } catch {
    return null;
  }
}

export type FetchRouteSegmentsOptions = {
  href: string;
  baseHeaders: Headers;
  route: RouteEntry;
  /** Sends one segment request, through the prefetch queue. */
  send: (rscUrl: string, headers: Headers) => Promise<Response>;
  decode: DecodeFlight;
  fallbackTtlMs: number;
  cache?: SegmentCache;
  now?: () => number;
  /** The cache generation the requests belong to; the current one by default. */
  generation?: number;
};

/**
 * Request every segment of the route the cache doesn't hold for the URL, and
 * store each. Resolves true when every segment is cached afterwards, false
 * when one wasn't served per segment (the caller falls back to the
 * whole-page prefetch) or failed.
 */
export async function fetchRouteSegments(options: FetchRouteSegmentsOptions): Promise<boolean> {
  const { route } = options;
  if (route.segments === null || route.skeleton === null || route.tree === null) return false;
  const cache = options.cache ?? getSegmentCache();
  const clock = options.now ?? Date.now;
  const url = new URL(options.href, "http://n");
  const params = resolveRouteTreeParams(route.tree, url.pathname);
  const allParams = [...route.segments.params.values()];
  const chainByKey = new Map<string, readonly RouteParamRef[]>();
  for (const segment of route.segments.segments) chainByKey.set(segment.key, segment.paramChain);

  const requests = listRouteSegmentRequestKeys(route.segments).map(async (key) => {
    const paramChain =
      key === HEAD_SEGMENT_REQUEST_KEY ? [...allParams].reverse() : (chainByKey.get(key) ?? []);
    const lookup = createSegmentLookupPath({
      key,
      pageKey: route.segments?.page ?? null,
      paramChain,
      params,
      search: url.search,
    });
    const existing = readSegmentEntry(lookup, cache, clock());
    if (existing !== null && existing.status !== "pending") return true;
    if (existing?.pending) {
      await existing.pending;
      const settled = readSegmentEntry(lookup, cache, clock());
      return settled !== null && settled.status !== "pending";
    }
    return fetchSegment({ ...options, cache, key, paramChain, params, search: url.search });
  });
  const results = await Promise.all(requests);
  return results.every(Boolean);
}

async function fetchSegment(
  options: FetchRouteSegmentsOptions & {
    cache: SegmentCache;
    key: string;
    paramChain: readonly RouteParamRef[];
    params: TargetParams;
    search: string;
  },
): Promise<boolean> {
  const { cache, key, paramChain, params, route, search } = options;
  const generation = options.generation ?? cache.generation;
  const clock = options.now ?? Date.now;
  const headers = createSegmentRequestHeaders(options.baseHeaders, key);
  const rscUrl = await createSegmentRequestUrl(options.href, headers, key);
  if (cache.generation !== generation) return false;
  // A pending entry keyed by the target's concrete path dedupes concurrent
  // prefetches of the same URL until the response says what it varies on.
  const pendingPath = createSegmentLookupPath({
    key,
    pageKey: route.segments?.page ?? null,
    paramChain,
    params,
    search,
  });
  let settle!: () => void;
  const pending: SegmentEntry = {
    boundParams: {},
    elements: {},
    fetchStrategy: "static",
    key,
    pending: new Promise<void>((resolve) => {
      settle = resolve;
    }),
    size: 0,
    staleAt: clock() + options.fallbackTtlMs,
    status: "pending",
    varyParams: null,
    varyPath: pendingPath,
  };
  upsertSegmentEntry(pending, cache, clock());
  try {
    const response = await options.send(rscUrl, headers);
    if (!wasServedFromPerSegmentCache(response)) {
      releaseAppPrefetchFetchSlot(response);
      void response.body?.cancel().catch(() => {});
      return false;
    }
    // Decoding reads the body, so the prefetch queue's slot is freed once it
    // has, as snapshotRscResponse frees a whole-page prefetch's: a segment
    // response that kept it would hold one of the few default slots for good,
    // and a link's later prefetch (the one a navigation waits on) would never
    // start.
    let decoded: unknown;
    try {
      decoded = await options.decode(response);
    } finally {
      releaseAppPrefetchFetchSlot(response);
    }
    const body = parseSegmentPrefetchBody(decoded);
    if (body === null) return false;
    if (route.buildId !== null && body.buildId !== null && body.buildId !== route.buildId) {
      return false;
    }
    const now = clock();
    const varyParams = body.varyParams === null ? null : new Set(body.varyParams);
    const entry: SegmentEntry = {
      boundParams: {},
      elements: body.rsc,
      fetchStrategy: "static",
      key,
      size: estimateBodySize(body.rsc),
      staleAt: staleAtFor(body.staleTime, options.fallbackTtlMs, now),
      status: body.isPartial ? "partial" : "fulfilled",
      varyParams,
      varyPath: createSegmentVaryPath({
        key,
        pageKey: route.segments?.page ?? null,
        paramChain,
        params,
        rootParamNames: route.rootParamNames,
        search,
        varyParams,
      }),
    };
    // A clear while the response was in flight voided what it carries.
    if (cache.generation !== generation) return false;
    upsertSegmentEntry(entry, cache, now);
    return true;
  } catch {
    return false;
  } finally {
    // The pending placeholder is replaced (same path) or dropped.
    if (cache.segments.getExact(pendingPath) === pending) cache.segments.delete(pendingPath);
    settle();
  }
}

function estimateBodySize(rsc: Record<string, unknown>): number {
  return 1024 * Math.max(1, Object.keys(rsc).length);
}
