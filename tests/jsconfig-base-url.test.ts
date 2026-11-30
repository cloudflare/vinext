/**
 * jsconfig.json `compilerOptions.baseUrl` resolution.
 *
 * Ported from Next.js: test/e2e/jsconfig-baseurl/jsconfig-baseurl.test.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/jsconfig-baseurl/jsconfig-baseurl.test.ts
 *
 * Next.js reads `jsconfig.json` when there is no `tsconfig.json`
 * (build/load-jsconfig.ts) and resolves bare imports against an explicit
 * `baseUrl` (webpack-config.ts `resolve.modules`; Turbopack's
 * turbopack-resolve/src/typescript.rs). Vite's native `resolve.tsconfigPaths`
 * only reads `tsconfig.json`.
 */
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { toSlash } from "pathslash";
import { afterAll, describe, expect, it, vi } from "vite-plus/test";
import { loadTsconfigBaseUrl } from "../packages/vinext/src/config/tsconfig-paths.js";
import { createTsconfigBaseUrlPlugin } from "../packages/vinext/src/plugins/tsconfig-base-url.js";
import { buildPagesFixture, fetchHtml, startFixtureServer } from "./helpers.js";

const FIXTURE = path.resolve(import.meta.dirname, "fixtures/jsconfig-base-url");
const buildDirs: string[] = [];

// The plugin for FIXTURE's jsconfig.json baseUrl, which the native resolver
// (reading tsconfig.json) doesn't handle.
function createResolvedBaseUrlPlugin() {
  const plugin = createTsconfigBaseUrlPlugin({
    load: () => ({
      config: { configPath: path.join(FIXTURE, "jsconfig.json"), baseUrl: FIXTURE },
      watchFiles: [],
    }),
    pathAliasesChanged: () => false,
  });
  (plugin.configResolved as (config: object) => void)({
    root: FIXTURE,
    resolve: { tsconfigPaths: true },
  });
  return plugin.resolveId as {
    handler: (this: unknown, id: string, importer: string, options: object) => Promise<unknown>;
  };
}

// A resolveId context whose environment has Vite's default resolve extensions.
function resolveContext(resolve: (id: string) => Promise<unknown>) {
  const extensions = [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json"];
  return { resolve, environment: { config: { resolve: { extensions } } } };
}

afterAll(() => {
  for (const dir of buildDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("jsconfig.json baseUrl", () => {
  it("resolves bare imports against baseUrl in dev", async () => {
    const { server, baseUrl } = await startFixtureServer(FIXTURE);
    try {
      const { res, html } = await fetchHtml(baseUrl, "/hello");
      expect(res.status).toBe(200);
      expect(html).toContain("World");
      // `~shared/tilde` is non-relative too, so it resolves through baseUrl.
      expect(html).toContain("Tilde import");
    } finally {
      await server.close();
    }
  }, 60_000);

  it("resolves bare imports against baseUrl in a production build", async () => {
    const entryPath = await buildPagesFixture(FIXTURE);
    buildDirs.push(path.dirname(path.dirname(entryPath)));
    const entry = fs.readFileSync(entryPath, "utf-8");
    expect(entry).toContain("World");
    expect(entry).not.toContain("Custom base world");
  }, 120_000);

  // Next.js reads compiler options from `typescript.tsconfigPath` when set
  // (build/load-jsconfig.ts); Vite's native discovery is off then.
  it("resolves bare imports against the baseUrl of typescript.tsconfigPath", async () => {
    const entryPath = await buildPagesFixture(FIXTURE, {
      typescript: { tsconfigPath: "tsconfig.custom.json" },
    });
    buildDirs.push(path.dirname(path.dirname(entryPath)));
    expect(fs.readFileSync(entryPath, "utf-8")).toContain("Custom base world");
  }, 120_000);

  // Next.js falls back to jsconfig.json when the configured tsconfigPath does
  // not exist (build/load-jsconfig.ts).
  it("falls back to jsconfig.json when typescript.tsconfigPath is missing", async () => {
    const entryPath = await buildPagesFixture(FIXTURE, {
      typescript: { tsconfigPath: "tsconfig.missing.json" },
    });
    buildDirs.push(path.dirname(path.dirname(entryPath)));
    const entry = fs.readFileSync(entryPath, "utf-8");
    expect(entry).toContain("World");
    expect(entry).not.toContain("Custom base world");
  }, 120_000);

  // A missing relative parent is watched too, so creating it restarts dev.
  it("watches a missing relative extends parent", () => {
    const { watchFiles } = loadTsconfigBaseUrl(FIXTURE, "tsconfig.missing-parent.json");
    expect(watchFiles).toContain(toSlash(path.join(FIXTURE, "tsconfig.not-created.json")));
  });

  // `./config-dir/base` resolves to base.json; creating the higher-priority
  // extensionless `base` would change the parent, so it is watched too.
  it("watches higher-priority candidates of a resolved extends parent", () => {
    const { watchFiles } = loadTsconfigBaseUrl(FIXTURE, "tsconfig.config-dir.json");
    expect(watchFiles).toContain(toSlash(path.join(FIXTURE, "config-dir/base")));
    expect(watchFiles).toContain(toSlash(path.join(FIXTURE, "config-dir/base.json")));
  });

  // The dev server restarts on a config edit, re-reading baseUrl.
  it("applies a jsconfig.json baseUrl edit in dev", async () => {
    const jsconfigPath = path.join(FIXTURE, "jsconfig.json");
    const original = fs.readFileSync(jsconfigPath, "utf-8");
    const { server, baseUrl } = await startFixtureServer(FIXTURE);
    try {
      expect((await fetchHtml(baseUrl, "/hello")).html).toContain("Tilde import");
      fs.writeFileSync(
        jsconfigPath,
        JSON.stringify({ compilerOptions: { baseUrl: "custom-base" } }, null, 2) + "\n",
      );
      await expect
        .poll(async () => (await fetchHtml(baseUrl, "/hello")).html, { timeout: 15_000 })
        .toContain("Custom base world");
    } finally {
      fs.writeFileSync(jsconfigPath, original);
      await server.close();
    }
  }, 60_000);

  // vinext materializes `paths` aliases at startup, so a paths-only edit
  // restarts dev too, and the restart must not reuse cached aliases.
  it("applies a jsconfig.json paths edit in dev", async () => {
    const jsconfigPath = path.join(FIXTURE, "jsconfig.json");
    const original = fs.readFileSync(jsconfigPath, "utf-8");
    const writeJsconfig = (compilerOptions: object) =>
      fs.writeFileSync(jsconfigPath, JSON.stringify({ compilerOptions }, null, 2) + "\n");
    const { server, baseUrl } = await startFixtureServer(FIXTURE);
    const hello = async () => (await fetchHtml(baseUrl, "/hello")).html;
    try {
      expect(await hello()).toContain("Tilde import");
      writeJsconfig({ baseUrl: ".", paths: { "components/*": ["custom-base/components/*"] } });
      await expect.poll(hello, { timeout: 15_000 }).toContain("Custom base world");
      writeJsconfig({ baseUrl: "." });
      await expect.poll(hello, { timeout: 15_000 }).toContain("Tilde import");
    } finally {
      fs.writeFileSync(jsconfigPath, original);
      await server.close();
    }
  }, 60_000);

  // `${configDir}` in an inherited baseUrl is the directory of the config the
  // chain starts from (Next.js lib/typescript/loadTsConfig.ts).
  it("expands ${configDir} in an inherited baseUrl to the root config directory", async () => {
    const entryPath = await buildPagesFixture(FIXTURE, {
      typescript: { tsconfigPath: "tsconfig.config-dir.json" },
    });
    buildDirs.push(path.dirname(path.dirname(entryPath)));
    expect(fs.readFileSync(entryPath, "utf-8")).toContain("Custom base world");
  }, 120_000);

  // Chokidar reports paths relative to a configured `server.watch.cwd`.
  it("restarts dev for a config change reported relative to server.watch.cwd", () => {
    const jsconfigPath = toSlash(path.join(FIXTURE, "jsconfig.json"));
    let loadedBaseUrl = FIXTURE;
    const plugin = createTsconfigBaseUrlPlugin({
      load: () => ({
        config: { configPath: jsconfigPath, baseUrl: loadedBaseUrl },
        watchFiles: [jsconfigPath],
      }),
      pathAliasesChanged: () => false,
    });
    (plugin.configResolved as (config: object) => void)({ root: FIXTURE, resolve: {} });
    const watcher = Object.assign(new EventEmitter(), { add: vi.fn() });
    const restart = vi.fn(async () => {});
    (plugin.configureServer as (server: object) => void)({
      watcher,
      restart,
      config: { server: { watch: { cwd: FIXTURE } }, logger: { info: vi.fn() } },
    });
    loadedBaseUrl = path.join(FIXTURE, "custom-base");
    watcher.emit("change", "jsconfig.json");
    expect(restart).toHaveBeenCalledTimes(1);
  });

  // TypeScript applies `extends` arrays in order, so the later parent's
  // inherited baseUrl wins even when an earlier parent shares its base config.
  it("takes baseUrl from the later parent when extends parents share a base config", async () => {
    const entryPath = await buildPagesFixture(FIXTURE, {
      typescript: { tsconfigPath: "tsconfig.diamond.json" },
    });
    buildDirs.push(path.dirname(path.dirname(entryPath)));
    const entry = fs.readFileSync(entryPath, "utf-8");
    expect(entry).toContain("Tilde import");
    expect(entry).not.toContain("Custom base world");
  }, 120_000);

  // Turbopack excludes `.json` from baseUrl resolution, keeping the query and
  // fragment apart from the request path.
  it("leaves .json requests with a query or hash to standard resolution", async () => {
    const resolveId = createResolvedBaseUrlPlugin();
    const resolve = vi.fn(async (id: string) => ({ id }));
    const importer = path.join(FIXTURE, "pages/hello.js");
    for (const id of ["data.json?raw", "data.json#part"]) {
      expect(await resolveId.handler.call({ resolve }, id, importer, {})).toBeNull();
    }
    expect(resolve).not.toHaveBeenCalled();
  });

  // Like Vite's native resolve.tsconfigPaths, other resolvers (such as a later
  // pre plugin's virtual module) claim a bare id before baseUrl does.
  it("lets other resolvers claim a bare id before baseUrl", async () => {
    const resolveId = createResolvedBaseUrlPlugin();
    const resolve = vi.fn(async (id: string) =>
      path.isAbsolute(id)
        ? { id: path.join(FIXTURE, "components/world.js") }
        : { id: `\0virtual:${id}` },
    );
    const importer = path.join(FIXTURE, "pages/hello.js");
    expect(
      await resolveId.handler.call(resolveContext(resolve), "components/world", importer, {}),
    ).toEqual({
      id: "\0virtual:components/world",
    });
  });

  // Another resolver may reject a bare id on purpose; baseUrl doesn't hide it.
  it("propagates errors from other resolvers", async () => {
    const resolveId = createResolvedBaseUrlPlugin();
    const resolve = vi.fn(async (id: string) => {
      if (path.isAbsolute(id)) return { id: path.join(FIXTURE, "components/world.js") };
      throw new Error("Unsupported import");
    });
    const importer = path.join(FIXTURE, "pages/hello.js");
    await expect(
      resolveId.handler.call(resolveContext(resolve), "components/world", importer, {}),
    ).rejects.toThrow("Unsupported import");
  });

  // Like Turbopack, baseUrl still takes precedence over an installed package
  // (`msw` is installed for this repo, as a symlink under pnpm, and the fixture
  // has an `msw.js`), without running package resolution, which could throw for
  // an unexported subpath.
  it("prefers baseUrl over an installed package with the same name", async () => {
    const resolveId = createResolvedBaseUrlPlugin();
    const fromBaseUrl = { id: path.join(FIXTURE, "msw.js") };
    const resolve = vi.fn(async (id: string) =>
      path.isAbsolute(id) ? fromBaseUrl : { id: `\0virtual:${id}` },
    );
    const importer = path.join(FIXTURE, "pages/hello.js");
    expect(await resolveId.handler.call(resolveContext(resolve), "msw", importer, {})).toBe(
      fromBaseUrl,
    );
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  // Vite resolves a written extension to another one (`constants.js` to
  // `constants.ts`), so a single-segment id is also looked up without its own.
  it("looks up a single-segment id whose file under baseUrl has another extension", async () => {
    const resolveId = createResolvedBaseUrlPlugin();
    const fromBaseUrl = { id: path.join(FIXTURE, "msw.js") };
    const resolve = vi.fn(async (id: string) => (path.isAbsolute(id) ? fromBaseUrl : null));
    const importer = path.join(FIXTURE, "pages/hello.js");
    expect(await resolveId.handler.call(resolveContext(resolve), "msw.mjs", importer, {})).toBe(
      fromBaseUrl,
    );
    expect(resolve).toHaveBeenCalledWith(toSlash(path.join(FIXTURE, "msw.mjs")), importer, {
      skipSelf: true,
    });
  });

  // Vite tries `cts-only.cts` for `cts-only.cjs` even though `.cts` isn't a
  // default resolve extension, and `path.join` normalizes `missing/..` away.
  it("looks up ids that Vite rewrites before resolving them", async () => {
    const resolveId = createResolvedBaseUrlPlugin();
    const resolve = vi.fn(async (id: string) => (path.isAbsolute(id) ? { id } : null));
    const importer = path.join(FIXTURE, "pages/hello.js");
    for (const [id, candidate] of [
      ["cts-only.cjs", "cts-only.cjs"],
      ["missing/../components/world", "components/world"],
    ]) {
      const expected = { id: toSlash(path.join(FIXTURE, candidate)) };
      expect(await resolveId.handler.call(resolveContext(resolve), id, importer, {})).toEqual(
        expected,
      );
    }
  });

  // Bare imports such as `react` far outnumber the ones under baseUrl, so the
  // baseUrl lookup (a resolve through every other plugin) only runs when the
  // id's first segment, or a single-segment id with a resolve extension,
  // exists there.
  it("skips the baseUrl lookup for bare ids that name nothing under baseUrl", async () => {
    const resolveId = createResolvedBaseUrlPlugin();
    const resolve = vi.fn(async (id: string) => ({ id }));
    const importer = path.join(FIXTURE, "pages/hello.js");
    for (const id of ["react", "react/jsx-runtime", "@scope/pkg/sub?raw", "world"]) {
      expect(await resolveId.handler.call(resolveContext(resolve), id, importer, {})).toBeNull();
    }
    expect(resolve).not.toHaveBeenCalled();
  });

  // Even a hook that returns right away costs a call per bare import in a
  // build, so the resolver only joins environments when it has a baseUrl.
  it("applies to environments only when it has a baseUrl to apply", () => {
    const cases = [
      {
        config: { configPath: toSlash(path.join(FIXTURE, "jsconfig.json")), baseUrl: FIXTURE },
        applies: true,
      },
      {
        config: { configPath: toSlash(path.join(FIXTURE, "tsconfig.json")), baseUrl: FIXTURE },
        applies: false,
      },
      { config: null, applies: false },
    ];
    for (const { config, applies } of cases) {
      const plugin = createTsconfigBaseUrlPlugin({
        load: () => ({ config, watchFiles: [] }),
        pathAliasesChanged: () => false,
      });
      (plugin.configResolved as (config: object) => void)({
        root: FIXTURE,
        resolve: { tsconfigPaths: true },
      });
      expect((plugin.applyToEnvironment as () => boolean)()).toBe(applies);
    }
  });

  // The baseUrl listing behind that check is reread when the directory changes,
  // so a file created during dev resolves without a restart.
  it("finds a file created under baseUrl after an earlier lookup", async () => {
    const resolveId = createResolvedBaseUrlPlugin();
    const resolve = vi.fn(async (id: string) => (path.isAbsolute(id) ? { id } : null));
    const importer = path.join(FIXTURE, "pages/hello.js");
    const file = path.join(FIXTURE, "created-later.js");
    const call = () =>
      resolveId.handler.call(resolveContext(resolve), "created-later", importer, {});
    expect(await call()).toBeNull();
    fs.writeFileSync(file, "export default 1;\n");
    try {
      expect(await call()).toEqual({ id: toSlash(path.join(FIXTURE, "created-later")) });
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  // Like Vite's native resolve.tsconfigPaths, virtual modules (such as
  // vinext's generated entries, which import `react`) keep standard resolution.
  it("leaves imports from virtual modules to standard resolution", async () => {
    const resolveId = createResolvedBaseUrlPlugin();
    const resolve = vi.fn(async (id: string) => ({ id }));
    for (const importer of [
      "\0virtual:vinext-rsc-entry",
      "virtual:vinext-rsc-entry",
      `${toSlash(FIXTURE)}/virtual:vinext-server-entry`,
    ]) {
      expect(
        await resolveId.handler.call({ resolve }, "components/world", importer, {}),
      ).toBeNull();
    }
    expect(resolve).not.toHaveBeenCalled();
  });

  // Like tsconfig `paths` in Next.js webpack, dependencies keep standard
  // resolution. The importer is a native path (backslashes on Windows).
  it("leaves imports from node_modules to standard resolution", async () => {
    const resolveId = createResolvedBaseUrlPlugin();
    const resolve = vi.fn(async (id: string) => ({ id }));
    const importer = path.join(FIXTURE, "node_modules", "pkg", "index.js");
    expect(await resolveId.handler.call({ resolve }, "components/world", importer, {})).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });

  // Next.js reads tsconfig.json's baseUrl. Vite's native resolver reads its
  // own top-level `tsconfig` option instead when one is set.
  it("resolves baseUrl when Vite's tsconfig option selects another config", async () => {
    const { server, baseUrl } = await startFixtureServer(
      path.resolve(import.meta.dirname, "fixtures/vite-tsconfig-base-url"),
      {
        prependPlugins: [
          {
            // A normal plugin's config hook runs after vinext's pre one.
            name: "test:vite-tsconfig",
            config: () => ({ tsconfig: "tsconfig.vite.json" }),
          },
        ],
      },
    );
    try {
      const { res, html } = await fetchHtml(baseUrl, "/hello");
      expect(res.status).toBe(200);
      expect(html).toContain("World");
    } finally {
      await server.close();
    }
  }, 60_000);
});
