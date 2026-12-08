import { fnv1a64 } from "../utils/hash.js";
import { AppElementsWire, type AppElements } from "./app-elements.js";
import { getSegmentParam } from "./app-segment-request-key.js";

/**
 * A client navigation names the layouts it already holds, so a render that's
 * never stored can leave them out, as Next.js leaves out the segments above
 * where a navigation diverges from its router state tree.
 *
 * Each entry hashes a layout's segment identity, which binds the layout to its
 * route prefix and that prefix's params, so a layout whose params changed never
 * matches.
 */
const MAX_MOUNTED_LAYOUTS = 64;

const MOUNTED_LAYOUT_HASH = /^[0-9a-f]{16}$/;

export function hashMountedLayoutIdentity(identity: string): string {
  return fnv1a64(identity);
}

function serializeMountedLayouts(identities: readonly string[]): string | null {
  if (identities.length === 0) return null;
  return identities.slice(0, MAX_MOUNTED_LAYOUTS).map(hashMountedLayoutIdentity).join(",");
}

export function parseMountedLayoutsHeader(value: string | null): ReadonlySet<string> | null {
  if (!value) return null;
  const hashes = new Set<string>();
  for (const entry of value.split(",", MAX_MOUNTED_LAYOUTS + 1)) {
    const hash = entry.trim();
    if (!MOUNTED_LAYOUT_HASH.test(hash)) return null;
    hashes.add(hash);
  }
  if (hashes.size === 0 || hashes.size > MAX_MOUNTED_LAYOUTS) return null;
  return hashes;
}

/**
 * The header for the outermost layouts a client state holds. Only that prefix
 * can be left out of a render, as a layout below one that re-renders renders
 * inside it.
 */
export function createMountedLayoutsHeader(
  elements: AppElements,
  layoutIds: readonly string[],
): string | null {
  const identities = AppElementsWire.readMetadata(elements).bfcacheSegmentIdentities;
  const held: string[] = [];
  for (const layoutId of layoutIds) {
    const identity = identities[layoutId];
    if (identity === undefined || !Object.hasOwn(elements, layoutId)) break;
    held.push(identity);
  }
  return serializeMountedLayouts(held);
}

/**
 * Whether a client state still holds, unchanged, every layout a payload left
 * out. A navigation that started from another state, or a payload stored for
 * another client, can name layouts this one doesn't hold.
 */
export function holdsSkippedLayouts(
  current: { elements: AppElements; layoutIds: readonly string[] },
  next: AppElements,
): boolean {
  const nextMetadata = AppElementsWire.readMetadata(next);
  if (nextMetadata.skippedLayoutIds.length === 0) return true;
  const currentIdentities = AppElementsWire.readMetadata(current.elements).bfcacheSegmentIdentities;
  const currentLayoutIds = new Set(current.layoutIds);
  for (const layoutId of nextMetadata.skippedLayoutIds) {
    if (!currentLayoutIds.has(layoutId) || !Object.hasOwn(current.elements, layoutId)) {
      return false;
    }
    const identity = nextMetadata.bfcacheSegmentIdentities[layoutId];
    if (identity === undefined || identity !== currentIdentities[layoutId]) return false;
  }
  return true;
}

// The tree path of the layout at a tree position, as app-page-route-wiring.tsx's
// createAppPageTreePath builds it (that module imports this one).
function createTreePath(routeSegments: readonly string[], treePosition: number): string {
  const segments = routeSegments.slice(0, treePosition);
  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

type HeldRouteParams = Readonly<Record<string, string | readonly string[] | undefined>>;

/**
 * The segment a navigation's router state tree names for a route folder, as
 * Next.js's `getDynamicParamFromSegment` builds it: the folder itself when
 * static, else `[paramName, value, type]`, a catch-all's value joined by `/`
 * and an absent optional catch-all's empty.
 */
function routeFolderSegment(
  folderName: string,
  params: HeldRouteParams,
): string | readonly [string, string, string] {
  const param = getSegmentParam(folderName);
  if (param === null) return folderName;
  const value = params[param.paramName];
  return [
    param.paramName,
    Array.isArray(value) ? value.join("/") : typeof value === "string" ? value : "",
    param.paramType,
  ];
}

/** Next.js's `didRouteOrPathParamChange`, for one node of the router state. */
function routeSegmentChanged(
  actual: string | readonly [string, string, string],
  requested: unknown,
): boolean {
  if (typeof actual === "string" || typeof requested === "string") {
    return actual !== requested;
  }
  return (
    !Array.isArray(requested) ||
    actual[0] !== requested[0] ||
    actual[1] !== requested[1] ||
    actual[2] !== requested[2]
  );
}

/**
 * Whether a `Next-Router-State-Tree` value is a Flight router state, which
 * names what the client holds, rather than vinext's prefetch state object.
 */
export function carriesFlightRouterState(header: string | null): boolean {
  if (!header) return false;
  try {
    return Array.isArray(JSON.parse(decodeURIComponent(header)));
  } catch {
    return false;
  }
}

/**
 * The layouts a navigation's client holds, read from its
 * `Next-Router-State-Tree` as Next.js's walkTreeWithFlightRouterState reads
 * it (server/app-render/walk-tree-with-flight-router-state.tsx:116-157,
 * v16.4.6): walking the route's `children` chain from the root, rendering
 * starts at the first node with no router state, a different segment (a
 * param's name, value or type), or the `refetch` marker, which also covers
 * every node below it. Each layout above that node is held. Slots, the page
 * and the head are rendered, as vinext renders them for every navigation.
 *
 * Returns the held layouts' ids, or null when the header carries no Flight
 * router state (absent, or vinext's prefetch state object), so the render
 * leaves nothing out.
 */
export function resolveHeldLayoutIds(
  header: string | null,
  route: {
    layoutTreePositions?: readonly number[] | null;
    layouts: readonly unknown[];
    routeSegments: readonly string[];
  },
  params: HeldRouteParams,
): ReadonlySet<string> | null {
  if (!header) return null;
  let state: unknown;
  try {
    state = JSON.parse(decodeURIComponent(header));
  } catch {
    return null;
  }
  if (!Array.isArray(state)) return null;

  // How many nodes of the children chain, root first, the client holds.
  let heldDepth = 0;
  let node: unknown = state;
  while (heldDepth <= route.routeSegments.length && Array.isArray(node)) {
    const expected =
      heldDepth === 0 ? "" : routeFolderSegment(route.routeSegments[heldDepth - 1]!, params);
    if (node[3] === "refetch" || routeSegmentChanged(expected, node[0])) break;
    heldDepth++;
    const parallelRoutes: unknown = node[1];
    node =
      typeof parallelRoutes === "object" && parallelRoutes !== null
        ? Reflect.get(parallelRoutes, "children")
        : undefined;
  }

  const held = new Set<string>();
  route.layouts.forEach((_layout, index) => {
    const treePosition = route.layoutTreePositions?.[index] ?? 0;
    // A layout at tree position p is the node at depth p.
    if (treePosition < heldDepth) {
      held.add(
        AppElementsWire.encodeLayoutId(createTreePath(route.routeSegments, treePosition)),
      );
    }
  });
  return held.size === 0 ? null : held;
}
