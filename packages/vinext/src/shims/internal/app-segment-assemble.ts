/**
 * Builds an App Router payload for a target URL from the segment cache: the
 * URL's route skeleton, then for each segment of its tree the cached entry
 * whose vary path matches the target (design §4.4).
 *
 * Segments are stored once for every URL that agrees with them on the params
 * they read, so two things are put back here:
 * - the URL's concrete ids: a page or head group is stored under its role
 *   (`__PAGE__`, `__HEAD__`, ...), and gets `page:<path>`, the head prefix
 *   and the route fallback ids of the target's route (design §5.3);
 * - the target's param values in vinext's segment bookkeeping (state keys,
 *   segment maps), which a segment response carries as unset tokens and a
 *   navigation's write carries as its own values (app-segment-data.ts,
 *   `rewriteParamValues`, is the server half).
 */

import { cloneElement, isValidElement } from "react";
import {
  APP_ROUTE_FALLBACK_ID_PREFIX,
  APP_ROUTE_HEAD_ID_PREFIX,
  APP_ROUTE_KEY,
  APP_STREAMING_METADATA_BODY_ID_PREFIX,
  APP_STREAMING_METADATA_OUTLET_ID_PREFIX,
  APP_UNMATCHED_SLOT_WIRE_VALUE,
  UNMATCHED_SLOT,
  type AppElements,
} from "../../server/app-elements.js";
import { createAppPageSegmentStateKeyRebinder } from "../../server/app-page-segment-state.js";
import {
  HEAD_SEGMENT_REQUEST_KEY,
  createSegmentRequestKeyPart,
} from "../../server/app-segment-request-key.js";
import {
  APP_ROUTE_TREE_KEY,
  SEGMENT_FALLBACK_ROLE_PREFIX,
  SEGMENT_HEAD_BODY_ROLE,
  SEGMENT_HEAD_OUTLET_ROLE,
  SEGMENT_HEAD_ROLE,
  SEGMENT_PAGE_ROLE,
  createSegmentLookupPath,
  getSegmentCache,
  listRouteSegmentRequestKeys,
  readSegmentEntry,
  type RouteEntry,
  type RouteParamRef,
  type SegmentCache,
  type SegmentEntry,
  type TargetParams,
} from "./app-segment-cache.js";

const REACT_ELEMENT_TYPES = new Set<unknown>([
  Symbol.for("react.transitional.element"),
  Symbol.for("react.element"),
]);
const REACT_LAZY_TYPE = Symbol.for("react.lazy");
const MAX_REBIND_DEPTH = 256;
/** Props whose strings are segment state keys (app-page-segment-state.ts). */
const STATE_KEY_PROPS = new Set(["resetKey", "segmentKey", "stateKey"]);

type ParamParamsRecord = Record<string, string | string[]>;

function definedParams(params: TargetParams): ParamParamsRecord {
  const result: ParamParamsRecord = {};
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) result[name] = value;
  }
  return result;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function formatSegmentValue(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? (value.length === 0 ? undefined : value.join("/")) : value;
}

export type ParamValueRebind = {
  stateKey: (key: string) => string;
  segment: ReadonlyMap<string, string>;
  /**
   * Renames a concrete element id (`route:<path>`, `page:<path>`, an id
   * ending in the route id) when a skeleton learned for one URL serves
   * another (`rebindRouteSkeleton`). Unset for segments, whose ids are roles.
   */
  id?: (value: string) => string;
};

/**
 * The rebind from the params an entry is bound to to the target's. A param
 * the entry has no value for is its unset token (`$d$teamSlug`), as the
 * server writes it. Null when nothing differs.
 */
export function createParamValueRebind(
  from: TargetParams,
  to: TargetParams,
  params: Iterable<RouteParamRef>,
): ParamValueRebind | null {
  const fromParams = definedParams(from);
  const toParams = definedParams(to);
  const stateKey = createAppPageSegmentStateKeyRebinder(fromParams, toParams);
  const segment = new Map<string, string>();
  for (const param of params) {
    const fromValue =
      formatSegmentValue(fromParams[param.name]) ??
      createSegmentRequestKeyPart([param.name, "", param.type]);
    const toValue = formatSegmentValue(toParams[param.name]);
    if (toValue === undefined || fromValue === toValue) continue;
    segment.set(fromValue, toValue);
  }
  if (stateKey === null && segment.size === 0) return null;
  return { segment, stateKey: stateKey ?? ((key) => key) };
}

function rebindSegmentMap(segmentMap: unknown, rebind: ParamValueRebind): unknown {
  if (!isPlainRecord(segmentMap)) return segmentMap;
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, segments] of Object.entries(segmentMap)) {
    if (!Array.isArray(segments)) {
      next[key] = segments;
      continue;
    }
    next[key] = segments.map((segment: unknown) => {
      const value = typeof segment === "string" ? rebind.segment.get(segment) : undefined;
      if (value === undefined) return segment;
      changed = true;
      return value;
    });
  }
  return changed ? next : segmentMap;
}

/**
 * `value` with each state key and segment map entry rebound. Decoded React
 * elements are cloned, never mutated: the same cached entry serves other
 * URLs. A lazy or thenable still pending is left as it is: it's a hole of a
 * partial segment, and the navigation's own response fills it.
 */
export function rebindParamValues(
  value: unknown,
  rebind: ParamValueRebind,
  memo: Map<object, unknown> = new Map(),
  depth = 0,
): unknown {
  if (typeof value === "string") return rebind.id === undefined ? value : rebind.id(value);
  if (depth > MAX_REBIND_DEPTH || typeof value !== "object" || value === null) return value;
  const memoized = memo.get(value);
  if (memoized !== undefined) return memoized;
  let result: unknown = value;
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map((item) => {
      const next = rebindParamValues(item, rebind, memo, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    result = changed ? items : value;
  } else if ((value as { $$typeof?: unknown }).$$typeof === REACT_LAZY_TYPE) {
    const lazy = value as { _init?: unknown; _payload?: unknown };
    if (typeof lazy._init === "function") {
      try {
        const resolved = (lazy._init as (payload: unknown) => unknown)(lazy._payload);
        const next = rebindParamValues(resolved, rebind, memo, depth + 1);
        if (next !== resolved) result = next;
      } catch {
        // A pending hole (it throws its promise) or an errored row.
      }
    }
  } else if (REACT_ELEMENT_TYPES.has((value as { $$typeof?: unknown }).$$typeof)) {
    const props = (value as { props?: unknown }).props;
    if (isPlainRecord(props) && isValidElement(value)) {
      const changes: Record<string, unknown> = {};
      let changed = false;
      for (const [key, prop] of Object.entries(props)) {
        let next: unknown;
        if (typeof prop === "string" && STATE_KEY_PROPS.has(key)) {
          next = rebind.stateKey(prop);
        } else if (key === "segmentMap") {
          next = rebindSegmentMap(prop, rebind);
        } else {
          next = rebindParamValues(prop, rebind, memo, depth + 1);
        }
        if (next !== prop) {
          changes[key] = next;
          changed = true;
        }
      }
      if (changed) result = cloneElement(value, changes);
    }
  } else if (
    typeof (value as { then?: unknown }).then === "function" &&
    (value as { status?: unknown }).status === "fulfilled"
  ) {
    const fulfilled = (value as { value?: unknown }).value;
    const next = rebindParamValues(fulfilled, rebind, memo, depth + 1);
    if (next !== fulfilled) {
      // A settled thenable React reads synchronously, as Flight's rows are.
      const thenable = Promise.resolve(next) as Promise<unknown> & {
        status?: string;
        value?: unknown;
      };
      thenable.status = "fulfilled";
      thenable.value = next;
      result = thenable;
    }
  } else if (isPlainRecord(value)) {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      // Metadata records can be keyed by an element id (slot bindings).
      const reboundKey = rebind.id === undefined ? key : rebind.id(key);
      const rebound = rebindParamValues(item, rebind, memo, depth + 1);
      if (rebound !== item || reboundKey !== key) changed = true;
      next[reboundKey] = rebound;
    }
    result = changed ? next : value;
  }
  memo.set(value, result);
  return result;
}

/** The concrete id a role key names for the route `routeId`. */
export function resolveRoleElementId(role: string, routeId: string): string {
  if (role === SEGMENT_PAGE_ROLE) return `page:${routeId.slice("route:".length)}`;
  if (role === SEGMENT_HEAD_ROLE) return `${APP_ROUTE_HEAD_ID_PREFIX}${routeId}`;
  if (role === SEGMENT_HEAD_BODY_ROLE) return `${APP_STREAMING_METADATA_BODY_ID_PREFIX}${routeId}`;
  if (role === SEGMENT_HEAD_OUTLET_ROLE) {
    return `${APP_STREAMING_METADATA_OUTLET_ID_PREFIX}${routeId}`;
  }
  if (role.startsWith(SEGMENT_FALLBACK_ROLE_PREFIX)) {
    return `${APP_ROUTE_FALLBACK_ID_PREFIX}${role.slice(SEGMENT_FALLBACK_ROLE_PREFIX.length)}:${routeId}`;
  }
  return role;
}

/**
 * Renames the ids a URL's skeleton names after its concrete route id
 * (`route:<path>`, `page:<path>`, the head and fallback ids that end in the
 * route id, design §5.3) to another URL's. Null when the two are the same.
 */
export function createRouteIdRename(
  fromRouteId: string,
  toRouteId: string,
): ((value: string) => string) | null {
  if (fromRouteId === toRouteId) return null;
  const fromPageId = resolveRoleElementId(SEGMENT_PAGE_ROLE, fromRouteId);
  const toPageId = resolveRoleElementId(SEGMENT_PAGE_ROLE, toRouteId);
  const routeIdPrefixes = [
    APP_ROUTE_HEAD_ID_PREFIX,
    APP_STREAMING_METADATA_BODY_ID_PREFIX,
    APP_STREAMING_METADATA_OUTLET_ID_PREFIX,
  ];
  return (value) => {
    if (value === fromRouteId) return toRouteId;
    if (value === fromPageId) return toPageId;
    for (const prefix of routeIdPrefixes) {
      if (value === `${prefix}${fromRouteId}`) return `${prefix}${toRouteId}`;
    }
    if (value.startsWith(APP_ROUTE_FALLBACK_ID_PREFIX) && value.endsWith(`:${fromRouteId}`)) {
      return `${value.slice(0, value.length - fromRouteId.length)}${toRouteId}`;
    }
    return value;
  };
}

/**
 * A route skeleton learned for one URL, for another URL of the same route
 * (optimistic routing, design §4.4): its concrete ids renamed to the
 * target's, and the param values in its state keys and segment maps, which
 * the server wrote concrete, rebound to the target's. The route tree names
 * params, never values, so it's kept as is.
 */
export function rebindRouteSkeleton(
  skeleton: Readonly<Record<string, unknown>>,
  options: {
    fromRouteId: string;
    toRouteId: string;
    from: TargetParams;
    to: TargetParams;
    params: Iterable<RouteParamRef>;
  },
): Record<string, unknown> {
  const rename = createRouteIdRename(options.fromRouteId, options.toRouteId);
  const values = createParamValueRebind(options.from, options.to, options.params);
  if (rename === null && values === null) return { ...skeleton };
  const rebind: ParamValueRebind = {
    segment: values?.segment ?? new Map(),
    stateKey: values?.stateKey ?? ((key) => key),
    ...(rename === null ? {} : { id: rename }),
  };
  const memo = new Map<object, unknown>();
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(skeleton)) {
    result[rename === null ? key : rename(key)] =
      key === APP_ROUTE_TREE_KEY ? value : rebindParamValues(value, rebind, memo);
  }
  return result;
}

function normalizeWireValue(value: unknown): unknown {
  return value === APP_UNMATCHED_SLOT_WIRE_VALUE ? UNMATCHED_SLOT : value;
}

export type SegmentAssembly = {
  elements: AppElements;
  /** Every segment fulfilled: the payload is the page, no request needed. */
  complete: boolean;
  /** Segments taken from the cache, by request key. */
  cachedKeys: readonly string[];
  /** Segments the cache has no entry for. */
  missingKeys: readonly string[];
  /** Segments held on screen and left out. */
  heldKeys: readonly string[];
};

export type AssembleOptions = {
  route: RouteEntry;
  params: TargetParams;
  search: string;
  /**
   * Segments mounted on screen with entries whose vary path matches the
   * target, which the navigation keeps instead of taking from the cache. A
   * partial segment is never held: its holes would stay unfilled (design
   * §4.4, "partial never held").
   */
  held?: ReadonlyMap<string, SegmentEntry>;
  cache?: SegmentCache;
  now?: number;
};

/**
 * The target's payload from its route entry and the cached segments, or null
 * when the route entry has no skeleton or tree to build on.
 */
export function assembleFromSegmentCache(options: AssembleOptions): SegmentAssembly | null {
  const { route } = options;
  if (route.status !== "fulfilled" || route.skeleton === null || route.segments === null) {
    return null;
  }
  const routeId = route.skeleton[APP_ROUTE_KEY];
  if (typeof routeId !== "string") return null;
  const cache = options.cache ?? getSegmentCache();
  const now = options.now ?? Date.now();
  const chainByKey = new Map<string, readonly RouteParamRef[]>();
  for (const segment of route.segments.segments) chainByKey.set(segment.key, segment.paramChain);
  const allParams = [...route.segments.params.values()];

  const elements: Record<string, unknown> = { ...route.skeleton };
  const cachedKeys: string[] = [];
  const missingKeys: string[] = [];
  const heldKeys: string[] = [];
  let complete = true;
  for (const key of listRouteSegmentRequestKeys(route.segments)) {
    const held = options.held?.get(key);
    if (held !== undefined && held.status === "fulfilled") {
      heldKeys.push(key);
      continue;
    }
    const paramChain =
      key === HEAD_SEGMENT_REQUEST_KEY ? [...allParams].reverse() : (chainByKey.get(key) ?? []);
    const entry = readSegmentEntry(
      createSegmentLookupPath({ key, paramChain, params: options.params, search: options.search }),
      cache,
      now,
    );
    if (entry === null || entry.status === "pending") {
      missingKeys.push(key);
      complete = false;
      continue;
    }
    if (entry.status !== "fulfilled") complete = false;
    cachedKeys.push(key);
    const rebind = createParamValueRebind(entry.boundParams, options.params, allParams);
    const memo = new Map<object, unknown>();
    for (const [role, value] of Object.entries(entry.elements)) {
      const normalized = normalizeWireValue(value);
      elements[resolveRoleElementId(role, routeId)] =
        rebind === null ? normalized : rebindParamValues(normalized, rebind, memo);
    }
  }
  return {
    cachedKeys,
    complete: complete && missingKeys.length === 0,
    elements: elements as AppElements,
    heldKeys,
    missingKeys,
  };
}
