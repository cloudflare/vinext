import { describe, expect, it } from "vite-plus/test";
import {
  applyClosedParamHints,
  PREFETCH_HINT_IS_CLOSED_PARAM,
  PREFETCH_HINT_SUBTREE_HAS_CLOSED_PARAMS,
} from "../packages/vinext/src/shims/internal/closed-param-hints.js";
import {
  createFlightRouterStateFromRouteTree,
  parseRouteTreePrefetchBody,
  type FlightRouterStateLike,
  type PrefetchedRouteTree,
} from "../packages/vinext/src/shims/internal/app-prefetched-route-tree.js";
import { createRouteTreePrefetchResponse } from "../packages/vinext/src/server/app-route-tree-prefetch.js";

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

const catalogPath = "/catalog/en/products/allowed/details";
const history = (tree: PrefetchedRouteTree) =>
  createFlightRouterStateFromRouteTree(tree, catalogPath, "");

describe("applyClosedParamHints", () => {
  it("marks every parameter in a closed tuple but not its static segments", () => {
    const tree = history(applyClosedParamHints(catalogTree, ["lang", "slug"]));
    expect(closedSegments(tree)).toEqual(["[lang]", "[slug]"]);
    expect(hasClosedParamDescendants(tree)).toBe(true);
  });

  it("does not mark an open dynamic route as closed", () => {
    const tree = history(applyClosedParamHints(catalogTree, []));
    expect(closedSegments(tree)).toEqual([]);
    expect(hasClosedParamDescendants(tree)).toBe(false);
  });

  it("clears hints a tree already carried", () => {
    const closed = applyClosedParamHints(catalogTree, ["slug"]);
    expect(closedSegments(history(closed))).toEqual(["[slug]"]);
    const open = history(applyClosedParamHints(closed, []));
    expect(closedSegments(open)).toEqual([]);
    expect(hasClosedParamDescendants(open)).toBe(false);
  });

  it("keeps the tree's other hint bits", () => {
    const tree = { ...catalogTree, prefetchHints: 0b1 };
    expect(applyClosedParamHints(tree, ["slug"]).prefetchHints).toBe(
      0b1 | PREFETCH_HINT_SUBTREE_HAS_CLOSED_PARAMS,
    );
  });
});

describe("route tree prefetch closed-param hints", () => {
  const route = {
    layouts: [null],
    layoutTreePositions: [0],
    page: null,
    routeSegments: ["catalog", "[lang]", "products", "[slug]", "details"],
  };

  // The /_tree response carries the bits, so the tree the client writes to
  // history from it has them too.
  it("marks a closed route's params in the /_tree response", async () => {
    const response = await createRouteTreePrefetchResponse(route, {
      closedParamNames: ["lang", "slug"],
    });
    const tree = parseRouteTreePrefetchBody(await response.text());
    if (tree === null) throw new Error("Expected a route tree");
    const state = history(tree);
    expect(closedSegments(state)).toEqual(["[lang]", "[slug]"]);
    expect(hasClosedParamDescendants(state)).toBe(true);
  });

  it("leaves an open route's /_tree response unmarked", async () => {
    const response = await createRouteTreePrefetchResponse(route, { closedParamNames: [] });
    const tree = parseRouteTreePrefetchBody(await response.text());
    if (tree === null) throw new Error("Expected a route tree");
    expect(closedSegments(history(tree))).toEqual([]);
    expect(hasClosedParamDescendants(history(tree))).toBe(false);
  });
});
