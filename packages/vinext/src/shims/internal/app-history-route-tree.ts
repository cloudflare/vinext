/**
 * The route tree a history entry records, as Next.js's HistoryUpdater writes
 * `__PRIVATE_NEXTJS_INTERNALS_TREE` on every committed navigation: the
 * initial hydration, push, replace, refresh, a server action's redirect and a
 * traversal (design §4.6). One post-commit hook, so the entries never
 * disagree on where the tree came from.
 *
 * The tree is the committed payload's own (`__routeTree`), else the route
 * entry the segment cache holds for the URL (its `/_tree` prefetch) when that
 * entry describes the committed route. The closed
 * param bits are stamped from the committed payload's `__closedParams`, so a
 * tree cached for a sibling route never carries another route's closed params.
 */

import { AppElementsWire } from "../../server/app-elements.js";
import { applyClosedParamHints } from "./closed-param-hints.js";
import {
  createFlightRouterStateFromRouteTree,
  NEXT_INTERNALS_TREE_HISTORY_STATE_KEY,
  type PrefetchedRouteTree,
} from "./app-prefetched-route-tree.js";
import { readAppElementsRouteTree, readRouteEntry } from "./app-segment-cache.js";

/** The committed payload's closed params and route, null when it can't be read. */
function readCommittedMetadata(elements: Readonly<Record<string, unknown>> | null): {
  closedParamNames: readonly string[] | null;
  routeId: string | null;
} {
  if (elements === null) return { closedParamNames: null, routeId: null };
  try {
    const metadata = AppElementsWire.readMetadata(elements);
    return { closedParamNames: metadata.closedParamNames, routeId: metadata.routeId };
  } catch {
    return { closedParamNames: null, routeId: null };
  }
}

/** The tree to record for a commit of `href` rendering `elements`. */
export function resolveCommittedRouteTree(
  href: string,
  elements: Readonly<Record<string, unknown>> | null,
): PrefetchedRouteTree | null {
  if (elements !== null) {
    const own = readAppElementsRouteTree(elements);
    if (own !== null) return own;
  }
  const url = new URL(href, typeof window === "undefined" ? "http://n" : window.location.href);
  const route = readRouteEntry({ nextUrl: null, pathname: url.pathname, search: url.search });
  const committedRouteId = readCommittedMetadata(elements).routeId;
  const routeEntryRouteId = route?.skeleton?.["__route"];
  // A prefetched tree is the committed route's only when the commit rendered
  // that route: a prefetch that 404ed, or a redirect, rendered another
  // ("does not reuse a prefetched 404").
  if (
    route?.tree &&
    (committedRouteId === null ||
      routeEntryRouteId === undefined ||
      routeEntryRouteId === committedRouteId)
  ) {
    return route.tree;
  }
  return null;
}

/**
 * Record the committed route's tree in the current history entry, merged
 * with the entry's other state. `pathname` is the URL's pathname without the
 * base path, which is what the tree's segments match.
 */
export function writeCommittedRouteTreeToHistory(options: {
  href: string;
  pathname: string;
  elements: Readonly<Record<string, unknown>> | null;
  replaceState: (state: unknown) => void;
}): void {
  if (typeof window === "undefined") return;
  const current = window.history.state as Record<string, unknown> | null;
  const base = typeof current === "object" && current !== null ? current : {};
  const tree = resolveCommittedRouteTree(options.href, options.elements);
  if (tree === null) {
    if (NEXT_INTERNALS_TREE_HISTORY_STATE_KEY in base) {
      const rest = { ...base };
      delete rest[NEXT_INTERNALS_TREE_HISTORY_STATE_KEY];
      options.replaceState(rest);
    }
    return;
  }
  const { closedParamNames } = readCommittedMetadata(options.elements);
  // Without the payload's metadata the tree keeps the bits it was stamped
  // with (the server's `/_tree` applies the same helper).
  const hinted =
    closedParamNames === null ? tree : applyClosedParamHints(tree, closedParamNames);
  const search = new URL(options.href, window.location.href).search;
  options.replaceState({
    ...base,
    [NEXT_INTERNALS_TREE_HISTORY_STATE_KEY]: {
      renderedSearch: search,
      tree: createFlightRouterStateFromRouteTree(hinted, options.pathname, search),
    },
  });
}
