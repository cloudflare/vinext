/**
 * Edge routes fetch files they reference with `new URL("<path>", import.meta.url)`.
 *
 * Ported from Next.js: test/e2e/edge-compiler-can-import-blob-assets/index.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/edge-compiler-can-import-blob-assets/index.test.ts
 *
 * Next.js's edge compiler emits each referenced file with the edge function and
 * rewrites the URL to `blob:<name>`, which the edge sandbox's fetch serves from
 * the file (server/web/sandbox/fetch-inline-assets.ts). Node.js routes keep the
 * `file:` URL, and pages render the client static media URL instead, also on
 * the edge runtime (canary's test/e2e/url). Besides the ported Pages API route
 * cases, the fixture covers the other edge entries that serve server assets:
 * middleware, an App route handler and a dynamic metadata route, and that
 * Node.js routes and edge pages keep their URL as before. The remote-URL cases
 * are left out: they need the network.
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
// The request pages/api/edge-resolver-error.ts makes, which the dev test's
// resolver plugin rejects.
const RESOLVER_ERROR_REQUEST = "resolver-error-pkg/data.txt";
const RESOLVER_ERROR_MESSAGE = "test resolver rejects resolver-error-pkg";
// The message the dev test's resolver plugin rejects
// pages/api/edge-sibling-resolver-error.ts's request with: a bare request that
// names both a file next to the route and an installed package.
const SIBLING_RESOLVER_ERROR_MESSAGE = "test resolver rejects a request a sibling answers";
// The request pages/api/edge-virtual-resolution.ts and
// edge-external-resolution.ts make, which the dev test's resolver plugin
// resolves to a virtual module, and to an external one.
const VIRTUAL_RESOLUTION_REQUEST = "my-pkg/hello/world.json";
// The bare request pages/api/edge.ts's `bare-sibling` handler makes, which the
// dev test's resolver plugin maps to src/text-file.txt.
const PLUGIN_MAPPED_REQUEST = "my-pkg/hello/shadowed.json";

/**
 * Copy the fixture with its own `node_modules`: the shared one's entries,
 * linked, and the fixture's own packages (`my-pkg`, `manifest-pkg`,
 * `invalid-exports-pkg`), which createIsolatedFixture leaves out.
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
  for (const entry of fs.readdirSync(path.join(FIXTURE_DIR, "node_modules"))) {
    fs.cpSync(path.join(FIXTURE_DIR, "node_modules", entry), path.join(nodeModules, entry), {
      recursive: true,
    });
  }
  return root;
}

/**
 * Aliases of the edge API route's requests. `./missing-alias.png` names no
 * file, so only the project's resolver reaches it. `./shadowed.png`,
 * `bare-alias.png` and `./prefix.txt` name files next to the route
 * (`pages/api/...`), which the aliases override; `./prefix.txt`'s target,
 * `pages/api/prefix.txt.backup.txt`, has that file's path as a prefix.
 */
function resolveOptions(root: string): { alias: Record<string, string> } {
  const image = path.join(root, "src/vercel.png");
  return {
    alias: {
      "./missing-alias.png": image,
      "./shadowed.png": image,
      "bare-alias.png": image,
      "./prefix.txt": path.join(root, "pages/api/prefix.txt.backup.txt"),
    },
  };
}

function defineCases(getBaseUrl: () => string, options: { workers?: boolean } = {}): void {
  it("allows to fetch text assets", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=text-file`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(body).toContain(TEXT);
  });

  it("serves assets to an edge API route whose config holds an undefined value and an empty key", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge-undefined`);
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
    for (const pathname of ["/api/node", "/api/node-spread", "/app-api/node"]) {
      const res = await fetch(`${getBaseUrl()}${pathname}`);
      expect(res.status, pathname).toBe(200);
      expectNodeProtocol(await res.text(), pathname);
    }
  });

  it("leaves directory requests as written", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=directory`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    const protocols = body.split(" ");
    expect(protocols).toHaveLength(2);
    for (const [i, protocol] of protocols.entries()) expectNodeProtocol(protocol, `URL ${i}`);
  });

  it("leaves a package file its exports map leaves out as written", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=unexported`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expectNodeProtocol(body, "react/LICENSE");
  });

  it("resolves a relative request no file answers through the project's resolver", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=aliased`);
    const buffer = Buffer.from(await res.arrayBuffer());
    expect(res.status, buffer.toString("utf8").slice(0, 500)).toBe(200);
    expect(buffer.equals(IMAGE)).toBe(true);
  });

  it("resolves a relative request through the project's alias over the file it names", async () => {
    // pages/api/shadowed.png exists, but the exact alias for ./shadowed.png
    // names src/vercel.png.
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=aliased-sibling`);
    const buffer = Buffer.from(await res.arrayBuffer());
    expect(res.status, buffer.toString("utf8").slice(0, 500)).toBe(200);
    expect(buffer.equals(IMAGE)).toBe(true);
  });

  it("resolves an alias whose target's path starts with the file the request names", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=aliased-prefix`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(body).toBe("The alias target prefix.txt.backup.txt.\n");
  });

  it("prefers the file next to the route over a package for a bare request", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=bare-sibling`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(JSON.parse(body)).toEqual({ "i am": "the edge API route's sibling" });
  });

  it("prefers the file next to the route over a package file whose name starts with ..", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=bare-sibling-dot-dot-name`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(JSON.parse(body)).toEqual({ "i am": "the edge API route's dot-dot sibling" });
  });

  it("prefers the file next to the route over a package that fails to resolve", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=bare-sibling-invalid-package`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expect(JSON.parse(body)).toEqual({ "i am": "the sibling of a package with invalid exports" });
  });

  it("resolves a bare request through the project's alias over the file it names", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=bare-aliased-sibling`);
    const buffer = Buffer.from(await res.arrayBuffer());
    expect(res.status, buffer.toString("utf8").slice(0, 500)).toBe(200);
    expect(buffer.equals(IMAGE)).toBe(true);
  });

  it("leaves a relative request that names no file as written", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=missing`);
    const body = await res.text();
    expect(res.status, body.slice(0, 500)).toBe(200);
    expectNodeProtocol(body, "./missing.txt");
  });

  it("keeps the URLs the first argument's leading comments opt out of bundling", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=ignored`);
    expect(res.status).toBe(200);
    const protocols = (await res.text()).split(" ");
    expect(protocols).toHaveLength(3);
    for (const [i, protocol] of protocols.entries()) expectNodeProtocol(protocol, `URL ${i}`);
  });

  it("bundles URLs whose comments Turbopack doesn't read as an opt-out", async () => {
    const res = await fetch(`${getBaseUrl()}/api/edge?handler=not-ignored`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("blob: blob: blob:");
  });

  it("leaves edge pages alone", async () => {
    // Next.js renders the client static media URL there, not an edge asset.
    for (const pathname of ["/app-edge-page", "/pages-edge-page"]) {
      const res = await fetch(`${getBaseUrl()}${pathname}`);
      const body = await res.text();
      expect(res.status, body.slice(0, 500)).toBe(200);
      expectNodeProtocol(/<p id="page-asset" data-protocol="([^"]*)"/.exec(body)?.[1], pathname);
    }
  });
}

describe("new URL(asset, import.meta.url) in edge routes", () => {
  describe("dev", () => {
    let root = "";
    let server: ViteDevServer | undefined;
    let baseUrl = "";

    beforeAll(async () => {
      root = await prepareFixture("vinext-edge-blob-assets-dev-", { workers: false });
      ({ server, baseUrl } = await startFixtureServer(root, {
        appDir: root,
        resolve: resolveOptions(root),
      }));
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

  describe("dev, with resolver plugins that throw or resolve to virtual modules", () => {
    let root = "";
    let server: ViteDevServer | undefined;
    let baseUrl = "";

    beforeAll(async () => {
      root = await prepareFixture("vinext-edge-blob-assets-dev-throwing-", { workers: false });
      ({ server, baseUrl } = await startFixtureServer(root, {
        appDir: root,
        prependPlugins: [
          {
            name: "test:resolver",
            // Ahead of Vite's resolver, which would find the package's file.
            enforce: "pre",
            resolveId(source, importer) {
              if (source === RESOLVER_ERROR_REQUEST) throw new Error(RESOLVER_ERROR_MESSAGE);
              if (
                source === PLUGIN_MAPPED_REQUEST &&
                importer?.endsWith("edge-sibling-resolver-error.ts")
              ) {
                throw new Error(SIBLING_RESOLVER_ERROR_MESSAGE);
              }
              if (
                source === VIRTUAL_RESOLUTION_REQUEST &&
                importer?.endsWith("edge-virtual-resolution.ts")
              ) {
                return "\0virtual:test-my-pkg-world";
              }
              if (
                source === VIRTUAL_RESOLUTION_REQUEST &&
                importer?.endsWith("edge-external-resolution.ts")
              ) {
                return { id: "\0virtual:test-my-pkg-world-external", external: true };
              }
              // A bare request that names a file next to the edge API route
              // (pages/api/my-pkg/hello/shadowed.json), mapped elsewhere, as
              // tsconfig `paths` would map it.
              if (source === PLUGIN_MAPPED_REQUEST && importer?.endsWith("pages/api/edge.ts")) {
                return path.join(root, "src/text-file.txt");
              }
            },
          },
        ],
      }));
    }, 120_000);

    afterAll(async () => {
      await server?.close();
      if (root) removeIsolatedFixtureSync(root);
    });

    it("fails the transform on a resolver error other than an unexported subpath", async () => {
      const res = await fetch(`${baseUrl}/api/edge-resolver-error`);
      expect(res.status, (await res.text()).slice(0, 500)).toBe(500);
      await expect(
        server!.environments.ssr.transformRequest(
          path.join(root, "pages/api/edge-resolver-error.ts"),
        ),
      ).rejects.toThrow(RESOLVER_ERROR_MESSAGE);
    });

    it("fails the transform on a resolver plugin's error for a request a sibling answers", async () => {
      // The request names a file next to the route and an installed package,
      // but only an error resolving that package falls back to the file.
      const res = await fetch(`${baseUrl}/api/edge-sibling-resolver-error`);
      expect(res.status, (await res.text()).slice(0, 500)).toBe(500);
      await expect(
        server!.environments.ssr.transformRequest(
          path.join(root, "pages/api/edge-sibling-resolver-error.ts"),
        ),
      ).rejects.toThrow(SIBLING_RESOLVER_ERROR_MESSAGE);
    });

    it("leaves a request the resolver resolves to a virtual module as written", async () => {
      // The package has a file at the request's path, but the resolver's
      // module is no file: its bytes aren't the file's to bundle.
      const res = await fetch(`${baseUrl}/api/edge-virtual-resolution`);
      const body = await res.text();
      expect(res.status, body.slice(0, 500)).toBe(200);
      expect(body).toBe("file:");
    });

    it("resolves a bare request through a resolver plugin over the file it names", async () => {
      // The route's handler fetches the bare request its file next to the
      // route answers, but the plugin's mapping wins, as webpack runs
      // resolver plugins before `preferRelative`.
      const res = await fetch(`${baseUrl}/api/edge?handler=bare-sibling`);
      const body = await res.text();
      expect(res.status, body.slice(0, 500)).toBe(200);
      expect(body).toContain(TEXT);
    });

    it("leaves a request the resolver resolves to an external module as written", async () => {
      // The resolver's external module isn't the package's file either.
      const res = await fetch(`${baseUrl}/api/edge-external-resolution`);
      const body = await res.text();
      expect(res.status, body.slice(0, 500)).toBe(200);
      expect(body).toBe("file:");
    });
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
        resolve: resolveOptions(root),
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
        resolve: resolveOptions(root),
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
