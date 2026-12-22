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
  markImageBuildAsset,
  markImageStaticSource,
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
    // A redirect without a Location to follow; ImageError maps a status
    // below 400 to 500.
    [307, 500],
  ])("answers a %i source with %i", async (sourceStatus, expected) => {
    const res = await handleImageOptimization(request("/a.png"), {
      fetchAsset: async () =>
        new Response("<html>not found</html>", {
          status: sourceStatus,
          headers: {
            "Content-Type": "text/html",
          },
        }),
    });
    expect(await read(res)).toEqual({ status: expected, body: INTERNAL_RESPONSE_INVALID });
    expect(res.headers.get("location")).toBeNull();
  });
});

// Ported from Next.js: fetchInternalImage follows a local source's redirect up
// to images.maximumRedirects (packages/next/src/server/image-optimizer.ts),
// test/unit/image-optimizer/fetch-internal-image.test.ts ("should throw error
// when the internal response exceeds the redirect limit", "should reject
// protocol-relative redirects", "should skip local pattern validation for
// internal redirects") and test/e2e/image-optimizer/util.ts ("should return
// 508 after redirecting too many times").
describe("image handler internal redirects", () => {
  // A PNG signature is enough for the handler to serve the source as an image.
  const png = () =>
    new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
      headers: { "Content-Type": "image/png" },
    });
  const redirect = (location: string, status = 307) =>
    new Response(null, { status, headers: { Location: location } });

  it.each([301, 302, 303, 307, 308])("follows a %i to a local image", async (status) => {
    const fetched: string[] = [];
    const res = await handleImageOptimization(request("/a.png"), {
      fetchAsset: async (path) => {
        fetched.push(path);
        return path === "/a.png" ? redirect("/b.png", status) : png();
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(fetched).toEqual(["/a.png", "/b.png"]);
    await res.arrayBuffer();
  });

  it("skips images.localPatterns for a redirect's target", async () => {
    const res = await handleImageOptimization(
      request("/allowed.png"),
      { fetchAsset: async (path) => (path === "/allowed.png" ? redirect("/blocked.png") : png()) },
      undefined,
      { localPatterns: [{ pathname: "/allowed.png", search: "" }] },
    );
    expect(res.status).toBe(200);
    await res.arrayBuffer();
  });

  it("answers 508 once images.maximumRedirects redirects were followed", async () => {
    const fetched: string[] = [];
    const loop = { fetchAsset: async (path: string) => (fetched.push(path), redirect(path)) };
    expect(await read(await handleImageOptimization(request("/a.png"), loop))).toEqual({
      status: 508,
      body: INTERNAL_RESPONSE_INVALID,
    });
    // The default limit is 3: the source and three redirects are fetched.
    expect(fetched).toHaveLength(4);

    fetched.length = 0;
    const res = await handleImageOptimization(request("/a.png"), loop, undefined, {
      maximumRedirects: 0,
    });
    expect(await read(res)).toEqual({ status: 508, body: INTERNAL_RESPONSE_INVALID });
    expect(fetched).toEqual(["/a.png"]);
  });

  it.each([
    ["//example.com/b.png", '"url" parameter cannot be a protocol-relative URL (//)'],
    // vinext reads a backslash as a slash, as it does for the url parameter.
    ["/\\example.com/b.png", '"url" parameter cannot be a protocol-relative URL (//)'],
    ["/_next/image?url=%2Fb.png&w=640&q=75", '"url" parameter cannot be recursive'],
    ["data:image/png;base64,iVBORw0KGgo=", '"url" parameter is invalid'],
  ])("answers 400 for a redirect to %s", async (location, message) => {
    const res = await handleImageOptimization(request("/a.png"), {
      fetchAsset: async () => redirect(location),
    });
    expect(await read(res)).toEqual({ status: 400, body: message });
  });

  it("keeps the 500 for a redirect to an absolute URL, which it does not fetch", async () => {
    const fetched: string[] = [];
    const res = await handleImageOptimization(request("/a.png"), {
      fetchAsset: async (path) => (fetched.push(path), redirect("https://example.com/b.png")),
    });
    expect(await read(res)).toEqual({ status: 500, body: INTERNAL_RESPONSE_INVALID });
    expect(fetched).toEqual(["/a.png"]);
  });

  // Next.js reads `isStatic`, which makes the image immutable, from the
  // requested URL in validateParams, before fetchInternalImage follows a
  // redirect. A URL that redirects to a build asset keeps a must-revalidate
  // policy derived from the asset's own Cache-Control.
  it("serves a build asset a redirect reaches without the immutable policy", async () => {
    const asset = "/_next/static/media/a.png";
    const buildAsset = () => {
      const response = png();
      response.headers.set("Cache-Control", "public, max-age=31536000, immutable");
      // The host marks a build asset fetched for a static media href static
      // too; only the source requested decides whether the image is.
      return markImageStaticSource(markImageBuildAsset(response));
    };
    const fetchAsset = async (path: string) => (path === asset ? buildAsset() : redirect(asset));

    const direct = await handleImageOptimization(request(asset), { fetchAsset });
    expect(direct.status).toBe(200);
    expect(direct.headers.get("cache-control")).toBe("public, max-age=315360000, immutable");
    await direct.arrayBuffer();

    const redirected = await handleImageOptimization(request("/avatar"), { fetchAsset });
    expect(redirected.status).toBe(200);
    expect(redirected.headers.get("cache-control")).toBe(
      "public, max-age=31536000, must-revalidate",
    );
    await redirected.arrayBuffer();
  });

  // The inverse: a build asset URL that redirects stays immutable, as Next.js
  // reads `isStatic` from the URL requested, whatever it redirects to.
  it("keeps the immutable policy of a build asset URL that redirects", async () => {
    const alias = "/_next/static/media/alias.png";
    const fetchAsset = async (path: string) => {
      if (path === alias) return markImageStaticSource(markImageBuildAsset(redirect("/b.png")));
      const response = png();
      response.headers.set("Cache-Control", "public, max-age=0, must-revalidate");
      return response;
    };
    for (const transformImage of [
      undefined,
      async () => new Response("optimized", { headers: { "Content-Type": "image/webp" } }),
    ]) {
      const res = await handleImageOptimization(request(alias), { fetchAsset, transformImage });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=315360000, immutable");
      await res.arrayBuffer();
    }
  });

  it("fetches the source again from the redirect's target", async () => {
    // A transform that fails leaves the read source behind, so the fallback
    // fetches it again.
    const fetched: string[] = [];
    const res = await handleImageOptimization(request("/a.png"), {
      fetchAsset: async (path) => {
        fetched.push(path);
        return path === "/a.png" ? redirect("/b.png") : png();
      },
      transformImage: async () => {
        throw new Error("transform failed");
      },
    });
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    expect(fetched.slice(1).every((path) => path === "/b.png")).toBe(true);
  });
});
