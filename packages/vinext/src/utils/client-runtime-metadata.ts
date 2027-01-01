import path from "pathslash";
import {
  readClientBuildManifest,
  findClientEntryFile,
  findPagesClientEntryFile,
  isPagesClientEntryChunk,
} from "./client-build-manifest.js";
import {
  readClientEntryManifest,
  readClientReferenceSources,
  findClientEntryFileFromVinextManifest,
  findPagesClientEntryFileFromVinextManifest,
} from "./client-entry-manifest.js";
import {
  addDynamicImportPreloadAliases,
  computeLazyChunks,
  computeDynamicImportPreloads,
  dynamicImportPreloadsWithBase,
} from "./lazy-chunks.js";
import {
  isSharedClientChunkName,
  manifestFileWithBase,
  manifestFileWithAssetPrefix,
} from "./manifest-paths.js";
import { isAbsoluteAssetPrefix, resolveAssetsDir } from "./asset-prefix.js";
import type { ClientReferenceChunks } from "./client-reference-chunks.js";
import { appendDeploymentIdQuery } from "./deployment-id.js";
import {
  collectSubresourceIntegrityManifest,
  type SubresourceIntegrityManifest,
} from "../build/subresource-integrity.js";

type ClientRuntimeMetadata = {
  clientEntryFile?: string;
  appBootstrapPreinitModules?: string[];
  appBootstrapPreloadModules?: string[];
  appRouteManifestModule?: string;
  appClientReferenceChunks?: ClientReferenceChunks;
  cssGraph?: Record<string, { imports?: string[]; css?: string[] }>;
  lazyChunks?: string[];
  dynamicPreloads?: Record<string, string[]>;
  crossEnvCssAssets?: string[];
  sharedChunks?: string[];
  subresourceIntegrity?: SubresourceIntegrityManifest;
};

/**
 * Shared Pages Router chunk files, keyed on Rolldown chunk names rather than
 * emitted file names so user-configured `chunkFileNames` (e.g. hash-only
 * patterns) keep their modulepreload/script tags.
 */
function collectSharedChunkFiles(
  buildManifest: NonNullable<ReturnType<typeof readClientBuildManifest>>,
  applyBase: (file: string) => string,
): string[] | undefined {
  const files = new Set<string>();
  const visitedKeys = new Set<string>();
  // Every Pages document runs the client entry, so it needs the entry's whole
  // static import graph, whatever the chunks in it are named.
  const addStaticImports = (key: string) => {
    for (const importedKey of buildManifest[key]?.imports ?? []) {
      if (visitedKeys.has(importedKey)) continue;
      visitedKeys.add(importedKey);
      const importedFile = buildManifest[importedKey]?.file;
      if (importedFile?.endsWith(".js")) files.add(applyBase(importedFile));
      addStaticImports(importedKey);
    }
  };
  for (const [key, chunk] of Object.entries(buildManifest)) {
    if (chunk.file.endsWith(".js") && isSharedClientChunkName(chunk.name)) {
      files.add(applyBase(chunk.file));
    }
    if (isPagesClientEntryChunk(key, chunk)) addStaticImports(key);
  }
  return files.size > 0 ? [...files] : undefined;
}

function collectCssGraph(
  buildManifest: NonNullable<ReturnType<typeof readClientBuildManifest>>,
  applyBase: (file: string) => string,
): NonNullable<ClientRuntimeMetadata["cssGraph"]> | undefined {
  const cssGraph: NonNullable<ClientRuntimeMetadata["cssGraph"]> = {};

  for (const [key, chunk] of Object.entries(buildManifest)) {
    const imports = chunk.imports ?? [];
    const css = (chunk.css ?? []).map(applyBase);
    if (imports.length === 0 && css.length === 0) continue;
    cssGraph[key] = {
      ...(imports.length > 0 ? { imports } : {}),
      ...(css.length > 0 ? { css } : {}),
    };
  }

  return Object.keys(cssGraph).length > 0 ? cssGraph : undefined;
}

/**
 * The chunks the App Router browser entry statically imports, split by whether
 * they can run ahead of the shell. A preinitialized module evaluates as soon as
 * it loads, which on a reload can be before `<body>` has streamed. Evaluating
 * the browser runtime starts hydration, so a chunk that holds or imports it is
 * only preloaded, and runs when React's bootstrap script does. A user chunk
 * group can put the runtime in one of these chunks.
 */
function collectAppBootstrapModules(
  buildManifest: NonNullable<ReturnType<typeof readClientBuildManifest>>,
  appBrowserEntry: string | undefined,
  appBrowserRuntime: string | undefined,
  applyBase: (file: string) => string,
): { preinit?: string[]; preload?: string[] } {
  if (!appBrowserEntry) return {};

  const entryKey = Object.keys(buildManifest).find(
    (key) => buildManifest[key].file === appBrowserEntry,
  );
  if (!entryKey) return {};

  function evaluatesRuntime(key: string, seen = new Set<string>()): boolean {
    if (seen.has(key)) return false;
    seen.add(key);
    const chunk = buildManifest[key];
    if (!chunk) return false;
    if (chunk.file === appBrowserRuntime) return true;
    return (chunk.imports ?? []).some((importedKey) => evaluatesRuntime(importedKey, seen));
  }

  const preinit: string[] = [];
  const preload: string[] = [];
  const seenFiles = new Set<string>();
  const visitedChunks = new Set<string>();

  function visit(key: string): void {
    if (visitedChunks.has(key)) return;
    visitedChunks.add(key);

    const chunk = buildManifest[key];
    if (!chunk) return;

    for (const importedKey of chunk.imports ?? []) {
      const importedChunk = buildManifest[importedKey];
      if (importedChunk?.file.endsWith(".js") && !seenFiles.has(importedChunk.file)) {
        seenFiles.add(importedChunk.file);
        (evaluatesRuntime(importedKey) ? preload : preinit).push(applyBase(importedChunk.file));
      }
      visit(importedKey);
    }
  }

  visit(entryKey);
  return {
    ...(preinit.length > 0 ? { preinit } : {}),
    ...(preload.length > 0 ? { preload } : {}),
  };
}

/**
 * Read the client build manifest and compute runtime metadata used by
 * Cloudflare worker entry injection and Node production server startup.
 *
 * - `appBootstrapPreinitModules` — chunks the App Router browser entry imports,
 *   preinitialized during SSR.
 * - `appBootstrapPreloadModules` — those of them that would start hydration if
 *   evaluated ahead of the shell, preloaded during SSR instead.
 * - `appRouteManifestModule` — the App Router RouteManifest chunk, which the
 *   browser entry imports as it boots, preloaded during SSR.
 * - `appClientReferenceChunks` — what each App Router client reference loads
 *   in the browser, which the RSC render names in its Flight row.
 * - `lazyChunks` — chunks only reachable through dynamic `import()`, excluded
 *   from modulepreload hints.
 * - `dynamicPreloads` — per-module JS/CSS files for rendered `next/dynamic()`
 *   boundaries, injected as preload links during SSR.
 * - `cssGraph` — static chunk imports and stylesheets used to preserve Pages
 *   Router module-graph order in the initial HTML.
 * - `clientEntryFile` — the client entry chunk filename (optional, only
 *   needed for Pages Router).
 * - `subresourceIntegrity` — with `sriAlgorithm`, the `integrity` of the App
 *   Router browser entry and the chunks above it preinitializes or preloads,
 *   keyed by URL.
 *
 * All file paths are normalised with the configured `assetBase` (basePath)
 * and `assetPrefix`.
 */
export function computeClientRuntimeMetadata(opts: {
  clientDir: string;
  assetBase: string;
  assetPrefix: string;
  includeClientEntry?: boolean | "pages-client-entry";
  sriAlgorithm?: string;
  deploymentId?: string;
}): ClientRuntimeMetadata {
  const buildManifestPath = path.join(opts.clientDir, ".vite", "manifest.json");
  const buildManifest = readClientBuildManifest(buildManifestPath);
  const clientEntryManifest = readClientEntryManifest(opts.clientDir);

  const metadata: ClientRuntimeMetadata = {};

  if (opts.includeClientEntry) {
    const entryOptions = {
      buildManifest,
      clientDir: opts.clientDir,
      assetsSubdir: resolveAssetsDir(opts.assetPrefix),
      assetBase: opts.assetBase,
    };
    const entry =
      opts.includeClientEntry === "pages-client-entry"
        ? (findPagesClientEntryFileFromVinextManifest(clientEntryManifest, opts.assetBase) ??
          findPagesClientEntryFile(entryOptions))
        : (findClientEntryFileFromVinextManifest(clientEntryManifest, opts.assetBase) ??
          findClientEntryFile(entryOptions));
    if (entry) metadata.clientEntryFile = entry;
  }

  const appAssetUrl = (file: string): string => {
    const url = manifestFileWithAssetPrefix(file, opts.assetBase, opts.assetPrefix);
    return isAbsoluteAssetPrefix(opts.assetPrefix) ? url : "/" + url;
  };
  const appStylesheetUrl = (file: string): string => {
    const url = appAssetUrl(file);
    return opts.deploymentId ? appendDeploymentIdQuery(url, opts.deploymentId) : url;
  };
  // Hydration needs them, so they don't depend on Vite's build manifest.
  const referenceChunks = clientEntryManifest?.appClientReferenceChunks;
  if (referenceChunks) {
    metadata.appClientReferenceChunks = {
      references: referenceChunks.references,
      modules: referenceChunks.modules.map((module) => ({
        file: appAssetUrl(module.file),
        imports: module.imports.map(appAssetUrl),
        // The server links a stylesheet with the deployment query, and the
        // loader only skips one whose `<link>` has the same href. Its chunks
        // stay unversioned for their module identity.
        css: module.css.map(appStylesheetUrl),
        ...(module.sharedCss && module.sharedCss.length > 0
          ? { sharedCss: module.sharedCss.map(appStylesheetUrl) }
          : {}),
        ...(module.host
          ? { host: { file: appAssetUrl(module.host.file), index: module.host.index } }
          : {}),
      })),
    };
  }
  const crossEnvCssAssets = clientEntryManifest?.crossEnvCssAssets;
  if (crossEnvCssAssets && crossEnvCssAssets.length > 0) {
    metadata.crossEnvCssAssets = crossEnvCssAssets.map(appStylesheetUrl);
  }

  if (!buildManifest) return metadata;

  if (opts.includeClientEntry) {
    metadata.cssGraph = collectCssGraph(buildManifest, (file) =>
      manifestFileWithBase(file, opts.assetBase),
    );
    // SSR-manifest key-space (basePath only), like `lazyChunks` below.
    metadata.sharedChunks = collectSharedChunkFiles(buildManifest, (file) =>
      manifestFileWithBase(file, opts.assetBase),
    );
  }

  // The App Router files the SSR render names itself, by URL, to hash for SRI.
  const appBootstrapFiles = new Map<string, string>();
  const appBootstrapUrl = (file: string): string => {
    const url = appAssetUrl(file);
    appBootstrapFiles.set(url, file);
    return url;
  };
  const appBootstrapModules = collectAppBootstrapModules(
    buildManifest,
    clientEntryManifest?.appBrowserEntry,
    clientEntryManifest?.appBrowserRuntime,
    appBootstrapUrl,
  );
  metadata.appBootstrapPreinitModules = appBootstrapModules.preinit;
  metadata.appBootstrapPreloadModules = appBootstrapModules.preload;
  if (clientEntryManifest?.appRouteManifest) {
    metadata.appRouteManifestModule = appBootstrapUrl(clientEntryManifest.appRouteManifest);
  }
  if (opts.sriAlgorithm && clientEntryManifest?.appBrowserEntry) {
    // React's bootstrap script.
    appBootstrapUrl(clientEntryManifest.appBrowserEntry);
    metadata.subresourceIntegrity = collectSubresourceIntegrityManifest(
      opts.clientDir,
      appBootstrapFiles,
      opts.sriAlgorithm,
    );
  }
  // `lazyChunks` and `dynamicPreloads` live in DIFFERENT key-spaces and must be
  // normalised differently:
  //
  // - `lazyChunks` is consumed by `pages-asset-tags.ts`, which decides whether a
  //   chunk should get a `<link rel="modulepreload">` by membership test against
  //   the (base-relative, leading-slash-stripped) SSR-manifest values. So these
  //   must stay in the SSR-manifest key-space: basePath only, NEVER assetPrefix.
  //   Applying an absolute-URL assetPrefix here breaks the membership test and
  //   lets lazy chunks leak back into modulepreload hints.
  // - `dynamicPreloads` is consumed by `DynamicPreloadChunks` during SSR, which
  //   renders real `<link>` hrefs, so these DO need the full assetPrefix.
  const lazyChunks = computeLazyChunks(buildManifest).map((file) =>
    manifestFileWithBase(file, opts.assetBase),
  );
  if (lazyChunks.length > 0) metadata.lazyChunks = lazyChunks;

  const dynamicImportPreloads = computeDynamicImportPreloads(buildManifest);
  const clientReferenceSources = readClientReferenceSources(opts.clientDir);
  if (clientReferenceSources) {
    addDynamicImportPreloadAliases(dynamicImportPreloads, buildManifest, clientReferenceSources);
  }
  const dynamicPreloads = dynamicImportPreloadsWithBase(dynamicImportPreloads, (file) =>
    manifestFileWithAssetPrefix(file, opts.assetBase, opts.assetPrefix),
  );
  if (Object.keys(dynamicPreloads).length > 0) {
    metadata.dynamicPreloads = dynamicPreloads;
  }

  return metadata;
}
