import fs from "node:fs";
import { createHash } from "node:crypto";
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
import { appendDeploymentIdQuery } from "./deployment-id.js";
import type { ClientReferenceChunks } from "./client-reference-chunks.js";
import type { SriAlgorithm } from "../config/next-config.js";

type ClientRuntimeMetadata = {
  clientEntryFile?: string;
  appBootstrapPreinitModules?: string[];
  appBootstrapPreloadModules?: string[];
  appRouteManifestModule?: string;
  /** Subresource Integrity hash of each App Router bootstrap chunk, by URL. */
  integrity?: Record<string, string>;
  appClientReferenceChunks?: ClientReferenceChunks;
  cssGraph?: Record<string, { imports?: string[]; css?: string[] }>;
  lazyChunks?: string[];
  dynamicPreloads?: Record<string, string[]>;
  sharedChunks?: string[];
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
 * group can put the runtime in one of these chunks. Returns manifest file
 * names, not URLs.
 */
function collectAppBootstrapModules(
  buildManifest: NonNullable<ReturnType<typeof readClientBuildManifest>>,
  appBrowserEntry: string | undefined,
  appBrowserRuntime: string | undefined,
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
        (evaluatesRuntime(importedKey) ? preload : preinit).push(importedChunk.file);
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
 * Subresource Integrity hashes (`experimental.sri`) of the chunks the App
 * Router SSR entry names in `<script>` and `modulepreload` tags: the browser
 * entry, its static imports, and the RouteManifest chunk. Keyed by the served
 * URL so the renderer looks them up by the URL it emits. As in Next.js
 * (app-render/required-scripts.tsx only hashes the root main files), chunks
 * the client runtime loads later, routes and client references, are not
 * hashed. Next.js's SubresourceIntegrityPlugin hashes the emitted asset
 * bytes; the files are read back from `clientDir`, so this runs after the
 * client bundle is written.
 */
function collectAppBootstrapIntegrity(
  clientDir: string,
  algorithm: SriAlgorithm,
  files: (string | undefined)[],
  applyUrl: (file: string) => string,
): Record<string, string> | undefined {
  const integrity: Record<string, string> = {};
  for (const file of files) {
    if (!file) continue;
    const url = applyUrl(file);
    if (integrity[url] !== undefined) continue;
    const contents = fs.readFileSync(path.join(clientDir, file));
    integrity[url] = `${algorithm}-${createHash(algorithm).update(contents).digest("base64")}`;
  }
  return Object.keys(integrity).length > 0 ? integrity : undefined;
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
 * - `integrity` — Subresource Integrity hash per App Router bootstrap chunk
 *   URL, only when `sriAlgorithm` (`experimental.sri.algorithm`) is set.
 *
 * All file paths are normalised with the configured `assetBase` (basePath)
 * and `assetPrefix`.
 */
export function computeClientRuntimeMetadata(opts: {
  clientDir: string;
  assetBase: string;
  assetPrefix: string;
  includeClientEntry?: boolean | "pages-client-entry";
  sriAlgorithm?: SriAlgorithm;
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

  // A build with a deploymentId gave every import between its chunks the
  // deployment query, so each chunk URL named here carries it too: a module's
  // identity is its full URL (cloudflare/vinext#3437).
  const deploymentId = clientEntryManifest?.deploymentId;
  const versionChunkUrl = (url: string): string =>
    deploymentId && /\.m?js$/.test(url) ? appendDeploymentIdQuery(url, deploymentId) : url;
  const appAssetUrl = (file: string): string => {
    const url = manifestFileWithAssetPrefix(file, opts.assetBase, opts.assetPrefix);
    return versionChunkUrl(isAbsoluteAssetPrefix(opts.assetPrefix) ? url : "/" + url);
  };
  // Hydration needs them, so they don't depend on Vite's build manifest.
  const referenceChunks = clientEntryManifest?.appClientReferenceChunks;
  if (referenceChunks) {
    metadata.appClientReferenceChunks = {
      references: referenceChunks.references,
      modules: referenceChunks.modules.map((module) => ({
        file: appAssetUrl(module.file),
        imports: module.imports.map(appAssetUrl),
        css: module.css.map(appAssetUrl),
        ...(module.host
          ? { host: { file: appAssetUrl(module.host.file), index: module.host.index } }
          : {}),
      })),
    };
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

  // Manifest file names first: the integrity hashes read the files back.
  const appBootstrapFiles = collectAppBootstrapModules(
    buildManifest,
    clientEntryManifest?.appBrowserEntry,
    clientEntryManifest?.appBrowserRuntime,
  );
  metadata.appBootstrapPreinitModules = appBootstrapFiles.preinit?.map(appAssetUrl);
  metadata.appBootstrapPreloadModules = appBootstrapFiles.preload?.map(appAssetUrl);
  if (clientEntryManifest?.appRouteManifest) {
    metadata.appRouteManifestModule = appAssetUrl(clientEntryManifest.appRouteManifest);
  }
  if (opts.sriAlgorithm && clientEntryManifest?.appBrowserEntry) {
    metadata.integrity = collectAppBootstrapIntegrity(
      opts.clientDir,
      opts.sriAlgorithm,
      [
        clientEntryManifest.appBrowserEntry,
        ...(appBootstrapFiles.preinit ?? []),
        ...(appBootstrapFiles.preload ?? []),
        clientEntryManifest.appRouteManifest,
      ],
      appAssetUrl,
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
  // The route manifest chunk is loaded by the browser entry at startup (and
  // preloaded above), though nothing in the build manifest imports it.
  const eagerAppChunk = clientEntryManifest?.appRouteManifest;
  const lazyChunks = computeLazyChunks(buildManifest)
    .filter((file) => file !== eagerAppChunk)
    .map((file) => manifestFileWithBase(file, opts.assetBase));
  if (lazyChunks.length > 0) metadata.lazyChunks = lazyChunks;

  const dynamicImportPreloads = computeDynamicImportPreloads(buildManifest);
  const clientReferenceSources = readClientReferenceSources(opts.clientDir);
  if (clientReferenceSources) {
    addDynamicImportPreloadAliases(dynamicImportPreloads, buildManifest, clientReferenceSources);
  }
  const dynamicPreloads = dynamicImportPreloadsWithBase(dynamicImportPreloads, (file) =>
    versionChunkUrl(manifestFileWithAssetPrefix(file, opts.assetBase, opts.assetPrefix)),
  );
  if (Object.keys(dynamicPreloads).length > 0) {
    metadata.dynamicPreloads = dynamicPreloads;
  }

  return metadata;
}
