import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { resolveBuildOutputDir } from "../packages/cloudflare/src/build-output.js";
import type { TPRRouteResult } from "../packages/cloudflare/src/tpr.js";

const runPrerenderMock = vi.hoisted(() => vi.fn(async () => ({ routes: [] })));
const emitPrerenderPathManifestMock = vi.hoisted(() => vi.fn());
const discoverPrerenderPathManifestMock = vi.hoisted(() => vi.fn());
const resolveTPRRoutesMock = vi.hoisted(() =>
  vi.fn(async (): Promise<TPRRouteResult> => ({ routes: [] })),
);
// Keep the git lookup out of the mocked child_process calls these tests assert on.
const resolveVersionAnnotationsMock = vi.hoisted(() =>
  vi.fn((): { message?: string; tag?: string } => ({})),
);
const realWranglerUrl = pathToFileURL(
  createRequire(path.join(process.cwd(), "examples/app-router-cloudflare/package.json")).resolve(
    "wrangler",
  ),
).href;

vi.mock("vinext/internal/build/run-prerender", () => ({
  runPrerender: runPrerenderMock,
}));

vi.mock("../packages/cloudflare/src/version-annotations.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../packages/cloudflare/src/version-annotations.js")>()),
  resolveVersionAnnotations: resolveVersionAnnotationsMock,
}));

vi.mock("../packages/cloudflare/src/tpr.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../packages/cloudflare/src/tpr.js")>()),
  resolveTPRRoutes: resolveTPRRoutesMock,
}));

vi.mock("vinext/internal/build/prerender-paths", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../packages/vinext/src/build/prerender-paths.js")>();
  return {
    ...actual,
    discoverPrerenderPathManifest: async (
      options: Parameters<typeof actual.discoverPrerenderPathManifest>[0],
    ) => {
      discoverPrerenderPathManifestMock(options);
      return actual.discoverPrerenderPathManifest(options);
    },
    emitPrerenderPathManifest: async (
      options: Parameters<typeof actual.emitPrerenderPathManifest>[0],
    ) => {
      emitPrerenderPathManifestMock(options);
      return actual.emitPrerenderPathManifest(options);
    },
  };
});

vi.mock("vinext/internal/utils/project", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../packages/vinext/src/utils/project.js")>();
  return {
    ...actual,
    getMissingDeps: vi.fn(() => []),
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: vi.fn((_file: string, args: string[]) => {
      if (args.includes("upload")) {
        return "Uploaded version 22222222-2222-4222-8222-222222222222\n";
      }
      if (args.includes("status")) {
        return JSON.stringify({
          versions: [{ version_id: "11111111-1111-4111-8111-111111111111", percentage: 100 }],
        });
      }
      if (args.includes("triggers")) {
        return "Triggers deployed\n  https://app.example.workers.dev\n";
      }
      if (args.includes("deploy")) {
        return "Deployed version\n";
      }
      throw new Error(`Unexpected Wrangler args: ${args.join(" ")}`);
    }),
    spawnSync: vi.fn(actual.spawnSync),
    spawn: vi.fn(() => {
      const child = new EventEmitter() as ChildProcess;
      const childStdout = new PassThrough();
      child.stdout = childStdout;
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        childStdout.write("Published app\n  https://app.example.workers.dev\n");
        child.emit("close", 0, null);
      });
      return child;
    }),
  };
});

let tmpDir: string;

function writeFile(relativePath: string, content: string): void {
  const fullPath = path.join(tmpDir, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf-8");
}

function writeProject(prerenderConfig: string | undefined, cacheConfig?: string): void {
  writeFile("package.json", JSON.stringify({ name: "prerender-config-app", type: "module" }));
  writeFile("app/page.tsx", "export default function Page() { return <div>home</div>; }\n");
  writeFile(
    "node_modules/@cloudflare/vite-plugin/package.json",
    JSON.stringify({ name: "@cloudflare/vite-plugin", type: "module", main: "index.js" }),
  );
  writeFile(
    "node_modules/@cloudflare/vite-plugin/index.js",
    "export function cloudflare() { return { name: 'test-cloudflare-plugin' }; }\n",
  );
  writeFile(
    "wrangler.jsonc",
    '{"name":"test-worker","main":"vinext/server/app-router-entry","assets":{"directory":"dist/client"}}\n',
  );
  writeFile(
    "vite.config.ts",
    [
      'import { defineConfig } from "vite";',
      'import { cloudflare } from "@cloudflare/vite-plugin";',
      'import vinext from "../packages/vinext/src/index";',
      ...(cacheConfig?.includes("kvDataAdapter")
        ? ['import { kvDataAdapter } from "../packages/cloudflare/src/cache/kv-data-adapter";']
        : []),
      ...(cacheConfig?.includes("workersCacheCdnAdapter")
        ? [
            'import { workersCacheCdnAdapter } from "../packages/cloudflare/src/cache/workers-cache-cdn-adapter";',
          ]
        : []),
      ...(cacheConfig?.includes("staticAssetsAdapter")
        ? [
            'import { staticAssetsAdapter } from "../packages/cloudflare/src/cache/static-assets-adapter";',
          ]
        : []),
      "",
      "export default defineConfig({",
      `  plugins: [vinext({ ${[
        prerenderConfig ? `prerender: ${prerenderConfig}` : null,
        cacheConfig ? `cache: ${cacheConfig}` : null,
      ]
        .filter(Boolean)
        .join(", ")} }), cloudflare()],`,
      "});",
      "",
    ].join("\n"),
  );
}

function writeProjectWithInlineNextConfig(nextConfig: string): void {
  writeFile("package.json", JSON.stringify({ name: "inline-next-config-app", type: "module" }));
  writeFile("app/page.tsx", "export default function Page() { return <div>home</div>; }\n");
  writeFile(
    "node_modules/@cloudflare/vite-plugin/package.json",
    JSON.stringify({ name: "@cloudflare/vite-plugin", type: "module", main: "index.js" }),
  );
  writeFile(
    "node_modules/@cloudflare/vite-plugin/index.js",
    "export function cloudflare() { return { name: 'test-cloudflare-plugin' }; }\n",
  );
  writeFile(
    "wrangler.jsonc",
    '{"name":"test-worker","main":"vinext/server/app-router-entry","assets":{"directory":"dist/client"}}\n',
  );
  writeFile(
    "vite.config.ts",
    [
      'import { cloudflare } from "@cloudflare/vite-plugin";',
      'import vinext from "../packages/vinext/src/index";',
      "",
      `export default { plugins: [vinext({ nextConfig: ${nextConfig} }), cloudflare()] };`,
      "",
    ].join("\n"),
  );
}

function writeCfBuildOutputScaffolding(): void {
  writeFile("cloudflare.config.ts", "export default {};\n");
  writeFile(
    ".cloudflare/output/v0/workers/default/worker.config.json",
    JSON.stringify({ name: "inline-next-config-app" }),
  );
  writeFile("node_modules/cf/package.json", JSON.stringify({ name: "cf", bin: { cf: "bin/cf" } }));
  writeFile("node_modules/cf/bin/cf", "#!/usr/bin/env node\n");
}

function writePreviewBuildProject(failure?: "config" | "build"): void {
  writeProject(undefined);
  writeCfBuildOutputScaffolding();
  const cloudflarePluginUrl = pathToFileURL(
    path.resolve("apps/web/node_modules/@cloudflare/vite-plugin/dist/index.mjs"),
  ).href;
  writeFile(
    "node_modules/@cloudflare/vite-plugin/index.js",
    `export { cloudflare } from ${JSON.stringify(cloudflarePluginUrl)};\n`,
  );
  writeFile("worker.js", 'export default { fetch() { return new Response("Preview"); } };\n');
  const recordContext = `
function recordContext(phase, context) {
  fs.appendFileSync(${JSON.stringify(path.join(tmpDir, "contexts.jsonl"))}, JSON.stringify({ phase, ...context }) + "\\n");
}`;
  writeFile(
    "cloudflare.config.ts",
    `import fs from "node:fs";
${recordContext}
export default (context) => {
  recordContext("cloudflare", context);
  return {
    worker: {
      name: "preview-context-test",
      entrypoint: "./worker.js",
      compatibilityDate: "2026-01-01",
    },
  };
};
`,
  );
  writeFile(
    "vite.config.ts",
    `import fs from "node:fs";
import { cloudflare } from "@cloudflare/vite-plugin";
${recordContext}
export default ({ mode }) => {
  recordContext("vite", { mode, isPreview: process.env.CLOUDFLARE_PREVIEW_BUILD === "true" });
  ${failure === "config" ? 'throw new Error("Preview config failed");' : ""}
  let lifecycle;
  return {
    plugins: [cloudflare(), {
      name: "test-build-lifecycle",
      configResolved(config) { lifecycle = config.__vinextBuildLifecycle; },
      buildStart() {
        recordContext("build", {
          mode,
          isPreview: process.env.CLOUDFLARE_PREVIEW_BUILD === "true",
          cloudflareEnv: process.env.CLOUDFLARE_ENV,
        });
        ${failure === "build" ? 'throw new Error("Preview build failed");' : ""}
      },
      closeBundle() { lifecycle?.onComplete(); },
    }],
  };
};
`,
  );
}

function writeApiOnlyProject(): void {
  writeFile("package.json", JSON.stringify({ name: "warm-skip-build-app", type: "module" }));
  writeFile(
    "app/api/health/route.ts",
    "export function GET() { return Response.json({ ok: true }); }\n",
  );
  writeFile(
    "node_modules/@cloudflare/vite-plugin/package.json",
    JSON.stringify({ name: "@cloudflare/vite-plugin", type: "module", main: "index.js" }),
  );
  writeFile(
    "node_modules/@cloudflare/vite-plugin/index.js",
    "export function cloudflare() { return { name: 'test-cloudflare-plugin' }; }\n",
  );
  writeFile(
    "node_modules/wrangler/package.json",
    JSON.stringify({ name: "wrangler", type: "module", main: "index.js" }),
  );
  writeFile(
    "node_modules/wrangler/index.js",
    `export * from ${JSON.stringify(realWranglerUrl)};\n`,
  );
  writeFile(
    "wrangler.jsonc",
    '{"name":"test-worker","main":"vinext/server/app-router-entry","assets":{"directory":"dist/client"},"version_metadata":{"binding":"CF_VERSION_METADATA"}}\n',
  );
  writeFile(
    "vite.config.ts",
    [
      'import { defineConfig } from "vite";',
      'import { cloudflare } from "@cloudflare/vite-plugin";',
      'import { workersCacheCdnAdapter } from "../packages/cloudflare/src/cache/workers-cache-cdn-adapter";',
      'import vinext from "../packages/vinext/src/index";',
      "",
      "export default defineConfig({",
      "  plugins: [vinext({ cache: { cdn: { adapter: workersCacheCdnAdapter().adapter } } }), cloudflare()],",
      "});",
      "",
    ].join("\n"),
  );
  writeFile("dist/server/BUILD_ID", "build-a\n");
  writeFile("dist/server/index.js", "export default {};\n");
}

/**
 * A static export as `vinext init` now writes it: vinext alone in the Vite
 * config, and a Cloudflare config with static assets and no Worker entry.
 */
function writeStaticExportProject(deploymentTool: "wrangler" | "cf"): void {
  writeFile("package.json", JSON.stringify({ name: "static-export-app", type: "module" }));
  writeFile("app/page.tsx", "export default function Page() { return <div>home</div>; }\n");
  writeFile("next.config.mjs", 'export default { output: "export" };\n');
  writeFile(
    "vite.config.ts",
    'import vinext from "../packages/vinext/src/index";\n\nexport default { plugins: [vinext()] };\n',
  );
  if (deploymentTool === "cf") {
    writeFile(
      "cloudflare.config.ts",
      'export default { worker: { name: "static-export-app", compatibilityDate: "2026-01-01", assets: { notFoundHandling: "404-page" } } };\n',
    );
    writeFile(
      "node_modules/cf/package.json",
      JSON.stringify({ name: "cf", bin: { cf: "bin/cf" } }),
    );
    writeFile("node_modules/cf/bin/cf", "#!/usr/bin/env node\n");
    return;
  }
  writeFile(
    "node_modules/wrangler/package.json",
    JSON.stringify({ name: "wrangler", type: "module", main: "index.js" }),
  );
  writeFile(
    "node_modules/wrangler/index.js",
    `export * from ${JSON.stringify(realWranglerUrl)};\n`,
  );
  writeFile(
    "wrangler.jsonc",
    '{"name":"static-export-app","compatibility_date":"2026-01-01","assets":{"directory":"dist/client","not_found_handling":"404-page"}}\n',
  );
}

describe("deploy prerender config wiring", () => {
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(process.cwd(), ".tmp-vinext-deploy-prerender-"));
    runPrerenderMock.mockClear();
    emitPrerenderPathManifestMock.mockClear();
    discoverPrerenderPathManifestMock.mockClear();
    resolveTPRRoutesMock.mockClear();
    resolveVersionAnnotationsMock.mockClear();
    vi.mocked(execFileSync).mockClear();
    vi.mocked(spawn).mockClear();
    vi.mocked(spawnSync).mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("rejects a missing CDN version binding before uploading", async () => {
    writeApiOnlyProject();
    writeFile(
      "wrangler.jsonc",
      '{"name":"test-worker","main":"vinext/server/app-router-entry","assets":{"directory":"dist/client"}}\n',
    );
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await expect(deploy({ root: tmpDir, skipBuild: true, warmCdnCache: true })).rejects.toThrow(
      "does not declare version_metadata",
    );
    expect(execFileSync).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("requires the cf CLI when a typed Cloudflare config selects Build Output", async () => {
    writeProject("false");
    writeFile("cloudflare.config.ts", "export default {};\n");
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await expect(deploy({ root: tmpDir, dryRun: true })).rejects.toThrow(
      "Missing deployment dependencies: cf",
    );
  });

  it("accepts a typed Cloudflare app without a Wrangler config", async () => {
    writeProject("false");
    fs.rmSync(path.join(tmpDir, "wrangler.jsonc"));
    writeCfBuildOutputScaffolding();
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await expect(deploy({ root: tmpDir, dryRun: true })).resolves.toBeUndefined();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects production-only options for a Preview", async () => {
    writeProject(undefined, "{ cdn: workersCacheCdnAdapter() }");
    writeCfBuildOutputScaffolding();
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await expect(
      deploy({
        root: tmpDir,
        skipBuild: true,
        target: { type: "preview", name: "pr-123" },
        preview: true,
        warmCdnCache: true,
        experimentalTPR: true,
        warmCdnCertify: true,
        warmCdnTarget: "not-an-origin",
        warmCdnHeaders: [["X-Key", "value"]],
        warmCdnPromote: false,
      }),
    ).rejects.toThrow(
      "Worker Preview deployments do not support: preview, warmCdnCache, warmCdnTarget, warmCdnHeaders, warmCdnCertify, warmCdnPromote, experimentalTPR.",
    );
    expect(resolveTPRRoutesMock).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("deploys prebuilt Preview output without loading config or prerendering", async () => {
    writeProject("true", "{ cdn: workersCacheCdnAdapter() }");
    // Loading this config would fail, so the prebuilt path must not evaluate it.
    fs.appendFileSync(
      path.join(tmpDir, "vite.config.ts"),
      'throw new Error("config was loaded");\n',
    );
    writeCfBuildOutputScaffolding();
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir, skipBuild: true, target: { type: "preview", name: "pr-123" } });

    expect(runPrerenderMock).not.toHaveBeenCalled();
    expect(resolveTPRRoutesMock).not.toHaveBeenCalled();
    expect(discoverPrerenderPathManifestMock).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(spawn).mock.calls[0]?.[1]).toEqual([
      expect.stringContaining(path.join("cf", "bin", "cf")),
      "previews",
      "deploy",
      "--preview-name",
      "pr-123",
      "--prebuilt",
      "--mode",
      "production",
    ]);
  });

  it("does not recommend production warming for a Preview", async () => {
    writeProject("true");
    writeCfBuildOutputScaffolding();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { deploy } = await import("../packages/cloudflare/src/deploy.js");
      // The warning precedes the build, which this minimal fixture cannot complete.
      await deploy({ root: tmpDir, target: { type: "preview" } }).catch(() => {});

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("Preview deployments render these routes on request."),
      );
      expect(warn.mock.calls.flat().join("\n")).not.toContain("--warm-cache");
      expect(runPrerenderMock).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    [undefined, "production"],
    ["staging", "staging"],
  ])(
    "propagates Preview context through config loading and Build Output (env: %s)",
    async (env, mode) => {
      writePreviewBuildProject();
      vi.stubEnv("CLOUDFLARE_PREVIEW_BUILD", "false");
      vi.stubEnv("CLOUDFLARE_ENV", "other");
      const { deploy } = await import("../packages/cloudflare/src/deploy.js");

      await deploy({ root: tmpDir, env, target: { type: "preview", name: "pr-123" } });

      const contexts = fs
        .readFileSync(path.join(tmpDir, "contexts.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(contexts.filter(({ phase }) => phase === "vite").length).toBeGreaterThanOrEqual(2);
      expect(contexts).toEqual(
        expect.arrayContaining([
          { phase: "cloudflare", mode, isPreview: true },
          { phase: "build", mode, isPreview: true, cloudflareEnv: "other" },
        ]),
      );
      expect(contexts.every((context) => context.mode === mode && context.isPreview === true)).toBe(
        true,
      );
      expect(
        JSON.parse(
          fs.readFileSync(path.join(resolveBuildOutputDir(tmpDir), "config.json"), "utf8"),
        ),
      ).toMatchObject({ buildContext: { mode, isPreview: true } });
      expect(process.env.CLOUDFLARE_PREVIEW_BUILD).toBe("false");
      expect(process.env.CLOUDFLARE_ENV).toBe("other");
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(vi.mocked(spawn).mock.calls[0]?.[1]).toEqual([
        expect.any(String),
        "previews",
        "deploy",
        "--preview-name",
        "pr-123",
        "--prebuilt",
        "--mode",
        mode,
      ]);
    },
  );

  it.each(["config", "build"] as const)(
    "restores Preview context after a %s failure",
    async (failure) => {
      writePreviewBuildProject(failure);
      vi.stubEnv("CLOUDFLARE_PREVIEW_BUILD", undefined);
      vi.stubEnv("CLOUDFLARE_ENV", undefined);
      const { deploy } = await import("../packages/cloudflare/src/deploy.js");

      await expect(deploy({ root: tmpDir, target: { type: "preview" } })).rejects.toThrow(
        `Preview ${failure} failed`,
      );
      expect(process.env.CLOUDFLARE_PREVIEW_BUILD).toBeUndefined();
      expect(process.env.CLOUDFLARE_ENV).toBeUndefined();
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it.each(["true", '{ routes: "*" }'])(
    "ignores runtime prerender config during Cloudflare deploy: %s",
    async (prerenderConfig) => {
      writeProject(prerenderConfig);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { deploy } = await import("../packages/cloudflare/src/deploy.js");

      await deploy({ root: tmpDir, skipBuild: true });

      expect(runPrerenderMock).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          "vinext prerender config is ignored by Cloudflare deploy. Use --warm-cache",
        ),
      );
      warn.mockRestore();
    },
  );

  it("ignores --prerender-all during Worker deploys", async () => {
    writeProject("true");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir, skipBuild: true, prerenderAll: true });

    expect(runPrerenderMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("--prerender-all is ignored by Cloudflare deploy. Use --warm-cache"),
    );
    warn.mockRestore();
  });

  it.each([false, true])(
    "does not discover local prerender paths after building a Worker (prerenderAll: %s)",
    async (prerenderAll) => {
      writeProject(prerenderAll ? undefined : "true");
      const viteUrl = pathToFileURL(createRequire(import.meta.url).resolve("vite")).href;
      writeFile(
        "node_modules/vite/package.json",
        JSON.stringify({ name: "vite", type: "module", main: "index.js" }),
      );
      writeFile(
        "node_modules/vite/index.js",
        `export * from ${JSON.stringify(viteUrl)};
export function createBuilder(config) {
  return {
    config: { root: config.root, build: { outDir: "dist" } },
    async buildApp() { config.__vinextBuildLifecycle.onComplete(); },
  };
}
`,
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const { deploy } = await import("../packages/cloudflare/src/deploy.js");
        await deploy({ root: tmpDir, prerenderAll });

        expect(emitPrerenderPathManifestMock).not.toHaveBeenCalled();
        expect(runPrerenderMock).not.toHaveBeenCalled();
        expect(spawn).toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("reads the build output from the build.outDir the build resolved", async () => {
    writeProject("true");
    writeFile("next.config.mjs", 'export default { output: "export" };\n');
    const viteUrl = pathToFileURL(createRequire(import.meta.url).resolve("vite")).href;
    writeFile(
      "node_modules/vite/package.json",
      JSON.stringify({ name: "vite", type: "module", main: "index.js" }),
    );
    // A plugin's config hook set build.outDir and root, which the config file
    // doesn't show. Vite resolves the outDir against the root.
    writeFile(
      "node_modules/vite/index.js",
      `export * from ${JSON.stringify(viteUrl)};
export function createBuilder(config) {
  return {
    config: { root: config.root + "/site", build: { outDir: "out" } },
    async buildApp() { config.__vinextBuildLifecycle.onComplete(); },
  };
}
`,
    );
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir });

    expect(runPrerenderMock).toHaveBeenCalledWith(
      expect.objectContaining({
        routeRootConfig: expect.objectContaining({ outDir: path.join(tmpDir, "site", "out") }),
      }),
    );
  });

  it.each([
    ['build: { outDir: "out" },', path.join("out")],
    ['root: "site", build: { outDir: "out" },', path.join("site", "out")],
    ['root: "site",', path.join("site", "dist")],
  ])(
    "reads a --skip-build deploy's output from the Vite config's build.outDir (%s)",
    async (config, expected) => {
      writeProject("true");
      writeFile("next.config.mjs", 'export default { output: "export" };\n');
      const viteConfig = path.join(tmpDir, "vite.config.ts");
      fs.writeFileSync(
        viteConfig,
        fs
          .readFileSync(viteConfig, "utf8")
          .replace("export default defineConfig({", `export default defineConfig({\n  ${config}`),
      );
      const { deploy } = await import("../packages/cloudflare/src/deploy.js");

      await deploy({ root: tmpDir, skipBuild: true });

      // A relative outDir is relative to the config's root, as in Vite.
      expect(runPrerenderMock).toHaveBeenCalledWith(
        expect.objectContaining({
          routeRootConfig: expect.objectContaining({ outDir: path.join(tmpDir, expected) }),
        }),
      );
    },
  );

  it("loads Vite config even when the prerender-all flag already decides prerendering", async () => {
    writeProject("true");
    fs.appendFileSync(
      path.join(tmpDir, "vite.config.ts"),
      '\nthrow new Error("vite config loaded");\n',
    );
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await expect(deploy({ root: tmpDir, skipBuild: true, prerenderAll: true })).rejects.toThrow(
      "vite config loaded",
    );
  });

  it("loads disk config and its callbacks with NODE_ENV=production when it is unset", async () => {
    vi.stubEnv("NODE_ENV", undefined);
    writeProject("true");
    writeFile(
      "next.config.mjs",
      [
        "const loadNodeEnv = String(process.env.NODE_ENV);",
        "export default {",
        '  output: "export",',
        "  generateBuildId: () => `${loadNodeEnv}:${process.env.NODE_ENV}`,",
        "};",
        "",
      ].join("\n"),
    );
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir, skipBuild: true });

    expect(runPrerenderMock).toHaveBeenCalledWith(
      expect.objectContaining({
        nextConfig: expect.objectContaining({ buildId: "production:production" }),
      }),
    );
  });

  it("loads Vite config even when disk config already enables static export", async () => {
    writeProject("true");
    writeFile("next.config.mjs", 'export default { output: "export" };\n');
    fs.appendFileSync(
      path.join(tmpDir, "vite.config.ts"),
      '\nthrow new Error("vite config loaded");\n',
    );
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await expect(deploy({ root: tmpDir, skipBuild: true })).rejects.toThrow("vite config loaded");
  });

  it.each([
    ["TPR despite an ignored prerender setting", "true", false],
    ["explicit cache warming without analytics", undefined, true],
    ["staged warming with configured prerendering", "true", true],
  ])("keeps %s when TPR is also enabled", async (_, prerender, warmCdn) => {
    writeProject(prerender, '{ data: kvDataAdapter({ binding: "MY_KV" }) }');
    writeFile(
      "wrangler.jsonc",
      '{"name":"test-worker","main":"vinext/server/app-router-entry","assets":{"directory":"dist/client"}}\n',
    );
    writeFile(
      "node_modules/wrangler/package.json",
      JSON.stringify({ name: "wrangler", type: "module", main: "index.js" }),
    );
    writeFile(
      "node_modules/wrangler/index.js",
      `export * from ${JSON.stringify(realWranglerUrl)};\n`,
    );
    writeFile("dist/server/BUILD_ID", "build-a\n");
    writeFile("dist/server/RSC_BUILD_ID", "build-a\n");
    writeFile("dist/server/index.js", "export default {};\n");
    const fetchMock = vi.fn(
      async () =>
        new Response("<html>About</html>", {
          headers: {
            "Content-Type": "text/html",
            "X-Vinext-Build-Id": "build-a",
            "X-Vinext-Cache": "MISS",
          },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    writeFile(
      "count-config-load.js",
      [
        'import fs from "node:fs";',
        'const countPath = new URL("./config-load-count.txt", import.meta.url);',
        'const count = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, "utf8")) : 0;',
        "fs.writeFileSync(countPath, String(count + 1));",
        "",
      ].join("\n"),
    );
    const viteConfigPath = path.join(tmpDir, "vite.config.ts");
    fs.writeFileSync(
      viteConfigPath,
      `import "./count-config-load.js";\n${fs.readFileSync(viteConfigPath, "utf8")}`,
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");
    resolveTPRRoutesMock.mockResolvedValueOnce({
      routes: prerender ? [{ path: "/missing", requests: 10 }] : [],
      targetUrl: "https://vinext.dev",
    });

    await deploy({
      root: tmpDir,
      skipBuild: true,
      experimentalTPR: true,
      warmCdnCache: warmCdn,
      warmCdnPromotionDelay: 0,
      warmCdnReadinessProbeDelay: 0,
      warmCdnReadinessProbes: 1,
    });

    expect(fs.readFileSync(path.join(tmpDir, "config-load-count.txt"), "utf8")).toBe("1");
    expect(runPrerenderMock).not.toHaveBeenCalled();
    expect(resolveTPRRoutesMock).toHaveBeenCalledOnce();
    if (prerender) {
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("vinext prerender config is ignored by Cloudflare deploy"),
      );
    } else {
      expect(warn).not.toHaveBeenCalled();
    }
    warn.mockRestore();
    expect(fs.existsSync(path.join(tmpDir, "dist/server/vinext-prerender-paths.json"))).toBe(false);
    expect(discoverPrerenderPathManifestMock).toHaveBeenCalledOnce();
    expect(discoverPrerenderPathManifestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        candidatePaths: prerender ? ["/missing"] : [],
        requestRouting: "uncached-stage",
        pathDiscoveryTarget: expect.objectContaining({ baseUrl: "https://vinext.dev" }),
      }),
    );
    if (warmCdn) expect(fetchMock).toHaveBeenCalled();
    expect(
      vi.mocked(spawn).mock.calls.some(([, args]) => {
        const wranglerArgs = args as string[];
        return wranglerArgs.includes("kv") && wranglerArgs.includes("bulk");
      }),
    ).toBe(false);
    expect(
      vi.mocked(execFileSync).mock.calls.some(([, args]) => {
        const wranglerArgs = args as string[];
        return wranglerArgs.includes("versions") && wranglerArgs.includes("upload");
      }),
    ).toBe(true);
  });

  it.each([
    { warmCdnTarget: undefined, certify: false, promote: false },
    { warmCdnTarget: "https://override.example.com/", certify: false, promote: false },
    { warmCdnTarget: undefined, certify: true, promote: false },
    { warmCdnTarget: undefined, certify: true, promote: true },
  ])(
    "uses inferred targets and rejects empty certified TPR plans (target: $warmCdnTarget, certify: $certify, promote: $promote)",
    async ({ warmCdnTarget, certify, promote }) => {
      writeProject(undefined, '{ data: kvDataAdapter({ binding: "MY_KV" }) }');
      writeFile(
        "node_modules/wrangler/package.json",
        JSON.stringify({ name: "wrangler", type: "module", main: "index.js" }),
      );
      writeFile(
        "node_modules/wrangler/index.js",
        `export * from ${JSON.stringify(realWranglerUrl)};\n`,
      );
      writeFile("dist/server/BUILD_ID", "build-a\n");
      writeFile("dist/server/RSC_BUILD_ID", "build-a\n");
      writeFile("dist/server/index.js", "export default {};\n");
      resolveTPRRoutesMock.mockResolvedValueOnce({
        metadataCandidates: [{ path: "/api/opengraph-image", requests: 5 }],
        routes: [{ path: "/missing", requests: 10 }],
        targetUrl: "https://vinext.dev",
      });
      const { deploy } = await import("../packages/cloudflare/src/deploy.js");

      const result = deploy({
        root: tmpDir,
        skipBuild: true,
        experimentalTPR: true,
        warmCdnPromote: promote,
        warmCdnCertify: certify,
        warmCdnTarget,
      });
      if (certify) {
        await expect(result).rejects.toThrow("no cache entries were certified");
        expect(spawn).not.toHaveBeenCalled();
        expect(
          vi
            .mocked(execFileSync)
            .mock.calls.some(([, args]) =>
              (args as string[]).includes("22222222-2222-4222-8222-222222222222@100%"),
            ),
        ).toBe(false);
      } else {
        await expect(result).resolves.toBeUndefined();
      }

      expect(
        vi
          .mocked(execFileSync)
          .mock.calls.some(([, args]) => (args as string[]).includes("upload")),
      ).toBe(true);
      expect(discoverPrerenderPathManifestMock).toHaveBeenCalledWith(
        expect.objectContaining({
          candidatePathsOnly: true,
          pathDiscoveryTarget: expect.objectContaining({
            baseUrl: warmCdnTarget ? new URL(warmCdnTarget).origin : "https://vinext.dev",
          }),
        }),
      );
      expect(resolveTPRRoutesMock).toHaveBeenCalledWith(
        expect.objectContaining({
          hostname: warmCdnTarget ? new URL(warmCdnTarget).hostname : undefined,
        }),
      );
    },
  );

  it("uses a normal deploy when TPR has no cache warmup identity", async () => {
    writeProject(undefined);
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir, skipBuild: true, experimentalTPR: true });

    expect(resolveTPRRoutesMock).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalled();
    expect(vi.mocked(spawn).mock.calls.at(-1)?.[1]).toEqual([
      expect.stringContaining("wrangler"),
      "deploy",
    ]);
  });

  it("rejects explicit annotations before a TPR fallback runs an older wrangler deploy", async () => {
    writeProject(undefined);
    writeFile(
      "node_modules/wrangler/package.json",
      JSON.stringify({ name: "wrangler", version: "4.65.0", type: "module", main: "index.js" }),
    );
    writeFile(
      "node_modules/wrangler/index.js",
      `export * from ${JSON.stringify(realWranglerUrl)};\n`,
    );
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await expect(
      deploy({ root: tmpDir, skipBuild: true, experimentalTPR: true, tag: "v2" }),
    ).rejects.toThrow("--message and --tag require Wrangler 4.66.0 or newer (found 4.65.0).");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not silently deploy when certified TPR has no traffic", async () => {
    writeProject(undefined, '{ data: kvDataAdapter({ binding: "MY_KV" }) }');
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await expect(
      deploy({
        root: tmpDir,
        skipBuild: true,
        experimentalTPR: true,
        warmCdnCertify: true,
      }),
    ).rejects.toThrow("Cannot certify traffic-aware warming because pre-warming was skipped.");
    expect(execFileSync).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("tells legacy imperative cache users to migrate for TPR warming", async () => {
    writeProject(undefined);
    writeFile(
      "worker/index.ts",
      'import { setDataCacheHandler } from "vinext/shims/cache";\nsetDataCacheHandler(handler);\n',
    );
    writeFile(
      "wrangler.jsonc",
      JSON.stringify({
        name: "test-worker",
        main: "worker/index.ts",
        kv_namespaces: [{ binding: "VINEXT_KV_CACHE", id: "namespace-id" }],
      }),
    );
    const log = vi.spyOn(console, "log");
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir, skipBuild: true, experimentalTPR: true });

    expect(log).toHaveBeenCalledWith(
      "  TPR: Skipping pre-warm (legacy imperative cache handlers must migrate to declarative vinext({ cache }) for standard warming)",
    );
    log.mockRestore();
  });

  it.each(["wrangler", "cf"])(
    "filters TPR traffic against the deployed %s assets directory and basePath",
    async (deploymentTool) => {
      writeProject(undefined, '{ data: kvDataAdapter({ binding: "MY_KV" }) }');
      if (deploymentTool === "cf") writeCfBuildOutputScaffolding();
      const viteConfigPath = path.join(tmpDir, "vite.config.ts");
      fs.writeFileSync(
        viteConfigPath,
        fs
          .readFileSync(viteConfigPath, "utf8")
          .replace(
            "vinext({ cache:",
            'vinext({ clientOutDir: "build/client", nextConfig: { basePath: "/docs" }, cache:',
          ),
      );
      const { deploy } = await import("../packages/cloudflare/src/deploy.js");

      await deploy({ root: tmpDir, skipBuild: true, experimentalTPR: true });

      expect(resolveTPRRoutesMock).toHaveBeenCalledWith(
        expect.objectContaining({
          assetsDir: path.join(
            tmpDir,
            deploymentTool === "cf"
              ? ".cloudflare/output/v0/workers/default/assets"
              : "build/client",
          ),
          basePath: "/docs",
        }),
      );
    },
  );

  it("uses a normal deploy when a TPR warmup cannot be staged safely", async () => {
    writeProject(undefined, '{ data: kvDataAdapter({ binding: "MY_KV" }) }');
    writeFile(
      "node_modules/wrangler/package.json",
      JSON.stringify({ name: "wrangler", type: "module", main: "index.js" }),
    );
    writeFile(
      "node_modules/wrangler/index.js",
      `export * from ${JSON.stringify(realWranglerUrl)};\n`,
    );
    resolveTPRRoutesMock.mockResolvedValueOnce({ routes: [{ path: "/hot", requests: 10 }] });
    vi.mocked(execFileSync).mockImplementationOnce(() =>
      JSON.stringify({
        versions: [
          { version_id: "11111111-1111-4111-8111-111111111111", percentage: 50 },
          { version_id: "22222222-2222-4222-8222-222222222222", percentage: 50 },
        ],
      }),
    );
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir, skipBuild: true, experimentalTPR: true });

    expect(resolveTPRRoutesMock).toHaveBeenCalledOnce();
    expect(
      vi.mocked(execFileSync).mock.calls.some(([, args]) => (args as string[]).includes("upload")),
    ).toBe(false);
    expect(vi.mocked(spawn).mock.calls.at(-1)?.[1]).toEqual([
      expect.stringContaining("wrangler"),
      "deploy",
    ]);
  });

  it.each([
    { promote: undefined, certify: false },
    { promote: false, certify: false },
    { promote: undefined, certify: true },
  ])(
    "only falls back after TPR failure without certification (promote: $promote, certify: $certify)",
    async ({ promote, certify }) => {
      writeProject(undefined, '{ data: kvDataAdapter({ binding: "MY_KV" }) }');
      writeFile(
        "node_modules/wrangler/package.json",
        JSON.stringify({ name: "wrangler", type: "module", main: "index.js" }),
      );
      writeFile(
        "node_modules/wrangler/index.js",
        `export * from ${JSON.stringify(realWranglerUrl)};\n`,
      );
      resolveTPRRoutesMock.mockResolvedValueOnce({ routes: [{ path: "/hot", requests: 10 }] });
      vi.mocked(execFileSync)
        .mockImplementationOnce(() =>
          JSON.stringify({
            versions: [{ version_id: "11111111-1111-4111-8111-111111111111", percentage: 100 }],
          }),
        )
        .mockImplementationOnce(() => {
          throw new Error("warm upload failed");
        });
      const log = vi.spyOn(console, "log");
      const { deploy } = await import("../packages/cloudflare/src/deploy.js");

      const result = deploy({
        root: tmpDir,
        skipBuild: true,
        experimentalTPR: true,
        warmCdnPromote: promote,
        warmCdnCertify: certify,
      });
      if (certify) {
        await expect(result).rejects.toThrow("warm upload failed");
        expect(spawn).not.toHaveBeenCalled();
        return;
      }
      await expect(result).resolves.toBeUndefined();

      expect(log).toHaveBeenCalledWith(
        "  TPR: Skipping pre-warm (warm upload failed). Continuing with deploy.",
      );
      if (promote === false) {
        expect(
          vi
            .mocked(execFileSync)
            .mock.calls.filter(([, args]) => (args as string[]).includes("upload")),
        ).toHaveLength(2);
        expect(spawn).not.toHaveBeenCalled();
      } else {
        expect(vi.mocked(spawn).mock.calls.at(-1)?.[1]).toEqual([
          expect.stringContaining("wrangler"),
          "deploy",
        ]);
      }
      log.mockRestore();
    },
  );

  it("does not hide a post-stage TPR failure when promotion is disabled", async () => {
    writeProject(undefined, '{ data: kvDataAdapter({ binding: "MY_KV" }) }');
    writeFile(
      "node_modules/wrangler/package.json",
      JSON.stringify({ name: "wrangler", type: "module", main: "index.js" }),
    );
    writeFile(
      "node_modules/wrangler/index.js",
      `export * from ${JSON.stringify(realWranglerUrl)};\n`,
    );
    writeFile("dist/server/BUILD_ID", "build-a\n");
    writeFile("dist/server/RSC_BUILD_ID", "build-a\n");
    writeFile("dist/server/index.js", "export default {};\n");
    writeFile(
      "app/[slug]/page.tsx",
      "export const revalidate = 60; export default function Page() { return null; }\n",
    );
    resolveTPRRoutesMock.mockResolvedValueOnce({ routes: [{ path: "/hot", requests: 10 }] });
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await expect(
      deploy({
        root: tmpDir,
        skipBuild: true,
        experimentalTPR: true,
        warmCdnPromote: false,
      }),
    ).rejects.toThrow("Cannot discover warmup paths from the staged Worker");

    expect(
      vi
        .mocked(execFileSync)
        .mock.calls.some(([, args]) =>
          (args as string[]).includes("22222222-2222-4222-8222-222222222222@0%"),
        ),
    ).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([undefined, true])(
    "runs static export during deploy (prerenderAll: %s)",
    async (prerenderAll) => {
      writeProjectWithInlineNextConfig('{ output: "export" }');
      const { deploy } = await import("../packages/cloudflare/src/deploy.js");

      await deploy({ root: tmpDir, skipBuild: true, prerenderAll });

      expect(runPrerenderMock).toHaveBeenCalledWith(
        expect.objectContaining({
          root: tmpDir,
          concurrency: undefined,
          nextConfig: expect.objectContaining({ output: "export" }),
        }),
      );
    },
  );

  it.each(["wrangler", "cf"])(
    "packages local prerender output in the deployed %s assets directory",
    async (deploymentTool) => {
      writeProject("true", "{ cdn: staticAssetsAdapter() }");
      if (deploymentTool === "cf") writeCfBuildOutputScaffolding();
      const assetsDirectory =
        deploymentTool === "cf" ? ".cloudflare/output/v0/workers/default/assets" : "build/client";
      const viteConfigPath = path.join(tmpDir, "vite.config.ts");
      fs.writeFileSync(
        viteConfigPath,
        fs
          .readFileSync(viteConfigPath, "utf8")
          .replace("vinext({ prerender:", 'vinext({ clientOutDir: "build/client", prerender:'),
      );
      runPrerenderMock.mockImplementationOnce(async () => {
        writeFile(
          "dist/server/vinext-prerender.json",
          JSON.stringify({
            buildId: "build-1",
            routes: [{ route: "/", status: "rendered", revalidate: false, router: "app" }],
          }),
        );
        writeFile("dist/server/prerendered-routes/index.html", "<html>Home</html>");
        writeFile("dist/server/prerendered-routes/index.rsc", "flight");
        return { routes: [] };
      });
      const { deploy } = await import("../packages/cloudflare/src/deploy.js");

      await deploy({ root: tmpDir, skipBuild: true });

      expect(runPrerenderMock).toHaveBeenCalledWith(
        expect.objectContaining({
          root: tmpDir,
          nextConfig: expect.not.objectContaining({ output: "export" }),
        }),
      );
      expect(
        fs.existsSync(path.join(tmpDir, assetsDirectory, "_vinext/static-cache/index.json")),
      ).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, "dist/client/_vinext/static-cache/index.json"))).toBe(
        false,
      );
    },
  );

  it("passes deploy prerender concurrency through static export", async () => {
    writeProjectWithInlineNextConfig('{ output: "export" }');
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir, skipBuild: true, prerenderConcurrency: 3 });

    expect(runPrerenderMock).toHaveBeenCalledWith(
      expect.objectContaining({ root: tmpDir, concurrency: 3 }),
    );
  });

  it("does not prerender Worker routes despite config-owned concurrency", async () => {
    writeProject('{ routes: "*", concurrency: 3 }');
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir, skipBuild: true });

    expect(runPrerenderMock).not.toHaveBeenCalled();
  });

  it("keeps config-owned concurrency for static export", async () => {
    writeProject('{ routes: "*", concurrency: 3 }');
    writeFile("next.config.mjs", 'export default { output: "export" };\n');
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir, skipBuild: true });

    expect(runPrerenderMock).toHaveBeenCalledWith(
      expect.objectContaining({ root: tmpDir, concurrency: 3 }),
    );
  });

  it("deploys a static export without cloudflare() as Wrangler static assets", async () => {
    writeStaticExportProject("wrangler");
    // Left by an earlier Worker build; --config keeps Wrangler off it.
    writeFile(".wrangler/deploy/config.json", '{"configPath":"../../dist/server/wrangler.json"}');
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir, skipBuild: true });

    expect(runPrerenderMock).toHaveBeenCalledWith(
      expect.objectContaining({
        root: tmpDir,
        nextConfig: expect.objectContaining({ output: "export" }),
      }),
    );
    expect(emitPrerenderPathManifestMock).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(spawn).mock.calls[0]?.[1]).toEqual([
      expect.stringContaining("wrangler"),
      "deploy",
      "--config",
      fs.realpathSync(path.join(tmpDir, "wrangler.jsonc")),
      "--assets",
      path.join("dist", "client"),
    ]);
  });

  it("uploads a static export from a custom build output directory with Wrangler", async () => {
    writeStaticExportProject("wrangler");
    writeFile(
      "vite.config.ts",
      'import vinext from "../packages/vinext/src/index";\n\nexport default { plugins: [vinext()], build: { outDir: "build" } };\n',
    );
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir, skipBuild: true });

    // The config still says dist/client; --assets points Wrangler at the export.
    expect(vi.mocked(spawn).mock.calls[0]?.[1]).toEqual([
      expect.stringContaining("wrangler"),
      "deploy",
      "--config",
      fs.realpathSync(path.join(tmpDir, "wrangler.jsonc")),
      "--assets",
      path.join("build", "client"),
    ]);
  });

  // As in Vite, a relative client outDir is relative to the config's root.
  it.each([
    ['root: "site", plugins: [vinext({ clientOutDir: "assets" })]', path.join("site", "assets")],
    ['plugins: [vinext()], environments: { client: { build: { outDir: "static" } } }', "static"],
    [
      'root: "site", plugins: [vinext()], environments: { client: { build: { outDir: "static" } } }',
      path.join("site", "static"),
    ],
  ])(
    "exports a --skip-build static export into and uploads the client outDir of { %s }",
    async (config, expected) => {
      writeStaticExportProject("wrangler");
      writeFile(
        "vite.config.ts",
        `import vinext from "../packages/vinext/src/index";\n\nexport default { ${config} };\n`,
      );
      const { deploy } = await import("../packages/cloudflare/src/deploy.js");

      await deploy({ root: tmpDir, skipBuild: true });

      expect(runPrerenderMock).toHaveBeenCalledWith(
        expect.objectContaining({
          routeRootConfig: expect.objectContaining({ clientOutDir: path.join(tmpDir, expected) }),
        }),
      );
      expect(vi.mocked(spawn).mock.calls[0]?.[1]).toEqual([
        expect.stringContaining("wrangler"),
        "deploy",
        "--config",
        fs.realpathSync(path.join(tmpDir, "wrangler.jsonc")),
        "--assets",
        expected,
      ]);
    },
  );

  // The whole client outDir is uploaded as public assets. A build rejects
  // these as it resolves its config; --skip-build checks them before the
  // export writes there or anything is uploaded.
  it.each([
    [".", "contains the project root"],
    ["app", 'overlaps the app directory "app"'],
    ["public/static", 'overlaps the public directory "public"'],
  ])(
    "rejects a --skip-build static export whose client outDir is %s",
    async (clientOutDir, message) => {
      writeStaticExportProject("wrangler");
      writeFile("public/robots.txt", "User-agent: *\n");
      // Left by an earlier build with a safe config.
      writeFile("dist/client/index.html", "<html></html>\n");
      writeFile(
        "vite.config.ts",
        `import vinext from "../packages/vinext/src/index";\n\nexport default { plugins: [vinext({ clientOutDir: ${JSON.stringify(clientOutDir)} })] };\n`,
      );
      const { deploy } = await import("../packages/cloudflare/src/deploy.js");

      await expect(deploy({ root: tmpDir, skipBuild: true })).rejects.toThrow(
        `The client output directory "${clientOutDir}" ${message}`,
      );
      expect(runPrerenderMock).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  // vinext resolves appDir and clientOutDir against the Vite root, not the
  // project root deploy runs in.
  it("rejects a --skip-build static export whose client outDir is its app directory under a custom Vite root", async () => {
    writeStaticExportProject("wrangler");
    writeFile(
      "vite.config.ts",
      'import vinext from "../packages/vinext/src/index";\n\nexport default { root: "site", plugins: [vinext({ appDir: "..", clientOutDir: "../app" })] };\n',
    );
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await expect(deploy({ root: tmpDir, skipBuild: true })).rejects.toThrow(
      'The client output directory "app" overlaps the app directory "app"',
    );
    expect(runPrerenderMock).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  // Without cloudflare(), vinext's build writes no .assetsignore, so deploy
  // keeps Vite's manifests out of the upload itself.
  it.each(["wrangler", "cf"] as const)(
    "keeps .vite out of a static export's %s upload",
    async (deploymentTool) => {
      writeStaticExportProject(deploymentTool);
      const { deploy } = await import("../packages/cloudflare/src/deploy.js");

      await deploy({ root: tmpDir, skipBuild: true });

      expect(spawn).toHaveBeenCalledTimes(1);
      const ignored = fs
        .readFileSync(path.join(tmpDir, "dist/client/.assetsignore"), "utf8")
        .split("\n");
      expect(ignored).toContain(".vite");
    },
  );

  it("exports a static export into and uploads the client outDir its build resolved", async () => {
    writeStaticExportProject("wrangler");
    const viteUrl = pathToFileURL(createRequire(import.meta.url).resolve("vite")).href;
    writeFile(
      "node_modules/vite/package.json",
      JSON.stringify({ name: "vite", type: "module", main: "index.js" }),
    );
    // A plugin moved the client environment, which the config file doesn't
    // show. Vite resolves its outDir against the resolved root.
    writeFile(
      "node_modules/vite/index.js",
      `export * from ${JSON.stringify(viteUrl)};
export function createBuilder(config) {
  return {
    config: { root: config.root + "/site", build: { outDir: "dist" } },
    environments: { client: { config: { build: { outDir: "assets" } } } },
    async buildApp() { config.__vinextBuildLifecycle.onComplete(); },
  };
}
`,
    );
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir });

    expect(runPrerenderMock).toHaveBeenCalledWith(
      expect.objectContaining({
        routeRootConfig: expect.objectContaining({
          outDir: path.join(tmpDir, "site", "dist"),
          clientOutDir: path.join(tmpDir, "site", "assets"),
        }),
      }),
    );
    expect(vi.mocked(spawn).mock.calls.at(-1)?.[1]).toEqual(
      expect.arrayContaining(["--assets", path.join("site", "assets")]),
    );
  });

  it("deploys a static export without cloudflare() as a cf assets-only Worker", async () => {
    writeStaticExportProject("cf");
    // A stale Worker Build Output must not receive the export.
    writeFile(
      ".cloudflare/output/v0/workers/default/worker.config.json",
      JSON.stringify({ name: "static-export-app" }),
    );
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir, skipBuild: true });

    expect(runPrerenderMock).toHaveBeenCalledWith(
      expect.objectContaining({
        nextConfig: expect.objectContaining({ output: "export" }),
        routeRootConfig: expect.not.objectContaining({
          clientOutDir: expect.stringContaining(".cloudflare"),
        }),
      }),
    );
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(spawn).mock.calls[0]?.[1]).toEqual([
      expect.stringContaining(path.join("cf", "bin", "cf")),
      "deploy",
      path.join("dist", "client"),
      "--mode",
      "production",
    ]);
  });

  it("deploys a static export Preview from its assets", async () => {
    writeStaticExportProject("cf");
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir, skipBuild: true, target: { type: "preview", name: "pr-1" } });

    expect(vi.mocked(spawn).mock.calls[0]?.[1]).toEqual([
      expect.stringContaining(path.join("cf", "bin", "cf")),
      "previews",
      "deploy",
      "--preview-name",
      "pr-1",
      path.join("dist", "client"),
      "--mode",
      "production",
    ]);
  });

  it.each([
    ["a deploy", false],
    // A dry run validates the config the real deploy would reject.
    ["a dry run", true],
  ])(
    "rejects a static export whose Wrangler config still deploys a Worker in %s",
    async (_, dryRun) => {
      writeStaticExportProject("wrangler");
      writeFile(
        "wrangler.jsonc",
        '{"name":"static-export-app","main":"vinext/server/fetch-handler","assets":{"directory":"dist/client"}}\n',
      );
      const { deploy } = await import("../packages/cloudflare/src/deploy.js");

      await expect(deploy({ root: tmpDir, skipBuild: true, dryRun })).rejects.toThrow(
        'wrangler.jsonc sets "main", but a static export deploys as static assets only',
      );
      expect(runPrerenderMock).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  describe("with cf's own config loader", () => {
    // The real cf package, so deploy loads cloudflare.config.ts with the
    // @cloudflare/config it brings, as `cf deploy` does. spawn is mocked.
    const realCfDir = path.dirname(
      fs.realpathSync(
        createRequire(path.resolve("packages/cloudflare/package.json")).resolve("cf/package.json"),
      ),
    );
    const useRealCf = () => {
      fs.rmSync(path.join(tmpDir, "node_modules/cf"), { recursive: true, force: true });
      fs.symlinkSync(realCfDir, path.join(tmpDir, "node_modules/cf"), "dir");
    };

    it("deploys a static export whose cloudflare.config.ts is assets-only", async () => {
      writeStaticExportProject("cf");
      useRealCf();
      const { deploy } = await import("../packages/cloudflare/src/deploy.js");

      await deploy({ root: tmpDir, skipBuild: true });

      expect(runPrerenderMock).toHaveBeenCalled();
      expect(vi.mocked(spawn).mock.calls[0]?.[1]).toEqual([
        expect.stringContaining(path.join("cf", "bin", "cf")),
        "deploy",
        path.join("dist", "client"),
        "--mode",
        "production",
      ]);
    });

    // `cf deploy <directory>` rejects both (cf's deploy/static-assets.ts).
    it.each([
      [
        "a Worker entrypoint",
        'entrypoint: "./worker.ts" }',
        "cloudflare.config.ts sets worker.entrypoint, but a static export deploys as static assets only",
      ],
      [
        "Containers",
        '}, containers: [{ name: "box", image: { dockerfile: "./Dockerfile" } }]',
        "cloudflare.config.ts configures Containers, but a static export deploys as static assets only",
      ],
    ])("rejects a static export whose cloudflare.config.ts has %s", async (_, config, message) => {
      for (const dryRun of [true, false]) {
        writeStaticExportProject("cf");
        useRealCf();
        writeFile(
          "cloudflare.config.ts",
          `export default { worker: { name: "static-export-app", compatibilityDate: "2026-01-01", ${config} };\n`,
        );
        const { deploy } = await import("../packages/cloudflare/src/deploy.js");

        await expect(deploy({ root: tmpDir, skipBuild: true, dryRun })).rejects.toThrow(message);
        expect(runPrerenderMock).not.toHaveBeenCalled();
        expect(spawn).not.toHaveBeenCalled();
      }
    });
  });

  // Wrangler rejects both for an assets-only Worker (validateAssetsArgsAndConfig,
  // resolveAssetOptions), so a dry run reports them before the build.
  it.each([
    ['"binding":"ASSETS"', 'wrangler.jsonc sets "assets.binding"'],
    ['"run_worker_first":true', 'wrangler.jsonc sets "assets.run_worker_first"'],
    ['"run_worker_first":["/api/*"]', 'wrangler.jsonc sets "assets.run_worker_first"'],
  ])(
    "rejects a static export whose Wrangler assets set %s, in a dry run too",
    async (assetsOption, message) => {
      for (const dryRun of [true, false]) {
        writeStaticExportProject("wrangler");
        writeFile(
          "wrangler.jsonc",
          `{"name":"static-export-app","compatibility_date":"2026-01-01","assets":{"directory":"dist/client",${assetsOption}}}\n`,
        );
        const { deploy } = await import("../packages/cloudflare/src/deploy.js");

        await expect(deploy({ root: tmpDir, skipBuild: true, dryRun })).rejects.toThrow(message);
        expect(runPrerenderMock).not.toHaveBeenCalled();
        expect(spawn).not.toHaveBeenCalled();
      }
    },
  );

  it("deploys a static export whose Wrangler assets set run_worker_first: false", async () => {
    writeStaticExportProject("wrangler");
    writeFile(
      "wrangler.jsonc",
      '{"name":"static-export-app","compatibility_date":"2026-01-01","assets":{"directory":"dist/client","run_worker_first":false}}\n',
    );
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await expect(deploy({ root: tmpDir, skipBuild: true, dryRun: true })).resolves.toBeUndefined();
  });

  // A cloudflare() the Vite config composes from another module is missed by
  // the source scan, but not by the loaded plugins: the export keeps its
  // Worker path, which reports the plugin the scan can't see, as before.
  it("doesn't deploy a static export as assets only when its loaded config composes cloudflare()", async () => {
    writeStaticExportProject("wrangler");
    // A stand-in with the plugin name cloudflare() gives its plugins, so the
    // config loads here.
    writeFile(
      "node_modules/@cloudflare/vite-plugin/package.json",
      JSON.stringify({ name: "@cloudflare/vite-plugin", type: "module", main: "index.js" }),
    );
    writeFile(
      "node_modules/@cloudflare/vite-plugin/index.js",
      'export const cloudflare = () => [{ name: "vite-plugin-cloudflare" }];\n',
    );
    writeFile(
      "worker-plugins.ts",
      'import { cloudflare } from "@cloudflare/vite-plugin";\n\nexport const workerPlugins = () => [cloudflare()];\n',
    );
    writeFile(
      "vite.config.ts",
      'import vinext from "../packages/vinext/src/index";\nimport { workerPlugins } from "./worker-plugins";\n\nexport default { plugins: [vinext(), ...workerPlugins()] };\n',
    );
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await expect(deploy({ root: tmpDir, skipBuild: true, dryRun: true })).rejects.toThrow(
      "Missing @cloudflare/vite-plugin",
    );
    expect(runPrerenderMock).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("rejects cache warming for a static export, which has no Worker", async () => {
    writeStaticExportProject("wrangler");
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await expect(
      deploy({ root: tmpDir, skipBuild: true, warmCdnCache: true, dryRun: true }),
    ).rejects.toThrow(
      "A static export deploys as static assets only, with no Worker to warm, so it does not support: --warm-cache.",
    );
  });

  it("warns that a static export still built with cloudflare() deploys a Worker", async () => {
    writeProjectWithInlineNextConfig('{ output: "export" }');
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    try {
      await deploy({ root: tmpDir, skipBuild: true });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("this static export still builds a Worker with cloudflare()"),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("still requires cloudflare() for an app that is not a static export", async () => {
    writeStaticExportProject("wrangler");
    writeFile("next.config.mjs", "export default {};\n");
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await expect(deploy({ root: tmpDir, skipBuild: true, dryRun: true })).rejects.toThrow(
      "Missing @cloudflare/vite-plugin",
    );
  });

  it("resolves function-form inline config inside the selected Cloudflare environment", async () => {
    writeProjectWithInlineNextConfig(
      '() => ({ output: process.env.CLOUDFLARE_ENV === "preview" ? "export" : undefined, generateBuildId: () => process.env.CLOUDFLARE_ENV ?? "missing" })',
    );
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir, skipBuild: true, env: "preview" });

    expect(runPrerenderMock).toHaveBeenCalledWith(
      expect.objectContaining({
        nextConfig: expect.objectContaining({ output: "export", buildId: "preview" }),
      }),
    );
  });

  it.each([undefined, "staging"])("uses Build Output mode %s for dotenv and cf", async (env) => {
    const mode = env ?? "production";
    const envKey = "VINEXT_TEST_CF_BUILD_MODE";
    delete process.env[envKey];
    writeProjectWithInlineNextConfig(
      `{ output: "export", generateBuildId: () => process.env.${envKey} ?? "missing" }`,
    );
    writeCfBuildOutputScaffolding();
    writeFile(".env.production", `${envKey}=production\n`);
    writeFile(".env.staging", `${envKey}=staging\n`);
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    try {
      await deploy({ root: tmpDir, skipBuild: true, env });
      expect(runPrerenderMock).toHaveBeenCalledWith(
        expect.objectContaining({
          nextConfig: expect.objectContaining({ buildId: mode }),
        }),
      );
      expect(spawn).toHaveBeenCalledWith(
        process.execPath,
        [path.join(tmpDir, "node_modules/cf/bin/cf"), "deploy", "--prebuilt", "--mode", mode],
        expect.objectContaining({ cwd: tmpDir }),
      );
    } finally {
      delete process.env[envKey];
    }
  });

  it("records the resolved version message and tag on the cf deploy", async () => {
    writeProjectWithInlineNextConfig(`{ output: "export" }`);
    writeCfBuildOutputScaffolding();
    resolveVersionAnnotationsMock.mockReturnValueOnce({ message: "Fix the header", tag: "abc123" });
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir, skipBuild: true, message: "Fix the header" });

    expect(resolveVersionAnnotationsMock).toHaveBeenCalledWith(
      tmpDir,
      expect.objectContaining({ message: "Fix the header" }),
    );
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      [
        path.join(tmpDir, "node_modules/cf/bin/cf"),
        "deploy",
        "--prebuilt",
        "--mode",
        "production",
        "--message=Fix the header",
        "--tag=abc123",
      ],
      expect.objectContaining({ cwd: tmpDir }),
    );
  });

  it.each([
    { warmCdnCache: false, warmCdnPromote: true },
    { warmCdnCache: false, warmCdnPromote: false },
    { warmCdnCache: true, warmCdnPromote: true },
  ])("never implicitly deploys auxiliary Workers with cf: %j", async (options) => {
    writeApiOnlyProject();
    fs.rmSync(path.join(tmpDir, "wrangler.jsonc"));
    writeCfBuildOutputScaffolding();
    writeFile(
      ".cloudflare/output/v0/workers/default/worker.config.json",
      JSON.stringify({
        name: "test-worker",
        env: { CF_VERSION_METADATA: { type: "version-metadata" } },
      }),
    );
    writeFile(
      ".cloudflare/output/v0/workers/response-store/worker.config.json",
      JSON.stringify({ name: "response-store" }),
    );
    const originalExecute = vi.mocked(spawnSync).getMockImplementation()!;
    // cf writes its log to stderr and only JSON results to stdout.
    vi.mocked(spawnSync).mockImplementation(((_file, args) => {
      const cfArgs = args as string[];
      if (cfArgs.includes("versions") && cfArgs.includes("create")) {
        return {
          status: 0,
          stdout: "",
          stderr:
            "│  Worker Version ID: 22222222-2222-4222-8222-222222222222\n│  Version Preview URL: https://preview.example.workers.dev\n",
        };
      }
      if (cfArgs.includes("list")) {
        return {
          status: 0,
          stdout: JSON.stringify({
            deployments: [
              {
                id: "active-deployment",
                versions: [{ version_id: "11111111-1111-4111-8111-111111111111", percentage: 100 }],
              },
            ],
          }),
          stderr: "",
        };
      }
      return {
        status: 0,
        stdout: "",
        stderr: "Deployed test-worker\n  https://app.example.workers.dev\n",
      };
    }) as typeof spawnSync);
    try {
      const { deploy } = await import("../packages/cloudflare/src/deploy.js");
      await deploy({ root: tmpDir, skipBuild: true, ...options });

      const directDeploy = !options.warmCdnCache && options.warmCdnPromote;
      expect(spawn).toHaveBeenCalledTimes(directDeploy ? 1 : 0);
      if (directDeploy) {
        expect(vi.mocked(spawn).mock.calls[0]?.[1]).toEqual([
          path.join(tmpDir, "node_modules/cf/bin/cf"),
          "deploy",
          "--prebuilt",
          "--mode",
          "production",
        ]);
      }
      expect(
        vi
          .mocked(spawnSync)
          .mock.calls.some(([, args]) =>
            (args as string[] | undefined)?.includes("response-store"),
          ),
      ).toBe(false);
    } finally {
      vi.mocked(spawnSync).mockImplementation(originalExecute);
    }
  });

  it("keeps production dotenv mode for legacy Wrangler environments", async () => {
    const envKey = "VINEXT_TEST_WRANGLER_BUILD_MODE";
    delete process.env[envKey];
    writeProjectWithInlineNextConfig(
      `{ output: "export", generateBuildId: () => process.env.${envKey} ?? "missing" }`,
    );
    writeFile(".env.production", `${envKey}=production\n`);
    writeFile(".env.staging", `${envKey}=staging\n`);
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    try {
      await deploy({ root: tmpDir, skipBuild: true, env: "staging" });
      expect(runPrerenderMock).toHaveBeenCalledWith(
        expect.objectContaining({
          nextConfig: expect.objectContaining({ buildId: "production" }),
        }),
      );
    } finally {
      delete process.env[envKey];
    }
  });

  it("discovers warmup paths during skip-build warm CDN deploys", async () => {
    writeApiOnlyProject();
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir, skipBuild: true, warmCdnCache: true });

    expect(runPrerenderMock).not.toHaveBeenCalled();

    expect(fs.existsSync(path.join(tmpDir, "dist/server/vinext-prerender-paths.json"))).toBe(false);
    expect(discoverPrerenderPathManifestMock).toHaveBeenCalledOnce();
    expect(
      vi.mocked(execFileSync).mock.calls.some(([, args]) => {
        const wranglerArgs = args as string[];
        return wranglerArgs.includes("versions") && wranglerArgs.includes("upload");
      }),
    ).toBe(true);
    expect(
      vi.mocked(execFileSync).mock.calls.some(([, args]) => {
        const wranglerArgs = args as string[];
        return wranglerArgs.includes("versions") && wranglerArgs.includes("deploy");
      }),
    ).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("keeps default discovery retries deadline-bounded and forwards explicit limits", async () => {
    writeApiOnlyProject();
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await deploy({ root: tmpDir, skipBuild: true, warmCdnCache: true });

    expect(discoverPrerenderPathManifestMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pathDiscoveryTarget: expect.objectContaining({ retries: undefined }),
      }),
    );

    discoverPrerenderPathManifestMock.mockClear();
    await deploy({
      root: tmpDir,
      skipBuild: true,
      warmCdnCache: true,
      warmCdnDiscoveryRetries: 7,
    });

    expect(discoverPrerenderPathManifestMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pathDiscoveryTarget: expect.objectContaining({ retries: 7 }),
      }),
    );
  });

  it("rejects no-promote warmup when discovery finds no requests", async () => {
    writeApiOnlyProject();
    const { deploy } = await import("../packages/cloudflare/src/deploy.js");

    await expect(
      deploy({
        root: tmpDir,
        skipBuild: true,
        warmCdnCache: true,
        warmCdnPromote: false,
      }),
    ).rejects.toThrow("no build-discovered requests were found to warm");
    expect(spawn).not.toHaveBeenCalled();
  });
});
