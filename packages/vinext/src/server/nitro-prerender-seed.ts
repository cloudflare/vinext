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
 * `Symbol.for` key of the prerender output on a preset without a filesystem:
 * a Nitro plugin the build generates records every file there, base64-encoded
 * by its relative path (build/nitro-prerender-output.ts).
 */
export const NITRO_PRERENDER_ASSETS_KEY = "vinext.nitroPrerenderAssets";

type FetchEntry<Args extends unknown[], Result> = {
  fetch(request: Request, ...args: Args): Result;
};

function readPrerenderDirUrl(): string | null {
  const value: unknown = Reflect.get(globalThis, Symbol.for(NITRO_PRERENDER_DIR_KEY));
  return typeof value === "string" ? value : null;
}

function readPrerenderAssets(): Record<string, string> | null {
  const value: unknown = Reflect.get(globalThis, Symbol.for(NITRO_PRERENDER_ASSETS_KEY));
  return value && typeof value === "object" ? (value as Record<string, string>) : null;
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** The prerender output the build inlined, decoded by relative path. */
export function decodeNitroPrerenderAssets(assets: Record<string, string>): PrerenderFiles {
  const files = new Map<string, Uint8Array>();
  for (const [relativePath, base64] of Object.entries(assets)) {
    if (typeof base64 === "string") files.set(relativePath, decodeBase64(base64));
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
  state: { seeding: Promise<void> | null },
  seed: (source: string | PrerenderFiles) => Promise<unknown>,
): Promise<void> | null {
  if (state.seeding) return state.seeding;
  const dirUrl = readPrerenderDirUrl();
  const assets = dirUrl ? null : readPrerenderAssets();
  if (!dirUrl && !assets) return null;
  state.seeding = (async () => {
    let source: string | PrerenderFiles;
    if (dirUrl) {
      const { fileURLToPath } = await import("node:url");
      source = fileURLToPath(dirUrl);
    } else {
      source = decodeNitroPrerenderAssets(assets!);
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
  return state.seeding;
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
  // Each wrapped entry seeds once: Nitro loads a service entry once per server.
  const state: { seeding: Promise<void> | null } = { seeding: null };
  return {
    fetch(request, ...args) {
      const pending = ensureSeeded(state, seed);
      if (!pending) return entry.fetch(request, ...args);
      const fetchAfterSeeding = async (): Promise<Awaited<Result>> => {
        await pending;
        return await entry.fetch(request, ...args);
      };
      return fetchAfterSeeding();
    },
  };
}
