/**
 * Pages Router SSR collects styled-jsx styles into the HTML, in dev and in a
 * production build. tests/pages-styled-jsx.test.ts covers the render helpers
 * in isolation; this file runs real fixtures through both servers.
 *
 * From cloudflare/vinext#5073 (@james-elicx), adapted: late Suspense styles
 * land right after the Pages root here (server/pages-styled-jsx.ts), which
 * these assertions allow.
 *
 * Ported from Next.js:
 * - test/e2e/styled-jsx/index.test.ts ("should contain styled-jsx styles during SSR")
 *   https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/styled-jsx/index.test.ts
 * - test/e2e/styled-jsx-dynamic/index.test.ts
 *   https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/styled-jsx-dynamic/index.test.ts
 * - test/e2e/react-current-version/react-current-version.test.ts
 *   ("flushes styled-jsx styles as the page renders")
 *
 * Next.js wraps every Pages render in styled-jsx's `StyleRegistry` and renders
 * the collected styles as the Document `styles`, or returns them from
 * `ctx.defaultGetInitialProps()` (packages/next/src/server/render.tsx).
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { build, type ViteDevServer } from "vite-plus";
import vinext from "../packages/vinext/src/index.js";
import { startFixtureServer } from "./helpers.js";

const FIXTURE = path.resolve(import.meta.dirname, "fixtures/pages-styled-jsx");
const DOCUMENT_FIXTURE = path.resolve(import.meta.dirname, "fixtures/pages-styled-jsx-document");

function headOf(html: string): string {
  return html.slice(html.indexOf("<head"), html.indexOf("</head>"));
}

function count(html: string, pattern: RegExp): number {
  return html.match(new RegExp(pattern.source, "g"))?.length ?? 0;
}

function expectPageStyles(html: string): void {
  const head = headOf(html);
  // Rendered in the shell, so Next.js and vinext both put them in <head>.
  expect(head).toMatch(/<style id="__jsx-[0-9a-f]+">p\.jsx-[0-9a-f]+\{color:red;?\}<\/style>/);
  expect(head).toMatch(/<style id="__jsx-\d+">section\.jsx-\d+\{color:green;?\}<\/style>/);
  expect(head).toContain('<style id="__jsx-451104437">.jsx-451104437{color:cyan;}</style>');
  // A style registered by a component loaded during the render.
  expect(html).toMatch(/<style id="__jsx-[0-9a-f]+">aside\.jsx-[0-9a-f]+\{color:purple;?\}/);
  for (const color of ["red", "green", "cyan", "purple"]) {
    expect(count(html, new RegExp(`color:${color}`)), color).toBe(1);
  }
}

function expectNestedRegistryStyles(html: string): void {
  // styled-jsx's `StyleRegistry` reuses the root registry, so a nested one
  // still hands its styles to the framework.
  expect(headOf(html)).toMatch(
    /<style id="__jsx-[0-9a-f]+">h2\.jsx-[0-9a-f]+\{color:orange;?\}<\/style>/,
  );
  expect(count(html, /color:orange/)).toBe(1);
}

function expectNotFoundStyles(html: string): void {
  // Next.js renders error pages through the same root registry.
  expect(headOf(html)).toMatch(
    /<style id="__jsx-[0-9a-f]+">main\.jsx-[0-9a-f]+\{color:teal;?\}<\/style>/,
  );
  expect(count(html, /color:teal/)).toBe(1);
}

function expectDocumentStyles(html: string): void {
  const head = headOf(html);
  // `Document.getInitialProps()` returns the styled-jsx styles, which the
  // custom `getInitialProps` renders before its own.
  const styledJsx = head.search(/<style id="__jsx-[0-9a-f]+">p\.jsx-[0-9a-f]+\{color:red;?\}/);
  expect(styledJsx).toBeGreaterThan(-1);
  expect(head.indexOf("data-document-style")).toBeGreaterThan(styledJsx);
  expect(count(html, /color:red/)).toBe(1);
}

async function buildFixture(root: string, outDir: string): Promise<void> {
  for (const config of [
    {
      outDir: path.join(outDir, "server"),
      ssr: "virtual:vinext-server-entry",
      rolldownOptions: { output: { entryFileNames: "entry.js" } },
    },
    {
      outDir: path.join(outDir, "client"),
      manifest: true,
      ssrManifest: true,
      rolldownOptions: { input: "virtual:vinext-client-entry" },
    },
  ]) {
    await build({
      root,
      configFile: false,
      plugins: [vinext({ disableAppRouter: true })],
      logLevel: "silent",
      build: config,
    });
  }
}

describe.each([
  ["without _document.getInitialProps", FIXTURE, expectPageStyles],
  ["with _document.getInitialProps", DOCUMENT_FIXTURE, expectDocumentStyles],
] as const)("Pages Router styled-jsx SSR %s", (_name, fixture, expectStyles) => {
  // Only the fixture without `_document` has the registry pages.
  const checkNestedRegistry = fixture === FIXTURE;

  describe("dev", () => {
    let server: ViteDevServer;
    let baseUrl: string;

    beforeAll(async () => {
      ({ server, baseUrl } = await startFixtureServer(fixture));
    }, 60_000);

    afterAll(async () => {
      await server?.close();
    });

    // The first request to this server: styled-jsx is first imported by a
    // component that loads during the render.
    it.runIf(checkNestedRegistry)(
      "shares its registry with a component loaded during the first render",
      async () => {
        const response = await fetch(`${baseUrl}/lazy-registry`);
        expect(response.status).toBe(200);
        const html = await response.text();
        expect(html).toContain("<h4>lazy has registry</h4>");
        // Registered after the shell, like the late component's styles.
        expect(html).toContain('<style id="__jsx-lazy-manual">h4{color:maroon}</style>');
      },
    );

    it("renders the styles into the HTML", async () => {
      // The second request renders with every module already loaded.
      for (let i = 0; i < 2; i++) {
        const response = await fetch(`${baseUrl}/`);
        expect(response.status).toBe(200);
        expectStyles(await response.text());
      }
    });

    it.runIf(checkNestedRegistry)("renders the styles of a nested StyleRegistry", async () => {
      const response = await fetch(`${baseUrl}/nested-registry`);
      expect(response.status).toBe(200);
      expectNestedRegistryStyles(await response.text());
    });

    it.runIf(checkNestedRegistry)("shares its registry through useStyleRegistry()", async () => {
      const response = await fetch(`${baseUrl}/use-registry`);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain("<h3>has registry</h3>");
      expect(headOf(html)).toContain('<style id="__jsx-manual">h3{color:navy}</style>');
    });

    it("renders the styles of a custom 404 page", async () => {
      const response = await fetch(`${baseUrl}/missing`);
      expect(response.status).toBe(404);
      expectNotFoundStyles(await response.text());
    });

    it.runIf(!checkNestedRegistry)(
      "gives Document.getInitialProps() styles the request nonce",
      async () => {
        // Next.js: `defaultGetInitialProps` renders `styles({ nonce })` with the
        // request's CSP nonce; its other style flushes carry none.
        const headers = { "Content-Security-Policy": "script-src 'nonce-styled-jsx'" };
        for (const [pathname, status] of [
          ["/", 200],
          ["/missing", 404],
        ] as const) {
          const response = await fetch(`${baseUrl}${pathname}`, { headers });
          expect(response.status).toBe(status);
          expect(headOf(await response.text())).toMatch(
            /<style id="__jsx-[0-9a-f]+" nonce="styled-jsx">/,
          );
        }
      },
    );
  });

  describe("production", () => {
    let outDir: string;
    let server: Server;
    let baseUrl: string;

    beforeAll(async () => {
      outDir = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-pages-styled-jsx-"));
      await fs.symlink(
        path.resolve(import.meta.dirname, "../node_modules"),
        path.join(outDir, "node_modules"),
        "junction",
      );
      await buildFixture(fixture, outDir);
      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      const started = await startProdServer({ port: 0, host: "127.0.0.1", outDir });
      server = "server" in started ? started.server : started;
      const address = server.address() as { port: number };
      baseUrl = `http://127.0.0.1:${address.port}`;
    }, 120_000);

    afterAll(async () => {
      if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
      if (outDir) await fs.rm(outDir, { recursive: true, force: true });
    });

    // The first request to this server: styled-jsx is first imported by a
    // component that loads during the render.
    it.runIf(checkNestedRegistry)(
      "shares its registry with a component loaded during the first render",
      async () => {
        const response = await fetch(`${baseUrl}/lazy-registry`);
        expect(response.status).toBe(200);
        const html = await response.text();
        expect(html).toContain("<h4>lazy has registry</h4>");
        // Registered after the shell, like the late component's styles.
        expect(html).toContain('<style id="__jsx-lazy-manual">h4{color:maroon}</style>');
      },
    );

    it("renders the styles into the HTML", async () => {
      for (let i = 0; i < 2; i++) {
        const response = await fetch(`${baseUrl}/`);
        expect(response.status).toBe(200);
        expectStyles(await response.text());
      }
    });

    it.runIf(checkNestedRegistry)("renders the styles of a nested StyleRegistry", async () => {
      const response = await fetch(`${baseUrl}/nested-registry`);
      expect(response.status).toBe(200);
      expectNestedRegistryStyles(await response.text());
    });

    it.runIf(checkNestedRegistry)("shares its registry through useStyleRegistry()", async () => {
      const response = await fetch(`${baseUrl}/use-registry`);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain("<h3>has registry</h3>");
      expect(headOf(html)).toContain('<style id="__jsx-manual">h3{color:navy}</style>');
    });

    it("renders the styles of a custom 404 page", async () => {
      const response = await fetch(`${baseUrl}/missing`);
      expect(response.status).toBe(404);
      expectNotFoundStyles(await response.text());
    });

    it.runIf(!checkNestedRegistry)(
      "gives Document.getInitialProps() styles the request nonce",
      async () => {
        // Next.js: `defaultGetInitialProps` renders `styles({ nonce })` with the
        // request's CSP nonce; its other style flushes carry none.
        const headers = { "Content-Security-Policy": "script-src 'nonce-styled-jsx'" };
        for (const [pathname, status] of [
          ["/", 200],
          ["/missing", 404],
        ] as const) {
          const response = await fetch(`${baseUrl}${pathname}`, { headers });
          expect(response.status).toBe(status);
          expect(headOf(await response.text())).toMatch(
            /<style id="__jsx-[0-9a-f]+" nonce="styled-jsx">/,
          );
        }
      },
    );
  });
});
