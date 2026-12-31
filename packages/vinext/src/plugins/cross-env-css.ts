import { createHash } from "node:crypto";
import path from "pathslash";
import { isCSSRequest, type Plugin, type Rollup } from "vite";
import type { PluginApi } from "@vitejs/plugin-rsc";
import { collectClientReferenceSources } from "../build/client-reference-chunks.js";
import { isAbsoluteAssetPrefix } from "../utils/asset-prefix.js";
import { manifestFileWithAssetPrefix } from "../utils/manifest-paths.js";
import {
  BUILD_DYNAMIC_CSS_PLACEHOLDER_PREFIX,
  BUILD_DYNAMIC_SHARED_CSS_PLACEHOLDER_PREFIX,
  toManifestModuleId,
} from "./dynamic-preload-metadata.js";

const SPECIAL_CSS_QUERY_RE = /[?&](?:worker|sharedworker|raw|url|inline|transform-only)\b/;
const CSS_MODULE_RE = /\.module\.(?:css|less|sass|scss|styl|stylus|pcss|postcss|sss)(?:$|\?)/;
const DYNAMIC_CSS_PLACEHOLDER_RE = new RegExp(
  `(["'\`])${BUILD_DYNAMIC_CSS_PLACEHOLDER_PREFIX}([A-Za-z0-9_-]+)\\1`,
  "g",
);
const DYNAMIC_SHARED_CSS_PLACEHOLDER_RE = new RegExp(
  `(["'\`])${BUILD_DYNAMIC_SHARED_CSS_PLACEHOLDER_PREFIX}([A-Za-z0-9_-]+)\\1`,
  "g",
);

export type CrossEnvCssAssetConfig = {
  basePath: string;
  assetPrefix: string;
};

type RscPluginWithApi = Plugin & {
  api?: PluginApi;
};

function isEmittedStylesheetId(id: string): boolean {
  return isCSSRequest(id) && !SPECIAL_CSS_QUERY_RE.test(id);
}

function isCssModuleId(id: string): boolean {
  return CSS_MODULE_RE.test(id);
}

function isVirtualModuleId(id: string): boolean {
  return id.startsWith("\0") || id.startsWith("virtual:");
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}

function sourcesEqual(a: string | Uint8Array, b: string | Uint8Array): boolean {
  if (typeof a === "string" && typeof b === "string") return a === b;
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    return a.byteLength === b.byteLength && Buffer.compare(a, b) === 0;
  }
  return false;
}

/**
 * Identify single-environment stylesheets that are "sandwiched" around a
 * cross-env shared stylesheet in the same environment's static import graph
 * (both direct imports within one module and transitive imports across JS
 * modules that may be co-bundled into one chunk, e.g.
 * `local-reset.css -> global.css -> comp.module.css` or
 * `ChildA(a.css) -> global.css -> ChildB(b.css)`).
 *
 * Without isolating one side of the sandwich, Vite merges both single-env
 * stylesheets into one chunk CSS file, making `before -> shared -> after`
 * order impossible.
 *
 * Because Vite's `vite:css-post` treats `.module.css` as `isPureCssChunk =
 * false` (keeping an isolated `.module.css` in `chunk.imports`), we prefer
 * isolating plain `.css` sides (true pure-CSS chunks, zero extra JS chunks).
 * When both sides contain `.module.css`, we isolate the post-shared side in
 * `rsc` (where `chunk.viteMetadata.importedCss` precedes `chunk.imports`) and
 * the pre-shared side in `client` (where `chunk.imports` precedes
 * `chunk.viteMetadata.importedCss`).
 */
function collectSandwichCssIds(
  importsByModule: ReadonlyMap<string, readonly string[]>,
  crossEnvCssIds: ReadonlySet<string>,
  rscOut: Set<string>,
  clientOut: Set<string>,
): void {
  const collectTransitiveCss = (modId: string, visited: Set<string>, ordered: string[]): void => {
    if (visited.has(modId) || isVirtualModuleId(modId)) return;
    visited.add(modId);
    for (const dep of importsByModule.get(modId) ?? []) {
      collectTransitiveCss(dep, visited, ordered);
    }
    if (isEmittedStylesheetId(modId)) {
      ordered.push(modId);
    }
  };

  for (const modId of importsByModule.keys()) {
    if (isEmittedStylesheetId(modId) || isVirtualModuleId(modId)) continue;
    const ordered: string[] = [];
    const visited = new Set<string>();
    collectTransitiveCss(modId, visited, ordered);
    if (ordered.length < 3) continue;

    // Partition single-env stylesheets into contiguous segments separated by
    // one or more cross-env shared stylesheets.
    const segments: string[][] = [];
    let current: string[] = [];
    for (const cssId of ordered) {
      if (crossEnvCssIds.has(cssId)) {
        if (current.length > 0) {
          segments.push(current);
          current = [];
        }
      } else {
        current.push(cssId);
      }
    }
    if (current.length > 0) segments.push(current);
    if (segments.length < 2) continue;

    if (segments.length === 2) {
      const [before, after] = segments as [string[], string[]];
      const afterHasModule = after.some(isCssModuleId);
      const beforeHasModule = before.some(isCssModuleId);
      if (!afterHasModule) {
        for (const id of after) {
          rscOut.add(id);
          clientOut.add(id);
        }
      } else if (!beforeHasModule) {
        for (const id of before) {
          rscOut.add(id);
          clientOut.add(id);
        }
      } else {
        for (const id of after) rscOut.add(id);
        for (const id of before) clientOut.add(id);
      }
    } else {
      const afterAll = segments.slice(1).flat();
      const beforeAll = segments.slice(0, -1).flat();
      for (const id of afterAll) rscOut.add(id);
      if (!afterAll.some(isCssModuleId)) {
        for (const id of afterAll) clientOut.add(id);
      } else {
        for (const id of beforeAll) clientOut.add(id);
      }
    }
  }
}

/**
 * Reorder `chunk.viteMetadata.importedCss` to match the chunk's static source
 * import order when Vite's `vite:css-post` appended pure-CSS chunks after the
 * chunk's own CSS.
 *
 * Vite merges a pure-CSS chunk's `importedCss` into its importer chunk via
 * `chunk.viteMetadata.importedCss.add(file)` in `generateBundle`, which always
 * places imported pure-CSS chunks *after* the importer's own CSS — even when
 * the importer imported the pure-CSS file first (e.g. `import './global.css'`
 * before `import styles from './server.module.css'`).
 */
function reorderChunkImportedCss(
  chunk: Rollup.OutputChunk,
  separatedCssFilesByModuleId: ReadonlyMap<string, readonly string[]>,
  allSeparatedCssFiles: ReadonlySet<string>,
  getModuleInfo: (id: string) => Rollup.ModuleInfo | null,
  includeExternalSeparated = false,
): void {
  const importedCss = chunk.viteMetadata?.importedCss;
  if (!importedCss || importedCss.size === 0) return;

  let hasSeparatedCss = false;
  for (const file of importedCss) {
    if (allSeparatedCssFiles.has(file)) {
      hasSeparatedCss = true;
      break;
    }
  }
  if (!hasSeparatedCss && includeExternalSeparated) {
    // In RSC, an isolated `.module.css` stays in `chunk.imports` (not
    // `importedCss`). Check whether any module in this chunk directly imports
    // a separated stylesheet so we can place it in source order inside
    // `importedCss` ahead of `chunk.imports` (`@vitejs/plugin-rsc` deduplicates).
    for (const id of chunk.moduleIds) {
      const info = getModuleInfo(id);
      if (!info) continue;
      for (const dep of info.importedIds) {
        if (separatedCssFilesByModuleId.has(dep)) {
          hasSeparatedCss = true;
          break;
        }
      }
      if (hasSeparatedCss) break;
    }
  }
  if (!hasSeparatedCss) return;
  if (!includeExternalSeparated && importedCss.size <= 1) return;

  const ownCssFiles: string[] = [];
  for (const file of importedCss) {
    if (!allSeparatedCssFiles.has(file)) ownCssFiles.push(file);
  }

  const chunkModuleSet = new Set(chunk.moduleIds);
  // Rollup/Rolldown orders `chunk.moduleIds` bottom-up (leaf `.css` modules
  // appear before their JS importers). Compute true in-degree-0 roots within
  // `chunkModuleSet`, preferring `facadeModuleId` first and NEVER starting
  // from stylesheet modules before non-stylesheet modules.
  const importedWithinChunk = new Set<string>();
  for (const id of chunk.moduleIds) {
    const info = getModuleInfo(id);
    if (!info) continue;
    for (const importedId of info.importedIds) {
      if (importedId !== id && chunkModuleSet.has(importedId)) {
        importedWithinChunk.add(importedId);
      }
    }
  }

  const roots: string[] = [];
  const addedRoot = new Set<string>();
  const addRoot = (id: string): void => {
    if (addedRoot.has(id)) return;
    addedRoot.add(id);
    roots.push(id);
  };

  if (
    chunk.facadeModuleId &&
    chunkModuleSet.has(chunk.facadeModuleId) &&
    !isEmittedStylesheetId(chunk.facadeModuleId)
  ) {
    addRoot(chunk.facadeModuleId);
  }
  for (const id of chunk.moduleIds) {
    if (!importedWithinChunk.has(id) && !isEmittedStylesheetId(id)) addRoot(id);
  }
  // Fallback for JS cycles inside the chunk without an in-degree-0 entry.
  for (const id of chunk.moduleIds) {
    if (!isEmittedStylesheetId(id)) addRoot(id);
  }
  if (
    chunk.facadeModuleId &&
    chunkModuleSet.has(chunk.facadeModuleId) &&
    isEmittedStylesheetId(chunk.facadeModuleId)
  ) {
    addRoot(chunk.facadeModuleId);
  }
  for (const id of chunk.moduleIds) {
    if (!importedWithinChunk.has(id) && isEmittedStylesheetId(id)) addRoot(id);
  }
  for (const id of chunk.moduleIds) {
    if (isEmittedStylesheetId(id)) addRoot(id);
  }

  const visited = new Set<string>();
  const ordered: string[] = [];
  const added = new Set<string>();
  let addedOwnCss = false;

  const pushFile = (file: string, isExternalSeparated = false): void => {
    if (
      (!importedCss.has(file) && !(includeExternalSeparated && isExternalSeparated)) ||
      added.has(file)
    ) {
      return;
    }
    added.add(file);
    ordered.push(file);
  };

  const visit = (id: string): void => {
    if (visited.has(id)) return;
    visited.add(id);

    const separatedFiles = separatedCssFilesByModuleId.get(id);
    if (separatedFiles) {
      const info = getModuleInfo(id);
      if (info) {
        for (const importedId of info.importedIds) {
          visit(importedId);
        }
      }
      for (const file of separatedFiles) pushFile(file, true);
      return;
    }

    if (chunkModuleSet.has(id) && isEmittedStylesheetId(id)) {
      // Recurse into stylesheet dependencies (CSS Modules `composes` / `@import`)
      // before emitting this chunk's own CSS so composed shared stylesheets land first.
      const info = getModuleInfo(id);
      if (info) {
        for (const importedId of info.importedIds) {
          visit(importedId);
        }
      }
      if (!addedOwnCss) {
        addedOwnCss = true;
        for (const file of ownCssFiles) pushFile(file);
      }
      return;
    }

    // Only recurse through modules belonging to this chunk (plus direct static
    // imports of separated CSS modules). Other chunks' CSS is already ordered
    // via chunk.imports.
    if (!chunkModuleSet.has(id)) return;

    const info = getModuleInfo(id);
    if (!info) return;
    for (const importedId of info.importedIds) {
      visit(importedId);
    }
  };

  for (const rootId of roots) {
    visit(rootId);
  }
  for (const file of importedCss) {
    pushFile(file);
  }

  chunk.viteMetadata!.importedCss = new Set(ordered);
}

function formatClientDynamicCssHref(file: string, assetConfig: CrossEnvCssAssetConfig): string {
  const url = manifestFileWithAssetPrefix(file, assetConfig.basePath, assetConfig.assetPrefix);
  return isAbsoluteAssetPrefix(assetConfig.assetPrefix) ? url : `/${url}`;
}

function collectBundleChunkCss(
  chunkByFile: ReadonlyMap<string, Rollup.OutputChunk>,
  fileName: string,
  out: string[],
  seenCss: Set<string>,
  visitedChunks: Set<string>,
): void {
  if (visitedChunks.has(fileName)) return;
  visitedChunks.add(fileName);

  const chunk = chunkByFile.get(fileName);
  if (!chunk) return;

  for (const importedFile of chunk.imports) {
    collectBundleChunkCss(chunkByFile, importedFile, out, seenCss, visitedChunks);
  }
  for (const cssFile of chunk.viteMetadata?.importedCss ?? []) {
    if (seenCss.has(cssFile)) continue;
    seenCss.add(cssFile);
    out.push(cssFile);
  }
}

/**
 * Replace `loadableGenerated.css` placeholders emitted by
 * `dynamic-preload-metadata.ts` in client production chunks with the final,
 * source-ordered CSS asset URLs from the client bundle. Keeping each boundary's
 * CSS list inside the client chunk avoids injecting any global map into HTML
 * `<head>` while still letting `DynamicPreloadChunks` register React
 * `precedence="dynamic"` stylesheets on CSR error shells and client navigations.
 */
function resolveClientDynamicCssPlaceholders(
  bundle: Rollup.OutputBundle,
  root: string,
  assetConfig: CrossEnvCssAssetConfig,
  crossEnvCssAssets: ReadonlySet<string>,
  getModuleInfo: (id: string) => Rollup.ModuleInfo | null,
): void {
  const chunksWithPlaceholders: Rollup.OutputChunk[] = [];
  const chunkByFile = new Map<string, Rollup.OutputChunk>();
  for (const output of Object.values(bundle)) {
    if (output.type !== "chunk") continue;
    chunkByFile.set(output.fileName, output);
    if (
      output.code.includes(BUILD_DYNAMIC_CSS_PLACEHOLDER_PREFIX) ||
      output.code.includes(BUILD_DYNAMIC_SHARED_CSS_PLACEHOLDER_PREFIX)
    ) {
      chunksWithPlaceholders.push(output);
    }
  }
  if (chunksWithPlaceholders.length === 0) return;

  const chunkFileByModuleId = new Map<string, string>();
  for (const chunk of chunkByFile.values()) {
    for (const moduleId of chunk.moduleIds) {
      const normalized = toManifestModuleId(root, moduleId);
      if (normalized && !chunkFileByModuleId.has(normalized)) {
        chunkFileByModuleId.set(normalized, chunk.fileName);
      }
    }
  }
  for (const chunk of chunkByFile.values()) {
    if (!chunk.facadeModuleId) continue;
    const normalized = toManifestModuleId(root, chunk.facadeModuleId);
    if (normalized) {
      chunkFileByModuleId.set(normalized, chunk.fileName);
    }
  }
  const clientRefSources = collectClientReferenceSources(
    bundle,
    (id) => getModuleInfo(id)?.importedIds,
    root,
  );
  if (clientRefSources) {
    for (const [key, fileName] of Object.entries(clientRefSources)) {
      if (!chunkFileByModuleId.has(key)) {
        chunkFileByModuleId.set(key, fileName);
      }
    }
  }

  const collectBarrelChunks = (
    absId: string,
    targetFiles: string[],
    visited: Set<string>,
  ): void => {
    if (visited.has(absId)) return;
    visited.add(absId);
    const normalized = toManifestModuleId(root, absId);
    if (normalized) {
      const chunkFile = chunkFileByModuleId.get(normalized);
      if (chunkFile) {
        targetFiles.push(chunkFile);
        return;
      }
    }
    const info = getModuleInfo(absId);
    if (!info) return;
    for (const dep of info.importedIds) {
      collectBarrelChunks(dep, targetFiles, visited);
    }
  };

  const resolveCssFiles = (encoded: string): string[] | null => {
    let moduleIds: string[];
    try {
      const parsed: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
      moduleIds = Array.isArray(parsed)
        ? parsed.filter((v): v is string => typeof v === "string")
        : [];
    } catch {
      // Malformed placeholder payload falls back to an empty CSS list.
      return null;
    }

    const cssFiles: string[] = [];
    const seenCss = new Set<string>();
    for (const moduleId of moduleIds) {
      const targetFile = chunkFileByModuleId.get(moduleId);
      if (targetFile) {
        collectBundleChunkCss(chunkByFile, targetFile, cssFiles, seenCss, new Set());
        continue;
      }
      // Fallback for pure re-export barrels folded out of `chunk.moduleIds`:
      // follow static `importedIds` in the module graph to their emitting chunk(s).
      const barrelTargets: string[] = [];
      collectBarrelChunks(path.resolve(root, moduleId), barrelTargets, new Set());
      for (const barrelFile of barrelTargets) {
        collectBundleChunkCss(chunkByFile, barrelFile, cssFiles, seenCss, new Set());
      }
    }
    return cssFiles;
  };

  for (const chunk of chunksWithPlaceholders) {
    if (chunk.code.includes(BUILD_DYNAMIC_CSS_PLACEHOLDER_PREFIX)) {
      chunk.code = chunk.code.replace(
        DYNAMIC_CSS_PLACEHOLDER_RE,
        (_match, _quote: string, encoded: string) => {
          const cssFiles = resolveCssFiles(encoded);
          if (!cssFiles) return "[]";
          return JSON.stringify(
            cssFiles.map((file) => formatClientDynamicCssHref(file, assetConfig)),
          );
        },
      );
    }
    if (chunk.code.includes(BUILD_DYNAMIC_SHARED_CSS_PLACEHOLDER_PREFIX)) {
      chunk.code = chunk.code.replace(
        DYNAMIC_SHARED_CSS_PLACEHOLDER_RE,
        (_match, _quote: string, encoded: string) => {
          const cssFiles = resolveCssFiles(encoded);
          if (!cssFiles || crossEnvCssAssets.size === 0) return "[]";
          return JSON.stringify(
            cssFiles
              .filter((file) => crossEnvCssAssets.has(file))
              .map((file) => formatClientDynamicCssHref(file, assetConfig)),
          );
        },
      );
    }
  }
}

type CrossEnvCssCodeSplittingGroup = {
  name: (moduleId: string) => string | null;
  minSize: number;
  priority: number;
};

export type CrossEnvCssController = {
  /**
   * Rolldown `codeSplitting` group for the client build (isolates cross-env
   * shared CSS and client-side sandwiched CSS). Single-environment
   * non-sandwiched stylesheets return `null` and keep Vite/Next.js default
   * `cssChunking: true` merging.
   */
  codeSplittingGroup: CrossEnvCssCodeSplittingGroup;
  /**
   * Rolldown `codeSplitting` group for the RSC build (isolates cross-env
   * shared CSS and RSC-side sandwiched CSS).
   */
  rscCodeSplittingGroup: CrossEnvCssCodeSplittingGroup;
  /**
   * Emitted CSS asset filenames in the client bundle that belong to cross-env
   * shared stylesheets (`scanRscCssIds ∩ scanSsrCssIds`), populated during
   * client `generateBundle` before `vinext:client-entry-manifest` runs.
   */
  getCrossEnvCssAssets: () => ReadonlySet<string>;
  plugin: Plugin;
};

/**
 * In Next.js (`cssChunking: true`), a stylesheet imported by both a Server
 * Component (e.g. `app/page/layout.tsx`) and a Client Component or
 * `next/dynamic` boundary (e.g. `app/page/component.tsx`) is emitted once as a
 * shared CSS chunk so React can order and deduplicate it by `href`.
 *
 * In Vite + `@vitejs/plugin-rsc`, the `rsc` and `client` environments are
 * separate builds, so neither build sees the other's importer. Without
 * cross-environment coordination, each build merges the shared stylesheet into
 * a differently hashed chunk (e.g. `global.css + server.module.css` in RSC,
 * `global.css + component.module.css` in Client), making href deduplication
 * and cascade order impossible.
 *
 * This plugin observes CSS module IDs during `@vitejs/plugin-rsc`'s existing
 * `rsc` and `ssr` scan builds, then isolates ONLY the intersection
 * (`scanRscCssIds ∩ scanSsrCssIds`) into shared pure-CSS chunks across the
 * real `rsc` and `client` builds — preserving default CSS chunking for every
 * single-environment stylesheet.
 */
export function createCrossEnvCssPlugin(
  getAssetConfig: () => CrossEnvCssAssetConfig = () => ({ basePath: "", assetPrefix: "" }),
): CrossEnvCssController {
  let rscApi: PluginApi | undefined;
  let root = process.cwd();
  const scanRscCssIds = new Set<string>();
  const scanSsrCssIds = new Set<string>();
  const scanRscImportsByModule = new Map<string, string[]>();
  const scanSsrImportsByModule = new Map<string, string[]>();
  let crossEnvCssIds = new Set<string>();
  let rscSandwichCssIds = new Set<string>();
  let clientSandwichCssIds = new Set<string>();

  // Per-build mappings populated in `renderChunk` (post) and consumed in
  // `generateBundle` (post) before `@vitejs/plugin-rsc` collects CSS deps.
  const rscSeparatedFilesByModuleId = new Map<string, string[]>();
  const clientSeparatedFilesByModuleId = new Map<string, string[]>();
  const rscEmittedCrossEnvAssets = new Map<string, string | Uint8Array>();
  let clientCrossEnvCssAssets = new Set<string>();

  const makeCodeSplittingGroup = (
    getSandwichIds: () => ReadonlySet<string>,
  ): CrossEnvCssCodeSplittingGroup => ({
    name(moduleId: string): string | null {
      if (crossEnvCssIds.has(moduleId)) {
        return `vinext-shared-css-${shortHash(moduleId)}`;
      }
      if (getSandwichIds().has(moduleId)) {
        return `vinext-post-shared-css-${shortHash(moduleId)}`;
      }
      return null;
    },
    // Cross-env shared stylesheets (e.g. a small global.css) and sandwiched
    // stylesheets are often well below the client build's 10 KB `minSize`
    // default; setting `minSize: 0` ensures they emit as separate CSS chunks
    // so source import order can be preserved.
    minSize: 0,
    priority: 1_000_000,
  });

  const codeSplittingGroup = makeCodeSplittingGroup(() => clientSandwichCssIds);
  const rscCodeSplittingGroup = makeCodeSplittingGroup(() => rscSandwichCssIds);

  const plugin: Plugin = {
    name: "vinext:cross-env-css",
    apply: "build",
    configResolved(config) {
      root = config.root;
      rscApi = (
        config.plugins.find((p) => p.name === "rsc:minimal") as RscPluginWithApi | undefined
      )?.api;
    },
    buildStart() {
      const envName = this.environment?.name;
      const isScan =
        rscApi?.manager.isScanBuild === true && this.environment?.config.build.write === false;

      if (isScan) {
        if (envName === "rsc") {
          scanRscCssIds.clear();
          scanSsrCssIds.clear();
          scanRscImportsByModule.clear();
          scanSsrImportsByModule.clear();
          crossEnvCssIds = new Set();
          rscSandwichCssIds = new Set();
          clientSandwichCssIds = new Set();
          rscSeparatedFilesByModuleId.clear();
          clientSeparatedFilesByModuleId.clear();
          rscEmittedCrossEnvAssets.clear();
          clientCrossEnvCssAssets = new Set();
        }
        return;
      }

      if (envName === "rsc") {
        crossEnvCssIds = new Set([...scanRscCssIds].filter((id) => scanSsrCssIds.has(id)));
        rscSandwichCssIds = new Set();
        clientSandwichCssIds = new Set();
        if (crossEnvCssIds.size > 0) {
          collectSandwichCssIds(
            scanRscImportsByModule,
            crossEnvCssIds,
            rscSandwichCssIds,
            clientSandwichCssIds,
          );
          collectSandwichCssIds(
            scanSsrImportsByModule,
            crossEnvCssIds,
            rscSandwichCssIds,
            clientSandwichCssIds,
          );
        }
        rscSeparatedFilesByModuleId.clear();
        rscEmittedCrossEnvAssets.clear();
      } else if (envName === "client") {
        clientSeparatedFilesByModuleId.clear();
        clientCrossEnvCssAssets = new Set();
      }
    },
    moduleParsed(info) {
      const isScan =
        rscApi?.manager.isScanBuild === true && this.environment?.config.build.write === false;
      if (!isScan) return;

      const envName = this.environment?.name;
      if (envName !== "rsc" && envName !== "ssr") return;

      if (isEmittedStylesheetId(info.id)) {
        if (envName === "rsc") scanRscCssIds.add(info.id);
        else scanSsrCssIds.add(info.id);
      }

      if (!isVirtualModuleId(info.id)) {
        const importedIds = info.importedIds ?? [];
        if (importedIds.length > 0) {
          const targetMap = envName === "rsc" ? scanRscImportsByModule : scanSsrImportsByModule;
          targetMap.set(info.id, [...importedIds]);
        }
      }
    },
    renderChunk: {
      order: "post",
      handler(_code, chunk) {
        if (rscApi?.manager.isScanBuild) return null;
        const envName = this.environment?.name;
        if (envName !== "rsc" && envName !== "client") return null;
        const sandwichIds = envName === "rsc" ? rscSandwichCssIds : clientSandwichCssIds;
        if (crossEnvCssIds.size === 0 && sandwichIds.size === 0) return null;

        const importedCss = chunk.viteMetadata?.importedCss;
        if (!importedCss || importedCss.size === 0) return null;

        const targetMap =
          envName === "rsc" ? rscSeparatedFilesByModuleId : clientSeparatedFilesByModuleId;
        for (const moduleId of chunk.moduleIds) {
          if (crossEnvCssIds.has(moduleId) || sandwichIds.has(moduleId)) {
            targetMap.set(moduleId, [...importedCss]);
          }
        }
        return null;
      },
    },
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        if (rscApi?.manager.isScanBuild) return;
        const envName = this.environment?.name;
        if (envName !== "rsc" && envName !== "client") return;

        const sandwichIds = envName === "rsc" ? rscSandwichCssIds : clientSandwichCssIds;
        if (crossEnvCssIds.size > 0 || sandwichIds.size > 0) {
          const filesByModuleId =
            envName === "rsc" ? rscSeparatedFilesByModuleId : clientSeparatedFilesByModuleId;
          const allSeparatedCssFiles = new Set<string>();
          const trueCrossEnvCssFiles = new Set<string>();
          for (const [moduleId, files] of filesByModuleId) {
            const isTrueCrossEnv = crossEnvCssIds.has(moduleId);
            for (const file of files) {
              allSeparatedCssFiles.add(file);
              if (isTrueCrossEnv) {
                trueCrossEnvCssFiles.add(file);
              }
            }
          }

          if (allSeparatedCssFiles.size > 0) {
            if (envName === "client") {
              clientCrossEnvCssAssets = new Set(trueCrossEnvCssFiles);
            }
            for (const output of Object.values(bundle)) {
              if (output.type !== "chunk") continue;
              reorderChunkImportedCss(
                output,
                filesByModuleId,
                allSeparatedCssFiles,
                (id) => this.getModuleInfo(id),
                envName === "rsc",
              );
            }

            if (envName === "rsc" && trueCrossEnvCssFiles.size > 0) {
              // Track true cross-env CSS assets referenced by RSC chunks so client
              // generateBundle can avoid emitting a duplicate before plugin-rsc
              // copies RSC CSS assets into the client bundle.
              const referencedByRsc = new Set<string>();
              for (const output of Object.values(bundle)) {
                if (output.type !== "chunk") continue;
                for (const file of output.viteMetadata?.importedCss ?? []) {
                  if (trueCrossEnvCssFiles.has(file)) referencedByRsc.add(file);
                }
              }
              for (const fileName of referencedByRsc) {
                const asset = bundle[fileName];
                if (asset?.type === "asset") {
                  rscEmittedCrossEnvAssets.set(fileName, asset.source);
                }
              }
            } else if (envName === "client" && rscEmittedCrossEnvAssets.size > 0) {
              // `@vitejs/plugin-rsc`'s generateBundle (post) runs right after this
              // hook and re-emits every RSC-referenced CSS asset into the client
              // bundle. Drop any byte-identical cross-env copy from `bundle` here
              // so plugin-rsc emits it once without a Rolldown overwrite warning.
              for (const [fileName, rscSource] of rscEmittedCrossEnvAssets) {
                const existing = bundle[fileName];
                if (existing?.type === "asset" && sourcesEqual(existing.source, rscSource)) {
                  delete bundle[fileName];
                }
              }
            }
          }
        }

        if (envName === "client") {
          resolveClientDynamicCssPlaceholders(
            bundle,
            root,
            getAssetConfig(),
            clientCrossEnvCssAssets,
            (id) => this.getModuleInfo(id),
          );
        }
      },
    },
  };

  return {
    codeSplittingGroup,
    rscCodeSplittingGroup,
    getCrossEnvCssAssets: () => clientCrossEnvCssAssets,
    plugin,
  };
}
