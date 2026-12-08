/**
 * styled-jsx in the Pages Router server render (#1556).
 *
 * Ported from Next.js test/e2e/streaming-ssr (`should render styled-jsx
 * styles in streaming`): a `<style jsx>` rule must reach the SSR HTML.
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/streaming-ssr/index.test.ts
 *
 * The runtime is Next's own styled-jsx, as `virtual:vinext-styled-jsx-runtime`
 * resolves it, and the page renders `styled-jsx/style` from the same package
 * the way compiled `<style jsx>` code does.
 */
import { createRequire } from "node:module";
import React, { Suspense } from "react";
import { renderToReadableStream } from "react-dom/server.edge";
import { describe, expect, it, vi } from "vite-plus/test";
import { renderPagesPageResponse } from "../packages/vinext/src/server/pages-page-response.js";
import {
  createPagesStyledJsxRegistry,
  insertHtmlAfterPagesRoot,
  type PagesStyledJsxRuntime,
} from "../packages/vinext/src/server/pages-styled-jsx.js";
import { runDocumentRenderPage } from "../packages/vinext/src/server/pages-document-initial-props.js";
import BaseDocument from "../packages/vinext/src/shims/document.js";

const requireFromNext = createRequire(createRequire(import.meta.url).resolve("next/package.json"));
const styledJsxRuntime = requireFromNext("styled-jsx") as PagesStyledJsxRuntime;
const JSXStyle = requireFromNext("styled-jsx/style") as React.ComponentType<{
  id: string;
  children?: string;
}>;

// What the SWC styled-jsx transform emits for
// `<p>hello<style jsx>{`p { color: blue; }`}</style></p>`.
function StyledParagraph() {
  return React.createElement(
    "p",
    { className: "jsx-blue" },
    "hello",
    React.createElement(JSXStyle, { id: "blue" }, "p.jsx-blue{color:blue}"),
  );
}

function LateStyled() {
  return React.createElement(
    "span",
    { className: "jsx-late" },
    "late",
    React.createElement(JSXStyle, { id: "late" }, "span.jsx-late{color:red}"),
  );
}

function renderStream(element: React.ReactNode): Promise<ReadableStream<Uint8Array>> {
  return renderToReadableStream(element as React.ReactElement);
}

function createOptions(
  overrides: Partial<Parameters<typeof renderPagesPageResponse>[0]> = {},
): Parameters<typeof renderPagesPageResponse>[0] {
  return {
    assetTags: '<link rel="stylesheet" href="/global.css" />',
    buildId: "build-1",
    clearSsrContext: vi.fn(),
    createPageElement: () => React.createElement(StyledParagraph),
    disableOptimizedLoading: false,
    DocumentComponent: null,
    fontLinkHeader: "",
    fontPreloads: [],
    getFontLinks: () => [],
    getFontStyles: () => [],
    gsspRes: null,
    isrCacheKey: (_router, pathname) => `pages:${pathname}`,
    isrRevalidateSeconds: null,
    isrSet: vi.fn(async () => {}),
    i18n: {},
    pageProps: {},
    params: {},
    renderDocumentToString: async (element) => new Response(await renderStream(element)).text(),
    renderToReadableStream: renderStream,
    routePattern: "/",
    routeUrl: "/",
    safeJsonStringify: JSON.stringify,
    styledJsx: styledJsxRuntime,
    ...overrides,
  };
}

function headOf(html: string): string {
  return html.match(/<head[^>]*>([\s\S]*?)<\/head>/i)?.[1] ?? "";
}

describe("Pages Router styled-jsx SSR", () => {
  it("renders the page's styled-jsx rules in the head (#1556)", async () => {
    const response = await renderPagesPageResponse(createOptions());
    const html = await response.text();

    expect(html).toContain('class="jsx-blue"');
    const head = headOf(html);
    expect(head).toMatch(/<style id="__jsx-blue">p\.jsx-blue\{color:(?:blue|#00f)\}<\/style>/);
    // Next.js renders the Document `styles` after the page stylesheets, so
    // component rules win the cascade over global CSS.
    expect(head.indexOf("/global.css")).toBeLessThan(head.indexOf("__jsx-blue"));
  });

  it("puts the CSP nonce on the collected styles", async () => {
    const response = await renderPagesPageResponse(createOptions({ scriptNonce: "abc" }));

    expect(headOf(await response.text())).toContain('<style id="__jsx-blue" nonce="abc">');
  });

  it("emits rules registered by late Suspense content after the root", async () => {
    let resolveLate: () => void = () => {};
    const latePromise = new Promise<void>((resolve) => {
      resolveLate = resolve;
    });
    let settled = false;
    function Suspending() {
      if (!settled) {
        throw latePromise.then(() => {
          settled = true;
        });
      }
      return React.createElement(LateStyled);
    }

    const response = await renderPagesPageResponse(
      createOptions({
        createPageElement: () =>
          React.createElement(
            React.Fragment,
            null,
            React.createElement(StyledParagraph),
            React.createElement(
              Suspense,
              { fallback: React.createElement("i", null, "loading") },
              React.createElement(Suspending),
            ),
          ),
      }),
    );
    resolveLate();
    const html = await response.text();

    expect(headOf(html)).toContain("__jsx-blue");
    expect(headOf(html)).not.toContain("__jsx-late");
    const rootClose = html.indexOf("</div>", html.indexOf('<div id="__next">'));
    const lateStyle = html.indexOf('<style id="__jsx-late">span.jsx-late{color:red}</style>');
    expect(lateStyle).toBeGreaterThan(rootClose);
    expect(lateStyle).toBeLessThan(html.indexOf('<script id="__NEXT_DATA__"'));
    // Each rule is sent once.
    expect(html.split("__jsx-blue").length).toBe(2);
  });

  it("keeps the page tree unwrapped without a styled-jsx runtime", async () => {
    const response = await renderPagesPageResponse(createOptions({ styledJsx: null }));
    const html = await response.text();

    expect(html).toContain('class="jsx-blue"');
    expect(html).not.toContain("__jsx-");
  });
});

describe("Document.getInitialProps and styled-jsx", () => {
  it("returns the collected styles from ctx.defaultGetInitialProps()", async () => {
    // Next.js render.tsx `defaultGetInitialProps`: a Document that spreads
    // `Document.getInitialProps(ctx)` carries styled-jsx rules in `styles`.
    const CustomDocument = Object.assign(() => null, {
      async getInitialProps(ctx: Parameters<typeof BaseDocument.getInitialProps>[0]) {
        const initialProps = await BaseDocument.getInitialProps(ctx);
        return { ...initialProps, custom: true };
      },
    });
    const result = await runDocumentRenderPage({
      DocumentComponent: CustomDocument,
      enhancePageElement: () => React.createElement(StyledParagraph),
      renderToReadableStream: renderStream,
      renderStylesToString: async (element) => new Response(await renderStream(element)).text(),
      scriptNonce: "n1",
      styledJsx: createPagesStyledJsxRegistry(styledJsxRuntime),
    });

    expect(result.status).toBe("rendered");
    if (result.status !== "rendered") return;
    expect(result.stylesHTML).toContain('id="__jsx-blue"');
    expect(result.stylesHTML).toContain('nonce="n1"');
    expect(result.bodyHtml).not.toContain("__jsx-blue");
    expect(result.docProps).toEqual({ custom: true });
  });

  it("puts rules a custom getInitialProps left in the registry before the body", async () => {
    // Next.js prepends `styledJsxInsertedHTML` to the content when the
    // Document called `ctx.renderPage()` but never flushed the registry.
    const RenderPageDocument = Object.assign(() => null, {
      async getInitialProps(ctx: { renderPage: () => Promise<{ html: string }> }) {
        const page = await ctx.renderPage();
        return { html: page.html };
      },
    });
    const result = await runDocumentRenderPage({
      DocumentComponent: RenderPageDocument,
      enhancePageElement: () => React.createElement(StyledParagraph),
      renderToReadableStream: renderStream,
      renderStylesToString: async () => "",
      styledJsx: createPagesStyledJsxRegistry(styledJsxRuntime),
    });

    expect(result.status).toBe("rendered");
    if (result.status !== "rendered") return;
    expect(result.bodyHtml.startsWith('<style id="__jsx-blue">')).toBe(true);
    expect(result.bodyHtml).toContain('class="jsx-blue"');
  });
});

describe("insertHtmlAfterPagesRoot", () => {
  // Ported from cloudflare/vinext#2220 (tests/pages-stream-html.test.ts).
  it("places late styles after the hydration root and before scripts", () => {
    const suffix = '</div><script src="/entry.js"></script></body></html>';
    expect(insertHtmlAfterPagesRoot(suffix, '<style id="late">p{color:blue}</style>')).toBe(
      '</div><style id="late">p{color:blue}</style><script src="/entry.js"></script></body></html>',
    );
  });

  it("leaves the suffix alone when there is nothing to insert", () => {
    expect(insertHtmlAfterPagesRoot("</div></body>", "")).toBe("</div></body>");
  });
});
