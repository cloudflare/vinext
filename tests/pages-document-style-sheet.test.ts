// `_document.getInitialProps` wrapping the app with `ctx.renderPage({ enhanceApp })`,
// the pattern styled-components' ServerStyleSheet uses, in an app without a
// custom `pages/_app`. Next.js always hands `enhanceApp` an App, falling back to
// the built-in `next/app` default when the app defines none:
// https://github.com/vercel/next.js/blob/canary/packages/next/src/server/load-components.ts
// https://github.com/vercel/next.js/blob/canary/packages/next/src/server/render.tsx (enhanceComponents)
import fs from "node:fs/promises";
import type http from "node:http";
import path from "node:path";
import { build } from "vite-plus";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/pages-document-style-sheet");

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

const targets: Array<[string, () => Promise<Target>]> = [
  [
    "dev",
    async () => {
      const { server, baseUrl } = await startFixtureServer(FIXTURE_DIR);
      return { baseUrl, close: () => server.close() };
    },
  ],
  [
    "production",
    async () => {
      const root = await createIsolatedFixture(FIXTURE_DIR, "vinext-pages-document-style-sheet-");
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

describe.each(targets)(
  "Pages Router: _document enhanceApp without a custom _app (%s)",
  (_name, start) => {
    let target: Target;

    beforeAll(async () => {
      target = await start();
    }, 120_000);

    afterAll(async () => {
      await target?.close();
    });

    async function render(
      pathname: string,
    ): Promise<{ status: number; html: string; head: string }> {
      const res = await fetch(`${target.baseUrl}${pathname}`);
      const html = await res.text();
      return { status: res.status, html, head: html.slice(0, html.indexOf("</head>")) };
    }

    it("puts the styles collected through enhanceApp into <head>", async () => {
      const { status, html, head } = await render("/");
      expect(status).toBe(200);
      expect(head).toContain(
        '<style data-styled="active">.styled-title{color:rebeccapurple}</style>',
      );
      expect(html).toContain('<div class="styled-title">Styled home</div>');
    });

    it("runs page getInitialProps and collects its styles", async () => {
      const { status, html, head } = await render("/gip");
      expect(status).toBe(200);
      expect(html).toContain("hello from getInitialProps");
      expect(head).toContain('<style data-styled="active">.styled-gip{color:teal}</style>');
    });

    // Next.js's `defaultGetInitialProps` returns the render's styled-jsx
    // styles, so `Document.getInitialProps(ctx)` hands them to the document
    // next to the collected sheet:
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/render.tsx (defaultGetInitialProps)
    it("returns the styled-jsx styles from Document.getInitialProps", async () => {
      const { status, html, head } = await render("/styled-jsx");
      expect(status).toBe(200);
      expect(html).toMatch(/<p class="jsx-[\w-]+">styled-jsx under getInitialProps<\/p>/);
      expect(head).toMatch(
        /<style id="__jsx-[\w-]+">p\.jsx-[\w-]+\{color:(?:blue|#00f)\}<\/style>/,
      );
    });

    it("collects the styles of the _error page render", async () => {
      const { status, html, head } = await render("/missing");
      expect(status).toBe(404);
      expect(html).toContain("Error page: ");
      expect(head).toContain('<style data-styled="active">.styled-error{color:crimson}</style>');
    });
  },
);
