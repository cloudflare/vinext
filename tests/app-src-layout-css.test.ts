/**
 * #1128: global CSS that `src/app/layout.tsx` imports through a `#/` path
 * alias (`import "#/app/globals.css"`) is linked from the App Router dev HTML.
 * The report said only moving the import into each page made it load.
 */
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-src-layout-css");

describe("global CSS imported from src/app/layout (#1128)", () => {
  it("links the layout's stylesheet in dev HTML", async () => {
    // appDir: null lets vinext find src/app from the project root.
    const { server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { appDir: null });
    try {
      const html = await (await fetch(`${baseUrl}/`)).text();
      expect(html).toContain("styled by the layout");
      const hrefs = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]*href="([^"]+)"/g)].map(
        (match) => match[1].replaceAll("&amp;", "&"),
      );
      expect(hrefs.length).toBeGreaterThan(0);
      const stylesheets = await Promise.all(
        hrefs.map(async (href) => (await fetch(new URL(href, baseUrl))).text()),
      );
      expect(stylesheets.join("\n")).toContain("src-layout-global");
    } finally {
      await server.close();
    }
  }, 60_000);
});
