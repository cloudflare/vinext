import { afterEach, describe, expect, it } from "vite-plus/test";
import { rewriteInlineCssStylesheetLinks } from "../packages/vinext/src/server/app-ssr-stream.js";
import { insertRouteFonts } from "../packages/vinext/src/shims/route-fonts.js";

// Ported from Next.js: test/e2e/app-dir/app-inline-css ("should have only one
// style tag when navigating from page with inlining to page without
// inlining"). With experimental.inlineCss the next/font stylesheet's CSS goes
// into the document's inline style, so the browser must not link it again.

const FONT_HREF = "/_next/static/css/font.css";
const FONT_CSS = "@font-face{font-family:font;src:url(/font.woff2)}";

describe("inline CSS that holds next/font stylesheets", () => {
  it("names the font stylesheets on the style that takes their CSS", () => {
    const { html, consumedPrependCss } = rewriteInlineCssStylesheetLinks(
      '<link rel="stylesheet" href="/_next/static/css/app.css" data-precedence="next"/>',
      { "/_next/static/css/app.css": "p{color:red}" },
      FONT_CSS,
      undefined,
      FONT_HREF,
    );
    expect(consumedPrependCss).toBe(true);
    expect(html).toContain(`data-vinext-inline-fonts="${FONT_HREF}"`);
    expect(html).toContain(`${FONT_CSS}\np{color:red}`);
  });

  it("adds no attribute without inlined font stylesheets", () => {
    const { html } = rewriteInlineCssStylesheetLinks(
      '<link rel="stylesheet" href="/_next/static/css/app.css" data-precedence="next"/>',
      { "/_next/static/css/app.css": "p{color:red}" },
      "",
      undefined,
    );
    expect(html).not.toContain("data-vinext-inline-fonts");
  });

  // Ported from Next.js: test/e2e/app-dir/app-inline-css ("should render page
  // with correct styles"), as the deploy suite runs it, with a deployment id:
  // the stylesheet link carries `?dpl=<id>`, the manifest the emitted file.
  it("inlines a stylesheet whose href carries the deployment id query", () => {
    const { html } = rewriteInlineCssStylesheetLinks(
      '<link rel="stylesheet" href="/_next/static/css/app.css?dpl=vinext-local-1" data-precedence="next"/>',
      { "/_next/static/css/app.css": "p{color:yellow}" },
      "",
      undefined,
    );
    expect(html).not.toContain("<link");
    expect(html).toContain(">p{color:yellow}</style>");
    expect(html).toContain('data-href="/_next/static/css/app.css?dpl=vinext-local-1"');
  });
});

describe("insertRouteFonts", () => {
  const originalDocument = (globalThis as { document?: unknown }).document;

  afterEach(() => {
    if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = originalDocument;
  });

  function installDocument(inlineFontHrefs: string | null) {
    const appended: string[] = [];
    const inlineStyle = {
      getAttribute: (name: string) =>
        name === "data-vinext-inline-fonts" ? inlineFontHrefs : null,
      textContent: FONT_CSS,
    };
    (globalThis as { document?: unknown }).document = {
      createElement: (tag: string) => ({ tag, setAttribute() {} }),
      head: {
        appendChild: (element: { tag: string; href?: string }) => {
          appended.push(`${element.tag}:${element.href ?? ""}`);
        },
      },
      querySelector: () => null,
      querySelectorAll: (selector: string) => {
        if (selector === "style[data-vinext-inline-fonts]") {
          return inlineFontHrefs === null ? [] : [inlineStyle];
        }
        if (selector === "style") return [inlineStyle];
        return [];
      },
    };
    return appended;
  }

  it("doesn't link a font stylesheet the document's inline style holds", () => {
    const appended = installDocument(FONT_HREF);
    insertRouteFonts({ links: [FONT_HREF], preloads: [], styles: [] });
    expect(appended).toEqual([]);
  });

  it("links a font stylesheet the document lacks", () => {
    const appended = installDocument(null);
    insertRouteFonts({ links: [FONT_HREF], preloads: [], styles: [] });
    expect(appended).toEqual([`link:${FONT_HREF}`]);
  });
});
