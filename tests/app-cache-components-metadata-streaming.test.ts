/**
 * With `cacheComponents: true`, a page whose generateMetadata() awaits
 * connection() streams its metadata into <body> exactly once.
 *
 * Ported from Next.js:
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-streaming-cache-components/metadata-streaming-cache-components-default-bots.test.ts
 * ("should insert dynamic metadata in body when page is fully dynamic" and
 * "should insert dynamic metadata in body under a layout Suspense boundary").
 */
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/app-cache-components-static");

function countSubstring(str: string, substr: string): number {
  return str.split(substr).length - 1;
}

describe("cacheComponents streamed dynamic metadata", () => {
  let root: string;
  let server: import("node:http").Server | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    root = await createIsolatedFixture(FIXTURE_DIR, "vinext-cc-metadata-");
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root })],
      logLevel: "silent",
    });
    await builder.buildApp();
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      outDir: path.join(root, "dist"),
      noCompression: true,
    }));
    const addr = server.address();
    baseUrl = `http://localhost:${typeof addr === "object" && addr ? addr.port : 0}`;
  }, 120_000);

  afterAll(() => {
    server?.close();
    if (root) removeIsolatedFixtureSync(root);
  });

  async function render(pathname: string) {
    const response = await fetch(`${baseUrl}${pathname}`);
    const html = await response.text();
    const body = html.slice(html.indexOf("<body"));
    return { html, body };
  }

  it("inserts dynamic metadata in body once when the page is fully dynamic", async () => {
    const { html, body } = await render("/metadata-streaming/fully-dynamic");
    expect(body).toContain("<title>fully dynamic</title>");
    expect(countSubstring(html, "<title>")).toBe(1);
  });

  it("inserts dynamic metadata in body once under a layout Suspense boundary", async () => {
    const { html, body } = await render("/metadata-streaming/dynamic-metadata-partial");
    expect(body).toContain("<title>dynamic-metadata - partial</title>");
    expect(countSubstring(html, "<title>")).toBe(1);
  });

  // Ported from Next.js: test/e2e/app-dir/metadata-icons/metadata-icons.test.ts
  // ("should re-insert the icons into head when icons are inserted in body during initial chunk")
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/metadata-icons/metadata-icons.test.ts
  it("streams the icons after a long description into body", async () => {
    const { body } = await render("/metadata-streaming/delay-icons");
    expect(body).toMatch(/<link data-vinext-streamed-icon="[^"]+" rel="icon" href="\/heart\.png">/);
    expect(body).toContain(
      `document.querySelectorAll('body link[rel="icon"], body link[rel="apple-touch-icon"]').forEach(el => document.head.appendChild(el))`,
    );
  });
});
