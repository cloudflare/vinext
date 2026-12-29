/**
 * Vite keys virtual entries in the Worker's manifest relative to the process's
 * working directory, not `config.root`. A build from another directory (as
 * `vite build --root <dir>` or a monorepo's `createBuilder({ root })` runs)
 * keys the App handler `../<dir>/virtual:vinext-rsc-entry`, and
 * `resolveBuiltRscEntryPath` must still find it instead of falling back to
 * the custom Worker entry's index.js.
 *
 * The build here runs from the repository root, never `process.chdir(root)`.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder, type Plugin } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { workersCacheCdnAdapter } from "../packages/cloudflare/src/cache/workers-cache-cdn-adapter.js";
import { resolveBuiltRscEntryPath } from "../packages/vinext/src/build/server-entry.js";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, removeIsolatedFixtureSync } from "./helpers.js";

const CF_APP_FIXTURE_DIR = path.resolve(import.meta.dirname, "./fixtures/cf-app-basic");
const CLOUDFLARE_NODE_MODULES = path.join(CF_APP_FIXTURE_DIR, "node_modules");

type CloudflarePluginFactory = (options?: {
  inspectorPort?: false;
  viteEnvironment?: { name: string; childEnvironments?: string[] };
}) => Plugin | Plugin[];

describe("resolveBuiltRscEntryPath when the build runs outside the project root", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) removeIsolatedFixtureSync(root);
  });

  it("finds the App handler, not the custom Worker entry's index.js", async () => {
    const root = await createIsolatedFixture(
      CF_APP_FIXTURE_DIR,
      "vinext-cf-rsc-entry-cwd-",
      undefined,
      CLOUDFLARE_NODE_MODULES,
    );
    roots.push(root);
    // The working directory stays elsewhere (the repository root).
    expect(path.resolve(process.cwd())).not.toBe(path.resolve(root));

    const { cloudflare } = (await import(
      pathToFileURL(path.join(root, "node_modules/@cloudflare/vite-plugin/dist/index.mjs")).href
    )) as { cloudflare: CloudflarePluginFactory };
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [
        vinext({ appDir: root, cache: { cdn: workersCacheCdnAdapter() } }),
        cloudflare({
          inspectorPort: false,
          viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
        }),
      ],
      logLevel: "silent",
    });
    await builder.buildApp();

    const serverDir = path.join(root, "dist/server");
    const manifest = JSON.parse(
      fs.readFileSync(path.join(serverDir, ".vite/manifest.json"), "utf8"),
    ) as Record<string, { file?: string; name?: string }>;
    const rscKeys = Object.keys(manifest).filter((key) => key.endsWith("virtual:vinext-rsc-entry"));
    // The App handler is in the manifest, under a cwd-relative key.
    expect(rscKeys).toHaveLength(1);
    expect(rscKeys[0]).not.toBe("virtual:vinext-rsc-entry");

    // The fixture's custom Worker entry owns index.js, so prerender and
    // warm-up path discovery must find the App handler through the manifest.
    const rscEntryPath = resolveBuiltRscEntryPath(serverDir);
    expect(path.dirname(rscEntryPath)).toBe(serverDir);
    expect(path.basename(rscEntryPath)).toMatch(/^_virtual_vinext-rsc-entry-.+\.js$/);
  }, 240_000);
});
