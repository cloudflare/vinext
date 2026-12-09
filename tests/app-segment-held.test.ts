import { beforeEach, describe, expect, it } from "vite-plus/test";
import {
  createSegmentCache,
  createSegmentVaryPath,
  describeRouteTreeSegments,
  upsertRouteEntry,
  upsertSegmentEntry,
  type RouteEntry,
  type SegmentCache,
  type SegmentEntry,
} from "../packages/vinext/src/shims/internal/app-segment-cache.js";
import {
  createNavigationStateTree,
  fillSkippedLayoutsFromSegmentCache,
} from "../packages/vinext/src/shims/internal/app-segment-held.js";
import type { AppElements } from "../packages/vinext/src/server/app-elements.js";
import type { PrefetchedRouteTree } from "../packages/vinext/src/shims/internal/app-prefetched-route-tree.js";

function node(
  name: string,
  slots: Record<string, PrefetchedRouteTree> | null = null,
  param: PrefetchedRouteTree["param"] = null,
): PrefetchedRouteTree {
  return { name, param, prefetchHints: 0, slots };
}

// /[teamSlug]/[project] with a @modal slot on the team layout.
const teamTree = node("", {
  children: node(
    "teamSlug",
    {
      children: node("project", { children: node("__PAGE__") }, { type: "d" }),
      modal: node("__DEFAULT__"),
    },
    { type: "d" },
  ),
});

const ROOT = "";
const TEAM = "/$d$teamSlug";
const PROJECT = "/$d$teamSlug/$d$project";

let cache: SegmentCache;

beforeEach(() => {
  cache = createSegmentCache();
  upsertRouteEntry(routeEntry(), cache);
});

function routeEntry(overrides: Partial<RouteEntry> = {}): RouteEntry {
  return {
    buildId: null,
    compatibilityId: null,
    couldBeIntercepted: false,
    key: { nextUrl: null, pathname: "/acme/dashboard", search: "" },
    rootParamNames: [],
    segments: describeRouteTreeSegments(teamTree),
    skeleton: { __route: "route:/acme/dashboard", __layoutIds: [] } as never,
    staleAt: Date.now() + 60_000,
    status: "fulfilled",
    tree: teamTree,
    ...overrides,
  };
}

function store(
  key: string,
  elements: Record<string, unknown>,
  status: SegmentEntry["status"] = "fulfilled",
) {
  const described = describeRouteTreeSegments(teamTree);
  const paramChain = described.segments.find((entry) => entry.key === key)!.paramChain;
  upsertSegmentEntry(
    {
      boundParams: {},
      elements,
      fetchStrategy: "static",
      key,
      size: 1,
      staleAt: Date.now() + 60_000,
      status,
      varyParams: new Set(),
      varyPath: createSegmentVaryPath({
        key,
        paramChain,
        params: { project: "dashboard", teamSlug: "acme" },
        rootParamNames: [],
        search: "",
        varyParams: new Set(),
      }),
    },
    cache,
  );
}

type Node = [unknown, Record<string, Node>, unknown, unknown, unknown, unknown?];

function decode(header: string): Node {
  return JSON.parse(decodeURIComponent(header)) as Node;
}

/** The children chain's refresh markers, root first, page last. */
function markers(tree: Node): unknown[] {
  const out: unknown[] = [];
  for (let at: Node | undefined = tree; at; at = at[1].children) out.push(at[3]);
  return out;
}

function shownAt(pathname: string, layoutIds: string[], extra: Record<string, unknown> = {}) {
  return {
    elements: {
      __routeTree: teamTree,
      ...Object.fromEntries(layoutIds.map((id) => [id, id])),
      ...extra,
    } as unknown as AppElements,
    layoutIds,
    pathname,
  };
}

describe("createNavigationStateTree", () => {
  it("sends Next's unknown tree for a route it has no entry for", () => {
    const tree = createNavigationStateTree({ cache, current: null, href: "/nowhere" });
    expect(decode(tree.header)).toEqual(["", {}, null, "refetch"]);
    expect(tree.holdsSegments).toBe(false);
  });

  it("marks the root when nothing is held, with 4-element segments and no page search", () => {
    // Like Next.js's route cache (segment-cache/vary-path.ts getRouteVaryPath),
    // a route entry is keyed by its URL's search too: the URL with a query has
    // its own. Without one, the header is Next's unknown tree (test above).
    upsertRouteEntry(
      routeEntry({ key: { nextUrl: null, pathname: "/acme/dashboard", search: "?tab=1" } }),
      cache,
    );
    const tree = createNavigationStateTree({
      cache,
      current: null,
      href: "/acme/dashboard?tab=1",
    });
    const state = decode(tree.header);
    expect(tree.holdsSegments).toBe(false);
    expect(markers(state)).toEqual(["refetch", null, null, null]);
    const team = state[1].children!;
    expect(team[0]).toEqual(["teamSlug", "acme", "d", null]);
    expect(team[1].children![0]).toEqual(["project", "dashboard", "d", null]);
    // Next leaves the page's search out of the request header
    // (flight-data-helpers.ts:172-205).
    expect(team[1].children![1].children![5]).toBeUndefined();
    // Slots carry no marker: the server always renders them.
    expect(team[1].modal![3]).toBeNull();
  });

  it("marks the top-most segment the segment cache doesn't hold fulfilled", () => {
    store(ROOT, { "layout:/": "root" });
    store(TEAM, { [`layout:${TEAM}`]: "team" });
    const tree = createNavigationStateTree({ cache, current: null, href: "/acme/dashboard" });
    expect(tree.holdsSegments).toBe(true);
    expect(markers(decode(tree.header))).toEqual([null, null, "refetch", null]);
  });

  it("never counts a partial segment as held, even on screen", () => {
    store(ROOT, { "layout:/": "root" }, "partial");
    const tree = createNavigationStateTree({
      cache,
      current: shownAt("/acme/other", ["layout:/", `layout:${TEAM}`]),
      href: "/acme/dashboard",
    });
    expect(tree.holdsSegments).toBe(false);
    expect(markers(decode(tree.header))[0]).toBe("refetch");
  });

  it("holds the screen's segments up to the first one its chain differs at", () => {
    const sameTeam = createNavigationStateTree({
      cache,
      current: shownAt("/acme/other", ["layout:/", `layout:${TEAM}`]),
      href: "/acme/dashboard",
    });
    expect(markers(decode(sameTeam.header))).toEqual([null, null, "refetch", null]);

    const otherTeam = createNavigationStateTree({
      cache,
      current: shownAt("/globex/dashboard", ["layout:/", `layout:${TEAM}`]),
      href: "/acme/dashboard",
    });
    expect(markers(decode(otherTeam.header))).toEqual([null, "refetch", null, null]);
  });

  it("doesn't hold a layout the screen names but no longer has", () => {
    const current = shownAt("/acme/other", ["layout:/"]);
    current.layoutIds = ["layout:/", `layout:${TEAM}`];
    const tree = createNavigationStateTree({ cache, current, href: "/acme/dashboard" });
    expect(markers(decode(tree.header))).toEqual([null, "refetch", null, null]);
  });
});

describe("fillSkippedLayoutsFromSegmentCache", () => {
  const teamId = `layout:${TEAM}`;

  function response(extra: Record<string, unknown> = {}): AppElements {
    return {
      __route: "route:/acme/dashboard",
      __rootLayout: "/",
      __skippedLayoutIds: [teamId],
      __bfcacheSegmentIdentities: { [teamId]: "team-identity" },
      [`layout:${PROJECT}`]: "project",
      ...extra,
    } as unknown as AppElements;
  }

  it("fills a left-out layout the screen doesn't show from the segment cache", () => {
    store(TEAM, { [teamId]: "team" });
    const filled = fillSkippedLayoutsFromSegmentCache(
      response(),
      "/acme/dashboard",
      null,
      cache,
    ) as Record<string, unknown>;
    expect(filled[teamId]).toBeTruthy();
    expect(filled.__skippedLayoutIds).toEqual([]);
    expect(filled[`layout:${PROJECT}`]).toBe("project");
  });

  it("leaves out a layout the screen shows for the same segment identity", () => {
    store(TEAM, { [teamId]: "team" });
    const held = {
      elements: {
        [teamId]: "mounted team",
        __route: "route:/acme/other",
        __rootLayout: "/",
        __bfcacheSegmentIdentities: { [teamId]: "team-identity" },
      } as unknown as AppElements,
      layoutIds: [teamId],
    };
    const filled = fillSkippedLayoutsFromSegmentCache(
      response(),
      "/acme/dashboard",
      held,
      cache,
    ) as Record<string, unknown>;
    expect(filled.__skippedLayoutIds).toEqual([teamId]);
    expect(Object.hasOwn(filled, teamId)).toBe(false);
  });

  it("keeps a layout neither the screen nor the cache holds left out", () => {
    const filled = fillSkippedLayoutsFromSegmentCache(
      response(),
      "/acme/dashboard",
      null,
      cache,
    ) as Record<string, unknown>;
    expect(filled.__skippedLayoutIds).toEqual([teamId]);
  });

  it("returns a whole payload unchanged", () => {
    const whole = response({ __skippedLayoutIds: [] });
    expect(fillSkippedLayoutsFromSegmentCache(whole, "/acme/dashboard", null, cache)).toBe(whole);
  });
});
