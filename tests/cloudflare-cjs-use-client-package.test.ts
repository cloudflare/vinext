// #1219: a "use client" module that tsc compiled to CommonJS (`exports.X = X`,
// next/script through __importDefault), nested in a React library whose entry
// re-exports it, like @next/third-parties/google. Rendered from a Server
// Component with @cloudflare/vite-plugin, SSR failed with "Element type is
// invalid ... but got: undefined": plugin-rsc's `rsc:use-client` only reads
// ESM exports, so the client reference had none. Past that, the dev ssr copy
// got next/script's module namespace ("got: object").
//
// Next.js proxies every export of a CommonJS client module
// (packages/next/src/build/webpack/loaders/next-flight-loader/index.ts,
// `createProxy`), and renders the same page with Turbopack and webpack.
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder, createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, sourceVinextWorkerDeps } from "./helpers.js";

// How many times each module of the fixture package is classified (an oxc
// parse) as a CommonJS client module, to check that the hooks that need it
// share one result.
const classifications = vi.hoisted(() => new Map<string, number>());
vi.mock("../packages/vinext/src/plugins/commonjs-syntax.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../packages/vinext/src/plugins/commonjs-syntax.js")>();
  return {
    ...actual,
    classifyCommonJsClientModule(code: string, id: string) {
      const file = /\/tsc-cjs-use-client\/dist\/([^?]+)/.exec(id)?.[1];
      if (file) classifications.set(file, (classifications.get(file) ?? 0) + 1);
      return actual.classifyCommonJsClientModule(code, id);
    },
  };
});

const CF_APP_FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/cf-app-basic");
const CLOUDFLARE_NODE_MODULES = path.join(CF_APP_FIXTURE_DIR, "node_modules");
const ROUTE = "/tsc-cjs-use-client";
const RENDERED = /id="tsc-cjs-use-client">tsc cjs client: (?:<!-- -->)?ok</;
// A CommonJS client module in the same package that ships raw JSX:
// `vinext:jsx-in-js` (enforce "pre") compiles it before the CommonJS pass.
const RAW_JSX_RENDERED = /id="raw-jsx-cjs-use-client">raw jsx cjs client: (?:<!-- -->)?ok</;
// A CommonJS client module's require() of a package with `import` and
// `require` conditions loads the `require` branch, as in Node and Next.js.
const CONDITIONAL_RENDERED =
  /id="conditional-cjs-use-client">conditional require: (?:<!-- -->)?require</;
// The same in a CommonJS client module shipped as TypeScript, whose types are
// still in the source the pre-resolution reads.
const TYPED_CONDITIONAL_RENDERED =
  /id="typed-conditional-cjs-use-client">typed conditional require: (?:<!-- -->)?require</;
// The same for the require() of the JSX runtime that raw JSX compiles to, here
// one picked with `@jsxImportSource`: `vinext:jsx-in-js` adds that call, so the
// pre-resolution has to run after it.
const PRAGMA_JSX_RENDERED = /id="pragma-jsx-cjs-use-client" data-jsx-runtime="require">/;
// A CommonJS client module that only re-exports another, as tsc compiles
// `export { X } from "./x"`: `Object.defineProperty(exports, "X", { get })`,
// after tsc's own `exports.X = void 0`.
const REEXPORT_RENDERED = /id="reexported-cjs-use-client">reexported cjs client: (?:<!-- -->)?ok</;
// The same getter without that assignment, which Node's CommonJS export
// detection (cjs-module-lexer) also reads as an export.
const GETTER_REEXPORT_RENDERED =
  /id="getter-reexported-cjs-use-client">getter reexported cjs client: (?:<!-- -->)?ok</;
// Marker comments vite-plugin-commonjs puts in a module it converts.
const COMMONJS_CONVERTED = "[vite-plugin-commonjs]";
const DEV_ENVIRONMENTS = ["rsc", "ssr", "client"] as const;

type CloudflarePluginFactory = (options: {
  viteEnvironment: { name: string; childEnvironments: string[] };
}) => import("vite").Plugin;

async function loadCloudflarePlugin(root: string): Promise<CloudflarePluginFactory> {
  const { cloudflare } = (await import(
    pathToFileURL(path.join(root, "node_modules/@cloudflare/vite-plugin/dist/index.mjs")).href
  )) as { cloudflare: CloudflarePluginFactory };
  return cloudflare;
}

/** Renders the page, retrying so a one-off re-optimization reload can't decide it. */
async function renderPage(baseUrl: string): Promise<{ status: number; html: string }> {
  let status = 0;
  let html = "";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(new URL(ROUTE, baseUrl));
    status = response.status;
    html = await response.text();
    if (response.ok) break;
  }
  return { status, html };
}

describe("tsc-compiled CommonJS 'use client' package in Cloudflare dev", () => {
  let root = "";
  let server: ViteDevServer | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    root = await createIsolatedFixture(
      CF_APP_FIXTURE_DIR,
      "vinext-tsc-cjs-use-client-",
      undefined,
      CLOUDFLARE_NODE_MODULES,
    );
    const cloudflare = await loadCloudflarePlugin(root);
    // plugin-rsc keeps the React libraries an app depends on (`react` in
    // peerDependencies, like @next/third-parties) out of rsc and ssr
    // pre-bundling. It finds them from process.cwd(), which is the repository
    // here, so name the library the way it would for the app.
    const reactLibraryOptimizeDeps = { optimizeDeps: { exclude: ["tsc-cjs-use-client"] } };
    server = await createServer({
      root,
      configFile: false,
      // node_modules links to the checked-in fixture's, so Vite's default
      // cacheDir there is shared with other tests' dev servers running at the
      // same time, whose re-optimizations would swap the deps under this one.
      cacheDir: path.join(root, ".vite"),
      plugins: [
        vinext({ appDir: root }),
        cloudflare({ viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] } }),
        sourceVinextWorkerDeps(),
      ],
      environments: { rsc: reactLibraryOptimizeDeps, ssr: reactLibraryOptimizeDeps },
      server: { host: "127.0.0.1", port: 0 },
      logLevel: "silent",
    });
    await server.listen();
    const address = server.httpServer?.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    // A cold dependency cache can fail the first requests while Vite discovers
    // and optimizes the Worker's dependencies. Let that settle on another page.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await fetch(new URL("/", baseUrl));
      await response.arrayBuffer();
      if (response.ok) break;
    }
  }, 180_000);

  afterAll(async () => {
    await server?.close();
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it("server-renders a React library's nested Client Component", async () => {
    const { status, html } = await renderPage(baseUrl);
    expect(status).toBe(200);
    expect(html).toMatch(RENDERED);
    expect(html).toMatch(RAW_JSX_RENDERED);
    expect(html).toMatch(CONDITIONAL_RENDERED);
    expect(html).toMatch(TYPED_CONDITIONAL_RENDERED);
    expect(html).toMatch(PRAGMA_JSX_RENDERED);
    expect(html).toMatch(REEXPORT_RENDERED);
    expect(html).toMatch(GETTER_REEXPORT_RENDERED);
  }, 60_000);

  // A "use client" ES module without import or export statements has no
  // module syntax either. Its format comes from the file: `.mjs`, or `.js` in
  // a "type": "module" package scope. Converting it would prepend
  // `var exports = module.exports` ahead of its own `exports` binding.
  it("leaves ES module client modules without module syntax unconverted", async () => {
    // node_modules links to the checked-in fixture's; transform the real files.
    const dist = await fs.realpath(path.join(root, "node_modules/tsc-cjs-use-client/dist"));
    for (const name of DEV_ENVIRONMENTS) {
      // Run vinext's CommonJS conversion hook in each environment. The whole
      // pipeline would also run import analysis, which rejects requests while
      // the environment's dependency optimizer is still running. The page
      // render above shows that `client.js` is converted.
      const environment = server!.environments[name]!;
      const commonJsPlugin = environment.plugins.find(
        (plugin) => plugin.name === "vite-plugin-commonjs",
      );
      const hook = commonJsPlugin?.transform;
      expect(hook, name).toBeTypeOf("object");
      if (typeof hook !== "object" || !hook) continue;
      for (const file of ["esm-side-effect.mjs", "esm/side-effect.js"]) {
        const id = path.join(dist, file);
        const code = await fs.readFile(id, "utf8");
        const result = await (
          hook.handler as (this: unknown, code: string, id: string) => unknown
        ).call({ environment }, code, id);
        expect(JSON.stringify(result ?? null), `${name} ${file}`).not.toContain(COMMONJS_CONVERTED);
      }
    }
  }, 60_000);
});

type StartedWorker = {
  url: Promise<URL>;
  dispose(): Promise<void>;
};

describe("tsc-compiled CommonJS 'use client' package on the Workers runtime", () => {
  let root = "";
  let worker: StartedWorker | undefined;
  let baseUrl = "";

  beforeAll(async () => {
    classifications.clear();
    root = await createIsolatedFixture(
      CF_APP_FIXTURE_DIR,
      "vinext-tsc-cjs-use-client-build-",
      undefined,
      CLOUDFLARE_NODE_MODULES,
    );
    const cloudflare = await loadCloudflarePlugin(root);
    const builder = await createBuilder({
      root,
      configFile: false,
      cacheDir: path.join(root, ".vite"),
      plugins: [
        vinext({ appDir: root }),
        cloudflare({ viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] } }),
      ],
      logLevel: "silent",
    });
    await builder.buildApp();

    const wranglerPath = path.join(root, "node_modules/wrangler/wrangler-dist/cli.js");
    const wrangler = (await import(pathToFileURL(wranglerPath).href)) as {
      unstable_startWorker(options: {
        config: string;
        dev: {
          remote: false;
          persist: false;
          logLevel: "none";
          watch: false;
          server: { hostname: string; port: 0 };
          inspector: { port: 0 };
        };
      }): Promise<StartedWorker>;
    };
    worker = await wrangler.unstable_startWorker({
      config: path.join(root, "dist/server/wrangler.json"),
      dev: {
        remote: false,
        persist: false,
        logLevel: "none",
        watch: false,
        server: { hostname: "127.0.0.1", port: 0 },
        inspector: { port: 0 },
      },
    });
    baseUrl = (await worker.url).origin;
  }, 180_000);

  afterAll(async () => {
    await worker?.dispose();
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  it("server-renders a React library's nested Client Component", async () => {
    const { status, html } = await renderPage(baseUrl);
    expect(status).toBe(200);
    expect(html).toMatch(RENDERED);
    expect(html).toMatch(RAW_JSX_RENDERED);
    expect(html).toMatch(CONDITIONAL_RENDERED);
    expect(html).toMatch(TYPED_CONDITIONAL_RENDERED);
    expect(html).toMatch(PRAGMA_JSX_RENDERED);
    expect(html).toMatch(REEXPORT_RENDERED);
    expect(html).toMatch(GETTER_REEXPORT_RENDERED);
  }, 60_000);

  // The require-condition pre-resolution and the CommonJS conversion both need
  // to know whether a module is a CommonJS client module. In a build, only rsc
  // converts a JavaScript one, so each is parsed for it once, there:
  // `conditional-client.js` too, whose require() the pre-resolution rewrites.
  // (The TypeScript module is parsed again after Vite strips its types.)
  it("classifies each JavaScript client module of the package once", () => {
    const javaScript = [...classifications].filter(([file]) => /\.m?js$/.test(file));
    expect(javaScript.map(([file]) => file)).toEqual(
      expect.arrayContaining(["client.js", "conditional-client.js", "raw-jsx-client.js"]),
    );
    for (const [file, count] of javaScript) expect(count, file).toBe(1);
  });
});
