import { fileURLToPath } from "node:url";
import { finalizeStaticAssetsPrerenderOutput } from "./static-assets-adapter.build.js";

export type StaticAssetsAdapterOptions = {
  /** Workers Static Assets binding name. @default "ASSETS" */
  binding?: string;
  /**
   * The most files a deploy may upload as Static Assets, every asset
   * included. Cloudflare allows 20,000 per Worker version on Workers Free and
   * 100,000 on Workers Paid
   * (https://developers.cloudflare.com/workers/platform/limits/#static-assets).
   * Static shells with segment prefetch data that would pass it are left to
   * the data cache. @default 20000
   */
  maxAssetFiles?: number;
};

/**
 * Read-only page cache backed by Workers Static Assets.
 *
 * Locally prerendered Pages HTML/data and App HTML, RSC, and metadata are copied
 * into `dist/client` after the build. Runtime cache writes and invalidations are
 * intentionally no-ops; a new deployment replaces the cache contents.
 */
export function staticAssetsAdapter(options?: StaticAssetsAdapterOptions) {
  if (
    options?.binding !== undefined &&
    (typeof options.binding !== "string" || options.binding.length === 0)
  ) {
    throw new TypeError(
      "[vinext] staticAssetsAdapter({ binding }) must be a non-empty string binding name.",
    );
  }
  if (
    options?.maxAssetFiles !== undefined &&
    !(Number.isSafeInteger(options.maxAssetFiles) && options.maxAssetFiles > 0)
  ) {
    throw new TypeError(
      "[vinext] staticAssetsAdapter({ maxAssetFiles }) must be a positive whole number.",
    );
  }
  return {
    adapter: fileURLToPath(import.meta.resolve("./static-assets-adapter.runtime.js")),
    options,
    output: {
      finalizePrerenderOutput({
        root,
        clientOutDir,
        serverDir,
      }: {
        root: string;
        clientOutDir: string;
        serverDir?: string;
      }) {
        finalizeStaticAssetsPrerenderOutput(root, {
          clientOutDir,
          serverDir,
          maxAssetFiles: options?.maxAssetFiles,
        });
      },
    },
    capabilities: {
      buildIdentity: "response-header" as const,
      warmup: "data-cache" as const,
    },
  };
}
