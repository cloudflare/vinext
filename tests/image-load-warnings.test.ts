import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { warnLoadedImageSize } from "../packages/vinext/src/shims/image-load-warnings.js";

// The dev warnings of Next.js v16.4.6 `handleLoading` in
// packages/next/src/client/image-component.tsx, with its message text.
// cloudflare/vinext#4668 asks for the rendered aspect-ratio check of
// vercel/next.js#101349, which is newer than 16.4.6; this is 16.4.6's check.

type FakeImage = {
  src: string;
  width: number;
  height: number;
  attributes: Record<string, string>;
  parentElement: { position: string } | null;
  renderedWidth: number;
};

function fakeImage(overrides: Partial<FakeImage>): HTMLImageElement {
  const image: FakeImage = {
    src: `http://localhost/_next/image?url=%2Fimg-${Math.random()}.png&w=640&q=75`,
    width: 100,
    height: 50,
    attributes: { width: "100", height: "50" },
    parentElement: { position: "relative" },
    renderedWidth: 1280,
    ...overrides,
  };
  return {
    src: image.src,
    width: image.width,
    height: image.height,
    parentElement: image.parentElement,
    getAttribute: (name: string) => image.attributes[name] ?? null,
    getBoundingClientRect: () => ({ width: image.renderedWidth }),
  } as unknown as HTMLImageElement;
}

function captureWarnings(): string[] {
  const warnings: string[] = [];
  vi.spyOn(console, "warn").mockImplementation((message: string) => {
    warnings.push(message);
  });
  vi.stubGlobal("window", {
    innerWidth: 1280,
    getComputedStyle: (element: { position: string }) => ({ position: element.position }),
  });
  return warnings;
}

describe("next/image dev warnings after load", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("warns when CSS changes only one of width and height", () => {
    const warnings = captureWarnings();
    warnLoadedImageSize(fakeImage({ width: 200 }), false, true, undefined);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(
      /has either width or height modified, but not the other\. If you use CSS to change the size of your image, also include the styles 'width: "auto"' or 'height: "auto"' to maintain the aspect ratio\.$/,
    );
  });

  it("does not warn when both or neither dimension changed", () => {
    const warnings = captureWarnings();
    warnLoadedImageSize(fakeImage({}), false, true, undefined);
    warnLoadedImageSize(fakeImage({ width: 200, height: 100 }), false, true, undefined);
    expect(warnings).toEqual([]);
  });

  it("warns for a fill image in an unpositioned parent or with no height", () => {
    const warnings = captureWarnings();
    const src = "http://localhost/_next/image?url=%2Ffill.png&w=640&q=75";
    warnLoadedImageSize(
      fakeImage({
        src,
        width: 1280,
        height: 0,
        attributes: {},
        parentElement: { position: "static" },
      }),
      true,
      true,
      "100vw",
    );
    expect(warnings).toEqual([
      'Image with src "/fill.png" has "fill" and parent element with invalid "position". Provided "static" should be one of absolute,fixed,relative.',
      'Image with src "/fill.png" has "fill" and a height value of 0. This is likely because the parent element of the image has not been styled to have a set height.',
    ]);
  });

  it("logs each message once", () => {
    const warnings = captureWarnings();
    const src = "http://localhost/_next/image?url=%2Fonce.png&w=640&q=75";
    warnLoadedImageSize(fakeImage({ src, height: 80 }), false, true, undefined);
    warnLoadedImageSize(fakeImage({ src, height: 80 }), false, true, undefined);
    expect(warnings).toHaveLength(1);
  });
});
