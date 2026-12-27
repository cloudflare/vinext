import { describe, expect, it, vi } from "vite-plus/test";
import {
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

    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).toContain('<meta property="og:image" content="https://beta.example/beta-og.png">');
    expect(html).not.toContain("https://alpha.example/beta-og.png");
    expect(html).not.toContain("https://beta.example/alpha-og.png");
  });
});

function slotImage(
  type: "opengraph-image" | "twitter-image",
  routeSegments: string[],
  servedUrl: string,
): MetadataFileRoute {
  return {
    ...socialFile(type, routeSegments),
    filePath: `/app/${routeSegments.join("/")}${servedUrl}`,
    servedUrl,
    headData: { kind: type === "twitter-image" ? "twitter" : "openGraph", href: servedUrl },
  };
}

async function resolveDashboardHead(options: {
  metadataRoutes: MetadataFileRoute[];
  routeSegments?: string[];
  slots: Record<
    string,
    { layout?: Record<string, unknown>; page: Record<string, unknown>; pageTreePosition?: number }
  >;
}): Promise<string> {
  const routeSegments = options.routeSegments ?? ["dashboard"];
  const layoutTreePositions = [1];
  const params = {};
  const slots = Object.fromEntries(
    Object.entries(options.slots).map(([name, slot]) => [
      name,
      {
        layout: slot.layout,
        layoutIndex: 0,
        page: slot.page,
        pageTreePosition: slot.pageTreePosition,
        routeSegments: routeSegments.slice(1),
      },
    ]),
  );
  const parallelRoutes = resolveActiveParallelRouteHeadInputs({
    layoutTreePositions,
    params,
    routeSegments,
    slots,
  }).map((input) => input.head);

  const pathname = `/${routeSegments.join("/")}`;
  const result = await resolveAppPageHead<Record<string, unknown>>({
    applyFileBasedMetadata,
    layoutModules: [{ metadata: { metadataBase: new URL("https://dashboard.example") } }],
    layoutTreePositions,
    metadataRoutes: options.metadataRoutes,
    pageModule: { metadata: { title: "Dashboard" } },
    parallelRoutes,
    params,
    pathname,
    routePath: pathname,
    routeSegments,
  });
  return renderMetadataToHtml(result.metadata as never);
}

// Next.js merges each loader-tree item on its own, `children` first and then
// the named slots, and mergeStaticMetadata (lib/metadata/resolve-metadata.ts)
// assigns target.openGraph / target.twitter with that item's image list. So a
// later item's file images replace an earlier one's, while one directory's
// files still combine.
describe("file images of several loader-tree items", () => {
  it("keeps only the later slot's og:image and twitter:image", async () => {
    const html = await resolveDashboardHead({
      metadataRoutes: [
        slotImage("opengraph-image", ["dashboard", "@alpha"], "/alpha-og.png"),
        slotImage("opengraph-image", ["dashboard", "@beta"], "/beta-og.png"),
        slotImage("twitter-image", ["dashboard", "@alpha"], "/alpha-tw.png"),
        slotImage("twitter-image", ["dashboard", "@beta"], "/beta-tw.png"),
      ],
      slots: {
        alpha: { page: { metadata: { title: "Alpha" } } },
        beta: { page: { metadata: { title: "Beta" } } },
      },
    });

    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/beta-og.png">',
    );
    expect(html).toContain(
      '<meta name="twitter:image" content="https://dashboard.example/beta-tw.png">',
    );
    expect(html).not.toContain("alpha-og.png");
    expect(html).not.toContain("alpha-tw.png");
  });

  it("keeps every image file of the later slot's directory", async () => {
    const html = await resolveDashboardHead({
      metadataRoutes: [
        slotImage("opengraph-image", ["dashboard", "@alpha"], "/alpha-og.png"),
        slotImage("opengraph-image", ["dashboard", "@beta"], "/beta-og.png"),
        slotImage("opengraph-image", ["dashboard", "@beta"], "/beta-og2.png"),
      ],
      slots: {
        alpha: { page: { metadata: { title: "Alpha" } } },
        beta: { page: { metadata: { title: "Beta" } } },
      },
    });

    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/beta-og.png">',
    );
    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/beta-og2.png">',
    );
    expect(html).not.toContain("alpha-og.png");
  });

  it("lets a slot's images replace the children page's at the same depth", async () => {
    const html = await resolveDashboardHead({
      metadataRoutes: [
        slotImage("opengraph-image", ["dashboard", "settings"], "/settings-og.png"),
        slotImage("opengraph-image", ["dashboard", "@alpha"], "/alpha-og.png"),
      ],
      routeSegments: ["dashboard", "settings"],
      slots: { alpha: { page: { metadata: { title: "Alpha" } } } },
    });

    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/alpha-og.png">',
    );
    expect(html).not.toContain("settings-og.png");
  });

  it("lets a shallower slot's images replace a deeper children page's", async () => {
    const html = await resolveDashboardHead({
      metadataRoutes: [
        slotImage("opengraph-image", ["dashboard", "settings", "deep"], "/deep-og.png"),
        slotImage("opengraph-image", ["dashboard", "@alpha"], "/alpha-og.png"),
      ],
      routeSegments: ["dashboard", "settings", "deep"],
      slots: { alpha: { page: { metadata: { title: "Alpha" } } } },
    });

    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/alpha-og.png">',
    );
    expect(html).not.toContain("deep-og.png");
  });

  it("keeps the deepest image within one branch", async () => {
    const html = await resolveDashboardHead({
      metadataRoutes: [
        slotImage("opengraph-image", ["dashboard"], "/dashboard-og.png"),
        slotImage("opengraph-image", ["dashboard", "settings", "deep"], "/deep-og.png"),
        slotImage("opengraph-image", ["dashboard", "@alpha"], "/alpha-og.png"),
        slotImage(
          "opengraph-image",
          ["dashboard", "@alpha", "settings", "deep"],
          "/alpha-deep.png",
        ),
      ],
      routeSegments: ["dashboard", "settings", "deep"],
      slots: { alpha: { page: { metadata: { title: "Alpha" } } } },
    });

    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/alpha-deep.png">',
    );
    expect(html).not.toContain("alpha-og.png");
    expect(html).not.toContain("deep-og.png");
    expect(html).not.toContain("dashboard-og.png");
  });

  // The fallback convention is appended at each active leaf, the slot's
  // included, so the slot's file images still come after the children's.
  // The boundary's own directory has no image to merge again at the leaves.
  it("lets a slot's images replace the children page's in a not-found fallback", async () => {
    const routeSegments = ["dashboard", "settings"];
    const layoutTreePositions = [1];
    const params = {};
    const parallelBranches = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params,
      routeSegments,
      slots: {
        alpha: {
          layoutIndex: 0,
          page: { metadata: { title: "Alpha" } },
          routeSegments: ["settings"],
        },
      },
    });

    const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: { metadata: { title: "Missing" } },
      boundaryParams: params,
      boundaryRouteSegments: ["dashboard"],
      errorConvention: "not-found",
      layoutModules: [{ metadata: { metadataBase: new URL("https://dashboard.example") } }],
      layoutTreePositions,
      metadataRoutes: [
        slotImage("opengraph-image", ["dashboard", "settings"], "/settings-og.png"),
        slotImage("opengraph-image", ["dashboard", "@alpha", "settings"], "/alpha-og.png"),
      ],
      parallelBranches,
      params,
      pathname: "/dashboard/settings",
      routePath: "/dashboard/settings",
      routeSegments,
    });

    const html = renderMetadataToHtml(metadata as never);
    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/alpha-og.png">',
    );
    expect(html).not.toContain("settings-og.png");
  });

  // The inherited boundary only fills the slot's leaf: the slot's file images
  // merge at their own item, before it, so they keep the slot's metadataBase.
  // Next.js 16.2.7 (Turbopack) renders https://alpha.example/... here.
  it("keeps the slot's metadataBase on its images when an inherited boundary sets another", async () => {
    const routeSegments = ["dashboard", "settings"];
    const layoutTreePositions = [1];
    const params = {};
    const parallelBranches = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params,
      routeSegments,
      slots: {
        alpha: {
          layout: { metadata: { metadataBase: new URL("https://alpha.example") } },
          layoutIndex: 0,
          page: { metadata: { title: "Alpha" } },
          routeSegments: ["settings"],
        },
      },
    });

    const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: {
        metadata: { metadataBase: new URL("https://boundary.example"), title: "Missing" },
      },
      boundaryParams: params,
      boundaryRouteSegments: ["dashboard"],
      errorConvention: "not-found",
      layoutModules: [{ metadata: { metadataBase: new URL("https://dashboard.example") } }],
      layoutTreePositions,
      metadataRoutes: [
        slotImage("opengraph-image", ["dashboard", "settings"], "/settings-og.png"),
        slotImage("opengraph-image", ["dashboard", "@alpha", "settings"], "/alpha-og.png"),
      ],
      parallelBranches,
      params,
      pathname: "/dashboard/settings",
      routePath: "/dashboard/settings",
      routeSegments,
    });

    const html = renderMetadataToHtml(metadata as never);
    expect(html).toContain(
      '<meta property="og:image" content="https://alpha.example/alpha-og.png">',
    );
    expect(html).not.toContain("settings-og.png");
  });

  // Next.js collects the slot root as [layout metadata, static files], so
  // mergeStaticMetadata skips the file for the layout's own images; the
  // inherited boundary's leaf merges after it without an openGraph.
  it("keeps a slot-root layout's file out under a deeper slot page in a not-found fallback", async () => {
    const routeSegments = ["dashboard", "foo"];
    const layoutTreePositions = [1];
    const params = {};
    const parallelBranches = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params,
      routeSegments,
      slots: {
        alpha: {
          layout: { metadata: { openGraph: { images: "/alpha-layout.png" } } },
          layoutIndex: 0,
          page: { metadata: { title: "Foo" } },
          pageTreePosition: 1,
          routeSegments: ["foo"],
        },
      },
    });

    const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: { metadata: { title: "Missing" } },
      boundaryParams: params,
      boundaryRouteSegments: ["dashboard"],
      errorConvention: "not-found",
      layoutModules: [{ metadata: { metadataBase: new URL("https://dashboard.example") } }],
      layoutTreePositions,
      metadataRoutes: [slotImage("opengraph-image", ["dashboard", "@alpha"], "/alpha-og.png")],
      parallelBranches,
      params,
      pathname: "/dashboard/foo",
      routePath: "/dashboard/foo",
      routeSegments,
    });

    const html = renderMetadataToHtml(metadata as never);
    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/alpha-layout.png">',
    );
    expect(html).not.toContain("alpha-og.png");
  });
});

// Next.js's mergeStaticMetadata (lib/metadata/resolve-metadata.ts) skips an
// item's file images when that item's own metadata sets openGraph.images /
// twitter.images, and a later item's explicit images replace what merged
// before them.
describe("a slot's explicit social images", () => {
  it("keep that slot's opengraph-image file out", async () => {
    const html = await resolveDashboardHead({
      metadataRoutes: [
        slotImage("opengraph-image", ["dashboard", "@alpha"], "/alpha-og.png"),
        slotImage("opengraph-image", ["dashboard", "@beta"], "/beta-og.png"),
      ],
      slots: {
        alpha: { page: { metadata: { title: "Alpha" } } },
        beta: { page: { metadata: { openGraph: { images: "/beta-explicit.png" } } } },
      },
    });

    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/beta-explicit.png">',
    );
    expect(html).not.toContain("beta-og.png");
    expect(html).not.toContain("alpha-og.png");
  });

  it("keep that slot's twitter-image file out", async () => {
    const html = await resolveDashboardHead({
      metadataRoutes: [
        slotImage("twitter-image", ["dashboard", "@alpha"], "/alpha-tw.png"),
        slotImage("twitter-image", ["dashboard", "@beta"], "/beta-tw.png"),
      ],
      slots: {
        alpha: { page: { metadata: { title: "Alpha" } } },
        beta: { page: { metadata: { twitter: { images: "/beta-explicit-tw.png" } } } },
      },
    });

    expect(html).toContain(
      '<meta name="twitter:image" content="https://dashboard.example/beta-explicit-tw.png">',
    );
    expect(html).not.toContain("beta-tw.png");
    expect(html).not.toContain("alpha-tw.png");
  });

  it("replace an earlier slot's file images", async () => {
    const html = await resolveDashboardHead({
      metadataRoutes: [slotImage("opengraph-image", ["dashboard", "@alpha"], "/alpha-og.png")],
      slots: {
        alpha: { page: { metadata: { title: "Alpha" } } },
        beta: { page: { metadata: { openGraph: { images: "/beta-explicit.png" } } } },
      },
    });

    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/beta-explicit.png">',
    );
    expect(html).not.toContain("alpha-og.png");
  });

  it("give way to a later slot's file images", async () => {
    const html = await resolveDashboardHead({
      metadataRoutes: [slotImage("opengraph-image", ["dashboard", "@beta"], "/beta-og.png")],
      slots: {
        alpha: { page: { metadata: { openGraph: { images: "/alpha-explicit.png" } } } },
        beta: { page: { metadata: { title: "Beta" } } },
      },
    });

    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/beta-og.png">',
    );
    expect(html).not.toContain("alpha-explicit.png");
  });

  // The file merges with the slot-root layout's item, which sets its own
  // images; the deeper slot page merges after it without an openGraph.
  it("keep a slot-root layout's file out under a deeper slot page", async () => {
    const html = await resolveDashboardHead({
      metadataRoutes: [slotImage("opengraph-image", ["dashboard", "@alpha"], "/alpha-og.png")],
      routeSegments: ["dashboard", "foo"],
      slots: {
        alpha: {
          layout: { metadata: { openGraph: { images: "/alpha-layout.png" } } },
          page: { metadata: { title: "Foo" } },
          pageTreePosition: 1,
        },
      },
    });

    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/alpha-layout.png">',
    );
    expect(html).not.toContain("alpha-og.png");
  });
});

// Next.js's mergeMetadata replaces the whole openGraph / twitter object with a
// later item's own value, so one without `images` still drops the file images
// merged before it.
describe("a later slot's social metadata without images", () => {
  it.each([
    ["a title-only openGraph", { openGraph: { title: "Beta" } }],
    ["a null openGraph", { openGraph: null }],
  ])("drops an earlier slot's opengraph-image file for %s", async (_, metadata) => {
    const html = await resolveDashboardHead({
      metadataRoutes: [slotImage("opengraph-image", ["dashboard", "@alpha"], "/alpha-og.png")],
      slots: {
        alpha: { page: { metadata: { title: "Alpha" } } },
        beta: { page: { metadata } },
      },
    });

    expect(html).not.toContain("og:image");
    expect(html).not.toContain("alpha-og.png");
  });

  it("drops an earlier slot's twitter-image file for a title-only twitter", async () => {
    const html = await resolveDashboardHead({
      metadataRoutes: [slotImage("twitter-image", ["dashboard", "@alpha"], "/alpha-tw.png")],
      slots: {
        alpha: { page: { metadata: { title: "Alpha" } } },
        beta: { page: { metadata: { twitter: { title: "Beta" } } } },
      },
    });

    expect(html).toContain('<meta name="twitter:title" content="Beta">');
    expect(html).not.toContain("twitter:image");
    expect(html).not.toContain("alpha-tw.png");
  });

  it("keeps a slot's own file over its own title-only openGraph", async () => {
    const html = await resolveDashboardHead({
      metadataRoutes: [slotImage("opengraph-image", ["dashboard", "@beta"], "/beta-og.png")],
      slots: {
        alpha: { page: { metadata: { title: "Alpha" } } },
        beta: { page: { metadata: { openGraph: { title: "Beta" } } } },
      },
    });

    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/beta-og.png">',
    );
  });
});

function emptyGeneratedImage(
  type: "opengraph-image" | "twitter-image",
  routeSegments: string[],
): MetadataFileRoute {
  const servedUrl = `/${[...routeSegments.filter((s) => !s.startsWith("@")), type].join("/")}`;
  return {
    ...socialFile(type, routeSegments),
    filePath: `/app/${routeSegments.join("/")}/${type}.tsx`,
    headData: undefined,
    isDynamic: true,
    module: { default: () => null, generateImageMetadata: () => [] },
    servedUrl,
  };
}

describe("file images of several loader-tree items, edge cases", () => {
  // Next.js's collectStaticImagesFiles keeps an empty generateImageMetadata()
  // list, and mergeStaticMetadata assigns it: the later item's images are [].
  // postProcessMetadata then has twitter images, so copies none from openGraph.
  it("keeps a later slot's empty generated twitter images over an earlier slot's og image", async () => {
    const html = await resolveDashboardHead({
      metadataRoutes: [
        slotImage("opengraph-image", ["dashboard", "@alpha"], "/alpha-og.png"),
        emptyGeneratedImage("twitter-image", ["dashboard", "@beta"]),
      ],
      slots: {
        alpha: { page: { metadata: { title: "Alpha" } } },
        beta: { page: { metadata: { title: "Beta" } } },
      },
    });

    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/alpha-og.png">',
    );
    expect(html).not.toContain("twitter:image");
  });

  it("keeps a later slot's empty generated og images over an earlier slot's", async () => {
    const html = await resolveDashboardHead({
      metadataRoutes: [emptyGeneratedImage("opengraph-image", ["dashboard", "@beta"])],
      slots: {
        alpha: {
          page: { metadata: { openGraph: { images: "/alpha-og.png" }, title: "Alpha" } },
        },
        beta: { page: { metadata: { title: "Beta" } } },
      },
    });

    expect(html).not.toContain("alpha-og.png");
    expect(html).not.toContain("og:image");
    expect(html).not.toContain("twitter:image");
  });

  // Next.js's collectMetadata resolves every loader-tree item's
  // staticFilesMetadata before mergeStaticMetadata replaces an earlier
  // item's images, so an earlier slot's generateImageMetadata() still runs.
  it("still runs an earlier slot's replaced generateImageMetadata", async () => {
    const generateImageMetadata = vi.fn(() => {
      throw new Error("alpha generateImageMetadata failed");
    });
    const alphaImage: MetadataFileRoute = {
      ...emptyGeneratedImage("opengraph-image", ["dashboard", "@alpha"]),
      module: { default: () => null, generateImageMetadata },
    };

    await expect(
      resolveDashboardHead({
        metadataRoutes: [
          alphaImage,
          slotImage("opengraph-image", ["dashboard", "@beta"], "/beta-og.png"),
        ],
        slots: {
          alpha: { page: { metadata: { title: "Alpha" } } },
          beta: { page: { metadata: { title: "Beta" } } },
        },
      }),
    ).rejects.toThrow("alpha generateImageMetadata failed");
    expect(generateImageMetadata).toHaveBeenCalledTimes(1);
  });

  // collectMetadata awaits each item in loader-tree order, so @alpha's
  // generator runs first, its failure is the one reported, and @beta's never
  // starts.
  it("runs replaced and kept generateImageMetadata in loader-tree order", async () => {
    const calls: string[] = [];
    const failingImage = (slot: string): MetadataFileRoute => ({
      ...emptyGeneratedImage("opengraph-image", ["dashboard", `@${slot}`]),
      module: {
        default: () => null,
        generateImageMetadata: () => {
          calls.push(slot);
          throw new Error(`${slot} generateImageMetadata failed`);
        },
      },
    });

    await expect(
      resolveDashboardHead({
        metadataRoutes: [failingImage("beta"), failingImage("alpha")],
        slots: {
          alpha: { page: { metadata: { title: "Alpha" } } },
          beta: { page: { metadata: { title: "Beta" } } },
        },
      }),
    ).rejects.toThrow("alpha generateImageMetadata failed");
    expect(calls).toEqual(["alpha"]);
  });

  // An unmatched slot renders its default.tsx as Next.js's `__DEFAULT__`
  // segment, which carries none of the slot directory's files, so its leaf
  // never puts the slot's images after the children branch's.
  // The slot's own layout is no part of that segment either, so no file image
  // merges at it.
  it.each([
    ["without", undefined],
    ["with", { metadata: { description: "Alpha layout" } }],
  ])(
    "keeps the children page's images over an unmatched slot's, %s a slot layout, in a not-found fallback",
    async (_, slotLayout) => {
      const routeSegments = ["dashboard", "settings"];
      const layoutTreePositions = [1];
      const params = {};
      const parallelBranches = resolveActiveParallelRouteHeadInputs({
        layoutTreePositions,
        params,
        routeSegments,
        slots: { alpha: { layout: slotLayout, layoutIndex: 0, page: null, routeSegments: null } },
      });

      const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
        applyFileBasedMetadata,
        boundaryModule: { metadata: { title: "Missing" } },
        boundaryParams: params,
        boundaryRouteSegments: ["dashboard"],
        errorConvention: "not-found",
        layoutModules: [{ metadata: { metadataBase: new URL("https://dashboard.example") } }],
        layoutTreePositions,
        metadataRoutes: [
          slotImage("opengraph-image", ["dashboard", "settings"], "/settings-og.png"),
          slotImage("opengraph-image", ["dashboard", "@alpha"], "/alpha-og.png"),
        ],
        parallelBranches,
        params,
        pathname: "/dashboard/settings",
        routePath: "/dashboard/settings",
        routeSegments,
      });

      const html = renderMetadataToHtml(metadata as never);
      expect(html).toContain(
        '<meta property="og:image" content="https://dashboard.example/settings-og.png">',
      );
      expect(html).not.toContain("alpha-og.png");
    },
  );

  it("keeps the children page's images over an unmatched slot's with a slot layout", async () => {
    const routeSegments = ["dashboard", "settings"];
    const layoutTreePositions = [1];
    const params = {};
    const parallelRoutes = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params,
      routeSegments,
      slots: {
        alpha: {
          layout: { metadata: { description: "Alpha layout" } },
          layoutIndex: 0,
          page: null,
          routeSegments: null,
        },
      },
    }).map((input) => input.head);

    const result = await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: { metadataBase: new URL("https://dashboard.example") } }],
      layoutTreePositions,
      metadataRoutes: [
        slotImage("opengraph-image", ["dashboard", "settings"], "/settings-og.png"),
        slotImage("opengraph-image", ["dashboard", "@alpha"], "/alpha-og.png"),
      ],
      pageModule: { metadata: { title: "Settings" } },
      parallelRoutes,
      params,
      pathname: "/dashboard/settings",
      routePath: "/dashboard/settings",
      routeSegments,
    });

    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/settings-og.png">',
    );
    expect(html).not.toContain("alpha-og.png");
  });

  // With no other image to replace them, an unmatched slot's files are still
  // neither run nor kept: the `__DEFAULT__` node carries none of them.
  it("never runs or keeps an unmatched slot's only file images", async () => {
    const generateImageMetadata = vi.fn(() => [{ id: "alpha" }]);
    const parallelRoutes = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions: [1],
      params: {},
      routeSegments: ["dashboard"],
      slots: { alpha: { layoutIndex: 0, page: null, routeSegments: null } },
    }).map((input) => input.head);

    const result = await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [{ metadata: {} }],
      layoutTreePositions: [1],
      metadataRoutes: [
        {
          ...emptyGeneratedImage("opengraph-image", ["dashboard", "@alpha"]),
          module: { default: () => null, generateImageMetadata },
        },
        slotImage("twitter-image", ["dashboard", "@alpha"], "/alpha-twitter.png"),
      ],
      pageModule: { metadata: { title: "Dashboard" } },
      parallelRoutes,
      params: {},
      pathname: "/dashboard",
      routePath: "/dashboard",
      routeSegments: ["dashboard"],
    });

    const html = renderMetadataToHtml(result.metadata as never);
    expect(html).not.toContain("og:image");
    expect(html).not.toContain("twitter:image");
    expect(generateImageMetadata).not.toHaveBeenCalled();
  });

  // @alpha's not-found fills every leaf. @beta's file image merges at @beta's
  // item, after @alpha's leaf and before @beta's own, so it takes the base of
  // @alpha's boundary, not the root's or its own leaf's.
  it("gives a later slot's image the metadataBase of the boundary before its item", async () => {
    const routeSegments = ["dashboard"];
    const layoutTreePositions = [1];
    const params = {};
    const parallelBranches = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params,
      routeSegments,
      slots: {
        alpha: {
          layoutIndex: 0,
          notFound: {
            metadata: { metadataBase: new URL("https://alpha-missing.example"), title: "Gone" },
          },
          notFoundTreePosition: 0,
          page: { metadata: { title: "Alpha" } },
          routeSegments: [],
        },
        beta: { layoutIndex: 0, page: { metadata: { title: "Beta" } }, routeSegments: [] },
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
      metadataRoutes: [slotImage("opengraph-image", ["dashboard", "@beta"], "/beta-og.png")],
      parallelBranches,
      params,
      pathname: "/dashboard",
      routePath: "/dashboard",
      routeSegments,
    });

    const html = renderMetadataToHtml(metadata as never);
    expect(metadata?.title).toBe("Gone");
    expect(html).toContain(
      '<meta property="og:image" content="https://alpha-missing.example/beta-og.png">',
    );
  });
});

// Next.js's errorMetadataItem holds the boundary's metadata and the static
// files of the boundary's own directory (collectMetadata), and
// resolveMetadataItemsImpl appends it at every leaf. So those files merge
// again with the last leaf, while any other file merges at its own item.
// Each expectation is what Next.js 16.2.7 (Turbopack) renders for that tree.
describe("file images of an HTTP-access fallback boundary's directory", () => {
  async function resolveFallbackHead(options: {
    boundaryMetadata?: Record<string, unknown>;
    boundaryRouteSegments: string[];
    layoutMetadata: Record<string, unknown>;
    layoutTreePosition: number;
    metadataRoutes: MetadataFileRoute[];
    routeSegments: string[];
    slots?: Parameters<typeof resolveActiveParallelRouteHeadInputs>[0]["slots"];
    intercept?: Partial<Parameters<typeof resolveActiveParallelRouteHeadInputs>[0]>;
    fileMetadataRouteSegments?: string[];
  }): Promise<string> {
    const layoutTreePositions = [options.layoutTreePosition];
    const params = {};
    const pathname = `/${options.routeSegments.join("/")}`;
    const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: { metadata: { title: "Missing", ...options.boundaryMetadata } },
      boundaryParams: params,
      boundaryRouteSegments: options.boundaryRouteSegments,
      errorConvention: "not-found",
      fileMetadataRouteSegments: options.fileMetadataRouteSegments,
      layoutModules: [{ metadata: options.layoutMetadata }],
      layoutTreePositions,
      metadataRoutes: options.metadataRoutes,
      parallelBranches: resolveActiveParallelRouteHeadInputs({
        layoutTreePositions,
        params,
        routeSegments: options.routeSegments,
        slots: options.slots ?? null,
        ...options.intercept,
      }),
      params,
      pathname,
      routePath: pathname,
      routeSegments: options.routeSegments,
    });
    return renderMetadataToHtml(metadata as never);
  }

  it("keeps the boundary directory's image over a later slot's", async () => {
    const html = await resolveFallbackHead({
      boundaryRouteSegments: ["dashboard", "settings"],
      layoutMetadata: { metadataBase: new URL("https://dashboard.example") },
      layoutTreePosition: 1,
      metadataRoutes: [
        slotImage("opengraph-image", ["dashboard", "settings"], "/settings-og.png"),
        slotImage("opengraph-image", ["dashboard", "@alpha", "settings"], "/alpha-og.png"),
      ],
      routeSegments: ["dashboard", "settings"],
      slots: {
        alpha: {
          layoutIndex: 0,
          page: { metadata: { title: "Alpha" } },
          routeSegments: ["settings"],
        },
      },
    });

    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/settings-og.png">',
    );
    expect(html).not.toContain("alpha-og.png");
  });

  // errorMetadataItem is one array that collectMetadata overwrites in place,
  // so @alpha's nested boundary, the last found, fills @beta's later leaf too,
  // with the files of its own directory, not of @alpha's root.
  it("keeps a nested slot boundary directory's image over a later slot's", async () => {
    const html = await resolveFallbackHead({
      boundaryRouteSegments: ["dashboard"],
      layoutMetadata: { metadataBase: new URL("https://dashboard.example") },
      layoutTreePosition: 1,
      metadataRoutes: [
        slotImage("opengraph-image", ["dashboard", "@alpha", "settings"], "/alpha-og.png"),
        slotImage("opengraph-image", ["dashboard", "@beta", "settings"], "/beta-og.png"),
      ],
      routeSegments: ["dashboard", "settings"],
      slots: {
        alpha: {
          layoutIndex: 0,
          notFound: { metadata: { title: "Alpha missing" } },
          notFoundTreePosition: 1,
          page: { metadata: { title: "Alpha" } },
          routeSegments: ["settings"],
        },
        beta: {
          layoutIndex: 0,
          page: { metadata: { title: "Beta" } },
          routeSegments: ["settings"],
        },
      },
    });

    expect(html).toContain("<title>Alpha missing</title>");
    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/alpha-og.png">',
    );
    expect(html).not.toContain("beta-og.png");
  });

  // A slot route keeps an `@children` folder as its `(__SLOT__)` segment;
  // the boundary's directory is the folder, as its file image routes name it.
  it("keeps a nested @children slot boundary directory's image over a later slot's", async () => {
    const html = await resolveFallbackHead({
      boundaryRouteSegments: ["dashboard"],
      layoutMetadata: { metadataBase: new URL("https://dashboard.example") },
      layoutTreePosition: 1,
      metadataRoutes: [
        slotImage("opengraph-image", ["dashboard", "@alpha", "@children"], "/alpha-og.png"),
        slotImage("opengraph-image", ["dashboard", "@beta"], "/beta-og.png"),
      ],
      routeSegments: ["dashboard"],
      slots: {
        alpha: {
          pageDirectorySegments: ["@children"],
          layoutIndex: 0,
          // app/dashboard/@alpha/@children/not-found.js
          notFound: { metadata: { title: "Alpha missing" } },
          notFoundTreePosition: 1,
          page: { metadata: { title: "Alpha" } },
          routeSegments: ["(__SLOT__)"],
        },
        beta: {
          layoutIndex: 0,
          page: { metadata: { title: "Beta" } },
          routeSegments: [],
        },
      },
    });

    expect(html).toContain("<title>Alpha missing</title>");
    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/alpha-og.png">',
    );
    expect(html).not.toContain("beta-og.png");
  });

  // A route group literally named `(__SLOT__)` has no `@children` folder to
  // name, so its boundary's directory keeps the group's own name.
  it("keeps a literal (__SLOT__) route group boundary directory's image over a later slot's", async () => {
    const html = await resolveFallbackHead({
      boundaryRouteSegments: ["dashboard"],
      layoutMetadata: { metadataBase: new URL("https://dashboard.example") },
      layoutTreePosition: 1,
      metadataRoutes: [
        slotImage("opengraph-image", ["dashboard", "@alpha", "(__SLOT__)"], "/alpha-og.png"),
        slotImage("opengraph-image", ["dashboard", "@beta"], "/beta-og.png"),
      ],
      // The synthetic route of the slot's sub-page keeps its route group.
      routeSegments: ["dashboard", "(__SLOT__)", "settings"],
      slots: {
        alpha: {
          pageDirectorySegments: ["(__SLOT__)", "settings"],
          layoutIndex: 0,
          // app/dashboard/@alpha/(__SLOT__)/not-found.js beside
          // app/dashboard/@alpha/(__SLOT__)/settings/page.js
          notFound: { metadata: { title: "Alpha missing" } },
          notFoundTreePosition: 1,
          page: { metadata: { title: "Alpha" } },
          routeSegments: ["(__SLOT__)", "settings"],
        },
        beta: {
          layoutIndex: 0,
          page: { metadata: { title: "Beta" } },
          routeSegments: [],
        },
      },
    });

    expect(html).toContain("<title>Alpha missing</title>");
    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/alpha-og.png">',
    );
    expect(html).not.toContain("beta-og.png");
  });

  // The same for a not-found inside a slot intercept: its directory keeps the
  // interception marker, as the intercept's file image routes do.
  it("keeps a nested slot intercept boundary directory's image over a later slot's", async () => {
    const html = await resolveFallbackHead({
      boundaryRouteSegments: ["dashboard"],
      // The intercept's own image files apply through its source page.
      fileMetadataRouteSegments: ["dashboard", "@modal", "foo", "(.)video"],
      intercept: {
        interceptBranchSegments: ["foo", "video"],
        interceptNotFound: { metadata: { title: "Video missing" } },
        interceptNotFoundBranchSegments: ["foo", "video"],
        interceptNotFoundTreePosition: 2,
        interceptPage: { metadata: { title: "Video" } },
        interceptSlotKey: "modal",
        interceptSourcePageSegments: ["dashboard", "@modal", "foo", "(.)video"],
      },
      layoutMetadata: { metadataBase: new URL("https://dashboard.example") },
      layoutTreePosition: 1,
      metadataRoutes: [
        slotImage("opengraph-image", ["dashboard", "@modal", "foo", "(.)video"], "/video-og.png"),
        slotImage("opengraph-image", ["dashboard", "@zeta"], "/zeta-og.png"),
      ],
      routeSegments: ["dashboard"],
      slots: {
        modal: { layoutIndex: 0 },
        zeta: { layoutIndex: 0, page: { metadata: { title: "Zeta" } }, routeSegments: [] },
      },
    });

    expect(html).toContain("<title>Video missing</title>");
    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/video-og.png">',
    );
    expect(html).not.toContain("zeta-og.png");
  });

  it("keeps the root boundary's image over a deeper page's", async () => {
    const html = await resolveFallbackHead({
      boundaryMetadata: { title: "Root missing" },
      boundaryRouteSegments: [],
      layoutMetadata: { metadataBase: new URL("https://root.example") },
      layoutTreePosition: 0,
      metadataRoutes: [
        slotImage("opengraph-image", [], "/root-og.png"),
        slotImage("opengraph-image", ["blog"], "/blog-og.png"),
      ],
      routeSegments: ["blog", "post"],
    });

    expect(html).toContain('<meta property="og:image" content="https://root.example/root-og.png">');
    expect(html).not.toContain("blog-og.png");
  });

  it("keeps the boundary's metadataBase off a deeper page's image", async () => {
    const html = await resolveFallbackHead({
      boundaryMetadata: { metadataBase: new URL("https://boundary.example") },
      boundaryRouteSegments: ["dashboard"],
      layoutMetadata: { metadataBase: new URL("https://dashboard.example") },
      layoutTreePosition: 1,
      metadataRoutes: [slotImage("opengraph-image", ["dashboard", "settings"], "/settings-og.png")],
      routeSegments: ["dashboard", "settings"],
    });

    expect(html).toContain(
      '<meta property="og:image" content="https://dashboard.example/settings-og.png">',
    );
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
    const directories = resolveSiblingInterceptDirectories({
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

  it("gives a sibling intercept's page the files of a layout-less folder above its marker", async () => {
    const sourcePageSegments = ["feed", "(.)photo", "[id]"];
    const params = { id: "1" };
    const seen: Record<string, any>[] = [];

    await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      // app/layout.js only: app/feed/ holds an image but no layout.
      layoutModules: [site],
      layoutTreePositions: [0],
      metadataRoutes: [
        socialFile("opengraph-image", ["feed"]),
        socialFile("twitter-image", ["feed", "(.)photo"]),
      ],
      // app/feed/(.)photo/[id]/page.js
      parallelRoutes: [
        {
          ...resolveSiblingInterceptDirectories({ layoutSegments: [], sourcePageSegments }),
          layoutModules: [],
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

    expect(imageUrls(seen[0])).toEqual(["https://site.example/feed/opengraph-image.png"]);
    expect(seen[0]?.twitter?.images).toEqual([
      { url: "https://site.example/feed/(.)photo/twitter-image.png" },
    ]);
  });

  it("gives a sibling intercept's not-found the files of a layout-less folder above its marker", async () => {
    const sourcePageSegments = ["feed", "(.)photo", "[id]"];
    const params = { id: "1" };
    const seen: Record<string, any>[] = [];

    await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      // app/not-found.js
      boundaryModule: readParent(seen),
      boundaryParams: {},
      boundaryRouteSegments: [],
      errorConvention: "not-found",
      layoutModules: [site],
      layoutTreePositions: [0],
      metadataRoutes: [socialFile("opengraph-image", ["feed"])],
      params,
      pathname: "/photo/1",
      primaryParallelBranch: {
        head: {
          ...resolveSiblingInterceptDirectories({ layoutSegments: [], sourcePageSegments }),
          layoutModules: [],
          pageModule: {},
          params,
          routeSegments: sourcePageSegments,
          slotSegments: resolveSiblingInterceptSlotSegments(sourcePageSegments),
        },
        ownerTreePosition: 1,
      },
      routePath: "/photo/[id]",
      routeSegments: ["feed"],
    });

    expect(imageUrls(seen[0])).toEqual(["https://site.example/feed/opengraph-image.png"]);
  });

  it("does not count a not-found's own folder as merging the folders above it", async () => {
    const sourcePageSegments = ["feed", "(.)photo", "[id]"];
    const params = { id: "1" };
    const seen: Record<string, any>[] = [];

    await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: {},
      boundaryParams: {},
      boundaryRouteSegments: [],
      errorConvention: "not-found",
      layoutModules: [site],
      layoutTreePositions: [0],
      // app/feed/(.)photo/ holds an image, shared by the intercept's two slots.
      metadataRoutes: [socialFile("opengraph-image", ["feed", "(.)photo"])],
      // app/feed/(.)photo/@modal/layout.js reads its parent; the deeper
      // app/feed/(.)photo/[id]/@team slot is unmatched.
      parallelBranches: [
        {
          head: {
            layoutDirectories: [["feed", "(.)photo", "@modal"]],
            layoutModules: [readParent(seen)],
            layoutTreePositions: [0],
            pageDirectory: ["feed", "(.)photo", "@modal"],
            pageModule: {},
            params,
            routeSegments: [],
            slotSegments: ["feed", "(.)photo", "@modal"],
            slotTreePositions: [0],
          },
          ownerTreePosition: 2,
        },
        {
          head: {
            layoutModules: [],
            params,
            routeSegments: [],
            slotSegments: ["feed", "(.)photo", "[id]", "@team"],
          },
          ownerTreePosition: 3,
        },
      ],
      params,
      pathname: "/photo/1",
      // A sibling intercept whose directories couldn't be named, with
      // app/feed/(.)photo/[id]/not-found.js.
      primaryParallelBranch: {
        head: {
          layoutModules: [],
          pageModule: {},
          params,
          routeSegments: sourcePageSegments,
          slotSegments: resolveSiblingInterceptSlotSegments(sourcePageSegments),
        },
        notFoundModule: {},
        notFoundSegments: sourcePageSegments,
        ownerTreePosition: 1,
      },
      routePath: "/photo/[id]",
      routeSegments: ["feed"],
    });

    expect(imageUrls(seen[0])).toEqual(["https://site.example/feed/(.)photo/opengraph-image.png"]);
  });

  it("does not count a merged folder on another path as above a later slot", async () => {
    const params = { tab: "a" };
    const seen: Record<string, any>[] = [];

    await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: {},
      boundaryParams: {},
      boundaryRouteSegments: [],
      errorConvention: "not-found",
      layoutModules: [site, {}],
      layoutTreePositions: [0, 1],
      // app/dashboard/settings/ holds an image, above the @zeta slot.
      metadataRoutes: [socialFile("opengraph-image", ["dashboard", "settings"])],
      parallelBranches: [
        // app/dashboard/settings/[tab]/@team is unmatched.
        {
          head: {
            layoutModules: [],
            params,
            routeSegments: [],
            slotSegments: ["dashboard", "settings", "[tab]", "@team"],
          },
          ownerTreePosition: 3,
        },
        // app/dashboard/settings/@zeta/layout.js reads its parent.
        {
          head: {
            layoutDirectories: [["dashboard", "settings", "@zeta"]],
            layoutModules: [readParent(seen)],
            layoutTreePositions: [0],
            pageDirectory: ["dashboard", "settings", "@zeta"],
            pageModule: {},
            params,
            routeSegments: [],
            slotSegments: ["dashboard", "settings", "@zeta"],
            slotTreePositions: [0],
          },
          ownerTreePosition: 2,
        },
      ],
      params,
      pathname: "/dashboard/settings",
      // A sibling intercept whose directories couldn't be named, with
      // app/dashboard/(.)photo/not-found.js.
      primaryParallelBranch: {
        head: {
          layoutModules: [],
          pageModule: {},
          params,
          routeSegments: ["dashboard", "(.)photo"],
          slotSegments: resolveSiblingInterceptSlotSegments(["dashboard", "(.)photo"]),
        },
        notFoundModule: {},
        notFoundSegments: ["dashboard", "(.)photo"],
        ownerTreePosition: 1,
      },
      routePath: "/dashboard/settings",
      routeSegments: ["dashboard", "settings"],
    });

    expect(imageUrls(seen[0])).toEqual([
      "https://site.example/dashboard/settings/opengraph-image.png",
    ]);
  });

  it("gives a slot's root page in a route group the group folder's files", async () => {
    const routeSegments = ["dashboard"];
    const layoutTreePositions = [0, 1];
    const params = {};
    const slotPage: Record<string, any>[] = [];
    const parallelRoutes = resolveActiveParallelRouteHeadInputs({
      layoutTreePositions,
      params,
      routeSegments,
      slots: {
        modal: {
          // app/dashboard/@modal/(group)/page.js, as the route graph gives it.
          pageDirectorySegments: ["(group)"],
          layoutIndex: 1,
          page: readParent(slotPage),
          pageTreePosition: 1,
          routeSegments: [],
        },
      },
    }).map((input) => input.head);

    await resolveAppPageHead<Record<string, unknown>>({
      applyFileBasedMetadata,
      layoutModules: [site, {}],
      layoutTreePositions,
      metadataRoutes: [
        socialFile("opengraph-image", ["dashboard", "@modal"]),
        socialFile("opengraph-image", ["dashboard", "@modal", "(group)"]),
      ],
      pageModule: {},
      parallelRoutes,
      params,
      pathname: "/dashboard",
      routePath: "/dashboard",
      routeSegments,
    });

    expect(imageUrls(slotPage[0])).toEqual([
      "https://site.example/dashboard/(group)/opengraph-image.png",
    ]);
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

  // In the final head every leaf takes the last convention on the walk, so
  // @alpha's leaf runs @beta's not-found: @alpha's own files still fill
  // their URLs with @alpha's params, not the convention's.
  it("fills a slot's file URLs with its own params under another slot's not-found", async () => {
    const routeSegments = ["dashboard"];
    const layoutTreePositions = [0, 1];
    const params = {};
    const seen: Record<string, any>[] = [];
    const parallelBranches = resolveActiveParallelRouteHeadInputs<Record<string, unknown>>({
      layoutTreePositions,
      params,
      routeSegments,
      slotParams: { alpha: { member: "alice" }, beta: { member: "bob" } },
      slots: {
        alpha: { layoutIndex: 1, page: {}, routeSegments: ["[member]"] },
        beta: {
          layoutIndex: 1,
          notFound: readParent(seen),
          notFoundTreePosition: 1,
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
      metadataRoutes: [
        {
          ...memberImage(),
          filePath: "/app/dashboard/@alpha/[member]/opengraph-image.tsx",
          routeSegments: ["dashboard", "@alpha", "[member]"],
        },
      ],
      parallelBranches,
      params,
      pathname: "/dashboard",
      routePath: "/dashboard",
      routeSegments,
    });

    // The convention runs at the route's leaf, then at @alpha's and @beta's.
    expect(seen.map(imageUrls)).toEqual([
      [],
      ["https://site.example/dashboard/alice/opengraph-image"],
      ["https://site.example/dashboard/alice/opengraph-image"],
    ]);
  });

  // Next.js's walk pushes every segment's files, with or without a
  // convention module (collectMetadata), so a later slot reads them.
  it("gives a later slot the route leaf's files in a fallback with no convention", async () => {
    const routeSegments = ["dashboard", "photo"];
    const layoutTreePositions = [0, 1];
    const params = {};
    const seen: Record<string, any>[] = [];
    const parallelBranches = resolveActiveParallelRouteHeadInputs<Record<string, unknown>>({
      layoutTreePositions,
      params,
      routeSegments,
      slots: {
        modal: { layout: readParent(seen), layoutIndex: 1, page: {}, routeSegments: [] },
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
      metadataRoutes: [socialFile("opengraph-image", ["dashboard", "photo"])],
      parallelBranches,
      params,
      pathname: "/dashboard/photo",
      routePath: "/dashboard/photo",
      routeSegments,
    });

    expect(imageUrls(seen[0])).toEqual([
      "https://site.example/dashboard/photo/opengraph-image.png",
    ]);
  });

  // The leaf is Next.js's `__PAGE__` item, `[null, pageFolderFiles]` under an
  // error convention, pushed before the `[null, null]` error item. Its file
  // replaces the same folder's layout images before a later slot reads them.
  it("gives a later slot the page folder's file over its layout's explicit images in a fallback with no convention", async () => {
    const routeSegments = ["dashboard"];
    const layoutTreePositions = [0, 1];
    const params = {};
    const seen: Record<string, any>[] = [];
    const parallelBranches = resolveActiveParallelRouteHeadInputs<Record<string, unknown>>({
      layoutTreePositions,
      params,
      routeSegments,
      slots: {
        modal: { layout: readParent(seen), layoutIndex: 1, page: {}, routeSegments: [] },
      },
    });

    await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: null,
      boundaryParams: params,
      boundaryRouteSegments: [],
      errorConvention: "not-found",
      layoutModules: [site, { metadata: { openGraph: { images: "/explicit.png" } } }],
      layoutTreePositions,
      metadataRoutes: [socialFile("opengraph-image", ["dashboard"])],
      parallelBranches,
      params,
      pathname: "/dashboard",
      routePath: "/dashboard",
      routeSegments,
    });

    expect(imageUrls(seen[0])).toEqual(["https://site.example/dashboard/opengraph-image.png"]);
  });

  // That leaf still closes its branch in the final head, so an active slot
  // with no layout keeps its folder's files there.
  it("keeps an active layout-less slot's files in a fallback head with no convention", async () => {
    const routeSegments = ["dashboard"];
    const layoutTreePositions = [0, 1];
    const params = {};
    const parallelBranches = resolveActiveParallelRouteHeadInputs<Record<string, unknown>>({
      layoutTreePositions,
      params,
      routeSegments,
      slots: { modal: { layoutIndex: 1, page: {}, routeSegments: [] } },
    });

    const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: null,
      boundaryParams: params,
      boundaryRouteSegments: [],
      errorConvention: "not-found",
      layoutModules: [site, {}],
      layoutTreePositions,
      metadataRoutes: [socialFile("opengraph-image", ["dashboard", "@modal"])],
      parallelBranches,
      params,
      pathname: "/dashboard",
      routePath: "/dashboard",
      routeSegments,
    });

    expect(imageUrls(metadata as Record<string, any>)).toEqual([
      "https://site.example/dashboard/opengraph-image.png",
    ]);
  });

  // That leaf is Next.js's `__PAGE__` item: under an error convention
  // collectMetadata reads only its layout, none, so it is `[null, files]`
  // with the page folder's files (next-app-loader attaches them to the page
  // segment too). mergeStaticMetadata merges them with no `images` of the
  // item's own, so the file replaces the same folder's layout images, as it
  // does with a convention or on the page itself.
  it("lets the page folder's file replace its layout's explicit images in a fallback head with no convention", async () => {
    const routeSegments = ["dashboard"];
    const layoutTreePositions = [0, 1];
    const params = {};
    const dashboardLayout = { metadata: { openGraph: { images: "/explicit.png" } } };

    const metadata = await resolveHttpAccessFallbackMetadata<Record<string, unknown>>({
      applyFileBasedMetadata,
      boundaryModule: null,
      boundaryParams: params,
      boundaryRouteSegments: [],
      errorConvention: "not-found",
      layoutModules: [site, dashboardLayout],
      layoutTreePositions,
      metadataRoutes: [socialFile("opengraph-image", ["dashboard"])],
      params,
      pathname: "/dashboard",
      routePath: "/dashboard",
      routeSegments,
    });

    expect(imageUrls(metadata as Record<string, any>)).toEqual([
      "https://site.example/dashboard/opengraph-image.png",
    ]);
  });
});
