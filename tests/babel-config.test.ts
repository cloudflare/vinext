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
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { toSlash } from "pathslash";
import { createServer, resolveConfig, type ResolvedConfig } from "vite";
import { afterAll, describe, expect, it, vi } from "vite-plus/test";
import { checkConventions } from "../packages/vinext/src/check.js";
import { createBabelConfigPlugin } from "../packages/vinext/src/plugins/babel.js";
import vinext from "../packages/vinext/src/index.js";
import { buildAppFixture, buildPagesFixture, fetchHtml, startFixtureServer } from "./helpers.js";

const FIXTURE = path.resolve(import.meta.dirname, "fixtures/pages-babel-flow");
const OPTIONS_FIXTURE = path.resolve(import.meta.dirname, "fixtures/babel-config-options");
const ROOT_IGNORE_FIXTURE = path.resolve(import.meta.dirname, "fixtures/babel-config-root-ignore");
const MJS_FIXTURE = path.resolve(import.meta.dirname, "fixtures/babel-config-mjs");
const CJS_FIXTURE = path.resolve(import.meta.dirname, "fixtures/babel-config-cjs");
const FALSY_PRESETS_FIXTURE = path.resolve(
  import.meta.dirname,
  "fixtures/babel-config-falsy-presets",
);
const FLOW_ROUTE_FIXTURE = path.resolve(import.meta.dirname, "fixtures/pages-babel-flow-route");
const ROOT_ESM_FIXTURE = path.resolve(import.meta.dirname, "fixtures/babel-config-root-esm");
const FALLBACK_FIXTURE = path.resolve(import.meta.dirname, "fixtures/babel-config-fallback");
const APP_SEGMENT_CONFIG_COMPILED_FIXTURE = path.resolve(
  import.meta.dirname,
  "fixtures/app-babel-segment-config-compiled",
);
const APP_SEGMENT_CONFIG_COMPILED_LINKED_FIXTURE = path.resolve(
  import.meta.dirname,
  "fixtures/app-babel-segment-config-compiled-linked",
);
const APP_FLOW_WORKER_FIXTURE = path.resolve(import.meta.dirname, "fixtures/app-babel-flow-worker");
const APP_FLOW_PRIVATE_FIXTURE = path.resolve(
  import.meta.dirname,
  "fixtures/app-babel-flow-private",
);
const APP_SEGMENT_CONFIG_FIXTURE = path.resolve(
  import.meta.dirname,
  "fixtures/app-babel-segment-config",
);
const LINKED_FLOW_FILE_FIXTURE = path.resolve(
  import.meta.dirname,
  "fixtures/pages-babel-flow-linked-file",
);
const LINKED_FLOW_ROUTE_FIXTURE = path.resolve(
  import.meta.dirname,
  "fixtures/pages-babel-flow-linked-route",
);
const LINKED_FLOW_MIDDLEWARE_FIXTURE = path.resolve(
  import.meta.dirname,
  "fixtures/pages-babel-flow-linked-middleware",
);
const buildDirs: string[] = [];

afterAll(() => {
  for (const dir of buildDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("project Babel config", () => {
  it("compiles a page with flowtype in dev", async () => {
    const { server, baseUrl } = await startFixtureServer(FIXTURE, {
      // A linked package is prebundled only when it's listed.
      prependPlugins: [
        {
          name: "test:include-linked-package",
          config: () => ({ optimizeDeps: { include: ["flow-linked-lib"] } }),
        },
      ],
    });
    try {
      const { res, html } = await fetchHtml(baseUrl, "/");
      expect(res.status).toBe(200);
      expect(html).toContain('<div id="text">Test Babel</div>');

      // The client environment gets the same Babel pass.
      const client = await server.environments.client.transformRequest("/lib/mycomponent.js");
      expect(client?.code).toContain("Test Babel");
      expect(client?.code).not.toMatch(/\btype Props\b/);

      // A Flow-typed dependency in transpilePackages renders through SSR...
      // An API route isn't read for its exports, so Babel compiles its Flow.
      const api = await fetch(`${baseUrl}/api/flow`);
      expect(api.status).toBe(200);
      expect(await api.json()).toEqual({ ok: true });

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

      // A linked one too, though its real path is outside node_modules.
      await optimizer.metadata.optimized["flow-linked-lib"]?.processing;
      const linked = optimizer.metadata.optimized["flow-linked-lib"];
      expect(linked).toBeDefined();
      const linkedPrebundle = fs.readFileSync(linked!.file, "utf-8");
      expect(linkedPrebundle).toContain("Linked Babel");
      expect(linkedPrebundle).not.toMatch(/\btype Greeting\b/);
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

  it("stops the build when a page uses syntax only the Babel config can parse", async () => {
    // vinext reads `getServerSideProps` from the page's source before Babel
    // runs. A page it can't parse must not build as a static page.
    await expect(buildPagesFixture(FLOW_ROUTE_FIXTURE)).rejects.toThrow(
      /Can't read the exports of pages\/index\.js: it uses syntax that only your Babel config can parse/,
    );
  }, 120_000);

  it("stops the build for such a page in a symlinked pages directory", async () => {
    // pages/ links to real-pages/, and Rolldown transforms the real path.
    await expect(buildPagesFixture(LINKED_FLOW_ROUTE_FIXTURE)).rejects.toThrow(
      /Can't read the exports of real-pages\/index\.js: it uses syntax that only your Babel config can parse/,
    );
  }, 120_000);

  it("stops the build for such a page linked in from outside pages/", async () => {
    // pages/index.js links to real/index.js, and Rolldown transforms the real path.
    await expect(buildPagesFixture(LINKED_FLOW_FILE_FIXTURE)).rejects.toThrow(
      /Can't read the exports of real\/index\.js: it uses syntax that only your Babel config can parse/,
    );
  }, 120_000);

  /**
   * Starts a dev server on a fixture, checks that the transform of the file
   * `link` points at stops with the route-file error, then retargets `link`
   * to `retarget` and waits for the watcher to report it, as it does (a
   * `change` or an `add`), before the new target's transform is checked too.
   * The link is restored afterwards.
   */
  async function expectRetargetedLinkChecked(
    fixture: string,
    link: string,
    retarget: string,
  ): Promise<void> {
    const linkPath = path.join(fixture, link);
    const original = fs.readlinkSync(linkPath);
    const { server } = await startFixtureServer(fixture);
    try {
      const ssr = server.environments.ssr;
      const target = toSlash(path.join(path.dirname(link), original));
      const retargeted = toSlash(path.join(path.dirname(link), retarget));
      const routeFileError = (file: string) => `Can't read the exports of ${file}:`;
      await expect(ssr.transformRequest(`/${target}`)).rejects.toThrow(routeFileError(target));
      // The watcher scans the project after the server starts: a link
      // replaced before its directory is scanned reports no event.
      await vi.waitFor(
        () => {
          const watched = server.watcher.getWatched()[path.dirname(linkPath)] ?? [];
          expect(watched).toContain(path.basename(linkPath));
        },
        { timeout: 10_000, interval: 50 },
      );
      const reported = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no watcher event for ${link}`)), 10_000);
        const onEvent = (file: string) => {
          if (toSlash(file) !== toSlash(linkPath)) return;
          clearTimeout(timer);
          resolve();
        };
        server.watcher.on("add", onEvent);
        server.watcher.on("change", onEvent);
      });
      fs.unlinkSync(linkPath);
      fs.symlinkSync(retarget, linkPath);
      await reported;
      await expect(ssr.transformRequest(`/${retargeted}`)).rejects.toThrow(
        routeFileError(retargeted),
      );
    } finally {
      await server.close();
      fs.rmSync(linkPath, { force: true });
      fs.symlinkSync(original, linkPath);
    }
  }

  it("checks the route a page symlink links to after it is retargeted in dev", async () => {
    // pages/index.js links to real/index.js. Retargeted to real/retargeted.js,
    // it is that file Vite transforms, and vinext reads the exports of.
    await expectRetargetedLinkChecked(
      LINKED_FLOW_FILE_FIXTURE,
      "pages/index.js",
      "../real/retargeted.js",
    );
  }, 60_000);

  it("checks the middleware a symlink links to after it is retargeted in dev", async () => {
    await expectRetargetedLinkChecked(
      LINKED_FLOW_MIDDLEWARE_FIXTURE,
      "middleware.js",
      "real/retargeted.js",
    );
  }, 60_000);

  /**
   * A copy of a fixture in a temporary directory beside a link to
   * babel-config-options, whose preset the configs list, so a test can delete
   * a config file. Returns a transform of the copy's src/target.js after
   * `configResolved` of a build, and the copy's root.
   */
  function watchedBuildCopy(fixture: string) {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-babel-watch-"));
    buildDirs.push(parent);
    const root = path.join(parent, path.basename(fixture));
    fs.cpSync(fixture, root, { recursive: true });
    if (fixture !== OPTIONS_FIXTURE) {
      fs.symlinkSync(OPTIONS_FIXTURE, path.join(parent, path.basename(OPTIONS_FIXTURE)), "dir");
    }
    const plugin = createBabelConfigPlugin({
      getNextConfig: () => ({ turbopackUseBuiltinBabel: true, turbopackTranspilePackages: [] }),
      // The copy has no node_modules: use the workspace's @babel/core.
      resolveBabelCore: () => createRequire(import.meta.url).resolve("@babel/core"),
    });
    (plugin.configResolved as (config: ResolvedConfig) => void)({
      root,
      command: "build",
      logger: { info() {} },
    } as unknown as ResolvedConfig);
    const transform = plugin.transform as {
      handler: (this: unknown, code: string, id: string) => Promise<{ code: string } | null>;
    };
    const file = path.join(root, "src/target.js");
    const run = () =>
      transform.handler.call(
        { addWatchFile() {}, environment: { name: "client", config: { consumer: "client" } } },
        fs.readFileSync(file, "utf-8"),
        file,
      );
    const deleteConfig = (name: string) => {
      fs.rmSync(path.join(root, name));
      (plugin.watchChange as (id: string, change: { event: string }) => void)(
        path.join(root, name),
        { event: "delete" },
      );
    };
    // An edit that keeps the file's mtime, as a coarse-resolution filesystem
    // or a timestamp-preserving write leaves it. The mtime is pinned to a
    // whole second first, so restoring it is exact.
    const pinnedTime = new Date("2024-01-01T00:00:00Z");
    for (const name of fs.readdirSync(root)) {
      fs.utimesSync(path.join(root, name), pinnedTime, pinnedTime);
    }
    const editConfig = (name: string, content: string) => {
      const configPath = path.join(root, name);
      fs.writeFileSync(configPath, content);
      fs.utimesSync(configPath, pinnedTime, pinnedTime);
      (plugin.watchChange as (id: string, change: { event: string }) => void)(configPath, {
        event: "update",
      });
    };
    return { run, deleteConfig, editConfig };
  }

  it("stops applying a config that build --watch sees deleted", async () => {
    const { run, deleteConfig } = watchedBuildCopy(OPTIONS_FIXTURE);
    expect((await run())?.code).toContain('const target = "web"');
    deleteConfig(".babelrc");
    expect(await run()).toBeNull();
  });

  it("applies an edited config that build --watch sees, whatever its mtime", async () => {
    const { run, editConfig } = watchedBuildCopy(OPTIONS_FIXTURE);
    expect((await run())?.code).toContain('const target = "web"');
    editConfig(".babelrc", '{ "presets": [] }');
    const edited = await run();
    expect(edited?.code).toContain("export const target = __BABEL_TARGET__");
  });

  it("loads the Babel options synchronously, as Next's loader does", async () => {
    // .babelrc is the config Next picks, and Babel's own root lookup finds
    // babel.config.mjs beside it. Next's getFreshConfig calls the synchronous
    // loadOptions, which can't load a config with top-level await.
    const plugin = createBabelConfigPlugin({
      getNextConfig: () => ({ turbopackUseBuiltinBabel: true, turbopackTranspilePackages: [] }),
    });
    (plugin.configResolved as (config: ResolvedConfig) => void)({
      root: ROOT_ESM_FIXTURE,
      command: "build",
      logger: { info() {} },
    } as unknown as ResolvedConfig);
    const transform = plugin.transform as {
      handler: (this: unknown, code: string, id: string) => Promise<{ code: string } | null>;
    };
    const file = path.join(ROOT_ESM_FIXTURE, "src/target.js");
    await expect(
      transform.handler.call(
        { addWatchFile() {}, environment: { name: "client", config: { consumer: "client" } } },
        fs.readFileSync(file, "utf-8"),
        file,
      ),
    ).rejects.toThrow(/top-level await, which is only supported when running Babel asynchronously/);
  });

  it("applies the next config in Turbopack's order when build --watch sees one deleted", async () => {
    // With .babelrc gone, babel.config.json is the config Next would pick.
    const { run, deleteConfig } = watchedBuildCopy(FALLBACK_FIXTURE);
    expect((await run())?.code).toContain('const target = "web"');
    deleteConfig(".babelrc");
    expect((await run())?.code).toContain('const target = "web"');
    deleteConfig("babel.config.json");
    expect(await run()).toBeNull();
  });

  it("recompiles transformed modules when dev sees the config edited", async () => {
    // A copy, so the test can edit the config: its preset is a file beside it.
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-babel-dev-edit-"));
    buildDirs.push(parent);
    const root = path.join(parent, "app");
    fs.cpSync(OPTIONS_FIXTURE, root, { recursive: true });
    const server = await createServer({
      root,
      cacheDir: path.join(parent, "cache"),
      configFile: false,
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
      plugins: [
        createBabelConfigPlugin({
          getNextConfig: () => ({ turbopackUseBuiltinBabel: true, turbopackTranspilePackages: [] }),
          // The copy has no node_modules: use the workspace's @babel/core.
          resolveBabelCore: () => createRequire(import.meta.url).resolve("@babel/core"),
        }),
      ],
      server: { middlewareMode: true, ws: false },
    });
    try {
      const configPath = path.join(root, ".babelrc");
      const targets = { client: "web", ssr: "node" } as const;
      for (const [name, target] of Object.entries(targets)) {
        const env = server.environments[name];
        expect((await env.transformRequest("/src/target.js"))?.code).toContain(
          `const target = "${target}"`,
        );
        // Vite records the config, a watch file of the transform, as an
        // import of the module, so a change to it invalidates the module.
        const configModules = [...(env.moduleGraph.getModulesByFile(toSlash(configPath)) ?? [])];
        expect(configModules.flatMap((mod) => [...mod.importers].map((i) => i.url))).toContain(
          "/src/target.js",
        );
      }

      const changed = new Promise<void>((resolve) => {
        const onChange = (file: string) => {
          if (path.resolve(file) !== configPath) return;
          server.watcher.off("change", onChange);
          resolve();
        };
        server.watcher.on("change", onChange);
      });
      fs.writeFileSync(configPath, '{ "presets": [] }');
      await changed;

      for (const name of Object.keys(targets)) {
        const env = server.environments[name];
        const mod = env.moduleGraph.getModuleById(toSlash(path.join(root, "src/target.js")));
        await expect.poll(() => mod?.transformResult ?? null).toBeNull();
        // The next request compiles the module with the edited config.
        const edited = await env.transformRequest("/src/target.js");
        expect(edited?.code).toContain("__BABEL_TARGET__");
      }
    } finally {
      await server.close();
    }
  }, 60_000);

  it("leaves ?raw, ?url and worker imports to Vite", async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-babel-raw-"));
    buildDirs.push(cacheDir);
    const server = await createServer({
      root: OPTIONS_FIXTURE,
      cacheDir,
      configFile: false,
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
      plugins: [
        createBabelConfigPlugin({
          getNextConfig: () => ({
            turbopackUseBuiltinBabel: true,
            turbopackTranspilePackages: [],
          }),
        }),
      ],
      server: { middlewareMode: true, ws: false },
    });
    try {
      const client = server.environments.client;
      // The module itself gets the config...
      expect((await client.transformRequest("/src/target.js"))?.code).toContain(
        'const target = "web"',
      );
      // ...but ?raw stays the file's own text.
      const raw = await client.transformRequest("/src/target.js?raw");
      expect(raw?.code).toContain("__BABEL_TARGET__");
      // Only the bare flags are special, as Vite's asset and worker plugins
      // read them: `?raw=false` and `?worker=1` load the module itself.
      for (const query of ["?raw=false", "?url=1", "?worker=1"]) {
        expect((await client.transformRequest(`/src/target.js${query}`))?.code).toContain(
          'const target = "web"',
        );
      }
      // A query value ending in a script extension doesn't make a stylesheet a
      // script: the extension is the pathname's, before the query.
      const css = await client.transformRequest("/src/style.css?tag=.js");
      expect(css?.code).toContain("rebeccapurple");
    } finally {
      await server.close();
    }
  });

  it("leaves declaration files alone, as Next's loader does", async () => {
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
    const result = await transform.handler.call(
      { addWatchFile() {}, environment: { name: "client", config: { consumer: "client" } } },
      "export declare const target: typeof __BABEL_TARGET__;",
      path.join(OPTIONS_FIXTURE, "src/types.d.ts"),
    );
    expect(result).toBeNull();
  });

  it("leaves prebundled dependencies to the optimizer's Babel pass", async () => {
    // With a cacheDir outside node_modules, a prebundle isn't foreign code.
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
    const prebundle = path.join(OPTIONS_FIXTURE, ".vite/deps/dep.js");
    const result = await transform.handler.call(
      {
        addWatchFile() {},
        environment: {
          name: "client",
          config: { consumer: "client" },
          depsOptimizer: { isOptimizedDepFile: (id: string) => id === prebundle },
        },
      },
      "export const target = __BABEL_TARGET__;",
      prebundle,
    );
    expect(result).toBeNull();
  });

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

  it("treats a falsy presets value as absent", async () => {
    // Next's loader forwards `presets` only when it's truthy (get-config.ts
    // `getFreshConfig`, `if (customConfig?.presets)`), so `presets: false`
    // doesn't reach Babel, which would reject it.
    const plugin = createBabelConfigPlugin({
      getNextConfig: () => ({ turbopackUseBuiltinBabel: true, turbopackTranspilePackages: [] }),
    });
    const configResolved = plugin.configResolved as (config: ResolvedConfig) => void;
    configResolved({
      root: FALSY_PRESETS_FIXTURE,
      command: "serve",
      logger: { info() {} },
    } as unknown as ResolvedConfig);
    const transform = plugin.transform as {
      handler: (this: unknown, code: string, id: string) => Promise<{ code: string } | null>;
    };
    const file = path.join(FALSY_PRESETS_FIXTURE, "src/target.js");
    const result = await transform.handler.call(
      { addWatchFile() {}, environment: { name: "client", config: { consumer: "client" } } },
      fs.readFileSync(file, "utf-8"),
      file,
    );
    expect(result?.code).toContain('const target = "web"');
  });

  it("resolves a root babel.config.* against Next's placeholder file name", async () => {
    // Next's loader resolves the config once against `basename.<ext>`
    // (get-config.ts `getFreshConfig`), so a root config's `ignore: ["./src/**"]`
    // doesn't leave out a file under src/.
    const plugin = createBabelConfigPlugin({
      getNextConfig: () => ({ turbopackUseBuiltinBabel: true, turbopackTranspilePackages: [] }),
    });
    const configResolved = plugin.configResolved as (config: ResolvedConfig) => void;
    configResolved({
      root: ROOT_IGNORE_FIXTURE,
      command: "serve",
      logger: { info() {} },
    } as unknown as ResolvedConfig);
    const transform = plugin.transform as {
      handler: (this: unknown, code: string, id: string) => Promise<{ code: string } | null>;
    };
    const file = path.join(ROOT_IGNORE_FIXTURE, "src/target.js");
    const result = await transform.handler.call(
      { addWatchFile() {}, environment: { name: "client", config: { consumer: "client" } } },
      fs.readFileSync(file, "utf-8"),
      file,
    );
    expect(result?.code).toContain('const target = "web"');
  });

  it("sets up the optimizer pass from the final root and environment consumer", async () => {
    // A later plugin moves the root to the app with the Babel config, and
    // turns a custom environment into a client one.
    const config = await resolveConfig(
      {
        root: os.tmpdir(),
        configFile: false,
        logLevel: "silent",
        environments: { custom: {} },
        plugins: [
          createBabelConfigPlugin({
            getNextConfig: () => ({
              turbopackUseBuiltinBabel: true,
              turbopackTranspilePackages: [],
            }),
          }),
          {
            name: "test:later-config",
            config: () => ({ root: OPTIONS_FIXTURE }),
            configEnvironment: (name) => (name === "custom" ? { consumer: "client" } : undefined),
          },
        ],
      },
      "serve",
    );
    const plugins = config.environments.custom!.optimizeDeps.rolldownOptions?.plugins as {
      name: string;
      transform: { handler: (code: string, id: string) => Promise<{ code: string } | null> };
    }[];
    const pass = plugins.find((plugin) => plugin.name.startsWith("vinext:babel-optimize-deps:"));
    expect(pass).toBeDefined();
    const file = path.join(OPTIONS_FIXTURE, "src/target.js");
    const result = await pass!.transform.handler(fs.readFileSync(file, "utf-8"), file);
    expect(result?.code).toContain('const target = "web"');
  });

  it("names the optimizer pass after the Babel config's content and transpilePackages", () => {
    // Vite hashes only optimizer plugin names into its prebundle cache key.
    const optimizerPluginName = (root: string, transpilePackages: string[] = []) => {
      const plugin = createBabelConfigPlugin({
        getNextConfig: () => ({
          turbopackUseBuiltinBabel: true,
          turbopackTranspilePackages: transpilePackages,
        }),
      });
      (plugin.config as { handler: (config: { root: string }) => void }).handler({ root });
      const config: {
        consumer: string;
        optimizeDeps?: { rolldownOptions?: { plugins?: unknown } };
      } = { consumer: "client" };
      (plugin.configEnvironment as { handler: (name: string, config: unknown) => void }).handler(
        "client",
        config,
      );
      const plugins = config.optimizeDeps?.rolldownOptions?.plugins as { name: string }[];
      return plugins[0]!.name;
    };

    const name = optimizerPluginName(FIXTURE);
    expect(name).toMatch(/^vinext:babel-optimize-deps:[0-9a-f]+$/);
    expect(optimizerPluginName(FIXTURE)).toBe(name);
    expect(optimizerPluginName(OPTIONS_FIXTURE)).not.toBe(name);
    expect(optimizerPluginName(FIXTURE, ["flow-typed-lib"])).not.toBe(name);
    expect(optimizerPluginName(FIXTURE, ["b", "a"])).toBe(optimizerPluginName(FIXTURE, ["a", "b"]));
    // Babel picks a config's `env` block by BABEL_ENV, which Vite's own
    // optimizer hash leaves out.
    const babelEnv = process.env.BABEL_ENV;
    try {
      process.env.BABEL_ENV = "vinext-test-env";
      expect(optimizerPluginName(FIXTURE)).not.toBe(name);
    } finally {
      if (babelEnv === undefined) delete process.env.BABEL_ENV;
      else process.env.BABEL_ENV = babelEnv;
    }
  });

  it("runs the optimizer pass ahead of the configured optimizer plugins", () => {
    // As `enforce: "pre"` does in Vite's pipeline, so no other optimizer
    // transform sees the Babel-only syntax.
    const plugin = createBabelConfigPlugin({
      getNextConfig: () => ({ turbopackUseBuiltinBabel: true, turbopackTranspilePackages: [] }),
    });
    (plugin.config as { handler: (config: { root: string }) => void }).handler({ root: FIXTURE });
    const configured = { name: "test:configured-optimizer-plugin" };
    const config = {
      consumer: "client",
      optimizeDeps: { rolldownOptions: { plugins: [configured] as unknown } },
    };
    (plugin.configEnvironment as { handler: (name: string, config: unknown) => void }).handler(
      "client",
      config,
    );
    const plugins = config.optimizeDeps.rolldownOptions.plugins as {
      name: string;
      transform?: { order?: string };
    }[];
    expect(plugins).toHaveLength(2);
    expect(plugins[0]!.name).toMatch(/^vinext:babel-optimize-deps:/);
    expect(plugins[0]!.transform?.order).toBe("pre");
    expect(plugins[1]).toBe(configured);
  });

  it("checks route segment configs on the source, before Babel", async () => {
    // Next reads `prefetch` from the file on disk (getAppPageStaticInfo), so a
    // Babel plugin that makes its value valid doesn't hide the invalid one.
    await expect(buildAppFixture(APP_SEGMENT_CONFIG_FIXTURE)).rejects.toThrow(
      /Invalid prefetch value "not-a-prefetch-value" on "\/"/,
    );
  }, 120_000);

  it("checks route segment configs on the module Babel compiled too, in a build", async () => {
    // Next's build parses each route's loaded modules (collectSegments), after
    // its loaders ran: a Babel plugin that makes a valid value invalid fails it.
    await expect(
      buildAppFixture(APP_SEGMENT_CONFIG_COMPILED_FIXTURE, { cacheComponents: true }),
    ).rejects.toThrow(/Invalid prefetch value "not-a-prefetch-value" on "\/"/);
  }, 120_000);

  it("checks the compiled segment config of a route file linked from outside app/", async () => {
    // app/page.tsx is a symlink to real/page.tsx: route discovery finds it, so
    // its compiled module is checked like any other route's.
    await expect(
      buildAppFixture(APP_SEGMENT_CONFIG_COMPILED_LINKED_FIXTURE, { cacheComponents: true }),
    ).rejects.toThrow(/Invalid prefetch value "not-a-prefetch-value" on "\/"/);
  }, 120_000);

  it("checks the compiled segment config after a later post transform", async () => {
    // The value Next reads is the final loaded module's: a user `enforce:
    // "post"` plugin registered after vinext() changes it before the check.
    await expect(
      buildAppFixture(APP_SEGMENT_CONFIG_COMPILED_FIXTURE, { cacheComponents: true }, [
        {
          name: "test:later-post-transform",
          enforce: "post",
          transform(code) {
            if (!code.includes("not-a-prefetch-value")) return null;
            return {
              code: code.replaceAll("not-a-prefetch-value", "later-prefetch-value"),
              map: null,
            };
          },
        },
      ]),
    ).rejects.toThrow(/Invalid prefetch value "later-prefetch-value" on "\/"/);
  }, 120_000);

  it("makes the Babel config a watch file of each worker bundle", async () => {
    // Vite reuses a worker bundle in build --watch until one of its watch
    // files changes, so the config has to be one of them.
    const plugin = createBabelConfigPlugin({
      getNextConfig: () => ({ turbopackUseBuiltinBabel: true, turbopackTranspilePackages: [] }),
    });
    (plugin.configResolved as (config: ResolvedConfig) => void)({
      root: OPTIONS_FIXTURE,
      command: "build",
      logger: { info() {} },
    } as unknown as ResolvedConfig);
    const worker = plugin.api!.createWorkerPlugin().transform as {
      handler: (this: unknown, code: string, id: string) => Promise<{ code: string } | null>;
    };
    const watchFiles: string[] = [];
    const file = path.join(OPTIONS_FIXTURE, "src/target.js");
    const result = await worker.handler.call(
      { addWatchFile: (watched: string) => watchFiles.push(watched) },
      fs.readFileSync(file, "utf-8"),
      file,
    );
    expect(result?.code).toContain('const target = "web"');
    expect(watchFiles).toEqual([`${toSlash(OPTIONS_FIXTURE)}/.babelrc`]);
  });

  it("compiles a production worker bundle with the Babel config", async () => {
    // Vite bundles each worker with its own plugin container (worker.plugins),
    // and Next runs Babel over the app's browser modules, workers included.
    const entryPath = await buildAppFixture(APP_FLOW_WORKER_FIXTURE);
    const outDir = path.dirname(path.dirname(entryPath));
    buildDirs.push(outDir);
    const clientDir = path.join(outDir, "client");
    const workers = fs
      .readdirSync(clientDir, { recursive: true, encoding: "utf-8" })
      .filter((file) => file.endsWith(".js"))
      .map((file) => fs.readFileSync(path.join(clientDir, file), "utf-8"))
      .filter((code) => code.includes("Flow worker message"));
    expect(workers).toHaveLength(1);
    expect(workers[0]).not.toMatch(/\btype Message\b/);
  }, 120_000);

  it("compiles Babel-only syntax in a page-named module of a private folder", async () => {
    // app/_components/page.js isn't a route, so vinext reads nothing from its
    // source before Babel runs.
    const entryPath = await buildAppFixture(APP_FLOW_PRIVATE_FIXTURE);
    const serverDir = path.dirname(entryPath);
    buildDirs.push(path.dirname(serverDir));
    const server = fs
      .readdirSync(serverDir, { recursive: true, encoding: "utf-8" })
      .filter((file) => file.endsWith(".js"))
      .map((file) => fs.readFileSync(path.join(serverDir, file), "utf-8"))
      .join("\n");
    expect(server).toContain("Private Babel");
    expect(server).not.toMatch(/\btype Props\b/);
  }, 120_000);

  it("validates middleware exports on the source, before Babel", () => {
    // Next checks them in getPageStaticInfo, on the file on disk.
    const names = (vinext() as unknown[])
      .flat(Infinity)
      .map((plugin) => (plugin as { name?: string } | null)?.name);
    const babel = names.indexOf("vinext:babel");
    expect(babel).toBeGreaterThan(-1);
    expect(names.indexOf("vinext:validate-middleware-exports")).toBeLessThan(babel);
    expect(names.indexOf("vinext:validate-app-segment-config")).toBeLessThan(babel);
    expect(names.lastIndexOf("vinext:validate-app-segment-config")).toBeGreaterThan(babel);
  });

  it("drops build output of the old config when build --watch sees the config change", async () => {
    const plugin = createBabelConfigPlugin({
      getNextConfig: () => ({ turbopackUseBuiltinBabel: true, turbopackTranspilePackages: [] }),
    });
    const configResolved = plugin.configResolved as (config: ResolvedConfig) => void;
    configResolved({
      root: OPTIONS_FIXTURE,
      command: "build",
      logger: { info() {} },
    } as unknown as ResolvedConfig);
    const transform = plugin.transform as {
      handler: (this: unknown, code: string, id: string) => Promise<{ code: string } | null>;
    };
    const file = path.join(OPTIONS_FIXTURE, "src/target.js");
    const code = fs.readFileSync(file, "utf-8");
    const run = () =>
      transform.handler.call(
        { addWatchFile() {}, environment: { name: "client", config: { consumer: "client" } } },
        code,
        file,
      );

    const first = await run();
    // The repeated build passes share one result...
    expect(await run()).toBe(first);
    // ...until the watched config changes.
    (plugin.watchChange as (id: string, change: { event: string }) => void)(
      path.join(OPTIONS_FIXTURE, ".babelrc"),
      { event: "update" },
    );
    const rebuilt = await run();
    expect(rebuilt).not.toBe(first);
    expect(rebuilt?.code).toBe(first?.code);
  });

  it("asks for @babel/core when a Babel config is found without it", () => {
    const plugin = createBabelConfigPlugin({
      getNextConfig: () => ({ turbopackUseBuiltinBabel: true, turbopackTranspilePackages: [] }),
      resolveBabelCore: () => null,
    });
    const configResolved = plugin.configResolved as (config: ResolvedConfig) => void;
    expect(() => configResolved({ root: FIXTURE } as ResolvedConfig)).toThrow(
      /Found a Babel config at \.babelrc, but @babel\/core is not installed\.[\s\S]*add -D "@babel\/core@\^7\.22\.0"[\s\S]*experimental\.turbopackUseBuiltinBabel: false/,
    );
  });

  it("is reported by vinext check", () => {
    expect(checkConventions(FIXTURE)).toContainEqual(
      expect.objectContaining({ name: "Babel config (.babelrc)", status: "supported" }),
    );
  });

  it("reports an .mjs config as unsupported in vinext check, naming the off switch", () => {
    expect(checkConventions(MJS_FIXTURE)).toContainEqual(
      expect.objectContaining({
        name: "Babel config (babel.config.mjs)",
        status: "unsupported",
        detail: expect.stringContaining("experimental.turbopackUseBuiltinBabel: false"),
      }),
    );
    // An ESM config renamed to .js is read as `{ default }` in a
    // "type": "module" package, so the advice names .cjs and JSON instead.
    const item = checkConventions(MJS_FIXTURE).find(
      (entry) => entry.name === "Babel config (babel.config.mjs)",
    );
    expect(item?.detail).toContain("babel.config.cjs");
    expect(item?.detail).toContain("babel.config.json");
    expect(item?.detail).not.toMatch(/(?:\.babelrc|babel\.config)\.js\b/);
  });

  it("stops dev and build with Next's loader error for an .mjs config", () => {
    const plugin = createBabelConfigPlugin({
      getNextConfig: () => ({ turbopackUseBuiltinBabel: true, turbopackTranspilePackages: [] }),
    });
    const configResolved = plugin.configResolved as (config: ResolvedConfig) => void;
    expect(() => configResolved({ root: MJS_FIXTURE } as ResolvedConfig)).toThrow(
      /Found a Babel config at babel\.config\.mjs, but the Next\.js Babel loader does not support \.mjs config files/,
    );
  });

  it("runs a CommonJS .cjs config, as vinext init leaves it", async () => {
    expect(checkConventions(CJS_FIXTURE)).toContainEqual(
      expect.objectContaining({ name: "Babel config (babel.config.cjs)", status: "supported" }),
    );
    const plugin = createBabelConfigPlugin({
      getNextConfig: () => ({ turbopackUseBuiltinBabel: true, turbopackTranspilePackages: [] }),
    });
    const configResolved = plugin.configResolved as (config: ResolvedConfig) => void;
    configResolved({
      root: CJS_FIXTURE,
      command: "serve",
      logger: { info() {} },
    } as unknown as ResolvedConfig);
    const transform = plugin.transform as {
      handler: (this: unknown, code: string, id: string) => Promise<{ code: string } | null>;
    };
    const file = path.join(CJS_FIXTURE, "src/target.js");
    const result = await transform.handler.call(
      { addWatchFile() {}, environment: { name: "client", config: { consumer: "client" } } },
      fs.readFileSync(file, "utf-8"),
      file,
    );
    expect(result?.code).toContain('const target = "web"');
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
