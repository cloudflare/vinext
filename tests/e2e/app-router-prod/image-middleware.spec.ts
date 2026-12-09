import { expect, test, type APIRequestContext } from "@playwright/test";

const imagePath = (endpoint: string, source: string) =>
  `${endpoint}?url=${encodeURIComponent(source)}&w=640&q=75`;

// Next.js keeps the status the application answered a source with, 500 in
// place of a redirect (fetchInternalImage, https://github.com/vercel/next.js/pull/97957).
const INVALID_INTERNAL = '"url" parameter is valid but internal response is invalid';

// The protected image's bytes, read through the cookie middleware admits.
async function readPrivatePng(request: APIRequestContext): Promise<Buffer> {
  const response = await request.get("/members%20only/private.png", {
    headers: { cookie: "members=1" },
  });
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toBe("image/png");
  return Buffer.from(await response.body());
}

// Verified against Next.js 16.2.7 `next start`: middleware runs on the image
// endpoint before it reads a source, and the optimizer fetches a local source
// through the router without the caller's cookies (fetchInternalImage in
// packages/next/src/server/image-optimizer.ts), so middleware admits it as an
// anonymous direct request.
test.describe("image optimization endpoint behind middleware", () => {
  for (const endpoint of ["/_next/image", "/_vinext/image"]) {
    test(`${endpoint} returns middleware's denial of the endpoint`, async ({ request }) => {
      const direct = await request.get("/image-endpoint-guarded.png");
      expect(direct.status()).toBe(200);
      const guardedPng = Buffer.from(await direct.body());

      const image = await request.get(imagePath(endpoint, "/image-endpoint-guarded.png"));
      expect(image.status()).toBe(403);
      const body = Buffer.from(await image.body());
      expect(body.toString()).toBe("image endpoint blocked by middleware");
      expect(body.includes(guardedPng)).toBe(false);
    });

    test(`${endpoint} does not serve a source middleware denies`, async ({ request }) => {
      const privatePng = await readPrivatePng(request);
      const direct = await request.get("/members%20only/private.png");
      expect(direct.status()).toBe(403);

      const image = await request.get(imagePath(endpoint, "/members only/private.png"));
      expect(image.status()).toBe(403);
      expect(await image.text()).toBe(INVALID_INTERNAL);
      expect(image.headers()["content-type"] ?? "").not.toContain("image/");
      expect(Buffer.from(await image.body()).includes(privatePng)).toBe(false);
    });
  }

  // The unreserved `%69` is canonicalized at the request boundary, so an
  // encoded spelling is the endpoint, and middleware's denial of it applies.
  test("returns middleware's denial of the endpoint through an encoded pathname", async ({
    request,
  }) => {
    for (const endpoint of ["/_next/%69mage", "/_vinext/%69mage"]) {
      const image = await request.get(imagePath(endpoint, "/image-endpoint-guarded.png"));
      expect(image.status(), endpoint).toBe(403);
      expect(await image.text(), endpoint).toBe("image endpoint blocked by middleware");
      expect(image.headers()["content-type"] ?? "", endpoint).not.toContain("image/");
    }
  });

  // The source pathname decoded once names the file, as for a direct request,
  // so this source is public/members%20only/private.png, which middleware
  // doesn't protect, and never public/members only/private.png.
  test("serves a source whose name holds a literal percent escape", async ({ request }) => {
    const privatePng = await readPrivatePng(request);
    const direct = await request.get("/members%2520only/private.png");
    expect(direct.status()).toBe(200);
    const literalPng = Buffer.from(await direct.body());
    expect(literalPng.equals(privatePng)).toBe(false);

    const image = await request.get(imagePath("/_next/image", "/members%2520only/private.png"));
    expect(image.status()).toBe(200);
    expect(Buffer.from(await image.body()).equals(literalPng)).toBe(true);
  });

  test("fetches the source without the caller's cookies", async ({ request }) => {
    const privatePng = await readPrivatePng(request);
    const image = await request.get(imagePath("/_next/image", "/members only/private.png"), {
      headers: { cookie: "members=1" },
    });
    expect(image.status()).toBe(403);
    expect(await image.text()).toBe(INVALID_INTERNAL);
    expect(Buffer.from(await image.body()).includes(privatePng)).toBe(false);
  });

  test("serves an admitted source with middleware's response headers", async ({ request }) => {
    const direct = await request.get("/heart.png");
    expect(direct.status()).toBe(200);
    const heartPng = Buffer.from(await direct.body());

    const image = await request.get(imagePath("/_next/image", "/heart.png"));
    expect(image.status()).toBe(200);
    expect(image.headers()["content-type"]).toBe("image/png");
    expect(image.headers()["content-security-policy"]).toBe(
      "script-src 'none'; frame-src 'none'; sandbox;",
    );
    expect(image.headers()["x-mw-image-endpoint"]).toBe("true");
    // Next.js's image policy at the default `images.minimumCacheTTL`.
    expect(image.headers()["cache-control"]).toBe("public, max-age=14400, must-revalidate");
    expect(Buffer.from(await image.body()).equals(heartPng)).toBe(true);
  });

  // Verified against Next.js 16.2.7 `next start`: next.config headers() go on
  // the image and on the error for a source it cannot serve, below middleware's
  // headers and, on the image, below its own Content-Security-Policy and
  // Content-Type.
  test("sends next.config headers with the image", async ({ request }) => {
    for (const [source, status, csp, contentType] of [
      ["/heart.png", 200, "script-src 'none'; frame-src 'none'; sandbox;", "image/png"],
      ["/missing.png", 404, "config-csp", "text/x-config-image"],
    ] as const) {
      const image = await request.get(imagePath("/_next/image", source));
      expect(image.status(), source).toBe(status);
      expect(image.headers()["x-e2e-header"], source).toBe("vinext-e2e");
      expect(image.headers()["x-mw-image-endpoint"], source).toBe("true");
      expect(image.headers()["content-security-policy"], source).toBe(csp);
      expect(image.headers()["content-type"], source).toBe(contentType);
    }
  });

  test("serves the image query middleware or config rewrites to", async ({ request }) => {
    const direct = await request.get("/heart.png");
    const heartPng = Buffer.from(await direct.body());

    for (const path of [
      "/middleware-image-rewrite",
      "/config-image-rewrite",
      imagePath("/_next/image", "/image-endpoint-replaced.png"),
    ]) {
      const image = await request.get(path);
      expect(image.status(), path).toBe(200);
      expect(image.headers()["content-type"], path).toBe("image/png");
      expect(Buffer.from(await image.body()).equals(heartPng), path).toBe(true);
    }
  });

  test("keeps rejecting missing and SVG sources", async ({ request }) => {
    // Ported from Next.js: test/integration/image-optimizer/test/util.ts
    // https://github.com/vercel/next.js/blob/canary/test/integration/image-optimizer/test/util.ts
    const missing = await request.get(imagePath("/_next/image", "/missing.png"));
    expect(missing.status()).toBe(404);
    expect(await missing.text()).toBe(INVALID_INTERNAL);

    // The type comes from the file served, so an image extension in the
    // source's query or hash does not admit an SVG. Like Next.js, the file's
    // bytes decide, so neither does an image extension on an SVG file, held
    // in memory or (above 64 KiB) read from disk.
    for (const source of [
      "/logo/logo.svg",
      "/logo/logo.svg?.png",
      "/logo/logo.svg#.png",
      "/logo/logo-svg.png",
      "/logo/logo-svg.avif",
      "/logo/logo-svg-large.png",
    ]) {
      const svg = await request.get(imagePath("/_next/image", source));
      expect(svg.status(), source).toBe(400);
      expect(await svg.text(), source).toBe(
        '"url" parameter is valid but image type is not allowed',
      );
    }
  });

  test("answers 413 for a source past images.maximumResponseBody", async ({ request }) => {
    // next.config.ts sets the limit to 2,000,000 bytes; these sources, a PNG and
    // an SVG named .png, are past it. Next.js answers 413 for a source past the
    // limit before typing it (fetchInternalImage).
    for (const source of ["/logo/too-large.png", "/logo/too-large-svg.png"]) {
      const response = await request.get(imagePath("/_next/image", source));
      expect(response.status(), source).toBe(413);
      expect(await response.text(), source).toBe(
        '"url" parameter is valid but internal response is invalid',
      );
    }
    // Next.js requests the source with the endpoint's method, so the static
    // file's 405 comes first.
    const post = await request.post(imagePath("/_next/image", "/logo/too-large.png"));
    expect(post.status()).toBe(405);
  });
});
