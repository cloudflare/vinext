/**
 * Navigations that leave out the segments the client already holds (design
 * §3.5), as Next.js's navigation request does: the client sends the target's
 * tree as `Next-Router-State-Tree`, with `"refetch"` on the top-most segment
 * whose data it doesn't hold (client/components/render-tree.ts:880-913,
 * v16.4.6). The server renders from there down and leaves out each layout
 * above it, naming them in `__skippedLayoutIds`; the client fills them in
 * from the screen or from the segment cache.
 *
 * A segment is held when it is on screen for the same segment chain (the
 * prefix of the current tree up to it is the target's), or in the segment
 * cache, fulfilled, under the target's vary path. A partial segment is never
 * held: its holes are still postponed, so the response renders it whole, or a
 * layout taken from a static shell would keep its fallback after the click.
 *
 * The server walks the children chain only (slots, the page and the head are
 * always rendered), so only that chain carries the marker.
 */

import { APP_ROUTE_KEY, AppElementsWire, type AppElements } from "../../server/app-elements.js";
import {
  createAppElementsWireLayoutIdFromWireTreePath,
} from "../../server/app-elements-wire-key.js";
import { assembleFromSegmentCache } from "./app-segment-assemble.js";
import {
  createSegmentLookupPath,
  getSegmentCache,
  isPrefetchDisabledSegment,
  listRouteSegmentRequestKeys,
  placeAppElement,
  readAppElementsRouteTree,
  readRouteEntry,
  readSegmentEntry,
  requestKeyToWireTreePath,
  type RouteParamRef,
  type SegmentCache,
} from "./app-segment-cache.js";
import { resolveRouteTreeParams, toAppPathname } from "./app-segment-fetch.js";
import {
  createFlightRouterStateFromRouteTree,
  type FlightRouterStateLike,
} from "./app-prefetched-route-tree.js";

const REFETCH_MARKER = "refetch";
/** Next's tree for a target it knows nothing about (app-router-state.ts:440-445). */
const UNKNOWN_TARGET_STATE_TREE = ["", {}, null, REFETCH_MARKER] as const;

/** The router state the client shows: its elements, layouts and pathname. */
export type HeldRouterState = {
  elements: AppElements;
  layoutIds: readonly string[];
  /** The shown URL's pathname, without the basePath. */
  pathname: string;
};

export type NavigationStateTree = {
  /** The `Next-Router-State-Tree` value. */
  header: string;
  /** Whether any segment above the marker is held, so the server may leave some out. */
  holdsSegments: boolean;
};

function childrenChain(state: FlightRouterStateLike): FlightRouterStateLike[] {
  const chain: FlightRouterStateLike[] = [];
  let node: FlightRouterStateLike | undefined = state;
  while (node !== undefined && chain.length < 256) {
    chain.push(node);
    node = node[1].children;
  }
  return chain;
}

/** Next's segment match: a static one exactly, a dynamic one by name, value and type. */
function segmentsMatch(left: FlightRouterStateLike[0], right: FlightRouterStateLike[0]): boolean {
  if (typeof left === "string" || typeof right === "string") return left === right;
  return left[0] === right[0] && left[1] === right[1] && left[2] === right[2];
}

function encodeStateTree(tree: unknown): string {
  return encodeURIComponent(JSON.stringify(tree));
}

/**
 * The `Next-Router-State-Tree` of a navigation to `href`, from the target's
 * route entry. `current` is the state on screen; without it (a prefetch,
 * which a later navigation consumes) only the segment cache holds segments.
 */
export function createNavigationStateTree(options: {
  href: string;
  current: HeldRouterState | null;
  cache?: SegmentCache;
  now?: number;
}): NavigationStateTree {
  const cache = options.cache ?? getSegmentCache();
  const now = options.now ?? Date.now();
  const url = new URL(options.href, "http://n");
  const route = readRouteEntry(
    { nextUrl: null, pathname: url.pathname, search: url.search },
    cache,
    now,
  );
  if (
    route === null ||
    route.status !== "fulfilled" ||
    route.tree === null ||
    route.segments === null
  ) {
    return { header: encodeStateTree(UNKNOWN_TARGET_STATE_TREE), holdsSegments: false };
  }
  const params = resolveRouteTreeParams(route.tree, url.pathname);
  const target = createFlightRouterStateFromRouteTree(route.tree, toAppPathname(url.pathname), "");
  const targetChain = childrenChain(target);

  const currentTree =
    options.current === null ? null : readAppElementsRouteTree(options.current.elements);
  const currentChain =
    options.current === null || currentTree === null
      ? []
      : childrenChain(
          createFlightRouterStateFromRouteTree(currentTree, options.current.pathname, ""),
        );
  const currentLayoutIds = new Set(options.current?.layoutIds ?? []);

  const chainByKey = new Map<string, readonly RouteParamRef[]>();
  for (const segment of route.segments.segments) chainByKey.set(segment.key, segment.paramChain);
  const keys = route.segments.childrenBranch;
  // A segment whose data rides with its child has no entry of its own: the
  // cache holds it when it holds the child that carries it.
  const requested = new Set(listRouteSegmentRequestKeys(route.segments));
  // A segment with prefetching disabled has no entry, and its data rides
  // with no descendant: only the screen can hold it.
  const disabled = new Set(
    route.segments.segments.filter(isPrefetchDisabledSegment).map((segment) => segment.key),
  );
  const entryKeyAt = (index: number): string | null => {
    if (disabled.has(keys[index]!)) return null;
    for (let at = index; at < keys.length; at++) if (requested.has(keys[at]!)) return keys[at]!;
    return route.segments!.page;
  };

  let prefixOnScreen = options.current !== null;
  let marker = targetChain.length - 1;
  for (let index = 0; index < targetChain.length - 1 && index < keys.length; index++) {
    const key = keys[index]!;
    const entryKey = entryKeyAt(index);
    const entry =
      entryKey === null
        ? null
        : readSegmentEntry(
            createSegmentLookupPath({
              key: entryKey,
              paramChain: chainByKey.get(entryKey) ?? [],
              params,
              search: url.search,
            }),
            cache,
            now,
          );
    const currentNode = currentChain[index];
    prefixOnScreen &&=
      currentNode !== undefined && segmentsMatch(currentNode[0], targetChain[index]![0]);
    const layoutId = createAppElementsWireLayoutIdFromWireTreePath(requestKeyToWireTreePath(key));
    const onScreen =
      prefixOnScreen &&
      (!currentLayoutIds.has(layoutId) || Object.hasOwn(options.current!.elements, layoutId));
    // A segment the cache holds as partial may be what a static shell put on
    // screen: never held, so the response renders it whole.
    const held = entry?.status !== "partial" && (onScreen || entry?.status === "fulfilled");
    if (!held) {
      marker = index;
      break;
    }
  }

  const markedNode = targetChain[marker]! as unknown[];
  markedNode[3] = REFETCH_MARKER;
  // No page search: Next leaves it out of the request header, which redirects
  // may forward (flight-data-helpers.ts:172-205).
  return { header: encodeStateTree(target), holdsSegments: marker > 0 };
}

/**
 * A response that left out held layouts (`__skippedLayoutIds`), with each one
 * the screen doesn't hold filled in from the segment cache, its template
 * with it. The ids still left out are the ones `held` shows unchanged (the
 * same segment identity), which the commit keeps mounted. A whole payload,
 * as a stored entry is served, comes back unchanged.
 */
export function fillSkippedLayoutsFromSegmentCache(
  elements: AppElements,
  href: string,
  held: { elements: AppElements; layoutIds: readonly string[] } | null,
  cache: SegmentCache = getSegmentCache(),
  now = Date.now(),
): AppElements {
  const metadata = AppElementsWire.readMetadata(elements);
  if (metadata.skippedLayoutIds.length === 0) return elements;
  const url = new URL(href, "http://n");
  const route = readRouteEntry(
    { nextUrl: null, pathname: url.pathname, search: url.search },
    cache,
    now,
  );
  if (route === null || route.tree === null || route.segments === null || route.skeleton === null) {
    return elements;
  }
  const routeId = route.skeleton[APP_ROUTE_KEY];
  if (typeof routeId !== "string") return elements;
  const assembly = assembleFromSegmentCache({
    cache,
    now,
    params: resolveRouteTreeParams(route.tree, url.pathname),
    route,
    search: url.search,
  });
  if (assembly === null) return elements;
  const heldIdentities =
    held === null ? {} : AppElementsWire.readMetadata(held.elements).bfcacheSegmentIdentities;
  const heldLayoutIds = new Set(held?.layoutIds ?? []);

  const merged: Record<string, unknown> = { ...elements };
  const stillSkipped: string[] = [];
  for (const id of metadata.skippedLayoutIds) {
    const identity = metadata.bfcacheSegmentIdentities[id];
    const onScreen =
      held !== null &&
      heldLayoutIds.has(id) &&
      Object.hasOwn(held.elements, id) &&
      identity !== undefined &&
      heldIdentities[id] === identity;
    const key = placeAppElement(id, routeId, route.segments)?.key;
    // The assembly carries the layout only when its segment (or the child
    // that inlines it) is a fresh cached entry.
    if (onScreen || key === undefined || !Object.hasOwn(assembly.elements, id)) {
      stillSkipped.push(id);
      continue;
    }
    for (const [elementId, value] of Object.entries(assembly.elements)) {
      if (Object.hasOwn(elements, elementId)) continue;
      if (placeAppElement(elementId, routeId, route.segments)?.key === key) {
        merged[elementId] = value;
      }
    }
  }
  merged[AppElementsWire.keys.skippedLayoutIds] = stillSkipped;
  return merged as AppElements;
}
