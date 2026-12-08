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
 *   `Vary` with the router headers, and the entry's `Cache-Control` as
 *   Next.js derives it from its revalidate and expire (app-page-runtime.ts,
 *   v16.4.6, 2067-2119). A key outside the route's tree is a 404; a key in it
 *   whose data isn't stored is rendered then.
 * - Body: the Flight encoding of a {@link SegmentPrefetchBody}.
 * - `/_tree`: its JSON row 0 (the route tree, computed per request), then,
 *   when the page's entry is stored, the stored `/_tree` value: a standalone
 *   Flight stream of a {@link SegmentPrefetchBody} whose `rsc` is the route
 *   skeleton (`route:` entries and `__` metadata). The client splits the body
 *   at the first newline and decodes the rest on its own.
 */

import { cloneElement, isValidElement } from "react";
import type { AppPageSegmentData } from "vinext/shims/cache-handler";
import type { AppPageParams } from "./app-page-boundary.js";
import { canonicalizeAppPageParams } from "./app-page-segment-state.js";
import {
  AppElementsWire,
  APP_DYNAMIC_STALE_TIME_KEY,
  APP_ROUTE_FALLBACK_ID_PREFIX,
  APP_ROUTE_HEAD_ID_PREFIX,
  APP_STREAMING_METADATA_BODY_ID_PREFIX,
  APP_STREAMING_METADATA_OUTLET_ID_PREFIX,
} from "./app-elements.js";
import {
  createRouteTreePrefetch,
  createRouteTreePrefetchFromSegmentSizes,
  describeAppRouteSegmentBundles,
  describeAppRouteSegmentKeys,
  recordBuildPrefetchHints,
  type AppRouteTreePrefetchRoute,
  type PrefetchInliningConfig,
  type TreePrefetch,
} from "./app-route-tree-prefetch.js";
import {
  DEFAULT_SEGMENT,
  FULL_SEGMENT_REQUEST_KEY,
  HEAD_SEGMENT_REQUEST_KEY,
  PAGE_SEGMENT,
  TREE_SEGMENT_REQUEST_KEY,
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
  /** A segment's body, or its elements alone for the completeness probe. */
  model: unknown,
  options: { onError: (error: unknown) => string | void; signal?: AbortSignal },
) => Promise<{ prelude: ReadableStream<Uint8Array> }>;

/**
 * Hands a page render's own segment split to the segment prefetch that asked
 * for the render (server/app-segment-prefetch.ts), so a payload rendered on
 * demand is split once: by the RSC entry's write, whose result the response
 * reuses. `arm` takes that write; `collected` resolves with what it split, or
 * null when the render scheduled no write or the write split nothing.
 */
export type AppPageSegmentDataSink = {
  arm(write: Promise<unknown>): void;
  settle(segmentData: AppPageSegmentData | null): void;
  collected(): Promise<AppPageSegmentData | null>;
};

export function createAppPageSegmentDataSink(): AppPageSegmentDataSink {
  let armed = false;
  let resolve!: (segmentData: AppPageSegmentData | null) => void;
  // The first settlement wins: the collector's result, else the write's end.
  const result = new Promise<AppPageSegmentData | null>((settle) => {
    resolve = settle;
  });
  return {
    arm(write) {
      armed = true;
      void write.then(
        () => resolve(null),
        () => resolve(null),
      );
    },
    settle(segmentData) {
      resolve(segmentData);
    },
    collected() {
      return armed ? result : Promise.resolve(null);
    },
  };
}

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
  /**
   * The route tree the client reads for this page (`/_tree`), whose inlining
   * hints say which responses carry which segments. Defaults to the one
   * `/_tree` serves: the build's, else the runtime policy's
   * (createRouteTreePrefetch).
   */
  hintTree?: TreePrefetch | null;
  /**
   * The build's size pass, on by default while prerendering: measure each
   * segment's response and compute the route's tree from them, as Next.js's
   * collectPrefetchHints does on the prerender it collects
   * (collect-segment-data.tsx:360-520, v16.4.6). The first page of a route
   * measures, and every page of it is bundled by that tree, which the build
   * writes to its hints manifest (recordBuildPrefetchHints). A page with no
   * static shell to measure (a layout whose whole output is a hole) gives the
   * route none, and the runtime's tree bundles it.
   */
  measurePrefetchHints?: boolean;
  /** Defaults to the app's config (configureRouteTreePrefetch). */
  prefetchInlining?: PrefetchInliningConfig;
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
      } catch (thrown) {
        // A row still pending (a hole of a partial shell, which the open
        // decode keeps pending) throws its chunk; it's re-encoded as it is,
        // and stays a hole. Anything else is a row the render errored, which
        // re-encodes as that error.
        if (isThenable(thrown)) {
          state.pending = true;
        } else {
          console.error("[vinext] Segment data collection read an errored row:", thrown);
        }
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
    // pending one is a hole. A row that arrived but isn't initialized yet
    // (React's `resolved_model`) initializes when its `then` is called.
    if (value.status !== "fulfilled" && value.status !== "rejected" && value.status !== "pending") {
      value.then(
        () => {},
        () => {},
      );
    }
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
  return {
    collisions,
    rewrite: { segment, stateKey: createStateKeyTokenizer(paramTypes) },
  };
}

/**
 * Rewrites each param's state key (`name|value|type`, alone or inside a JSON
 * array key, app-page-segment-state.ts) to its unset token, whatever the
 * value: a slot's keys are built from its own params (app-page-route-wiring
 * `slotParams`), which a route's params needn't hold, so the name is matched
 * and the value never needs to be known.
 */
function createStateKeyTokenizer(
  paramTypes: ReadonlyMap<string, SegmentParam["paramType"]>,
): (stateKey: string) => string {
  const tokenize = (stateKey: string): string => {
    if (stateKey.startsWith("[")) {
      let parts: unknown;
      try {
        parts = JSON.parse(stateKey);
      } catch {
        return stateKey;
      }
      if (!Array.isArray(parts)) return stateKey;
      let changed = false;
      const next = parts.map((part: unknown) => {
        if (typeof part !== "string") return part;
        const tokenized = tokenize(part);
        if (tokenized !== part) changed = true;
        return tokenized;
      });
      return changed ? JSON.stringify(next) : stateKey;
    }
    const first = stateKey.indexOf("|");
    const last = stateKey.lastIndexOf("|");
    if (first <= 0 || last === first) return stateKey;
    const name = stateKey.slice(0, first);
    const type = stateKey.slice(last + 1);
    if (paramTypes.get(name) !== type) return stateKey;
    return `${name}|${createSegmentRequestKeyPart([name, "", type])}|${type}`;
  };
  return tokenize;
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

/**
 * Whether a decoded element is a hole as a whole: a row still pending, not an
 * element with holes inside. A layout like that blocks everything below it
 * in the page's shell: under Next.js its children never render in the
 * prerender, so the route has no static shell to measure and gets no build
 * hint tree (prefetch-inlining.test.ts, "instant false at root").
 */
function isWholeHole(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  if ((value as { $$typeof?: unknown }).$$typeof === REACT_LAZY_TYPE) {
    const lazy = value as { _init?: unknown; _payload?: unknown };
    if (typeof lazy._init !== "function") return false;
    try {
      (lazy._init as (payload: unknown) => unknown)(lazy._payload);
      return false;
    } catch (thrown) {
      return isThenable(thrown);
    }
  }
  if (isThenable(value)) {
    // A row that arrived but isn't initialized yet initializes when its
    // `then` is called (rewriteParamValues).
    if (value.status !== "fulfilled" && value.status !== "rejected" && value.status !== "pending") {
      value.then(
        () => {},
        () => {},
      );
    }
    return value.status !== "fulfilled" && value.status !== "rejected";
  }
  return false;
}

async function gzipByteLength(bytes: ArrayBuffer): Promise<number> {
  const compressed = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return (await new Response(compressed).arrayBuffer()).byteLength;
}

function waitForMacrotask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Two render tasks: what Next.js waits before halting a segment's render. */
async function waitForRenderTasks(): Promise<void> {
  await waitForMacrotask();
  await waitForMacrotask();
}

/**
 * Whether the elements encode completely, without a hole: Next.js's
 * completeness probe (collect-segment-data.tsx:1408-1430), a separate
 * prerender of them that resolves within the render tasks only when nothing
 * in them is still pending. Reading each value's status instead would count a
 * row that arrived but isn't initialized as a hole.
 */
async function encodesCompletely(
  rsc: Record<string, unknown>,
  prerender: AppSegmentFlightPrerender,
): Promise<boolean> {
  const controller = new AbortController();
  let complete = false;
  const probe = prerender(rsc, { onError() {}, signal: controller.signal }).then(
    async ({ prelude }) => {
      complete = !controller.signal.aborted;
      await prelude.cancel();
    },
    () => {},
  );
  await waitForRenderTasks();
  controller.abort();
  await probe;
  return complete;
}

async function encodeSegmentBody(
  body: Omit<SegmentPrefetchBody, "isPartial">,
  prerender: AppSegmentFlightPrerender,
): Promise<ArrayBuffer> {
  const isPartial = !(await encodesCompletely(body.rsc, prerender));
  const controller = new AbortController();
  const result = prerender(
    { ...body, isPartial },
    {
      onError(error) {
        // A hole halted at the end is postponed, not an error.
        if (controller.signal.aborted) return;
        console.error("[vinext] Segment prefetch encode error:", error);
      },
      signal: controller.signal,
    },
  );
  // Like Next.js (collect-segment-data.tsx:1389-1393), the render halts after
  // two render tasks whatever it holds: every row the payload has is decoded
  // already, so the complete parts are out, holes stay postponed, and a
  // pending value the walk didn't see can't keep the response waiting.
  await waitForRenderTasks();
  controller.abort();
  const { prelude } = await result;
  return new Response(prelude).arrayBuffer();
}

/**
 * Split a page's Flight payload into the responses its segment prefetches
 * get, keyed by `Next-Router-Segment-Prefetch` value, like Next.js's
 * collectSegmentData (server/app-render/collect-segment-data.tsx). Every node
 * of the route's tree gets a response, an empty one when no element belongs to
 * it, so a key in the tree is never a miss. Route-level entries (`route:`, the
 * payload metadata) are the route skeleton, per URL, stored under `/_tree`
 * (server/app-route-tree-prefetch.ts serves it after the tree).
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
      (await import("./app-prefetch-hints-flight.js")).decodePrerenderedFlight(data, {
        keepOpen: true,
      }));
  const decoded = await decode(rscData);
  if (!isPlainRecord(decoded)) return null;
  // The whole buffer is enqueued at once; one render task later every row it
  // holds is parsed, as Next.js waits after its decode
  // (collect-segment-data.tsx:189-198). Holes stay pending: the stream never
  // closes.
  await waitForMacrotask();

  const route = options.route;
  const keys = describeAppRouteSegmentKeys(route);
  const groups = new Map<string, SegmentGroup>();
  for (const header of keys.headers) groups.set(header, { rsc: {}, varyKeys: [] });
  let placed = false;
  const measurePrefetchHints =
    (options.measurePrefetchHints ?? process.env.VINEXT_PRERENDER === "1") &&
    typeof route.pattern === "string";
  // A layout whose whole output is a hole (measurePrefetchHints).
  let hasWholeHoleLayout = false;
  const add = (header: string | undefined, key: string, value: unknown, varyKey: string | null) => {
    if (header === undefined) return;
    const group = groups.get(header);
    if (!group) return;
    group.rsc[key] = value;
    group.varyKeys.push(varyKey);
    placed = true;
  };

  const headerByTreeId = new Map<string, string>();
  for (const [position, header] of keys.byTreePosition) {
    const treePath =
      position === 0 ? "/" : `/${route.routeSegments.slice(0, position).join("/")}`;
    headerByTreeId.set(AppElementsWire.encodeLayoutId(treePath), header);
    headerByTreeId.set(AppElementsWire.encodeTemplateId(treePath), header);
  }

  // What no segment holds is the route's skeleton (`route:` entries, the
  // payload's `__` metadata, an intercepting page): per URL, served after the
  // route tree in `/_tree`, as Next.js stores its route tree under that key
  // (collect-segment-data.tsx:323-324).
  const skeleton: Record<string, unknown> = {};
  const place = (id: string, value: unknown): void => {
    if (id.startsWith(APP_ROUTE_HEAD_ID_PREFIX)) {
      add(HEAD_SEGMENT_REQUEST_KEY, SEGMENT_HEAD_ROLE_KEY, value, SEGMENT_HEAD_ROLE_KEY);
      return;
    }
    if (id.startsWith(APP_STREAMING_METADATA_BODY_ID_PREFIX)) {
      add(HEAD_SEGMENT_REQUEST_KEY, SEGMENT_HEAD_BODY_ROLE_KEY, value, SEGMENT_HEAD_ROLE_KEY);
      return;
    }
    if (id.startsWith(APP_STREAMING_METADATA_OUTLET_ID_PREFIX)) {
      add(HEAD_SEGMENT_REQUEST_KEY, SEGMENT_HEAD_OUTLET_ROLE_KEY, value, SEGMENT_HEAD_ROLE_KEY);
      return;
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
      return;
    }
    const parsed = AppElementsWire.parseElementKey(id);
    if (parsed === null) return;
    switch (parsed.kind) {
      case "layout":
        if (measurePrefetchHints && isWholeHole(value)) hasWholeHoleLayout = true;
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
  };
  for (const [id, value] of Object.entries(decoded)) {
    placed = false;
    place(id, value);
    if (!placed) skeleton[id] = value;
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
  const rewritten = new Map<string, Record<string, unknown>>();
  const encodeGroups = (members: readonly string[]) => {
    const rsc: Record<string, unknown> = {};
    const varyKeys: (string | null)[] = [];
    for (const member of members) {
      Object.assign(rsc, rewritten.get(member));
      // A hint tree measured on another render of the route can name a
      // response no segment of this one holds: it gets its members' data.
      varyKeys.push(...(groups.get(member)?.varyKeys ?? []));
    }
    return encodeSegmentBody(
      {
        ...(buildId ? { buildId } : {}),
        rsc,
        staleTime,
        varyParams: resolveVaryParams({ rsc, varyKeys }, options.varyParams, collisions),
      },
      options.prerender,
    );
  };
  await Promise.all(
    [...groups].map(async ([header, group]) => {
      const state: RewriteState = { memo: new Map(), pending: false };
      rewritten.set(
        header,
        rewriteParamValues(group.rsc, rewrite, state, 0) as Record<string, unknown>,
      );
      segmentData[header] = await encodeGroups([header]);
    }),
  );

  // Bundle the responses as the route's tree says, as Next.js's
  // collectSegmentData does (collect-segment-data.tsx:1005-1110, v16.4.6): a
  // segment inlined into its child is served in the response of the
  // descendant that ends its chain, and a segment with static prefetching
  // disabled emits nothing (the client never asks for it; a request for it
  // anyway renders it, as any key the entry doesn't hold). The head keeps
  // its own response: vinext's client always reads `/_head` on its own.
  let hintTree: TreePrefetch | null | undefined = options.hintTree;
  if (hintTree === undefined && measurePrefetchHints) {
    hintTree = await recordBuildPrefetchHints(route.pattern!, async () => {
      if (hasWholeHoleLayout) return null;
      const sizes = new Map<string, number>();
      await Promise.all(
        Object.entries(segmentData).map(async ([header, bytes]) => {
          sizes.set(header, await gzipByteLength(bytes));
        }),
      );
      return createRouteTreePrefetchFromSegmentSizes(route, sizes, {
        prefetchInlining: options.prefetchInlining,
      });
    });
  }
  hintTree ??= await createRouteTreePrefetch(route, {
    ...(options.prefetchInlining === undefined
      ? {}
      : { prefetchInlining: options.prefetchInlining }),
  });
  const { bundleOf } = describeAppRouteSegmentBundles(hintTree, {
    prefetchInlining: options.prefetchInlining,
  });
  const membersByResponse = new Map<string, string[]>();
  for (const header of groups.keys()) {
    if (!bundleOf.has(header)) continue;
    const response = bundleOf.get(header);
    if (response !== header) delete segmentData[header];
    if (response === null || response === undefined) continue;
    const members = membersByResponse.get(response) ?? [];
    members.push(header);
    membersByResponse.set(response, members);
  }
  await Promise.all(
    [...membersByResponse].map(async ([response, members]) => {
      // A segment that is its own response already has it; a lone ancestor
      // bundled elsewhere lost its own above, so its response gets its data.
      if (members.length === 1 && members[0] === response) return;
      // Ancestors first, then the segment itself, as Next.js's bundle lists
      // them; distinct ids, so the order only fixes the bytes.
      const ordered = [...members.filter((member) => member !== response), response];
      segmentData[response] = await encodeGroups(ordered);
    }),
  );
  const skeletonState: RewriteState = { memo: new Map(), pending: false };
  // The skeleton names the URL's own params and concrete ids, so its values
  // stay as rendered: only the walk for postponed holes runs.
  const skeletonRsc = rewriteParamValues(
    skeleton,
    { segment: new Map(), stateKey: (key) => key },
    skeletonState,
    0,
  ) as Record<string, unknown>;
  segmentData[TREE_SEGMENT_REQUEST_KEY] = await encodeSegmentBody(
    {
      ...(buildId ? { buildId } : {}),
      rsc: skeletonRsc,
      staleTime,
      varyParams: null,
    },
    options.prerender,
  );
  if (options.includeFull) segmentData[FULL_SEGMENT_REQUEST_KEY] = rscData.slice(0);
  return segmentData;
}
