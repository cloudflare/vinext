/**
 * The route trees (`/_tree` prefetch responses) the client has received, and
 * the FlightRouterState Next.js writes into each history entry from them.
 *
 * Next.js's router syncs its tree into
 * `history.state.__PRIVATE_NEXTJS_INTERNALS_TREE` after every navigation
 * (HistoryUpdater in client/components/app-router.tsx). When the navigation
 * used a prefetched route tree, that tree carries the build's prefetch hints
 * (`PrefetchHint` bits at tuple index 4), copied from the `/_tree` response.
 * Vinext's router keeps no FlightRouterState, so it writes the same shape
 * from the prefetched route tree when a navigation commits.
 *
 * The store lives on `window`, like the prefetch cache, so every copy of this
 * module (Link's and the browser entry's) reads the same entries.
 */

export const NEXT_INTERNALS_TREE_HISTORY_STATE_KEY = "__PRIVATE_NEXTJS_INTERNALS_TREE";

const PAGE_SEGMENT = "__PAGE__";
const MAX_ROUTE_TREES = 64;

type RouteTreeParam = { type: "d" | "c" | "oc" };

/** The `TreePrefetch` node the server sends (server/app-route-tree-prefetch.ts). */
export type PrefetchedRouteTree = {
  name: string;
  param: RouteTreeParam | null;
  prefetchHints: number;
  slots: Record<string, PrefetchedRouteTree> | null;
};

type FlightSegment = string | [paramName: string, paramValue: string, paramType: string];

export type FlightRouterStateLike = [
  segment: FlightSegment,
  parallelRoutes: Record<string, FlightRouterStateLike>,
  url: null,
  refresh: null,
  prefetchHints: number,
];

type RouteTreeWindow = Window & {
  __VINEXT_PREFETCHED_ROUTE_TREES__?: Map<string, PrefetchedRouteTree>;
};

function getRouteTreeStore(): Map<string, PrefetchedRouteTree> | null {
  if (typeof window === "undefined") return null;
  const w = window as RouteTreeWindow;
  w.__VINEXT_PREFETCHED_ROUTE_TREES__ ??= new Map();
  return w.__VINEXT_PREFETCHED_ROUTE_TREES__;
}

function routeTreeKey(href: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    const url = new URL(href, window.location.href);
    return url.pathname + url.search;
  } catch {
    return null;
  }
}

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

/** Remember the route tree a `/_tree` prefetch returned for `href`. */
export function rememberPrefetchedRouteTree(href: string, body: ArrayBuffer | string): void {
  const store = getRouteTreeStore();
  const key = routeTreeKey(href);
  if (store === null || key === null) return;
  const tree = parseRouteTreePrefetchBody(
    typeof body === "string" ? body : new TextDecoder().decode(body),
  );
  if (tree === null) return;
  store.delete(key);
  store.set(key, tree);
  if (store.size > MAX_ROUTE_TREES) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
}

export function readPrefetchedRouteTree(href: string): PrefetchedRouteTree | null {
  const key = routeTreeKey(href);
  if (key === null) return null;
  return getRouteTreeStore()?.get(key) ?? null;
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
        segment = [node.name, decodePathPart(parts[index] ?? ""), "d"];
        next = index + 1;
      } else {
        segment = [node.name, parts.slice(index).map(decodePathPart).join("/"), node.param.type];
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

/**
 * After a navigation to `href` commits its history entry, record the
 * prefetched route tree's FlightRouterState on it, or drop a tree the entry
 * kept from an earlier write when none was prefetched. `pathname` is the
 * committed pathname without basePath. `replaceState` is a state-only write.
 */
export function writePrefetchedRouteTreeToHistory(
  href: string,
  pathname: string,
  replaceState: (state: unknown) => void,
): void {
  if (typeof window === "undefined") return;
  const current = window.history.state as Record<string, unknown> | null;
  const hasTree =
    typeof current === "object" &&
    current !== null &&
    NEXT_INTERNALS_TREE_HISTORY_STATE_KEY in current;
  const tree = readPrefetchedRouteTree(href);
  if (tree === null) {
    if (hasTree) {
      const rest = { ...current };
      delete rest[NEXT_INTERNALS_TREE_HISTORY_STATE_KEY];
      replaceState(rest);
    }
    return;
  }
  const key = routeTreeKey(href) ?? "";
  const searchStart = key.indexOf("?");
  const search = searchStart === -1 ? "" : key.slice(searchStart);
  replaceState({
    ...(typeof current === "object" && current !== null ? current : {}),
    [NEXT_INTERNALS_TREE_HISTORY_STATE_KEY]: {
      tree: createFlightRouterStateFromRouteTree(tree, pathname, search),
      renderedSearch: search,
    },
  });
}
