import fs from "node:fs";
import path from "pathslash";
import { stripJsonComments } from "../utils/jsonc.js";
import { workerNameToEnvironmentName, type CloudflareEntryWorkerConfig } from "./environment.js";

/** The Wrangler configs `@cloudflare/vite-plugin` looks for at the root, in its order. */
const WRANGLER_CONFIG_FILES = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"];

/** The top-level `name` of a Wrangler TOML config, before its first table. */
function readTomlName(code: string): string | undefined {
  for (const line of code.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) return undefined;
    const match = /^\s*name\s*=\s*(?:"([^"\\]*)"|'([^']*)')\s*(?:#.*)?$/.exec(line);
    if (match) return match[1] ?? match[2];
  }
  return undefined;
}

function readJsonName(code: string): string | undefined {
  try {
    const config: unknown = JSON.parse(stripJsonComments(code));
    if (config && typeof config === "object" && "name" in config) {
      return typeof config.name === "string" ? config.name : undefined;
    }
  } catch {
    // Not readable: vinext can't tell the Worker's name.
  }
  return undefined;
}

/**
 * Read the entry Worker's name from the Wrangler config at the project root,
 * where the Cloudflare plugin finds it without a `configPath`, to tell its
 * environment from auxiliary Workers'.
 */
export function readCloudflareEntryWorkerConfig(root: string): CloudflareEntryWorkerConfig {
  for (const fileName of WRANGLER_CONFIG_FILES) {
    const filePath = path.join(root, fileName);
    if (!fs.existsSync(filePath)) continue;
    const code = fs.readFileSync(filePath, "utf8");
    const name = fileName.endsWith(".toml") ? readTomlName(code) : readJsonName(code);
    return name
      ? { workerEnvironmentName: workerNameToEnvironmentName(name), isAtRoot: true }
      : // Without a `name`, the plugin derives one from package.json.
        { workerEnvironmentName: undefined, isAtRoot: false };
  }
  return {
    workerEnvironmentName: undefined,
    isAtRoot: fs.existsSync(path.join(root, "cloudflare.config.ts")),
  };
}
