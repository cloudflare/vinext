import type { Plugin } from "vite";
import { globalStylesheetChunkName, isEmittedStylesheet } from "../build/client-build-config.js";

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

/**
 * The order the chunk's stylesheets run in, its own and the global ones it
 * imports, by module id: imports before importers, in import order.
 */
function stylesheetExecutionOrder(
  chunk: BundleChunk,
  globalStylesheetIds: ReadonlySet<string>,
  importedIds: (moduleId: string) => readonly string[],
): Map<string, number> {
  const chunkModules = new Set(chunk.moduleIds);
  const order = new Map<string, number>();
  const visited = new Set<string>();
  const visit = (moduleId: string) => {
    if (visited.has(moduleId)) return;
    visited.add(moduleId);
    if (globalStylesheetIds.has(moduleId)) {
      order.set(moduleId, order.size);
      return;
    }
    // Only this chunk's own modules decide where its stylesheets go.
    if (!chunkModules.has(moduleId)) return;
    for (const dependency of importedIds(moduleId)) visit(dependency);
    if (isEmittedStylesheet(moduleId)) order.set(moduleId, order.size);
  };
  // Walk from the modules nothing else in the chunk imports, so a stylesheet
  // is numbered where its importer runs it, not where the chunk lists it.
  const imported = new Set<string>();
  for (const moduleId of chunk.moduleIds) {
    for (const dependency of importedIds(moduleId)) imported.add(dependency);
  }
  for (const moduleId of chunk.moduleIds) {
    if (!imported.has(moduleId)) visit(moduleId);
  }
  // Modules only a cycle reaches.
  for (const moduleId of chunk.moduleIds) visit(moduleId);
  return order;
}

function orderGlobalStylesheets(
  bundle: Record<string, { type: string }>,
  importedIds: (moduleId: string) => readonly string[],
): void {
  const globalChunks = new Map<string, BundleChunk>();
  const globalStylesheetIds = new Set<string>();
  for (const [fileName, output] of Object.entries(bundle)) {
    if (output.type !== "chunk") continue;
    const chunk = output as unknown as BundleChunk;
    if (!chunk.viteMetadata || !isGlobalStylesheetChunk(chunk)) continue;
    globalChunks.set(fileName, chunk);
    for (const moduleId of chunk.moduleIds) globalStylesheetIds.add(moduleId);
  }
  if (globalChunks.size === 0) return;

  for (const output of Object.values(bundle)) {
    if (output.type !== "chunk") continue;
    const chunk = output as unknown as BundleChunk;
    const metadata = chunk.viteMetadata;
    if (!metadata) continue;
    const imported = chunk.imports.filter((file) => globalChunks.has(file));
    if (imported.length === 0) continue;

    const order = stylesheetExecutionOrder(chunk, globalStylesheetIds, importedIds);
    let firstOwn = Number.POSITIVE_INFINITY;
    for (const moduleId of chunk.moduleIds) {
      firstOwn = Math.min(firstOwn, order.get(moduleId) ?? Number.POSITIVE_INFINITY);
    }
    const placed = imported.map((file) => {
      const globalChunk = globalChunks.get(file)!;
      let position = Number.POSITIVE_INFINITY;
      for (const moduleId of globalChunk.moduleIds) {
        position = Math.min(position, order.get(moduleId) ?? Number.POSITIVE_INFINITY);
      }
      return { css: [...(globalChunk.viteMetadata?.importedCss ?? [])], position };
    });
    placed.sort((a, b) => a.position - b.position);
    // A global stylesheet the chunk runs before any of its own goes ahead of
    // the chunk's CSS; one it runs after them goes after it, as Vite already
    // places it. One whose import isn't found goes ahead.
    const isAfter = (entry: { position: number }) =>
      Number.isFinite(entry.position) && entry.position > firstOwn;
    const ordered = [
      ...placed.filter((entry) => !isAfter(entry)).flatMap((entry) => entry.css),
      ...metadata.importedCss,
      ...placed.filter(isAfter).flatMap((entry) => entry.css),
    ];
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
 * Keeps a chunk's global stylesheets in their import order around its own
 * CSS, and writes a global stylesheet the RSC and client builds both emit once.
 *
 * App Router builds give each global stylesheet a chunk of its own (see
 * `globalStylesheetChunkName`). That chunk has no JavaScript, so Vite removes
 * it in `generateBundle` and adds its CSS to each importer's `importedCss`,
 * after the importer's own CSS. A layout that imports `./global.css` and then
 * `./layout.module.css` would then link the CSS module first and the global
 * stylesheet after it, which reverses their cascade. This runs before Vite's
 * removal and puts a global stylesheet the chunk runs before its own CSS ahead
 * of that CSS, and leaves one it runs after it there. The chunk's own CSS is a
 * single file, so a global stylesheet imported between two of its own goes
 * after them all.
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
        orderGlobalStylesheets(
          bundle,
          (moduleId) => this.getModuleInfo(moduleId)?.importedIds ?? [],
        );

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
