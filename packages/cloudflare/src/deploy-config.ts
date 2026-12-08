import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { VinextCacheConfig } from "vinext/internal/config/prerender";
import { findViteConfigPath } from "vinext/internal/utils/project";
import {
  DEFAULT_CDN_VERSION_METADATA_BINDING,
  type CdnAdapterOptions,
} from "./cache/workers-cache-cdn-adapter.js";

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

const DESTRUCTURED_REQUIRE_RE =
  /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*["']@cloudflare\/vite-plugin["']\s*\)/g;
const NAMESPACE_REQUIRE_RE =
  /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*["']@cloudflare\/vite-plugin["']\s*\)/g;
const INLINE_REQUIRE_CALL_RE =
  /require\s*\(\s*["']@cloudflare\/vite-plugin["']\s*\)\s*(?:\.\s*cloudflare|\[\s*["']cloudflare["']\s*\])\s*\(/;
const NAMESPACE_IMPORT_RE =
  /import\s+(?!type\b)(?:[A-Za-z_$][\w$]*\s*,\s*)?\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*["']@cloudflare\/vite-plugin["']/g;
const NAMED_IMPORT_RE =
  /import\s*(?!type\b)(?:[A-Za-z_$][\w$]*\s*,\s*)?\{([^}]*)\}\s*from\s*["']@cloudflare\/vite-plugin["']/g;

function hasMemberPluginCall(content: string, namespaceBinding: string): boolean {
  const escaped = escapeRegExp(namespaceBinding);
  return (
    new RegExp(`\\b${escaped}\\s*\\.\\s*cloudflare\\s*\\(`).test(content) ||
    new RegExp(`\\b${escaped}\\s*\\[\\s*["']cloudflare["']\\s*\\]\\s*\\(`).test(content)
  );
}

function hasDirectPluginCall(content: string, binding: string): boolean {
  return new RegExp(`(?<!\\.\\s*)\\b${escapeRegExp(binding)}\\s*\\(`).test(content);
}

/**
 * Check whether an existing vite.config file already imports and uses the
 * Cloudflare Vite plugin. This is a heuristic text scan — it doesn't execute
 * the config — so it may produce false negatives for unusual configurations.
 *
 * Returns true when the config both imports the package and invokes
 * `cloudflare(...)` (directly or via a namespace import/require) in the config.
 */
export function viteConfigHasCloudflarePlugin(root: string, configFile?: string): boolean {
  const configPath = configFile ?? findViteConfigPath(root);
  if (!configPath) return false;

  try {
    const content = fs
      .readFileSync(configPath, "utf-8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");
    for (const match of content.matchAll(DESTRUCTURED_REQUIRE_RE)) {
      const requireMatch = match[1]?.match(
        /(?:^|,)\s*cloudflare\s*(?::\s*([A-Za-z_$][\w$]*))?\s*(?:,|$)/,
      );
      if (requireMatch && hasDirectPluginCall(content, requireMatch[1] ?? "cloudflare")) {
        return true;
      }
    }
    for (const match of content.matchAll(NAMESPACE_REQUIRE_RE)) {
      if (match[1] && hasMemberPluginCall(content, match[1])) {
        return true;
      }
    }
    if (INLINE_REQUIRE_CALL_RE.test(content)) {
      return true;
    }
    for (const match of content.matchAll(NAMESPACE_IMPORT_RE)) {
      if (match[1] && hasMemberPluginCall(content, match[1])) {
        return true;
      }
    }
    for (const match of content.matchAll(NAMED_IMPORT_RE)) {
      const importMatch = match[1]?.match(
        /(?:^|,)\s*(?!type\s+)cloudflare\s*(?:as\s+([A-Za-z_$][\w$]*))?\s*(?:,|$)/,
      );
      if (importMatch && hasDirectPluginCall(content, importMatch[1] ?? "cloudflare")) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Extract the object-literal text of the `cache:` key (the `{ ... }` passed as
 * `vinext({ cache })`) from a Vite config source, via brace matching. Returns
 * null if there is no `cache:` object literal.
 */
function extractCacheBlock(content: string): string | null {
  const m = /\bcache\s*:\s*\{/.exec(content);
  if (!m) return null;
  const open = m.index + m[0].length - 1; // index of the `{`
  let depth = 0;
  for (let i = open; i < content.length; i++) {
    const ch = content[i];
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return content.slice(open, i + 1);
  }
  return null;
}

/**
 * Whether a `cdn` / `data` field inside the cache object is assigned a real
 * value (not absent, `undefined`, or `null`). Reads the value up to the next
 * comma / closing brace / newline, which is enough to tell an assignment like
 * `data: kvDataAdapter()` from `data: undefined`.
 */
function cacheFieldAssigned(cacheBlock: string, field: "cdn" | "data"): boolean {
  const m = new RegExp(`\\b${field}\\s*:\\s*([^,}\\n]+)`).exec(cacheBlock);
  if (!m) return false;
  const value = m[1].trim();
  return value.length > 0 && value !== "undefined" && value !== "null";
}

/**
 * Detect whether the Vite config assigns a CDN or data cache adapter — i.e. the
 * `cdn` or `data` field of the `vinext({ cache })` option is given a value.
 * This is a source-level check on those exact object fields, not a fuzzy scan
 * for adapter names. Mirrors {@link viteConfigHasCloudflarePlugin}'s leniency:
 * an unreadable or absent config is treated as configured so a deploy is never
 * blocked on a false negative.
 */
export function viteConfigHasCacheAdapter(root: string, configFile?: string): boolean {
  const configPath = configFile ?? findViteConfigPath(root);
  if (!configPath) return true;

  let content: string;
  try {
    content = fs.readFileSync(configPath, "utf-8");
  } catch {
    // unreadable — assume it might be fine
    return true;
  }
  const block = extractCacheBlock(content);
  if (!block) {
    const assigned = /\bcache\s*:\s*([^,}\n]+)/.exec(content)?.[1].trim();
    return Boolean(assigned && assigned !== "undefined" && assigned !== "null");
  }
  return cacheFieldAssigned(block, "cdn") || cacheFieldAssigned(block, "data");
}

export type ResolvedCdnAdapterConfig = {
  versionMetadataBinding: string;
};

function isCloudflareCdnAdapterPath(adapter: string): boolean {
  const normalized = adapter.replace(/\\/g, "/");
  return ["cdn-adapter.runtime", "response-store-cdn.runtime"].some((runtime) => {
    const bundledRuntime = fileURLToPath(new URL(`./cache/${runtime}.js`, import.meta.url)).replace(
      /\\/g,
      "/",
    );
    return (
      normalized === `@vinext/cloudflare/cache/${runtime}` ||
      normalized === `@vinext/cloudflare/cache/${runtime}.js` ||
      normalized === bundledRuntime
    );
  });
}

export function resolveCdnAdapterConfig(
  cache: VinextCacheConfig | null | undefined,
): ResolvedCdnAdapterConfig | null {
  const cdn = cache?.cdn;
  if (!cdn?.adapter || !isCloudflareCdnAdapterPath(cdn.adapter)) return null;

  const options = cdn.options as CdnAdapterOptions | undefined;
  return {
    versionMetadataBinding:
      typeof options?.versionMetadataBinding === "string" &&
      options.versionMetadataBinding.length > 0
        ? options.versionMetadataBinding
        : DEFAULT_CDN_VERSION_METADATA_BINDING,
  };
}

export function viteConfigHasImageAdapter(root: string, configFile?: string): boolean {
  const configPath = configFile ?? findViteConfigPath(root);
  if (!configPath) return true;

  try {
    const content = fs.readFileSync(configPath, "utf-8");
    const match = /\bimages\s*:\s*\{/.exec(content);
    if (!match) return false;
    const open = match.index + match[0].length - 1;
    let depth = 0;
    for (let index = open; index < content.length; index++) {
      if (content[index] === "{") depth++;
      else if (content[index] === "}" && --depth === 0) {
        const optimizer = /\boptimizer\s*:\s*([^,}\n]+)/.exec(content.slice(open, index + 1))?.[1];
        return Boolean(optimizer && !/^(?:undefined|null)$/.test(optimizer.trim()));
      }
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Detect whether an existing user-authored Worker entry wires up a cache
 * backend imperatively via one of the `setCacheHandler` / `setDataCacheHandler`
 * / `setCdnCacheAdapter` setters. These setters are deprecated in favour of the
 * declarative `vinext({ cache })` option, but older apps that scaffolded a KV
 * cache handler into their Worker entry must keep working — so a deploy should
 * not be blocked when the Worker entry already configures a backend.
 *
 * This is a heuristic text scan (it doesn't execute the entry), mirroring
 * {@link viteConfigHasCacheAdapter}'s leniency: an unreadable Worker entry is
 * treated as configured so a deploy is never blocked on a false negative. A
 * missing Worker entry returns false (nothing to inspect — defer to other
 * checks).
 */
export function workerEntryHasCacheHandler(root: string): boolean {
  const candidates = [path.join(root, "worker", "index.ts"), path.join(root, "worker", "index.js")];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    let content: string;
    try {
      content = fs.readFileSync(candidate, "utf-8");
    } catch {
      // unreadable — assume it might be fine
      return true;
    }
    return /\b(?:setCacheHandler|setDataCacheHandler|setCdnCacheAdapter)\s*\(/.test(content);
  }
  // No Worker entry on disk — nothing to inspect here.
  return false;
}

/**
 * Build the error thrown when an ISR/cached app is deployed without a cache
 * adapter configured in the Vite config. Production deployments need a
 * persistent cache backend; vinext no longer scaffolds one into the Worker
 * entry, so it must be declared via `vinext({ cache })`.
 */
export function formatMissingCacheAdapterError(options: {
  configFile?: string;
  typedConfig?: boolean;
}): string {
  const configRef = options.configFile ? options.configFile : "your Vite config";
  return (
    `[vinext] This app uses ISR / caching but no cache adapter is configured in ${configRef}.\n\n` +
    `  Production deployments need a persistent cache backend. Declare one on the\n` +
    `  vinext() plugin in ${configRef}:\n\n` +
    `    import { kvDataAdapter } from "@vinext/cloudflare/cache/kv-data-adapter";\n\n` +
    `    export default defineConfig({\n` +
    `      plugins: [\n` +
    `        vinext({\n` +
    `          cache: {\n` +
    `            data: kvDataAdapter(), // KV-backed data cache (binding: VINEXT_KV_CACHE)\n` +
    `          },\n` +
    `        }),\n` +
    `        cloudflare(),\n` +
    `      ],\n` +
    `    });\n\n` +
    (options.typedConfig
      ? `  Configure the VINEXT_KV_CACHE namespace binding in cloudflare.config.ts.`
      : `  The VINEXT_KV_CACHE namespace binding is added to wrangler.jsonc for you.\n` +
        `  Create the namespace with:\n\n` +
        `    npx wrangler kv namespace create VINEXT_KV_CACHE`)
  );
}

export function formatImageOptimizationHint(typedConfig = false, configFile?: string): string {
  // `vinext init` only updates the root vite.config.*.
  if (configFile) {
    return (
      `  [vinext] next/image is served unoptimized. To enable edge image\n` +
      `  optimization via Cloudflare Images, configure imagesOptimizer() in\n` +
      `  ${configFile} and the IMAGES binding in ${typedConfig ? "cloudflare.config.ts" : "your Wrangler config"}.`
    );
  }
  if (typedConfig) {
    return (
      `  [vinext] next/image is served unoptimized. To enable edge image\n` +
      `  optimization via Cloudflare Images, configure imagesOptimizer() in your\n` +
      `  Vite config and the IMAGES binding in cloudflare.config.ts.`
    );
  }
  return (
    `  [vinext] next/image is served unoptimized. To enable edge image\n` +
    `  optimization via Cloudflare Images, run:\n\n` +
    `    vinext init --platform=cloudflare --image-optimization=cloudflare-images\n\n` +
    `  This adds the imagesOptimizer() option to your Vite config and the matching\n` +
    `  IMAGES binding to your Wrangler config without replacing existing settings.`
  );
}
