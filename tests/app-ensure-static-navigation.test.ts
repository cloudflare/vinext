// With ensureStatic = "navigation", Next.js serves a param the build didn't
// prerender from a blocking prerender rather than a streamed shell, so the
// param's content is in the initial HTML and a notFound() behind Suspense
// answers 404.
// Ported from Next.js: test/e2e/app-dir/ensure-static-navigation-runtime/ensure-static-navigation-runtime.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/ensure-static-navigation-runtime/ensure-static-navigation-runtime.test.ts
// https://github.com/vercel/next.js/blob/canary/packages/next/src/build/templates/app-page-runtime.ts

import fs from "node:fs";
import path from "node:path";
import { createBuilder, preview } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-ensure-static-navigation");

describe("App Router ensureStatic = navigation (production)", () => {
  let previewServer: Awaited<ReturnType<typeof preview>>;
  let baseUrl: string;

  beforeAll(async () => {
    const builder = await createBuilder({
      root: FIXTURE_DIR,
      plugins: [vinext({ appDir: FIXTURE_DIR })],
      logLevel: "silent",
    });
    await builder.buildApp();

    previewServer = await preview({
      root: FIXTURE_DIR,
      plugins: [vinext({ appDir: FIXTURE_DIR })],
      preview: { port: 0 },
      logLevel: "silent",
    });
    const address = previewServer.httpServer.address();
    baseUrl = address && typeof address === "object" ? `http://localhost:${address.port}` : "";
  }, 120_000);

  afterAll(() => {
    previewServer?.httpServer.close();
    fs.rmSync(path.join(FIXTURE_DIR, "dist"), { recursive: true, force: true });
  });

  // Like Next.js's test, ask several times: a stored response must answer as
  // the first render did.
  async function requestRepeatedly(pathname: string) {
    const responses = [];
    for (let i = 0; i < 3; i++) {
      const response = await fetch(`${baseUrl}${pathname}`);
      responses.push({ status: response.status, html: await response.text() });
    }
    return responses;
  }

  describe("a page that sets ensureStatic = navigation", () => {
    it.each(["prerendered", "not-prerendered"])(
      "renders the %s param's content in the initial HTML",
      async (slug) => {
        for (const { status, html } of await requestRepeatedly(`/ensure-static/${slug}`)) {
          expect(status).toBe(200);
          expect(html).toContain(`<p id="slug">Slug: ${slug}</p>`);
          // Not a shell whose Suspense fallback the content replaces later.
          expect(html).not.toContain('<p id="loading">');
        }
      },
    );

    it("answers 404 when the render calls notFound() behind Suspense", async () => {
      for (const { status, html } of await requestRepeatedly("/ensure-static/missing")) {
        expect(status).toBe(404);
        expect(html).not.toContain('<p id="slug">');
      }
    });
  });

  describe("a page that doesn't set ensureStatic", () => {
    it("streams its shell, so a notFound() behind Suspense keeps the shell's 200", async () => {
      const response = await fetch(`${baseUrl}/streamed/missing`);
      const html = await response.text();
      expect(response.status).toBe(200);
      expect(html).toContain('<h1 id="shell">Shell</h1>');
      expect(html).toContain('<p id="loading">Loading</p>');
    });
  });
});
