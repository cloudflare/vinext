/**
 * A Pages Router app built with the Cloudflare plugin and an auxiliary Worker
 * (as `vinext init` configures for the Response Store service binding). The
 * auxiliary Worker is its own server environment: vinext's Pages stage
 * entries, runtime chunks and manifests belong to the app's entry Worker only,
 * so the auxiliary Worker's output must contain just its own code. The
 * fixture has no `"type": "module"`, so vinext pins its own server output with
 * a `package.json`, which must not land in the auxiliary Worker's output either.
 * In dev, the auxiliary Worker's entry must not get the CDN adapter's exports.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder, createServer, type Plugin, type ViteDevServer } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { workersCacheCdnAdapter } from "../packages/cloudflare/src/cache/workers-cache-cdn-adapter.js";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, sourceVinextWorkerDeps } from "./helpers.js";

const FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/cf-pages-auxiliary-worker");
const CLOUDFLARE_NODE_MODULES = path.resolve(
  import.meta.dirname,
  "./fixtures/cf-app-basic/node_modules",
);

type CloudflarePluginFactory = (options?: {
  inspectorPort?: false;
  auxiliaryWorkers?: { config: { name: string; main: string } }[];
}) => Plugin | Plugin[];

function listFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)));
}

const CLOUDFLARE_WORKER_ENTRY = "virtual:cloudflare/worker-entry";

async function loadCloudflarePlugin(root: string): Promise<CloudflarePluginFactory> {
  const { cloudflare } = (await import(
    pathToFileURL(path.join(root, "node_modules/@cloudflare/vite-plugin/dist/index.mjs")).href
  )) as { cloudflare: CloudflarePluginFactory };
  return cloudflare;
}

describe("Pages Router with a Cloudflare auxiliary Worker", () => {
  const roots: string[] = [];
  let server: ViteDevServer | undefined;
  afterAll(async () => {
    await server?.close();
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  it("keeps the CDN adapter's exports out of the auxiliary Worker's entry in dev", async () => {
    const root = await createIsolatedFixture(
      FIXTURE_DIR,
      "vinext-cf-pages-aux-worker-dev-",
      undefined,
      CLOUDFLARE_NODE_MODULES,
    );
    roots.push(root);
    const cloudflare = await loadCloudflarePlugin(root);
    server = await createServer({
      root,
      configFile: false,
      plugins: [
        vinext({ appDir: root, cache: { cdn: workersCacheCdnAdapter() } }),
        cloudflare({
          inspectorPort: false,
          auxiliaryWorkers: [{ config: { name: "aux-worker", main: "./aux-worker.js" } }],
        }),
        sourceVinextWorkerDeps(),
      ],
      server: { host: "127.0.0.1", port: 0 },
      logLevel: "silent",
    });

    const aux = await server.environments.aux_worker!.transformRequest(CLOUDFLARE_WORKER_ENTRY);
    expect(aux?.code).toBeDefined();
    expect(aux!.code).not.toMatch(/VinextCachedResponse|VinextUncachedResponse/);

    const entry =
      await server.environments.vinext_cf_pages_auxiliary_worker!.transformRequest(
        CLOUDFLARE_WORKER_ENTRY,
      );
    expect(entry?.code).toMatch(/VinextCachedResponse/);
  }, 180_000);

  it("keeps vinext's entries, runtime and manifests out of the auxiliary Worker", async () => {
    const root = await createIsolatedFixture(
      FIXTURE_DIR,
      "vinext-cf-pages-aux-worker-",
      undefined,
      CLOUDFLARE_NODE_MODULES,
    );
    roots.push(root);
    const cloudflare = await loadCloudflarePlugin(root);
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [
        vinext({ appDir: root, cache: { cdn: workersCacheCdnAdapter() } }),
        cloudflare({
          inspectorPort: false,
          auxiliaryWorkers: [{ config: { name: "aux-worker", main: "./aux-worker.js" } }],
        }),
      ],
      logLevel: "silent",
    });
    await builder.buildApp();

    const auxDir = path.join(root, "dist/aux_worker");
    expect(fs.existsSync(auxDir)).toBe(true);
    const files = listFiles(auxDir);

    const entry = files.find((file) => /^index\.m?js$/.test(file));
    expect(entry).toBeDefined();
    const entryCode = fs.readFileSync(path.join(auxDir, entry!), "utf8");
    expect(entryCode).toMatch(/new Response\(.aux.\)/);

    // Neither vinext's stage entries, runtime chunks and manifests, nor its
    // CDN wrapper around the Worker's default export.
    expect(files.filter((file) => /vinext/i.test(file))).toEqual([]);
    expect(files).not.toContain("package.json");
    expect(entryCode).not.toMatch(/vinext/i);

    // The entry Worker (named after wrangler.jsonc's `name`) keeps them.
    const workerDir = path.join(root, "dist/vinext_cf_pages_auxiliary_worker");
    const workerFiles = listFiles(workerDir);
    expect(workerFiles).toEqual(
      expect.arrayContaining([
        "__vinext_cacheability_manifest.js",
        "vinext-server.json",
        "package.json",
        expect.stringMatching(/^_virtual_vinext-request-stage-.*\.js$/),
        expect.stringMatching(/^_virtual_vinext-response-stage-.*\.js$/),
      ]),
    );
    const workerEntry = workerFiles.find((file) => /^index\.m?js$/.test(file));
    expect(workerEntry).toBeDefined();
    expect(fs.readFileSync(path.join(workerDir, workerEntry!), "utf8")).toMatch(
      /VinextCachedResponse/,
    );
  }, 240_000);
});
