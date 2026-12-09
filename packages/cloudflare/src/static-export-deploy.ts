/**
 * Static export deploys (cloudflare/vinext#566).
 *
 * `output: "export"` has no request-time server in Next.js: middleware,
 * rewrites, ISR, Server Actions and the default image optimizer are all
 * unsupported there, and the build must decide every response. The site is a
 * directory of files, so the Worker that a regular vinext deploy ships has
 * nothing to do. These helpers derive an assets-only Wrangler config from the
 * project's own one, which `vinext deploy` deploys instead: Workers Static
 * Assets serves the exported directory, with no Worker script and no bindings.
 */

import fs from "node:fs";
import path from "node:path";
import { stripJsonCommentsAndTrailingCommas } from "./wrangler-config.js";

type JsonObject = Record<string, unknown>;

/**
 * Settings that still mean something without a Worker script: identity,
 * where it is reachable, and the compatibility date Wrangler requires. Every
 * binding (KV, R2, D1, images, services, Durable Objects, vars) and `main`
 * are dropped: there is no script to receive them.
 */
const ASSETS_ONLY_KEYS = [
  "name",
  "account_id",
  "compatibility_date",
  "compatibility_flags",
  "routes",
  "route",
  "workers_dev",
  "preview_urls",
] as const;

/**
 * Asset settings that shape how files are served. `binding` and
 * `run_worker_first` only matter to a Worker script; `directory` is replaced
 * with the exported directory.
 */
const ASSETS_ONLY_ASSET_KEYS = ["html_handling", "not_found_handling"] as const;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pickAssetsOnlySettings(config: JsonObject, assetsDirectory: string): JsonObject {
  const picked: JsonObject = {};
  for (const key of ASSETS_ONLY_KEYS) {
    if (key in config) picked[key] = config[key];
  }
  const assets: JsonObject = { directory: assetsDirectory };
  if (isJsonObject(config.assets)) {
    for (const key of ASSETS_ONLY_ASSET_KEYS) {
      if (key in config.assets) assets[key] = config.assets[key];
    }
  }
  picked.assets = assets;
  return picked;
}

/**
 * Derive the assets-only Wrangler config for a static export from the
 * project's parsed Wrangler config. `assetsDirectory` is written as given;
 * Wrangler resolves it against the directory of the file it is written to.
 * Environments keep the same subset, so `--env <name>` still selects their
 * name and routes.
 */
export function createStaticExportWranglerConfig(
  config: JsonObject,
  assetsDirectory: string,
): JsonObject {
  const assetsOnly = pickAssetsOnlySettings(config, assetsDirectory);
  if (typeof config.legacy_env === "boolean") assetsOnly.legacy_env = config.legacy_env;
  if (isJsonObject(config.env)) {
    const env: JsonObject = {};
    for (const [name, environment] of Object.entries(config.env)) {
      if (isJsonObject(environment)) {
        env[name] = pickAssetsOnlySettings(environment, assetsDirectory);
      }
    }
    assetsOnly.env = env;
  }
  return assetsOnly;
}

/**
 * The project's Wrangler config file, as `wrangler deploy` finds it:
 * `--config` when given, otherwise wrangler.json, wrangler.jsonc, then
 * wrangler.toml.
 */
export function findWranglerConfigFile(
  root: string,
  configPath: string | undefined,
): string | null {
  const candidates = configPath
    ? [path.resolve(root, configPath)]
    : ["wrangler.json", "wrangler.jsonc", "wrangler.toml"].map((file) => path.join(root, file));
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

/** Reads a TOML Wrangler config; `vinext deploy` passes the project's Wrangler parser. */
export type ReadTomlWranglerConfig = (configPath: string) => unknown;

function readWranglerConfigFile(
  configPath: string,
  readToml: ReadTomlWranglerConfig | undefined,
): unknown {
  if (configPath.toLowerCase().endsWith(".toml")) return readToml?.(configPath) ?? null;
  return JSON.parse(stripJsonCommentsAndTrailingCommas(fs.readFileSync(configPath, "utf8")));
}

/**
 * Write the assets-only Wrangler config for a static export and return its
 * path, for `wrangler deploy --config`. JSON and JSONC configs are parsed
 * here; TOML goes through `readToml`, Wrangler's own parser, so its syntax
 * is read exactly as Wrangler reads it. Returns null when there is no config,
 * or a TOML one and no parser; the caller then deploys the project's config
 * unchanged.
 *
 * The file goes under `.wrangler/`, Wrangler's own state directory, so it
 * never lands in the project's sources. An explicit `--config` also keeps
 * Wrangler from following the redirect the Cloudflare Vite plugin leaves in
 * `.wrangler/deploy/config.json`, which points at the full Worker.
 */
export function writeStaticExportWranglerConfig(options: {
  root: string;
  configPath?: string;
  exportDir: string;
  readToml?: ReadTomlWranglerConfig;
}): string | null {
  const sourcePath = findWranglerConfigFile(options.root, options.configPath);
  if (!sourcePath) return null;
  const parsed = readWranglerConfigFile(sourcePath, options.readToml);
  if (!isJsonObject(parsed)) return null;

  const outputDir = path.join(options.root, ".wrangler", "vinext-static-export");
  const outputPath = path.join(outputDir, "wrangler.json");
  const assetsDirectory = path
    .relative(outputDir, path.resolve(options.root, options.exportDir))
    .split(path.sep)
    .join("/");
  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(
    outputPath,
    `${JSON.stringify(createStaticExportWranglerConfig(parsed, assetsDirectory), null, 2)}\n`,
  );
  return outputPath;
}

/**
 * Settings of a Build Output Worker config (`worker.config.json`, written by
 * the typed cf Vite plugin) that still mean something without a script: the
 * same identity and reachability subset as the Wrangler config above, plus
 * Cloudflare Access, which guards who reaches the site. Bindings (`env`),
 * `exports`, triggers, limits, placement, observability and the bundle
 * `manifest` all belong to the script and are dropped.
 */
const BUILD_OUTPUT_ASSETS_ONLY_KEYS = [
  "name",
  "compatibilityDate",
  "compatibilityFlags",
  "domains",
  "workersDev",
  "previewUrls",
  "access",
] as const;

/** `runWorkerFirst` only matters to a script; the rest shapes file serving. */
const BUILD_OUTPUT_ASSETS_ONLY_ASSET_KEYS = [
  "htmlHandling",
  "notFoundHandling",
  "basePath",
] as const;

/** Derive the assets-only Build Output Worker config for a static export. */
export function createStaticExportBuildOutputWorkerConfig(config: JsonObject): JsonObject {
  const assetsOnly: JsonObject = {};
  for (const key of BUILD_OUTPUT_ASSETS_ONLY_KEYS) {
    if (key in config) assetsOnly[key] = config[key];
  }
  if (isJsonObject(config.assets)) {
    const assets: JsonObject = {};
    for (const key of BUILD_OUTPUT_ASSETS_ONLY_ASSET_KEYS) {
      if (key in config.assets) assets[key] = config.assets[key];
    }
    assetsOnly.assets = assets;
  }
  return assetsOnly;
}

/**
 * Turn the default Worker of a cf Build Output into an assets-only Worker, the
 * Build Output Specification's mode with an `assets/` directory, no `bundle/`
 * and no `manifest`, which `cf deploy --prebuilt` deploys as Workers Static
 * Assets. The export was already written to `assets/`. Returns false when the
 * Worker has no config or no assets to serve; the caller then deploys the
 * Build Output as it is.
 */
export function convertBuildOutputWorkerToStaticExport(workerDir: string): boolean {
  const configPath = path.join(workerDir, "worker.config.json");
  if (!fs.existsSync(configPath)) return false;
  if (!fs.statSync(path.join(workerDir, "assets"), { throwIfNoEntry: false })?.isDirectory()) {
    return false;
  }
  const parsed: unknown = JSON.parse(fs.readFileSync(configPath, "utf8"));
  if (!isJsonObject(parsed)) return false;
  fs.rmSync(path.join(workerDir, "bundle"), { recursive: true, force: true });
  fs.writeFileSync(configPath, JSON.stringify(createStaticExportBuildOutputWorkerConfig(parsed)));
  return true;
}
