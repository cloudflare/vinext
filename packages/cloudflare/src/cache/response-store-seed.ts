/**
 * The wire format `vinext deploy` seeds a Workers Response Store data cache
 * with, shared by the deploy (Node) and the gateway (Workers).
 *
 * A Response Store lives behind the deployed Worker, so the deploy can't write
 * it from Node the way it bulk-uploads KV (#562). It POSTs the entries to the
 * uploaded version's gateway instead, which stores each one through the data
 * adapter's own `set()`, exactly as a request storing it would.
 */

import { Buffer } from "node:buffer";
import type { IncrementalCacheValue } from "vinext/shims/cache";

/**
 * The gateway's seed endpoint. Like `/__vinext/prerender/*`, it is
 * framework-owned and answers only a request carrying the build's prerender
 * secret, which rotates on every build: a match proves the request reached
 * the version the deploy uploaded.
 */
export const RESPONSE_STORE_SEED_PATH = "/__vinext/response-store/seed";

/**
 * Entries per request. Each is one Store write from the gateway, so a batch
 * stays well inside a Worker invocation's subrequest limit.
 */
export const RESPONSE_STORE_SEED_BATCH_MAX_ENTRIES = 50;
/** Bytes per request, well under the Workers request body limit. */
export const RESPONSE_STORE_SEED_BATCH_MAX_BYTES = 8 * 1024 * 1024;

const ARRAY_BUFFER_MARKER = "$vinextSeedArrayBuffer";

/** One data cache write: what `CacheHandler.set()` receives. */
export type ResponseStoreSeedEntry = {
  key: string;
  value: IncrementalCacheValue;
  context: Record<string, unknown>;
};

/** Serialize entries for the seed endpoint, their bytes as base64. */
export function encodeResponseStoreSeedEntries(entries: readonly ResponseStoreSeedEntry[]): string {
  return JSON.stringify({ entries }, (_key, value: unknown) =>
    value instanceof ArrayBuffer
      ? { [ARRAY_BUFFER_MARKER]: Buffer.from(value).toString("base64") }
      : ArrayBuffer.isView(value)
        ? {
            [ARRAY_BUFFER_MARKER]: Buffer.from(
              value.buffer,
              value.byteOffset,
              value.byteLength,
            ).toString("base64"),
          }
        : value,
  );
}

/** The entries a seed request carries, or null when the body isn't one. */
export function decodeResponseStoreSeedEntries(body: string): ResponseStoreSeedEntry[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body, (_key, item: unknown) => {
      if (
        item &&
        typeof item === "object" &&
        typeof Reflect.get(item, ARRAY_BUFFER_MARKER) === "string"
      ) {
        const bytes = Buffer.from(Reflect.get(item, ARRAY_BUFFER_MARKER) as string, "base64");
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      }
      return item;
    });
  } catch {
    return null;
  }
  const entries = parsed && typeof parsed === "object" ? Reflect.get(parsed, "entries") : null;
  if (!Array.isArray(entries)) return null;
  for (const entry of entries) {
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof entry.key !== "string" ||
      !entry.value ||
      typeof entry.value !== "object" ||
      typeof entry.value.kind !== "string" ||
      !entry.context ||
      typeof entry.context !== "object"
    ) {
      return null;
    }
  }
  return entries as ResponseStoreSeedEntry[];
}

/**
 * Compare a supplied secret with the build's in constant time, as the
 * prerender endpoints do (vinext's `workerCapabilityMatches`): an empty
 * expected secret, which a build without one has, never matches.
 */
export function responseStoreSeedSecretMatches(
  provided: string | null,
  expected: string | null | undefined,
): boolean {
  if (!provided || !expected) return false;
  let mismatch = provided.length ^ expected.length;
  for (let index = 0; index < expected.length; index++) {
    mismatch |= (provided.charCodeAt(index) || 0) ^ expected.charCodeAt(index);
  }
  return mismatch === 0;
}
