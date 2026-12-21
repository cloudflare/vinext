import { type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { APP_FIXTURE_DIR, startFixtureServer } from "./helpers.js";

// Next.js resolve-metadata.js resolves every loader-tree segment's static
// metadata image files (resolveStaticMetadata, awaited in collectMetadata),
// so an ancestor's opengraph-image whose generateImageMetadata rejects fails
// the head, even when a deeper segment sets explicit openGraph.images and the
// file is never shown. Probed on Next.js 16.2.7 (Turbopack, next start):
// /boom/child renders no <title> and no og:image, the metadata boundary
// errors with a digest, and the server logs the error.
describe("a hidden metadata image file that fails", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(APP_FIXTURE_DIR, { appRouter: true }));
  }, 120_000);

  afterAll(async () => {
    await server?.close();
  }, 60_000);

  it("renders the head normally when the hidden file resolves", async () => {
    const res = await fetch(`${baseUrl}/metadata-hidden-image-error/fine/child`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<title>hidden-image-error-child</title>");
  }, 120_000);

  it("fails the head metadata when the hidden file's generateImageMetadata rejects", async () => {
    const res = await fetch(`${baseUrl}/metadata-hidden-image-error/boom/child`);
    // Like Next.js, the page itself still renders; only its head metadata fails.
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("hidden image error child");
    // Next.js never emits the page's resolved metadata here.
    expect(html).not.toContain("<title>hidden-image-error-child</title>");
    expect(html).not.toMatch(
      /<meta[^>]+property="og:image"[^>]+content="https:\/\/example\.com\/explicit\.png"/,
    );
    // The head fails with the hidden file's own error.
    expect(html).toContain("hidden og generateImageMetadata boom");
  }, 120_000);

  // Next.js's resolveMetadata awaits resolveMetadataItems, which resolves
  // every segment's image files, before accumulateMetadata calls any
  // generateMetadata (next/dist/lib/metadata/resolve-metadata.js, 16.2.7).
  it("fails with the file's error before any generateMetadata runs", async () => {
    const res = await fetch(`${baseUrl}/metadata-hidden-image-error/boom/dynamic`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("hidden image error dynamic");
    expect(html).toContain("hidden og generateImageMetadata boom");
    expect(html).not.toContain("hidden-image-error page generateMetadata boom");
  }, 120_000);

  // An `@children` folder is its parent's `children` branch, and its own
  // loader-tree node: next-app-loader collects its metadata files
  // (createStaticMetadataFromRoute) like any other directory's.
  it("fails with an @children file's error before the page's generateMetadata runs", async () => {
    const res = await fetch(`${baseUrl}/metadata-hidden-image-error/slot-boom/children-branch`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("hidden image error children branch");
    expect(html).toContain("children-branch og generateImageMetadata boom");
    expect(html).not.toContain("children-branch page generateMetadata boom");
  }, 120_000);

  it("renders the @children page's metadata when its file resolves", async () => {
    const res = await fetch(`${baseUrl}/metadata-hidden-image-error/fine/children-branch`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<title>hidden-image-error-children-branch</title>");
  }, 120_000);

  // next-app-loader fills `children` from the folder's own page and then
  // skips an adjacent `@children` folder, so a page-less `@children` folder
  // beside a page isn't on that page's branch.
  it("doesn't run a page-less @children folder's file before the direct page's generateMetadata", async () => {
    const res = await fetch(`${baseUrl}/metadata-hidden-image-error/slot-boom/children-direct`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("hidden image error children direct");
    expect(html).toContain("children-direct page generateMetadata boom");
    expect(html).not.toContain("children-direct og generateImageMetadata boom");
  }, 120_000);

  it("runs generateMetadata once the files resolve", async () => {
    const res = await fetch(`${baseUrl}/metadata-hidden-image-error/fine/dynamic`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<title>hidden-image-error-dynamic</title>");
  }, 120_000);
});
