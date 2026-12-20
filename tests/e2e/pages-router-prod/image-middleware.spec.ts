import { expect, test, type APIRequestContext } from "@playwright/test";

const BASE = "http://localhost:4175";

const imageQuery = (source: string) => `/_next/image?url=${encodeURIComponent(source)}&w=640&q=75`;
const imagePath = (source: string) => `${BASE}${imageQuery(source)}`;

// Next.js answers a local source whose internal response is outside 200-299
// with this body and that status, 500 below 400 (fetchInternalImage in
// packages/next/src/server/image-optimizer.ts).
const INTERNAL_RESPONSE_INVALID = '"url" parameter is valid but internal response is invalid';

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
      expect(await image.text(), cookie).toBe(INTERNAL_RESPONSE_INVALID);
      expect(image.headers()["content-type"] ?? "", cookie).not.toContain("image/");
      expect(Buffer.from(await image.body()).includes(privatePng), cookie).toBe(false);
    }
  });

  // Next.js follows a redirect a local source answers with, up to
  // images.maximumRedirects (fetchInternalImage in
  // packages/next/src/server/image-optimizer.ts).
  test("follows a redirect middleware answers the source with", async ({ request }) => {
    const image = await request.get(imagePath("/image-source-redirect.png"));
    expect(image.status()).toBe(200);
    expect(image.headers()["content-type"] ?? "").toContain("image/");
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
    // Ported from Next.js: test/e2e/image-optimizer/util.ts
    // ("should error if the image file does not exist")
    // https://github.com/vercel/next.js/blob/canary/test/e2e/image-optimizer/util.ts
    const missing = await request.get(imagePath("/missing.png"));
    expect(missing.status()).toBe(404);
    expect(await missing.text()).toBe(INTERNAL_RESPONSE_INVALID);
    // A page answers this source with a 200 that is not an image.
    // Ported from Next.js: test/e2e/image-optimizer/util.ts
    // ("should error if the resource isn't a valid image")
    const page = await request.get(imagePath("/docs/photo.png"));
    expect(page.status()).toBe(400);
    expect(await page.text()).toBe("The requested resource isn't a valid image.");
    // Next.js rejects a source that is itself the image endpoint.
    expect((await request.get(imagePath(imageQuery("/heart.png")))).status()).toBe(400);

    for (const source of ["/logo.svg", "/logo.svg?.png"]) {
      const svg = await request.get(imagePath(source));
      expect(svg.status(), source).toBe(400);
      expect(await svg.text(), source).toBe(
        '"url" parameter is valid but image type is not allowed',
      );
    }
  });
});
