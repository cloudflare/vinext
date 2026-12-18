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
// Its `node_modules` holds a native ESM package, so it builds in place.
const ESM_PACKAGE_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-styled-jsx-esm-package",
);
const DOCUMENT_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/pages-styled-jsx-document",
);
const STYLED_JSX_RULE = (selector: string, color: string, attributes = "") =>
  new RegExp(
    `<style id="__jsx-[\\w-]+"${attributes}>${selector}\\.jsx-[\\w-]+\\{color:${color}\\}</style>`,
  );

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

function targetsFor(
  fixtureDir: string,
  { inPlace = false } = {},
): Array<[string, () => Promise<Target>]> {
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
        const root = inPlace
          ? fixtureDir
          : await createIsolatedFixture(fixtureDir, "vinext-pages-styled-jsx-");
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
            await fs.rm(inPlace ? outDir : root, { recursive: true, force: true });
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

    // Next.js renders the whole body before reading the registry, so a rule
    // that registers inside a Suspense boundary still reaches the document.
    // vinext streams the boundary's content after the shell, preceded by the
    // rule. The component is lazy: its styled-jsx module loads during the render.
    it("emits the styled-jsx styles of a lazy component that resolves after the shell", async () => {
      const { status, html, body } = await render(target, "/suspense");
      expect(status).toBe(200);
      const rule = body.search(STYLED_JSX_RULE("span", "green"));
      const content = body.search(/<span class="jsx-[\w-]+">late styled-jsx<\/span>/);
      expect(rule).toBeGreaterThan(-1);
      expect(content).toBeGreaterThan(rule);
      expect(html).toContain("<p>shell</p>");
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
    // style the shell and a later boundary share is emitted once. styled-jsx's
    // client keeps one `<style>` per ID (`selectFromServer()`).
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
    // ahead of the page content (`styledJsxInsertedHTML()` in render.tsx).
    it("writes the rules the document didn't return ahead of the content", async () => {
      const { status, body } = await render(target, "/");
      expect(status).toBe(200);
      expect(body).toMatch(
        new RegExp(`<div id="__next"[^>]*>${STYLED_JSX_RULE("p", "purple").source}<div class=`),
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

describe.each(targetsFor(ESM_PACKAGE_FIXTURE_DIR, { inPlace: true }))(
  "Pages Router: styled-jsx from a precompiled native ESM package (%s)",
  (_name, start) => {
    let target: Target;

    beforeAll(async () => {
      target = await start();
    }, 120_000);

    afterAll(async () => {
      await target?.close();
    });

    // Next.js resolves a dependency's `styled-jsx/style` to its own styled-jsx
    // (server/require-hook.ts, build/handle-externals.ts), so the rule is
    // collected. A production Node build would otherwise leave the package to
    // Node, outside the render's collector.
    // `/alias` imports the package under another name, whose directory (after
    // the symlink, as pnpm installs an alias) is the package's own.
    for (const pathname of ["/", "/alias"]) {
      it(`collects the rules of the package's component (${pathname})`, async () => {
        const { status, html, head } = await render(target, pathname);
        expect(status).toBe(200);
        expect(html).toContain(
          '<strong class="jsx-esm-package">styled-jsx from an ESM package</strong>',
        );
        expect(head).toContain(
          '<style id="__jsx-esm-package">strong.jsx-esm-package{color:plum}</style>',
        );
      });
    }
  },
);

describe.each(targetsFor(DOCUMENT_FIXTURE_DIR))(
  "Pages Router: styled-jsx under a custom _document with a CSP nonce (%s)",
  (_name, start) => {
    let target: Target;
    const csp = { "content-security-policy": "script-src 'nonce-styled-jsx-nonce'" };

    beforeAll(async () => {
      target = await start();
    }, 120_000);

    afterAll(async () => {
      await target?.close();
    });

    // Next.js's default `getInitialProps` returns the registry's styles with
    // the request's nonce (`jsxStyleRegistry.styles({ nonce })` in render.tsx).
    it("puts the page's rules in the head with the nonce", async () => {
      const { status, head } = await render(target, "/", csp);
      expect(status).toBe(200);
      expect(head).toMatch(STYLED_JSX_RULE("p", "navy", ' nonce="styled-jsx-nonce"'));
    });

    it("puts the error page's rules in the head with the nonce", async () => {
      const { status, html, head } = await render(target, "/missing", csp);
      expect(status).toBe(404);
      expect(html).toMatch(/<h1 class="jsx-[\w-]+">styled-jsx not found<\/h1>/);
      expect(head).toMatch(STYLED_JSX_RULE("h1", "crimson", ' nonce="styled-jsx-nonce"'));
    });
  },
);
