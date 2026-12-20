import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "pathslash";
import type { SubresourceIntegrityAlgorithm } from "../config/next-config.js";

/**
 * Integrity metadata for each client file, keyed by the URL the page loads it
 * from, as Next.js's `subresource-integrity-manifest.json` keys it by file.
 */
export type SubresourceIntegrityManifest = Record<string, string>;

/**
 * The `integrity` value for one file: `<algorithm>-<base64 digest>` of its
 * bytes, as Next.js's SubresourceIntegrityPlugin computes it
 * (packages/next/src/build/webpack/plugins/subresource-integrity-plugin.ts).
 */
function computeSubresourceIntegrity(
  content: Uint8Array,
  algorithm: SubresourceIntegrityAlgorithm,
): string {
  return `${algorithm}-${createHash(algorithm).update(content).digest("base64")}`;
}

/**
 * Hash the client output files the App Router renders tags for. `files` maps
 * each URL to the file's path in the client output directory. A file that
 * isn't on disk gets no entry, so its tag renders without `integrity`, as
 * Next.js renders one whose manifest entry is missing.
 */
export function collectSubresourceIntegrityManifest(
  clientDir: string,
  files: ReadonlyMap<string, string>,
  algorithm: SubresourceIntegrityAlgorithm,
): SubresourceIntegrityManifest | undefined {
  const manifest: SubresourceIntegrityManifest = {};
  for (const [url, file] of files) {
    const filePath = path.join(clientDir, file);
    if (!fs.existsSync(filePath)) continue;
    manifest[url] = computeSubresourceIntegrity(fs.readFileSync(filePath), algorithm);
  }
  return Object.keys(manifest).length > 0 ? manifest : undefined;
}
