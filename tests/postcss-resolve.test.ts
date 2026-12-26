import { describe, it, expect, beforeAll, afterAll, vi } from "vite-plus/test";
import path from "node:path";
import os from "node:os";
import { createIsolatedFixture, removeIsolatedFixture, testCacheDir } from "./helpers.js";

describe("resolvePostcssStringPlugins", () => {
  let resolvePostcssStringPlugins: (typeof import("../packages/vinext/src/plugins/postcss.js"))["resolvePostcssStringPlugins"];

  beforeAll(async () => {
    const mod = await import("../packages/vinext/src/plugins/postcss.js");
    resolvePostcssStringPlugins = mod.resolvePostcssStringPlugins;
  });

  /**
   * Creates a temporary project directory with a mock PostCSS plugin
   * and a postcss config file. Returns the temp dir path.
   */
  async function createTmpProject(
    configFileName: string,
    configContent: string,
    opts?: { mockPluginContent?: string },
  ): Promise<string> {
    const fsp = await import("node:fs/promises");
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-postcss-"));

    // Create a mock PostCSS plugin that the config can reference
    const pluginDir = path.join(dir, "node_modules", "mock-postcss-plugin");
    await fsp.mkdir(pluginDir, { recursive: true });

    const pluginContent =
      opts?.mockPluginContent ??
      `
module.exports = function mockPlugin(opts) {
  return {
    postcssPlugin: "mock-postcss-plugin",
    Once(root) {},
  };
};
module.exports.postcss = true;
`;
    await fsp.writeFile(path.join(pluginDir, "index.js"), pluginContent);
    await fsp.writeFile(
      path.join(pluginDir, "package.json"),
      JSON.stringify({ name: "mock-postcss-plugin", version: "1.0.0", main: "index.js" }),
    );

    // Write the PostCSS config file
    await fsp.writeFile(path.join(dir, configFileName), configContent);

    return dir;
  }

  async function cleanupDir(dir: string) {
    const fsp = await import("node:fs/promises");
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  // --- No config file ---

  it("returns undefined when no PostCSS config exists", async () => {
    const fsp = await import("node:fs/promises");
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-postcss-none-"));
    try {
      const result = await resolvePostcssStringPlugins(dir);
      expect(result).toBeUndefined();
    } finally {
      await cleanupDir(dir);
    }
  });

  // --- Array form with string plugin ---

  it("resolves string plugin names in array-form postcss.config.cjs", async () => {
    const dir = await createTmpProject(
      "postcss.config.cjs",
      `module.exports = { plugins: ["mock-postcss-plugin"] };`,
    );
    try {
      const result = await resolvePostcssStringPlugins(dir);
      expect(result).toBeDefined();
      expect(result!.plugins).toHaveLength(1);
      // The resolved plugin should be an object (PostCSS plugin instance)
      const plugin = result!.plugins[0];
      expect(plugin).toBeDefined();
      expect(typeof plugin === "object" || typeof plugin === "function").toBe(true);
    } finally {
      await cleanupDir(dir);
    }
  });

  it("resolves string plugin names in array-form postcss.config.mjs", async () => {
    const dir = await createTmpProject(
      "postcss.config.mjs",
      `export default { plugins: ["mock-postcss-plugin"] };`,
    );
    try {
      const result = await resolvePostcssStringPlugins(dir);
      expect(result).toBeDefined();
      expect(result!.plugins).toHaveLength(1);
    } finally {
      await cleanupDir(dir);
    }
  });

  it("loads a CommonJS postcss.config.js in an ESM project", async () => {
    const dir = await createTmpProject(
      "postcss.config.js",
      `const plugins = require("./plugins.js");
module.exports = { plugins };
`,
    );
    const fsp = await import("node:fs/promises");
    await fsp.writeFile(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
    await fsp.writeFile(path.join(dir, "plugins.js"), `module.exports = ["mock-postcss-plugin"];`);
    try {
      const result = await resolvePostcssStringPlugins(dir);
      expect(result?.plugins).toHaveLength(1);
      expect(result?.plugins[0]).toHaveProperty("postcssPlugin", "mock-postcss-plugin");
    } finally {
      await cleanupDir(dir);
    }
  });

  // --- Object form (should be skipped) ---

  it("returns undefined for object-form plugins (postcss-load-config handles these)", async () => {
    const dir = await createTmpProject(
      "postcss.config.cjs",
      `module.exports = { plugins: { "mock-postcss-plugin": {} } };`,
    );
    try {
      const result = await resolvePostcssStringPlugins(dir);
      expect(result).toBeUndefined();
    } finally {
      await cleanupDir(dir);
    }
  });

  // --- Array form without string entries (already resolved) ---

  it("returns undefined when array plugins contain no strings", async () => {
    const dir = await createTmpProject(
      "postcss.config.cjs",
      `const plugin = require("mock-postcss-plugin");
module.exports = { plugins: [plugin()] };`,
    );
    try {
      const result = await resolvePostcssStringPlugins(dir);
      expect(result).toBeUndefined();
    } finally {
      await cleanupDir(dir);
    }
  });

  // --- Array tuple form: ["plugin-name", { options }] ---

  it("resolves array tuple form [name, options]", async () => {
    const dir = await createTmpProject(
      "postcss.config.cjs",
      `module.exports = { plugins: [["mock-postcss-plugin", { foo: "bar" }]] };`,
    );
    try {
      const result = await resolvePostcssStringPlugins(dir);
      expect(result).toBeDefined();
      expect(result!.plugins).toHaveLength(1);
    } finally {
      await cleanupDir(dir);
    }
  });

  // --- Mixed array with strings and already-resolved plugins ---

  it("handles mixed array with strings and pre-resolved plugins", async () => {
    const dir = await createTmpProject(
      "postcss.config.cjs",
      `const plugin = require("mock-postcss-plugin");
module.exports = { plugins: ["mock-postcss-plugin", plugin()] };`,
    );
    try {
      const result = await resolvePostcssStringPlugins(dir);
      expect(result).toBeDefined();
      expect(result!.plugins).toHaveLength(2);
    } finally {
      await cleanupDir(dir);
    }
  });

  // --- Plugin that exports a default function ---

  it("calls default export function for string plugin", async () => {
    const dir = await createTmpProject(
      "postcss.config.cjs",
      `module.exports = { plugins: ["mock-postcss-plugin"] };`,
      {
        mockPluginContent: `
module.exports = function(opts) {
  return {
    postcssPlugin: "mock-plugin",
    Once(root) {},
  };
};
module.exports.postcss = true;
`,
      },
    );
    try {
      const result = await resolvePostcssStringPlugins(dir);
      expect(result).toBeDefined();
      expect(result!.plugins).toHaveLength(1);
      // Should be the result of calling the function (a plugin object)
      expect(result!.plugins[0]).toHaveProperty("postcssPlugin", "mock-plugin");
    } finally {
      await cleanupDir(dir);
    }
  });

  it("loads CommonJS .js plugins from read-only symlink targets in an ESM monorepo", async () => {
    const fsp = await import("node:fs/promises");
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-postcss-local-cjs-"));
    const packageDir = path.join(dir, "packages", "local-plugin");
    const pluginLink = path.join(dir, "node_modules", "local-plugin");
    await fsp.mkdir(packageDir, { recursive: true });
    await fsp.mkdir(path.dirname(pluginLink), { recursive: true });
    await fsp.writeFile(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
    await fsp.writeFile(
      path.join(packageDir, "package.json"),
      JSON.stringify({ name: "local-plugin", main: "plugin.js", type: "module" }),
    );
    await fsp.writeFile(path.join(packageDir, "name.js"), `module.exports = "local-cjs-plugin";`);
    await fsp.writeFile(
      path.join(packageDir, "plugin.js"),
      `const name = require("./name.js");
const plugin = () => ({ postcssPlugin: name, Once() {} });
plugin.postcss = true;
module.exports = plugin;`,
    );
    await fsp.symlink(packageDir, pluginLink, "junction");
    await fsp.writeFile(
      path.join(dir, "postcss.config.cjs"),
      `module.exports = { plugins: [require.resolve("local-plugin")] };`,
    );
    await fsp.chmod(packageDir, 0o555);

    try {
      const result = await resolvePostcssStringPlugins(dir);
      expect(result?.plugins).toHaveLength(1);
      expect(result?.plugins[0]).toHaveProperty("postcssPlugin", "local-cjs-plugin");
      expect(
        (await fsp.readdir(packageDir)).some((name) => name.startsWith(".vinext-postcss-")),
      ).toBe(false);
    } finally {
      await fsp.chmod(packageDir, 0o755).catch(() => {});
      await cleanupDir(dir);
    }
  });

  // --- Unresolvable string plugin must not crash the build ---
  //
  // Regression for #1509: a CSS-modules + PostCSS app (e.g. a config like
  // `plugins: ["postcss-nested", ...]`) must not abort the build when a
  // named plugin can't be resolved from the project root. This config hook
  // runs once per Vite environment (RSC/SSR/client), so a throw here aborts
  // the whole build with an opaque error. We fall back to `undefined` and let
  // Vite's own postcss-load-config resolve the config relative to the config
  // file instead.

  it("returns undefined (does not throw) when a string plugin can't be resolved", async () => {
    const dir = await createTmpProject(
      "postcss.config.cjs",
      // "missing-postcss-plugin" is not installed in this temp project.
      `module.exports = { plugins: ["mock-postcss-plugin", "missing-postcss-plugin"] };`,
    );
    try {
      const result = await resolvePostcssStringPlugins(dir);
      expect(result).toBeUndefined();
    } finally {
      await cleanupDir(dir);
    }
  });

  it("returns undefined when an unresolvable plugin appears in tuple form", async () => {
    const dir = await createTmpProject(
      "postcss.config.cjs",
      `module.exports = { plugins: [["missing-postcss-plugin", { foo: "bar" }]] };`,
    );
    try {
      const result = await resolvePostcssStringPlugins(dir);
      expect(result).toBeUndefined();
    } finally {
      await cleanupDir(dir);
    }
  });

  // --- JSON/YAML configs are skipped ---

  it("returns undefined for .postcssrc.json (postcss-load-config handles these)", async () => {
    const fsp = await import("node:fs/promises");
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-postcss-json-"));
    await fsp.writeFile(
      path.join(dir, ".postcssrc.json"),
      JSON.stringify({ plugins: { autoprefixer: {} } }),
    );
    try {
      const result = await resolvePostcssStringPlugins(dir);
      expect(result).toBeUndefined();
    } finally {
      await cleanupDir(dir);
    }
  });

  // --- Config file priority ---

  it("picks .postcssrc over postcss.config.js, as postcss-load-config does", async () => {
    const fsp = await import("node:fs/promises");
    const dir = await createTmpProject(
      "postcss.config.js",
      `module.exports = { plugins: ["mock-postcss-plugin"] };`,
    );
    // Also create a .postcssrc with object form
    await fsp.writeFile(
      path.join(dir, ".postcssrc"),
      JSON.stringify({ plugins: { autoprefixer: {} } }),
    );
    try {
      const result = await resolvePostcssStringPlugins(dir);
      // .postcssrc (object form) wins, and Vite loads it itself
      expect(result).toBeUndefined();
    } finally {
      await cleanupDir(dir);
    }
  });
});

// ---------------------------------------------------------------------------
// Integration test: Vite config hook injects resolved PostCSS
// ---------------------------------------------------------------------------

describe("PostCSS string plugin resolution in Vite config", () => {
  let tmpDir: string;

  afterAll(async () => {
    if (tmpDir) {
      const fsp = await import("node:fs/promises");
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("injects resolved PostCSS plugins into Vite css.postcss config", async () => {
    const fsp = await import("node:fs/promises");
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-postcss-int-"));

    // Symlink node_modules from project root
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(tmpDir, "node_modules"), "junction");

    // Create a mock PostCSS plugin in node_modules
    const pluginDir = path.join(tmpDir, "node_modules", "mock-postcss-plugin");
    await fsp.mkdir(pluginDir, { recursive: true });
    await fsp.writeFile(
      path.join(pluginDir, "index.js"),
      `module.exports = function(opts) {
  return { postcssPlugin: "mock-postcss-plugin", Once(root) {} };
};
module.exports.postcss = true;`,
    );
    await fsp.writeFile(
      path.join(pluginDir, "package.json"),
      JSON.stringify({ name: "mock-postcss-plugin", version: "1.0.0", main: "index.js" }),
    );

    // PostCSS config with array-form string plugin
    await fsp.writeFile(
      path.join(tmpDir, "postcss.config.cjs"),
      `module.exports = { plugins: ["mock-postcss-plugin"] };`,
    );

    // Minimal pages directory
    await fsp.mkdir(path.join(tmpDir, "pages"), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, "pages", "index.tsx"),
      `export default function Home() { return <h1>Home</h1>; }`,
    );

    // Create a Vite server to test the resolved config
    const { createServer } = await import("vite");
    const vinext = (await import("../packages/vinext/src/index.js")).default;

    const server = await createServer({
      root: tmpDir,
      cacheDir: testCacheDir(tmpDir),
      configFile: false,
      plugins: [vinext()],
      server: { port: 0 },
      logLevel: "silent",
    });

    try {
      // Check the resolved config has css.postcss set
      const postcssConfig = server.config.css?.postcss;
      expect(postcssConfig).toBeDefined();
      expect(typeof postcssConfig).toBe("object");
      const postcssObj = postcssConfig as { plugins: any[] };
      expect(postcssObj.plugins).toHaveLength(1);
      expect(postcssObj.plugins[0]).toHaveProperty("postcssPlugin", "mock-postcss-plugin");
    } finally {
      await server.close();
    }
  }, 30000);

  it("applies a local CommonJS PostCSS plugin to CSS and SCSS modules in an ESM app", async () => {
    // Ported from Next.js: test/e2e/app-dir/css-modules-rsc-postcss/css-modules-rsc-postcss.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/css-modules-rsc-postcss/css-modules-rsc-postcss.test.ts
    const fsp = await import("node:fs/promises");
    const { build } = await import("vite");
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "vinext-css-modules-rsc-postcss-"));
    const rootNodeModules = path.resolve(import.meta.dirname, "../node_modules");
    await fsp.symlink(rootNodeModules, path.join(dir, "node_modules"), "junction");
    await fsp.writeFile(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
    await fsp.writeFile(
      path.join(dir, "plugin.js"),
      `const plugin = () => ({
  postcssPlugin: "color-change",
  Declaration: { color(declaration) { declaration.value = "green"; } },
});
plugin.postcss = true;
module.exports = plugin;`,
    );
    await fsp.writeFile(
      path.join(dir, "postcss.config.cjs"),
      `module.exports = { plugins: [require.resolve("./plugin")] };`,
    );
    await fsp.writeFile(path.join(dir, "page.module.css"), `.main { color: red; }`);
    await fsp.writeFile(path.join(dir, "other.module.scss"), `.other { color: red; }`);
    await fsp.writeFile(
      path.join(dir, "entry.js"),
      `import styles from "./page.module.css";
import other from "./other.module.scss";
console.log(styles.main, other.other);`,
    );

    try {
      await build({
        root: dir,
        configFile: false,
        plugins: [vinext({ disableAppRouter: true })],
        logLevel: "silent",
        build: {
          outDir: "dist",
          rolldownOptions: { input: path.join(dir, "entry.js") },
        },
      });
      const distDir = path.join(dir, "dist");
      const entries = await fsp.readdir(distDir, { recursive: true, withFileTypes: true });
      const cssEntries = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".css"));
      expect(cssEntries.length).toBeGreaterThan(0);
      const css = (
        await Promise.all(
          cssEntries.map((entry) => fsp.readFile(path.join(entry.parentPath, entry.name), "utf8")),
        )
      ).join("\n");
      expect(css).toContain("color:green");
      expect(css).toMatch(/_main[_-]/);
      expect(css).toMatch(/_other[_-]/);
      expect(css).not.toContain("color:red");
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }, 30000);
});

// ---------------------------------------------------------------------------
// `vinext init` adds "type": "module" and renames postcss.config.js to
// postcss.config.cjs. A config that require()s a local CommonJS .js plugin
// must still load, as it does in Next.js:
// test/e2e/app-dir/turbopack-postcss-multiple-configs
// ---------------------------------------------------------------------------

describe("PostCSS config requiring a local CommonJS plugin under type: module", () => {
  const FIXTURE = path.resolve(import.meta.dirname, "./fixtures/postcss-cjs-local-plugin");
  let tmpDir: string;
  let server: import("vite").ViteDevServer;

  beforeAll(async () => {
    const { createServer } = await import("vite");
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    tmpDir = await createIsolatedFixture(FIXTURE, "vinext-postcss-cjs-local-");
    server = await createServer({
      root: tmpDir,
      cacheDir: testCacheDir(tmpDir),
      configFile: false,
      logLevel: "silent",
      server: { port: 0, ws: false },
      plugins: [vinext({ appDir: tmpDir })],
    });
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (tmpDir) await removeIsolatedFixture(tmpDir);
  });

  it("loads the config and applies the plugin's transform to CSS", async () => {
    const result = await server.environments.client.transformRequest("/app/page.module.css?direct");
    expect(result?.code).toContain("color: green");
    expect(result?.code).not.toContain("color: red");
  }, 60_000);

  it("hands the loaded plugin to Vite as css.postcss", () => {
    const postcssConfig = server.config.css?.postcss as { plugins: unknown[] };
    expect(postcssConfig.plugins).toHaveLength(1);
    expect(postcssConfig.plugins[0]).toHaveProperty("postcss", true);
  });

  it("calls a function config with the context and loads object-form plugins by path", async () => {
    const { resolvePostcssStringPlugins } =
      await import("../packages/vinext/src/plugins/postcss.js");
    const result = await resolvePostcssStringPlugins(path.join(FIXTURE, "function-config"));
    expect(result).toEqual({
      map: { inline: false },
      env: process.env.NODE_ENV,
      plugins: [expect.any(Function)],
    });
    expect(result!.plugins[0]).toHaveProperty("postcss", true);
  });

  it("doesn't evaluate a .cjs config again when its own code throws", async () => {
    const { resolvePostcssStringPlugins } =
      await import("../packages/vinext/src/plugins/postcss.js");
    const counter = "__vinextPostcssConfigErrorEvaluations";
    const globals = globalThis as Record<string, unknown>;
    delete globals[counter];
    try {
      const result = await resolvePostcssStringPlugins(path.join(FIXTURE, "config-error"));
      // Vite loads the config and reports its error.
      expect(result).toBeUndefined();
      expect(globals[counter]).toBe(1);
    } finally {
      delete globals[counter];
    }
  });

  it.each(["postcssrc-priority", "package-json-priority"])(
    "leaves the config to Vite when a config postcss-load-config prefers exists (%s)",
    async (dir) => {
      const { resolvePostcssStringPlugins } =
        await import("../packages/vinext/src/plugins/postcss.js");
      expect(await resolvePostcssStringPlugins(path.join(FIXTURE, dir))).toBeUndefined();
    },
  );

  it("evaluates a .cjs config only once when it requires a misclassified .js file", async () => {
    const { resolvePostcssStringPlugins } =
      await import("../packages/vinext/src/plugins/postcss.js");
    const counter = "__vinextPostcssConfigEvaluations";
    const globals = globalThis as Record<string, unknown>;
    delete globals[counter];
    try {
      const result = await resolvePostcssStringPlugins(path.join(FIXTURE, "evaluated-once"));
      expect(result?.plugins).toHaveLength(1);
      expect(result!.plugins[0]).toHaveProperty("postcss", true);
      expect(globals[counter]).toBe(1);
    } finally {
      delete globals[counter];
    }
  });

  it.each([
    ["the user's css.transformer", { css: { transformer: "lightningcss" as const } }, []],
    [
      "a later plugin's css.transformer",
      {},
      [{ name: "later", config: () => ({ css: { transformer: "lightningcss" as const } }) }],
    ],
  ])(
    "doesn't load the PostCSS config when lightningcss is the CSS transformer (%s)",
    async (_name, userConfig, laterPlugins) => {
      const { createServer } = await import("vite");
      const vinext = (await import("../packages/vinext/src/index.js")).default;
      const dir = await createIsolatedFixture(FIXTURE, "vinext-postcss-lightningcss-");
      const lightningServer = await createServer({
        root: dir,
        cacheDir: testCacheDir(dir),
        configFile: false,
        logLevel: "silent",
        ...userConfig,
        server: { port: 0, ws: false },
        plugins: [vinext({ appDir: dir }), ...laterPlugins],
      });
      try {
        // Vite never uses PostCSS then, so vinext hands it no config.
        expect(lightningServer.config.css.transformer).toBe("lightningcss");
        expect(lightningServer.config.css.postcss).toBeUndefined();
      } finally {
        await lightningServer.close();
        await removeIsolatedFixture(dir);
      }
    },
    60_000,
  );

  it("leaves an inline css.postcss object a later plugin sets alone", async () => {
    const { createServer } = await import("vite");
    const vinext = (await import("../packages/vinext/src/index.js")).default;
    const dir = await createIsolatedFixture(FIXTURE, "vinext-postcss-later-inline-");
    const inlineServer = await createServer({
      root: dir,
      cacheDir: testCacheDir(dir),
      configFile: false,
      logLevel: "silent",
      server: { port: 0, ws: false },
      plugins: [
        vinext({ appDir: dir }),
        { name: "later", config: () => ({ css: { postcss: { plugins: [] } } }) },
      ],
    });
    try {
      // Vite uses the inline config as it is, so vinext adds nothing to it.
      expect(inlineServer.config.css.postcss).toEqual({ plugins: [] });
    } finally {
      await inlineServer.close();
      await removeIsolatedFixture(dir);
    }
  }, 60_000);

  it("finds a config in a parent directory, as Vite searches up to the workspace root", async () => {
    const { resolvePostcssStringPlugins } =
      await import("../packages/vinext/src/plugins/postcss.js");
    // `app/` has no config of its own: the fixture root's postcss.config.cjs applies.
    const result = await resolvePostcssStringPlugins(path.join(FIXTURE, "app"));
    expect(result?.plugins).toHaveLength(1);
    expect(result!.plugins[0]).toHaveProperty("postcss", true);
  });

  it("searches from a string css.postcss instead of the project root", async () => {
    const { resolvePostcssStringPlugins } =
      await import("../packages/vinext/src/plugins/postcss.js");
    // The project root's config needs the fallback, but Vite would load the
    // .postcssrc.json the explicit search path selects.
    expect(
      await resolvePostcssStringPlugins(FIXTURE, path.join(FIXTURE, "postcssrc-priority")),
    ).toBeUndefined();
  });

  it("searches from the working directory when css.postcss is an empty string", async () => {
    const { resolvePostcssStringPlugins } =
      await import("../packages/vinext/src/plugins/postcss.js");
    // postcss-load-config resolves an empty search path to the working
    // directory: Vite loads the config there, not the project root's
    // .postcssrc.json.
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(FIXTURE);
    try {
      const result = await resolvePostcssStringPlugins(
        path.join(FIXTURE, "postcssrc-priority"),
        "",
      );
      expect(result?.plugins).toHaveLength(1);
      expect(result!.plugins[0]).toHaveProperty("postcss", true);
    } finally {
      cwd.mockRestore();
    }
  });

  it("processes a config only the fallback loads with each run's context", async () => {
    const { resolvePostcssStringPlugins } =
      await import("../packages/vinext/src/plugins/postcss.js");
    const dir = path.join(FIXTURE, "function-config");
    try {
      vi.stubEnv("NODE_ENV", "development");
      const dev = await resolvePostcssStringPlugins(dir);
      vi.stubEnv("NODE_ENV", "production");
      const prod = await resolvePostcssStringPlugins(dir);
      expect(dev).toMatchObject({ env: "development", plugins: [expect.any(Function)] });
      // The config is in Node's require cache now: it still goes to Vite
      // processed, with this run's env.
      expect(prod).toMatchObject({ env: "production", plugins: [expect.any(Function)] });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports an error the config throws when only the fallback can evaluate it", async () => {
    const { resolvePostcssStringPlugins } =
      await import("../packages/vinext/src/plugins/postcss.js");
    const configPath = path.join(FIXTURE, "fallback-error", "postcss.config.cjs");
    await expect(resolvePostcssStringPlugins(path.dirname(configPath))).rejects.toThrow(
      `Failed to load PostCSS config (${configPath}): config failed after loading its options`,
    );
  });

  it("reports a plugin that fails to load from a config only the fallback loads", async () => {
    const { resolvePostcssStringPlugins } =
      await import("../packages/vinext/src/plugins/postcss.js");
    const configPath = path.join(FIXTURE, "missing-plugin", "postcss.config.cjs");
    await expect(resolvePostcssStringPlugins(path.dirname(configPath))).rejects.toThrow(
      `Failed to load PostCSS config (${configPath}): Cannot find module './does-not-exist.js'`,
    );
  });

  describe("a config only the fallback loads, which then fails", () => {
    const dirs: string[] = [];

    afterAll(async () => {
      for (const dir of dirs) await removeIsolatedFixture(dir);
    });

    // A copy of the fixture per server, so that Node's module cache holds
    // none of its files yet.
    const createFailingServer = async (laterPlugins: import("vite").Plugin[]) => {
      const dir = await createIsolatedFixture(FIXTURE, "vinext-postcss-failing-");
      dirs.push(dir);
      // The project root gets fallback-error/'s config, which throws once it
      // has required its CommonJS options.js.
      const fsp = await import("node:fs/promises");
      for (const file of ["postcss.config.cjs", "options.js"]) {
        await fsp.copyFile(path.join(FIXTURE, "fallback-error", file), path.join(dir, file));
      }
      const { createServer } = await import("vite");
      const vinext = (await import("../packages/vinext/src/index.js")).default;
      return createServer({
        root: dir,
        cacheDir: testCacheDir(dir),
        configFile: false,
        logLevel: "silent",
        server: { port: 0, ws: false },
        plugins: [vinext({ appDir: dir }), ...laterPlugins],
      });
    };

    it("is reported when Vite would load it", async () => {
      await expect(createFailingServer([])).rejects.toThrow(
        /Failed to load PostCSS config \(.*postcss\.config\.cjs\): config failed after loading its options/,
      );
    }, 60_000);

    it("isn't reported when a later post-ordered config hook selects lightningcss", async () => {
      const server = await createFailingServer([
        {
          name: "later",
          enforce: "post",
          config: {
            order: "post",
            handler: () => ({ css: { transformer: "lightningcss" as const } }),
          },
        },
      ]);
      try {
        // Vite never loads the PostCSS config then.
        expect(server.config.css.transformer).toBe("lightningcss");
      } finally {
        await server.close();
      }
    }, 60_000);
  });
});
