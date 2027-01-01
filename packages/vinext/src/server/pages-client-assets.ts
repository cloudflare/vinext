import type { ClientReferenceChunks } from "../utils/client-reference-chunks.js";

export type AssetCrossOrigin = "" | "anonymous" | "use-credentials";

export type PagesClientAssets = {
  clientEntry?: string;
  appBootstrapPreinitModules?: string[];
  appBootstrapPreloadModules?: string[];
  appRouteManifestModule?: string;
  /** What each App Router client reference loads in the browser, by URL. */
  appClientReferenceChunks?: ClientReferenceChunks;
  ssrManifest?: Record<string, string[]>;
  /**
   * Shared Pages chunk files (framework, vinext runtime, client entry) keyed on
   * chunk names from this client build, in the SSR-manifest key-space.
   */
  sharedChunks?: string[];
  cssGraph?: Record<string, { imports?: string[]; css?: string[] }>;
  lazyChunks?: string[];
  dynamicPreloads?: Record<string, string[]>;
  /**
   * Cross-environment shared CSS asset URLs (`scanRscCssIds ∩ scanSsrCssIds`)
   * from the client build, used by SSR `DynamicPreloadChunks` to assign
   * `vite-rsc/importer-resources` precedence.
   */
  crossEnvCssAssets?: string[];
  /** next.config crossOrigin, defaulting to anonymous for Vite's CORS-fetched assets. */
  crossOrigin?: AssetCrossOrigin;
  /** Client bundle files outside `_next/static`, as URL pathnames. */
  clientBuildFiles?: string[];
  /**
   * `integrity` of the App Router scripts the SSR render names itself, keyed
   * by URL. Only production builds with `experimental.sri` have it.
   */
  subresourceIntegrity?: Record<string, string>;
};

let pagesClientAssets: PagesClientAssets = {};

export function setPagesClientAssets(assets: PagesClientAssets | undefined): void {
  pagesClientAssets = assets ?? {};
}

export function getPagesClientAssets(): PagesClientAssets {
  return pagesClientAssets;
}

/**
 * The `integrity` attribute value for a script URL, or undefined when the
 * build has none for it. A deployment ID query on the URL doesn't change the
 * file.
 */
export function getSubresourceIntegrity(
  assets: PagesClientAssets,
  url: string,
): string | undefined {
  const manifest = assets.subresourceIntegrity;
  if (!manifest) return undefined;
  const queryIndex = url.indexOf("?");
  return manifest[url] ?? (queryIndex === -1 ? undefined : manifest[url.slice(0, queryIndex)]);
}
