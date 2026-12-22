/**
 * Edge routes fetch files they reference with `new URL("<path>", import.meta.url)`.
 *
 * Ported from Next.js: test/e2e/edge-compiler-can-import-blob-assets/index.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/edge-compiler-can-import-blob-assets/index.test.ts
 *
 * Next.js's edge compiler emits each referenced file with the edge function and
 * rewrites the URL to `blob:<name>`, which the edge sandbox's fetch serves from
 * the file (server/web/sandbox/fetch-inline-assets.ts). Node.js routes keep the
 * `file:` URL. Besides the ported Pages API route cases, the fixture covers the
 * other edge entries: middleware, an App route handler, an App page that
 * inherits the edge runtime from its layout and a dynamic metadata route, and
 * that a Node.js route keeps the `file:` URL, also in a file it shares with an
 * edge entry. The remote-URL cases are left out: they need the network.
 */
import fs from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  createIsolatedFixture,
  removeIsolatedFixtureSync,
  startFixtureServer,
  startWorkerdWorker,
  testCacheDir,
  type WorkerdWorker,
} from "./helpers.js";
import { symlinkDir } from "./symlink-dir.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/edge-blob-assets");
const CLOUDFLARE_NODE_MODULES = path.resolve(
  import.meta.dirname,
  "./fixtures/cf-app-basic/node_modules",
);
const TEXT = "Hello, from text-file.txt!";
const IMAGE = fs.readFileSync(path.join(FIXTURE_DIR, "src/vercel.png"));

/**
 * Copy the fixture with its own `node_modules`: the shared one's entries,
 * linked, and the fixture's `my-pkg`, which createIsolatedFixture leaves out.
 * The Workers config stays out of the Node.js copies.
 */
async function prepareFixture(prefix: string, options: { workers: boolean }): Promise<string> {
  const root = await createIsolatedFixture(
    FIXTURE_DIR,
    prefix,
    options.workers ? undefined : (src) => path.basename(src) !== "wrangler.jsonc",
    options.workers ? CLOUDFLARE_NODE_MODULES : undefined,
  );
  const nodeModules = path.join(root, "node_modules");
  const shared = fs.realpathSync(nodeModules);
  fs.rmSync(nodeModules);
  fs.mkdirSync(nodeModules);
  for (const entry of fs.readdirSync(shared)) {
    const source = path.join(shared, entry);
    if (fs.statSync(source).isDirectory()) symlinkDir(source, path.join(nodeModules, entry));
    else fs.symlinkSync(source, path.join(nodeModules, entry), "file");
  }
  fs.cpSync(path.join(FIXTURE_DIR, "node_modules/my-pkg"), path.join(nodeModules, "my-pkg"), {
    recursive: true,
  });
  return root;
}

function defineCases(getBaseUrl: () => string, options: { workers?: boolean } = {}): void {
  it("allows to fetch text assets", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=text-file`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(body).toContain(TEXT);
  });

  it("allows to fetch image assets", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=image-file`);
    const buffer = Buffer.from(await res.arrayBuffer());
    expect(res.status, buffer.toString("utf8").slice(0, 500)).toBe(200);
    expect(buffer.equals(IMAGE)).toBe(true);
  });

  it("allows to fetch assets from node_modules", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=from-node-module`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(JSON.parse(body)).toEqual({ "i am": "a node dependency" });
  });

  it("serves assets to edge middleware", async () => {
    const res = await fetch(`${getBaseUrl()}/middleware-asset`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(body).toContain(TEXT);
  });

  it("serves assets to an edge App route handler", async () => {
    const res = await fetch(`${getBaseUrl()}/app-api/edge`);
    const buffer = Buffer.from(await res.arrayBuffer());
    expect(res.status, buffer.toString("utf8").slice(0, 500)).toBe(200);
    expect(buffer.equals(IMAGE)).toBe(true);
  });

  it("serves assets to an App page that inherits the edge runtime from its layout", async () => {
    const res = await fetch(`${getBaseUrl()}/inherited`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(body).toContain(`<p id="asset">${TEXT}`);
  });

  it("serves assets to an edge route rendered only through a parallel-slot page", async () => {
    const res = await fetch(`${getBaseUrl()}/slotted/sub`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(body).toContain(`<p id="slot-asset">${TEXT}`);
  });

  it("serves assets to a slot default that only an edge route renders", async () => {
    // `/parallel/node` (Node.js) renders the slot's page, not its default.
    const node = await fetch(`${getBaseUrl()}/parallel/node`);
    const nodeBody = await node.text();
    expect(node.status, nodeBody.slice(0, 500)).toBe(200);
    expect(nodeBody).toContain(`<p id="side-node">`);
    expect(nodeBody).not.toContain(`id="side-default-asset"`);

    const res = await fetch(`${getBaseUrl()}/parallel`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(body).toContain(`<p id="side-default-asset" data-protocol="blob:">${TEXT}`);
  });

  it("serves assets to a slot's not-found boundary that only an edge route renders", async () => {
    // `/inverse` (Node.js) renders the slot's default, without its boundaries.
    const node = await fetch(`${getBaseUrl()}/inverse`);
    const nodeBody = await node.text();
    expect(node.status, nodeBody.slice(0, 500)).toBe(200);
    expect(nodeBody).toContain(`<p id="aside-default">`);
    expect(nodeBody).not.toContain(`id="aside-not-found-asset"`);

    const res = await fetch(`${getBaseUrl()}/inverse/edge`);
    const body = await res.text();
    expect(body).toContain(`<p id="aside-not-found-asset" data-protocol="blob:">${TEXT}`);
  });

  it("serves assets to an edge boundary in a segment without a layout", async () => {
    const res = await fetch(`${getBaseUrl()}/inherited/boundary/inner`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(404);
    expect(body).toContain(`<p id="segment-not-found-asset">${TEXT}`);
  });

  it("serves assets to an edge metadata route", async () => {
    const res = await fetch(`${getBaseUrl()}/robots.txt`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(body).toContain(`Host: ${TEXT}`);
  });

  // On Workers, `import.meta.url` is no URL to resolve a Node.js route's
  // relative path against, as before: the fixture reports "unresolved".
  const expectNodeProtocol = (protocol: string | undefined, label: string) => {
    expect(protocol, label).toBe(options.workers ? "unresolved" : "file:");
  };

  it("keeps the file: URL in Node.js routes", async () => {
    for (const pathname of ["/api/node", "/app-api/node"]) {
      const res = await fetch(`${getBaseUrl()}${pathname}`);
      expect(res.status, pathname).toBe(200);
      expectNodeProtocol(await res.text(), pathname);
    }
  });

  it("keeps the URL a magic comment opts out of bundling", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=ignored`);
    expect(res.status).toBe(200);
    expectNodeProtocol(await res.text(), "/api/edge?handler=ignored");
  });

  it("bundles a URL whose comments Turbopack doesn't read as an opt-out", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=not-ignored`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("blob: blob:");
  });

  it("keeps the file: URL in a Node.js page's files that edge entries share", async () => {
    // The root not-found, which is also the edge `/_not-found` entry, rendered
    // by a Node.js page's `notFound()`.
    const missing = await fetch(`${getBaseUrl()}/missing`);
    const missingBody = await missing.text();
    expect(missing.status, missingBody.slice(0, 500)).toBe(404);
    expectNodeProtocol(
      /<p id="not-found-asset" data-protocol="([^"]*)"/.exec(missingBody)?.[1],
      "/missing",
    );

    // A layout of an edge page and this Node.js sibling page.
    const sibling = await fetch(`${getBaseUrl()}/shared/node`);
    const siblingBody = await sibling.text();
    expect(sibling.status, siblingBody.slice(0, 500)).toBe(200);
    expectNodeProtocol(
      /<div id="shared-layout" data-protocol="([^"]*)"/.exec(siblingBody)?.[1],
      "/shared/node",
    );
  });
}

describe("new URL(asset, import.meta.url) in edge routes", () => {
  describe("dev", () => {
    let root = "";
    let server: ViteDevServer | undefined;
    let baseUrl = "";

    beforeAll(async () => {
      root = await prepareFixture("vinext-edge-blob-assets-dev-", { workers: false });
      ({ server, baseUrl } = await startFixtureServer(root, { appDir: root }));
    }, 120_000);

    afterAll(async () => {
      await server?.close();
      if (root) removeIsolatedFixtureSync(root);
    });

    defineCases(() => baseUrl);

    it("keeps serving its assets while another app in the process registers the same file path", async () => {
      // A second copy of the app, in its own directory, whose
      // `src/text-file.txt` differs: both register a file at the same path
      // from their root.
      const otherRoot = await prepareFixture("vinext-edge-blob-assets-dev-other-", {
        workers: false,
      });
      let other: ViteDevServer | undefined;
      try {
        fs.writeFileSync(path.join(otherRoot, "src/text-file.txt"), "Another app's text file");
        let otherBaseUrl = "";
        ({ server: other, baseUrl: otherBaseUrl } = await startFixtureServer(otherRoot, {
          appDir: otherRoot,
        }));
        // This app has registered its file already (the cases above).
        expect(await (await fetch(`${baseUrl}/api/edge?handler=text-file`)).text()).toContain(TEXT);
        const otherRes = await fetch(`${otherBaseUrl}/api/edge?handler=text-file`);
        expect(await otherRes.text()).toContain("Another app's text file");

        const res = await fetch(`${baseUrl}/api/edge?handler=text-file`);
        const body = await res.text();
        expect(res.status, body.slice(0, 500)).toBe(200);
        expect(body).toContain(TEXT);
      } finally {
        await other?.close();
        removeIsolatedFixtureSync(otherRoot);
      }
    }, 120_000);
  });

  describe("production on Node", () => {
    let root = "";
    let server: Server | undefined;
    let baseUrl = "";

    beforeAll(async () => {
      root = await prepareFixture("vinext-edge-blob-assets-", { workers: false });
      const builder = await createBuilder({
        root,
        cacheDir: testCacheDir(root),
        configFile: false,
        plugins: [vinext({ appDir: root })],
        logLevel: "silent",
      });
      await builder.buildApp();
      // The assets must ship in the build output, not be read from the sources.
      fs.renameSync(path.join(root, "src"), path.join(root, "src-moved"));
      fs.rmSync(path.join(root, "node_modules/my-pkg"), { recursive: true });
      // The dev server ran in this process and registered the same assets on
      // globalThis: drop them, so only the build's own registrations count.
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("vinext.fetchCache.edgeAssets")];

      const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
      ({ server } = await startProdServer({
        port: 0,
        host: "127.0.0.1",
        outDir: path.join(root, "dist"),
        noCompression: true,
      }));
      const address = server.address();
      if (!address || typeof address !== "object") throw new Error("The server is not listening");
      baseUrl = `http://127.0.0.1:${address.port}`;
    }, 180_000);

    afterAll(() => {
      server?.close();
      if (root) removeIsolatedFixtureSync(root);
    });

    defineCases(() => baseUrl);
  });

  describe("production on Workers", () => {
    let root = "";
    let worker: WorkerdWorker | undefined;

    beforeAll(async () => {
      root = await prepareFixture("vinext-cf-edge-blob-assets-", { workers: true });
      const { cloudflare } = (await import(
        pathToFileURL(path.join(root, "node_modules/@cloudflare/vite-plugin/dist/index.mjs")).href
      )) as {
        cloudflare: (options: {
          viteEnvironment: { name: string; childEnvironments: string[] };
        }) => import("vite").Plugin;
      };
      const builder = await createBuilder({
        root,
        cacheDir: testCacheDir(root),
        configFile: false,
        plugins: [
          vinext({ appDir: root }),
          cloudflare({ viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] } }),
        ],
        logLevel: "silent",
      });
      await builder.buildApp();
      worker = await startWorkerdWorker(root, path.join(root, "dist/server/wrangler.json"));
    }, 240_000);

    afterAll(async () => {
      await worker?.teardown();
      if (root) removeIsolatedFixtureSync(root);
    });

    defineCases(() => worker!.baseUrl, { workers: true });
  });
});
