import { describe, expect, it } from "vite-plus/test";
import { resolveAppPageHead } from "../packages/vinext/src/server/app-page-head.js";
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
