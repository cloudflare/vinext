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
import { toSlash } from "pathslash";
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

type CloudflarePluginOptions = {
  auxiliaryWorkers?: { config: { name: string; main: string } }[];
  viteEnvironment?: { name: string; childEnvironments?: string[] };
};

type CloudflarePluginFactory = (
  options?: CloudflarePluginOptions & { inspectorPort?: false },
) => Plugin | Plugin[];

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
  {
    cloudflareOptions = {},
    extraPlugins = [],
    setup,
  }: {
    cloudflareOptions?: CloudflarePluginOptions;
    extraPlugins?: Plugin[];
    setup?: (root: string) => void;
  } = {},
): Promise<string> {
  const root = await createIsolatedFixture(
    sourceDir,
    "vinext-cf-worker-vite-manifest-",
    undefined,
    CLOUDFLARE_NODE_MODULES,
  );
  setup?.(root);
  const { cloudflare } = (await import(
    pathToFileURL(path.join(root, "node_modules/@cloudflare/vite-plugin/dist/index.mjs")).href
  )) as { cloudflare: CloudflarePluginFactory };
  const builder = await createBuilder({
    root,
    configFile: false,
    plugins: [
      vinext({ appDir: root, cache: { cdn: workersCacheCdnAdapter() } }),
      withoutPluginWorkerManifest(cloudflare({ inspectorPort: false, ...cloudflareOptions })),
      ...extraPlugins,
    ],
    logLevel: "silent",
  });
  await builder.buildApp();
  return root;
}

const APP_ROUTER_WORKER = { name: "rsc", childEnvironments: ["ssr"] };

/** Build, collecting vinext's warnings about the Worker's Vite manifest. */
async function buildCollectingManifestWarnings(
  ...args: Parameters<typeof buildCloudflareFixture>
): Promise<{ root: string; warnings: string[] }> {
  const warnings: string[] = [];
  const warn = vi.spyOn(console, "warn").mockImplementation((...messages: unknown[]) => {
    warnings.push(messages.map(String).join(" "));
  });
  try {
    const root = await buildCloudflareFixture(...args);
    return { root, warnings: warnings.filter((message) => message.includes("Vite manifest")) };
  } finally {
    warn.mockRestore();
  }
}

describe("Cloudflare Worker Vite manifest", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  it("is emitted for the App Router Worker when the Cloudflare plugin does not enable it", async () => {
    const { root, warnings } = await buildCollectingManifestWarnings(CF_APP_FIXTURE_DIR, {
      cloudflareOptions: { viteEnvironment: APP_ROUTER_WORKER },
    });
    roots.push(root);
    expect(warnings).toEqual([]);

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
    const { root, warnings } = await buildCollectingManifestWarnings(CF_APP_FIXTURE_DIR, {
      cloudflareOptions: { viteEnvironment: APP_ROUTER_WORKER },
      extraPlugins: [
        {
          name: "test:worker-manifest-off",
          config: () => ({ environments: { rsc: { build: { manifest: false } } } }),
        },
      ],
    });
    roots.push(root);

    const manifestPath = path.join("dist", "server", ".vite", "manifest.json");
    expect(fs.existsSync(path.join(root, manifestPath))).toBe(false);
    expect(warnings).toHaveLength(1);
    // The warning prints forward slashes on every platform.
    expect(warnings[0]).toContain(
      `The rsc Worker build did not emit its Vite manifest at ${toSlash(manifestPath)}`,
    );
    expect(warnings[0]).toContain("Set `environments.rsc.build.manifest` to `true`");
    expect(warnings[0]).toContain("--warm-cache");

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

  it("warns when a later plugin's post write hook removes the Worker manifest", async () => {
    const { root, warnings } = await buildCollectingManifestWarnings(CF_APP_FIXTURE_DIR, {
      cloudflareOptions: { viteEnvironment: APP_ROUTER_WORKER },
      extraPlugins: [
        {
          name: "test:remove-worker-manifest",
          enforce: "post",
          writeBundle: {
            order: "post",
            handler(outputOptions) {
              if (this.environment.name !== "rsc" || !outputOptions.dir) return;
              fs.rmSync(path.join(outputOptions.dir, ".vite", "manifest.json"), { force: true });
            },
          },
        },
      ],
    });
    roots.push(root);

    expect(fs.existsSync(path.join(root, "dist/server/.vite/manifest.json"))).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      "The rsc Worker build did not emit its Vite manifest at dist/server/.vite/manifest.json",
    );
  }, 240_000);

  it("warns when only an output the deploy does not read keeps the Worker manifest", async () => {
    const { root, warnings } = await buildCollectingManifestWarnings(CF_APP_FIXTURE_DIR, {
      cloudflareOptions: { viteEnvironment: APP_ROUTER_WORKER },
      extraPlugins: [
        {
          name: "test:worker-output-dirs",
          config: (config) => ({
            environments: {
              rsc: {
                build: {
                  rolldownOptions: {
                    output: [
                      { dir: path.join(config.root!, "dist/worker-a") },
                      { dir: path.join(config.root!, "dist/worker-b") },
                    ],
                  },
                },
              },
            },
          }),
        },
      ],
    });
    roots.push(root);

    const redirect = JSON.parse(
      fs.readFileSync(path.join(root, ".wrangler/deploy/config.json"), "utf8"),
    ) as { configPath: string };
    const serverDir = path.dirname(path.resolve(root, ".wrangler/deploy", redirect.configPath));
    const manifestPath = path.relative(root, path.join(serverDir, ".vite", "manifest.json"));
    expect(fs.existsSync(path.join(root, manifestPath))).toBe(false);
    // Vite keeps the manifest only in the last output, which the deploy does not read.
    expect(fs.existsSync(path.join(root, "dist/worker-b/.vite/manifest.json"))).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      `The rsc Worker build did not emit its Vite manifest at ${toSlash(manifestPath)}`,
    );
    expect(() =>
      writeCacheabilityManifestArtifact(
        root,
        undefined,
        { buildId: "test", routes: {}, version: 1 },
        "wrangler",
      ),
    ).toThrow(`Two-stage CDN warming requires the Worker's Vite manifest at ${manifestPath},`);
  }, 240_000);

  it("warns only about the Pages Router entry Worker, not an auxiliary Worker", async () => {
    const entryWorker = "vinext_cf_pages_cjs_package_scope";
    // The auxiliary Worker turns the manifest off, as the 1.x plugin does. The
    // entry Worker's is removed once the Cloudflare plugin, which reads it, is done.
    const { root, warnings } = await buildCollectingManifestWarnings(CF_PAGES_FIXTURE_DIR, {
      cloudflareOptions: {
        auxiliaryWorkers: [{ config: { name: "aux-worker", main: "./aux-worker.js" } }],
      },
      extraPlugins: [
        {
          name: "test:aux-worker-manifest-off",
          config: () => ({ environments: { aux_worker: { build: { manifest: false } } } }),
        },
        {
          name: "test:remove-entry-worker-manifest",
          buildApp: {
            order: "post",
            async handler(builder) {
              fs.rmSync(path.join(builder.config.root, "dist", entryWorker, ".vite/manifest.json"));
            },
          },
        },
      ],
      setup: (fixtureRoot) =>
        fs.writeFileSync(
          path.join(fixtureRoot, "aux-worker.js"),
          // An auxiliary Worker may delegate to vinext's handler as well.
          'export { default } from "vinext/server/fetch-handler";\n',
        ),
    });
    roots.push(root);

    expect(fs.existsSync(path.join(root, "dist/aux_worker/index.mjs"))).toBe(true);
    expect(fs.existsSync(path.join(root, "dist/aux_worker/.vite/manifest.json"))).toBe(false);
    expect(fs.existsSync(path.join(root, "dist", entryWorker, ".vite/manifest.json"))).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      `The ${entryWorker} Worker build did not emit its Vite manifest at dist/${entryWorker}/.vite/manifest.json`,
    );
  }, 240_000);

  it("is emitted for the Pages Router Worker when the Cloudflare plugin does not enable it", async () => {
    const { root, warnings } = await buildCollectingManifestWarnings(CF_PAGES_FIXTURE_DIR);
    roots.push(root);
    expect(warnings).toEqual([]);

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
