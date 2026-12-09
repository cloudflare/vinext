import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toSlash } from "pathslash";
import { mergeConfig, type Plugin, type PluginOption } from "vite-plus";
import vinext from "../packages/vinext/src/index.js";
import { aliasEntriesToRecord } from "./helpers.js";

const originalCwd = process.cwd();
let createdRoot: string | undefined;

function setupProject(vitePackageJson: Record<string, unknown>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-vite-major-"));
  createdRoot = root;
  fs.mkdirSync(path.join(root, "pages"), { recursive: true });
  fs.mkdirSync(path.join(root, "node_modules", "vite"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "test-project", version: "1.0.0" }, null, 2),
  );
  fs.writeFileSync(
    path.join(root, "node_modules", "vite", "package.json"),
    JSON.stringify(vitePackageJson, null, 2),
  );
  fs.writeFileSync(
    path.join(root, "pages", "index.tsx"),
    "export default function Page() { return <div>hello</div>; }\n",
  );
  return root;
}

function isPlugin(plugin: PluginOption): plugin is Plugin {
  return !!plugin && !Array.isArray(plugin) && typeof plugin === "object" && "name" in plugin;
}

async function collectPlugins(plugins: PluginOption[]): Promise<Plugin[]> {
  const collected: Plugin[] = [];
  for (const plugin of plugins) {
    const resolved = await plugin;
    if (!resolved) continue;
    if (Array.isArray(resolved)) {
      collected.push(...(await collectPlugins(resolved)));
    } else if (isPlugin(resolved)) {
      collected.push(resolved);
    }
  }
  return collected;
}

async function findNamedPlugin(plugins: ReturnType<typeof vinext>, name: string) {
  const collected = await collectPlugins(plugins);
  return collected.find((plugin) => plugin.name === name);
}

function expectedServerConsumerDefines(nativeTypeofWindow: boolean) {
  return {
    define: {
      "process.browser": "false",
      ...(nativeTypeofWindow ? { "typeof window": '"undefined"' } : {}),
    },
    optimizeDeps: {
      rolldownOptions: {
        transform: { define: { "process.browser": "false" } },
      },
    },
  };
}

afterEach(() => {
  // Restore the cwd before removing the temp dir: each test chdir's into
  // `root`, and Windows refuses to delete a directory that is a process's
  // current working directory (EPERM). Clean up here, after the chdir, rather
  // than inside the test body where the cwd is still inside `root`.
  process.chdir(originalCwd);
  vi.restoreAllMocks();
  if (createdRoot) {
    fs.rmSync(createdRoot, { recursive: true, force: true });
    createdRoot = undefined;
  }
});

describe("Vite tsconfig paths support", () => {
  it("rejects Vite 7", () => {
    const root = setupProject({ name: "vite", version: "7.3.1" });
    process.chdir(root);

    expect(() => vinext({ appDir: root })).toThrow(
      "[vinext] Vite 8 or newer is required. Detected Vite 7.",
    );
  });

  it("uses resolve.tsconfigPaths on Vite 8", async () => {
    const root = setupProject({ name: "vite", version: "8.0.0" });
    process.chdir(root);

    const plugins = vinext({ appDir: root });

    const configPlugin = (await findNamedPlugin(plugins, "vinext:config")) as {
      config?: (
        config: { root: string },
        env: { command: "serve"; mode: string },
      ) => Promise<{
        resolve?: Record<string, unknown>;
      }>;
    };
    const resolvedConfig = await configPlugin.config?.(
      { root },
      { command: "serve", mode: "development" },
    );

    expect(resolvedConfig?.resolve?.tsconfigPaths).toBe(true);
  });

  it("uses custom typeof window folding before Vite 8.1.4", async () => {
    const root = setupProject({ name: "vite", version: "8.1.3" });
    process.chdir(root);

    const plugins = vinext({ appDir: root });
    const definePlugin = await findNamedPlugin(plugins, "vinext:typeof-window");
    const scanPlugin = await findNamedPlugin(plugins, "vinext:typeof-window-scan");
    if (typeof definePlugin?.configEnvironment !== "function") {
      throw new Error("vinext:typeof-window configEnvironment hook not found");
    }
    if (!scanPlugin?.transform || typeof scanPlugin.transform === "function") {
      throw new Error("vinext:typeof-window-scan transform hook not found");
    }

    expect(typeof scanPlugin.apply).toBe("function");
    expect((scanPlugin.apply as Function)({}, { command: "serve" })).toBe(true);
    expect(
      definePlugin.configEnvironment.call(
        {} as never,
        "server",
        { consumer: "server" },
        {} as never,
      ),
    ).toEqual(expectedServerConsumerDefines(false));
    expect(
      await scanPlugin.transform.handler.call(
        {
          environment: {
            config: {
              build: { write: true },
              cacheDir: path.join(root, ".vite"),
              consumer: "server",
            },
          },
        } as never,
        `export const browser = typeof window !== "undefined"`,
        path.join(root, "app.js"),
      ),
    ).not.toBeNull();
  });

  it("uses native typeof window folding from Vite 8.1.4", async () => {
    const root = setupProject({ name: "vite", version: "8.1.4" });
    process.chdir(root);

    const plugins = vinext({ appDir: root });
    const definePlugin = await findNamedPlugin(plugins, "vinext:typeof-window");
    const scanPlugin = await findNamedPlugin(plugins, "vinext:typeof-window-scan");
    if (typeof definePlugin?.configEnvironment !== "function") {
      throw new Error("vinext:typeof-window configEnvironment hook not found");
    }
    if (!scanPlugin?.transform || typeof scanPlugin.transform === "function") {
      throw new Error("vinext:typeof-window-scan transform hook not found");
    }

    expect(typeof scanPlugin.apply).toBe("function");
    expect((scanPlugin.apply as Function)({}, { command: "serve" })).toBe(false);
    expect(
      definePlugin.configEnvironment.call(
        {} as never,
        "server",
        { consumer: "server" },
        {} as never,
      ),
    ).toEqual(expectedServerConsumerDefines(true));
    expect(
      await scanPlugin.transform.handler.call(
        {
          environment: {
            config: {
              build: { write: true },
              cacheDir: path.join(root, ".vite"),
              consumer: "server",
            },
          },
        } as never,
        `export const browser = typeof window !== "undefined"`,
        path.join(root, "app.js"),
      ),
    ).toBeNull();
  });

  it("uses bundled Rolldown capability from npm alias packages", async () => {
    const root = setupProject({
      name: "@voidzero-dev/vite-plus-core",
      version: "0.2.2",
      bundledVersions: { vite: "8.1.2", rolldown: "1.1.4" },
    });
    process.chdir(root);

    const plugins = vinext({ appDir: root });
    const definePlugin = await findNamedPlugin(plugins, "vinext:typeof-window");
    const scanPlugin = await findNamedPlugin(plugins, "vinext:typeof-window-scan");
    if (typeof definePlugin?.configEnvironment !== "function") {
      throw new Error("vinext:typeof-window configEnvironment hook not found");
    }
    if (!scanPlugin?.transform || typeof scanPlugin.transform === "function") {
      throw new Error("vinext:typeof-window-scan transform hook not found");
    }

    expect(
      definePlugin.configEnvironment.call(
        {} as never,
        "server",
        { consumer: "server" },
        {} as never,
      ),
    ).toEqual(expectedServerConsumerDefines(true));
    expect(
      await scanPlugin.transform.handler.call(
        {
          environment: {
            config: {
              build: { write: true },
              cacheDir: path.join(root, ".vite"),
              consumer: "server",
            },
          },
        } as never,
        `export const browser = typeof window !== "undefined"`,
        path.join(root, "app.js"),
      ),
    ).toBeNull();
  });

  it("keeps custom folding for npm alias packages with older bundled Rolldown", async () => {
    const root = setupProject({
      name: "@voidzero-dev/vite-plus-core",
      version: "0.2.1",
      bundledVersions: { vite: "8.1.2", rolldown: "1.1.3" },
    });
    process.chdir(root);

    const plugins = vinext({ appDir: root });
    const definePlugin = await findNamedPlugin(plugins, "vinext:typeof-window");
    if (typeof definePlugin?.configEnvironment !== "function") {
      throw new Error("vinext:typeof-window configEnvironment hook not found");
    }

    expect(
      definePlugin.configEnvironment.call(
        {} as never,
        "server",
        { consumer: "server" },
        {} as never,
      ),
    ).toEqual(expectedServerConsumerDefines(false));
  });

  it("materializes simple tsconfig path aliases into resolve.alias on Vite 8", async () => {
    const root = setupProject({ name: "vite", version: "8.0.0" });
    process.chdir(root);
    fs.writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            baseUrl: ".",
            paths: {
              "@/*": ["./*"],
            },
          },
        },
        null,
        2,
      ),
    );

    const plugins = vinext({ appDir: root });
    const configPlugin = (await findNamedPlugin(plugins, "vinext:config")) as {
      config?: (
        config: { root: string },
        env: { command: "serve"; mode: string },
      ) => Promise<{
        resolve?: Record<string, unknown>;
      }>;
    };
    const resolvedConfig = await configPlugin.config?.(
      { root },
      { command: "serve", mode: "development" },
    );

    const alias = aliasEntriesToRecord(resolvedConfig?.resolve?.alias);
    expect(alias["@"]).toBeDefined();
    expect(path.isAbsolute(alias["@"])).toBe(true);
    expect(alias["@"].replace(/\\/g, "/")).toContain(
      fs.realpathSync.native(root).replace(/\\/g, "/"),
    );
  });

  // Vite discovers only tsconfig.json, so vinext passes the config Next.js
  // reads (build/load-jsconfig.ts) as Vite's top-level `tsconfig`.
  it("points native tsconfig resolution at a custom tsconfig path", async () => {
    const root = setupProject({ name: "vite", version: "8.3.0" });
    process.chdir(root);
    fs.writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { paths: { "@/*": ["./default/*"] } } }),
    );
    fs.writeFileSync(
      path.join(root, "tsconfig.app.json"),
      JSON.stringify({ compilerOptions: { paths: { "@/*": ["./custom/*"] } } }),
    );

    const plugins = vinext({
      appDir: root,
      nextConfig: { typescript: { tsconfigPath: "./tsconfig.app.json" } },
    });
    const configPlugin = (await findNamedPlugin(plugins, "vinext:config")) as {
      config?: (
        config: { root: string },
        env: { command: "serve"; mode: string },
      ) => Promise<{ resolve?: Record<string, unknown>; tsconfig?: string }>;
    };
    const resolvedConfig = await configPlugin.config?.(
      { root },
      { command: "serve", mode: "development" },
    );

    expect(aliasEntriesToRecord(resolvedConfig?.resolve?.alias)["@"]).toBe("/custom");
    expect(resolvedConfig?.resolve?.tsconfigPaths).toBe(true);
    // The config leaves useDefineForClassFields unset, so Vite gets the
    // wrapper that extends it with Next.js's class-field default.
    const wrapper = toSlash(path.join(fs.realpathSync(root), ".vinext", "tsconfig.json"));
    expect(resolvedConfig?.tsconfig).toBe(wrapper);
    expect(JSON.parse(fs.readFileSync(wrapper, "utf8"))).toEqual({
      extends: "../tsconfig.app.json",
      compilerOptions: { useDefineForClassFields: false },
    });
  });

  // Next.js compiles every file with the project config (Turbopack's
  // TsConfigHandling::Fixed), so even the default tsconfig.json is passed and
  // Vite does not pick the nearest tsconfig per file.
  it("passes the default tsconfig.json as Vite's tsconfig", async () => {
    const root = setupProject({ name: "vite", version: "8.3.0" });
    process.chdir(root);
    fs.writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { useDefineForClassFields: true } }),
    );

    const plugins = vinext({ appDir: root });
    const configPlugin = (await findNamedPlugin(plugins, "vinext:config")) as {
      config?: (
        config: { root: string },
        env: { command: "serve"; mode: string },
      ) => Promise<{ tsconfig?: string }>;
    };
    const resolvedConfig = await configPlugin.config?.(
      { root },
      { command: "serve", mode: "development" },
    );

    // An explicit useDefineForClassFields needs no wrapper.
    expect(resolvedConfig?.tsconfig).toBe(
      toSlash(path.join(fs.realpathSync(root), "tsconfig.json")),
    );
    expect(fs.existsSync(path.join(root, ".vinext", "tsconfig.json"))).toBe(false);
  });

  it("sets the class-field default through a wrapper when the extends chain leaves it unset", async () => {
    const root = setupProject({ name: "vite", version: "8.3.0" });
    process.chdir(root);
    fs.writeFileSync(
      path.join(root, "tsconfig.base.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022" } }),
    );
    fs.writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify({ extends: "./tsconfig.base.json", compilerOptions: {} }),
    );

    const configFor = async () => {
      const configPlugin = (await findNamedPlugin(vinext({ appDir: root }), "vinext:config")) as {
        config?: (
          config: { root: string },
          env: { command: "serve"; mode: string },
        ) => Promise<{ tsconfig?: string }>;
      };
      return configPlugin.config?.({ root }, { command: "serve", mode: "development" });
    };

    const wrapper = toSlash(path.join(fs.realpathSync(root), ".vinext", "tsconfig.json"));
    expect((await configFor())?.tsconfig).toBe(wrapper);
    expect(JSON.parse(fs.readFileSync(wrapper, "utf8"))).toEqual({
      extends: "../tsconfig.json",
      compilerOptions: { useDefineForClassFields: false },
    });

    // A value set anywhere in the chain is honoured as is.
    fs.writeFileSync(
      path.join(root, "tsconfig.base.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", useDefineForClassFields: true } }),
    );
    expect((await configFor())?.tsconfig).toBe(
      toSlash(path.join(fs.realpathSync(root), "tsconfig.json")),
    );
  });

  it("keeps ${configDir} fields at the project config through the class-field wrapper", async () => {
    const root = setupProject({ name: "vite", version: "8.3.0" });
    process.chdir(root);
    fs.mkdirSync(path.join(root, "config"));
    // A shared base whose `${configDir}` means the project config's directory,
    // which the wrapper in .vinext/ would otherwise become.
    fs.writeFileSync(
      path.join(root, "config", "tsconfig.base.json"),
      JSON.stringify({
        include: ["${configDir}/**/*.ts", "extra/**/*.ts"],
        compilerOptions: {
          target: "ES2022",
          baseUrl: "${configDir}",
          paths: { "@/*": ["${configDir}/src/*"], "~lib/*": ["lib/*"] },
          rootDirs: ["${configDir}/src"],
          outDir: "${configDir}/dist",
        },
      }),
    );
    fs.writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify({ extends: "./config/tsconfig.base.json" }),
    );

    const configPlugin = (await findNamedPlugin(vinext({ appDir: root }), "vinext:config")) as {
      config?: (
        config: { root: string },
        env: { command: "serve"; mode: string },
      ) => Promise<{ tsconfig?: string; resolve?: Record<string, unknown> }>;
    };
    const resolvedConfig = await configPlugin.config?.(
      { root },
      { command: "serve", mode: "development" },
    );

    const realRoot = toSlash(fs.realpathSync(root));
    const wrapper = `${realRoot}/.vinext/tsconfig.json`;
    expect(resolvedConfig?.tsconfig).toBe(wrapper);
    // Template entries expand to the project config's directory; the other
    // entries of a rewritten field stay anchored where TypeScript anchors them
    // (`include` at the declaring config, `paths` at the effective baseUrl).
    expect(JSON.parse(fs.readFileSync(wrapper, "utf8"))).toEqual({
      extends: "../tsconfig.json",
      include: [`${realRoot}/**/*.ts`, `${realRoot}/config/extra/**/*.ts`],
      compilerOptions: {
        baseUrl: realRoot,
        paths: { "@/*": [`${realRoot}/src/*`], "~lib/*": [`${realRoot}/lib/*`] },
        rootDirs: [`${realRoot}/src`],
        outDir: `${realRoot}/dist`,
        useDefineForClassFields: false,
      },
    });

    // The materialized alias expands the template too, rather than reading
    // it as a directory name under baseUrl. Aliases into the project are
    // root-relative (toViteAliasReplacement), so `<root>/src` is `/src`.
    const alias = aliasEntriesToRecord(resolvedConfig?.resolve?.alias);
    expect(alias["@"]).toBe("/src");
  });

  it("keeps the class-field wrapper in sync with every edit of the chain in dev", async () => {
    const root = setupProject({ name: "vite", version: "8.3.0" });
    process.chdir(root);
    fs.mkdirSync(path.join(root, "config"));
    const basePath = path.join(root, "config", "tsconfig.base.json");
    const writeBase = (compilerOptions: Record<string, unknown>, include = ["app"]) =>
      fs.writeFileSync(
        basePath,
        JSON.stringify({
          include: include.map((entry) => `\${configDir}/${entry}/**/*.ts`),
          compilerOptions: {
            target: "ES2022",
            baseUrl: "${configDir}",
            paths: { "@/*": ["${configDir}/src/*"] },
            ...compilerOptions,
          },
        }),
      );
    writeBase({});
    fs.writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify({ extends: "./config/tsconfig.base.json" }),
    );

    const plugins = vinext({ appDir: root });
    const configPlugin = (await findNamedPlugin(plugins, "vinext:config")) as {
      config?: (
        config: { root: string },
        env: { command: "serve"; mode: string },
      ) => Promise<{ tsconfig?: string }>;
    };
    await configPlugin.config?.({ root }, { command: "serve", mode: "development" });
    const watchPlugin = await findNamedPlugin(plugins, "vinext:next-tsconfig-watch");
    const watcher = Object.assign(new EventEmitter(), { add: vi.fn() });
    const restart = vi.fn(async () => {});
    (watchPlugin?.configureServer as ((server: object) => void) | undefined)?.({
      watcher,
      restart,
      config: { server: {}, logger: { info: vi.fn() } },
    });

    const realRoot = toSlash(fs.realpathSync(root));
    const wrapper = () => JSON.parse(fs.readFileSync(`${realRoot}/.vinext/tsconfig.json`, "utf8"));
    const edit = (compilerOptions: Record<string, unknown>, include?: string[]) => {
      writeBase(compilerOptions, include);
      watcher.emit("change", `${realRoot}/config/tsconfig.base.json`);
    };

    // `include` and `outDir` decide neither resolution nor class fields: the
    // wrapper is rewritten in place, without a restart.
    edit({}, ["lib"]);
    expect(wrapper().include).toEqual([`${realRoot}/lib/**/*.ts`]);
    edit({ outDir: "${configDir}/dist" }, ["lib"]);
    expect(wrapper().compilerOptions.outDir).toBe(`${realRoot}/dist`);
    expect(restart).not.toHaveBeenCalled();

    // `rootDirs` is read by resolution: rewritten, and the server restarts.
    edit({ outDir: "${configDir}/dist", rootDirs: ["${configDir}/src"] }, ["lib"]);
    expect(wrapper().compilerOptions.rootDirs).toEqual([`${realRoot}/src`]);
    expect(restart).toHaveBeenCalledTimes(1);

    // An explicit class-field option drops the wrapper for the project file.
    edit({ useDefineForClassFields: true }, ["lib"]);
    expect(restart).toHaveBeenCalledTimes(2);
  });

  it("restarts dev for a transform compiler option edited in a parent not named tsconfig.json", async () => {
    const root = setupProject({ name: "vite", version: "8.3.0" });
    process.chdir(root);
    fs.mkdirSync(path.join(root, "config"));
    const basePath = path.join(root, "config", "base.json");
    const writeBase = (compilerOptions: Record<string, unknown>) =>
      fs.writeFileSync(basePath, JSON.stringify({ compilerOptions }));
    writeBase({ target: "ES2017" });
    fs.writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify({ extends: "./config/base.json", compilerOptions: {} }),
    );

    const plugins = vinext({ appDir: root });
    const configPlugin = (await findNamedPlugin(plugins, "vinext:config")) as {
      config?: (
        config: { root: string },
        env: { command: "serve"; mode: string },
      ) => Promise<unknown>;
    };
    await configPlugin.config?.({ root }, { command: "serve", mode: "development" });
    const watchPlugin = await findNamedPlugin(plugins, "vinext:next-tsconfig-watch");
    const watcher = Object.assign(new EventEmitter(), { add: vi.fn() });
    const restart = vi.fn(async () => {});
    (watchPlugin?.configureServer as ((server: object) => void) | undefined)?.({
      watcher,
      restart,
      config: { server: {}, logger: { info: vi.fn() } },
    });
    const baseFile = `${toSlash(fs.realpathSync(root))}/config/base.json`;
    let options: Record<string, unknown> = { target: "ES2017" };
    const edit = (change: Record<string, unknown>) => {
      options = { ...options, ...change };
      writeBase(options);
      watcher.emit("change", baseFile);
      return restart.mock.calls.length;
    };

    // An option the transform does not read changes nothing.
    expect(edit({ noUnusedLocals: true })).toBe(0);
    // Each option Rolldown's transform reads restarts once.
    expect(edit({ target: "ES2022" })).toBe(1);
    expect(edit({ jsx: "react-jsx" })).toBe(2);
    expect(edit({ jsxImportSource: "preact" })).toBe(3);
    expect(edit({ experimentalDecorators: true })).toBe(4);
    expect(edit({ emitDecoratorMetadata: true })).toBe(5);
    expect(edit({ verbatimModuleSyntax: true })).toBe(6);
    expect(edit({ strict: true })).toBe(7);
    // The same content again is not a change.
    expect(edit({})).toBe(7);
  });

  it("leaves a user-set Vite tsconfig in place of a custom tsconfig path", async () => {
    const root = setupProject({ name: "vite", version: "8.3.0" });
    process.chdir(root);
    fs.writeFileSync(path.join(root, "tsconfig.app.json"), JSON.stringify({ compilerOptions: {} }));

    const plugins = vinext({
      appDir: root,
      nextConfig: { typescript: { tsconfigPath: "./tsconfig.app.json" } },
    });
    const configPlugin = (await findNamedPlugin(plugins, "vinext:config")) as {
      config?: (
        config: { root: string; tsconfig?: string },
        env: { command: "serve"; mode: string },
      ) => Promise<{ tsconfig?: string }>;
    };
    const pluginConfig = await configPlugin.config?.(
      { root, tsconfig: "tsconfig.vite.json" },
      { command: "serve", mode: "development" },
    );

    expect(pluginConfig?.tsconfig).toBeUndefined();
  });

  // Vite before 8.3 ignores the top-level `tsconfig` option, so native
  // discovery would read tsconfig.json in place of the custom path.
  it("keeps native discovery off for a custom tsconfig path before Vite 8.3", async () => {
    const root = setupProject({ name: "vite", version: "8.2.9" });
    process.chdir(root);
    fs.writeFileSync(
      path.join(root, "tsconfig.app.json"),
      JSON.stringify({ compilerOptions: { paths: { "@/*": ["./custom/*"] } } }),
    );

    const plugins = vinext({
      appDir: root,
      nextConfig: { typescript: { tsconfigPath: "./tsconfig.app.json" } },
    });
    const configPlugin = (await findNamedPlugin(plugins, "vinext:config")) as {
      config?: (
        config: { root: string },
        env: { command: "serve"; mode: string },
      ) => Promise<{ resolve?: Record<string, unknown>; tsconfig?: string }>;
    };
    const resolvedConfig = await configPlugin.config?.(
      { root },
      { command: "serve", mode: "development" },
    );

    expect(aliasEntriesToRecord(resolvedConfig?.resolve?.alias)["@"]).toBe("/custom");
    expect(resolvedConfig?.resolve?.tsconfigPaths).toBeUndefined();
    expect(resolvedConfig?.tsconfig).toBeUndefined();
  });

  it("preserves explicitly enabled native discovery with a custom tsconfig path", async () => {
    const root = setupProject({ name: "vite", version: "8.0.0" });
    process.chdir(root);
    fs.writeFileSync(
      path.join(root, "tsconfig.app.json"),
      JSON.stringify({ compilerOptions: { paths: { "@/*": ["./custom/*"] } } }),
    );

    const plugins = vinext({
      appDir: root,
      nextConfig: { typescript: { tsconfigPath: "./tsconfig.app.json" } },
    });
    const configPlugin = (await findNamedPlugin(plugins, "vinext:config")) as {
      config?: (
        config: { root: string; resolve?: Record<string, unknown> },
        env: { command: "serve"; mode: string },
      ) => Promise<{ resolve?: Record<string, unknown> }>;
    };
    const userConfig = { root, resolve: { tsconfigPaths: true } };
    const pluginConfig = await configPlugin.config?.(userConfig, {
      command: "serve",
      mode: "development",
    });
    const mergedConfig = mergeConfig(userConfig, pluginConfig ?? {});

    expect(aliasEntriesToRecord(mergedConfig.resolve?.alias)["@"]).toBe("/custom");
    expect(mergedConfig.resolve?.tsconfigPaths).toBe(true);
  });

  it("orders overlapping tsconfig path aliases longest-prefix-first on Vite 8", async () => {
    const root = setupProject({ name: "vite", version: "8.0.0" });
    process.chdir(root);
    fs.writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            paths: {
              // Declaration order intentionally puts the general pattern
              // first. TypeScript matches by longest prefix, so the
              // materialized alias entries must order `@/public` before `@`.
              "@/*": ["./src/*"],
              "@/public/*": ["./public/*"],
            },
          },
        },
        null,
        2,
      ),
    );

    const plugins = vinext({ appDir: root });
    const configPlugin = (await findNamedPlugin(plugins, "vinext:config")) as {
      config?: (
        config: { root: string },
        env: { command: "serve"; mode: string },
      ) => Promise<{
        resolve?: Record<string, unknown>;
      }>;
    };
    const resolvedConfig = await configPlugin.config?.(
      { root },
      { command: "serve", mode: "development" },
    );

    const alias = resolvedConfig?.resolve?.alias as Array<{
      find: string;
      replacement: string;
      customResolver?: unknown;
    }>;
    expect(Array.isArray(alias)).toBe(true);
    const finds = alias.map((entry) => entry.find);
    expect(finds.indexOf("@/public")).toBeGreaterThanOrEqual(0);
    expect(finds.indexOf("@/public")).toBeLessThan(finds.indexOf("@"));

    // tsconfig-derived entries carry the stylesheet-scoping customResolver.
    const publicEntry = alias.find((entry) => entry.find === "@/public");
    expect(typeof publicEntry?.customResolver).toBe("function");
    // Non-tsconfig entries (the next/* shims) do not.
    const shimEntry = alias.find((entry) => entry.find === "next/link");
    expect(shimEntry?.customResolver).toBeUndefined();
  });

  it("materializes path aliases inherited via tsconfig extends on Vite 8", async () => {
    const root = setupProject({ name: "vite", version: "8.0.0" });
    process.chdir(root);
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "tsconfig.base.json"),
      JSON.stringify(
        {
          compilerOptions: {
            baseUrl: ".",
            paths: {
              "@/*": ["src/*"],
            },
          },
        },
        null,
        2,
      ),
    );
    fs.writeFileSync(
      path.join(root, "tsconfig.json"),
      JSON.stringify(
        {
          extends: "./tsconfig.base.json",
        },
        null,
        2,
      ),
    );

    const plugins = vinext({ appDir: root });
    const configPlugin = (await findNamedPlugin(plugins, "vinext:config")) as {
      config?: (
        config: { root: string },
        env: { command: "serve"; mode: string },
      ) => Promise<{
        resolve?: Record<string, unknown>;
      }>;
    };
    const resolvedConfig = await configPlugin.config?.(
      { root },
      { command: "serve", mode: "development" },
    );

    expect(aliasEntriesToRecord(resolvedConfig?.resolve?.alias)).toEqual(
      expect.objectContaining({
        "@": "/src",
      }),
    );
  });

  it("does not override user-defined resolve.tsconfigPaths on Vite 8", async () => {
    const root = setupProject({ name: "vite", version: "8.0.0" });
    process.chdir(root);

    const plugins = vinext({ appDir: root });
    const configPlugin = (await findNamedPlugin(plugins, "vinext:config")) as {
      config?: (
        config: { root: string; resolve?: Record<string, unknown> },
        env: { command: "serve"; mode: string },
      ) => Promise<{
        resolve?: Record<string, unknown>;
      }>;
    };
    const resolvedConfig = await configPlugin.config?.(
      { root, resolve: { tsconfigPaths: false } },
      { command: "serve", mode: "development" },
    );

    expect(resolvedConfig?.resolve?.tsconfigPaths).toBeUndefined();
  });

  it("uses bundled Vite version from npm alias packages", async () => {
    const root = setupProject({
      name: "@voidzero-dev/vite-plus-core",
      version: "0.1.11",
      bundledVersions: { vite: "8.0.0" },
    });
    process.chdir(root);

    const plugins = vinext({ appDir: root });

    const configPlugin = (await findNamedPlugin(plugins, "vinext:config")) as {
      config?: (
        config: { root: string },
        env: { command: "serve"; mode: string },
      ) => Promise<{
        resolve?: Record<string, unknown>;
      }>;
    };
    const resolvedConfig = await configPlugin.config?.(
      { root },
      { command: "serve", mode: "development" },
    );

    expect(resolvedConfig?.resolve?.tsconfigPaths).toBe(true);
  });

  it("rejects npm alias packages without bundled Vite versions", () => {
    const root = setupProject({
      name: "@voidzero-dev/vite-plus-core",
      version: "0.1.11",
    });
    process.chdir(root);

    expect(() => vinext({ appDir: root })).toThrow(
      "[vinext] Vite 8 or newer is required, but could not determine Vite version from @voidzero-dev/vite-plus-core",
    );
  });
});
