/**
 * Assets-only deploys of a static export (cloudflare/vinext#566).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  createStaticExportWranglerConfig,
  writeStaticExportWranglerConfig,
} from "../packages/cloudflare/src/static-export-deploy.js";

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

  it("leaves a TOML or missing Wrangler config to the regular deploy", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-static-export-deploy-"));
    expect(writeStaticExportWranglerConfig({ root, exportDir: "dist/client" })).toBeNull();

    fs.writeFileSync(path.join(root, "wrangler.toml"), 'name = "docs"\n');
    expect(writeStaticExportWranglerConfig({ root, exportDir: "dist/client" })).toBeNull();
    expect(
      writeStaticExportWranglerConfig({
        root,
        configPath: "wrangler.toml",
        exportDir: "dist/client",
      }),
    ).toBeNull();
  });
});
