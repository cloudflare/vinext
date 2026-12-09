import { assetPrefixPathname } from "../utils/asset-prefix.js";
import { readImageOptimizationSignal, type ImageConfig } from "./image-optimization.js";
import type { VinextAssetFetcher } from "./multi-stage.js";
import { NITRO_ASSETS_KEY, type NitroAssets } from "./nitro-public-files-plugin.js";
import { createStaticAssetRequest, resolveStaticAssetSignal } from "./worker-utils.js";

function getNitroAssets(): NitroAssets {
  const assets: unknown = Reflect.get(globalThis, Symbol.for(NITRO_ASSETS_KEY));
  if (!assets) {
    throw new Error("[vinext] The Nitro public files plugin did not run.");
  }
  return assets as NitroAssets;
}

// An asset fetch reaches vinext only when Nitro's static handler has no such
// file. Answering it here keeps the router from resolving the same file again.
function notFound(): Response {
  return new Response(null, { status: 404 });
}

type NitroFetchEntry = {
  fetch(request: Request): Promise<Response>;
};

/** The build-time config the App Router RSC entry exports for its hosts. */
export type NitroRscEntryConfig = {
  __assetPrefix?: unknown;
  __basePath?: unknown;
  __clientBuildFiles?: unknown;
  __imageAllowedWidths?: number[];
  __imageConfig?: ImageConfig;
};

/**
 * Serve the App Router image endpoint the router admitted. The RSC handler
 * answers `/_next/image` with a redirect to the source marked with an image
 * signal, and only a host that can read files replaces it with the image:
 * the Worker entry through its ASSETS binding, `vinext start` from disk.
 * Under Nitro neither runs, so without this the redirect itself went out
 * (#3740). Nitro's static handler plays the ASSETS binding's part, and a
 * source that isn't build output runs back through the entry, as
 * app-router-entry.ts does.
 */
async function serveNitroImageOptimization(
  request: Request,
  response: Response,
  entry: NitroFetchEntry,
  assets: NitroAssets,
  loadRscEntryConfig: () => Promise<NitroRscEntryConfig>,
): Promise<Response | null> {
  const signal = readImageOptimizationSignal(response);
  if (!signal) return null;
  const [config, { fetchSignalledPublicFile, serveWorkerImageOptimization }] = await Promise.all([
    loadRscEntryConfig(),
    import("./worker-image-optimization.js"),
  ]);
  return serveWorkerImageOptimization(
    request,
    signal,
    config.__imageAllowedWidths,
    config.__imageConfig,
    {
      assets,
      basePath: typeof config.__basePath === "string" ? config.__basePath : "",
      assetPathPrefix: assetPrefixPathname(
        typeof config.__assetPrefix === "string" ? config.__assetPrefix : "",
      ),
      clientBuildFiles: new Set(
        Array.isArray(config.__clientBuildFiles) ? config.__clientBuildFiles : [],
      ),
      fetchPublicFile: async (sourceRequest) =>
        fetchSignalledPublicFile(await entry.fetch(sourceRequest), sourceRequest, assets),
    },
  );
}

/**
 * Wrap the App Router SSR service that Nitro dispatches requests to, so a
 * public file the router resolves is served by Nitro's static handler, and
 * the image endpoint answers with the image. `loadRscEntryConfig` reads the
 * RSC entry's exported config the image endpoint needs.
 */
export function withNitroPublicFiles(
  entry: NitroFetchEntry,
  loadRscEntryConfig?: () => Promise<NitroRscEntryConfig>,
): NitroFetchEntry {
  return {
    async fetch(request) {
      const assets = getNitroAssets();
      if (assets.isAssetRequest(request)) return notFound();
      const response = await entry.fetch(request);
      if (loadRscEntryConfig) {
        const imageResponse = await serveNitroImageOptimization(
          request,
          response,
          entry,
          assets,
          loadRscEntryConfig,
        );
        if (imageResponse) return imageResponse;
      }
      const assetResponse = await resolveStaticAssetSignal(response, {
        fetchAsset: (path, requestHeaders) =>
          assets.fetch(createStaticAssetRequest(path, request, requestHeaders)),
      });
      return assetResponse ?? response;
    },
  };
}

type PagesWorkerEntry<Env, Context extends object> = {
  fetch(request: Request, env: Env, ctx: Context & { assets?: VinextAssetFetcher }): unknown;
};

/**
 * Give the Pages Router worker that Nitro dispatches requests to an asset
 * fetcher that reads files through Nitro's static handler.
 */
export function withNitroPagesPublicFiles<Env, Context extends object>(
  worker: PagesWorkerEntry<Env, Context>,
): PagesWorkerEntry<Env, Context> {
  return {
    fetch(request, env, ctx) {
      const assets = getNitroAssets();
      if (assets.isAssetRequest(request)) return notFound();
      return worker.fetch(request, env, { ...ctx, assets });
    },
  };
}
