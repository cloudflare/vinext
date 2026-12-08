import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createFlightRouterStateFromRouteTree,
  parseRouteTreePrefetchBody,
  type PrefetchedRouteTree,
} from "../packages/vinext/src/shims/internal/app-prefetched-route-tree.js";
import { writeCommittedRouteTreeToHistory } from "../packages/vinext/src/shims/internal/app-history-route-tree.js";
import {
  clearSegmentCache,
  readRouteEntry,
} from "../packages/vinext/src/shims/internal/app-segment-cache.js";
import { writeRouteEntryFromTree } from "../packages/vinext/src/shims/internal/app-segment-fetch.js";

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
  clearSegmentCache();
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
    expect(slug[0]).toEqual(["slug", "hello world", "d", null]);
    expect(slug[1].children[0]).toEqual(["rest", "a/b", "c", null]);
    expect(slug[1].children[1].children[0]).toBe('__PAGE__?{"x":["1","2"]}');
    expect(slug[1].sidebar[0]).toBe("__DEFAULT__");
  });

  // The tree a `/_tree` prefetch brought lives on the segment cache's route
  // entry, which the history hook reads (app-history-route-tree.ts).
  it("writes the prefetched tree into the navigation's history entry", () => {
    const tree = parseRouteTreePrefetchBody(treeBody(smallChain))!;
    writeRouteEntryFromTree(
      { buildId: null, skeleton: null, staleTime: -1, tree },
      {
        couldBeIntercepted: false,
        fallbackTtlMs: 30_000,
        key: { nextUrl: null, pathname: "/test-small-chain", search: "" },
      },
    );
    expect(
      readRouteEntry({ nextUrl: null, pathname: "/test-small-chain", search: "" })?.tree,
    ).toEqual(smallChain);

    const replace = vi.fn((state: unknown) => {
      historyState = state as HistoryState;
    });
    const write = (href: string) =>
      writeCommittedRouteTreeToHistory({
        elements: null,
        href,
        pathname: href,
        replaceState: replace,
      });
    write("/test-small-chain");
    expect(replace).toHaveBeenCalledTimes(1);
    expect(historyState?.__vinext_historyIndex).toBe(1);
    expect(historyState?.__PRIVATE_NEXTJS_INTERNALS_TREE).toEqual({
      tree: createFlightRouterStateFromRouteTree(smallChain, "/test-small-chain", ""),
      renderedSearch: "",
    });

    // A later navigation without a prefetched tree drops the copied one, and
    // one with nothing to drop writes nothing.
    write("/other");
    expect(historyState).toEqual({ __vinext_historyIndex: 1 });
    write("/other");
    expect(replace).toHaveBeenCalledTimes(2);
  });
});
