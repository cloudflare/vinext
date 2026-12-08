/**
 * The files of a build's prerender output (`vinext-prerender.json` and
 * `prerendered-routes/`), read by path relative to the directory that holds
 * the manifest.
 *
 * `vinext start` reads them from disk. A Nitro preset without a filesystem
 * (Cloudflare, Deno Deploy, Vercel and Netlify edge) bundles them as Nitro
 * server assets instead, so seeding reads them from memory
 * (nitro-prerender-seed.ts).
 */
export type PrerenderFiles = {
  /** The file's bytes, or null when the output has no such file. */
  read(relativePath: string): Uint8Array | null;
};

/** Prerender output already loaded into memory, keyed by relative path. */
export function createMemoryPrerenderFiles(files: ReadonlyMap<string, Uint8Array>): PrerenderFiles {
  return {
    read(relativePath) {
      return files.get(relativePath.replace(/^\.\//, "")) ?? null;
    },
  };
}

const textDecoder = new TextDecoder();

export function readPrerenderText(files: PrerenderFiles, relativePath: string): string | null {
  const bytes = files.read(relativePath);
  return bytes === null ? null : textDecoder.decode(bytes);
}
