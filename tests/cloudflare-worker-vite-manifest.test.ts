/**
 * `vinext-cloudflare deploy --warm-cache` reads the Worker build's Vite
 * manifest at `<serverDir>/.vite/manifest.json` to check that the Worker graph
 * statically imports the cacheability manifest. @cloudflare/vite-plugin 1.x
 * and the 2.0 betas enabled `build.manifest` for the entry Worker, but
 * 2.0 (since rc.9; what `vinext init` and `create-vinext-app` install for the
 * `cf` toolchain) no longer does, so vinext has to enable it itself.
 *
 * The workspace pins @cloudflare/vite-plugin 1.x, so these builds model the
 * 2.0 Worker environment config by stripping the plugin's own
 * `build.manifest`, then run the same artifact step the warm deploy runs.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder, type Plugin } from "vite";
import { afterAll, describe, expect, it, vi } from "vite-plus/test";
import { workersCacheCdnAdapter } from "../packages/cloudflare/src/cache/workers-cache-cdn-adapter.js";
import { writeCacheabilityManifestArtifact } from "../packages/cloudflare/src/cacheability-artifact.js";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture } from "./helpers.js";

const CF_APP_FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/cf-app-basic");
const CF_PAGES_FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "./fixtures/cf-pages-cjs-package-scope",
);
const CLOUDFLARE_NODE_MODULES = path.join(CF_APP_FIXTURE_DIR, "node_modules");

type CloudflarePluginFactory = (options?: {
  inspectorPort?: false;
  viteEnvironment?: { name: string; childEnvironments?: string[] };
}) => Plugin | Plugin[];

type ConfigResult = { environments?: Record<string, { build?: { manifest?: unknown } }> };

/**
 * Drop only the `build.manifest` the Cloudflare plugin sets on its Worker
 * environments, as @cloudflare/vite-plugin 2.0 does, so whatever vinext
 * configures still applies.
 */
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

async function buildCloudflareFixture(
  sourceDir: string,
  viteEnvironment?: { name: string; childEnvironments?: string[] },
  extraPlugins: Plugin[] = [],
): Promise<string> {
  const root = await createIsolatedFixture(
    sourceDir,
    "vinext-cf-worker-vite-manifest-",
    undefined,
    CLOUDFLARE_NODE_MODULES,
  );
  const { cloudflare } = (await import(
    pathToFileURL(path.join(root, "node_modules/@cloudflare/vite-plugin/dist/index.mjs")).href
  )) as { cloudflare: CloudflarePluginFactory };
  const builder = await createBuilder({
    root,
    configFile: false,
    plugins: [
      vinext({ appDir: root, cache: { cdn: workersCacheCdnAdapter() } }),
      withoutPluginWorkerManifest(cloudflare({ inspectorPort: false, viteEnvironment })),
      ...extraPlugins,
    ],
    logLevel: "silent",
  });
  await builder.buildApp();
  return root;
}

describe("Cloudflare Worker Vite manifest", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  it("is emitted for the App Router Worker when the Cloudflare plugin does not enable it", async () => {
    const root = await buildCloudflareFixture(CF_APP_FIXTURE_DIR, {
      name: "rsc",
      childEnvironments: ["ssr"],
    });
    roots.push(root);

    const serverDir = path.join(root, "dist/server");
    expect(fs.existsSync(path.join(serverDir, ".vite/manifest.json"))).toBe(true);
    // The child SSR environment keeps Vite's default.
    expect(fs.existsSync(path.join(serverDir, "ssr/.vite/manifest.json"))).toBe(false);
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

  it("warns at build time and names the setting at deploy time when the Worker turns it off", async () => {
    const warnings: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    });
    let root: string;
    try {
      root = await buildCloudflareFixture(
        CF_APP_FIXTURE_DIR,
        { name: "rsc", childEnvironments: ["ssr"] },
        [
          {
            name: "test:worker-manifest-off",
            config: () => ({ environments: { rsc: { build: { manifest: false } } } }),
          },
        ],
      );
    } finally {
      warn.mockRestore();
    }
    roots.push(root);

    const manifestPath = path.join("dist", "server", ".vite", "manifest.json");
    expect(fs.existsSync(path.join(root, manifestPath))).toBe(false);
    const buildWarnings = warnings.filter((message) => message.includes("Vite manifest"));
    expect(buildWarnings).toHaveLength(1);
    expect(buildWarnings[0]).toContain(
      `The rsc Worker build did not emit its Vite manifest at ${manifestPath}`,
    );
    expect(buildWarnings[0]).toContain("`environments.rsc.build.manifest`");
    expect(buildWarnings[0]).toContain("--warm-cache");

    expect(() =>
      writeCacheabilityManifestArtifact(
        root,
        undefined,
        { buildId: "test", routes: {}, version: 1 },
        "wrangler",
      ),
    ).toThrow(
      `Two-stage CDN warming requires the Worker's Vite manifest at ${manifestPath}, which the build did not emit.`,
    );
    expect(() =>
      writeCacheabilityManifestArtifact(
        root,
        undefined,
        { buildId: "test", routes: {}, version: 1 },
        "wrangler",
      ),
    ).toThrow("`environments.rsc.build.manifest`");
  }, 240_000);

  it("is emitted for the Pages Router Worker when the Cloudflare plugin does not enable it", async () => {
    const root = await buildCloudflareFixture(CF_PAGES_FIXTURE_DIR);
    roots.push(root);

    // The Pages Router Worker is written to dist/<worker name>/.
    const redirect = JSON.parse(
      fs.readFileSync(path.join(root, ".wrangler/deploy/config.json"), "utf8"),
    ) as { configPath: string };
    const configPath = path.resolve(root, ".wrangler/deploy", redirect.configPath);
    const serverDir = path.dirname(configPath);
    expect(path.relative(root, serverDir)).not.toBe(path.join("dist", "server"));
    expect(fs.existsSync(path.join(serverDir, ".vite/manifest.json"))).toBe(true);
    expect(() =>
      writeCacheabilityManifestArtifact(
        root,
        path.relative(root, configPath),
        { buildId: "test", routes: {}, version: 1 },
        "wrangler",
      ),
    ).not.toThrow();
  }, 240_000);
});
