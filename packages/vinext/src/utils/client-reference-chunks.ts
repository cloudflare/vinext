/**
 * The chunks an App Router client reference loads in the browser, which the
 * RSC render names in the reference's Flight row (see
 * server/app-client-reference-manifest.ts).
 */
export type ClientReferenceChunks = {
  /** Reference key -> index into `modules`. */
  references: Record<string, number>;
  /**
   * Each chunk that registers client references (see
   * shims/internal/client-reference-loader.ts), with the JS chunks to
   * modulepreload (it and the chunks it imports that the browser entry
   * doesn't, picked by `build.modulePreload`), and the stylesheets they need.
   * `host` is set when the module that registers the references isn't the
   * chunk's facade: the chunk doesn't run that module as it loads, so the
   * loader runs it through the import at `index` of the host chunk's default
   * export (see plugins/rsc-client-reference-loaders.ts).
   */
  modules: {
    file: string;
    imports: string[];
    css: string[];
    /**
     * Subset of `css` also imported by Server Components (`vite-rsc/importer-resources`).
     * Encoded with `CLIENT_REFERENCE_SHARED_CSS_PREFIX` in Flight chunks so the
     * client loader inserts them in `vite-rsc/importer-resources` precedence.
     */
    sharedCss?: string[];
    host?: { file: string; index: number };
  }[];
};

/**
 * How the browser loads a chunk a Flight row names. React passes the loader
 * only the chunk id, so the id is the kind followed by the URL.
 */
export const CLIENT_REFERENCE_CHUNK_KIND = {
  /**
   * The chunk that registers the reference, imported once the stylesheets
   * its id lists after its URL have loaded.
   */
  module: "m",
  /**
   * A module that isn't its chunk's facade, run through the host chunk's
   * import at the index the id starts with, followed by the host's URL and the
   * stylesheets to load first.
   */
  hosted: "h",
  /** A JS chunk to modulepreload: the module chunk, or one it imports. */
  preload: "p",
} as const;

/** Separates the URLs in a module chunk's id. A URL can't hold a raw newline. */
export const CLIENT_REFERENCE_CHUNK_URL_SEPARATOR = "\n";

/** Marks a CSS URL in a Flight chunk as shared with Server Components (`vite-rsc/importer-resources`). */
export const CLIENT_REFERENCE_SHARED_CSS_PREFIX = "\t";

/**
 * React's webpack Flight binding takes a client reference's chunks as
 * `[chunkId, filename, ...]` pairs. Only the id reaches the browser's chunk
 * loader, so the filenames are left empty. The module chunk's id lists its
 * stylesheets, so the loader can link them before the chunk evaluates, as
 * Vite's preload helper does.
 */
export function toFlightChunks(module: ClientReferenceChunks["modules"][number]): string[] {
  const sharedCss = module.sharedCss?.length ? new Set(module.sharedCss) : null;
  const cssEntries = sharedCss
    ? module.css.map((url) =>
        sharedCss.has(url) ? `${CLIENT_REFERENCE_SHARED_CSS_PREFIX}${url}` : url,
      )
    : module.css;
  const chunks = [
    module.host
      ? CLIENT_REFERENCE_CHUNK_KIND.hosted +
        [String(module.host.index), module.host.file, ...cssEntries].join(
          CLIENT_REFERENCE_CHUNK_URL_SEPARATOR,
        )
      : CLIENT_REFERENCE_CHUNK_KIND.module +
        [module.file, ...cssEntries].join(CLIENT_REFERENCE_CHUNK_URL_SEPARATOR),
    "",
  ];
  for (const file of module.imports) chunks.push(CLIENT_REFERENCE_CHUNK_KIND.preload + file, "");
  return chunks;
}
