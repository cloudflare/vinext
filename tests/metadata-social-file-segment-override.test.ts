import { describe, expect, it, vi } from "vite-plus/test";
import {
  resolveActiveParallelRouteHeadInputs,
  resolveAppPageHead,
} from "../packages/vinext/src/server/app-page-head.js";
import { resolveHttpAccessFallbackMetadata } from "../packages/vinext/src/server/app-page-http-access-fallback-metadata.js";
import { applyFileBasedMetadata } from "../packages/vinext/src/server/file-based-metadata.js";
import type { MetadataFileRoute } from "../packages/vinext/src/server/metadata-routes.js";
import { renderMetadataToHtml } from "../packages/vinext/src/shims/metadata.js";

function rootOpenGraphFile(): MetadataFileRoute {
  return {
    type: "opengraph-image",
    isDynamic: false,
    filePath: "/app/opengraph-image.png",
    routePrefix: "",
    routeSegments: [],
    servedUrl: "/opengraph-image.png",
    contentType: "image/png",
    headData: { kind: "openGraph", href: "/opengraph-image.png" },
  };
}

// Next.js 16 resolve-metadata.js: each segment runs mergeMetadata (where
// `openGraph` replaces the whole resolved object via resolveOpenGraph) and then
// mergeStaticMetadata for that segment's own files. A root opengraph-image is
// therefore overridden by any deeper segment that sets `openGraph`.
describe("root opengraph-image vs deeper segments' openGraph", () => {
  it("case 1: an intermediate layout's openGraph.images wins over the root file", async () => {
    const result = await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [
        { metadata: {} }, // app/layout
        { metadata: { openGraph: { images: ["https://example.com/x.png"] } } }, // app/a/layout
      ],
      layoutTreePositions: [0, 1],
      metadataRoutes: [rootOpenGraphFile()],
      pageModule: { metadata: { title: "b" } }, // app/a/b/page, no openGraph
      params: {},
      pathname: "/a/b",
      routePath: "/a/b",
      routeSegments: ["a", "b"],
    });
    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).toContain('<meta property="og:image" content="https://example.com/x.png">');
    expect(html).not.toContain("opengraph-image.png");
  });

  it("case 2: a page's openGraph without images drops the root file image", async () => {
    const result = await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions: [0],
      metadataRoutes: [rootOpenGraphFile()],
      pageModule: { metadata: { openGraph: { title: "x" } } }, // app/a/page
      params: {},
      pathname: "/a",
      routePath: "/a",
      routeSegments: ["a"],
    });
    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).toContain('<meta property="og:title" content="x">');
    expect(html).not.toContain("og:image");
  });

  it("the not-found head: an intermediate layout's openGraph.images wins over the root file", async () => {
    const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: { metadata: { title: "Not found" } }, // app/a/not-found
      boundaryParams: {},
      boundaryRouteSegments: ["a"],
      errorConvention: "not-found",
      layoutModules: [
        { metadata: {} }, // app/layout
        { metadata: { openGraph: { images: ["https://example.com/x.png"] } } }, // app/a/layout
      ],
      layoutTreePositions: [0, 1],
      metadataRoutes: [rootOpenGraphFile()],
      params: {},
      routePath: "/a/missing",
      routeSegments: ["a", "missing"],
    });
    const html = renderMetadataToHtml(metadata as never);
    expect(html).toContain('<meta property="og:image" content="https://example.com/x.png">');
    expect(html).not.toContain("opengraph-image.png");
  });
});

function openGraphFile(routeSegments: string[], servedUrl: string): MetadataFileRoute {
  return {
    type: "opengraph-image",
    isDynamic: false,
    filePath: `/app/${routeSegments.join("/")}/opengraph-image.png`,
    routePrefix: "",
    routeSegments,
    servedUrl,
    contentType: "image/png",
    headData: { kind: "openGraph", href: servedUrl },
  };
}

// A slot is walked after `children`, and each of its directories is its own
// loader-tree segment, so its files merge in that order too.
describe("slot opengraph-image files in loader-tree order", () => {
  it("a nested slot layout's openGraph.images wins over the slot root's file", async () => {
    const routeSegments = ["photo"];
    const layoutTreePositions = [0];
    const parallelRoutes = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params: {},
      routeSegments,
      slots: {
        modal: {
          // app/@modal/photo/layout
          configLayouts: [{ metadata: { openGraph: { images: ["https://example.com/x.png"] } } }],
          configLayoutTreePositions: [1],
          layoutIndex: 0,
          page: { metadata: { title: "Photo" } }, // app/@modal/photo/page
          routeSegments: ["photo"],
        },
      },
    }).map((input) => input.head);

    const result = await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions,
      metadataRoutes: [openGraphFile(["@modal"], "/modal-og.png")],
      pageModule: { metadata: {} }, // app/photo/page
      parallelRoutes,
      params: {},
      pathname: "/photo",
      routePath: "/photo",
      routeSegments,
    });

    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).toContain('<meta property="og:image" content="https://example.com/x.png">');
    expect(html).not.toContain("modal-og.png");
  });

  it("a slot's file merges after a deeper children file and the slot page's openGraph", async () => {
    const routeSegments = ["a", "b"];
    const layoutTreePositions = [0];
    const parallelRoutes = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params: {},
      routeSegments,
      slots: {
        modal: {
          layoutIndex: 0,
          page: { metadata: { openGraph: { title: "Modal" } } }, // app/@modal/page
          routeSegments: [],
        },
      },
    }).map((input) => input.head);

    const result = await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions,
      metadataRoutes: [
        openGraphFile(["a", "b"], "/a/b/opengraph-image.png"),
        openGraphFile(["@modal"], "/modal-og.png"),
      ],
      pageModule: { metadata: {} }, // app/a/b/page
      parallelRoutes,
      params: {},
      pathname: "/a/b",
      routePath: "/a/b",
      routeSegments,
    });

    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).toContain('<meta property="og:title" content="Modal">');
    expect(html).toContain(
      '<meta property="og:image" content="http://localhost:3000/modal-og.png">',
    );
    expect(html).not.toContain("/a/b/opengraph-image.png");
  });

  // A slot page at its owner's URL reports no segments for the route group it
  // sits in, but the group is still a loader-tree segment below the slot's.
  it("a slot page in a route group replaces the slot root's file", async () => {
    const routeSegments: string[] = [];
    const layoutTreePositions = [0];
    const parallelRoutes = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params: {},
      routeSegments,
      slots: {
        modal: {
          layoutIndex: 0,
          page: { metadata: { openGraph: { title: "Modal" } } }, // app/@modal/(group)/page
          pageTreePosition: 1,
          routeSegments: [],
        },
      },
    }).map((input) => input.head);

    const result = await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions,
      metadataRoutes: [openGraphFile(["@modal"], "/modal-og.png")],
      pageModule: { metadata: {} }, // app/page
      parallelRoutes,
      params: {},
      pathname: "/",
      routePath: "/",
      routeSegments,
    });

    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).toContain('<meta property="og:title" content="Modal">');
    expect(html).not.toContain("og:image");
  });

  it("the not-found head: a nested slot layout's openGraph.images wins over the slot root's file", async () => {
    const routeSegments = ["photo"];
    const layoutTreePositions = [0];
    const parallelBranches = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params: {},
      routeSegments,
      slots: {
        modal: {
          // app/@modal/photo/layout
          configLayouts: [{ metadata: { openGraph: { images: ["https://example.com/x.png"] } } }],
          configLayoutTreePositions: [1],
          layoutIndex: 0,
          page: { metadata: { title: "Photo" } }, // app/@modal/photo/page
          routeSegments: ["photo"],
        },
      },
    });

    const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: { metadata: { title: "Not found" } }, // app/not-found
      boundaryParams: {},
      boundaryRouteSegments: [],
      errorConvention: "not-found",
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions,
      metadataRoutes: [openGraphFile(["@modal"], "/modal-og.png")],
      parallelBranches,
      params: {},
      pathname: "/photo",
      routePath: "/photo",
      routeSegments,
    });

    const html = renderMetadataToHtml(metadata as never);
    expect(html).toContain('<meta property="og:image" content="https://example.com/x.png">');
    expect(html).not.toContain("modal-og.png");
  });

  // The slot's not-found is a source at its own directory, so its `openGraph`
  // replaces a file of the slot's directory above it.
  it.each([
    // app/@modal/photo/not-found, at /photo
    { name: "a nested folder", routeSegments: ["photo"], slotRouteSegments: ["photo"] },
    // app/@modal/(group)/not-found beside app/@modal/(group)/page, at /
    { name: "a route group", routeSegments: [], slotRouteSegments: [] },
  ])(
    "the not-found head: a slot not-found in $name replaces the slot root's file",
    async ({ routeSegments, slotRouteSegments }) => {
      const layoutTreePositions = [0];
      const parallelBranches = resolveActiveParallelRouteHeadInputs({
        layoutTreePositions,
        params: {},
        routeSegments,
        slots: {
          modal: {
            layoutIndex: 0,
            notFound: { metadata: { openGraph: { title: "Modal missing" } } },
            notFoundTreePosition: 1,
            page: { metadata: { title: "Modal" } },
            pageTreePosition: 1,
            routeSegments: slotRouteSegments,
          },
        },
      });

      const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
        applyFileBasedMetadata,
        boundaryModule: { metadata: { title: "Not found" } }, // app/not-found
        boundaryParams: {},
        boundaryRouteSegments: [],
        errorConvention: "not-found",
        layoutModules: [{ metadata: {} }], // app/layout
        layoutTreePositions,
        metadataRoutes: [openGraphFile(["@modal"], "/modal-og.png")],
        parallelBranches,
        params: {},
        pathname: `/${routeSegments.join("/")}`,
        routePath: `/${routeSegments.join("/")}`,
        routeSegments,
      });

      const html = renderMetadataToHtml(metadata as never);
      expect(html).toContain('<meta property="og:title" content="Modal missing">');
      expect(html).not.toContain("og:image");
    },
  );

  // A slot's `@children` folder is its virtual `(__SLOT__)` segment in the
  // slot's routeSegments, but its files keep the folder's name.
  const slotChildrenFile = () =>
    openGraphFile(["@team", "members", "@children"], "/members/children-og.png");

  it("a file in a slot's @children folder merges after the page beside it", async () => {
    const routeSegments = ["members"];
    const layoutTreePositions = [0];
    const parallelRoutes = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params: {},
      routeSegments,
      slots: {
        team: {
          layoutIndex: 0,
          // app/@team/members/@children/page
          page: { metadata: { openGraph: { title: "Members" } } },
          pageDirectorySegments: ["members", "@children"],
          pageTreePosition: 2,
          routeSegments: ["members", "(__SLOT__)"],
        },
      },
    }).map((input) => input.head);

    const result = await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions,
      metadataRoutes: [slotChildrenFile()],
      pageModule: { metadata: {} }, // app/members/page
      parallelRoutes,
      params: {},
      pathname: "/members",
      routePath: "/members",
      routeSegments,
    });

    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).toContain('<meta property="og:title" content="Members">');
    expect(html).toContain(
      '<meta property="og:image" content="http://localhost:3000/members/children-og.png">',
    );
  });

  it("the not-found head: a file in a slot's @children folder merges after the not-found beside it", async () => {
    const routeSegments = ["members"];
    const layoutTreePositions = [0];
    const parallelBranches = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params: {},
      routeSegments,
      slots: {
        team: {
          layoutIndex: 0,
          // app/@team/members/@children/not-found
          notFound: { metadata: { openGraph: { title: "Members" } } },
          notFoundTreePosition: 2,
          page: { metadata: {} }, // app/@team/members/@children/page
          pageDirectorySegments: ["members", "@children"],
          pageTreePosition: 2,
          routeSegments: ["members", "(__SLOT__)"],
        },
      },
    });

    const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: { metadata: { title: "Not found" } }, // app/not-found
      boundaryParams: {},
      boundaryRouteSegments: [],
      errorConvention: "not-found",
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions,
      metadataRoutes: [slotChildrenFile()],
      parallelBranches,
      params: {},
      pathname: "/members",
      routePath: "/members",
      routeSegments,
    });

    const html = renderMetadataToHtml(metadata as never);
    expect(html).toContain('<meta property="og:title" content="Members">');
    expect(html).toContain(
      '<meta property="og:image" content="http://localhost:3000/members/children-og.png">',
    );
  });

  // A route group really named `(__SLOT__)` reports the same segment as an
  // `@children` folder, so the page's own folders place it.
  it("a file in a slot route group named (__SLOT__) merges after the page beside it", async () => {
    // The route's own page, app/foo/(__SLOT__)/page, puts the group on its branch.
    const routeSegments = ["foo", "(__SLOT__)"];
    const layoutTreePositions = [0];
    const parallelRoutes = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params: {},
      routeSegments,
      slots: {
        modal: {
          layoutIndex: 0,
          // app/@modal/foo/(__SLOT__)/page
          page: { metadata: { openGraph: { title: "Foo" } } },
          pageDirectorySegments: ["foo", "(__SLOT__)"],
          pageTreePosition: 2,
          routeSegments: ["foo", "(__SLOT__)"],
        },
      },
    }).map((input) => input.head);

    const result = await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions,
      metadataRoutes: [openGraphFile(["@modal", "foo", "(__SLOT__)"], "/foo/group-og.png")],
      pageModule: { metadata: {} }, // app/foo/(__SLOT__)/page
      parallelRoutes,
      params: {},
      pathname: "/foo",
      routePath: "/foo",
      routeSegments,
    });

    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).toContain('<meta property="og:title" content="Foo">');
    expect(html).toContain(
      '<meta property="og:image" content="http://localhost:3000/foo/group-og.png">',
    );
  });
});

// Next.js's collectMetadata pairs the segment holding the error convention
// with that segment's files (errorMetadataItem), and the fallback head appends
// it at the leaf, so those files merge again after it.
it("the not-found head: the root not-found merges the root file again after a nested layout's openGraph", async () => {
  const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
    applyFileBasedMetadata,
    boundaryModule: { metadata: { title: "Not found" } }, // app/not-found
    boundaryParams: {},
    boundaryRouteSegments: [],
    errorConvention: "not-found",
    layoutModules: [
      { metadata: {} }, // app/layout
      { metadata: { openGraph: { title: "A" } } }, // app/a/layout
    ],
    layoutTreePositions: [0, 1],
    metadataRoutes: [rootOpenGraphFile()],
    params: {},
    routePath: "/a/missing",
    routeSegments: ["a", "missing"],
  });

  const html = renderMetadataToHtml(metadata as never);
  expect(html).toContain('<meta property="og:title" content="A">');
  expect(html).toContain(
    '<meta property="og:image" content="http://localhost:3000/opengraph-image.png">',
  );
});

// Next.js's collectMetadata resolves every tree node's files down to the leaf
// before it appends the error convention, so a leaf file with no source of its
// own still runs, and rejects the head, though the not-found replaces it.
it("the not-found head: a leaf file without a source still runs and rejects the head", async () => {
  const error = new Error("leaf image metadata boom");
  const generateImageMetadata = vi.fn(() => {
    throw error;
  });

  await expect(
    resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: { metadata: { openGraph: { title: "Not found" } } }, // app/not-found
      boundaryParams: {},
      boundaryRouteSegments: [],
      errorConvention: "not-found",
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions: [0],
      metadataRoutes: [dynamicOpenGraphFile(["a", "b"], generateImageMetadata)],
      params: {},
      routePath: "/a/b",
      routeSegments: ["a", "b"],
    }),
  ).rejects.toBe(error);
  expect(generateImageMetadata).toHaveBeenCalledTimes(1);
});

// The same holds for an active slot's leaf: Next.js walks it though it has no
// source of its own.
it("the not-found head: a slot leaf file without a source still runs and rejects the head", async () => {
  const error = new Error("slot leaf image metadata boom");
  const generateImageMetadata = vi.fn(() => {
    throw error;
  });
  const routeSegments = ["photo"];
  const layoutTreePositions = [0];
  const parallelBranches = resolveActiveParallelRouteHeadInputs({
    layoutTreePositions,
    params: {},
    routeSegments,
    slots: {
      modal: {
        layoutIndex: 0,
        page: { metadata: {} }, // app/@modal/photo/page
        routeSegments: ["photo"],
      },
    },
  });

  await expect(
    resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: { metadata: { openGraph: { title: "Not found" } } }, // app/not-found
      boundaryParams: {},
      boundaryRouteSegments: [],
      errorConvention: "not-found",
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions,
      metadataRoutes: [dynamicOpenGraphFile(["@modal", "photo"], generateImageMetadata)],
      parallelBranches,
      params: {},
      routePath: "/photo",
      routeSegments,
    }),
  ).rejects.toBe(error);
  expect(generateImageMetadata).toHaveBeenCalledTimes(1);
});

// An unmatched slot renders its default as Next.js's `__DEFAULT__` segment,
// which carries none of the slot's files: its page's directory isn't walked.
it("the not-found head: a default slot's inactive page directory files don't run", async () => {
  const generateImageMetadata = vi.fn(() => {
    throw new Error("inactive slot image metadata boom");
  });
  const routeSegments = ["photo"];
  const layoutTreePositions = [0];
  const parallelBranches = resolveActiveParallelRouteHeadInputs({
    layoutTreePositions,
    params: {},
    routeSegments,
    slots: {
      modal: {
        layoutIndex: 0,
        page: null, // app/@modal/default
        pageDirectorySegments: ["photo"],
        pageTreePosition: 1,
        routeSegments: ["photo"],
      },
    },
  });

  const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
    applyFileBasedMetadata,
    boundaryModule: { metadata: { openGraph: { title: "Not found" } } }, // app/not-found
    boundaryParams: {},
    boundaryRouteSegments: [],
    errorConvention: "not-found",
    layoutModules: [{ metadata: {} }], // app/layout
    layoutTreePositions,
    metadataRoutes: [dynamicOpenGraphFile(["@modal", "photo"], generateImageMetadata)],
    parallelBranches,
    params: {},
    routePath: "/photo",
    routeSegments,
  });

  expect(renderMetadataToHtml(metadata as never)).not.toContain("og:image");
  expect(generateImageMetadata).not.toHaveBeenCalled();
});

// A default slot's leaf walks no directory, not even the final boundary's own,
// so a later slot's not-found directory files keep their place after the
// slots before it.
it("the not-found head: a default slot's leaf doesn't pull a later slot's boundary files forward", async () => {
  const slotBError = new Error("slot b image metadata boom");
  const slotCGenerateImageMetadata = vi.fn(() => {
    throw new Error("slot c image metadata boom");
  });
  const routeSegments: string[] = [];
  const layoutTreePositions = [0];
  const parallelBranches = resolveActiveParallelRouteHeadInputs({
    layoutTreePositions,
    params: {},
    routeSegments,
    slots: {
      a: { layoutIndex: 0, page: null, routeSegments: [] }, // app/@a/default
      b: { layoutIndex: 0, page: { metadata: {} }, routeSegments: [] }, // app/@b/page
      c: {
        layoutIndex: 0,
        notFound: { metadata: {} }, // app/@c/not-found
        notFoundTreePosition: 0,
        page: { metadata: {} }, // app/@c/page
        routeSegments: [],
      },
    },
  });

  await expect(
    resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: { metadata: {} }, // app/not-found
      boundaryParams: {},
      boundaryRouteSegments: [],
      errorConvention: "not-found",
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions,
      metadataRoutes: [
        dynamicOpenGraphFile(["@c"], slotCGenerateImageMetadata),
        dynamicOpenGraphFile(["@b"], () => {
          throw slotBError;
        }),
      ],
      parallelBranches,
      params: {},
      routePath: "/",
      routeSegments,
    }),
  ).rejects.toBe(slotBError);
  expect(slotCGenerateImageMetadata).not.toHaveBeenCalled();
});

// A default slot's leaf walks no directory, so a nested final boundary's copy
// there doesn't place a later slot's file before the slots between them.
it("the not-found head: a default slot's leaf doesn't move a later slot's file before another slot", async () => {
  const routeSegments = ["photo"];
  const layoutTreePositions = [0];
  const parallelBranches = resolveActiveParallelRouteHeadInputs({
    layoutTreePositions,
    params: {},
    routeSegments,
    slots: {
      a: { layoutIndex: 0, page: null, routeSegments: ["photo"] }, // app/@a/default
      b: {
        layout: { metadata: { openGraph: { images: ["https://example.com/b.png"] } } }, // app/@b/layout
        layoutIndex: 0,
        page: { metadata: {} }, // app/@b/photo/page
        routeSegments: ["photo"],
      },
      c: {
        layoutIndex: 0,
        notFound: { metadata: {} }, // app/@c/photo/not-found
        notFoundTreePosition: 1,
        page: { metadata: {} }, // app/@c/photo/page
        pageTreePosition: 1,
        routeSegments: ["photo"],
      },
    },
  });

  const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
    applyFileBasedMetadata,
    boundaryModule: { metadata: {} }, // app/not-found
    boundaryParams: {},
    boundaryRouteSegments: [],
    errorConvention: "not-found",
    layoutModules: [{ metadata: {} }], // app/layout
    layoutTreePositions,
    metadataRoutes: [openGraphFile(["@c"], "/c-og.png")],
    parallelBranches,
    params: {},
    pathname: "/photo",
    routePath: "/photo",
    routeSegments,
  });

  const html = renderMetadataToHtml(metadata as never);
  expect(html).toContain('<meta property="og:image" content="http://localhost:3000/c-og.png">');
  expect(html).not.toContain("example.com/b.png");
});

// The slot's leaf is walked after `children`, so a file there with no source
// of its own merges at that leaf, after a `children` layout's images.
it("the not-found head: a source-less slot leaf file merges after the children layout", async () => {
  const routeSegments = ["photo"];
  const layoutTreePositions = [0, 1];
  const parallelBranches = resolveActiveParallelRouteHeadInputs({
    layoutTreePositions,
    params: {},
    routeSegments,
    slots: {
      modal: {
        layoutIndex: 0,
        page: { metadata: {} }, // app/@modal/photo/page
        routeSegments: ["photo"],
      },
    },
  });

  const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
    applyFileBasedMetadata,
    boundaryModule: { metadata: {} }, // app/not-found
    boundaryParams: {},
    boundaryRouteSegments: [],
    errorConvention: "not-found",
    layoutModules: [
      { metadata: {} }, // app/layout
      { metadata: { openGraph: { images: ["https://example.com/photo.png"] } } }, // app/photo/layout
    ],
    layoutTreePositions,
    metadataRoutes: [openGraphFile(["@modal", "photo"], "/modal-photo-og.png")],
    parallelBranches,
    params: {},
    pathname: "/photo",
    routePath: "/photo",
    routeSegments,
  });

  const html = renderMetadataToHtml(metadata as never);
  expect(html).toContain(
    '<meta property="og:image" content="http://localhost:3000/modal-photo-og.png">',
  );
  expect(html).not.toContain("example.com/photo.png");
});

// Next.js walks `children` before the named slots, so the route's leaf files
// run, and fail, before a slot's.
it("the not-found head: the route's source-less leaf files run before a slot's", async () => {
  const leafError = new Error("route leaf image metadata boom");
  const slotGenerateImageMetadata = vi.fn(() => {
    throw new Error("slot image metadata boom");
  });
  const routeSegments = ["a", "b"];
  const layoutTreePositions = [0];
  const parallelBranches = resolveActiveParallelRouteHeadInputs({
    layoutTreePositions,
    params: {},
    routeSegments,
    slots: {
      modal: {
        configLayouts: [{ metadata: {} }], // app/@modal/layout
        configLayoutTreePositions: [0],
        layoutIndex: 0,
        page: { metadata: {} }, // app/@modal/page
        routeSegments: [],
      },
    },
  });

  await expect(
    resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: { metadata: {} }, // app/not-found
      boundaryParams: {},
      boundaryRouteSegments: [],
      errorConvention: "not-found",
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions,
      metadataRoutes: [
        dynamicOpenGraphFile(["@modal"], slotGenerateImageMetadata),
        dynamicOpenGraphFile(["a", "b"], () => {
          throw leafError;
        }),
      ],
      parallelBranches,
      params: {},
      routePath: "/a/b",
      routeSegments,
    }),
  ).rejects.toBe(leafError);
  expect(slotGenerateImageMetadata).not.toHaveBeenCalled();
});

// The final boundary repeats at every leaf; a slot not-found's own directory
// still steps in at its slot's leaf, not at the route's before it.
it("the not-found head: a slot not-found's directory files run after the route's leaf files", async () => {
  const leafError = new Error("route leaf image metadata boom");
  const slotGenerateImageMetadata = vi.fn(() => {
    throw new Error("slot image metadata boom");
  });
  const routeSegments = ["a", "b"];
  const layoutTreePositions = [0];
  const parallelBranches = resolveActiveParallelRouteHeadInputs({
    layoutTreePositions,
    params: {},
    routeSegments,
    slots: {
      modal: {
        layoutIndex: 0,
        notFound: { metadata: {} }, // app/@modal/not-found
        notFoundTreePosition: 0,
        page: { metadata: {} }, // app/@modal/page
        routeSegments: [],
      },
    },
  });

  await expect(
    resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: { metadata: {} }, // app/not-found
      boundaryParams: {},
      boundaryRouteSegments: [],
      errorConvention: "not-found",
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions,
      metadataRoutes: [
        dynamicOpenGraphFile(["@modal"], slotGenerateImageMetadata),
        dynamicOpenGraphFile(["a", "b"], () => {
          throw leafError;
        }),
      ],
      parallelBranches,
      params: {},
      routePath: "/a/b",
      routeSegments,
    }),
  ).rejects.toBe(leafError);
  expect(slotGenerateImageMetadata).not.toHaveBeenCalled();
});

// The root boundary's files merge again at the slot's leaf, after the slot's
// own file, but they run at the root item, before the walk reaches the slot:
// collectMetadata only reuses them for the later errorMetadataItem.
it("the not-found head: a root boundary file runs at the root, before an active slot's", async () => {
  const rootError = new Error("root image metadata boom");
  const slotGenerateImageMetadata = vi.fn(() => {
    throw new Error("slot image metadata boom");
  });
  const routeSegments = ["a"];
  const layoutTreePositions = [0];
  const parallelBranches = resolveActiveParallelRouteHeadInputs({
    layoutTreePositions,
    params: {},
    routeSegments,
    slots: {
      modal: {
        layoutIndex: 0,
        page: { metadata: {} }, // app/@modal/page
        routeSegments: [],
      },
    },
  });

  await expect(
    resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: { metadata: {} }, // app/not-found
      boundaryParams: {},
      boundaryRouteSegments: [],
      errorConvention: "not-found",
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions,
      metadataRoutes: [
        dynamicOpenGraphFile(["@modal"], slotGenerateImageMetadata),
        dynamicOpenGraphFile([], async () => {
          // Rejects after the slot's would have.
          await new Promise((resolve) => setTimeout(resolve, 0));
          throw rootError;
        }),
      ],
      parallelBranches,
      params: {},
      routePath: "/a",
      routeSegments,
    }),
  ).rejects.toBe(rootError);
  expect(slotGenerateImageMetadata).not.toHaveBeenCalled();
});

// The error convention merges at the leaf, after the slot's own directory, and
// carries only its own segment's files, so its `openGraph` replaces a slot file.
it("the not-found head: the root not-found's openGraph replaces a slot root's file", async () => {
  const routeSegments = ["photo"];
  const layoutTreePositions = [0];
  const parallelBranches = resolveActiveParallelRouteHeadInputs({
    layoutTreePositions,
    params: {},
    routeSegments,
    slots: {
      modal: {
        layout: { metadata: {} }, // app/@modal/layout
        layoutIndex: 0,
        page: { metadata: {} }, // app/@modal/page
        routeSegments: [],
      },
    },
  });

  const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
    applyFileBasedMetadata,
    boundaryModule: { metadata: { openGraph: { title: "Not found" } } }, // app/not-found
    boundaryParams: {},
    boundaryRouteSegments: [],
    errorConvention: "not-found",
    layoutModules: [{ metadata: {} }], // app/layout
    layoutTreePositions,
    metadataRoutes: [openGraphFile(["@modal"], "/modal-og.png")],
    parallelBranches,
    params: {},
    pathname: "/photo",
    routePath: "/photo",
    routeSegments,
  });

  const html = renderMetadataToHtml(metadata as never);
  expect(html).toContain('<meta property="og:title" content="Not found">');
  expect(html).not.toContain("og:image");
});

// Next.js's collectStaticImagesFiles runs every walked segment's image files
// before merging, so a file's generateImageMetadata() rejects the head even
// when a later segment's `openGraph` replaces its images.
it("a replaced dynamic file's generateImageMetadata() still runs and rejects the head", async () => {
  const error = new Error("image metadata boom");
  const generateImageMetadata = vi.fn(() => {
    throw error;
  });
  const dynamicRootFile: MetadataFileRoute = {
    type: "opengraph-image",
    isDynamic: true,
    filePath: "/app/opengraph-image.tsx",
    routePrefix: "",
    routeSegments: [],
    servedUrl: "/opengraph-image",
    contentType: "image/png",
    module: { generateImageMetadata },
  };

  await expect(
    resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions: [0],
      metadataRoutes: [dynamicRootFile],
      pageModule: { metadata: { openGraph: { title: "child" } } }, // app/a/page
      params: {},
      pathname: "/a",
      routePath: "/a",
      routeSegments: ["a"],
    }),
  ).rejects.toBe(error);
  expect(generateImageMetadata).toHaveBeenCalledTimes(1);
});

function dynamicOpenGraphFile(
  routeSegments: string[],
  generateImageMetadata: () => unknown,
): MetadataFileRoute {
  const prefix = routeSegments.map((segment) => `/${segment}`).join("");
  return {
    type: "opengraph-image",
    isDynamic: true,
    filePath: `/app${prefix}/opengraph-image.tsx`,
    routePrefix: prefix,
    routeSegments,
    servedUrl: `${prefix}/opengraph-image`,
    contentType: "image/png",
    module: { generateImageMetadata },
  };
}

// Next.js's collectMetadata awaits a segment's resolveStaticMetadata() before
// it walks below it, so a parent file's rejection stops a child's generator.
// With generateMetadata(), the per-segment merges run the files first.
it.each([
  { name: "without generateMetadata()", parent: [], routeSegments: ["a"], dynamic: false },
  { name: "with generateMetadata()", parent: [], routeSegments: ["a"], dynamic: true },
  // app/a has no layout, so its file merges at the root layout's source with
  // app's; it is still a loader-tree item of its own, walked after app's.
  {
    name: "without generateMetadata(), at one source",
    parent: [],
    child: ["a"],
    routeSegments: ["a", "b"],
    dynamic: false,
  },
  // app/a has no layout, so its file and app/a/b's merge in one step.
  {
    name: "with generateMetadata(), in one segment's step",
    parent: ["a"],
    routeSegments: ["a", "b"],
    dynamic: true,
  },
])(
  "walked dynamic files run in loader-tree order $name: a parent rejection stops the child's",
  async ({ parent, routeSegments, child = routeSegments, dynamic }) => {
    const error = new Error("parent image metadata boom");
    const childGenerateImageMetadata = vi.fn(async () => [{ id: "child" }]);
    const pageModule: Record<string, unknown> = dynamic
      ? { generateMetadata: async () => ({}) }
      : { metadata: {} };

    await expect(
      resolveAppPageHead<Record<string, unknown>>({
        applyFileBasedMetadata,
        layoutModules: [{ metadata: {} }], // app/layout
        layoutTreePositions: [0],
        // Request-match order: the child's file comes before its parent's.
        metadataRoutes: [
          dynamicOpenGraphFile(child, childGenerateImageMetadata),
          dynamicOpenGraphFile(parent, () => Promise.reject(error)),
        ],
        pageModule,
        params: {},
        pathname: `/${routeSegments.join("/")}`,
        routePath: `/${routeSegments.join("/")}`,
        routeSegments,
      }),
    ).rejects.toBe(error);
    expect(childGenerateImageMetadata).not.toHaveBeenCalled();
  },
);

// A segment's opengraph-image and twitter-image files run together; the first
// to reject is the one the head fails with, whatever their order in the list.
it("with generateMetadata(), the head fails with the first file rejection of a segment", async () => {
  const openGraphError = new Error("opengraph image metadata boom");
  const twitterError = new Error("twitter image metadata boom");
  const twitterFile: MetadataFileRoute = {
    type: "twitter-image",
    isDynamic: true,
    filePath: "/app/twitter-image.tsx",
    routePrefix: "",
    routeSegments: [],
    servedUrl: "/twitter-image",
    contentType: "image/png",
    module: { generateImageMetadata: () => Promise.reject(twitterError) },
  };

  await expect(
    resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions: [0],
      metadataRoutes: [
        dynamicOpenGraphFile([], async () => {
          // Rejects after the twitter file's has.
          await new Promise((resolve) => setTimeout(resolve, 0));
          throw openGraphError;
        }),
        twitterFile,
      ],
      pageModule: {
        // Settles after both files did, so the final head sees both rejected.
        generateMetadata: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return {};
        },
      }, // app/a/page
      params: {},
      pathname: "/a",
      routePath: "/a",
      routeSegments: ["a"],
    }),
  ).rejects.toBe(twitterError);
});

// Next.js's resolveStaticMetadata starts a segment's icon, apple, opengraph and
// twitter files together, so the segment's icon still runs when its
// opengraph-image rejects in a generateMetadata() walk.
it("with generateMetadata(), a segment's dynamic icon still runs after its social file rejects", async () => {
  const error = new Error("opengraph image metadata boom");
  const iconGenerateImageMetadata = vi.fn(async () => [{ id: "small" }]);
  const iconFile: MetadataFileRoute = {
    type: "icon",
    isDynamic: true,
    filePath: "/app/icon.tsx",
    routePrefix: "",
    routeSegments: [],
    servedUrl: "/icon",
    contentType: "image/png",
    module: { generateImageMetadata: iconGenerateImageMetadata },
  };

  await expect(
    resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions: [0],
      metadataRoutes: [dynamicOpenGraphFile([], () => Promise.reject(error)), iconFile],
      pageModule: { generateMetadata: async () => ({}) }, // app/a/page
      params: {},
      pathname: "/a",
      routePath: "/a",
      routeSegments: ["a"],
    }),
  ).rejects.toBe(error);
  expect(iconGenerateImageMetadata).toHaveBeenCalledTimes(1);
});

// The same Promise.all: an icon that rejects before the segment's
// opengraph-image is the error the head fails with, such as a notFound().
it("with generateMetadata(), a segment's icon rejecting first is the head's error", async () => {
  const iconError = new Error("icon image metadata boom");
  const openGraphError = new Error("opengraph image metadata boom");
  const iconFile: MetadataFileRoute = {
    type: "icon",
    isDynamic: true,
    filePath: "/app/icon.tsx",
    routePrefix: "",
    routeSegments: [],
    servedUrl: "/icon",
    contentType: "image/png",
    module: {
      generateImageMetadata: () => {
        throw iconError;
      },
    },
  };

  await expect(
    resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions: [0],
      metadataRoutes: [
        dynamicOpenGraphFile([], async () => {
          // Rejects after the icon's has.
          await new Promise((resolve) => setTimeout(resolve, 0));
          throw openGraphError;
        }),
        iconFile,
      ],
      pageModule: { generateMetadata: async () => ({}) }, // app/a/page
      params: {},
      pathname: "/a",
      routePath: "/a",
      routeSegments: ["a"],
    }),
  ).rejects.toBe(iconError);
});

// resolveStaticMetadata starts a segment's files in kind order, icon, apple,
// openGraph, twitter, so of files that reject at once the icon's wins,
// whatever their order in the list.
it("with generateMetadata(), a segment's files start in Next.js's kind order", async () => {
  const rejectingFile = (type: MetadataFileRoute["type"], name: string, error: Error) => ({
    type,
    isDynamic: true,
    filePath: `/app/${name}.tsx`,
    routePrefix: "",
    routeSegments: [],
    servedUrl: `/${name}`,
    contentType: "image/png",
    module: {
      generateImageMetadata: () => {
        throw error;
      },
    },
  });
  const iconError = new Error("icon image metadata boom");

  await expect(
    resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: {} }], // app/layout
      layoutTreePositions: [0],
      metadataRoutes: [
        rejectingFile("twitter-image", "twitter-image", new Error("twitter boom")),
        rejectingFile("apple-icon", "apple-icon", new Error("apple boom")),
        rejectingFile("opengraph-image", "opengraph-image", new Error("opengraph boom")),
        rejectingFile("icon", "icon", iconError),
      ],
      pageModule: { generateMetadata: async () => ({}) }, // app/a/page
      params: {},
      pathname: "/a",
      routePath: "/a",
      routeSegments: ["a"],
    }),
  ).rejects.toBe(iconError);
});
