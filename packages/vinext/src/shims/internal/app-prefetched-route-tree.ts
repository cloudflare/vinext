/**
 * The route tree (`/_tree` prefetch response) shape, and the FlightRouterState
 * Next.js writes into each history entry from it.
 *
 * Next.js's router syncs its tree into
 * `history.state.__PRIVATE_NEXTJS_INTERNALS_TREE` after every navigation
 * (HistoryUpdater in client/components/app-router.tsx). When the navigation
 * used a prefetched route tree, that tree carries the build's prefetch hints
 * (`PrefetchHint` bits at tuple index 4), copied from the `/_tree` response.
 * Vinext's router keeps no FlightRouterState, so it writes the same shape
 * from the route tree when a navigation commits
 * (app-history-route-tree.ts). The segment cache's route entries keep the
 * trees (app-segment-cache.ts).
 */

export const NEXT_INTERNALS_TREE_HISTORY_STATE_KEY = "__PRIVATE_NEXTJS_INTERNALS_TREE";

const PAGE_SEGMENT = "__PAGE__";

type RouteTreeParam = { type: "d" | "c" | "oc" };

/** The `TreePrefetch` node the server sends (server/app-route-tree-prefetch.ts). */
export type PrefetchedRouteTree = {
  name: string;
  param: RouteTreeParam | null;
  prefetchHints: number;
  slots: Record<string, PrefetchedRouteTree> | null;
};

/**
 * A segment as Next.js 16.4.6 writes it: a dynamic one is
 * `[paramName, value, type, staticSiblings]`, the last null when unknown
 * (shared/lib/app-router-types.ts). Its state tree header validator requires
 * all four (server/app-router-state-tree-header.ts).
 */
type FlightSegment =
  | string
  | [paramName: string, paramValue: string, paramType: string, staticSiblings: null];

export type FlightRouterStateLike = [
  segment: FlightSegment,
  parallelRoutes: Record<string, FlightRouterStateLike>,
  url: null,
  refresh: null,
  prefetchHints: number,
];

function isRouteTree(value: unknown, depth = 0): value is PrefetchedRouteTree {
  if (depth > 256 || typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const node = value as Record<string, unknown>;
  const param = node.param as Record<string, unknown> | null | undefined;
  if (
    typeof node.name !== "string" ||
    typeof node.prefetchHints !== "number" ||
    !(
      param === null ||
      (typeof param === "object" &&
        (param.type === "d" || param.type === "c" || param.type === "oc"))
    )
  ) {
    return false;
  }
  if (node.slots === null) return true;
  if (typeof node.slots !== "object" || Array.isArray(node.slots)) return false;
  return Object.values(node.slots as Record<string, unknown>).every((child) =>
    isRouteTree(child, depth + 1),
  );
}

/**
 * Decode a `/_tree` prefetch response body (`0:{"tree":...}\n`) to its tree,
 * or null when it isn't one.
 */
export function parseRouteTreePrefetchBody(body: string): PrefetchedRouteTree | null {
  const start = body.indexOf(":");
  if (start === -1) return null;
  const end = body.indexOf("\n", start);
  try {
    const payload = JSON.parse(body.slice(start + 1, end === -1 ? undefined : end)) as unknown;
    const tree =
      typeof payload === "object" && payload !== null
        ? (payload as Record<string, unknown>).tree
        : undefined;
    return isRouteTree(tree) ? tree : null;
  } catch {
    return null;
  }
}

function decodePathPart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

function searchParamsObject(search: string): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  for (const [key, value] of new URLSearchParams(search)) {
    const existing = result[key];
    if (existing === undefined) result[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else result[key] = [existing, value];
  }
  return result;
}

/**
 * Convert a route tree to the FlightRouterState Next.js keeps in history:
 * `[segment, parallelRoutes, url, refresh, prefetchHints]`. A dynamic segment
 * is `[paramName, value, type]`, its value read from the pathname as the
 * route matched it; the page segment carries the search string, as
 * `addSearchParamsIfPageSegment` does.
 */
export function createFlightRouterStateFromRouteTree(
  tree: PrefetchedRouteTree,
  pathname: string,
  search: string,
): FlightRouterStateLike {
  const parts = pathname.split("/").filter(Boolean);
  const pageSegment =
    search !== "" && search !== "?"
      ? `${PAGE_SEGMENT}?${JSON.stringify(searchParamsObject(search))}`
      : PAGE_SEGMENT;

  const convert = (node: PrefetchedRouteTree, index: number): FlightRouterStateLike => {
    let segment: FlightSegment;
    let next = index;
    if (node.param !== null) {
      if (node.param.type === "d") {
        segment = [node.name, decodePathPart(parts[index] ?? ""), "d", null];
        next = index + 1;
      } else {
        segment = [
          node.name,
          parts.slice(index).map(decodePathPart).join("/"),
          node.param.type,
          null,
        ];
        next = parts.length;
      }
    } else if (node.name === PAGE_SEGMENT) {
      segment = pageSegment;
    } else {
      segment = node.name;
      // The root, route groups, the synthetic slot segment and `__DEFAULT__`
      // match no pathname part.
      if (node.name !== "" && !node.name.startsWith("(") && !node.name.startsWith("__")) {
        next = index + 1;
      }
    }
    const parallelRoutes: Record<string, FlightRouterStateLike> = {};
    for (const [key, child] of Object.entries(node.slots ?? {})) {
      parallelRoutes[key] = convert(child, next);
    }
    return [segment, parallelRoutes, null, null, node.prefetchHints];
  };

  return convert(tree, 0);
}
