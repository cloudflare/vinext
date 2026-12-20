import type { Plugin, Rolldown } from "vite";
import { isEmittedStylesheet, stylesheetChunkName } from "../build/client-build-config.js";

type BundleChunk = {
  type: "chunk";
  isEntry: boolean;
  imports: string[];
  dynamicImports: string[];
  facadeModuleId: string | null;
  moduleIds: string[];
  viteMetadata?: { importedCss: Set<string> };
};

function isStylesheetChunk(chunk: BundleChunk): boolean {
  return (
    chunk.moduleIds.length > 0 &&
    chunk.moduleIds.every((moduleId) => stylesheetChunkName(moduleId) !== null)
  );
}

/**
 * The order the chunk's stylesheets run in, its own and the ones it imports
 * from stylesheet chunks, by module id: imports before importers, in import
 * order.
 */
function stylesheetExecutionOrder(
  chunk: BundleChunk,
  splitStylesheetIds: ReadonlySet<string>,
  importedIds: (moduleId: string) => readonly string[],
): Map<string, number> {
  const chunkModules = new Set(chunk.moduleIds);
  const order = new Map<string, number>();
  const visited = new Set<string>();
  const visit = (moduleId: string) => {
    if (visited.has(moduleId)) return;
    visited.add(moduleId);
    if (splitStylesheetIds.has(moduleId)) {
      order.set(moduleId, order.size);
      return;
    }
    // Only this chunk's own modules decide where its stylesheets go.
    if (!chunkModules.has(moduleId)) return;
    for (const dependency of importedIds(moduleId)) visit(dependency);
    if (isEmittedStylesheet(moduleId)) order.set(moduleId, order.size);
  };
  // Walk from where the chunk starts running, so a stylesheet is numbered
  // where its importer runs it, not where the chunk lists it: its entry module
  // first (which a module in an import cycle may also import), then the
  // modules nothing else in the chunk imports. Stylesheets only a cycle with no
  // entry here reaches stay unnumbered, in Rolldown's order.
  if (chunk.facadeModuleId && chunkModules.has(chunk.facadeModuleId)) {
    visit(chunk.facadeModuleId);
  }
  const imported = new Set<string>();
  for (const moduleId of chunk.moduleIds) {
    for (const dependency of importedIds(moduleId)) imported.add(dependency);
  }
  for (const moduleId of chunk.moduleIds) {
    if (!imported.has(moduleId)) visit(moduleId);
  }
  return order;
}

function orderStylesheets(
  bundle: Record<string, { type: string }>,
  importedIds: (moduleId: string) => readonly string[],
): void {
  const stylesheetChunks = new Map<string, BundleChunk>();
  const splitStylesheetIds = new Set<string>();
  const loadedOnTheirOwn = new Set<string>();
  for (const [fileName, output] of Object.entries(bundle)) {
    if (output.type !== "chunk") continue;
    const chunk = output as unknown as BundleChunk;
    if (chunk.isEntry) loadedOnTheirOwn.add(fileName);
    for (const file of chunk.dynamicImports) loadedOnTheirOwn.add(file);
    if (!chunk.viteMetadata || !isStylesheetChunk(chunk)) continue;
    stylesheetChunks.set(fileName, chunk);
    for (const moduleId of chunk.moduleIds) splitStylesheetIds.add(moduleId);
  }
  if (stylesheetChunks.size === 0) return;
  // Read before any chunk's list changes.
  const cssOf = new Map<string, string[]>();
  for (const [fileName, chunk] of stylesheetChunks) {
    cssOf.set(fileName, [...(chunk.viteMetadata?.importedCss ?? [])]);
  }

  for (const [fileName, output] of Object.entries(bundle)) {
    if (output.type !== "chunk" || stylesheetChunks.has(fileName)) continue;
    const chunk = output as unknown as BundleChunk;
    const metadata = chunk.viteMetadata;
    if (!metadata) continue;
    const imported = chunk.imports.filter((file) => stylesheetChunks.has(file));
    if (imported.length === 0) continue;

    const order = stylesheetExecutionOrder(chunk, splitStylesheetIds, importedIds);
    let firstOwn = Number.POSITIVE_INFINITY;
    for (const moduleId of chunk.moduleIds) {
      firstOwn = Math.min(firstOwn, order.get(moduleId) ?? Number.POSITIVE_INFINITY);
    }
    const inImportOrder = imported.map((file) => {
      let position = Number.POSITIVE_INFINITY;
      for (const moduleId of stylesheetChunks.get(file)!.moduleIds) {
        position = Math.min(position, order.get(moduleId) ?? Number.POSITIVE_INFINITY);
      }
      return { css: cssOf.get(file) ?? [], position };
    });
    // Numbered stylesheets take the numbered ones' places in the chunk's
    // import order (Rolldown's), sorted by where they run. Unnumbered ones
    // (only a cycle with no entry in the chunk reaches them) keep their place.
    const numbered = inImportOrder
      .filter((entry) => Number.isFinite(entry.position))
      .sort((a, b) => a.position - b.position);
    let nextNumbered = 0;
    const placed = inImportOrder.map((entry) =>
      Number.isFinite(entry.position) ? numbered[nextNumbered++]! : entry,
    );
    // The chunk's own CSS (stylesheets the group doesn't split, such as
    // virtual ones) is a single file. A stylesheet the chunk runs before any
    // of its own goes ahead of it, and one it runs after them goes after it.
    // One whose import isn't found goes ahead.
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

  // Each importer now lists its stylesheets in order. A CSS module's chunk
  // keeps its JavaScript (the class names), and @vitejs/plugin-rsc and Vite's
  // preload helper would otherwise link its CSS on its own, around the
  // importer's, out of order. One loaded on its own (an entry or a dynamic
  // import) keeps its CSS.
  for (const [fileName, chunk] of stylesheetChunks) {
    if (!loadedOnTheirOwn.has(fileName)) chunk.viteMetadata?.importedCss.clear();
  }
}

/** Whether an environment's output splits stylesheets with `STYLESHEET_CHUNK_GROUP`. */
export function usesStylesheetChunks(output: unknown): boolean {
  return [output].flat().some((options) => {
    const codeSplitting = (options as { codeSplitting?: unknown } | undefined)?.codeSplitting;
    if (!codeSplitting || typeof codeSplitting !== "object") return false;
    const groups = (codeSplitting as { groups?: unknown }).groups;
    return (
      Array.isArray(groups) &&
      groups.some((group) => (group as { name?: unknown } | null)?.name === stylesheetChunkName)
    );
  });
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
 * Lists each chunk's stylesheets in their import order, and writes a
 * stylesheet the RSC and client builds both emit once.
 *
 * App Router builds give each stylesheet a chunk of its own (see
 * `stylesheetChunkName`). A global stylesheet's chunk has no JavaScript, so
 * Vite removes it in `generateBundle` and adds its CSS to each importer's
 * `importedCss`, after the importer's own CSS. A CSS module's chunk keeps its
 * class names, and its CSS is linked from that chunk: @vitejs/plugin-rsc links
 * a chunk's own CSS before its imports', Vite's preload helper after them.
 * Either way, a layout that imports `./global.css` and then
 * `./layout.module.css` could link them in the wrong order, which reverses
 * their cascade. This runs before Vite's removal and lists, in each importer's
 * `importedCss`, every stylesheet it imports in the order it runs them, and
 * empties the CSS module chunks' own lists.
 *
 * @vitejs/plugin-rsc copies the RSC build's stylesheets into the client
 * output as the client build ends. A stylesheet that a server component and a
 * client chunk both import now has the same file name in both builds, so that
 * copy would overwrite the client build's own (Rolldown warns
 * FILE_NAME_CONFLICT). With the same contents, nothing is lost, so that
 * warning is dropped for those files only.
 */
export function createStylesheetChunksPlugin(): Plugin {
  // Each build's bundle, read when plugin-rsc's copy conflicts, so the
  // comparison sees both stylesheets as every other hook left them.
  let rscBundle: Rolldown.OutputBundle | undefined;
  let clientBundle: Rolldown.OutputBundle | undefined;
  // The client build's stylesheets plugin-rsc is still to copy over (the RSC
  // build's chunks link them). Each conflict is dropped once, for that copy.
  let pendingCopies = new Set<string>();
  return {
    name: "vinext:stylesheet-chunks",
    apply: "build",
    applyToEnvironment(environment) {
      return environment.name === "rsc" || environment.name === "client";
    },
    onLog(_level, log) {
      if (log.code !== "FILE_NAME_CONFLICT" || !rscBundle || !clientBundle) return;
      const fileName = /The emitted file (\S+) overwrites/.exec(log.message)?.[1];
      if (!fileName || !pendingCopies.delete(fileName)) return;
      const rscAsset = rscBundle[fileName];
      const clientAsset = clientBundle[fileName];
      if (
        rscAsset?.type === "asset" &&
        clientAsset?.type === "asset" &&
        sameSource(rscAsset.source, clientAsset.source)
      ) {
        return false;
      }
    },
    generateBundle: {
      order: "pre",
      handler(_options, bundle) {
        // Only builds whose output splits stylesheets (App Router builds),
        // however the App Router was found.
        if (!usesStylesheetChunks(this.environment.config.build.rolldownOptions.output)) return;
        orderStylesheets(bundle, (moduleId) => this.getModuleInfo(moduleId)?.importedIds ?? []);
        if (this.environment.name === "rsc") {
          rscBundle = bundle;
          return;
        }
        clientBundle = bundle;
        pendingCopies = new Set();
        for (const output of Object.values(rscBundle ?? {})) {
          if (output.type !== "chunk") continue;
          for (const fileName of output.viteMetadata?.importedCss ?? []) {
            if (bundle[fileName]?.type === "asset") pendingCopies.add(fileName);
          }
        }
      },
    },
  };
}
