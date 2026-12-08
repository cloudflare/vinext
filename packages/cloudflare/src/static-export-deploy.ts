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

/** The project's JSON/JSONC Wrangler config, as Wrangler would find it. */
function findJsonWranglerConfig(root: string, configPath: string | undefined): string | null {
  const candidates = configPath
    ? [path.resolve(root, configPath)]
    : ["wrangler.jsonc", "wrangler.json"].map((file) => path.join(root, file));
  return (
    candidates.find(
      (candidate) => fs.existsSync(candidate) && !candidate.toLowerCase().endsWith(".toml"),
    ) ?? null
  );
}

/**
 * Write the assets-only Wrangler config for a static export and return its
 * path, for `wrangler deploy --config`. Returns null when the project's
 * Wrangler config is TOML or missing; the caller then deploys the project's
 * config unchanged.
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
}): string | null {
  const sourcePath = findJsonWranglerConfig(options.root, options.configPath);
  if (!sourcePath) return null;
  const parsed: unknown = JSON.parse(
    stripJsonCommentsAndTrailingCommas(fs.readFileSync(sourcePath, "utf8")),
  );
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
