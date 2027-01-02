import { describe, expect, it } from "vite-plus/test";
import { isAnimatedImage } from "../packages/vinext/src/server/image-animation.js";
import { ImageSourceReader } from "../packages/vinext/src/server/image-source-reader.js";
import {
  handleImageOptimization,
  IMAGE_TYPE_NOT_ALLOWED_MESSAGE,
  markImageStaticSource,
  sniffImageContentType,
} from "../packages/vinext/src/server/image-optimization.js";

// Ported from Next.js: packages/next/src/server/image-optimizer.ts
// https://github.com/vercel/next.js/blob/v16.2.6/packages/next/src/server/image-optimizer.ts
// `imageOptimizer` serves `BYPASS_TYPES` (SVG, ICO, ICNS, BMP, JPEG XL, HEIC,
// and in canary TIFF: image-optimizer/transform.ts, "should maintain tiff" in
// test/e2e/image-optimizer/util.ts)
// and animated GIF, PNG and WebP sources as-is, and rejects SVG unless
// `images.dangerouslyAllowSVG` is set.

const GIF_HEADER = [
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255,
];
const GIF_FRAME = [
  0x21, 0xf9, 4, 0, 10, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0,
];
const STATIC_GIF = new Uint8Array([...GIF_HEADER, ...GIF_FRAME, 0x3b]);
const ANIMATED_GIF = new Uint8Array([...GIF_HEADER, ...GIF_FRAME, ...GIF_FRAME, 0x3b]);

function pngChunk(type: string, data: number[] = []): number[] {
  const length = data.length;
  return [
    (length >>> 24) & 0xff,
    (length >>> 16) & 0xff,
    (length >>> 8) & 0xff,
    length & 0xff,
    ...Array.from(type, (char) => char.charCodeAt(0)),
    ...data,
    0,
    0,
    0,
    0,
  ];
}
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const STATIC_PNG = new Uint8Array([
  ...PNG_SIGNATURE,
  ...pngChunk("IHDR", Array(13).fill(0)),
  ...pngChunk("IDAT", [0]),
  ...pngChunk("IEND"),
]);
const ANIMATED_PNG = new Uint8Array([
  ...PNG_SIGNATURE,
  ...pngChunk("IHDR", Array(13).fill(0)),
  ...pngChunk("acTL", Array(8).fill(0)),
  ...pngChunk("fcTL", Array(26).fill(0)),
  ...pngChunk("IDAT", [0]),
  ...pngChunk("fcTL", Array(26).fill(0)),
  ...pngChunk("fdAT", [0, 0, 0, 1, 0]),
  ...pngChunk("IEND"),
]);

function riff(chunks: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array([
    ...Array.from("RIFF", (char) => char.charCodeAt(0)),
    0,
    0,
    0,
    0,
    ...Array.from(`WEBP${chunks}`, (char) => char.charCodeAt(0)),
  ]);
}
const STATIC_WEBP = riff("VP8 \0\0\0\0");
// A VP8X chunk (10 bytes of payload) whose flags set the animation bit (0x02).
const ANIMATED_WEBP = riff("VP8X\x0a\0\0\0\x02\0\0\0\0\0\0\0\0\0ANIM\0\0\0\0");
// The same header without the animation bit, with `ANIM` bytes in its metadata.
const STILL_VP8X_WEBP = riff("VP8X\x0a\0\0\0\0\0\0\0\0\0\0\0\0\0EXIF\x04\0\0\0ANIM");

/** An AVIF that starts with an `ftyp` box of the given major and compatible brands. */
function avif(major: string, compatible: string[]): Uint8Array<ArrayBuffer> {
  // size(4) "ftyp" major(4) minor_version(4) compatible(4 each), then an empty mdat box.
  const ftyp = `\0\0\0\0ftyp${major}\0\0\0\0${compatible.join("")}`;
  const bytes = new Uint8Array(Array.from(`${ftyp}\0\0\0\x08mdat`, (char) => char.charCodeAt(0)));
  new DataView(bytes.buffer).setUint32(0, ftyp.length);
  return bytes;
}

/** A stream of `bytes` in chunks of `chunkSize`, counting the chunks pulled. */
function chunkedSource(bytes: Uint8Array, chunkSize: number) {
  const source = { pulled: 0, body: null as unknown as ReadableStream<Uint8Array> };
  let offset = 0;
  source.body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) return controller.close();
      source.pulled += 1;
      controller.enqueue(bytes.slice(offset, offset + chunkSize));
      offset += chunkSize;
    },
  });
  return source;
}

/**
 * A `text/html` source that fails with `reason` after 6 bytes: fewer than the
 * 12 signature bytes, so it fails while its type is sniffed.
 */
function failingSignatureSource(reason: unknown): Response {
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) return controller.error(reason);
      sent = true;
      controller.enqueue(new TextEncoder().encode("<!doct"));
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/html" } });
}

const UPSTREAM_INVALID_MESSAGE = '"url" parameter is valid but upstream response is invalid';

// A GIF frame whose image data runs to about 2 MiB, past what detection holds.
const LARGE_GIF_FRAME = [
  0x2c,
  ...Array(9).fill(0),
  2,
  ...Array.from({ length: 8_000 }, () => [255, ...Array(255).fill(1)]).flat(),
  0,
];

describe("isAnimatedImage", () => {
  const isAnimated = async (bytes: Uint8Array) => {
    // Parse byte by byte as well as whole, so no check depends on chunking.
    const whole = await isAnimatedImage(
      new ImageSourceReader(chunkedSource(bytes, Math.max(bytes.byteLength, 1)).body, Infinity),
    );
    const bytewise = await isAnimatedImage(
      new ImageSourceReader(chunkedSource(bytes, 1).body, Infinity),
    );
    expect(bytewise).toBe(whole);
    return whole;
  };

  it("detects animated GIF, PNG, WebP and AVIF like Next.js' is-animated", async () => {
    expect(await isAnimated(ANIMATED_GIF)).toBe(true);
    expect(await isAnimated(ANIMATED_PNG)).toBe(true);
    expect(await isAnimated(ANIMATED_WEBP)).toBe(true);
    expect(await isAnimated(avif("avis", ["avif", "mif1"]))).toBe(true);
    expect(await isAnimated(avif("avif", ["mif1", "avis"]))).toBe(true);
    const largeGif = new Uint8Array([...GIF_HEADER, ...LARGE_GIF_FRAME, ...GIF_FRAME, 0x3b]);
    expect(
      await isAnimatedImage(new ImageSourceReader(chunkedSource(largeGif, 4_093).body, Infinity)),
    ).toBe(true);
  });

  it("treats single-frame images and other formats as still", async () => {
    expect(await isAnimated(STATIC_GIF)).toBe(false);
    expect(await isAnimated(STATIC_PNG)).toBe(false);
    expect(await isAnimated(STATIC_WEBP)).toBe(false);
    expect(await isAnimated(avif("avif", ["mif1", "miaf"]))).toBe(false);
    // Another ISOBMFF brand is not AVIF, even when it lists `avis` later.
    expect(await isAnimated(avif("heic", ["mif1"]))).toBe(false);
    expect(await isAnimated(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(false);
    expect(await isAnimated(new Uint8Array())).toBe(false);
  });

  // Like canary's is-animated, only the VP8X animation flag counts: `ANIM`
  // bytes elsewhere in a still WebP don't make it animated.
  it("reads a WebP's animation from its VP8X flag, not from ANIM bytes", async () => {
    expect(await isAnimated(STILL_VP8X_WEBP)).toBe(false);
    const bytes = new Uint8Array(65_536 + 8);
    bytes.set(STATIC_WEBP);
    bytes.set([0x41, 0x4e, 0x49, 0x4d], 65_534);
    expect(await isAnimated(bytes)).toBe(false);
  });

  it("ends the scan at a truncated PNG chunk", async () => {
    expect(await isAnimated(ANIMATED_PNG.subarray(0, PNG_SIGNATURE.length + 30))).toBe(false);
  });
});

describe("handleImageOptimization formats Next.js does not optimize", () => {
  const imageRequest = (source: string) =>
    new Request(`http://localhost/_next/image?url=${encodeURIComponent(source)}&w=640&q=75`, {
      headers: { Accept: "image/avif,image/webp,*/*" },
    });

  function handlers(body: BodyInit, contentType: string) {
    const transformed: string[] = [];
    return {
      transformed,
      handlers: {
        fetchAsset: async () =>
          new Response(body, { status: 200, headers: { "Content-Type": contentType } }),
        transformImage: async (input: ReadableStream, options: { format: string }) => {
          transformed.push(new TextDecoder().decode(await new Response(input).arrayBuffer()));
          return new Response("transformed", { headers: { "Content-Type": options.format } });
        },
      },
    };
  }

  for (const [source, contentType, responseType] of [
    ["/favicon.ico", "image/x-icon", "image/x-icon"],
    ["/favicon.ico", "image/vnd.microsoft.icon", "image/x-icon"],
    ["/icon.icns", "image/x-icns", "image/x-icns"],
    ["/image.bmp", "image/bmp", "image/bmp"],
    ["/image.jxl", "image/jxl", "image/jxl"],
    ["/image.heic", "image/heic", "image/heic"],
    ["/image.tiff", "image/tiff", "image/tiff"],
  ] as const) {
    it(`serves ${contentType} as-is without transforming it`, async () => {
      const { handlers: imageHandlers, transformed } = handlers("source-bytes", contentType);
      const response = await handleImageOptimization(imageRequest(source), imageHandlers);
      expect(response.status).toBe(200);
      expect(transformed).toEqual([]);
      expect(await response.text()).toBe("source-bytes");
      expect(response.headers.get("Content-Type")).toBe(responseType);
      expect(response.headers.get("Cache-Control")).toBe("public, max-age=14400, must-revalidate");
      expect(response.headers.get("Vary")).toBe("Accept");
      expect(response.headers.get("Content-Security-Policy")).toBe(
        "script-src 'none'; frame-src 'none'; sandbox;",
      );
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(response.headers.get("x-nextjs-cache")).toBe("MISS");
    });
  }

  it("rejects SVG without dangerouslyAllowSVG and serves it as-is with it", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>';
    const blocked = handlers(svg, "image/svg+xml");
    const rejected = await handleImageOptimization(imageRequest("/logo.svg"), blocked.handlers);
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).toBe('"url" parameter is valid but image type is not allowed');
    expect(rejected.headers.get("x-nextjs-cache")).toBeNull();

    const allowed = handlers(svg, "image/svg+xml");
    const response = await handleImageOptimization(
      imageRequest("/logo.svg"),
      allowed.handlers,
      undefined,
      { dangerouslyAllowSVG: true },
    );
    expect(response.status).toBe(200);
    expect(allowed.transformed).toEqual([]);
    expect(await response.text()).toBe(svg);
    expect(response.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=14400, must-revalidate");
    expect(response.headers.get("Content-Security-Policy")).toBe(
      "script-src 'none'; frame-src 'none'; sandbox;",
    );
  });

  it("keeps a build asset immutable, but not a public file under a _next/static folder", async () => {
    const { handlers: imageHandlers } = handlers("source-bytes", "image/x-icon");
    const buildAsset = await handleImageOptimization(
      imageRequest("/_next/static/media/favicon.0a1b2c3d.ico"),
      {
        ...imageHandlers,
        fetchAsset: async () => markImageStaticSource(await imageHandlers.fetchAsset()),
      },
    );
    expect(buildAsset.headers.get("Cache-Control")).toBe("public, max-age=315360000, immutable");
    const publicFile = await handleImageOptimization(
      imageRequest("/avatars/_next/static/favicon.ico"),
      imageHandlers,
    );
    expect(publicFile.headers.get("Cache-Control")).toBe("public, max-age=14400, must-revalidate");
  });

  for (const [name, bytes, contentType] of [
    ["GIF", ANIMATED_GIF, "image/gif"],
    ["PNG", ANIMATED_PNG, "image/png"],
    ["WebP", ANIMATED_WEBP, "image/webp"],
  ] as const) {
    it(`serves an animated ${name} as-is`, async () => {
      const { handlers: imageHandlers, transformed } = handlers(bytes, contentType);
      const response = await handleImageOptimization(imageRequest("/animated"), imageHandlers);
      expect(response.status).toBe(200);
      expect(transformed).toEqual([]);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
      expect(response.headers.get("Content-Type")).toBe(contentType);
      expect(response.headers.get("Cache-Control")).toBe("public, max-age=14400, must-revalidate");
    });
  }

  it("transforms a still GIF from its replayed bytes", async () => {
    const { handlers: imageHandlers, transformed } = handlers(STATIC_GIF, "image/gif");
    const response = await handleImageOptimization(imageRequest("/still.gif"), imageHandlers);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("transformed");
    expect(response.headers.get("Content-Type")).toBe("image/avif");
    expect(transformed).toEqual([new TextDecoder().decode(STATIC_GIF)]);
  });

  it("falls back to the replayed source when the transform fails", async () => {
    const response = await handleImageOptimization(imageRequest("/still.png"), {
      fetchAsset: async () =>
        new Response(STATIC_PNG, { status: 200, headers: { "Content-Type": "image/png" } }),
      transformImage: async (input: ReadableStream) => {
        await new Response(input).arrayBuffer();
        throw new Error("unsupported");
      },
    });
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(STATIC_PNG);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=14400, must-revalidate");
  });
});

describe("handleImageOptimization passthrough Cache-Control", () => {
  const imageRequest = (source: string) =>
    new Request(`http://localhost/_next/image?url=${encodeURIComponent(source)}&w=640&q=75`);
  const source = (contentType: string, cacheControl: string, body: BodyInit = "source") => ({
    fetchAsset: async () =>
      new Response(body, {
        status: 200,
        headers: { "Content-Type": contentType, "Cache-Control": cacheControl },
      }),
  });

  // Next.js sends max(images.minimumCacheTTL, the source's s-maxage or max-age).
  it("keeps a source max-age longer than the minimum TTL", async () => {
    for (const [cacheControl, expected] of [
      ["public, max-age=86400", "public, max-age=86400, must-revalidate"],
      ["public, max-age=60, s-maxage=90000", "public, max-age=90000, must-revalidate"],
      ['public, max-age="172800"', "public, max-age=172800, must-revalidate"],
      ["public, max-age=0, must-revalidate", "public, max-age=14400, must-revalidate"],
    ] as const) {
      const bypass = await handleImageOptimization(
        imageRequest("/favicon.ico"),
        source("image/x-icon", cacheControl),
      );
      expect(bypass.headers.get("Cache-Control"), cacheControl).toBe(expected);
      const unoptimized = await handleImageOptimization(
        imageRequest("/image.jpg"),
        source("image/jpeg", cacheControl),
      );
      expect(unoptimized.headers.get("Cache-Control"), cacheControl).toBe(expected);
    }
  });

  it("keeps an animated source's max-age", async () => {
    const response = await handleImageOptimization(imageRequest("/animated.gif"), {
      ...source("image/gif", "public, max-age=86400", ANIMATED_GIF),
      transformImage: async () => new Response("transformed"),
    });
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=86400, must-revalidate");
  });

  it("uses images.minimumCacheTTL as the least max-age", async () => {
    for (const [cacheControl, expected] of [
      ["public, max-age=0", "public, max-age=60, must-revalidate"],
      ["public, max-age=86400", "public, max-age=86400, must-revalidate"],
    ] as const) {
      const response = await handleImageOptimization(
        imageRequest("/favicon.ico"),
        source("image/x-icon", cacheControl),
        undefined,
        { minimumCacheTTL: 60 },
      );
      expect(response.headers.get("Cache-Control"), cacheControl).toBe(expected);
    }
  });

  it("uses only the minimum TTL after a failed transform", async () => {
    const response = await handleImageOptimization(imageRequest("/image.jpg"), {
      ...source("image/jpeg", "public, max-age=86400"),
      transformImage: async () => {
        throw new Error("unsupported");
      },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=14400, must-revalidate");
  });
});

describe("handleImageOptimization source size limit", () => {
  // Next.js reads at most `images.maximumResponseBody` (50 MB by default) of a
  // source and answers 413 past it.
  const TOO_LARGE = '"url" parameter is valid but internal response is invalid';
  const transformImage = async () => new Response("transformed");
  const imageRequest = new Request("http://localhost/_next/image?url=%2Fbig.png&w=640&q=75");

  it("rejects a source that declares more than the limit without reading it", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(1));
      },
    });
    const response = await handleImageOptimization(imageRequest, {
      fetchAsset: async () =>
        new Response(body, {
          status: 200,
          headers: { "Content-Type": "image/png", "Content-Length": "50000001" },
        }),
      transformImage,
    });
    expect(response.status).toBe(413);
    expect(await response.text()).toBe(TOO_LARGE);
    expect(pulled).toBeLessThanOrEqual(1);
  });

  it("passes the whole source to the optimizer whatever its chunking and Content-Length", async () => {
    const bytes = new Uint8Array(100_000).map((_, i) => i % 251);
    bytes.set(STATIC_PNG);
    for (const contentLength of [null, "10", String(bytes.byteLength), "200000"]) {
      let received: Uint8Array | null = null;
      const response = await handleImageOptimization(imageRequest, {
        fetchAsset: async () => {
          let offset = 0;
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (offset >= bytes.byteLength) return controller.close();
              controller.enqueue(bytes.slice(offset, offset + 7_000));
              offset += 7_000;
            },
          });
          const headers = new Headers({ "Content-Type": "image/png" });
          if (contentLength !== null) headers.set("Content-Length", contentLength);
          return new Response(body, { status: 200, headers });
        },
        transformImage: async (body) => {
          received = new Uint8Array(await new Response(body).arrayBuffer());
          return new Response("transformed", { headers: { "Content-Type": "image/webp" } });
        },
      });
      expect(response.status, String(contentLength)).toBe(200);
      expect(received, String(contentLength)).toEqual(bytes);
    }
  });

  // An APNG's detection reads it to the end; a source still streaming keeps
  // the length it declared, as a format served as-is does.
  it("sends a source read whole at the length read, not the one declared", async () => {
    for (const [bytes, transform] of [
      [ANIMATED_PNG, transformImage],
      [
        STATIC_PNG,
        async (input: ReadableStream) => {
          await new Response(input).arrayBuffer();
          throw new Error("unsupported");
        },
      ],
    ] as const) {
      for (const contentLength of ["3", "999"]) {
        const response = await handleImageOptimization(imageRequest, {
          fetchAsset: async () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(bytes);
                  controller.close();
                },
              }),
              {
                status: 200,
                headers: { "Content-Type": "image/png", "Content-Length": contentLength },
              },
            ),
          transformImage: transform,
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Length")).toBe(String(bytes.byteLength));
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
      }
    }
  });

  it("answers 413 when cancelling the source fails or never settles", async () => {
    for (const cancel of [
      () => Promise.reject(new Error("cancel failed")),
      () => new Promise<void>(() => {}),
    ]) {
      for (const declared of ["11", null]) {
        const response = await handleImageOptimization(
          imageRequest,
          {
            fetchAsset: async () => {
              const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                  controller.enqueue(new Uint8Array(6));
                },
                cancel,
              });
              const headers = new Headers({ "Content-Type": "image/png" });
              if (declared !== null) headers.set("Content-Length", declared);
              return new Response(body, { status: 200, headers });
            },
            transformImage,
          },
          undefined,
          { maximumResponseBody: 10 },
        );
        expect(response.status).toBe(413);
        expect(await response.text()).toBe(TOO_LARGE);
      }
    }
  });

  it("uses images.maximumResponseBody as the limit", async () => {
    const response = await handleImageOptimization(
      imageRequest,
      {
        fetchAsset: async () =>
          new Response(new Uint8Array(11), {
            status: 200,
            headers: { "Content-Type": "image/png" },
          }),
        transformImage,
      },
      undefined,
      { maximumResponseBody: 10 },
    );
    expect(response.status).toBe(413);
    expect(await response.text()).toBe(TOO_LARGE);
  });

  it("stops reading a source streamed to the optimizer once it exceeds the limit", async () => {
    const chunk = new Uint8Array(1_000_000);
    let enqueued = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        enqueued += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = await handleImageOptimization(imageRequest, {
      fetchAsset: async () =>
        new Response(body, { status: 200, headers: { "Content-Type": "image/png" } }),
      transformImage: async (input) => {
        await new Response(input).arrayBuffer();
        return new Response("transformed");
      },
    });
    expect(response.status).toBe(413);
    expect(await response.text()).toBe(TOO_LARGE);
    expect(cancelled).toBe(true);
    expect(enqueued).toBeLessThanOrEqual(52);
  });
});

describe("handleImageOptimization fallback after the optimizer rejects early", () => {
  const imageRequest = new Request("http://localhost/_next/image?url=%2Fbig.png&w=640&q=75");
  const bytes = new Uint8Array(158);
  bytes.set(STATIC_PNG);
  const rejectUnread = async () => Promise.reject(new Error("unsupported"));

  function source(contentLength: string | null, etag: string | null = null) {
    const fetched = { cancelled: [] as boolean[] };
    return {
      fetched,
      fetchAsset: async () => {
        const index = fetched.cancelled.push(false) - 1;
        let offset = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset >= bytes.byteLength) return controller.close();
            controller.enqueue(bytes.slice(offset, offset + 64));
            offset += 64;
          },
          cancel() {
            fetched.cancelled[index] = true;
          },
        });
        const headers = new Headers({ "Content-Type": "image/png" });
        if (contentLength !== null) headers.set("Content-Length", contentLength);
        if (etag !== null) headers.set("ETag", etag);
        return new Response(body, { status: 200, headers });
      },
    };
  }

  it("fetches a source again after a transform read part of it and released it", async () => {
    // A source without an ETag is hashed whole, so a partly read body must
    // not be hashed and served truncated.
    let fetches = 0;
    const response = await handleImageOptimization(imageRequest, {
      fetchAsset: async () => {
        fetches += 1;
        return new Response(chunkedSource(bytes, 64).body, {
          headers: { "Content-Type": "image/jpeg" },
        });
      },
      transformImage: async (body) => {
        const reader = body.getReader();
        await reader.read();
        reader.releaseLock();
        throw new Error("transform failed after reading a chunk");
      },
    });
    expect(response.status).toBe(200);
    expect(fetches).toBe(2);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it("answers 500 when the source fetched again fails inside its signature bytes", async () => {
    let fetches = 0;
    const response = await handleImageOptimization(imageRequest, {
      fetchAsset: async () => {
        fetches += 1;
        return fetches === 1
          ? new Response(chunkedSource(bytes, 64).body, {
              headers: { "Content-Type": "image/jpeg" },
            })
          : failingSignatureSource(new Error("source failed"));
      },
      transformImage: async (body) => {
        const reader = body.getReader();
        await reader.read();
        reader.releaseLock();
        throw new Error("transform failed after reading a chunk");
      },
    });
    expect(fetches).toBe(2);
    expect(response.status).toBe(500);
    expect(await response.text()).toBe(UPSTREAM_INVALID_MESSAGE);
  });

  it("cancels the source detection read before fetching it again", async () => {
    const { fetched, fetchAsset } = source(null);
    const response = await handleImageOptimization(imageRequest, {
      fetchAsset,
      transformImage: rejectUnread,
    });
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(fetched.cancelled).toEqual([true, false]);
  });

  it("keeps the source fetched again within images.maximumResponseBody", async () => {
    // The first fetch declares no length, so detection reads within the limit.
    let fetches = 0;
    const declared = source("158");
    const undeclared = source(null);
    const response = await handleImageOptimization(
      imageRequest,
      {
        fetchAsset: () => (fetches++ === 0 ? undeclared : declared).fetchAsset(),
        transformImage: rejectUnread,
      },
      undefined,
      { maximumResponseBody: 80 },
    );
    expect(response.status).toBe(413);

    // A source with an ETag streams, and errors once it passes the limit.
    const streamed = await handleImageOptimization(
      imageRequest,
      { fetchAsset: source(null, '"v1"').fetchAsset, transformImage: rejectUnread },
      undefined,
      { maximumResponseBody: 80 },
    );
    await expect(streamed.arrayBuffer()).rejects.toThrow();

    // Like Next.js, which hashes a source without an ETag (extractEtag), one
    // is read whole to hash it, and answers 413 past the limit.
    const hashed = await handleImageOptimization(
      imageRequest,
      { fetchAsset: source(null).fetchAsset, transformImage: rejectUnread },
      undefined,
      { maximumResponseBody: 80 },
    );
    expect(hashed.status).toBe(413);
    expect(await hashed.text()).toBe('"url" parameter is valid but internal response is invalid');
  });

  it("checks a source within images.maximumResponseBody before answering its ETag with 304", async () => {
    // Next.js reads the source within the limit before its ETag check, so a
    // conditional request for a source it cannot serve gets no 304.
    const handlers = { fetchAsset: source(null, '"v1"').fetchAsset, transformImage: rejectUnread };
    const full = await handleImageOptimization(imageRequest, handlers);
    const etag = full.headers.get("ETag")!;
    expect(etag).toBeTruthy();
    const conditional = new Request(imageRequest.url, { headers: { "If-None-Match": etag } });

    const tooLarge = await handleImageOptimization(conditional, handlers, undefined, {
      maximumResponseBody: 80,
    });
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.text()).toBe('"url" parameter is valid but internal response is invalid');

    const withinLimit = await handleImageOptimization(conditional, handlers, undefined, {
      maximumResponseBody: 158,
    });
    expect(withinLimit.status).toBe(304);
    expect(withinLimit.headers.get("ETag")).toBe(etag);

    // A source served as-is that fails while it streams.
    const failing = await handleImageOptimization(conditional, {
      fetchAsset: async () => {
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) return controller.error(new Error("source failed"));
            sent = true;
            controller.enqueue(new Uint8Array([0, 0, 1, 0]));
          },
        });
        return new Response(body, {
          headers: { "Content-Type": "image/x-icon", ETag: '"v1"' },
        });
      },
    });
    expect(failing.status).toBe(500);
  });
});

describe("handleImageOptimization animation detection memory", () => {
  // Deep equality is slow on megabytes; compare them natively.
  const sameBytes = (actual: Uint8Array | null, expected: Uint8Array) =>
    actual !== null && Buffer.from(actual).equals(Buffer.from(expected));
  const imageRequest = new Request("http://localhost/_next/image?url=%2Fbig&w=640&q=75");

  it("streams a still PNG to the optimizer without reading it ahead", async () => {
    const bytes = new Uint8Array(5_000_000);
    bytes.set(STATIC_PNG);
    const source = chunkedSource(bytes, 65_536);
    let pulledAtTransform = -1;
    let received: Uint8Array | null = null;
    let fetches = 0;
    const response = await handleImageOptimization(imageRequest, {
      fetchAsset: async () => {
        fetches += 1;
        return new Response(source.body, { status: 200, headers: { "Content-Type": "image/png" } });
      },
      transformImage: async (input) => {
        pulledAtTransform = source.pulled;
        received = new Uint8Array(await new Response(input).arrayBuffer());
        return new Response("transformed", { headers: { "Content-Type": "image/webp" } });
      },
    });
    expect(response.status).toBe(200);
    expect(pulledAtTransform).toBeLessThanOrEqual(2);
    expect(sameBytes(received, bytes)).toBe(true);
    expect(fetches).toBe(1);
  });

  it("fetches a source again once detection has read more than it holds", async () => {
    const animatedGif = new Uint8Array([...GIF_HEADER, ...LARGE_GIF_FRAME, ...GIF_FRAME, 0x3b]);
    for (const [bytes, contentType, animated] of [[animatedGif, "image/gif", true]] as const) {
      let fetches = 0;
      let received: Uint8Array | null = null;
      const response = await handleImageOptimization(imageRequest, {
        fetchAsset: async () => {
          fetches += 1;
          return new Response(chunkedSource(bytes, 65_536).body, {
            status: 200,
            headers: { "Content-Type": contentType },
          });
        },
        transformImage: async (input) => {
          received = new Uint8Array(await new Response(input).arrayBuffer());
          return new Response("transformed", { headers: { "Content-Type": "image/webp" } });
        },
      });
      expect(response.status, contentType).toBe(200);
      expect(fetches, contentType).toBe(2);
      if (animated) {
        expect(received, contentType).toBeNull();
        expect(sameBytes(new Uint8Array(await response.arrayBuffer()), bytes)).toBe(true);
      } else {
        expect(sameBytes(received, bytes), contentType).toBe(true);
      }
    }
  });

  // Next.js serves an animated image with the ETag and max-age of the source
  // whose bytes it sends (upstreamEtag, getMaxAge in image-optimizer.ts).
  it("sends the ETag and max-age of the source fetched again", async () => {
    const animatedGif = new Uint8Array([...GIF_HEADER, ...LARGE_GIF_FRAME, ...GIF_FRAME, 0x3b]);
    let fetches = 0;
    const response = await handleImageOptimization(imageRequest, {
      fetchAsset: async () => {
        fetches += 1;
        return new Response(chunkedSource(animatedGif, 65_536).body, {
          status: 200,
          headers: {
            "Content-Type": "image/gif",
            ETag: `"v${fetches}"`,
            "Cache-Control": fetches === 1 ? "public, max-age=60" : "public, max-age=86400",
          },
        });
      },
      transformImage: async () => new Response("transformed"),
    });
    expect(response.status).toBe(200);
    expect(fetches).toBe(2);
    expect(response.headers.get("etag")).toBe(Buffer.from('"v2"').toString("base64url"));
    expect(response.headers.get("cache-control")).toBe("public, max-age=86400, must-revalidate");
    expect(sameBytes(new Uint8Array(await response.arrayBuffer()), animatedGif)).toBe(true);
  });

  it("gives an image transformed from the source fetched again that source's max-age", async () => {
    const stillWebp = new Uint8Array(3_000_000);
    stillWebp.set(STATIC_WEBP);
    let fetches = 0;
    const response = await handleImageOptimization(imageRequest, {
      fetchAsset: async () => {
        fetches += 1;
        return new Response(chunkedSource(stillWebp, 65_536).body, {
          headers: {
            "Content-Type": "image/webp",
            "Cache-Control": fetches === 1 ? "public, max-age=86400" : "public, max-age=60",
          },
        });
      },
      transformImage: async (input) => {
        await new Response(input).arrayBuffer();
        return new Response("transformed", { headers: { "Content-Type": "image/webp" } });
      },
    });
    expect(response.status).toBe(200);
    expect(fetches).toBe(2);
    expect(response.headers.get("cache-control")).toBe("public, max-age=14400, must-revalidate");
  });

  it("refuses a source fetched again whose type is no longer allowed", async () => {
    const animatedGif = new Uint8Array([...GIF_HEADER, ...LARGE_GIF_FRAME, ...GIF_FRAME, 0x3b]);
    let fetches = 0;
    const response = await handleImageOptimization(imageRequest, {
      fetchAsset: async () => {
        fetches += 1;
        return fetches === 1
          ? new Response(chunkedSource(animatedGif, 65_536).body, {
              headers: { "Content-Type": "image/gif" },
            })
          : new Response("<svg xmlns='http://www.w3.org/2000/svg'></svg>", {
              headers: { "Content-Type": "image/svg+xml" },
            });
      },
      transformImage: async () => new Response("transformed"),
    });
    expect(fetches).toBe(2);
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('"url" parameter is valid but image type is not allowed');
  });

  it("answers that a source fetched again that is no image isn't a valid image", async () => {
    const animatedGif = new Uint8Array([...GIF_HEADER, ...LARGE_GIF_FRAME, ...GIF_FRAME, 0x3b]);
    let fetches = 0;
    const response = await handleImageOptimization(imageRequest, {
      fetchAsset: async () => {
        fetches += 1;
        return fetches === 1
          ? new Response(chunkedSource(animatedGif, 65_536).body, {
              headers: { "Content-Type": "image/gif" },
            })
          : new Response("<!doctype html><title>Not an image</title>", {
              headers: { "Content-Type": "text/html" },
            });
      },
      transformImage: async () => new Response("transformed"),
    });
    expect(fetches).toBe(2);
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("The requested resource isn't a valid image.");
  });

  it("answers 500 when a source fetched again fails inside its signature bytes", async () => {
    const animatedGif = new Uint8Array([...GIF_HEADER, ...LARGE_GIF_FRAME, ...GIF_FRAME, 0x3b]);
    let fetches = 0;
    const response = await handleImageOptimization(imageRequest, {
      fetchAsset: async () => {
        fetches += 1;
        return fetches === 1
          ? new Response(chunkedSource(animatedGif, 65_536).body, {
              headers: { "Content-Type": "image/gif" },
            })
          : failingSignatureSource(new Error("source failed"));
      },
      transformImage: async () => new Response("transformed"),
    });
    expect(fetches).toBe(2);
    expect(response.status).toBe(500);
    expect(await response.text()).toBe(UPSTREAM_INVALID_MESSAGE);
  });
});

describe("handleImageOptimization source without an image Content-Type", () => {
  const ICNS = new Uint8Array([0x69, 0x63, 0x6e, 0x73, 0, 0, 0, 8]);
  const imageRequest = (source: string) =>
    new Request(`http://localhost/_next/image?url=${encodeURIComponent(source)}&w=640&q=75`);
  // Split the bytes so the signature spans chunks.
  const chunked = (bytes: Uint8Array) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 2));
        controller.enqueue(bytes.slice(2));
        controller.close();
      },
    });

  it("detects types by Next.js's signatures", () => {
    const bytes = (...values: number[]) => new Uint8Array(values);
    expect(sniffImageContentType(ICNS)).toBe("image/x-icns");
    expect(sniffImageContentType(bytes(0, 0, 1, 0))).toBe("image/x-icon");
    expect(sniffImageContentType(bytes(0x42, 0x4d))).toBe("image/bmp");
    expect(sniffImageContentType(bytes(0xff, 0x0a))).toBe("image/jxl");
    const heic = bytes(0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63);
    expect(sniffImageContentType(heic, 0x18)).toBe("image/heic");
    // Like Next.js's hasFtypBox, the box must fit in the source.
    expect(sniffImageContentType(heic)).toBeNull();
    const avif = bytes(0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66);
    expect(sniffImageContentType(avif, 0x18)).toBe("image/avif");
    expect(sniffImageContentType(new TextEncoder().encode("<!--ftypavif--><svg/>"))).toBe(null);
    for (const tiff of [
      bytes(0x49, 0x49, 0x2a, 0x00),
      bytes(0x4d, 0x4d, 0x00, 0x2a),
      bytes(0x49, 0x49, 0x2b, 0x00),
      bytes(0x4d, 0x4d, 0x00, 0x2b),
    ]) {
      expect(sniffImageContentType(tiff), String(tiff)).toBe("image/tiff");
    }
    expect(
      sniffImageContentType(bytes(0, 0, 0, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a)),
    ).toBe("image/jp2");
    expect(sniffImageContentType(new TextEncoder().encode("%PDF-1.7"))).toBe("application/pdf");
    expect(sniffImageContentType(new TextEncoder().encode("<svg xmlns"))).toBe("image/svg+xml");
    expect(sniffImageContentType(new TextEncoder().encode("<!DOCTYPE html>"))).toBeNull();
    expect(sniffImageContentType(new Uint8Array())).toBeNull();
  });

  for (const contentType of [null, "application/octet-stream"]) {
    it(`serves an ICNS source typed ${contentType} as-is`, async () => {
      const response = await handleImageOptimization(imageRequest("/icon.icns"), {
        fetchAsset: async () => {
          const response = new Response(chunked(ICNS), { status: 200 });
          if (contentType === null) response.headers.delete("Content-Type");
          else response.headers.set("Content-Type", contentType);
          return response;
        },
        transformImage: async () => new Response("transformed"),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/x-icns");
      expect(response.headers.get("Cache-Control")).toBe("public, max-age=14400, must-revalidate");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(ICNS);
    });
  }

  it("replays a large first chunk unchanged", async () => {
    const bytes = new Uint8Array(1_000_000);
    bytes.set(ICNS);
    const response = await handleImageOptimization(imageRequest("/icon.icns"), {
      fetchAsset: async () => new Response(bytes, { status: 200 }),
    });
    expect(response.headers.get("Content-Type")).toBe("image/x-icns");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  // Ported from Next.js: test/e2e/image-optimizer/util.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/image-optimizer/util.ts
  // ("should error if the resource isn't a valid image", "should not allow pdf
  // format", "should not allow html because detectContentType returns null").
  // Next.js' imageOptimizerTransform (image-optimizer/transform.ts) answers a
  // source that is no image as not a valid image, and keeps the type-not-allowed
  // message for SVG without dangerouslyAllowSVG.
  it("rejects a source that is no image as not a valid image", async () => {
    for (const [source, body, contentType] of [
      ["/text.txt", "This is not an image.\n", "text/plain; charset=utf-8"],
      ["/test.pdf", "%PDF-1.4\n%not really a pdf\n", "application/pdf"],
      // A PDF's bytes are typed as one whatever its Content-Type says.
      ["/test.pdf", "%PDF-1.4\n%not really a pdf\n", "text/plain"],
      ["/test.html", "<!DOCTYPE html><p>page</p>", "text/html"],
      ["/page", "<!DOCTYPE html><p>page</p>", "text/html"],
      ["/data.bin", "\x00\x01\x02", "application/octet-stream"],
    ]) {
      const response = await handleImageOptimization(imageRequest(source), {
        fetchAsset: async () =>
          new Response(body, { status: 200, headers: { "Content-Type": contentType } }),
      });
      expect(response.status, `${source} ${contentType}`).toBe(400);
      expect(await response.text(), `${source} ${contentType}`).toBe(
        "The requested resource isn't a valid image.",
      );
    }
  });

  it("keeps rejecting SVG bytes as a type not allowed, whatever their Content-Type", async () => {
    for (const body of [
      "<svg onload=alert(1)></svg>",
      '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>',
      // detectContentType also types an SVG whose root element follows a BOM,
      // whitespace or a comment, even in a later chunk.
      '\uFEFF\n  <!-- a comment --><svg xmlns="http://www.w3.org/2000/svg"></svg>',
    ]) {
      const bytes = new TextEncoder().encode(body);
      const response = await handleImageOptimization(imageRequest("/page"), {
        fetchAsset: async () =>
          new Response(chunked(bytes), { status: 200, headers: { "Content-Type": "text/html" } }),
      });
      expect(response.status, body).toBe(400);
      expect(await response.text(), body).toBe(
        '"url" parameter is valid but image type is not allowed',
      );
    }
  });

  // image-size's SVG pattern, /<svg\s([^>"']|"[^"]*"|'[^']*')*>/, matched in
  // one pass: a quoted `>` does not close the root, an unclosed quote fails
  // that start but not a later `<svg`, and many unclosed starts stay cheap.
  // Each body starts with a space, so the `<svg` signature does not type it.
  it("types SVG bytes as image-size's root element pattern does", async () => {
    for (const [body, message] of [
      [" <svg a=\">\" b='>'>", IMAGE_TYPE_NOT_ALLOWED_MESSAGE],
      [' <svg a="<svg b>', IMAGE_TYPE_NOT_ALLOWED_MESSAGE],
      [' <svg a=">', "The requested resource isn't a valid image."],
      [" <svg>", "The requested resource isn't a valid image."],
      [" " + "<svg ".repeat(200), "The requested resource isn't a valid image."],
    ] as const) {
      const response = await handleImageOptimization(imageRequest("/page"), {
        fetchAsset: async () =>
          new Response(body, { status: 200, headers: { "Content-Type": "text/html" } }),
      });
      expect(response.status, body).toBe(400);
      expect(await response.text(), body).toBe(message);
    }
  });

  // Next.js' detectContentType types the bytes, never the declared type, so
  // HTML served as SVG is not a valid image, and an SVG is still refused as one.
  it("answers a refused image Content-Type as its bytes are typed", async () => {
    for (const [body, message] of [
      ["<!DOCTYPE html><p>page</p>", "The requested resource isn't a valid image."],
      ['<svg xmlns="http://www.w3.org/2000/svg"></svg>', IMAGE_TYPE_NOT_ALLOWED_MESSAGE],
    ]) {
      const response = await handleImageOptimization(imageRequest("/img.svg"), {
        fetchAsset: async () =>
          new Response(body, { status: 200, headers: { "Content-Type": "image/svg+xml" } }),
      });
      expect(response.status, body).toBe(400);
      expect(await response.text(), body).toBe(message);
    }
  });

  it("types a refused source by its first bytes alone, whatever its chunks' size", async () => {
    // One finite chunk far past the bytes typed, with an SVG root only past
    // them, within maximumResponseBody: Next.js' SVG validator reads only the
    // first 1000 bytes, so it is not a valid image there either.
    const body = new TextEncoder().encode(`${" ".repeat(4 * 1024 * 1024)}<svg x="1"></svg>`);
    const response = await handleImageOptimization(imageRequest("/page"), {
      fetchAsset: async () =>
        new Response(body, { status: 200, headers: { "Content-Type": "text/html" } }),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("The requested resource isn't a valid image.");
  });

  // Next.js' hasFtypBox (image-optimizer/detect-content-type.ts) rejects a box
  // larger than the whole source, which it reads before typing it, so the box
  // is checked against the source's length, not only the bytes it is typed by:
  // a 2000-byte box in a 1500-byte source is no AVIF, and not a valid image.
  it("checks a refused source's ftyp box against its whole length", async () => {
    const ftypSource = (boxSize: number, length: number) => {
      const bytes = new Uint8Array(length);
      new DataView(bytes.buffer).setUint32(0, boxSize);
      bytes.set(new TextEncoder().encode("ftypavif"), 4);
      return bytes;
    };
    for (const [boxSize, message] of [
      [2000, "The requested resource isn't a valid image."],
      [1501, "The requested resource isn't a valid image."],
    ] as const) {
      const bytes = ftypSource(boxSize, 1500);
      const response = await handleImageOptimization(imageRequest("/img.svg"), {
        fetchAsset: async () =>
          new Response(chunkedSource(bytes, 100).body, {
            status: 200,
            headers: { "Content-Type": "image/svg+xml" },
          }),
      });
      expect(response.status, String(boxSize)).toBe(400);
      expect(await response.text(), String(boxSize)).toBe(message);
    }
  });

  // Next.js enforces images.maximumResponseBody while it fetches a source,
  // before detectContentType, so a refused source read past it answers 413.
  it("answers 413 when a refused source's ftyp box takes the read past maximumResponseBody", async () => {
    const bytes = new Uint8Array(1500);
    new DataView(bytes.buffer).setUint32(0, 2000);
    bytes.set(new TextEncoder().encode("ftypavif"), 4);
    const response = await handleImageOptimization(
      imageRequest("/img.svg"),
      {
        fetchAsset: async () =>
          new Response(chunkedSource(bytes, 100).body, {
            status: 200,
            headers: { "Content-Type": "image/svg+xml" },
          }),
      },
      undefined,
      { maximumResponseBody: 1000 },
    );
    expect(response.status).toBe(413);
    expect(await response.text()).toBe('"url" parameter is valid but internal response is invalid');
  });

  // Like a source bound for the optimizer, a refused source that fails while
  // it is read is an invalid upstream response, not typed by a partial head.
  it("answers 500 when a refused source fails while it is read", async () => {
    // `controller.error()` without an argument rejects the read with undefined.
    for (const reason of [new Error("source failed"), undefined]) {
      const response = await handleImageOptimization(imageRequest("/page"), {
        fetchAsset: async () => {
          let sent = false;
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent) return controller.error(reason);
              sent = true;
              // Past the 12 signature bytes, so the source fails in the probe.
              controller.enqueue(new TextEncoder().encode("<!doctype html><html>"));
            },
          });
          return new Response(body, { headers: { "Content-Type": "text/html" } });
        },
      });
      expect(response.status, String(reason)).toBe(500);
      expect(await response.text(), String(reason)).toBe(
        '"url" parameter is valid but upstream response is invalid',
      );
    }
  });

  // A source that fails while its first 12 bytes are sniffed is an invalid
  // upstream response too, not a rejection of handleImageOptimization.
  it("answers 500 when a refused source fails inside its signature bytes", async () => {
    for (const reason of [new Error("source failed"), undefined]) {
      const response = await handleImageOptimization(imageRequest("/page"), {
        fetchAsset: async () => failingSignatureSource(reason),
      });
      expect(response.status, String(reason)).toBe(500);
      expect(await response.text(), String(reason)).toBe(UPSTREAM_INVALID_MESSAGE);
    }
  });

  // Like the reader of a source bound for the optimizer, the probe stops once
  // a source crosses images.maximumResponseBody, even below its 1000 bytes.
  it("answers 413 when a refused source crosses a small limit and then stalls", async () => {
    let cancelled = false;
    const response = await handleImageOptimization(
      imageRequest("/page"),
      {
        fetchAsset: async () => {
          let sent = false;
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent) return new Promise<void>(() => {});
              sent = true;
              controller.enqueue(new TextEncoder().encode("<!doctype html><html>"));
            },
            cancel() {
              cancelled = true;
            },
          });
          return new Response(body, { headers: { "Content-Type": "text/html" } });
        },
      },
      undefined,
      { maximumResponseBody: 10 },
    );
    expect(response.status).toBe(413);
    expect(await response.text()).toBe('"url" parameter is valid but internal response is invalid');
    expect(cancelled).toBe(true);
  });

  it("cancels a refused source that stalls when the image request is aborted", async () => {
    const controller = new AbortController();
    let cancelReason: unknown;
    let sourceRead!: () => void;
    const sourceReadPromise = new Promise<void>((resolve) => {
      sourceRead = resolve;
    });
    let pulls = 0;
    const responsePromise = handleImageOptimization(
      new Request("http://localhost/_next/image?url=%2Fpage&w=640&q=75", {
        signal: controller.signal,
      }),
      {
        fetchAsset: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(streamController) {
                pulls += 1;
                // Past the signature's bytes, the source never sends more.
                if (pulls === 1) {
                  streamController.enqueue(new TextEncoder().encode("<!DOCTYPE html><p>"));
                  return;
                }
                sourceRead();
                return new Promise(() => {});
              },
              cancel(reason) {
                cancelReason = reason;
              },
            }),
            { status: 200, headers: { "Content-Type": "text/html" } },
          ),
      },
    );
    await sourceReadPromise;
    const reason = new Error("client disconnected");
    controller.abort(reason);
    const response = await responsePromise;
    expect(response.status).toBe(500);
    expect(cancelReason).toBe(reason);
  });
});
