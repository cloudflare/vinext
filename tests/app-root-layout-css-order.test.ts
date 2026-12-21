import fs from "node:fs";
import path from "node:path";
import { createBuilder, type InlineConfig } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const FIXTURE_SOURCE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/app-root-layout-css-order",
);

/** The hrefs of a document's stylesheet links, in document order. */
function stylesheetHrefs(html: string): string[] {
  return [
    ...new Set(
      (html.match(/<link\b[^>]*\brel="stylesheet"[^>]*>/g) ?? []).map(
        (tag) => tag.match(/\bhref="([^"]+)"/)![1]!,
      ),
    ),
  ];
}

// Issue #5051: like Next.js, a document links the root layout's global CSS
// ahead of the CSS of the client components its layouts and page render, so
// component rules win specificity ties. The /about segment has an error.js
// boundary, as most apps do.
describe.each([
  ["vinext's client reference route grouping", {}],
  [
    "a user codeSplitting group in the client build",
    {
      environments: {
        client: {
          build: {
            rolldownOptions: {
              output: {
                codeSplitting: { groups: [{ name: "user-react-dom", test: /react-dom/ }] },
              },
            },
          },
        },
      },
    } satisfies InlineConfig,
  ],
] as const)("App Router root layout CSS order, built with %s", (_label, config) => {
  let baseUrl = "";
  let fixtureDir = "";
  let server: import("node:http").Server | undefined;

  beforeAll(async () => {
    fixtureDir = await createIsolatedFixture(FIXTURE_SOURCE_DIR, "vinext-root-layout-css-order-");
    fs.writeFileSync(path.join(fixtureDir, "package.json"), '{"private":true,"type":"module"}');
    const builder = await createBuilder({
      ...config,
      root: fixtureDir,
      configFile: false,
      plugins: [vinext({ appDir: fixtureDir })],
      logLevel: "silent",
    });
    await builder.buildApp();
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    ({ server } = await startProdServer({
      port: 0,
      outDir: path.join(fixtureDir, "dist"),
      noCompression: true,
    }));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  }, 120_000);

  afterAll(() => {
    server?.close();
    if (fixtureDir) removeIsolatedFixtureSync(fixtureDir);
  });

  // Client CSS file names are hash-only, so find files by content.
  const cssHref = (content: string): string => {
    const clientDir = path.join(fixtureDir, "dist", "client");
    const file = fs
      .readdirSync(clientDir, { recursive: true, encoding: "utf8" })
      .find(
        (name) =>
          name.endsWith(".css") &&
          fs.readFileSync(path.join(clientDir, name), "utf8").includes(content),
      );
    expect(file, `${content} missing from client output`).toBeDefined();
    return `/${file!.split(path.sep).join("/")}`;
  };

  for (const route of ["/", "/about"]) {
    it(`links the root layout's global CSS first on ${route}`, async () => {
      const globalHref = cssHref("--root-layout-css-global");
      const componentHrefs = [cssHref("--root-layout-css-navbar")];
      if (route === "/about") componentHrefs.push(cssHref("--root-layout-css-button"));
      for (const label of ["cold", "warm"]) {
        const response = await fetch(`${baseUrl}${route}`);
        expect(response.status, label).toBe(200);
        const html = await response.text();
        // The stylesheet that orders the precedences is gone from the document.
        expect(html, label).not.toContain("vinext-stylesheet-precedence");
        const hrefs = stylesheetHrefs(html);
        expect(hrefs, label).toContain(globalHref);
        for (const href of componentHrefs) {
          expect(hrefs, label).toContain(href);
          expect(
            hrefs.indexOf(globalHref),
            `${label}: global ${globalHref} should precede ${href} in ${hrefs.join(", ")}`,
          ).toBeLessThan(hrefs.indexOf(href));
        }
      }
    });
  }

  // The fixture's reactMaxHeadersLength leaves room for the anchor's
  // stylesheet preload and the root layout's alone.
  it("leaves the stylesheet that orders the precedences out of the early Link header", async () => {
    const response = await fetch(`${baseUrl}/slow`);
    expect(response.status).toBe(200);
    const link = response.headers.get("link") ?? "";
    expect(link).toContain(cssHref("--root-layout-css-global"));
    expect(link).not.toContain("vinext-stylesheet-precedence");
    expect(link.length).toBeLessThanOrEqual(200);
    expect(await response.text()).not.toContain("vinext-stylesheet-precedence");
  });

  // React leaves a hint out of the document once it lists it in the Link
  // header, so every hint the render makes is in one or the other. The page's
  // fifth preconnect doesn't fit the fixture's reactMaxHeadersLength.
  it("keeps every resource hint in the Link header or the document", async () => {
    const response = await fetch(`${baseUrl}/hints`);
    expect(response.status).toBe(200);
    const link = response.headers.get("link") ?? "";
    const html = await response.text();
    expect(link.length).toBeLessThanOrEqual(200);
    for (const n of [1, 2, 3, 4, 5]) {
      const origin = `https://hint-${n}.example.com`;
      const inHeader = link.includes(`<${origin}>; rel=preconnect`);
      const inDocument = html.includes(`<link rel="preconnect" href="${origin}"/>`);
      expect(inHeader || inDocument, `${origin} in ${link} or the document`).toBe(true);
    }
  });
});
