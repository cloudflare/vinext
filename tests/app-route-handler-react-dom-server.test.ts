/**
 * A route handler that renders HTML through a library calling react-dom/server
 * (such as @react-email/render) failed with "react-dom/server is not supported
 * in React Server Components": route handlers run in the RSC environment, where
 * the `react-server` condition maps react-dom/server and react-dom/static to
 * entries that only throw.
 *
 * Next.js serves the same routes: its React Server layer aliases
 * react-dom/server to React's Node Fizz build on Node and to its edge build on
 * edge (packages/next/src/build/create-compiler-aliases.ts,
 * crates/next-core/src/next_import_map.rs), with a client build of React for
 * Fizz to render with.
 *
 * Only dependencies get the bare entries' Fizz build: Next.js fails the build
 * when app code imports react-dom/server in a server file, so app code keeps
 * the error. The fixture's library sits under deps/node_modules for that
 * reason. App code can still use the explicit edge and browser builds.
 */
import fs from "node:fs";
import path from "node:path";
import type { Server } from "node:http";
import { pathToFileURL } from "node:url";
import { createBuilder, createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  createIsolatedFixture,
  sourceVinextWorkerDeps,
  startFixtureServer,
  startWorkerdWorker,
  testCacheDir,
  type WorkerdWorker,
} from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/app-route-react-dom-server");
const WORKERS_ONLY_FILES = new Set(["wrangler.jsonc", "worker"]);
// createIsolatedFixture skips every node_modules directory when copying.
const FIXTURE_DEPS_DIR = path.join(FIXTURE_DIR, "deps");
const CLOUDFLARE_NODE_MODULES = path.resolve(
  import.meta.dirname,
  "./fixtures/cf-app-basic/node_modules",
);

/** The Cloudflare plugin installed in the copy's `node_modules` (cf-app-basic's). */
async function importCloudflarePlugin(root: string): Promise<{
  cloudflare: (options: {
    viteEnvironment: { name: string; childEnvironments: string[] };
  }) => import("vite").Plugin;
}> {
  return import(
    pathToFileURL(path.join(root, "node_modules/@cloudflare/vite-plugin/dist/index.mjs")).href
  );
}

async function expectRenderedRoutes(baseUrl: string): Promise<void> {
  const email = await fetch(`${baseUrl}/api/email-render`);
  const emailBody = await email.text();
  expect(emailBody).not.toContain("is not supported in React Server Components");
  expect(email.status).toBe(200);
  expect(emailBody).toBe("<p>Hello World</p>");

  const prerendered = await fetch(`${baseUrl}/api/static-render`);
  const prerenderedBody = await prerendered.text();
  expect(prerendered.status).toBe(200);
  expect(prerenderedBody).toBe("<p>Hello Static</p>");

  // react-dom/server.edge, server.browser, static.edge and static.browser.
  const explicit = await fetch(`${baseUrl}/api/explicit-build-render`);
  const explicitBody = await explicit.text();
  expect(explicitBody).not.toContain("is not supported in React Server Components");
  expect(explicit.status).toBe(200);
  expect(explicitBody).toBe("<p>Hello Build</p>".repeat(4));

  // App code keeps react-dom's react-server stubs for the bare
  // react-dom/server and react-dom/static, and renders through the explicit
  // edge and browser builds.
  const appCode = await fetch(`${baseUrl}/api/app-code-render`);
  expect(appCode.status).toBe(200);
  expect(await appCode.json()).toEqual([
    "react-dom/server is not supported in React Server Components.",
    "react-dom/static is not supported in React Server Components.",
    ...Array(4).fill("<p>Hello App</p>"),
  ]);
}

/** Copies the fixture's dependencies, which createIsolatedFixture leaves out. */
function copyFixtureDeps(root: string): void {
  fs.cpSync(FIXTURE_DEPS_DIR, path.join(root, "deps"), { recursive: true });
}

describe("App Router route handlers rendering with react-dom/server", () => {
  describe("dev", () => {
    let server: ViteDevServer | undefined;
    let baseUrl = "";

    beforeAll(async () => {
      ({ server, baseUrl } = await startFixtureServer(FIXTURE_DIR));
    }, 60_000);

    afterAll(async () => {
      await server?.close();
    });

    it("renders HTML with react-dom/server and react-dom/static from dependencies, not app code", async () => {
      await expectRenderedRoutes(baseUrl);
    }, 60_000);
  });

  describe("dev on Workers", () => {
    let root = "";
    let server: ViteDevServer | undefined;
    let baseUrl = "";

    beforeAll(async () => {
      root = await createIsolatedFixture(
        FIXTURE_DIR,
        "vinext-cf-dev-route-react-dom-server-",
        undefined,
        CLOUDFLARE_NODE_MODULES,
      );
      copyFixtureDeps(root);
      const { cloudflare } = await importCloudflarePlugin(root);
      server = await createServer({
        root,
        cacheDir: testCacheDir(root),
        configFile: false,
        plugins: [
          vinext({ appDir: root }),
          cloudflare({ viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] } }),
          sourceVinextWorkerDeps(),
        ],
        server: { host: "127.0.0.1", port: 0 },
        logLevel: "silent",
      });
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address !== "object") throw new Error("The server is not listening");
      baseUrl = `http://127.0.0.1:${address.port}`;
    }, 180_000);

    afterAll(async () => {
      await server?.close();
      if (root) fs.rmSync(root, { recursive: true, force: true });
    });

    it("renders HTML with react-dom/server and react-dom/static from dependencies, not app code", async () => {
      await expectRenderedRoutes(baseUrl);
    }, 60_000);
  });

  describe("production on Node", () => {
    let root = "";
    let server: Server | undefined;
    let baseUrl = "";

    beforeAll(async () => {
      // The Workers files would make vinext expect the Cloudflare plugin.
      root = await createIsolatedFixture(
        FIXTURE_DIR,
        "vinext-route-react-dom-server-",
        (src) => !WORKERS_ONLY_FILES.has(path.relative(FIXTURE_DIR, src)),
      );
      copyFixtureDeps(root);
      fs.writeFileSync(path.join(root, "package.json"), '{"private":true,"type":"module"}');
      const builder = await createBuilder({
        root,
        cacheDir: testCacheDir(root),
        configFile: false,
        plugins: [vinext({ appDir: root })],
        logLevel: "silent",
      });
      await builder.buildApp();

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
    }, 120_000);

    afterAll(() => {
      server?.close();
      if (root) fs.rmSync(root, { recursive: true, force: true });
    });

    it("renders HTML with react-dom/server and react-dom/static from dependencies, not app code", async () => {
      await expectRenderedRoutes(baseUrl);
    });
  });

  describe("production on Workers", () => {
    let root = "";
    let worker: WorkerdWorker | undefined;

    beforeAll(async () => {
      root = await createIsolatedFixture(
        FIXTURE_DIR,
        "vinext-cf-route-react-dom-server-",
        undefined,
        CLOUDFLARE_NODE_MODULES,
      );
      copyFixtureDeps(root);
      const { cloudflare } = await importCloudflarePlugin(root);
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
      if (root) fs.rmSync(root, { recursive: true, force: true });
    });

    it("renders HTML with react-dom/server and react-dom/static from dependencies, not app code", async () => {
      await expectRenderedRoutes(worker!.baseUrl);
    });
  });
});
