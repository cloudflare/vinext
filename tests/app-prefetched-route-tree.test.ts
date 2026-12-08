import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createFlightRouterStateFromRouteTree,
  parseRouteTreePrefetchBody,
  readPrefetchedRouteTree,
  rememberPrefetchedRouteTree,
  writePrefetchedRouteTreeToHistory,
  type PrefetchedRouteTree,
} from "../packages/vinext/src/shims/internal/app-prefetched-route-tree.js";

// PrefetchHint bits (shared/lib/app-router-types.ts in Next.js 16.4.6).
const PARENT_INLINED_INTO_SELF = 0b100000;
const INLINED_INTO_CHILD = 0b1000000;
const HEAD_INLINED_INTO_SELF = 0b10000000;

function node(
  name: string,
  prefetchHints: number,
  slots: Record<string, PrefetchedRouteTree> | null = null,
  param: PrefetchedRouteTree["param"] = null,
): PrefetchedRouteTree {
  return { name, param, prefetchHints, slots };
}

// The /test-small-chain tree from Next.js's prefetch-inlining test: root and
// layout inline down into the page, which carries the head.
const smallChain = node("", INLINED_INTO_CHILD, {
  children: node("test-small-chain", PARENT_INLINED_INTO_SELF | INLINED_INTO_CHILD, {
    children: node("__PAGE__", PARENT_INLINED_INTO_SELF | HEAD_INLINED_INTO_SELF),
  }),
});

function treeBody(tree: PrefetchedRouteTree): string {
  return `0:${JSON.stringify({ tree, staleTime: -1 })}\n`;
}

type HistoryState = Record<string, unknown> | null;

let historyState: HistoryState;

beforeEach(() => {
  historyState = { __vinext_historyIndex: 1 };
  vi.stubGlobal("window", {
    location: { href: "https://example.com/" },
    history: {
      get state() {
        return historyState;
      },
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("prefetched route trees", () => {
  it("parses a /_tree prefetch response", () => {
    expect(parseRouteTreePrefetchBody(treeBody(smallChain))).toEqual(smallChain);
    expect(parseRouteTreePrefetchBody("0:{}\n")).toBeNull();
    expect(parseRouteTreePrefetchBody("not flight")).toBeNull();
  });

  it("converts the tree to Next.js's FlightRouterState with its prefetch hints", () => {
    expect(createFlightRouterStateFromRouteTree(smallChain, "/test-small-chain", "")).toEqual([
      "",
      {
        children: [
          "test-small-chain",
          {
            children: [
              "__PAGE__",
              {},
              null,
              null,
              PARENT_INLINED_INTO_SELF | HEAD_INLINED_INTO_SELF,
            ],
          },
          null,
          null,
          PARENT_INLINED_INTO_SELF | INLINED_INTO_CHILD,
        ],
      },
      null,
      null,
      INLINED_INTO_CHILD,
    ]);
  });

  it("reads dynamic segment values from the pathname, past groups and into slots", () => {
    const tree = node("", 0, {
      children: node("(shop)", 0, {
        children: node(
          "slug",
          0,
          {
            children: node("rest", 0, { children: node("__PAGE__", 0) }, { type: "c" }),
            sidebar: node("__DEFAULT__", 0),
          },
          { type: "d" },
        ),
      }),
    });
    const state = createFlightRouterStateFromRouteTree(tree, "/hello%20world/a/b", "?x=1&x=2");
    const group = state[1].children;
    const slug = group[1].children;
    expect(group[0]).toBe("(shop)");
    expect(slug[0]).toEqual(["slug", "hello world", "d"]);
    expect(slug[1].children[0]).toEqual(["rest", "a/b", "c"]);
    expect(slug[1].children[1].children[0]).toBe('__PAGE__?{"x":["1","2"]}');
    expect(slug[1].sidebar[0]).toBe("__DEFAULT__");
  });

  it("writes the prefetched tree into the navigation's history entry", () => {
    rememberPrefetchedRouteTree("/test-small-chain", new TextEncoder().encode(treeBody(smallChain)).buffer);
    expect(readPrefetchedRouteTree("https://example.com/test-small-chain")).toEqual(smallChain);

    const replace = vi.fn((state: unknown) => {
      historyState = state as HistoryState;
    });
    writePrefetchedRouteTreeToHistory("/test-small-chain", "/test-small-chain", replace);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(historyState?.__vinext_historyIndex).toBe(1);
    expect(historyState?.__PRIVATE_NEXTJS_INTERNALS_TREE).toEqual({
      tree: createFlightRouterStateFromRouteTree(smallChain, "/test-small-chain", ""),
      renderedSearch: "",
    });

    // A later navigation without a prefetched tree drops the copied one, and
    // one with nothing to drop writes nothing.
    writePrefetchedRouteTreeToHistory("/other", "/other", replace);
    expect(historyState).toEqual({ __vinext_historyIndex: 1 });
    writePrefetchedRouteTreeToHistory("/other", "/other", replace);
    expect(replace).toHaveBeenCalledTimes(2);
  });
});
