import { type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { APP_FIXTURE_DIR, startFixtureServer } from "./helpers.js";

// Next.js resolve-metadata.js merges each segment's static metadata files
// (mergeStaticMetadata) inside that segment's mergeMetadata, so a deeper
// generateMetadata sees an ancestor's opengraph-image in `parent`.
describe("file-based opengraph-image is visible in generateMetadata's parent", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(APP_FIXTURE_DIR, { appRouter: true }));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
  }, 60_000);

  it("keeps the layout's opengraph-image when the page spreads parent.openGraph.images", async () => {
    const res = await fetch(`${baseUrl}/metadata-parent-file-image/child`);
    expect(res.status).toBe(200);
    const html = await res.text();

    // The child page saw one image from its parent (the layout's file image).
    expect(html).toContain("<title>parent-og-images:1</title>");
    expect(html).toMatch(
      /<meta[^>]+property="og:image"[^>]+content="[^"]*\/metadata-parent-file-image\/opengraph-image\.png(?:\?[^"]+)?"[^>]*>/,
    );
    expect(html).toMatch(
      /<meta[^>]+property="og:image"[^>]+content="https:\/\/example\.com\/child-extra\.png"[^>]*>/,
    );
  }, 120_000);
});
