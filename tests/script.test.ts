/**
 * next/script shim unit tests.
 *
 * Tests the Script component's SSR behavior, strategy handling,
 * and the imperative script loading utilities (handleClientScriptLoad,
 * initScriptLoader). Only SSR-testable behaviors are verified here;
 * client-side loading strategies require a browser environment.
 */
import { runInNewContext } from "node:vm";
import { afterEach, describe, it, expect, vi } from "vite-plus/test";
import React from "react";
import ReactDOMServer from "react-dom/server";
import Script, {
  handleClientScriptLoad,
  initScriptLoader,
  type ScriptProps,
} from "../packages/vinext/src/shims/script.js";
import { loadedScripts } from "../packages/vinext/src/shims/script-loader.js";
import {
  createPagesScriptLoaderCollector,
  type PagesBeforeInteractiveScript,
} from "../packages/vinext/src/shims/pages-script-loader.js";
import {
  renderLatePagesBeforeInteractiveScripts,
  renderPagesBeforeInteractiveScripts,
} from "../packages/vinext/src/server/pages-script-loader.js";
import { ScriptNonceProvider } from "../packages/vinext/src/shims/script-nonce-context.js";
import {
  BeforeInteractiveContext,
  type BeforeInteractiveInlineScript,
} from "../packages/vinext/src/shims/before-interactive-context.js";
import { renderBeforeInteractiveInlineScripts } from "../packages/vinext/src/server/before-interactive-head.js";
import { NAVIGATION_RUNTIME_KEY } from "../packages/vinext/src/client/navigation-runtime.js";

const originalDocument = globalThis.document;
const originalWindow = globalThis.window;
const originalHTMLElement = globalThis.HTMLElement;

function setGlobalValue(key: "document" | "window" | "HTMLElement", value: unknown): void {
  if (value === undefined) {
    Reflect.deleteProperty(globalThis, key);
    return;
  }

  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value,
  });
}

afterEach(() => {
  setGlobalValue("document", originalDocument);
  setGlobalValue("window", originalWindow);
  setGlobalValue("HTMLElement", originalHTMLElement);
});

// ─── SSR rendering ──────────────────────────────────────────────────────

describe("Script SSR rendering", () => {
  // Ported from Next.js: test/e2e/script-loader/script-loader.test.ts
  // ("priority beforeInteractive"). The in-place fallback (a render outside
  // the App and Pages collectors) marks the tag like the hoisted ones.
  // https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/script-loader/script-loader.test.ts
  it("marks an in-place beforeInteractive script with data-nscript, after the author's props", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        id: "in-place",
        src: "/in-place.js",
        strategy: "beforeInteractive",
        "data-nscript": "author",
      } as ScriptProps),
    );

    const tag = /<script\b[^>]*\bid="in-place"[^>]*>/.exec(html)?.[0];
    expect(tag).toContain('data-nscript="beforeInteractive"');
    expect(html).not.toContain('data-nscript="author"');
  });

  it("renders <script> tag for beforeInteractive strategy", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        src: "/analytics.js",
        strategy: "beforeInteractive",
      } as ScriptProps),
    );
    expect(html).toContain("<script");
    expect(html).toContain('src="/analytics.js"');
  });

  it("emits a preload link for afterInteractive strategy on SSR (no <script> tag)", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        src: "/tracking.js",
        strategy: "afterInteractive",
      } as ScriptProps),
    );
    // React Float hoists the ReactDOM.preload call into <link rel="preload"> in <head>.
    // The Script component itself never returns a <script> tag for afterInteractive.
    // Mirrors .nextjs-ref/packages/next/src/client/script.tsx:361-376.
    expect(html).toContain('<link rel="preload"');
    expect(html).toContain('href="/tracking.js"');
    expect(html).toContain('as="script"');
    expect(html).not.toContain("<script");
  });

  it("renders nothing for lazyOnload strategy on SSR", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        src: "/lazy.js",
        strategy: "lazyOnload",
      } as ScriptProps),
    );
    expect(html).toBe("");
  });

  it("renders nothing for worker strategy on SSR", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        src: "/worker.js",
        strategy: "worker",
      } as ScriptProps),
    );
    expect(html).toBe("");
  });

  it("defaults to afterInteractive (emits preload link on SSR)", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        src: "/default.js",
      } as ScriptProps),
    );
    expect(html).toContain('<link rel="preload"');
    expect(html).toContain('href="/default.js"');
    expect(html).toContain('as="script"');
  });

  it("preserves crossOrigin and integrity on the preload link", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        src: "/secure-after.js",
        strategy: "afterInteractive",
        crossOrigin: "anonymous",
        integrity: "sha384-abc123",
      } as ScriptProps),
    );
    expect(html).toContain('<link rel="preload"');
    expect(html).toContain('href="/secure-after.js"');
    // React normalises `crossOrigin="anonymous"` to `crossorigin=""` in HTML —
    // both forms are equivalent per the HTML spec (an empty value selects
    // the "anonymous" state). Accept either.
    expect(html).toMatch(/crossorigin=("anonymous"|"")/);
    expect(html).toContain('integrity="sha384-abc123"');
  });

  it("does not emit a preload link for inline (no-src) afterInteractive scripts", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        strategy: "afterInteractive",
        children: 'console.log("inline")',
      } as ScriptProps),
    );
    expect(html).toBe("");
  });

  it("does not emit a preload link for lazyOnload scripts on SSR", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        src: "/lazy-preload.js",
        strategy: "lazyOnload",
      } as ScriptProps),
    );
    expect(html).not.toContain('rel="preload"');
  });

  it("emits both preload link and <script> tag for beforeInteractive with src", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        src: "/before.js",
        strategy: "beforeInteractive",
      } as ScriptProps),
    );
    expect(html).toContain('<link rel="preload"');
    expect(html).toContain('href="/before.js"');
    expect(html).toContain('as="script"');
    expect(html).toContain("<script");
    expect(html).toContain('src="/before.js"');
  });

  it("renders beforeInteractive with id attribute", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        src: "/gtag.js",
        id: "google-analytics",
        strategy: "beforeInteractive",
      } as ScriptProps),
    );
    expect(html).toContain('id="google-analytics"');
    expect(html).toContain('src="/gtag.js"');
  });

  it("renders beforeInteractive with inline content", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        strategy: "beforeInteractive",
        children: 'console.log("init")',
      } as ScriptProps),
    );
    expect(html).toContain("<script");
    expect(html).toContain('console.log("init")');
  });

  it("renders beforeInteractive with dangerouslySetInnerHTML", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        strategy: "beforeInteractive",
        dangerouslySetInnerHTML: { __html: "window.x = 1" },
      } as ScriptProps),
    );
    expect(html).toContain("<script");
  });

  it("passes through additional attributes for beforeInteractive", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        src: "/secure.js",
        strategy: "beforeInteractive",
        integrity: "sha384-abc123",
        crossOrigin: "anonymous",
      } as ScriptProps),
    );
    expect(html).toContain("<script");
    expect(html).toContain('src="/secure.js"');
  });

  // Regression for cloudflare/vinext#1518.
  //
  // Ported from Next.js: test/e2e/app-dir/script-before-interactive/script-before-interactive.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/script-before-interactive/script-before-interactive.test.ts
  //
  // React DOM prop names (className, htmlFor, httpEquiv, acceptCharset) must be
  // translated to their HTML attribute equivalents (class, for, http-equiv,
  // accept-charset) when an inline `<Script strategy="beforeInteractive">` is
  // hoisted into <head> via BeforeInteractiveContext. Without the translation
  // they round-trip as `classname="..."` etc., which the browser parses as an
  // unrelated attribute — so the script lacks the requested CSS class and any
  // selector on `.example-class` fails to match.
  it("translates React DOM prop names to HTML attributes on hoisted beforeInteractive scripts", () => {
    const captured: BeforeInteractiveInlineScript[] = [];
    ReactDOMServer.renderToString(
      React.createElement(
        BeforeInteractiveContext.Provider,
        {
          value: (script: BeforeInteractiveInlineScript) => {
            captured.push(script);
          },
        },
        React.createElement(Script, {
          id: "example-script",
          strategy: "beforeInteractive",
          className: "example-class",
          htmlFor: "target-id",
          httpEquiv: "x-foo",
          acceptCharset: "utf-8",
          dangerouslySetInnerHTML: {
            __html: "window.beforeInteractiveExecuted = true;",
          },
        } as ScriptProps),
      ),
    );

    expect(captured).toHaveLength(1);
    const attrs = captured[0]?.attributes ?? {};
    // HTML attribute names — not the React camelCase prop names.
    expect(attrs).toMatchObject({
      class: "example-class",
      for: "target-id",
      "http-equiv": "x-foo",
      "accept-charset": "utf-8",
    });
    // The React camelCase forms must NOT round-trip as attribute keys. HTML
    // parses attribute names case-insensitively, so `className="x"` would be
    // read as `classname="x"` — see the Next.js test for this exact assertion.
    expect(attrs).not.toHaveProperty("className");
    expect(attrs).not.toHaveProperty("htmlFor");
    expect(attrs).not.toHaveProperty("httpEquiv");
    expect(attrs).not.toHaveProperty("acceptCharset");
  });

  // Even outside the App Router head-hoisting path (no provider in context),
  // React still owns the rendering of the <script> tag and must emit
  // `class="..."` not `classname="..."`.
  it("emits class= (not className=) for beforeInteractive scripts with src and className", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        src: "/before.js",
        strategy: "beforeInteractive",
        className: "example-class",
      } as ScriptProps),
    );
    expect(html).toContain('class="example-class"');
    expect(html).not.toContain('classname="example-class"');
  });

  it("uses the request nonce for beforeInteractive scripts when none is passed explicitly", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(
        ScriptNonceProvider,
        { nonce: "test-nonce" },
        React.createElement(Script, {
          src: "/analytics.js",
          strategy: "beforeInteractive",
        } as ScriptProps),
      ),
    );
    expect(html).toContain('nonce="test-nonce"');
  });

  it("prefers the DOM nonce property over a stripped nonce attribute on the client", () => {
    const appendedScripts: Array<{ attrs: Record<string, string> }> = [];
    class MockHTMLElement {
      nonce = "";
      getAttribute(_name: string): string | null {
        return null;
      }
    }

    const nonceElement = new MockHTMLElement();
    nonceElement.nonce = "property-nonce";
    nonceElement.getAttribute = (name: string) => (name === "nonce" ? "" : null);

    const createdScript = {
      attrs: {} as Record<string, string>,
      nonce: "property-nonce",
      getAttribute(name: string) {
        return this.attrs[name] ?? null;
      },
      setAttribute(name: string, value: string) {
        this.attrs[name] = value;
      },
      addEventListener() {},
    };

    setGlobalValue("HTMLElement", MockHTMLElement);
    setGlobalValue("window", {});
    setGlobalValue("document", {
      querySelector(selector: string) {
        return selector === "[nonce]" ? nonceElement : null;
      },
      createElement(tagName: string) {
        expect(tagName).toBe("script");
        return createdScript;
      },
      body: {
        appendChild(element: unknown) {
          appendedScripts.push(element as { attrs: Record<string, string> });
        },
      },
    });

    handleClientScriptLoad({ src: "/client.js" });

    expect(appendedScripts).toHaveLength(1);
    expect(appendedScripts[0]!.attrs.nonce).toBe("property-nonce");
  });

  it("clears forced async execution when async is explicitly false", () => {
    type MockScript = {
      async: boolean;
      attrs: Record<string, string>;
      src: string;
      setAttribute(name: string, value: string): void;
      removeAttribute(name: string): void;
      getAttribute(name: string): string | null;
      addEventListener(): void;
    };

    const appendedScripts: MockScript[] = [];
    class MockHTMLElement {}

    const createdScript: MockScript = {
      async: true,
      attrs: {},
      src: "",
      setAttribute(name: string, value: string) {
        this.attrs[name] = value;
      },
      removeAttribute(name: string) {
        Reflect.deleteProperty(this.attrs, name);
      },
      getAttribute(name: string): string | null {
        return this.attrs[name] ?? null;
      },
      addEventListener() {},
    };

    setGlobalValue("HTMLElement", MockHTMLElement);
    setGlobalValue("window", {});
    setGlobalValue("document", {
      querySelector() {
        return null;
      },
      createElement(tagName: string) {
        expect(tagName).toBe("script");
        return createdScript;
      },
      body: {
        appendChild(element: unknown) {
          appendedScripts.push(element as typeof createdScript);
        },
      },
    });

    handleClientScriptLoad({ src: "/ordered-script.js", async: false });

    expect(appendedScripts).toHaveLength(1);
    expect(appendedScripts[0]!.async).toBe(false);
    expect(appendedScripts[0]!.attrs).not.toHaveProperty("async");
  });
});

// ─── nonce resolution ───────────────────────────────────────────────────
//
// Regression coverage for https://github.com/cloudflare/vinext/issues/1607:
// some SSR/edge runtimes polyfill `document` but stop short of defining the
// `HTMLElement` constructor. Before the guard landed, `getClientAutoNonce`
// reached `instanceof HTMLElement` and crashed the render with
// "ReferenceError: HTMLElement is not defined".

describe("Script nonce resolution", () => {
  it("does not throw during SSR when window/document exist but HTMLElement is undefined", () => {
    // Exact minimal repro shape from the upstream bug report: window and
    // document are defined, HTMLElement is not. Pre-fix this threw inside
    // `getClientAutoNonce` because the `instanceof` reference was unguarded.
    setGlobalValue("window", {});
    setGlobalValue("document", {
      querySelector: () => ({ getAttribute: () => "test-nonce" }),
    });
    setGlobalValue("HTMLElement", undefined);

    expect(() =>
      ReactDOMServer.renderToString(
        React.createElement(Script, {
          strategy: "beforeInteractive",
          dangerouslySetInnerHTML: { __html: "console.log('init')" },
        } as ScriptProps),
      ),
    ).not.toThrow();
  });

  // A `beforeInteractive` Script no longer renders a tag in the browser: the
  // server emitted it (App Router pre-head splice, Pages `_document` head),
  // so the Pages hydration render and the App Router client both render
  // nothing, as in Next.js. The DOM nonce fallback therefore only feeds the
  // client's imperative loader, which is where these cases exercise it.
  function installNonceDocument(nonceElement: unknown): Array<Record<string, string>> {
    const appended: Array<Record<string, string>> = [];
    setGlobalValue("document", {
      querySelector(selector: string) {
        return selector === "[nonce]" ? nonceElement : null;
      },
      createElement(tagName: string) {
        expect(tagName).toBe("script");
        const attrs: Record<string, string> = {};
        return {
          attrs,
          getAttribute(name: string) {
            return attrs[name] ?? null;
          },
          setAttribute(name: string, value: string) {
            attrs[name] = value;
          },
          addEventListener() {},
        };
      },
      body: {
        appendChild(element: { attrs: Record<string, string> }) {
          appended.push(element.attrs);
        },
      },
    });
    return appended;
  }

  it("picks up the nonce attribute when HTMLElement is unavailable but the [nonce] element is present", () => {
    // Same runtime shape as above, plus a Script with no explicit/contextual
    // nonce: the DOM fallback must still find the nonce via `getAttribute`.
    setGlobalValue("window", {});
    setGlobalValue("HTMLElement", undefined);
    const appended = installNonceDocument({ getAttribute: () => "attr-nonce" });

    handleClientScriptLoad({ src: "/nonce-attr-fallback.js" });

    expect(appended).toHaveLength(1);
    expect(appended[0]!.nonce).toBe("attr-nonce");
  });

  it("prefers the contextual nonce over a DOM nonce and does not query the document", () => {
    // DOM auto-detection is a browser-only convenience. When the server has
    // already provided a contextual nonce we should never reach into the DOM,
    // and the contextual value must win regardless of what `[nonce]` returns.
    // The server render runs in a runtime that polyfills `document` (the
    // shape from the upstream bug report); the Pages collector is where the
    // beforeInteractive script now lands, and it carries the resolved nonce
    // to `_document`'s <Head>.
    let querySelectorCalls = 0;
    class MockHTMLElement {
      nonce = "wrong-nonce";
      getAttribute(_name: string): string | null {
        return "wrong-nonce";
      }
    }
    setGlobalValue("HTMLElement", MockHTMLElement);
    setGlobalValue("window", undefined);
    setGlobalValue("document", {
      querySelector(_selector: string) {
        querySelectorCalls += 1;
        return new MockHTMLElement();
      },
    });

    const collector = createPagesScriptLoaderCollector();
    const html = ReactDOMServer.renderToString(
      collector.wrap(
        React.createElement(
          ScriptNonceProvider,
          { nonce: "context-nonce" },
          React.createElement(Script, {
            src: "/x.js",
            strategy: "beforeInteractive",
          } as ScriptProps),
        ),
      ),
    );

    expect(html).toBe("");
    const [registered] = collector.takeHeadScripts();
    expect(registered?.nonce).toBe("context-nonce");
    expect(querySelectorCalls).toBe(0);

    // The browser render of the same tree resolves the nonce too (it feeds
    // the post-hydration loader), and the context still short-circuits the
    // DOM lookup.
    setGlobalValue("window", {});
    ReactDOMServer.renderToString(
      React.createElement(
        ScriptNonceProvider,
        { nonce: "context-nonce" },
        React.createElement(Script, {
          src: "/x.js",
          strategy: "beforeInteractive",
        } as ScriptProps),
      ),
    );
    expect(querySelectorCalls).toBe(0);
  });

  it("uses the DOM nonce when HTMLElement is defined and no explicit/contextual nonce is provided", () => {
    // The browser-only fallback: HTMLElement is real, the element matches,
    // and the resolver reads the typed `.nonce` property first (browsers
    // strip the serialised attribute under CSP).
    class MockHTMLElement {
      nonce = "dom-nonce";
      getAttribute(_name: string): string | null {
        return null;
      }
    }
    setGlobalValue("HTMLElement", MockHTMLElement);
    setGlobalValue("window", {});
    const appended = installNonceDocument(new MockHTMLElement());

    handleClientScriptLoad({ src: "/nonce-dom-property.js" });

    expect(appended).toHaveLength(1);
    expect(appended[0]!.nonce).toBe("dom-nonce");
  });

  it("emits no nonce in pure Node SSR when no explicit or contextual nonce is provided", () => {
    // `afterEach` already restores these to undefined; we set them explicitly
    // here so the test reads as a pure-Node assertion regardless of any host
    // polyfill that leaked into the test process.
    setGlobalValue("window", undefined);
    setGlobalValue("document", undefined);
    setGlobalValue("HTMLElement", undefined);

    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        src: "/x.js",
        strategy: "beforeInteractive",
      } as ScriptProps),
    );

    expect(html).toContain('src="/x.js"');
    expect(html).not.toContain("nonce=");
  });

  it("returns no nonce when the document has no [nonce] element", () => {
    // Exercises the "querySelector returned null" branch of getClientAutoNonce.
    class MockHTMLElement {}
    setGlobalValue("HTMLElement", MockHTMLElement);
    setGlobalValue("window", {});
    const appended = installNonceDocument(null);

    handleClientScriptLoad({ src: "/nonce-missing.js" });

    expect(appended).toHaveLength(1);
    expect(appended[0]).not.toHaveProperty("nonce");
  });
});

// ─── stylesheets prop ───────────────────────────────────────────────────
//
// Regression coverage for https://github.com/cloudflare/vinext/issues/1517:
// `<Script>` accepts a `stylesheets` prop that maps to associated CSS
// resources for the script. Next.js calls `ReactDOM.preinit(href, { as: 'style' })`
// during SSR (App Router) which React Float hoists into `<head>` as
// `<link rel="stylesheet" ...>`. The vinext shim was dropping the prop
// entirely — the prop wasn't even on the destructured rest, so React would
// have emitted it as a `stylesheets=` attribute on `<script>` (or warned).

describe("Script stylesheets prop", () => {
  it('emits <link rel="stylesheet"> for each entry on SSR', () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        src: "/test3.js",
        strategy: "afterInteractive",
        stylesheets: ["/style3.css"],
      } as ScriptProps),
    );

    // React Float hoists ReactDOM.preinit(.., { as: 'style' }) into
    // <link rel="stylesheet"> in the rendered output.
    expect(html).toContain('<link rel="stylesheet"');
    expect(html).toContain('href="/style3.css"');
  });

  it('emits a <link rel="stylesheet"> for every stylesheet in the list', () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        src: "/test1.js",
        strategy: "beforeInteractive",
        stylesheets: ["/style1a.css", "/style1b.css"],
      } as ScriptProps),
    );

    expect(html).toContain('href="/style1a.css"');
    expect(html).toContain('href="/style1b.css"');
    const linkCount = (html.match(/<link rel="stylesheet"/g) ?? []).length;
    expect(linkCount).toBeGreaterThanOrEqual(2);
  });

  it("does not leak the stylesheets prop as an attribute on the rendered <script>", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        src: "/before.js",
        strategy: "beforeInteractive",
        stylesheets: ["/before.css"],
      } as ScriptProps),
    );

    expect(html).not.toContain("stylesheets=");
  });

  it("emits no stylesheet links when stylesheets is omitted", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        src: "/plain.js",
        strategy: "beforeInteractive",
      } as ScriptProps),
    );

    expect(html).not.toContain('rel="stylesheet"');
  });

  it("ignores an empty stylesheets list", () => {
    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        src: "/plain.js",
        strategy: "beforeInteractive",
        stylesheets: [],
      } as ScriptProps),
    );

    expect(html).not.toContain('rel="stylesheet"');
  });

  it("does not throw when handleClientScriptLoad is invoked with a stylesheets prop", () => {
    // handleClientScriptLoad runs on the client and feeds into ReactDOM.preinit
    // (when available). The shim must accept the prop without crashing or
    // setting it as a `stylesheets="..."` attribute on the created <script>.
    const createdScript = {
      attrs: {} as Record<string, string>,
      setAttribute(name: string, value: string) {
        this.attrs[name] = value;
      },
      getAttribute(name: string): string | null {
        return this.attrs[name] ?? null;
      },
      addEventListener() {},
    };

    const appendedScripts: Array<typeof createdScript> = [];
    class MockHTMLElement {}
    setGlobalValue("HTMLElement", MockHTMLElement);
    setGlobalValue("window", {});
    setGlobalValue("document", {
      querySelector: () => null,
      createElement(tagName: string) {
        expect(tagName).toBe("script");
        return createdScript;
      },
      head: {
        appendChild() {},
      },
      body: {
        appendChild(el: unknown) {
          appendedScripts.push(el as typeof createdScript);
        },
      },
    });

    expect(() =>
      handleClientScriptLoad({
        src: "/imperative.js",
        stylesheets: ["/imperative.css"],
      } as ScriptProps),
    ).not.toThrow();

    expect(appendedScripts).toHaveLength(1);
    // The stylesheets prop must never leak onto the <script> attribute list.
    expect(appendedScripts[0]!.attrs).not.toHaveProperty("stylesheets");
  });
});

// ─── #2016: src beforeInteractive registration, marker, attr mapping ──────
//
// Regression coverage for https://github.com/cloudflare/vinext/issues/2016.
//
// Three coupled defects:
//   1. SSR-hoisted beforeInteractive scripts carried no marker; Next.js tags
//      server-rendered beforeInteractive scripts with
//      `data-nscript="beforeInteractive"`
//      (.nextjs-ref/packages/next/src/client/script.tsx).
//   2. beforeInteractive scripts with `src` bypassed the server registry, so
//      they were never hoisted into <head> ahead of interactive. Next.js
//      treats inline and src beforeInteractive scripts equally in the registry
//      path (the App Router `(self.__next_s=...).push([src, …])` branch).
//   3. REACT_TO_HTML_ATTR lacked `crossOrigin`/`referrerPolicy`, so they
//      round-tripped as camelCase attributes (broken CORS/referrer). Next.js
//      lowercases these in set-attributes-from-props.ts.

describe("Script beforeInteractive registry (#2016)", () => {
  it("registers src beforeInteractive scripts so they are hoisted into <head>", () => {
    const captured: BeforeInteractiveInlineScript[] = [];
    const html = ReactDOMServer.renderToString(
      React.createElement(
        BeforeInteractiveContext.Provider,
        {
          value: (s: BeforeInteractiveInlineScript) => {
            captured.push(s);
          },
        },
        React.createElement(Script, {
          src: "/analytics.js",
          id: "analytics",
          strategy: "beforeInteractive",
        } as ScriptProps),
      ),
    );

    expect(captured).toHaveLength(1);
    expect(captured[0]?.src).toBe("/analytics.js");
    expect(captured[0]?.id).toBe("analytics");
    // The tag is hoisted by the SSR pipeline (returned null from React), so
    // React itself emits only the preload link, never an inline <script>.
    expect(html).not.toContain("<script");
  });

  it("maps crossOrigin/referrerPolicy to HTML attribute names on hoisted src scripts", () => {
    const captured: BeforeInteractiveInlineScript[] = [];
    ReactDOMServer.renderToString(
      React.createElement(
        BeforeInteractiveContext.Provider,
        {
          value: (s: BeforeInteractiveInlineScript) => {
            captured.push(s);
          },
        },
        React.createElement(Script, {
          src: "/cdn.js",
          strategy: "beforeInteractive",
          crossOrigin: "anonymous",
          referrerPolicy: "no-referrer",
        } as ScriptProps),
      ),
    );

    expect(captured).toHaveLength(1);
    const attrs = captured[0]?.attributes ?? {};
    expect(attrs).toMatchObject({
      crossorigin: "anonymous",
      referrerpolicy: "no-referrer",
    });
    expect(attrs).not.toHaveProperty("crossOrigin");
    expect(attrs).not.toHaveProperty("referrerPolicy");
  });

  it("does not re-render a hoisted src beforeInteractive script on the client", () => {
    // With the App Router runtime installed on `window`, the SSR pipeline has
    // already hoisted the script's tag into <head>. The client component must
    // return null for both inline AND src beforeInteractive scripts so React
    // does not duplicate the tag (duplicate execution / hydration mismatch).
    setGlobalValue("window", {
      [NAVIGATION_RUNTIME_KEY]: {
        bootstrap: { routeManifest: null, rsc: undefined },
        functions: {},
      },
    });
    setGlobalValue("document", { querySelector: () => null });

    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        src: "/dedupe.js",
        strategy: "beforeInteractive",
      } as ScriptProps),
    );

    expect(html).toBe("");
  });
});

// ─── App Router late beforeInteractive records (cloudflare/vinext#2566) ───
//
// A beforeInteractive Script that first renders after the shell's head was
// sent (inside a Suspense boundary that resolves later) can't be hoisted. The
// SSR registrar answers "app-runtime" and the Script renders Next.js's queue
// record in place (packages/next/src/client/script.tsx, `appDir` branch); the
// hydrating client renders the same element, and the App Router bootstrap
// loads it (tests/app-before-interactive-runtime.test.ts).

function renderLateRecordOnServer(props: ScriptProps, nonce?: string): string {
  const element = React.createElement(
    BeforeInteractiveContext.Provider,
    { value: () => "app-runtime" as const },
    React.createElement(Script, props),
  );
  return ReactDOMServer.renderToString(
    nonce ? React.createElement(ScriptNonceProvider, { nonce }, element) : element,
  );
}

const LATE_RECORD_RE =
  /<script\b[^>]*data-vinext-before-interactive-runtime="([^"]*)"[^>]*>\(self\.__next_s=self\.__next_s\|\|\[\]\)\.push\(([^<]*)\)<\/script>/;

function readLateRecord(html: string): {
  tag: string;
  key: string;
  record: [string | 0, Record<string, unknown>];
} {
  const match = LATE_RECORD_RE.exec(html);
  if (!match) throw new Error(`no late beforeInteractive record in: ${html}`);
  return { tag: match[0], key: match[1] ?? "", record: JSON.parse(match[2] ?? "") };
}

function installAppRouterClient(hasRecord: (scriptKey: string) => boolean): void {
  setGlobalValue("window", {
    [NAVIGATION_RUNTIME_KEY]: {
      bootstrap: { routeManifest: null, rsc: undefined },
      functions: {},
    },
    __VINEXT_APP_SCRIPT__: (scriptKey: string) => hasRecord(scriptKey),
  });
  setGlobalValue("document", { querySelector: () => null });
}

describe("Script late App Router beforeInteractive records (#2566)", () => {
  it("renders a src script registered after the head was sent as a queue record", () => {
    const html = renderLateRecordOnServer(
      {
        id: "late",
        src: "/late.js",
        strategy: "beforeInteractive",
        async: false,
        "data-version": 2,
      } as ScriptProps,
      "request-nonce",
    );

    const { key, record } = readLateRecord(html);
    expect(key).toBe("id:late");
    expect(record).toEqual([
      "/late.js",
      {
        id: "late",
        async: false,
        "data-version": 2,
        nonce: "request-nonce",
        "data-nscript": "beforeInteractive",
      },
    ]);
    expect(html).toMatch(
      /<script\b[^>]*\bnonce="request-nonce"[^>]*data-vinext-before-interactive/,
    );
    // Only the record renders: no parser-run `<script src>` tag in the body.
    expect(html).not.toMatch(/<script\b[^>]*\bsrc=/);
  });

  it("carries an inline body in the record, HTML-escaped, keyed by its content", () => {
    const body = 'window.late = "</script><img src=x>";';
    const html = renderLateRecordOnServer({
      strategy: "beforeInteractive",
      dangerouslySetInnerHTML: { __html: body },
    } as ScriptProps);

    expect(html).not.toContain("</script><img");
    const { key, record } = readLateRecord(html);
    expect(key).toMatch(/^inline:[0-9a-f]{16}$/);
    expect(record[0]).toBe(0);
    expect(record[1].children).toBe(body);
  });

  it("hydrates a server-rendered record as the same element", () => {
    const props = {
      id: "late-hydrated",
      src: "/late-hydrated.js",
      strategy: "beforeInteractive",
    } as ScriptProps;
    const serverHtml = renderLateRecordOnServer(props);

    const asked: string[] = [];
    installAppRouterClient((scriptKey) => {
      asked.push(scriptKey);
      return scriptKey === "id:late-hydrated";
    });
    const clientHtml = ReactDOMServer.renderToString(React.createElement(Script, props));

    expect(asked).toEqual(["id:late-hydrated"]);
    // The server also hints a preload, which React hoists out of the tree; the
    // hydrated element itself must be identical.
    expect(readLateRecord(clientHtml).tag).toBe(readLateRecord(serverHtml).tag);
    expect(clientHtml).not.toContain("<link");
  });

  it("renders nothing on the client for a script the server hoisted into <head>", () => {
    installAppRouterClient(() => false);

    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        id: "hoisted",
        src: "/hoisted.js",
        strategy: "beforeInteractive",
      } as ScriptProps),
    );

    expect(html).toBe("");
  });
});

/**
 * Run a hoisted inline loader against a minimal DOM stand-in and return the
 * script element it creates, plus where it put it.
 */
function runHoistedLoader(
  html: string,
  { withCurrentScript = true }: { withCurrentScript?: boolean } = {},
): {
  attributes: Record<string, string>;
  text: string;
  operations: string[];
  placement: "replaced-loader" | "appended-to-head";
} {
  const loader = /^<script\b[^>]*>([^<]*)<\/script[^>]*>$/i.exec(html)?.[1];
  if (loader === undefined) throw new Error(`not a single hoisted loader: ${html}`);
  const created = {
    attributes: {} as Record<string, string>,
    text: "",
    operations: [] as string[],
  };
  let placement: "replaced-loader" | "appended-to-head" | undefined;
  const element = {
    set async(value: boolean) {
      created.operations.push(`async=${value}`);
      if (!value) delete created.attributes.async;
    },
    hasAttribute: (name: string) => name.toLowerCase() in created.attributes,
    setAttribute(name: string, value: string) {
      created.operations.push(`setAttribute(${name})`);
      created.attributes[name.toLowerCase()] = value;
    },
    set text(value: string) {
      created.text = value;
    },
  };
  const fakeDocument = {
    currentScript: withCurrentScript
      ? {
          parentNode: {},
          replaceWith(node: unknown) {
            if (node === element) placement ??= "replaced-loader";
          },
        }
      : null,
    createElement: (tag: string) => (tag === "script" ? element : null),
    head: {
      appendChild(node: unknown) {
        if (node === element) placement ??= "appended-to-head";
      },
    },
  };
  runInNewContext(loader, { document: fakeDocument });
  if (!placement) throw new Error("loader did not insert the script");
  return { ...created, placement };
}

describe("renderBeforeInteractiveInlineScripts (#2016)", () => {
  it("drops event-handler attributes from hoisted scripts", () => {
    const captured: BeforeInteractiveInlineScript[] = [];
    ReactDOMServer.renderToString(
      React.createElement(
        BeforeInteractiveContext.Provider,
        {
          value: (script: BeforeInteractiveInlineScript) => {
            captured.push(script);
          },
        },
        React.createElement(Script, {
          strategy: "beforeInteractive",
          onload: "globalThis.__onloadExecuted = true",
          oNeRrOr: "globalThis.__onerrorExecuted = true",
          "data-onload": "diagnostic",
          dangerouslySetInnerHTML: {
            __html: "globalThis.__beforeInteractiveExecuted = true",
          },
        } as ScriptProps),
      ),
    );

    expect(captured).toHaveLength(1);
    const { attributes } = runHoistedLoader(renderBeforeInteractiveInlineScripts(captured));
    expect(Object.keys(attributes).filter((name) => /^on/i.test(name))).toEqual([]);
    expect(attributes["data-onload"]).toBe("diagnostic");
  });

  it('marks every hoisted script with data-nscript="beforeInteractive"', () => {
    const inline = runHoistedLoader(
      renderBeforeInteractiveInlineScripts([{ id: "x", content: "console.log(1)" }]),
    );
    expect(inline.attributes).toEqual({ id: "x", "data-nscript": "beforeInteractive" });
    expect(inline.text).toBe("console.log(1)");
    expect(inline.placement).toBe("replaced-loader");
    expect(renderBeforeInteractiveInlineScripts([{ src: "/x.js" }])).toContain(
      'data-nscript="beforeInteractive"',
    );
  });

  // Next.js serializes App Router beforeInteractive bodies with
  // htmlEscapeJsonString, so markup in the body never reaches the HTML.
  // .nextjs-ref/packages/next/src/client/script.tsx
  it("keeps markup in inline bodies out of the HTML and restores it exactly", () => {
    const content =
      'self.data = {"a":"</head><p id=\\"x\\">&amp;</p></body></html>","b":"<!--<script></script>"};';
    const html = renderBeforeInteractiveInlineScripts([{ id: "data", content, nonce: "n1" }]);
    // Only the loader's own tags are markup.
    expect(html.match(/</g)).toHaveLength(2);
    expect(html).not.toContain("&");
    expect(html.startsWith('<script nonce="n1">')).toBe(true);
    const created = runHoistedLoader(html);
    expect(created.attributes).toEqual({
      id: "data",
      nonce: "n1",
      "data-nscript": "beforeInteractive",
    });
    expect(created.text).toBe(content);
    expect(created.placement).toBe("replaced-loader");
  });

  it("appends to <head> when the loader runs without a currentScript", () => {
    // Optimizers that defer or re-insert inline scripts can run the loader
    // where `document.currentScript` is null.
    const html = renderBeforeInteractiveInlineScripts([{ id: "x", content: "1" }]);
    expect(runHoistedLoader(html, { withCurrentScript: false }).placement).toBe("appended-to-head");
  });

  it("keeps the first of case-insensitively duplicated attributes, like the HTML parser", () => {
    const html = renderBeforeInteractiveInlineScripts([
      { id: "x", content: "1", nonce: "first", attributes: { Nonce: "second" } },
    ]);
    expect(runHoistedLoader(html).attributes.nonce).toBe("first");
  });

  it("keeps created module scripts ordered unless the author asked for async", () => {
    // Created scripts start out force-async; clearing `async` first puts a
    // module in the in-order queue, and an author `async` attribute still wins.
    const render = (attributes: Record<string, string | boolean>) =>
      renderBeforeInteractiveInlineScripts([{ id: "m", content: "1", attributes }]);
    const ordered = runHoistedLoader(render({ type: "module" }));
    expect(ordered.operations[0]).toBe("async=false");
    expect(ordered.attributes).not.toHaveProperty("async");
    const asyncModule = runHoistedLoader(render({ type: "module", async: true }));
    expect(asyncModule.operations[0]).toBe("async=false");
    expect(asyncModule.attributes.async).toBe("");
  });

  it("emits a <script src> tag (with no body) for registered src scripts", () => {
    const html = renderBeforeInteractiveInlineScripts([
      {
        id: "a",
        src: "/a.js",
        attributes: { crossorigin: "anonymous", defer: true },
      },
    ]);
    expect(html).toMatch(/<script\b[^>]*src="\/a\.js"/);
    expect(html).toContain('crossorigin="anonymous"');
    expect(html).toContain(" defer");
    expect(html).toContain('data-nscript="beforeInteractive"');
    // src-only scripts have no inline body.
    expect(html).toMatch(/<script[^>]*><\/script>/);
  });

  // Ported from Next.js: test/e2e/app-dir/script-before-interactive/script-before-interactive.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/script-before-interactive/script-before-interactive.test.ts
  // (the "/multiple" route asserting multiple beforeInteractive scripts each
  // render with the correct `class` attribute, never `classname`).
  it("renders multiple hoisted beforeInteractive scripts with correct class attributes", () => {
    const first = renderBeforeInteractiveInlineScripts([
      { id: "first", content: "1", attributes: { class: "first-script" } },
    ]);
    const second = renderBeforeInteractiveInlineScripts([
      { id: "second", src: "/second.js", attributes: { class: "second-script" } },
    ]);
    expect(runHoistedLoader(first).attributes).toEqual({
      id: "first",
      class: "first-script",
      "data-nscript": "beforeInteractive",
    });
    expect(second).toContain('class="second-script"');
    expect(second).not.toContain("classname=");
    // Both are tagged and emitted in registration order.
    const html = renderBeforeInteractiveInlineScripts([
      { id: "first", content: "1", attributes: { class: "first-script" } },
      { id: "second", src: "/second.js", attributes: { class: "second-script" } },
    ]);
    expect(html).toBe(first + second);
  });
});

// ─── Pages Router script loader ─────────────────────────────────────────
//
// Ported from Next.js packages/next/src/client/script.tsx (loadScript,
// handleClientScriptLoad, initScriptLoader / addBeforeInteractiveToCache, the
// Pages `getIsSsr()` branch) and test/e2e/script-loader, which checks the
// `data-nscript` marker on every loader-inserted script.

type MockScriptElement = {
  attrs: Record<string, string>;
  src?: string;
  id?: string;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  addEventListener(): void;
};

function installMockDom(
  options: {
    readyState?: DocumentReadyState;
    serverRendered?: Array<{ id: string; src: string | null }>;
  } = {},
) {
  const appended: MockScriptElement[] = [];
  const loadListeners: Array<() => void> = [];
  setGlobalValue("HTMLElement", class MockHTMLElement {});
  setGlobalValue("window", {
    addEventListener(type: string, listener: () => void) {
      if (type === "load") loadListeners.push(listener);
    },
  });
  setGlobalValue("document", {
    readyState: options.readyState ?? "complete",
    querySelector: () => null,
    querySelectorAll(selector: string) {
      if (selector !== '[data-nscript="beforeInteractive"]') return [];
      return (options.serverRendered ?? []).map((script) => ({
        id: script.id,
        getAttribute: (name: string) => (name === "src" ? script.src : null),
      }));
    },
    createElement(tagName: string) {
      expect(tagName).toBe("script");
      const element: MockScriptElement = {
        attrs: {},
        setAttribute(name, value) {
          this.attrs[name] = value;
        },
        getAttribute(name) {
          return this.attrs[name] ?? null;
        },
        addEventListener() {},
      };
      return element;
    },
    head: { appendChild() {} },
    body: {
      appendChild(element: MockScriptElement) {
        appended.push(element);
      },
    },
  });
  return { appended, loadListeners };
}

describe("Pages Router script loader", () => {
  it("marks loader-inserted scripts with their strategy in data-nscript", () => {
    const { appended } = installMockDom();

    handleClientScriptLoad({ src: "/nscript-default.js" });
    handleClientScriptLoad({ src: "/nscript-worker.js", strategy: "worker" });

    expect(appended.map((script) => script.attrs["data-nscript"])).toEqual([
      "afterInteractive",
      "worker",
    ]);
  });

  it("defers an imperative lazyOnload script until the page has loaded", async () => {
    const { appended, loadListeners } = installMockDom({ readyState: "loading" });

    handleClientScriptLoad({ src: "/lazy-imperative.js", strategy: "lazyOnload" });
    expect(appended).toHaveLength(0);
    expect(loadListeners).toHaveLength(1);

    loadListeners[0]!();
    // No requestIdleCallback in Node: the loader falls back to a timeout.
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(appended).toHaveLength(1);
    expect(appended[0]!.attrs["data-nscript"]).toBe("lazyOnload");
  });

  it("loads the _document scriptLoader items and caches server-rendered beforeInteractive scripts", () => {
    const { appended } = installMockDom({
      serverRendered: [
        { id: "", src: "/server-before.js" },
        { id: "server-before-id", src: null },
      ],
    });

    initScriptLoader([{ id: "document-item", src: "/document-item.js" }]);
    expect(appended).toHaveLength(1);
    expect(appended[0]!.attrs["data-nscript"]).toBe("afterInteractive");

    // A <Script> for a script the server already emitted never inserts it again.
    handleClientScriptLoad({ src: "/server-before.js", strategy: "beforeInteractive" });
    handleClientScriptLoad({ id: "server-before-id", src: "/other.js" });
    expect(appended).toHaveLength(1);
  });

  it("renders nothing for a Pages beforeInteractive script on the client and caches it while hydrating", () => {
    installMockDom();

    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        id: "pages-hydrating-before",
        src: "/pages-hydrating-before.js",
        strategy: "beforeInteractive",
      }),
    );

    expect(html).toBe("");
    expect(loadedScripts.has("pages-hydrating-before")).toBe(true);
  });

  it("does not cache a Pages beforeInteractive script first rendered after hydration", () => {
    installMockDom();
    Reflect.set(globalThis.window, "__NEXT_HYDRATED", true);

    const html = ReactDOMServer.renderToString(
      React.createElement(Script, {
        id: "pages-navigation-before",
        src: "/pages-navigation-before.js",
        strategy: "beforeInteractive",
      }),
    );

    expect(html).toBe("");
    // Its effect loads it, as Next.js's loadScript does after hydration.
    expect(loadedScripts.has("pages-navigation-before")).toBe(false);
  });

  it("registers page beforeInteractive scripts with the Pages collector instead of rendering them", () => {
    const collector = createPagesScriptLoaderCollector();

    const html = ReactDOMServer.renderToString(
      collector.wrap(
        React.createElement(
          "main",
          null,
          React.createElement(Script, {
            id: "collected-src",
            src: "/collected.js",
            strategy: "beforeInteractive",
            defer: false,
            crossOrigin: "anonymous",
          }),
          React.createElement(
            Script,
            { id: "collected-inline", strategy: "beforeInteractive" },
            "window.collected = 1",
          ),
          // The same script twice (a retried Suspense render) registers once.
          React.createElement(Script, {
            id: "collected-src",
            src: "/collected.js",
            strategy: "beforeInteractive",
          }),
          React.createElement(Script, { id: "page-after", src: "/page-after.js" }),
        ),
      ),
    );

    expect(html).not.toContain("<script");
    expect(collector.takeHeadScripts()).toEqual([
      {
        id: "collected-src",
        src: "/collected.js",
        content: undefined,
        nonce: undefined,
        attributes: { crossorigin: "anonymous" },
        defer: false,
      },
      {
        id: "collected-inline",
        src: undefined,
        content: "window.collected = 1",
        nonce: undefined,
        attributes: {},
        defer: undefined,
      },
    ]);
    // Page afterInteractive scripts load from their effect, not __NEXT_DATA__.
    expect(collector.getDocumentScripts()).toEqual([]);
  });

  it("serializes _document client scripts to their JSON-safe props", () => {
    const collector = createPagesScriptLoaderCollector();

    const html = ReactDOMServer.renderToString(
      collector.wrapDocument(
        React.createElement(
          "body",
          null,
          React.createElement(
            Script,
            { id: "document-inline", onReady: () => {} },
            "window.documentInline = 1",
          ),
          React.createElement(Script, {
            src: "/document-worker.js",
            strategy: "worker",
            async: true,
          }),
        ),
      ),
    );

    expect(html).toBe("<body></body>");
    expect(collector.getDocumentScripts()).toEqual([
      {
        id: "document-inline",
        children: "window.documentInline = 1",
        strategy: "afterInteractive",
      },
      { src: "/document-worker.js", strategy: "worker", async: true },
    ]);
  });

  it("keeps a settled remote load so a same-src script under another id is not inserted again", async () => {
    const listeners: Record<string, (event: Event) => void> = {};
    const { appended } = installMockDom();
    const createElement = globalThis.document.createElement.bind(globalThis.document);
    Reflect.set(globalThis.document, "createElement", (tagName: string) => {
      const element = createElement(tagName) as unknown as MockScriptElement;
      element.addEventListener = ((type: string, listener: (event: Event) => void) => {
        listeners[type] = listener;
      }) as MockScriptElement["addEventListener"];
      return element;
    });
    const onLoad = vi.fn();

    handleClientScriptLoad({ id: "cache-first", src: "/script-cache.js" });
    listeners.load!(new Event("load"));
    handleClientScriptLoad({ id: "cache-second", src: "/script-cache.js", onLoad });
    await Promise.resolve();

    expect(appended).toHaveLength(1);
    expect(onLoad).toHaveBeenCalledTimes(1);
    expect(loadedScripts.has("cache-second")).toBe(true);
  });

  it("renders collected scripts like Next.js's Document Head", () => {
    const scripts: PagesBeforeInteractiveScript[] = [
      { id: "inline", content: "a('</script>')", attributes: { onload: "x()" } },
      { id: "src", src: "/src.js", nonce: "own-nonce" },
      { src: "/explicit.js", defer: false, attributes: { crossorigin: "use-credentials" } },
    ];

    expect(
      renderPagesBeforeInteractiveScripts(scripts, {
        scriptNonce: "request-nonce",
        crossOrigin: "anonymous",
        disableOptimizedLoading: false,
      }),
    ).toEqual({
      head:
        '<script id="inline" nonce="request-nonce" crossorigin="anonymous" data-nscript="beforeInteractive">a(\'</\\u0073cript>\')</script>' +
        // The Document's crossOrigin wins (pages/_document.tsx
        // getPreNextScripts); a src script keeps its own nonce first. Without
        // disableOptimizedLoading, Next.js's Head preloads none of them
        // (`disableJsPreload`), so a script's own nonce is the only one
        // (test/e2e/app-dir/app, "should pass manual `nonce` pages").
        '<script id="src" src="/src.js" nonce="own-nonce" crossorigin="anonymous" defer data-nscript="beforeInteractive"></script>' +
        '<script src="/explicit.js" nonce="request-nonce" crossorigin="anonymous" data-nscript="beforeInteractive"></script>',
      afterNextData: "",
    });
    expect(renderLatePagesBeforeInteractiveScripts([scripts[1]!], {})).toBe(
      '<script id="src" src="/src.js" nonce="own-nonce" data-nscript="beforeInteractive"></script>',
    );
  });

  it("preloads src scripts with the Document's nonce only with disableOptimizedLoading", () => {
    const scripts: PagesBeforeInteractiveScript[] = [{ id: "src", src: "/src.js", nonce: "own" }];
    expect(
      renderPagesBeforeInteractiveScripts(scripts, {
        scriptNonce: "request-nonce",
        crossOrigin: "anonymous",
        disableOptimizedLoading: true,
      }),
    ).toEqual({
      head: '<link rel="preload" href="/src.js" as="script" nonce="request-nonce" crossorigin="anonymous" />',
      afterNextData:
        '<script id="src" src="/src.js" nonce="own" crossorigin="anonymous" data-nscript="beforeInteractive"></script>',
    });
  });

  it("gives an inline beforeInteractive script the Document's nonce, not its own", () => {
    // pages/_document.tsx getBeforeInteractiveInlineScripts sets
    // nonce={nonce} after the script's own props.
    const scripts: PagesBeforeInteractiveScript[] = [
      { id: "inline", content: "a()", nonce: "own-nonce", attributes: { crossorigin: "x" } },
    ];
    expect(
      renderPagesBeforeInteractiveScripts(scripts, {
        scriptNonce: "document-nonce",
        disableOptimizedLoading: false,
      }).head,
    ).toBe(
      '<script id="inline" nonce="document-nonce" data-nscript="beforeInteractive">a()</script>',
    );
  });
});
