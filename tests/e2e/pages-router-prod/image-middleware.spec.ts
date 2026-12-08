import { expect, test, type APIRequestContext } from "@playwright/test";

const BASE = "http://localhost:4175";

const imageQuery = (source: string) => `/_next/image?url=${encodeURIComponent(source)}&w=640&q=75`;
const imagePath = (source: string) => `${BASE}${imageQuery(source)}`;

// Next.js keeps the status the application answered a source with, 500 in
// place of a redirect (fetchInternalImage, https://github.com/vercel/next.js/pull/97957).
const INVALID_INTERNAL = '"url" parameter is valid but internal response is invalid';

async function readPng(request: APIRequestContext, path: string, cookie?: string): Promise<Buffer> {
  const response = await request.get(
    `${BASE}${path}`,
    cookie ? { headers: { cookie } } : undefined,
  );
  expect(response.status(), path).toBe(200);
  expect(response.headers()["content-type"], path).toBe("image/png");
  return Buffer.from(await response.body());
}

// Next.js' image optimizer fetches a local source through the router as a GET
// without the caller's headers (fetchInternalImage in
// packages/next/src/server/image-optimizer.ts), so middleware admits the
// source as it would an anonymous direct request.
test.describe("image optimization source behind middleware", () => {
  test("does not serve a source middleware denies", async ({ request }) => {
    const privatePng = await readPng(request, "/members%20only/private.png", "members=1");
    const direct = await request.get(`${BASE}/members%20only/private.png`);
    expect(direct.status()).toBe(403);

    for (const cookie of [undefined, "members=1"]) {
      const image = await request.get(
        imagePath("/members only/private.png"),
        cookie ? { headers: { cookie } } : undefined,
      );
      expect(image.status(), cookie).toBe(403);
      expect(await image.text(), cookie).toBe(INVALID_INTERNAL);
      expect(image.headers()["content-type"] ?? "", cookie).not.toContain("image/");
      expect(Buffer.from(await image.body()).includes(privatePng), cookie).toBe(false);
    }
  });

  test("does not follow a redirect middleware answers the source with", async ({ request }) => {
    const image = await request.get(imagePath("/image-source-redirect.png"));
    expect(image.status()).toBe(500);
    expect(await image.text()).toBe(INVALID_INTERNAL);
    expect(image.headers()["content-type"] ?? "").not.toContain("image/");
  });

  test("serves an admitted or rewritten source", async ({ request }) => {
    const heartPng = await readPng(request, "/heart.png");
    for (const source of ["/heart.png", "/image-source-rewrite.png"]) {
      const image = await request.get(imagePath(source));
      expect(image.status(), source).toBe(200);
      expect(image.headers()["content-type"], source).toBe("image/png");
      expect(image.headers()["content-security-policy"], source).toBe(
        "script-src 'none'; frame-src 'none'; sandbox;",
      );
      // Next.js's image policy at the default `images.minimumCacheTTL`.
      expect(image.headers()["cache-control"], source).toBe(
        "public, max-age=14400, must-revalidate",
      );
      expect(Buffer.from(await image.body()).equals(heartPng), source).toBe(true);
    }
  });

  test("keeps rejecting missing, recursive, and SVG sources", async ({ request }) => {
    // Ported from Next.js: test/integration/image-optimizer/test/util.ts
    // https://github.com/vercel/next.js/blob/canary/test/integration/image-optimizer/test/util.ts
    const missing = await request.get(imagePath("/missing.png"));
    expect(missing.status()).toBe(404);
    expect(await missing.text()).toBe(INVALID_INTERNAL);
    // Next.js rejects a source that is itself the image endpoint.
    expect((await request.get(imagePath(imageQuery("/heart.png")))).status()).toBe(400);

    // Like Next.js, the file's bytes decide its type, so an image extension
    // on an SVG file does not admit it, held in memory or (above 64 KiB) read
    // from disk.
    for (const source of [
      "/logo.svg",
      "/logo.svg?.png",
      "/logo-svg.png",
      "/logo-svg.avif",
      "/logo-svg-large.png",
    ]) {
      const svg = await request.get(imagePath(source));
      expect(svg.status(), source).toBe(400);
      expect(await svg.text(), source).toBe(
        '"url" parameter is valid but image type is not allowed',
      );
    }
  });

  test("answers 413 for a source past images.maximumResponseBody", async ({ request }) => {
    // next.config.mjs sets the limit to 2,000,000 bytes; these sources, a PNG and
    // an SVG named .png, are past it. Next.js answers 413 for a source past the
    // limit before typing it (fetchInternalImage).
    for (const source of ["/too-large.png", "/too-large-svg.png"]) {
      const response = await request.get(imagePath(source));
      expect(response.status(), source).toBe(413);
      expect(await response.text(), source).toBe(
        '"url" parameter is valid but internal response is invalid',
      );
    }
    // Next.js requests the source with the endpoint's method, so the static
    // file's 405 comes first.
    const post = await request.post(imagePath("/too-large.png"));
    expect(post.status()).toBe(405);
  });
});
