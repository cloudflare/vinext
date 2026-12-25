/**
 * A CSS Module imported only for its side effects (`import "./x.module.css";`,
 * directly or through a JS module that does), with no bindings, keeps its CSS
 * in a production build, and the page links it.
 *
 * Next.js keeps that CSS with both bundlers: webpack marks every CSS Module
 * rule `sideEffects: true`
 * (packages/next/src/build/webpack/config/blocks/css/index.ts, the
 * `regexCssModules` / `regexSassModules` rules), and `next build` with
 * Turbopack or webpack (Next 16.2.7) emitted the same rules for the Pages
 * Router and for App Router Server and Client Components.
 */
import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

/** The hrefs of a document's stylesheet links. */
function stylesheetHrefs(html: string): string[] {
  return Array.from(html.matchAll(/<link\b[^>]*>/gi), (match) => match[0])
    .filter((tag) => /\brel="stylesheet"/.test(tag))
    .map((tag) => tag.match(/\bhref="([^"]+)"/)?.[1])
    .filter((href): href is string => href !== undefined);
}

describe.each([
  {
    router: "Pages Router",
    fixture: "pages-css-module-side-effect",
    // Control: a CSS Module whose class name the page uses.
    used: "{margin-left:29px}",
    sideEffectOnly: {
      // `import "../styles/direct.module.css";` in the page.
      "the page": "{margin-right:41px}",
      // `import "../lib/chained";`, which does `import "../styles/chained.module.css";`.
      "a module the page imports": "{padding-top:43px}",
    },
  },
  {
    router: "App Router",
    fixture: "app-css-module-side-effect",
    used: "{margin-left:29px}",
    sideEffectOnly: {
      "a Server Component": "{margin-right:41px}",
      "a module a Server Component imports": "{padding-top:43px}",
      "a Client Component": "{margin-bottom:47px}",
      "a module a Client Component imports": "{padding-bottom:53px}",
    },
  },
])("$router production build with side-effect-only CSS Module imports", (fixture) => {
  let fixtureDir = "";
  let server: Server | undefined;
  let linkedCss = "";

  beforeAll(async () => {
    fixtureDir = await createIsolatedFixture(
      path.resolve(import.meta.dirname, "fixtures", fixture.fixture),
      `vinext-${fixture.fixture}-`,
    );
    fs.writeFileSync(path.join(fixtureDir, "package.json"), '{"private":true,"type":"module"}');
    const builder = await createBuilder({
      root: fixtureDir,
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
      logLevel: "silent",
    });
    await builder.buildApp();

    const outDir = path.join(fixtureDir, "dist");
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir,
      noCompression: true,
    }));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const response = await fetch(`http://127.0.0.1:${port}/`);
    expect(response.status).toBe(200);
    const hrefs = stylesheetHrefs(await response.text());
    linkedCss = hrefs
      .map((href) => fs.readFileSync(path.join(outDir, "client", href), "utf8"))
      .join("\n")
      .replace(/\s+/g, "");
  }, 120_000);

  afterAll(() => {
    server?.close();
    if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
  });

  it("links the CSS of a CSS Module whose class name is used", () => {
    expect(linkedCss).toContain(fixture.used);
  });

  for (const [importer, rule] of Object.entries(fixture.sideEffectOnly)) {
    it(`links the CSS of a CSS Module imported for side effects by ${importer}`, () => {
      expect(linkedCss).toContain(rule);
    });
  }
});
