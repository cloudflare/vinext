/**
 * An app whose server code uses a native addon loaded through `bindings` (the
 * way `sqlite3` loads its binary) must build, prerender and serve on Node, as
 * it does in Next.js.
 *
 * Ported from Next.js: test/e2e/prerender-native-module.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/prerender-native-module.test.ts
 *
 * `bindings` finds the binary relative to the package that calls it, so it
 * only works when the addon runs from its installed location in node_modules
 * (Next.js externalizes Pages Router dependencies with webpack, and Turbopack
 * resolves `bindings` itself in both routers). The fixture's stand-in packages
 * live in `fixtures/prerender-native-module/node_modules`, shared by its
 * Pages Router and App Router apps; the "binary" is a JSON stub.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createBuilder } from "vite-plus";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/prerender-native-module");

const expectedUsers = [
  { id: 1, first_name: "john", last_name: "deux" },
  { id: 2, first_name: "zeit", last_name: "geist" },
];

function readProps(html: string): unknown {
  const match = html.match(/<p id="props">([^<]*)<\/p>/);
  if (!match) throw new Error(`no #props in ${html.slice(0, 500)}`);
  return JSON.parse(match[1].replaceAll("&quot;", '"'));
}

describe.each([
  { router: "Pages Router", app: "pages-router" },
  { router: "App Router", app: "app-router" },
])("prerender native module ($router, Node)", ({ app }) => {
  const root = path.join(FIXTURE_DIR, app);
  const distDir = path.join(root, "dist");
  const prerenderedDir = path.join(distDir, "server", "prerendered-routes");
  let prerenderError: unknown;

  beforeAll(async () => {
    await fs.rm(distDir, { recursive: true, force: true });
    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [vinext({ appDir: root })],
    });
    await builder.buildApp();
    // The prerender step `vinext build` runs after the Vite build.
    const { runPrerender } = await import("../packages/vinext/src/build/run-prerender.js");
    const cwd = process.cwd();
    // The blog page reads users.json from process.cwd(), as in Next.js.
    process.chdir(root);
    try {
      await runPrerender({ root, concurrency: 1 });
    } catch (error) {
      prerenderError = error;
    } finally {
      process.chdir(cwd);
    }
  }, 120_000);

  afterAll(async () => {
    await fs.rm(distDir, { recursive: true, force: true });
    await fs.rm(path.join(root, ".next"), { recursive: true, force: true });
    await fs.rm(path.join(root, "next-env.d.ts"), { force: true });
  });

  it("prerenders without failing to locate the addon's binary", () => {
    expect(prerenderError).toBeUndefined();
  });

  it("should render index correctly", async () => {
    const html = await fs.readFile(path.join(prerenderedDir, "index.html"), "utf-8");
    expect(html).toContain('<p id="index">index page</p>');
    expect(readProps(html)).toEqual({ index: true });
  });

  it.each(["first", "second"])("should render /blog/%s correctly", async (slug) => {
    const html = await fs.readFile(path.join(prerenderedDir, "blog", `${slug}.html`), "utf-8");
    expect(html).toContain('<p id="blog">blog page</p>');
    expect(readProps(html)).toEqual({
      params: { slug },
      blog: true,
      contextAware: true,
      users: expectedUsers,
    });
  });
});
