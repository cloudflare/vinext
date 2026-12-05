import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createBuilder, type PluginOption } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { emitStandaloneOutput } from "../packages/vinext/src/build/standalone.js";
import { resolveOutputFileTracing } from "../packages/vinext/src/build/output-file-tracing.js";
import { loadNextConfig, resolveNextConfig } from "../packages/vinext/src/config/next-config.js";
import { createIsolatedFixture } from "./helpers.js";

// A server-external package whose non-JS files are only read with fs at
// runtime ships without them unless the app lists them in
// outputFileTracingIncludes. Next.js adds those files to the route's trace and
// drops the outputFileTracingExcludes matches (build/collect-build-traces.ts),
// and every server output that copies files from disk must do the same.
const FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/nitro-output-file-tracing/app-root",
);
// The workspace fixture that has Nitro installed.
const NITRO_FIXTURE = path.resolve(import.meta.dirname, "fixtures/app-router-nitro-server");

describe("Nitro build honours outputFileTracingIncludes and outputFileTracingExcludes", () => {
  let root: string;
  let serverDir: string;

  beforeAll(async () => {
    root = await createIsolatedFixture(FIXTURE_DIR, "vinext-nitro-tracing-");
    const nitroVite = createRequire(path.join(NITRO_FIXTURE, "package.json")).resolve("nitro/vite");
    const { nitro } = (await import(pathToFileURL(nitroVite).href)) as {
      nitro: (options?: Record<string, unknown>) => PluginOption;
    };
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [
        vinext({ appDir: root }),
        nitro({
          preset: "node-server",
          serveStatic: false,
          buildDir: path.join(root, ".nitro"),
          traceOpts: {
            hooks: {
              // An app's own hook puts an excluded file back; excludes run
              // after it, as Next.js applies them last.
              tracedPackages(
                packages: Record<string, { versions: Record<string, { files: string[] }> }>,
              ) {
                const excluded = fs.realpathSync(
                  path.join(root, "node_modules/pathslash/dist/index.mjs"),
                );
                for (const version of Object.values(packages.pathslash?.versions ?? {})) {
                  version.files.push(excluded);
                }
              },
            },
          },
        }),
      ],
      logLevel: "error",
    });
    await builder.buildApp();
    serverDir = path.join(root, ".output/server");
  }, 300_000);

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it("externalizes the server-external package into the Nitro output", () => {
    const tracedDeps = JSON.parse(fs.readFileSync(path.join(serverDir, "package.json"), "utf8"))
      .dependencies as Record<string, string>;
    expect(tracedDeps).toHaveProperty("pathslash");
  });

  it("ships the package files matched by outputFileTracingIncludes", () => {
    expect(fs.readFileSync(path.join(serverDir, "node_modules/pathslash/README.md"), "utf8")).toBe(
      fs.readFileSync(path.join(root, "node_modules/pathslash/README.md"), "utf8"),
    );
  });

  it("ships project files matched by outputFileTracingIncludes at their path from the root", () => {
    expect(fs.readFileSync(path.join(serverDir, "data/content.txt"), "utf8")).toBe(
      "data read with fs at runtime\n",
    );
  });

  it("leaves out files matched by outputFileTracingExcludes, included or traced", () => {
    // Nitro traces dist/index.mjs; the excluded dist directory takes it out.
    expect(fs.existsSync(path.join(serverDir, "node_modules/pathslash/dist"))).toBe(false);
    expect(fs.existsSync(path.join(serverDir, "node_modules/pathslash/LICENSE"))).toBe(false);
  });

  it("leaves out an excluded package manifest", () => {
    // nf3 writes a package's manifest whatever its file list says.
    expect(fs.existsSync(path.join(serverDir, "node_modules/pathslash/package.json"))).toBe(false);
  });
});

describe("standalone output honours outputFileTracingIncludes and outputFileTracingExcludes", () => {
  let root: string;
  let standaloneDir: string;

  beforeAll(async () => {
    root = await createIsolatedFixture(FIXTURE_DIR, "vinext-standalone-tracing-");
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root })],
      logLevel: "error",
    });
    await builder.buildApp();
    const nextConfig = await resolveNextConfig(await loadNextConfig(root), root);
    standaloneDir = emitStandaloneOutput({
      root,
      outDir: path.join(root, "dist"),
      outputFileTracing: nextConfig,
    }).standaloneDir;
  }, 300_000);

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it("ships the included files", () => {
    expect(fs.existsSync(path.join(standaloneDir, "node_modules/pathslash/README.md"))).toBe(true);
    expect(fs.readFileSync(path.join(standaloneDir, "data/content.txt"), "utf8")).toBe(
      "data read with fs at runtime\n",
    );
  });

  it("leaves out the excluded files", () => {
    expect(fs.existsSync(path.join(standaloneDir, "node_modules/pathslash/package.json"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(standaloneDir, "node_modules/pathslash/dist"))).toBe(false);
    expect(fs.existsSync(path.join(standaloneDir, "node_modules/pathslash/LICENSE"))).toBe(false);
  });
});

describe("outputFileTracingIncludes through a workspace package link", () => {
  it("places the file at its node_modules path, not where the link resolves", () => {
    // node_modules/vinext links to packages/vinext, outside the fixture root.
    const { includes } = resolveOutputFileTracing(NITRO_FIXTURE, {
      outputFileTracingIncludes: { "/": ["./node_modules/vinext/package.json"] },
      outputFileTracingExcludes: {},
    });
    expect(includes).toEqual([
      {
        source: fs.realpathSync(path.join(NITRO_FIXTURE, "node_modules/vinext/package.json")),
        target: "node_modules/vinext/package.json",
      },
    ]);
  });
});
