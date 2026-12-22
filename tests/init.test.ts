import { describe, it, expect, beforeEach, afterEach, vi } from "vite-plus/test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import {
  init,
  generateViteConfig,
  scanCssModuleFiles,
  addScripts,
  getInitDeps,
  isDepInstalled,
  getReactUpgradeDeps,
  updateGitignore,
  type InitOptions,
} from "../packages/vinext/src/init.js";

// ─── Test Helpers ────────────────────────────────────────────────────────────

let tmpDir: string;

function createTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vinext-init-test-"));
}

function writeFile(dir: string, relativePath: string, content: string): void {
  const fullPath = path.join(dir, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf-8");
}

function mkdir(dir: string, relativePath: string): void {
  fs.mkdirSync(path.join(dir, relativePath), { recursive: true });
}

function readPkg(dir: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8"));
}

function readFile(dir: string, relativePath: string): string {
  return fs.readFileSync(path.join(dir, relativePath), "utf-8");
}

describe("CSS Modules discovery", () => {
  // Next.js deploy fixtures rely on named CSS Module exports:
  // https://github.com/vercel/next.js/blob/v16.2.6/test/e2e/app-dir/scss/basic-module/pages/index.js
  it.each([false, true])(
    "can skip CSS Modules setup for the harness (skip: %s)",
    async (skipCssModules) => {
      setupProject(tmpDir, { router: "pages" });
      writeFile(tmpDir, "pages/index.module.scss", ".redText { color: red }");

      const { result, output } = await runInit(tmpDir, { platform: "node", skipCssModules });
      const config = readFile(tmpDir, "vite.config.ts");

      expect(config.includes("patchCssModules")).toBe(!skipCssModules);
      expect(config.includes("generateScopedName")).toBe(!skipCssModules);
      expect(result.installedDeps.includes("vite-css-modules")).toBe(!skipCssModules);
      expect(result.installedDeps.includes("postcss")).toBe(!skipCssModules);
      expect(output.includes("Configured vite-css-modules")).toBe(!skipCssModules);
      expect(config).toContain("vinext()");
    },
  );

  it("finds CSS, Sass, and hidden source modules without scanning dependencies or output", () => {
    writeFile(tmpDir, "node_modules/lib/ignored.module.css", "");
    writeFile(tmpDir, "dist/ignored.module.scss", "");
    writeFile(tmpDir, ".cloudflare/output/ignored.module.css", "");
    expect(scanCssModuleFiles(tmpDir)).toBe(false);
    writeFile(tmpDir, "components/.private/.card.module.sass", "");
    expect(scanCssModuleFiles(tmpDir)).toBe(true);
  });

  it("generates identical class names for server and client module ids", () => {
    const config = generateViteConfig(false, false, true);
    const method = config.match(
      /generateScopedName\(name: string, filename: string\) \{[\s\S]*?\n\s*\}/,
    )?.[0];
    expect(method).toBeDefined();
    const { generateScopedName } = runInNewContext(
      `({${method!.replace("name: string, filename: string", "name, filename").replace("import.meta.dirname", JSON.stringify(tmpDir))}})`,
      { createHash, path },
    ) as { generateScopedName: (name: string, filename: string) => string };
    const file = path.join(tmpDir, "components", "button.module.css");
    expect(generateScopedName("default", `${file}?client`)).toBe(
      generateScopedName("default", `${file}?server`),
    );
    expect(generateScopedName("default", file)).toMatch(/^_default_[a-f0-9]{7}$/);
  });

  it.each(["node", "cloudflare"] as const)("configures a fresh %s project", async (platform) => {
    setupProject(tmpDir, { router: "pages" });
    writeFile(tmpDir, "pages/card.module.css", ".default { color: red }");
    const { execCalls } = await runInit(tmpDir, { platform });
    const config = readFile(tmpDir, "vite.config.ts");
    expect(config).toContain('patchCssModules({ exportMode: "default" })');
    expect(config).toContain("generateScopedName(name: string, filename: string)");
    expect(execCalls.some(({ cmd }) => cmd.includes("vite-css-modules"))).toBe(true);
  });

  it.each([false, true])(
    "updates an existing Cloudflare config without dropping CSS options (legacy Wrangler: %s)",
    async (legacyWrangler) => {
      setupProject(tmpDir, { router: "pages" });
      writeFile(tmpDir, "pages/card.module.css", ".card { color: red }");
      writeFile(
        tmpDir,
        "vite.config.ts",
        'import vinext from "vinext";\nexport default { plugins: [vinext()], css: { modules: { localsConvention: "camelCase" } } };',
      );
      await runInit(tmpDir, {
        cloudflare: {
          dataCache: "none",
          cdnCache: "none",
          imageOptimization: "none",
          legacyWrangler,
        },
      });
      const config = readFile(tmpDir, "vite.config.ts");
      expect(config).toContain('patchCssModules({ exportMode: "default" })');
      expect(config).toContain('localsConvention: "camelCase"');
      expect(config).toContain(
        legacyWrangler ? 'cloudflare({ viteEnvironment: { name: "ssr" } })' : "cloudflare()",
      );
    },
  );

  it.each(["app", "pages"] as const)(
    "configures a fresh typed Cloudflare %s project with CSS Modules",
    async (router) => {
      setupProject(tmpDir, { router });
      writeFile(tmpDir, `${router}/card.module.css`, ".default { color: red }");
      await runInit(tmpDir, {
        cloudflare: {
          dataCache: "none",
          cdnCache: "none",
          imageOptimization: "none",
        },
      });
      const config = readFile(tmpDir, "vite.config.ts");
      expect(config).toContain('patchCssModules({ exportMode: "default" })');
      expect(config).toContain("generateScopedName(name: string, filename: string)");
    },
  );

  it("rejects mutable configs before modifying a Node project", async () => {
    setupProject(tmpDir, { router: "pages" });
    writeFile(tmpDir, "pages/card.module.css", ".card { color: red }");
    writeFile(
      tmpDir,
      "vite.config.ts",
      "const config = { plugins: [] }; config.plugins = [vinext()]; export default config;",
    );
    const before = snapshotProject(tmpDir);
    expect(await runInitExpectExit(tmpDir, { platform: "node" })).toContain(
      "inline Vite config object",
    );
    expect(snapshotProject(tmpDir)).toBe(before);
  });
});

function snapshotProject(dir: string): string {
  const entries: string[] = [];
  const walk = (currentDir: string): void => {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      const relativePath = path.relative(dir, fullPath).replaceAll(path.sep, "/");
      entries.push(`--- ${relativePath} ---\n${fs.readFileSync(fullPath, "utf-8").trimEnd()}`);
    }
  };
  walk(dir);
  return entries.sort().join("\n\n");
}

function readPluginRscVendoredEdgeBundle(fileName: string): string {
  return fs.readFileSync(
    path.resolve(
      import.meta.dirname,
      "../node_modules/@vitejs/plugin-rsc/dist/vendor/react-server-dom/cjs",
      fileName,
    ),
    "utf-8",
  );
}

function expectConsumedBeforeInitialization(
  source: string,
  functionName: "createMap" | "createSet" | "extractIterator",
  initializationSnippet: string,
): void {
  const start = source.indexOf(`function ${functionName}(response, model) {`);
  expect(start).toBeGreaterThanOrEqual(0);

  const nextFunction = source.indexOf("function ", start + 1);
  const body = nextFunction === -1 ? source.slice(start) : source.slice(start, nextFunction);

  const consumedIndex = body.indexOf("model.$$consumed = !0;");
  const initializationIndex = body.indexOf(initializationSnippet);

  expect(consumedIndex).toBeGreaterThanOrEqual(0);
  expect(initializationIndex).toBeGreaterThanOrEqual(0);
  expect(consumedIndex).toBeLessThan(initializationIndex);
}

/**
 * Create a minimal Next.js-like project structure in a temp directory.
 */
function setupProject(
  dir: string,
  opts: {
    router?: "app" | "pages";
    typeModule?: boolean;
    extraPkg?: Record<string, unknown>;
  } = {},
): void {
  const router = opts.router ?? "app";
  const pkg: Record<string, unknown> = {
    name: "test-project",
    version: "1.0.0",
    dependencies: { react: "^19.0.0", "react-dom": "^19.0.0", next: "^15.0.0" },
    ...opts.extraPkg,
  };
  if (opts.typeModule) {
    pkg.type = "module";
  }

  writeFile(dir, "package.json", JSON.stringify(pkg, null, 2));

  if (router === "app") {
    mkdir(dir, "app");
    writeFile(dir, "app/page.tsx", "export default function Home() { return <div>hi</div> }");
    writeFile(
      dir,
      "app/layout.tsx",
      "export default function Layout({ children }) { return <html><body>{children}</body></html> }",
    );
  } else {
    mkdir(dir, "pages");
    writeFile(dir, "pages/index.tsx", "export default function Home() { return <div>hi</div> }");
  }
}

/** No-op exec for tests — records calls for assertions */
function noopExec(): {
  exec: (cmd: string, opts: { cwd: string; stdio: string }) => string | void;
  calls: Array<{ cmd: string; opts: { cwd: string; stdio: string } }>;
} {
  const calls: Array<{ cmd: string; opts: { cwd: string; stdio: string } }> = [];
  return {
    exec: (cmd: string, opts: { cwd: string; stdio: string }) => {
      calls.push({ cmd, opts });
    },
    calls,
  };
}

/**
 * Run init with a no-op exec and suppressed console output. Existing Wrangler
 * regression fixtures opt into legacy mode; explicit Cloudflare options use cf.
 */
async function runInit(
  dir: string,
  opts: Partial<InitOptions> = {},
): Promise<{
  result: Awaited<ReturnType<typeof init>>;
  execCalls: Array<{ cmd: string }>;
  output: string;
}> {
  const { exec, calls } = noopExec();
  const output: string[] = [];

  // Suppress console output during tests
  const consoleSpy = vi
    .spyOn(console, "log")
    .mockImplementation((...args) => output.push(args.join(" ")));
  const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  // Mock process.exit to prevent test from exiting
  const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null) => {
    throw new Error(`process.exit(${code})`);
  }) as never);

  try {
    const result = await init({
      root: dir,
      skipCheck: true,
      _exec: exec,
      platform: "cloudflare",
      cloudflare: {
        dataCache: "kv",
        cdnCache: "workers-cache",
        imageOptimization: "cloudflare-images",
        legacyWrangler: true,
      },
      ...opts,
    });
    return { result, execCalls: calls, output: output.join("\n") };
  } finally {
    consoleSpy.mockRestore();
    consoleErrSpy.mockRestore();
    exitSpy.mockRestore();
  }
}

/**
 * Run init expecting it to fail (process.exit).
 */
async function runInitExpectExit(dir: string, opts: Partial<InitOptions> = {}): Promise<string> {
  const { exec } = noopExec();

  const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: string | number | null) => {
    throw new Error(`process.exit(${code})`);
  }) as never);

  try {
    await init({
      root: dir,
      skipCheck: true,
      _exec: exec,
      platform: "cloudflare",
      cloudflare: {
        dataCache: "kv",
        cdnCache: "workers-cache",
        imageOptimization: "cloudflare-images",
      },
      ...opts,
    });
    throw new Error("Expected process.exit to be called");
  } catch (e) {
    return (e as Error).message;
  } finally {
    consoleSpy.mockRestore();
    consoleErrSpy.mockRestore();
    exitSpy.mockRestore();
  }
}

beforeEach(() => {
  tmpDir = createTmpDir();
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ─── Unit Tests: generateViteConfig ──────────────────────────────────────────

describe("generateViteConfig", () => {
  it("generates App Router config with RSC plugin", () => {
    const config = generateViteConfig(true);
    expect(config).toContain('import vinext from "vinext"');
    expect(config).toContain("vinext()");
  });

  it("generates Pages Router config without RSC", () => {
    const config = generateViteConfig(false);
    expect(config).toContain('import vinext from "vinext"');
    expect(config).toContain("vinext()");
    expect(config).not.toContain("plugin-rsc");
    expect(config).not.toContain("rsc(");
  });

  it("does not include cloudflare plugin", () => {
    expect(generateViteConfig(true)).not.toContain("cloudflare");
    expect(generateViteConfig(false)).not.toContain("cloudflare");
  });

  it("includes defineConfig import", () => {
    expect(generateViteConfig(true)).toContain("defineConfig");
    expect(generateViteConfig(false)).toContain("defineConfig");
  });

  it("can configure prerender for all routes", () => {
    const config = generateViteConfig(true, true);
    expect(config).toContain('vinext({ prerender: { routes: "*" } })');
  });
});

// ─── Unit Tests: addScripts ──────────────────────────────────────────────────

describe("addScripts", () => {
  it("adds dev:vinext, build:vinext, and start:vinext scripts", () => {
    setupProject(tmpDir, { router: "app" });

    const added = addScripts(tmpDir, 3001);

    expect(added).toContain("dev:vinext");
    expect(added).toContain("build:vinext");
    expect(added).toContain("start:vinext");

    const pkg = readPkg(tmpDir) as { scripts: Record<string, string> };
    expect(pkg.scripts["dev:vinext"]).toBe("vite dev --port 3001");
    expect(pkg.scripts["build:vinext"]).toBe("vite build");
    expect(pkg.scripts["start:vinext"]).toBe("vinext start");
    expect(pkg.scripts["deploy:vinext"]).toBeUndefined();
    expect(pkg.scripts.postinstall).toBeUndefined();
  });

  it("adds deploy:vinext for Cloudflare projects", () => {
    setupProject(tmpDir, { router: "app" });

    const added = addScripts(tmpDir, 3001, "cloudflare");

    expect(added).toContain("deploy:vinext");
    const pkg = readPkg(tmpDir) as { scripts: Record<string, string> };
    expect(pkg.scripts["start:vinext"]).toBe("vite preview");
    expect(pkg.scripts["deploy:vinext"]).toBe("vinext-cloudflare deploy");
  });

  it("adds a separate Response Store deploy script when requested", () => {
    setupProject(tmpDir, { router: "app" });

    const added = addScripts(tmpDir, 3001, "cloudflare", { deployResponseStore: true });

    expect(added).toContain("deploy:response-store");
    const pkg = readPkg(tmpDir) as { scripts: Record<string, string> };
    expect(pkg.scripts["deploy:response-store"]).toBe(
      "cf deploy --prebuilt --mode production --worker test-project-response-store",
    );
  });

  it("supports standard script names without a dev port for fresh scaffolds", () => {
    setupProject(tmpDir, { router: "app" });

    const added = addScripts(tmpDir, false, "cloudflare", { scriptNames: "standard" });

    expect(added).toEqual(["dev", "build", "start", "deploy"]);
    const pkg = readPkg(tmpDir) as { scripts: Record<string, string> };
    expect(pkg.scripts).toEqual({
      dev: "vite dev",
      build: "vite build",
      start: "vite preview",
      deploy: "vinext-cloudflare deploy",
    });
  });

  it("adds the warm CDN cache flag to deploy:vinext when requested", () => {
    setupProject(tmpDir, { router: "app" });

    const added = addScripts(tmpDir, 3001, "cloudflare", { warmCdnCache: true });

    expect(added).toContain("deploy:vinext");
    const pkg = readPkg(tmpDir) as { scripts: Record<string, string> };
    expect(pkg.scripts["deploy:vinext"]).toBe("vinext-cloudflare deploy --warm-cache");
  });

  it("uses custom port", () => {
    setupProject(tmpDir, { router: "app" });

    addScripts(tmpDir, 4000);

    const pkg = readPkg(tmpDir) as { scripts: Record<string, string> };
    expect(pkg.scripts["dev:vinext"]).toBe("vite dev --port 4000");
  });

  it.each([false, true])("does not overwrite existing scripts (legacy: %s)", (legacyWrangler) => {
    setupProject(tmpDir, {
      router: "app",
      extraPkg: {
        scripts: {
          "dev:vinext": "custom-command",
          "deploy:vinext": "custom-deploy",
          "deploy:response-store": "custom-response-store-deploy",
        },
      },
    });

    const added = addScripts(tmpDir, 3001, "cloudflare", {
      deployResponseStore: true,
      legacyWrangler,
    });

    expect(added).not.toContain("dev:vinext");
    expect(added).not.toContain("deploy:vinext");
    expect(added).toContain("build:vinext");
    expect(added).toContain("start:vinext");

    const pkg = readPkg(tmpDir) as { scripts: Record<string, string> };
    expect(pkg.scripts["dev:vinext"]).toBe("custom-command");
    expect(pkg.scripts["start:vinext"]).toBe(
      legacyWrangler ? "wrangler dev --config dist/server/wrangler.json" : "vite preview",
    );
    expect(pkg.scripts["deploy:vinext"]).toBe("custom-deploy");
    expect(pkg.scripts["deploy:response-store"]).toBe("custom-response-store-deploy");
  });

  it("migrates only scripts generated by older vinext versions", () => {
    setupProject(tmpDir, {
      router: "app",
      extraPkg: {
        scripts: {
          "dev:vinext": "vinext dev --port 4000",
          "build:vinext": "vinext build",
          "start:vinext": "custom-start",
        },
      },
    });

    expect(addScripts(tmpDir, undefined)).toEqual(["dev:vinext", "build:vinext"]);
    expect((readPkg(tmpDir) as { scripts: Record<string, string> }).scripts).toMatchObject({
      "dev:vinext": "vite dev --port 4000",
      "build:vinext": "vite build",
      "start:vinext": "custom-start",
    });
  });

  it("uses an explicit init port when migrating a generated dev script", async () => {
    setupProject(tmpDir, {
      router: "app",
      extraPkg: { scripts: { "dev:vinext": "vinext dev --port 4000" } },
    });

    await runInit(tmpDir, { port: 5000 });

    expect((readPkg(tmpDir) as { scripts: Record<string, string> }).scripts["dev:vinext"]).toBe(
      "vite dev --port 5000",
    );
  });

  it("creates scripts object if missing", () => {
    writeFile(tmpDir, "package.json", JSON.stringify({ name: "test" }));

    const added = addScripts(tmpDir, 3001);

    expect(added).toContain("dev:vinext");
    const pkg = readPkg(tmpDir) as { scripts: Record<string, string> };
    expect(pkg.scripts["dev:vinext"]).toBeDefined();
  });

  it("returns empty array when no package.json", () => {
    const added = addScripts(tmpDir, 3001);
    expect(added).toEqual([]);
  });
});

// ─── Unit Tests: getInitDeps / isDepInstalled ────────────────────────────────

describe("getInitDeps", () => {
  it("returns vinext + vite + @vitejs/plugin-react + App Router deps for App Router", () => {
    const deps = getInitDeps(true, "cloudflare");
    expect(deps).toContain("vinext");
    expect(deps).toContain("vite@^8");
    expect(deps).toContain("@vitejs/plugin-react");
    expect(deps).toContain("@vitejs/plugin-rsc");
    expect(deps).toContain("react-server-dom-webpack");
  });

  it("returns vinext + vite + @vitejs/plugin-react for Pages Router", () => {
    const deps = getInitDeps(false, "cloudflare");
    expect(deps).toContain("vinext");
    expect(deps).toContain("vite@^8");
    expect(deps).toContain("@vitejs/plugin-react");
    expect(deps).not.toContain("@vitejs/plugin-rsc");
    expect(deps).not.toContain("react-server-dom-webpack");
  });

  it("adds Cloudflare deployment dependencies for the Cloudflare platform", () => {
    const deps = getInitDeps(true, "cloudflare");
    expect(deps).toContain("@cloudflare/vite-plugin@^2");
    expect(deps).toContain("cf@latest");
    expect(deps).not.toContain("wrangler");
    expect(deps).toContain("@vinext/cloudflare");
  });

  it("adds the deployable Response Store package for service-binding mode", () => {
    const deps = getInitDeps(true, "cloudflare", {
      dataCache: "none",
      cdnCache: "response-store",
      imageOptimization: "none",
      responseStoreMode: "service-binding",
    });
    expect(deps).toContain("@cloudflare/workers-response-store");
    expect(
      getInitDeps(true, "cloudflare", {
        dataCache: "none",
        cdnCache: "response-store",
        imageOptimization: "none",
        responseStoreMode: "self-contained",
      }),
    ).not.toContain("@cloudflare/workers-response-store");
  });

  it("does not add Cloudflare dependencies for the Node platform", () => {
    const deps = getInitDeps(true, "node");
    expect(deps).not.toContain("@cloudflare/vite-plugin");
    expect(deps).not.toContain("wrangler");
  });
});

/** Helper: create a fake resolvable package in node_modules */
function setupFakePackage(dir: string, name: string, version: string): void {
  const packageDir = path.join(dir, "node_modules", name);
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(
    path.join(packageDir, "package.json"),
    JSON.stringify({ name, version, main: "index.js" }),
  );
  fs.writeFileSync(path.join(packageDir, "index.js"), "");
}

function setupFakeReact(dir: string, version: string): void {
  setupFakePackage(dir, "react", version);
}

describe("getReactUpgradeDeps", () => {
  it("returns react@latest + react-dom@latest when React is below the RSDW security floor", () => {
    setupProject(tmpDir, { router: "app" });
    setupFakeReact(tmpDir, "19.3.0");

    const deps = getReactUpgradeDeps(tmpDir);
    expect(deps).toEqual(["react@latest", "react-dom@latest"]);
  });

  it("returns empty array when React is new enough", () => {
    setupProject(tmpDir, { router: "app" });
    setupFakeReact(tmpDir, "19.3.1");

    const deps = getReactUpgradeDeps(tmpDir);
    expect(deps).toEqual([]);
  });

  it("returns empty array when React is a newer minor version", () => {
    setupProject(tmpDir, { router: "app" });
    setupFakeReact(tmpDir, "19.4.0");

    const deps = getReactUpgradeDeps(tmpDir);
    expect(deps).toEqual([]);
  });

  it("does not replace an installed React canary above the floor during a normal build", () => {
    setupProject(tmpDir, { router: "app" });
    setupFakeReact(tmpDir, "19.4.0-canary-a1b2c3d4-20261101");

    expect(getReactUpgradeDeps(tmpDir)).toEqual([]);
  });

  it("still upgrades installed canaries below the RSDW security floor", () => {
    setupProject(tmpDir, { router: "app" });
    setupFakeReact(tmpDir, "19.3.0-canary-07dde64d-20261013");

    expect(getReactUpgradeDeps(tmpDir)).toEqual(["react@latest", "react-dom@latest"]);
  });

  it("upgrades an installed RSDW below the floor together with React", () => {
    setupProject(tmpDir, { router: "app" });
    setupFakeReact(tmpDir, "19.3.1");
    setupFakePackage(tmpDir, "react-server-dom-webpack", "19.3.0");

    expect(getReactUpgradeDeps(tmpDir)).toEqual([
      "react@latest",
      "react-dom@latest",
      "react-server-dom-webpack@latest",
    ]);
  });

  it("leaves an installed RSDW at the floor alone", () => {
    setupProject(tmpDir, { router: "app" });
    setupFakeReact(tmpDir, "19.3.1");
    setupFakePackage(tmpDir, "react-server-dom-webpack", "19.3.1");

    expect(getReactUpgradeDeps(tmpDir)).toEqual([]);
  });

  it("upgrades an installed React DOM below the floor", () => {
    setupProject(tmpDir, { router: "app" });
    setupFakeReact(tmpDir, "19.3.1");
    setupFakePackage(tmpDir, "react-dom", "19.3.0");

    expect(getReactUpgradeDeps(tmpDir)).toEqual(["react@latest", "react-dom@latest"]);
  });

  it("returns upgrade deps when React major is below 19", () => {
    setupProject(tmpDir, { router: "app" });
    setupFakeReact(tmpDir, "18.3.1");

    const deps = getReactUpgradeDeps(tmpDir);
    expect(deps).toEqual(["react@latest", "react-dom@latest"]);
  });

  it("returns empty array when node_modules/react does not exist", () => {
    setupProject(tmpDir, { router: "app" });
    const deps = getReactUpgradeDeps(tmpDir);
    expect(deps).toEqual([]);
  });
});

describe("@vitejs/plugin-rsc vendored React Flight protections", () => {
  // Regression for CVE-2026-23869. plugin-rsc vendors its own Flight decoder,
  // so the fix must be present in the vendored edge bundle that vinext uses.
  // React fix: https://github.com/facebook/react/pull/36236
  for (const fileName of [
    "react-server-dom-webpack-server.edge.development.js",
    "react-server-dom-webpack-server.edge.production.js",
  ]) {
    it(`${fileName} marks outlined containers consumed before materializing them`, () => {
      const source = readPluginRscVendoredEdgeBundle(fileName);

      expectConsumedBeforeInitialization(source, "createMap", "new Map(model)");
      expectConsumedBeforeInitialization(source, "createSet", "new Set(model)");
      expectConsumedBeforeInitialization(source, "extractIterator", "model[Symbol.iterator]()");
    });
  }
});

describe("isDepInstalled", () => {
  it("returns true when dep is in dependencies", () => {
    setupProject(tmpDir, { router: "app" });
    expect(isDepInstalled(tmpDir, "react")).toBe(true);
  });

  it("returns true when dep is in devDependencies", () => {
    setupProject(tmpDir, {
      router: "app",
      extraPkg: { devDependencies: { vite: "^7.0.0" } },
    });
    expect(isDepInstalled(tmpDir, "vite")).toBe(true);
  });

  it("returns false when dep is not installed", () => {
    setupProject(tmpDir, { router: "app" });
    expect(isDepInstalled(tmpDir, "vite")).toBe(false);
  });

  it("returns false when no package.json", () => {
    expect(isDepInstalled(tmpDir, "vite")).toBe(false);
  });

  it.each(["^8.4.0", "~8.3.2", "8.3.0", "8.x", "8"])(
    "treats declared vite %s as meeting vite@^8",
    (declared) => {
      setupProject(tmpDir, { router: "app", extraPkg: { devDependencies: { vite: declared } } });
      expect(isDepInstalled(tmpDir, "vite@^8")).toBe(true);
    },
  );

  it.each([
    "^7.0.0",
    "7.3.1",
    "^9.0.0",
    ">=8.1",
    "<8",
    "<=7.3.1",
    ">=7 <8",
    "^7 || ^8",
    "8.0.0-beta.1",
    "latest",
  ])("upgrades declared vite %s for vite@^8", (declared) => {
    setupProject(tmpDir, { router: "app", extraPkg: { devDependencies: { vite: declared } } });
    expect(isDepInstalled(tmpDir, "vite@^8")).toBe(false);
  });

  it.each(["catalog:", "workspace:*", "npm:@voidzero-dev/vite-plus-core@latest"])(
    "keeps a declared vite protocol spec (%s)",
    (declared) => {
      setupProject(tmpDir, { router: "app", extraPkg: { devDependencies: { vite: declared } } });
      expect(isDepInstalled(tmpDir, "vite@^8")).toBe(true);
    },
  );

  it.each(["2.0.0-rc.9", "^2.0.0-rc.0"])(
    "upgrades a declared @cloudflare/vite-plugin prerelease %s for ^2",
    (declared) => {
      setupProject(tmpDir, {
        router: "app",
        extraPkg: { devDependencies: { "@cloudflare/vite-plugin": declared } },
      });
      expect(isDepInstalled(tmpDir, "@cloudflare/vite-plugin@^2")).toBe(false);
    },
  );
});

// ─── Integration: init() ─────────────────────────────────────────────────────

describe("init — basic functionality", () => {
  it("generates vite.config.ts for App Router project", async () => {
    setupProject(tmpDir, { router: "app" });

    const { result } = await runInit(tmpDir);

    expect(result.generatedViteConfig).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "vite.config.ts"))).toBe(true);

    const config = readFile(tmpDir, "vite.config.ts");
    expect(config).toContain('import vinext from "vinext"');
  });

  it("generates vite.config.ts for Pages Router project", async () => {
    setupProject(tmpDir, { router: "pages" });

    const { result } = await runInit(tmpDir);

    expect(result.generatedViteConfig).toBe(true);
    const config = readFile(tmpDir, "vite.config.ts");
    expect(config).toContain("vinext({");
    expect(config).toContain("data: kvDataAdapter()");
    expect(config).toContain("cdn: workersCacheCdnAdapter()");
    expect(config).not.toContain("plugin-rsc");
  });

  it("generates Cloudflare deployment scaffolding by default", async () => {
    setupProject(tmpDir, { router: "app" });

    const { result } = await runInit(tmpDir);

    expect(result.platform).toBe("cloudflare");
    expect(result.generatedPlatformFiles).toEqual(["wrangler.jsonc"]);
    expect(readFile(tmpDir, "vite.config.ts")).toContain("@cloudflare/vite-plugin");
    expect(readFile(tmpDir, "vite.config.ts")).toContain("data: kvDataAdapter()");
    expect(readFile(tmpDir, "vite.config.ts")).toContain("cdn: workersCacheCdnAdapter()");
    expect(fs.existsSync(path.join(tmpDir, "worker", "index.ts"))).toBe(false);
    expect(JSON.parse(readFile(tmpDir, "wrangler.jsonc")).cache).toBeUndefined();
    expect(JSON.parse(readFile(tmpDir, "wrangler.jsonc"))).toMatchObject({
      main: "vinext/server/fetch-handler",
      version_metadata: { binding: "CF_VERSION_METADATA" },
    });
  });

  it("uses the built-in fetch handler for Pages Router Cloudflare init", async () => {
    setupProject(tmpDir, { router: "pages" });

    const { result } = await runInit(tmpDir, { platform: "cloudflare" });

    expect(result.generatedPlatformFiles).toEqual(["wrangler.jsonc"]);
    expect(fs.existsSync(path.join(tmpDir, "worker", "index.ts"))).toBe(false);
    expect(JSON.parse(readFile(tmpDir, "wrangler.jsonc"))).toMatchObject({
      main: "vinext/server/fetch-handler",
    });
  });

  it("generates a collocated Response Store Wrangler config", async () => {
    setupProject(tmpDir, { router: "app" });

    const { result, output } = await runInit(tmpDir, {
      install: false,
      cloudflare: {
        legacyWrangler: true,
        dataCache: "none",
        cdnCache: "response-store",
        imageOptimization: "none",
        responseStoreMode: "service-binding",
      },
    });

    expect(result.generatedPlatformFiles).toEqual([
      "wrangler.jsonc",
      "wrangler.response-store.jsonc",
    ]);
    expect(JSON.parse(readFile(tmpDir, "wrangler.jsonc"))).toMatchObject({
      cache: { enabled: false },
      services: [
        {
          binding: "RESPONSE_STORE",
          service: "test-project-response-store",
          entrypoint: "ResponseStoreService",
        },
      ],
    });
    expect(JSON.parse(readFile(tmpDir, "wrangler.response-store.jsonc"))).toMatchObject({
      name: "test-project-response-store",
      main: "./node_modules/@cloudflare/workers-response-store/dist/service.js",
      exports: {
        CacheMetadata: { type: "durable-object", storage: "sqlite" },
      },
      r2_buckets: [{ binding: "CACHE_BODIES" }],
    });
    expect(
      JSON.parse(readFile(tmpDir, "wrangler.response-store.jsonc")).migrations,
    ).toBeUndefined();
    expect(
      (readPkg(tmpDir) as { dependencies: Record<string, string> }).dependencies[
        "@cloudflare/workers-response-store"
      ],
    ).toBe("latest");
    expect(
      (readPkg(tmpDir) as { scripts: Record<string, string> }).scripts["deploy:response-store"],
    ).toBe("wrangler deploy --config wrangler.response-store.jsonc");
    expect(output).toContain("run deploy:response-store");
  });

  // Earlier releases enabled the Worker-wide cache; init now generates it disabled.
  it.each([{ cache: { enabled: true } }, { cache: { enabled: false } }, {}])(
    "uses an existing Response Store config without rewriting its resource names (%j)",
    async (cacheConfig) => {
      setupProject(tmpDir, { router: "app" });
      const responseStoreConfig = `${JSON.stringify(
        {
          name: "shared-response-store",
          main: "./node_modules/@cloudflare/workers-response-store/dist/service.js",
          compatibility_date: "2026-09-14",
          ...cacheConfig,
          exports: {
            ResponseStoreBinding: { cache: { enabled: true } },
            CacheMetadata: { type: "durable-object", storage: "sqlite" },
          },
          r2_buckets: [{ binding: "CACHE_BODIES", bucket_name: "shared-cache-bodies" }],
          durable_objects: {
            bindings: [{ name: "CACHE_METADATA", class_name: "CacheMetadata" }],
          },
        },
        null,
        2,
      )}\n`;
      writeFile(tmpDir, "wrangler.response-store.jsonc", responseStoreConfig);

      await runInit(tmpDir, {
        install: false,
        cloudflare: {
          legacyWrangler: true,
          dataCache: "none",
          cdnCache: "response-store",
          imageOptimization: "none",
          responseStoreMode: "service-binding",
        },
      });

      expect(readFile(tmpDir, "wrangler.response-store.jsonc")).toBe(responseStoreConfig);
      expect(JSON.parse(readFile(tmpDir, "wrangler.jsonc")).services).toContainEqual({
        binding: "RESPONSE_STORE",
        service: "shared-response-store",
        entrypoint: "ResponseStoreService",
      });
    },
  );

  it("rejects a Response Store config with an invalid cache block before mutating the project", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(
      tmpDir,
      "wrangler.response-store.jsonc",
      JSON.stringify({
        name: "shared-response-store",
        main: "./node_modules/@cloudflare/workers-response-store/dist/service.js",
        compatibility_date: "2026-09-14",
        cache: { enabled: "yes" },
        exports: {
          ResponseStoreBinding: { cache: { enabled: true } },
          CacheMetadata: { type: "durable-object", storage: "sqlite" },
        },
        r2_buckets: [{ binding: "CACHE_BODIES", bucket_name: "shared-cache-bodies" }],
        durable_objects: {
          bindings: [{ name: "CACHE_METADATA", class_name: "CacheMetadata" }],
        },
      }),
    );
    const before = snapshotProject(tmpDir);

    await expect(
      runInit(tmpDir, {
        install: false,
        cloudflare: {
          legacyWrangler: true,
          dataCache: "none",
          cdnCache: "response-store",
          imageOptimization: "none",
          responseStoreMode: "service-binding",
        },
      }),
    ).rejects.toThrow("is missing required Response Store bindings");
    expect(snapshotProject(tmpDir)).toBe(before);
  });

  it("rejects a Response Store config without ctx.exports before mutating the project", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(
      tmpDir,
      "wrangler.response-store.jsonc",
      JSON.stringify({
        name: "shared-response-store",
        main: "./node_modules/@cloudflare/workers-response-store/dist/service.js",
        compatibility_date: "2025-01-01",
        cache: { enabled: true },
        exports: {
          ResponseStoreBinding: { cache: { enabled: true } },
          CacheMetadata: { type: "durable-object", storage: "sqlite" },
        },
        r2_buckets: [{ binding: "CACHE_BODIES", bucket_name: "shared-cache-bodies" }],
        durable_objects: {
          bindings: [{ name: "CACHE_METADATA", class_name: "CacheMetadata" }],
        },
      }),
    );
    const before = snapshotProject(tmpDir);

    await expect(
      runInit(tmpDir, {
        install: false,
        cloudflare: {
          legacyWrangler: true,
          dataCache: "none",
          cdnCache: "response-store",
          imageOptimization: "none",
          responseStoreMode: "service-binding",
        },
      }),
    ).rejects.toThrow("must enable ctx.exports");
    expect(snapshotProject(tmpDir)).toBe(before);
  });

  it("rejects malformed standalone Response Store config before mutating the project", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "wrangler.response-store.jsonc", `{ "name": "broken",\n`);
    const before = snapshotProject(tmpDir);

    await expect(
      runInit(tmpDir, {
        install: false,
        cloudflare: {
          legacyWrangler: true,
          dataCache: "none",
          cdnCache: "response-store",
          imageOptimization: "none",
          responseStoreMode: "service-binding",
        },
      }),
    ).rejects.toThrow("Could not parse wrangler.response-store.jsonc");
    expect(snapshotProject(tmpDir)).toBe(before);
  });

  it("does not configure prerender unless opted in", async () => {
    setupProject(tmpDir, { router: "app" });

    await runInit(tmpDir);

    expect(readFile(tmpDir, "vite.config.ts")).not.toContain("prerender:");
  });

  it("configures legacy Wrangler prerendering when the Static Assets cache is selected", async () => {
    setupProject(tmpDir, { router: "app" });

    await runInit(tmpDir, {
      cloudflare: {
        dataCache: "none",
        cdnCache: "static-assets",
        imageOptimization: "none",
        legacyWrangler: true,
      },
    });

    const config = readFile(tmpDir, "vite.config.ts");
    expect(config).toContain("cdn: staticAssetsAdapter()");
    expect(config).toContain('prerender: { routes: "*" }');
    expect(JSON.parse(readFile(tmpDir, "wrangler.jsonc"))).toMatchObject({
      assets: { directory: "dist/client", binding: "ASSETS" },
    });
  });

  it("configures the typed cf asset binding to protect packaged prerender entries", async () => {
    setupProject(tmpDir, { router: "app" });

    await runInit(tmpDir, {
      cloudflare: {
        dataCache: "none",
        cdnCache: "static-assets",
        imageOptimization: "none",
      },
    });

    const vite = readFile(tmpDir, "vite.config.ts");
    expect(vite).toContain("cdn: staticAssetsAdapter()");
    expect(vite).toContain('prerender: { routes: "*" }');
    expect(vite).not.toContain("clientOutDir:");
    const config = readFile(tmpDir, "cloudflare.config.ts");
    expect(config).toContain(
      [
        "    assets: {",
        '      htmlHandling: "none",',
        '      notFoundHandling: "none",',
        '      runWorkerFirst: ["/*", "!/_next/static/*", "!/*/_next/static/*"],',
        "    },",
      ].join("\n"),
    );
    expect(config).toContain("ASSETS: bindings.assets()");
    expect(fs.existsSync(path.join(tmpDir, "wrangler.jsonc"))).toBe(false);
  });

  it.each(["ASSETS", "STATIC"])(
    "rejects Static Assets init on an existing typed config without mutating its %s binding",
    async (binding) => {
      setupProject(tmpDir, { router: "app" });
      writeFile(
        tmpDir,
        "cloudflare.config.ts",
        `import { bindings, defineConfig, defineWorker } from "cf/config";
export default defineConfig({ worker: defineWorker({ name: "test-app", env: { ${binding}: bindings.assets() } }) });
`,
      );
      writeFile(
        tmpDir,
        "vite.config.ts",
        `import vinext from "vinext";
import { staticAssetsAdapter } from "@vinext/cloudflare/cache/static-assets-adapter";
export default { plugins: [vinext({ cache: { cdn: staticAssetsAdapter({ binding: "${binding}" }) } })] };
`,
      );
      const before = snapshotProject(tmpDir);

      await expect(
        runInit(tmpDir, {
          cloudflare: {
            dataCache: "none",
            cdnCache: "static-assets",
            imageOptimization: "none",
          },
        }),
      ).rejects.toThrow("Static Assets cache setup for an existing cloudflare.config.ts");

      expect(snapshotProject(tmpDir)).toBe(before);
    },
  );

  it.each(["app", "pages"] as const)(
    "preserves custom Wrangler assets for the %s Static Assets cache",
    async (router) => {
      setupProject(tmpDir, { router });
      writeFile(
        tmpDir,
        "wrangler.jsonc",
        JSON.stringify({
          main: "vinext/server/fetch-handler",
          assets: { directory: "build/client", not_found_handling: "none", binding: "STATIC" },
        }),
      );

      await runInit(tmpDir, {
        cloudflare: {
          dataCache: "none",
          cdnCache: "static-assets",
          imageOptimization: "none",
          legacyWrangler: true,
        },
      });

      expect(readFile(tmpDir, "vite.config.ts")).toContain(
        'cdn: staticAssetsAdapter({ binding: "STATIC" })',
      );
      expect(readFile(tmpDir, "vite.config.ts")).toContain('clientOutDir: "build/client"');
      if (router === "pages") {
        expect(readFile(tmpDir, "vite.config.ts")).toContain(
          'client: { build: { outDir: "build/client" } }',
        );
        expect(readFile(tmpDir, "vite.config.ts")).toContain(
          'ssr: { build: { outDir: "dist/server" } }',
        );
        expect(readFile(tmpDir, "vite.config.ts")).toContain(
          'cloudflare({ viteEnvironment: { name: "ssr" } })',
        );
      }
      expect(JSON.parse(readFile(tmpDir, "wrangler.jsonc")).assets.binding).toBe("STATIC");
    },
  );

  it("does not replace an existing custom CDN adapter with Static Assets", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(
      tmpDir,
      "vite.config.ts",
      `import vinext from "vinext";
import { customCdn } from "./custom-cache.js";
export default { plugins: [vinext({ cache: { cdn: customCdn() } })] };
`,
    );
    const before = snapshotProject(tmpDir);

    await expect(
      runInit(tmpDir, {
        cloudflare: {
          dataCache: "none",
          cdnCache: "static-assets",
          imageOptimization: "none",
        },
      }),
    ).rejects.toThrow("does not match the selected Static Assets cache");
    expect(snapshotProject(tmpDir)).toBe(before);
  });

  it.each([false, true])(
    "configures Static Assets for Pages Router projects (legacy Wrangler: %s)",
    async (legacyWrangler) => {
      setupProject(tmpDir, { router: "pages" });

      await runInit(tmpDir, {
        cloudflare: {
          dataCache: "none",
          cdnCache: "static-assets",
          imageOptimization: "none",
          legacyWrangler,
        },
      });

      const vite = readFile(tmpDir, "vite.config.ts");
      expect(vite).toContain("cdn: staticAssetsAdapter()");
      expect(vite).toContain('prerender: { routes: "*" }');
      if (legacyWrangler) {
        expect(JSON.parse(readFile(tmpDir, "wrangler.jsonc"))).toMatchObject({
          assets: {
            directory: "dist/client",
            binding: "ASSETS",
            run_worker_first: ["/*", "!/_next/static/*", "!/*/_next/static/*"],
          },
        });
      } else {
        const config = readFile(tmpDir, "cloudflare.config.ts");
        expect(config).toContain("ASSETS: bindings.assets()");
        expect(config).toContain(
          'runWorkerFirst: ["/*", "!/_next/static/*", "!/*/_next/static/*"]',
        );
      }
    },
  );

  it("generates Node vite.config.ts with prerender when opted in", async () => {
    setupProject(tmpDir, { router: "pages" });

    await runInit(tmpDir, { platform: "node", prerender: true });

    expect(readFile(tmpDir, "vite.config.ts")).toContain('vinext({ prerender: { routes: "*" } })');
  });

  it.each([false, true])(
    "configures prerender and warns when not served (legacy Wrangler: %s)",
    async (legacyWrangler) => {
      setupProject(tmpDir, { router: "app" });
      const { output } = await runInit(tmpDir, {
        prerender: true,
        cloudflare: {
          dataCache: "none",
          cdnCache: "none",
          imageOptimization: "none",
          legacyWrangler,
        },
      });
      expect(readFile(tmpDir, "vite.config.ts")).toContain('prerender: { routes: "*" }');
      expect(output).toContain(
        "Pre-rendered routes are built, but Cloudflare deploys do not serve them.",
      );
    },
  );

  it.each([false, true])(
    "does not warn about unserved Static Assets prerendering (legacy Wrangler: %s)",
    async (legacyWrangler) => {
      setupProject(tmpDir, { router: "app" });
      const { output } = await runInit(tmpDir, {
        prerender: true,
        cloudflare: {
          dataCache: "none",
          cdnCache: "static-assets",
          imageOptimization: "none",
          legacyWrangler,
        },
      });
      expect(readFile(tmpDir, "vite.config.ts")).toContain('prerender: { routes: "*" }');
      expect(output).not.toContain("Cloudflare deploys do not serve them");
    },
  );

  it.each([false, true])(
    "leaves KV provisioning to Cloudflare (legacy Wrangler: %s)",
    async (legacyWrangler) => {
      setupProject(tmpDir, { router: "app" });
      const { output } = await runInit(tmpDir, {
        cloudflare: {
          dataCache: "kv",
          cdnCache: "workers-cache",
          imageOptimization: "none",
          legacyWrangler,
        },
      });
      const config = readFile(tmpDir, legacyWrangler ? "wrangler.jsonc" : "cloudflare.config.ts");
      if (legacyWrangler) {
        expect(JSON.parse(config).kv_namespaces).toEqual([{ binding: "VINEXT_KV_CACHE" }]);
      } else {
        expect(config).toContain("VINEXT_KV_CACHE: bindings.kv()");
      }
      expect(config).not.toContain("<your-kv-namespace-id>");
      expect(output).not.toContain("Cloudflare setup is incomplete");
      expect(output).not.toContain("Copy");
    },
  );

  it.each([false, true])(
    "uses the --name Worker name in generated config (legacy Wrangler: %s)",
    async (legacyWrangler) => {
      setupProject(tmpDir, { router: "app" });
      await runInit(tmpDir, {
        cloudflare: {
          dataCache: "none",
          cdnCache: "none",
          imageOptimization: "none",
          legacyWrangler,
          name: "storefront-production",
        },
      });
      const config = readFile(tmpDir, legacyWrangler ? "wrangler.jsonc" : "cloudflare.config.ts");
      if (legacyWrangler) {
        expect(JSON.parse(config).name).toBe("storefront-production");
      } else {
        expect(config).toContain('name: "storefront-production"');
      }
      expect(config).not.toContain("test-project");
    },
  );

  it("names the Response Store Worker and its deploy script after --name", async () => {
    setupProject(tmpDir, { router: "app" });
    await runInit(tmpDir, {
      cloudflare: {
        dataCache: "none",
        cdnCache: "response-store",
        responseStoreMode: "service-binding",
        imageOptimization: "none",
        name: "storefront-production",
      },
    });
    const config = readFile(tmpDir, "cloudflare.config.ts");
    expect(config).toContain('name: "storefront-production-response-store"');
    expect(config).not.toContain("test-project");
    const pkg = readPkg(tmpDir) as { scripts: Record<string, string> };
    expect(pkg.scripts["deploy:response-store"]).toBe(
      "cf deploy --prebuilt --mode production --worker storefront-production-response-store",
    );
  });

  it.each([
    [false, "cloudflare.config.ts"],
    [true, "wrangler.jsonc"],
  ])(
    "warns that --name is not applied to an existing config (legacy Wrangler: %s, existing %s)",
    async (legacyWrangler, existingConfig) => {
      setupProject(tmpDir, { router: "app" });
      writeFile(
        tmpDir,
        existingConfig,
        legacyWrangler ? `{ "name": "existing" }\n` : `export default { name: "existing" };\n`,
      );

      const { output } = await runInit(tmpDir, {
        cloudflare: {
          dataCache: "none",
          cdnCache: "none",
          imageOptimization: "none",
          legacyWrangler,
          name: "storefront-production",
        },
      });

      expect(output).toContain(
        `Kept the Worker name in the existing ${existingConfig}; --name was not applied, so update it there if it should be "storefront-production"`,
      );
      const config = readFile(tmpDir, existingConfig);
      if (legacyWrangler) {
        expect(JSON.parse(config).name).toBe("existing");
      } else {
        expect(config).toBe(`export default { name: "existing" };\n`);
      }
    },
  );

  it("does not name the Response Store deploy script after --name when cloudflare.config.ts exists", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(
      tmpDir,
      "cloudflare.config.ts",
      `export const responseStoreServiceBinding = { name: "existing-response-store" };\nexport default { name: "existing" };\n`,
    );

    await runInit(tmpDir, {
      cloudflare: {
        dataCache: "none",
        cdnCache: "response-store",
        responseStoreMode: "service-binding",
        imageOptimization: "none",
        name: "storefront-production",
      },
    });

    const pkg = readPkg(tmpDir) as { scripts: Record<string, string> };
    expect(pkg.scripts["deploy:response-store"]).toBe(
      "cf deploy --prebuilt --mode production --worker test-project-response-store",
    );
  });

  it.each(["", "Storefront", "store front", "-storefront", "a".repeat(64)])(
    "rejects the invalid programmatic Worker name %j before changing files",
    async (name) => {
      setupProject(tmpDir, { router: "app" });
      const before = snapshotProject(tmpDir);

      await expect(
        runInit(tmpDir, {
          cloudflare: {
            dataCache: "none",
            cdnCache: "none",
            imageOptimization: "none",
            name,
          },
        }),
      ).rejects.toThrow("Invalid --name value");

      expect(snapshotProject(tmpDir)).toBe(before);
    },
  );

  it("omits KV setup steps when Wrangler already has a namespace ID", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(
      tmpDir,
      "wrangler.jsonc",
      `{
  "kv_namespaces": [{ "binding": "VINEXT_KV_CACHE", "id": "existing-id" }]
}\n`,
    );

    const { output } = await runInit(tmpDir);

    expect(output).not.toContain(
      "Cloudflare setup is incomplete until you finish KV configuration:",
    );
    expect(output).not.toContain("npx wrangler kv namespace create VINEXT_KV_CACHE");
    expect(output).not.toContain("<your-kv-namespace-id>");
    expect(JSON.parse(readFile(tmpDir, "wrangler.jsonc")).kv_namespaces).toEqual([
      { binding: "VINEXT_KV_CACHE", id: "existing-id" },
    ]);
  });

  it("adds an autoprovisioned KV binding to an existing wrangler.json", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "wrangler.json", `{ "name": "existing" }\n`);

    const { output } = await runInit(tmpDir);

    expect(JSON.parse(readFile(tmpDir, "wrangler.json")).kv_namespaces).toEqual([
      { binding: "VINEXT_KV_CACHE" },
    ]);
    expect(output).not.toContain("Cloudflare setup is incomplete");
  });

  it("omits KV setup steps when the binding exists without an ID", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(
      tmpDir,
      "wrangler.jsonc",
      `{
  "kv_namespaces": [{ "binding": "VINEXT_KV_CACHE" }]
}\n`,
    );

    const { output } = await runInit(tmpDir);

    expect(output).not.toContain("Cloudflare setup is incomplete");
    expect(JSON.parse(readFile(tmpDir, "wrangler.jsonc")).kv_namespaces).toEqual([
      { binding: "VINEXT_KV_CACHE" },
    ]);
  });

  it("omits KV setup steps when the data cache is disabled", async () => {
    setupProject(tmpDir, { router: "app" });

    const { output } = await runInit(tmpDir, {
      cloudflare: {
        dataCache: "none",
        cdnCache: "data-cache",
        imageOptimization: "cloudflare-images",
      },
    });

    expect(output).not.toContain(
      "Cloudflare setup is incomplete until you finish KV configuration:",
    );
    expect(output).not.toContain("npx wrangler kv namespace create VINEXT_KV_CACHE");
  });

  it("keeps Node init free of Cloudflare scaffolding", async () => {
    setupProject(tmpDir, { router: "pages" });

    const { result } = await runInit(tmpDir, { platform: "node" });

    expect(result.platform).toBe("node");
    expect(result.generatedPlatformFiles).toEqual([]);
    expect(readFile(tmpDir, "vite.config.ts")).not.toContain("@cloudflare/vite-plugin");
    expect(fs.existsSync(path.join(tmpDir, "wrangler.jsonc"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "worker", "index.ts"))).toBe(false);
  });

  it("generates Wrangler config alongside cloudflare.config.ts", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "cloudflare.config.ts", "export default {};\n");

    const { result } = await runInit(tmpDir);

    expect(result.generatedPlatformFiles).toContain("wrangler.jsonc");
    expect(JSON.parse(readFile(tmpDir, "wrangler.jsonc"))).toMatchObject({
      main: "vinext/server/fetch-handler",
    });
    expect(readFile(tmpDir, "cloudflare.config.ts")).toBe("export default {};\n");
  });

  it("defaults to typed Cloudflare config without Wrangler for both routers", async () => {
    for (const router of ["app", "pages"] as const) {
      const root = path.join(tmpDir, router);
      fs.mkdirSync(root);
      setupProject(root, { router });
      const { result } = await runInit(root, {
        install: false,
        cloudflare: {
          dataCache: "none",
          cdnCache: "none",
          imageOptimization: "cloudflare-images",
        },
      });
      expect(result.generatedPlatformFiles).toEqual(["cloudflare.config.ts"]);
      expect(fs.existsSync(path.join(root, "wrangler.jsonc"))).toBe(false);
      const config = readFile(root, "cloudflare.config.ts");
      expect(config).toContain('entrypoint: "vinext/server/fetch-handler"');
      expect(config).toContain("ASSETS: bindings.assets()");
      expect(config).toContain("IMAGES: bindings.images()");
      const vite = readFile(root, "vite.config.ts");
      expect(vite).toContain("cloudflare(");
      expect(vite.includes('name: "rsc"')).toBe(router === "app");
      const pkg = readPkg(root) as {
        devDependencies: Record<string, string>;
        scripts: Record<string, string>;
      };
      expect(pkg.devDependencies.cf).toBe("latest");
      expect(pkg.devDependencies["@cloudflare/vite-plugin"]).toBe("^2");
      expect(pkg.devDependencies.vite).toBe("^8");
      expect(pkg.devDependencies.wrangler).toBeUndefined();
      expect(pkg.scripts["build:vinext"]).toBe("vite build");
      expect(pkg.scripts["deploy:vinext"]).toBe("vinext-cloudflare deploy");
    }
  });

  // Next.js gives a static export no server, so it deploys static assets only.
  it.each([false, true])(
    "sets up a static export as static assets only (legacy Wrangler: %s)",
    async (legacyWrangler) => {
      setupProject(tmpDir, { router: "app" });
      writeFile(
        tmpDir,
        "next.config.mjs",
        'export default { output: "export", trailingSlash: true };\n',
      );
      const { output } = await runInit(tmpDir, {
        install: false,
        _today: "2026-09-23",
        cloudflare: {
          dataCache: "none",
          cdnCache: "none",
          imageOptimization: "cloudflare-images",
          legacyWrangler,
        },
      });
      if (legacyWrangler) {
        expect(JSON.parse(readFile(tmpDir, "wrangler.jsonc"))).toEqual({
          $schema: "node_modules/wrangler/config-schema.json",
          name: "test-project",
          compatibility_date: "2026-09-23",
          assets: { directory: "dist/client", not_found_handling: "404-page" },
        });
        expect(fs.existsSync(path.join(tmpDir, "cloudflare.config.ts"))).toBe(false);
      } else {
        expect(readFile(tmpDir, "cloudflare.config.ts"))
          .toBe(`import { defineConfig, defineWorker } from "cf/config";

// A static export deploys as static assets only, with no Worker code.
export default defineConfig({
  worker: defineWorker({
    name: "test-project",
    compatibilityDate: "2026-09-23",
    assets: {
      notFoundHandling: "404-page",
    },
  }),
});
`);
        expect(fs.existsSync(path.join(tmpDir, "wrangler.jsonc"))).toBe(false);
      }
      const viteConfig = readFile(tmpDir, "vite.config.ts");
      expect(viteConfig).toContain("plugins: [vinext()]");
      expect(viteConfig).not.toContain("cloudflare");
      const pkg = JSON.parse(readFile(tmpDir, "package.json"));
      expect(pkg.dependencies["@vinext/cloudflare"]).toBeDefined();
      expect(pkg.devDependencies["@cloudflare/vite-plugin"]).toBeUndefined();
      expect(pkg.devDependencies[legacyWrangler ? "wrangler" : "cf"]).toBeDefined();
      expect(pkg.scripts["deploy:vinext"]).toBe("vinext-cloudflare deploy");
      expect(pkg.scripts["start:vinext"]).toBe(legacyWrangler ? "wrangler dev" : "vite preview");
      expect(output).not.toContain("Warning:");
      expect(output).not.toContain("cache options are not used");
    },
  );

  // `wrangler dev` serves the root config's assets directory, so it is where
  // the build writes the export, as deploy reads it from the Vite config.
  it.each([
    {
      name: "a custom build.outDir",
      viteConfig: 'export default { build: { outDir: "build" } };\n',
      directory: "build/client",
    },
    {
      name: "a Vite root and build.outDir",
      viteConfig: 'export default { root: "site", build: { outDir: "out" } };\n',
      directory: "site/out/client",
    },
    {
      name: "vinext's clientOutDir",
      viteConfig:
        'export default { plugins: [{ name: "vinext", __vinextRouteRootConfig: { clientOutDir: "public-out" } }] };\n',
      directory: "public-out",
    },
    // As in Vite, a relative client outDir is relative to the config's root.
    {
      name: "vinext's clientOutDir under a Vite root",
      viteConfig:
        'export default { root: "site", plugins: [{ name: "vinext", __vinextRouteRootConfig: { clientOutDir: "assets" } }] };\n',
      directory: "site/assets",
    },
    {
      name: "the client environment's build.outDir",
      viteConfig: 'export default { environments: { client: { build: { outDir: "static" } } } };\n',
      directory: "static",
    },
    {
      name: "the client environment's build.outDir under a Vite root",
      viteConfig:
        'export default { root: "site", environments: { client: { build: { outDir: "static" } } } };\n',
      directory: "site/static",
    },
  ])(
    "points a static export's Wrangler assets at the output of $name",
    async ({ viteConfig, directory }) => {
      for (const existingWrangler of [false, true]) {
        const root = path.join(tmpDir, String(existingWrangler));
        fs.mkdirSync(root);
        setupProject(root, { router: "app", typeModule: true });
        writeFile(root, "next.config.mjs", 'export default { output: "export" };\n');
        if (viteConfig.includes('root: "site"')) {
          writeFile(root, "site/next.config.mjs", 'export default { output: "export" };\n');
        }
        writeFile(root, "vite.config.ts", viteConfig);
        if (existingWrangler) writeFile(root, "wrangler.jsonc", '{ "name": "existing" }\n');
        await runInit(root, {
          install: false,
          cloudflare: {
            dataCache: "none",
            cdnCache: "none",
            imageOptimization: "none",
            legacyWrangler: true,
          },
        });
        expect(JSON.parse(readFile(root, "wrangler.jsonc")).assets).toEqual({
          directory,
          not_found_handling: "404-page",
        });
      }
    },
  );

  it("leaves Worker options out of a static export and says so", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "next.config.mjs", 'export default { output: "export" };\n');
    const { output } = await runInit(tmpDir, {
      install: false,
      cloudflare: {
        dataCache: "kv",
        cdnCache: "response-store",
        imageOptimization: "cloudflare-images",
        warmCdnCache: true,
      },
    });
    const config = readFile(tmpDir, "cloudflare.config.ts");
    expect(config).not.toContain("entrypoint");
    expect(config).not.toContain("bindings");
    expect(fs.existsSync(path.join(tmpDir, "wrangler.response-store.jsonc"))).toBe(false);
    const pkg = JSON.parse(readFile(tmpDir, "package.json"));
    expect(pkg.dependencies["@cloudflare/workers-response-store"]).toBeUndefined();
    expect(pkg.scripts["deploy:response-store"]).toBeUndefined();
    expect(pkg.scripts["deploy:vinext"]).toBe("vinext-cloudflare deploy");
    expect(output).toContain(
      "A static export deploys as static assets only, so the selected cache options are not used.",
    );
  });

  // An app that drops output: "export" and reruns init deploys a Worker again.
  it("moves a legacy Wrangler static export setup back to a Worker once the app is no longer an export", async () => {
    setupProject(tmpDir, { router: "app" });
    const cloudflare = {
      dataCache: "none",
      cdnCache: "none",
      imageOptimization: "none",
      legacyWrangler: true,
    } as const;
    writeFile(tmpDir, "next.config.mjs", 'export default { output: "export" };\n');
    await runInit(tmpDir, { install: false, cloudflare });
    writeFile(tmpDir, "next.config.mjs", "export default {};\n");
    await runInit(tmpDir, { install: false, cloudflare });

    const wrangler = JSON.parse(readFile(tmpDir, "wrangler.jsonc"));
    expect(wrangler.main).toBe("vinext/server/fetch-handler");
    // The static export's assets served 404.html in place of the Worker.
    expect(wrangler.assets).toMatchObject({
      directory: "dist/client",
      not_found_handling: "none",
      binding: "ASSETS",
    });
    expect(readFile(tmpDir, "vite.config.ts")).toContain("cloudflare(");
    const pkg = JSON.parse(readFile(tmpDir, "package.json"));
    expect(pkg.scripts["start:vinext"]).toBe("wrangler dev --config dist/server/wrangler.json");
    expect(pkg.scripts["deploy:vinext"]).toBe(
      "vinext-cloudflare deploy --config dist/server/wrangler.json",
    );
  });

  it("keeps a Wrangler assets block that is not the one init writes for a static export", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(
      tmpDir,
      "wrangler.jsonc",
      '{ "name": "existing", "assets": { "directory": "public-out", "not_found_handling": "404-page", "binding": "STATIC" } }\n',
    );
    await runInit(tmpDir, {
      install: false,
      cloudflare: {
        dataCache: "none",
        cdnCache: "none",
        imageOptimization: "none",
        legacyWrangler: true,
      },
    });
    expect(JSON.parse(readFile(tmpDir, "wrangler.jsonc")).assets).toEqual({
      directory: "public-out",
      not_found_handling: "404-page",
      binding: "STATIC",
    });
  });

  it("stops before changing anything when a static export's cloudflare.config.ts no longer fits the app", async () => {
    setupProject(tmpDir, { router: "app" });
    const cloudflare = {
      dataCache: "none",
      cdnCache: "none",
      imageOptimization: "none",
    } as const;
    writeFile(tmpDir, "next.config.mjs", 'export default { output: "export" };\n');
    await runInit(tmpDir, { install: false, cloudflare });
    writeFile(tmpDir, "next.config.mjs", "export default {};\n");
    const typedConfig = readFile(tmpDir, "cloudflare.config.ts");
    const viteConfig = readFile(tmpDir, "vite.config.ts");

    await expect(runInit(tmpDir, { install: false, cloudflare })).rejects.toThrow(
      "cloudflare.config.ts is the assets-only config vinext init writes for a static export",
    );
    expect(readFile(tmpDir, "cloudflare.config.ts")).toBe(typedConfig);
    expect(readFile(tmpDir, "vite.config.ts")).toBe(viteConfig);
  });

  it("migrates the Worker scripts of an earlier static export setup", async () => {
    setupProject(tmpDir, {
      router: "app",
      extraPkg: {
        scripts: {
          "start:vinext": "wrangler dev --config dist/server/wrangler.json",
          "deploy:vinext": "vinext-cloudflare deploy --config dist/server/wrangler.json",
        },
      },
    });
    writeFile(tmpDir, "next.config.mjs", 'export default { output: "export" };\n');
    await runInit(tmpDir, {
      install: false,
      cloudflare: {
        dataCache: "none",
        cdnCache: "none",
        imageOptimization: "none",
        legacyWrangler: true,
      },
    });
    const pkg = JSON.parse(readFile(tmpDir, "package.json"));
    expect(pkg.scripts["start:vinext"]).toBe("wrangler dev");
    expect(pkg.scripts["deploy:vinext"]).toBe("vinext-cloudflare deploy");
  });

  // Wrangler rejects these for an assets-only Worker, as deploy does.
  it.each(['"binding": "ASSETS"', '"run_worker_first": true', '"run_worker_first": ["/api/*"]'])(
    "warns about Wrangler assets that set %s for a static export",
    async (assetsOption) => {
      setupProject(tmpDir, { router: "app", typeModule: true });
      writeFile(tmpDir, "next.config.mjs", 'export default { output: "export" };\n');
      const wrangler = `{ "name": "existing", "assets": { "directory": "dist/client", ${assetsOption} } }\n`;
      writeFile(tmpDir, "wrangler.jsonc", wrangler);
      const { output } = await runInit(tmpDir, {
        install: false,
        cloudflare: {
          dataCache: "none",
          cdnCache: "none",
          imageOptimization: "none",
          legacyWrangler: true,
        },
      });
      expect(readFile(tmpDir, "wrangler.jsonc")).toBe(wrangler);
      expect(output).toContain(
        'Warning: wrangler.jsonc sets "assets.binding" or "assets.run_worker_first"',
      );
    },
  );

  // An assets-only block init keeps: plain `wrangler dev` serves its
  // directory, and only "404-page" serves the exported 404.html.
  it.each([
    {
      name: "another directory and no not-found handling",
      assets: '{ "directory": "public" }',
      warnings: [
        'Warning: wrangler.jsonc sets "assets.directory" to "public", but the static export is',
        'Warning: wrangler.jsonc doesn\'t set "assets.not_found_handling" to "404-page"',
      ],
    },
    {
      name: 'not_found_handling "none"',
      assets: '{ "directory": "./dist/client", "not_found_handling": "none" }',
      warnings: ['Warning: wrangler.jsonc doesn\'t set "assets.not_found_handling" to "404-page"'],
    },
    {
      name: "no directory",
      assets: '{ "not_found_handling": "404-page" }',
      warnings: [
        'Warning: wrangler.jsonc doesn\'t set "assets.directory", so `wrangler dev` has no files to serve.',
        '   Set "assets.directory" to "dist/client", where the static export is written.',
      ],
    },
    {
      name: "the export's settings",
      assets: '{ "directory": "dist/client", "not_found_handling": "404-page" }',
      warnings: [],
    },
  ])(
    "keeps an existing assets-only Wrangler block with $name for a static export",
    async ({ assets, warnings }) => {
      setupProject(tmpDir, { router: "app", typeModule: true });
      writeFile(tmpDir, "next.config.mjs", 'export default { output: "export" };\n');
      const wrangler = `{ "name": "existing", "assets": ${assets} }\n`;
      writeFile(tmpDir, "wrangler.jsonc", wrangler);
      const { output } = await runInit(tmpDir, {
        install: false,
        cloudflare: {
          dataCache: "none",
          cdnCache: "none",
          imageOptimization: "none",
          legacyWrangler: true,
        },
      });
      expect(readFile(tmpDir, "wrangler.jsonc")).toBe(wrangler);
      for (const warning of warnings) expect(output).toContain(warning);
      if (warnings.length === 0) expect(output).not.toContain("Warning: wrangler.jsonc");
    },
  );

  it("warns when an existing static export cloudflare.config.ts doesn't serve the 404 page", async () => {
    setupProject(tmpDir, { router: "app", typeModule: true });
    writeFile(tmpDir, "next.config.mjs", 'export default { output: "export" };\n');
    const config =
      'export default { worker: { name: "existing", compatibilityDate: "2026-01-01" } };\n';
    writeFile(tmpDir, "cloudflare.config.ts", config);
    const { output } = await runInit(tmpDir, {
      install: false,
      cloudflare: { dataCache: "none", cdnCache: "none", imageOptimization: "none" },
    });
    expect(readFile(tmpDir, "cloudflare.config.ts")).toBe(config);
    expect(output).toContain(
      'Warning: cloudflare.config.ts may not set "assets.notFoundHandling" to "404-page"',
    );
  });

  // The source match misses a cloudflare() the Vite config composes from
  // another module; the loaded config doesn't.
  it("warns about a cloudflare() a static export's Vite config composes", async () => {
    setupProject(tmpDir, { router: "app", typeModule: true });
    writeFile(tmpDir, "next.config.mjs", 'export default { output: "export" };\n');
    // A stand-in with the plugin name cloudflare() gives its plugins.
    writeFile(
      tmpDir,
      "node_modules/@cloudflare/vite-plugin/package.json",
      JSON.stringify({ name: "@cloudflare/vite-plugin", type: "module", main: "index.js" }),
    );
    writeFile(
      tmpDir,
      "node_modules/@cloudflare/vite-plugin/index.js",
      'export const cloudflare = () => [{ name: "vite-plugin-cloudflare" }];\n',
    );
    writeFile(
      tmpDir,
      "worker-plugins.ts",
      'import { cloudflare } from "@cloudflare/vite-plugin";\n\nexport const workerPlugins = () => [cloudflare()];\n',
    );
    writeFile(
      tmpDir,
      "vite.config.ts",
      'import { workerPlugins } from "./worker-plugins";\n\nexport default { plugins: [...workerPlugins()] };\n',
    );
    const { output } = await runInit(tmpDir, {
      install: false,
      cloudflare: { dataCache: "none", cdnCache: "none", imageOptimization: "none" },
    });
    expect(output).toContain("Warning: vite.config.ts adds cloudflare()");
  });

  it("warns about the Worker setup an existing static export config keeps", async () => {
    setupProject(tmpDir, { router: "app", typeModule: true });
    writeFile(tmpDir, "next.config.mjs", 'export default { output: "export" };\n');
    writeFile(
      tmpDir,
      "wrangler.jsonc",
      '{ "name": "existing", "main": "vinext/server/fetch-handler" }\n',
    );
    writeFile(
      tmpDir,
      "vite.config.ts",
      'import { cloudflare } from "@cloudflare/vite-plugin";\nimport vinext from "vinext";\nexport default { plugins: [vinext(), cloudflare()] };\n',
    );
    const { output } = await runInit(tmpDir, {
      install: false,
      cloudflare: {
        dataCache: "none",
        cdnCache: "none",
        imageOptimization: "none",
        legacyWrangler: true,
      },
    });
    expect(JSON.parse(readFile(tmpDir, "wrangler.jsonc"))).toEqual({
      name: "existing",
      main: "vinext/server/fetch-handler",
      assets: { directory: "dist/client", not_found_handling: "404-page" },
    });
    expect(output).toContain('Warning: wrangler.jsonc sets "main"');
    // An earlier init's assets block, kept as is, sets not_found_handling "none".
    expect(output).toContain('"assets.not_found_handling" to "404-page"');
    expect(output).toContain("Warning: vite.config.ts adds cloudflare()");
  });

  // `cf deploy <directory>` rejects a Worker entrypoint and Containers.
  it.each([
    {
      name: "a Worker entrypoint",
      worker: 'entrypoint: "./worker/index.ts" ',
      containers: "",
      warning: "Warning: cloudflare.config.ts may set a Worker entrypoint",
    },
    {
      name: "Containers",
      worker: "",
      containers: ', containers: [{ name: "box", image: { dockerfile: "./Dockerfile" } }]',
      warning: "Warning: cloudflare.config.ts may configure Containers",
    },
  ])(
    "warns about $name an existing static export cloudflare.config.ts keeps",
    async ({ worker, containers, warning }) => {
      setupProject(tmpDir, { router: "app", typeModule: true });
      writeFile(tmpDir, "next.config.mjs", 'export default { output: "export" };\n');
      const config = `export default { worker: { name: "existing", compatibilityDate: "2026-01-01", ${worker}}${containers} };\n`;
      writeFile(tmpDir, "cloudflare.config.ts", config);
      const { output } = await runInit(tmpDir, {
        install: false,
        cloudflare: { dataCache: "none", cdnCache: "none", imageOptimization: "none" },
      });
      expect(readFile(tmpDir, "cloudflare.config.ts")).toBe(config);
      expect(output).toContain(warning);
    },
  );

  it.each([
    {
      name: "a shorthand output property",
      files: { "next.config.mjs": 'const output = "export";\nexport default { output };\n' },
      isStaticExport: true,
    },
    {
      name: "an inline Vite nextConfig",
      files: {
        "vite.config.ts":
          'export default { plugins: [{ name: "vinext", __vinextNextConfig: { output: "export" } }] };\n',
      },
      isStaticExport: true,
    },
    {
      name: "an output set from .env.production",
      files: {
        ".env.production": "STATIC_EXPORT=1\n",
        "next.config.mjs":
          'export default process.env.STATIC_EXPORT ? { output: "export" } : {};\n',
      },
      isStaticExport: true,
    },
    {
      name: "an output set for production builds",
      files: {
        "next.config.mjs":
          'export default process.env.NODE_ENV === "production" ? { output: "export" } : {};\n',
      },
      isStaticExport: true,
    },
    {
      name: "an inline Vite nextConfig reading the root .env.production",
      files: {
        ".env.production": "STATIC_EXPORT=1\n",
        "vite.config.ts":
          'export default { plugins: [{ name: "vinext", __vinextNextConfig: { output: process.env.STATIC_EXPORT ? "export" : undefined } }] };\n',
      },
      isStaticExport: true,
    },
    {
      name: "an output set from the dotenv of the Vite config's mode",
      files: {
        ".env.staging": "STATIC_EXPORT=1\n",
        "vite.config.ts": 'export default { mode: "staging" };\n',
        "next.config.mjs":
          'export default process.env.STATIC_EXPORT ? { output: "export" } : {};\n',
      },
      isStaticExport: true,
    },
    {
      name: "an output set from .env.production in the Vite envDir",
      files: {
        "config/.env.production": "STATIC_EXPORT=1\n",
        "vite.config.ts": 'export default { envDir: "config" };\n',
        "next.config.mjs":
          'export default process.env.STATIC_EXPORT ? { output: "export" } : {};\n',
      },
      isStaticExport: true,
    },
    {
      name: "a next.config under the Vite config's root",
      files: {
        "vite.config.ts": 'export default { root: "web" };\n',
        "web/next.config.mjs": 'export default { output: "export" };\n',
      },
      isStaticExport: true,
    },
    {
      name: "an output set from .env.production under the Vite config's root",
      files: {
        "web/.env.production": "STATIC_EXPORT=1\n",
        "vite.config.ts": 'export default { root: "web" };\n',
        "web/next.config.mjs":
          'export default process.env.STATIC_EXPORT ? { output: "export" } : {};\n',
      },
      isStaticExport: true,
    },
    {
      name: "an output set for production builds by a Vite config changing NODE_ENV",
      files: {
        "vite.config.ts": 'process.env.NODE_ENV = "development";\nexport default {};\n',
        "next.config.mjs":
          'export default process.env.NODE_ENV === "production" ? { output: "export" } : {};\n',
      },
      isStaticExport: true,
    },
    {
      name: "a Vite envDir dotenv expanding the NODE_ENV a Vite config set",
      files: {
        "config/.env.production": "STATIC_EXPORT=$NODE_ENV\n",
        "vite.config.ts":
          'process.env.NODE_ENV = "development";\nexport default { envDir: "config" };\n',
        "next.config.mjs":
          'export default process.env.STATIC_EXPORT === "development" ? { output: "export" } : {};\n',
      },
      isStaticExport: true,
    },
    {
      name: "a commented-out output",
      files: { "next.config.mjs": '// output: "export",\nexport default {};\n' },
      isStaticExport: false,
    },
  ])("reads the effective config for $name", async ({ files, isStaticExport }) => {
    setupProject(tmpDir, { router: "app", typeModule: true });
    for (const [file, content] of Object.entries(files)) writeFile(tmpDir, file, content);
    await runInit(tmpDir, {
      install: false,
      cloudflare: { dataCache: "none", cdnCache: "none", imageOptimization: "none" },
    });
    expect(readFile(tmpDir, "cloudflare.config.ts").includes('runWorkerFirst: ["/*"')).toBe(
      !isStaticExport,
    );
    expect(process.env.STATIC_EXPORT).toBeUndefined();
  });

  it.each(["service-binding", "self-contained", "workers-cache", "none"] as const)(
    "formats the generated typed %s config",
    async (mode) => {
      setupProject(tmpDir);
      const { output } = await runInit(tmpDir, {
        install: false,
        _today: "2026-09-23",
        cloudflare: {
          dataCache: mode === "service-binding" ? "kv" : "none",
          cdnCache:
            mode === "service-binding" || mode === "self-contained" ? "response-store" : mode,
          responseStoreMode: mode === "self-contained" ? "self-contained" : "service-binding",
          imageOptimization: mode === "service-binding" ? "cloudflare-images" : "none",
        },
      });
      expect(output).not.toContain("r2 buckets create");
      expect(output.includes("run deploy:response-store")).toBe(mode === "service-binding");
      const config = readFile(tmpDir, "cloudflare.config.ts");
      expect(config).not.toMatch(/\n[ \t]+\n/);
      expect(config).not.toMatch(/,\n\s*\n    },/);
      if (mode === "service-binding") {
        expect(config).toContain(
          '  worker: {\n    name: "test-project-response-store",\n    compatibilityDate: "2026-09-23",\n  },',
        );
        expect(config).toContain(
          "export const responseStoreServiceBinding = responseStore.serviceBindingWorker;\n\nexport default",
        );
      } else if (mode === "self-contained") {
        expect(config).toContain(
          'const cache = await createWorkersResponseStoreSelfContainedConfig({\n  worker: "test-project",\n  bucket: "test-project-response-store-cache-bodies",\n});\n\nexport default',
        );
      } else if (mode === "workers-cache") {
        expect(config).toContain(
          "const cache = await createWorkersCacheConfig();\n\nexport default",
        );
      }
    },
  );

  it("generates a typed Response Store auxiliary Worker with an explicit cf deploy script", async () => {
    setupProject(tmpDir);
    const { result, output } = await runInit(tmpDir, {
      install: false,
      cloudflare: {
        dataCache: "none",
        cdnCache: "response-store",
        responseStoreMode: "service-binding",
        imageOptimization: "none",
      },
    });
    expect(result.generatedPlatformFiles).toEqual(["cloudflare.config.ts"]);
    expect(readFile(tmpDir, "cloudflare.config.ts")).toContain(
      "await createWorkersResponseStoreServiceBindingConfig({",
    );
    expect(readFile(tmpDir, "cloudflare.config.ts")).not.toMatch(/\bexports\b/);
    expect(readFile(tmpDir, "cloudflare.config.ts")).not.toContain("  bindings,");
    expect(output).toContain("run deploy:response-store");
    expect(output).toContain("vinext-cloudflare deploy only deploys the application Worker.");
    expect(readFile(tmpDir, "vite.config.ts")).toContain(
      "auxiliaryWorkers: [{ config: responseStoreServiceBinding }]",
    );
    expect(
      (readPkg(tmpDir) as { scripts: Record<string, string> }).scripts["deploy:response-store"],
    ).toBe("cf deploy --prebuilt --mode production --worker test-project-response-store");
    const vite = readFile(tmpDir, "vite.config.ts");
    const typedConfig = readFile(tmpDir, "cloudflare.config.ts");
    await runInit(tmpDir, {
      install: false,
      cloudflare: {
        dataCache: "none",
        cdnCache: "response-store",
        responseStoreMode: "service-binding",
        imageOptimization: "none",
      },
    });
    expect(readFile(tmpDir, "vite.config.ts")).toBe(vite);
    expect(readFile(tmpDir, "cloudflare.config.ts")).toBe(typedConfig);
  });

  it("rejects an existing Wrangler config before mutating a cf project", async () => {
    setupProject(tmpDir);
    writeFile(tmpDir, "wrangler.jsonc", "{}\n");
    const before = snapshotProject(tmpDir);
    await expect(
      runInit(tmpDir, {
        cloudflare: {
          dataCache: "none",
          cdnCache: "none",
          imageOptimization: "none",
        },
      }),
    ).rejects.toThrow("--legacy-wrangler-cloudflare-init");
    expect(snapshotProject(tmpDir)).toBe(before);
  });

  it("rejects ignoreWranglerConfig with the legacy setup before mutating the project", async () => {
    setupProject(tmpDir);
    writeFile(tmpDir, "wrangler.jsonc", '{ "name": "other-worker", "main": "src/other.ts" }\n');
    const before = snapshotProject(tmpDir);
    await expect(
      runInit(tmpDir, {
        install: false,
        cloudflare: {
          legacyWrangler: true,
          ignoreWranglerConfig: true,
          dataCache: "none",
          cdnCache: "none",
          imageOptimization: "none",
        },
      }),
    ).rejects.toThrow("cannot be combined with --legacy-wrangler-cloudflare-init");
    expect(snapshotProject(tmpDir)).toBe(before);
  });

  it("rejects an incompatible typed Response Store config before mutating the project", async () => {
    setupProject(tmpDir);
    writeFile(tmpDir, "cloudflare.config.ts", "export default {};\n");
    const before = snapshotProject(tmpDir);
    await expect(
      runInit(tmpDir, {
        cloudflare: {
          dataCache: "none",
          cdnCache: "response-store",
          responseStoreMode: "service-binding",
          imageOptimization: "none",
        },
      }),
    ).rejects.toThrow("must export responseStoreServiceBinding");
    expect(snapshotProject(tmpDir)).toBe(before);
  });

  it("supports CDN fallthrough with no data cache or image optimization", async () => {
    setupProject(tmpDir, { router: "app" });

    await runInit(tmpDir, {
      platform: "cloudflare",
      cloudflare: { dataCache: "none", cdnCache: "data-cache", imageOptimization: "none" },
    });

    const config = readFile(tmpDir, "vite.config.ts");
    expect(config).not.toContain("data:");
    expect(config).not.toContain("cdn:");
    expect(config).not.toContain("imagesOptimizer");
    const cloudflare = readFile(tmpDir, "cloudflare.config.ts");
    expect(cloudflare).not.toContain("bindings.kv(");
    expect(cloudflare).not.toContain("bindings.images(");
    expect(fs.existsSync(path.join(tmpDir, "worker", "index.ts"))).toBe(false);
  });

  it("additively fills missing Cloudflare config on rerun", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(
      tmpDir,
      "vite.config.ts",
      `import vinext from "vinext";
import { customData } from "./custom-cache.js";
export default { plugins: [vinext({ cache: { data: customData() } })] };
`,
    );
    writeFile(
      tmpDir,
      "wrangler.jsonc",
      `{
  // preserve me
  "name": "custom-name",
  "kv_namespaces": [{ "binding": "OTHER", "id": "other" }]
}
`,
    );
    writeFile(tmpDir, "worker/index.ts", "export default { fetch() {} };\n");

    await runInit(tmpDir, {
      platform: "cloudflare",
      cloudflare: {
        legacyWrangler: true,
        dataCache: "kv",
        cdnCache: "workers-cache",
        imageOptimization: "cloudflare-images",
      },
    });

    const config = readFile(tmpDir, "vite.config.ts");
    expect(config).toContain("data: customData()");
    expect(config).toContain("cdn: workersCacheCdnAdapter()");
    expect(config).not.toContain("kvDataAdapter");
    const wrangler = readFile(tmpDir, "wrangler.jsonc");
    expect(wrangler).toContain("// preserve me");
    expect(wrangler).toContain('"name": "custom-name"');
    expect(wrangler).toContain('"binding": "OTHER"');
    expect(wrangler).toContain('"binding": "VINEXT_KV_CACHE"');
    expect(wrangler).toContain('"images": { "binding": "IMAGES" }');
    expect(readFile(tmpDir, "worker/index.ts")).toBe("export default { fetch() {} };\n");
  });

  it("preserves existing prerender config on Cloudflare rerun", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(
      tmpDir,
      "vite.config.ts",
      `import vinext from "vinext";

export default { plugins: [vinext({ cache: { data: customData() }, prerender: true })] };
`,
    );

    await runInit(tmpDir, {
      platform: "cloudflare",
      cloudflare: {
        dataCache: "kv",
        cdnCache: "data-cache",
        imageOptimization: "none",
      },
    });

    const config = readFile(tmpDir, "vite.config.ts");
    expect(config).toContain("cache: { data: customData() }");
    expect(config.match(/prerender/g)).toHaveLength(1);
    expect(config).toContain("prerender: true");
  });

  it("rejects Wrangler TOML", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(
      tmpDir,
      "wrangler.toml",
      'name = "existing"\nimages = { binding = "CUSTOM_IMAGES" }\n',
    );
    const before = snapshotProject(tmpDir);

    await expect(runInit(tmpDir)).rejects.toThrow("wrangler.toml is not supported");
    expect(snapshotProject(tmpDir)).toBe(before);
  });

  it("rejects malformed Wrangler JSONC before mutating the project", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "wrangler.jsonc", `{ "name": "broken",\n`);
    const before = snapshotProject(tmpDir);
    const exec = vi.fn();

    await expect(runInit(tmpDir, { _exec: exec })).rejects.toThrow(
      "Could not parse the existing Wrangler JSON/JSONC config",
    );
    expect(exec).not.toHaveBeenCalled();
    expect(snapshotProject(tmpDir)).toBe(before);
  });

  it("rejects unsupported Vite config structures before mutating the project", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "vite.config.ts", `const config = getConfig(); export default config;\n`);
    const before = snapshotProject(tmpDir);
    const exec = vi.fn();

    await expect(runInit(tmpDir, { _exec: exec })).rejects.toThrow(
      "Could not find a static Vite config object",
    );
    expect(exec).not.toHaveBeenCalled();
    expect(snapshotProject(tmpDir)).toBe(before);
  });

  it("points wrangler.jsonc at an existing JavaScript worker entry", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "worker/index.js", "export default {};");

    await runInit(tmpDir);

    expect(JSON.parse(readFile(tmpDir, "wrangler.jsonc"))).toMatchObject({
      main: "./worker/index.js",
    });
    expect(fs.existsSync(path.join(tmpDir, "worker", "index.ts"))).toBe(false);
  });

  // #4460: a migrated Vite SPA's API Worker answers every page route itself.
  it("warns when worker/index.ts does not import vinext's fetch handler", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(
      tmpDir,
      "worker/index.ts",
      "export default { fetch: () => new Response(null, { status: 404 }) };\n",
    );

    const { output } = await runInit(tmpDir, {
      install: false,
      cloudflare: { dataCache: "none", cdnCache: "none", imageOptimization: "none" },
    });

    expect(readFile(tmpDir, "cloudflare.config.ts")).toContain('entrypoint: "./worker/index.ts"');
    expect(output).toContain(
      "Warning: worker/index.ts does not import vinext/server/fetch-handler",
    );
  });

  it.each([
    { legacyWrangler: false, file: "cloudflare.config.ts", content: "export default {};\n" },
    {
      legacyWrangler: true,
      file: "wrangler.jsonc",
      content: '{ "main": "vinext/server/fetch-handler" }\n',
    },
  ])(
    "does not warn about worker/index.ts when an existing $file sets the entry",
    async ({ legacyWrangler, file, content }) => {
      setupProject(tmpDir, { router: "app" });
      writeFile(tmpDir, "worker/index.ts", "export default {};\n");
      writeFile(tmpDir, file, content);

      const { output } = await runInit(tmpDir, {
        install: false,
        cloudflare: {
          dataCache: "none",
          cdnCache: "none",
          imageOptimization: "none",
          legacyWrangler,
        },
      });

      expect(output).not.toContain("Warning: worker/index.ts");
    },
  );

  it("does not use or warn about worker/index.ts for a static export, which has no Worker", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "next.config.mjs", 'export default { output: "export" };\n');
    writeFile(tmpDir, "worker/index.ts", "export default {};\n");

    const { output } = await runInit(tmpDir, {
      install: false,
      cloudflare: { dataCache: "none", cdnCache: "none", imageOptimization: "none" },
    });

    expect(readFile(tmpDir, "cloudflare.config.ts")).not.toContain("entrypoint:");
    expect(output).not.toContain("Warning: worker/index.ts");
  });

  it("does not warn when worker/index.ts imports vinext's fetch handler", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(
      tmpDir,
      "worker/index.ts",
      'import handler from "vinext/server/fetch-handler";\nexport default handler;\n',
    );

    const { output } = await runInit(tmpDir, {
      install: false,
      cloudflare: { dataCache: "none", cdnCache: "none", imageOptimization: "none" },
    });

    expect(readFile(tmpDir, "cloudflare.config.ts")).toContain('entrypoint: "./worker/index.ts"');
    expect(output).not.toContain("Warning: worker/index.ts");
  });

  it("adds 'type': 'module' to package.json", async () => {
    setupProject(tmpDir, { router: "app" });

    const { result } = await runInit(tmpDir);

    expect(result.addedTypeModule).toBe(true);
    const pkg = readPkg(tmpDir);
    expect(pkg.type).toBe("module");
  });

  it("skips adding 'type': 'module' when already present", async () => {
    setupProject(tmpDir, { router: "app", typeModule: true });

    const { result } = await runInit(tmpDir);

    expect(result.addedTypeModule).toBe(false);
  });

  it("adds dev:vinext, build:vinext, start:vinext, and deploy:vinext scripts", async () => {
    setupProject(tmpDir, { router: "app" });

    const { result } = await runInit(tmpDir);

    expect(result.addedScripts).toContain("dev:vinext");
    expect(result.addedScripts).toContain("build:vinext");
    expect(result.addedScripts).toContain("start:vinext");
    expect(result.addedScripts).toContain("deploy:vinext");

    const pkg = readPkg(tmpDir) as { scripts: Record<string, string> };
    expect(pkg.scripts["dev:vinext"]).toBe("vite dev --port 3001");
    expect(pkg.scripts["build:vinext"]).toBe("vite build");
    expect(pkg.scripts["start:vinext"]).toBe("wrangler dev --config dist/server/wrangler.json");
    expect(pkg.scripts["deploy:vinext"]).toBe(
      "vinext-cloudflare deploy --config dist/server/wrangler.json",
    );
  });

  it("does not add a warm CDN cache deploy script by default for Workers Cache init", async () => {
    setupProject(tmpDir, { router: "app" });

    await runInit(tmpDir);

    const pkg = readPkg(tmpDir) as { scripts: Record<string, string> };
    expect(pkg.scripts["deploy:vinext"]).toBe(
      "vinext-cloudflare deploy --config dist/server/wrangler.json",
    );
  });

  it("skips the warm CDN cache deploy flag when Cloudflare init opts out", async () => {
    setupProject(tmpDir, { router: "app" });

    await runInit(tmpDir, {
      cloudflare: {
        dataCache: "kv",
        cdnCache: "workers-cache",
        imageOptimization: "cloudflare-images",
        warmCdnCache: false,
      },
    });

    const pkg = readPkg(tmpDir) as { scripts: Record<string, string> };
    expect(pkg.scripts["deploy:vinext"]).toBe("vinext-cloudflare deploy");
  });

  it("does not add deploy:vinext for Node init", async () => {
    setupProject(tmpDir, { router: "app" });

    const { result } = await runInit(tmpDir, { platform: "node" });

    expect(result.addedScripts).not.toContain("deploy:vinext");
    const pkg = readPkg(tmpDir) as { scripts: Record<string, string> };
    expect(pkg.scripts["start:vinext"]).toBe("vinext start");
    expect(pkg.scripts["deploy:vinext"]).toBeUndefined();
  });

  it("uses custom port in dev:vinext script", async () => {
    setupProject(tmpDir, { router: "app" });

    await runInit(tmpDir, { port: 4000 });

    const pkg = readPkg(tmpDir) as { scripts: Record<string, string> };
    expect(pkg.scripts["dev:vinext"]).toBe("vite dev --port 4000");
  });

  it("does not overwrite existing scripts", async () => {
    setupProject(tmpDir, {
      router: "app",
      extraPkg: { scripts: { "dev:vinext": "custom-command" } },
    });

    const { result } = await runInit(tmpDir);

    expect(result.addedScripts).not.toContain("dev:vinext");
    expect(result.addedScripts).toContain("build:vinext");

    const pkg = readPkg(tmpDir) as { scripts: Record<string, string> };
    expect(pkg.scripts["dev:vinext"]).toBe("custom-command");
  });
});

describe("init — generated project snapshots", () => {
  it("snapshots a fresh Cloudflare App Router init", async () => {
    setupProject(tmpDir, { router: "app" });

    await runInit(tmpDir, { platform: "cloudflare", _today: "2026-09-23" });

    expect(snapshotProject(tmpDir)).toMatchSnapshot();
  });

  it("snapshots a fresh Node Pages Router init", async () => {
    setupProject(tmpDir, { router: "pages" });

    await runInit(tmpDir, { platform: "node" });

    expect(snapshotProject(tmpDir)).toMatchSnapshot();
  });

  it("snapshots an AST update to an existing Vite config", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(
      tmpDir,
      "vite.config.ts",
      `import { defineConfig } from "vite";
import vinext from "vinext";
import custom from "./custom.js";

export default defineConfig({
  plugins: [custom(), vinext()],
  server: { port: 4321 },
});
`,
    );

    await runInit(tmpDir, { platform: "cloudflare", _today: "2026-09-23" });

    expect(snapshotProject(tmpDir)).toMatchSnapshot();
  });
});

// ─── CJS Config Renaming ────────────────────────────────────────────────────

describe("init — CJS config renaming", () => {
  it("renames CJS postcss.config.js to .cjs", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "postcss.config.js", "module.exports = { plugins: {} };");

    const { result } = await runInit(tmpDir);

    expect(result.renamedConfigs).toContainEqual(["postcss.config.js", "postcss.config.cjs"]);
    expect(fs.existsSync(path.join(tmpDir, "postcss.config.cjs"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "postcss.config.js"))).toBe(false);
  });

  it("does not rename ESM config files", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "postcss.config.js", "export default { plugins: {} };");

    const { result } = await runInit(tmpDir);

    expect(result.renamedConfigs).toEqual([]);
    expect(fs.existsSync(path.join(tmpDir, "postcss.config.js"))).toBe(true);
  });
});

// ─── Tailwind CSS from a Turbopack loader ────────────────────────────────────

describe("init — Tailwind CSS Turbopack loader", () => {
  const TAILWIND_HINT = 'set up "@tailwindcss/postcss" or "@tailwindcss/vite" for vinext';
  // create-next-app 16.4 sets Tailwind up as a Turbopack loader, without PostCSS.
  function setupTailwindLoaderProject(loader: string): void {
    setupProject(tmpDir, {
      extraPkg: { devDependencies: { [loader]: "^4", tailwindcss: "^4" } },
    });
    writeFile(
      tmpDir,
      "next.config.ts",
      `import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["${loader}"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
`,
    );
    writeFile(tmpDir, "app/globals.css", '@import "tailwindcss";\n');
  }

  it.each(["node", "cloudflare"] as const)(
    "sets up @tailwindcss/postcss for the create-next-app 16.4 shape (%s)",
    async (platform) => {
      setupTailwindLoaderProject("@tailwindcss/turbopack");

      const { result, execCalls, output } = await runInit(tmpDir, { platform });

      expect(readFile(tmpDir, "postcss.config.mjs")).toBe(
        'const config = {\n  plugins: {\n    "@tailwindcss/postcss": {},\n  },\n};\n\nexport default config;\n',
      );
      expect(result.installedDeps).toContain("@tailwindcss/postcss");
      const devInstall = execCalls.find(({ cmd }) => cmd.includes('"@tailwindcss/postcss"'));
      expect(devInstall?.cmd).toMatch(/ -D /);
      expect(output).toContain("Generated postcss.config.mjs for Tailwind CSS");
    },
  );

  it("sets up @tailwindcss/postcss for @tailwindcss/webpack", async () => {
    setupTailwindLoaderProject("@tailwindcss/webpack");

    const { result } = await runInit(tmpDir, { platform: "node" });

    expect(readFile(tmpDir, "postcss.config.mjs")).toContain('"@tailwindcss/postcss": {}');
    expect(result.installedDeps).toContain("@tailwindcss/postcss");
  });

  it("detects the loader from the Next config alone", async () => {
    setupTailwindLoaderProject("@tailwindcss/turbopack");
    writeFile(
      tmpDir,
      "package.json",
      JSON.stringify({ name: "test-project", dependencies: { next: "^16.0.0" } }),
    );

    const { result } = await runInit(tmpDir, { platform: "node" });

    expect(fs.existsSync(path.join(tmpDir, "postcss.config.mjs"))).toBe(true);
    expect(result.installedDeps).toContain("@tailwindcss/postcss");
  });

  it.each([
    ["postcss.config.mjs", 'export default { plugins: { "@tailwindcss/postcss": {} } };\n'],
    ["postcss.config.js", "module.exports = { plugins: { autoprefixer: {} } };\n"],
    [".postcssrc.json", '{ "plugins": { "autoprefixer": {} } }\n'],
  ])("leaves an existing %s untouched", async (file, content) => {
    setupTailwindLoaderProject("@tailwindcss/turbopack");
    writeFile(tmpDir, file, content);

    const { result, output } = await runInit(tmpDir, { platform: "node" });

    // A CommonJS postcss.config.js is renamed to .cjs as before, unchanged.
    const kept = file === "postcss.config.js" ? "postcss.config.cjs" : file;
    expect(readFile(tmpDir, kept)).toBe(content);
    expect(fs.readdirSync(tmpDir).filter((name) => /postcss/.test(name))).toEqual([kept]);
    // A config that uses @tailwindcss/postcss gets the package it imports.
    expect(result.installedDeps.includes("@tailwindcss/postcss")).toBe(
      content.includes("@tailwindcss/postcss"),
    );
    // A config without Tailwind gets a hint instead of an edit.
    expect(output.includes(TAILWIND_HINT)).toBe(!content.includes("tailwindcss"));
  });

  it("still installs @tailwindcss/postcss when a run fails after generating the config", async () => {
    setupTailwindLoaderProject("@tailwindcss/turbopack");
    const failingExec = (cmd: string) => {
      if (cmd.includes('"@tailwindcss/postcss"')) throw new Error("network down");
    };
    await expect(runInit(tmpDir, { platform: "node", _exec: failingExec })).rejects.toThrow(
      "network down",
    );
    const generated = readFile(tmpDir, "postcss.config.mjs");

    const { result } = await runInit(tmpDir, { platform: "node" });

    expect(result.installedDeps).toContain("@tailwindcss/postcss");
    expect(readFile(tmpDir, "postcss.config.mjs")).toBe(generated);
  });

  it("sets up PostCSS when --force replaces a Vite config that used Tailwind", async () => {
    setupTailwindLoaderProject("@tailwindcss/turbopack");
    writeFile(
      tmpDir,
      "vite.config.ts",
      'import tailwindcss from "@tailwindcss/vite";\nimport vinext from "vinext";\nexport default { plugins: [tailwindcss(), vinext()] };\n',
    );

    const { result } = await runInit(tmpDir, { platform: "node", force: true });

    expect(readFile(tmpDir, "vite.config.ts")).not.toContain("tailwindcss");
    expect(fs.existsSync(path.join(tmpDir, "postcss.config.mjs"))).toBe(true);
    expect(result.installedDeps).toContain("@tailwindcss/postcss");
  });

  it.each([
    "postcss: { plugins: [] }",
    'transformer: "lightningcss"',
    'transformer: "lightningcss", postcss: { plugins: ["@tailwindcss/postcss"] }',
  ])("does not write a config file that Vite css { %s } would ignore", async (css) => {
    setupTailwindLoaderProject("@tailwindcss/turbopack");
    const viteConfig = `import vinext from "vinext";\nexport default { plugins: [vinext()], css: { ${css} } };\n`;
    writeFile(tmpDir, "vite.config.ts", viteConfig);

    const { result, output } = await runInit(tmpDir, { platform: "node" });

    expect(fs.existsSync(path.join(tmpDir, "postcss.config.mjs"))).toBe(false);
    expect(readFile(tmpDir, "vite.config.ts")).toBe(viteConfig);
    expect(result.installedDeps).not.toContain("@tailwindcss/postcss");
    expect(output).toContain(TAILWIND_HINT);
  });

  it("ignores a falsy package.json postcss field and blank config files, as Vite does", async () => {
    setupTailwindLoaderProject("@tailwindcss/turbopack");
    writeFile(tmpDir, "package.json", JSON.stringify({ ...readPkg(tmpDir), postcss: false }));
    writeFile(tmpDir, ".postcssrc.json", "  \n");

    const { result } = await runInit(tmpDir, { platform: "node" });

    expect(readFile(tmpDir, "postcss.config.mjs")).toContain('"@tailwindcss/postcss": {}');
    expect(result.installedDeps).toContain("@tailwindcss/postcss");
  });

  it("leaves a package.json postcss config untouched", async () => {
    setupTailwindLoaderProject("@tailwindcss/turbopack");
    const pkg = readPkg(tmpDir);
    writeFile(
      tmpDir,
      "package.json",
      JSON.stringify({ ...pkg, postcss: { plugins: { autoprefixer: {} } } }),
    );

    const { result } = await runInit(tmpDir, { platform: "node" });

    expect(fs.existsSync(path.join(tmpDir, "postcss.config.mjs"))).toBe(false);
    expect(readPkg(tmpDir).postcss).toEqual({ plugins: { autoprefixer: {} } });
    expect(result.installedDeps).not.toContain("@tailwindcss/postcss");
  });

  it("judges the PostCSS config Vite loads first when there are several", async () => {
    setupTailwindLoaderProject("@tailwindcss/turbopack");
    const pkg = readPkg(tmpDir);
    writeFile(
      tmpDir,
      "package.json",
      JSON.stringify({ ...pkg, postcss: { plugins: { autoprefixer: {} } } }),
    );
    writeFile(tmpDir, ".postcssrc.json", '{ "plugins": { "autoprefixer": {} } }\n');
    const tailwindConfig = 'export default { plugins: { "@tailwindcss/postcss": {} } };\n';
    writeFile(tmpDir, "postcss.config.mjs", tailwindConfig);

    // package.json wins, then .postcssrc*, then postcss.config.*.
    const first = await runInit(tmpDir, { platform: "node" });
    expect(first.output).toContain(TAILWIND_HINT);
    expect(first.result.installedDeps).not.toContain("@tailwindcss/postcss");

    writeFile(tmpDir, "package.json", JSON.stringify(pkg));
    const second = await runInit(tmpDir, { platform: "node" });
    expect(second.output).toContain(TAILWIND_HINT);
    expect(readFile(tmpDir, "postcss.config.mjs")).toBe(tailwindConfig);
  });

  it("skips projects whose Vite config already sets up Tailwind", async () => {
    setupTailwindLoaderProject("@tailwindcss/turbopack");
    writeFile(
      tmpDir,
      "vite.config.ts",
      'import tailwindcss from "@tailwindcss/vite";\nimport vinext from "vinext";\nexport default { plugins: [tailwindcss(), vinext()] };\n',
    );

    const { result } = await runInit(tmpDir, { platform: "node" });

    expect(fs.existsSync(path.join(tmpDir, "postcss.config.mjs"))).toBe(false);
    expect(result.installedDeps).not.toContain("@tailwindcss/postcss");
  });

  it("does nothing for projects without Tailwind", async () => {
    setupProject(tmpDir);
    writeFile(tmpDir, "next.config.ts", "export default { turbopack: { rules: {} } };\n");

    const { result, output } = await runInit(tmpDir, { platform: "node" });

    expect(fs.readdirSync(tmpDir).some((name) => /postcss/.test(name))).toBe(false);
    expect(result.installedDeps).not.toContain("@tailwindcss/postcss");
    expect(output).not.toContain("postcss.config.mjs");
  });
});

// ─── Dependency Installation ─────────────────────────────────────────────────

describe("init — dependency installation", () => {
  it("installs the current cf release tags as quoted package-manager arguments", async () => {
    setupProject(tmpDir);
    const { execCalls } = await runInit(tmpDir, {
      cloudflare: {
        dataCache: "none",
        cdnCache: "none",
        imageOptimization: "none",
      },
    });
    const install = execCalls.find(({ cmd }) => cmd.includes("@cloudflare/vite-plugin@"));
    expect(install?.cmd).toContain('"@cloudflare/vite-plugin@^2"');
    expect(install?.cmd).toContain('"cf@latest"');
  });

  it("prints dependencies as a dashed list", async () => {
    setupProject(tmpDir, { router: "pages" });

    const { output } = await runInit(tmpDir);

    expect(output).toContain("  Installing dependencies:\n    - vinext\n    - @vinext/cloudflare");
    expect(output).toContain(
      "  Installing devDependencies:\n    - vite@^8\n    - @vitejs/plugin-react",
    );
    expect(output).toContain("    ✓ Added dependencies to dependencies:\n      - vinext");
    expect(output).toContain(
      "    ✓ Added dependencies to devDependencies:\n      - vite@^8\n      - @vitejs/plugin-react",
    );
    expect(output).not.toContain("Installing vinext, vite");
  });

  it("writes all project setup before invoking the package manager", async () => {
    setupProject(tmpDir, { router: "app" });
    const setupAtInstall: Array<{
      scripts: Record<string, string>;
      viteConfigExists: boolean;
      wranglerConfigExists: boolean;
      gitignore: string;
    }> = [];

    await runInit(tmpDir, {
      _exec: () => {
        const packageJson = JSON.parse(readFile(tmpDir, "package.json"));
        setupAtInstall.push({
          scripts: packageJson.scripts,
          viteConfigExists: fs.existsSync(path.join(tmpDir, "vite.config.ts")),
          wranglerConfigExists: fs.existsSync(path.join(tmpDir, "wrangler.jsonc")),
          gitignore: readFile(tmpDir, ".gitignore"),
        });
      },
    });

    expect(setupAtInstall.length).toBeGreaterThan(0);
    for (const setup of setupAtInstall) {
      expect(setup.scripts).toMatchObject({
        "dev:vinext": "vite dev --port 3001",
        "build:vinext": "vite build",
        "start:vinext": "wrangler dev --config dist/server/wrangler.json",
        "deploy:vinext": "vinext-cloudflare deploy --config dist/server/wrangler.json",
      });
      expect(setup.viteConfigExists).toBe(true);
      expect(setup.wranglerConfigExists).toBe(true);
      expect(setup.gitignore).toContain(".vinext/");
      expect(setup.gitignore).toContain("dist/");
    }
  });

  it("leaves the project fully configured when dependency installation fails", async () => {
    setupProject(tmpDir, { router: "app" });

    await expect(
      runInit(tmpDir, {
        _exec: () => {
          throw new Error("dependency install requires script approval");
        },
      }),
    ).rejects.toThrow("dependency install requires script approval");

    const packageJson = JSON.parse(readFile(tmpDir, "package.json"));
    expect(packageJson).toMatchObject({
      type: "module",
      scripts: {
        "dev:vinext": "vite dev --port 3001",
        "build:vinext": "vite build",
        "start:vinext": "wrangler dev --config dist/server/wrangler.json",
        "deploy:vinext": "vinext-cloudflare deploy --config dist/server/wrangler.json",
      },
    });
    expect(fs.existsSync(path.join(tmpDir, "vite.config.ts"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "wrangler.jsonc"))).toBe(true);
    expect(readFile(tmpDir, ".gitignore")).toContain(".vinext/");
    expect(readFile(tmpDir, ".gitignore")).toContain("dist/");
  });

  it("adds pnpm approve-builds recovery instructions for blocked build scripts", async () => {
    setupProject(tmpDir, { router: "pages" });
    writeFile(tmpDir, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");

    const { result, output } = await runInit(tmpDir, {
      _exec: () => {
        const error = new Error("pnpm install failed") as Error & { stderr: string };
        error.stderr =
          "Ignored build scripts: esbuild. Run pnpm approve-builds to pick which dependencies should be allowed to run scripts.";
        throw error;
      },
    });

    expect(result.installedDeps).toEqual([]);
    expect(output).toContain("Dependency installation is waiting for build-script approval");
    expect(output).toContain(
      "Dependency installation is incomplete because pnpm blocked dependency build scripts:",
    );
    expect(output).toContain("1. Review and approve the required build scripts:");
    expect(output).toContain("pnpm approve-builds");
    expect(output).toContain("2. Finish installing dependencies:");
    expect(output).toContain("pnpm install");
    expect(output).not.toContain("Added dependencies to devDependencies:");
  });

  it("detects blocked builds after a successful pnpm install", async () => {
    setupProject(tmpDir, { router: "pages" });
    writeFile(tmpDir, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");

    const { result, output } = await runInit(tmpDir, {
      _inspectPnpmIgnoredBuilds: () =>
        "Automatically ignored builds during installation:\n  esbuild\n  workerd\n",
    });

    expect(result.installedDeps).toContain("vinext");
    expect(output).toContain("pnpm approve-builds");
    expect(output).toContain("pnpm install");
    expect(output).toContain("Added dependencies to devDependencies:");
  });

  it("does not request approval when pnpm has no automatically ignored builds", async () => {
    setupProject(tmpDir, { router: "pages" });
    writeFile(tmpDir, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");

    const { result, output } = await runInit(tmpDir, {
      _inspectPnpmIgnoredBuilds: () =>
        "Automatically ignored builds during installation:\n  None\n\nExplicitly ignored package builds:\n  msw\n",
    });

    expect(result.installedDeps).toContain("vinext");
    expect(output).not.toContain("pnpm approve-builds");
  });

  it("does not classify non-pnpm install failures as approve-builds errors", async () => {
    setupProject(tmpDir, { router: "pages" });

    await expect(
      runInit(tmpDir, {
        _exec: () => {
          throw new Error("Ignored build scripts: unrelated npm failure");
        },
      }),
    ).rejects.toThrow("Ignored build scripts: unrelated npm failure");
  });

  it("continues the main dependency add after a React approve-builds warning", async () => {
    setupProject(tmpDir, { router: "app" });
    setupFakeReact(tmpDir, "19.2.3");
    writeFile(tmpDir, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    const commands: string[] = [];

    const { result, output } = await runInit(tmpDir, {
      _exec: (cmd) => {
        commands.push(cmd);
        if (cmd.includes("react@latest")) {
          throw Object.assign(new Error("pnpm add failed"), {
            output: "Ignored build scripts. Run pnpm approve-builds.",
          });
        }
      },
    });

    expect(
      commands.some((cmd) => cmd.includes("react-server-dom-webpack") && !cmd.includes("-D")),
    ).toBe(true);
    expect(result.installedDeps).toContain("react-server-dom-webpack");
    expect(output).toContain("pnpm approve-builds");
  });

  it("detects missing vinext and vite dependencies and installs them", async () => {
    setupProject(tmpDir, { router: "app" });

    const { result } = await runInit(tmpDir);

    expect(result.installedDeps).toContain("vinext");
    expect(result.installedDeps).toContain("vite@^8");
  });

  it("detects missing @vitejs/plugin-rsc for App Router", async () => {
    setupProject(tmpDir, { router: "app" });

    const { result } = await runInit(tmpDir);

    expect(result.installedDeps).toContain("@vitejs/plugin-react");
    expect(result.installedDeps).toContain("@vitejs/plugin-rsc");
  });

  it("treats src/app projects as App Router", async () => {
    setupProject(tmpDir);
    fs.rmSync(path.join(tmpDir, "app"), { recursive: true, force: true });

    mkdir(tmpDir, "src/app");
    writeFile(
      tmpDir,
      "src/app/page.tsx",
      "export default function Home() { return <div>hi</div> }",
    );
    writeFile(
      tmpDir,
      "src/app/layout.tsx",
      "export default function Layout({ children }) { return <html><body>{children}</body></html> }",
    );

    const { result } = await runInit(tmpDir);

    expect(result.installedDeps).toContain("@vitejs/plugin-react");
    expect(result.installedDeps).toContain("@vitejs/plugin-rsc");
    expect(result.installedDeps).toContain("react-server-dom-webpack");
  });

  it("detects missing react-server-dom-webpack for App Router", async () => {
    setupProject(tmpDir, { router: "app" });

    const { result } = await runInit(tmpDir);

    expect(result.installedDeps).toContain("@vitejs/plugin-react");
    expect(result.installedDeps).toContain("react-server-dom-webpack");
  });

  it("does not require @vitejs/plugin-rsc for Pages Router", async () => {
    setupProject(tmpDir, { router: "pages" });

    const { result } = await runInit(tmpDir);

    expect(result.installedDeps).toContain("@vitejs/plugin-react");
    expect(result.installedDeps).not.toContain("@vitejs/plugin-rsc");
  });

  it("does not require react-server-dom-webpack for Pages Router", async () => {
    setupProject(tmpDir, { router: "pages" });

    const { result } = await runInit(tmpDir);

    expect(result.installedDeps).toContain("@vitejs/plugin-react");
    expect(result.installedDeps).not.toContain("react-server-dom-webpack");
  });

  it("upgrades React before installing dev deps when React is too old (App Router)", async () => {
    setupProject(tmpDir, { router: "app" });
    setupFakeReact(tmpDir, "19.2.3");

    const { execCalls } = await runInit(tmpDir);

    // The first exec call should be the React upgrade (without -D)
    const reactUpgradeCall = execCalls.find(
      (c) => c.cmd.includes("react@latest") && c.cmd.includes("react-dom@latest"),
    );
    expect(reactUpgradeCall).toBeDefined();
    // The React upgrade should NOT use -D flag (keeps them in dependencies)
    expect(reactUpgradeCall!.cmd).not.toContain("-D");

    // The second exec call should install runtime framework deps (without -D).
    const runtimeDepsCall = execCalls.find(
      (c) => c.cmd.includes("react-server-dom-webpack") && !c.cmd.includes("-D"),
    );
    expect(runtimeDepsCall).toBeDefined();

    // The dev deps install should still use -D.
    const devDepsCall = execCalls.find(
      (c) =>
        c.cmd.includes("@vitejs/plugin-react") &&
        c.cmd.includes("@vitejs/plugin-rsc") &&
        c.cmd.includes("-D"),
    );
    expect(devDepsCall).toBeDefined();

    // React upgrade should come before framework deps that peer on React.
    const upgradeIdx = execCalls.indexOf(reactUpgradeCall!);
    const runtimeDepsIdx = execCalls.indexOf(runtimeDepsCall!);
    const devDepsIdx = execCalls.indexOf(devDepsCall!);
    expect(upgradeIdx).toBeLessThan(runtimeDepsIdx);
    expect(runtimeDepsIdx).toBeLessThan(devDepsIdx);
  });

  it("upgrades a declared @vitejs/plugin-react major below vinext's peer range before vinext", async () => {
    setupProject(tmpDir, {
      router: "pages",
      extraPkg: { devDependencies: { "@vitejs/plugin-react": "^4.3.4" } },
    });
    setupFakePackage(tmpDir, "@vitejs/plugin-react", "4.7.0");

    const { execCalls, output } = await runInit(tmpDir);

    const upgradeCall = execCalls.find((c) => c.cmd.includes('"@vitejs/plugin-react@latest"'));
    expect(upgradeCall?.cmd).toContain("-D");
    const vinextCall = execCalls.find((c) => c.cmd.includes('"vinext"'));
    expect(execCalls.indexOf(upgradeCall!)).toBeLessThan(execCalls.indexOf(vinextCall!));
    expect(output).toContain("  Upgrading devDependencies:\n    - @vitejs/plugin-react");
  });

  it("upgrades an installed @vitejs/plugin-react below the floor of a supported major", async () => {
    setupProject(tmpDir, {
      router: "pages",
      extraPkg: { devDependencies: { "@vitejs/plugin-react": "^5.0.1" } },
    });
    setupFakePackage(tmpDir, "@vitejs/plugin-react", "5.0.3");

    const { execCalls } = await runInit(tmpDir);

    expect(execCalls.some((c) => c.cmd.includes('"@vitejs/plugin-react@latest"'))).toBe(true);
  });

  it("upgrades an installed @vitejs/plugin-react prerelease outside vinext's peer range", async () => {
    setupProject(tmpDir, {
      router: "pages",
      extraPkg: { devDependencies: { "@vitejs/plugin-react": "6.0.0-beta.0" } },
    });
    setupFakePackage(tmpDir, "@vitejs/plugin-react", "6.0.0-beta.0");

    const { execCalls } = await runInit(tmpDir);

    expect(execCalls.some((c) => c.cmd.includes('"@vitejs/plugin-react@latest"'))).toBe(true);
  });

  it("keeps a declared @vitejs/plugin-react union whose installed match is supported", async () => {
    setupProject(tmpDir, {
      router: "pages",
      extraPkg: { devDependencies: { "@vitejs/plugin-react": "4 || ^6" } },
    });
    setupFakePackage(tmpDir, "@vitejs/plugin-react", "6.1.2");

    const { execCalls } = await runInit(tmpDir);

    expect(execCalls.some((c) => c.cmd.includes("@vitejs/plugin-react"))).toBe(false);
  });

  it("keeps a declared @vitejs/plugin-react inside vinext's peer range", async () => {
    setupProject(tmpDir, {
      router: "pages",
      extraPkg: { devDependencies: { "@vitejs/plugin-react": "^5.0.1" } },
    });
    setupFakePackage(tmpDir, "@vitejs/plugin-react", "5.2.0");

    const { execCalls } = await runInit(tmpDir);

    expect(execCalls.some((c) => c.cmd.includes("@vitejs/plugin-react"))).toBe(false);
  });

  it("rewrites a declared @vitejs/plugin-react below vinext's peer range without installing", async () => {
    setupProject(tmpDir, {
      router: "pages",
      extraPkg: { devDependencies: { "@vitejs/plugin-react": "^4.3.4" } },
    });

    await runInit(tmpDir, { install: false });

    const pkg = JSON.parse(fs.readFileSync(path.join(tmpDir, "package.json"), "utf-8"));
    expect(pkg.devDependencies["@vitejs/plugin-react"]).toBe("latest");
  });

  it("does not upgrade React when version is already compatible", async () => {
    setupProject(tmpDir, { router: "app" });
    setupFakeReact(tmpDir, "19.3.1");

    const { execCalls } = await runInit(tmpDir);

    // No React upgrade call
    const reactUpgradeCall = execCalls.find((c) => c.cmd.includes("react@latest"));
    expect(reactUpgradeCall).toBeUndefined();
  });

  it("upgrades an already declared RSDW below the floor (App Router)", async () => {
    setupProject(tmpDir, {
      router: "app",
      extraPkg: {
        dependencies: {
          react: "^19.3.1",
          "react-dom": "^19.3.1",
          "react-server-dom-webpack": "19.3.0",
          next: "^15.0.0",
        },
      },
    });
    setupFakeReact(tmpDir, "19.3.1");
    setupFakePackage(tmpDir, "react-dom", "19.3.1");
    setupFakePackage(tmpDir, "react-server-dom-webpack", "19.3.0");

    const { execCalls } = await runInit(tmpDir);

    const upgradeCall = execCalls.find((c) => c.cmd.includes("react-server-dom-webpack@latest"));
    expect(upgradeCall).toBeDefined();
    expect(upgradeCall!.cmd).toContain("react@latest");
    expect(upgradeCall!.cmd).toContain("react-dom@latest");
    expect(upgradeCall!.cmd).not.toContain("-D");
  });

  it("upgrades a declared RSDW pin below the floor before node_modules exists (App Router)", async () => {
    setupProject(tmpDir, {
      router: "app",
      extraPkg: {
        dependencies: {
          react: "^19.3.1",
          "react-dom": "^19.3.1",
          "react-server-dom-webpack": "19.3.0",
          next: "^15.0.0",
        },
      },
    });

    const { execCalls } = await runInit(tmpDir);

    const upgradeCall = execCalls.find((c) => c.cmd.includes("react-server-dom-webpack@latest"));
    expect(upgradeCall).toBeDefined();
    expect(upgradeCall!.cmd).toContain("react@latest");
    expect(upgradeCall!.cmd).toContain("react-dom@latest");
  });

  it("keeps a declared React canary above the floor when installing (App Router)", async () => {
    const canary = "19.4.0-canary-a1b2c3d4-20261101";
    setupProject(tmpDir, {
      router: "app",
      extraPkg: {
        dependencies: {
          react: canary,
          "react-dom": canary,
          "react-server-dom-webpack": canary,
          next: "^15.0.0",
        },
      },
    });
    setupFakeReact(tmpDir, canary);
    setupFakePackage(tmpDir, "react-dom", canary);
    setupFakePackage(tmpDir, "react-server-dom-webpack", canary);

    const { execCalls } = await runInit(tmpDir);

    expect(execCalls.find((c) => c.cmd.includes("react@latest"))).toBeUndefined();
  });

  function withUserAgent<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
    const previous = process.env.npm_config_user_agent;
    if (value === undefined) {
      delete process.env.npm_config_user_agent;
    } else {
      process.env.npm_config_user_agent = value;
    }

    return run().finally(() => {
      if (previous === undefined) {
        delete process.env.npm_config_user_agent;
      } else {
        process.env.npm_config_user_agent = previous;
      }
    });
  }

  it("calls exec with correct package manager for pnpm", async () => {
    setupProject(tmpDir, { router: "pages" });
    writeFile(tmpDir, "pnpm-lock.yaml", "lockfileVersion: 5");

    const { execCalls } = await runInit(tmpDir);

    const installCall = execCalls.find(
      (c) => c.cmd.includes("add -D") || c.cmd.includes("install -D"),
    );
    expect(installCall).toBeDefined();
    expect(installCall!.cmd).toMatch(/^pnpm add -D/);
  });

  it("can write missing dependency entries without installing them", async () => {
    setupProject(tmpDir, { router: "app" });

    const { execCalls } = await runInit(tmpDir, { install: false });
    const pkg = readPkg(tmpDir) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };

    expect(execCalls).toEqual([]);
    expect(pkg.dependencies).toMatchObject({
      vinext: "latest",
      "react-server-dom-webpack": "latest",
      "@vinext/cloudflare": "latest",
    });
    expect(pkg.devDependencies).toMatchObject({
      vite: "^8",
      "@vitejs/plugin-react": "latest",
      "@vitejs/plugin-rsc": "latest",
      "@cloudflare/vite-plugin": "1",
      wrangler: "latest",
    });
  });

  it.each(["dependencies", "devDependencies"])(
    "fails visibly when %s isn't an object without installing",
    async (key) => {
      setupProject(tmpDir, { router: "app", extraPkg: { [key]: "not-an-object" } });
      await expect(runInit(tmpDir, { install: false })).rejects.toThrow(
        `"${key}" in package.json must be an object`,
      );
      expect(readPkg(tmpDir)).toMatchObject({ [key]: "not-an-object" });
    },
  );

  // vinext requires Vite 8 (`assertSupportedViteVersion`, peer `^8.0.0`).
  it.each([
    ["^7.0.0", "^8"],
    ["^8.4.0", "^8.4.0"],
  ])("writes declared vite %s as %s without installing", async (declared, expected) => {
    setupProject(tmpDir, { router: "app", extraPkg: { devDependencies: { vite: declared } } });
    await runInit(tmpDir, { install: false });
    const pkg = readPkg(tmpDir) as { devDependencies?: Record<string, string> };
    expect(pkg.devDependencies?.vite).toBe(expected);
  });

  it("updates declared React pins before adding RSC without installing", async () => {
    setupProject(tmpDir, {
      router: "app",
      extraPkg: {
        dependencies: { react: "19.2.3", "react-dom": "^19.2.3", next: "^15.0.0" },
      },
    });

    const { execCalls } = await runInit(tmpDir, { install: false });
    const pkg = readPkg(tmpDir) as { dependencies: Record<string, string> };
    expect(execCalls).toEqual([]);
    expect(pkg.dependencies).toMatchObject({
      react: "latest",
      "react-dom": "latest",
      "react-server-dom-webpack": "latest",
    });
  });

  it("updates abbreviated React ranges before adding RSC without installing", async () => {
    setupProject(tmpDir, {
      router: "app",
      extraPkg: {
        dependencies: { react: "^18", "react-dom": "18.x", next: "^15.0.0" },
      },
    });

    const { execCalls } = await runInit(tmpDir, { install: false });
    const pkg = readPkg(tmpDir) as { dependencies: Record<string, string> };
    expect(execCalls).toEqual([]);
    expect(pkg.dependencies).toMatchObject({
      react: "latest",
      "react-dom": "latest",
      "react-server-dom-webpack": "latest",
    });
  });

  it("updates prerelease React pins before adding RSC without installing", async () => {
    setupProject(tmpDir, {
      router: "app",
      extraPkg: {
        dependencies: {
          react: "19.0.0-rc-65a56d0e-20241020",
          "react-dom": "19.0.0-rc-65a56d0e-20241020",
          next: "^15.0.0",
        },
      },
    });

    const { execCalls } = await runInit(tmpDir, { install: false });
    const pkg = readPkg(tmpDir) as { dependencies: Record<string, string> };
    expect(execCalls).toEqual([]);
    expect(pkg.dependencies).toMatchObject({
      react: "latest",
      "react-dom": "latest",
      "react-server-dom-webpack": "latest",
    });
  });

  it("aligns React canaries newer than the stable RSC floor in no-install mode", async () => {
    setupProject(tmpDir, {
      router: "app",
      extraPkg: {
        dependencies: {
          react: "19.3.0-canary-65a56d0e-20241020",
          "react-dom": "19.3.0-canary-65a56d0e-20241020",
          next: "^15.0.0",
        },
      },
    });

    const { execCalls } = await runInit(tmpDir, { install: false });
    const pkg = readPkg(tmpDir) as { dependencies: Record<string, string> };
    expect(execCalls).toEqual([]);
    expect(pkg.dependencies).toMatchObject({
      react: "latest",
      "react-dom": "latest",
      "react-server-dom-webpack": "latest",
    });
  });

  it("updates old React pins even when RSC is already declared in no-install mode", async () => {
    setupProject(tmpDir, {
      router: "app",
      extraPkg: {
        dependencies: {
          react: "19.2.3",
          "react-dom": "19.2.3",
          "react-server-dom-webpack": "latest",
          next: "^15.0.0",
        },
      },
    });

    const { execCalls } = await runInit(tmpDir, { install: false });
    const pkg = readPkg(tmpDir) as { dependencies: Record<string, string> };
    expect(execCalls).toEqual([]);
    expect(pkg.dependencies).toMatchObject({
      react: "latest",
      "react-dom": "latest",
      "react-server-dom-webpack": "latest",
    });
  });

  it("updates a declared RSDW pin below the floor without installing", async () => {
    setupProject(tmpDir, {
      router: "app",
      extraPkg: {
        dependencies: {
          react: "^19.3.1",
          "react-dom": "^19.3.1",
          "react-server-dom-webpack": "19.3.0",
          next: "^15.0.0",
        },
      },
    });

    const { execCalls } = await runInit(tmpDir, { install: false });
    const pkg = readPkg(tmpDir) as { dependencies: Record<string, string> };
    expect(execCalls).toEqual([]);
    expect(pkg.dependencies).toMatchObject({
      react: "latest",
      "react-dom": "latest",
      "react-server-dom-webpack": "latest",
    });
  });

  it("aligns an existing RSC canary when upgrading React without installing", async () => {
    const canary = "19.3.0-canary-65a56d0e-20241020";
    setupProject(tmpDir, {
      router: "app",
      extraPkg: {
        dependencies: {
          react: canary,
          "react-dom": canary,
          "react-server-dom-webpack": canary,
          next: "^15.0.0",
        },
      },
    });

    const { execCalls } = await runInit(tmpDir, { install: false });
    const pkg = readPkg(tmpDir) as { dependencies: Record<string, string> };
    expect(execCalls).toEqual([]);
    expect(pkg.dependencies).toMatchObject({
      react: "latest",
      "react-dom": "latest",
      "react-server-dom-webpack": "latest",
    });
  });

  it("updates old React dependency entries without installing when install is disabled", async () => {
    setupProject(tmpDir, { router: "app" });
    setupFakeReact(tmpDir, "19.2.3");

    const { execCalls, output } = await runInit(tmpDir, { install: false });
    const pkg = readPkg(tmpDir) as {
      dependencies?: Record<string, string>;
    };

    expect(execCalls).toEqual([]);
    expect(pkg.dependencies).toMatchObject({
      react: "latest",
      "react-dom": "latest",
    });
    expect(output).toContain(
      "✓ Upgraded react ^19.0.0 → latest\n    ✓ Upgraded react-dom ^19.0.0 → latest",
    );
  });

  it("reports the peerDependencies spec of a React package it upgrades", async () => {
    setupProject(tmpDir, {
      router: "app",
      extraPkg: {
        dependencies: { next: "^15.0.0" },
        peerDependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
      },
    });
    setupFakeReact(tmpDir, "19.2.3");

    const { output } = await runInit(tmpDir, {
      // npm saves the upgraded packages to dependencies.
      _exec: (cmd) => {
        if (!cmd.includes('"react@latest"')) return;
        const pkg = readPkg(tmpDir) as { dependencies: Record<string, string> };
        pkg.dependencies.react = "^19.3.1";
        pkg.dependencies["react-dom"] = "^19.3.1";
        writeFile(tmpDir, "package.json", JSON.stringify(pkg, null, 2));
      },
    });

    expect(output).toContain(
      "✓ Upgraded react ^19.0.0 → ^19.3.1\n    ✓ Upgraded react-dom ^19.0.0 → ^19.3.1",
    );
  });

  it("calls exec with bun when bun.lock exists", async () => {
    setupProject(tmpDir, { router: "pages" });
    writeFile(tmpDir, "bun.lock", "# bun lockfile");

    const { execCalls } = await runInit(tmpDir);

    const installCall = execCalls.find(
      (c) => c.cmd.includes("add -D") || c.cmd.includes("install -D"),
    );
    expect(installCall).toBeDefined();
    expect(installCall!.cmd).toMatch(/^bun add -D/);
  });

  it("uses package.json#packageManager when lock files are missing", async () => {
    setupProject(tmpDir, {
      router: "pages",
      extraPkg: { packageManager: "bun@1.2.3" },
    });

    const { execCalls } = await runInit(tmpDir);

    const installCall = execCalls.find(
      (c) => c.cmd.includes("add -D") || c.cmd.includes("install -D"),
    );
    expect(installCall).toBeDefined();
    expect(installCall!.cmd).toMatch(/^bun add -D/);
  });

  it("uses invoking package manager from npm_config_user_agent when project has no PM hints", async () => {
    setupProject(tmpDir, { router: "pages" });

    const { execCalls } = await withUserAgent("bun/1.2.3 npm/? node/v22.0.0", () =>
      runInit(tmpDir),
    );

    const installCall = execCalls.find(
      (c) => c.cmd.includes("add -D") || c.cmd.includes("install -D"),
    );
    expect(installCall).toBeDefined();
    expect(installCall!.cmd).toMatch(/^bun add -D/);
  });

  it("falls back to npm when no lock file, no packageManager, and no user-agent hint", async () => {
    setupProject(tmpDir, { router: "pages" });

    const { execCalls } = await withUserAgent(undefined, () => runInit(tmpDir));

    const installCall = execCalls.find(
      (c) => c.cmd.includes("install -D") || c.cmd.includes("add -D"),
    );
    expect(installCall).toBeDefined();
    expect(installCall!.cmd).toMatch(/^npm install -D/);
  });
});

// ─── Guard Rails ─────────────────────────────────────────────────────────────

describe("init — guard rails", () => {
  it("skips vite.config.ts when it already exists (without --force)", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "vite.config.ts", "export default {}");

    const { result } = await runInit(tmpDir, { platform: "node" });

    expect(result.generatedViteConfig).toBe(false);
    expect(result.skippedViteConfig).toBe(true);
    // Original config should be preserved
    const config = readFile(tmpDir, "vite.config.ts");
    expect(config).toBe("export default {}");
  });

  it("still runs all other steps when vite.config.ts exists", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "vite.config.ts", "export default {}");

    const { result } = await runInit(tmpDir, { platform: "node" });

    // Dependencies should still be installed
    expect(result.installedDeps).toContain("vite@^8");
    // ESM migration should still happen
    expect(result.addedTypeModule).toBe(true);
    // Scripts should still be added
    expect(result.addedScripts).toContain("dev:vinext");
    expect(result.addedScripts).toContain("build:vinext");
    expect(result.addedScripts).toContain("start:vinext");
    expect(result.addedScripts).not.toContain("deploy:vinext");
    // But vite config should be skipped
    expect(result.generatedViteConfig).toBe(false);
    expect(result.skippedViteConfig).toBe(true);
  });

  it("AST-updates a Cloudflare init when the existing Vite config lacks plugins", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "vite.config.ts", "export default {}");

    await runInit(tmpDir);

    const config = readFile(tmpDir, "vite.config.ts");
    expect(config).toContain('import vinext from "vinext"');
    expect(config).toContain("vinext({");
    expect(config).toContain("cloudflare(");
  });

  it("uses an existing Cloudflare plugin import when adding the call", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(
      tmpDir,
      "vite.config.ts",
      'import { cloudflare } from "@cloudflare/vite-plugin";\nexport default {};',
    );

    await runInit(tmpDir);

    const config = readFile(tmpDir, "vite.config.ts");
    expect(config.match(/@cloudflare\/vite-plugin/g)).toHaveLength(1);
    expect(config).toContain("cloudflare(");
  });

  it("AST-updates vite.config.ts with --force", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "vite.config.ts", "export default {}");

    const { result } = await runInit(tmpDir, { force: true });

    expect(result.generatedViteConfig).toBe(true);
    expect(result.skippedViteConfig).toBe(false);
    const config = readFile(tmpDir, "vite.config.ts");
    expect(config).toContain("vinext({");
  });

  for (const extension of ["js", "mjs"] as const) {
    it(`overwrites vite.config.${extension} in place with --force`, async () => {
      setupProject(tmpDir, { router: "app" });
      writeFile(tmpDir, `vite.config.${extension}`, "export default {}");

      await runInit(tmpDir, { force: true });

      expect(readFile(tmpDir, `vite.config.${extension}`)).toContain("cloudflare(");
      expect(fs.existsSync(path.join(tmpDir, "vite.config.ts"))).toBe(false);
    });
  }

  it("overwrites the active Vite config when multiple config files exist", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "vite.config.ts", "export default { ignored: true }");
    writeFile(tmpDir, "vite.config.js", "export default { active: true }");

    await runInit(tmpDir, { force: true });

    expect(readFile(tmpDir, "vite.config.js")).toContain("cloudflare(");
    expect(readFile(tmpDir, "vite.config.ts")).toContain("ignored: true");
  });

  it("AST-updates a CommonJS Vite config with --force", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "vite.config.cjs", "module.exports = {}");

    await runInit(tmpDir, { force: true });

    const config = readFile(tmpDir, "vite.config.cjs");
    expect(config).toContain('const vinext = require("vinext")');
    expect(config).toContain('require("@cloudflare/vite-plugin")');
    expect(config).toContain("cloudflare(");
  });

  it("renames and AST-updates a CommonJS vite.config.js before enabling ESM", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "vite.config.js", "module.exports = { server: { port: 4321 } };\n");

    const { result } = await runInit(tmpDir, { force: true });

    expect(result.renamedConfigs).toContainEqual(["vite.config.js", "vite.config.cjs"]);
    expect(fs.existsSync(path.join(tmpDir, "vite.config.js"))).toBe(false);
    const config = readFile(tmpDir, "vite.config.cjs");
    expect(config).toContain('const vinext = require("vinext")');
    expect(config).toContain('const { cloudflare } = require("@cloudflare/vite-plugin")');
    expect(config).toContain("server: { port: 4321 }");
    expect(config).not.toContain("import ");
  });

  it("refuses to overwrite an existing vite.config.cjs during CommonJS migration", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "vite.config.js", "module.exports = {};\n");
    writeFile(tmpDir, "vite.config.cjs", "module.exports = { existing: true };\n");
    const packageJsonBefore = readFile(tmpDir, "package.json");

    await expect(runInit(tmpDir, { force: true })).rejects.toThrow(
      "vite.config.cjs already exists",
    );

    expect(readFile(tmpDir, "vite.config.js")).toBe("module.exports = {};\n");
    expect(readFile(tmpDir, "vite.config.cjs")).toContain("existing: true");
    expect(readFile(tmpDir, "package.json")).toBe(packageJsonBefore);
  });

  it("exits when no package.json exists", async () => {
    mkdir(tmpDir, "app");

    const msg = await runInitExpectExit(tmpDir);
    expect(msg).toContain("process.exit(1)");
  });
});

// ─── Preserves Existing Project ─────────��────────────────────────────────────

describe("init — non-destructive", () => {
  it("preserves existing package.json fields", async () => {
    setupProject(tmpDir, {
      router: "app",
      extraPkg: {
        scripts: { dev: "next dev", build: "next build" },
        dependencies: { react: "^19.0.0", next: "^15.0.0" },
      },
    });

    await runInit(tmpDir);

    const pkg = readPkg(tmpDir) as Record<string, Record<string, string>>;
    expect(pkg.scripts.dev).toBe("next dev");
    expect(pkg.scripts.build).toBe("next build");
    expect(pkg.dependencies.react).toBe("^19.0.0");
    expect(pkg.dependencies.next).toBe("^15.0.0");
  });

  it("does not modify source files", async () => {
    setupProject(tmpDir, { router: "app" });
    const originalPage = readFile(tmpDir, "app/page.tsx");

    await runInit(tmpDir);

    expect(readFile(tmpDir, "app/page.tsx")).toBe(originalPage);
  });

  it("does not modify next.config", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, "next.config.mjs", "export default {};");
    const originalConfig = readFile(tmpDir, "next.config.mjs");

    await runInit(tmpDir);

    expect(readFile(tmpDir, "next.config.mjs")).toBe(originalConfig);
  });
});

// ─── Unit Tests: updateGitignore ─────────────────────────────────────────────

describe("updateGitignore", () => {
  it("creates .gitignore with vinext output directories when file does not exist", () => {
    const result = updateGitignore(tmpDir);

    expect(result).toBe(true);
    const content = readFile(tmpDir, ".gitignore");
    expect(content).toBe("/dist/\n.vinext/\n");
  });

  it("appends vinext output directories to existing .gitignore", () => {
    writeFile(tmpDir, ".gitignore", "node_modules/\n.env\n");

    const result = updateGitignore(tmpDir);

    expect(result).toBe(true);
    const content = readFile(tmpDir, ".gitignore");
    expect(content).toBe("node_modules/\n.env\n/dist/\n.vinext/\n");
  });

  it("appends only .vinext/ when /dist/ is already present", () => {
    writeFile(tmpDir, ".gitignore", "node_modules/\n/dist/\n");

    const result = updateGitignore(tmpDir);

    expect(result).toBe(true);
    const content = readFile(tmpDir, ".gitignore");
    expect(content).toBe("node_modules/\n/dist/\n.vinext/\n");
  });

  it("does not duplicate entries when already present", () => {
    writeFile(tmpDir, ".gitignore", "node_modules/\n/dist/\n.vinext/\n");

    const result = updateGitignore(tmpDir);

    expect(result).toBe(false);
    const content = readFile(tmpDir, ".gitignore");
    expect(content).toBe("node_modules/\n/dist/\n.vinext/\n");
  });

  it("handles .gitignore without trailing newline", () => {
    writeFile(tmpDir, ".gitignore", "node_modules/");

    const result = updateGitignore(tmpDir);

    expect(result).toBe(true);
    const content = readFile(tmpDir, ".gitignore");
    expect(content).toBe("node_modules/\n/dist/\n.vinext/\n");
  });

  it("handles existing entries with surrounding whitespace", () => {
    writeFile(tmpDir, ".gitignore", "node_modules/\n  /dist/  \n  .vinext/  \n");

    const result = updateGitignore(tmpDir);

    expect(result).toBe(false);
  });

  it("does not add /dist/ when dist/ (without leading slash) is already present", () => {
    writeFile(tmpDir, ".gitignore", "node_modules/\ndist/\n.vinext/\n");

    const result = updateGitignore(tmpDir);

    expect(result).toBe(false);
    const content = readFile(tmpDir, ".gitignore");
    expect(content).toBe("node_modules/\ndist/\n.vinext/\n");
  });

  it("does not add /dist/ when bare dist is already present", () => {
    writeFile(tmpDir, ".gitignore", "node_modules/\ndist\n.vinext/\n");

    const result = updateGitignore(tmpDir);

    expect(result).toBe(false);
    const content = readFile(tmpDir, ".gitignore");
    expect(content).toBe("node_modules/\ndist\n.vinext/\n");
  });

  it("does not add .vinext/ when anchored variant is already present", () => {
    writeFile(tmpDir, ".gitignore", "node_modules/\n/dist/\n/.vinext/\n");

    const result = updateGitignore(tmpDir);

    expect(result).toBe(false);
    const content = readFile(tmpDir, ".gitignore");
    expect(content).toBe("node_modules/\n/dist/\n/.vinext/\n");
  });

  it("adds .cloudflare/ for the Cloudflare platform by default", () => {
    const result = updateGitignore(tmpDir, "cloudflare");

    expect(result).toBe(true);
    expect(readFile(tmpDir, ".gitignore")).toBe("/dist/\n.vinext/\n.cloudflare/\n");
    expect(updateGitignore(tmpDir, "cloudflare")).toBe(false);
  });

  it("adds .wrangler/ for legacy Cloudflare init", () => {
    const result = updateGitignore(tmpDir, "cloudflare", true);

    expect(result).toBe(true);
    expect(readFile(tmpDir, ".gitignore")).toBe("/dist/\n.vinext/\n.wrangler/\n");
  });

  it("does not duplicate an existing Wrangler directory entry", () => {
    writeFile(tmpDir, ".gitignore", "/dist/\n.vinext/\n/.wrangler/\n");

    const result = updateGitignore(tmpDir, "cloudflare", true);

    expect(result).toBe(false);
    expect(readFile(tmpDir, ".gitignore")).toBe("/dist/\n.vinext/\n/.wrangler/\n");
  });
});

// ─── Integration: init updates .gitignore ────────────────────────────────────

describe("init — .gitignore", () => {
  it("adds vinext output directories to .gitignore during init", async () => {
    setupProject(tmpDir, { router: "app" });

    const { result } = await runInit(tmpDir);

    expect(result.updatedGitignore).toBe(true);
    const content = readFile(tmpDir, ".gitignore");
    expect(content).toContain("/dist/");
    expect(content).toContain(".vinext/");
    expect(content).toContain(".wrangler/");
  });

  it("does not add .wrangler/ for the Node platform", async () => {
    setupProject(tmpDir, { router: "app" });

    await runInit(tmpDir, { platform: "node" });

    expect(readFile(tmpDir, ".gitignore")).not.toContain(".wrangler/");
  });

  it("does not duplicate entries if already in .gitignore", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, ".gitignore", "node_modules/\n/dist/\n.vinext/\n.wrangler/\n");

    const { result } = await runInit(tmpDir);

    expect(result.updatedGitignore).toBe(false);
    // Ensure no duplication
    const content = readFile(tmpDir, ".gitignore");
    const matches = content.split("\n").filter((l: string) => l.trim() === "/dist/");
    expect(matches.length).toBe(1);
    const vinextMatches = content.split("\n").filter((l: string) => l.trim() === ".vinext/");
    expect(vinextMatches.length).toBe(1);
    const wranglerMatches = content.split("\n").filter((l: string) => l.trim() === ".wrangler/");
    expect(wranglerMatches.length).toBe(1);
  });

  it("preserves existing .gitignore entries when adding vinext output directories", async () => {
    setupProject(tmpDir, { router: "app" });
    writeFile(tmpDir, ".gitignore", "node_modules/\n.env\n.next/\n");

    const { result } = await runInit(tmpDir);

    expect(result.updatedGitignore).toBe(true);
    const content = readFile(tmpDir, ".gitignore");
    expect(content).toContain("node_modules/");
    expect(content).toContain(".env");
    expect(content).toContain(".next/");
    expect(content).toContain("/dist/");
    expect(content).toContain(".vinext/");
  });
});
