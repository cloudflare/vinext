/**
 * An edge API route can fetch a file it references with
 * `new URL("<path>", import.meta.url)`: the response body is the file's bytes,
 * for a file next to the source and for one in a package.
 *
 * Ported from Next.js: test/e2e/edge-compiler-can-import-blob-assets/index.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/edge-compiler-can-import-blob-assets/index.test.ts
 *
 * The Node.js dev and production servers run on the checked-in fixture, whose
 * own node_modules holds the package the route reads from. The Worker runs in
 * workerd from an isolated copy that uses the Cloudflare fixture's packages,
 * plus that package.
 */
import fs from "node:fs/promises";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build, createBuilder, type Plugin, type ViteDevServer } from "vite-plus";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  createIsolatedFixture,
  startFixtureServer,
  startWorkerdWorker,
  type WorkerdWorker,
} from "./helpers.js";
import { symlinkDir } from "./symlink-dir.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "fixtures/pages-edge-blob-assets");
const CLOUDFLARE_NODE_MODULES = path.resolve(
  import.meta.dirname,
  "fixtures/cf-app-basic/node_modules",
);

async function buildPagesFixture(root: string, outDir: string): Promise<void> {
  await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [vinext({ disableAppRouter: true })],
    build: {
      outDir: path.join(outDir, "server"),
      ssr: "virtual:vinext-server-entry",
      rolldownOptions: { output: { entryFileNames: "entry.js" } },
    },
  });
  await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: [vinext({ disableAppRouter: true })],
    build: {
      outDir: path.join(outDir, "client"),
      manifest: true,
      ssrManifest: true,
      rolldownOptions: { input: "virtual:vinext-client-entry" },
    },
  });
}

function defineAssetTests(getBaseUrl: () => string) {
  it("allows to fetch text assets", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=text-file`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(body).toContain("Hello, from text-file.txt!");
  });

  it("allows to fetch image assets", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=image-file`);
    const buffer = Buffer.from(await res.arrayBuffer());
    const image = await fs.readFile(path.join(FIXTURE_DIR, "src/vercel.png"));
    expect(res.status, buffer.toString("utf8").slice(0, 500)).toBe(200);
    expect(buffer.equals(image)).toBe(true);
  });

  it("allows to fetch a script file as data", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=script-file`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(body).toBe(await fs.readFile(path.join(FIXTURE_DIR, "src/payload.js"), "utf8"));
  });

  it("does not serve an asset under its bare file: URL", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=guessed-url`);
    expect(await res.text()).toBe("refused");
  });

  it("allows to fetch an asset referenced from an MDX module", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=mdx-file`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(body).toContain("Hello, from text-file.txt!");
  });

  it("allows to fetch an asset whose URL has a query or a hash", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=query-and-hash`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    const text = await fs.readFile(path.join(FIXTURE_DIR, "src/text-file.txt"), "utf8");
    expect(body).toBe(`${text}|${text}`);
  });

  it("keeps the module's own bindings named like the generated imports", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=own-binding`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(body).toBe("own binding");
  });

  it("leaves a module's own URL class alone", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=own-url`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(body).toBe("2");
  });

  it("allows to assets from node_modules", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=from-node-module`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(JSON.parse(body)).toEqual({ "i am": "a node dependency" });
  });

  it("allows to fetch an asset referenced from a dependency module", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=from-dependency-module`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(JSON.parse(body)).toEqual({ "i am": "a node dependency" });
  });
}

// The Node.js suites share this process. Each one starts from the runtime's
// own fetch and no registered assets, so neither passes on what the other
// registered or installed.
const SERVER_ASSET_URLS_KEY = Symbol.for("vinext.fetchCache.serverAssetUrls");
const FETCH_PATCH_KEY = Symbol.for("vinext.fetchCache.patchInstalled");
const ORIGINAL_FETCH_KEY = Symbol.for("vinext.fetchCache.originalFetch");
const ORIGIN_FETCH_KEY = Symbol.for("vinext.fetchCache.originFetch");

function resetServerAssetFetch(): void {
  const globals = globalThis as unknown as Record<PropertyKey, unknown>;
  (globals[SERVER_ASSET_URLS_KEY] as Map<string, unknown> | undefined)?.clear();
  delete globals[ORIGIN_FETCH_KEY];
  if (globals[FETCH_PATCH_KEY]) {
    globalThis.fetch = globals[ORIGINAL_FETCH_KEY] as typeof fetch;
    delete globals[FETCH_PATCH_KEY];
  }
}

describe("Pages edge API route: new URL(asset, import.meta.url) in dev", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    resetServerAssetFetch();
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, { appDir: FIXTURE_DIR }));
  }, 120_000);

  afterAll(async () => {
    if (server) await server.close();
    resetServerAssetFetch();
  });

  defineAssetTests(() => baseUrl);
});

// A dependency the server dependency optimizer pre-bundles: the optimized chunk
// keeps a direct `new URL("<path>", import.meta.url)` relative to itself, and
// goes through Vite's transform pipeline, where the plugin rewrites it.
describe("Pages edge API route: new URL(asset, import.meta.url) in a pre-bundled dependency in dev", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    resetServerAssetFetch();
    ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR, {
      appDir: FIXTURE_DIR,
      prependPlugins: [
        {
          name: "test:pre-bundle-my-pkg",
          configEnvironment(name) {
            if (name !== "ssr") return;
            return { optimizeDeps: { include: ["my-pkg/fetch-world.js"] } };
          },
        },
      ],
    }));
  }, 120_000);

  afterAll(async () => {
    if (server) await server.close();
    resetServerAssetFetch();
  });

  it("allows to fetch an asset referenced from a pre-bundled dependency module", async () => {
    const res = await fetch(`${baseUrl}/api/edge?handler=from-dependency-module`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(JSON.parse(body)).toEqual({ "i am": "a node dependency" });
    // Ask the optimizer where it wrote the chunk: the integration project gives
    // each process its own cacheDir (`testCacheDir`).
    const optimizedFile =
      server.environments.ssr.depsOptimizer?.metadata.optimized["my-pkg/fetch-world.js"]?.file;
    expect(optimizedFile, "my-pkg/fetch-world.js was not pre-bundled").toBeDefined();
    const optimized = await fs.readFile(optimizedFile!, "utf8");
    expect(optimized).toContain("import.meta.url");
  });
});

describe("Pages edge API route: new URL(asset, import.meta.url) in production", () => {
  let outDir: string;
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    resetServerAssetFetch();
    outDir = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-pages-edge-blob-assets-prod-"));
    await buildPagesFixture(FIXTURE_DIR, outDir);
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const started = await startProdServer({ host: "127.0.0.1", port: 0, outDir });
    server = started.server;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Production server did not bind");
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 120_000);

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (outDir) await fs.rm(outDir, { recursive: true, force: true });
    resetServerAssetFetch();
  });

  defineAssetTests(() => baseUrl);
});

describe("Pages edge API route: new URL(asset, import.meta.url) on Workers", () => {
  let root: string;
  let worker: WorkerdWorker | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    root = await createIsolatedFixture(FIXTURE_DIR, "vinext-pages-edge-blob-assets-worker-");
    // The Cloudflare fixture's packages, plus the fixture's own `my-pkg`.
    const nodeModules = path.join(root, "node_modules");
    await fs.unlink(nodeModules);
    await fs.mkdir(nodeModules);
    for (const entry of await fs.readdir(CLOUDFLARE_NODE_MODULES)) {
      if (entry.startsWith(".")) continue;
      symlinkDir(path.join(CLOUDFLARE_NODE_MODULES, entry), path.join(nodeModules, entry));
    }
    symlinkDir(path.join(FIXTURE_DIR, "node_modules/my-pkg"), path.join(nodeModules, "my-pkg"));
    const { cloudflare } = (await import(
      pathToFileURL(path.join(root, "node_modules/@cloudflare/vite-plugin/dist/index.mjs")).href
    )) as {
      cloudflare: (options: { inspectorPort: false; viteEnvironment: { name: string } }) => Plugin;
    };
    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [
        vinext({ appDir: root }),
        cloudflare({ inspectorPort: false, viteEnvironment: { name: "ssr" } }),
      ],
    });
    await builder.buildApp();
    worker = await startWorkerdWorker(root, path.join(root, "dist/ssr/wrangler.json"));
    baseUrl = worker.baseUrl;
  }, 240_000);

  afterAll(async () => {
    await worker?.teardown();
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  defineAssetTests(() => baseUrl);
});
