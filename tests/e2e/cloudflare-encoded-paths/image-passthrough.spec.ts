import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

// This App Router Worker configures no image optimizer. Like the Pages Router
// Worker and the Node server, it serves an admitted source unoptimized with
// Next.js's image headers instead of redirecting to the source.
test.describe("/_next/image without an image optimizer", () => {
  test("serves the source as-is instead of redirecting to it", async ({ request }) => {
    const original = Buffer.from(await (await request.get("/vinext-image.png")).body());
    const response = await request.get("/_next/image?url=%2Fvinext-image.png&w=64&q=75", {
      headers: { Accept: "image/avif,image/webp,*/*" },
      maxRedirects: 0,
    });
    expect(response.status()).toBe(200);
    expect(response.headers()["location"]).toBeUndefined();
    expect(response.headers()["content-type"]).toBe("image/png");
    expect(Buffer.from(await response.body()).equals(original)).toBe(true);
    // Next.js's image policy at the default `images.minimumCacheTTL`.
    expect(response.headers()["cache-control"]).toBe("public, max-age=14400, must-revalidate");
    expect(response.headers()["content-security-policy"]).toBe(
      "script-src 'none'; frame-src 'none'; sandbox;",
    );
    expect(response.headers()["x-nextjs-cache"]).toBe("MISS");
  });

  // The source pathname decoded once names the file, as for a direct request,
  // so this source is public/members%20only/private.png, which middleware
  // doesn't protect, and never public/members only/private.png.
  test("serves a source whose name holds a literal percent escape", async ({ request }) => {
    const publicDir = path.resolve(process.cwd(), "tests/fixtures/cf-app-basic/public");
    const literalPng = fs.readFileSync(path.join(publicDir, "members%20only/private.png"));
    expect(
      literalPng.equals(fs.readFileSync(path.join(publicDir, "members only/private.png"))),
    ).toBe(false);
    const direct = await request.get("/members%2520only/private.png");
    expect(direct.status()).toBe(200);
    expect(Buffer.from(await direct.body()).equals(literalPng)).toBe(true);
    const response = await request.get(
      `/_next/image?url=${encodeURIComponent("/members%2520only/private.png")}&w=64&q=75`,
      { maxRedirects: 0 },
    );
    expect(response.status()).toBe(200);
    expect(Buffer.from(await response.body()).equals(literalPng)).toBe(true);

    const protectedSource = await request.get(
      `/_next/image?url=${encodeURIComponent("/members only/private.png")}&w=64&q=75`,
      { maxRedirects: 0 },
    );
    // Next.js keeps the status middleware answers the source with.
    expect(protectedSource.status()).toBe(403);
  });

  // Ported from Next.js: test/e2e/image-optimizer/util.ts
  // ("should error if the image file does not exist")
  // https://github.com/vercel/next.js/blob/canary/test/e2e/image-optimizer/util.ts
  test("rejects a missing source", async ({ request }) => {
    const response = await request.get("/_next/image?url=%2Fmissing.png&w=64&q=75", {
      maxRedirects: 0,
    });
    expect(response.status()).toBe(404);
    expect(await response.text()).toBe('"url" parameter is valid but internal response is invalid');
  });
});
