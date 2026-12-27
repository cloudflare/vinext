// Ported from Next.js: test/unit/next-image-legacy.test.ts
// https://github.com/vercel/next.js/blob/canary/test/unit/next-image-legacy.test.ts
//
// next/legacy/image renders a <noscript><img></noscript> fallback for lazy or
// blurred images (packages/next/src/client/legacy/image.tsx, `ImageElement`).
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import React from "react";
import { renderToString } from "react-dom/server";
import LegacyImage from "../packages/vinext/src/shims/legacy-image.js";
import type { ImageProps } from "../packages/vinext/src/shims/legacy-image.js";

function render(props: Partial<ImageProps>): string {
  return renderToString(
    React.createElement(LegacyImage, {
      src: "/test.png",
      width: 100,
      height: 100,
      ...props,
    } as ImageProps),
  );
}

function count(html: string, tag: string): number {
  return html.split(`<${tag}`).length - 1;
}

function decode(value: string | undefined): string | undefined {
  return value?.replace(/&amp;/g, "&");
}

/** The attributes of the `<img>` inside the `<noscript>`, decoded. */
function noscriptImg(html: string): Record<string, string | undefined> {
  const inner = html.match(/<noscript>([\s\S]*?)<\/noscript>/)?.[1] ?? "";
  const attr = (name: string) =>
    decode(new RegExp(`\\s${name}="([^"]*)"`).exec(inner)?.[1] ?? undefined);
  return {
    src: attr("src"),
    srcSet: attr("srcSet"),
    sizes: attr("sizes"),
    loading: attr("loading"),
    alt: attr("alt"),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("next/legacy/image noscript fallback", () => {
  it("should render Image on its own", () => {
    const html = render({ id: "unit-image", loading: "eager" });
    const img = /<img[^>]*id="unit-image"[^>]*>/.exec(html)?.[0] ?? "";
    expect(img).toMatch(/\ssrc="[^"]*test\.png/);
    expect(img).toMatch(/\ssrcSet="[^"]*test\.png/);
  });

  it("should only render noscript element when lazy loading", () => {
    expect(count(render({ loading: "eager" }), "noscript")).toBe(0);
    expect(count(render({ priority: true }), "noscript")).toBe(0);
    expect(count(render({}), "noscript")).toBe(1);
    expect(count(render({ loading: "lazy" }), "noscript")).toBe(1);
  });

  it("should render noscript element when placeholder=blur", () => {
    const blur = { placeholder: "blur" as const, blurDataURL: "data:image/png;base64" };
    expect(count(render({ ...blur, loading: "eager" }), "noscript")).toBe(1);
    expect(count(render({ ...blur, priority: true }), "noscript")).toBe(1);
  });

  it("should render the correct sizes passed when a noscript element is rendered", () => {
    const img = noscriptImg(render({ sizes: "50vw" }));
    expect(img.sizes).toBe("50vw");
    expect(img.srcSet).toContain("/_next/image?url=%2Ftest.png&w=384&q=75 384w");
  });

  // ImageElement: `loading = isLazy ? 'lazy' : loading`, and the fallback
  // carries the image's other props.
  it("gives the fallback the image's loading and alt", () => {
    expect(noscriptImg(render({ alt: "A test" }))).toMatchObject({
      loading: "lazy",
      alt: "A test",
    });
    const blur = { placeholder: "blur" as const, blurDataURL: "data:image/png;base64" };
    expect(noscriptImg(render({ ...blur, loading: "eager" })).loading).toBe("eager");
    expect(noscriptImg(render({ ...blur, priority: true })).loading).toBeUndefined();
  });

  // generateImgAttrs()/getWidths(): intrinsic and fixed images get 1x/2x
  // descriptors; responsive and fill images without `sizes` get every device
  // size with `sizes="100vw"`.
  it("builds the fallback srcset with the legacy width rules", () => {
    expect(noscriptImg(render({}))).toEqual({
      src: "/_next/image?url=%2Ftest.png&w=256&q=75",
      srcSet:
        "/_next/image?url=%2Ftest.png&w=128&q=75 1x, /_next/image?url=%2Ftest.png&w=256&q=75 2x",
      sizes: undefined,
      loading: "lazy",
      alt: "",
    });
    const responsive = noscriptImg(render({ layout: "responsive" }));
    expect(responsive.sizes).toBe("100vw");
    expect(responsive.src).toBe("/_next/image?url=%2Ftest.png&w=3840&q=75");
    expect(responsive.srcSet?.split(", ")).toEqual(
      [640, 750, 828, 1080, 1200, 1920, 2048, 3840].map(
        (w) => `/_next/image?url=%2Ftest.png&w=${w}&q=75 ${w}w`,
      ),
    );
  });

  it("passes every fallback width to a custom loader", () => {
    const img = noscriptImg(
      render({
        loader: ({ src, width, quality }) => `https://cdn.test${src}?w=${width}&q=${quality ?? ""}`,
        quality: 50,
      }),
    );
    expect(img.src).toBe("https://cdn.test/test.png?w=256&q=50");
    expect(img.srcSet).toBe(
      "https://cdn.test/test.png?w=128&q=50 1x, https://cdn.test/test.png?w=256&q=50 2x",
    );
  });

  it("renders no fallback for data: sources, which are never lazy", () => {
    expect(count(render({ src: "data:image/png;base64,abc" }), "noscript")).toBe(0);
  });

  it.each([
    {
      name: "without deployment add",
      src: "/_next/static/media/test.3f1a293b.png",
      expected: `/_next/image?url=${encodeURIComponent("/_next/static/media/test.3f1a293b.png")}&w=3840&q=75`,
    },
    {
      name: "adding a deployment id",
      src: "/_next/static/media/test.3f1a293b.png",
      dpl: "dpl_123",
      expected: `/_next/image?url=${encodeURIComponent("/_next/static/media/test.3f1a293b.png")}&w=3840&q=75&dpl=dpl_123`,
    },
    {
      name: "respect existing deployment id",
      src: "/_next/static/media/test.3f1a293b.png?dpl=dpl_existing",
      dpl: "dpl_123",
      expected: `/_next/image?url=${encodeURIComponent("/_next/static/media/test.3f1a293b.png")}&w=3840&q=75&dpl=dpl_existing`,
    },
    {
      name: "unoptimized without deployment add",
      unoptimized: true,
      src: "/_next/static/media/test.3f1a293b.png",
      expected: "/_next/static/media/test.3f1a293b.png",
    },
    {
      name: "unoptimized adding a deployment id",
      unoptimized: true,
      src: "/_next/static/media/test.3f1a293b.png",
      dpl: "dpl_123",
      expected: "/_next/static/media/test.3f1a293b.png?dpl=dpl_123",
    },
    {
      name: "unoptimized respect existing deployment id",
      unoptimized: true,
      src: "/_next/static/media/test.3f1a293b.png?dpl=dpl_existing",
      dpl: "dpl_123",
      expected: "/_next/static/media/test.3f1a293b.png?dpl=dpl_existing",
    },
    {
      name: "unicode: without deployment add",
      src: "/_next/static/media/äöüščří.3f1a293b.png",
      expected: `/_next/image?url=${encodeURIComponent("/_next/static/media/äöüščří.3f1a293b.png")}&w=3840&q=75`,
    },
    {
      name: "unicode: adding a deployment id",
      src: "/_next/static/media/äöüščří.3f1a293b.png",
      dpl: "dpl_123",
      expected: `/_next/image?url=${encodeURIComponent("/_next/static/media/äöüščří.3f1a293b.png")}&w=3840&q=75&dpl=dpl_123`,
    },
    {
      name: "unicode: respect existing deployment id",
      src: "/_next/static/media/äöüščří.3f1a293b.png?dpl=dpl_existing",
      dpl: "dpl_123",
      expected: `/_next/image?url=${encodeURIComponent("/_next/static/media/äöüščří.3f1a293b.png")}&w=3840&q=75&dpl=dpl_existing`,
    },
    {
      name: "unicode: unoptimized without deployment add",
      unoptimized: true,
      src: "/_next/static/media/äöüščří.3f1a293b.png",
      expected: "/_next/static/media/äöüščří.3f1a293b.png",
    },
    {
      name: "unicode: unoptimized adding a deployment id",
      unoptimized: true,
      src: "/_next/static/media/äöüščří.3f1a293b.png",
      dpl: "dpl_123",
      expected: "/_next/static/media/äöüščří.3f1a293b.png?dpl=dpl_123",
    },
    {
      name: "unicode: unoptimized respect existing deployment id",
      unoptimized: true,
      src: "/_next/static/media/äöüščří.3f1a293b.png?dpl=dpl_existing",
      dpl: "dpl_123",
      expected: "/_next/static/media/äöüščří.3f1a293b.png?dpl=dpl_existing",
    },
  ])("should correctly handle deployment ids: $name", ({ src, unoptimized, dpl, expected }) => {
    vi.stubEnv("__VINEXT_DEPLOYMENT_ID", dpl ?? "");
    vi.stubEnv("NEXT_DEPLOYMENT_ID", "");
    const img = noscriptImg(render({ src, unoptimized, sizes: "50vw" }));
    expect(img.src).toBe(expected);
  });
});
