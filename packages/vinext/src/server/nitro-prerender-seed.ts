/**
 * Serve a Nitro server's first request for a prerendered route from the
 * build's output, as `vinext start` does.
 *
 * The Node production server seeds the memory cache from
 * `vinext-prerender.json` and `prerendered-routes/` before it accepts
 * requests (prod-server.ts). Nitro starts its own server, so nothing did, and
 * every route `next build` would have served from its static generation was
 * rendered at request time (#3431). The build ships those files beside
 * Nitro's server entry and records their directory on `globalThis` under
 * {@link NITRO_PRERENDER_DIR_KEY} (build/nitro-prerender-output.ts); the
 * service entry Nitro dispatches to seeds from it before its first request.
 */

import { createMemoryPrerenderFiles, type PrerenderFiles } from "./prerender-files.js";

/** `Symbol.for` key of the URL of the shipped prerender output directory. */
export const NITRO_PRERENDER_DIR_KEY = "vinext.nitroPrerenderDir";

/**
 * `Symbol.for` key of the Nitro storage holding the prerender output, on a
 * preset without a filesystem. The build bundles the output as the
 * `vinext-prerender` server assets, and a Nitro plugin records
 * `useStorage("assets:vinext-prerender")` here (build/nitro-prerender-output.ts).
 */
export const NITRO_PRERENDER_ASSETS_KEY = "vinext.nitroPrerenderAssets";

/** The part of an unstorage `Storage` the seed reads. */
type PrerenderAssetsStorage = {
  getKeys(base?: string): Promise<string[]>;
  getItemRaw(key: string): Promise<unknown>;
};

type FetchEntry<Args extends unknown[], Result> = {
  fetch(request: Request, ...args: Args): Result;
};

let seeding: Promise<void> | null = null;

function readPrerenderDirUrl(): string | null {
  const value: unknown = Reflect.get(globalThis, Symbol.for(NITRO_PRERENDER_DIR_KEY));
  return typeof value === "string" ? value : null;
}

function readPrerenderAssets(): PrerenderAssetsStorage | null {
  const value: unknown = Reflect.get(globalThis, Symbol.for(NITRO_PRERENDER_ASSETS_KEY));
  return value && typeof value === "object" ? (value as PrerenderAssetsStorage) : null;
}

const textEncoder = new TextEncoder();

/**
 * Load every bundled prerender file. Nitro's asset storage keys a file by its
 * path with `:` separators, and returns a text file (HTML, the manifest) as a
 * string and any other file (RSC payloads, Route Handler bodies) as bytes.
 */
export async function loadNitroPrerenderAssets(
  storage: PrerenderAssetsStorage,
): Promise<PrerenderFiles> {
  const files = new Map<string, Uint8Array>();
  for (const key of await storage.getKeys()) {
    const value = await storage.getItemRaw(key);
    const bytes =
      typeof value === "string"
        ? textEncoder.encode(value)
        : value instanceof Uint8Array
          ? value
          : value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : null;
    if (bytes) files.set(key.replaceAll(":", "/"), bytes);
  }
  return createMemoryPrerenderFiles(files);
}

/**
 * Seed once from the shipped prerender output. Null when there is none: in
 * dev, or when nothing was prerendered. The output is read again until it is
 * known, so a request that arrives before the entry chunk or the Nitro plugin
 * recorded it doesn't turn seeding off.
 */
function ensureSeeded(
  seed: (source: string | PrerenderFiles) => Promise<unknown>,
): Promise<void> | null {
  if (seeding) return seeding;
  const dirUrl = readPrerenderDirUrl();
  const assets = dirUrl ? null : readPrerenderAssets();
  if (!dirUrl && !assets) return null;
  seeding = (async () => {
    let source: string | PrerenderFiles;
    if (dirUrl) {
      const { fileURLToPath } = await import("node:url");
      source = fileURLToPath(dirUrl);
    } else {
      source = await loadNitroPrerenderAssets(assets!);
    }
    const seeded = await seed(source);
    if (typeof seeded === "number" && seeded > 0) {
      console.log(
        `[vinext] Seeded ${seeded} pre-rendered route${seeded !== 1 ? "s" : ""} into memory cache`,
      );
    }
  })().catch((error: unknown) => {
    // Like a missing manifest for `vinext start`: the routes still render on
    // demand, so a bad file must not take the server down.
    console.error("[vinext] Failed to seed pre-rendered routes:", error);
  });
  return seeding;
}

/**
 * Wrap the service entry Nitro dispatches requests to, so the memory cache
 * holds the prerendered routes before the first request is handled.
 * `seed` receives the directory holding `vinext-prerender.json`, or on a
 * preset without a filesystem, the bundled files.
 */
export function withNitroPrerenderSeed<Args extends unknown[], Result>(
  entry: FetchEntry<Args, Result>,
  seed: (source: string | PrerenderFiles) => Promise<unknown>,
): FetchEntry<Args, Result | Promise<Awaited<Result>>> {
  return {
    fetch(request, ...args) {
      const pending = ensureSeeded(seed);
      if (!pending) return entry.fetch(request, ...args);
      return pending.then(() => entry.fetch(request, ...args));
    },
  };
}

/** For tests: forget a finished seed. */
export function resetNitroPrerenderSeedForTests(): void {
  seeding = null;
}
