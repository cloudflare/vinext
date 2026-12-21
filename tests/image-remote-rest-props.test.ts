/**
 * next/image must forward props it doesn't consume (`id`, `title`, `data-*`,
 * `aria-*`, ...) to the <img> for a remote `src` with `width` and `height`
 * too, the branch rendered through @unpic/react (issue #5397).
 *
 * Next.js spreads every prop it doesn't consume onto the rendered <img>:
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/shared/lib/get-img-props.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/client/legacy/image.tsx
 *
 * Ported from Next.js: test/e2e/next-image-legacy/image-from-node-modules/image-from-node-modules.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/next-image-legacy/image-from-node-modules/image-from-node-modules.test.ts
 * Ported from Next.js: test/e2e/next-image-legacy/unicode/unicode.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/next-image-legacy/unicode/unicode.test.ts
 */
import { describe, it, expect } from "vite-plus/test";
import React from "react";
import ReactDOMServer from "react-dom/server";
import Image from "../packages/vinext/src/shims/image.js";
import LegacyImage from "../packages/vinext/src/shims/legacy-image.js";

const passthrough = {
  id: "remote-img",
  title: "a title",
  "data-foo": "1",
  "aria-describedby": "caption",
} as Record<string, string>;

function expectPassthrough(html: string) {
  expect(html).toContain('id="remote-img"');
  expect(html).toContain('title="a title"');
  expect(html).toContain('data-foo="1"');
  expect(html).toContain('aria-describedby="caption"');
}

describe("next/image passthrough attributes (issue #5397)", () => {
  it("local src with width/height forwards id, title, data-*, aria-* (control)", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Image, {
        ...passthrough,
        alt: "local",
        src: "/photo.png",
        width: 100,
        height: 100,
      }),
    );
    expectPassthrough(html);
  });

  it("remote src with width/height forwards id, title, data-*, aria-*", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Image, {
        ...passthrough,
        alt: "remote",
        src: "https://example.com/a.png",
        width: 100,
        height: 100,
      }),
    );
    expectPassthrough(html);
  });

  it("remote src keeps its own attributes over forwarded props", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Image, {
        ...passthrough,
        tabIndex: 0,
        "data-nimg": "overridden",
        alt: "remote",
        src: "https://example.com/a.png",
        width: 100,
        height: 100,
        sizes: "50vw",
        style: { opacity: 0.5 },
        // Next.js deletes a caller's srcSet (get-img-props.ts), so the browser
        // can't pick a candidate other than `src`.
        srcSet: "https://example.com/other.png 2x",
        // Deprecated Image controls Next.js consumes (get-img-props.ts).
        lazyBoundary: "300px",
        lazyRoot: "root-el",
      } as React.ComponentProps<typeof Image>),
    );
    expectPassthrough(html);
    expect(html).not.toMatch(/lazyboundary|lazyroot/i);
    expect(html).not.toContain("300px");
    expect(html).not.toContain("root-el");
    expect(html).not.toContain("other.png");
    expect(html).not.toMatch(/srcset=/i);
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('src="https://example.com/a.png"');
    expect(html).toContain('data-nimg="1"');
    expect(html).not.toContain("overridden");
    expect(html).toContain('sizes="50vw"');
    expect(html).toMatch(/style="[^"]*opacity:0\.5/);
  });

  it("remote src forwards a caller's fetchPriority", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Image, {
        alt: "remote",
        src: "https://example.com/a.png",
        width: 100,
        height: 100,
        fetchPriority: "low",
      }),
    );
    expect(html).toContain('fetchPriority="low"');
  });

  it("remote src with priority still renders fetchPriority high", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Image, {
        alt: "remote",
        src: "https://example.com/a.png",
        width: 100,
        height: 100,
        priority: true,
      }),
    );
    expect(html).toContain('fetchPriority="high"');
  });

  // Ported from Next.js: ImagePreload in packages/next/src/client/image-component.tsx
  // builds its preload options from the final image attributes.
  it("remote src preload uses the image's fetchPriority, crossOrigin and referrerPolicy", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Image, {
        alt: "remote",
        src: "https://example.com/a.png",
        width: 100,
        height: 100,
        priority: true,
        fetchPriority: "low",
        crossOrigin: "anonymous",
        referrerPolicy: "no-referrer",
      }),
    );
    const preload = html.match(/<link rel="preload"[^>]*>/)?.[0];
    const img = html.match(/<img[^>]*>/)?.[0];
    expect(preload).toContain('href="https://example.com/a.png"');
    expect(preload).toContain('fetchPriority="low"');
    // React writes crossOrigin="anonymous" on a preload link as crossorigin="".
    expect(preload).toMatch(/crossorigin=""/);
    expect(preload).toContain('referrerPolicy="no-referrer"');
    expect(img).toContain('fetchPriority="low"');
    expect(img).toContain('crossorigin="anonymous"');
    expect(img).toContain('referrerPolicy="no-referrer"');
  });

  it("next/legacy/image remote src with width/height forwards id", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(LegacyImage, {
        ...passthrough,
        alt: "legacy remote",
        src: "https://example.com/a.png",
        width: 100,
        height: 100,
      } as React.ComponentProps<typeof LegacyImage>),
    );
    // A lazy legacy image also renders a <noscript> fallback <img>, which does
    // carry the id; check only the main image that #id selectors find.
    const mainImage = html.replace(/<noscript>[\s\S]*?<\/noscript>/g, "");
    expect(mainImage).toContain("<img");
    expectPassthrough(mainImage);
  });
});
