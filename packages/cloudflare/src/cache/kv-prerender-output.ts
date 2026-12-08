/**
 * Populate the KV data cache with a build's prerendered routes (#562).
 *
 * The build writes the entries as Wrangler bulk files, and the deploy uploads
 * them with `wrangler kv bulk put`, in batches, as OpenNext populates its KV
 * cache. A deployed Worker then answers the first request for a prerendered
 * route from KV instead of rendering it again.
 *
 * The entries are the ones the Node production server seeds into memory
 * (`seedMemoryCacheFromPrerender`): same keys, same values, written with the
 * context the runtime ISR writers pass. The KV entry for each is built by
 * `createKvCacheEntryWrite`, which the runtime adapter's `set()` uses too, so
 * a bulk entry can't drift from one a request would store.
 */

import { spawn, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { seedMemoryCacheFromPrerender } from "vinext/internal/server/seed-cache";
import { isrWritePolicyContext, prerenderedAppPageContext } from "vinext/internal/server/isr-cache";
import { createKvCacheEntryWrite } from "./kv-entry.js";
import { createKvKeySpace, resolveKvExpirationTtlSeconds } from "./kv-key.js";
import { DEFAULT_KV_DATA_CACHE_BINDING, type KvDataAdapterOptions } from "./kv-data-adapter.js";

/** Where the build writes the bulk files, under the server output directory. */
export const KV_PRERENDER_OUTPUT_DIR = "kv-prerender";
const MANIFEST_FILE = "manifest.json";

/** Cloudflare KV caps a value at 25 MiB. */
const KV_VALUE_MAX_BYTES = 25 * 1024 * 1024;
/**
 * One bulk request takes at most 10,000 pairs and 100 MB. Smaller files keep
 * a retry cheap and stay clear of both limits with JSON overhead.
 */
const BULK_FILE_MAX_ENTRIES = 5_000;
const BULK_FILE_MAX_BYTES = 50 * 1024 * 1024;

/** One pair in a `wrangler kv bulk put` file. */
type KvBulkEntry = {
  key: string;
  value: string;
  expiration_ttl: number;
  metadata?: { tags: string[] };
};

/** What the build leaves for the deploy. */
export type KvPrerenderOutputManifest = {
  binding: string;
  files: string[];
  entries: number;
};

/**
 * Write the KV bulk files for the routes `serverDir` holds prerendered. With
 * a CDN adapter configured, pages and route responses belong to it, so only
 * fallback shells, which live in the data cache on every backend, are written.
 */
export async function finalizeKvPrerenderOutput(output: {
  serverDir: string;
  hasCdnAdapter: boolean;
  options: KvDataAdapterOptions | undefined;
}): Promise<KvPrerenderOutputManifest | null> {
  const outputDir = path.join(output.serverDir, KV_PRERENDER_OUTPUT_DIR);
  fs.rmSync(outputDir, { recursive: true, force: true });

  const keySpace = createKvKeySpace(output.options?.appPrefix);
  const ttlSeconds = resolveKvExpirationTtlSeconds(output.options?.ttlSeconds);
  const entries: KvBulkEntry[] = [];
  const add = (
    key: string,
    data: Parameters<typeof createKvCacheEntryWrite>[0],
    ctx: Record<string, unknown>,
  ) => {
    const write = createKvCacheEntryWrite(data, ctx, ttlSeconds);
    if (write === null) return;
    if (Buffer.byteLength(write.value) > KV_VALUE_MAX_BYTES) {
      console.warn(
        `[vinext] KV cache: ${key} is larger than KV's 25 MiB value limit; it renders on its first request instead.`,
      );
      return;
    }
    entries.push({
      key: keySpace.entryKey(key),
      value: write.value,
      expiration_ttl: write.expirationTtl,
      ...(write.metadata ? { metadata: write.metadata } : {}),
    });
  };
  const skip = async () => {};

  await seedMemoryCacheFromPrerender(output.serverDir, {
    writeAppPageEntry: output.hasCdnAdapter
      ? skip
      : async (key, data, metadata) => add(key, data, prerenderedAppPageContext(key, metadata)),
    writeAppPageFallbackShellEntry: async (key, data, metadata) =>
      add(key, data, prerenderedAppPageContext(key, metadata)),
    writeAppRouteEntry: output.hasCdnAdapter
      ? skip
      : async (key, data, policy) => add(key, data, isrWritePolicyContext(policy)),
    writePagesEntry: output.hasCdnAdapter
      ? skip
      : async (key, data, policy) => add(key, data, isrWritePolicyContext(policy)),
  });
  if (entries.length === 0) return null;

  fs.mkdirSync(outputDir, { recursive: true });
  const files: string[] = [];
  let batch: KvBulkEntry[] = [];
  let batchBytes = 0;
  const flush = () => {
    if (batch.length === 0) return;
    const file = `${files.length}.json`;
    fs.writeFileSync(path.join(outputDir, file), JSON.stringify(batch));
    files.push(file);
    batch = [];
    batchBytes = 0;
  };
  for (const entry of entries) {
    const bytes = Buffer.byteLength(entry.value) + Buffer.byteLength(entry.key) + 128;
    if (batch.length >= BULK_FILE_MAX_ENTRIES || batchBytes + bytes > BULK_FILE_MAX_BYTES) flush();
    batch.push(entry);
    batchBytes += bytes;
  }
  flush();

  const manifest: KvPrerenderOutputManifest = {
    binding: output.options?.binding ?? DEFAULT_KV_DATA_CACHE_BINDING,
    files,
    entries: entries.length,
  };
  fs.writeFileSync(path.join(outputDir, MANIFEST_FILE), JSON.stringify(manifest));
  return manifest;
}

/** The bulk files a build left in `serverDir`, or null when it left none. */
export function readKvPrerenderOutput(
  serverDir: string,
): (KvPrerenderOutputManifest & { dir: string }) | null {
  const dir = path.join(serverDir, KV_PRERENDER_OUTPUT_DIR);
  const manifestPath = path.join(dir, MANIFEST_FILE);
  if (!fs.existsSync(manifestPath)) return null;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as KvPrerenderOutputManifest;
  return { ...manifest, dir };
}

/** The Wrangler arguments that upload one bulk file to the adapter's namespace. */
export function buildKvBulkPutArgs(
  file: string,
  options: { binding: string; config?: string; env?: string },
): string[] {
  // Wrangler's KV commands act on the local store unless told `--remote`.
  const args = ["kv", "bulk", "put", file, "--binding", options.binding, "--remote"];
  if (options.config) args.push("--config", options.config);
  if (options.env) args.push("--env", options.env);
  return args;
}

/**
 * Upload the bulk files with Wrangler, one file per call. Keys carry the build
 * id, so entries written before the new version serves never reach the old
 * one. Resolves to the number of entries written.
 */
export async function uploadKvPrerenderOutput(
  output: KvPrerenderOutputManifest & { dir: string },
  wrangler: { file: string; argsPrefix: string[]; cwd: string; config?: string; env?: string },
  execute: typeof spawn = spawn,
): Promise<number> {
  for (const file of output.files) {
    const args = [
      ...wrangler.argsPrefix,
      ...buildKvBulkPutArgs(path.join(output.dir, file), {
        binding: output.binding,
        config: wrangler.config,
        env: wrangler.env,
      }),
    ];
    const spawnOptions: SpawnOptions = { cwd: wrangler.cwd, stdio: "inherit", shell: false };
    await new Promise<void>((resolve, reject) => {
      const child = execute(wrangler.file, args, spawnOptions);
      child.once("error", reject);
      child.once("close", (code, signal) => {
        if (code === 0) resolve();
        else
          reject(
            new Error(
              `wrangler kv bulk put failed with ${signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`}.`,
            ),
          );
      });
    });
  }
  return output.entries;
}
