/**
 * Per-segment prefetch responses: a page's static shell payload split by
 * segment, as Next.js's collectSegmentData splits a prerendered page
 * (server/app-render/collect-segment-data.tsx, v16.4.6).
 *
 * Contract (S2/S3/S4):
 *
 * - Storage: `CachedAppPageValue.segmentData` (shims/cache-handler.ts), keyed
 *   by the `Next-Router-Segment-Prefetch` value of each response, on the
 *   entry whose `rscData` it was collected from: a Cache Components static
 *   shell (`appIsrStaticShellRscKey(pathname)`) or, without Cache Components,
 *   a static or ISR page's RSC entry (`appIsrRscKey(pathname)`), as Next.js
 *   collects segments on its legacy prerender too (app-render.tsx, v16.4.6).
 * - Request: the page's canonical URL with `RSC: 1`, `Next-Router-Prefetch: 1`
 *   and `Next-Router-Segment-Prefetch: <key>`. The query (`_rsc`, `dpl`) never
 *   selects data.
 * - Response: `Content-Type: text/x-component`, `x-nextjs-postponed: 2`,
 *   `Vary` with the router headers. A key outside the route's tree is a 404; a
 *   key in it whose data isn't stored is rendered then.
 * - Body: the Flight encoding of a {@link SegmentPrefetchBody}; `/_tree` keeps
 *   its JSON row (server/app-route-tree-prefetch.ts).
 */

import { cloneElement, isValidElement } from "react";
import type { AppPageSegmentData } from "vinext/shims/cache-handler";
import type { AppPageParams } from "./app-page-boundary.js";
import {
  canonicalizeAppPageParams,
  createAppPageSegmentStateKeyRebinder,
} from "./app-page-segment-state.js";
import {
  AppElementsWire,
  APP_DYNAMIC_STALE_TIME_KEY,
  APP_ROUTE_FALLBACK_ID_PREFIX,
  APP_ROUTE_HEAD_ID_PREFIX,
  APP_STREAMING_METADATA_BODY_ID_PREFIX,
  APP_STREAMING_METADATA_OUTLET_ID_PREFIX,
} from "./app-elements.js";
import {
  describeAppRouteSegmentKeys,
  type AppRouteTreePrefetchRoute,
} from "./app-route-tree-prefetch.js";
import {
  DEFAULT_SEGMENT,
  FULL_SEGMENT_REQUEST_KEY,
  HEAD_SEGMENT_REQUEST_KEY,
  PAGE_SEGMENT,
  createSegmentRequestKeyPart,
  getSegmentParam,
  type SegmentParam,
} from "./app-segment-request-key.js";

/** Response header Next.js's client checks for `'2'` on per-segment data. */
export const NEXT_DID_POSTPONE_HEADER = "x-nextjs-postponed";
/** Its value when the response was served from per-segment data. */
export const SEGMENT_DATA_POSTPONED_VALUE = "2";

/**
 * Request headers a cache of segment responses must key on, besides the
 * pathname. The query is not part of the key.
 */
export const SEGMENT_PREFETCH_CACHE_KEY_HEADERS = [
  "rsc",
  "next-router-prefetch",
  "next-router-segment-prefetch",
] as const;

/**
 * The keys a segment body gives the elements whose wire ids are concrete
 * (they name the request's pathname), so the body is the same bytes for
 * every param value it doesn't read. The client puts the target's own ids
 * back (design §5.3).
 */
export const SEGMENT_PAGE_ROLE_KEY = "__PAGE__";
export const SEGMENT_HEAD_ROLE_KEY = "__HEAD__";
export const SEGMENT_HEAD_BODY_ROLE_KEY = "__HEAD_BODY__";
export const SEGMENT_HEAD_OUTLET_ROLE_KEY = "__HEAD_OUTLET__";
/** `__FALLBACK__:<status>:<position>` for a route's access boundary fallback. */
export const SEGMENT_FALLBACK_ROLE_PREFIX = "__FALLBACK__:";

/**
 * One segment response. Field names follow the bodies vinext already measures
 * for prefetch inlining (`measureAppRouteTreePrefetchSizes`), so a measured
 * size is the size served.
 */
export type SegmentPrefetchBody = {
  buildId?: string;
  /**
   * The segment's elements: layout, template and slot ids as they are on the
   * wire (bracket-free, pattern-named), page and head elements under their
   * role keys. A bundled (inlined) response holds several segments' elements.
   */
  rsc: Record<string, unknown>;
  /** Holes still postponed: the client needs runtime data for them. */
  isPartial: boolean;
  /** Seconds the client keeps it; -1 for the client default. */
  staleTime: number;
  /** The params these elements read; null when unknown (vary on all). */
  varyParams: string[] | null;
};

/**
 * The params each element of a render read, recorded by the params thenables
 * the render gave it (shims/thenable-params.ts `elementId`). Keyed by wire id,
 * or by role for the page (`__PAGE__`) and the head (`__HEAD__`), whose ids are
 * concrete. `unattributed` holds reads no element claimed (root params, a
 * render-wide closed param): every segment varies on them.
 */
export type AppPageElementVaryParams = {
  byElement: ReadonlyMap<string, ReadonlySet<string>>;
  unattributed: ReadonlySet<string>;
};

/** The Flight prerender of the RSC environment (`react-server-dom` static). */
export type AppSegmentFlightPrerender = (
  model: SegmentPrefetchBody,
  options: { onError: (error: unknown) => string | void; signal?: AbortSignal },
) => Promise<{ prelude: ReadableStream<Uint8Array> }>;

export type CollectAppPageSegmentDataOptions = {
  buildId?: string | null;
  /** Decodes the page's Flight payload; defaults to the build's decoder. */
  decode?: (rscData: ArrayBuffer) => Promise<unknown>;
  /** Also store the whole payload as `/_full`, as Next.js does under PPR. */
  includeFull?: boolean;
  /** The params the payload rendered with. */
  params: AppPageParams;
  prerender: AppSegmentFlightPrerender;
  route: AppRouteTreePrefetchRoute;
  /** Per element vary params; null or absent when the render didn't track them. */
  varyParams?: AppPageElementVaryParams | null;
};

const REACT_ELEMENT_TYPES = new Set<unknown>([
  Symbol.for("react.transitional.element"),
  Symbol.for("react.element"),
]);
const REACT_LAZY_TYPE = Symbol.for("react.lazy");
const MAX_REWRITE_DEPTH = 256;
/** Props whose strings are segment state keys (app-page-segment-state.ts). */
const STATE_KEY_PROPS = new Set(["resetKey", "segmentKey", "stateKey"]);

type ParamValueRewrite = {
  /** A state key with the params' values, to the same key with their unset tokens. */
  stateKey: (key: string) => string;
  /** A resolved segment (a `segmentMap` entry) that is a param's value, to its token. */
  segment: ReadonlyMap<string, string>;
};

type RewriteState = { pending: boolean; memo: Map<object, unknown> };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isThenable(value: unknown): value is PromiseLike<unknown> & { status?: unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function rewriteSegmentMap(segmentMap: unknown, rewrite: ParamValueRewrite): unknown {
  if (!isPlainRecord(segmentMap)) return segmentMap;
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, segments] of Object.entries(segmentMap)) {
    if (!Array.isArray(segments)) {
      next[key] = segments;
      continue;
    }
    next[key] = segments.map((segment: unknown) => {
      const token = typeof segment === "string" ? rewrite.segment.get(segment) : undefined;
      if (token === undefined) return segment;
      changed = true;
      return token;
    });
  }
  return changed ? next : segmentMap;
}

/**
 * The decoded value with each param value in vinext's segment bookkeeping
 * (state keys, segment maps) replaced by the param's unset token, so a
 * segment's bytes are the same for every value it doesn't read, as Next.js's
 * are (its keys live in the client's router state, not in segment data). The
 * client puts the target's values back when it assembles the segment. Marks
 * `state.pending` when part of the value is still a hole.
 */
function rewriteParamValues(
  value: unknown,
  rewrite: ParamValueRewrite,
  state: RewriteState,
  depth: number,
): unknown {
  if (depth > MAX_REWRITE_DEPTH || typeof value !== "object" || value === null) return value;
  const memoized = state.memo.get(value);
  if (memoized !== undefined) return memoized;
  let result: unknown = value;
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map((item) => {
      const next = rewriteParamValues(item, rewrite, state, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    result = changed ? items : value;
  } else if ((value as { $$typeof?: unknown }).$$typeof === REACT_LAZY_TYPE) {
    const lazy = value as { _init?: unknown; _payload?: unknown };
    if (typeof lazy._init === "function") {
      let resolved: unknown;
      let isResolved = false;
      try {
        resolved = (lazy._init as (payload: unknown) => unknown)(lazy._payload);
        isResolved = true;
      } catch {
        // A hole the payload left (a postponed part of a partial shell), or a
        // row that errored: re-encoded as it is.
        state.pending = true;
      }
      if (isResolved) {
        const next = rewriteParamValues(resolved, rewrite, state, depth + 1);
        result = next !== resolved ? next : value;
      }
    }
  } else if (REACT_ELEMENT_TYPES.has((value as { $$typeof?: unknown }).$$typeof)) {
    const element = value as Parameters<typeof cloneElement>[0];
    const props = (element as { props?: unknown }).props;
    if (isPlainRecord(props)) {
      const changes: Record<string, unknown> = {};
      let changed = false;
      for (const [key, prop] of Object.entries(props)) {
        let next: unknown;
        if (typeof prop === "string" && STATE_KEY_PROPS.has(key)) {
          next = rewrite.stateKey(prop);
        } else if (key === "segmentMap") {
          next = rewriteSegmentMap(prop, rewrite);
        } else {
          next = rewriteParamValues(prop, rewrite, state, depth + 1);
        }
        if (next !== prop) {
          changes[key] = next;
          changed = true;
        }
      }
      if (changed && isValidElement(element)) result = cloneElement(element, changes);
    }
  } else if (isThenable(value)) {
    // A decoded row the payload streams later: fulfilled ones are walked, a
    // pending one is a hole.
    if (value.status === "fulfilled") {
      const fulfilled = (value as { value?: unknown }).value;
      const next = rewriteParamValues(fulfilled, rewrite, state, depth + 1);
      if (next !== fulfilled) result = Promise.resolve(next);
    } else if (value.status !== "rejected") {
      state.pending = true;
    }
  } else if (isPlainRecord(value)) {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const rewritten = rewriteParamValues(item, rewrite, state, depth + 1);
      if (rewritten !== item) changed = true;
      next[key] = rewritten;
    }
    result = changed ? next : value;
  }
  state.memo.set(value, result);
  return result;
}

function formatSegmentValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? (value.length === 0 ? undefined : value.join("/")) : value;
}

/**
 * The rewrite of `params`' values to their tokens, and the params whose value
 * is also spelled as a static segment of the route, which a segment map can't
 * tell apart: segments vary on those instead.
 */
function createParamValueRewrite(
  route: AppRouteTreePrefetchRoute,
  params: AppPageParams,
): { collisions: Set<string>; rewrite: ParamValueRewrite } {
  const folderNames = [
    ...route.routeSegments,
    ...Object.values(route.slots ?? {}).flatMap((slot) => slot.routeSegments ?? []),
  ];
  const staticSegments = new Set<string>([PAGE_SEGMENT, DEFAULT_SEGMENT, "(__SLOT__)"]);
  const paramTypes = new Map<string, SegmentParam["paramType"]>();
  for (const folderName of folderNames) {
    const param = getSegmentParam(folderName);
    if (param) paramTypes.set(param.paramName, param.paramType);
    else staticSegments.add(folderName);
  }
  const namesByValue = new Map<string, string[]>();
  for (const name of paramTypes.keys()) {
    const value = formatSegmentValue(params[name]);
    if (value === undefined || value === "") continue;
    namesByValue.set(value, [...(namesByValue.get(value) ?? []), name]);
  }
  const segment = new Map<string, string>();
  const collisions = new Set<string>();
  for (const [value, names] of namesByValue) {
    if (names.length > 1 || staticSegments.has(value)) {
      for (const name of names) collisions.add(name);
      continue;
    }
    const name = names[0]!;
    segment.set(value, createSegmentRequestKeyPart([name, "", paramTypes.get(name)!]));
  }
  const rebind = createAppPageSegmentStateKeyRebinder(params, {});
  return {
    collisions,
    rewrite: { segment, stateKey: rebind ?? ((key) => key) },
  };
}

type SegmentGroup = {
  /** Wire ids, or role keys for concrete ids. */
  rsc: Record<string, unknown>;
  /** The keys of `AppPageElementVaryParams.byElement` its elements read under, null for none. */
  varyKeys: (string | null)[];
};

/** The role key of a route fallback id, `__FALLBACK__:<status>:<position>`. */
function parseRouteFallbackId(id: string): { position: number | "page"; role: string } | null {
  if (!id.startsWith(APP_ROUTE_FALLBACK_ID_PREFIX)) return null;
  const [status, position] = id.slice(APP_ROUTE_FALLBACK_ID_PREFIX.length).split(":");
  if (status === undefined || position === undefined) return null;
  if (position !== "page" && !/^\d+$/.test(position)) return null;
  return {
    position: position === "page" ? "page" : Number(position),
    role: `${SEGMENT_FALLBACK_ROLE_PREFIX}${status}:${position}`,
  };
}

function resolveVaryParams(
  group: SegmentGroup,
  varyParams: AppPageElementVaryParams | null | undefined,
  collisions: ReadonlySet<string>,
): string[] | null {
  if (!varyParams) return null;
  const names = new Set<string>([...varyParams.unattributed, ...collisions]);
  for (const key of group.varyKeys) {
    if (key === null) continue;
    const read = varyParams.byElement.get(key);
    // An element whose params thenable wasn't tracked may have read anything.
    if (read === undefined) return null;
    for (const name of read) names.add(name);
  }
  // A static shell leaves search params to holes, as Next.js's does.
  names.delete("?");
  return [...names].sort();
}

function waitForMacrotask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function encodeSegmentBody(
  body: SegmentPrefetchBody,
  prerender: AppSegmentFlightPrerender,
): Promise<ArrayBuffer> {
  const controller = new AbortController();
  const result = prerender(body, {
    onError(error) {
      // A hole aborted at the end of the walk is postponed, not an error.
      if (controller.signal.aborted) return;
      console.error("[vinext] Segment prefetch encode error:", error);
    },
    signal: controller.signal,
  });
  if (body.isPartial) {
    // Like Next.js's collectSegmentData, the holes are left postponed: every
    // row the payload holds is decoded already, so one task is enough for the
    // complete parts to encode.
    await waitForMacrotask();
    controller.abort();
  }
  const { prelude } = await result;
  return new Response(prelude).arrayBuffer();
}

/**
 * Split a page's Flight payload into the responses its segment prefetches
 * get, keyed by `Next-Router-Segment-Prefetch` value, like Next.js's
 * collectSegmentData (server/app-render/collect-segment-data.tsx). Every node
 * of the route's tree gets a response, an empty one when no element belongs to
 * it, so a key in the tree is never a miss. Route-level entries (`route:`, the
 * payload metadata) stay out: they are the route skeleton, per URL.
 *
 * Returns null when the payload isn't an elements map.
 */
export async function collectAppPageSegmentData(
  rscData: ArrayBuffer,
  options: CollectAppPageSegmentDataOptions,
): Promise<AppPageSegmentData | null> {
  // The decoder needs the RSC environment's Flight client, loaded only here.
  const decode =
    options.decode ??
    (async (data: ArrayBuffer) =>
      (await import("./app-prefetch-hints-flight.js")).decodePrerenderedFlight(data));
  const decoded = await decode(rscData);
  if (!isPlainRecord(decoded)) return null;
  // The decoder parses rows as they arrive; let it reach the end of the
  // buffer before the walk reads which parts are holes.
  await waitForMacrotask();

  const route = options.route;
  const keys = describeAppRouteSegmentKeys(route);
  const groups = new Map<string, SegmentGroup>();
  for (const header of keys.headers) groups.set(header, { rsc: {}, varyKeys: [] });
  const add = (header: string | undefined, key: string, value: unknown, varyKey: string | null) => {
    if (header === undefined) return;
    const group = groups.get(header);
    if (!group) return;
    group.rsc[key] = value;
    group.varyKeys.push(varyKey);
  };

  const headerByTreeId = new Map<string, string>();
  for (const [position, header] of keys.byTreePosition) {
    const treePath =
      position === 0 ? "/" : `/${route.routeSegments.slice(0, position).join("/")}`;
    headerByTreeId.set(AppElementsWire.encodeLayoutId(treePath), header);
    headerByTreeId.set(AppElementsWire.encodeTemplateId(treePath), header);
  }

  for (const [id, value] of Object.entries(decoded)) {
    if (id.startsWith(APP_ROUTE_HEAD_ID_PREFIX)) {
      add(HEAD_SEGMENT_REQUEST_KEY, SEGMENT_HEAD_ROLE_KEY, value, SEGMENT_HEAD_ROLE_KEY);
      continue;
    }
    if (id.startsWith(APP_STREAMING_METADATA_BODY_ID_PREFIX)) {
      add(HEAD_SEGMENT_REQUEST_KEY, SEGMENT_HEAD_BODY_ROLE_KEY, value, SEGMENT_HEAD_ROLE_KEY);
      continue;
    }
    if (id.startsWith(APP_STREAMING_METADATA_OUTLET_ID_PREFIX)) {
      add(HEAD_SEGMENT_REQUEST_KEY, SEGMENT_HEAD_OUTLET_ROLE_KEY, value, SEGMENT_HEAD_ROLE_KEY);
      continue;
    }
    const fallback = parseRouteFallbackId(id);
    if (fallback) {
      // A not-found, forbidden or unauthorized file renders without params.
      add(
        fallback.position === "page" ? keys.page : keys.byTreePosition.get(fallback.position),
        fallback.role,
        value,
        null,
      );
      continue;
    }
    const parsed = AppElementsWire.parseElementKey(id);
    if (parsed === null) continue;
    switch (parsed.kind) {
      case "layout":
        add(headerByTreeId.get(id), id, value, id);
        break;
      case "template":
        // A template gets no params.
        add(headerByTreeId.get(id), id, value, null);
        break;
      case "page":
        if (parsed.interceptionContext === null) {
          add(keys.page, SEGMENT_PAGE_ROLE_KEY, value, SEGMENT_PAGE_ROLE_KEY);
        }
        break;
      case "slot":
        add(
          keys.bySlotId.get(id) ?? (parsed.name === "children" ? keys.page : undefined),
          id,
          value,
          id,
        );
        break;
      case "route":
        break;
    }
  }

  // Matched params are canonical (app-rsc-route-matching.ts), as are the
  // state keys the render built from them.
  const params = { ...options.params };
  canonicalizeAppPageParams(params);
  const { collisions, rewrite } = createParamValueRewrite(route, params);
  const carriedStaleTime = decoded[APP_DYNAMIC_STALE_TIME_KEY];
  const staleTime =
    typeof carriedStaleTime === "number" && Number.isFinite(carriedStaleTime)
      ? carriedStaleTime
      : -1;
  const buildId =
    options.buildId === undefined ? (process.env.__VINEXT_BUILD_ID ?? null) : options.buildId;
  const segmentData: Record<string, ArrayBuffer> = {};
  await Promise.all(
    [...groups].map(async ([header, group]) => {
      const state: RewriteState = { memo: new Map(), pending: false };
      const rsc = rewriteParamValues(group.rsc, rewrite, state, 0) as Record<string, unknown>;
      segmentData[header] = await encodeSegmentBody(
        {
          ...(buildId ? { buildId } : {}),
          rsc,
          isPartial: state.pending,
          staleTime,
          varyParams: resolveVaryParams(group, options.varyParams, collisions),
        },
        options.prerender,
      );
    }),
  );
  if (options.includeFull) segmentData[FULL_SEGMENT_REQUEST_KEY] = rscData.slice(0);
  return segmentData;
}
