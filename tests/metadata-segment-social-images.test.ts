import { describe, expect, it } from "vite-plus/test";
import { resolveAppPageHead } from "../packages/vinext/src/server/app-page-head.js";
import { renderMetadataToHtml } from "../packages/vinext/src/shims/metadata.js";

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
});
