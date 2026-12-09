import { pathToFileURL } from "node:url";
import { describe, it, expect, beforeEach, afterEach, vi } from "vite-plus/test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import Module from "node:module";
import { execFileSync, type ChildProcess, type spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { resolveVersionAnnotations } from "../packages/cloudflare/src/version-annotations.js";
import {
  assertWranglerDeployAnnotations,
  deploy,
  buildCfDeployArgs,
  buildNodeCliInvocation,
  buildWranglerInvocation,
  buildWranglerDeployArgs,
  getZeroPercentStagingTraffic,
  isCfCliInstalled,
  parseDeployArgs,
  projectRequiresRouteCacheabilityProbeManifest,
  resolveCfBin,
  resolvePrerenderOutputDirs,
  resolveDeploymentTool,
  resolveViteBuildMode,
  resolveDeploymentControlPlaneOptions,
  resolveWorkerNameForVersionOverride,
  resolveWranglerBin,
  runCfDeploy,
  runWranglerDeploy,
  validateWranglerEnvName,
  withCloudflareEnv,
  withCloudflarePreviewBuild,
  wranglerSupportsVersionAnnotations,
} from "../packages/cloudflare/src/deploy.js";
import { parsePreviewsDeployArgs } from "../packages/cloudflare/src/previews-deploy.js";
import { resolveWarmCacheRequestHeaders } from "../packages/cloudflare/src/warm-request-headers.js";
import {
  detectPackageManager,
  detectPackageManagerName,
  detectProject,
  findInNodeModules,
  formatCloudflareViteEnvironmentError,
  formatMissingCloudflarePluginError,
  getMissingDeps,
  hasWranglerConfig,
  ensureESModule,
  renameCJSConfigs,
  isPackageResolvable,
} from "../packages/vinext/src/utils/project.js";
import {
  formatMissingCacheAdapterError,
  formatImageOptimizationHint,
  viteConfigHasCacheAdapter,
  viteConfigHasCloudflarePlugin,
  viteConfigHasImageAdapter,
  workerEntryHasCacheHandler,
} from "../packages/cloudflare/src/deploy-config.js";
import {
  generateWranglerConfig,
  generateAppRouterViteConfig,
  generatePagesRouterViteConfig,
} from "../packages/vinext/src/init-cloudflare.js";
import {
  readPagesResponseStageEntrySource,
  readPagesRouterEntrySource,
  readPagesSingleEntrySource,
  readWorkerImageOptimizationSource,
} from "./worker-entry-source.js";
import { scanPublicFileRoutes } from "../packages/vinext/src/utils/public-routes.js";
import { isUnknownRecord } from "../packages/vinext/src/utils/record.js";
import { computeClientRuntimeMetadata } from "../packages/vinext/src/utils/client-runtime-metadata.js";
import { toSlash } from "pathslash";
import {
  buildPagesClientAssetsModule,
  writePagesClientAssetsModuleIfMissing,
} from "../packages/vinext/src/build/pages-client-assets-module.js";
import {
  fetchWorkerFilesystemRoute,
  isServableFilesystemRoute,
} from "../packages/vinext/src/server/pages-request-pipeline.js";
import { publicFileRouteKey } from "../packages/vinext/src/utils/public-file-path.js";
import {
  createStaticAssetRequest,
  finalizeMissingStaticAssetResponse,
  mergeHeaders,
  resolveStaticAssetSignal,
} from "../packages/vinext/src/server/worker-utils.js";
import {
  createStaticFileSignal,
  resolvePublicFileRoute,
} from "../packages/vinext/src/server/request-pipeline.js";
import { domainCandidates, parseWranglerConfig } from "../packages/cloudflare/src/tpr.js";
import {
  parseCdnWarmupDeploymentUrl,
  parseWorkerDeploymentUrl,
} from "../packages/cloudflare/src/worker-deployment-url.js";
import { formatDeployHelp } from "../packages/cloudflare/src/deploy-help.js";

// ─── Test Helpers ────────────────────────────────────────────────────────────

let tmpDir: string;

function createTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-deploy-test-"));
  return dir;
}

function writeFile(dir: string, relativePath: string, content: string): void {
  const fullPath = path.join(dir, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf-8");
}

function mkdir(dir: string, relativePath: string): void {
  fs.mkdirSync(path.join(dir, relativePath), { recursive: true });
}

function writeWranglerPackageForTest(
  dir: string,
  bin: string | Record<string, string> = { wrangler: "bin/wrangler.js" },
) {
  writeFile(dir, "node_modules/wrangler/package.json", JSON.stringify({ name: "wrangler", bin }));
  writeFile(dir, "node_modules/wrangler/bin/wrangler.js", "#!/usr/bin/env node");
}

function writeCfPackageForTest(
  dir: string,
  bin: string | Record<string, string> = { cf: "bin/cf" },
) {
  writeFile(dir, "node_modules/cf/package.json", JSON.stringify({ name: "cf", bin }));
  writeFile(dir, "node_modules/cf/bin/cf", "#!/usr/bin/env node");
}

function expectedWranglerBinForTest(dir: string): string {
  return fs.realpathSync(path.join(dir, "node_modules", "wrangler", "bin", "wrangler.js"));
}

function createMockChildProcess(output = "", code = 0): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  const childStdout = new PassThrough();
  child.stdout = childStdout;
  child.stderr = new PassThrough();
  queueMicrotask(() => {
    if (output) childStdout.write(output);
    child.emit("close", code, null);
  });
  return child;
}

function readVinextPackageExports(): Record<string, unknown> {
  const packageJsonPath = path.resolve("packages/vinext/package.json");
  const parsed: unknown = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8"));
  if (!isUnknownRecord(parsed) || !isUnknownRecord(parsed.exports)) {
    throw new Error("packages/vinext/package.json must define an exports object");
  }
  return parsed.exports;
}

function readCloudflarePackagePeerDependencies(): Record<string, unknown> {
  const packageJsonPath = path.resolve("packages/cloudflare/package.json");
  const parsed: unknown = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8"));
  if (!isUnknownRecord(parsed) || !isUnknownRecord(parsed.peerDependencies)) {
    throw new Error("packages/cloudflare/package.json must define peerDependencies");
  }
  return parsed.peerDependencies;
}

function hasPackageExport(exportsMap: Record<string, unknown>, subpath: string): boolean {
  if (Object.hasOwn(exportsMap, subpath)) return true;

  for (const exportKey of Object.keys(exportsMap)) {
    if (!exportKey.includes("*")) continue;
    const [prefix, suffix] = exportKey.split("*");
    if (prefix === undefined || suffix === undefined) continue;
    if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) return true;
  }

  return false;
}

beforeEach(() => {
  tmpDir = createTmpDir();
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ─── Wrangler deploy args ───────────────────────────────────────────────────

describe("buildWranglerDeployArgs", () => {
  it("uses plain deploy for production by default", () => {
    expect(buildWranglerDeployArgs({})).toEqual({ args: ["deploy"], env: undefined });
  });

  it("maps --preview to wrangler --env preview", () => {
    expect(buildWranglerDeployArgs({ preview: true })).toEqual({
      args: ["deploy", "--env", "preview"],
      env: "preview",
    });
  });

  it("passes through explicit env names", () => {
    expect(buildWranglerDeployArgs({ env: "staging" })).toEqual({
      args: ["deploy", "--env", "staging"],
      env: "staging",
    });
  });

  it("passes through explicit Worker names", () => {
    expect(buildWranglerDeployArgs({ name: "custom-worker", env: "staging" })).toEqual({
      args: ["deploy", "--name", "custom-worker", "--env", "staging"],
      env: "staging",
    });
  });

  it("passes through explicit Wrangler config paths", () => {
    expect(buildWranglerDeployArgs({ config: "dist/server/wrangler.json" })).toEqual({
      args: ["deploy", "--config", "dist/server/wrangler.json"],
      env: undefined,
    });
  });

  it("prefers explicit env over --preview shorthand", () => {
    expect(buildWranglerDeployArgs({ preview: true, env: "qa" })).toEqual({
      args: ["deploy", "--env", "qa"],
      env: "qa",
    });
  });

  it("treats empty string env as production", () => {
    expect(buildWranglerDeployArgs({ env: "" })).toEqual({ args: ["deploy"], env: undefined });
  });

  it("records the version message and tag", () => {
    expect(buildWranglerDeployArgs({ message: "-Fix the header", tag: "abc123" })).toEqual({
      args: ["deploy", "--message=-Fix the header", "--tag=abc123"],
      env: undefined,
    });
  });

  it("preserves shell metacharacters as a literal environment argument", () => {
    const env = "preview & whoami > vinext-pwned.txt & rem";
    expect(buildWranglerDeployArgs({ env })).toEqual({
      args: ["deploy", "--env", env],
      env,
    });
  });

  it.each(["production", "preview-1", "staging_eu", "release.2026", "team/app @ 1"])(
    "accepts Wrangler environment name %s",
    (env) => {
      expect(validateWranglerEnvName(env)).toBe(env);
    },
  );

  it("rejects null bytes without imposing an artificial length limit", () => {
    expect(() => validateWranglerEnvName("preview\0prod")).toThrow("null bytes");
    expect(validateWranglerEnvName("a".repeat(1024))).toBe("a".repeat(1024));
  });
});

describe("deploy environment validation", () => {
  describe("VINEXT_WARM_CACHE_HEADERS from .env files", () => {
    beforeEach(() => {
      // Restored by unstubAllEnvs after loadDotenv writes it.
      vi.stubEnv("VINEXT_WARM_CACHE_HEADERS", undefined);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("reads the deploy's .env files before a warming deploy starts", async () => {
      writeFile(
        tmpDir,
        ".env.production.local",
        "VINEXT_WARM_CACHE_HEADERS=s3cret-without-colon\n",
      );

      await expect(deploy({ root: tmpDir, warmCdnCache: true, dryRun: true })).rejects.toThrow(
        'VINEXT_WARM_CACHE_HEADERS line 1 expects "Name: value", but the entry has no colon.',
      );
    });

    it("rejects programmatic warm-up headers for a deploy that does not warm", async () => {
      await expect(
        deploy({ root: tmpDir, warmCdnHeaders: [["X-Key", "value"]], dryRun: true }),
      ).rejects.toThrow("--warm-cache-header requires --warm-cache or --traffic-aware-warm-cache.");
    });

    it("validates programmatic warm-up headers before a dry run returns", async () => {
      await expect(
        deploy({ root: tmpDir, warmCdnCache: true, warmCdnHeaders: [["RSC", "1"]], dryRun: true }),
      ).rejects.toThrow('warmCdnHeaders cannot set "RSC"');
    });

    it("ignores the env var for a deploy that does not warm", async () => {
      writeFile(tmpDir, "app/page.tsx", "export default function Page() { return null; }\n");
      writeFile(
        tmpDir,
        ".env.production.local",
        "VINEXT_WARM_CACHE_HEADERS=s3cret-without-colon\n",
      );

      await expect(deploy({ root: tmpDir, dryRun: true })).rejects.toThrow(
        "Run `vinext init --platform=cloudflare` first.",
      );
    });
  });

  it("keeps the typed Cloudflare config authoritative for the Worker name", async () => {
    writeFile(tmpDir, "cloudflare.config.ts", "export default {};\n");

    await expect(deploy({ root: tmpDir, name: "cli-worker", dryRun: true })).rejects.toThrow(
      "Set `name` in cloudflare.config.ts instead.",
    );
  });

  it("rejects a Wrangler config path for typed Cloudflare config projects", async () => {
    await expect(
      deploy({
        root: path.resolve("examples/static-assets-cache"),
        config: "wrangler.jsonc",
        dryRun: true,
      }),
    ).rejects.toThrow("--config is not supported for cloudflare.config.ts projects.");
  });

  it("rejects invalid environment names before project side effects", async () => {
    writeFile(tmpDir, "package.json", '{"name":"unchanged"}\n');
    const before = fs.readFileSync(path.join(tmpDir, "package.json"), "utf-8");

    await expect(deploy({ root: tmpDir, env: "preview\0prod", dryRun: true })).rejects.toThrow(
      "null bytes",
    );

    expect(fs.readFileSync(path.join(tmpDir, "package.json"), "utf-8")).toBe(before);
    expect(fs.existsSync(path.join(tmpDir, ".vinext"))).toBe(false);
  });

  it("does not scaffold or mutate a project that has not run Cloudflare init", async () => {
    writeFile(tmpDir, "package.json", '{"name":"unchanged"}\n');
    writeFile(tmpDir, "app/page.tsx", "export default function Page() { return null; }\n");
    const before = fs.readFileSync(path.join(tmpDir, "package.json"), "utf-8");

    await expect(deploy({ root: tmpDir, dryRun: true })).rejects.toThrow(
      "Run `vinext init --platform=cloudflare` first.",
    );

    expect(fs.readFileSync(path.join(tmpDir, "package.json"), "utf-8")).toBe(before);
    expect(fs.existsSync(path.join(tmpDir, "vite.config.ts"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "wrangler.jsonc"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "worker"))).toBe(false);
  });

  it("rejects explicit annotations on older Wrangler only when it runs wrangler deploy", async () => {
    writeFile(tmpDir, "package.json", '{"name":"unchanged"}\n');
    writeFile(tmpDir, "app/page.tsx", "export default function Page() { return null; }\n");
    writeWranglerPackageForTest(tmpDir);
    writeFile(
      tmpDir,
      "node_modules/wrangler/package.json",
      JSON.stringify({ name: "wrangler", version: "4.65.0", bin: { wrangler: "bin/wrangler.js" } }),
    );

    await expect(deploy({ root: tmpDir, tag: "v2", dryRun: true })).rejects.toThrow(
      "--message and --tag require Wrangler 4.66.0 or newer (found 4.65.0).",
    );
    // `versions upload` accepts annotations on older Wrangler releases.
    await expect(
      deploy({ root: tmpDir, tag: "v2", warmCdnPromote: false, dryRun: true }),
    ).rejects.toThrow("Run `vinext init --platform=cloudflare` first.");
    // Traffic-aware warming may still upload with `versions upload`, so it checks later.
    await expect(
      deploy({ root: tmpDir, tag: "v2", experimentalTPR: true, dryRun: true }),
    ).rejects.toThrow("Run `vinext init --platform=cloudflare` first.");
  });

  it("does not require a custom Worker entry for App Router deployments", async () => {
    writeFile(tmpDir, "package.json", '{"name":"app"}\n');
    writeFile(tmpDir, "app/page.tsx", "export default function Page() { return null; }\n");
    writeFile(tmpDir, "vite.config.ts", "export default {};\n");
    writeFile(
      tmpDir,
      "wrangler.jsonc",
      '{"main":"vinext/server/fetch-handler","assets":{"directory":"dist/client"}}\n',
    );

    await expect(deploy({ root: tmpDir, dryRun: true })).rejects.not.toThrow("Worker entry");
  });

  it("does not require a custom Worker entry for Pages Router deployments", async () => {
    writeFile(tmpDir, "package.json", '{"name":"pages"}\n');
    writeFile(tmpDir, "pages/index.tsx", "export default function Page() { return null; }\n");
    writeFile(tmpDir, "vite.config.ts", "export default {};\n");
    writeFile(
      tmpDir,
      "wrangler.jsonc",
      '{"main":"vinext/server/fetch-handler","assets":{"directory":"dist/client"}}\n',
    );

    await expect(deploy({ root: tmpDir, dryRun: true })).rejects.not.toThrow("Worker entry");
  });
});

// ─── CLOUDFLARE_ENV propagation (issue #1210) ──────────────────────────────

describe("withCloudflareEnv", () => {
  let priorEnv: string | undefined;
  let priorHadEnv: boolean;

  beforeEach(() => {
    priorHadEnv = "CLOUDFLARE_ENV" in process.env;
    priorEnv = process.env.CLOUDFLARE_ENV;
    delete process.env.CLOUDFLARE_ENV;
  });

  afterEach(() => {
    if (priorHadEnv) {
      process.env.CLOUDFLARE_ENV = priorEnv;
    } else {
      delete process.env.CLOUDFLARE_ENV;
    }
  });

  it("sets CLOUDFLARE_ENV for the duration of the callback", async () => {
    let observed: string | undefined;
    await withCloudflareEnv("staging", async () => {
      observed = process.env.CLOUDFLARE_ENV;
    });
    expect(observed).toBe("staging");
  });

  it("restores absence of CLOUDFLARE_ENV after the callback when no prior value existed", async () => {
    await withCloudflareEnv("hml", async () => {
      // no-op
    });
    expect("CLOUDFLARE_ENV" in process.env).toBe(false);
  });

  it("restores the prior CLOUDFLARE_ENV value after the callback", async () => {
    process.env.CLOUDFLARE_ENV = "preview";
    await withCloudflareEnv("staging", async () => {
      expect(process.env.CLOUDFLARE_ENV).toBe("staging");
    });
    expect(process.env.CLOUDFLARE_ENV).toBe("preview");
  });

  it("does not touch process.env when env is undefined", async () => {
    let observed: string | undefined = "sentinel";
    await withCloudflareEnv(undefined, async () => {
      observed = process.env.CLOUDFLARE_ENV;
    });
    expect(observed).toBeUndefined();
    expect("CLOUDFLARE_ENV" in process.env).toBe(false);
  });

  it("does not touch process.env when env is empty string", async () => {
    await withCloudflareEnv("", async () => {
      expect("CLOUDFLARE_ENV" in process.env).toBe(false);
    });
    expect("CLOUDFLARE_ENV" in process.env).toBe(false);
  });

  it("restores CLOUDFLARE_ENV after the callback throws", async () => {
    process.env.CLOUDFLARE_ENV = "preview";
    await expect(
      withCloudflareEnv("staging", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(process.env.CLOUDFLARE_ENV).toBe("preview");
  });

  it("returns the callback's resolved value", async () => {
    const result = await withCloudflareEnv("staging", async () => 42);
    expect(result).toBe(42);
  });
});

// ─── Wrangler JavaScript entrypoint resolution ──────────────────────────────

describe("resolveWranglerBin", () => {
  function writeWranglerPackage(
    bin: string | Record<string, string> = { wrangler: "bin/wrangler.js" },
  ) {
    writeWranglerPackageForTest(tmpDir, bin);
  }

  function expectedWranglerBin(): string {
    return expectedWranglerBinForTest(tmpDir);
  }

  it("resolves the JavaScript entrypoint from Wrangler's bin map", () => {
    writeWranglerPackage();
    expect(resolveWranglerBin(tmpDir)).toBe(expectedWranglerBin());
  });

  it("supports a string-valued package bin", () => {
    writeWranglerPackage("bin/wrangler.js");
    expect(resolveWranglerBin(tmpDir)).toBe(expectedWranglerBin());
  });

  it("walks up to a hoisted workspace node_modules", () => {
    mkdir(tmpDir, "apps/web");
    writeWranglerPackage();
    expect(resolveWranglerBin(path.join(tmpDir, "apps", "web"))).toBe(expectedWranglerBin());
  });

  it("supports package resolvers such as Yarn Plug'n'Play", () => {
    writeWranglerPackage();
    const packageJsonPath = path.join(tmpDir, "node_modules", "wrangler", "package.json");
    expect(resolveWranglerBin("/virtual/project", () => packageJsonPath)).toBe(
      path.join(tmpDir, "node_modules", "wrangler", "bin", "wrangler.js"),
    );
  });

  it("returns a clear fallback path when Wrangler is missing", () => {
    expect(resolveWranglerBin(tmpDir, () => null)).toBe(
      path.join(tmpDir, "node_modules", "wrangler", "bin", "wrangler.js"),
    );
  });

  it("passes deploy arguments literally to Node without a command shell", () => {
    writeWranglerPackage();
    expect(buildWranglerInvocation(tmpDir, { env: "preview-1" }, "node.exe")).toEqual({
      file: "node.exe",
      args: [expectedWranglerBin(), "deploy", "--env", "preview-1"],
      env: "preview-1",
    });
  });

  it.each([
    ["4.66.0", ["--message=Fix the header", "--tag=abc123"]],
    ["4.65.0", []],
  ])("only annotates wrangler deploy on Wrangler %s when supported", (version, annotations) => {
    writeWranglerPackage();
    const packageJsonPath = path.join(tmpDir, "node_modules/wrangler/package.json");
    fs.writeFileSync(
      packageJsonPath,
      JSON.stringify({ ...JSON.parse(fs.readFileSync(packageJsonPath, "utf-8")), version }),
    );
    expect(
      buildWranglerInvocation(tmpDir, { message: "Fix the header", tag: "abc123" }, "node.exe")
        .args,
    ).toEqual([expectedWranglerBin(), "deploy", ...annotations]);
  });

  it("keeps Windows shell metacharacters in one literal argument", () => {
    const payload = "preview & whoami > vinext-pwned.txt & rem";
    expect(buildNodeCliInvocation("wrangler.js", ["deploy", "--env", payload], "node.exe")).toEqual(
      {
        file: "node.exe",
        args: ["wrangler.js", "deploy", "--env", payload],
      },
    );
  });

  it("executes Wrangler with shell disabled and literal metacharacters", async () => {
    writeWranglerPackage();
    const payload = "preview & whoami > vinext-pwned.txt & rem";
    let observed: Parameters<typeof spawn> | undefined;
    const execute = ((...args: Parameters<typeof spawn>) => {
      observed = args;
      const child = new EventEmitter() as ChildProcess;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => child.emit("close", 0, null));
      return child;
    }) as typeof spawn;

    await runWranglerDeploy(tmpDir, { env: payload }, execute);

    expect(observed?.[0]).toBe(process.execPath);
    expect(observed?.[1]).toEqual([expectedWranglerBin(), "deploy", "--env", payload]);
    expect(observed?.[2]).toMatchObject({ shell: false });
  });

  it("uploads a Worker version without promoting it", async () => {
    const versionId = "095f00a7-23a7-43b7-a227-e4c97cab5f22";
    const previewUrl = "https://app-preview.example.workers.dev";
    writeWranglerPackage();
    writeFile(
      tmpDir,
      "node_modules/wrangler/bin/wrangler.js",
      `console.log(${JSON.stringify(JSON.stringify({ version_id: versionId, preview_url: previewUrl }))});`,
    );
    const execute = vi.fn() as unknown as typeof spawn;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(runWranglerDeploy(tmpDir, { promote: false }, execute)).resolves.toBe(previewUrl);

    expect(execute).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(`  Worker version ID: ${versionId}`);
    log.mockRestore();
  });

  it("streams Wrangler output before the process exits", async () => {
    writeWranglerPackage();
    const child = new EventEmitter() as ChildProcess;
    const childStdout = new PassThrough();
    const childStderr = new PassThrough();
    child.stdout = childStdout;
    child.stderr = childStderr;
    const execute = vi.fn(() => child) as unknown as typeof spawn;
    const stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const deployment = runWranglerDeploy(tmpDir, {}, execute);
    childStdout.write("Uploading assets...\n");
    childStderr.write("Uploaded 10/20 files\n");

    expect(stdoutWrite).toHaveBeenCalledWith("Uploading assets...\n");
    expect(stderrWrite).toHaveBeenCalledWith("Uploaded 10/20 files\n");

    childStdout.write("https://app.example.workers.dev\n");
    child.emit("close", 0, null);

    await expect(deployment).resolves.toBe("https://app.example.workers.dev");
    stdoutWrite.mockRestore();
    stderrWrite.mockRestore();
  });

  it("returns a custom domain from Wrangler deployment output", async () => {
    writeWranglerPackage();
    const child = new EventEmitter() as ChildProcess;
    const childStdout = new PassThrough();
    child.stdout = childStdout;
    child.stderr = new PassThrough();
    const execute = vi.fn(() => child) as unknown as typeof spawn;
    const stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    const deployment = runWranglerDeploy(tmpDir, {}, execute);
    childStdout.write(
      "Uploaded example-worker\nDeployed example-worker triggers\n  app.example.com (custom domain)\n",
    );
    child.emit("close", 0, null);

    await expect(deployment).resolves.toBe("https://app.example.com");
    stdoutWrite.mockRestore();
  });

  it("does not execute metacharacters in a real subprocess", () => {
    const argvPath = path.join(tmpDir, "argv.json");
    const pwnedPath = path.join(tmpDir, "vinext-pwned.txt");
    const scriptPath = path.join(tmpDir, "capture-argv.cjs");
    const payload = `preview & echo pwned > ${pwnedPath} & rem`;
    writeFile(
      tmpDir,
      "capture-argv.cjs",
      `require("node:fs").writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(process.argv.slice(2)))`,
    );
    const invocation = buildNodeCliInvocation(scriptPath, ["deploy", "--env", payload]);

    execFileSync(invocation.file, invocation.args, { cwd: tmpDir, shell: false });

    expect(JSON.parse(fs.readFileSync(argvPath, "utf-8"))).toEqual(["deploy", "--env", payload]);
    expect(fs.existsSync(pwnedPath)).toBe(false);
  });
});

describe("cf Build Output deployment", () => {
  it("uses the emitted Worker and assets directories for typed cf prerendering", () => {
    const configured = { clientOutDir: "dist/client", rscOutDir: "dist/server" };
    expect(resolvePrerenderOutputDirs(tmpDir, "cf", configured)).toEqual(configured);
    expect(resolvePrerenderOutputDirs(tmpDir, "wrangler", configured)).toEqual(configured);

    writeFile(tmpDir, ".cloudflare/output/v0/workers/default/worker.config.json", "{}");
    const workerDir = path.join(tmpDir, ".cloudflare", "output", "v0", "workers", "default");
    expect(resolvePrerenderOutputDirs(tmpDir, "cf", configured)).toEqual({
      clientOutDir: path.join(workerDir, "assets"),
      rscOutDir: path.join(workerDir, "bundle"),
    });
    expect(resolvePrerenderOutputDirs(tmpDir, "wrangler", configured)).toEqual(configured);
  });

  it("uses v1 Build Output for typed cf prerendering", () => {
    const configured = { clientOutDir: "dist/client", rscOutDir: "dist/server" };
    writeFile(tmpDir, ".cloudflare/output/v1/workers/default/worker.config.json", "{}");
    const workerDir = path.join(tmpDir, ".cloudflare", "output", "v1", "workers", "default");
    expect(resolvePrerenderOutputDirs(tmpDir, "cf", configured)).toEqual({
      clientOutDir: path.join(workerDir, "assets"),
      rscOutDir: path.join(workerDir, "bundle"),
    });
  });

  it("rejects Build Output in more than one version like cf", () => {
    const configured = { clientOutDir: "dist/client", rscOutDir: "dist/server" };
    writeFile(tmpDir, ".cloudflare/output/v0/workers/default/worker.config.json", "{}");
    writeFile(tmpDir, ".cloudflare/output/v1/workers/default/worker.config.json", "{}");
    expect(() => resolvePrerenderOutputDirs(tmpDir, "cf", configured)).toThrow(
      "Found Cloudflare Build Output in more than one format (v0, v1)",
    );
  });

  it("rejects unsupported or linked Build Output versions like cf", () => {
    const configured = { clientOutDir: "dist/client", rscOutDir: "dist/server" };
    writeFile(tmpDir, ".cloudflare/output/v2/workers/default/worker.config.json", "{}");
    expect(() => resolvePrerenderOutputDirs(tmpDir, "cf", configured)).toThrow(
      "This Cloudflare Build Output uses format v2, but vinext supports v0 and v1.",
    );

    const outputDir = path.join(tmpDir, ".cloudflare", "output");
    fs.rmSync(path.join(outputDir, "v2"), { recursive: true });
    writeFile(tmpDir, "linked-output/workers/default/worker.config.json", "{}");
    fs.symlinkSync(path.join(tmpDir, "linked-output"), path.join(outputDir, "v1"), "dir");
    expect(() => resolvePrerenderOutputDirs(tmpDir, "cf", configured)).toThrow(
      `Cloudflare Build Output must not be linked, but ${path.join(outputDir, "v1")} is a symlink.`,
    );

    fs.rmSync(path.join(tmpDir, ".cloudflare"), { recursive: true });
    fs.symlinkSync(path.join(tmpDir, "linked-output"), path.join(tmpDir, ".cloudflare"), "dir");
    expect(() => resolvePrerenderOutputDirs(tmpDir, "cf", configured)).toThrow(
      `Cloudflare Build Output must not be linked, but ${path.join(tmpDir, ".cloudflare")} is a symlink.`,
    );
  });

  it("builds the selected Cloudflare mode before prebuilt deployment", () => {
    expect(resolveViteBuildMode("cf", undefined)).toBe("production");
    expect(resolveViteBuildMode("cf", "staging")).toBe("staging");
    expect(resolveViteBuildMode("wrangler", "staging")).toBe("production");
  });

  it("builds Wrangler projects in the --mode Vite mode, independent of the Wrangler environment", () => {
    expect(resolveViteBuildMode("wrangler", "staging", "staging")).toBe("staging");
    expect(resolveViteBuildMode("wrangler", undefined, "qa")).toBe("qa");
    expect(resolveViteBuildMode("wrangler", "staging", undefined)).toBe("production");
  });

  it("selects cf for typed Cloudflare configs and Wrangler for legacy configs", () => {
    expect(resolveDeploymentTool(tmpDir)).toBe("wrangler");
    writeFile(tmpDir, "wrangler.jsonc", "{}");
    expect(resolveDeploymentTool(tmpDir)).toBe("wrangler");
    writeFile(tmpDir, "cloudflare.config.ts", "export default {};");
    expect(resolveDeploymentTool(tmpDir)).toBe("cf");
  });

  it("resolves cf's JavaScript entrypoint from its bin map", () => {
    writeCfPackageForTest(tmpDir);
    expect(resolveCfBin(tmpDir)).toBe(
      fs.realpathSync(path.join(tmpDir, "node_modules", "cf", "bin", "cf")),
    );
  });

  it("detects whether the cf CLI is installed", () => {
    expect(isCfCliInstalled(tmpDir, () => "/app/node_modules/cf/package.json")).toBe(true);
    expect(isCfCliInstalled(tmpDir, () => null)).toBe(false);
  });

  it("uses the typed Build Output Worker name without a Wrangler fallback", () => {
    expect(
      resolveDeploymentControlPlaneOptions(
        { deploymentTool: "cf", env: "staging" },
        { workerName: "typed-staging-worker" },
      ),
    ).toEqual({ deploymentTool: "cf", env: "staging", name: "typed-staging-worker" });
    expect(
      resolveDeploymentControlPlaneOptions(
        { deploymentTool: "wrangler", name: "legacy-worker" },
        { workerName: "other-worker" },
      ),
    ).toEqual({ deploymentTool: "wrangler", name: "legacy-worker" });
  });

  it("builds prebuilt deploy args with an optional Cloudflare mode", () => {
    expect(buildCfDeployArgs({})).toEqual({ args: ["deploy", "--prebuilt"], mode: undefined });
    expect(buildCfDeployArgs({ env: "staging" })).toEqual({
      args: ["deploy", "--prebuilt", "--mode", "staging"],
      mode: "staging",
    });
    expect(buildCfDeployArgs({ preview: true })).toEqual({
      args: ["deploy", "--prebuilt", "--mode", "preview"],
      mode: "preview",
    });
    expect(buildCfDeployArgs({ message: "Fix the header", tag: "abc123" })).toEqual({
      args: ["deploy", "--prebuilt", "--message=Fix the header", "--tag=abc123"],
      mode: undefined,
    });
  });

  it("leaves Preview deploy annotations to cf", () => {
    expect(
      buildCfDeployArgs({ target: { type: "preview" }, message: "Fix the header", tag: "abc123" }),
    ).toEqual({ args: ["previews", "deploy", "--prebuilt"], mode: undefined });
  });

  it.each([undefined, "pr-123"])("builds Preview deploy args (name: %s)", (name) => {
    expect(buildCfDeployArgs({ env: "preview", target: { type: "preview", name } })).toEqual({
      args: [
        "previews",
        "deploy",
        ...(name ? ["--preview-name", name] : []),
        "--prebuilt",
        "--mode",
        "preview",
      ],
      mode: "preview",
    });
  });

  it.each([true, false])("parses CF's Preview output (named URL: %s)", async (hasNamedUrl) => {
    writeCfPackageForTest(tmpDir);
    const output = JSON.stringify(
      {
        type: "preview",
        deployment_urls: ["https://deployment.example.workers.dev"],
        preview_urls: hasNamedUrl ? ["https://main.example.workers.dev"] : [],
      },
      null,
      2,
    );
    const invocations: Parameters<typeof spawn>[] = [];
    const execute = ((...args: Parameters<typeof spawn>) => {
      invocations.push(args);
      return createMockChildProcess(`${output}\n`);
    }) as typeof spawn;

    await expect(
      runCfDeploy(tmpDir, { env: "preview", target: { type: "preview", name: "main" } }, execute),
    ).resolves.toBe(
      hasNamedUrl ? "https://main.example.workers.dev" : "https://deployment.example.workers.dev",
    );
    expect(invocations).toEqual([
      [
        process.execPath,
        [
          resolveCfBin(tmpDir),
          "previews",
          "deploy",
          "--preview-name",
          "main",
          "--prebuilt",
          "--mode",
          "preview",
        ],
        { cwd: tmpDir, stdio: ["inherit", "pipe", "pipe"], shell: false },
      ],
    ]);
  });

  it("reports a failed Preview deployment", async () => {
    writeCfPackageForTest(tmpDir);
    const execute = (() => createMockChildProcess("", 1)) as typeof spawn;

    await expect(runCfDeploy(tmpDir, { target: { type: "preview" } }, execute)).rejects.toThrow(
      "cf previews deploy failed with exit code 1",
    );
  });

  it("rejects Preview deployments for Wrangler projects", async () => {
    writeFile(tmpDir, "wrangler.jsonc", "{}");

    await expect(deploy({ root: tmpDir, target: { type: "preview" } })).rejects.toThrow(
      "require a cloudflare.config.ts project",
    );
  });

  it("runs cf with shell disabled and returns its workers.dev URL", async () => {
    writeCfPackageForTest(tmpDir);
    let observed: Parameters<typeof spawn> | undefined;
    const execute = ((...args: Parameters<typeof spawn>) => {
      observed = args;
      return createMockChildProcess(
        "Worker Version ID: 095f00a7-23a7-43b7-a227-e4c97cab5f22\nhttps://app.example.workers.dev\n",
      );
    }) as typeof spawn;

    await expect(runCfDeploy(tmpDir, {}, execute)).resolves.toBe("https://app.example.workers.dev");
    expect(observed?.[0]).toBe(process.execPath);
    expect(observed?.[1]).toEqual([
      fs.realpathSync(path.join(tmpDir, "node_modules", "cf", "bin", "cf")),
      "deploy",
      "--prebuilt",
    ]);
    expect(observed?.[2]).toMatchObject({ shell: false });
  });

  it("deploys only the default Worker even when named Build Output Workers exist", async () => {
    writeCfPackageForTest(tmpDir);
    const auxiliaryDir = path.join(
      tmpDir,
      ".cloudflare",
      "output",
      "v0",
      "workers",
      "z-response-store-service-binding",
    );
    fs.mkdirSync(auxiliaryDir, { recursive: true });
    writeFile(auxiliaryDir, "worker.config.json", JSON.stringify({ name: "response-store" }));
    mkdir(tmpDir, ".cloudflare/output/v0/workers/a-service");
    const invocations: Parameters<typeof spawn>[] = [];
    const execute = ((...args: Parameters<typeof spawn>) => {
      invocations.push(args);
      return createMockChildProcess(
        args[1].includes("--worker") ? "" : "https://app.example.workers.dev\n",
      );
    }) as typeof spawn;

    await expect(runCfDeploy(tmpDir, { env: "staging" }, execute)).resolves.toBe(
      "https://app.example.workers.dev",
    );

    expect(invocations).toHaveLength(1);
    expect(invocations[0]?.[0]).toBe(process.execPath);
    const cfBin = fs.realpathSync(path.join(tmpDir, "node_modules", "cf", "bin", "cf"));
    expect(invocations.map(([, args]) => args)).toEqual([
      [cfBin, "deploy", "--prebuilt", "--mode", "staging"],
    ]);
    for (const [, , options] of invocations) {
      expect(options).toMatchObject({ cwd: tmpDir, shell: false });
    }
    expect(invocations.map(([, , options]) => options?.stdio)).toEqual([
      ["inherit", "pipe", "pipe"],
    ]);
  });

  it("reports a failed default Worker deployment without deploying named Workers", async () => {
    writeCfPackageForTest(tmpDir);
    mkdir(tmpDir, ".cloudflare/output/v0/workers/response-store");
    const invocations: Parameters<typeof spawn>[] = [];
    const execute = ((...args: Parameters<typeof spawn>) => {
      invocations.push(args);
      return createMockChildProcess("", 1);
    }) as typeof spawn;

    await expect(runCfDeploy(tmpDir, {}, execute)).rejects.toThrow(
      "cf deploy failed with exit code 1",
    );
    expect(invocations).toHaveLength(1);
  });
});

describe("parseWorkerDeploymentUrl", () => {
  it.each([
    "app.example.com (custom domain - zone id: 023e105f4ecef8ad9ca31a8372d0c353)",
    "app.example.com (custom domain - zone name: example.com)",
    "app.example.com (custom domain) [enabled, previews: disabled]",
  ])("parses Wrangler custom-domain target variants: %s", (target) => {
    expect(parseWorkerDeploymentUrl(`Deployed app triggers\n  ${target}\n`)).toBe(
      "https://app.example.com",
    );
  });

  it("does not report an ordinary route pattern as a canonical URL", () => {
    expect(parseWorkerDeploymentUrl("Deployed app triggers\n  app.example.com/*\n")).toBeNull();
  });

  it.each([
    ["app.example.com/*", "https://app.example.com"],
    ["https://app.example.com/*", "https://app.example.com"],
  ])("uses a concrete catch-all Worker route for CDN warmup: %s", (route, expected) => {
    expect(parseCdnWarmupDeploymentUrl(`Deployed app triggers\n  ${route}\n`)).toBe(expected);
  });

  it("never selects an http-only Worker route as the secret-bearing warmup target", () => {
    // Cloudflare only matches `http://` route patterns for HTTP requests, so
    // the route has no HTTPS origin to warm through. Fall back to workers.dev.
    expect(
      parseCdnWarmupDeploymentUrl(
        "Deployed my-app triggers (0.41 sec)\n  http://app.example.com/* (zone name: example.com)\n  https://my-app.acct.workers.dev\n",
      ),
    ).toBe("https://my-app.acct.workers.dev");
    expect(
      parseCdnWarmupDeploymentUrl("Deployed app triggers\n  http://app.example.com/*\n"),
    ).toBeNull();
  });

  it("prefers a concrete Worker route over a workers.dev fallback", () => {
    expect(
      parseCdnWarmupDeploymentUrl(
        "Deployed app triggers\n  https://app.account.workers.dev\n  app.example.com/*\n",
      ),
    ).toBe("https://app.example.com");
  });

  it.each(["*.example.com/*", "app.example.com/api/*", "app.example.com/"])(
    "rejects a non-canonical Worker route for CDN warmup: %s",
    (route) => {
      expect(parseCdnWarmupDeploymentUrl(`Deployed app triggers\n  ${route}\n`)).toBeNull();
    },
  );

  it("does not report a disabled custom domain", () => {
    expect(
      parseWorkerDeploymentUrl(
        "Deployed app triggers\n  app.example.com (custom domain) [disabled]\n",
      ),
    ).toBeNull();
  });
});

// ─── Deploy CLI arg parsing ─────────────────────────────────────────────────

describe("parsePreviewsDeployArgs", () => {
  it("accepts an optional Preview name, mode, skip-build, and help", () => {
    expect(parsePreviewsDeployArgs([])).toEqual({
      name: undefined,
      mode: undefined,
      skipBuild: false,
      help: false,
    });
    expect(
      parsePreviewsDeployArgs(["--preview-name", "pr-123", "--mode", "staging", "--skip-build"]),
    ).toEqual({
      name: "pr-123",
      mode: "staging",
      skipBuild: true,
      help: false,
    });
    expect(parsePreviewsDeployArgs(["--help"]).help).toBe(true);
    expect(parsePreviewsDeployArgs(["-h"]).help).toBe(true);
  });

  it.each([
    "--env",
    "--prebuilt",
    "--worker",
    "--name",
    "--dry-run",
    "--preview",
    "--warm-cache",
    "--traffic-aware-warm-cache",
    "--no-promote",
  ])("rejects unsupported option %s", (option) => {
    expect(() => parsePreviewsDeployArgs([option])).toThrow();
  });

  it("rejects a positional Preview name", () => {
    expect(() => parsePreviewsDeployArgs(["pr-123"])).toThrow(
      "Unexpected argument: pr-123. Pass the Preview name with --preview-name <name>.",
    );
  });

  it("rejects invalid Preview names", () => {
    expect(() => parsePreviewsDeployArgs(["--preview-name", " "])).toThrow("must not be empty");
    expect(() => parsePreviewsDeployArgs(["--preview-name", "pr\0name"])).toThrow("null bytes");
  });

  it.each([["--mode="], ["--mode", " "]])("rejects an empty mode: %j", (...args) => {
    expect(() => parsePreviewsDeployArgs(args)).toThrow("--mode requires a non-empty value.");
  });
});

describe("withCloudflarePreviewBuild", () => {
  it.each([undefined, "false"])(
    "restores the previous flag %s after success and failure",
    async (previous) => {
      vi.stubEnv("CLOUDFLARE_PREVIEW_BUILD", previous);
      try {
        await withCloudflarePreviewBuild(async () => {
          expect(process.env.CLOUDFLARE_PREVIEW_BUILD).toBe("true");
        });
        expect(process.env.CLOUDFLARE_PREVIEW_BUILD).toBe(previous);
        await expect(
          withCloudflarePreviewBuild(async () => {
            expect(process.env.CLOUDFLARE_PREVIEW_BUILD).toBe("true");
            throw new Error("Preview build failed");
          }),
        ).rejects.toThrow("Preview build failed");
        expect(process.env.CLOUDFLARE_PREVIEW_BUILD).toBe(previous);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
});

describe("parseDeployArgs", () => {
  it("forwards the parsed Wrangler config through the deploy CLI", () => {
    const cliSource = fs.readFileSync(
      path.join(process.cwd(), "packages/cloudflare/src/cli.ts"),
      "utf-8",
    );

    expect(cliSource).toMatch(/config:\s*parsed\.config/);
  });

  it("forwards phase-specific warmup budgets through the deploy CLI", () => {
    const cliSource = fs.readFileSync(
      path.join(process.cwd(), "packages/cloudflare/src/cli.ts"),
      "utf-8",
    );

    for (const option of [
      "warmCdnDiscoveryTimeout",
      "warmCdnDiscoveryRetries",
      "warmCdnProbeTimeout",
      "warmCdnProbeRetries",
      "warmCdnCertify",
      "warmCdnReadinessTimeout",
      "warmCdnReadinessRetries",
      "warmCdnTarget",
      "warmCdnHeaders",
    ]) {
      expect(cliSource).toContain(`${option}: parsed.${option}`);
    }
  });

  it("forwards verbose output control through the deploy CLI", () => {
    const cliSource = fs.readFileSync(
      path.join(process.cwd(), "packages/cloudflare/src/cli.ts"),
      "utf-8",
    );

    expect(cliSource).toContain("verbose: parsed.verbose");
  });

  it("parses and forwards version message and tag flags", () => {
    const parsed = parseDeployArgs(["--message", " Fix the header ", "--tag="]);
    expect(parsed.message).toBe("Fix the header");
    // An explicit empty value opts out of the commit default.
    expect(parsed.tag).toBe("");
    expect(parseDeployArgs([]).message).toBeUndefined();

    const cliSource = fs.readFileSync(
      path.join(process.cwd(), "packages/cloudflare/src/cli.ts"),
      "utf-8",
    );
    expect(cliSource).toContain("message: parsed.message");
    expect(cliSource).toContain("tag: parsed.tag");
  });

  it("defaults to production deploy with no flags", () => {
    const parsed = parseDeployArgs([]);
    expect(parsed.preview).toBe(false);
    expect(parsed.env).toBeUndefined();
    expect(parsed.name).toBeUndefined();
    expect(parsed.skipBuild).toBe(false);
    expect(parsed.dryRun).toBe(false);
    expect(parsed.verbose).toBe(false);
    expect(parsed.warmCdnCache).toBe(false);
    expect(parsed.warmCdnTarget).toBeUndefined();
    expect(parsed.warmCdnCertify).toBe(false);
    expect(parsed.dangerouslyPromoteOnCdnWarmError).toBe(false);
    expect(parsed.warmCdnPromote).toBe(true);
  });

  it("requires CDN warming when certification is requested", () => {
    expect(() => parseDeployArgs(["--warm-cache-certify"])).toThrow(
      "--warm-cache-certify requires --warm-cache or --traffic-aware-warm-cache.",
    );
  });

  it("requires CDN warming when an explicit warm target is requested", () => {
    expect(() => parseDeployArgs(["--warm-cache-target", "https://app.example.com"])).toThrow(
      "--warm-cache-target requires --warm-cache or --traffic-aware-warm-cache.",
    );
  });

  it.each([
    "--traffic-aware-warm-cache",
    "--experimental-traffic-aware-warm-cache",
    "--experimental-tpr",
  ])("accepts a manual target with %s without enabling full cache warming", (flag) => {
    const parsed = parseDeployArgs([flag, "--warm-cache-target=https://app.example.com/"]);
    expect(parsed.warmCdnTarget).toBe("https://app.example.com");
    expect(parsed.experimentalTPR).toBe(true);
    expect(parsed.warmCdnCache).toBe(false);
  });

  it("accepts the legacy target flag with traffic-aware warming", () => {
    const parsed = parseDeployArgs([
      "--traffic-aware-warm-cache",
      "--warm-cdn-target=https://app.example.com",
    ]);
    expect(parsed.warmCdnTarget).toBe("https://app.example.com");
    expect(parsed.warmCdnCache).toBe(false);
  });

  it.each([
    ["--traffic-aware-warm-cache", "--warm-cache-target", "--warm-cache-certify"],
    ["--experimental-traffic-aware-warm-cache", "--warm-cdn-target", "--warm-cdn-certify"],
    ["--experimental-tpr", "--warm-cdn-target", "--warm-cdn-certify"],
  ])(
    "allows an explicit target and certification with %s",
    (trafficFlag, targetFlag, certifyFlag) => {
      expect(
        parseDeployArgs([trafficFlag, targetFlag, "https://vinext.dev", certifyFlag]),
      ).toMatchObject({
        experimentalTPR: true,
        warmCdnCache: false,
        warmCdnTarget: "https://vinext.dev",
        warmCdnCertify: true,
      });
    },
  );

  describe("warm-up request headers", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("parses repeated --warm-cache-header flags", () => {
      const parsed = parseDeployArgs([
        "--warm-cache",
        "--warm-cache-header",
        "CF-Access-Client-Id: id.access",
        "--warm-cache-header=X-Bot-Key:  a:b ",
      ]);
      expect(parsed.warmCdnHeaders).toEqual([
        ["CF-Access-Client-Id", "id.access"],
        ["X-Bot-Key", "a:b"],
      ]);
      expect(parseDeployArgs(["--warm-cache"]).warmCdnHeaders).toBeUndefined();
    });

    it("reads VINEXT_WARM_CACHE_HEADERS lines and lets a flag replace an entry", () => {
      const flags = parseDeployArgs([
        "--traffic-aware-warm-cache",
        "--warm-cache-header",
        "cf-access-client-secret: flag-secret",
      ]).warmCdnHeaders;
      expect(
        resolveWarmCacheRequestHeaders(
          "CF-Access-Client-Id: id.access\r\n\nCF-Access-Client-Secret: env-secret\n",
          flags,
        ),
      ).toEqual([
        ["CF-Access-Client-Id", "id.access"],
        ["cf-access-client-secret", "flag-secret"],
      ]);
      expect(resolveWarmCacheRequestHeaders(undefined, undefined)).toBeUndefined();
    });

    it("requires CDN warming for --warm-cache-header", () => {
      expect(() => parseDeployArgs(["--warm-cache-header", "X-Key: value"])).toThrow(
        "--warm-cache-header requires --warm-cache or --traffic-aware-warm-cache.",
      );
    });

    it.each([
      "Accept",
      "cache-control",
      "Pragma",
      "User-Agent",
      "Host",
      "RSC",
      "Next-Router-Prefetch",
      "Next-Url",
      "x-nextjs-data",
      "X-Deployment-Id",
      "Cloudflare-Workers-Version-Overrides",
      "X-Vinext-Expected-Worker-Version",
      "x-vinext-prerender-secret",
      "x-rsc-action",
      "x-middleware-prefetch",
      "Range",
      "If-Range",
      "If-Match",
      "if-none-match",
      "If-Modified-Since",
      "If-Unmodified-Since",
      "x-prerender-revalidate",
      "X-Prerender-Revalidate-If-Generated",
    ])("rejects %s because vinext controls it", (name) => {
      expect(() => parseDeployArgs(["--warm-cache", "--warm-cache-header", `${name}: 1`])).toThrow(
        `--warm-cache-header cannot set "${name}": vinext controls this header on warm-up requests.`,
      );
    });

    it.each([
      "Connection",
      "Content-Length",
      "Expect",
      "Keep-Alive",
      "Sec-Fetch-Mode",
      "Transfer-Encoding",
      "upgrade",
    ])("rejects %s because fetch() does not allow it", (name) => {
      expect(() => parseDeployArgs(["--warm-cache", "--warm-cache-header", `${name}: x`])).toThrow(
        `--warm-cache-header cannot set "${name}": fetch() does not allow it.`,
      );
    });

    it.each([
      ["s3cret-without-colon", '--warm-cache-header expects "Name: value"'],
      ["Bad s3cret: value", "--warm-cache-header has an invalid header name."],
      [": s3cret", "--warm-cache-header has an invalid header name."],
      ["X-Key: s3cret\u0000", '--warm-cache-header has an invalid value for header "X-Key".'],
      ["X-Key: s3\u2028cret", '--warm-cache-header has an invalid value for header "X-Key".'],
    ])("rejects a malformed flag without printing its value", (entry, message) => {
      let error: unknown;
      try {
        parseDeployArgs(["--warm-cache", "--warm-cache-header", entry]);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(message);
      expect((error as Error).message).not.toContain("s3cret");
    });

    it("names the env line of a malformed entry without printing it", () => {
      expect(() => resolveWarmCacheRequestHeaders("X-Key: ok\ns3cret", undefined)).toThrow(
        'VINEXT_WARM_CACHE_HEADERS line 2 expects "Name: value", but the entry has no colon.',
      );
    });
  });

  it("parses --env with space-separated value", () => {
    expect(parseDeployArgs(["--env", "staging"]).env).toBe("staging");
  });

  it("parses --env=value form", () => {
    expect(parseDeployArgs(["--env=staging"]).env).toBe("staging");
  });

  it("parses --name with space-separated value", () => {
    expect(parseDeployArgs(["--name", "my-app"]).name).toBe("my-app");
  });

  it("parses --name=value form", () => {
    expect(parseDeployArgs(["--name=my-app"]).name).toBe("my-app");
  });

  it("parses --config with space-separated value", () => {
    expect(parseDeployArgs(["--config", "dist/server/wrangler.json"]).config).toBe(
      "dist/server/wrangler.json",
    );
  });

  it("parses boolean flags", () => {
    const parsed = parseDeployArgs(["--preview", "--skip-build", "--dry-run", "--verbose"]);
    expect(parsed.preview).toBe(true);
    expect(parsed.skipBuild).toBe(true);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.verbose).toBe(true);
  });

  it("parses --mode for Wrangler deploys and rejects an empty mode", () => {
    expect(parseDeployArgs([]).mode).toBeUndefined();
    expect(parseDeployArgs(["--env", "staging", "--mode", "staging"])).toMatchObject({
      env: "staging",
      mode: "staging",
    });
    expect(() => parseDeployArgs(["--mode="])).toThrow("--mode requires a non-empty value.");
    expect(() => parseDeployArgs(["--mode", " "])).toThrow("--mode requires a non-empty value.");
  });

  it("documents --mode only for Wrangler config projects", () => {
    expect(formatDeployHelp("wrangler")).toContain("--mode <mode>");
    expect(formatDeployHelp("wrangler")).toContain("deploy --env staging --mode staging");
    expect(formatDeployHelp("cf")).not.toContain("--mode");
  });

  it("offers the Wrangler-only --name and --config flags only for Wrangler config projects", () => {
    const wranglerHelp = formatDeployHelp("wrangler");
    expect(wranglerHelp).toContain("--name <name>");
    expect(wranglerHelp).toContain("--config <path>");
    expect(wranglerHelp).toContain("deploy --name my-app");

    const cfHelp = formatDeployHelp("cf");
    expect(cfHelp).toContain("--vite-config <path>");
    expect(cfHelp).not.toMatch(/\s--name\b/);
    expect(cfHelp).not.toMatch(/\s--config\b/);
  });

  it("documents verbose Wrangler output and no-progress probe timeouts", () => {
    const help = formatDeployHelp("cf");
    expect(help).toContain("--verbose");
    expect(help).toContain("Abort when cacheability probing makes no progress");
    expect(help).toContain("--traffic-aware-warm-cache");
    expect(help).toContain("--warm-cache");
    expect(help).toContain("--warm-cache-target");
    expect(help).toContain("--warm-cache-header");
    expect(help).toContain("VINEXT_WARM_CACHE_HEADERS");
    expect(help).toContain("--dangerously-promote-on-warm-cache-error");
    expect(help).not.toContain("--dangerously-promote-on-cdn-warm-error");
    expect(help).not.toContain("--experimental-");
    expect(help).not.toContain("--warm-cdn-");
    expect(help).not.toContain("--tpr-");
    expect(help).not.toContain("Experimental:");
  });

  it("parses traffic-aware warming flags", () => {
    const parsed = parseDeployArgs([
      "--tpr-coverage",
      "10",
      "--tpr-limit",
      "20",
      "--tpr-window",
      "30",
      "--traffic-aware-warm-cache",
      "--traffic-aware-coverage",
      "95",
      "--traffic-aware-limit",
      "500",
      "--traffic-aware-window",
      "48",
    ]);
    expect(parsed.experimentalTPR).toBe(true);
    expect(parsed.tprCoverage).toBe(95);
    expect(parsed.tprLimit).toBe(500);
    expect(parsed.tprWindow).toBe(48);
  });

  it("keeps the old TPR flags as aliases", () => {
    const parsed = parseDeployArgs([
      "--experimental-tpr",
      "--tpr-coverage",
      "95",
      "--tpr-limit",
      "500",
      "--tpr-window",
      "48",
    ]);
    expect(parsed.experimentalTPR).toBe(true);
    expect(parsed.tprCoverage).toBe(95);
    expect(parsed.tprLimit).toBe(500);
    expect(parsed.tprWindow).toBe(48);
  });

  it("keeps the experimental traffic-aware flag as a hidden alias", () => {
    expect(parseDeployArgs(["--experimental-traffic-aware-warm-cache"])).toEqual(
      parseDeployArgs(["--traffic-aware-warm-cache"]),
    );
  });

  it.each([false, true])(
    "prefers current warm-cache options over aliases (reversed: %s)",
    (reverse) => {
      const args = ["--warm-cache-timeout=2000", "--warm-cdn-timeout=1000"];
      expect(parseDeployArgs(reverse ? args.reverse() : args).warmCdnTimeout).toBe(2000);
    },
  );

  it("accepts mixed spellings and validates legacy options", () => {
    expect(
      parseDeployArgs(["--experimental-warm-cdn-cache", "--warm-cache-certify"]).warmCdnCertify,
    ).toBe(true);
    expect(
      parseDeployArgs(["--warm-cache", "--warm-cdn-target=https://example.com"]).warmCdnTarget,
    ).toBe("https://example.com");
    expect(() => parseDeployArgs(["--warm-cdn-timeout=0"])).toThrow(
      "--warm-cache-timeout expects a positive integer",
    );
    expect(() => parseDeployArgs(["--warm-cdn-certify"])).toThrow(
      "--warm-cache-certify requires --warm-cache",
    );
  });

  it("parses --prerender-concurrency with space-separated value", () => {
    expect(parseDeployArgs(["--prerender-concurrency", "4"]).prerenderConcurrency).toBe(4);
  });

  it("parses --prerender-concurrency=value form", () => {
    expect(parseDeployArgs(["--prerender-concurrency=4"]).prerenderConcurrency).toBe(4);
  });

  it("throws for missing --prerender-concurrency value", () => {
    expect(() => parseDeployArgs(["--prerender-concurrency"])).toThrow();
  });

  it("throws for invalid --prerender-concurrency value", () => {
    expect(() => parseDeployArgs(["--prerender-concurrency", "abc"])).toThrow(
      '--prerender-concurrency expects a positive integer, but got "abc".',
    );
  });

  it("throws for zero --prerender-concurrency value", () => {
    expect(() => parseDeployArgs(["--prerender-concurrency=0"])).toThrow(
      '--prerender-concurrency expects a positive integer, but got "0".',
    );
  });

  it.each(["current", "legacy"])("parses %s cache warming flags", (spelling) => {
    const args = [
      "--warm-cache",
      "--warm-cache-target=https://app.example.com/",
      "--warm-cache-concurrency",
      "6",
      "--warm-cache-timeout=1500",
      "--warm-cache-retries",
      "0",
      "--warm-cache-discovery-timeout=90000",
      "--warm-cache-discovery-retries=7",
      "--warm-cache-probe-timeout=60000",
      "--warm-cache-probe-retries=4",
      "--warm-cache-certify",
      "--warm-cache-readiness-timeout=45000",
      "--warm-cache-readiness-retries=9",
      "--warm-cache-readiness-probes=8",
      "--warm-cache-readiness-probe-delay",
      "750",
      "--dangerously-promote-on-warm-cache-error",
      "--warm-cache-no-promote",
      "--warm-cache-promotion-delay=2500",
    ];
    const parsed = parseDeployArgs(
      spelling === "legacy"
        ? args.map((arg) =>
            arg === "--warm-cache"
              ? "--experimental-warm-cdn-cache"
              : arg
                  .replace(/^--warm-cache-/, "--warm-cdn-")
                  .replace(
                    "--dangerously-promote-on-warm-cache-error",
                    "--dangerously-promote-on-cdn-warm-error",
                  ),
          )
        : args,
    );

    expect(parsed.warmCdnCache).toBe(true);
    expect(parsed.warmCdnTarget).toBe("https://app.example.com");
    expect(parsed.warmCdnConcurrency).toBe(6);
    expect(parsed.warmCdnTimeout).toBe(1500);
    expect(parsed.warmCdnRetries).toBe(0);
    expect(parsed.warmCdnDiscoveryTimeout).toBe(90_000);
    expect(parsed.warmCdnDiscoveryRetries).toBe(7);
    expect(parsed.warmCdnProbeTimeout).toBe(60_000);
    expect(parsed.warmCdnProbeRetries).toBe(4);
    expect(parsed.warmCdnCertify).toBe(true);
    expect(parsed.warmCdnReadinessTimeout).toBe(45_000);
    expect(parsed.warmCdnReadinessRetries).toBe(9);
    expect(parsed.warmCdnReadinessProbes).toBe(8);
    expect(parsed.warmCdnReadinessProbeDelay).toBe(750);
    expect(parsed.dangerouslyPromoteOnCdnWarmError).toBe(true);
    expect(parsed.warmCdnPromote).toBe(false);
    expect(parsed.warmCdnPromotionDelay).toBe(2500);
  });

  it.each(["--warm-cache-include-fallbacks", "--warm-cdn-include-fallbacks"])(
    "accepts the removed %s flag as a no-op",
    (flag) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(parseDeployArgs(["--warm-cache", flag])).toEqual(parseDeployArgs(["--warm-cache"]));
        expect(warn).toHaveBeenCalledOnce();
        expect(warn).toHaveBeenCalledWith(
          "[vinext] --warm-cache-include-fallbacks is deprecated and has no effect.",
        );
        expect(formatDeployHelp("cf")).not.toContain("include-fallbacks");
      } finally {
        warn.mockRestore();
      }
    },
  );

  it.each([
    "http://app.example.com",
    "https://app.example.com/path",
    "https://app.example.com?preview=1",
    "https://user@app.example.com",
    "https://app.example.com:8443",
    "not-a-url",
  ])("rejects invalid CDN warm target %s", (target) => {
    expect(() => parseDeployArgs(["--warm-cache", "--warm-cache-target", target])).toThrow(
      "--warm-cache-target expects an HTTPS origin",
    );
  });

  it("promotes warmed Worker versions by default", () => {
    expect(parseDeployArgs([]).warmCdnPromote).toBe(true);
  });

  it("parses the general no-promote flag and keeps the warmup-specific alias", () => {
    expect(parseDeployArgs(["--no-promote"]).warmCdnPromote).toBe(false);
    expect(parseDeployArgs(["--warm-cache-no-promote"]).warmCdnPromote).toBe(false);
    expect(formatDeployHelp("cf")).toContain("--no-promote");
  });

  it("allows the CDN warmup promotion delay to be set to zero", () => {
    expect(parseDeployArgs(["--warm-cache-promotion-delay=0"]).warmCdnPromotionDelay).toBe(0);
  });

  it("allows the staged-readiness probe delay to be set to zero", () => {
    expect(
      parseDeployArgs(["--warm-cache-readiness-probe-delay=0"]).warmCdnReadinessProbeDelay,
    ).toBe(0);
  });

  it("throws for invalid CDN warmup numeric flags", () => {
    expect(() => parseDeployArgs(["--warm-cache-concurrency=0"])).toThrow(
      '--warm-cache-concurrency expects a positive integer, but got "0".',
    );
    expect(() => parseDeployArgs(["--warm-cache-retries=-1"])).toThrow(
      '--warm-cache-retries expects a non-negative integer, but got "-1".',
    );
    expect(() => parseDeployArgs(["--warm-cache-discovery-timeout=0"])).toThrow(
      '--warm-cache-discovery-timeout expects a positive integer, but got "0".',
    );
    expect(() => parseDeployArgs(["--warm-cache-discovery-retries=-1"])).toThrow(
      '--warm-cache-discovery-retries expects a non-negative integer, but got "-1".',
    );
    expect(() => parseDeployArgs(["--warm-cache-probe-timeout=0"])).toThrow(
      '--warm-cache-probe-timeout expects a positive integer, but got "0".',
    );
    expect(() => parseDeployArgs(["--warm-cache-probe-retries=-1"])).toThrow(
      '--warm-cache-probe-retries expects a non-negative integer, but got "-1".',
    );
    expect(() => parseDeployArgs(["--warm-cache-readiness-timeout=0"])).toThrow(
      '--warm-cache-readiness-timeout expects a positive integer, but got "0".',
    );
    expect(() => parseDeployArgs(["--warm-cache-readiness-retries=-1"])).toThrow(
      '--warm-cache-readiness-retries expects a non-negative integer, but got "-1".',
    );
    expect(() => parseDeployArgs(["--warm-cache-readiness-probes=0"])).toThrow(
      '--warm-cache-readiness-probes expects a positive integer, but got "0".',
    );
    expect(() => parseDeployArgs(["--warm-cache-readiness-probes=1.5"])).toThrow(
      '--warm-cache-readiness-probes expects a positive integer, but got "1.5".',
    );
    expect(() => parseDeployArgs(["--warm-cache-readiness-probe-delay=-1"])).toThrow(
      '--warm-cache-readiness-probe-delay expects a non-negative integer, but got "-1".',
    );
    expect(() => parseDeployArgs(["--warm-cache-readiness-probe-delay=2147483648"])).toThrow(
      '--warm-cache-readiness-probe-delay must not exceed 2147483647 milliseconds, but got "2147483648".',
    );
    expect(() => parseDeployArgs(["--warm-cache-promotion-delay=-1"])).toThrow(
      '--warm-cache-promotion-delay expects a non-negative integer, but got "-1".',
    );
    expect(() => parseDeployArgs(["--warm-cache-promotion-delay=2147483648"])).toThrow(
      '--warm-cache-promotion-delay must not exceed 2147483647 milliseconds, but got "2147483648".',
    );
  });

  it("trims whitespace from --env value", () => {
    expect(parseDeployArgs(["--env", "  staging  "]).env).toBe("staging");
  });

  it("treats whitespace-only --env as undefined", () => {
    expect(parseDeployArgs(["--env", "   "]).env).toBeUndefined();
  });

  it("throws on unknown flags (strict mode)", () => {
    expect(() => parseDeployArgs(["--bogus"])).toThrow();
  });
});

// ─── detectProject ──────────────────────────────────────────────────────────

describe("detectProject", () => {
  it("detects App Router when app/ exists", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "app/page.tsx", "export default function Home() { return <div>hi</div> }");
    const info = detectProject(tmpDir);
    expect(info.isAppRouter).toBe(true);
    expect(info.isPagesRouter).toBe(false);
  });

  it("detects Pages Router when only pages/ exists", () => {
    mkdir(tmpDir, "pages");
    writeFile(tmpDir, "pages/index.tsx", "export default function Home() { return <div>hi</div> }");
    const info = detectProject(tmpDir);
    expect(info.isAppRouter).toBe(false);
    expect(info.isPagesRouter).toBe(true);
  });

  it("prefers App Router when both app/ and pages/ exist", () => {
    mkdir(tmpDir, "app");
    mkdir(tmpDir, "pages");
    const info = detectProject(tmpDir);
    expect(info.isAppRouter).toBe(true);
    expect(info.isPagesRouter).toBe(false);
  });

  it("detects neither when no app/ or pages/", () => {
    const info = detectProject(tmpDir);
    expect(info.isAppRouter).toBe(false);
    expect(info.isPagesRouter).toBe(false);
  });

  it("does not treat app or pages files as router directories", () => {
    writeFile(tmpDir, "app", "not a directory");
    writeFile(tmpDir, "pages", "not a directory");
    const info = detectProject(tmpDir);
    expect(info.isAppRouter).toBe(false);
    expect(info.isPagesRouter).toBe(false);
  });

  it("detects vite.config.ts", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "vite.config.ts", "export default {}");
    const info = detectProject(tmpDir);
    expect(info.hasViteConfig).toBe(true);
  });

  it("detects vite.config.mjs", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "vite.config.mjs", "export default {}");
    const info = detectProject(tmpDir);
    expect(info.hasViteConfig).toBe(true);
  });

  it("detects no vite config", () => {
    mkdir(tmpDir, "app");
    const info = detectProject(tmpDir);
    expect(info.hasViteConfig).toBe(false);
  });

  it("detects wrangler.jsonc", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "wrangler.jsonc", "{}");
    const info = detectProject(tmpDir);
    expect(info.hasWranglerConfig).toBe(true);
  });

  it("detects wrangler.toml", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "wrangler.toml", "[vars]");
    const info = detectProject(tmpDir);
    expect(info.hasWranglerConfig).toBe(true);
  });

  it("detects Wrangler independently of its executable shim", () => {
    mkdir(tmpDir, "app");
    writeWranglerPackageForTest(tmpDir);
    expect(detectProject(tmpDir).hasWrangler).toBe(true);
  });

  it("does not mistake the separate cf package for Wrangler", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "node_modules/cf/package.json", JSON.stringify({ name: "cf" }));
    writeFile(tmpDir, "node_modules/.bin/cf.exe", "");
    writeFile(tmpDir, "node_modules/.bin/cf.bunx", "");
    expect(detectProject(tmpDir).hasWrangler).toBe(false);
  });

  it("ignores a Wrangler the project only reaches through NODE_PATH", () => {
    // pnpm's bin shims put node_modules/.pnpm/node_modules on NODE_PATH. Node
    // reads NODE_PATH once at startup; re-run its path setup so this test
    // controls it.
    const hoisted = path.join(tmpDir, "hoisted");
    const project = path.join(tmpDir, "project");
    writeWranglerPackageForTest(hoisted);
    mkdir(project, "app");
    const originalNodePath = process.env.NODE_PATH;
    const setNodePath = (value: string | undefined) => {
      if (value === undefined) delete process.env.NODE_PATH;
      else process.env.NODE_PATH = value;
      (Module as unknown as { _initPaths(): void })._initPaths();
    };
    try {
      setNodePath(path.join(hoisted, "node_modules"));
      expect(detectProject(project).hasWrangler).toBe(false);
    } finally {
      setNodePath(originalNodePath);
    }
  });

  it("detects cloudflare.config.ts", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "cloudflare.config.ts", "export default {};");
    expect(detectProject(tmpDir).hasWranglerConfig).toBe(true);
  });

  it("detects worker/index.ts", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "worker/index.ts", "export default {}");
    const info = detectProject(tmpDir);
    expect(info.hasWorkerEntry).toBe(true);
  });

  it("detects worker/index.js", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "worker/index.js", "export default {}");
    const info = detectProject(tmpDir);
    expect(info.hasWorkerEntry).toBe(true);
  });

  it("derives project name from package.json", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "package.json", JSON.stringify({ name: "my-cool-app" }));
    const info = detectProject(tmpDir);
    expect(info.projectName).toBe("my-cool-app");
  });

  it("strips npm scope from project name", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "package.json", JSON.stringify({ name: "@org/my-app" }));
    const info = detectProject(tmpDir);
    expect(info.projectName).toBe("my-app");
  });

  it("sanitizes project name for Workers", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "package.json", JSON.stringify({ name: "My App_v2!" }));
    const info = detectProject(tmpDir);
    // Workers names: lowercase alphanumeric + hyphens
    expect(info.projectName).toBe("my-app-v2");
  });

  it("falls back to directory name when no package.json", () => {
    mkdir(tmpDir, "app");
    const info = detectProject(tmpDir);
    expect(info.projectName).toBe(path.basename(tmpDir));
  });

  it("detects ISR usage in App Router", () => {
    mkdir(tmpDir, "app");
    writeFile(
      tmpDir,
      "app/posts/page.tsx",
      `export const revalidate = 60;\nexport default function Posts() { return <div>posts</div> }`,
    );
    const info = detectProject(tmpDir);
    expect(info.hasISR).toBe(true);
  });

  it("does not detect ISR when no revalidate export", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "app/page.tsx", "export default function Home() { return <div>hi</div> }");
    const info = detectProject(tmpDir);
    expect(info.hasISR).toBe(false);
  });

  it("detects ISR for Pages Router getStaticProps", () => {
    mkdir(tmpDir, "pages");
    writeFile(
      tmpDir,
      "pages/index.tsx",
      "export async function getStaticProps() { return { props: {}, revalidate: 60 }; }",
    );
    const info = detectProject(tmpDir);
    expect(info.hasISR).toBe(true);
  });

  it("detects caching from cacheComponents", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "next.config.ts", "export default { cacheComponents: true };");
    expect(detectProject(tmpDir).hasISR).toBe(true);
  });

  it.each([
    ["export default { experimental: { cacheComponents: true } };", true],
    ["export default { cacheComponents: true, experimental: { cacheComponents: false } };", false],
  ])(
    "lets a legacy experimental.cacheComponents override the top-level key: %s",
    (config, expected) => {
      mkdir(tmpDir, "app");
      writeFile(tmpDir, "next.config.ts", config);
      expect(detectProject(tmpDir).hasISR).toBe(expected);
    },
  );
});

describe("route cacheability probe manifest deployment", () => {
  const cacheConfig = {
    cdn: {
      adapter: "cloudflare-cdn-adapter",
      capabilities: { routeCacheability: "probe-manifest" as const },
    },
  };

  it.each([
    [{ isAppRouter: true, isPagesRouter: false }, true],
    [{ isAppRouter: false, isPagesRouter: true }, true],
    [{ isAppRouter: false, isPagesRouter: false }, false],
  ])("requires the two-stage flow for router project %#", (project, expected) => {
    expect(projectRequiresRouteCacheabilityProbeManifest(project, cacheConfig)).toBe(expected);
  });

  it("does not require probing without a manifest-capable CDN adapter", () => {
    expect(
      projectRequiresRouteCacheabilityProbeManifest(
        { isAppRouter: false, isPagesRouter: true },
        null,
      ),
    ).toBe(false);
  });
});

// ─── generateWranglerConfig ─────────────────────────────────────────────────

describe("generateWranglerConfig", () => {
  it("generates valid JSON with required fields", () => {
    mkdir(tmpDir, "app");
    const info = detectProject(tmpDir);
    const config = generateWranglerConfig(info);
    const parsed = JSON.parse(config);

    expect(parsed.name).toBe(info.projectName);
    expect(parsed.compatibility_flags).toBeUndefined();
    expect(parsed.main).toBe("vinext/server/fetch-handler");
    expect(parsed.assets).toEqual({
      directory: "dist/client",
      html_handling: "none",
      not_found_handling: "none",
      binding: "ASSETS",
      run_worker_first: ["/*", "!/_next/static/*", "!/*/_next/static/*"],
    });
    expect(parsed.$schema).toBe("node_modules/wrangler/config-schema.json");
  });

  it("points Pages Router apps at the built-in fetch handler", () => {
    mkdir(tmpDir, "pages");
    writeFile(tmpDir, "pages/index.tsx", "export default function Page() { return null; }");
    const info = detectProject(tmpDir);
    const config = generateWranglerConfig(info);
    const parsed = JSON.parse(config);

    expect(parsed.main).toBe("vinext/server/fetch-handler");
  });

  it("sets compatibility_date to today", () => {
    mkdir(tmpDir, "app");
    const info = detectProject(tmpDir);
    const config = generateWranglerConfig(info);
    const parsed = JSON.parse(config);

    const today = new Date().toISOString().split("T")[0];
    expect(parsed.compatibility_date).toBe(today);
  });

  it("does not require a KV namespace for the default Response Store", () => {
    mkdir(tmpDir, "app");
    writeFile(
      tmpDir,
      "app/page.tsx",
      "export const revalidate = 30;\nexport default function() { return <div/> }",
    );
    const info = detectProject(tmpDir);
    const config = generateWranglerConfig(info);
    const parsed = JSON.parse(config);

    expect(parsed.kv_namespaces).toBeUndefined();
    expect(parsed.cache).toBeUndefined();
    expect(parsed.version_metadata).toBeUndefined();
  });

  it("omits KV namespace when KV caches are disabled", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "app/page.tsx", "export default function() { return <div/> }");
    const info = detectProject(tmpDir);
    const config = generateWranglerConfig(info, {
      dataCache: "none",
      cdnCache: "workers-cache",
      imageOptimization: "cloudflare-images",
    });
    const parsed = JSON.parse(config);

    expect(parsed.kv_namespaces).toBeUndefined();
  });

  it("includes assets.directory pointing to dist/client (required by wrangler 4.69+)", () => {
    mkdir(tmpDir, "app");
    const info = detectProject(tmpDir);
    const config = generateWranglerConfig(info);
    const parsed = JSON.parse(config);

    // Wrangler 4.69+ rejects assets blocks that lack `directory`.
    // The @cloudflare/vite-plugin always writes static assets to dist/client/.
    expect(parsed.assets.directory).toBe("dist/client");
  });

  it("includes Cloudflare Images binding for image optimization", () => {
    mkdir(tmpDir, "app");
    const info = detectProject(tmpDir);
    const config = generateWranglerConfig(info);
    const parsed = JSON.parse(config);

    expect(parsed.images).toBeDefined();
    expect(parsed.images.binding).toBe("IMAGES");
  });
});

describe("viteConfigHasCacheAdapter", () => {
  it("detects a data field assigned an adapter", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `import { kvDataAdapter } from "@vinext/cloudflare/cache/kv-data-adapter";
       export default { plugins: [vinext({ cache: { data: kvDataAdapter() } })] };`,
    );
    expect(viteConfigHasCacheAdapter(tmpDir)).toBe(true);
  });

  it("detects a cdn field assigned an adapter", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `export default { plugins: [vinext({ cache: { cdn: workersCacheCdnAdapter() } })] };`,
    );
    expect(viteConfigHasCacheAdapter(tmpDir)).toBe(true);
  });

  it("detects a hand-written descriptor object on the data field", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `export default {
         plugins: [vinext({ cache: { data: { adapter: "./x.js", options: {} } } })],
       };`,
    );
    expect(viteConfigHasCacheAdapter(tmpDir)).toBe(true);
  });

  it("detects a cache config returned by an adapter factory", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `export default { plugins: [vinext({ cache: responseStoreAdapter() })] };`,
    );
    expect(viteConfigHasCacheAdapter(tmpDir)).toBe(true);
  });

  it("returns false when the cache object is empty", () => {
    writeFile(tmpDir, "vite.config.ts", `export default { plugins: [vinext({ cache: {} })] };`);
    expect(viteConfigHasCacheAdapter(tmpDir)).toBe(false);
  });

  it("returns false when cdn/data are explicitly undefined", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `export default { plugins: [vinext({ cache: { cdn: undefined, data: undefined } })] };`,
    );
    expect(viteConfigHasCacheAdapter(tmpDir)).toBe(false);
  });

  it("returns false when there is no cache config at all", () => {
    writeFile(tmpDir, "vite.config.ts", `export default { plugins: [vinext()] };`);
    expect(viteConfigHasCacheAdapter(tmpDir)).toBe(false);
  });

  it("returns true (does not block) when there is no Vite config to inspect", () => {
    expect(viteConfigHasCacheAdapter(tmpDir)).toBe(true);
  });
});

describe("workerEntryHasCacheHandler", () => {
  it("detects a setCacheHandler call in worker/index.ts", () => {
    writeFile(
      tmpDir,
      "worker/index.ts",
      `import { setCacheHandler } from "vinext/shims/cache";
       setCacheHandler(new KVCacheHandler(env.VINEXT_KV_CACHE));`,
    );
    expect(workerEntryHasCacheHandler(tmpDir)).toBe(true);
  });

  it("detects a setDataCacheHandler call", () => {
    writeFile(
      tmpDir,
      "worker/index.ts",
      `import { setDataCacheHandler } from "vinext/shims/cache";
       setDataCacheHandler(handler);`,
    );
    expect(workerEntryHasCacheHandler(tmpDir)).toBe(true);
  });

  it("detects a setCdnCacheAdapter call", () => {
    writeFile(
      tmpDir,
      "worker/index.ts",
      `import { setCdnCacheAdapter } from "vinext/shims/cdn-cache";
       setCdnCacheAdapter(adapter);`,
    );
    expect(workerEntryHasCacheHandler(tmpDir)).toBe(true);
  });

  it("detects a setter in worker/index.js", () => {
    writeFile(
      tmpDir,
      "worker/index.js",
      `setCacheHandler(new KVCacheHandler(env.VINEXT_KV_CACHE));`,
    );
    expect(workerEntryHasCacheHandler(tmpDir)).toBe(true);
  });

  it("returns false when the Worker entry has no cache setter", () => {
    writeFile(tmpDir, "worker/index.ts", `export default { fetch() {} };`);
    expect(workerEntryHasCacheHandler(tmpDir)).toBe(false);
  });

  it("returns false when there is no Worker entry to inspect", () => {
    expect(workerEntryHasCacheHandler(tmpDir)).toBe(false);
  });
});

describe("viteConfigHasImageAdapter", () => {
  it("detects a configured image optimizer", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `export default { plugins: [vinext({ images: { optimizer: imagesOptimizer() } })] };`,
    );
    expect(viteConfigHasImageAdapter(tmpDir)).toBe(true);
  });

  it("returns false when image optimization is omitted", () => {
    writeFile(tmpDir, "vite.config.ts", `export default { plugins: [vinext()] };`);
    expect(viteConfigHasImageAdapter(tmpDir)).toBe(false);
  });

  it("returns false for an explicitly disabled optimizer", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `export default { plugins: [vinext({ images: { optimizer: undefined } })] };`,
    );
    expect(viteConfigHasImageAdapter(tmpDir)).toBe(false);
  });
});

describe("formatMissingCacheAdapterError", () => {
  it("names the data adapter builder and the KV namespace command", () => {
    const msg = formatMissingCacheAdapterError({});
    expect(msg).toContain("no cache adapter is configured");
    expect(msg).toContain("kvDataAdapter()");
    expect(msg).toContain("npx wrangler kv namespace create VINEXT_KV_CACHE");
  });

  it("points typed-config projects to their Cloudflare config instead of Wrangler", () => {
    const message = formatMissingCacheAdapterError({ typedConfig: true });
    expect(message).toContain("cloudflare.config.ts");
    expect(message).not.toContain("wrangler");
  });

  it("no longer references the cdn adapter", () => {
    const msg = formatMissingCacheAdapterError({});
    expect(msg).not.toContain("workersCacheCdnAdapter");
    expect(msg).not.toContain("cdn-adapter");
  });
});

describe("formatImageOptimizationHint", () => {
  it("points users to additive init configuration", () => {
    const message = formatImageOptimizationHint();
    expect(message).toContain("--image-optimization=cloudflare-images");
    expect(message).toContain("imagesOptimizer()");
    expect(message).toContain("IMAGES binding");
  });

  it("points typed-config projects to cloudflare.config.ts instead of Wrangler", () => {
    const message = formatImageOptimizationHint(true);
    expect(message).toContain("cloudflare.config.ts");
    expect(message).not.toContain("Wrangler");
  });

  it("does not suggest init for a --vite-config file", () => {
    const message = formatImageOptimizationHint(false, "/project/vite.web.config.ts");
    expect(message).toContain("imagesOptimizer() in\n  /project/vite.web.config.ts");
    expect(message).not.toContain("vinext init");
  });
});

describe("scanPublicFileRoutes", () => {
  it("rescans public files on each call instead of returning stale cached results", () => {
    mkdir(tmpDir, "public");
    writeFile(tmpDir, "public/first.txt", "one");

    expect(scanPublicFileRoutes(tmpDir)).toEqual(["/first.txt"]);

    writeFile(tmpDir, "public/nested/second.txt", "two");

    expect(scanPublicFileRoutes(tmpDir)).toEqual(["/first.txt", "/nested/second.txt"]);
  });

  it("scans the configured public directory and respects publicDir: false", () => {
    writeFile(tmpDir, "custom-public/custom.txt", "custom");
    writeFile(tmpDir, "public/default.txt", "default");

    expect(scanPublicFileRoutes(tmpDir, "custom-public")).toEqual(["/custom.txt"]);
    expect(scanPublicFileRoutes(tmpDir, false)).toEqual([]);
    // Vite's resolved config represents `publicDir: false` as an empty string.
    expect(scanPublicFileRoutes(tmpDir, "")).toEqual([]);
  });

  it("lists the files under every symlink to a directory without following a loop", () => {
    writeFile(tmpDir, "shared/logo.svg", "<svg />");
    mkdir(tmpDir, "public");
    fs.symlinkSync(path.join(tmpDir, "shared"), path.join(tmpDir, "public/a"), "junction");
    fs.symlinkSync(path.join(tmpDir, "shared"), path.join(tmpDir, "public/b"), "junction");
    fs.symlinkSync(path.join(tmpDir, "public"), path.join(tmpDir, "public/loop"), "junction");

    expect(scanPublicFileRoutes(tmpDir)).toEqual(["/a/logo.svg", "/b/logo.svg"]);
  });

  // Ported from Next.js: test/e2e/dynamic-routing/shared.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/dynamic-routing/shared.ts
  it("stores public-file routes as normalized request pathnames", () => {
    writeFile(tmpDir, "public/hello copy.txt", "space");
    writeFile(tmpDir, "public/hello+copy.txt", "plus");
    writeFile(tmpDir, "public/hello%20copy.txt", "percent");
    writeFile(tmpDir, "public/C#-notes.txt", "hash");

    // One key per file: an encoded variant such as /hello%20copy.txt for
    // public/hello copy.txt would let the double-encoded alias match.
    expect(scanPublicFileRoutes(tmpDir)).toEqual([
      "/C%23-notes.txt",
      "/hello copy.txt",
      "/hello%20copy.txt",
      "/hello+copy.txt",
    ]);
  });
});

describe("readPagesRouterEntrySource", () => {
  it("renders without request-level development asset URLs", () => {
    const content = readPagesResponseStageEntrySource();
    expect(content).toContain("pagesEntry.renderPage(");
    expect(content).not.toContain("clientEntryUrl");
    expect(content).not.toContain("clientPreambleUrl");
  });

  it("keeps Cloudflare dev _next/data URLs intact for Worker normalization", () => {
    const indexSource = fs.readFileSync(
      path.join(import.meta.dirname, "../packages/vinext/src/index.ts"),
      "utf8",
    );
    const delegation = indexSource.indexOf("if (hasCloudflarePlugin) return next();");
    const dataNormalization = indexSource.indexOf(
      "// ── `_next/data` normalization (Pages Router) ──────────────",
    );

    expect(delegation).toBeGreaterThanOrEqual(0);
    expect(dataNormalization).toBeGreaterThanOrEqual(0);
    expect(delegation).toBeLessThan(dataNormalization);
  });

  it("generates valid TypeScript", () => {
    const content = readPagesSingleEntrySource();
    expect(content).toContain("export default");
    expect(content).toContain("fetch(");
    expect(content).toContain("env?: PagesWorkerEnv");
    expect(content).toContain("ctx?: PagesWorkerExecutionContext");
    expect(content).toContain("Promise<Response>");
  });

  it("runs middleware before routing", () => {
    const content = readPagesRouterEntrySource();
    // Ordering is now enforced by runPagesRequest (the pipeline owner).
    // The worker entry wraps runMiddleware via the shared
    // wrapMiddlewareWithBasePath helper to re-add the basePath before
    // handing the request to the middleware function, then delegates via
    // runPagesRequest.
    expect(content).toContain('typeof runMiddleware === "function"');
    expect(content).toContain("wrapMiddlewareWithBasePath(");
    expect(content).toContain("const dataNorm = normalizeDataRequest(request)");
    expect(content).toContain("isDataRequest: isDataReq");
    expect(content).toContain("runPagesRequest(request, deps)");
  });

  it("applies next.config.js redirects before middleware", () => {
    const content = readPagesRouterEntrySource();
    // Ordering is now enforced by runPagesRequest. The worker passes
    // configRedirects as a dep and delegates to the pipeline owner.
    expect(content).toContain("configRedirects,");
    expect(content).toContain("runPagesRequest(request, deps)");
  });

  it("handles middleware redirects", () => {
    const content = readPagesRouterEntrySource();
    // Middleware redirect handling is now inside runPagesRequest.
    // The worker entry supplies a wrapped runMiddleware dep and checks result.type.
    expect(content).toContain('typeof runMiddleware === "function"');
    expect(content).toContain('result.type === "response"');
  });

  it("preserves responseHeaders on middleware redirect", () => {
    const content = readPagesRouterEntrySource();
    // responseHeaders handling is now inside runPagesRequest.
    // Verify the worker passes a wrapped runMiddleware dep (which carries responseHeaders).
    expect(content).toContain('typeof runMiddleware === "function"');
    expect(content).toContain("runPagesRequest(request, deps)");
  });

  it("handles middleware rewrites", () => {
    const content = readPagesRouterEntrySource();
    // Middleware rewrite handling is now inside runPagesRequest.
    // The worker entry supplies a wrapped runMiddleware dep and gets a {type:"response"} result.
    expect(content).toContain('typeof runMiddleware === "function"');
    expect(content).toContain("runPagesRequest(request, deps)");
  });

  // Ported from Next.js: test/e2e/middleware-rewrites/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-rewrites/test/index.test.ts
  it("proxies external middleware rewrites before local route handling", () => {
    const content = readPagesRouterEntrySource();
    // External proxy for middleware rewrites is now inside runPagesRequest.
    // The worker entry supplies a wrapped runMiddleware dep and delegates to the pipeline.
    expect(content).toContain('typeof runMiddleware === "function"');
    expect(content).toContain("runPagesRequest(request, deps)");
  });

  it("handles middleware access control responses", () => {
    const content = readPagesRouterEntrySource();
    // Access control (continue=false) is now inside runPagesRequest.
    // Worker supplies a wrapped runMiddleware dep.
    expect(content).toContain('typeof runMiddleware === "function"');
    expect(content).toContain("runPagesRequest(request, deps)");
  });

  it("applies next.config.js redirects", () => {
    const content = readPagesRouterEntrySource();
    // Redirect matching is now inside runPagesRequest.
    // Worker passes configRedirects and i18nConfig deps.
    expect(content).toContain("configRedirects,");
    expect(content).toContain("i18nConfig,");
    expect(content).toContain("runPagesRequest(request, deps)");
  });

  it("applies next.config.js rewrites (beforeFiles, afterFiles, fallback)", () => {
    const content = readPagesRouterEntrySource();
    // Rewrite handling is now inside runPagesRequest.
    // Worker passes configRewrites dep with all three phases.
    expect(content).toContain("configRewrites,");
    expect(content).toContain(
      'matchApiRoute: typeof matchApiRoute === "function" ? matchApiRoute : null',
    );
    expect(content).toContain(
      'matchPageRoute: typeof matchPageRoute === "function" ? matchPageRoute : null',
    );
    expect(content).toContain("runPagesRequest(request, deps)");
  });

  it("applies next.config.js custom headers", () => {
    const content = readPagesRouterEntrySource();
    // Config header application is now inside runPagesRequest.
    // Worker passes configHeaders dep.
    expect(content).toContain("configHeaders,");
    expect(content).toContain("runPagesRequest(request, deps)");
  });

  it("handles basePath stripping and clones the request with the stripped URL", () => {
    const content = readPagesRouterEntrySource();
    expect(content).toContain("basePath");
    expect(content).toContain('from "../utils/base-path.js"');
    expect(content).toContain("const stripped = stripBasePath(pathname, basePath);");
    // After stripping, clone with the stripped URL so runPagesRequest receives
    // a clean basePath-free request without dropping Worker metadata.
    expect(content).toContain("strippedUrl.pathname = stripped");
    expect(content).toContain("cloneRequestWithUrl(request, strippedUrl.toString())");
  });

  it("handles trailing slash normalization", () => {
    const content = readPagesRouterEntrySource();
    // Trailing slash normalization is now inside runPagesRequest.
    // Worker passes trailingSlash dep.
    expect(content).toContain("trailingSlash,");
    expect(content).toContain("runPagesRequest(request, deps)");
  });

  it("routes /api/ to handleApiRoute using resolved URL and forwards ctx", () => {
    const content = readPagesRouterEntrySource();
    const responseContent = readPagesResponseStageEntrySource();
    // API routing (including locale prefix stripping) is now inside runPagesRequest.
    // Worker supplies handleApi dep that wraps handleApiRoute with ctx.
    // Locale stripping, /api/ prefix check, and ctx forwarding are all inside the owner.
    expect(content).toContain("handleApi:");
    expect(responseContent).toContain('typeof pagesEntry.handleApiRoute !== "function"');
    expect(responseContent).toContain("pagesEntry.handleApiRoute(");
    expect(content).toContain("runPagesRequest(request, deps)");
  });

  it("preserves request metadata when stripping Pages Router basePath", () => {
    const content = readPagesRouterEntrySource();
    expect(content).toContain("cloneRequestWithUrl(request, strippedUrl.toString())");
  });

  it("includes error handling", () => {
    const content = readPagesRouterEntrySource();
    expect(content).toContain("catch (error)");
    expect(content).toContain("Internal Server Error");
  });

  it("includes image optimization handler", () => {
    const content = readPagesRouterEntrySource();
    expect(content).toContain("isImageOptimizationPath");
    // The Worker helper runs the configured optimizer, fetching an allowed
    // remote source as Next.js' default loader does (67ed4227b).
    expect(content).toContain("handleWorkerImageOptimization(");
    expect(readWorkerImageOptimizationSource()).toContain("handleConfiguredImageOptimization(");
    expect(content).toContain("registerConfiguredImageOptimizer(env)");
  });

  it("does not declare an Images binding in the Worker", () => {
    const content = readPagesRouterEntrySource();
    expect(content).toContain("type PagesWorkerEnv");
    expect(content).not.toContain("IMAGES");
    expect(content).toContain("ASSETS");
  });

  it("includes an open-redirect guard that rejects encoded backslash and slash", () => {
    const content = readPagesRouterEntrySource();
    expect(content).toContain("guardProtocolRelativeUrl");
    expect(content).toContain('from "./request-pipeline.js"');
    expect(content).toContain("guardProtocolRelativeUrl(pathname, url.search)");
  });

  it("delegates image transforms to the configured adapter", () => {
    const content = readPagesRouterEntrySource();
    expect(content).toContain("handleWorkerImageOptimization(");
    expect(readWorkerImageOptimizationSource()).toContain("handleConfiguredImageOptimization(");
    expect(content).toContain("assets.fetch(");
    expect(content).not.toContain("env.IMAGES");
  });

  it("re-enters the ASSETS binding after beforeFiles rewrites", () => {
    const content = readPagesRouterEntrySource();
    expect(content).toContain("serveFilesystemRoute: async");
    expect(content).toContain("fetchWorkerFilesystemRoute(");
    expect(content).toContain("assets.fetch(assetRequest)");
    expect(content).toContain("publicFiles");
  });

  it("exports the built-in fetch handler and router-specific worker entries", () => {
    const exportsMap = readVinextPackageExports();
    expect(hasPackageExport(exportsMap, "./client")).toBe(true);
    expect(hasPackageExport(exportsMap, "./server/fetch-handler")).toBe(true);
    expect(hasPackageExport(exportsMap, "./server/app-router-entry")).toBe(true);
    expect(hasPackageExport(exportsMap, "./server/app-rsc-combined-handler")).toBe(true);
    expect(hasPackageExport(exportsMap, "./server/pages-router-entry")).toBe(true);
    expect(hasPackageExport(exportsMap, "./server/request-stage")).toBe(true);
    expect(hasPackageExport(exportsMap, "./server/response-stage")).toBe(true);
  });

  it("exports internal deploy dependencies consumed by @vinext/cloudflare", () => {
    const exportsMap = readVinextPackageExports();
    expect(hasPackageExport(exportsMap, "./internal/build/run-prerender")).toBe(true);
    expect(hasPackageExport(exportsMap, "./internal/build/prerender-paths")).toBe(true);
    expect(hasPackageExport(exportsMap, "./internal/config/dotenv")).toBe(true);
    expect(hasPackageExport(exportsMap, "./internal/config/next-config")).toBe(true);
    expect(hasPackageExport(exportsMap, "./internal/config/prerender")).toBe(true);
    expect(hasPackageExport(exportsMap, "./internal/server/pregenerated-concrete-paths")).toBe(
      true,
    );
    expect(hasPackageExport(exportsMap, "./internal/utils/project")).toBe(true);
  });

  it("publishes a vinext peer range that includes matching prereleases", () => {
    const peerDependencies = readCloudflarePackagePeerDependencies();
    expect(peerDependencies.vinext).toBe("workspace:^");
  });

  it("merges middleware and config headers into responses with correct precedence", () => {
    const content = readPagesRouterEntrySource();
    // mergeHeaders is now called inside runPagesRequest.
    // The worker returns result.response directly from the pipeline result.
    expect(content).toContain("runPagesRequest(request, deps)");
    expect(content).toContain('result.type === "response"');
    expect(content).toContain("let response = result.response;");
  });

  it("mergeHeaders preserves multiple Set-Cookie headers from both middleware and response", () => {
    const response = new Response("body", {
      headers: [
        ["set-cookie", "resp=1; Path=/"],
        ["set-cookie", "resp=2; Path=/"],
        ["content-type", "text/html"],
      ],
    });
    const extraHeaders: Record<string, string | string[]> = {
      "set-cookie": ["mw=1; Path=/"],
      "x-custom": "from-middleware",
    };

    const merged = mergeHeaders(response, extraHeaders);
    const cookies = merged.headers.getSetCookie();
    expect(cookies).toContain("mw=1; Path=/");
    expect(cookies).toContain("resp=1; Path=/");
    expect(cookies).toContain("resp=2; Path=/");
    // Response takes precedence for non-Set-Cookie headers
    expect(merged.headers.get("content-type")).toBe("text/html");
    // Middleware-only headers are preserved
    expect(merged.headers.get("x-custom")).toBe("from-middleware");
  });

  it("mergeHeaders drops x-middleware-set-cookie and keeps Set-Cookie", () => {
    const response = new Response("body", {
      headers: [
        ["set-cookie", "resp=1; Path=/"],
        ["x-middleware-set-cookie", "resp=1; Path=/"],
      ],
    });
    const merged = mergeHeaders(response, {
      "set-cookie": ["mw=1; Path=/"],
      "x-middleware-set-cookie": "mw=1; Path=/",
      "x-custom": "from-middleware",
    });

    expect(merged.headers.get("x-middleware-set-cookie")).toBeNull();
    expect(merged.headers.getSetCookie()).toEqual(["mw=1; Path=/", "resp=1; Path=/"]);
    expect(merged.headers.get("x-custom")).toBe("from-middleware");
  });

  it("mergeHeaders drops the body for no-body middleware rewrite statuses", async () => {
    for (const status of [204, 205, 304]) {
      const response = new Response("body", {
        status: 200,
        headers: { "content-type": "text/plain", "content-length": "4" },
      });

      const merged = mergeHeaders(response, { "x-custom": "from-middleware" }, status);

      expect(merged.status).toBe(status);
      expect(merged.headers.get("x-custom")).toBe("from-middleware");
      expect(merged.headers.get("content-type")).toBeNull();
      expect(merged.headers.get("content-length")).toBeNull();
      expect(await merged.text()).toBe("");
    }
  });

  it("mergeHeaders cancels discarded body streams for no-body statuses", async () => {
    let started = false;
    let canceled = false;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          started = true;
          await new Promise((resolve) => setTimeout(resolve, 25));
          if (canceled) return;
          controller.enqueue(new TextEncoder().encode("hello"));
          controller.close();
        },
        cancel() {
          canceled = true;
        },
      }),
      {
        headers: {
          "content-type": "text/plain",
          "content-length": "5",
        },
      },
    );

    const merged = mergeHeaders(response, { "x-custom": "from-middleware" }, 204);

    expect(merged.status).toBe(204);
    expect(merged.headers.get("content-type")).toBeNull();
    expect(merged.headers.get("content-length")).toBeNull();
    expect(await merged.text()).toBe("");

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(started).toBe(true);
    expect(canceled).toBe(true);
  });

  it("mergeHeaders strips stale content-length only for tagged streamed Pages HTML", async () => {
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("hello"));
          controller.close();
        },
      }),
      {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-length": "1",
        },
      },
    ) as Response & { __vinextStreamedHtmlResponse?: boolean };
    response.__vinextStreamedHtmlResponse = true;

    const merged = mergeHeaders(response, { "x-custom": "from-middleware" });

    expect(merged.headers.get("content-length")).toBeNull();
    expect(merged.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(merged.headers.get("x-custom")).toBe("from-middleware");
    expect(await merged.text()).toBe("hello");
  });

  it("mergeHeaders strips middleware-provided content-length for untagged responses", async () => {
    const response = new Response("body", {
      status: 200,
      headers: {
        "content-type": "text/plain",
      },
    });

    const merged = mergeHeaders(response, {
      "content-length": "1",
      "x-custom": "from-middleware",
    });

    expect(merged.headers.get("content-length")).toBeNull();
    expect(merged.headers.get("content-type")).toBe("text/plain");
    expect(merged.headers.get("x-custom")).toBe("from-middleware");
    expect(await merged.text()).toBe("body");
  });

  it("mergeHeaders preserves response content-length over middleware content-length for untagged custom responses", async () => {
    const response = new Response(Buffer.from([1, 2, 3]), {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": "3",
      },
    });

    const merged = mergeHeaders(response, {
      "content-length": "1",
      "x-custom": "from-middleware",
    });

    expect(merged.headers.get("content-length")).toBe("3");
    expect(merged.headers.get("content-type")).toBe("application/octet-stream");
    expect(merged.headers.get("x-custom")).toBe("from-middleware");
    const body = Buffer.from(await merged.arrayBuffer());
    expect(body.equals(Buffer.from([1, 2, 3]))).toBe(true);
  });

  it("generated worker entry includes the no-body and streamed content-length merge guards", () => {
    const content = readPagesRouterEntrySource();
    // mergeHeaders (including no-body and streamed content-length guards) is
    // now called inside runPagesRequest. The worker delegates to the pipeline.
    expect(content).toContain("runPagesRequest(request, deps)");
    expect(content).toContain('result.type === "response"');
    expect(content).toContain("let response = result.response;");
  });

  it("finalizes only missing build-asset 404 responses", async () => {
    let canceled = false;
    const routed404 = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("rendered 404"));
        },
        cancel() {
          canceled = true;
        },
      }),
      {
        status: 404,
        headers: {
          "content-length": "12",
          "content-type": "text/html",
          "req-url-path": "/_next/static/build/_devMiddlewareManifest.json?foo=1",
        },
      },
    );

    const finalized = finalizeMissingStaticAssetResponse(routed404, true);
    expect(finalized.status).toBe(404);
    expect(finalized.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(finalized.headers.get("content-length")).toBeNull();
    expect(finalized.headers.get("req-url-path")).toBe(
      "/_next/static/build/_devMiddlewareManifest.json?foo=1",
    );
    expect(await finalized.text()).toBe("Not Found");
    await vi.waitFor(() => expect(canceled).toBe(true));

    const middlewareResponse = new Response("rewritten missing asset", { status: 200 });
    expect(finalizeMissingStaticAssetResponse(middlewareResponse, true)).toBe(middlewareResponse);

    const regular404 = new Response("rendered 404", { status: 404 });
    expect(finalizeMissingStaticAssetResponse(regular404, false)).toBe(regular404);
  });

  it("resolveStaticAssetSignal fetches and merges static asset responses with middleware status", async () => {
    const signalResponse = createStaticFileSignal("/logo/logo.svg", {
      status: 403,
      headers: new Headers([
        ["x-vinext-static-file", "/application-value.txt"],
        ["x-middleware", "blocked"],
        ["content-type", "text/plain"],
      ]),
    });

    const resolved = await resolveStaticAssetSignal(signalResponse, {
      fetchAsset: async (path) =>
        new Response("<svg />", {
          status: 200,
          headers: {
            "content-type": "image/svg+xml",
            "cache-control": "public, max-age=3600",
            "x-asset-path": path,
          },
        }),
    });

    expect(resolved).not.toBeNull();
    expect(resolved!.status).toBe(403);
    expect(resolved!.headers.get("content-type")).toBe("image/svg+xml");
    expect(resolved!.headers.get("x-middleware")).toBe("blocked");
    expect(resolved!.headers.get("x-vinext-static-file")).toBe("/application-value.txt");
    expect(resolved!.headers.get("x-asset-path")).toBe("/logo/logo.svg");
    expect(await resolved!.text()).toBe("<svg />");
  });

  it("does not trust an unmarked response carrying a forged static-file header", async () => {
    const response = new Response("route handler body", {
      headers: { "x-vinext-static-file": encodeURIComponent("/private.txt") },
    });
    let fetched = false;

    const resolved = await resolveStaticAssetSignal(response, {
      fetchAsset: async () => {
        fetched = true;
        return new Response("private asset");
      },
    });

    expect(resolved).toBeNull();
    expect(fetched).toBe(false);
    await expect(response.text()).resolves.toBe("route handler body");
  });

  it("preserves partial asset status over a middleware status override", async () => {
    const signalResponse = createStaticFileSignal("/asset.txt", {
      status: 403,
      headers: new Headers({
        "x-middleware": "blocked",
      }),
    });

    const resolved = await resolveStaticAssetSignal(signalResponse, {
      fetchAsset: async () =>
        new Response("par", {
          status: 206,
          headers: {
            "content-length": "3",
            "content-range": "bytes 0-2/7",
          },
        }),
    });

    expect(resolved).not.toBeNull();
    expect(resolved!.status).toBe(206);
    expect(resolved!.headers.get("content-length")).toBe("3");
    expect(resolved!.headers.get("content-range")).toBe("bytes 0-2/7");
    expect(resolved!.headers.get("x-middleware")).toBe("blocked");
    expect(await resolved!.text()).toBe("par");
  });

  it("retargets Worker assets without dropping conditional and range fields", () => {
    const source = new Request("https://example.com/rewrite", {
      method: "HEAD",
      headers: {
        "cache-control": "no-cache",
        "if-none-match": 'W/"asset"',
        "if-modified-since": "Sun, 26 Jul 2026 12:34:56 GMT",
        "if-range": '"asset"',
        range: "bytes=0-2",
      },
    });

    const assetRequest = createStaticAssetRequest("/asset.txt", source);
    expect(assetRequest.url).toBe("https://example.com/asset.txt");
    expect(assetRequest.method).toBe("HEAD");
    expect(Object.fromEntries(assetRequest.headers)).toEqual(Object.fromEntries(source.headers));
  });

  // Verified against Next.js 16.2.7 `next start` (webpack and Turbopack): the
  // request pathname decoded once names the file, so /a%2520b.txt serves
  // public/a%20b.txt, never public/a b.txt.
  it("fetches the public file a request pathname decodes to once", async () => {
    const files = ["/a b.txt", "/a%20b.txt", "/a#b.txt", "/a%23b.txt", "/a?b.txt", "/100%.txt"];
    const publicFiles = new Set(files.map(publicFileRouteKey));
    const assetUrlFor = async (pathname: string) => {
      const request = new Request(`https://example.com${pathname}?x=1`);
      const signal = resolvePublicFileRoute({
        pathname: new URL(request.url).pathname,
        middlewareContext: { headers: null, status: null },
        publicFiles,
        request,
      });
      let assetUrl: string | null = null;
      await resolveStaticAssetSignal(signal!, {
        async fetchAsset(assetPath) {
          assetUrl = createStaticAssetRequest(assetPath, request).url;
          return new Response("asset");
        },
      });
      return assetUrl;
    };

    // An asset binding decodes the URL pathname once to the file's name.
    expect(await assetUrlFor("/a%20b.txt")).toBe("https://example.com/a%20b.txt");
    expect(await assetUrlFor("/a%2520b.txt")).toBe("https://example.com/a%2520b.txt");
    expect(await assetUrlFor("/a%23b.txt")).toBe("https://example.com/a%23b.txt");
    expect(await assetUrlFor("/a%2523b.txt")).toBe("https://example.com/a%2523b.txt");
    // public/a%23b.txt shares its route key with a missing public/a%2523b.txt,
    // so this alias asks for that missing file, never for public/a%23b.txt.
    expect(await assetUrlFor("/a%252523b.txt")).toBe("https://example.com/a%252523b.txt");
    expect(await assetUrlFor("/x/..//a%20b.txt")).toBe("https://example.com/a%20b.txt");
    expect(await assetUrlFor("/a%3Fb.txt")).toBe("https://example.com/a%3Fb.txt");
    expect(await assetUrlFor("/100%25.txt")).toBe("https://example.com/100%25.txt");
  });

  it("retargets Worker assets with middleware's request header overrides", () => {
    const source = new Request("https://example.com/video.mp4", {
      method: "HEAD",
      headers: { range: "bytes=0-2", "if-none-match": '"original"' },
    });

    const assetRequest = createStaticAssetRequest(
      "/video.mp4",
      source,
      new Headers({ "if-none-match": '"replaced"' }),
    );
    expect(assetRequest.method).toBe("HEAD");
    expect(Object.fromEntries(assetRequest.headers)).toEqual({ "if-none-match": '"replaced"' });
  });

  it("passes a signal's request headers to the asset fetch", async () => {
    const requestHeaders = new Headers({ accept: "video/*" });
    const fetchAsset = vi.fn(async () => new Response("asset"));
    await resolveStaticAssetSignal(
      createStaticFileSignal("/video.mp4", { headers: null, status: null }, requestHeaders),
      { fetchAsset },
    );
    expect(fetchAsset).toHaveBeenCalledWith("/video.mp4", requestHeaders);
  });

  it("preserves x-middleware-request-* headers for prod request override handling", () => {
    const content = readPagesRouterEntrySource();
    // applyMiddlewareRequestHeaders is now called inside runPagesRequest.
    // The worker entry delegates to the pipeline owner via runPagesRequest.
    expect(content).toContain("runPagesRequest(request, deps)");
    expect(content).toContain('typeof runMiddleware === "function"');
  });

  it("handles external rewrites via proxyExternalRequest", () => {
    const content = readPagesRouterEntrySource();
    // External rewrite proxying is now inside runPagesRequest.
    // The worker entry delegates to the pipeline owner.
    expect(content).toContain("runPagesRequest(request, deps)");
    expect(content).toContain("configRewrites,");
  });

  it("guards renderPage with typeof check", () => {
    const content = readPagesResponseStageEntrySource();
    expect(content).toContain('typeof pagesEntry.renderPage !== "function"');
  });

  it("does not defer error page rendering for data requests", () => {
    const content = readPagesRouterEntrySource();
    // shouldDeferErrorPageOnMiss logic is now inside runPagesRequest.
    // The worker normalizes the build-ID-aware URL before the pipeline and
    // passes the trusted classification alongside matchPageRoute.
    expect(content).toContain("isDataReq,");
    expect(content).toContain("isDataRequest: isDataReq");
    expect(content).toContain(
      'matchPageRoute: typeof matchPageRoute === "function" ? matchPageRoute : null',
    );
    expect(content).toContain("runPagesRequest(request, deps)");
  });

  it("builds reqCtx before middleware runs", () => {
    const content = readPagesRouterEntrySource();
    // reqCtx is now built inside runPagesRequest before middleware.
    // The worker passes configRedirects and a wrapped runMiddleware dep; ordering is
    // guaranteed by the pipeline owner.
    expect(content).toContain("configRedirects,");
    expect(content).toContain('typeof runMiddleware === "function"');
    expect(content).toContain("runPagesRequest(request, deps)");
  });

  it("dispatches image optimization through the post-middleware filesystem phase", () => {
    const content = readPagesRouterEntrySource();
    const basePathPos = content.indexOf("const stripped = stripBasePath(pathname, basePath);");
    const filesystemPos = content.indexOf("serveFilesystemRoute: async");
    const imagePos = content.indexOf("isImageOptimizationPath(requestPathname)");
    expect(basePathPos).toBeGreaterThan(-1);
    expect(filesystemPos).toBeGreaterThan(-1);
    expect(imagePos).toBeGreaterThan(-1);
    expect(basePathPos).toBeLessThan(filesystemPos);
    expect(filesystemPos).toBeLessThan(imagePos);
    expect(content).not.toContain("isImageOptimizationPath(pathname)");
    expect(content).toContain("new URL(resolvedUrl, request.url)");
  });

  it("threads configured image widths and qualities into optimization validation", () => {
    const content = readPagesRouterEntrySource();
    expect(content).toContain("vinextConfig?.images?.deviceSizes ?? DEFAULT_DEVICE_SIZES");
    expect(content).toContain("vinextConfig?.images?.imageSizes ?? DEFAULT_IMAGE_SIZES");
    expect(content).toContain("qualities: vinextConfig.images.qualities");
    expect(content).toContain("allowedWidths,");
    expect(content).toContain("imageConfig,");
  });

  it("uses segment-boundary check before skipping redirect destination prefixing", () => {
    const content = readPagesRouterEntrySource();
    // Segment-boundary checks for redirect destination prefixing are now
    // inside runPagesRequest. The worker passes hadBasePath and basePath deps.
    expect(content).toContain("hadBasePath,");
    expect(content).toContain("basePath,");
    expect(content).toContain("runPagesRequest(request, deps)");
  });

  // Ported from Next.js: test/e2e/middleware-general/test/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/middleware-general/test/index.test.ts
  it("delegates missing static-asset classification to the shared router", () => {
    const content = readPagesRouterEntrySource();
    expect(content).toContain("assetPrefix: vinextConfig?.assetPrefix");
    expect(content).toContain("runPagesRequest(request, deps)");
    expect(content).toContain("let response = result.response;");
    expect(content).not.toContain("finalizeMissingStaticAssetResponse");
  });
});

describe("isServableFilesystemRoute", () => {
  it("serves only public files directly and build assets through rewrites", () => {
    const publicFiles = new Set(["/visible.txt", "/api/schema.json"]);
    expect(isServableFilesystemRoute("/visible.txt", "direct", "GET", publicFiles)).toBe(true);
    expect(isServableFilesystemRoute("/api/schema.json", "direct", "GET", publicFiles)).toBe(true);
    expect(
      isServableFilesystemRoute("/vinext-client-entry-manifest.json", "direct", "GET", publicFiles),
    ).toBe(false);
    expect(isServableFilesystemRoute("/_next/static/a.js", "direct", "GET", publicFiles)).toBe(
      false,
    );
    expect(isServableFilesystemRoute("/_next/static/a.js", "afterFiles", "GET", publicFiles)).toBe(
      true,
    );
  });

  // The pathname is authorized as the file a server serves when it decodes it
  // once, not only as the URL resolves it.
  it("rejects encoded separators that name a different file once decoded", () => {
    expect(
      isServableFilesystemRoute("/_next%5Cstatic%5Cprivate.json", "afterFiles", "GET", new Set()),
    ).toBe(false);

    const publicFiles = new Set([publicFileRouteKey("/a%2Fb.txt")]);
    expect(isServableFilesystemRoute("/a%2Fb.txt", "direct", "GET", publicFiles)).toBe(false);
    expect(isServableFilesystemRoute("/a%252Fb.txt", "direct", "GET", publicFiles)).toBe(true);
  });
});

describe("fetchWorkerFilesystemRoute", () => {
  // Like Next.js router-utils/filesystem.ts, rewrites resolve only public files
  // and the build asset tree, not arbitrary files in the deployment binding.
  it.each(["beforeFiles", "afterFiles", "fallback"] as const)(
    "rejects private destinations and encoded traversal during %s",
    async (phase) => {
      const fetchAsset = vi.fn(async () => new Response("private"));
      for (const pathname of [
        "/_vinext/static-cache/index.json",
        "/%5fvinext/static-cache/index.json",
        "/_next/static/../../_vinext/static-cache/index.json",
        "/_next/static/%2e%2e/%2e%2e/_vinext/static-cache/index.json",
        "/_next/static/..%2f..%2f_vinext/static-cache/index.json",
        "/_next/static/..%5c..%5c_vinext/static-cache/index.json",
      ]) {
        expect(
          await fetchWorkerFilesystemRoute(
            new Request("https://example.com/_next/static/original.js"),
            pathname,
            phase,
            fetchAsset,
            new Set(["/visible.txt"]),
          ),
        ).toBe(false);
      }
      expect(fetchAsset).not.toHaveBeenCalled();
    },
  );

  it.each(["beforeFiles", "afterFiles", "fallback"] as const)(
    "allows rewritten build assets with basePath and assetPrefix during %s",
    async (phase) => {
      const fetchAsset = vi.fn(async () => new Response("built asset"));
      expect(
        await fetchWorkerFilesystemRoute(
          new Request("https://example.com/source"),
          "/docs/cdn/_next/static/app.js",
          phase,
          fetchAsset,
          new Set(),
          "/docs",
          "/cdn",
        ),
      ).toBeInstanceOf(Response);
    },
  );

  it.each(["beforeFiles", "afterFiles", "fallback"] as const)(
    "fetches rewritten assets during %s",
    async (phase) => {
      const fetchAsset = vi.fn(
        async (request: Request) =>
          new Response(`asset:${new URL(request.url).pathname}`, {
            headers: { "content-type": "text/plain" },
          }),
      );
      const result = await fetchWorkerFilesystemRoute(
        new Request("https://example.com/sv/source?ignored=1"),
        "/file.txt",
        phase,
        fetchAsset,
        new Set(["/file.txt"]),
      );

      expect(result).toBeInstanceOf(Response);
      if (!(result instanceof Response)) return;
      await expect(result.text()).resolves.toBe("asset:/file.txt");
      expect(fetchAsset).toHaveBeenCalledOnce();
      expect(new URL(fetchAsset.mock.calls[0][0].url).search).toBe("");
    },
  );

  // Like Next.js' filesystem getItem, nothing resolves outside the basePath,
  // whether the request's own pathname or a rewrite destination.
  it.each(["direct", "beforeFiles", "afterFiles", "fallback"] as const)(
    "resolves nothing outside the basePath during %s",
    async (phase) => {
      const fetchAsset = vi.fn(async () => new Response("asset"));
      for (const pathname of ["/file.txt", "/_next/static/app.js"]) {
        expect(
          await fetchWorkerFilesystemRoute(
            new Request("https://example.com/docs/source"),
            pathname,
            phase,
            fetchAsset,
            new Set(["/file.txt"]),
            "/docs",
            "",
            false,
          ),
        ).toBe(false);
      }
      expect(fetchAsset).not.toHaveBeenCalled();
    },
  );

  // Next.js' built-in assetPrefix rewrite maps `${assetPrefix}/_next/*` into
  // the basePath, so a path assetPrefix outside it still reaches build assets.
  it("still resolves build assets under an assetPrefix outside the basePath", async () => {
    const fetchAsset = vi.fn(async () => new Response("asset"));
    const lookup = (pathname: string) =>
      fetchWorkerFilesystemRoute(
        new Request("https://example.com/cdn/source", { method: "POST" }),
        pathname,
        "direct",
        fetchAsset,
        new Set(["/cdn/file.txt"]),
        "/docs",
        "/cdn",
        false,
      );

    const result = await lookup("/cdn/_next/static/app.js");
    expect(result).not.toBe(false);
    expect((result as Response).status).toBe(405);
    expect(await lookup("/cdn/file.txt")).toBe(false);
    expect(await lookup("/_next/static/app.js")).toBe(false);
    expect(fetchAsset).toHaveBeenCalledOnce();
  });

  it("falls through on asset misses and preserves HEAD", async () => {
    const fetchAsset = vi.fn(async (request: Request) => {
      expect(request.method).toBe("HEAD");
      return new Response(null, { status: 404 });
    });
    const result = await fetchWorkerFilesystemRoute(
      new Request("https://example.com/source", { method: "HEAD" }),
      "/missing.txt",
      "afterFiles",
      fetchAsset,
      new Set(["/missing.txt"]),
    );

    expect(result).toBe(false);
    expect(fetchAsset).toHaveBeenCalledOnce();
  });

  it.each(["POST", "DELETE"])(
    "uses a bodyless HEAD probe before returning 405 for an existing asset on %s",
    async (method) => {
      const fetchAsset = vi.fn(async (request: Request) => {
        expect(request.method).toBe("HEAD");
        expect(request.body).toBeNull();
        return new Response(null, { status: 200 });
      });

      const sourceRequest =
        method === "POST"
          ? new Request("https://example.com/file.txt", {
              method: "POST",
              body: "must-not-forward",
            })
          : new Request("https://example.com/file.txt", { method: "DELETE" });
      const result = await fetchWorkerFilesystemRoute(
        sourceRequest,
        "/file.txt",
        "direct",
        fetchAsset,
        new Set(["/file.txt"]),
      );

      expect(result).toBeInstanceOf(Response);
      if (!(result instanceof Response)) return;
      expect(result.status).toBe(405);
      expect(result.headers.get("allow")).toBe("GET, HEAD");
      await expect(result.text()).resolves.toBe("Method Not Allowed");
    },
  );

  it("falls through after a HEAD probe misses for an unsupported method", async () => {
    const fetchAsset = vi.fn(async (request: Request) => {
      expect(request.method).toBe("HEAD");
      return new Response(null, { status: 404 });
    });

    await expect(
      fetchWorkerFilesystemRoute(
        new Request("https://example.com/missing.txt", { method: "POST" }),
        "/missing.txt",
        "direct",
        fetchAsset,
        new Set(["/missing.txt"]),
      ),
    ).resolves.toBe(false);
  });

  it("skips direct mutation probes when the pathname is not a public file", async () => {
    const fetchAsset = vi.fn(async () => new Response(null, { status: 200 }));

    await expect(
      fetchWorkerFilesystemRoute(
        new Request("https://example.com/checkout", { method: "POST", body: "order=1" }),
        "/checkout",
        "direct",
        fetchAsset,
        new Set(["/file.txt"]),
      ),
    ).resolves.toBe(false);
    expect(fetchAsset).not.toHaveBeenCalled();
  });

  it.each(["/hello%20copy.txt", "/hello copy.txt"])(
    "matches the decoded public-file inventory for %s",
    async (requestPathname) => {
      const fetchAsset = vi.fn(async () => new Response(null, { status: 200 }));

      const result = await fetchWorkerFilesystemRoute(
        new Request("https://example.com/hello%20copy.txt", { method: "POST" }),
        requestPathname,
        "direct",
        fetchAsset,
        new Set(["/hello copy.txt"]),
      );

      expect(result).toBeInstanceOf(Response);
      expect(fetchAsset).toHaveBeenCalledOnce();
    },
  );

  it("still probes direct built assets outside the public-file inventory", async () => {
    const fetchAsset = vi.fn(async () => new Response(null, { status: 200 }));

    const result = await fetchWorkerFilesystemRoute(
      new Request("https://example.com/_next/static/chunks/app.js", { method: "POST" }),
      "/_next/static/chunks/app.js",
      "direct",
      fetchAsset,
      new Set(),
    );

    expect(result).toBeInstanceOf(Response);
    expect(fetchAsset).toHaveBeenCalledOnce();
  });

  // run_worker_first sends direct public-file requests to the Worker, which
  // serves them after middleware has run.
  it.each(["GET", "HEAD"])("serves a direct %s for a public file", async (method) => {
    const fetchAsset = vi.fn(async (request: Request) => {
      expect(request.method).toBe(method);
      return new Response(method === "GET" ? "public" : null);
    });

    const result = await fetchWorkerFilesystemRoute(
      new Request("https://example.com/file.txt", { method }),
      "/file.txt",
      "direct",
      fetchAsset,
      new Set(["/file.txt"]),
    );

    expect(result).toBeInstanceOf(Response);
    expect(fetchAsset).toHaveBeenCalledOnce();
  });

  it.each(["GET", "POST"])(
    "does not serve a direct %s for a public file outside basePath",
    async (method) => {
      const fetchAsset = vi.fn(async () => new Response("public"));

      const result = await fetchWorkerFilesystemRoute(
        new Request("https://example.com/file.txt", { method }),
        "/file.txt",
        "direct",
        fetchAsset,
        new Set(["/file.txt"]),
        "/docs",
        "",
        false,
      );

      expect(result).toBe(false);
      expect(fetchAsset).not.toHaveBeenCalled();
    },
  );

  it("serves a public file a rewrite brings into basePath from outside it", async () => {
    const fetchAsset = vi.fn(async () => new Response("public"));

    // The destination's basePath decides, not the request's.
    const result = await fetchWorkerFilesystemRoute(
      new Request("https://example.com/source"),
      "/file.txt",
      "beforeFiles",
      fetchAsset,
      new Set(["/file.txt"]),
      "/docs",
      "",
      true,
    );

    expect(result).toBeInstanceOf(Response);
  });

  it.each(["direct", "afterFiles"] as const)(
    "serves a public file under /api during %s",
    async (phase) => {
      const fetchAsset = vi.fn(async () => new Response("{}"));

      const result = await fetchWorkerFilesystemRoute(
        new Request("https://example.com/api/schema.json"),
        "/api/schema.json",
        phase,
        fetchAsset,
        new Set(["/api/schema.json"]),
      );

      expect(result).toBeInstanceOf(Response);
      expect(fetchAsset).toHaveBeenCalledOnce();
    },
  );

  it("skips direct build-asset reads and API filesystem probes", async () => {
    const fetchAsset = vi.fn(async () => new Response("unexpected"));

    expect(
      await fetchWorkerFilesystemRoute(
        new Request("https://example.com/_next/static/chunks/app.js"),
        "/_next/static/chunks/app.js",
        "direct",
        fetchAsset,
        new Set(["/file.txt"]),
      ),
    ).toBe(false);
    expect(
      await fetchWorkerFilesystemRoute(
        new Request("https://example.com/source"),
        "/api/hello",
        "fallback",
        fetchAsset,
        new Set(["/file.txt"]),
      ),
    ).toBe(false);
    expect(fetchAsset).not.toHaveBeenCalled();
  });
});

// ─── Vite Config Generation ─────────────────────────────────────────────��───

describe("generateAppRouterViteConfig", () => {
  it("includes vinext and cloudflare plugins", () => {
    const content = generateAppRouterViteConfig();
    expect(content).toContain('import vinext from "vinext"');
    expect(content).toContain('from "@cloudflare/vite-plugin"');
    expect(content).toContain("vinext({");
    expect(content).toContain("cloudflare(");
  });

  it("configures viteEnvironment with name: rsc and childEnvironments for Workers", () => {
    const content = generateAppRouterViteConfig();
    expect(content).toContain('name: "rsc"');
    expect(content).toContain('childEnvironments: ["ssr"]');
  });
});

describe("generatePagesRouterViteConfig", () => {
  it("includes vinext and cloudflare plugins only", () => {
    const content = generatePagesRouterViteConfig();
    expect(content).toContain('import vinext from "vinext"');
    expect(content).toContain('from "@cloudflare/vite-plugin"');
    expect(content).toContain("vinext({");
    expect(content).toContain("cloudflare()");
    // Should NOT include RSC plugin
    expect(content).not.toContain("plugin-rsc");
  });
});

// ─── getMissingDeps ──────────────────────────────────────────────────────────

describe("getMissingDeps", () => {
  it("reports missing @vitejs/plugin-react", () => {
    mkdir(tmpDir, "pages");
    const info = detectProject(tmpDir);
    info.hasCloudflarePlugin = true;
    info.hasWrangler = true;

    const notResolvable = () => false;
    const missing = getMissingDeps(info, notResolvable);
    expect(missing).toContainEqual(expect.objectContaining({ name: "@vitejs/plugin-react" }));
  });

  it("reports missing @cloudflare/vite-plugin", () => {
    mkdir(tmpDir, "app");
    const info = detectProject(tmpDir);
    info.hasCloudflarePlugin = false;
    info.hasWrangler = true;
    info.hasRscPlugin = true;

    const missing = getMissingDeps(info);
    expect(missing).toContainEqual(expect.objectContaining({ name: "@cloudflare/vite-plugin" }));
  });

  it("reports missing wrangler", () => {
    mkdir(tmpDir, "app");
    const info = detectProject(tmpDir);
    info.hasCloudflarePlugin = true;
    info.hasWrangler = false;
    info.hasRscPlugin = true;

    const missing = getMissingDeps(info);
    expect(missing).toContainEqual(expect.objectContaining({ name: "wrangler" }));
  });

  it("does not require wrangler for a typed Cloudflare config", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "cloudflare.config.ts", "export default {};\n");
    const info = detectProject(tmpDir);
    info.hasCloudflarePlugin = true;
    info.hasWrangler = false;
    info.hasRscPlugin = true;

    expect(getMissingDeps(info, () => true)).not.toContainEqual(
      expect.objectContaining({ name: "wrangler" }),
    );
  });

  it("reports missing @vitejs/plugin-rsc for App Router", () => {
    mkdir(tmpDir, "app");
    const info = detectProject(tmpDir);
    info.hasCloudflarePlugin = true;
    info.hasWrangler = true;
    info.hasRscPlugin = false;

    const missing = getMissingDeps(info);
    expect(missing).toContainEqual(expect.objectContaining({ name: "@vitejs/plugin-rsc" }));
  });

  it("does not require @vitejs/plugin-rsc for Pages Router", () => {
    mkdir(tmpDir, "pages");
    const info = detectProject(tmpDir);
    info.hasCloudflarePlugin = true;
    info.hasWrangler = true;
    info.hasRscPlugin = false;

    const missing = getMissingDeps(info);
    expect(missing).not.toContainEqual(expect.objectContaining({ name: "@vitejs/plugin-rsc" }));
  });

  it("reports missing react-server-dom-webpack for App Router", () => {
    mkdir(tmpDir, "app");
    const info = detectProject(tmpDir);
    info.hasCloudflarePlugin = true;
    info.hasWrangler = true;
    info.hasRscPlugin = true;

    // Pass a resolver that always returns false to simulate rsdw not being installed.
    // (Vitest's createRequire finds rsdw via the monorepo root, so we can't rely
    // on filesystem isolation in tmpdir.)
    const notResolvable = () => false;
    const missing = getMissingDeps(info, notResolvable);
    expect(missing).toContainEqual(expect.objectContaining({ name: "react-server-dom-webpack" }));
  });

  it("does not require react-server-dom-webpack for Pages Router", () => {
    mkdir(tmpDir, "pages");
    const info = detectProject(tmpDir);
    info.hasCloudflarePlugin = true;
    info.hasWrangler = true;
    info.hasRscPlugin = false;

    const missing = getMissingDeps(info);
    expect(missing).not.toContainEqual(
      expect.objectContaining({ name: "react-server-dom-webpack" }),
    );
  });

  it("returns empty array when everything is installed", () => {
    mkdir(tmpDir, "app");
    const info = detectProject(tmpDir);
    info.hasCloudflarePlugin = true;
    info.hasWrangler = true;
    info.hasRscPlugin = true;

    // Pass a resolver that always returns true to simulate all packages installed.
    const allResolvable = () => true;
    const missing = getMissingDeps(info, allResolvable);
    expect(missing).toHaveLength(0);
  });
});

// ─── isPackageResolvable ─────────────────────────────────────────────────────

describe("isPackageResolvable", () => {
  it("returns true when package exists in node_modules", () => {
    // Create a proper resolvable package in the tmpdir
    const pkgDir = path.join(tmpDir, "node_modules", "fake-pkg");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "fake-pkg", version: "1.0.0", main: "index.js" }),
    );
    fs.writeFileSync(path.join(pkgDir, "index.js"), "");
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "test", version: "1.0.0" }),
    );

    expect(isPackageResolvable(tmpDir, "fake-pkg")).toBe(true);
  });

  it("returns false when package does not exist", () => {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "test", version: "1.0.0" }),
    );
    // no-such-package-xyz123 should never exist in any node_modules
    expect(isPackageResolvable(tmpDir, "no-such-package-xyz123")).toBe(false);
  });
});

// ─── viteConfigHasCloudflarePlugin ───────────────────────────────────────────

describe("viteConfigHasCloudflarePlugin", () => {
  it("returns true when vite.config.ts imports @cloudflare/vite-plugin", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
export default defineConfig({ plugins: [cloudflare()] });
`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(true);
  });

  it("returns true for App Router config with viteEnvironment", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `
import { cloudflare } from "@cloudflare/vite-plugin";
import vinext from "vinext";
import { defineConfig } from "vite";
export default defineConfig({
  plugins: [vinext(), cloudflare({ viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] } })],
});
`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(true);
  });

  it("returns false when vite.config.ts does not import @cloudflare/vite-plugin", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `
import vinext from "vinext";
import { defineConfig } from "vite";
export default defineConfig({ plugins: [vinext()] });
`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(false);
  });

  it("returns false for the minimal config generated by vinext init", () => {
    // init generates a local-dev-only config without the cloudflare plugin
    writeFile(
      tmpDir,
      "vite.config.ts",
      `import vinext from "vinext";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [vinext()],
});
`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(false);
  });

  it("returns true for vite.config.js", () => {
    writeFile(
      tmpDir,
      "vite.config.js",
      `
import { cloudflare } from "@cloudflare/vite-plugin";
export default { plugins: [cloudflare()] };
`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(true);
  });

  it("returns true for vite.config.mjs", () => {
    writeFile(
      tmpDir,
      "vite.config.mjs",
      `
import { cloudflare } from "@cloudflare/vite-plugin";
export default { plugins: [cloudflare()] };
`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(true);
  });

  it("returns true for a CommonJS vite.config.cjs", () => {
    writeFile(
      tmpDir,
      "vite.config.cjs",
      `const { cloudflare } = require("@cloudflare/vite-plugin");
module.exports = { plugins: [cloudflare()] };
`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(true);
  });

  it("returns true for an ESM namespace import", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `import * as CloudflareVitePlugin from "@cloudflare/vite-plugin";
import vinext from "vinext";
import * as Vite from "vite";

export default Vite.defineConfig({
  plugins: [
    vinext(),
    CloudflareVitePlugin.cloudflare({
      viteEnvironment: { childEnvironments: ["ssr"], name: "rsc" },
    }),
  ],
});
`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(true);
  });

  it("returns true for a namespace import preceded by a type-only import", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `import type { PluginConfig } from "@cloudflare/vite-plugin";
import * as CloudflareVitePlugin from "@cloudflare/vite-plugin";
const cfg: PluginConfig = {};
export default { plugins: [CloudflareVitePlugin.cloudflare(cfg)] };
`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(true);
  });

  it("returns true for a CommonJS namespace require", () => {
    writeFile(
      tmpDir,
      "vite.config.cjs",
      `const CloudflareVitePlugin = require("@cloudflare/vite-plugin");
module.exports = { plugins: [CloudflareVitePlugin.cloudflare()] };
`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(true);
  });

  it("returns false for a type-only namespace import or unused namespace import", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `import type * as CloudflareVitePlugin from "@cloudflare/vite-plugin";
const cloudflare = () => null;
export default { plugins: [cloudflare()] };
`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(false);

    writeFile(
      tmpDir,
      "vite.config.ts",
      `import * as CloudflareVitePlugin from "@cloudflare/vite-plugin";
const cloudflare = () => null;
export default { plugins: [cloudflare()] };
`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(false);
  });

  it.each(["cjs", "mts", "cts"])("detects a cache adapter in vite.config.%s", (extension) => {
    writeFile(
      tmpDir,
      `vite.config.${extension}`,
      `export default { plugins: [vinext({ cache: { data: kvDataAdapter() } })] };\n`,
    );
    expect(viteConfigHasCacheAdapter(tmpDir)).toBe(true);
  });

  it.each(["cjs", "mts", "cts"])(
    "detects a missing cache adapter in vite.config.%s",
    (extension) => {
      writeFile(tmpDir, `vite.config.${extension}`, `export default { plugins: [vinext()] };\n`);
      expect(viteConfigHasCacheAdapter(tmpDir)).toBe(false);
    },
  );

  it("returns false when cloudflare() only appears in a comment", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `import { cloudflare } from "@cloudflare/vite-plugin";
export default { plugins: [] }; // cloudflare()
`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(false);
  });

  it("returns false when an unrelated local cloudflare() function is called", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `import { cloudflare as cloudflarePlugin } from "@cloudflare/vite-plugin";
const cloudflare = () => null;
export default { plugins: [cloudflare()] };
`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(false);
  });

  it("uses Vite config precedence when multiple configs exist", () => {
    writeFile(tmpDir, "vite.config.ts", `// cloudflare()\n`);
    writeFile(
      tmpDir,
      "vite.config.js",
      `import { cloudflare } from "@cloudflare/vite-plugin";
export default { plugins: [cloudflare()] };
`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(true);
  });

  it("returns false when no vite config file exists", () => {
    // tmpDir has no vite config
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(false);
  });

  // The config is read as an AST: a `//` inside a string is not a comment, and
  // text that only looks like a call is not one.
  it("reads the call past a string that contains //", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `import { cloudflare } from "@cloudflare/vite-plugin";
const cdn = "//cdn.example.com"; export default { plugins: [cloudflare({ configPath: "./wrangler.jsonc" })] };
`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(true);
  });

  it("does not count a call written inside a string", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `import { cloudflare } from "@cloudflare/vite-plugin";
const hint = "add cloudflare() to plugins";
export default { plugins: [] };
`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(false);
  });

  it("detects default imports and inline requires of the plugin", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `import CloudflarePlugin from "@cloudflare/vite-plugin";
export default { plugins: [CloudflarePlugin["cloudflare"]()] };
`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(true);

    writeFile(
      tmpDir,
      "vite.config.ts",
      `module.exports = { plugins: [require("@cloudflare/vite-plugin").cloudflare()] };\n`,
    );
    expect(viteConfigHasCloudflarePlugin(tmpDir)).toBe(true);
  });

  it("reports a config that does not parse instead of calling it plugin-less", () => {
    writeFile(
      tmpDir,
      "vite.config.ts",
      `import { cloudflare } from "@cloudflare/vite-plugin";\nexport default { plugins: [cloudflare() };\n`,
    );
    expect(() => viteConfigHasCloudflarePlugin(tmpDir)).toThrow(/Could not parse vite\.config\.ts/);
  });
});

// ─── hasWranglerConfig ───────────────────────────────────────────────────────

describe("hasWranglerConfig", () => {
  it("returns true when wrangler.jsonc exists", () => {
    writeFile(tmpDir, "wrangler.jsonc", "{}");
    expect(hasWranglerConfig(tmpDir)).toBe(true);
  });

  it("returns true when wrangler.json exists", () => {
    writeFile(tmpDir, "wrangler.json", "{}");
    expect(hasWranglerConfig(tmpDir)).toBe(true);
  });

  it("returns true when wrangler.toml exists", () => {
    writeFile(tmpDir, "wrangler.toml", "");
    expect(hasWranglerConfig(tmpDir)).toBe(true);
  });

  it("returns true when cloudflare.config.ts exists", () => {
    writeFile(tmpDir, "cloudflare.config.ts", "export default {};");
    expect(hasWranglerConfig(tmpDir)).toBe(true);
  });

  it("returns false when none exist", () => {
    expect(hasWranglerConfig(tmpDir)).toBe(false);
  });
});

// ─── formatMissingCloudflarePluginError ─────────────────────────────────────

describe("formatMissingCloudflarePluginError", () => {
  it("includes viteEnvironment config when isAppRouter is true", () => {
    const msg = formatMissingCloudflarePluginError({ isAppRouter: true });
    expect(msg).toContain("viteEnvironment");
    expect(msg).toContain('childEnvironments: ["ssr"]');
  });

  it("omits viteEnvironment config when isAppRouter is false", () => {
    const msg = formatMissingCloudflarePluginError({ isAppRouter: false });
    expect(msg).not.toContain("viteEnvironment");
  });

  it("includes actual config file path when configFile is provided", () => {
    const msg = formatMissingCloudflarePluginError({
      isAppRouter: false,
      configFile: "/project/vite.config.mts",
    });
    expect(msg).toContain("/project/vite.config.mts");
  });

  it("does not suggest init when it would not update the config file", () => {
    const msg = formatMissingCloudflarePluginError({
      isAppRouter: false,
      configFile: "/project/vite.web.config.ts",
      initUpdatesConfig: false,
    });
    expect(msg).toContain("Add it to /project/vite.web.config.ts.");
    expect(msg).not.toContain("vinext init");
  });

  it("uses generic 'your Vite config' when configFile is undefined", () => {
    const msg = formatMissingCloudflarePluginError({ isAppRouter: false });
    expect(msg).toContain("your Vite config");
  });

  it("never hardcodes vite.config.ts when no configFile given", () => {
    const msg = formatMissingCloudflarePluginError({ isAppRouter: false });
    expect(msg).not.toMatch(/vite\.config\.ts/);
    expect(msg).not.toMatch(/vite\.config\.js/);
    expect(msg).not.toMatch(/vite\.config\.mjs/);
  });

  it("always starts with the [vinext] prefix", () => {
    const msg = formatMissingCloudflarePluginError({ isAppRouter: false });
    expect(msg).toMatch(/^\[vinext\] Missing @cloudflare\/vite-plugin/);
  });
});

describe("formatCloudflareViteEnvironmentError", () => {
  it("names the environment cloudflare() picked and the exact fix", () => {
    const msg = formatCloudflareViteEnvironmentError({
      workerEnvironments: ["my_app"],
      configFile: "/project/vite.config.ts",
    });
    expect(msg).toMatch(/^\[vinext\] /);
    expect(msg).toContain('"my_app" environment, not "rsc"');
    expect(msg).toContain("/project/vite.config.ts");
    expect(msg).toContain('viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] }');
  });

  it("falls back to 'your Vite config' without a configFile", () => {
    const msg = formatCloudflareViteEnvironmentError({ workerEnvironments: [] });
    expect(msg).toContain("your Vite config");
  });
});

// ─── ensureESModule ──────────────────────────────────────────────────────────

describe("ensureESModule", () => {
  it("adds 'type': 'module' when missing", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "package.json", JSON.stringify({ name: "test-app" }));

    const added = ensureESModule(tmpDir);
    expect(added).toBe(true);

    const pkg = JSON.parse(fs.readFileSync(path.join(tmpDir, "package.json"), "utf-8"));
    expect(pkg.type).toBe("module");
  });

  it("returns false when already has 'type': 'module'", () => {
    writeFile(tmpDir, "package.json", JSON.stringify({ name: "test-app", type: "module" }));

    const added = ensureESModule(tmpDir);
    expect(added).toBe(false);
  });

  it("returns false when no package.json", () => {
    const added = ensureESModule(tmpDir);
    expect(added).toBe(false);
  });

  it("preserves existing package.json fields", () => {
    writeFile(
      tmpDir,
      "package.json",
      JSON.stringify({
        name: "test-app",
        version: "1.0.0",
        dependencies: { react: "^19.0.0" },
      }),
    );

    ensureESModule(tmpDir);
    const pkg = JSON.parse(fs.readFileSync(path.join(tmpDir, "package.json"), "utf-8"));
    expect(pkg.name).toBe("test-app");
    expect(pkg.version).toBe("1.0.0");
    expect(pkg.dependencies.react).toBe("^19.0.0");
    expect(pkg.type).toBe("module");
  });
});

// ─── renameCJSConfigs ────────────────────────────────────────────────────────

describe("renameCJSConfigs", () => {
  it("renames postcss.config.js using module.exports to .cjs", () => {
    writeFile(tmpDir, "postcss.config.js", "module.exports = { plugins: {} };");

    const renamed = renameCJSConfigs(tmpDir);
    expect(renamed).toEqual([["postcss.config.js", "postcss.config.cjs"]]);
    expect(fs.existsSync(path.join(tmpDir, "postcss.config.cjs"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "postcss.config.js"))).toBe(false);
  });

  it("renames tailwind.config.js using require() to .cjs", () => {
    writeFile(
      tmpDir,
      "tailwind.config.js",
      `const plugin = require("tailwindcss/plugin");\nmodule.exports = {};`,
    );

    const renamed = renameCJSConfigs(tmpDir);
    expect(renamed).toEqual([["tailwind.config.js", "tailwind.config.cjs"]]);
  });

  // Next.js loads next.config.js as an ES module once the package is one, and
  // reads no next.config.cjs, so a CommonJS config moves there behind a
  // next.config.mjs that loads it. Next.js's harness failed on the CommonJS
  // configs of on-demand-prerender-error-boundary, compression, use-offline
  // and concurrent-router-queue after vinext init.
  it("keeps a CommonJS next.config.js loadable behind a next.config.mjs", async () => {
    writeFile(tmpDir, "package.json", JSON.stringify({ type: "module" }));
    writeFile(
      tmpDir,
      "next.config.js",
      `const path = require("node:path");\nmodule.exports = { distDir: path.join("build") };`,
    );

    const renamed = renameCJSConfigs(tmpDir);
    expect(renamed).toEqual([["next.config.js", "next.config.cjs"]]);
    expect(fs.existsSync(path.join(tmpDir, "next.config.js"))).toBe(false);
    const config = await import(pathToFileURL(path.join(tmpDir, "next.config.mjs")).href);
    expect(config.default).toEqual({ distDir: "build" });
  });

  it("leaves an ES module or an already-split next.config alone", () => {
    writeFile(tmpDir, "next.config.js", "export default { reactStrictMode: true };");
    expect(renameCJSConfigs(tmpDir)).toEqual([]);

    writeFile(tmpDir, "next.config.js", "module.exports = {};");
    writeFile(tmpDir, "next.config.mjs", "export default {};");
    expect(renameCJSConfigs(tmpDir)).toEqual([]);
    expect(fs.existsSync(path.join(tmpDir, "next.config.js"))).toBe(true);
  });

  it("does not rename ESM config files", () => {
    writeFile(tmpDir, "postcss.config.js", "export default { plugins: {} };");

    const renamed = renameCJSConfigs(tmpDir);
    expect(renamed).toEqual([]);
    expect(fs.existsSync(path.join(tmpDir, "postcss.config.js"))).toBe(true);
  });

  it("renames multiple CJS configs at once", () => {
    writeFile(tmpDir, "postcss.config.js", "module.exports = {};");
    writeFile(tmpDir, "tailwind.config.js", "module.exports = {};");
    writeFile(tmpDir, ".eslintrc.js", "module.exports = {};");

    const renamed = renameCJSConfigs(tmpDir);
    expect(renamed).toHaveLength(3);
    expect(renamed.map((r) => r[0])).toContain("postcss.config.js");
    expect(renamed.map((r) => r[0])).toContain("tailwind.config.js");
    expect(renamed.map((r) => r[0])).toContain(".eslintrc.js");
  });

  it("returns empty array when no CJS configs exist", () => {
    const renamed = renameCJSConfigs(tmpDir);
    expect(renamed).toEqual([]);
  });
});

// ─── detectProject: src/ directory support ──────────────────────────────────

describe("detectProject — src/ directory convention", () => {
  it("detects App Router when src/app/ exists", () => {
    mkdir(tmpDir, "src/app");
    writeFile(
      tmpDir,
      "src/app/page.tsx",
      "export default function Home() { return <div>hi</div> }",
    );
    const info = detectProject(tmpDir);
    expect(info.isAppRouter).toBe(true);
    expect(info.isPagesRouter).toBe(false);
  });

  it("detects Pages Router when only src/pages/ exists", () => {
    mkdir(tmpDir, "src/pages");
    writeFile(
      tmpDir,
      "src/pages/index.tsx",
      "export default function Home() { return <div>hi</div> }",
    );
    const info = detectProject(tmpDir);
    expect(info.isAppRouter).toBe(false);
    expect(info.isPagesRouter).toBe(true);
  });

  it("prefers App Router when both src/app/ and src/pages/ exist", () => {
    mkdir(tmpDir, "src/app");
    mkdir(tmpDir, "src/pages");
    const info = detectProject(tmpDir);
    expect(info.isAppRouter).toBe(true);
    expect(info.isPagesRouter).toBe(false);
  });

  it("prefers root-level app/ over src/app/", () => {
    mkdir(tmpDir, "app");
    mkdir(tmpDir, "src/app");
    const info = detectProject(tmpDir);
    expect(info.isAppRouter).toBe(true);
  });

  it("prefers root-level pages/ over src/pages/", () => {
    mkdir(tmpDir, "pages");
    mkdir(tmpDir, "src/pages");
    const info = detectProject(tmpDir);
    expect(info.isPagesRouter).toBe(true);
  });

  it("detects App Router from root app/ even when src/pages/ exists", () => {
    mkdir(tmpDir, "app");
    mkdir(tmpDir, "src/pages");
    const info = detectProject(tmpDir);
    expect(info.isAppRouter).toBe(true);
    expect(info.isPagesRouter).toBe(false);
  });

  it("detects ISR in src/app/ directory", () => {
    mkdir(tmpDir, "src/app");
    writeFile(
      tmpDir,
      "src/app/posts/page.tsx",
      `export const revalidate = 60;\nexport default function Posts() { return <div>posts</div> }`,
    );
    const info = detectProject(tmpDir);
    expect(info.isAppRouter).toBe(true);
    expect(info.hasISR).toBe(true);
  });

  it("does not detect ISR when src/app/ has no revalidate exports", () => {
    mkdir(tmpDir, "src/app");
    writeFile(
      tmpDir,
      "src/app/page.tsx",
      "export default function Home() { return <div>hi</div> }",
    );
    const info = detectProject(tmpDir);
    expect(info.isAppRouter).toBe(true);
    expect(info.hasISR).toBe(false);
  });

  it("detects MDX in src/app/ directory", () => {
    mkdir(tmpDir, "src/app");
    writeFile(tmpDir, "src/app/about/page.mdx", "# About\nHello world");
    const info = detectProject(tmpDir);
    expect(info.isAppRouter).toBe(true);
    expect(info.hasMDX).toBe(true);
  });

  it("detects MDX in src/pages/ directory", () => {
    mkdir(tmpDir, "src/pages");
    writeFile(tmpDir, "src/pages/about.mdx", "# About\nHello world");
    const info = detectProject(tmpDir);
    expect(info.isPagesRouter).toBe(true);
    expect(info.hasMDX).toBe(true);
  });

  it("detects neither when no app/, pages/, src/app/, or src/pages/", () => {
    mkdir(tmpDir, "src/lib");
    const info = detectProject(tmpDir);
    expect(info.isAppRouter).toBe(false);
    expect(info.isPagesRouter).toBe(false);
  });
});

// ─── detectProject: new fields ──────────────────────────────────────────────

describe("detectProject — new detection features", () => {
  it("detects hasTypeModule when package.json has type: module", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "package.json", JSON.stringify({ name: "test", type: "module" }));
    const info = detectProject(tmpDir);
    expect(info.hasTypeModule).toBe(true);
  });

  it("hasTypeModule is false when missing", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "package.json", JSON.stringify({ name: "test" }));
    const info = detectProject(tmpDir);
    expect(info.hasTypeModule).toBe(false);
  });

  it("detects MDX via .mdx files in app/", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "app/about/page.mdx", "# About\nHello world");
    const info = detectProject(tmpDir);
    expect(info.hasMDX).toBe(true);
  });

  it("detects MDX via @next/mdx in next.config", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "next.config.mjs", `import mdx from "@next/mdx";\nexport default mdx()({});`);
    const info = detectProject(tmpDir);
    expect(info.hasMDX).toBe(true);
  });

  it("hasMDX is false when no MDX usage", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "app/page.tsx", "export default function Home() { return <div/> }");
    const info = detectProject(tmpDir);
    expect(info.hasMDX).toBe(false);
  });

  it("detects CodeHike dependency", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "package.json", JSON.stringify({ dependencies: { codehike: "^1.0.0" } }));
    const info = detectProject(tmpDir);
    expect(info.hasCodeHike).toBe(true);
  });

  it("hasCodeHike is false when not a dependency", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "package.json", JSON.stringify({ dependencies: { react: "^19.0.0" } }));
    const info = detectProject(tmpDir);
    expect(info.hasCodeHike).toBe(false);
  });

  it("detects ISR and MDX from a single app/ tree walk", () => {
    // ISR (`export const revalidate`) and a `.mdx` file live in the same tree;
    // detection shares one recursive walk and reports both.
    mkdir(tmpDir, "app");
    writeFile(
      tmpDir,
      "app/posts/page.tsx",
      "export const revalidate = 60;\nexport default function() { return <div/> }",
    );
    writeFile(tmpDir, "app/about/page.mdx", "# About");
    const info = detectProject(tmpDir);
    expect(info.hasISR).toBe(true);
    expect(info.hasMDX).toBe(true);
  });
});

// ─── Generated Vite config with new features ────────────────────────────────

describe("generateAppRouterViteConfig — with project info", () => {
  it("delegates MDX to vinext plugin auto-injection (no separate mdx() call)", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "app/about/page.mdx", "# About");
    const info = detectProject(tmpDir);
    const config = generateAppRouterViteConfig(info);
    // MDX is now handled by the vinext plugin's auto-injection at runtime,
    // not by a separate mdx() call in the generated config.
    expect(config).toContain("vinext({");
    expect(config).toContain("auto-injects @mdx-js/rollup");
    expect(config).not.toContain('import mdx from "@mdx-js/rollup"');
  });

  it("does not include CodeHike plugins in generated config (handled by vinext plugin)", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "app/about/page.mdx", "# About");
    writeFile(tmpDir, "package.json", JSON.stringify({ dependencies: { codehike: "^1.0.0" } }));
    const info = detectProject(tmpDir);
    const config = generateAppRouterViteConfig(info);
    // CodeHike plugins are extracted from next.config at runtime by the vinext plugin
    expect(config).not.toContain("remarkCodeHike");
    expect(config).not.toContain("recmaCodeHike");
    expect(config).toContain("vinext({");
  });

  it("does not include tsconfig aliases in generated config (handled by plugin at runtime)", () => {
    mkdir(tmpDir, "app");
    writeFile(
      tmpDir,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { baseUrl: ".", paths: { "#/*": ["./*"] } },
      }),
    );
    const info = detectProject(tmpDir);
    const config = generateAppRouterViteConfig(info);
    expect(config).not.toContain('"#"');
  });

  // vinext does not stub native modules, so init writes no alias pointing at
  // a file that does not exist (#4196).
  it("does not alias native modules", () => {
    mkdir(tmpDir, "app");
    writeFile(
      tmpDir,
      "package.json",
      JSON.stringify({
        dependencies: { "@resvg/resvg-js": "^2.0.0", satori: "^0.13.2", sharp: "^0.34.0" },
      }),
    );
    const info = detectProject(tmpDir);
    const config = generateAppRouterViteConfig(info);
    expect(config).not.toContain("resolve:");
    expect(config).not.toContain("empty-stub");
  });

  it("still works without info (backward compatible)", () => {
    const config = generateAppRouterViteConfig();
    expect(config).toContain("vinext({");
    expect(config).toContain("cloudflare(");
    // Generated config no longer includes a separate mdx() import/call
    expect(config).not.toContain('import mdx from "@mdx-js/rollup"');
    expect(config).not.toContain("resolve:");
  });
});

describe("generatePagesRouterViteConfig", () => {
  it("generates the default config", () => {
    const config = generatePagesRouterViteConfig();
    expect(config).toContain("vinext({");
    expect(config).toContain("cloudflare()");
    expect(config).not.toContain("resolve:");
  });
});

// ─── getMissingDeps with MDX ─────────────────────────────────────────────────

describe("getMissingDeps — MDX", () => {
  it("reports @mdx-js/rollup when MDX detected but not installed", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "app/about/page.mdx", "# About");
    const info = detectProject(tmpDir);
    info.hasCloudflarePlugin = true;
    info.hasWrangler = true;
    info.hasRscPlugin = true;
    const missing = getMissingDeps(info, (root, pkg) => pkg !== "@mdx-js/rollup");
    expect(missing).toContainEqual(expect.objectContaining({ name: "@mdx-js/rollup" }));
  });

  it("does not report @mdx-js/rollup when it is resolvable", () => {
    mkdir(tmpDir, "app");
    writeFile(tmpDir, "app/about/page.mdx", "# About");
    const info = detectProject(tmpDir);
    info.hasCloudflarePlugin = true;
    info.hasWrangler = true;
    info.hasRscPlugin = true;

    const missing = getMissingDeps(info, () => true);
    expect(missing).not.toContainEqual(expect.objectContaining({ name: "@mdx-js/rollup" }));
  });
});

// ─── Integration: Full Detection of Real Fixtures ────────────────────────────

describe("detectProject on real fixtures", () => {
  const fixturesDir = path.resolve(import.meta.dirname, "../fixtures");

  it("detects app-router-cloudflare fixture correctly", () => {
    const cfApp = path.join(fixturesDir, "app-router-cloudflare");
    if (!fs.existsSync(cfApp)) return; // skip if not available

    const info = detectProject(cfApp);
    expect(info.isAppRouter).toBe(true);
    expect(info.hasViteConfig).toBe(true);
    expect(info.hasWranglerConfig).toBe(true);
    expect(info.hasWorkerEntry).toBe(true);
  });

  it("detects pages-router-cloudflare fixture correctly", () => {
    const cfPages = path.join(fixturesDir, "pages-router-cloudflare");
    if (!fs.existsSync(cfPages)) return; // skip if not available

    const info = detectProject(cfPages);
    expect(info.isPagesRouter).toBe(true);
    expect(info.hasViteConfig).toBe(true);
    expect(info.hasWranglerConfig).toBe(true);
    expect(info.hasWorkerEntry).toBe(true);
  });

  it("would report missing deps for non-cloudflare fixture", () => {
    const pagesBasic = path.join(fixturesDir, "pages-basic");
    if (!fs.existsSync(pagesBasic)) return;

    const info = detectProject(pagesBasic);
    // pages-basic doesn't have @cloudflare/vite-plugin or wrangler in its own node_modules
    // (it uses the hoisted root node_modules), but the check is per-project
    // The important thing: getMissingDeps respects the detected flags
    info.hasCloudflarePlugin = false;
    info.hasWrangler = false;
    const missing = getMissingDeps(info);
    expect(missing.length).toBeGreaterThan(0);
  });
});

// ─── Cloudflare _headers generation ─────────────────────────────────────────
// These tests exercise the same logic used by the vinext:cloudflare-build
// plugin's closeBundle hook to generate a _headers file for static asset
// caching on Cloudflare Workers.

describe("Cloudflare _headers file generation", () => {
  /** Replicates the _headers generation logic from the closeBundle hook. */
  function generateHeaders(clientDir: string, assetsDir = "_next/static"): void {
    const headersPath = path.join(clientDir, "_headers");
    if (!fs.existsSync(headersPath)) {
      const headersContent = [
        "# Cache content-hashed assets immutably (generated by vinext)",
        `/${assetsDir}/*`,
        "  Cache-Control: public, max-age=31536000, immutable",
        "",
      ].join("\n");
      fs.writeFileSync(headersPath, headersContent);
    }
  }

  it("generates _headers with correct Cloudflare format", () => {
    const clientDir = path.join(tmpDir, "dist", "client");
    fs.mkdirSync(clientDir, { recursive: true });

    generateHeaders(clientDir);

    const content = fs.readFileSync(path.join(clientDir, "_headers"), "utf-8");
    expect(content).toContain("/_next/static/*");
    expect(content).toContain("Cache-Control: public, max-age=31536000, immutable");
    // Verify Cloudflare _headers format: path on its own line, indented header below
    const lines = content.split("\n");
    const pathLine = lines.findIndex((l) => l === "/_next/static/*");
    expect(pathLine).toBeGreaterThanOrEqual(0);
    expect(lines[pathLine + 1]).toBe("  Cache-Control: public, max-age=31536000, immutable");
  });

  it("skips generation when _headers already exists", () => {
    const clientDir = path.join(tmpDir, "dist", "client");
    fs.mkdirSync(clientDir, { recursive: true });

    const userContent = "/custom/*\n  X-Custom: true\n";
    fs.writeFileSync(path.join(clientDir, "_headers"), userContent);

    generateHeaders(clientDir);

    const content = fs.readFileSync(path.join(clientDir, "_headers"), "utf-8");
    expect(content).toBe(userContent);
    expect(content).not.toContain("/_next/static/*");
  });

  it("respects custom assetsDir", () => {
    const clientDir = path.join(tmpDir, "dist", "client");
    fs.mkdirSync(clientDir, { recursive: true });

    generateHeaders(clientDir, "static");

    const content = fs.readFileSync(path.join(clientDir, "_headers"), "utf-8");
    expect(content).toContain("/static/*");
    expect(content).not.toContain("/_next/static/*");
  });

  it("ends with a trailing newline", () => {
    const clientDir = path.join(tmpDir, "dist", "client");
    fs.mkdirSync(clientDir, { recursive: true });

    generateHeaders(clientDir);

    const content = fs.readFileSync(path.join(clientDir, "_headers"), "utf-8");
    expect(content.endsWith("\n")).toBe(true);
  });
});

// ─── Client asset sidecar generation ────────────────────────────────────────

describe("client asset sidecar generation", () => {
  const manifestWithLazyChunks = {
    "virtual:vinext-app-browser-entry": {
      file: "assets/app-entry.js",
      isEntry: true,
      imports: ["node_modules/react/index.js"],
      dynamicImports: ["src/components/MermaidChart.tsx"],
    },
    "node_modules/react/index.js": { file: "assets/framework.js" },
    "src/components/MermaidChart.tsx": {
      file: "assets/mermaid-chart.js",
      isDynamicEntry: true,
      imports: ["node_modules/mermaid/dist/mermaid.js"],
    },
    "node_modules/mermaid/dist/mermaid.js": { file: "assets/mermaid-vendor.js" },
  };

  function writeClientBuild(root: string, manifest: Record<string, unknown>): string {
    const clientDir = path.join(root, "dist", "client");
    fs.mkdirSync(path.join(clientDir, ".vite"), { recursive: true });
    fs.writeFileSync(path.join(clientDir, ".vite", "manifest.json"), JSON.stringify(manifest));
    return clientDir;
  }

  function readGeneratedModule(filePath: string): Record<string, unknown> {
    const source = fs.readFileSync(filePath, "utf-8");
    return JSON.parse(source.slice("export default ".length, -2));
  }

  it("serializes runtime metadata as an importable module", () => {
    const source = buildPagesClientAssetsModule({
      clientEntry: "assets/entry.js",
      appBootstrapPreinitModules: ["/assets/framework.js"],
      ssrManifest: { "pages/index.tsx": ["assets/page.js"] },
      lazyChunks: ["assets/lazy.js"],
      dynamicPreloads: { "src/widget.tsx": ["assets/widget.js"] },
    });

    expect(source).toBe(
      'export default {"clientEntry":"assets/entry.js","appBootstrapPreinitModules":["/assets/framework.js"],"ssrManifest":{"pages/index.tsx":["assets/page.js"]},"lazyChunks":["assets/lazy.js"],"dynamicPreloads":{"src/widget.tsx":["assets/widget.js"]},"sharedChunks":[]};\n',
    );
  });

  it("serializes root-anchored App bootstrap preinit modules", () => {
    const clientDir = writeClientBuild(tmpDir, manifestWithLazyChunks);
    fs.writeFileSync(
      path.join(clientDir, "vinext-client-entry-manifest.json"),
      JSON.stringify({ appBrowserEntry: "assets/app-entry.js" }),
    );

    const metadata = computeClientRuntimeMetadata({
      clientDir,
      assetBase: "/",
      assetPrefix: "",
    });
    const sidecarPath = path.join(tmpDir, "vinext-client-assets.js");
    fs.writeFileSync(sidecarPath, buildPagesClientAssetsModule(metadata));

    expect(readGeneratedModule(sidecarPath).appBootstrapPreinitModules).toEqual([
      "/assets/framework.js",
    ]);
  });

  it("keeps lazy chunks base-relative while applying assetPrefix to dynamic preloads", () => {
    const clientDir = writeClientBuild(tmpDir, manifestWithLazyChunks);
    const metadata = computeClientRuntimeMetadata({
      clientDir,
      assetBase: "/docs/",
      assetPrefix: "/cdn-prefix",
    });

    expect(metadata.lazyChunks).toEqual([
      "docs/assets/mermaid-chart.js",
      "docs/assets/mermaid-vendor.js",
    ]);
    expect(metadata.dynamicPreloads?.["src/components/MermaidChart.tsx"]).toEqual([
      "cdn-prefix/_next/static/assets/mermaid-vendor.js",
      "cdn-prefix/_next/static/assets/mermaid-chart.js",
    ]);
  });

  it("writes a sidecar without mutating the worker entry", () => {
    const workerDir = path.join(tmpDir, "dist", "worker");
    fs.mkdirSync(workerDir, { recursive: true });
    const workerEntry = path.join(workerDir, "index.js");
    fs.writeFileSync(workerEntry, "// worker entry\nexport default { fetch() {} };");

    const sidecarPath = path.join(workerDir, "vinext-client-assets.js");
    fs.writeFileSync(sidecarPath, buildPagesClientAssetsModule({ lazyChunks: ["assets/lazy.js"] }));

    expect(fs.readFileSync(workerEntry, "utf-8")).toBe(
      "// worker entry\nexport default { fetch() {} };",
    );
    expect(readGeneratedModule(sidecarPath)).toEqual({ lazyChunks: ["assets/lazy.js"] });
  });

  it("does not let a later server environment overwrite client asset metadata", () => {
    const outputDir = path.join(tmpDir, "dist", "server");
    const sidecarPath = path.join(outputDir, "vinext-client-assets.js");
    const clientModule = buildPagesClientAssetsModule({
      clientEntry: "_next/static/chunks/index-abcd.js",
    });

    writePagesClientAssetsModuleIfMissing(outputDir, clientModule);
    writePagesClientAssetsModuleIfMissing(outputDir, buildPagesClientAssetsModule({}));

    expect(fs.readFileSync(sidecarPath, "utf-8")).toBe(clientModule);
  });

  it("resolves the Pages client entry for mixed app+pages builds", () => {
    const clientDir = writeClientBuild(tmpDir, manifestWithLazyChunks);
    const chunksDir = path.join(clientDir, "_next", "static", "chunks");
    fs.mkdirSync(chunksDir, { recursive: true });
    fs.writeFileSync(path.join(chunksDir, "vinext-client-entry-abcd.js"), "");

    const metadata = computeClientRuntimeMetadata({
      clientDir,
      assetBase: "/",
      assetPrefix: "",
      includeClientEntry: "pages-client-entry",
    });

    expect(metadata.clientEntryFile).toBe("_next/static/chunks/vinext-client-entry-abcd.js");
  });

  it("does not invent a Pages client entry for a pure App Router build", () => {
    const clientDir = writeClientBuild(tmpDir, manifestWithLazyChunks);
    const metadata = computeClientRuntimeMetadata({
      clientDir,
      assetBase: "/",
      assetPrefix: "",
      includeClientEntry: false,
    });

    expect(metadata.clientEntryFile).toBeUndefined();
  });
});

describe("detectPackageManager", () => {
  it("detects pnpm from pnpm-lock.yaml", () => {
    writeFile(tmpDir, "pnpm-lock.yaml", "");
    expect(detectPackageManager(tmpDir)).toBe("pnpm add -D");
    expect(detectPackageManagerName(tmpDir)).toBe("pnpm");
  });

  it("detects yarn from yarn.lock", () => {
    writeFile(tmpDir, "yarn.lock", "");
    expect(detectPackageManager(tmpDir)).toBe("yarn add -D");
    expect(detectPackageManagerName(tmpDir)).toBe("yarn");
  });

  it("detects bun from bun.lock (text format, Bun v1.0+)", () => {
    writeFile(tmpDir, "bun.lock", "");
    expect(detectPackageManager(tmpDir)).toBe("bun add -D");
    expect(detectPackageManagerName(tmpDir)).toBe("bun");
  });

  it("detects bun from bun.lockb (legacy binary format)", () => {
    writeFile(tmpDir, "bun.lockb", "");
    expect(detectPackageManager(tmpDir)).toBe("bun add -D");
    expect(detectPackageManagerName(tmpDir)).toBe("bun");
  });

  it("falls back to npm when no lock file is found", () => {
    // Clear the user-agent env var so the CI runner's package manager (pnpm)
    // doesn't leak into the fallback chain.
    const savedUA = process.env.npm_config_user_agent;
    delete process.env.npm_config_user_agent;
    try {
      expect(detectPackageManager(tmpDir)).toBe("npm install -D");
      expect(detectPackageManagerName(tmpDir)).toBe("npm");
    } finally {
      if (savedUA !== undefined) process.env.npm_config_user_agent = savedUA;
    }
  });

  it("walks up to parent directory to find lock file (monorepo root)", () => {
    writeFile(tmpDir, "bun.lock", "");
    const appDir = path.join(tmpDir, "apps", "web");
    fs.mkdirSync(appDir, { recursive: true });
    writeFile(appDir, "package.json", JSON.stringify({ name: "web" }));

    expect(detectPackageManager(appDir)).toBe("bun add -D");
    expect(detectPackageManagerName(appDir)).toBe("bun");
  });

  it("prefers the closest lock file when both child and parent have one", () => {
    writeFile(tmpDir, "bun.lock", "");
    const appDir = path.join(tmpDir, "apps", "web");
    fs.mkdirSync(appDir, { recursive: true });
    writeFile(appDir, "pnpm-lock.yaml", "");

    expect(detectPackageManager(appDir)).toBe("pnpm add -D");
    expect(detectPackageManagerName(appDir)).toBe("pnpm");
  });
});

// ─── findInNodeModules ───────────────────────────────────────────────────────

describe("findInNodeModules", () => {
  it("finds a package in the immediate node_modules", () => {
    mkdir(tmpDir, "node_modules/@cloudflare/vite-plugin");
    const result = findInNodeModules(tmpDir, "@cloudflare/vite-plugin");
    expect(result).toBe(toSlash(path.join(tmpDir, "node_modules", "@cloudflare", "vite-plugin")));
  });

  it("finds a binary in node_modules/.bin", () => {
    writeFile(tmpDir, "node_modules/.bin/wrangler", "#!/usr/bin/env node");
    const result = findInNodeModules(tmpDir, ".bin/wrangler");
    expect(result).toBe(toSlash(path.join(tmpDir, "node_modules", ".bin", "wrangler")));
  });

  it("returns null when not found anywhere", () => {
    expect(findInNodeModules(tmpDir, ".bin/wrangler")).toBeNull();
  });

  it("walks up to find package in monorepo root node_modules", () => {
    writeFile(tmpDir, "node_modules/.bin/wrangler", "#!/usr/bin/env node");
    const appDir = path.join(tmpDir, "apps", "web-next");
    fs.mkdirSync(appDir, { recursive: true });

    const result = findInNodeModules(appDir, ".bin/wrangler");
    expect(result).toBe(toSlash(path.join(tmpDir, "node_modules", ".bin", "wrangler")));
  });

  it("prefers the closest node_modules when both app and root have the package", () => {
    mkdir(tmpDir, "node_modules/@cloudflare/vite-plugin");
    const appDir = path.join(tmpDir, "apps", "web-next");
    mkdir(appDir, "node_modules/@cloudflare/vite-plugin");

    const result = findInNodeModules(appDir, "@cloudflare/vite-plugin");
    expect(result).toBe(toSlash(path.join(appDir, "node_modules", "@cloudflare", "vite-plugin")));
  });
});

// ─── domainCandidates ────────────────────────────────────────────────────────

describe("domainCandidates", () => {
  it("returns a single candidate for a bare domain", () => {
    expect(domainCandidates("example.com")).toEqual(["example.com"]);
  });

  it("starts from the shortest suffix for a simple subdomain", () => {
    expect(domainCandidates("shop.example.com")).toEqual(["example.com", "shop.example.com"]);
  });

  it("handles multi-part TLDs by trying progressively longer candidates", () => {
    expect(domainCandidates("shop.example.co.uk")).toEqual([
      "co.uk",
      "example.co.uk",
      "shop.example.co.uk",
    ]);
  });

  it("handles deeply nested subdomains", () => {
    expect(domainCandidates("a.b.c.example.com")).toEqual([
      "example.com",
      "c.example.com",
      "b.c.example.com",
      "a.b.c.example.com",
    ]);
  });
});

// ─── parseWranglerConfig — TPR fields ────────────────────────────────────────

describe("parseWranglerConfig — custom domain extraction", () => {
  it("extracts Worker name", () => {
    writeFile(tmpDir, "wrangler.jsonc", JSON.stringify({ name: "my-worker" }));
    const config = parseWranglerConfig(tmpDir);
    expect(config?.name).toBe("my-worker");
  });

  it("preserves account and KV namespace fields in JSON config", () => {
    writeFile(
      tmpDir,
      "wrangler.jsonc",
      JSON.stringify({
        account_id: "account-id",
        kv_namespaces: [{ binding: "VINEXT_KV_CACHE", id: "namespace-id" }],
      }),
    );

    expect(parseWranglerConfig(tmpDir)).toMatchObject({
      accountId: "account-id",
      kvNamespaceId: "namespace-id",
    });
  });

  it("preserves account and KV namespace fields in TOML config", () => {
    writeFile(
      tmpDir,
      "wrangler.toml",
      `account_id = "account-id"

[[kv_namespaces]]
binding = "VINEXT_CACHE"
id = "namespace-id"
`,
    );

    expect(parseWranglerConfig(tmpDir)).toMatchObject({
      accountId: "account-id",
      kvNamespaceId: "namespace-id",
    });
  });

  it("reads an explicit Wrangler config path", () => {
    writeFile(tmpDir, "dist/server/wrangler.json", JSON.stringify({ name: "generated-worker" }));
    const config = parseWranglerConfig(tmpDir, "dist/server/wrangler.json");
    expect(config?.name).toBe("generated-worker");
  });

  it("reads TPR's custom domain from an explicit Wrangler config path", () => {
    writeFile(tmpDir, "wrangler.jsonc", JSON.stringify({ name: "source-worker" }));
    writeFile(
      tmpDir,
      "dist/server/wrangler.json",
      JSON.stringify({
        name: "generated-worker",
        custom_domains: ["app.example.com"],
      }),
    );

    expect(parseWranglerConfig(tmpDir, "dist/server/wrangler.json")?.customDomain).toBe(
      "app.example.com",
    );
  });

  it("parses JSONC comments and trailing commas", () => {
    writeFile(
      tmpDir,
      "wrangler.jsonc",
      `{
        // Wrangler accepts JSONC comments and trailing commas.
        "name": "my-worker",
        "custom_domains": ["app.example.com",],
        "env": {
          "staging": {
            "name": "my-worker-staging",
            "custom_domains": ["staging.example.com",],
          },
        },
      }`,
    );

    const config = parseWranglerConfig(tmpDir);
    expect(config?.name).toBe("my-worker");
    expect(config?.customDomain).toBe("app.example.com");
    expect(config?.env?.staging).toEqual({
      name: "my-worker-staging",
      customDomain: "staging.example.com",
    });
  });

  it("extracts custom domain from routes array (string form)", () => {
    writeFile(tmpDir, "wrangler.jsonc", JSON.stringify({ routes: ["example.co.uk/*"] }));
    const config = parseWranglerConfig(tmpDir);
    expect(config?.customDomain).toBe("example.co.uk");
  });

  it("preserves route object domain precedence", () => {
    writeFile(
      tmpDir,
      "wrangler.jsonc",
      JSON.stringify({
        routes: [{ pattern: "app.example.com/*", zone_name: "example.com" }],
      }),
    );
    expect(parseWranglerConfig(tmpDir)?.customDomain).toBe("example.com");

    writeFile(
      tmpDir,
      "wrangler.toml",
      `[[routes]]
zone_name = "example.com"
pattern = "toml.example.com/*"
`,
    );
    fs.rmSync(path.join(tmpDir, "wrangler.jsonc"));
    expect(parseWranglerConfig(tmpDir)?.customDomain).toBe("toml.example.com");
  });

  it("extracts custom domain from custom_domains array", () => {
    writeFile(tmpDir, "wrangler.json", JSON.stringify({ custom_domains: ["shop.example.com.au"] }));
    const config = parseWranglerConfig(tmpDir);
    expect(config?.customDomain).toBe("shop.example.com.au");
  });

  it("ignores workers.dev domains", () => {
    writeFile(tmpDir, "wrangler.json", JSON.stringify({ routes: ["my-app.workers.dev/*"] }));
    const config = parseWranglerConfig(tmpDir);
    expect(config?.customDomain).toBeUndefined();
  });

  it("extracts environment Worker names and custom domains", () => {
    writeFile(
      tmpDir,
      "wrangler.jsonc",
      JSON.stringify({
        name: "my-worker",
        env: {
          staging: {
            name: "my-worker-staging-custom",
            custom_domains: ["staging.example.com"],
          },
        },
      }),
    );

    const config = parseWranglerConfig(tmpDir);
    expect(config?.env?.staging).toEqual({
      name: "my-worker-staging-custom",
      customDomain: "staging.example.com",
    });
  });

  it("extracts environment custom domains from TOML route arrays", () => {
    writeFile(
      tmpDir,
      "wrangler.toml",
      `
name = "my-worker"

[env.staging]
routes = ["staging.example.com/*"]
`,
    );

    const config = parseWranglerConfig(tmpDir);
    expect(config?.env?.staging?.customDomain).toBe("staging.example.com");
  });

  it("extracts environment custom domains from TOML route blocks", () => {
    writeFile(
      tmpDir,
      "wrangler.toml",
      `
name = "my-worker"

[env.staging]
name = "my-worker-staging"

[[env.staging.routes]]
pattern = "staging.example.com/*"
`,
    );

    const config = parseWranglerConfig(tmpDir);
    expect(config?.env?.staging).toEqual({
      name: "my-worker-staging",
      customDomain: "staging.example.com",
    });
  });
});

// ─── CDN warmup Worker version overrides ───────────────────────────────────

describe("resolveWorkerNameForVersionOverride", () => {
  it("uses the top-level Worker name for production", () => {
    writeFile(tmpDir, "wrangler.jsonc", JSON.stringify({ name: "my-worker" }));
    expect(resolveWorkerNameForVersionOverride(parseWranglerConfig(tmpDir), {})).toBe("my-worker");
  });

  it("uses the CLI Worker name exactly when provided", () => {
    writeFile(tmpDir, "wrangler.jsonc", JSON.stringify({ name: "config-worker" }));
    expect(
      resolveWorkerNameForVersionOverride(parseWranglerConfig(tmpDir), {
        name: "cli-worker",
        env: "staging",
      }),
    ).toBe("cli-worker");
  });

  it("appends the target environment for Wrangler legacy environments", () => {
    writeFile(tmpDir, "wrangler.jsonc", JSON.stringify({ name: "my-worker" }));
    expect(
      resolveWorkerNameForVersionOverride(parseWranglerConfig(tmpDir), { env: "staging" }),
    ).toBe("my-worker-staging");
  });

  it("uses env-specific Worker names for Wrangler legacy environments", () => {
    writeFile(
      tmpDir,
      "wrangler.jsonc",
      JSON.stringify({
        name: "my-worker",
        env: { staging: { name: "custom-staging-worker" } },
      }),
    );
    expect(
      resolveWorkerNameForVersionOverride(parseWranglerConfig(tmpDir), { env: "staging" }),
    ).toBe("custom-staging-worker");
  });

  it("keeps the service name for Wrangler service environments", () => {
    writeFile(
      tmpDir,
      "wrangler.jsonc",
      JSON.stringify({
        name: "my-worker",
        legacy_env: false,
        env: { staging: {} },
      }),
    );
    expect(
      resolveWorkerNameForVersionOverride(parseWranglerConfig(tmpDir), { env: "staging" }),
    ).toBe("my-worker");
  });
});

describe("getZeroPercentStagingTraffic", () => {
  it("stages beside the sole 100% version and replaces stale 0% versions", () => {
    expect(
      getZeroPercentStagingTraffic(
        {
          deploymentId: null,
          versions: [
            { versionId: "11111111-1111-4111-8111-111111111111", percentage: 100 },
            { versionId: "33333333-3333-4333-8333-333333333333", percentage: 0 },
          ],
          output: "{}",
        },
        "22222222-2222-4222-8222-222222222222",
      ),
    ).toEqual([
      { versionId: "11111111-1111-4111-8111-111111111111", percentage: 100 },
      { versionId: "22222222-2222-4222-8222-222222222222", percentage: 0 },
    ]);
  });

  it("does not stage over an active traffic split", () => {
    expect(
      getZeroPercentStagingTraffic(
        {
          deploymentId: null,
          versions: [
            { versionId: "11111111-1111-4111-8111-111111111111", percentage: 50 },
            { versionId: "33333333-3333-4333-8333-333333333333", percentage: 50 },
          ],
          output: "{}",
        },
        "22222222-2222-4222-8222-222222222222",
      ),
    ).toBeNull();
  });

  it("does not stage the uploaded version when it is already the current deployment", () => {
    expect(
      getZeroPercentStagingTraffic(
        {
          deploymentId: null,
          versions: [{ versionId: "22222222-2222-4222-8222-222222222222", percentage: 100 }],
          output: "{}",
        },
        "22222222-2222-4222-8222-222222222222",
      ),
    ).toBeNull();
  });
});

describe("resolveVersionAnnotations", () => {
  const ci = { CI: "true" };
  const git = (args: string[]) => {
    if (args.join(" ") === "rev-parse --short HEAD") return "0123456\n";
    if (args.join(" ") === "log -1 --format=%B")
      return "Fix the header\n\nKeep the logo aligned.\n";
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
  const noGit = () => {
    throw new Error("not a git repository");
  };

  it("defaults to the short HEAD SHA and commit message in CI, like cf previews deploy", () => {
    expect(resolveVersionAnnotations("/app", {}, ci, git)).toEqual({
      message: "Fix the header\n\nKeep the logo aligned.",
      tag: "0123456",
    });
    expect(resolveVersionAnnotations("/app", {}, { CI: "1" }, git).tag).toBe("0123456");
  });

  it("adds no defaults outside CI or without a Git checkout", () => {
    expect(resolveVersionAnnotations("/app", {}, {}, git)).toEqual({});
    expect(resolveVersionAnnotations("/app", {}, { CI: "false" }, git)).toEqual({});
    expect(resolveVersionAnnotations("/app", {}, ci, noGit)).toEqual({});
  });

  it("prefers explicit values and omits explicitly empty ones", () => {
    expect(
      resolveVersionAnnotations("/app", { message: "Release 2", tag: "v2" }, {}, noGit),
    ).toEqual({ message: "Release 2", tag: "v2" });
    expect(resolveVersionAnnotations("/app", { message: "", tag: "" }, ci, git)).toEqual({});
  });
});

describe("Wrangler deploy annotations", () => {
  it.each([
    ["4.66.0", true],
    ["4.153.0", true],
    ["5.0.0", true],
    ["4.65.9", false],
    ["3.114.0", false],
    [undefined, true],
  ])("detects Wrangler %s annotation support", (version, supported) => {
    expect(wranglerSupportsVersionAnnotations(version)).toBe(supported);
  });

  it("rejects explicit values only for older Wrangler versions", () => {
    expect(() => assertWranglerDeployAnnotations({ tag: "v2" }, "4.65.0")).toThrow(
      "--message and --tag require Wrangler 4.66.0 or newer (found 4.65.0).",
    );
    expect(() => assertWranglerDeployAnnotations({ message: "", tag: "" }, "4.65.0")).not.toThrow();
    expect(() => assertWranglerDeployAnnotations({}, "4.65.0")).not.toThrow();
    expect(() => assertWranglerDeployAnnotations({ tag: "v2" }, "4.66.0")).not.toThrow();
  });
});
