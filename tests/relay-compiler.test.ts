// `compiler.relay`: Next.js's Relay transform replaces every `graphql` tagged
// template with an import of the Relay compiler's generated artifact
// (`__generated__/<OperationName>.graphql.ts`), so relay-runtime's `graphql`
// tag, which throws by design, never runs.
//
// Ported from Next.js: test/e2e/relay-graphql-swc-single-project/relay-graphql-swc-single-project.test.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/relay-graphql-swc-single-project/relay-graphql-swc-single-project.test.ts
//
// relay-runtime is not installed in this repository. The fixture's
// `lib/graphql.js` stands in for its `graphql` tag and throws the same way
// when the transform did not run, and `lib/execute-query.js` stands in for
// the test's mock GraphQL endpoint.
import fs from "node:fs/promises";
import path from "node:path";
import mdx from "@mdx-js/rollup";
import type { ViteDevServer } from "vite-plus";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { buildPagesFixture, startFixtureServer } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/pages-relay-compiler");
// `params.cacheID` of queries/__generated__/pagesQuery.graphql.ts.
const ARTIFACT_CACHE_ID = "167b6de16340efeb876a7787c90e7cec";
const RUNTIME_TAG_ERROR = "graphql: Unexpected invocation at runtime";
// `params.cacheID` of the stand-in artifacts for the tag in the
// `transpilePackages` package (node_modules/relay-transpiled-lib) and the one
// in an MDX module (queries/mdxQuery.mdx).
const TRANSPILED_ARTIFACT_CACHE_ID = "relay-transpiled-lib-libQuery-artifact";
const MDX_ARTIFACT_CACHE_ID = "pages-relay-compiler-mdxQuery-artifact";

describe("compiler.relay (Pages Router)", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  it("should resolve index page correctly", async () => {
    const res = await fetch(`${baseUrl}/`);
    const html = await res.text();
    expect(html).not.toContain(RUNTIME_TAG_ERROR);
    expect(res.status).toBe(200);
    expect(html).toContain("Hello, World!");
  });

  it("dev: transforms a transpilePackages package and an MDX module", async () => {
    const res = await fetch(`${baseUrl}/sources`);
    const html = await res.text();
    expect(html).not.toContain(RUNTIME_TAG_ERROR);
    expect(res.status).toBe(200);
    expect(html).toContain('<li id="transpiled">libQuery</li>');
    expect(html).toContain('<li id="mdx">mdxQuery</li>');
  });

  it("dev: transforms a transpilePackages package in the client pre-bundle", async () => {
    // The browser loads the page module with its bare import rewritten to the
    // dependency optimizer's bundle, which Rolldown builds outside Vite's
    // plugin pipeline.
    const page = await (await fetch(`${baseUrl}/pages/sources.jsx`)).text();
    const depUrl = /["']([^"']*\/deps\/relay-transpiled-lib\.js[^"']*)["']/.exec(page)?.[1];
    expect(depUrl).toBeTruthy();
    const dep = await (await fetch(new URL(depUrl!, baseUrl))).text();
    expect(dep.includes(RUNTIME_TAG_ERROR)).toBe(false);
    expect(dep.includes(TRANSPILED_ARTIFACT_CACHE_ID)).toBe(true);
  });

  it("build: the server bundle imports the artifact instead of calling the tag", async () => {
    const entry = await buildPagesFixture(FIXTURE_DIR);
    try {
      const files = await fs.readdir(path.dirname(entry), { recursive: true });
      let bundle = "";
      for (const file of files) {
        if (!file.endsWith(".js")) continue;
        bundle += await fs.readFile(path.join(path.dirname(entry), file), "utf8");
      }
      // Booleans keep a failure from printing the whole bundle.
      expect(bundle.includes(ARTIFACT_CACHE_ID)).toBe(true);
      // With the tag replaced, the stand-in runtime tag is no longer referenced.
      expect(bundle.includes(RUNTIME_TAG_ERROR)).toBe(false);
      // So are the tags in the transpilePackages package and the MDX module.
      expect(bundle.includes(TRANSPILED_ARTIFACT_CACHE_ID)).toBe(true);
      expect(bundle.includes(MDX_ARTIFACT_CACHE_ID)).toBe(true);
    } finally {
      await fs.rm(path.dirname(path.dirname(entry)), { recursive: true, force: true });
    }
  }, 120_000);
});

describe("compiler.relay with an MDX plugin the app registers itself", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    // Registered as the MDX docs show for Vite, `{ enforce: "pre", ...mdx() }`,
    // after vinext(), so it compiles MDX after vinext's own `pre` plugins. The
    // Relay pass for MDX must still see its output, not the raw Markdown.
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, {
      appendPlugins: [{ enforce: "pre", ...mdx() }],
    }));
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  it("dev: transforms the tag in the compiled MDX module", async () => {
    const res = await fetch(`${baseUrl}/sources`);
    const html = await res.text();
    expect(html).not.toContain(RUNTIME_TAG_ERROR);
    expect(res.status).toBe(200);
    expect(html).toContain('<li id="mdx">mdxQuery</li>');
  });
});
