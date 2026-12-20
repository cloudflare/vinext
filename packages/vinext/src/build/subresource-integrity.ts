import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "pathslash";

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
function computeSubresourceIntegrity(content: Uint8Array, algorithm: string): string {
  return `${algorithm}-${createHash(algorithm).update(content).digest("base64")}`;
}

/**
 * Fail the build for an SRI algorithm Node can't hash with, as both of
 * Next.js's bundlers do for any production build with one set, App Router or
 * Pages Router: webpack's SubresourceIntegrityPlugin, installed for every
 * client compilation, throws from `crypto.createHash`
 * (packages/next/src/build/webpack-config.ts), and Turbopack bails with
 * "Unsupported SRI algorithm" (crates/next-api/src/sri_manifest.rs, called
 * from both app.rs and pages.rs).
 */
export function assertSubresourceIntegrityAlgorithm(algorithm: string): void {
  try {
    createHash(algorithm);
  } catch (cause) {
    throw new Error(`Unsupported SRI algorithm: ${algorithm}`, { cause });
  }
}

/**
 * Hash the client output files the App Router renders tags for. `files` maps
 * each URL to the file's path in the client output directory. A file that
 * isn't on disk gets no entry, so its tag renders without `integrity`, as
 * Next.js renders one whose manifest entry is missing.
 *
 * An algorithm outside Next.js's config schema (already warned about) is used
 * as webpack's SubresourceIntegrityPlugin uses it, passed to
 * `crypto.createHash`. One that Node can't hash with fails the build (see
 * assertSubresourceIntegrityAlgorithm).
 */
export function collectSubresourceIntegrityManifest(
  clientDir: string,
  files: ReadonlyMap<string, string>,
  algorithm: string,
): SubresourceIntegrityManifest | undefined {
  assertSubresourceIntegrityAlgorithm(algorithm);
  const manifest: SubresourceIntegrityManifest = {};
  for (const [url, file] of files) {
    const filePath = path.join(clientDir, file);
    if (!fs.existsSync(filePath)) continue;
    manifest[url] = computeSubresourceIntegrity(fs.readFileSync(filePath), algorithm);
  }
  return Object.keys(manifest).length > 0 ? manifest : undefined;
}
