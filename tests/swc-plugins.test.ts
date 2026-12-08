/**
 * `experimental.swcPlugins`, as in Next.js 16.4.6's test/e2e/swc-plugins and
 * test/e2e/swc-plugins-env: the plugins reach Next.js's SWC transform as
 * `jsc.experimental.plugins`, resolved from the project directory
 * (packages/next/src/build/swc/options.ts:118-123), with the environment
 * name SWC gives a plugin as its `Env` context.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { resolveNextConfig } from "../packages/vinext/src/config/next-config.js";
import type { NextSwcLoader, NextSwcModule } from "../packages/vinext/src/plugins/next-swc.js";
import {
  createSwcPluginsPlugin,
  resolveSwcPlugins,
} from "../packages/vinext/src/plugins/swc-plugins.js";

const tempDirs: string[] = [];

function makeProject(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vinext-swc-plugins-")));
  tempDirs.push(dir);
  fs.writeFileSync(path.join(dir, "package.json"), "{}");
  fs.writeFileSync(path.join(dir, "swc_plugin_env_check.wasm"), "");
  const pkg = path.join(dir, "node_modules", "@swc", "plugin-react-remove-properties");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({ name: "@swc/plugin-react-remove-properties", main: "plugin.wasm" }),
  );
  fs.writeFileSync(path.join(pkg, "plugin.wasm"), "");
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fakeLoader(calls: Array<{ code: string; options: Record<string, unknown> }>) {
  const compiler: NextSwcModule = {
    async loadBindings() {},
    async transform(code, options) {
      calls.push({ code, options });
      return { code: `/* swc */${code}` };
    },
  };
  return {
    setProjectRoot() {},
    getProjectRoot: () => "",
    getNextRequire: () => null,
    getNextPackageJson: () => null,
    getCompiler: async () => compiler,
    getCompilerOptions: () => ({}),
  } satisfies NextSwcLoader;
}

type TransformHandler = (
  this: { environment: { name: string } },
  code: string,
  id: string,
) => Promise<{ code: string } | null>;

function setUp(
  root: string,
  command: "serve" | "build",
  swcPlugins: Array<[string, unknown]>,
  extra: { transpilePackages?: string[]; vinextPackageRoot?: string } = {},
) {
  const calls: Array<{ code: string; options: Record<string, unknown> }> = [];
  const plugin = createSwcPluginsPlugin({
    loader: fakeLoader(calls),
    getSwcPlugins: () => swcPlugins,
    getTranspilePackages: () => extra.transpilePackages ?? [],
    vinextPackageRoot: extra.vinextPackageRoot,
  });
  (plugin.configResolved as (config: { command: string; root: string }) => void)({
    command,
    root,
  });
  const transform = plugin.transform as unknown as { handler: TransformHandler };
  const run = (id: string, environment = "client") =>
    transform.handler.call({ environment: { name: environment } }, "export default 1;", id);
  return { plugin, calls, run };
}

describe("experimental.swcPlugins", () => {
  it("keeps [name, options] pairs in the resolved config", async () => {
    const config = await resolveNextConfig({
      experimental: {
        swcPlugins: [["./plugin.wasm", { a: 1 }], "not-a-pair" as never],
      },
    });
    expect(config.swcPlugins).toEqual([["./plugin.wasm", { a: 1 }]]);
    expect((await resolveNextConfig({})).swcPlugins).toEqual([]);
  });

  it("resolves package names and relative paths from the project directory", () => {
    const root = makeProject();
    expect(
      resolveSwcPlugins(
        [
          ["@swc/plugin-react-remove-properties", { properties: ["^data-custom-attribute$"] }],
          ["./swc_plugin_env_check.wasm", {}],
        ],
        root,
      ),
    ).toEqual([
      [
        path.join(root, "node_modules/@swc/plugin-react-remove-properties/plugin.wasm"),
        { properties: ["^data-custom-attribute$"] },
      ],
      [path.join(root, "swc_plugin_env_check.wasm"), {}],
    ]);
  });

  it("fails like Node's resolver for a plugin that isn't installed", () => {
    const root = makeProject();
    expect(() => resolveSwcPlugins([["@swc/plugin-nonexistent", {}]], root)).toThrow(
      /Cannot find module '@swc\/plugin-nonexistent'/,
    );
  });

  it("runs Next.js's SWC with the plugins on server, RSC and client modules", async () => {
    const root = makeProject();
    const { calls, run } = setUp(root, "build", [["./swc_plugin_env_check.wasm", {}]]);
    for (const environment of ["client", "ssr", "rsc"]) {
      const result = await run(path.join(root, "app/page.tsx"), environment);
      expect(result?.code).toBe("/* swc */export default 1;");
    }
    expect(calls).toHaveLength(3);
    const options = calls[0]!.options as {
      envName: string;
      jsc: { experimental: { plugins: unknown } };
    };
    expect(options.jsc.experimental.plugins).toEqual([
      [path.join(root, "swc_plugin_env_check.wasm"), {}],
    ]);
    // test/e2e/swc-plugins-env: `production` in builds.
    expect(options.envName).toBe("production");
  });

  it("passes the development env name in dev", async () => {
    const root = makeProject();
    const { calls, run } = setUp(root, "serve", [["./swc_plugin_env_check.wasm", {}]]);
    await run(path.join(root, "app/page.tsx"));
    expect(calls[0]!.options.envName).toBe("development");
  });

  // Next.js sets `jsc.experimental.cacheRoot` to `<distDir>/cache/swc`
  // (packages/next/src/build/swc/options.ts:139, build/webpack-config.ts:549),
  // so SWC caches the compiled plugins there and not in `<cwd>/.swc`. Its dev
  // distDir is `<distDir>/dev`.
  it("caches the compiled plugins under vinext's cache directory", async () => {
    const root = makeProject();
    for (const [command, cacheRoot] of [
      ["build", path.join(root, ".vinext", "cache", "swc")],
      ["serve", path.join(root, ".vinext", "dev", "cache", "swc")],
    ] as const) {
      const { calls, run } = setUp(root, command, [["./swc_plugin_env_check.wasm", {}]]);
      await run(path.join(root, "app/page.tsx"));
      const options = calls[0]!.options as { jsc: { experimental: { cacheRoot?: string } } };
      expect(options.jsc.experimental.cacheRoot).toBe(cacheRoot);
    }
  });

  it("skips foreign dependencies, virtual modules and vinext's own files", async () => {
    const root = makeProject();
    const vinextRoot = path.join(root, "vinext-pkg");
    const { calls, run } = setUp(root, "build", [["./swc_plugin_env_check.wasm", {}]], {
      transpilePackages: ["ui"],
      vinextPackageRoot: vinextRoot,
    });
    expect(await run(path.join(root, "node_modules/lib/index.js"))).toBeNull();
    expect(await run("\0virtual:thing.js")).toBeNull();
    expect(await run(path.join(vinextRoot, "dist/shims/link.js"))).toBeNull();
    expect(await run(path.join(root, "node_modules/ui/button.tsx"))).not.toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("applies to no environment without plugins", () => {
    const root = makeProject();
    const { plugin } = setUp(root, "build", []);
    expect((plugin.applyToEnvironment as () => boolean)()).toBe(false);
  });
});
