// Ported from Next.js `getWidths` / `generateImgAttrs` in
// packages/next/src/client/legacy/image.tsx.
//
// The main <img> rendered by next/legacy/image must use the legacy width rules,
// not the modern next/image ones:
// - layout="responsive" with a width and no `sizes` uses every device size as
//   `w` descriptors and `sizes="100vw"`.
// - layout="intrinsic" / "fixed" ignore `sizes` and use 1x/2x descriptors.
// The main image and its <noscript> fallback get the same attributes.
import { describe, expect, it } from "vite-plus/test";
import React from "react";
import { renderToString } from "react-dom/server";
import LegacyImage from "../packages/vinext/src/shims/legacy-image.js";
import type { ImageProps } from "../packages/vinext/src/shims/legacy-image.js";

const DEVICE_SIZES = [640, 750, 828, 1080, 1200, 1920, 2048, 3840];

function mainImg(props: Partial<ImageProps>): Record<string, string | undefined> {
  const html = renderToString(
    React.createElement(LegacyImage, {
      src: "/test.png",
      width: 100,
      height: 100,
      // eager: no <noscript> fallback, so only the main <img> is rendered.
      loading: "eager",
      id: "main",
      ...props,
    } as ImageProps),
  );
  const img = /<img[^>]*id="main"[^>]*>/.exec(html)?.[0] ?? "";
  const attr = (name: string) =>
    new RegExp(`\\s${name}="([^"]*)"`).exec(img)?.[1]?.replace(/&amp;/g, "&");
  return { src: attr("src"), srcSet: attr("srcSet"), sizes: attr("sizes") };
}

const url = (w: number) => `/_next/image?url=%2Ftest.png&w=${w}&q=75`;

describe("next/legacy/image main <img> srcset (legacy getWidths)", () => {
  it('layout="responsive" with a width and no sizes uses device sizes and sizes="100vw"', () => {
    const img = mainImg({ layout: "responsive" });
    expect(img.sizes).toBe("100vw");
    expect(img.srcSet).toBe(DEVICE_SIZES.map((w) => `${url(w)} ${w}w`).join(", "));
    expect(img.src).toBe(url(3840));
  });

  it('layout="intrinsic" ignores sizes and uses 1x/2x descriptors', () => {
    const img = mainImg({ layout: "intrinsic", sizes: "50vw" });
    expect(img.srcSet).toBe(`${url(128)} 1x, ${url(256)} 2x`);
    expect(img.src).toBe(url(256));
  });

  it('layout="fixed" ignores sizes and uses 1x/2x descriptors', () => {
    const img = mainImg({ layout: "fixed", sizes: "50vw" });
    expect(img.srcSet).toBe(`${url(128)} 1x, ${url(256)} 2x`);
    expect(img.src).toBe(url(256));
  });

  it('layout="intrinsic" without sizes keeps 1x/2x descriptors', () => {
    const img = mainImg({ layout: "intrinsic" });
    expect(img.sizes).toBeUndefined();
    expect(img.srcSet).toBe(`${url(128)} 1x, ${url(256)} 2x`);
    expect(img.src).toBe(url(256));
  });

  it('layout="responsive" with sizes keeps the vw rule', () => {
    const img = mainImg({ layout: "responsive", sizes: "50vw" });
    const widths = [384, ...DEVICE_SIZES];
    expect(img.sizes).toBe("50vw");
    expect(img.srcSet).toBe(widths.map((w) => `${url(w)} ${w}w`).join(", "));
    expect(img.src).toBe(url(3840));
  });

  it('layout="fill" without sizes uses device sizes and sizes="100vw"', () => {
    const img = mainImg({ layout: "fill", width: undefined, height: undefined });
    expect(img.sizes).toBe("100vw");
    expect(img.srcSet).toBe(DEVICE_SIZES.map((w) => `${url(w)} ${w}w`).join(", "));
    expect(img.src).toBe(url(3840));
  });

  // Next.js's legacy defaultLoader serves an SVG as-is unless
  // dangerouslyAllowSVG is set, once for each getWidths() width.
  it('layout="intrinsic" serves a local SVG as-is with 1x/2x descriptors', () => {
    const img = mainImg({ src: "/test.svg", layout: "intrinsic" });
    expect(img.sizes).toBeUndefined();
    expect(img.srcSet).toBe("/test.svg 1x, /test.svg 2x");
    expect(img.src).toBe("/test.svg");
  });

  it('layout="responsive" serves a local SVG as-is with device-size descriptors', () => {
    const img = mainImg({ src: "/test.svg", layout: "responsive" });
    expect(img.sizes).toBe("100vw");
    expect(img.srcSet).toBe(DEVICE_SIZES.map((w) => `/test.svg ${w}w`).join(", "));
    expect(img.src).toBe("/test.svg");
  });

  it("passes the legacy widths to a custom loader", () => {
    const img = mainImg({
      layout: "fixed",
      sizes: "50vw",
      loader: ({ src, width }) => `https://cdn.test${src}?w=${width}`,
    });
    expect(img.srcSet).toBe(
      "https://cdn.test/test.png?w=128 1x, https://cdn.test/test.png?w=256 2x",
    );
    expect(img.src).toBe("https://cdn.test/test.png?w=256");
  });

  it("gives the main image the same attributes as its <noscript> fallback", () => {
    const html = renderToString(
      React.createElement(LegacyImage, {
        src: "/test.png",
        width: 100,
        height: 100,
        layout: "responsive",
        // Eager and blurred: Next.js renders both the main image and its
        // fallback with generateImgAttrs (a lazy main image starts empty).
        loading: "eager",
        placeholder: "blur",
        blurDataURL: "data:image/png;base64,iVBORw0KGgo=",
      } as ImageProps),
    );
    const [main, fallback] = Array.from(html.matchAll(/<img[^>]*>/g), ([img]) => {
      const attr = (name: string) =>
        new RegExp(`\\s${name}="([^"]*)"`).exec(img)?.[1]?.replace(/&amp;/g, "&");
      return { src: attr("src"), srcSet: attr("srcSet"), sizes: attr("sizes") };
    });
    expect(html).toContain("<noscript>");
    expect(main.sizes).toBe("100vw");
    expect(main).toEqual(fallback);
  });

  it("writes the request attributes before src", () => {
    const html = renderToString(
      React.createElement(LegacyImage, {
        src: "/test.png",
        width: 100,
        height: 100,
        layout: "responsive",
        loading: "eager",
        crossOrigin: "anonymous",
        referrerPolicy: "no-referrer",
        loader: ({ src, width }) => `https://cdn.test${src}?w=${width}`,
      } as ImageProps),
    );
    const img = /<img[^>]*>/.exec(html)?.[0] ?? "";
    const position = (name: string) => img.search(new RegExp(`\\s${name}="`));
    expect(position("sizes")).toBeGreaterThan(-1);
    expect(position("sizes")).toBeLessThan(position("srcSet"));
    expect(position("srcSet")).toBeLessThan(position("src"));
    // Next.js spreads the remaining props before them too, so a new request
    // policy is set before the new URL starts loading.
    expect(position("crossorigin")).toBeGreaterThan(-1);
    expect(position("crossorigin")).toBeLessThan(position("src"));
    expect(position("referrerPolicy")).toBeGreaterThan(-1);
    expect(position("referrerPolicy")).toBeLessThan(position("src"));
  });
});
