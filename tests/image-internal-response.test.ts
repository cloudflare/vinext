// The image handler rejects a local source whose internal response is not
// 2xx with that status, before it reads the source as an image.
//
// Ported from Next.js (vercel/next.js#97957):
// - test/unit/image-optimizer/fetch-internal-image.test.ts
//   ("should throw error when the internal response is a 404")
// - test/e2e/image-optimizer/util.ts
//   ("should error if the image file does not exist": 404,
//   '"url" parameter is valid but internal response is invalid';
//   "should error if the resource isn't a valid image": a 2xx non-image
//   keeps the 400 "The requested resource isn't a valid image.")
// fetchInternalImage in packages/next/src/server/image-optimizer.ts throws
// `new ImageError(statusCode, ...)` for any status outside 200-299, and
// ImageError maps a status below 400 to 500.
import { describe, expect, it } from "vite-plus/test";
import {
  handleImageOptimization,
  invalidImageSourceResponse,
} from "../packages/vinext/src/server/image-optimization.js";

const INTERNAL_RESPONSE_INVALID = '"url" parameter is valid but internal response is invalid';
const INVALID_IMAGE = "The requested resource isn't a valid image.";

const request = (source: string) =>
  new Request(`https://example.com/_next/image?url=${encodeURIComponent(source)}&w=640&q=75`, {
    headers: { accept: "image/webp" },
  });

async function read(res: Response) {
  return { status: res.status, body: await res.text() };
}

describe("image handler internal response status", () => {
  it("keeps a 400 for a 2xx non-image source", async () => {
    const res = await handleImageOptimization(request("/text.txt"), {
      fetchAsset: async () =>
        new Response("not an image\n", { headers: { "Content-Type": "text/plain" } }),
    });
    expect(res.status).toBe(400);
    await res.arrayBuffer();
  });

  it("sends the invalid-image error a source fetcher answers with as is", async () => {
    const res = await handleImageOptimization(request("/page.png"), {
      fetchAsset: async () => invalidImageSourceResponse(),
    });
    expect(await read(res)).toEqual({ status: 400, body: INVALID_IMAGE });
  });

  it.each([
    [404, 404],
    [401, 401],
    [403, 403],
    // A redirect; ImageError maps a status below 400 to 500.
    [307, 500],
  ])("answers a %i source with %i", async (sourceStatus, expected) => {
    const res = await handleImageOptimization(request("/a.png"), {
      fetchAsset: async () =>
        new Response("<html>not found</html>", {
          status: sourceStatus,
          headers: {
            "Content-Type": "text/html",
            ...(sourceStatus === 307 ? { Location: "/b.png" } : {}),
          },
        }),
    });
    expect(await read(res)).toEqual({ status: expected, body: INTERNAL_RESPONSE_INVALID });
    expect(res.headers.get("location")).toBeNull();
  });
});
