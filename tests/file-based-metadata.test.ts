import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { applyFileBasedMetadata } from "../packages/vinext/src/server/file-based-metadata.js";
import { MetadataHead, type Metadata } from "../packages/vinext/src/shims/metadata.js";
import type { MetadataFileRoute } from "../packages/vinext/src/server/metadata-routes.js";

const ogHeadData = {
  kind: "openGraph",
  href: "/blog/opengraph-image.png?hash",
  type: "image/png",
  width: 1200,
  height: 630,
} as const;

// Like Next.js's resolveImages for static metadata route files, a file image
// without a metadataBase resolves against the social-image fallback base, the
// local server outside development and Vercel.
function fallbackImageUrl(path: string): string {
  return `http://localhost:${process.env.PORT || 3000}${path}`;
}

describe("applyFileBasedMetadata", () => {
  it("preserves URL metadata values while injecting file metadata", async () => {
    const metadata: Metadata = {
      metadataBase: new URL("https://example.com"),
    };
    const routes: MetadataFileRoute[] = [
      {
        type: "icon",
        isDynamic: false,
        filePath: "/tmp/app/icon.png",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/icon.png",
        contentType: "image/png",
        headData: {
          kind: "icon",
          href: "/icon.png?hash",
          type: "image/png",
          sizes: "32x32",
        },
      },
    ];

    const result = await applyFileBasedMetadata(metadata, "/", {}, routes, {
      routeSegments: [],
      metadataSources: [{ routeSegments: [], metadata }],
    });

    expect(result?.metadataBase).toBe(metadata.metadataBase);
    expect(result?.icons).toEqual({
      icon: [{ url: "/icon.png?hash", sizes: "32x32", type: "image/png" }],
    });
  });

  it("keeps explicit icon and apple metadata ahead of file icon routes", async () => {
    const metadata: Metadata = {
      icons: {
        apple: "/manual-apple.png",
        icon: "/manual-icon.png",
      },
    };
    const routes: MetadataFileRoute[] = [
      {
        type: "icon",
        isDynamic: false,
        filePath: "/tmp/app/icon.png",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/icon.png",
        contentType: "image/png",
        headData: {
          kind: "icon",
          href: "/icon.png?hash",
          type: "image/png",
          sizes: "32x32",
        },
      },
      {
        type: "apple-icon",
        isDynamic: false,
        filePath: "/tmp/app/apple-icon.png",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/apple-icon.png",
        contentType: "image/png",
        headData: {
          kind: "apple",
          href: "/apple-icon.png?hash",
          type: "image/png",
          sizes: "180x180",
        },
      },
    ];

    const result = await applyFileBasedMetadata(metadata, "/", {}, routes, {
      routeSegments: [],
      metadataSources: [{ routeSegments: [], metadata }],
    });

    expect(result?.icons).toEqual({
      apple: "/manual-apple.png",
      icon: "/manual-icon.png",
    });
  });

  it("keeps explicit shorthand icon metadata ahead of file icon routes", async () => {
    const metadata: Metadata = { icons: "/manual-icon.png" };
    const routes: MetadataFileRoute[] = [
      {
        type: "icon",
        isDynamic: false,
        filePath: "/tmp/app/icon.png",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/icon.png",
        contentType: "image/png",
        headData: {
          kind: "icon",
          href: "/icon.png?hash",
          type: "image/png",
          sizes: "32x32",
        },
      },
    ];

    const result = await applyFileBasedMetadata(metadata, "/", {}, routes, {
      routeSegments: [],
      metadataSources: [{ routeSegments: [], metadata }],
    });

    expect(result?.icons).toBe("/manual-icon.png");
  });

  it("keeps inherited explicit icon metadata ahead of leaf file icon routes", async () => {
    const parentMetadata: Metadata = { icons: "/parent-icon.png" };
    const leafMetadata: Metadata = { title: "Leaf" };
    const mergedMetadata: Metadata = { icons: "/parent-icon.png", title: "Leaf" };
    const routes: MetadataFileRoute[] = [
      {
        type: "icon",
        isDynamic: false,
        filePath: "/tmp/app/blog/icon.png",
        routePrefix: "/blog",
        routeSegments: ["blog"],
        servedUrl: "/blog/icon.png",
        contentType: "image/png",
        headData: {
          kind: "icon",
          href: "/blog/icon.png?hash",
          type: "image/png",
          sizes: "32x32",
        },
      },
    ];

    const result = await applyFileBasedMetadata(mergedMetadata, "/blog", {}, routes, {
      routeSegments: ["blog"],
      metadataSources: [
        { routeSegments: [], metadata: parentMetadata },
        { routeSegments: ["blog"], metadata: leafMetadata },
      ],
    });

    expect(result?.icons).toBe("/parent-icon.png");
  });

  it("preserves explicit shorthand icon metadata when prepending a favicon", async () => {
    const metadata: Metadata = { icons: "/manual-icon.png" };
    const routes: MetadataFileRoute[] = [
      {
        type: "favicon",
        isDynamic: false,
        filePath: "/tmp/app/favicon.ico",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/favicon.ico",
        contentType: "image/x-icon",
        headData: {
          kind: "favicon",
          href: "/favicon.ico?hash",
          type: "image/x-icon",
          sizes: "32x32",
        },
      },
    ];

    const result = await applyFileBasedMetadata(metadata, "/", {}, routes, {
      routeSegments: [],
      metadataSources: [{ routeSegments: [], metadata }],
    });

    expect(result?.icons).toEqual({
      icon: [
        { url: "/favicon.ico?hash", sizes: "32x32", type: "image/x-icon" },
        { url: "/manual-icon.png" },
      ],
    });
  });

  it("preserves explicit descriptor icon metadata when prepending a favicon", async () => {
    const metadata: Metadata = {
      icons: { url: "/manual-icon.png", sizes: "64x64", type: "image/png" },
    };
    const routes: MetadataFileRoute[] = [
      {
        type: "favicon",
        isDynamic: false,
        filePath: "/tmp/app/favicon.ico",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/favicon.ico",
        contentType: "image/x-icon",
        headData: {
          kind: "favicon",
          href: "/favicon.ico?hash",
          type: "image/x-icon",
          sizes: "32x32",
        },
      },
    ];

    const result = await applyFileBasedMetadata(metadata, "/", {}, routes, {
      routeSegments: [],
      metadataSources: [{ routeSegments: [], metadata }],
    });

    expect(result?.icons).toEqual({
      icon: [
        { url: "/favicon.ico?hash", sizes: "32x32", type: "image/x-icon" },
        { url: "/manual-icon.png", sizes: "64x64", type: "image/png" },
      ],
    });
  });

  it("lets a leaf file image replace inherited parent Open Graph images", async () => {
    const parentMetadata: Metadata = {
      openGraph: {
        description: "Parent description",
        images: ["/parent-og.png"],
        siteName: "Parent site",
        title: "Parent title",
        type: "article",
      },
    };
    const leafMetadata: Metadata = { title: "Blog" };
    const mergedMetadata: Metadata = {
      title: "Blog",
      openGraph: {
        description: "Parent description",
        images: ["/parent-og.png"],
        siteName: "Parent site",
        title: "Parent title",
        type: "article",
      },
    };
    const routes: MetadataFileRoute[] = [
      {
        type: "opengraph-image",
        isDynamic: false,
        filePath: "/tmp/app/blog/opengraph-image.png",
        routePrefix: "/blog",
        routeSegments: ["blog"],
        servedUrl: "/blog/opengraph-image.png",
        contentType: "image/png",
        headData: ogHeadData,
      },
    ];

    const result = await applyFileBasedMetadata(mergedMetadata, "/blog", {}, routes, {
      routeSegments: ["blog"],
      metadataSources: [
        { routeSegments: [], metadata: parentMetadata },
        { routeSegments: ["blog"], metadata: leafMetadata },
      ],
    });

    expect(result?.openGraph?.images).toEqual([
      {
        url: fallbackImageUrl("/blog/opengraph-image.png?hash"),
        type: "image/png",
        width: 1200,
        height: 630,
      },
    ]);
    expect(result?.openGraph?.description).toBe("Parent description");
    expect(result?.openGraph?.siteName).toBe("Parent site");
    expect(result?.openGraph?.title).toBe("Parent title");
    expect(result?.openGraph?.type).toBe("article");
  });

  it("keeps same-segment explicit Open Graph images ahead of file images", async () => {
    const leafMetadata: Metadata = { openGraph: { images: ["/manual-og.png"] } };
    const routes: MetadataFileRoute[] = [
      {
        type: "opengraph-image",
        isDynamic: false,
        filePath: "/tmp/app/blog/opengraph-image.png",
        routePrefix: "/blog",
        routeSegments: ["blog"],
        servedUrl: "/blog/opengraph-image.png",
        contentType: "image/png",
        headData: ogHeadData,
      },
    ];

    const result = await applyFileBasedMetadata(leafMetadata, "/blog", {}, routes, {
      routeSegments: ["blog"],
      metadataSources: [
        { routeSegments: ["blog"], metadata: { title: "Blog layout" } },
        { routeSegments: ["blog"], metadata: leafMetadata },
      ],
    });

    expect(result?.openGraph?.images).toEqual(["/manual-og.png"]);
  });

  // Next.js's mergeStaticMetadata merges the root file with the root layout;
  // the blog layout, merged after it, replaces it with its own images.
  it("keeps a deeper layout's explicit Open Graph images over an ancestor's file", async () => {
    const blogLayoutMetadata: Metadata = { openGraph: { images: ["/blog-layout-og.png"] } };
    const routes: MetadataFileRoute[] = [
      {
        type: "opengraph-image",
        isDynamic: false,
        filePath: "/tmp/app/opengraph-image.png",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/opengraph-image.png",
        contentType: "image/png",
        headData: { ...ogHeadData, href: "/opengraph-image.png?hash" },
      },
    ];

    const result = await applyFileBasedMetadata(blogLayoutMetadata, "/blog", {}, routes, {
      routeSegments: ["blog"],
      metadataSources: [
        { routeSegments: [], metadata: { title: "Root" } },
        { routeSegments: ["blog"], metadata: blogLayoutMetadata },
        { routeSegments: ["blog"], metadata: { title: "Blog" } },
      ],
    });

    expect(result?.openGraph?.images).toEqual(["/blog-layout-og.png"]);
  });

  // A directory without a layout or page is still a loader-tree item,
  // `[null, staticFiles]`, merged after the root layout: its file replaces the
  // root's explicit images.
  it("lets a file in a directory without a layout replace an ancestor's explicit images", async () => {
    const rootMetadata: Metadata = { openGraph: { images: ["/root-og.png"] } };
    const routes: MetadataFileRoute[] = [
      {
        type: "opengraph-image",
        isDynamic: false,
        filePath: "/tmp/app/blog/opengraph-image.png",
        routePrefix: "/blog",
        routeSegments: ["blog"],
        servedUrl: "/blog/opengraph-image.png",
        contentType: "image/png",
        headData: ogHeadData,
      },
    ];

    const result = await applyFileBasedMetadata(
      { ...rootMetadata, title: "Post" },
      "/blog/post",
      {},
      routes,
      {
        routeSegments: ["blog", "post"],
        metadataSources: [
          { routeSegments: [], metadata: rootMetadata },
          { routeSegments: ["blog", "post"], metadata: { title: "Post" } },
        ],
      },
    );

    expect(result?.openGraph?.images).toEqual([
      {
        url: fallbackImageUrl("/blog/opengraph-image.png?hash"),
        type: "image/png",
        width: 1200,
        height: 630,
      },
    ]);
  });

  // Next.js's mergeMetadata replaces the whole openGraph with the blog page's
  // own, merged after the root file: the file's images go with it.
  it("drops an ancestor's file under a later openGraph without images", async () => {
    const pageMetadata: Metadata = { openGraph: { title: "Blog" } };
    const routes: MetadataFileRoute[] = [
      {
        type: "opengraph-image",
        isDynamic: false,
        filePath: "/tmp/app/opengraph-image.png",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/opengraph-image.png",
        contentType: "image/png",
        headData: ogHeadData,
      },
    ];

    const result = await applyFileBasedMetadata(pageMetadata, "/blog", {}, routes, {
      routeSegments: ["blog"],
      metadataSources: [
        { routeSegments: [], metadata: { title: "Root" } },
        { routeSegments: ["blog"], metadata: pageMetadata },
      ],
    });

    expect(result?.openGraph).toEqual({ title: "Blog" });
  });

  // Next.js merges a directory's image files with that segment's layout and
  // page, resolved against the segment's effective metadataBase, so a deeper
  // segment's metadataBase never moves an ancestor's file image
  // (mergeStaticMetadata in packages/next/src/lib/metadata/resolve-metadata.ts).
  it("resolves file images against their own segment's metadataBase", async () => {
    const rootMetadata: Metadata = { metadataBase: new URL("https://parent.example") };
    const pageMetadata: Metadata = {
      metadataBase: new URL("https://child.example"),
      title: "Blog",
    };
    const routes: MetadataFileRoute[] = [
      {
        type: "opengraph-image",
        isDynamic: false,
        filePath: "/tmp/app/opengraph-image.png",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/opengraph-image.png",
        contentType: "image/png",
        headData: { ...ogHeadData, href: "/opengraph-image.png?hash" },
      },
      {
        type: "twitter-image",
        isDynamic: false,
        filePath: "/tmp/app/blog/twitter-image.png",
        routePrefix: "/blog",
        routeSegments: ["blog"],
        servedUrl: "/blog/twitter-image.png",
        contentType: "image/png",
        headData: { kind: "twitter", href: "/blog/twitter-image.png?hash" },
      },
    ];

    const result = await applyFileBasedMetadata(
      { ...rootMetadata, ...pageMetadata },
      "/blog",
      {},
      routes,
      {
        routeSegments: ["blog"],
        metadataSources: [
          { routeSegments: [], metadata: rootMetadata },
          { routeSegments: ["blog"], metadata: pageMetadata },
        ],
      },
    );

    expect(result?.openGraph?.images).toEqual([
      {
        url: "https://parent.example/opengraph-image.png?hash",
        type: "image/png",
        width: 1200,
        height: 630,
      },
    ]);
    expect(result?.twitter?.images).toEqual([
      { url: "https://child.example/blog/twitter-image.png?hash" },
    ]);
  });

  it("never takes a file image's metadataBase from a parallel slot beside it", async () => {
    const layoutMetadata: Metadata = { metadataBase: new URL("https://dashboard.example") };
    const modalMetadata: Metadata = { metadataBase: new URL("https://modal.example") };
    const routes: MetadataFileRoute[] = [
      {
        type: "opengraph-image",
        isDynamic: false,
        filePath: "/tmp/app/dashboard/opengraph-image.png",
        routePrefix: "/dashboard",
        routeSegments: ["dashboard"],
        servedUrl: "/dashboard/opengraph-image.png",
        contentType: "image/png",
        headData: { kind: "openGraph", href: "/dashboard/opengraph-image.png?hash" },
      },
    ];

    const result = await applyFileBasedMetadata({}, "/dashboard", {}, routes, {
      routeSegments: ["dashboard"],
      metadataSources: [
        { routeSegments: ["dashboard"], metadata: layoutMetadata },
        { routeSegments: ["dashboard", "@modal"], metadata: modalMetadata },
      ],
    });

    expect(result?.openGraph?.images).toEqual([
      { url: "https://dashboard.example/dashboard/opengraph-image.png?hash" },
    ]);
  });

  it("lets a leaf Twitter file image replace inherited parent Twitter images", async () => {
    const parentMetadata: Metadata = {
      twitter: {
        card: "summary_large_image",
        images: ["/parent-twitter.png"],
      },
    };
    const leafMetadata: Metadata = { title: "Blog" };
    const mergedMetadata: Metadata = {
      title: "Blog",
      twitter: {
        card: "summary_large_image",
        images: ["/parent-twitter.png"],
      },
    };
    const routes: MetadataFileRoute[] = [
      {
        type: "twitter-image",
        isDynamic: false,
        filePath: "/tmp/app/blog/twitter-image.png",
        routePrefix: "/blog",
        routeSegments: ["blog"],
        servedUrl: "/blog/twitter-image.png",
        contentType: "image/png",
        headData: {
          kind: "twitter",
          href: "/blog/twitter-image.png?hash",
          type: "image/png",
          width: 1200,
          height: 630,
          alt: "Twitter alt",
        },
      },
    ];

    const result = await applyFileBasedMetadata(mergedMetadata, "/blog", {}, routes, {
      routeSegments: ["blog"],
      metadataSources: [
        { routeSegments: [], metadata: parentMetadata },
        { routeSegments: ["blog"], metadata: leafMetadata },
      ],
    });

    expect(result?.twitter?.card).toBe("summary_large_image");
    expect(result?.twitter?.images).toEqual([
      {
        alt: "Twitter alt",
        height: 630,
        type: "image/png",
        url: fallbackImageUrl("/blog/twitter-image.png?hash"),
        width: 1200,
      },
    ]);
  });

  it("applies file manifest metadata over config manifest metadata", async () => {
    const metadata: Metadata = { manifest: "/manual.webmanifest" };
    const routes: MetadataFileRoute[] = [
      {
        type: "manifest",
        isDynamic: false,
        filePath: "/tmp/app/manifest.webmanifest",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/manifest.webmanifest",
        contentType: "application/manifest+json",
        headData: { kind: "manifest", href: "/manifest.webmanifest" },
      },
    ];

    const result = await applyFileBasedMetadata(metadata, "/", {}, routes, {
      routeSegments: [],
      metadataSources: [{ routeSegments: [], metadata }],
    });

    expect(result?.manifest).toBe("/manifest.webmanifest");
  });

  it("uses raw route segments so same-prefix route groups select their own file metadata", async () => {
    const routes: MetadataFileRoute[] = [
      {
        type: "opengraph-image",
        isDynamic: false,
        filePath: "/tmp/app/(marketing)/opengraph-image.png",
        routePrefix: "",
        routeSegments: ["(marketing)"],
        servedUrl: "/opengraph-image-marketing.png",
        contentType: "image/png",
        headData: { ...ogHeadData, href: "/opengraph-image-marketing.png?hash" },
      },
      {
        type: "opengraph-image",
        isDynamic: false,
        filePath: "/tmp/app/(shop)/opengraph-image.png",
        routePrefix: "",
        routeSegments: ["(shop)"],
        servedUrl: "/opengraph-image-shop.png",
        contentType: "image/png",
        headData: { ...ogHeadData, href: "/opengraph-image-shop.png?hash" },
      },
    ];

    const result = await applyFileBasedMetadata(null, "/", {}, routes, {
      routeSegments: ["(marketing)"],
      metadataSources: [{ routeSegments: ["(marketing)"], metadata: null }],
    });

    expect(result?.openGraph?.images).toEqual([
      {
        url: fallbackImageUrl("/opengraph-image-marketing.png?hash"),
        type: "image/png",
        width: 1200,
        height: 630,
      },
    ]);
  });

  it("applies metadata from an active parallel slot page", async () => {
    const routes: MetadataFileRoute[] = [
      {
        type: "opengraph-image",
        isDynamic: false,
        filePath: "/tmp/app/parallel/@parallel/opengraph-image.png",
        routePrefix: "/parallel",
        routeSegments: ["parallel", "@parallel"],
        servedUrl: "/parallel/opengraph-image-slot.png",
        contentType: "image/png",
        headData: { ...ogHeadData, href: "/parallel/opengraph-image-slot.png?hash" },
      },
    ];

    const result = await applyFileBasedMetadata(null, "/parallel", {}, routes, {
      routeSegments: ["parallel"],
      // The slot page's own source, as resolveAppPageHead passes for a matched slot.
      metadataSources: [
        { routeSegments: ["parallel"], metadata: null },
        { routeSegments: [], slotSegments: ["parallel", "@parallel"], metadata: null },
      ],
    });

    expect(result?.openGraph?.images).toEqual([
      {
        url: fallbackImageUrl("/parallel/opengraph-image-slot.png?hash"),
        type: "image/png",
        width: 1200,
        height: 630,
      },
    ]);
  });

  it("drops generateImageMetadata ids that are not path-segment safe", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const routes: MetadataFileRoute[] = [
      {
        type: "opengraph-image",
        isDynamic: true,
        filePath: "/tmp/app/opengraph-image.tsx",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/opengraph-image",
        contentType: "image/png",
        contentHash: "hash",
        module: {
          generateImageMetadata: async () => [{ id: "a/b" }],
        },
      },
    ];

    try {
      const result = await applyFileBasedMetadata(null, "/", {}, routes, {
        routeSegments: [],
        metadataSources: [{ routeSegments: [], metadata: null }],
      });

      // Like Next.js, the selected route still creates openGraph, with no images.
      expect(result).toEqual({ openGraph: { images: [] } });
      expect(warn).toHaveBeenCalledWith(
        '[vinext] Skipping metadata route /opengraph-image image id "a/b" because metadata image ids must match /^[a-zA-Z0-9-_.]+$/.',
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("drops generateImageMetadata entries without ids", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const routes: MetadataFileRoute[] = [
      {
        type: "opengraph-image",
        isDynamic: true,
        filePath: "/tmp/app/opengraph-image.tsx",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/opengraph-image",
        contentType: "image/png",
        contentHash: "hash",
        module: {
          generateImageMetadata: async () => [{ alt: "missing id" }],
        },
      },
    ];

    try {
      const result = await applyFileBasedMetadata(null, "/", {}, routes, {
        routeSegments: [],
        metadataSources: [{ routeSegments: [], metadata: null }],
      });

      // Like Next.js, the selected route still creates openGraph, with no images.
      expect(result).toEqual({ openGraph: { images: [] } });
      expect(warn).toHaveBeenCalledWith(
        "[vinext] Skipping metadata route /opengraph-image image metadata entry because generateImageMetadata entries must include an id.",
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("uses dynamic metadata module exports when generateImageMetadata is absent", async () => {
    const routes: MetadataFileRoute[] = [
      {
        type: "opengraph-image",
        isDynamic: true,
        filePath: "/tmp/app/blog/[slug]/opengraph-image.tsx",
        routePrefix: "/blog/[slug]",
        routeSegments: ["blog", "[slug]"],
        servedUrl: "/blog/[slug]/opengraph-image",
        contentType: "image/png",
        contentHash: "hash",
        module: {
          alt: "Dynamic alt",
          contentType: "image/jpeg",
          size: { width: 640, height: 360 },
        },
      },
    ];

    const result = await applyFileBasedMetadata(null, "/blog/post", { slug: "post" }, routes, {
      routeSegments: ["blog", "[slug]"],
      metadataSources: [{ routeSegments: ["blog", "[slug]"], metadata: null }],
    });

    expect(result?.openGraph?.images).toEqual([
      {
        alt: "Dynamic alt",
        height: 360,
        type: "image/jpeg",
        url: fallbackImageUrl("/blog/post/opengraph-image?hash"),
        width: 640,
      },
    ]);
  });

  it("passes thenable params with sync properties to generateImageMetadata", async () => {
    const routes: MetadataFileRoute[] = [
      {
        type: "opengraph-image",
        isDynamic: true,
        filePath: "/tmp/app/blog/[slug]/opengraph-image.tsx",
        routePrefix: "/blog/[slug]",
        routeSegments: ["blog", "[slug]"],
        servedUrl: "/blog/[slug]/opengraph-image",
        contentType: "image/png",
        contentHash: "hash",
        module: {
          generateImageMetadata: async (props: {
            params: Promise<{ slug: string }> & { slug?: string };
          }) => [{ id: props.params.slug }],
        },
      },
    ];

    const result = await applyFileBasedMetadata(null, "/blog/post", { slug: "post" }, routes, {
      routeSegments: ["blog", "[slug]"],
      metadataSources: [{ routeSegments: ["blog", "[slug]"], metadata: null }],
    });

    expect(result?.openGraph?.images).toEqual([
      {
        type: "image/png",
        url: fallbackImageUrl("/blog/post/opengraph-image/post?hash"),
      },
    ]);
  });

  it("injects multiple generateImageMetadata entries", async () => {
    const routes: MetadataFileRoute[] = [
      {
        type: "opengraph-image",
        isDynamic: true,
        filePath: "/tmp/app/opengraph-image.tsx",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/opengraph-image",
        contentType: "image/png",
        contentHash: "hash",
        module: {
          generateImageMetadata: async () => [
            {
              id: "small",
              alt: "Small image",
              contentType: "image/jpeg",
              size: { width: 640, height: 360 },
            },
            {
              id: "large",
              alt: "Large image",
              contentType: "image/png",
              size: { width: 1200, height: 630 },
            },
          ],
        },
      },
    ];

    const result = await applyFileBasedMetadata(null, "/", {}, routes, {
      routeSegments: [],
      metadataSources: [{ routeSegments: [], metadata: null }],
    });

    expect(result?.openGraph?.images).toEqual([
      {
        alt: "Small image",
        height: 360,
        type: "image/jpeg",
        url: fallbackImageUrl("/opengraph-image/small?hash"),
        width: 640,
      },
      {
        alt: "Large image",
        height: 630,
        type: "image/png",
        url: fallbackImageUrl("/opengraph-image/large?hash"),
        width: 1200,
      },
    ]);
  });

  it("drops dynamic metadata head URLs when params cannot fill servedUrl segments", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const routes: MetadataFileRoute[] = [
      {
        type: "icon",
        isDynamic: true,
        filePath: "/tmp/app/blog/[slug]/icon.tsx",
        routePrefix: "/blog/[slug]",
        routeSegments: ["blog", "[slug]"],
        servedUrl: "/blog/[slug]/icon",
        contentType: "image/png",
        contentHash: "hash",
        module: {
          generateImageMetadata: async () => [{ id: "small" }],
        },
      },
    ];

    try {
      const result = await applyFileBasedMetadata(null, "/blog/[slug]", {}, routes, {
        routeSegments: ["blog", "[slug]"],
        metadataSources: [{ routeSegments: ["blog", "[slug]"], metadata: null }],
      });

      expect(result).toBeNull();
      expect(warn).toHaveBeenCalledWith(
        "[vinext] Skipping metadata route /blog/[slug]/icon because params did not fill all dynamic segments.",
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("drops dynamic metadata head URLs when single segments receive multi-value params", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const routes: MetadataFileRoute[] = [
      {
        type: "icon",
        isDynamic: true,
        filePath: "/tmp/app/blog/[slug]/icon.tsx",
        routePrefix: "/blog/[slug]",
        routeSegments: ["blog", "[slug]"],
        servedUrl: "/blog/[slug]/icon",
        contentType: "image/png",
        contentHash: "hash",
        module: {
          generateImageMetadata: async () => [{ id: "small" }],
        },
      },
    ];

    try {
      const result = await applyFileBasedMetadata(
        null,
        "/blog/[slug]",
        { slug: ["a", "b"] },
        routes,
        {
          routeSegments: ["blog", "[slug]"],
          metadataSources: [{ routeSegments: ["blog", "[slug]"], metadata: null }],
        },
      );

      expect(result).toBeNull();
      expect(warn).toHaveBeenCalledWith(
        "[vinext] Skipping metadata route /blog/[slug]/icon because params did not fill all dynamic segments.",
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("drops required catch-all metadata head URLs when params contain no segments", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const routes: MetadataFileRoute[] = [
      {
        type: "icon",
        isDynamic: true,
        filePath: "/tmp/app/docs/[...slug]/icon.tsx",
        routePrefix: "/docs/[...slug]",
        routeSegments: ["docs", "[...slug]"],
        servedUrl: "/docs/[...slug]/icon",
        contentType: "image/png",
        contentHash: "hash",
        module: {
          generateImageMetadata: async () => [{ id: "small" }],
        },
      },
    ];

    try {
      const result = await applyFileBasedMetadata(null, "/docs/[...slug]", { slug: [] }, routes, {
        routeSegments: ["docs", "[...slug]"],
        metadataSources: [{ routeSegments: ["docs", "[...slug]"], metadata: null }],
      });

      expect(result).toBeNull();
      expect(warn).toHaveBeenCalledWith(
        "[vinext] Skipping metadata route /docs/[...slug]/icon because params did not fill all dynamic segments.",
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("skips empty optional catch-all metadata params instead of emitting empty URL segments", async () => {
    const routes: MetadataFileRoute[] = [
      {
        type: "icon",
        isDynamic: true,
        filePath: "/tmp/app/docs/[[...slug]]/icon.tsx",
        routePrefix: "/docs/[[...slug]]",
        routeSegments: ["docs", "[[...slug]]"],
        servedUrl: "/docs/[[...slug]]/icon",
        contentType: "image/png",
        contentHash: "hash",
        module: {
          generateImageMetadata: async () => [{ id: "small" }],
        },
      },
    ];

    const result = await applyFileBasedMetadata(null, "/docs", { slug: "" }, routes, {
      metadataSources: [{ routeSegments: ["docs"], metadata: null }],
    });

    expect(result?.icons).toEqual({
      icon: [{ type: "image/png", url: "/docs/icon/small?hash" }],
    });
  });

  // Next.js's collectMetadata resolves every loader-tree segment's icon, apple,
  // openGraph and twitter files (resolveStaticMetadata), so a file that a
  // deeper file of its kind hides still fails the head when it rejects.
  it.each([
    ["icon", "icon", "image/png"],
    ["apple-icon", "apple-icon", "image/png"],
    ["opengraph-image", "opengraph-image", "image/png"],
    ["twitter-image", "twitter-image", "image/png"],
  ] as const)(
    "fails when an ancestor %s file hidden by a deeper one rejects",
    async (type, name, contentType) => {
      const routes: MetadataFileRoute[] = [
        {
          type,
          isDynamic: true,
          filePath: `/tmp/app/blog/${name}.tsx`,
          routePrefix: "/blog",
          routeSegments: ["blog"],
          servedUrl: `/blog/${name}`,
          contentType,
          module: {
            generateImageMetadata: async () => {
              throw new Error(`${type} boom`);
            },
          },
        },
        {
          type,
          isDynamic: true,
          filePath: `/tmp/app/blog/post/${name}.tsx`,
          routePrefix: "/blog/post",
          routeSegments: ["blog", "post"],
          servedUrl: `/blog/post/${name}`,
          contentType,
          module: { size: { width: 1, height: 1 } },
        },
      ];

      await expect(
        applyFileBasedMetadata(null, "/blog/post", {}, routes, {
          routeSegments: ["blog", "post"],
          metadataSources: [{ routeSegments: ["blog", "post"], metadata: null }],
        }),
      ).rejects.toThrow(`${type} boom`);
    },
  );

  // An unmatched slot renders its default as Next.js's `__DEFAULT__` segment,
  // which carries none of the slot directory's files.
  it("never runs a parallel slot's file that the head doesn't show", async () => {
    const generateImageMetadata = vi.fn(async () => {
      throw new Error("slot boom");
    });
    const routes: MetadataFileRoute[] = [
      {
        type: "icon",
        isDynamic: true,
        filePath: "/tmp/app/dashboard/@modal/icon.tsx",
        routePrefix: "/dashboard",
        routeSegments: ["dashboard", "@modal"],
        servedUrl: "/dashboard/icon",
        contentType: "image/png",
        module: { generateImageMetadata },
      },
    ];
    const metadata: Metadata = { icons: { icon: "https://example.com/explicit.png" } };

    const result = await applyFileBasedMetadata(metadata, "/dashboard", {}, routes, {
      routeSegments: ["dashboard"],
      metadataSources: [{ routeSegments: ["dashboard"], metadata }],
    });

    expect(result?.icons).toEqual({ icon: "https://example.com/explicit.png" });
    expect(generateImageMetadata).not.toHaveBeenCalled();
  });

  // Next.js's resolveMetadataItems awaits each segment's static metadata
  // before the next segment's, so an ancestor's rejection wins.
  it("resolves the branch's files one directory at a time, from the root down", async () => {
    const deeper = vi.fn(async () => {
      throw new Error("deeper boom");
    });
    const routes: MetadataFileRoute[] = [
      {
        type: "twitter-image",
        isDynamic: true,
        filePath: "/tmp/app/blog/post/twitter-image.tsx",
        routePrefix: "/blog/post",
        routeSegments: ["blog", "post"],
        servedUrl: "/blog/post/twitter-image",
        contentType: "image/png",
        module: { generateImageMetadata: deeper },
      },
      {
        type: "icon",
        isDynamic: true,
        filePath: "/tmp/app/blog/icon.tsx",
        routePrefix: "/blog",
        routeSegments: ["blog"],
        servedUrl: "/blog/icon",
        contentType: "image/png",
        module: {
          generateImageMetadata: () =>
            new Promise((_, reject) => setTimeout(() => reject(new Error("ancestor boom")), 10)),
        },
      },
    ];

    for (const branchFiles of [true, false]) {
      await expect(
        applyFileBasedMetadata(null, "/blog/post", {}, routes, {
          branchFiles,
          routeSegments: ["blog", "post"],
          metadataSources: [{ routeSegments: ["blog", "post"], metadata: null }],
        }),
      ).rejects.toThrow("ancestor boom");
    }
    expect(deeper).not.toHaveBeenCalled();
  });

  // Next.js's resolveStaticMetadata starts a directory's files with
  // Promise.all([icon, apple, openGraph, twitter]), so the icon's rejection
  // wins over an apple icon's, whatever order the scanner found them in.
  it("starts a directory's files in Next.js's kind order", async () => {
    const routes: MetadataFileRoute[] = [
      {
        type: "apple-icon",
        isDynamic: true,
        filePath: "/tmp/app/blog/apple-icon.tsx",
        routePrefix: "/blog",
        routeSegments: ["blog"],
        servedUrl: "/blog/apple-icon",
        contentType: "image/png",
        module: {
          generateImageMetadata: async () => {
            throw new Error("apple boom");
          },
        },
      },
      {
        type: "icon",
        isDynamic: true,
        filePath: "/tmp/app/blog/icon.tsx",
        routePrefix: "/blog",
        routeSegments: ["blog"],
        servedUrl: "/blog/icon",
        contentType: "image/png",
        module: {
          generateImageMetadata: async () => {
            throw new Error("icon boom");
          },
        },
      },
    ];

    for (const branchFiles of [true, false]) {
      await expect(
        applyFileBasedMetadata(null, "/blog", {}, routes, {
          branchFiles,
          routeSegments: ["blog"],
          metadataSources: [{ routeSegments: ["blog"], metadata: null }],
        }),
      ).rejects.toThrow("icon boom");
    }
  });

  // createStaticMetadataFromRoute sorts each kind's files with localeCompare,
  // so `icon.tsx` starts before `icon1.tsx` whatever the scanner's order.
  it("starts a kind's files in path order", async () => {
    const iconRoute = (name: string): MetadataFileRoute => ({
      type: "icon",
      isDynamic: true,
      filePath: `/tmp/app/blog/${name}.tsx`,
      routePrefix: "/blog",
      routeSegments: ["blog"],
      servedUrl: `/blog/${name}`,
      contentType: "image/png",
      module: {
        generateImageMetadata: async () => {
          throw new Error(`${name} boom`);
        },
      },
    });

    for (const routes of [
      [iconRoute("icon1"), iconRoute("icon")],
      [iconRoute("icon"), iconRoute("icon1")],
    ]) {
      await expect(
        applyFileBasedMetadata(null, "/blog", {}, routes, {
          branchFiles: true,
          routeSegments: ["blog"],
          metadataSources: [{ routeSegments: ["blog"], metadata: null }],
        }),
      ).rejects.toThrow("icon boom");
    }
  });

  // `app/@children/page.tsx` renders `/`; a sibling `app/[...rest]/page.tsx`
  // renders `/foo`, whose loader tree has no `@children` node.
  it("runs an @children folder's file only for the route of its own page", async () => {
    const generateImageMetadata = vi.fn(async () => {
      throw new Error("children boom");
    });
    const routes: MetadataFileRoute[] = [
      {
        type: "opengraph-image",
        isDynamic: true,
        filePath: "/tmp/app/@children/opengraph-image.tsx",
        routePrefix: "",
        routeSegments: ["@children"],
        childrenFolderHasPage: true,
        servedUrl: "/opengraph-image",
        contentType: "image/png",
        module: { generateImageMetadata },
      },
    ];

    await applyFileBasedMetadata(null, "/foo", { rest: ["foo"] }, routes, {
      branchFiles: true,
      routeSegments: ["[...rest]"],
      metadataSources: [{ routeSegments: ["[...rest]"], metadata: null }],
    });
    expect(generateImageMetadata).not.toHaveBeenCalled();

    await expect(
      applyFileBasedMetadata(null, "/", {}, routes, {
        branchFiles: true,
        routeSegments: [],
        metadataSources: [{ routeSegments: [], metadata: null }],
      }),
    ).rejects.toThrow("children boom");
  });

  // app/page.tsx and app/@children/page.tsx both give the route [], but only
  // the second renders the @children folder: next-app-loader skips an
  // @children folder once the directory's own page fills `children`.
  it("doesn't run a page-less @children folder's file for its parent's page", async () => {
    const generateImageMetadata = vi.fn(async () => {
      throw new Error("children boom");
    });
    const routes: MetadataFileRoute[] = [
      {
        type: "opengraph-image",
        isDynamic: true,
        filePath: "/tmp/app/@children/opengraph-image.tsx",
        routePrefix: "",
        routeSegments: ["@children"],
        servedUrl: "/opengraph-image",
        contentType: "image/png",
        module: { generateImageMetadata },
      },
    ];

    await applyFileBasedMetadata(null, "/", {}, routes, {
      branchFiles: true,
      routeSegments: [],
      metadataSources: [{ routeSegments: [], metadata: null }],
    });
    expect(generateImageMetadata).not.toHaveBeenCalled();
  });

  it("runs a shown file's generateImageMetadata once", async () => {
    const generateImageMetadata = vi.fn(async () => [{ id: "a" }]);
    const routes: MetadataFileRoute[] = [
      {
        type: "opengraph-image",
        isDynamic: true,
        filePath: "/tmp/app/opengraph-image.tsx",
        routePrefix: "",
        routeSegments: [],
        servedUrl: "/opengraph-image",
        contentType: "image/png",
        module: { generateImageMetadata },
      },
    ];

    const result = await applyFileBasedMetadata(null, "/", {}, routes, {
      routeSegments: [],
      metadataSources: [{ routeSegments: [], metadata: null }],
    });

    expect(result?.openGraph?.images).toEqual([
      { url: "http://localhost:3000/opengraph-image/a", type: "image/png" },
    ]);
    expect(generateImageMetadata).toHaveBeenCalledTimes(1);
  });

  // Regression for cloudflare/vinext#1493 — covers the full pipeline (file-based
  // metadata + MetadataHead) for the Next.js metadata-dynamic-routes test
  // `should support generate multi images with generateImageMetadata`. With
  // `metadataBase` configured on a parent layout, hrefs for dynamic icon and
  // apple-icon image routes produced by `generateImageMetadata` must stay
  // relative (matching Next.js behavior).
  // Ported from .nextjs-ref/test/e2e/app-dir/metadata-dynamic-routes/index.test.ts
  it("keeps generateImageMetadata icon hrefs relative when metadataBase is configured (#1493)", async () => {
    const layoutMetadata: Metadata = {
      metadataBase: new URL("https://mydomain.com"),
      title: "Next.js App",
    };
    const mergedMetadata: Metadata = {
      metadataBase: layoutMetadata.metadataBase,
      title: "index page",
    };
    const routes: MetadataFileRoute[] = [
      {
        type: "icon",
        isDynamic: true,
        filePath: "/tmp/app/(group)/dynamic/[size]/icon.tsx",
        routePrefix: "/dynamic/[size]",
        routeSegments: ["(group)", "dynamic", "[size]"],
        servedUrl: "/dynamic/[size]/icon-ahg52g",
        contentType: "image/png",
        module: {
          generateImageMetadata: async () => [
            { id: "small", contentType: "image/png", size: { width: 48, height: 48 } },
            { id: "medium", contentType: "image/png", size: { width: 72, height: 72 } },
          ],
        },
      },
      {
        type: "apple-icon",
        isDynamic: true,
        filePath: "/tmp/app/(group)/dynamic/[size]/apple-icon.tsx",
        routePrefix: "/dynamic/[size]",
        routeSegments: ["(group)", "dynamic", "[size]"],
        servedUrl: "/dynamic/[size]/apple-icon-ahg52g",
        contentType: "image/png",
        module: {
          generateImageMetadata: async () => [
            { id: 0, contentType: "image/png", size: { width: 48, height: 48 } },
            { id: 1, contentType: "image/png", size: { width: 64, height: 64 } },
          ],
        },
      },
    ];

    const result = await applyFileBasedMetadata(
      mergedMetadata,
      "/dynamic/big",
      { size: "big" },
      routes,
      {
        routeSegments: ["(group)", "dynamic", "[size]"],
        metadataSources: [
          { routeSegments: [], metadata: layoutMetadata },
          { routeSegments: ["(group)", "dynamic", "[size]"], metadata: { title: "index page" } },
        ],
      },
    );

    expect(result?.icons).toEqual({
      icon: [
        { url: "/dynamic/big/icon-ahg52g/small", sizes: "48x48", type: "image/png" },
        { url: "/dynamic/big/icon-ahg52g/medium", sizes: "72x72", type: "image/png" },
      ],
      apple: [
        { url: "/dynamic/big/apple-icon-ahg52g/0", sizes: "48x48", type: "image/png" },
        { url: "/dynamic/big/apple-icon-ahg52g/1", sizes: "64x64", type: "image/png" },
      ],
    });

    expect(result).not.toBeNull();
    const html = renderToStaticMarkup(
      createElement(MetadataHead, { metadata: result as Metadata }),
    );
    expect(html).toContain('href="/dynamic/big/icon-ahg52g/small"');
    expect(html).toContain('href="/dynamic/big/icon-ahg52g/medium"');
    expect(html).toContain('href="/dynamic/big/apple-icon-ahg52g/0"');
    expect(html).toContain('href="/dynamic/big/apple-icon-ahg52g/1"');
    expect(html).not.toContain("https://mydomain.com/dynamic/big");
  });
});

// Regression for cloudflare/vinext#1968 — twitter:app:* tags must only be
// emitted when the resolved card type is exactly "app", and individual id/url
// tags must use truthy (not !== undefined) checks so falsy ids/urls (0, "")
// are skipped.
// Ported from Next.js: packages/next/src/lib/metadata/metadata.tsx
describe("twitter app card gating (#1968)", () => {
  it("does not emit twitter:app:* tags when card type is not 'app'", () => {
    const metadata: Metadata = {
      twitter: {
        // No `card` set -> not an app card, so no app:* tags.
        app: {
          name: "My App",
          id: { iphone: "id123", ipad: "id123", googleplay: "com.example.app" },
          url: {
            iphone: "https://example.com/iphone",
            ipad: "https://example.com/ipad",
            googleplay: "https://example.com/android",
          },
        },
      },
    };
    const html = renderToStaticMarkup(createElement(MetadataHead, { metadata }));
    expect(html).not.toContain("twitter:app:name");
    expect(html).not.toContain("twitter:app:id");
    expect(html).not.toContain("twitter:app:url");
  });

  it("skips falsy app ids but emits truthy ones when card is 'app'", () => {
    const metadata: Metadata = {
      twitter: {
        card: "app",
        app: {
          name: "My App",
          id: { iphone: 0, ipad: "", googleplay: "999" },
        },
      },
    };
    const html = renderToStaticMarkup(createElement(MetadataHead, { metadata }));
    expect(html).toContain('name="twitter:card" content="app"');
    expect(html).not.toContain("twitter:app:id:iphone");
    expect(html).not.toContain("twitter:app:id:ipad");
    expect(html).toContain('name="twitter:app:id:googleplay" content="999"');
  });

  it("does not emit twitter:player:* tags when card type is not 'player'", () => {
    const metadata: Metadata = {
      twitter: {
        // No `card` set -> not a player card, so no player:* tags.
        players: {
          playerUrl: "https://example.com/player",
          streamUrl: "https://example.com/stream",
          width: 640,
          height: 480,
        },
      },
    };
    const html = renderToStaticMarkup(createElement(MetadataHead, { metadata }));
    expect(html).not.toContain("twitter:player");
  });

  it("emits twitter:player:* tags when card is 'player'", () => {
    const metadata: Metadata = {
      twitter: {
        card: "player",
        players: {
          playerUrl: "https://example.com/player",
          streamUrl: "https://example.com/stream",
          width: 640,
          height: 480,
        },
      },
    };
    const html = renderToStaticMarkup(createElement(MetadataHead, { metadata }));
    expect(html).toContain('name="twitter:card" content="player"');
    expect(html).toContain("twitter:player:stream");
  });
});
