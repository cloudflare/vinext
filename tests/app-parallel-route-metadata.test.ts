/**
 * With experimental.parallelRouteMetadata, Next.js 16.4 resolves each
 * parallel route's metadata on its own branch and shows one branch's head:
 * children when it defines metadata, otherwise the deeper named slot, then
 * the first slot name. A slot's metadata errors stay in that slot's outlet,
 * and every branch's generators start before the layouts they share resolve.
 */
// Ported from Next.js: test/e2e/app-dir/metadata-streaming-parallel-routes/metadata-streaming-parallel-routes.test.ts
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/metadata-streaming-parallel-routes/metadata-streaming-parallel-routes.test.ts
import fs from "node:fs";
import path from "node:path";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { fetchHtml, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-parallel-route-metadata");
const nodeModulesLink = path.join(FIXTURE_DIR, "node_modules");

// The inline Flight payload repeats a streamed head as a string, so only
// match markup outside scripts.
function titlesOf(html: string): string[] {
  const markup = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
  return [...markup.matchAll(/<title>([^<]*)<\/title>/g)].map((match) => match[1]);
}

function metaContent(html: string, name: string): string | undefined {
  return html.match(new RegExp(`<meta name="${name}" content="([^"]*)"`))?.[1];
}

describe("App Router experimental.parallelRouteMetadata (dev)", () => {
  let server: ViteDevServer | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    fs.rmSync(nodeModulesLink, { recursive: true, force: true });
    fs.symlinkSync(path.resolve(import.meta.dirname, "../node_modules"), nodeModulesLink);
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { appRouter: true }));
  }, 120000);

  afterAll(async () => {
    await server?.close();
    fs.rmSync(nodeModulesLink, { recursive: true, force: true });
  });

  it("prefers children when it defines metadata", async () => {
    const { res, html } = await fetchHtml(baseUrl, "/parallel-routes/metadata-conflict");
    expect(res.status).toBe(200);
    expect(titlesOf(html)).toEqual(["children title"]);
  });

  it("ignores metadata errors from unrendered slots", async () => {
    const { res, html } = await fetchHtml(baseUrl, "/conditional-slot");
    expect(res.status).toBe(200);
    expect(titlesOf(html)).toEqual(["conditional children title"]);
    expect(html).toContain('<div id="conditional-children">conditional children</div>');
  });

  it("starts generators in every branch before their parent resolves", async () => {
    const { res, html } = await fetchHtml(baseUrl, "/eager-generation");
    expect(res.status).toBe(200);
    expect(titlesOf(html)).toEqual(["eager children title"]);
    expect(metaContent(html, "description")).toBe("parallel generators started eagerly");
    expect(metaContent(html, "color-scheme")).toBe("dark");
  });

  it("prefers the deeper named slot metadata", async () => {
    const { html } = await fetchHtml(baseUrl, "/metadata-selection/deepest");
    expect(titlesOf(html)).toEqual(["foo deeper title"]);
  });

  it("uses lexical slot order to break depth ties", async () => {
    const { html } = await fetchHtml(baseUrl, "/metadata-selection/lexical");
    expect(titlesOf(html)).toEqual(["bar lexical title"]);
  });
});
