/**
 * `bundlePagesRouterDependencies`: the Pages Router server loads its
 * `node_modules` dependencies from `node_modules` unless the option is on.
 *
 * Next.js defaults the option to `false` (packages/next/src/server/config-shared.ts:2506).
 * Webpack then externalizes the dependencies of every non-App layer
 * (packages/next/src/build/handle-externals.ts:387) and Turbopack installs
 * `ExternalCjsModulesResolvePlugin` in Pages contexts
 * (crates/next-core/src/next_server/context.rs:209). A CommonJS package that
 * finds its files from its own location (`__dirname`, or `bindings` walking up
 * from the calling file to the package root) only works loaded in place.
 *
 * The packages below reproduce test/e2e/prerender-native-module: a fake
 * `bindings` that locates the caller's package root from the stack and loads
 * `build/Release/<name>` from it, and an addon package that calls it the way
 * `sqlite3` does.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBuilder, type Plugin } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { resolveNextConfig } from "../packages/vinext/src/config/next-config.js";
import { pagesExternalCandidates } from "../packages/vinext/src/plugins/pages-node-externals.js";
import { startProdServer } from "../packages/vinext/src/server/prod-server.js";
import { packageNameFromSpecifier } from "../packages/vinext/src/utils/package-name.js";

const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");

const FILES: Record<string, string> = {
  "package.json": JSON.stringify({
    name: "pages-router-dependencies-app",
    private: true,
    type: "module",
    dependencies: {
      "dirname-reader": "1.0.0",
      "fake-bindings": "1.0.0",
      "fake-native-addon": "1.0.0",
      "esmodule-default": "1.0.0",
      "split-conditions": "1.0.0",
    },
  }),
  // Reads a sibling file through `__dirname`.
  "node_modules/dirname-reader/package.json": JSON.stringify({
    name: "dirname-reader",
    version: "1.0.0",
    main: "index.js",
  }),
  "node_modules/dirname-reader/index.js": `const fs = require("fs");
const path = require("path");
exports.read = function read() {
  return fs.readFileSync(path.join(__dirname, "payload.txt"), "utf8").trim();
};
`,
  "node_modules/dirname-reader/payload.txt": "read-from-node-modules\n",
  // test/e2e/prerender-native-module/bindings/index.js, reduced.
  "node_modules/fake-bindings/package.json": JSON.stringify({
    name: "fake-bindings",
    version: "1.0.0",
    main: "index.js",
  }),
  "node_modules/fake-bindings/index.js": `const fs = require("fs");
const path = require("path");
function getCallerFile() {
  const { prepareStackTrace } = Error;
  try {
    Error.prepareStackTrace = (_error, stack) => stack;
    for (const frame of new Error().stack) {
      const fileName = frame.getFileName();
      if (typeof fileName === "string" && fileName !== __filename) return fileName;
    }
  } finally {
    Error.prepareStackTrace = prepareStackTrace;
  }
  throw new Error("bindings: could not determine the calling file");
}
function getPackageRoot(file) {
  let dir = path.dirname(file.startsWith("file:") ? new URL(file).pathname : file);
  while (!fs.existsSync(path.join(dir, "package.json"))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error("bindings: found no package.json above " + file);
    dir = parent;
  }
  return dir;
}
module.exports = function bindings(name) {
  const binary = path.join(getPackageRoot(getCallerFile()), "build", "Release", name);
  if (!fs.existsSync(binary)) throw new Error("bindings: " + binary + " does not exist");
  return require(binary);
};
`,
  "node_modules/fake-native-addon/package.json": JSON.stringify({
    name: "fake-native-addon",
    version: "1.0.0",
    main: "index.js",
  }),
  "node_modules/fake-native-addon/index.js": `module.exports = require("fake-bindings")("addon.js");\n`,
  // Stands in for the compiled `.node` binary.
  "node_modules/fake-native-addon/build/Release/addon.js": `module.exports = { CONTEXT_AWARE: true };\n`,
  // Turbopack reads an external CommonJS default through `interopEsm`.
  "node_modules/esmodule-default/package.json": JSON.stringify({
    name: "esmodule-default",
    version: "1.0.0",
    main: "index.js",
  }),
  "node_modules/esmodule-default/index.js": `Object.defineProperty(exports, "__esModule", { value: true });
exports.default = function greet() { return "default-export"; };
`,
  // `require` and `import` select different CommonJS files, so Node's ESM
  // loader would not load what was bundled: Turbopack bundles it
  // (crates/next-core/src/next_server/resolve.rs:272).
  "node_modules/split-conditions/package.json": JSON.stringify({
    name: "split-conditions",
    version: "1.0.0",
    exports: { ".": { import: "./import.js", require: "./require.js" } },
  }),
  "node_modules/split-conditions/import.js": `module.exports = "import-condition";\n`,
  "node_modules/split-conditions/require.js": `module.exports = "require-condition";\n`,
  "pages/index.jsx": `import { read } from "dirname-reader";
import addon from "fake-native-addon";
import greet from "esmodule-default";
import split from "split-conditions";

export function getServerSideProps() {
  return {
    props: {
      values: [read(), String(addon.CONTEXT_AWARE), greet(), split].join("|"),
    },
  };
}

export default function Page({ values }) {
  return <p id="values">{values}</p>;
}
`,
};

const EXTERNAL_PACKAGES = ["dirname-reader", "fake-native-addon", "esmodule-default"];

const projects: string[] = [];

afterAll(() => {
  for (const root of projects) fs.rmSync(root, { recursive: true, force: true });
});

/** A project whose node_modules is the workspace's plus its own packages. */
function createProject(extraFiles: Record<string, string> = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-router-dependencies-"));
  projects.push(root);
  const nodeModules = path.join(root, "node_modules");
  fs.mkdirSync(nodeModules);
  for (const entry of fs.readdirSync(ROOT_NODE_MODULES)) {
    if (entry.startsWith(".")) continue;
    if (entry.startsWith("@")) {
      fs.mkdirSync(path.join(nodeModules, entry));
      for (const scoped of fs.readdirSync(path.join(ROOT_NODE_MODULES, entry))) {
        fs.symlinkSync(
          path.join(ROOT_NODE_MODULES, entry, scoped),
          path.join(nodeModules, entry, scoped),
        );
      }
    } else {
      fs.symlinkSync(path.join(ROOT_NODE_MODULES, entry), path.join(nodeModules, entry));
    }
  }
  for (const [file, code] of Object.entries({ ...FILES, ...extraFiles })) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), code);
  }
  return root;
}

async function build(root: string): Promise<void> {
  const builder = await createBuilder({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [vinext({ appDir: root })],
  });
  await builder.buildApp();
}

function externalPackages(root: string): string[] {
  const manifest = path.join(root, "dist", "server", "vinext-externals.json");
  if (!fs.existsSync(manifest)) return [];
  return (JSON.parse(fs.readFileSync(manifest, "utf8")) as string[]).map(packageNameFromSpecifier);
}

function serverCode(root: string): string {
  const serverDir = path.join(root, "dist", "server");
  return fs
    .readdirSync(serverDir, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.m?js$/.test(file))
    .map((file) => fs.readFileSync(path.join(serverDir, file), "utf8"))
    .join("\n");
}

describe("bundlePagesRouterDependencies config", () => {
  it("defaults to false, like Next.js", async () => {
    expect((await resolveNextConfig(null)).bundlePagesRouterDependencies).toBe(false);
    expect((await resolveNextConfig({})).bundlePagesRouterDependencies).toBe(false);
  });

  it("reads the top-level option", async () => {
    expect(
      (await resolveNextConfig({ bundlePagesRouterDependencies: true }))
        .bundlePagesRouterDependencies,
    ).toBe(true);
  });

  it("lets the deprecated experimental.bundlePagesExternals win, as Next.js copies it over", async () => {
    expect(
      (await resolveNextConfig({ experimental: { bundlePagesExternals: true } }))
        .bundlePagesRouterDependencies,
    ).toBe(true);
    expect(
      (
        await resolveNextConfig({
          bundlePagesRouterDependencies: true,
          experimental: { bundlePagesExternals: false },
        })
      ).bundlePagesRouterDependencies,
    ).toBe(false);
  });
});

describe("pagesExternalCandidates", () => {
  it("lists declared dependencies that may be external, for Nitro to trace", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-external-candidates-"));
    projects.push(root);
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({
        dependencies: { "native-addon": "1", next: "16", react: "19", vinext: "1", "@vinext/x": "1" },
        optionalDependencies: { "optional-addon": "1" },
        devDependencies: { "dev-tool": "1", "styled-jsx": "5", transpiled: "1" },
      }),
    );
    expect(pagesExternalCandidates(root, new Set(["transpiled"])).sort()).toEqual([
      "dev-tool",
      "native-addon",
      "optional-addon",
    ]);
  });

  it("returns nothing without a readable package.json", () => {
    expect(pagesExternalCandidates(path.join(os.tmpdir(), "vinext-missing-project"), new Set())).toEqual(
      [],
    );
  });
});

// Runs vinext's config hook alongside a Nitro plugin, then its Nitro module
// and the `build:before` merge, and returns the resulting `traceDeps`.
async function nitroTraceDeps(extraFiles: Record<string, string> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-nitro-trace-"));
  projects.push(root);
  const files: Record<string, string> = {
    "package.json": JSON.stringify({
      name: "pages-nitro-trace",
      private: true,
      dependencies: { "native-addon": "1.0.0", "styled-jsx": "5.0.0", next: "16.0.0" },
    }),
    "pages/index.jsx": "export default function Page() { return <p>home</p>; }\n",
    ...extraFiles,
  };
  for (const [file, code] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), code);
  }
  const plugins = vinext({ appDir: root, rsc: false }) as Plugin[];
  const configPlugin = plugins.find((plugin) => plugin?.name === "vinext:config") as Plugin & {
    config(config: unknown, env: unknown): Promise<unknown>;
  };
  await configPlugin.config(
    { root, plugins: [{ name: "nitro" }] },
    { command: "build", mode: "production" },
  );
  const setupPlugin = plugins.find((plugin) => plugin?.name === "vinext:nitro-setup") as Plugin & {
    nitro: { setup(nitro: unknown): Promise<void> };
  };
  const afterEach: ((event: { name: string }) => void)[] = [];
  const nitro = {
    options: { dev: false, node: true, routeRules: {}, traceDeps: [] as (string | RegExp)[] },
    hooks: {
      callHook: async () => {},
      hook: () => {},
      afterEach: (callback: (event: { name: string }) => void) => {
        afterEach.push(callback);
        return () => {};
      },
    },
  };
  await setupPlugin.nitro.setup(nitro);
  for (const callback of afterEach) callback({ name: "build:before" });
  return nitro.options.traceDeps;
}

function tracesPackage(traceDeps: readonly (string | RegExp)[], name: string): boolean {
  return traceDeps.some(
    (dep) => dep instanceof RegExp && new RegExp(`^(?:${dep.source})$`).test(name),
  );
}

describe("Pages Router dependencies on Nitro", () => {
  it("traces the declared dependencies the Pages Router may leave external", async () => {
    const traceDeps = await nitroTraceDeps();
    expect(tracesPackage(traceDeps, "native-addon")).toBe(true);
    // Bundled with vinext's runtime, never external.
    expect(tracesPackage(traceDeps, "styled-jsx")).toBe(false);
  });

  it("traces none of them with bundlePagesRouterDependencies", async () => {
    const traceDeps = await nitroTraceDeps({
      "next.config.mjs": "export default { bundlePagesRouterDependencies: true };\n",
    });
    expect(tracesPackage(traceDeps, "native-addon")).toBe(false);
  });
});

describe("Pages Router dependencies", () => {
  it("loads CommonJS dependencies from node_modules by default", async () => {
    const root = createProject();
    await build(root);

    const externals = externalPackages(root);
    expect(externals).toEqual(expect.arrayContaining(EXTERNAL_PACKAGES));
    expect(externals).not.toContain("split-conditions");
    expect(serverCode(root)).not.toContain("payload.txt");

    const result = await startProdServer({
      host: "127.0.0.1",
      port: 0,
      outDir: path.join(root, "dist"),
    });
    const server = "server" in result ? result.server : result;
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing server address");
      const response = await fetch(`http://127.0.0.1:${address.port}/`);
      expect(response.status).toBe(200);
      const html = (await response.text()).replaceAll("<!-- -->", "");
      expect(html).toContain(
        '<p id="values">read-from-node-modules|true|default-export|import-condition</p>',
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }, 120_000);

  it("bundles them with bundlePagesRouterDependencies", async () => {
    const root = createProject({
      "next.config.mjs": "export default { bundlePagesRouterDependencies: true };\n",
    });
    await build(root);

    const externals = externalPackages(root);
    for (const name of [...EXTERNAL_PACKAGES, "split-conditions"]) {
      expect(externals).not.toContain(name);
    }
    expect(serverCode(root)).toContain("payload.txt");
  }, 120_000);
});
