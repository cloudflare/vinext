import { createElement, isValidElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { compareStrings } from "../packages/vinext/src/utils/compare.js";
import {
  CacheMap,
  FALLBACK,
  clearSegmentCache,
  createSegmentCache,
  createSegmentLookupPath,
  createSegmentVaryPath,
  describeRouteTreeSegments,
  getSegmentCache,
  isExistingSegmentEntryPreferred,
  listRouteSegmentRequestKeys,
  paramChainFromKey,
  readSegmentEntry,
  upsertRouteEntry,
  upsertSegmentEntry,
  writeElementsIntoSegmentCache,
  type RouteEntry,
  type SegmentCache,
  type SegmentEntry,
} from "../packages/vinext/src/shims/internal/app-segment-cache.js";
import {
  assembleFromSegmentCache,
  createParamValueRebind,
  createRouteIdRename,
  rebindParamValues,
  resolveRoleElementId,
} from "../packages/vinext/src/shims/internal/app-segment-assemble.js";
import {
  createSegmentRequestHeaders,
  createSegmentRequestUrl,
  createStaticExportSegmentUrl,
  fetchRouteSegments,
  _getStaticExportRouteResolutionHrefsForTests,
  resolveStaticExportRouteHref,
  sliceRouteTreeSkeletonStream,
  decodeRouteTreeBody,
  parseRouteTreeRow,
  resolveRouteTreeParams,
  writeRouteEntryFromTree,
} from "../packages/vinext/src/shims/internal/app-segment-fetch.js";
import { writeCommittedRouteTreeToHistory } from "../packages/vinext/src/shims/internal/app-history-route-tree.js";
import { scheduleAppPrefetchFetch } from "../packages/vinext/src/shims/internal/app-prefetch-fetch-queue.js";
import { getStaticExportSegmentOutputPath } from "../packages/vinext/src/utils/prerender-output-paths.js";
import {
  predictRouteEntry,
  prefetchRouteSegmentsAfterTree,
  writeCommittedNavigationIntoSegmentCache,
} from "../packages/vinext/src/shims/internal/app-segment-navigation.js";
import { APP_ROUTE_HEAD_ID_PREFIX } from "../packages/vinext/src/server/app-elements.js";
import {
  PREFETCH_HINT_IS_CLOSED_PARAM,
  PREFETCH_HINT_SUBTREE_HAS_CLOSED_PARAMS,
} from "../packages/vinext/src/shims/internal/closed-param-hints.js";
import {
  createFlightRouterStateFromRouteTree,
  type PrefetchedRouteTree,
} from "../packages/vinext/src/shims/internal/app-prefetched-route-tree.js";

function node(
  name: string,
  slots: Record<string, PrefetchedRouteTree> | null = null,
  param: PrefetchedRouteTree["param"] = null,
  prefetchHints = 0,
): PrefetchedRouteTree {
  return { name, param, prefetchHints, slots };
}

// /[teamSlug]/[project] with a @modal slot on the team layout, as the
// base-dynamic fixture of Next.js's vary-params tests lays it out.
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

const ROUTE_ID = "route:/acme/dashboard";

function routeEntry(
  overrides: Partial<RouteEntry> = {},
  tree: PrefetchedRouteTree = teamTree,
): RouteEntry {
  return {
    buildId: null,
    compatibilityId: null,
    couldBeIntercepted: false,
    key: { nextUrl: null, pathname: "/acme/dashboard", search: "" },
    rootParamNames: [],
    segments: describeRouteTreeSegments(tree),
    skeleton: { __route: ROUTE_ID, __layoutIds: [] } as never,
    staleAt: Date.now() + 60_000,
    status: "fulfilled",
    tree,
    ...overrides,
  };
}

function segment(
  overrides: Partial<SegmentEntry> & Pick<SegmentEntry, "key" | "varyPath">,
): SegmentEntry {
  return {
    boundParams: {},
    elements: {},
    fetchStrategy: "static",
    size: 1,
    staleAt: Date.now() + 60_000,
    status: "fulfilled",
    varyParams: null,
    ...overrides,
  };
}

let cache: SegmentCache;

beforeEach(() => {
  cache = createSegmentCache();
});

describe("CacheMap", () => {
  it("matches a stored fallback against any value, most specific first", () => {
    const map = new CacheMap<string>(Number.POSITIVE_INFINITY);
    map.set(["/k", FALLBACK, "dashboard"], "any-team", 1);
    map.set(["/k", "acme", "dashboard"], "acme", 1);
    expect(map.matchAll(["/k", "acme", "dashboard"])).toEqual(["acme", "any-team"]);
    expect(map.matchAll(["/k", "globex", "dashboard"])).toEqual(["any-team"]);
    expect(map.matchAll(["/k", "globex", "portal"])).toEqual([]);
  });

  it("evicts the least recently used values over its byte budget", () => {
    const evicted: string[] = [];
    const map = new CacheMap<string>(2, (value) => evicted.push(value));
    map.set(["/a"], "a", 1);
    map.set(["/b"], "b", 1);
    // Reading /a makes /b the least recently used.
    map.matchAll(["/a"]);
    map.set(["/c"], "c", 1);
    expect(evicted).toEqual(["b"]);
    expect(map.byteSize).toBe(2);
    expect(map.getExact(["/a"])).toBe("a");
  });
});

describe("segment vary paths", () => {
  const chain = paramChainFromKey("/$d$teamSlug/$d$project");

  it("reads a key's params nearest first", () => {
    expect(chain).toEqual([
      { name: "project", type: "d" },
      { name: "teamSlug", type: "d" },
    ]);
  });

  // Ported from Next.js: test/e2e/app-dir/segment-cache/vary-params
  // (base-dynamic): a segment that read only `project` is shared by every
  // team, and not by another project.
  it("stores a param a segment didn't read as a fallback", () => {
    const varyPath = createSegmentVaryPath({
      key: "/$d$teamSlug/$d$project",
      paramChain: chain,
      params: { project: "dashboard", teamSlug: "acme" },
      rootParamNames: [],
      search: "",
      varyParams: new Set(["project"]),
    });
    expect(varyPath).toEqual(["/$d$teamSlug/$d$project", "dashboard", FALLBACK]);
    upsertSegmentEntry(segment({ key: "/$d$teamSlug/$d$project", varyPath }), cache);

    const lookup = (teamSlug: string, project: string) =>
      readSegmentEntry(
        createSegmentLookupPath({
          key: "/$d$teamSlug/$d$project",
          paramChain: chain,
          params: { project, teamSlug },
          search: "",
        }),
        cache,
      );
    expect(lookup("globex", "dashboard")).not.toBeNull();
    expect(lookup("globex", "portal")).toBeNull();
  });

  it("keeps every param concrete when the render didn't track them", () => {
    expect(
      createSegmentVaryPath({
        key: "/$d$teamSlug/$d$project",
        paramChain: chain,
        params: { project: "dashboard", teamSlug: "acme" },
        rootParamNames: [],
        search: "",
        varyParams: null,
      }),
    ).toEqual(["/$d$teamSlug/$d$project", "dashboard", "acme"]);
  });

  it("keeps a root param concrete even when unread", () => {
    expect(
      createSegmentVaryPath({
        key: "/$d$lang/$d$slug",
        paramChain: paramChainFromKey("/$d$lang/$d$slug"),
        params: { lang: "en", slug: "a" },
        rootParamNames: ["lang"],
        search: "",
        varyParams: new Set(),
      }),
    ).toEqual(["/$d$lang/$d$slug", FALLBACK, "en"]);
  });

  // Ported from Next.js: test/e2e/app-dir/segment-cache/search-params. A
  // static page segment never renders search params; one that read them, or
  // wasn't tracked, varies on them.
  it("varies a page on the search string only when it may have read it", () => {
    const base = { key: "/__PAGE__", paramChain: [], params: {}, rootParamNames: [] };
    expect(createSegmentVaryPath({ ...base, search: "?q=1", varyParams: new Set() })).toEqual([
      "/__PAGE__",
      FALLBACK,
    ]);
    expect(createSegmentVaryPath({ ...base, search: "?q=1", varyParams: new Set(["?"]) })).toEqual([
      "/__PAGE__",
      "?q=1",
    ]);
    expect(createSegmentVaryPath({ ...base, search: "?q=1", varyParams: null })).toEqual([
      "/__PAGE__",
      "?q=1",
    ]);
  });
});

describe("segment entry upsert", () => {
  const varyPath = ["/k"];

  it("prefers a fulfilled entry over a partial one", () => {
    const fulfilled = segment({ key: "/k", varyPath });
    const partial = segment({ key: "/k", status: "partial", varyPath });
    expect(isExistingSegmentEntryPreferred(fulfilled, partial)).toBe(true);
    expect(isExistingSegmentEntryPreferred(partial, fulfilled)).toBe(false);
  });

  it("prefers a runtime render over a static one at the same completeness", () => {
    const runtime = segment({ fetchStrategy: "runtime", key: "/k", varyPath });
    const staticEntry = segment({ key: "/k", staleAt: Date.now() + 120_000, varyPath });
    expect(isExistingSegmentEntryPreferred(runtime, staticEntry)).toBe(true);
  });

  it("prefers the entry that stays fresh longer, and never a stale one", () => {
    const now = Date.now();
    const older = segment({ key: "/k", staleAt: now + 1_000, varyPath });
    const fresher = segment({ key: "/k", staleAt: now + 60_000, varyPath });
    expect(isExistingSegmentEntryPreferred(fresher, older, now)).toBe(true);
    expect(isExistingSegmentEntryPreferred(older, fresher, now)).toBe(false);
    const stale = segment({ key: "/k", staleAt: now - 1, varyPath });
    expect(
      isExistingSegmentEntryPreferred(
        stale,
        segment({ key: "/k", status: "partial", varyPath }),
        now,
      ),
    ).toBe(false);
  });

  it("keeps the preferred entry on upsert", () => {
    const fulfilled = segment({ key: "/k", varyPath });
    upsertSegmentEntry(fulfilled, cache);
    const kept = upsertSegmentEntry(segment({ key: "/k", status: "partial", varyPath }), cache);
    expect(kept).toBe(fulfilled);
    expect(readSegmentEntry(["/k"], cache)).toBe(fulfilled);
  });
});

describe("route tree segments", () => {
  it("names each node's request key, the page and the slot leaves", () => {
    const described = describeRouteTreeSegments(teamTree);
    expect(described.segments.map((entry) => entry.key)).toEqual([
      "",
      "/$d$teamSlug",
      "/$d$teamSlug/$d$project",
      "/$d$teamSlug/$d$project/__PAGE__",
      "/$d$teamSlug/@modal/__DEFAULT__",
    ]);
    expect(described.page).toBe("/$d$teamSlug/$d$project/__PAGE__");
    expect(described.childrenBranch).toEqual(["", "/$d$teamSlug", "/$d$teamSlug/$d$project"]);
    expect([...described.bySlotId]).toEqual([
      ["slot:modal:/$d$teamSlug", "/$d$teamSlug/@modal/__DEFAULT__"],
    ]);
    expect(listRouteSegmentRequestKeys(described)).toContain("/_head");
  });

  it("never requests a segment with prefetching disabled, nor the parent that inlined through it", () => {
    // Next's PrefetchHint.InlinedIntoChild and PrefetchDisabled. The root
    // inlined through the disabled team layout into the project layout,
    // which carries it (collect-segment-data.tsx:655-661, 786-800), and the
    // client never fetches the disabled one (scheduler.ts:2456-2469).
    const inlinedIntoChild = 0b1000000;
    const prefetchDisabled = 0b10000000000;
    const tree = node(
      "",
      {
        children: node(
          "teamSlug",
          {
            children: node("project", { children: node("__PAGE__") }, { type: "d" }),
            modal: node("__DEFAULT__", null, null, prefetchDisabled),
          },
          { type: "d" },
          prefetchDisabled | inlinedIntoChild,
        ),
      },
      null,
      inlinedIntoChild,
    );
    expect(listRouteSegmentRequestKeys(describeRouteTreeSegments(tree))).toEqual([
      "/$d$teamSlug/$d$project",
      "/$d$teamSlug/$d$project/__PAGE__",
      "/_head",
    ]);
  });

  it("reads a URL's params along the children branch", () => {
    expect(resolveRouteTreeParams(teamTree, "/acme/dashboard")).toEqual({
      project: "dashboard",
      teamSlug: "acme",
    });
  });
});

describe("writeElementsIntoSegmentCache", () => {
  it("splits a payload by segment, the URL's own ids under their roles", () => {
    const written = writeElementsIntoSegmentCache(
      {
        __route: ROUTE_ID,
        "layout:/": "root",
        "layout:/$d$teamSlug": "team",
        "page:/acme/dashboard": "page",
        [`__vinext_route_head:${ROUTE_ID}`]: "head",
        "slot:modal:/$d$teamSlug": "modal",
        [ROUTE_ID]: "skeleton",
      },
      {
        cache,
        fallbackTtlMs: 30_000,
        params: { project: "dashboard", teamSlug: "acme" },
        strategy: "navigation",
        tree: teamTree,
        url: "/acme/dashboard",
      },
    );
    const byKey = Object.fromEntries(written.map((entry) => [entry.key, entry.elements]));
    expect(byKey).toEqual({
      "": { "layout:/": "root" },
      "/$d$teamSlug": { "layout:/$d$teamSlug": "team" },
      "/$d$teamSlug/$d$project/__PAGE__": { __PAGE__: "page" },
      "/_head": { __HEAD__: "head" },
      "/$d$teamSlug/@modal/__DEFAULT__": { "slot:modal:/$d$teamSlug": "modal" },
    });
    // A navigation's segments are bound to its params, which it didn't say
    // it read: they serve only the same values.
    const team = written.find((entry) => entry.key === "/$d$teamSlug")!;
    expect(team.varyPath).toEqual(["/$d$teamSlug", "acme"]);
    expect(team.boundParams).toEqual({ project: "dashboard", teamSlug: "acme" });
  });

  it("keys each page's head under the page, so two param-less pages never share one", () => {
    // Ported from Next.js: test/e2e/app-dir/app-a11y/index.test.ts (the route
    // announcer reads the title of /noop-layout/page-1, not /page-with-title's).
    // Next.js keys the head by its page's request key (getHeadRequestKey,
    // segment-cache/cache.ts, v16.4.6); the server's bare `/_head` names one
    // head per URL, which two URLs without params would share.
    const write = (page: string) => {
      const tree = node("", { children: node(page, { children: node("__PAGE__") }) });
      const routeId = `route:/${page}`;
      const written = writeElementsIntoSegmentCache(
        { __route: routeId, [`__vinext_route_head:${routeId}`]: `${page} head` },
        { cache, fallbackTtlMs: 30_000, params: {}, strategy: "navigation", tree, url: `/${page}` },
      );
      return { head: written.find((entry) => entry.key === "/_head")!, tree };
    };
    const first = write("page-one");
    const second = write("page-two");
    expect(first.head.varyPath[0]).toBe(`${describeRouteTreeSegments(first.tree).page}/_head`);
    expect(first.head.varyPath).not.toEqual(second.head.varyPath);
    expect(cache.segments.getExact(first.head.varyPath)?.elements).toEqual({
      __HEAD__: "page-one head",
    });
  });

  it("writes nothing that would be stale at once", () => {
    expect(
      writeElementsIntoSegmentCache(
        { __route: ROUTE_ID, "layout:/": "root" },
        { cache, fallbackTtlMs: 0, params: {}, strategy: "navigation", url: "/acme/dashboard" },
      ),
    ).toEqual([]);
  });
});

describe("assembleFromSegmentCache", () => {
  const params = { project: "dashboard", teamSlug: "globex" };

  function store(
    key: string,
    elements: Record<string, unknown>,
    extra: Partial<SegmentEntry> = {},
  ) {
    const described = describeRouteTreeSegments(teamTree);
    const chain =
      key === "/_head"
        ? [...described.params.values()].reverse()
        : described.segments.find((entry) => entry.key === key)!.paramChain;
    upsertSegmentEntry(
      segment({
        elements,
        key,
        varyParams: new Set(),
        varyPath: createSegmentVaryPath({
          key,
          pageKey: described.page,
          paramChain: chain,
          params: { project: "dashboard", teamSlug: "acme" },
          rootParamNames: [],
          search: "",
          varyParams: new Set(),
        }),
        ...extra,
      }),
      cache,
    );
  }

  function storeAll(pageExtra: Partial<SegmentEntry> = {}) {
    store("", { "layout:/": "root" });
    store("/$d$teamSlug", {
      "layout:/$d$teamSlug": createElement("div", { segmentKey: "teamSlug|$d$teamSlug|d" }),
    });
    store("/$d$teamSlug/$d$project", {});
    store("/$d$teamSlug/$d$project/__PAGE__", { __PAGE__: "page" }, pageExtra);
    store("/$d$teamSlug/@modal/__DEFAULT__", { "slot:modal:/$d$teamSlug": null });
    store("/_head", { __HEAD__: "head" });
  }

  it("builds the target's payload with its own ids and param values", () => {
    storeAll();
    const route = routeEntry({ skeleton: { __route: "route:/globex/dashboard" } as never });
    const assembly = assembleFromSegmentCache({ cache, params, route, search: "" })!;
    expect(assembly.complete).toBe(true);
    expect(assembly.missingKeys).toEqual([]);
    expect(assembly.elements["page:/globex/dashboard"]).toBe("page");
    expect(assembly.elements["__vinext_route_head:route:/globex/dashboard"]).toBe("head");
    const team = assembly.elements["layout:/$d$teamSlug"];
    expect(isValidElement(team)).toBe(true);
    expect((team as { props: { segmentKey: string } }).props.segmentKey).toBe("teamSlug|globex|d");
  });

  it("is incomplete with a partial segment, and has no payload without a segment", () => {
    storeAll({ status: "partial" });
    const route = routeEntry();
    expect(assembleFromSegmentCache({ cache, params, route, search: "" })?.complete).toBe(false);

    const empty = createSegmentCache();
    const missing = assembleFromSegmentCache({ cache: empty, params, route, search: "" })!;
    expect(missing.complete).toBe(false);
    expect(missing.missingKeys).toContain("/$d$teamSlug/$d$project/__PAGE__");
  });

  it("is incomplete without a segment that has prefetching disabled, unless the screen holds it", () => {
    storeAll();
    const prefetchDisabled = 0b10000000000;
    const tree = node("", {
      children: node(
        "teamSlug",
        {
          children: node("project", { children: node("__PAGE__") }, { type: "d" }),
          modal: node("__DEFAULT__"),
        },
        { type: "d" },
        prefetchDisabled,
      ),
    });
    const route = routeEntry({}, tree);
    const assembly = assembleFromSegmentCache({ cache, params, route, search: "" })!;
    expect(assembly.complete).toBe(false);
    expect(assembly.missingKeys).toEqual(["/$d$teamSlug"]);
    expect(assembly.cachedKeys).not.toContain("/$d$teamSlug");

    const held = new Map([
      ["/$d$teamSlug", segment({ key: "/$d$teamSlug", varyPath: ["/$d$teamSlug", "acme"] })],
    ]);
    const holding = assembleFromSegmentCache({ cache, held, params, route, search: "" })!;
    expect(holding.complete).toBe(true);
    expect(holding.heldKeys).toContain("/$d$teamSlug");
  });

  // Design §4.4: a partial segment's holes would stay unfilled if the
  // navigation kept it, so it's never held.
  it("never holds a partial segment", () => {
    storeAll();
    const route = routeEntry();
    const partial = segment({ key: "/$d$teamSlug", status: "partial", varyPath: ["/$d$teamSlug"] });
    const fulfilled = segment({ key: "", varyPath: [""] });
    const assembly = assembleFromSegmentCache({
      cache,
      held: new Map([
        ["/$d$teamSlug", partial],
        ["", fulfilled],
      ]),
      params,
      route,
      search: "",
    })!;
    expect(assembly.heldKeys).toEqual([""]);
    expect(assembly.cachedKeys).toContain("/$d$teamSlug");
  });

  // Whatever holds an assembled payload (a seeded prefetch) must not outlive
  // the shortest-lived segment in it, as Next.js checks each segment's staleAt.
  it("goes stale with the first segment it was built from", () => {
    storeAll({ staleAt: Date.now() + 5_000 });
    const route = routeEntry();
    const assembly = assembleFromSegmentCache({ cache, params, route, search: "" })!;
    expect(assembly.staleAt).toBeLessThanOrEqual(Date.now() + 5_000);
    expect(assembly.staleAt).toBeLessThan(route.staleAt);
  });

  it("has no payload without a route skeleton", () => {
    storeAll();
    expect(
      assembleFromSegmentCache({
        cache,
        params,
        route: routeEntry({ skeleton: null }),
        search: "",
      }),
    ).toBeNull();
  });
});

describe("param value rebinding", () => {
  it("puts the target's values in state keys and segment maps", () => {
    const rebind = createParamValueRebind({}, { teamSlug: "acme" }, [
      { name: "teamSlug", type: "d" },
    ])!;
    const element = createElement("div", {
      segmentMap: { children: ["$d$teamSlug", "settings"] },
      stateKey: '["teamSlug|$d$teamSlug|d","settings"]',
    });
    const settingsTree = node("", {
      children: node("teamSlug", { children: node("settings") }, { type: "d" }),
    });
    const rebound = rebindParamValues({ tree: [element] }, { ...rebind, node: settingsTree }) as {
      tree: [{ props: Record<string, unknown> }];
    };
    expect(rebound.tree[0].props.stateKey).toBe('["teamSlug|acme|d","settings"]');
    expect(rebound.tree[0].props.segmentMap).toEqual({ children: ["acme", "settings"] });
    // The cached element itself is left as it was.
    expect((element.props as { stateKey: string }).stateKey).toBe(
      '["teamSlug|$d$teamSlug|d","settings"]',
    );
  });

  // A static folder named like the param's value is the folder, not the param:
  // only the param's position along the tree is rebound.
  it("rebinds a segment map by the param's position, never by a matching string", () => {
    const webTree = node("", {
      children: node(
        "teamSlug",
        { children: node("web", { children: node("__PAGE__") }) },
        {
          type: "d",
        },
      ),
    });
    const rebind = createParamValueRebind({ teamSlug: "web" }, { teamSlug: "acme" }, [
      { name: "teamSlug", type: "d" },
    ])!;
    const element = createElement("div", { segmentMap: { children: ["web", "web"] } });
    const rebound = rebindParamValues(element, { ...rebind, node: webTree }) as {
      props: Record<string, unknown>;
    };
    expect(rebound.props.segmentMap).toEqual({ children: ["acme", "web"] });
    // Without the node it renders under, a segment map isn't guessed at.
    expect(rebindParamValues(element, rebind)).toBe(element);
  });

  it("maps role keys to the route's concrete ids", () => {
    expect(resolveRoleElementId("__PAGE__", "route:/a/b")).toBe("page:/a/b");
    expect(resolveRoleElementId("__FALLBACK__:404:page", "route:/a/b")).toBe(
      "__vinext_route_fallback:404:page:route:/a/b",
    );
    expect(resolveRoleElementId("layout:/", "route:/a/b")).toBe("layout:/");
  });
});

describe("segment requests", () => {
  const route = writeRouteEntryFromTree(
    { buildId: null, skeleton: { __route: ROUTE_ID } as never, staleTime: -1, tree: teamTree },
    {
      cache: createSegmentCache(),
      couldBeIntercepted: false,
      fallbackTtlMs: 30_000,
      key: { nextUrl: null, pathname: "/acme/dashboard", search: "" },
    },
  );

  function segmentResponse(postponed: boolean): Response {
    return new Response("", {
      headers: {
        "content-type": "text/x-component",
        ...(postponed ? { "x-nextjs-postponed": "2" } : {}),
      },
    });
  }

  it("sends each key as Next's segment header, without the render mode", () => {
    const headers = createSegmentRequestHeaders(
      new Headers({ "X-Vinext-RSC-Render-Mode": "prefetch-static-shell" }),
      "",
    );
    expect(headers.get("Next-Router-Segment-Prefetch")).toBe("/_index");
    expect(headers.get("Next-Router-Prefetch")).toBe("1");
    expect(headers.has("X-Vinext-RSC-Render-Mode")).toBe(false);
    expect(
      createSegmentRequestHeaders(new Headers(), "/_head").get("Next-Router-Segment-Prefetch"),
    ).toBe("/_head");
  });

  // Ported from Next.js: addSegmentPathToUrlInOutputExportMode and
  // convertSegmentPathToStaticExportFilename (segment-cache/cache.ts,
  // shared/lib/segment-cache/segment-value-encoding.ts).
  it("names the file the export build wrote for each key in output: export", async () => {
    expect(createStaticExportSegmentUrl("/acme/dashboard", "/_tree")).toBe(
      "/acme/dashboard/__next._tree.txt",
    );
    expect(createStaticExportSegmentUrl("/acme/dashboard/?q=1", "/$d$teamSlug/__PAGE__")).toBe(
      "/acme/dashboard/__next.$d$teamSlug.__PAGE__.txt?q=1",
    );
    expect(createStaticExportSegmentUrl("/", "/_index")).toBe("/__next._index.txt");
    // The client's URL is the build's output path, so a static host serves it.
    for (const [urlPath, key] of [
      ["/", "/_tree"],
      ["/acme/dashboard", "/_head"],
      ["/acme/dashboard", "/$d$teamSlug/__PAGE__"],
    ] as const) {
      expect(createStaticExportSegmentUrl(urlPath, key)).toBe(
        `/${getStaticExportSegmentOutputPath(urlPath, key)}`,
      );
    }

    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("__NEXT_CONFIG_OUTPUT", "export");
    vi.stubGlobal("window", globalThis);
    try {
      // The root's empty request key is requested as `/_index`, like its header.
      const headers = createSegmentRequestHeaders(new Headers(), "");
      expect(await createSegmentRequestUrl("/acme/dashboard", headers, "")).toBe(
        "/acme/dashboard/__next._index.txt",
      );
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  // Ported from Next.js: fetchRouteOnCacheMiss's HEAD request in output:
  // export (segment-cache/cache.ts:1887-1902, v16.4.6).
  it("asks an export's page where it lives before requesting its tree", async () => {
    expect(await resolveStaticExportRouteHref("/acme/dashboard")).toBe("/acme/dashboard");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("__NEXT_CONFIG_OUTPUT", "export");
    vi.stubGlobal("window", { location: { href: "https://app.test/" } });
    const head = (init: { status: number; redirected?: boolean; url?: string }) => {
      const response = new Response(null, { status: init.status });
      Object.defineProperty(response, "redirected", { value: init.redirected ?? false });
      Object.defineProperty(response, "url", { value: init.url ?? "" });
      return response;
    };
    const fetchMock = vi.fn(async () => head({ status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      // Each case on its own cache, so no answer is reused across them.
      const resolve = () => resolveStaticExportRouteHref("/acme/dashboard", createSegmentCache());
      expect(await resolve()).toBe("/acme/dashboard");
      expect(fetchMock).toHaveBeenCalledWith(new URL("https://app.test/acme/dashboard"), {
        method: "HEAD",
      });
      fetchMock.mockResolvedValueOnce(
        head({ status: 200, redirected: true, url: "https://app.test/moved/dashboard?x=1" }),
      );
      expect(await resolve()).toBe("/moved/dashboard?x=1");
      fetchMock.mockResolvedValueOnce(
        head({ status: 200, redirected: true, url: "https://elsewhere.test/a" }),
      );
      expect(await resolve()).toBeNull();
      fetchMock.mockResolvedValueOnce(head({ status: 403 }));
      expect(await resolve()).toBeNull();
      fetchMock.mockRejectedValueOnce(new TypeError("offline"));
      expect(await resolve()).toBeNull();

      // Next.js sends the HEAD only on a route cache miss, and backs off from
      // a refusal (REJECTION_BACKOFF_MS, cache.ts:121).
      const shared = createSegmentCache();
      fetchMock.mockClear();
      fetchMock.mockResolvedValueOnce(head({ status: 403 }));
      expect(await resolveStaticExportRouteHref("/acme/dashboard", shared)).toBeNull();
      expect(await resolveStaticExportRouteHref("/acme/dashboard", shared)).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      fetchMock.mockClear();
      expect(await resolveStaticExportRouteHref("/acme/web", shared)).toBe("/acme/web");
      upsertRouteEntry(
        routeEntry({ key: { nextUrl: null, pathname: "/acme/web", search: "" } }),
        shared,
      );
      expect(await resolveStaticExportRouteHref("/acme/web", shared)).toBe("/acme/web");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      // A clear voids the answer with the route entry.
      clearSegmentCache(shared);
      expect(await resolveStaticExportRouteHref("/acme/web", shared)).toBe("/acme/web");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  // The HEAD answers are kept only while Next.js would reuse them: a refusal
  // for REJECTION_BACKOFF_MS (cache.ts:121, 1896), a success while its route
  // entry is fresh (the HEAD is sent on a route cache miss), and neither
  // past a clear.
  it("drops the export HEAD answers that can't be reused anymore", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("__NEXT_CONFIG_OUTPUT", "export");
    vi.stubGlobal("window", { location: { href: "https://app.test/" } });
    vi.useFakeTimers({ toFake: ["Date"] });
    const fetchMock = vi.fn(
      async (url: URL) => new Response(null, { status: url.pathname === "/refused" ? 403 : 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const shared = createSegmentCache();
    const hrefs = () => _getStaticExportRouteResolutionHrefsForTests(shared);
    try {
      expect(await resolveStaticExportRouteHref("/refused", shared)).toBeNull();
      expect(await resolveStaticExportRouteHref("/cached", shared)).toBe("/cached");
      upsertRouteEntry(
        routeEntry({ key: { nextUrl: null, pathname: "/cached", search: "" } }),
        shared,
      );
      expect(await resolveStaticExportRouteHref("/uncached", shared)).toBe("/uncached");
      expect(hrefs()).toEqual(["/refused", "/cached", "/uncached"]);

      // A success whose route entry the cache doesn't hold goes.
      await resolveStaticExportRouteHref("/next", shared);
      expect(hrefs()).toEqual(["/refused", "/cached", "/next"]);

      // So does a refusal once its back-off expired.
      vi.setSystemTime(Date.now() + 10_001);
      await resolveStaticExportRouteHref("/later", shared);
      expect(hrefs()).toEqual(["/cached", "/later"]);

      // A clear voids every answer, the fresh route's too.
      upsertRouteEntry(
        routeEntry({ key: { nextUrl: null, pathname: "/later", search: "" } }),
        shared,
      );
      clearSegmentCache(shared);
      upsertRouteEntry(
        routeEntry({ key: { nextUrl: null, pathname: "/cached", search: "" } }),
        shared,
      );
      await resolveStaticExportRouteHref("/after-clear", shared);
      expect(hrefs()).toEqual(["/after-clear"]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("stores every segment the per-segment cache served, and skips cached ones", async () => {
    const segments = createSegmentCache();
    const send = vi.fn(async () => segmentResponse(true));
    const decode = vi.fn(async () => ({
      isPartial: false,
      rsc: {},
      staleTime: 300,
      varyParams: [],
    }));
    const options = {
      baseHeaders: new Headers(),
      cache: segments,
      decode,
      fallbackTtlMs: 30_000,
      href: "/acme/dashboard",
      route,
      send,
    };
    expect(await fetchRouteSegments(options)).toBe(true);
    const sent = send.mock.calls.map((call) =>
      (call as unknown as [string, Headers])[1].get("Next-Router-Segment-Prefetch"),
    );
    expect(sent.sort((a, b) => compareStrings(String(a), String(b)))).toEqual(
      [
        "/_index",
        "/$d$teamSlug",
        "/$d$teamSlug/$d$project",
        "/$d$teamSlug/$d$project/__PAGE__",
        "/$d$teamSlug/@modal/__DEFAULT__",
        "/_head",
      ].sort(),
    );
    // Every segment read no param: another team's URL needs no request.
    send.mockClear();
    expect(await fetchRouteSegments({ ...options, href: "/globex/portal" })).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  // A refresh, a revalidation or an action clears the cache: a segment
  // response still in flight from before it carries old data, so it isn't
  // stored.
  it("drops segment responses that arrive after the cache was cleared", async () => {
    const segments = createSegmentCache();
    const send = vi.fn(async () => {
      clearSegmentCache(segments);
      return segmentResponse(true);
    });
    const decode = vi.fn(async () => ({
      isPartial: false,
      rsc: {},
      staleTime: 300,
      varyParams: [],
    }));
    expect(
      await fetchRouteSegments({
        baseHeaders: new Headers(),
        cache: segments,
        decode,
        fallbackTtlMs: 30_000,
        href: "/acme/dashboard",
        route,
        send,
      }),
    ).toBe(false);
    expect([...segments.segments.valuesByRecency()]).toEqual([]);
    // A route entry from a tree requested before the clear isn't stored either.
    writeRouteEntryFromTree(
      { buildId: null, skeleton: null, staleTime: -1, tree: teamTree },
      {
        cache: segments,
        couldBeIntercepted: false,
        fallbackTtlMs: 30_000,
        generation: segments.generation - 1,
        key: { nextUrl: null, pathname: "/acme/dashboard", search: "" },
      },
    );
    expect([...segments.routes.valuesByRecency()]).toEqual([]);
  });

  it("falls back when a response wasn't served per segment", async () => {
    const send = vi.fn(async () => segmentResponse(false));
    expect(
      await fetchRouteSegments({
        baseHeaders: new Headers(),
        cache: createSegmentCache(),
        decode: vi.fn(),
        fallbackTtlMs: 30_000,
        href: "/acme/dashboard",
        route,
        send,
      }),
    ).toBe(false);
  });

  // Each segment request holds one of the prefetch queue's few default slots
  // until its response is read. A slot kept after decoding left a link's
  // later prefetch, the one a click waits on, queued for good
  // (test/e2e/app-dir/parallel-routes-scroll-owner).
  it("frees the prefetch queue's slot once each segment response is read", async () => {
    const hang = new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 1_000));
    const queued = (postponed: boolean) =>
      vi.fn((_rscUrl: string, _headers: Headers) =>
        scheduleAppPrefetchFetch(async () => segmentResponse(postponed), "low"),
      );
    const decode = vi.fn(async () => ({
      isPartial: false,
      rsc: {},
      staleTime: 300,
      varyParams: [],
    }));
    // Six segments against four slots: the last two start only once earlier
    // responses gave theirs back.
    const send = queued(true);
    const served = fetchRouteSegments({
      baseHeaders: new Headers(),
      cache: createSegmentCache(),
      decode,
      fallbackTtlMs: 30_000,
      href: "/acme/dashboard",
      route,
      send,
    });
    expect(await Promise.race([served, hang])).toBe(true);
    expect(send).toHaveBeenCalledTimes(6);
    // A response the per-segment cache didn't serve gives its slot back too.
    const notServed = fetchRouteSegments({
      baseHeaders: new Headers(),
      cache: createSegmentCache(),
      decode,
      fallbackTtlMs: 30_000,
      href: "/acme/dashboard",
      route,
      send: queued(false),
    });
    expect(await Promise.race([notServed, hang])).toBe(false);
    const later = scheduleAppPrefetchFetch(async () => new Response(""), "low");
    expect(await Promise.race([later.then(() => "started"), hang])).toBe("started");
  });

  // S2's contract: row 0 stays `{ tree, buildId, staleTime }`, and the
  // skeleton follows as a separate Flight stream whose root is a
  // SegmentPrefetchBody.
  it("reads the /_tree row 0 and decodes the trailing skeleton stream on its own", async () => {
    const row0 = `0:${JSON.stringify({ buildId: "b1", staleTime: 300, tree: teamTree })}\n`;
    const skeletonStream = `0:{"rsc":{"__route":"${ROUTE_ID}"},"isPartial":false,"staleTime":-1,"varyParams":null}\n`;
    const encode = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
    const body = encode(row0 + skeletonStream);
    expect(parseRouteTreeRow(row0)).toEqual({ buildId: "b1", staleTime: 300, tree: teamTree });
    expect(new TextDecoder().decode(sliceRouteTreeSkeletonStream(body)!)).toBe(skeletonStream);
    // Nothing after row 0: the page has no stored entry.
    expect(sliceRouteTreeSkeletonStream(encode(row0))).toBeNull();
    expect(parseRouteTreeRow("not flight")).toBeNull();

    const decode = vi.fn(async (response: Response) => {
      const text = await response.text();
      return JSON.parse(text.slice(2));
    });
    const decoded = await decodeRouteTreeBody(body, new Headers(), decode);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(decoded?.skeleton).toEqual({ __route: ROUTE_ID });
    expect(decoded?.tree).toEqual(teamTree);
  });

  // Next.js keys the route by the URL asked for and requests its segments
  // from the URL after redirects (cache.ts:1899-1905).
  it("keys the route by the href and requests its segments from requestHref", async () => {
    const segments = createSegmentCache();
    const row0 = `0:${JSON.stringify({ buildId: null, staleTime: 300, tree: teamTree })}\n`;
    const skeletonStream = `0:{"rsc":{"__route":"${ROUTE_ID}"},"isPartial":false,"staleTime":-1,"varyParams":null}\n`;
    const decode = vi.fn(async (response: Response) => {
      const text = await response.text();
      return text === ""
        ? { isPartial: false, rsc: {}, staleTime: 300, varyParams: [] }
        : JSON.parse(text.slice(2));
    });
    const send = vi.fn(async (_url: string, _headers: Headers) => segmentResponse(true));
    expect(
      await prefetchRouteSegmentsAfterTree({
        baseHeaders: new Headers(),
        cache: segments,
        compatibilityId: null,
        decode,
        fallbackTtlMs: 30_000,
        href: "/acme/dashboard",
        interceptionContext: null,
        requestHref: "/moved/dashboard",
        send,
        treeBody: new TextEncoder().encode(row0 + skeletonStream).buffer as ArrayBuffer,
        treeHeaders: new Headers(),
      }),
    ).toBe(true);
    expect(send).toHaveBeenCalled();
    for (const [url] of send.mock.calls) expect(url).toContain("/moved/dashboard");
    const keys = segments.routes.valuesByRecency().map((entry) => entry.key.pathname);
    expect(keys).toEqual(["/acme/dashboard"]);
  });
});

describe("history route tree", () => {
  type HistoryState = Record<string, unknown> | null;
  let historyState: HistoryState;
  const replace = (state: unknown) => {
    historyState = state as HistoryState;
  };

  beforeEach(() => {
    historyState = { __vinext_historyIndex: 1 };
    vi.stubGlobal("window", {
      history: {
        get state() {
          return historyState;
        },
      },
      location: { href: "https://example.com/" },
    });
    clearSegmentCache();
  });

  afterEach(() => {
    clearSegmentCache();
    vi.unstubAllGlobals();
  });

  const closedTree = node("", {
    children: node("teamSlug", { children: node("__PAGE__") }, { type: "d" }),
  });

  // The payload metadata readMetadata requires.
  function committed(routeId: string, extra: Record<string, unknown> = {}) {
    return { __route: routeId, __rootLayout: null, ...extra };
  }

  // Ported from Next.js: test/e2e/app-dir/segment-cache-dynamic-params. The
  // same hook writes the entry for the initial load and for every commit
  // (push, replace, refresh, an action's redirect, a traversal).
  it("records the committed payload's tree with its closed params", () => {
    writeCommittedRouteTreeToHistory({
      elements: committed("route:/acme", {
        __closedParams: ["teamSlug"],
        __routeTree: closedTree,
      }),
      href: "/acme",
      pathname: "/acme",
      replaceState: replace,
    });
    const entry = historyState?.__PRIVATE_NEXTJS_INTERNALS_TREE as {
      tree: ReturnType<typeof createFlightRouterStateFromRouteTree>;
    };
    expect(historyState?.__vinext_historyIndex).toBe(1);
    expect(entry.tree[4] & PREFETCH_HINT_SUBTREE_HAS_CLOSED_PARAMS).not.toBe(0);
    const team = entry.tree[1].children!;
    expect(team[0]).toEqual(["teamSlug", "acme", "d", null]);
    expect(team[4] & PREFETCH_HINT_IS_CLOSED_PARAM).not.toBe(0);
  });

  it("falls back to the route entry's tree for the same route", () => {
    upsertRouteEntry(
      routeEntry(
        {
          key: { nextUrl: null, pathname: "/acme", search: "" },
          skeleton: { __route: "route:/acme" } as never,
        },
        closedTree,
      ),
      getSegmentCache(),
    );
    writeCommittedRouteTreeToHistory({
      elements: committed("route:/acme"),
      href: "/acme",
      pathname: "/acme",
      replaceState: replace,
    });
    expect(historyState?.__PRIVATE_NEXTJS_INTERNALS_TREE).toBeDefined();
  });

  // Ported from Next.js: segment-cache-dynamic-params, "does not reuse a
  // prefetched 404": a commit that rendered another route never records the
  // prefetched route's tree.
  it("doesn't record a prefetched tree for a commit of another route", () => {
    upsertRouteEntry(
      routeEntry(
        {
          key: { nextUrl: null, pathname: "/acme", search: "" },
          skeleton: { __route: "route:/acme" } as never,
        },
        closedTree,
      ),
      getSegmentCache(),
    );
    historyState = { __PRIVATE_NEXTJS_INTERNALS_TREE: { tree: [] }, __vinext_historyIndex: 1 };
    writeCommittedRouteTreeToHistory({
      elements: committed("route:/_not-found"),
      href: "/acme",
      pathname: "/acme",
      replaceState: replace,
    });
    expect(historyState).toEqual({ __vinext_historyIndex: 1 });
  });
});

describe("ShouldAttemptStaticShell from the route tree", () => {
  const PREFETCH_HINT_SHOULD_ATTEMPT_STATIC_SHELL = 0b100000000000000;

  afterEach(() => {
    clearSegmentCache();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("sends a Partial Prefetching route's App Shell at runtime when its tree rules out the static attempt", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("__NEXT_CACHE_COMPONENTS", "true");
    vi.stubGlobal("window", {
      __VINEXT_LINK_PREFETCH_ROUTES__: [
        {
          canPrefetchLoadingShell: false,
          isDynamic: true,
          partialPrefetching: true,
          patternParts: ["shop", ":item"],
        },
      ],
      location: { href: "http://localhost/", origin: "http://localhost" },
    });
    const { resolveAutoAppRoutePrefetch } =
      await import("../packages/vinext/src/shims/internal/app-route-prefetch-policy.js");
    const tree = (hints: number) =>
      node(
        "",
        { children: node("item", { children: node("__PAGE__") }, { type: "d" }) },
        null,
        hints,
      );

    // No tree yet: the static attempt goes first.
    expect(resolveAutoAppRoutePrefetch("/shop/a").prefetchesAtRuntime).toBeUndefined();

    upsertRouteEntry(
      routeEntry({ key: { nextUrl: null, pathname: "/shop/a", search: "" } }, tree(0)),
      getSegmentCache(),
    );
    expect(resolveAutoAppRoutePrefetch("/shop/a").prefetchesAtRuntime).toBe(true);

    upsertRouteEntry(
      routeEntry(
        { key: { nextUrl: null, pathname: "/shop/b", search: "" } },
        tree(PREFETCH_HINT_SHOULD_ATTEMPT_STATIC_SHELL),
      ),
      getSegmentCache(),
    );
    expect(resolveAutoAppRoutePrefetch("/shop/b").prefetchesAtRuntime).toBeUndefined();
  });
});

// Ported in spirit from Next.js's optimistic routing (segment-cache/
// optimistic-routes.ts, matchKnownRoute and reifyRouteTree): a known route's
// entry stands for another URL of the route, with the target's ids and values.
describe("predicted route entries (optimistic routing)", () => {
  const SOURCE_ROUTE_ID = "route:/acme/web";

  function sourceEntry(overrides: Partial<RouteEntry> = {}, tree = teamTree): RouteEntry {
    return routeEntry(
      {
        key: { nextUrl: null, pathname: "/acme/web", search: "" },
        skeleton: {
          __route: SOURCE_ROUTE_ID,
          __layoutIds: ["layout:/$d$teamSlug"],
          [SOURCE_ROUTE_ID]: createElement("div", {
            id: "page:/acme/web",
            segmentMap: { children: ["acme", "web"] },
          }),
          [`${APP_ROUTE_HEAD_ID_PREFIX}${SOURCE_ROUTE_ID}`]: null,
        } as never,
        ...overrides,
      },
      tree,
    );
  }

  it("renames the concrete ids a skeleton names after its route id", () => {
    const rename = createRouteIdRename("route:/a", "route:/b")!;
    expect(rename("route:/a")).toBe("route:/b");
    expect(rename("page:/a")).toBe("page:/b");
    expect(rename(`${APP_ROUTE_HEAD_ID_PREFIX}route:/a`)).toBe(
      `${APP_ROUTE_HEAD_ID_PREFIX}route:/b`,
    );
    expect(rename("__vinext_route_fallback:404:page:route:/a")).toBe(
      "__vinext_route_fallback:404:page:route:/b",
    );
    expect(rename("layout:/$d$teamSlug")).toBe("layout:/$d$teamSlug");
    expect(rename("route:/ab")).toBe("route:/ab");
    expect(createRouteIdRename("route:/a", "route:/a")).toBeNull();
  });

  it("predicts the target's entry with its ids and param values", () => {
    const predicted = predictRouteEntry(sourceEntry(), {
      nextUrl: null,
      pathname: "/globex/web",
      search: "",
    });
    expect(predicted?.key).toEqual({ nextUrl: null, pathname: "/globex/web", search: "" });
    expect(predicted?.tree).toBe(teamTree);
    const skeleton = predicted?.skeleton as Record<string, unknown>;
    expect(skeleton.__route).toBe("route:/globex/web");
    expect(skeleton.__layoutIds).toEqual(["layout:/$d$teamSlug"]);
    expect(skeleton[SOURCE_ROUTE_ID]).toBeUndefined();
    expect(`${APP_ROUTE_HEAD_ID_PREFIX}route:/globex/web` in skeleton).toBe(true);
    const routeElement = skeleton["route:/globex/web"];
    expect(isValidElement(routeElement)).toBe(true);
    const props = (routeElement as { props: Record<string, unknown> }).props;
    expect(props.id).toBe("page:/globex/web");
    expect(props.segmentMap).toEqual({ children: ["globex", "web"] });
  });

  // Next.js refuses any route with a closed param (optimistic-routes.ts:779-784,
  // "Closed parameters affect whether the route exists"), even when its value
  // agrees: a closed param's values may depend on the params above it.
  it("refuses a source with a closed param anywhere, an intercepted one and a rewritten one", () => {
    const closedTree = node("", {
      children: node(
        "teamSlug",
        { children: node("project", { children: node("__PAGE__") }, { type: "d" }) },
        { type: "d" },
        PREFETCH_HINT_IS_CLOSED_PARAM,
      ),
    });
    const target = { nextUrl: null, pathname: "/globex/web", search: "" };
    expect(predictRouteEntry(sourceEntry({}, closedTree), target)).toBeNull();
    expect(
      predictRouteEntry(sourceEntry({}, closedTree), { ...target, pathname: "/acme/api" }),
    ).toBeNull();
    // A closed param in a named slot counts too.
    const closedSlotTree = node("", {
      children: node(
        "teamSlug",
        {
          children: node("project", { children: node("__PAGE__") }, { type: "d" }),
          modal: node("photo", null, { type: "d" }, PREFETCH_HINT_IS_CLOSED_PARAM),
        },
        { type: "d" },
      ),
    });
    expect(predictRouteEntry(sourceEntry({}, closedSlotTree), target)).toBeNull();
    expect(predictRouteEntry(sourceEntry({ couldBeIntercepted: true }), target)).toBeNull();
    expect(predictRouteEntry(sourceEntry(), { ...target, nextUrl: "/feed" })).toBeNull();
    // A trailing slash or a percent-encoded part is the same route id.
    expect(
      predictRouteEntry(
        sourceEntry({ key: { nextUrl: null, pathname: "/acme/web/", search: "" } }),
        target,
      ),
    ).not.toBeNull();
    expect(
      predictRouteEntry(
        sourceEntry({
          key: { nextUrl: null, pathname: "/caf%C3%A9/web", search: "" },
          skeleton: { __route: "route:/café/web" } as never,
        }),
        target,
      )?.skeleton?.__route,
    ).toBe("route:/globex/web");
    // Middleware rewrote the source to another URL's render.
    expect(
      predictRouteEntry(
        sourceEntry({ skeleton: { __route: "route:/elsewhere" } as never }),
        target,
      ),
    ).toBeNull();
  });
});

// Next.js caches only a navigation response rendered whole
// (fetch-server-response.ts:403-412): one that left held layouts out carries
// layouts filled from the cache, which keep their own entries and lifetimes,
// and one assembled from the cache is already in it.
describe("writeCommittedNavigationIntoSegmentCache", () => {
  const payload = {
    __route: ROUTE_ID,
    "layout:/": "root",
    "layout:/$d$teamSlug": "team",
    "page:/acme/dashboard": "page",
  };
  const write = (flags: { assembledFromSegmentCache: boolean; responseSkippedLayouts: boolean }) =>
    writeCommittedNavigationIntoSegmentCache(payload, {
      dynamicStaleTimeMs: 30_000,
      href: "/acme/dashboard",
      interceptionContext: null,
      params: { project: "dashboard", teamSlug: "acme" },
      ...flags,
    });

  beforeEach(() => {
    clearSegmentCache(getSegmentCache());
  });

  it("writes a payload that came whole from the response", () => {
    expect(write({ assembledFromSegmentCache: false, responseSkippedLayouts: false })).toBe(true);
    expect(getSegmentCache().segments.valuesByRecency().length).toBeGreaterThan(0);
  });

  it("writes nothing when the response left layouts out", () => {
    expect(write({ assembledFromSegmentCache: false, responseSkippedLayouts: true })).toBe(false);
    expect(getSegmentCache().segments.valuesByRecency()).toEqual([]);
  });

  it("writes nothing for a payload assembled from the segment cache", () => {
    expect(write({ assembledFromSegmentCache: true, responseSkippedLayouts: false })).toBe(false);
    expect(getSegmentCache().segments.valuesByRecency()).toEqual([]);
  });
});
