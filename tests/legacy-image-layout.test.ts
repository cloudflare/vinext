// next/legacy/image layout markup. Next.js wraps the image in sizing <span>s,
// positions the <img> inside them with its own `imgStyle`, and sets
// `data-nimg={layout}` on the image and its <noscript> fallback (`Image` and
// `ImageElement` in packages/next/src/client/legacy/image.tsx).
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import LegacyImage from "../packages/vinext/src/shims/legacy-image.js";
import type { ImageProps } from "../packages/vinext/src/shims/legacy-image.js";

type Layout = "intrinsic" | "fixed" | "responsive" | "fill";

function render(props: Partial<ImageProps>): string {
  const sized = props.layout === "fill" ? {} : { width: 640, height: 320 };
  return renderToStaticMarkup(
    React.createElement(LegacyImage, {
      src: "/photo.jpg",
      alt: "Photo",
      ...sized,
      ...props,
    } as ImageProps),
  );
}

/** Every `<img>` tag carrying `data-nimg`: the image, then its fallback. */
function images(html: string): string[] {
  return Array.from(html.matchAll(/<img\s[^>]*>/g), (m) => m[0]).filter((tag) =>
    tag.includes(" data-nimg="),
  );
}

function attr(tag: string, name: string): string | undefined {
  return new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
}

const LAYOUT_STYLE =
  "position:absolute;top:0;left:0;bottom:0;right:0;box-sizing:border-box;padding:0;border:none;margin:auto;display:block;width:0;height:0;min-width:100%;max-width:100%;min-height:100%;max-height:100%";

/** A style attribute's declarations, sorted, to compare them in any order. */
function declarations(style: string | undefined): string[] {
  return (style ?? "").split(";").sort();
}

const WRAPPER_BASE =
  "box-sizing:border-box;display:block;overflow:hidden;width:initial;height:initial;background:none;opacity:1;border:0;margin:0;padding:0";

const WRAPPER_STYLE: Record<Layout, string> = {
  intrinsic:
    "box-sizing:border-box;display:inline-block;overflow:hidden;width:initial;height:initial;background:none;opacity:1;border:0;margin:0;padding:0;position:relative;max-width:100%",
  fixed:
    "box-sizing:border-box;display:inline-block;overflow:hidden;width:640px;height:320px;background:none;opacity:1;border:0;margin:0;padding:0;position:relative",
  responsive: `${WRAPPER_BASE};position:relative`,
  fill: `${WRAPPER_BASE};position:absolute;top:0;left:0;bottom:0;right:0`,
};

const SIZER_BASE =
  "box-sizing:border-box;display:block;width:initial;height:initial;background:none;opacity:1;border:0;margin:0;padding:0";

const SIZER_IMG =
  '<img style="display:block;max-width:100%;width:initial;height:initial;background:none;opacity:1;border:0;margin:0;padding:0" alt="" aria-hidden="true"';

function sizerSvg(width: number, height: number): string {
  return `src="data:image/svg+xml,%3csvg%20xmlns=%27http://www.w3.org/2000/svg%27%20version=%271.1%27%20width=%27${width}%27%20height=%27${height}%27/%3e"`;
}

describe("next/legacy/image layout markup matches Next.js", () => {
  for (const layout of ["intrinsic", "fixed", "responsive", "fill"] as const) {
    describe(`layout=${layout}`, () => {
      it("wraps the image and its fallback in a sizing <span>", () => {
        const html = render({ layout });
        expect(html.startsWith(`<span style="${WRAPPER_STYLE[layout]}">`)).toBe(true);
        expect(html.endsWith("</noscript></span>")).toBe(true);
      });

      it(`sets data-nimg="${layout}" on the image and the noscript fallback`, () => {
        expect(images(render({ layout })).map((tag) => attr(tag, "data-nimg"))).toEqual([
          layout,
          layout,
        ]);
      });

      it("gives both <img>s the absolutely positioned imgStyle", () => {
        expect(images(render({ layout })).map((tag) => attr(tag, "style"))).toEqual([
          LAYOUT_STYLE,
          LAYOUT_STYLE,
        ]);
      });

      // The wrapper <span>s size the image; Next.js sets no width or height
      // attribute on it.
      it("leaves width and height attributes off both <img>s", () => {
        for (const tag of images(render({ layout }))) {
          expect(attr(tag, "width")).toBeUndefined();
          expect(attr(tag, "height")).toBeUndefined();
        }
      });
    });
  }

  it("sizes an intrinsic image with an SVG sizer", () => {
    expect(render({ layout: "intrinsic" })).toContain(
      `<span style="${SIZER_BASE};max-width:100%">${SIZER_IMG} ${sizerSvg(640, 320)}/></span>`,
    );
  });

  it("sizes a responsive image with a padding-top sizer", () => {
    expect(render({ layout: "responsive" })).toContain(
      `<span style="${SIZER_BASE};padding-top:50%"></span>`,
    );
  });

  it("gives fixed and fill images no sizer", () => {
    for (const layout of ["fixed", "fill"] as const) {
      expect(render({ layout }).match(/<span/g)).toHaveLength(1);
    }
  });

  it("takes a static import's size", () => {
    const src = { src: "/static.png", width: 400, height: 300 };
    expect(render({ src, width: undefined, height: undefined })).toContain(sizerSvg(400, 300));
    expect(render({ src, width: undefined, height: undefined, layout: "fixed" })).toContain(
      "width:400px;height:300px",
    );
  });

  // Next.js: `const imgStyle = Object.assign({}, style, layoutStyle)`.
  it("keeps the style prop, overridden by the layout style", () => {
    const style = { borderRadius: 8, position: "relative", objectFit: "contain" } as const;
    const expected = `border-radius:8px;position:absolute;${LAYOUT_STYLE.slice("position:absolute;".length)}`;
    expect(images(render({ style })).map((tag) => attr(tag, "style"))).toEqual([
      expected,
      expected,
    ]);
  });

  it("applies objectFit and objectPosition to both <img>s", () => {
    const expected = `${LAYOUT_STYLE};object-fit:cover;object-position:center`;
    const html = render({ layout: "fill", objectFit: "cover", objectPosition: "center" });
    expect(images(html).map((tag) => attr(tag, "style"))).toEqual([expected, expected]);
  });

  // example.com is no CDN Unpic knows. Unpic would pass its props through to
  // the <img>, so the image renders without it, with the attributes of
  // Next.js's legacy <img> (no width, height, layout or breakpoints).
  it("renders a remote image on a host Unpic doesn't know with the legacy markup", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const layout of ["intrinsic", "fixed", "responsive"] as const) {
        // An explicit zero size, which next/legacy/image keeps, renders the
        // same <img>, with the remote src its fallback has too.
        for (const size of [{}, { width: 0, height: 0 }]) {
          const [image, fallback] = images(
            render({ src: "https://example.com/photo.jpg", layout, ...size }),
          );
          expect(image).toBe(
            `<img src="https://example.com/photo.jpg" alt="Photo" loading="lazy" decoding="async" style="${LAYOUT_STYLE}" data-nimg="${layout}"/>`,
          );
          expect(attr(fallback, "src")).toBe("https://example.com/photo.jpg");
        }
      }
      const [sized] = images(
        render({ src: "https://example.com/photo.jpg", layout: "responsive", sizes: "50vw" }),
      );
      expect(attr(sized, "sizes")).toBe("50vw");
      expect(error).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  // The legacy markup drops Unpic's layout styles (aspect-ratio, object-fit,
  // max sizes): an image on a known CDN keeps only its transformed src and
  // responsive srcSet.
  it("keeps the CDN src and srcSet of a remote image", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const layout of ["intrinsic", "fixed", "responsive"] as const) {
        const [image] = images(
          render({ src: "https://images.unsplash.com/photo.jpg", layout, loading: "eager" }),
        );
        expect(attr(image, "data-nimg")).toBe(layout);
        // Unpic writes the keys it generates first, so only the order differs.
        expect(declarations(attr(image, "style"))).toEqual(declarations(LAYOUT_STYLE));
        expect(attr(image, "src")).toMatch(/^https:\/\/images\.unsplash\.com\/photo\.jpg\?.*w=640/);
        expect(attr(image, "width")).toBeUndefined();
        expect(attr(image, "height")).toBeUndefined();
        expect(image).not.toContain("unstyled");
      }
    } finally {
      warn.mockRestore();
    }
  });

  // An intrinsic or fixed image is at most its width wide; a responsive one
  // fills its container, so its candidates go past twice its width.
  it("sizes a CDN image's srcSet for its layout", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cdn = (props: Partial<ImageProps>) =>
      images(
        render({ src: "https://images.unsplash.com/photo.jpg", loading: "eager", ...props }),
      )[0];
    try {
      for (const layout of ["intrinsic", "fixed"] as const) {
        const image = cdn({ layout });
        expect(attr(image, "srcSet")).toMatch(/ 640w,.* 1280w$/s);
        expect(attr(image, "sizes")).toBe("(min-width: 640px) 640px, 100vw");
      }
      // Next.js's legacy getWidths: the device sizes without `sizes`, and the
      // device and image sizes down to the smallest vw share with it.
      const widths = (image: string) =>
        Array.from(attr(image, "srcSet")!.matchAll(/ (\d+)w/g), (m) => Number(m[1]));
      const responsive = cdn({ layout: "responsive" });
      expect(widths(responsive)).toEqual([640, 750, 828, 1080, 1200, 1920, 2048, 3840]);
      expect(attr(responsive, "sizes")).toBe("100vw");
      const half = cdn({ layout: "responsive", sizes: "50vw" });
      expect(widths(half)).toEqual([384, 640, 750, 828, 1080, 1200, 1920, 2048, 3840]);
      expect(attr(half, "sizes")).toBe("50vw");
    } finally {
      warn.mockRestore();
    }
  });

  // Next.js: `getInt(width)` keeps a numeric 0, which enters the sizing branch.
  it("keeps an explicit zero width and height", () => {
    expect(render({ layout: "fixed", width: 0, height: 0 })).toContain(
      `<span style="${WRAPPER_STYLE.fixed.replace("width:640px;height:320px", "width:0;height:0")}">`,
    );
    expect(render({ layout: "intrinsic", width: 0, height: 0 })).toContain(sizerSvg(0, 0));
    expect(render({ layout: "responsive", width: 0, height: 0 })).toContain(
      `<span style="${SIZER_BASE};padding-top:100%"></span>`,
    );
  });

  // Next.js: `width = width || staticImageData.width`, then `widthInt` sizes
  // the wrapper and both <img>s' srcSet alike.
  it("sizes a static import's srcSet by its size over an explicit zero", () => {
    const src = { src: "/static.png", width: 400, height: 300 };
    const srcSet =
      "/_next/image?url=%2Fstatic.png&amp;w=640&amp;q=75 1x, /_next/image?url=%2Fstatic.png&amp;w=828&amp;q=75 2x";
    for (const layout of ["intrinsic", "fixed"] as const) {
      const html = render({ src, layout, width: 0, height: 0 });
      expect(images(html).map((tag) => attr(tag, "srcSet"))).toEqual([srcSet, srcSet]);
      expect(images(html).map((tag) => attr(tag, "src"))).toEqual([
        "/_next/image?url=%2Fstatic.png&amp;w=828&amp;q=75",
        "/_next/image?url=%2Fstatic.png&amp;w=828&amp;q=75",
      ]);
    }
  });

  // Next.js's legacy getWidths and generateImgAttrs: a responsive image offers
  // the device sizes as `w` candidates with `sizes="100vw"` (the device and
  // image sizes down to the smallest vw share with `sizes`), and its src is
  // the largest, in the image and its fallback alike.
  it("sizes a local responsive image's srcSet by the legacy widths", () => {
    const optimized = (w: number) => `/_next/image?url=%2Fphoto.jpg&amp;w=${w}&amp;q=75`;
    const deviceSizes = [640, 750, 828, 1080, 1200, 1920, 2048, 3840];
    const imageSizes = [32, 48, 64, 96, 128, 256, 384];
    const cases = [
      { props: {}, widths: deviceSizes, sizes: "100vw" },
      { props: { sizes: "50vw" }, widths: [384, ...deviceSizes], sizes: "50vw" },
      { props: { sizes: "(min-width: 640px) 640px" }, widths: [...imageSizes, ...deviceSizes] },
    ];
    for (const { props, widths, sizes } of cases) {
      const [image, fallback] = images(render({ layout: "responsive", ...props }));
      const srcSet = widths.map((w) => `${optimized(w)} ${w}w`).join(", ");
      for (const tag of [image, fallback]) {
        expect(attr(tag, "srcSet")).toBe(srcSet);
        expect(attr(tag, "src")).toBe(optimized(3840));
        expect(attr(tag, "sizes")).toBe(sizes ?? props.sizes);
      }
    }
    // The legacy default loader serves an SVG as-is for every width.
    const [svg, svgFallback] = images(render({ layout: "responsive", src: "/icon.svg" }));
    const svgSrcSet = deviceSizes.map((w) => `/icon.svg ${w}w`).join(", ");
    for (const tag of [svg, svgFallback]) {
      expect(attr(tag, "srcSet")).toBe(svgSrcSet);
      expect(attr(tag, "src")).toBe("/icon.svg");
      expect(attr(tag, "sizes")).toBe("100vw");
    }
  });

  // Next.js: `let layout = sizes ? 'responsive' : 'intrinsic'`
  it("defaults to intrinsic", () => {
    expect(attr(images(render({}))[0], "data-nimg")).toBe("intrinsic");
  });

  it("defaults to responsive when sizes is set", () => {
    expect(attr(images(render({ sizes: "50vw" }))[0], "data-nimg")).toBe("responsive");
  });

  it("keeps an explicit intrinsic layout when sizes is set", () => {
    expect(attr(images(render({ sizes: "50vw", layout: "intrinsic" }))[0], "data-nimg")).toBe(
      "intrinsic",
    );
  });
});

// A remote image the image config doesn't allow renders nothing in
// production, wrapper included.
describe("next/legacy/image blocked remote image", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env.__VINEXT_IMAGE_REMOTE_PATTERNS;
    vi.resetModules();
  });

  it("renders nothing in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    process.env.__VINEXT_IMAGE_REMOTE_PATTERNS = JSON.stringify([{ hostname: "allowed.example" }]);
    // image-props.ts reads its config from process.env when it is imported.
    vi.resetModules();
    const { default: ProdLegacyImage } =
      await import("../packages/vinext/src/shims/legacy-image.js");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const layout of ["intrinsic", "fixed", "responsive", "fill"] as const) {
        const sized = layout === "fill" ? {} : { width: 640, height: 320 };
        const element = (src: string) =>
          React.createElement(ProdLegacyImage, { src, alt: "Photo", layout, ...sized });
        expect(renderToStaticMarkup(element("https://blocked.example/photo.jpg"))).toBe("");
        expect(renderToStaticMarkup(element("https://allowed.example/photo.jpg"))).toContain(
          `data-nimg="${layout}"`,
        );
      }
    } finally {
      error.mockRestore();
    }
  });
});
