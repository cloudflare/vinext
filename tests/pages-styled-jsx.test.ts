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
const STYLED_JSX_RULE = (selector: string, color: string) =>
  new RegExp(`<style id="__jsx-[\\w-]+">${selector}\\.jsx-[\\w-]+\\{color:${color}\\}</style>`);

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
      const root = await createIsolatedFixture(FIXTURE_DIR, "vinext-pages-styled-jsx-");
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

describe.each(targets)("Pages Router: styled-jsx in server output (%s)", (_name, start) => {
  let target: Target;

  beforeAll(async () => {
    target = await start();
  }, 120_000);

  afterAll(async () => {
    await target?.close();
  });

  async function render(pathname: string): Promise<{ status: number; html: string; head: string }> {
    const res = await fetch(`${target.baseUrl}${pathname}`);
    const html = await res.text();
    return { status: res.status, html, head: html.slice(0, html.indexOf("</head>")) };
  }

  // Ported from Next.js: test/e2e/streaming-ssr/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/streaming-ssr/index.test.ts
  it("should render styled-jsx styles in streaming", async () => {
    const { status, html, head } = await render("/");
    expect(status).toBe(200);
    expect(html).toMatch(/color:(?:blue|#00f)/);
    expect(head).toMatch(STYLED_JSX_RULE("p", "(?:blue|#00f)"));
    expect(html).toMatch(/<p class="jsx-[\w-]+">styled-jsx streaming<\/p>/);
  });

  it("collects the styled-jsx styles of the 404 page render", async () => {
    const { status, html, head } = await render("/missing");
    expect(status).toBe(404);
    expect(html).toMatch(/<h1 class="jsx-[\w-]+">styled-jsx not found<\/h1>/);
    expect(head).toMatch(STYLED_JSX_RULE("h1", "crimson"));
  });

  it("emits no styled-jsx styles for a page without them", async () => {
    // Render a styled-jsx page first, so its rules can't leak into the next render.
    await render("/");
    const { status, html } = await render("/plain");
    expect(status).toBe(200);
    expect(html).toContain("no styled-jsx here");
    expect(html).not.toContain("__jsx-");
  });
});
