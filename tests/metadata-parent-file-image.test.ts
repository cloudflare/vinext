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

  // Next.js resolveOpenGraph replaces the whole resolved `openGraph` for each
  // segment that sets it, and mergeStaticMetadata applies a directory's files
  // only in that directory's segment, so a deeper segment's `openGraph` wins.
  it("lets an intermediate layout's openGraph.images replace an ancestor's opengraph-image", async () => {
    const res = await fetch(
      `${baseUrl}/metadata-social-file-override/intermediate/page-without-og`,
    );
    expect(res.status).toBe(200);
    const html = await res.text();

    expect(html).toContain("<title>intermediate-layout-images</title>");
    expect(html).toMatch(
      /<meta[^>]+property="og:image"[^>]+content="https:\/\/example\.com\/intermediate-layout\.png"[^>]*>/,
    );
    expect(html).toMatch(
      /<meta[^>]+name="twitter:image"[^>]+content="https:\/\/example\.com\/intermediate-layout\.png"[^>]*>/,
    );
    expect(html).not.toContain("opengraph-image.png");
  }, 120_000);

  it("drops an ancestor's opengraph-image when a deeper page sets openGraph without images", async () => {
    const res = await fetch(`${baseUrl}/metadata-social-file-override/og-without-images`);
    expect(res.status).toBe(200);
    const html = await res.text();

    expect(html).toMatch(/<meta[^>]+property="og:title"[^>]+content="og-without-images"[^>]*>/);
    expect(html).not.toContain('property="og:image"');
    expect(html).not.toContain('name="twitter:image"');
    expect(html).not.toContain("opengraph-image.png");
  }, 120_000);

  // A parallel slot's directory is a loader-tree segment too: its files merge
  // before the slot's page, replacing those of the directories above it.
  it("gives a slot page its slot directory's opengraph-image", async () => {
    const res = await fetch(`${baseUrl}/metadata-parent-file-image/slot`);
    expect(res.status).toBe(200);
    const html = await res.text();

    // A static image's served name carries its content hash.
    expect(html).toMatch(
      /<title>slot-parent-og-images:\/metadata-parent-file-image\/slot\/opengraph-image(?:-\w+)?\.png<\/title>/,
    );
  }, 120_000);

  // Next.js's not-found head walks the same segments, merging their files.
  // A notFound() from generateMetadata() streams, so the response stays a 200.
  it("gives a not-found boundary its layout directory's opengraph-image", async () => {
    const res = await fetch(`${baseUrl}/metadata-parent-file-image/missing`);
    expect(res.status).toBe(200);
    const html = await res.text();

    expect(html).toMatch(
      /<title>not-found-parent-og-images:\/metadata-parent-file-image\/opengraph-image(?:-\w+)?\.png<\/title>/,
    );
  }, 120_000);
});
