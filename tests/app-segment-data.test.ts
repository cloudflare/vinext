import { createElement } from "react";
import { describe, expect, it } from "vite-plus/test";
import { AppElementsWire } from "../packages/vinext/src/server/app-elements.js";
import {
  collectAppPageSegmentData,
  type AppPageElementVaryParams,
  type AppSegmentFlightPrerender,
} from "../packages/vinext/src/server/app-segment-data.js";
import type { AppRouteTreePrefetchRoute } from "../packages/vinext/src/server/app-route-tree-prefetch.js";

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
