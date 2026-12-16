/**
 * Next.js's collectStaticImagesFiles returns `[]` for an image module
 * whose generateImageMetadata() returns `[]`, and mergeStaticMetadata still
 * sets `openGraph = resolveOpenGraph({ ...target.openGraph, images: [] })`,
 * even when nothing set openGraph. postProcessMetadata then creates twitter.
 *
 * Probed on next@16.2.7, `next build --webpack` and Turbopack, `next start`:
 *   /no-metadata -> <meta name="twitter:card" content="summary"/>
 *   /with-title  -> og:title "Hello", twitter:card "summary", twitter:title "Hello"
 */
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { ViteDevServer } from "vite-plus";
import { startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures",
  "app-metadata-empty-social-images",
);

function socialTags(html: string): string[] {
  return [...html.matchAll(/<meta[^>]*(?:og:|twitter:)[^>]*>/g)].map(([tag]) =>
    tag.replace(/\s*\/?>$/, ">"),
  );
}

describe("a page whose only opengraph-image generates no images (dev)", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { appDir: null }));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  it("still creates openGraph when the page has no metadata, like Next.js", async () => {
    const res = await fetch(`${baseUrl}/no-metadata`);
    expect(res.status).toBe(200);
    expect(socialTags(await res.text())).toEqual(['<meta name="twitter:card" content="summary">']);
  }, 60_000);

  it("auto-fills og:title and twitter from the page title, like Next.js", async () => {
    const res = await fetch(`${baseUrl}/with-title`);
    expect(res.status).toBe(200);
    expect(socialTags(await res.text())).toEqual([
      '<meta property="og:title" content="Hello">',
      '<meta name="twitter:card" content="summary">',
      '<meta name="twitter:title" content="Hello">',
    ]);
  }, 60_000);
});
