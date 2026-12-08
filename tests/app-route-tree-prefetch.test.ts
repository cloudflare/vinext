import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  PREFETCH_HINT_PREFETCH_DISABLED,
  PREFETCH_HINT_SUBTREE_HAS_INSTANT_FALSE,
  configureRouteTreePrefetch,
  createRouteTreePrefetch,
  createRouteTreePrefetchFromSegmentSizes,
  createRouteTreePrefetchResponse,
  describeAppRouteSegmentBundles,
  describeAppRouteSegmentKeys,
  readBuildPrefetchHints,
  recordBuildPrefetchHints,
  isRouteTreePrefetchRequest,
  measureAppRouteTreePrefetchSizes,
  type AppRouteTreePrefetchRoute,
  type TreePrefetch,
} from "../packages/vinext/src/server/app-route-tree-prefetch.js";
import {
  AppElementsWire,
  APP_ROUTE_HEAD_ID_PREFIX,
} from "../packages/vinext/src/server/app-elements.js";

const ParentInlinedIntoSelf = 0b100000;
const InlinedIntoChild = 0b1000000;
const HeadInlinedIntoSelf = 0b10000000;
const HeadOutlined = 0b100000000;

type RootTreePrefetch = {
  buildId?: string;
  staleTime: number;
  tree: TreePrefetch;
};

const smallModule = { default() {} };
const largeModule = { default() {} };
const measuredSizes = (layouts: (number | null)[], page = 1) => ({
  head: 1,
  layouts,
  page,
  slots: {},
});
const userComponentTrapModule = {
  default({ children: _children }: { children?: unknown }) {
    throw new Error("route-tree prefetch must not execute user components");
  },
};

async function readTree(response: Response): Promise<RootTreePrefetch> {
  const text = await response.text();
  return JSON.parse(text.slice(text.indexOf(":") + 1));
}

function routeTreeResponse(
  route: AppRouteTreePrefetchRoute,
  options: Parameters<typeof createRouteTreePrefetchResponse>[1] = {},
): Promise<Response> {
  return createRouteTreePrefetchResponse(route, options);
}

function renderInliningTree(tree: TreePrefetch): string {
  const lines: string[] = [];
  collectNodes(tree, "", true, false, lines);
  return lines.join("\n");
}

function collectNodes(
  node: TreePrefetch,
  prefix: string,
  isLast: boolean,
  hasParent: boolean,
  lines: string[],
  slotKey?: string,
): void {
  const inlinedIntoChild = (node.prefetchHints & InlinedIntoChild) !== 0;
  const headInlined = (node.prefetchHints & HeadInlinedIntoSelf) !== 0;
  const slotPrefix = slotKey !== undefined && slotKey !== "children" ? `@${slotKey}/` : "";
  const name = hasParent
    ? `${slotPrefix}"${node.name}"${headInlined ? " (+metadata)" : ""}`
    : "root";
  const prefetchDisabled = (node.prefetchHints & PREFETCH_HINT_PREFETCH_DISABLED) !== 0;
  const tag = prefetchDisabled ? "dynamic" : inlinedIntoChild ? "inlined" : "outlined";
  const connector = hasParent ? (isLast ? "`-- " : "|-- ") : "";
  lines.push(`${tag} ${prefix}${connector}${name}`);

  if (node.slots) {
    const childPrefix = prefix + (hasParent ? (isLast ? "    " : "|   ") : "");
    const keys = Object.keys(node.slots);
    for (let i = 0; i < keys.length; i++) {
      collectNodes(
        node.slots[keys[i]],
        childPrefix,
        i === keys.length - 1,
        true,
        lines,
        keys.length > 1 ? keys[i] : undefined,
      );
    }
  }
}

describe("App Router route tree prefetch", () => {
  it("measures decoded concrete Flight entries without invoking route modules", async () => {
    const layoutId = AppElementsWire.encodeLayoutId("/");
    const pageId = AppElementsWire.encodePageId("/products", null);
    const slotId = AppElementsWire.encodeSlotId("sidebar", "/products");
    const rendered: unknown[] = [];
    const envelopes: Record<string, unknown>[] = [];
    const sizes = await measureAppRouteTreePrefetchSizes(
      {
        __layoutIds: [layoutId],
        [layoutId]: "layout output",
        [pageId]: "page output",
        [slotId]: "slot output",
      },
      (model) => {
        const envelope = model as Record<string, unknown>;
        const rsc = envelope.rsc;
        envelopes.push(envelope);
        rendered.push(rsc);
        return new Blob([String(rsc)]).stream();
      },
      { buildId: "test-build", head: "head output", staleTime: 30 },
    );

    expect(rendered.sort((a, b) => String(a).localeCompare(String(b)))).toEqual([
      "head output",
      "layout output",
      "page output",
      "slot output",
    ]);
    expect(sizes.head).toBeGreaterThan(0);
    expect(sizes.layouts[0]).toBeGreaterThan(0);
    expect(sizes.page).toBeGreaterThan(0);
    expect(sizes.slots[slotId]).toBeGreaterThan(0);
    expect(envelopes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          buildId: "test-build",
          isPartial: false,
          staleTime: 30,
          varyParams: null,
        }),
      ]),
    );
  });

  it("measures the head from the payload's own route head entry", async () => {
    // Next.js measures the head decoded from the page payload itself
    // (collect-segment-data.tsx collectPrefetchHints), not a second render.
    const pageId = AppElementsWire.encodePageId("/products", null);
    const routeId = AppElementsWire.encodeRouteId("/products", null);
    const rendered: unknown[] = [];
    const sizes = await measureAppRouteTreePrefetchSizes(
      {
        __layoutIds: [],
        [`${APP_ROUTE_HEAD_ID_PREFIX}${routeId}`]: "payload head",
        [pageId]: "page output",
        [routeId]: "route output",
      },
      (model) => {
        const rsc = (model as Record<string, unknown>).rsc;
        rendered.push(rsc);
        return new Blob([String(rsc)]).stream();
      },
    );

    expect(rendered).toContain("payload head");
    expect(rendered).not.toContain("route output");
    expect(sizes.head).toBeGreaterThan(0);
    expect(sizes.page).toBeGreaterThan(0);
  });

  it("keeps full parallel-slot identities and recognizes children-slot pages", async () => {
    const firstSidebar = AppElementsWire.encodeSlotId("sidebar", "/products");
    const secondSidebar = AppElementsWire.encodeSlotId("sidebar", "/products/details");
    const childrenPage = AppElementsWire.encodeSlotId("children", "/products");
    const rendered: unknown[] = [];
    const sizes = await measureAppRouteTreePrefetchSizes(
      {
        __layoutIds: [],
        [firstSidebar]: "first sidebar",
        [secondSidebar]: "second sidebar with more output",
        [childrenPage]: "children page",
      },
      (model) => {
        const rsc = (model as { rsc: unknown }).rsc;
        rendered.push(rsc);
        return new Blob([String(rsc)]).stream();
      },
    );

    expect(Object.keys(sizes.slots).sort()).toEqual(
      [childrenPage, firstSidebar, secondSidebar].sort(),
    );
    expect(sizes.slots[firstSidebar]).not.toBe(sizes.slots[secondSidebar]);
    expect(sizes.page).toBe(sizes.slots[childrenPage]);
    expect(rendered.filter((value) => value === "children page")).toHaveLength(1);
  });

  it("detects segment-cache route tree prefetch requests", () => {
    expect(
      isRouteTreePrefetchRequest(
        new Request("https://example.test/dashboard", {
          headers: {
            RSC: "1",
            "Next-Router-Prefetch": "1",
            "Next-Router-Segment-Prefetch": "/_tree",
          },
        }),
      ),
    ).toBe(true);
    expect(isRouteTreePrefetchRequest(new Request("https://example.test/dashboard"))).toBe(false);
  });

  // Mirrors the route-tree hint assertions in Next.js:
  // test/e2e/app-dir/segment-cache/prefetch-inlining/prefetch-inlining.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/segment-cache/prefetch-inlining/prefetch-inlining.test.ts
  it("emits deterministic inlining hints for static route trees", async () => {
    const data = await readTree(
      await routeTreeResponse(
        {
          layoutTreePositions: [0, 1],
          layouts: [smallModule, smallModule],
          page: smallModule,
          routeSegments: ["test-small-chain"],
        },
        { measuredSizes: measuredSizes([1, 1]) },
      ),
    );

    expect(renderInliningTree(data.tree)).toBe(
      [
        "inlined root",
        'inlined `-- "test-small-chain"',
        'outlined     `-- "__PAGE__" (+metadata)',
      ].join("\n"),
    );
  });

  it("breaks the inlining chain around large segments", async () => {
    const data = await readTree(
      await routeTreeResponse(
        {
          layoutTreePositions: [0, 1, 2, 3],
          layouts: [smallModule, smallModule, largeModule, smallModule],
          page: smallModule,
          routeSegments: ["test-restart", "large-middle", "after"],
        },
        { measuredSizes: measuredSizes([1, 1, 4096, 1]) },
      ),
    );

    expect(renderInliningTree(data.tree)).toBe(
      [
        "inlined root",
        'inlined `-- "test-restart"',
        'outlined     `-- "large-middle"',
        'inlined         `-- "after"',
        'outlined             `-- "__PAGE__" (+metadata)',
      ].join("\n"),
    );
  });

  it("treats an explicit null segment measurement as non-inlineable", async () => {
    const data = await readTree(
      await routeTreeResponse(
        {
          layoutTreePositions: [0, 1],
          layouts: [smallModule, smallModule],
          page: smallModule,
          routeSegments: ["unknown-child"],
        },
        { measuredSizes: measuredSizes([1, null]) },
      ),
    );

    const child = data.tree.slots?.children;
    expect(child).toBeDefined();
    expect((child!.prefetchHints & InlinedIntoChild) === 0).toBe(true);
  });

  it("outlines an oversized measured head on the root", async () => {
    const sizes = { ...measuredSizes([1], 1), head: 20_000 };
    const data = await readTree(
      await routeTreeResponse(
        {
          layoutTreePositions: [0],
          layouts: [smallModule],
          page: smallModule,
          routeSegments: [],
        },
        { measuredSizes: sizes },
      ),
    );

    expect(data.tree.prefetchHints & HeadOutlined).toBe(HeadOutlined);
    expect((data.tree.slots?.children?.prefetchHints ?? 0) & HeadInlinedIntoSelf).toBe(0);
  });

  it("uses configured prefetchInlining thresholds for route-tree hints", async () => {
    const data = await readTree(
      await routeTreeResponse(
        {
          layoutTreePositions: [0, 1],
          layouts: [smallModule, largeModule],
          page: smallModule,
          routeSegments: ["test-max-threshold"],
        },
        {
          measuredSizes: measuredSizes([1, 4096]),
          prefetchInlining: {
            maxBundleSize: Number.MAX_SAFE_INTEGER,
            maxSize: Number.MAX_SAFE_INTEGER,
          },
        },
      ),
    );

    expect(renderInliningTree(data.tree)).toBe(
      [
        "inlined root",
        'inlined `-- "test-max-threshold"',
        'outlined     `-- "__PAGE__" (+metadata)',
      ].join("\n"),
    );
  });

  it("does not execute user components while building route-tree hints", async () => {
    const data = await readTree(
      await routeTreeResponse(
        {
          layoutTreePositions: [0, 1],
          layouts: [smallModule, userComponentTrapModule],
          page: userComponentTrapModule,
          routeSegments: ["test-no-runtime-render"],
        },
        { measuredSizes: measuredSizes([1, 1]) },
      ),
    );

    expect(renderInliningTree(data.tree)).toBe(
      [
        "inlined root",
        'inlined `-- "test-no-runtime-render"',
        'outlined     `-- "__PAGE__" (+metadata)',
      ].join("\n"),
    );
  });

  it("orders the page segment before parallel slots", async () => {
    const data = await readTree(
      await routeTreeResponse(
        {
          layoutTreePositions: [0, 1],
          layouts: [smallModule, smallModule],
          page: smallModule,
          routeSegments: ["test-parallel"],
          slots: {
            sidebar: {
              name: "sidebar",
              page: smallModule,
              routeSegments: [],
            },
          },
        },
        { measuredSizes: measuredSizes([1, 1]) },
      ),
    );

    expect(renderInliningTree(data.tree)).toBe(
      [
        "inlined root",
        'inlined `-- "test-parallel"',
        'outlined     |-- "__PAGE__" (+metadata)',
        'inlined     `-- @sidebar/"(__SLOT__)"',
        'outlined         `-- "__PAGE__"',
      ].join("\n"),
    );
  });

  // Next.js's loader tree has no `(__SLOT__)` wrapper for a slot that renders
  // its default.js: prefetch-inlining.test.ts ("runtime parallel") expects
  // `@sidebar/"__DEFAULT__"` as the slot's own leaf.
  it("treats active parallel slot defaults as __DEFAULT__ leaves", async () => {
    const data = await readTree(
      await routeTreeResponse(
        {
          layoutTreePositions: [0, 1],
          layouts: [smallModule, smallModule],
          page: smallModule,
          routeSegments: ["test-parallel-default"],
          slots: {
            sidebar: {
              name: "sidebar",
              default: userComponentTrapModule,
              page: null,
              routeSegments: null,
            },
          },
        },
        { measuredSizes: measuredSizes([1, 1]) },
      ),
    );

    const sidebar = data.tree.slots?.children?.slots?.sidebar;
    expect(sidebar?.name).toBe("__DEFAULT__");
    expect(sidebar?.slots).toBeNull();
    // Head inlining targets a page bundle terminal only
    // (collect-segment-data.tsx: isBundleTerminal && isPageSegment).
    expect((sidebar?.prefetchHints ?? 0) & HeadInlinedIntoSelf).toBe(0);
  });

  it("leaves dynamic segment siblings unknown until segment-local metadata exists", async () => {
    const response = await routeTreeResponse(
      {
        layoutTreePositions: [0, 1],
        layouts: [smallModule, largeModule],
        page: smallModule,
        routeSegments: ["test-dynamic", "[slug]"],
      },
      { measuredSizes: measuredSizes([1, 4096]) },
    );
    const data = await readTree(response);

    const dynamicSegment = data.tree.slots?.children?.slots?.children;
    expect(dynamicSegment?.name).toBe("slug");
    expect(dynamicSegment?.param).toEqual({ key: null, siblings: null, type: "d" });
    expect((dynamicSegment?.prefetchHints ?? 0) & ParentInlinedIntoSelf).toBe(0);
    expect(response.headers.get("x-nextjs-postponed")).toBe("2");
  });

  it("includes route-tree identity accepted by the segment-cache client", async () => {
    const response = await routeTreeResponse(
      {
        layoutTreePositions: [0],
        layouts: [smallModule],
        page: smallModule,
        routeSegments: [],
      },
      { buildId: "build-route-tree", deploymentId: "deployment-route-tree" },
    );
    const data = await readTree(response);

    expect(data.buildId).toBe("build-route-tree");
    expect(data.staleTime).toBe(-1);
    expect(response.headers.get("x-nextjs-deployment-id")).toBe("deployment-route-tree");
    expect(response.headers.get("x-nextjs-deployment-id") ?? data.buildId).toBe(
      "deployment-route-tree",
    );
  });
});

describe("describeAppRouteSegmentKeys", () => {
  // The keys `/_tree` names are the ones segment prefetches ask for, as
  // Next.js's client builds them from the tree (segment-cache/cache-key.ts):
  // a key outside this set is a 404, one inside it is always served. A route
  // group's name isn't simple, so its key part is `!` + base64url.
  it("lists every node of the route's tree as Next.js's segment prefetch keys", () => {
    const keys = describeAppRouteSegmentKeys({
      layoutTreePositions: [0, 2],
      layouts: [smallModule, smallModule],
      page: smallModule,
      pattern: "/blog/:slug",
      routeSegments: ["(site)", "blog", ":slug"],
      slots: {
        modal: { name: "modal", page: smallModule, layoutIndex: 0, routeSegments: ["photo"] },
        sidebar: { name: "sidebar", default: smallModule, layoutIndex: 1 },
      },
    });

    expect([...keys.headers].sort()).toEqual(
      [
        "/_head",
        "/_index",
        "/!KHNpdGUp",
        "/!KHNpdGUp/blog",
        "/!KHNpdGUp/blog/$d$slug",
        "/!KHNpdGUp/blog/$d$slug/__PAGE__",
        "/@modal/!KF9fU0xPVF9fKQ",
        "/@modal/!KF9fU0xPVF9fKQ/photo",
        "/@modal/!KF9fU0xPVF9fKQ/photo/__PAGE__",
        "/!KHNpdGUp/blog/@sidebar/__DEFAULT__",
      ].sort(),
    );
    expect(keys.page).toBe("/!KHNpdGUp/blog/$d$slug/__PAGE__");
    expect(keys.byTreePosition.get(0)).toBe("/_index");
    expect(keys.byTreePosition.get(3)).toBe("/!KHNpdGUp/blog/$d$slug");
    expect(keys.bySlotId.get(AppElementsWire.encodeSlotId("modal", "/"))).toBe(
      "/@modal/!KF9fU0xPVF9fKQ/photo/__PAGE__",
    );
    expect(keys.bySlotId.get(AppElementsWire.encodeSlotId("sidebar", "/(site)/blog"))).toBe(
      "/!KHNpdGUp/blog/@sidebar/__DEFAULT__",
    );
  });
});

describe("route tree prefetch skeleton", () => {
  it("keeps row 0 the tree's JSON line and sends the stored skeleton after it", async () => {
    const skeleton = new TextEncoder().encode('0:{"rsc":{}}\n').buffer as ArrayBuffer;
    const route: AppRouteTreePrefetchRoute = {
      layoutTreePositions: [0],
      layouts: [smallModule],
      page: smallModule,
      routeSegments: ["products"],
    };
    const text = await (await createRouteTreePrefetchResponse(route, { skeleton })).text();
    const newline = text.indexOf("\n");
    expect(JSON.parse(text.slice(text.indexOf(":") + 1, newline)).tree.slots).toHaveProperty(
      "children",
    );
    expect(text.slice(newline + 1)).toBe('0:{"rsc":{}}\n');

    const without = await (await createRouteTreePrefetchResponse(route)).text();
    expect(without.indexOf("\n")).toBe(without.length - 1);
  });
});

// Next.js derives a segment's own hints from its layout, else its page
// (create-transport-tree-from-loader-tree.ts computeSegmentPrefetchHints,
// v16.4.6), and a prefetch-disabled segment is a pass-through of the inlining
// chain (collect-segment-data.tsx:579-800).
describe("route tree segment config hints", () => {
  const passthroughRoute: AppRouteTreePrefetchRoute = {
    layoutTreePositions: [0, 1, 2],
    layouts: [
      smallModule,
      { default() {}, instant: false, prefetch: "force-disabled" },
      smallModule,
    ],
    page: smallModule,
    routeSegments: ["test-instant-false-passthrough", "inner"],
  };

  // prefetch-inlining.test.ts "instant false passthrough".
  it("inlines static parents through a prefetch-disabled layout", async () => {
    const tree = await createRouteTreePrefetch(passthroughRoute, {
      measuredSizes: measuredSizes([1, 1, 1]),
    });
    expect(renderInliningTree(tree)).toBe(
      [
        "inlined root",
        'dynamic `-- "test-instant-false-passthrough"',
        'inlined     `-- "inner"',
        'outlined         `-- "__PAGE__" (+metadata)',
      ].join("\n"),
    );
  });

  it("propagates SubtreeHasInstantFalse to every ancestor only", async () => {
    const tree = await createRouteTreePrefetch(passthroughRoute, {
      measuredSizes: measuredSizes([1, 1, 1]),
    });
    const layout = tree.slots!.children;
    const inner = layout.slots!.children;
    expect(tree.prefetchHints & PREFETCH_HINT_SUBTREE_HAS_INSTANT_FALSE).not.toBe(0);
    expect(layout.prefetchHints & PREFETCH_HINT_SUBTREE_HAS_INSTANT_FALSE).not.toBe(0);
    expect(inner.prefetchHints & PREFETCH_HINT_SUBTREE_HAS_INSTANT_FALSE).toBe(0);
    // `instant = false` alone doesn't disable prefetching.
    const instantOnly = await createRouteTreePrefetch(
      {
        ...passthroughRoute,
        layouts: [smallModule, { default() {}, instant: false }, smallModule],
      },
      { measuredSizes: measuredSizes([1, 1, 1]) },
    );
    expect(instantOnly.slots!.children.prefetchHints & PREFETCH_HINT_PREFETCH_DISABLED).toBe(0);
  });

  it("reads a page's config for the page segment", async () => {
    const tree = await createRouteTreePrefetch({
      layoutTreePositions: [0],
      layouts: [smallModule],
      page: { default() {}, prefetch: "force-disabled" },
      routeSegments: [],
    });
    expect(tree.slots!.children.prefetchHints & PREFETCH_HINT_PREFETCH_DISABLED).not.toBe(0);
    expect(tree.prefetchHints & PREFETCH_HINT_PREFETCH_DISABLED).toBe(0);
  });
});

// getMissingPrefetchHintPolicy (create-transport-tree-from-loader-tree.ts:28-46,
// v16.4.6): with no build tree for a route, Cache Components disables
// prefetching of every segment, and without it no inlining bit is set.
describe("route tree without a build tree", () => {
  const route: AppRouteTreePrefetchRoute = {
    layoutTreePositions: [0, 1],
    layouts: [smallModule, smallModule],
    page: smallModule,
    pattern: "/no-build-tree",
    routeSegments: ["no-build-tree"],
  };
  const every = (node: TreePrefetch, test: (hints: number) => boolean): boolean =>
    test(node.prefetchHints) &&
    Object.values(node.slots ?? {}).every((child) => every(child, test));

  afterEach(() => configureRouteTreePrefetch(null));

  it("disables every segment under Cache Components", async () => {
    configureRouteTreePrefetch({
      cacheComponents: true,
      prefetchInlining: { maxBundleSize: 10240, maxSize: 2048 },
    });
    const tree = await createRouteTreePrefetch(route);
    expect(every(tree, (hints) => (hints & PREFETCH_HINT_PREFETCH_DISABLED) !== 0)).toBe(true);
  });

  it("sets no inlining or disable bit without Cache Components", async () => {
    configureRouteTreePrefetch({
      cacheComponents: false,
      prefetchInlining: { maxBundleSize: 10240, maxSize: 2048 },
    });
    const tree = await createRouteTreePrefetch(route);
    expect(every(tree, (hints) => hints === 0)).toBe(true);
  });

  it("disables nothing with inlining off", async () => {
    configureRouteTreePrefetch({ cacheComponents: true, prefetchInlining: false });
    const tree = await createRouteTreePrefetch(route);
    expect(every(tree, (hints) => (hints & PREFETCH_HINT_PREFETCH_DISABLED) === 0)).toBe(true);
  });

  it("serves the build's tree for the route's pattern before any policy", async () => {
    configureRouteTreePrefetch({
      cacheComponents: true,
      prefetchInlining: { maxBundleSize: 10240, maxSize: 2048 },
    });
    const precomputed: TreePrefetch = { name: "", param: null, prefetchHints: 0, slots: null };
    const previous = globalThis.__VINEXT_PREFETCH_HINTS__;
    globalThis.__VINEXT_PREFETCH_HINTS__ = { "/no-build-tree": precomputed };
    try {
      expect(await createRouteTreePrefetch(route)).toEqual(precomputed);
    } finally {
      globalThis.__VINEXT_PREFETCH_HINTS__ = previous;
    }
  });
});

describe("createRouteTreePrefetchFromSegmentSizes", () => {
  const route: AppRouteTreePrefetchRoute = {
    layoutTreePositions: [0, 1, 2],
    layouts: [smallModule, smallModule, smallModule],
    page: smallModule,
    routeSegments: ["test-restart", "[slug]"],
  };
  const inlining = { maxBundleSize: 10240, maxSize: 2048 };

  it("computes the hints from each segment's response size by its request header", async () => {
    const tree = await createRouteTreePrefetchFromSegmentSizes(
      route,
      new Map([
        ["/_head", 1],
        ["/_index", 1],
        ["/test-restart", 4096],
        ["/test-restart/$d$slug", 1],
        ["/test-restart/$d$slug/__PAGE__", 1],
      ]),
      { prefetchInlining: inlining },
    );
    expect(renderInliningTree(tree)).toBe(
      [
        "inlined root",
        'outlined `-- "test-restart"',
        'inlined     `-- "slug"',
        'outlined         `-- "__PAGE__" (+metadata)',
      ].join("\n"),
    );
  });

  it("never inlines a segment without a size, and outlines a head without one", async () => {
    const tree = await createRouteTreePrefetchFromSegmentSizes(route, new Map(), {
      prefetchInlining: inlining,
    });
    expect(tree.prefetchHints & HeadOutlined).toBe(HeadOutlined);
    expect(renderInliningTree(tree)).not.toContain("inlined");
  });

  it("sets no inlining bit with inlining off", async () => {
    const tree = await createRouteTreePrefetchFromSegmentSizes(route, new Map([["/_index", 1]]), {
      prefetchInlining: false,
    });
    expect(tree.prefetchHints).toBe(0);
  });
});

describe("describeAppRouteSegmentBundles", () => {
  const leaf = (name: string, prefetchHints: number): TreePrefetch => ({
    name,
    param: null,
    prefetchHints,
    slots: null,
  });
  const node = (name: string, prefetchHints: number, child: TreePrefetch): TreePrefetch => ({
    name,
    param: null,
    prefetchHints,
    slots: { children: child },
  });

  it("puts an inlined chain in the response of the segment that ends it", () => {
    const tree = node(
      "",
      InlinedIntoChild,
      node("a", ParentInlinedIntoSelf | InlinedIntoChild, leaf("__PAGE__", ParentInlinedIntoSelf)),
    );
    const { bundleOf, responses } = describeAppRouteSegmentBundles(tree, {
      prefetchInlining: { maxBundleSize: 10240, maxSize: 2048 },
    });
    expect([...responses]).toEqual(["/a/__PAGE__"]);
    expect(bundleOf.get("/_index")).toBe("/a/__PAGE__");
    expect(bundleOf.get("/a")).toBe("/a/__PAGE__");
  });

  it("gives a disabled segment no data and passes the chain through it", () => {
    const tree = node(
      "",
      InlinedIntoChild,
      node(
        "a",
        ParentInlinedIntoSelf | InlinedIntoChild | PREFETCH_HINT_PREFETCH_DISABLED,
        leaf("__PAGE__", ParentInlinedIntoSelf),
      ),
    );
    const { bundleOf, responses } = describeAppRouteSegmentBundles(tree, {
      prefetchInlining: { maxBundleSize: 10240, maxSize: 2048 },
    });
    expect([...responses]).toEqual(["/a/__PAGE__"]);
    expect(bundleOf.get("/a")).toBeNull();
    expect(bundleOf.get("/_index")).toBe("/a/__PAGE__");
  });

  it("ignores the inlining bits with inlining off", () => {
    const tree = node("", InlinedIntoChild, leaf("__PAGE__", ParentInlinedIntoSelf));
    const { bundleOf } = describeAppRouteSegmentBundles(tree, { prefetchInlining: false });
    expect(bundleOf.get("/_index")).toBe("/_index");
    expect(bundleOf.get("/__PAGE__")).toBe("/__PAGE__");
  });

  it("leaves each segment of a chain no descendant ended a response of its own", () => {
    const tree = node("", InlinedIntoChild, leaf("__PAGE__", 0));
    const { bundleOf } = describeAppRouteSegmentBundles(tree, {
      prefetchInlining: { maxBundleSize: 10240, maxSize: 2048 },
    });
    expect(bundleOf.get("/_index")).toBe("/_index");
  });
});

describe("recordBuildPrefetchHints", () => {
  it("keeps the first measurement for a pattern", async () => {
    const tree: TreePrefetch = { name: "", param: null, prefetchHints: 0, slots: null };
    const second = vi.fn(async () => null);
    await expect(recordBuildPrefetchHints("/record-first", async () => tree)).resolves.toBe(tree);
    await expect(recordBuildPrefetchHints("/record-first", second)).resolves.toBe(tree);
    expect(second).not.toHaveBeenCalled();
    await expect(readBuildPrefetchHints("/record-first")).resolves.toBe(tree);
    expect(readBuildPrefetchHints("/record-none")).toBeUndefined();
  });

  it("records no tree when the measurement fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        recordBuildPrefetchHints("/record-error", async () => {
          throw new Error("boom");
        }),
      ).resolves.toBeNull();
    } finally {
      error.mockRestore();
    }
  });
});
