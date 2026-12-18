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
 * reads the config vinext passes as Vite's `tsconfig`, since Vite only
 * discovers `tsconfig.json`.
 */
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { toSlash } from "pathslash";
import { afterAll, describe, expect, it, vi } from "vite-plus/test";
import { loadNextTsconfig } from "../packages/vinext/src/config/tsconfig-paths.js";
import { createNextTsconfigWatchPlugin } from "../packages/vinext/src/plugins/next-tsconfig-watch.js";
import { buildPagesFixture, fetchHtml, startFixtureServer } from "./helpers.js";

const FIXTURE = path.resolve(import.meta.dirname, "fixtures/jsconfig-base-url");
const buildDirs: string[] = [];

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
  // (build/load-jsconfig.ts), which vinext passes as Vite's `tsconfig`.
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
    const { watchFiles } = loadNextTsconfig(FIXTURE, "tsconfig.missing-parent.json");
    expect(watchFiles).toContain(toSlash(path.join(FIXTURE, "tsconfig.not-created.json")));
  });

  // `./config-dir/base` resolves to base.json; creating the higher-priority
  // extensionless `base` would change the parent, so it is watched too.
  it("watches higher-priority candidates of a resolved extends parent", () => {
    const { watchFiles } = loadNextTsconfig(FIXTURE, "tsconfig.config-dir.json");
    expect(watchFiles).toContain(toSlash(path.join(FIXTURE, "config-dir/base")));
    expect(watchFiles).toContain(toSlash(path.join(FIXTURE, "config-dir/base.json")));
  });

  // The dev watcher compares this baseUrl across edits, so `${configDir}` in
  // an inherited baseUrl must expand to the root config directory there too.
  it("expands ${configDir} in the baseUrl the dev watcher compares", () => {
    const { baseUrl } = loadNextTsconfig(FIXTURE, "tsconfig.config-dir.json");
    expect(baseUrl).toBe(toSlash(path.join(FIXTURE, "custom-base")));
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

  // A paths edit in the jsconfig.json that a missing typescript.tsconfigPath
  // falls back to restarts dev too.
  it("applies a fallback jsconfig.json paths edit in dev", async () => {
    const jsconfigPath = path.join(FIXTURE, "jsconfig.json");
    const original = fs.readFileSync(jsconfigPath, "utf-8");
    const { server, baseUrl } = await startFixtureServer(FIXTURE, {
      nextConfig: { typescript: { tsconfigPath: "tsconfig.missing.json" } },
    });
    const hello = async () => (await fetchHtml(baseUrl, "/hello")).html;
    try {
      expect(await hello()).toContain("Tilde import");
      fs.writeFileSync(
        jsconfigPath,
        JSON.stringify(
          {
            compilerOptions: {
              baseUrl: ".",
              paths: { "components/*": ["custom-base/components/*"] },
            },
          },
          null,
          2,
        ) + "\n",
      );
      await expect.poll(hello, { timeout: 15_000 }).toContain("Custom base world");
    } finally {
      fs.writeFileSync(jsconfigPath, original);
      await server.close();
    }
  }, 60_000);

  // A parent shared by both `extends` entries is read through each of them,
  // so an edit to it that changes the inherited baseUrl restarts dev.
  it("applies an edit to an extends parent shared by both parents in dev", async () => {
    const parentPath = path.join(FIXTURE, "tsconfig.diamond-d.json");
    const original = fs.readFileSync(parentPath, "utf-8");
    const { server, baseUrl } = await startFixtureServer(FIXTURE, {
      nextConfig: { typescript: { tsconfigPath: "tsconfig.diamond.json" } },
    });
    const hello = async () => (await fetchHtml(baseUrl, "/hello")).html;
    try {
      expect(await hello()).toContain("Tilde import");
      fs.writeFileSync(parentPath, original.replace('"baseUrl": "."', '"baseUrl": "custom-base"'));
      await expect.poll(hello, { timeout: 15_000 }).toContain("Custom base world");
    } finally {
      fs.writeFileSync(parentPath, original);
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
    const load = (baseUrl: string) => ({
      configPath: jsconfigPath,
      baseUrl,
      swcCompilerOptions: {},
      watchFiles: [jsconfigPath],
    });
    const plugin = createNextTsconfigWatchPlugin({
      current: () => load(FIXTURE),
      load: () => load(path.join(FIXTURE, "custom-base")),
      pathAliasesChanged: () => false,
    });
    const watcher = Object.assign(new EventEmitter(), { add: vi.fn() });
    const restart = vi.fn(async () => {});
    (plugin.configureServer as (server: object) => void)({
      watcher,
      restart,
      config: { server: { watch: { cwd: FIXTURE } }, logger: { info: vi.fn() } },
    });
    watcher.emit("change", "jsconfig.json");
    expect(restart).toHaveBeenCalledTimes(1);
  });

  // Next.js's SWC transform (styled-jsx, compiler.emotion) reads these, and
  // vinext reads them once at startup.
  it("restarts dev when the compiler options Next.js passes to SWC change", () => {
    const jsconfigPath = toSlash(path.join(FIXTURE, "jsconfig.json"));
    const restarts = (jsxImportSource: string | undefined) => {
      const load = (swcCompilerOptions: { jsxImportSource?: string }) => ({
        configPath: jsconfigPath,
        baseUrl: FIXTURE,
        swcCompilerOptions,
        watchFiles: [jsconfigPath],
      });
      const plugin = createNextTsconfigWatchPlugin({
        current: () => load({}),
        load: () => load(jsxImportSource ? { jsxImportSource } : {}),
        pathAliasesChanged: () => false,
      });
      const watcher = Object.assign(new EventEmitter(), { add: vi.fn() });
      const restart = vi.fn(async () => {});
      (plugin.configureServer as (server: object) => void)({
        watcher,
        restart,
        config: { server: {}, logger: { info: vi.fn() } },
      });
      watcher.emit("change", jsconfigPath);
      return restart.mock.calls.length;
    };
    expect(restarts("@emotion/react")).toBe(1);
    expect(restarts(undefined)).toBe(0);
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

  // The same applies to `paths`: the later parent restores the shared base
  // config's alias after the earlier parent overrode it.
  it("takes paths from the later parent when extends parents share a base config", async () => {
    const entryPath = await buildPagesFixture(FIXTURE, {
      typescript: { tsconfigPath: "tsconfig.diamond-paths.json" },
    });
    buildDirs.push(path.dirname(path.dirname(entryPath)));
    const entry = fs.readFileSync(entryPath, "utf-8");
    expect(entry).toContain("Tilde import");
    expect(entry).not.toContain("Custom base world");
  }, 120_000);
});
