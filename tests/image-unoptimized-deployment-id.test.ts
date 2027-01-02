/**
 * Unoptimized local next/image sources get the deployment ID appended.
 *
 * Ported from Next.js test/unit/next-image-get-img-props.test.ts
 * ("... for unoptimized relative ... when deployment id is defined") and
 * packages/next/src/shared/lib/get-img-props.ts generateImgAttrs(): when the
 * image is unoptimized and its src is local (starts with "/", not "//"), a
 * deployment ID is appended as `?dpl=<id>` (or `&dpl=<id>` after an existing
 * query) unless the src already has a `dpl` param.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import React from "react";
import ReactDOMServer from "react-dom/server";
import Image, { getImageProps } from "../packages/vinext/src/shims/image.js";
import LegacyImage from "../packages/vinext/src/shims/legacy-image.js";

beforeEach(() => {
  vi.stubEnv("NEXT_DEPLOYMENT_ID", "dpl_123");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

// The main image: the <img> with data-nimg. next/legacy/image's intrinsic
// layout also renders an SVG sizer <img> before it, without data-nimg.
function mainImg(html: string): string | undefined {
  return /<img\b[^>]*\sdata-nimg="[^"]*"[^>]*>/.exec(html)?.[0];
}

function imgSrc(html: string): string | undefined {
  return /\ssrc="([^"]*)"/.exec(mainImg(html) ?? "")?.[1]?.replace(/&amp;/g, "&");
}

function imgSrcSet(html: string): string | undefined {
  return /\ssrcSet="([^"]*)"/.exec(mainImg(html) ?? "")?.[1]?.replace(/&amp;/g, "&");
}

describe("getImageProps: unoptimized local src with a deployment ID", () => {
  it("adds ?dpl= to an unoptimized relative image", () => {
    const { props } = getImageProps({
      alt: "a nice desc",
      src: "/test.png",
      unoptimized: true,
      width: 100,
      height: 200,
    });
    expect(props.src).toBe("/test.png?dpl=dpl_123");
  });

  it("adds &dpl= after an existing query", () => {
    const { props } = getImageProps({
      alt: "a nice desc",
      src: "/test.png?v=1",
      unoptimized: true,
      width: 100,
      height: 200,
    });
    expect(props.src).toBe("/test.png?v=1&dpl=dpl_123");
  });

  it("adds ?dpl= to an auto-unoptimized relative svg", () => {
    const { props } = getImageProps({
      alt: "a nice desc",
      src: "/test.svg",
      width: 100,
      height: 200,
    });
    expect(props.src).toBe("/test.svg?dpl=dpl_123");
  });

  it("keeps an existing dpl param", () => {
    const src = "/_next/static/media/test.abc123.png?dpl=dpl_existing";
    const { props } = getImageProps({ alt: "x", src, unoptimized: true, width: 100, height: 200 });
    expect(props.src).toBe(src);
  });

  it("does not touch protocol-relative or remote sources", () => {
    expect(
      getImageProps({
        alt: "x",
        src: "//example.com/test.png",
        unoptimized: true,
        width: 1,
        height: 1,
      }).props.src,
    ).toBe("//example.com/test.png");
    expect(
      getImageProps({
        alt: "x",
        src: "http://example.com/test.svg",
        unoptimized: true,
        width: 1,
        height: 1,
      }).props.src,
    ).toBe("http://example.com/test.svg");
  });

  it("adds &dpl= to an auto-unoptimized relative svg with a query", () => {
    const { props } = getImageProps({ alt: "x", src: "/test.svg?v=1", width: 100, height: 200 });
    expect(props.src).toBe("/test.svg?v=1&dpl=dpl_123");
  });

  it("adds ?dpl= to an auto-unoptimized relative svg with unicode", () => {
    const { props } = getImageProps({ alt: "x", src: "/äöüščří.svg", width: 100, height: 200 });
    expect(props.src).toBe("/äöüščří.svg?dpl=dpl_123");
  });

  it("does not touch a remote svg", () => {
    const { props } = getImageProps({
      alt: "x",
      src: "http://example.com/test.svg",
      width: 100,
      height: 200,
    });
    expect(props.src).toBe("http://example.com/test.svg");
  });

  it("does not touch an svg resolved by a custom loader", () => {
    const { props } = getImageProps({
      alt: "x",
      src: "/test.svg",
      loader: ({ src }) => src,
      width: 100,
      height: 200,
    });
    expect(props.src).toBe("/test.svg");
  });

  it("leaves overrideSrc as written", () => {
    const { props } = getImageProps({
      alt: "x",
      src: "/test.png",
      overrideSrc: "/override.png",
      unoptimized: true,
      width: 100,
      height: 200,
    });
    expect(props.src).toBe("/override.png");
  });

  // Next.js applies `overrideSrc || imgAttributes.src` after generateImgAttrs,
  // so it wins for an auto-unoptimized SVG too.
  it("leaves overrideSrc as written for an auto-unoptimized svg", () => {
    const { props } = getImageProps({
      alt: "x",
      src: "/test.svg",
      overrideSrc: "/override.svg",
      width: 100,
      height: 200,
    });
    expect(props.src).toBe("/override.svg");
    expect(props.srcSet).toBeUndefined();
  });

  it("does not touch data: sources", () => {
    const src = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
    const { props } = getImageProps({ alt: "x", src, width: 1, height: 1 });
    expect(props.src).toBe(src);
  });

  it("leaves the src alone without a deployment ID", () => {
    vi.unstubAllEnvs();
    vi.stubEnv("NEXT_DEPLOYMENT_ID", "");
    const { props } = getImageProps({
      alt: "x",
      src: "/test.png",
      unoptimized: true,
      width: 100,
      height: 200,
    });
    expect(props.src).toBe("/test.png");
  });
});

describe("<Image>: unoptimized local src with a deployment ID", () => {
  it("adds ?dpl= to an unoptimized relative image", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Image, {
        alt: "a nice desc",
        src: "/test.png",
        unoptimized: true,
        width: 100,
        height: 200,
      }),
    );
    expect(imgSrc(html)).toBe("/test.png?dpl=dpl_123");
  });

  it("adds &dpl= after an existing query", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Image, {
        alt: "a nice desc",
        src: "/test.png?v=1",
        unoptimized: true,
        width: 100,
        height: 200,
      }),
    );
    expect(imgSrc(html)).toBe("/test.png?v=1&dpl=dpl_123");
  });

  // Next.js renders no srcSet for an unoptimized image (generateImgAttrs).
  it("adds ?dpl= to an auto-unoptimized relative svg, with no srcSet", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Image, { alt: "x", src: "/test.svg", width: 100, height: 200 }),
    );
    expect(imgSrc(html)).toBe("/test.svg?dpl=dpl_123");
    expect(imgSrcSet(html)).toBeUndefined();
  });

  // Nor sizes: generateImgAttrs returns `sizes: undefined` too.
  it("renders no sizes for an auto-unoptimized svg, with fill or custom sizes", () => {
    const fillHtml = ReactDOMServer.renderToString(
      React.createElement(Image, { alt: "x", src: "/test.svg", fill: true }),
    );
    expect(imgSrc(fillHtml)).toBe("/test.svg?dpl=dpl_123");
    expect(fillHtml).not.toContain("sizes=");
    expect(imgSrcSet(fillHtml)).toBeUndefined();

    const sizedHtml = ReactDOMServer.renderToString(
      React.createElement(Image, {
        alt: "x",
        src: "/test.svg",
        sizes: "50vw",
        width: 100,
        height: 200,
      }),
    );
    expect(imgSrc(sizedHtml)).toBe("/test.svg?dpl=dpl_123");
    expect(sizedHtml).not.toContain("sizes=");
  });

  it("leaves overrideSrc as written", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Image, {
        alt: "x",
        src: "/test.png",
        overrideSrc: "/override.png",
        unoptimized: true,
        width: 100,
        height: 200,
      }),
    );
    expect(imgSrc(html)).toBe("/override.png");
  });

  it("leaves overrideSrc as written for an auto-unoptimized svg, with no srcSet", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Image, {
        alt: "x",
        src: "/test.svg",
        overrideSrc: "/override.svg",
        width: 100,
        height: 200,
      }),
    );
    expect(imgSrc(html)).toBe("/override.svg");
    expect(imgSrcSet(html)).toBeUndefined();
  });
});

// Next.js canary packages/next/src/client/legacy/image.tsx: the legacy default
// loader returns an SVG as-is before it reads the deployment ID, and a legacy
// SVG is not unoptimized, so it never gets `dpl`.
describe("next/legacy/image with a deployment ID", () => {
  function render(props: Record<string, unknown>): string {
    return ReactDOMServer.renderToString(
      React.createElement(LegacyImage, { alt: "x", width: 100, height: 200, ...props } as never),
    );
  }

  function noscriptSrc(html: string): string | undefined {
    return /<noscript>[\s\S]*?\ssrc="([^"]*)"/.exec(html)?.[1]?.replace(/&amp;/g, "&");
  }

  it("leaves a local svg as written, in the image and its noscript fallback", () => {
    const html = render({ src: "/test.svg" });
    expect(imgSrc(html)).toBe("/test.svg");
    expect(imgSrcSet(html)).not.toContain("dpl=");
    expect(noscriptSrc(html)).toBe("/test.svg");
  });

  it("adds ?dpl= to an unoptimized local image, in the image and its noscript fallback", () => {
    const html = render({ src: "/test.png", unoptimized: true });
    expect(imgSrc(html)).toBe("/test.png?dpl=dpl_123");
    expect(noscriptSrc(html)).toBe("/test.png?dpl=dpl_123");
  });
});
