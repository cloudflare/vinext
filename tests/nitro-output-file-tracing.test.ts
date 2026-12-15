import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createBuilder, type PluginOption } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { emitStandaloneOutput } from "../packages/vinext/src/build/standalone.js";
import {
  copyOutputFileTracingIncludes,
  registerNitroOutputFileTracing,
  resolveOutputFileTracing,
} from "../packages/vinext/src/build/output-file-tracing.js";
import { loadNextConfig, resolveNextConfig } from "../packages/vinext/src/config/next-config.js";
import { createIsolatedFixture } from "./helpers.js";

// A server-external package whose non-JS files are only read with fs at
// runtime ships without them unless the app lists them in
// outputFileTracingIncludes. Next.js adds those files to the route's trace and
// drops the traced modules outputFileTracingExcludes matches; Turbopack adds
// the includes after the excludes ran (crates/next-api/src/nft.rs, nft_json.rs).
// Every server output that copies files from disk must do the same.
const FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/nitro-output-file-tracing/app-root",
);
const LINKED_ASSETS = path.resolve(
  import.meta.dirname,
  "fixtures/nitro-output-file-tracing/linked-assets",
);
// The workspace fixture that has Nitro installed.
const NITRO_FIXTURE = path.resolve(import.meta.dirname, "fixtures/app-router-nitro-server");

describe("Nitro build honours outputFileTracingIncludes and outputFileTracingExcludes", () => {
  let root: string;
  let serverDir: string;
  let includedBeforeCompiledHooks = false;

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
          // Nitro sets up its prerender instance with vinext's module too,
          // before the production build writes its output.
          prerender: { routes: ["/"] },
          hooks: {
            // The public prerender:config hook can change the renderer's
            // preset, so vinext can't tell that instance by its preset.
            "prerender:config"(config: { preset?: string }) {
              config.preset = path.join(root, "prerender-preset.mjs");
            },
            // Presets package the server directory from their compiled hooks
            // (Vercel copies it into each function), which Nitro adds before
            // vinext's setup runs, as it adds these.
            compiled(nitroInstance: { options: { output: { serverDir: string } } }) {
              includedBeforeCompiledHooks = fs.existsSync(
                path.join(
                  nitroInstance.options.output.serverDir,
                  "node_modules/pathslash/README.md",
                ),
              );
            },
          },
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

  it("ships the included files before Nitro's compiled hooks run", () => {
    expect(includedBeforeCompiledHooks).toBe(true);
  });

  it("ignores an exclude keyed to one route, since every route shares the server", () => {
    // next.config excludes README.md for /admin only; /api/lib reads it.
    expect(fs.existsSync(path.join(serverDir, "node_modules/pathslash/README.md"))).toBe(true);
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

  it("ships the files below a directory an include matches", () => {
    expect(fs.readFileSync(path.join(serverDir, "assets/nested/runtime.txt"), "utf8")).toBe(
      "asset read with fs at runtime\n",
    );
  });

  it("leaves out traced files matched by outputFileTracingExcludes", () => {
    // Nitro traces dist/index.mjs; the excluded dist directory takes it out.
    expect(fs.existsSync(path.join(serverDir, "node_modules/pathslash/dist"))).toBe(false);
  });

  it("ships an included file an exclude also matches, as Turbopack does", () => {
    expect(fs.existsSync(path.join(serverDir, "node_modules/pathslash/LICENSE"))).toBe(true);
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
      outputFileTracing: {
        ...nextConfig,
        outputFileTracingIncludes: {
          ...nextConfig.outputFileTracingIncludes,
          // Matches the standalone output too, which is written as it's built.
          "*": ["./dist/**/*.js"],
        },
      },
    }).standaloneDir;
  }, 300_000);

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it("doesn't include the standalone output in itself", () => {
    expect(fs.existsSync(path.join(standaloneDir, "dist/standalone"))).toBe(false);
  });

  it("ships the included files", () => {
    expect(fs.existsSync(path.join(standaloneDir, "node_modules/pathslash/README.md"))).toBe(true);
    expect(fs.readFileSync(path.join(standaloneDir, "data/content.txt"), "utf8")).toBe(
      "data read with fs at runtime\n",
    );
    expect(fs.readFileSync(path.join(standaloneDir, "assets/nested/runtime.txt"), "utf8")).toBe(
      "asset read with fs at runtime\n",
    );
  });

  it("leaves out the excluded files", () => {
    expect(fs.existsSync(path.join(standaloneDir, "node_modules/pathslash/package.json"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(standaloneDir, "node_modules/pathslash/dist"))).toBe(false);
  });

  it("ships an included file an exclude also matches, as Turbopack does", () => {
    expect(fs.existsSync(path.join(standaloneDir, "node_modules/pathslash/LICENSE"))).toBe(true);
  });

  it("applies the excludes to the vinext runtime it embeds", () => {
    expect(fs.existsSync(path.join(standaloneDir, "node_modules/vinext/dist/index.js"))).toBe(true);
    expect(fs.existsSync(path.join(standaloneDir, "node_modules/vinext/dist/cli.js"))).toBe(false);
  });
});

describe("outputFileTracingExcludes route keys", () => {
  it("applies only the keys that match every route in Next.js", () => {
    const keys = ["*", "**", "/", "/**", "**/*", "*/**", "/*", "/**/*", "next-server", "/admin"];
    const { isExcluded } = resolveOutputFileTracing(FIXTURE_DIR, {
      outputFileTracingIncludes: {},
      outputFileTracingExcludes: Object.fromEntries(keys.map((key, i) => [key, [`excluded/${i}`]])),
    });
    // With Next.js's picomatch, only these match every route and the shared
    // next-server and instrumentation traces; "/", "/**" and "*/**" miss the
    // shared traces, "/*" misses the "/" route.
    expect(keys.filter((_key, i) => isExcluded(`excluded/${i}`))).toEqual(["*", "**", "**/*"]);
  });
});

describe("outputFileTracingIncludes through links", () => {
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

  it("keeps a project link as a link, with what it points to at its real path", () => {
    // assets/a links to assets/z and assets/z/loop to assets/z. Turbopack
    // traces a matched link as the link plus the files at their real paths,
    // not the files at the link's path (build-trace-extra-entries-turbo).
    const { includes } = resolveOutputFileTracing(LINKED_ASSETS, {
      outputFileTracingIncludes: { "/": ["./assets"] },
      outputFileTracingExcludes: {},
    });
    expect(includes).toEqual([
      { source: path.join(LINKED_ASSETS, "assets/a"), target: "assets/a", symlink: "z" },
      {
        source: fs.realpathSync(path.join(LINKED_ASSETS, "assets/z/file.txt")),
        target: "assets/z/file.txt",
      },
      { source: path.join(LINKED_ASSETS, "assets/z/loop"), target: "assets/z/loop", symlink: "." },
    ]);
  });

  it("keeps the links a glob reaches a match through", () => {
    const { includes } = resolveOutputFileTracing(LINKED_ASSETS, {
      outputFileTracingIncludes: { "/": ["./assets/a/file.txt"] },
      outputFileTracingExcludes: {},
    });
    expect(includes.map(({ target, symlink }) => ({ target, symlink }))).toEqual([
      { target: "assets/a", symlink: "z" },
      { target: "assets/z/file.txt", symlink: undefined },
    ]);
  });

  it("ships a cycle link a broad glob matches as a link", () => {
    const { includes } = resolveOutputFileTracing(LINKED_ASSETS, {
      outputFileTracingIncludes: { "/": ["./assets/**"] },
      outputFileTracingExcludes: {},
    });
    expect(includes.map(({ target }) => target).sort()).toEqual([
      "assets/a",
      "assets/z/file.txt",
      "assets/z/loop",
    ]);
  });

  it("keeps every link of a chain, and a dangling link", () => {
    // chains/alias-chain -> alias -> ../assets/z, chains/dangling -> missing.
    // Turbopack keeps each link realpath_with_links meets, even when the path
    // doesn't resolve (glob_includes_resolve_files_and_retain_symlinks in
    // crates/next-api/src/nft.rs).
    const { includes } = resolveOutputFileTracing(LINKED_ASSETS, {
      outputFileTracingIncludes: { "/": ["./chains/alias-chain", "./chains/dangling"] },
      outputFileTracingExcludes: {},
    });
    expect(includes.map(({ target, symlink }) => ({ target, symlink }))).toEqual([
      { target: "chains/alias-chain", symlink: "alias" },
      { target: "chains/alias", symlink: "../assets/z" },
      { target: "assets/z/file.txt", symlink: undefined },
      { target: "assets/z/loop", symlink: "." },
      { target: "chains/dangling", symlink: "missing" },
    ]);
  });

  it("keeps a link's target as written when the target goes through another link", () => {
    // chains/through -> alias/file.txt, chains/alias -> ../assets/z. Turbopack
    // records a link's target as read_link resolves it against the link's
    // directory, without resolving the links in it.
    const { includes } = resolveOutputFileTracing(LINKED_ASSETS, {
      outputFileTracingIncludes: { "/": ["./chains/through"] },
      outputFileTracingExcludes: {},
    });
    expect(includes.map(({ target, symlink }) => ({ target, symlink }))).toEqual([
      { target: "chains/alias", symlink: "../assets/z" },
      { target: "chains/through", symlink: "alias/file.txt" },
      { target: "assets/z/file.txt", symlink: undefined },
    ]);
  });

  it("keeps a link to the project root as a link", () => {
    // root-link -> . ships as the link, not the project again below it.
    const { includes } = resolveOutputFileTracing(LINKED_ASSETS, {
      outputFileTracingIncludes: { "/": ["./root-link"] },
      outputFileTracingExcludes: {},
    });
    const targets = includes.map(({ target }) => target);
    expect(includes[0]).toEqual({
      source: path.join(LINKED_ASSETS, "root-link"),
      target: "root-link",
      symlink: ".",
    });
    expect(targets).toContain("assets/z/file.txt");
    expect(targets.filter((target) => target.startsWith("root-link/"))).toEqual([]);
  });

  it("recreates the links in the output, reaching the files through them", () => {
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-tracing-links-"));
    try {
      const { includes } = resolveOutputFileTracing(LINKED_ASSETS, {
        outputFileTracingIncludes: { "/": ["./assets"] },
        outputFileTracingExcludes: {},
      });
      copyOutputFileTracingIncludes(outputDir, includes);
      expect(fs.readlinkSync(path.join(outputDir, "assets/a"))).toBe("z");
      expect(fs.readlinkSync(path.join(outputDir, "assets/z/loop"))).toBe(".");
      expect(fs.readFileSync(path.join(outputDir, "assets/a/file.txt"), "utf8")).toBe(
        fs.readFileSync(path.join(LINKED_ASSETS, "assets/z/file.txt"), "utf8"),
      );
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it("reads each file once when a broad glob also matches the directories above it", () => {
    // ./assets/** matches assets, assets/nested and the file itself.
    const file = path.join(FIXTURE_DIR, "assets/nested/runtime.txt");
    const realpath = vi.spyOn(fs, "realpathSync");
    try {
      const { includes } = resolveOutputFileTracing(FIXTURE_DIR, {
        outputFileTracingIncludes: { "/": ["./assets/**", "./assets"] },
        outputFileTracingExcludes: {},
      });
      expect(includes).toEqual([{ source: file, target: "assets/nested/runtime.txt" }]);
      expect(realpath.mock.calls.filter(([p]) => p === file)).toHaveLength(1);
    } finally {
      realpath.mockRestore();
    }
  });

  it("places a project file from its root when the root is under node_modules", () => {
    // The linked package directory stands in for an app root at
    // <workspace>/node_modules/<app>.
    const linkedRoot = path.join(NITRO_FIXTURE, "node_modules/vinext");
    const { includes } = resolveOutputFileTracing(linkedRoot, {
      outputFileTracingIncludes: { "/": ["./package.json"] },
      outputFileTracingExcludes: {},
    });
    expect(includes).toEqual([
      { source: fs.realpathSync(path.join(linkedRoot, "package.json")), target: "package.json" },
    ]);
  });
});

describe("registerNitroOutputFileTracing", () => {
  const config = {
    outputFileTracingIncludes: {},
    outputFileTracingExcludes: { "*": ["node_modules/multi/package.json"] },
  };

  it("leaves Nitro builds that don't produce a Node server alone", () => {
    for (const options of [{ node: false }, { static: true }, { dev: true }]) {
      expect(registerNitroOutputFileTracing({ options }, FIXTURE_DIR, config)).toBeUndefined();
    }
  });

  it("doesn't include a server directory Nitro writes outside its output directory", () => {
    // Nitro resolves output.dir and output.serverDir separately.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-nitro-server-dir-"));
    try {
      const serverDir = path.join(root, "server");
      fs.mkdirSync(serverDir);
      fs.writeFileSync(path.join(serverDir, "index.mjs"), "");
      const finish = registerNitroOutputFileTracing(
        { options: { node: true, output: { dir: path.join(root, ".output"), serverDir } } },
        root,
        { outputFileTracingIncludes: { "*": ["./**/*.mjs"] }, outputFileTracingExcludes: {} },
      );
      finish?.();
      expect(fs.readdirSync(serverDir)).toEqual(["index.mjs"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("doesn't include a public directory Nitro writes outside its output directory", () => {
    // Nitro resolves output.publicDir separately too, and writes the client
    // assets there before the server build (Netlify: <root>/dist).
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-nitro-public-dir-"));
    try {
      const publicDir = path.join(root, "dist");
      const serverDir = path.join(root, ".netlify/functions-internal/server");
      fs.mkdirSync(path.join(publicDir, "assets"), { recursive: true });
      fs.writeFileSync(path.join(publicDir, "assets/app.js"), "");
      fs.mkdirSync(serverDir, { recursive: true });
      const finish = registerNitroOutputFileTracing(
        {
          options: {
            node: true,
            output: { dir: path.join(root, ".netlify/functions-internal"), serverDir, publicDir },
          },
        },
        root,
        { outputFileTracingIncludes: { "*": ["./dist/**"] }, outputFileTracingExcludes: {} },
      );
      finish?.();
      expect(fs.readdirSync(serverDir)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("doesn't include Nitro's build directory", () => {
    // Nitro writes its build directory before the includes are resolved; a
    // non-hidden one is matched by a broad glob.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-nitro-build-dir-"));
    try {
      const serverDir = path.join(root, ".output/server");
      fs.mkdirSync(path.join(root, "nitro-build"), { recursive: true });
      fs.writeFileSync(path.join(root, "nitro-build/index.mjs"), "");
      fs.mkdirSync(serverDir, { recursive: true });
      const finish = registerNitroOutputFileTracing(
        {
          options: {
            node: true,
            buildDir: "nitro-build",
            output: { dir: path.join(root, ".output"), serverDir },
          },
        },
        root,
        { outputFileTracingIncludes: { "*": ["./**/*.mjs"] }, outputFileTracingExcludes: {} },
      );
      finish?.();
      expect(fs.readdirSync(serverDir)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("removes an excluded manifest of every version nf3 traced", async () => {
    // nf3 writes a package traced at several versions under node_modules/.nf3.
    const serverDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-nf3-output-"));
    try {
      for (const version of ["1.0.0", "2.0.0"]) {
        const dir = path.join(serverDir, "node_modules/.nf3", `multi@${version}`);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "package.json"), "{}");
        fs.writeFileSync(path.join(dir, "index.js"), "");
      }
      const options: Parameters<typeof registerNitroOutputFileTracing>[0]["options"] = {
        node: true,
        output: { serverDir },
      };
      const finish = registerNitroOutputFileTracing({ options }, FIXTURE_DIR, config);
      await options.traceOpts?.hooks?.tracedPackages?.({
        multi: { versions: { "1.0.0": { files: [] }, "2.0.0": { files: [] } } },
      });
      finish?.();
      for (const version of ["1.0.0", "2.0.0"]) {
        const dir = path.join(serverDir, "node_modules/.nf3", `multi@${version}`);
        expect(fs.existsSync(path.join(dir, "package.json"))).toBe(false);
        expect(fs.existsSync(path.join(dir, "index.js"))).toBe(true);
      }
    } finally {
      fs.rmSync(serverDir, { recursive: true, force: true });
    }
  });
});
