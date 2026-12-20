import { describe, expect, it } from "vite-plus/test";
import {
  createRouteTreePrefetchResponse,
  isRouteTreePrefetchRequest,
  type AppRouteTreePrefetchRoute,
  type TreePrefetch,
} from "../packages/vinext/src/server/app-route-tree-prefetch.js";

const ParentInlinedIntoSelf = 0b100000;
const InlinedIntoChild = 0b1000000;
const HeadInlinedIntoSelf = 0b10000000;
const HeadOutlined = 0b100000000;
const PrefetchDisabled = 0b10000000000;
const SubtreeHasPartialPrefetching = 0b10;

type RootTreePrefetch = {
  buildId?: string;
  staleTime: number;
  tree: TreePrefetch;
};

const smallModule = { default() {} };
const prefetchDisabledModule = { default() {}, prefetch: "force-disabled" };
const largeModule = {
  prefetchSize: "large",
};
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
  const prefetchDisabled = (node.prefetchHints & PrefetchDisabled) !== 0;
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
      await routeTreeResponse({
        layoutTreePositions: [0, 1],
        layouts: [smallModule, smallModule],
        page: smallModule,
        routeSegments: ["test-small-chain"],
      }),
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
      await routeTreeResponse({
        layoutTreePositions: [0, 1, 2, 3],
        layouts: [smallModule, smallModule, largeModule, smallModule],
        page: smallModule,
        routeSegments: ["test-restart", "large-middle", "after"],
      }),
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

  // Ported from Next.js: "instant false passthrough: static parents inline
  // through dynamic layout to static child" in
  // test/e2e/app-dir/segment-cache/prefetch-inlining/prefetch-inlining.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/segment-cache/prefetch-inlining/prefetch-inlining.test.ts
  it("marks a force-disabled layout and inlines its parent through it", async () => {
    const data = await readTree(
      await routeTreeResponse({
        layoutTreePositions: [0, 1, 2],
        layouts: [smallModule, prefetchDisabledModule, smallModule],
        page: smallModule,
        routeSegments: ["test-instant-false-passthrough", "inner"],
      }),
    );

    expect(renderInliningTree(data.tree)).toBe(
      [
        "inlined root",
        'dynamic `-- "test-instant-false-passthrough"',
        'inlined     `-- "inner"',
        'outlined         `-- "__PAGE__" (+metadata)',
      ].join("\n"),
    );
    // The disabled segment passes the root's data through to its child.
    const disabled = data.tree.slots?.children;
    expect(disabled?.prefetchHints).toBe(
      PrefetchDisabled | InlinedIntoChild | ParentInlinedIntoSelf,
    );
    // Only the segment that opts out is disabled; descendants prefetch.
    expect((disabled?.slots?.children?.prefetchHints ?? 0) & PrefetchDisabled).toBe(0);
    expect(data.tree.prefetchHints & HeadOutlined).toBe(0);
  });

  it("outlines the parent and the head when a force-disabled page ends the chain", async () => {
    const route: AppRouteTreePrefetchRoute = {
      layoutTreePositions: [0],
      layouts: [smallModule],
      page: prefetchDisabledModule,
      routeSegments: [],
    };
    const data = await readTree(
      await routeTreeResponse(route, {
        prefetchInlining: { maxBundleSize: 10240, maxSize: 2048 },
      }),
    );

    expect(renderInliningTree(data.tree)).toBe(
      ["outlined root", 'dynamic `-- "__PAGE__"'].join("\n"),
    );
    expect(data.tree.slots?.children?.prefetchHints).toBe(PrefetchDisabled);
    expect(data.tree.prefetchHints & HeadOutlined).toBe(HeadOutlined);

    // Without prefetch inlining, Next.js emits no head hints, but the
    // segment's own PrefetchDisabled hint stays.
    const withoutInlining = await readTree(await routeTreeResponse(route));
    expect(withoutInlining.tree.prefetchHints & HeadOutlined).toBe(0);
    expect(withoutInlining.tree.slots?.children?.prefetchHints).toBe(PrefetchDisabled);
  });

  // Next.js reads prefetch config from a segment's layout or page only
  // (computeSegmentPrefetchHints), never from a parallel route's default.
  it("ignores prefetch in a default rendered in place of a page", async () => {
    const slotDefault = await readTree(
      await routeTreeResponse({
        layoutTreePositions: [0],
        layouts: [smallModule],
        page: smallModule,
        routeSegments: [],
        slots: {
          modal: { default: prefetchDisabledModule, name: "modal", page: null },
        },
      }),
    );
    const slotPage = slotDefault.tree.slots?.modal?.slots?.children;
    expect(slotPage?.name).toBe("__PAGE__");
    expect(slotPage!.prefetchHints & PrefetchDisabled).toBe(0);

    // A slot sub-route whose children render the parent's default.
    const childrenDefault = await readTree(
      await routeTreeResponse({
        childrenSlot: { state: "default" },
        layoutTreePositions: [0],
        layouts: [smallModule],
        page: prefetchDisabledModule,
        routeSegments: ["members"],
      }),
    );
    const childrenPage = childrenDefault.tree.slots?.children?.slots?.children;
    expect(childrenPage?.name).toBe("__PAGE__");
    expect(childrenPage!.prefetchHints & PrefetchDisabled).toBe(0);

    // A slot's own page still sets the hint.
    const ownPage = await readTree(
      await routeTreeResponse({
        layoutTreePositions: [0],
        layouts: [smallModule],
        page: smallModule,
        routeSegments: [],
        slots: {
          modal: { default: smallModule, name: "modal", page: prefetchDisabledModule },
        },
      }),
    );
    expect(ownPage.tree.slots?.modal?.slots?.children?.prefetchHints ?? 0).toBe(PrefetchDisabled);
  });

  // `@modal/(g)/layout.tsx` with `prefetch = "force-disabled"` above the
  // slot's root page `@modal/(g)/page.tsx`: the slot's routeSegments are `[]`,
  // but the group is a loader-tree segment, and its layout sits at position 1.
  it("marks a force-disabled route group layout above a slot's root page", async () => {
    const data = await readTree(
      await routeTreeResponse({
        layoutTreePositions: [0],
        layouts: [smallModule],
        page: smallModule,
        routeSegments: [],
        slots: {
          modal: {
            configLayouts: [prefetchDisabledModule],
            configLayoutTreePositions: [1],
            name: "modal",
            page: smallModule,
            pageDirectorySegments: ["(g)"],
            routeSegments: [],
          },
        },
      }),
    );

    const group = data.tree.slots?.modal?.slots?.children;
    expect(group?.name).toBe("(g)");
    expect(group!.prefetchHints & PrefetchDisabled).toBe(PrefetchDisabled);
    const page = group?.slots?.children;
    expect(page?.name).toBe("__PAGE__");
    expect(page!.prefetchHints & PrefetchDisabled).toBe(0);
  });

  // An unmatched slot is Next.js's lone `__DEFAULT__` node, without the
  // slot's layout, so a force-disabled `@modal/layout.tsx` sets no hint there.
  it("ignores a slot layout's prefetch while the slot shows its default", async () => {
    const route = (page: unknown): AppRouteTreePrefetchRoute => ({
      layoutTreePositions: [0],
      layouts: [smallModule],
      page: smallModule,
      routeSegments: [],
      slots: {
        modal: { default: smallModule, layout: prefetchDisabledModule, name: "modal", page },
      },
    });

    const unmatched = await readTree(await routeTreeResponse(route(null)));
    expect((unmatched.tree.slots?.modal?.prefetchHints ?? 0) & PrefetchDisabled).toBe(0);

    const matched = await readTree(await routeTreeResponse(route(smallModule)));
    expect((matched.tree.slots?.modal?.prefetchHints ?? 0) & PrefetchDisabled).toBe(
      PrefetchDisabled,
    );
  });

  // Next.js inlines the head only into a `__PAGE__` segment
  // (collectPrefetchHintsImpl); a default is a `__DEFAULT__` segment, so with
  // the page disabled no static response can carry the head.
  it("outlines the head when the page is disabled and a slot shows its default", async () => {
    const inlining = { prefetchInlining: { maxBundleSize: 10240, maxSize: 2048 } };
    const slotDefault = await readTree(
      await routeTreeResponse(
        {
          layoutTreePositions: [0],
          layouts: [smallModule],
          page: prefetchDisabledModule,
          routeSegments: [],
          slots: { modal: { default: smallModule, name: "modal", page: null } },
        },
        inlining,
      ),
    );
    const defaultLeaf = slotDefault.tree.slots?.modal?.slots?.children;
    expect(defaultLeaf?.name).toBe("__PAGE__");
    expect((defaultLeaf?.prefetchHints ?? 0) & HeadInlinedIntoSelf).toBe(0);
    expect(slotDefault.tree.prefetchHints & HeadOutlined).toBe(HeadOutlined);

    // A slot sub-route whose children render the parent's default, beside a
    // disabled slot page.
    const childrenDefault = await readTree(
      await routeTreeResponse(
        {
          childrenSlot: { state: "default" },
          layoutTreePositions: [0],
          layouts: [smallModule],
          page: smallModule,
          routeSegments: [],
          slots: { team: { default: smallModule, name: "team", page: prefetchDisabledModule } },
        },
        inlining,
      ),
    );
    const childrenLeaf = childrenDefault.tree.slots?.children;
    expect((childrenLeaf?.prefetchHints ?? 0) & HeadInlinedIntoSelf).toBe(0);
    expect(childrenDefault.tree.prefetchHints & HeadOutlined).toBe(HeadOutlined);

    // A layout-only slot owner with no children default or catch-all: its
    // unmatched children leaf has no page module at all.
    const childrenUnmatched = await readTree(
      await routeTreeResponse(
        {
          childrenSlot: { state: "unmatched" },
          layoutTreePositions: [0],
          layouts: [smallModule],
          page: null,
          routeSegments: [],
          slots: { team: { name: "team", page: prefetchDisabledModule } },
        },
        inlining,
      ),
    );
    const unmatchedLeaf = childrenUnmatched.tree.slots?.children;
    expect((unmatchedLeaf?.prefetchHints ?? 0) & HeadInlinedIntoSelf).toBe(0);
    expect(childrenUnmatched.tree.prefetchHints & HeadOutlined).toBe(HeadOutlined);

    // A standalone layout-only slot owner: no page and no childrenSlot.
    const layoutOnly = await readTree(
      await routeTreeResponse(
        {
          layoutTreePositions: [0],
          layouts: [smallModule],
          page: null,
          routeSegments: [],
          slots: { team: { name: "team", page: prefetchDisabledModule } },
        },
        inlining,
      ),
    );
    const layoutOnlyLeaf = layoutOnly.tree.slots?.children;
    expect((layoutOnlyLeaf?.prefetchHints ?? 0) & HeadInlinedIntoSelf).toBe(0);
    expect(layoutOnly.tree.prefetchHints & HeadOutlined).toBe(HeadOutlined);
  });

  // Ported from Next.js: computeSegmentPrefetchHints and propagateSubtreeBits
  // (create-transport-tree-from-loader-tree.ts, shared/lib/app-router-types.ts):
  // "partial" sets SubtreeHasPartialPrefetching on its segment and every
  // ancestor; "auto" sets nothing, and neither disables prefetching.
  it("marks partial prefetching up the tree and leaves inlining unchanged", async () => {
    const data = await readTree(
      await routeTreeResponse({
        layoutTreePositions: [0, 1],
        layouts: [smallModule, { default() {}, prefetch: "partial" }],
        page: { default() {}, prefetch: "auto" },
        routeSegments: ["test-small-chain"],
      }),
    );

    expect(renderInliningTree(data.tree)).toBe(
      [
        "inlined root",
        'inlined `-- "test-small-chain"',
        'outlined     `-- "__PAGE__" (+metadata)',
      ].join("\n"),
    );
    const partial = data.tree.slots?.children;
    const page = partial?.slots?.children;
    expect(data.tree.prefetchHints & SubtreeHasPartialPrefetching).toBe(
      SubtreeHasPartialPrefetching,
    );
    expect((partial?.prefetchHints ?? 0) & SubtreeHasPartialPrefetching).toBe(
      SubtreeHasPartialPrefetching,
    );
    expect((page?.prefetchHints ?? 0) & (SubtreeHasPartialPrefetching | PrefetchDisabled)).toBe(0);
  });

  // `app/dashboard/@panel/page.tsx` under only `app/layout.tsx`: the slot's
  // nearest layout is the root, but Next's loader tree nests it at
  // `dashboard`, so the partial bit reaches both ancestors.
  it("hangs a slot from its owner segment, not its nearest layout", async () => {
    const data = await readTree(
      await routeTreeResponse({
        layoutTreePositions: [0],
        layouts: [smallModule],
        page: smallModule,
        routeSegments: ["dashboard"],
        slots: {
          panel: {
            layoutIndex: 0,
            name: "panel",
            ownerTreePosition: 1,
            page: { default() {}, prefetch: "partial" },
          },
        },
      }),
    );

    const dashboard = data.tree.slots?.children;
    expect(dashboard?.name).toBe("dashboard");
    expect(dashboard?.slots?.panel).toBeDefined();
    expect(data.tree.slots?.panel).toBeUndefined();
    expect((dashboard?.prefetchHints ?? 0) & SubtreeHasPartialPrefetching).toBe(
      SubtreeHasPartialPrefetching,
    );
    expect(data.tree.prefetchHints & SubtreeHasPartialPrefetching).toBe(
      SubtreeHasPartialPrefetching,
    );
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
      await routeTreeResponse({
        layoutTreePositions: [0, 1],
        layouts: [smallModule, userComponentTrapModule],
        page: userComponentTrapModule,
        routeSegments: ["test-no-runtime-render"],
      }),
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
      await routeTreeResponse({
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
      }),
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

  it("treats active parallel slot defaults as slot page leaves", async () => {
    const data = await readTree(
      await routeTreeResponse({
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
      }),
    );

    expect(data.tree.slots?.children?.slots?.sidebar?.slots?.children?.name).toBe("__PAGE__");
  });

  it("leaves dynamic segment siblings unknown until segment-local metadata exists", async () => {
    const response = await routeTreeResponse({
      layoutTreePositions: [0, 1],
      layouts: [smallModule, largeModule],
      page: smallModule,
      routeSegments: ["test-dynamic", "[slug]"],
    });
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
