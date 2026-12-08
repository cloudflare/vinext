import type { ClientReferenceChunks } from "../utils/client-reference-chunks.js";

export type AssetCrossOrigin = "" | "anonymous" | "use-credentials";

export type PagesClientAssets = {
  clientEntry?: string;
  appBootstrapPreinitModules?: string[];
  appBootstrapPreloadModules?: string[];
  appRouteManifestModule?: string;
  /**
   * Subresource Integrity hash (`experimental.sri`) of the App Router bootstrap
   * module, the chunks it statically imports and the RouteManifest chunk, by
   * URL. Production only, as in Next.js.
   */
  integrity?: Record<string, string>;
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
  /** next.config crossOrigin, defaulting to anonymous for Vite's CORS-fetched assets. */
  crossOrigin?: AssetCrossOrigin;
  /** Client bundle files outside `_next/static`, as URL pathnames. */
  clientBuildFiles?: string[];
};

let pagesClientAssets: PagesClientAssets = {};

export function setPagesClientAssets(assets: PagesClientAssets | undefined): void {
  pagesClientAssets = assets ?? {};
}

export function getPagesClientAssets(): PagesClientAssets {
  return pagesClientAssets;
}
