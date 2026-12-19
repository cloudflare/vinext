/**
 * A project Babel config runs over the app's own files before Vite's
 * transforms, as in Next.js.
 *
 * Ported from Next.js: test/e2e/babel/index.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/babel/index.test.ts
 *
 * Next.js 16 picks up a root `.babelrc`/`babel.config.*` automatically, with
 * both bundlers. Turbopack runs it in "standalone" mode beside SWC
 * (crates/next-core/src/next_shared/webpack_rules/babel.rs), and
 * `experimental.turbopackUseBuiltinBabel: false` turns that off. The fixture's
 * `.babelrc` lists a local stand-in for `@babel/preset-flow`, which the
 * workspace doesn't install.
 */
import fs from "node:fs";
import path from "node:path";
import type { ResolvedConfig } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { checkConventions } from "../packages/vinext/src/check.js";
import { createBabelConfigPlugin } from "../packages/vinext/src/plugins/babel.js";
import { buildPagesFixture, fetchHtml, startFixtureServer } from "./helpers.js";

const FIXTURE = path.resolve(import.meta.dirname, "fixtures/pages-babel-flow");
const OPTIONS_FIXTURE = path.resolve(import.meta.dirname, "fixtures/babel-config-options");
const buildDirs: string[] = [];

afterAll(() => {
  for (const dir of buildDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("project Babel config", () => {
  it("compiles a page with flowtype in dev", async () => {
    const { server, baseUrl } = await startFixtureServer(FIXTURE);
    try {
      const { res, html } = await fetchHtml(baseUrl, "/");
      expect(res.status).toBe(200);
      expect(html).toContain('<div id="text">Test Babel</div>');

      // The client environment gets the same Babel pass.
      const client = await server.environments.client.transformRequest("/lib/mycomponent.js");
      expect(client?.code).toContain("Test Babel");
      expect(client?.code).not.toMatch(/\btype Props\b/);

      // A Flow-typed dependency in transpilePackages renders through SSR...
      const transpiled = await fetchHtml(baseUrl, "/transpiled");
      expect(transpiled.res.status).toBe(200);
      expect(transpiled.html).toContain('<div id="text">Transpiled Babel</div>');

      // ...and is prebundled for the browser with the same Babel pass.
      const optimizer = server.environments.client.depsOptimizer!;
      await optimizer.scanProcessing;
      await optimizer.metadata.optimized["flow-typed-lib"]?.processing;
      const dep = optimizer.metadata.optimized["flow-typed-lib"];
      expect(dep).toBeDefined();
      const prebundled = fs.readFileSync(dep!.file, "utf-8");
      expect(prebundled).toContain("Transpiled Babel");
      expect(prebundled).not.toMatch(/\btype Greeting\b/);
    } finally {
      await server.close();
    }
  }, 60_000);

  it("compiles a page with flowtype in a production build", async () => {
    const entryPath = await buildPagesFixture(FIXTURE);
    buildDirs.push(path.dirname(path.dirname(entryPath)));
    const entry = fs.readFileSync(entryPath, "utf-8");
    expect(entry).toContain("Test Babel");
    expect(entry).not.toMatch(/\btype Props\b/);
    expect(entry).toContain("Transpiled Babel");
    expect(entry).not.toMatch(/\btype Greeting\b/);
  }, 120_000);

  it("ignores the Babel config when experimental.turbopackUseBuiltinBabel is false", async () => {
    await expect(
      buildPagesFixture(FIXTURE, { experimental: { turbopackUseBuiltinBabel: false } }),
    ).rejects.toThrow(/Flow is not supported/);
  }, 120_000);

  it("passes Babel only the config's plugins, presets, env and target, with the caller's target", async () => {
    // As Next's standalone loader, `.babelrc`'s `ignore`/`only` aren't
    // forwarded, and `caller.target` is `web` in the browser, `node` on the server.
    const plugin = createBabelConfigPlugin({
      getNextConfig: () => ({ turbopackUseBuiltinBabel: true, turbopackTranspilePackages: [] }),
    });
    const configResolved = plugin.configResolved as (config: ResolvedConfig) => void;
    configResolved({
      root: OPTIONS_FIXTURE,
      command: "serve",
      logger: { info() {} },
    } as unknown as ResolvedConfig);
    const transform = plugin.transform as {
      handler: (this: unknown, code: string, id: string) => Promise<{ code: string } | null>;
    };
    const file = path.join(OPTIONS_FIXTURE, "src/target.js");
    const code = fs.readFileSync(file, "utf-8");
    const transformIn = (name: string, consumer: string) =>
      transform.handler.call(
        { addWatchFile() {}, environment: { name, config: { consumer } } },
        code,
        file,
      );

    expect((await transformIn("client", "client"))?.code).toContain('const target = "web"');
    expect((await transformIn("ssr", "server"))?.code).toContain('const target = "node"');
  });

  it("asks for @babel/core when a Babel config is found without it", () => {
    const plugin = createBabelConfigPlugin({
      getNextConfig: () => ({ turbopackUseBuiltinBabel: true, turbopackTranspilePackages: [] }),
      resolveBabelCore: () => null,
    });
    const configResolved = plugin.configResolved as (config: ResolvedConfig) => void;
    expect(() => configResolved({ root: FIXTURE } as ResolvedConfig)).toThrow(
      /Found a Babel config at \.babelrc, but @babel\/core is not installed\.[\s\S]*add -D @babel\/core[\s\S]*experimental\.turbopackUseBuiltinBabel: false/,
    );
  });

  it("is reported by vinext check", () => {
    expect(checkConventions(FIXTURE)).toContainEqual(
      expect.objectContaining({ name: "Babel config (.babelrc)", status: "supported" }),
    );
  });

  it("doesn't need @babel/core when the Babel config is turned off", () => {
    const plugin = createBabelConfigPlugin({
      getNextConfig: () => ({ turbopackUseBuiltinBabel: false, turbopackTranspilePackages: [] }),
      resolveBabelCore: () => null,
    });
    const configResolved = plugin.configResolved as (config: ResolvedConfig) => void;
    expect(() => configResolved({ root: FIXTURE } as ResolvedConfig)).not.toThrow();
  });
});
