/**
 * Next.js's closed-parameter prefetch hints, derived from the param names a
 * route advertises as closed (`resolveAppPageClosedParamNames`, the same
 * names a render payload carries as `__closedParams`).
 *
 * Next.js stamps `PrefetchHint.IsClosedParam` on each dynamic segment whose
 * param only accepts build-time values, and `SubtreeHasClosedParams` on every
 * ancestor of one, when it builds the transport tree a `/_tree` prefetch
 * returns (create-transport-tree-from-loader-tree.ts:126 and
 * propagateSubtreeBits in shared/lib/app-router-types.ts:377, v16.4.6). The
 * client copies those bits into the FlightRouterState it writes to history
 * (`__PRIVATE_NEXTJS_INTERNALS_TREE`), so vinext stamps them on its route
 * tree prefetch the same way.
 */

/** `PrefetchHint.IsClosedParam` (shared/lib/app-router-types.ts, v16.4.6). */
export const PREFETCH_HINT_IS_CLOSED_PARAM = 0b10000000000000000;
/** `PrefetchHint.SubtreeHasClosedParams` (shared/lib/app-router-types.ts, v16.4.6). */
export const PREFETCH_HINT_SUBTREE_HAS_CLOSED_PARAMS = 0b100000000000000000;

const CLOSED_PARAM_HINTS = PREFETCH_HINT_IS_CLOSED_PARAM | PREFETCH_HINT_SUBTREE_HAS_CLOSED_PARAMS;

/** The route tree node a `/_tree` prefetch sends (server/app-route-tree-prefetch.ts). */
type HintedRouteTree = {
  name: string;
  param: unknown;
  prefetchHints: number;
  slots: Record<string, HintedRouteTree> | null;
};

/**
 * A copy of `tree` whose closed-param hints say exactly what
 * `closedParamNames` says: `IsClosedParam` on each dynamic segment naming one
 * (never a static segment, the root or a page), and `SubtreeHasClosedParams`
 * on each of its ancestors. Hints a precomputed tree already carried are
 * cleared first; its other hint bits are kept.
 */
export function applyClosedParamHints<TTree extends HintedRouteTree>(
  tree: TTree,
  closedParamNames: readonly string[],
): TTree {
  const closed = new Set(closedParamNames);
  const visit = (node: HintedRouteTree): HintedRouteTree => {
    let hints = node.prefetchHints & ~CLOSED_PARAM_HINTS;
    if (node.param !== null && closed.has(node.name)) {
      hints |= PREFETCH_HINT_IS_CLOSED_PARAM;
    }
    let slots: Record<string, HintedRouteTree> | null = null;
    if (node.slots !== null) {
      slots = {};
      for (const [key, child] of Object.entries(node.slots)) {
        const next = visit(child);
        slots[key] = next;
        if ((next.prefetchHints & CLOSED_PARAM_HINTS) !== 0) {
          hints |= PREFETCH_HINT_SUBTREE_HAS_CLOSED_PARAMS;
        }
      }
    }
    return { ...node, prefetchHints: hints, slots };
  };
  return visit(tree) as TTree;
}
