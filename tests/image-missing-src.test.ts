/**
 * next/image and next/legacy/image must render an <img> without a source when
 * `src` is missing (undefined, null or ""), like Next.js, instead of throwing
 * or asking the optimizer for an empty URL.
 *
 * Ported from Next.js: test/e2e/next-image-new/app-dir/app-dir-diagnostics.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/next-image-new/app-dir/app-dir-diagnostics.test.ts
 * ("should render as unoptimized with missing src prop" and
 * "should render as unoptimized with empty string src prop")
 *
 * The other cases follow getImgProps() in
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/shared/lib/get-img-props.ts
 * and the legacy component in
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/client/legacy/image.tsx
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import React from "react";
import ReactDOMServer from "react-dom/server";
import Image, { getImageProps, type ImageProps } from "../packages/vinext/src/shims/image.js";
import LegacyImage, {
  type ImageProps as LegacyImageProps,
} from "../packages/vinext/src/shims/legacy-image.js";

const loader = vi.fn(
  ({ src, width }: { src: string; width: number }) => `https://cdn.example.com/${src}?w=${width}`,
);

// The types require `src`, but a value from an API can still be missing at runtime.
function imageProps(props: Record<string, unknown>): ImageProps {
  return { alt: "", width: 200, height: 300, ...props } as unknown as ImageProps;
}

function renderImage(props: Record<string, unknown>): string {
  return ReactDOMServer.renderToString(React.createElement(Image, imageProps(props)));
}

function renderLegacyImage(
  props: Record<string, unknown>,
  Component: React.ComponentType<LegacyImageProps> = LegacyImage,
): string {
  return ReactDOMServer.renderToString(
    React.createElement(Component, imageProps(props) as unknown as LegacyImageProps),
  );
}

function expectNoSource(html: string): void {
  expect(html).toContain("<img");
  expect(html).not.toMatch(/\ssrc=/);
  expect(html).not.toMatch(/\ssrcSet=/i);
  expect(html).not.toMatch(/\ssizes=/);
  expect(html).not.toContain("/_next/image");
}

beforeEach(() => {
  loader.mockClear();
  // React logs that it drops an empty `src`, in Next.js too.
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe.each([
  ["undefined", undefined],
  ["null", null],
  ["an empty string", ""],
  // Not static imports to Next.js (isStaticImport), so they have no source either.
  ["an object without src", {}],
  ["an object with an undefined src", { src: undefined }],
  ["a module with an undefined default", { default: undefined }],
])("next/image with src set to %s", (_label, src) => {
  it("<Image> renders an eager <img> without a source", () => {
    const html = renderImage({ src });
    expectNoSource(html);
    expect(html).not.toContain("loading=");
    expect(html).toContain('width="200"');
    expect(html).toContain('height="300"');
  });

  it.each([
    ["fill", { fill: true, width: undefined, height: undefined }],
    ["fill and sizes", { fill: true, width: undefined, height: undefined, sizes: "50vw" }],
    ["unoptimized", { unoptimized: true }],
    ["a custom loader", { loader }],
  ])("<Image> renders no source with %s", (_props, props) => {
    const html = renderImage({ src, ...props });
    expectNoSource(html);
    expect(html).not.toContain("loading=");
    expect(loader).not.toHaveBeenCalled();
  });

  it.each([
    ["priority", { priority: true }],
    ["preload", { preload: true }],
    ["priority and a custom loader", { priority: true, loader }],
  ])("<Image> emits no preload with %s", (_props, props) => {
    const html = renderImage({ src, ...props });
    expectNoSource(html);
    expect(html).not.toContain("<link");
    expect(loader).not.toHaveBeenCalled();
  });

  it("<Image> keeps an explicit loading prop and overrideSrc", () => {
    expect(renderImage({ src, loading: "lazy" })).toContain('loading="lazy"');
    expect(renderImage({ src, overrideSrc: "/override.png" })).toContain('src="/override.png"');
  });

  it.each([
    ["no other props", {}],
    ["fill", { fill: true, width: undefined, height: undefined }],
    ["fill and sizes", { fill: true, width: undefined, height: undefined, sizes: "50vw" }],
    ["unoptimized", { unoptimized: true }],
    ["a custom loader", { loader }],
  ])("getImageProps() returns an empty, eager source with %s", (_props, props) => {
    const { props: result } = getImageProps(imageProps({ src, ...props }));
    expect(result.src).toBe("");
    expect(result.srcSet).toBeUndefined();
    expect(result.sizes).toBeUndefined();
    expect(result.loading).toBeUndefined();
    expect(loader).not.toHaveBeenCalled();
  });

  it("getImageProps() returns an empty source with priority", () => {
    const { props } = getImageProps(imageProps({ src, priority: true }));
    expect(props.src).toBe("");
    expect(props.srcSet).toBeUndefined();
  });

  // Development only: the legacy component sets `unoptimized` for a missing
  // src behind a NODE_ENV check.
  it.each([
    ["no other props", {}],
    ["layout=fill", { layout: "fill", width: undefined, height: undefined }],
    ["layout=responsive and sizes", { layout: "responsive", sizes: "50vw" }],
    ["unoptimized", { unoptimized: true }],
    ["a custom loader", { loader }],
    ["priority", { priority: true }],
  ])("next/legacy/image renders no source with %s", (_props, props) => {
    const html = renderLegacyImage({ src, ...props });
    expectNoSource(html);
    expect(html).not.toContain("<link");
    expect(loader).not.toHaveBeenCalled();
  });

  // Unlike next/image, the legacy component stays lazy without a src, so it
  // also renders its <noscript> fallback.
  it.each([
    ["no other props", {}],
    ["unoptimized", { unoptimized: true }],
    ["layout=fill", { layout: "fill", width: undefined, height: undefined }],
  ])("next/legacy/image and its <noscript> fallback stay lazy with %s", (_props, props) => {
    const html = renderLegacyImage({ src, ...props });
    expect(html).toMatch(/^<img[^>]*\sloading="lazy"/);
    expect(html).toMatch(/<noscript><img[^>]*\sloading="lazy"/);
  });

  it("next/legacy/image is not lazy with priority or loading=eager", () => {
    for (const props of [{ priority: true }, { loading: "eager" }]) {
      const html = renderLegacyImage({ src, ...props });
      expect(html).toMatch(/^<img[^>]*\sloading="eager"/);
      expect(html).not.toContain("<noscript>");
    }
  });

  it("renders without a source in production, except for next/legacy/image", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.resetModules();
    const { default: ProdImage } = await import("../packages/vinext/src/shims/image.js");
    const { default: ProdLegacyImage } =
      await import("../packages/vinext/src/shims/legacy-image.js");

    expectNoSource(
      ReactDOMServer.renderToString(React.createElement(ProdImage, imageProps({ src }))),
    );
    // In production Next.js passes the empty source to the legacy loader.
    expect(renderLegacyImage({ src }, ProdLegacyImage)).toMatch(/\ssrc="\/_next\/image\?url=&amp;/);
    expect(renderLegacyImage({ src, loader }, ProdLegacyImage)).toMatch(
      /\ssrc="https:\/\/cdn\.example\.com\/\?w=/,
    );
  });
});
