/**
 * Seed a Workers Response Store data cache with a build's prerendered
 * fallback shells.
 *
 * With Response Store, pages, route responses and Pages entries are stored by
 * the gateway as the responses it serves, keyed by what the request stage
 * derives for each request, so `--warm-cache` fills them by requesting them
 * from the staged version. Fallback shells are different: like Next.js's
 * fallback entries they live in the data cache on every backend
 * (`isrGetFallbackShell`), and no request can warm one, because a request
 * renders the shell only on its own first visit to an unknown param. They are
 * the entries the KV adapter keeps when a CDN adapter stores the pages (#562),
 * and the ones this writes.
 *
 * The build writes them as batches under the server output directory, and
 * the deploy POSTs each batch to the uploaded version's gateway
 * (`RESPONSE_STORE_SEED_PATH`), which stores them through the data adapter's
 * own `set()`: same keys, same values, same context a request's write uses.
 */

import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { VINEXT_PRERENDER_SECRET_HEADER } from "vinext/internal/server/headers";
import { prerenderedAppPageContext } from "vinext/internal/server/isr-cache";
import { seedMemoryCacheFromPrerender } from "vinext/internal/server/seed-cache";
import {
  encodeResponseStoreSeedEntries,
  RESPONSE_STORE_SEED_BATCH_MAX_BYTES,
  RESPONSE_STORE_SEED_BATCH_MAX_ENTRIES,
  RESPONSE_STORE_SEED_PATH,
  type ResponseStoreSeedEntry,
} from "./response-store-seed.js";

/** Where the build writes the seed batches, under the server output directory. */
export const RESPONSE_STORE_PRERENDER_OUTPUT_DIR = "response-store-prerender";
const MANIFEST_FILE = "manifest.json";

/** What the build leaves for the deploy. */
export type ResponseStorePrerenderOutputManifest = {
  files: string[];
  entries: number;
};

/**
 * Write the seed batches for the fallback shells `serverDir` holds
 * prerendered. Concrete pages, route responses and Pages entries are skipped:
 * the gateway stores those as responses, and `--warm-cache` fills them.
 */
export async function finalizeResponseStorePrerenderOutput(output: {
  serverDir: string;
}): Promise<ResponseStorePrerenderOutputManifest | null> {
  const outputDir = path.join(output.serverDir, RESPONSE_STORE_PRERENDER_OUTPUT_DIR);
  fs.rmSync(outputDir, { recursive: true, force: true });

  const entries: ResponseStoreSeedEntry[] = [];
  const skip = async () => {};
  await seedMemoryCacheFromPrerender(output.serverDir, {
    writeAppPageEntry: skip,
    writeAppPageFallbackShellEntry: async (key, value, metadata) => {
      entries.push({ key, value, context: prerenderedAppPageContext(key, metadata) });
    },
    writeAppRouteEntry: skip,
    writePagesEntry: skip,
  });
  if (entries.length === 0) return null;

  fs.mkdirSync(outputDir, { recursive: true });
  const files: string[] = [];
  let batch: ResponseStoreSeedEntry[] = [];
  let batchBytes = 0;
  let batched = 0;
  const flush = () => {
    if (batch.length === 0) return;
    const file = `${files.length}.json`;
    fs.writeFileSync(path.join(outputDir, file), encodeResponseStoreSeedEntries(batch));
    files.push(file);
    batch = [];
    batchBytes = 0;
  };
  for (const entry of entries) {
    const bytes = Buffer.byteLength(encodeResponseStoreSeedEntries([entry]));
    if (bytes > RESPONSE_STORE_SEED_BATCH_MAX_BYTES) {
      console.warn(
        `[vinext] Response Store: the fallback shell ${entry.key} is larger than a seed request; it renders on its first request instead.`,
      );
      continue;
    }
    if (
      batch.length >= RESPONSE_STORE_SEED_BATCH_MAX_ENTRIES ||
      batchBytes + bytes > RESPONSE_STORE_SEED_BATCH_MAX_BYTES
    ) {
      flush();
    }
    batch.push(entry);
    batchBytes += bytes;
    batched++;
  }
  flush();
  if (files.length === 0) return null;

  const manifest: ResponseStorePrerenderOutputManifest = { files, entries: batched };
  fs.writeFileSync(path.join(outputDir, MANIFEST_FILE), JSON.stringify(manifest));
  return manifest;
}

/** The seed batches a build left in `serverDir`, or null when it left none. */
export function readResponseStorePrerenderOutput(
  serverDir: string,
): (ResponseStorePrerenderOutputManifest & { dir: string }) | null {
  const dir = path.join(serverDir, RESPONSE_STORE_PRERENDER_OUTPUT_DIR);
  const manifestPath = path.join(dir, MANIFEST_FILE);
  if (!fs.existsSync(manifestPath)) return null;
  const manifest = JSON.parse(
    fs.readFileSync(manifestPath, "utf8"),
  ) as ResponseStorePrerenderOutputManifest;
  return { ...manifest, dir };
}

export type ResponseStoreSeedTarget = {
  /** The deployment's URL; the batches go to its seed endpoint. */
  targetUrl: string;
  /** Headers that route to the uploaded version (`Cloudflare-Workers-Version-Overrides`, ...). */
  headers?: HeadersInit;
  /** The build's prerender secret (`vinext-server.json`). */
  secret: string;
  /**
   * Attempts per batch past the first. A batch the version doesn't take yet
   * (a 404 while the previous version still answers, or a 5xx) is retried.
   */
  retries?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

// A version override or a fresh deployment can take a while to reach every
// colo, and until it does the previous version answers the seed with a 404.
const DEFAULT_SEED_RETRIES = 10;
const DEFAULT_SEED_RETRY_DELAY_MS = 3_000;
const DEFAULT_SEED_TIMEOUT_MS = 30_000;

function isRetryableSeedStatus(status: number): boolean {
  return status === 404 || status === 408 || status === 429 || status >= 500;
}

/**
 * POST each batch to the uploaded version's seed endpoint. The endpoint
 * answers only the build's secret, which rotates per build, so an entry can
 * reach only the version that will read it. Resolves to the number of
 * entries written; throws when a batch still fails after its retries.
 */
export async function uploadResponseStorePrerenderOutput(
  output: ResponseStorePrerenderOutputManifest & { dir: string },
  target: ResponseStoreSeedTarget,
): Promise<number> {
  const fetchImpl = target.fetchImpl ?? fetch;
  const retries = target.retries ?? DEFAULT_SEED_RETRIES;
  const retryDelayMs = target.retryDelayMs ?? DEFAULT_SEED_RETRY_DELAY_MS;
  const timeoutMs = target.timeoutMs ?? DEFAULT_SEED_TIMEOUT_MS;
  const url = new URL(RESPONSE_STORE_SEED_PATH, target.targetUrl);
  let written = 0;
  for (const file of output.files) {
    const body = fs.readFileSync(path.join(output.dir, file), "utf8");
    let lastError = "";
    let done = false;
    for (let attempt = 0; attempt <= retries && !done; attempt++) {
      if (attempt > 0) await delay(retryDelayMs);
      const headers = new Headers(target.headers);
      headers.set("content-type", "application/json");
      headers.set(VINEXT_PRERENDER_SECRET_HEADER, target.secret);
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "POST",
          headers,
          body,
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        continue;
      }
      if (response.ok) {
        const result = (await response.json().catch(() => null)) as { written?: unknown } | null;
        if (typeof result?.written !== "number") {
          lastError = "the seed endpoint returned an unexpected body";
          continue;
        }
        written += result.written;
        done = true;
        break;
      }
      await response.body?.cancel().catch(() => {});
      lastError = `HTTP ${response.status}`;
      if (!isRetryableSeedStatus(response.status)) break;
    }
    if (!done) {
      throw new Error(`could not seed ${file} (${lastError})`);
    }
  }
  return written;
}
