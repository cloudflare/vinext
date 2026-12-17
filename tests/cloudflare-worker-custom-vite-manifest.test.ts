/**
 * Vite's `build.manifest` also takes a path. vinext keeps a user's choice for
 * the Cloudflare Worker environment, so the build records the custom path in
 * the Worker's vinext-server.json, and `vinext-cloudflare deploy --warm-cache`
 * (which walks the Worker's Vite manifest) and prerender (which finds the App
 * handler through it when a custom Worker entry owns index.js) read it there.
 *
 * Like cloudflare-worker-vite-manifest.test.ts, this models
 * @cloudflare/vite-plugin 2.0, which no longer sets `build.manifest` on the
 * Worker environment, by stripping the 1.x plugin's own `build.manifest`.
 *
 * The build runs from the app's root, as the deploy does: Vite keys virtual
 * entries such as the App handler relative to the working directory of the
 * process's first build, so the build whose output is checked runs first.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder, type Plugin } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { workersCacheCdnAdapter } from "../packages/cloudflare/src/cache/workers-cache-cdn-adapter.js";
import { writeCacheabilityManifestArtifact } from "../packages/cloudflare/src/cacheability-artifact.js";
import { resolveBuiltRscEntryPath } from "../packages/vinext/src/build/server-entry.js";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture } from "./helpers.js";

const CF_APP_FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/cf-app-basic");
const CLOUDFLARE_NODE_MODULES = path.join(CF_APP_FIXTURE_DIR, "node_modules");

type CloudflarePluginFactory = (options?: {
  inspectorPort?: false;
  viteEnvironment?: { name: string; childEnvironments?: string[] };
}) => Plugin | Plugin[];

type ConfigResult = { environments?: Record<string, { build?: { manifest?: unknown } }> };

/** Drop only the `build.manifest` the Cloudflare plugin sets, as 2.0 does. */
function withoutPluginWorkerManifest(plugins: Plugin | Plugin[]): Plugin[] {
  return [plugins].flat().map((plugin) => {
    const hook = plugin.config;
    if (!hook) return plugin;
    const handler = typeof hook === "function" ? hook : hook.handler;
    const wrapped = async function (this: unknown, ...args: unknown[]) {
      const result = (await (handler as (...a: unknown[]) => unknown).apply(this, args)) as
        | ConfigResult
        | null
        | undefined;
      for (const env of Object.values(result?.environments ?? {})) {
        if (env?.build) delete env.build.manifest;
      }
      return result;
    };
    return {
      ...plugin,
      config: typeof hook === "function" ? wrapped : { ...hook, handler: wrapped },
    } as Plugin;
  });
}

describe("Cloudflare Worker Vite manifest at a custom build.manifest path", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  /** Build an isolated copy of the fixture with the Worker's `build.manifest`. */
  async function buildWithWorkerManifest(manifest: string): Promise<string> {
    const root = await createIsolatedFixture(
      CF_APP_FIXTURE_DIR,
      "vinext-cf-worker-custom-manifest-",
      undefined,
      CLOUDFLARE_NODE_MODULES,
    );
    roots.push(root);
    const { cloudflare } = (await import(
      pathToFileURL(path.join(root, "node_modules/@cloudflare/vite-plugin/dist/index.mjs")).href
    )) as { cloudflare: CloudflarePluginFactory };
    const builder = await createBuilder({
      root,
      configFile: false,
      // The user's own setting on the App Router Worker environment.
      environments: { rsc: { build: { manifest } } },
      plugins: [
        vinext({ appDir: root, cache: { cdn: workersCacheCdnAdapter() } }),
        withoutPluginWorkerManifest(
          cloudflare({
            inspectorPort: false,
            viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
          }),
        ),
      ],
      logLevel: "silent",
    });
    const previousCwd = process.cwd();
    try {
      process.chdir(root);
      await builder.buildApp();
    } finally {
      process.chdir(previousCwd);
    }
    return root;
  }

  // Runs first: the App handler's manifest key depends on the first build.
  it("is found by the warm-cache deploy and by prerender", async () => {
    const root = await buildWithWorkerManifest("worker-manifest.json");

    const serverDir = path.join(root, "dist/server");
    // Vite writes the Worker manifest where the user asked, and only there.
    expect(fs.existsSync(path.join(serverDir, "worker-manifest.json"))).toBe(true);
    expect(fs.existsSync(path.join(serverDir, ".vite/manifest.json"))).toBe(false);

    // The fixture's custom Worker entry owns index.js, so prerender finds the
    // App handler through the manifest instead of falling back to index.js.
    const rscEntryPath = resolveBuiltRscEntryPath(serverDir);
    expect(path.dirname(rscEntryPath)).toBe(serverDir);
    expect(path.basename(rscEntryPath)).toMatch(/^_virtual_vinext-rsc-entry-.+\.js$/);

    // The step `vinext-cloudflare deploy --warm-cache` runs after the probe.
    expect(() =>
      writeCacheabilityManifestArtifact(
        root,
        undefined,
        { buildId: "test", routes: {}, version: 1 },
        "wrangler",
      ),
    ).not.toThrow();
  }, 240_000);

  // vinext writes vinext-server.json next to the Worker after Vite emits the
  // manifest, so a manifest at that path would be overwritten by metadata, and
  // one inside a vinext-server.json directory would make that write fail. A
  // path that only passes through that directory still creates it.
  it.each([
    "vinext-server.json",
    "vinext-server.json/manifest.json",
    "vinext-server.json/../worker-manifest.json",
  ])(
    "rejects %s, which collides with vinext-server.json",
    async (manifest) => {
      await expect(buildWithWorkerManifest(manifest)).rejects.toThrow(
        `\`build.manifest\` is set to "${manifest}", which collides with vinext's own vinext-server.json`,
      );
    },
    240_000,
  );
});
