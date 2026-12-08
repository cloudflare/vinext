/**
 * Next.js Compatibility Tests: app-esm-js (cloudflare/vinext#1830)
 *
 * Ported from Next.js: test/e2e/app-dir/app-esm-js/index.test.ts
 * ("should be able to render nextjs api in app router")
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/app-esm-js/index.test.ts
 *
 * In a `"type": "module"` app written in `.js` files with JSX, the `next/*`
 * entrypoints render alike whether imported bare (`next/image`) or with the
 * file extension Node's ESM resolution asks for (`next/image.js`), and each
 * `next/script` preloads its source in the document head.
 */

import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../../packages/vinext/src/index.js";
import { createIsolatedFixture, fetchHtml } from "../helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "../fixtures/app-esm-js");

/** The markup of the element with this id: the fixture never nests a div in one. */
function sectionHtml(html: string, id: string): string {
  const start = html.indexOf(`<div id="${id}">`);
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf("</div>", start));
}

function headHtml(html: string): string {
  return html.slice(html.indexOf("<head"), html.indexOf("</head>"));
}

describe("Next.js compat: app-esm-js", () => {
  let fixtureDir = "";
  let server: Server | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    fixtureDir = await createIsolatedFixture(FIXTURE_DIR, "vinext-app-esm-js-");
    // Written here, not checked in, so the fixture stays out of the workspace.
    fs.writeFileSync(path.join(fixtureDir, "package.json"), '{"private":true,"type":"module"}');
    const builder = await createBuilder({
      root: fixtureDir,
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
      logLevel: "silent",
    });
    await builder.buildApp();

    const { startProdServer } = await import("../../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir: path.join(fixtureDir, "dist"),
      noCompression: true,
    }));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 120_000);

  afterAll(() => {
    server?.close();
    if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("should be able to render nextjs api in app router", async () => {
    const { res, html } = await fetchHtml(baseUrl, "/app");
    expect(res.status).toBe(200);

    for (const id of ["with-ext", "without-ext"]) {
      const section = sectionHtml(html, id);
      expect(section).toMatch(/<img\b[^>]*\bclass="img"/);
      expect(section).toMatch(/<a\b[^>]*\bclass="link"/);
      expect(section).toMatch(/<p class="typeof-getImageProps">function<\/p>/);
    }

    const head = headHtml(html);
    expect(head.match(/<link\b[^>]*\bhref="\/test-ext\.js"/g)).toHaveLength(1);
    expect(head.match(/<link\b[^>]*\bhref="\/test\.js"/g)).toHaveLength(1);
  });
});
