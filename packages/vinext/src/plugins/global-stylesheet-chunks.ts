import type { Plugin } from "vite";
import { globalStylesheetChunkName } from "../build/client-build-config.js";

type BundleChunk = {
  type: "chunk";
  imports: string[];
  moduleIds: string[];
  viteMetadata?: { importedCss: Set<string> };
};

function isGlobalStylesheetChunk(chunk: BundleChunk): boolean {
  return (
    chunk.moduleIds.length > 0 &&
    chunk.moduleIds.every((moduleId) => globalStylesheetChunkName(moduleId) !== null)
  );
}

function orderGlobalStylesheetsFirst(bundle: Record<string, { type: string }>): void {
  const globalCssByChunk = new Map<string, readonly string[]>();
  for (const [fileName, output] of Object.entries(bundle)) {
    if (output.type !== "chunk") continue;
    const chunk = output as unknown as BundleChunk;
    if (!chunk.viteMetadata || !isGlobalStylesheetChunk(chunk)) continue;
    globalCssByChunk.set(fileName, [...chunk.viteMetadata.importedCss]);
  }
  if (globalCssByChunk.size === 0) return;

  for (const output of Object.values(bundle)) {
    if (output.type !== "chunk") continue;
    const chunk = output as unknown as BundleChunk;
    const metadata = chunk.viteMetadata;
    if (!metadata) continue;
    const globalCss = chunk.imports.flatMap((file) => globalCssByChunk.get(file) ?? []);
    if (globalCss.length === 0) continue;
    const ordered = [...globalCss, ...metadata.importedCss];
    metadata.importedCss.clear();
    for (const file of ordered) metadata.importedCss.add(file);
  }
}

function sameSource(a: string | Uint8Array, b: string | Uint8Array): boolean {
  if (typeof a === "string" || typeof b === "string") {
    const decoder = new TextDecoder();
    return (
      (typeof a === "string" ? a : decoder.decode(a)) ===
      (typeof b === "string" ? b : decoder.decode(b))
    );
  }
  return Buffer.from(a).equals(Buffer.from(b));
}

/**
 * Keeps a chunk's global stylesheets ahead of its own CSS, and writes a global
 * stylesheet the RSC and client builds both emit once.
 *
 * App Router builds give each global stylesheet a chunk of its own (see
 * `globalStylesheetChunkName`). That chunk has no JavaScript, so Vite removes
 * it in `generateBundle` and adds its CSS to each importer's `importedCss`,
 * after the importer's own CSS. A layout that imports `./global.css` and then
 * `./layout.module.css` would then link the CSS module first and the global
 * stylesheet after it, which reverses their cascade. This runs before Vite's
 * removal and puts the stylesheets of the chunks it imports first, in import
 * order, as Vite already orders the CSS of a chunk's imported chunks before its
 * own when it preloads a dynamic import.
 *
 * @vitejs/plugin-rsc copies the RSC build's stylesheets into the client
 * output as the client build ends. A global stylesheet that a server component
 * and a client chunk both import now has the same file name in both builds, so
 * that copy would overwrite the client build's own (Rolldown warns
 * FILE_NAME_CONFLICT). With the same contents, nothing is lost, so that
 * warning is dropped for those files only.
 */
export function createGlobalStylesheetChunksPlugin(): Plugin {
  // The stylesheets the RSC build's chunks link, which plugin-rsc copies.
  let rscStylesheets = new Map<string, string | Uint8Array>();
  // The client build's stylesheets whose RSC copy has the same contents.
  let identicalCopies = new Set<string>();
  return {
    name: "vinext:global-stylesheet-chunks",
    apply: "build",
    applyToEnvironment(environment) {
      return environment.name === "rsc" || environment.name === "client";
    },
    onLog(_level, log) {
      if (log.code !== "FILE_NAME_CONFLICT") return;
      for (const fileName of identicalCopies) {
        if (log.message.includes(`"${fileName}"`) || log.message.includes(` ${fileName} `)) {
          return false;
        }
      }
    },
    generateBundle: {
      order: "pre",
      handler(_options, bundle) {
        orderGlobalStylesheetsFirst(bundle);

        if (this.environment.name === "rsc") {
          rscStylesheets = new Map();
          for (const output of Object.values(bundle)) {
            if (output.type !== "chunk") continue;
            for (const fileName of output.viteMetadata?.importedCss ?? []) {
              const asset = bundle[fileName];
              if (asset?.type === "asset") rscStylesheets.set(fileName, asset.source);
            }
          }
          return;
        }

        identicalCopies = new Set();
        for (const [fileName, rscSource] of rscStylesheets) {
          const asset = bundle[fileName];
          if (asset?.type === "asset" && sameSource(asset.source, rscSource)) {
            identicalCopies.add(fileName);
          }
        }
      },
    },
  };
}
