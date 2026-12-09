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
import { createRequire } from "node:module";
import { emitStandaloneOutput } from "../packages/vinext/src/build/standalone.js";
import { createExternalNextShimsPlugin } from "../packages/vinext/src/plugins/external-next-shims.js";
import {
  bundledReactSpecifiers,
  pagesExternalCandidates,
} from "../packages/vinext/src/plugins/pages-node-externals.js";
import {
  provideExternalNextShims,
  resetExternalNextShims,
} from "../packages/vinext/src/server/external-next-shims.js";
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
  return (JSON.parse(fs.readFileSync(manifest, "utf8")) as string[])
    .map(packageNameFromSpecifier)
    .filter((name) => name !== null);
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
        dependencies: {
          "native-addon": "1",
          next: "16",
          react: "19",
          vinext: "1",
          "@vinext/x": "1",
        },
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
    expect(
      pagesExternalCandidates(path.join(os.tmpdir(), "vinext-missing-project"), new Set()),
    ).toEqual([]);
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

// test/e2e/styled-jsx: a compiled component package requires
// `styled-jsx/style`, and the app installs its own styled-jsx. Next.js's
// require hook gives the external the styled-jsx its server renders with
// (packages/next/src/server/require-hook.ts:24), so the component's rules
// reach the SSR HTML with the page's.
describe("styled-jsx of Pages Router externals", () => {
  it("renders an external component's styled-jsx rules into the SSR HTML", async () => {
    const root = createProject({
      "node_modules/my-comps/package.json": JSON.stringify({ name: "my-comps", version: "1.0.0" }),
      "node_modules/my-comps/button.js": `Object.defineProperty(exports, "__esModule", { value: true });
function _interopDefault(ex) {
  return ex && typeof ex === "object" && "default" in ex ? ex["default"] : ex;
}
var _JSXStyle = _interopDefault(require("styled-jsx/style"));
var React = require("react");
exports.Button = function Button() {
  return React.createElement(
    "button",
    { className: "jsx-451104437" },
    "hello",
    React.createElement(_JSXStyle, { id: "451104437" }, ".jsx-451104437{color:cyan;}"),
  );
};
`,
      // The app's own styled-jsx: another instance, whose styles no registry collects.
      "node_modules/styled-jsx/package.json": JSON.stringify({
        name: "styled-jsx",
        version: "5.0.0",
        main: "index.js",
      }),
      "node_modules/styled-jsx/index.js": "exports.StyleRegistry = null;\n",
      "node_modules/styled-jsx/style.js":
        "module.exports = function JSXStyle() { return null; };\n",
      "pages/styled.jsx": `import { Button } from "my-comps/button";

export default function Page() {
  return (
    <div>
      <style jsx>{"p { color: red; }"}</style>
      <p>hello world</p>
      <Button />
    </div>
  );
}
`,
    });
    await build(root);
    expect(externalPackages(root)).toContain("my-comps");

    const result = await startProdServer({
      host: "127.0.0.1",
      port: 0,
      outDir: path.join(root, "dist"),
    });
    const server = "server" in result ? result.server : result;
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing server address");
      const response = await fetch(`http://127.0.0.1:${address.port}/styled`);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toMatch(/color:.*?red/);
      expect(html).toMatch(/color:.*?cyan/);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }, 120_000);
});

// Next.js copies what output file tracing reaches from each external
// (packages/next/src/build/collect-build-traces.ts:314, nodeFileTrace).
// vinext's standalone tracer follows the externals' require() calls the same
// way, so a package an external loads without declaring it ships too.
describe("standalone output of Pages Router externals", () => {
  it("copies an undeclared dependency an external requires and its .node binary", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-standalone-"));
    projects.push(root);
    const app = path.join(root, "app");
    const files: Record<string, string> = {
      "app/package.json": JSON.stringify({
        name: "app",
        dependencies: { "fake-native-addon": "1" },
      }),
      "app/dist/client/_next/static/main.js": "console.log('client');\n",
      "app/dist/server/entry.js": 'import addon from "fake-native-addon";\nconsole.log(addon);\n',
      "app/dist/server/vinext-externals.json": JSON.stringify(["fake-native-addon"]),
      // Declares no dependencies, as test/e2e/prerender-native-module's addon.
      "app/node_modules/fake-native-addon/package.json": JSON.stringify({
        name: "fake-native-addon",
        version: "1.0.0",
        main: "index.js",
      }),
      "app/node_modules/fake-native-addon/index.js":
        'module.exports = require("fake-bindings")("addon.node");\n',
      "app/node_modules/fake-native-addon/build/Release/addon.node": "binary",
      "app/node_modules/fake-bindings/package.json": JSON.stringify({
        name: "fake-bindings",
        version: "1.0.0",
        main: "index.js",
      }),
      "app/node_modules/fake-bindings/index.js": "module.exports = () => ({});\n",
      "fake-vinext/package.json": JSON.stringify({ name: "vinext", type: "module" }),
      "fake-vinext/dist/server/prod-server.js": "export async function startProdServer() {}\n",
    };
    for (const [file, code] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), code);
    }

    const result = emitStandaloneOutput({
      root: app,
      outDir: path.join(app, "dist"),
      vinextPackageRoot: path.join(root, "fake-vinext"),
    });

    expect(result.copiedPackages).toEqual(
      expect.arrayContaining(["fake-native-addon", "fake-bindings"]),
    );
    const standaloneModules = path.join(app, "dist", "standalone", "node_modules");
    expect(
      fs.existsSync(path.join(standaloneModules, "fake-native-addon/build/Release/addon.node")),
    ).toBe(true);
    expect(fs.existsSync(path.join(standaloneModules, "fake-bindings/index.js"))).toBe(true);
  });
});

// With React in `transpilePackages`, the SSR bundle carries its own React.
// Next.js keeps React external for the Pages Router
// (packages/next/src/build/handle-externals.ts:187), so a dependency loaded
// from node_modules always shares it; vinext maps the bundle's React to them.
describe("React for Pages Router externals", () => {
  it("maps React only where transpilePackages bundles it", () => {
    expect(bundledReactSpecifiers([])).toEqual([]);
    expect(bundledReactSpecifiers(["react", "react-dom"])).toEqual([
      "react",
      "react/jsx-runtime",
      "react/jsx-dev-runtime",
      "react-dom",
      "react-dom/server",
    ]);
  });

  it("registers the SSR bundle's React for externals, and only in the SSR environment", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-react-shims-"));
    projects.push(root);
    const plugin = createExternalNextShimsPlugin({
      getRoot: () => root,
      getExternalPackages: () => [],
      getShimSpecifiers: () => [],
      isWorkerRuntime: () => false,
      entryIds: [],
      getPagesDir: () => null,
      runtimeModule: "/vinext/server/external-next-shims.js",
      getEnvironmentSpecifiers: (name) =>
        name === "ssr" ? bundledReactSpecifiers(["react", "react-dom"]) : [],
    });
    const load = (
      plugin.load as { handler: (this: unknown, id: string) => Promise<string | undefined> }
    ).handler;
    const context = (name: string) => ({
      environment: { name },
      resolve: async (id: string) => ({ id: `/bundle/${id}.js`, external: false }),
    });

    const ssr = await load.call(context("ssr"), "\0virtual:vinext-external-next-shims");
    expect(ssr).toContain('from "react";');
    expect(ssr).toContain('from "react/jsx-runtime";');
    expect(ssr).toContain('from "react-dom";');
    const rsc = await load.call(context("rsc"), "\0virtual:vinext-external-next-shims");
    expect(rsc).not.toContain('"react"');
  });

  it("hands a CommonJS external the bundle's React instead of loading another copy", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-react-require-"));
    projects.push(root);
    const library = path.join(root, "node_modules", "react-library", "index.js");
    fs.mkdirSync(path.dirname(library), { recursive: true });
    fs.writeFileSync(library, 'module.exports = require("react");\n');

    const bundledReact = { default: { marker: "bundle" }, useState: () => "bundle-useState" };
    try {
      provideExternalNextShims("ssr", { react: bundledReact });
      const react = createRequire(library)(library) as {
        useState: () => string;
        default: unknown;
        __esModule?: boolean;
      };
      expect(react.useState).toBe(bundledReact.useState);
      expect(react.default).toBe(bundledReact.default);
      expect(react.__esModule).toBe(true);
    } finally {
      resetExternalNextShims();
    }
  });
});

// Next.js keeps one `next` in the process, so a Pages Router dependency loaded
// from node_modules that requires `next/link` renders with Next's own link
// (packages/next/src/server/require-hook.ts). vinext maps it to its shim, as
// for `serverExternalPackages`.
describe("next/* imports of Pages Router externals", () => {
  it("maps a Pages CommonJS external's next/link to vinext's shim in the SSR environment", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-pages-next-shims-"));
    projects.push(root);
    const library = path.join(root, "node_modules", "seo-link", "index.js");
    fs.mkdirSync(path.dirname(library), { recursive: true });
    fs.writeFileSync(
      path.join(root, "node_modules", "seo-link", "package.json"),
      JSON.stringify({ name: "seo-link", version: "1.0.0", main: "index.js" }),
    );
    fs.writeFileSync(library, 'module.exports = require("next/link");\n');

    const plugin = createExternalNextShimsPlugin({
      getRoot: () => root,
      getExternalPackages: () => [],
      getShimSpecifiers: () => ["next/link", "next/image"],
      isWorkerRuntime: () => false,
      entryIds: [],
      getPagesDir: () => null,
      runtimeModule: "/vinext/server/external-next-shims.js",
      getEnvironmentExternalPackages: (name) => (name === "ssr" ? ["seo-link"] : []),
    });
    const load = (
      plugin.load as { handler: (this: unknown, id: string) => Promise<string | undefined> }
    ).handler;
    const context = (name: string) => ({
      environment: { name },
      resolve: async (id: string) => ({ id: `/shims/${id}.js`, external: false }),
    });
    const ssr = await load.call(context("ssr"), "\0virtual:vinext-external-next-shims");
    expect(ssr).toContain('from "next/link";');
    expect(ssr).not.toContain('"next/image"');
    const rsc = await load.call(context("rsc"), "\0virtual:vinext-external-next-shims");
    expect(rsc).not.toContain('"next/link"');

    const Link = function Link() {};
    const shimLink = { default: Link };
    try {
      provideExternalNextShims("ssr", { "next/link": shimLink });
      const loaded = createRequire(library)(library) as { default: unknown };
      expect(loaded.default).toBe(Link);
    } finally {
      resetExternalNextShims();
    }
  });
});
