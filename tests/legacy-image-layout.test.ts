// next/legacy/image layout markup. Next.js wraps the image in sizing <span>s,
// positions the <img> inside them with its own `imgStyle`, and sets
// `data-nimg={layout}` on the image and its <noscript> fallback (`Image` and
// `ImageElement` in packages/next/src/client/legacy/image.tsx).
import { describe, expect, it, vi } from "vite-plus/test";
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

  it("renders a remote image with the legacy markup", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const [image] = images(render({ src: "https://example.com/photo.jpg", loading: "eager" }));
      expect(attr(image, "data-nimg")).toBe("intrinsic");
      expect(attr(image, "style")).toBe(LAYOUT_STYLE);
    } finally {
      warn.mockRestore();
    }
  });

  // The legacy markup drops only Unpic's layout styles: an image on a known
  // CDN keeps its transformed src and responsive srcSet.
  it("keeps the CDN src and srcSet of a remote image", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const layout of ["intrinsic", "fixed", "responsive"] as const) {
        const [image] = images(
          render({ src: "https://images.unsplash.com/photo.jpg", layout, loading: "eager" }),
        );
        expect(attr(image, "data-nimg")).toBe(layout);
        expect(attr(image, "style")).toBe(LAYOUT_STYLE);
        expect(attr(image, "src")).toMatch(/^https:\/\/images\.unsplash\.com\/photo\.jpg\?.*w=640/);
        expect(attr(image, "srcSet")).toMatch(/ 640w,.* 1280w$/s);
        expect(attr(image, "width")).toBeUndefined();
        expect(attr(image, "height")).toBeUndefined();
      }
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
