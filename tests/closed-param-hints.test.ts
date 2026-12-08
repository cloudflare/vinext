import { describe, expect, it } from "vite-plus/test";
import {
  applyClosedParamHints,
  PREFETCH_HINT_IS_CLOSED_PARAM,
  PREFETCH_HINT_SUBTREE_HAS_CLOSED_PARAMS,
} from "../packages/vinext/src/shims/internal/closed-param-hints.js";
import {
  createFlightRouterStateFromRouteTree,
  type FlightRouterStateLike,
  type PrefetchedRouteTree,
} from "../packages/vinext/src/shims/internal/app-prefetched-route-tree.js";

// The assertions of Next.js test/e2e/app-dir/segment-cache-dynamic-params
// (v16.4.6), which read these bits from history's FlightRouterState.
function closedSegments(tree: FlightRouterStateLike): string[] {
  const closed: string[] = [];
  const visit = (node: FlightRouterStateLike) => {
    if ((node[4] & PREFETCH_HINT_IS_CLOSED_PARAM) !== 0) {
      closed.push(typeof node[0] === "string" ? node[0] : `[${node[0][0]}]`);
    }
    for (const child of Object.values(node[1])) visit(child);
  };
  visit(tree);
  return closed;
}

function hasClosedParamDescendants(tree: FlightRouterStateLike): boolean {
  return (tree[4] & PREFETCH_HINT_SUBTREE_HAS_CLOSED_PARAMS) !== 0;
}

function node(
  name: string,
  child: PrefetchedRouteTree | null = null,
  param: PrefetchedRouteTree["param"] = null,
): PrefetchedRouteTree {
  return { name, param, prefetchHints: 0, slots: child ? { children: child } : null };
}

// /catalog/[lang]/products/[slug]/details
const catalogTree = node(
  "",
  node(
    "catalog",
    node(
      "lang",
      node("products", node("slug", node("details", node("__PAGE__")), { type: "d" })),
      { type: "d" },
    ),
  ),
);

describe("applyClosedParamHints", () => {
  const catalog = () =>
    createFlightRouterStateFromRouteTree(catalogTree, "/catalog/en/products/allowed/details", "");

  it("marks every parameter in a closed tuple but not its static segments", () => {
    const tree = applyClosedParamHints(catalog(), ["lang", "slug"]);
    expect(closedSegments(tree)).toEqual(["[lang]", "[slug]"]);
    expect(hasClosedParamDescendants(tree)).toBe(true);
  });

  it("does not mark an open dynamic route as closed", () => {
    const tree = applyClosedParamHints(catalog(), []);
    expect(closedSegments(tree)).toEqual([]);
    expect(hasClosedParamDescendants(tree)).toBe(false);
  });

  it("clears an inherited hint when navigating to an open sibling", () => {
    const closed = applyClosedParamHints(catalog(), ["slug"]);
    expect(closedSegments(closed)).toEqual(["[slug]"]);
    const open = applyClosedParamHints(closed, []);
    expect(closedSegments(open)).toEqual([]);
    expect(hasClosedParamDescendants(open)).toBe(false);
  });

  it("keeps the tree's other hint bits", () => {
    const tree = catalog();
    tree[4] = 0b1;
    expect(applyClosedParamHints(tree, ["slug"])[4]).toBe(
      0b1 | PREFETCH_HINT_SUBTREE_HAS_CLOSED_PARAMS,
    );
  });
});
