/**
 * Next.js's closed-parameter prefetch hints, derived from the param names a
 * vinext payload advertises (`AppElementsWire.keys.closedParamNames`, read as
 * `readMetadata(elements).closedParamNames`).
 *
 * Next.js stamps `PrefetchHint.IsClosedParam` on each dynamic segment whose
 * param only accepts build-time values, and `SubtreeHasClosedParams` on every
 * ancestor of one (create-transport-tree-from-loader-tree.ts and
 * propagateSubtreeBits in shared/lib/app-router-types.ts, v16.4.6). Each
 * navigation response carries them, so a navigation from a closed route to an
 * open sibling clears them. vinext sends the names once per payload instead;
 * this applies them to the FlightRouterState the router writes to history.
 */

/** `PrefetchHint.IsClosedParam` (shared/lib/app-router-types.ts, v16.4.6). */
export const PREFETCH_HINT_IS_CLOSED_PARAM = 0b10000000000000000;
/** `PrefetchHint.SubtreeHasClosedParams` (shared/lib/app-router-types.ts, v16.4.6). */
export const PREFETCH_HINT_SUBTREE_HAS_CLOSED_PARAMS = 0b100000000000000000;

const CLOSED_PARAM_HINTS = PREFETCH_HINT_IS_CLOSED_PARAM | PREFETCH_HINT_SUBTREE_HAS_CLOSED_PARAMS;

/** The FlightRouterState shape: `[segment, parallelRoutes, url, refresh, prefetchHints]`. */
type HintedRouterState = [
  segment: string | readonly [paramName: string, ...rest: unknown[]],
  parallelRoutes: Record<string, HintedRouterState>,
  url: unknown,
  refresh: unknown,
  prefetchHints?: number,
  ...rest: unknown[],
];

/**
 * A copy of `tree` whose closed-param hints say exactly what
 * `closedParamNames` says: `IsClosedParam` on each dynamic segment naming one
 * (never a static segment, the root or a page), and `SubtreeHasClosedParams`
 * on each of its ancestors. Hints the tree carried from an earlier response are
 * cleared first; its other hint bits are kept.
 */
export function applyClosedParamHints<TTree extends HintedRouterState>(
  tree: TTree,
  closedParamNames: readonly string[],
): TTree {
  const closed = new Set(closedParamNames);
  const visit = (node: HintedRouterState): HintedRouterState => {
    const [segment, parallelRoutes] = node;
    let hints = (node[4] ?? 0) & ~CLOSED_PARAM_HINTS;
    if (typeof segment !== "string" && closed.has(segment[0])) {
      hints |= PREFETCH_HINT_IS_CLOSED_PARAM;
    }
    const children: Record<string, HintedRouterState> = {};
    for (const [key, child] of Object.entries(parallelRoutes)) {
      const next = visit(child);
      children[key] = next;
      if (((next[4] ?? 0) & CLOSED_PARAM_HINTS) !== 0) {
        hints |= PREFETCH_HINT_SUBTREE_HAS_CLOSED_PARAMS;
      }
    }
    const copy = [...node] as HintedRouterState;
    copy[1] = children;
    copy[4] = hints;
    return copy;
  };
  return visit(tree) as TTree;
}
