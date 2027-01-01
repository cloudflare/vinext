// styled-jsx in Pages Router server output. Next.js wraps every Pages render
// in a fresh styled-jsx registry and writes the registered rules into the
// document head:
// https://github.com/vercel/next.js/blob/canary/packages/next/src/server/render.tsx (jsxStyleRegistry)
import fs from "node:fs/promises";
import type http from "node:http";
import path from "node:path";
import { build } from "vite-plus";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/pages-styled-jsx");
const RENDER_PAGE_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-styled-jsx-render-page",
);
const APP_TREE_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-styled-jsx-app-tree",
);
const DOCUMENT_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-styled-jsx-document",
);
const STYLED_JSX_RULE = (selector: string, color: string, attributes = "") =>
  new RegExp(
    `<style id="__jsx-[\\w-]+"${attributes}>${selector}\\.jsx-[\\w-]+\\{color:${color}\\}</style>`,
  );

const CSP_HEADERS = { "content-security-policy": "script-src 'nonce-styled-jsx-nonce'" };

async function buildPagesApp(root: string, outDir: string): Promise<void> {
  await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [vinext({ disableAppRouter: true })],
    build: {
      outDir: path.join(outDir, "server"),
      ssr: "virtual:vinext-server-entry",
      rolldownOptions: { output: { entryFileNames: "entry.js" } },
    },
  });
  await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [vinext({ disableAppRouter: true })],
    build: {
      outDir: path.join(outDir, "client"),
      manifest: true,
      ssrManifest: true,
      rolldownOptions: { input: "virtual:vinext-client-entry" },
    },
  });
}

type Target = { baseUrl: string; close: () => Promise<void> };

function targetsFor(fixtureDir: string): Array<[string, () => Promise<Target>]> {
  return [
    [
      "dev",
      async () => {
        const { server, baseUrl } = await startFixtureServer(fixtureDir);
        return { baseUrl, close: () => server.close() };
      },
    ],
    [
      "production",
      async () => {
        const root = await createIsolatedFixture(fixtureDir, "vinext-pages-styled-jsx-");
        const outDir = path.join(root, "dist");
        await buildPagesApp(root, outDir);
        const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
        const { server } = await startProdServer({ host: "127.0.0.1", port: 0, outDir });
        const address = (server as http.Server).address();
        if (!address || typeof address === "string") throw new Error("Server did not bind");
        return {
          baseUrl: `http://127.0.0.1:${address.port}`,
          async close() {
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await fs.rm(root, { recursive: true, force: true });
          },
        };
      },
    ],
  ];
}

async function render(
  target: Target,
  pathname: string,
  headers?: Record<string, string>,
): Promise<{ status: number; html: string; head: string; body: string }> {
  const res = await fetch(`${target.baseUrl}${pathname}`, { headers });
  const html = await res.text();
  const headEnd = html.indexOf("</head>");
  return { status: res.status, html, head: html.slice(0, headEnd), body: html.slice(headEnd) };
}

function nextData(html: string): any {
  const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]*)<\/script>/);
  if (!match) throw new Error("Missing __NEXT_DATA__");
  return JSON.parse(match[1]);
}

describe.each(targetsFor(FIXTURE_DIR))(
  "Pages Router: styled-jsx in server output (%s)",
  (_name, start) => {
    let target: Target;

    beforeAll(async () => {
      target = await start();
    }, 120_000);

    afterAll(async () => {
      await target?.close();
    });

    // Ported from Next.js: test/e2e/streaming-ssr/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/streaming-ssr/index.test.ts
    it("should render styled-jsx styles in streaming", async () => {
      const { status, html, head } = await render(target, "/");
      expect(status).toBe(200);
      expect(html).toMatch(/color:(?:blue|#00f)/);
      expect(head).toMatch(STYLED_JSX_RULE("p", "(?:blue|#00f)"));
      expect(html).toMatch(/<p class="jsx-[\w-]+">styled-jsx streaming<\/p>/);
    });

    it("collects the styled-jsx styles of the 404 page render", async () => {
      const { status, html, head } = await render(target, "/missing");
      expect(status).toBe(404);
      expect(html).toMatch(/<h1 class="jsx-[\w-]+">styled-jsx not found<\/h1>/);
      expect(head).toMatch(STYLED_JSX_RULE("h1", "crimson"));
    });

    // Next.js awaits `stream.allReady` before reading the registry, so a rule
    // that registers inside a Suspense boundary still reaches the head. vinext
    // waits for it when the shell used styled-jsx, as this page's does. The
    // component is lazy: its styled-jsx module loads during the render.
    it("puts the styled-jsx styles of a lazy component that resolves after the shell in the head", async () => {
      const { status, html, head, body } = await render(target, "/suspense");
      expect(status).toBe(200);
      expect(head).toMatch(STYLED_JSX_RULE("p", "slateblue"));
      expect(head).toMatch(STYLED_JSX_RULE("span", "green"));
      expect(body).not.toContain("<style");
      expect(body).toMatch(/<span class="jsx-[\w-]+">late styled-jsx<\/span>/);
      expect(html).toMatch(/<p class="jsx-[\w-]+">shell<\/p>/);
    });

    // Next.js's registry is outermost, and styled-jsx's `StyleRegistry` takes
    // the registry in context before its `registry` prop, so the rules inside
    // the app's own registries reach the head, and a registry the app
    // configured is neither emitted nor flushed.
    it("collects the styles rendered inside the app's own StyleRegistry", async () => {
      for (let request = 0; request < 2; request++) {
        const { status, html, head } = await render(target, "/own-registry");
        expect(status).toBe(200);
        expect(html).toMatch(/<h1 class="jsx-[\w-]+">own registry<\/h1>/);
        expect(head).toMatch(STYLED_JSX_RULE("h1", "teal"));
        expect(head).toMatch(STYLED_JSX_RULE("p", "orange"));
        expect(html).not.toContain("shared-only");
      }
    });

    // Next.js reads the registry once, after the whole body rendered, so a
    // style the shell and a later boundary share is emitted once.
    it("emits a style ID shared by the shell and a later boundary once", async () => {
      const { status, html, head, body } = await render(target, "/shared-late");
      expect(status).toBe(200);
      expect(head).toMatch(STYLED_JSX_RULE("b", "indigo"));
      expect(html.match(/color:indigo/g)).toHaveLength(1);
      expect(body).toMatch(/<b class="jsx-[\w-]+">late shared<\/b>/);
    });

    // Next.js's registry is outermost, so `useStyleRegistry()` returns it at
    // the page root, and the rules added through it reach the head.
    it("gives a root-level useStyleRegistry() the render's registry", async () => {
      const { status, html, head } = await render(target, "/use-style-registry");
      expect(status).toBe(200);
      expect(html).toContain("style registry hook");
      expect(head).toContain('<style id="__jsx-hook-rule">em.jsx-hook-rule{color:maroon}</style>');
    });

    // A library's precompiled component imports `styled-jsx/style` itself.
    it("collects the styles of a precompiled styled-jsx component", async () => {
      const { status, html, head } = await render(target, "/precompiled");
      expect(status).toBe(200);
      expect(html).toContain('<strong class="jsx-precompiled">precompiled styled-jsx</strong>');
      expect(head).toContain(
        '<style id="__jsx-precompiled">strong.jsx-precompiled{color:olive}</style>',
      );
      // `styled-jsx/style.js`, which Next.js aliases the same way.
      expect(head).toContain(
        '<style id="__jsx-precompiled-extension">small.jsx-precompiled-extension{color:sienna}</style>',
      );
    });

    // On the Node.js runtime, the default document's `getInitialProps` returns
    // the styles through `defaultGetInitialProps`, with the request's nonce
    // (`jsxStyleRegistry.styles({ nonce })` in render.tsx). Both pages run on
    // Node.js: on the edge runtime (`/`), Next.js skips the document's
    // `getInitialProps` and renders the rules without the nonce.
    for (const [pathname, status, selector, color] of [
      ["/nonce", 200, "p", "darkorange"],
      ["/missing", 404, "h1", "crimson"],
    ] as const) {
      it(`puts the rules in the head with the CSP nonce (${pathname})`, async () => {
        const result = await render(target, pathname, CSP_HEADERS);
        expect(result.status).toBe(status);
        expect(result.head).toMatch(STYLED_JSX_RULE(selector, color, ' nonce="styled-jsx-nonce"'));
      });
    }

    // On the edge runtime, Next.js doesn't call the document's
    // `getInitialProps` and renders `jsxStyleRegistry.styles()` without the
    // nonce (render.tsx). `/` exports `runtime: "experimental-edge"`; the
    // rule's pattern allows no attribute after its id.
    it("puts an edge page's rules in the head without the CSP nonce", async () => {
      const { status, head } = await render(target, "/", CSP_HEADERS);
      expect(status).toBe(200);
      expect(head).toMatch(STYLED_JSX_RULE("p", "(?:blue|#00f)"));
    });

    // Next.js renders the error page of a page that throws from that page's
    // entry (`build/templates/edge-ssr.ts` on the edge runtime), so the error
    // page's rules carry the nonce only for a Node.js page.
    it("puts the error page's rules of a throwing Node.js page in the head with the CSP nonce", async () => {
      const { status, html, head } = await render(target, "/node-throws", CSP_HEADERS);
      expect(status).toBe(500);
      expect(html).toContain("styled-jsx server error");
      expect(head).toMatch(STYLED_JSX_RULE("h1", "firebrick", ' nonce="styled-jsx-nonce"'));
    });

    it("puts the error page's rules of a throwing edge page in the head without the CSP nonce", async () => {
      const { status, html, head } = await render(target, "/edge-throws", CSP_HEADERS);
      expect(status).toBe(500);
      expect(html).toContain("styled-jsx server error");
      expect(head).toMatch(STYLED_JSX_RULE("h1", "firebrick"));
    });

    // In production, Next.js serializes the generic error into the error
    // page's __NEXT_DATA__.err for a Node.js page (render.tsx
    // `serializeError`), but an edge page's entry renders its error page
    // without `renderOpts.err` (build/templates/edge-ssr.ts).
    it.runIf(_name === "production")(
      "serializes err into the error page of a Node.js page only",
      async () => {
        const node = await render(target, "/node-throws");
        expect(node.status).toBe(500);
        expect(nextData(node.html).err).toEqual({
          name: "Internal Server Error.",
          message: "500 - Internal Server Error.",
          statusCode: 500,
        });

        const edge = await render(target, "/edge-throws");
        expect(edge.status).toBe(500);
        expect(edge.html).toContain("styled-jsx server error");
        expect(nextData(edge.html)).not.toHaveProperty("err");
      },
    );

    it("emits no styled-jsx styles for a page without them", async () => {
      // Render a styled-jsx page first, so its rules can't leak into the next render.
      await render(target, "/");
      const { status, html } = await render(target, "/plain");
      expect(status).toBe(200);
      expect(html).toContain("no styled-jsx here");
      expect(html).not.toContain("__jsx-");
    });
  },
);

describe.each(targetsFor(RENDER_PAGE_FIXTURE_DIR))(
  "Pages Router: styled-jsx under a _document calling ctx.renderPage() (%s)",
  (_name, start) => {
    let target: Target;

    beforeAll(async () => {
      target = await start();
    }, 120_000);

    afterAll(async () => {
      await target?.close();
    });

    // With no `styles` returned, Next.js writes the registry's remaining rules
    // ahead of the page content, whose root container comes with it
    // (`rawStyledJsxInsertedHTML + content` in render.tsx).
    it("writes the rules the document didn't return ahead of the root container", async () => {
      const { status, body } = await render(target, "/");
      expect(status).toBe(200);
      expect(body).toMatch(
        new RegExp(`${STYLED_JSX_RULE("p", "purple").source}<div id="__next"[^>]*><div class=`),
      );
      expect(body).toMatch(/<p class="jsx-[\w-]+">styled-jsx with ctx.renderPage<\/p>/);
    });

    // Next.js's `defaultGetInitialProps` reads and flushes the registry on
    // every call, so a second render returns its rules as `styles` again.
    it("returns the rules from a second ctx.defaultGetInitialProps() call", async () => {
      const { status, html, head } = await render(target, "/default-twice");
      expect(status).toBe(200);
      expect(html).toMatch(/<p class="jsx-[\w-]+">styled-jsx rendered twice<\/p>/);
      expect(head).toMatch(STYLED_JSX_RULE("p", "darkcyan"));
    });
  },
);

// Vite's HTML transforms run on the dev shell and may rewrite the root
// container's tag; the rules still go ahead of it.
describe("Pages Router: styled-jsx under ctx.renderPage() with an HTML transform (dev)", () => {
  let target: Target;

  beforeAll(async () => {
    const { server, baseUrl } = await startFixtureServer(RENDER_PAGE_FIXTURE_DIR, {
      prependPlugins: [
        {
          name: "test:transform-root-container",
          transformIndexHtml: {
            order: "post",
            handler: (html) =>
              html.replace('<div id="__next">', '<div id="__next" data-transformed="">'),
          },
        },
      ],
    });
    target = { baseUrl, close: () => server.close() };
  }, 120_000);

  afterAll(async () => {
    await target?.close();
  });

  it("writes the rules the document didn't return ahead of the transformed root container", async () => {
    const { status, body } = await render(target, "/");
    expect(status).toBe(200);
    expect(body).toMatch(
      new RegExp(
        `${STYLED_JSX_RULE("p", "purple").source}<div id="__next" data-transformed=""><div class=`,
      ),
    );
  });
});

describe.each(targetsFor(APP_TREE_FIXTURE_DIR))(
  "Pages Router: styled-jsx in the AppTree of _app.getInitialProps (%s)",
  (_name, start) => {
    let target: Target;

    beforeAll(async () => {
      target = await start();
    }, 120_000);

    afterAll(async () => {
      await target?.close();
    });

    // Next.js renders `ctx.AppTree` inside `<StyleRegistry registry={jsxStyleRegistry}>`
    // (render.tsx `AppContainer`), so `useStyleRegistry()` returns the request's
    // registry there, and the rules of an `AppTree` pass reach the head.
    for (const [pathname, status, text] of [
      ["/", 200, "<p>styled-jsx app tree</p>"],
      ["/missing", 404, "<h1>app tree not found</h1>"],
    ] as const) {
      it(`collects the rules of an AppTree pass (${pathname})`, async () => {
        const result = await render(target, pathname);
        expect(result.status).toBe(status);
        expect(result.html).toContain(text);
        expect(result.head).toMatch(STYLED_JSX_RULE("span", "goldenrod"));
        expect(result.head).toContain(
          '<style id="__jsx-prepass-hook">i.jsx-prepass-hook{color:tan}</style>',
        );
      });
    }
  },
);

describe.each(targetsFor(DOCUMENT_FIXTURE_DIR))(
  "Pages Router: styled-jsx under a function _document with a CSP nonce (%s)",
  (_name, start) => {
    let target: Target;

    beforeAll(async () => {
      target = await start();
    }, 120_000);

    afterAll(async () => {
      await target?.close();
    });

    // A `_document` without `getInitialProps` gets `jsxStyleRegistry.styles()`,
    // without the request's nonce (render.tsx).
    it("puts the page's rules in the head without the nonce", async () => {
      const { status, head } = await render(target, "/", CSP_HEADERS);
      expect(status).toBe(200);
      expect(head).toMatch(STYLED_JSX_RULE("p", "navy"));
    });

    it("puts the error page's rules in the head without the nonce", async () => {
      const { status, html, head } = await render(target, "/missing", CSP_HEADERS);
      expect(status).toBe(404);
      expect(html).toMatch(/<h1 class="jsx-[\w-]+">styled-jsx not found<\/h1>/);
      expect(head).toMatch(STYLED_JSX_RULE("h1", "crimson"));
    });
  },
);
