/**
 * Assets-only deploys of a static export (cloudflare/vinext#566).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createRequire } from "node:module";
import {
  convertBuildOutputWorkerToStaticExport,
  createStaticExportWranglerConfig,
  findWranglerConfigFile,
  writeStaticExportWranglerConfig,
} from "../packages/cloudflare/src/static-export-deploy.js";
import { resolveProjectWranglerPath } from "../packages/vinext/src/utils/project-wrangler.js";

// The repo root does not install Wrangler; a Cloudflare project gets it as the
// peer of @cloudflare/vite-plugin. Resolve it from the cf-app-basic fixture the
// way `vinext deploy` resolves a project's Wrangler, only when a test reads TOML.
const CF_FIXTURE = path.resolve(import.meta.dirname, "fixtures/cf-app-basic");
function readRawConfig(args: { config: string }): { rawConfig: unknown } {
  const wranglerPath = resolveProjectWranglerPath(CF_FIXTURE);
  if (!wranglerPath) {
    throw new Error(
      `Wrangler is not installed for ${CF_FIXTURE} (it comes with @cloudflare/vite-plugin). Run \`pnpm install\` at the repo root so the fixture's dependencies are linked.`,
    );
  }
  const wrangler = createRequire(wranglerPath)(wranglerPath) as {
    experimental_readRawConfig: (args: { config: string }) => { rawConfig: unknown };
  };
  return wrangler.experimental_readRawConfig(args);
}

describe("createStaticExportWranglerConfig", () => {
  it("keeps identity, routing and asset serving, and drops the Worker and its bindings", () => {
    const config = createStaticExportWranglerConfig(
      {
        $schema: "node_modules/wrangler/config-schema.json",
        name: "docs",
        account_id: "abc",
        main: "./worker/index.ts",
        compatibility_date: "2026-09-15",
        compatibility_flags: ["nodejs_compat"],
        routes: [{ pattern: "docs.example.com", custom_domain: true }],
        workers_dev: false,
        assets: {
          binding: "ASSETS",
          directory: "./dist/client",
          html_handling: "force-trailing-slash",
          not_found_handling: "404-page",
          run_worker_first: true,
        },
        images: { binding: "IMAGES" },
        kv_namespaces: [{ binding: "VINEXT_CACHE", id: "kv" }],
        vars: { FOO: "bar" },
      },
      "../../dist/client",
    );

    expect(config).toEqual({
      name: "docs",
      account_id: "abc",
      compatibility_date: "2026-09-15",
      compatibility_flags: ["nodejs_compat"],
      routes: [{ pattern: "docs.example.com", custom_domain: true }],
      workers_dev: false,
      assets: {
        directory: "../../dist/client",
        html_handling: "force-trailing-slash",
        not_found_handling: "404-page",
      },
    });
  });

  it("gives each environment the same assets-only subset", () => {
    const config = createStaticExportWranglerConfig(
      {
        name: "docs",
        compatibility_date: "2026-09-15",
        main: "./worker/index.ts",
        legacy_env: false,
        env: {
          staging: {
            name: "docs-staging",
            routes: ["staging.example.com/*"],
            kv_namespaces: [{ binding: "VINEXT_CACHE", id: "kv" }],
          },
        },
      },
      "../../dist/client",
    );

    expect(config.legacy_env).toBe(false);
    expect(config.env).toEqual({
      staging: {
        name: "docs-staging",
        routes: ["staging.example.com/*"],
        assets: { directory: "../../dist/client" },
      },
    });
  });
});

describe("writeStaticExportWranglerConfig", () => {
  let root: string;

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("writes the assets-only config under .wrangler with the export directory relative to it", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-static-export-deploy-"));
    fs.writeFileSync(
      path.join(root, "wrangler.jsonc"),
      `{
        // the full Worker a regular deploy ships
        "name": "docs",
        "main": "./worker/index.ts",
        "compatibility_date": "2026-09-15",
        "assets": { "binding": "ASSETS", "not_found_handling": "404-page", },
      }`,
    );

    const configPath = writeStaticExportWranglerConfig({
      root,
      exportDir: path.join(root, "dist", "client"),
    });

    expect(configPath).toBe(path.join(root, ".wrangler", "vinext-static-export", "wrangler.json"));
    expect(JSON.parse(fs.readFileSync(configPath!, "utf8"))).toEqual({
      name: "docs",
      compatibility_date: "2026-09-15",
      assets: { directory: "../../dist/client", not_found_handling: "404-page" },
    });
  });

  it("reads an explicit --config path", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-static-export-deploy-"));
    fs.mkdirSync(path.join(root, "deploy"));
    fs.writeFileSync(
      path.join(root, "deploy", "wrangler.json"),
      JSON.stringify({ name: "custom", compatibility_date: "2026-09-15" }),
    );

    const configPath = writeStaticExportWranglerConfig({
      root,
      configPath: "deploy/wrangler.json",
      exportDir: path.join(root, "out"),
    });

    expect(JSON.parse(fs.readFileSync(configPath!, "utf8"))).toEqual({
      name: "custom",
      compatibility_date: "2026-09-15",
      assets: { directory: "../../out" },
    });
  });

  it("reads a TOML config through Wrangler's own parser", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-static-export-deploy-"));
    fs.writeFileSync(
      path.join(root, "wrangler.toml"),
      `name = "docs"
main = "./worker/index.ts"
compatibility_date = "2026-09-15"
routes = [{ pattern = "docs.example.com", custom_domain = true }]

[assets]
binding = "ASSETS"
html_handling = "drop-trailing-slash"

[[kv_namespaces]]
binding = "CACHE"
id = "abc"

[env.staging]
name = "docs-staging"
`,
    );

    const configPath = writeStaticExportWranglerConfig({
      root,
      exportDir: path.join(root, "out"),
      readToml: (file) => readRawConfig({ config: file }).rawConfig,
    });

    expect(JSON.parse(fs.readFileSync(configPath!, "utf8"))).toEqual({
      name: "docs",
      compatibility_date: "2026-09-15",
      routes: [{ pattern: "docs.example.com", custom_domain: true }],
      assets: { directory: "../../out", html_handling: "drop-trailing-slash" },
      env: { staging: { name: "docs-staging", assets: { directory: "../../out" } } },
    });
  });

  it("finds the config in Wrangler's order: wrangler.json, wrangler.jsonc, wrangler.toml", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-static-export-deploy-"));
    fs.writeFileSync(path.join(root, "wrangler.toml"), 'name = "toml"\n');
    expect(findWranglerConfigFile(root, undefined)).toBe(path.join(root, "wrangler.toml"));
    fs.writeFileSync(path.join(root, "wrangler.jsonc"), '{ "name": "jsonc" }');
    expect(findWranglerConfigFile(root, undefined)).toBe(path.join(root, "wrangler.jsonc"));
    fs.writeFileSync(path.join(root, "wrangler.json"), '{ "name": "json" }');
    expect(findWranglerConfigFile(root, undefined)).toBe(path.join(root, "wrangler.json"));
  });

  it("leaves a missing config, or TOML without a parser, to the regular deploy", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-static-export-deploy-"));
    expect(writeStaticExportWranglerConfig({ root, exportDir: "dist/client" })).toBeNull();

    fs.writeFileSync(path.join(root, "wrangler.toml"), 'name = "docs"\n');
    expect(writeStaticExportWranglerConfig({ root, exportDir: "dist/client" })).toBeNull();
  });
});

describe("convertBuildOutputWorkerToStaticExport", () => {
  let workerDir: string;

  afterEach(() => {
    fs.rmSync(path.dirname(workerDir), { recursive: true, force: true });
  });

  it("turns the default Worker into an assets-only Worker", () => {
    workerDir = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "vinext-static-export-cf-")),
      "default",
    );
    fs.mkdirSync(path.join(workerDir, "bundle"), { recursive: true });
    fs.mkdirSync(path.join(workerDir, "assets"));
    fs.writeFileSync(path.join(workerDir, "bundle", "index.js"), "export default {}");
    fs.writeFileSync(path.join(workerDir, "assets", "index.html"), "<h1>docs</h1>");
    fs.writeFileSync(
      path.join(workerDir, "worker.config.json"),
      JSON.stringify({
        name: "docs",
        compatibilityDate: "2026-09-15",
        compatibilityFlags: ["nodejs_compat"],
        domains: ["docs.example.com"],
        workersDev: true,
        assets: { htmlHandling: "auto-trailing-slash", runWorkerFirst: true },
        env: { CACHE: { type: "kv" } },
        exports: { default: { type: "worker" } },
        observability: { enabled: true },
        manifest: { type: "complete", main: "index.js" },
      }),
    );

    expect(convertBuildOutputWorkerToStaticExport(workerDir)).toBe(true);

    expect(fs.existsSync(path.join(workerDir, "bundle"))).toBe(false);
    expect(fs.readFileSync(path.join(workerDir, "assets", "index.html"), "utf8")).toBe(
      "<h1>docs</h1>",
    );
    expect(JSON.parse(fs.readFileSync(path.join(workerDir, "worker.config.json"), "utf8"))).toEqual(
      {
        name: "docs",
        compatibilityDate: "2026-09-15",
        compatibilityFlags: ["nodejs_compat"],
        domains: ["docs.example.com"],
        workersDev: true,
        assets: { htmlHandling: "auto-trailing-slash" },
      },
    );
  });

  it("leaves a Worker without config or assets to the regular deploy", () => {
    workerDir = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "vinext-static-export-cf-")),
      "default",
    );
    fs.mkdirSync(path.join(workerDir, "bundle"), { recursive: true });
    expect(convertBuildOutputWorkerToStaticExport(workerDir)).toBe(false);
    fs.writeFileSync(path.join(workerDir, "worker.config.json"), JSON.stringify({ name: "docs" }));
    expect(convertBuildOutputWorkerToStaticExport(workerDir)).toBe(false);
    expect(fs.existsSync(path.join(workerDir, "bundle"))).toBe(true);
  });
});
