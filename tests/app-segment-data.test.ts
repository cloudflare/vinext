import { createElement } from "react";
import { describe, expect, it } from "vite-plus/test";
import { AppElementsWire } from "../packages/vinext/src/server/app-elements.js";
import {
  collectAppPageSegmentData,
  type AppPageElementVaryParams,
  type AppSegmentFlightPrerender,
} from "../packages/vinext/src/server/app-segment-data.js";
import {
  createRouteTreePrefetch,
  readBuildPrefetchHints,
  type AppRouteTreePrefetchRoute,
} from "../packages/vinext/src/server/app-route-tree-prefetch.js";

// The collector re-encodes each segment's elements with the build's Flight
// prerender. Here a JSON encoding stands in for it: the tests read what each
// segment holds, and compare bytes, which is what the segment cache keys on.
const jsonPrerender: AppSegmentFlightPrerender = async (model) => ({
  prelude: new Blob([
    JSON.stringify(model, (_key, value: unknown) =>
      typeof value === "symbol" ? String(value) : value,
    ),
  ]).stream(),
});

const route: AppRouteTreePrefetchRoute = {
  layoutTreePositions: [0, 2],
  layouts: [{ default() {} }, { default() {} }],
  page: { default() {} },
  pattern: "/blog/:slug",
  routeSegments: ["blog", "[slug]"],
  slots: null,
};

const rootLayoutId = AppElementsWire.encodeLayoutId("/");
const slugLayoutId = AppElementsWire.encodeLayoutId("/blog/[slug]");
const pageId = AppElementsWire.encodePageId("/blog/[slug]", null);

// A decoded payload as the render of `/blog/<slug>` puts it on the wire: the
// `[slug]` layout carries its segment's state key, which holds the value.
function payloadFor(slug: string): Record<string, unknown> {
  return {
    [rootLayoutId]: createElement("main", { className: "root" }),
    [slugLayoutId]: createElement("section", {
      stateKey: `slug|${slug}|d`,
      title: "post layout",
    }),
    [pageId]: createElement("article", null, `post ${slug}`),
  };
}

function collect(slug: string, varyParams?: AppPageElementVaryParams) {
  return collectAppPageSegmentData(new ArrayBuffer(0), {
    buildId: "test-build",
    decode: async () => payloadFor(slug),
    params: { slug },
    prerender: jsonPrerender,
    route,
    varyParams,
  });
}

const text = (body: ArrayBuffer | undefined) => new TextDecoder().decode(body);

describe("collectAppPageSegmentData", () => {
  it("splits the payload into every segment of the route's tree, as Next.js's keys", async () => {
    const segments = await collect("hello");
    expect(Object.keys(segments ?? {}).sort()).toEqual([
      "/_head",
      "/_index",
      "/_tree",
      "/blog",
      "/blog/$d$slug",
      "/blog/$d$slug/__PAGE__",
    ]);
    expect(text(segments?.["/_index"])).toContain('"className":"root"');
    expect(text(segments?.["/blog/$d$slug"])).toContain("post layout");
    expect(text(segments?.["/blog/$d$slug/__PAGE__"])).toContain("post hello");
    // A segment no element belongs to is still served, empty.
    expect(JSON.parse(text(segments?.["/blog"])).rsc).toEqual({});
  });

  it("gives a layout segment the same bytes for every param value it doesn't render", async () => {
    // Risk 2 of the segment cache design: a segment's response is shared
    // across params only when its bytes are, so the state key must not carry
    // the value it was rendered with.
    const a = await collect("first-post");
    const b = await collect("second-post");
    expect(text(a?.["/blog/$d$slug"])).toBe(text(b?.["/blog/$d$slug"]));
    expect(text(a?.["/_index"])).toBe(text(b?.["/_index"]));
    expect(text(a?.["/blog/$d$slug"])).toContain("slug|$d$slug|d");
    expect(text(a?.["/blog/$d$slug"])).not.toContain("first-post");
    // The page renders the value, so its bytes differ.
    expect(text(a?.["/blog/$d$slug/__PAGE__"])).not.toBe(text(b?.["/blog/$d$slug/__PAGE__"]));
  });

  it("never puts a bracket pattern name in a segment's body", async () => {
    const segments = await collect("hello");
    for (const [key, body] of Object.entries(segments ?? {})) {
      expect([key, text(body)]).not.toEqual([key, expect.stringContaining("[slug]")]);
    }
  });

  it("marks each segment with the params its own elements read", async () => {
    const segments = await collect("hello", {
      byElement: new Map([
        [rootLayoutId, new Set<string>()],
        [slugLayoutId, new Set(["slug"])],
        ["__PAGE__", new Set(["slug", "?"])],
      ]),
      unattributed: new Set(),
    });
    expect(JSON.parse(text(segments?.["/_index"])).varyParams).toEqual([]);
    expect(JSON.parse(text(segments?.["/blog/$d$slug"])).varyParams).toEqual(["slug"]);
    // Search params are holes in a static shell, never a vary param.
    expect(JSON.parse(text(segments?.["/blog/$d$slug/__PAGE__"])).varyParams).toEqual(["slug"]);
  });

  it("varies on every param when an element's reads weren't tracked", async () => {
    const segments = await collect("hello", {
      byElement: new Map([[rootLayoutId, new Set<string>()]]),
      unattributed: new Set(),
    });
    expect(JSON.parse(text(segments?.["/_index"])).varyParams).toEqual([]);
    expect(JSON.parse(text(segments?.["/blog/$d$slug"])).varyParams).toBeNull();
  });

  // Next.js stores its route tree under `/_tree` with the segments
  // (collect-segment-data.tsx:323-324); vinext's is the route skeleton the
  // client assembles a payload on, sent after the tree's row.
  it("stores what no segment holds as the route skeleton under /_tree", async () => {
    const routeId = AppElementsWire.encodeRouteId("/blog/[slug]", null);
    const segments = await collectAppPageSegmentData(new ArrayBuffer(0), {
      decode: async () => ({
        ...payloadFor("hello"),
        [routeId]: createElement("div", { "data-route": "skeleton" }),
        __layoutIds: [rootLayoutId, slugLayoutId],
      }),
      params: { slug: "hello" },
      prerender: jsonPrerender,
      route,
    });
    const tree = JSON.parse(text(segments?.["/_tree"]));
    expect(Object.keys(tree.rsc).sort()).toEqual([routeId, "__layoutIds"].sort());
    expect(tree.varyParams).toBeNull();
    for (const key of ["/_index", "/blog/$d$slug", "/blog/$d$slug/__PAGE__"]) {
      expect(text(segments?.[key])).not.toContain("skeleton");
    }
  });

  it("stores the whole payload as /_full only when asked", async () => {
    const rscData = new TextEncoder().encode("whole payload").buffer as ArrayBuffer;
    const withFull = await collectAppPageSegmentData(rscData, {
      decode: async () => payloadFor("hello"),
      includeFull: true,
      params: { slug: "hello" },
      prerender: jsonPrerender,
      route,
    });
    expect(text(withFull?.["/_full"])).toBe("whole payload");
    expect((await collect("hello"))?.["/_full"]).toBeUndefined();
  });

  it("returns null for a payload that isn't an elements map", async () => {
    await expect(
      collectAppPageSegmentData(new ArrayBuffer(0), {
        decode: async () => "not a record",
        params: {},
        prerender: jsonPrerender,
        route,
      }),
    ).resolves.toBeNull();
  });
});

// Next.js bundles each segment's static prefetch data as the route's tree
// says (collect-segment-data.tsx:1005-1110, v16.4.6), with the tree its
// collectPrefetchHints computes from the gzip size of every segment's
// response at build time (:560-800).
describe("collectAppPageSegmentData prefetch inlining", () => {
  const ParentInlinedIntoSelf = 0b100000;
  const InlinedIntoChild = 0b1000000;
  const inlining = { maxBundleSize: 10240, maxSize: 2048 };

  it("measures the route's tree on its first page and bundles a small chain into the page", async () => {
    const measured = { ...route, pattern: "/measured-chain/:slug" };
    const segments = await collectAppPageSegmentData(new ArrayBuffer(0), {
      decode: async () => payloadFor("hello"),
      measurePrefetchHints: true,
      params: { slug: "hello" },
      prefetchInlining: inlining,
      prerender: jsonPrerender,
      route: measured,
    });
    const tree = await readBuildPrefetchHints("/measured-chain/:slug");
    expect(tree).not.toBeNull();
    expect((tree!.prefetchHints & InlinedIntoChild) !== 0).toBe(true);
    const page = tree!.slots?.children?.slots?.children?.slots?.children;
    expect(page?.name).toBe("__PAGE__");
    expect((page!.prefetchHints & ParentInlinedIntoSelf) !== 0).toBe(true);

    // Every ancestor rides in the page's response, which holds their elements.
    expect(Object.keys(segments ?? {}).sort()).toEqual([
      "/_head",
      "/_tree",
      "/blog/$d$slug/__PAGE__",
    ]);
    const body = text(segments?.["/blog/$d$slug/__PAGE__"]);
    expect(body).toContain('"className":"root"');
    expect(body).toContain("post layout");
    expect(body).toContain("post hello");

    // A later page of the route is bundled by the same tree.
    const first = readBuildPrefetchHints("/measured-chain/:slug");
    await collectAppPageSegmentData(new ArrayBuffer(0), {
      decode: async () => payloadFor("world"),
      measurePrefetchHints: true,
      params: { slug: "world" },
      prefetchInlining: inlining,
      prerender: jsonPrerender,
      route: measured,
    });
    expect(readBuildPrefetchHints("/measured-chain/:slug")).toBe(first);
  });

  it("records no build tree for a route whose layout output is a whole hole", async () => {
    const holed = { ...route, pattern: "/holed-layout/:slug" };
    const segments = await collectAppPageSegmentData(new ArrayBuffer(0), {
      decode: async () => ({
        ...payloadFor("hello"),
        // A pending Flight chunk: a thenable that never settles.
        [slugLayoutId]: Object.assign(new Promise<never>(() => {}), { status: "pending" }),
      }),
      measurePrefetchHints: true,
      params: { slug: "hello" },
      prefetchInlining: inlining,
      prerender: jsonPrerender,
      route: holed,
    });
    await expect(readBuildPrefetchHints("/holed-layout/:slug")).resolves.toBeNull();
    // Without Cache Components the runtime tree has no inlining bit: every
    // segment keeps its own response.
    expect(Object.keys(segments ?? {})).toEqual(
      expect.arrayContaining(["/_index", "/blog", "/blog/$d$slug", "/blog/$d$slug/__PAGE__"]),
    );
  });

  it("emits nothing for a prefetch-disabled segment and inlines its parents through it", async () => {
    const disabled: AppRouteTreePrefetchRoute = {
      ...route,
      layouts: [{ default() {} }, { default() {}, prefetch: "force-disabled" }],
      pattern: "/disabled-layout/:slug",
    };
    const hintTree = await createRouteTreePrefetch(disabled, {
      measuredSizes: { head: 1, layouts: [1, 1], page: 1, slots: {} },
      prefetchInlining: inlining,
    });
    const segments = await collectAppPageSegmentData(new ArrayBuffer(0), {
      decode: async () => payloadFor("hello"),
      hintTree,
      params: { slug: "hello" },
      prefetchInlining: inlining,
      prerender: jsonPrerender,
      route: disabled,
    });
    expect(segments?.["/blog/$d$slug"]).toBeUndefined();
    const body = text(segments?.["/blog/$d$slug/__PAGE__"]);
    expect(body).toContain("post hello");
    expect(body).toContain('"className":"root"');
    expect(body).not.toContain("post layout");
  });

  it("keeps a bundled chain's data when its response is a segment the render doesn't hold", async () => {
    // A hint tree from another render of the route can end a chain in a
    // segment this payload has no group for.
    const hintTree = await createRouteTreePrefetch(route, {
      measuredSizes: { head: 1, layouts: [1, 1], page: 1, slots: {} },
      prefetchInlining: inlining,
    });
    const page = hintTree.slots?.children?.slots?.children?.slots?.children;
    expect(page?.name).toBe("__PAGE__");
    page!.name = "__OTHER__";
    const segments = await collectAppPageSegmentData(new ArrayBuffer(0), {
      decode: async () => payloadFor("hello"),
      hintTree,
      params: { slug: "hello" },
      prefetchInlining: inlining,
      prerender: jsonPrerender,
      route,
    });
    const bodies = Object.values(segments ?? {}).map((bytes) => text(bytes));
    expect(bodies.some((body) => body.includes('"className":"root"'))).toBe(true);
    expect(bodies.some((body) => body.includes("post layout"))).toBe(true);
  });

  it("keeps every segment its own response with inlining off", async () => {
    const hintTree = await createRouteTreePrefetch(route, {
      measuredSizes: { head: 1, layouts: [1, 1], page: 1, slots: {} },
      prefetchInlining: inlining,
    });
    const segments = await collectAppPageSegmentData(new ArrayBuffer(0), {
      decode: async () => payloadFor("hello"),
      hintTree,
      params: { slug: "hello" },
      prefetchInlining: false,
      prerender: jsonPrerender,
      route,
    });
    expect(Object.keys(segments ?? {}).sort()).toEqual([
      "/_head",
      "/_index",
      "/_tree",
      "/blog",
      "/blog/$d$slug",
      "/blog/$d$slug/__PAGE__",
    ]);
    expect(text(segments?.["/blog/$d$slug/__PAGE__"])).not.toContain('"className":"root"');
  });
});
