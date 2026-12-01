import { describe, expect, it, vi } from "vite-plus/test";
import {
  prepareAppPageHead,
  resolveActiveParallelRouteHeadInputs,
  resolveAppPageHead,
  resolveSiblingInterceptDirectories,
  resolveSiblingInterceptSlotSegments,
} from "../packages/vinext/src/server/app-page-head.js";
import { resolveHttpAccessFallbackMetadata } from "../packages/vinext/src/server/app-page-http-access-fallback-metadata.js";
import { applyFileBasedMetadata } from "../packages/vinext/src/server/file-based-metadata.js";
import type { MetadataFileRoute } from "../packages/vinext/src/server/metadata-routes.js";
import { renderMetadataToHtml } from "../packages/vinext/src/shims/metadata.js";

function socialFile(
  type: "opengraph-image" | "twitter-image",
  routeSegments: string[],
): MetadataFileRoute {
  const servedUrl = `/${[...routeSegments.filter((s) => !s.startsWith("@")), type].join("/")}.png`;
  return {
    type,
    isDynamic: false,
    filePath: `/app/${routeSegments.join("/")}/${type}.png`,
    routePrefix: "",
    routeSegments,
    servedUrl,
    contentType: "image/png",
    headData: { kind: type === "twitter-image" ? "twitter" : "openGraph", href: servedUrl },
  };
}

// Next.js's resolveOpenGraph and resolveTwitter resolve `images` as each
// segment merges, against that segment's effective metadataBase
// (resolveImages in lib/metadata/resolvers/resolve-opengraph.ts), so a later
// segment's metadataBase never moves a layout's images, and `parent` sees
// resolved image URLs.
describe("per-segment social image resolution", () => {
  it("keeps a layout's openGraph/twitter images on the layout's metadataBase", async () => {
    const layout = {
      metadata: {
        metadataBase: new URL("https://parent.example"),
        openGraph: { images: "/og.png" },
        twitter: { images: "/tw.png" },
      },
    };
    let parentMetadata: Record<string, any> | undefined;
    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [layout],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: {
        async generateMetadata(_props: unknown, parent: Promise<Record<string, unknown>>) {
          parentMetadata = await parent;
          return { metadataBase: new URL("https://child.example") };
        },
      },
      params: {},
      pathname: "/items",
      routePath: "/items",
      routeSegments: ["items"],
    });

    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).toContain('<meta property="og:image" content="https://parent.example/og.png">');
    expect(html).toContain('<meta name="twitter:image" content="https://parent.example/tw.png">');

    // `parent` gets resolved image URLs, as Next.js's resolveImages returns
    // them and mergeMetadata's convertUrlsToStrings stringifies them.
    expect(parentMetadata?.openGraph?.images).toEqual([{ url: "https://parent.example/og.png" }]);
    expect(parentMetadata?.twitter?.images).toEqual([{ url: "https://parent.example/tw.png" }]);
  });

  // Next.js's isFullStringUrl counts only http(s) URLs as absolute, so a
  // protocol-relative image is relative: without a metadataBase it takes the
  // social-image fallback base, and with one it joins the base's path.
  it("resolves protocol-relative images as relative URLs", async () => {
    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [{ metadata: { openGraph: { images: "//cdn.example/og.png" } } }],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: {
        metadata: {
          metadataBase: new URL("https://child.example/base"),
          twitter: { images: "//cdn.example/tw.png" },
        },
      },
      params: {},
      pathname: "/items",
      routePath: "/items",
      routeSegments: ["items"],
    });

    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).toContain(
      `<meta property="og:image" content="http://localhost:${process.env.PORT || 3000}/cdn.example/og.png">`,
    );
    expect(html).toContain(
      '<meta name="twitter:image" content="https://child.example/base/cdn.example/tw.png">',
    );
  });

  // Next.js's resolveUrl returns a URL, absolute ones parsed as they are, and
  // convertUrlsToStrings stringifies it with URL#toString, so an origin-root
  // image keeps its trailing slash.
  it("keeps the trailing slash of an origin-root image URL", async () => {
    let parentMetadata: Record<string, any> | undefined;
    const result = await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [
        {
          metadata: {
            metadataBase: new URL("https://example.com"),
            openGraph: { images: "/" },
            twitter: { images: "https://cdn.example" },
          },
        },
      ],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: {
        async generateMetadata(_props: unknown, parent: Promise<Record<string, unknown>>) {
          parentMetadata = await parent;
          return {};
        },
      },
      params: {},
      pathname: "/items",
      routePath: "/items",
      routeSegments: ["items"],
    });

    expect(parentMetadata?.openGraph?.images).toEqual([{ url: "https://example.com/" }]);
    expect(parentMetadata?.twitter?.images).toEqual([{ url: "https://cdn.example/" }]);
    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).toContain('<meta property="og:image" content="https://example.com/">');
    expect(html).toContain('<meta name="twitter:image" content="https://cdn.example/">');
  });

  // Next.js's resolveImages keeps a descriptor's other fields as they are, and
  // convertUrlsToStrings stringifies every URL in it, a `secureUrl` included,
  // without resolving it against the metadataBase.
  it("stringifies the URL fields of a resolved image descriptor", async () => {
    let parentMetadata: Record<string, any> | undefined;
    const descriptor = {
      url: "/og.png",
      secureUrl: new URL("https://cdn.example/og.png"),
      alt: "OG",
    };
    await resolveAppPageHead<Record<string, unknown>>({
      layoutModules: [
        {
          metadata: {
            metadataBase: new URL("https://parent.example"),
            openGraph: { images: [descriptor] },
            twitter: { images: [descriptor] },
          },
        },
      ],
      layoutTreePositions: [0],
      metadataRoutes: [],
      pageModule: {
        async generateMetadata(_props: unknown, parent: Promise<Record<string, unknown>>) {
          parentMetadata = await parent;
          return {};
        },
      },
      params: {},
      pathname: "/items",
      routePath: "/items",
      routeSegments: ["items"],
    });

    const expected = [
      { url: "https://parent.example/og.png", secureUrl: "https://cdn.example/og.png", alt: "OG" },
    ];
    expect(parentMetadata?.openGraph?.images).toStrictEqual(expected);
    expect(parentMetadata?.twitter?.images).toStrictEqual(expected);
  });

  // Next.js merges a slot directory's image files in that slot's branch, with
  // its layouts' and page's metadataBase, never the other branch's. A slot's
  // head sources are relative to the slot, so the head resolver passes the
  // slot's place in the tree with them.
  it("resolves a slot's file images against the slot's own metadataBase", async () => {
    const routeSegments = ["dashboard", "photo"];
    const layoutTreePositions = [1];
    const params = {};
    const parallelRoutes = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params,
      routeSegments,
      slots: {
        modal: {
          layout: { metadata: { metadataBase: new URL("https://modal.example") } },
          layoutIndex: 0,
          page: { metadata: { title: "Photo" } },
          routeSegments: ["photo"],
        },
      },
    }).map((input) => input.head);

    const result = await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: { metadataBase: new URL("https://dashboard.example") } }],
      layoutTreePositions,
      metadataRoutes: [
        socialFile("opengraph-image", ["dashboard", "@modal", "photo"]),
        socialFile("twitter-image", ["dashboard", "photo"]),
      ],
      pageModule: { metadata: { title: "Dashboard photo" } },
      parallelRoutes,
      params,
      pathname: "/dashboard/photo",
      routePath: "/dashboard/photo",
      routeSegments,
    });

    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).toContain(
      '<meta property="og:image" content="https://modal.example/dashboard/photo/opengraph-image.png">',
    );
    expect(html).toContain(
      '<meta name="twitter:image" content="https://dashboard.example/dashboard/photo/twitter-image.png">',
    );
  });

  // An HTTP-access fallback resolves the same slot branches through its own
  // ordered source plan, so the slot's place in the tree has to reach the
  // file images there too.
  it.each(["not-found", "forbidden"] as const)(
    "resolves a slot's file images against the slot's metadataBase in a %s fallback",
    async (errorConvention) => {
      const routeSegments = ["dashboard", "photo"];
      const layoutTreePositions = [1];
      const params = {};
      const parallelBranches = resolveActiveParallelRouteHeadInputs({
        layoutTreePositions,
        params,
        routeSegments,
        slots: {
          modal: {
            layout: { metadata: { metadataBase: new URL("https://modal.example") } },
            layoutIndex: 0,
            page: { metadata: { title: "Photo" } },
            routeSegments: ["photo"],
          },
        },
      });

      const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
        applyFileBasedMetadata,
        boundaryModule: { metadata: { title: "Missing" } },
        boundaryParams: params,
        boundaryRouteSegments: routeSegments,
        errorConvention,
        layoutModules: [{ metadata: { metadataBase: new URL("https://dashboard.example") } }],
        layoutTreePositions,
        metadataRoutes: [socialFile("opengraph-image", ["dashboard", "@modal", "photo"])],
        parallelBranches,
        params,
        pathname: "/dashboard/photo",
        routePath: "/dashboard/photo",
        routeSegments,
      });

      expect(renderMetadataToHtml(metadata as never)).toContain(
        '<meta property="og:image" content="https://modal.example/dashboard/photo/opengraph-image.png">',
      );
    },
  );

  // A slot's own not-found convention, once it is the active boundary, is a
  // source of the slot's branch: its metadataBase reaches the slot's file
  // images and never the primary branch's.
  it("resolves a slot's file images against the slot not-found's own metadataBase", async () => {
    const routeSegments = ["dashboard", "photo"];
    const layoutTreePositions = [1];
    const params = {};
    const parallelBranches = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params,
      routeSegments,
      slots: {
        modal: {
          layoutIndex: 0,
          notFound: { metadata: { metadataBase: new URL("https://modal-missing.example") } },
          notFoundTreePosition: 1,
          page: { metadata: { title: "Photo" } },
          routeSegments: ["photo"],
        },
      },
    });

    const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: { metadata: { title: "Missing" } },
      boundaryParams: params,
      boundaryRouteSegments: routeSegments,
      errorConvention: "not-found",
      layoutModules: [{ metadata: { metadataBase: new URL("https://dashboard.example") } }],
      layoutTreePositions,
      metadataRoutes: [
        socialFile("opengraph-image", ["dashboard", "@modal", "photo"]),
        socialFile("twitter-image", ["dashboard", "photo"]),
      ],
      parallelBranches,
      params,
      pathname: "/dashboard/photo",
      routePath: "/dashboard/photo",
      routeSegments,
    });

    const html = renderMetadataToHtml(metadata as never);
    expect(html).toContain(
      '<meta property="og:image" content="https://modal-missing.example/dashboard/photo/opengraph-image.png">',
    );
    expect(html).toContain(
      '<meta name="twitter:image" content="https://dashboard.example/dashboard/photo/twitter-image.png">',
    );
  });

  it("keeps a slot page's metadataBase off the other branch's file images", async () => {
    const routeSegments = ["dashboard"];
    const layoutTreePositions = [1];
    const params = {};
    const parallelRoutes = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params,
      routeSegments,
      slots: {
        modal: {
          layoutIndex: 0,
          page: { metadata: { metadataBase: new URL("https://modal.example") } },
          routeSegments: [],
        },
      },
    }).map((input) => input.head);

    const result = await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: { metadataBase: new URL("https://dashboard.example") } }],
      layoutTreePositions,
      metadataRoutes: [
        socialFile("opengraph-image", ["dashboard", "@modal"]),
        socialFile("twitter-image", ["dashboard"]),
      ],
      pageModule: { metadata: { title: "Dashboard" } },
      parallelRoutes,
      params,
      pathname: "/dashboard",
      routePath: "/dashboard",
      routeSegments,
    });

    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).toContain(
      '<meta property="og:image" content="https://modal.example/dashboard/opengraph-image.png">',
    );
    expect(html).toContain(
      '<meta name="twitter:image" content="https://dashboard.example/dashboard/twitter-image.png">',
    );
  });

  // A slot's folder can sit below the layout that renders it, as
  // `app/(group)/@modal` does beneath `app/layout`.
  it("places a slot's sources at its own folder below the rendering layout", async () => {
    const routeSegments = ["(group)"];
    const layoutTreePositions = [0];
    const params = {};
    const parallelRoutes = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params,
      routeSegments,
      slots: {
        modal: {
          layoutIndex: 0,
          ownerTreePosition: 1,
          page: { metadata: { metadataBase: new URL("https://modal.example") } },
          routeSegments: [],
        },
      },
    }).map((input) => input.head);

    const result = await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: { metadataBase: new URL("https://root.example") } }],
      layoutTreePositions,
      metadataRoutes: [socialFile("opengraph-image", ["(group)", "@modal"])],
      pageModule: { metadata: { title: "Group" } },
      parallelRoutes,
      params,
      pathname: "/",
      routePath: "/",
      routeSegments,
    });

    expect(renderMetadataToHtml(result.metadata as never)).toContain(
      '<meta property="og:image" content="https://modal.example/(group)/opengraph-image.png">',
    );
  });

  // Next.js merges `children` before the named slots, and mergeStaticMetadata
  // takes the metadataBase resolved so far, so a slot without one inherits the
  // children page's.
  it("gives a slot's file images the base resolved before the slot", async () => {
    const routeSegments = ["dashboard", "photo"];
    const layoutTreePositions = [1];
    const params = {};
    const parallelRoutes = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params,
      routeSegments,
      slots: {
        modal: { layoutIndex: 0, page: { metadata: { title: "Photo" } }, routeSegments: ["photo"] },
      },
    }).map((input) => input.head);

    const result = await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: { metadataBase: new URL("https://dashboard.example") } }],
      layoutTreePositions,
      metadataRoutes: [socialFile("opengraph-image", ["dashboard", "@modal", "photo"])],
      pageModule: { metadata: { metadataBase: new URL("https://child.example") } },
      parallelRoutes,
      params,
      pathname: "/dashboard/photo",
      routePath: "/dashboard/photo",
      routeSegments,
    });

    expect(renderMetadataToHtml(result.metadata as never)).toContain(
      '<meta property="og:image" content="https://child.example/dashboard/photo/opengraph-image.png">',
    );
  });

  it("resolves each slot's file images against that slot's own metadataBase", async () => {
    const routeSegments = ["dashboard"];
    const layoutTreePositions = [1];
    const params = {};
    const parallelRoutes = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params,
      routeSegments,
      slots: {
        alpha: {
          layoutIndex: 0,
          page: { metadata: { metadataBase: new URL("https://alpha.example") } },
          routeSegments: [],
        },
        beta: {
          layoutIndex: 0,
          page: { metadata: { metadataBase: new URL("https://beta.example") } },
          routeSegments: [],
        },
      },
    }).map((input) => input.head);

    const result = await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: { metadataBase: new URL("https://dashboard.example") } }],
      layoutTreePositions,
      metadataRoutes: [
        { ...socialFile("opengraph-image", ["dashboard", "@alpha"]), servedUrl: "/alpha-og.png" },
        { ...socialFile("opengraph-image", ["dashboard", "@beta"]), servedUrl: "/beta-og.png" },
      ].map((route) => ({ ...route, headData: { kind: "openGraph", href: route.servedUrl } })),
      pageModule: { metadata: { title: "Dashboard" } },
      parallelRoutes,
      params,
      pathname: "/dashboard",
      routePath: "/dashboard",
      routeSegments,
    });

    // Next.js merges each slot as its own item, so the later slot's images
    // replace the earlier's; which images survive is not this test's concern,
    // only that none resolves against another slot's base.
    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).toContain('<meta property="og:image" content="https://beta.example/beta-og.png">');
    expect(html).not.toContain("https://alpha.example/beta-og.png");
    expect(html).not.toContain("https://beta.example/alpha-og.png");
  });
});

// Next.js's accumulateMetadata merges every directory's opengraph-image and
// twitter-image files in that directory's loader-tree segment, after its
// layout or right away when it has none, and the page's directory's again
// after the page (mergeStaticMetadata in
// packages/next/src/lib/metadata/resolve-metadata.ts). So a deeper
// generateMetadata() reads them, resolved, from `parent`.
describe("file images in generateMetadata's parent", () => {
  function readParent(seen: Record<string, any>[]) {
    return {
      async generateMetadata(_props: unknown, parent: Promise<Record<string, any>>) {
        seen.push(await parent);
        return {};
      },
    };
  }

  it("passes a layout's own file images to the page", async () => {
    const seen: Record<string, any>[] = [];
    await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: { metadataBase: new URL("https://root.example") } }],
      layoutTreePositions: [0],
      metadataRoutes: [socialFile("opengraph-image", []), socialFile("twitter-image", [])],
      pageModule: readParent(seen),
      params: {},
      pathname: "/blog",
      routePath: "/blog",
      routeSegments: ["blog"],
    });

    expect(seen[0]?.openGraph?.images).toEqual([
      { url: "https://root.example/opengraph-image.png" },
    ]);
    expect(seen[0]?.twitter?.images).toEqual([{ url: "https://root.example/twitter-image.png" }]);
  });

  it("merges the files of a directory without a layout before the next segment", async () => {
    const seen: Record<string, any>[] = [];
    await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [
        { metadata: { metadataBase: new URL("https://root.example") } },
        readParent(seen),
      ],
      layoutTreePositions: [0, 2],
      metadataRoutes: [
        socialFile("opengraph-image", []),
        socialFile("opengraph-image", ["blog"]),
        socialFile("twitter-image", ["blog", "post", "[slug]"]),
      ],
      pageModule: readParent(seen),
      params: { slug: "a" },
      pathname: "/blog/post/a",
      routePath: "/blog/post/a",
      routeSegments: ["blog", "post", "[slug]"],
    });

    // The deeper directory's files replace the root's.
    expect(seen[0]?.openGraph?.images).toEqual([
      { url: "https://root.example/blog/opengraph-image.png" },
    ]);
    expect(seen[0]?.twitter).toBeUndefined();
    // The page's own directory has no layout, so its files merge before it.
    expect(seen[1]?.twitter?.images).toEqual([
      { url: "https://root.example/blog/post/[slug]/twitter-image.png" },
    ]);
  });

  it("keeps a layout's files out when the layout sets its own images", async () => {
    const seen: Record<string, any>[] = [];
    const result = await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [
        {
          metadata: {
            metadataBase: new URL("https://root.example"),
            openGraph: { images: "/explicit.png" },
          },
        },
      ],
      layoutTreePositions: [0],
      metadataRoutes: [socialFile("opengraph-image", []), socialFile("twitter-image", [])],
      pageModule: {
        async generateMetadata(_props: unknown, parent: Promise<Record<string, any>>) {
          const resolved = await parent;
          seen.push(resolved);
          return {
            openGraph: { images: [...resolved.openGraph.images, "https://cdn.example/page.png"] },
          };
        },
      },
      params: {},
      pathname: "/",
      routePath: "/",
      routeSegments: [],
    });

    expect(seen[0]?.openGraph?.images).toEqual([{ url: "https://root.example/explicit.png" }]);
    expect(seen[0]?.twitter?.images).toEqual([{ url: "https://root.example/twitter-image.png" }]);
    // The page sets its own images, which the head keeps.
    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).toContain(
      '<meta property="og:image" content="https://root.example/explicit.png">',
    );
    expect(html).toContain('<meta property="og:image" content="https://cdn.example/page.png">');
    expect(html).not.toContain("opengraph-image.png");
  });

  // Next.js hands a segment's static metadata only the params down to that
  // segment (`currentParams` in collectMetadata), and the head shows the
  // images `parent` saw.
  it("resolves an ancestor's generated images once, with its own params", async () => {
    const generateImageMetadata = vi.fn((props: { params: Record<string, unknown> }) => [
      { id: `ids-${Object.keys(props.params).length}` },
    ]);
    const seen: Record<string, any>[] = [];
    const result = await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: { metadataBase: new URL("https://root.example") } }],
      layoutTreePositions: [0],
      metadataRoutes: [
        {
          type: "opengraph-image",
          isDynamic: true,
          filePath: "/app/opengraph-image.tsx",
          routePrefix: "",
          routeSegments: [],
          servedUrl: "/opengraph-image",
          contentType: "image/png",
          module: { generateImageMetadata },
        },
      ],
      pageModule: readParent(seen),
      params: { slug: "a" },
      pathname: "/a",
      routePath: "/a",
      routeSegments: ["[slug]"],
    });

    expect(generateImageMetadata).toHaveBeenCalledTimes(1);
    expect(seen[0]?.openGraph?.images).toEqual([
      { type: "image/png", url: "https://root.example/opengraph-image/ids-0" },
    ]);
    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).toContain(
      '<meta property="og:image" content="https://root.example/opengraph-image/ids-0">',
    );
  });

  // Next.js's collectStaticImagesFiles returns `[]` for a directory whose
  // image files generate none, and mergeStaticMetadata sets that as the
  // images, so the images before it are cleared.
  it.each([true, false])(
    "clears earlier images when a directory's files generate none (generateMetadata: %s)",
    async (dynamic) => {
      const seen: Record<string, any>[] = [];
      const result = await resolveAppPageHead<Record<string, unknown>>({
        applyFileBasedMetadata,
        layoutModules: [
          {
            metadata: {
              metadataBase: new URL("https://root.example"),
              openGraph: { images: "/root.png" },
            },
          },
        ],
        layoutTreePositions: [0],
        metadataRoutes: [
          {
            type: "opengraph-image",
            isDynamic: true,
            filePath: "/app/blog/opengraph-image.tsx",
            routePrefix: "/blog",
            routeSegments: ["blog"],
            servedUrl: "/blog/opengraph-image",
            contentType: "image/png",
            module: { generateImageMetadata: () => [] },
          },
        ],
        pageModule: dynamic ? readParent(seen) : { metadata: { title: "Blog" } },
        params: {},
        pathname: "/blog",
        routePath: "/blog",
        routeSegments: ["blog"],
      });

      if (dynamic) expect(seen[0]?.openGraph?.images).toEqual([]);
      const html = renderMetadataToHtml(result.metadata as never);
      expect(html).not.toContain('property="og:image"');
    },
  );

  it("fills a file's URL from a param named __proto__", async () => {
    const params = JSON.parse('{"__proto__":"x"}') as Record<string, string>;
    const result = await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: { metadataBase: new URL("https://root.example") } }],
      layoutTreePositions: [0],
      metadataRoutes: [
        {
          type: "opengraph-image",
          isDynamic: true,
          filePath: "/app/[__proto__]/opengraph-image.tsx",
          routePrefix: "/[__proto__]",
          routeSegments: ["[__proto__]"],
          servedUrl: "/[__proto__]/opengraph-image",
          contentType: "image/png",
          module: {},
        },
      ],
      pageModule: { metadata: { title: "Proto" } },
      params,
      pathname: "/x",
      routePath: "/x",
      routeSegments: ["[__proto__]"],
    });

    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).toContain(
      '<meta property="og:image" content="https://root.example/x/opengraph-image">',
    );
  });
});

// Next.js walks every branch of the loader tree the same way, slots, hidden
// intercepts and the HTTP-access fallback's tree included: each directory's
// files merge in its own segment (resolveMetadataItemsImpl and
// accumulateMetadata in packages/next/src/lib/metadata/resolve-metadata.ts),
// and an error convention's item merges its own segment's files after it.
describe("file images in generateMetadata's parent outside the route branch", () => {
  const site = { metadata: { metadataBase: new URL("https://site.example") } };
  const imageUrls = (metadata: Record<string, any> | undefined) =>
    ((metadata?.openGraph?.images ?? []) as { url: string }[]).map((image) => String(image.url));
  function readParent(seen: Record<string, any>[]) {
    return {
      async generateMetadata(_props: unknown, parent: Promise<Record<string, any>>) {
        seen.push(await parent);
        return {};
      },
    };
  }

  it("gives a slot's layout and page the slot directories' files", async () => {
    const routeSegments = ["dashboard"];
    const layoutTreePositions = [0, 1];
    const params = {};
    const routePage: Record<string, any>[] = [];
    const slotLayout: Record<string, any>[] = [];
    const slotPage: Record<string, any>[] = [];
    const parallelRoutes = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params,
      routeSegments,
      slots: {
        modal: {
          // app/dashboard/@modal/layout.js and app/dashboard/@modal/photo/page.js
          layout: readParent(slotLayout),
          layoutIndex: 1,
          page: readParent(slotPage),
          routeSegments: ["photo"],
        },
      },
    }).map((input) => input.head);

    await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [site, {}],
      layoutTreePositions,
      metadataRoutes: [
        socialFile("opengraph-image", []),
        socialFile("opengraph-image", ["dashboard", "@modal"]),
        socialFile("twitter-image", ["dashboard", "@modal"]),
        socialFile("opengraph-image", ["dashboard", "@modal", "photo"]),
      ],
      pageModule: readParent(routePage),
      parallelRoutes,
      params,
      pathname: "/dashboard",
      routePath: "/dashboard",
      routeSegments,
    });

    // The slot's files stay out of the route branch.
    expect(imageUrls(routePage[0])).toEqual(["https://site.example/opengraph-image.png"]);
    // The slot directory's own files merge after its layout.
    expect(imageUrls(slotLayout[0])).toEqual(["https://site.example/opengraph-image.png"]);
    expect(slotPage[0]?.twitter?.images).toEqual([
      { url: "https://site.example/dashboard/twitter-image.png" },
    ]);
    // The page's directory's files merge before it too, the deepest winning.
    expect(imageUrls(slotPage[0])).toEqual([
      "https://site.example/dashboard/photo/opengraph-image.png",
    ]);
  });

  it("gives a hidden slot intercept's page the intercept directories' files", async () => {
    const routeSegments = ["dashboard"];
    const layoutTreePositions = [0, 1];
    const params = {};
    const seen: Record<string, any>[] = [];
    const slots = {
      modal: { layout: {}, layoutIndex: 1, page: {}, routeSegments: [] },
    };
    const [source] = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params,
      routeSegments,
      slots,
    });
    // app/dashboard/@modal/(.)photo/layout.js and its page.
    const [intercept] = resolveActiveParallelRouteHeadInputs({
      interceptBranchSegments: ["photo"],
      interceptLayouts: [{}],
      interceptLayoutSegments: [["photo"]],
      interceptPage: readParent(seen),
      interceptSlotKey: "modal",
      interceptSourcePageSegments: ["dashboard", "@modal", "(.)photo"],
      layoutTreePositions,
      params,
      routeSegments,
      slots,
    });

    await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      hiddenParallelRoutes: [
        { parallelRouteIndex: 0, route: intercept.head, sharedLayoutCount: 1 },
      ],
      layoutModules: [site, {}],
      layoutTreePositions,
      metadataRoutes: [
        socialFile("opengraph-image", ["dashboard", "@modal"]),
        socialFile("opengraph-image", ["dashboard", "@modal", "(.)photo"]),
      ],
      pageModule: {},
      parallelRoutes: [source.head],
      params,
      pathname: "/dashboard",
      routePath: "/dashboard",
      routeSegments,
    });

    expect(imageUrls(seen[0])).toEqual([
      "https://site.example/dashboard/(.)photo/opengraph-image.png",
    ]);
  });

  it("gives a sibling intercept's page the marker directory's files", async () => {
    const sourcePageSegments = ["feed", "(.)photo", "[id]"];
    const params = { id: "1" };
    const seen: Record<string, any>[] = [];
    const { notFoundDirectory: _, ...directories } = resolveSiblingInterceptDirectories({
      layoutSegments: [["photo"]],
      sourcePageSegments,
    });

    await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [site, {}],
      layoutTreePositions: [0, 1],
      metadataRoutes: [socialFile("opengraph-image", ["feed", "(.)photo"])],
      // app/feed/(.)photo/layout.js and app/feed/(.)photo/[id]/page.js
      parallelRoutes: [
        {
          ...directories,
          layoutModules: [{}],
          pageModule: readParent(seen),
          params,
          routeSegments: sourcePageSegments,
          slotSegments: resolveSiblingInterceptSlotSegments(sourcePageSegments),
        },
      ],
      params,
      pathname: "/photo/1",
      routePath: "/photo/[id]",
      routeSegments: ["feed"],
    });

    expect(imageUrls(seen[0])).toEqual(["https://site.example/feed/(.)photo/opengraph-image.png"]);
  });

  it.each(["not-found", "forbidden", "unauthorized"] as const)(
    "gives a %s boundary the files of the directories down to the route",
    async (errorConvention) => {
      const routeSegments = ["dashboard", "photo"];
      const seen: Record<string, any>[] = [];

      await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
        applyFileBasedMetadata,
        boundaryModule: readParent(seen),
        boundaryParams: {},
        boundaryRouteSegments: [],
        errorConvention,
        layoutModules: [site, {}],
        layoutTreePositions: [0, 1],
        metadataRoutes: [
          socialFile("opengraph-image", ["dashboard"]),
          socialFile("twitter-image", ["dashboard", "photo"]),
        ],
        params: {},
        pathname: "/dashboard/photo",
        routePath: "/dashboard/photo",
        routeSegments,
      });

      // The layout's directory, then the page's, which has no layout.
      expect(imageUrls(seen[0])).toEqual(["https://site.example/dashboard/opengraph-image.png"]);
      expect(seen[0]?.twitter?.images).toEqual([
        { url: "https://site.example/dashboard/photo/twitter-image.png" },
      ]);
    },
  );

  it("gives a slot's not-found the slot directories' files at the slot's leaf", async () => {
    const routeSegments = ["dashboard"];
    const layoutTreePositions = [0, 1];
    const params = {};
    const seen: Record<string, any>[] = [];
    const parallelBranches = resolveActiveParallelRouteHeadInputs<Record<string, unknown>>({
      layoutTreePositions,
      params,
      routeSegments,
      slots: {
        modal: {
          layout: {},
          layoutIndex: 1,
          // app/dashboard/@modal/not-found.js
          notFound: readParent(seen),
          notFoundTreePosition: 0,
          page: {},
          routeSegments: ["photo"],
        },
      },
    });

    await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: null,
      boundaryParams: params,
      boundaryRouteSegments: [],
      errorConvention: "not-found",
      layoutModules: [site, {}],
      layoutTreePositions,
      metadataRoutes: [socialFile("opengraph-image", ["dashboard", "@modal", "photo"])],
      parallelBranches,
      params,
      pathname: "/dashboard",
      routePath: "/dashboard",
      routeSegments,
    });

    // Next.js appends the convention at every leaf; the slot's comes last.
    expect(imageUrls(seen.at(-1))).toEqual([
      "https://site.example/dashboard/photo/opengraph-image.png",
    ]);
  });

  // A slot's own params, such as a mirrored slot's `[member]`, can hold values
  // the route's don't; Next.js fills each segment's files with the params
  // known down to it (`currentParams` in resolveMetadataItemsImpl).
  function memberImage(): MetadataFileRoute {
    return {
      type: "opengraph-image",
      isDynamic: true,
      filePath: "/app/dashboard/@sidebar/[member]/opengraph-image.tsx",
      routePrefix: "/dashboard/[member]",
      routeSegments: ["dashboard", "@sidebar", "[member]"],
      servedUrl: "/dashboard/[member]/opengraph-image",
      contentType: "image/png",
      module: {},
    };
  }

  it("fills a slot's file URLs with the slot's own params", async () => {
    const routeSegments = ["dashboard"];
    const layoutTreePositions = [0, 1];
    const params = {};
    const seen: Record<string, any>[] = [];
    const parallelRoutes = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params,
      routeSegments,
      slotParams: { sidebar: { member: "alice" } },
      slots: {
        sidebar: { layoutIndex: 1, page: readParent(seen), routeSegments: ["[member]"] },
      },
    }).map((input) => input.head);

    await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [site, {}],
      layoutTreePositions,
      metadataRoutes: [memberImage()],
      pageModule: {},
      parallelRoutes,
      params,
      pathname: "/dashboard",
      routePath: "/dashboard",
      routeSegments,
    });

    expect(imageUrls(seen[0])).toEqual(["https://site.example/dashboard/alice/opengraph-image"]);
  });

  // A not-found in the slot's `[member]` folder is appended at the route's
  // leaf first, where its own folder's files still take the slot's params.
  it.each([0, 1])(
    "fills a slot's file URLs with the slot's own params in a not-found fallback (not-found at %i)",
    async (notFoundTreePosition) => {
      const routeSegments = ["dashboard"];
      const layoutTreePositions = [0, 1];
      const params = {};
      const seen: Record<string, any>[] = [];
      const parallelBranches = resolveActiveParallelRouteHeadInputs<Record<string, unknown>>({
        layoutTreePositions,
        params,
        routeSegments,
        slotParams: { sidebar: { member: "alice" } },
        slots: {
          sidebar: {
            layoutIndex: 1,
            notFound: readParent(seen),
            notFoundTreePosition,
            page: {},
            routeSegments: ["[member]"],
          },
        },
      });

      await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
        applyFileBasedMetadata,
        boundaryModule: null,
        boundaryParams: params,
        boundaryRouteSegments: [],
        errorConvention: "not-found",
        layoutModules: [site, {}],
        layoutTreePositions,
        metadataRoutes: [memberImage()],
        parallelBranches,
        params,
        pathname: "/dashboard",
        routePath: "/dashboard",
        routeSegments,
      });

      expect(imageUrls(seen.at(-1))).toEqual([
        "https://site.example/dashboard/alice/opengraph-image",
      ]);
    },
  );

  // Next.js awaits every segment's static files (resolveStaticMetadata in
  // collectMetadata), so an ancestor's failing file fails the head, even
  // where a deeper file of its kind replaces it.
  function failingRootImage(error: Error): MetadataFileRoute {
    return {
      type: "opengraph-image",
      isDynamic: true,
      filePath: "/app/opengraph-image.tsx",
      routePrefix: "",
      routeSegments: [],
      servedUrl: "/opengraph-image",
      contentType: "image/png",
      module: {
        generateImageMetadata: () => {
          throw error;
        },
      },
    };
  }

  it("fails the head with an ancestor's file that a deeper one replaces", async () => {
    const error = new Error("root image failed");
    const seen: Record<string, any>[] = [];

    await expect(
      resolveAppPageHead<Record<string, unknown>>({
        applyFileBasedMetadata,
        layoutModules: [site],
        layoutTreePositions: [0],
        metadataRoutes: [failingRootImage(error), socialFile("opengraph-image", ["blog"])],
        pageModule: readParent(seen),
        params: {},
        pathname: "/blog",
        routePath: "/blog",
        routeSegments: ["blog"],
      }),
    ).rejects.toBe(error);
    // The page still read the parent so far, without the failed file.
    expect(imageUrls(seen[0])).toEqual(["https://site.example/blog/opengraph-image.png"]);
  });

  it("fails a not-found head with an ancestor's file that a deeper one replaces", async () => {
    const error = new Error("root image failed");
    const options = {
      applyFileBasedMetadata,
      boundaryModule: readParent([]),
      boundaryParams: {},
      boundaryRouteSegments: ["blog"],
      errorConvention: "not-found" as const,
      layoutModules: [site],
      layoutTreePositions: [0],
      metadataRoutes: [failingRootImage(error), socialFile("opengraph-image", ["blog"])],
      params: {},
      pathname: "/blog",
      routePath: "/blog",
      routeSegments: ["blog"],
    };

    await expect(resolveHttpAccessFallbackMetadata<Record<string, unknown>>(options)).rejects.toBe(
      error,
    );
    // An error boundary's head logs it instead, as for the deepest file.
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(
        resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
          ...options,
          fallbackOnFileMetadataError: true,
        }),
      ).resolves.toBeTruthy();
      expect(consoleError).toHaveBeenCalledWith(expect.any(String), error);
    } finally {
      consoleError.mockRestore();
    }
  });

  // A later generateMetadata() that rejects never runs in Next.js once an
  // earlier item's files failed: collectMetadata awaits every item's
  // resolveStaticMetadata before accumulateMetadata starts any resolver.
  function readParentThenThrow(error: Error) {
    return {
      async generateMetadata(_props: unknown, parent: Promise<Record<string, any>>) {
        await parent;
        throw error;
      },
    };
  }

  it("fails the head with an earlier file over a later generateMetadata() error", async () => {
    const fileError = new Error("root image failed");
    const pageError = new Error("page metadata failed");
    const options = {
      applyFileBasedMetadata,
      layoutModules: [site],
      layoutTreePositions: [0],
      metadataRoutes: [failingRootImage(fileError), socialFile("opengraph-image", ["blog"])],
      pageModule: readParentThenThrow(pageError),
      params: {},
      pathname: "/blog",
      routePath: "/blog",
      routeSegments: ["blog"],
    };

    const prepared = prepareAppPageHead<Record<string, unknown>>(options);
    await expect(prepared.metadata).rejects.toBe(fileError);
    // The root layout's files come before the page in loader-tree order.
    await expect(prepared.routeErrors).rejects.toBe(fileError);
    // An error boundary's head logs file failures, so the page's error stays.
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(
        resolveAppPageHead<Record<string, unknown>>({
          ...options,
          fallbackOnFileMetadataError: true,
        }),
      ).rejects.toBe(pageError);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("fails a not-found head with an earlier file over a later generateMetadata() error", async () => {
    const fileError = new Error("root image failed");

    await expect(
      resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
        applyFileBasedMetadata,
        boundaryModule: readParentThenThrow(new Error("not-found metadata failed")),
        boundaryParams: {},
        boundaryRouteSegments: ["blog"],
        errorConvention: "not-found",
        layoutModules: [site],
        layoutTreePositions: [0],
        metadataRoutes: [failingRootImage(fileError), socialFile("opengraph-image", ["blog"])],
        params: {},
        pathname: "/blog",
        routePath: "/blog",
        routeSegments: ["blog"],
      }),
    ).rejects.toBe(fileError);
  });
});
