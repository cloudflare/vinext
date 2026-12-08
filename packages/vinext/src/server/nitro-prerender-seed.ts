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

/** `Symbol.for` key of the URL of the shipped prerender output directory. */
export const NITRO_PRERENDER_DIR_KEY = "vinext.nitroPrerenderDir";

type FetchEntry<Args extends unknown[], Result> = {
  fetch(request: Request, ...args: Args): Result;
};

let seeding: Promise<void> | null = null;

function readPrerenderDirUrl(): string | null {
  const value: unknown = Reflect.get(globalThis, Symbol.for(NITRO_PRERENDER_DIR_KEY));
  return typeof value === "string" ? value : null;
}

/**
 * Seed once from the shipped prerender output. Null when there is none: in
 * dev, on presets without a filesystem, or when nothing was prerendered.
 * The directory is read again until it is known, so a request that arrives
 * before the entry chunk recorded it doesn't turn seeding off.
 */
function ensureSeeded(seed: (serverDir: string) => Promise<unknown>): Promise<void> | null {
  if (seeding) return seeding;
  const dirUrl = readPrerenderDirUrl();
  if (!dirUrl) return null;
  seeding = (async () => {
    const { fileURLToPath } = await import("node:url");
    const seeded = await seed(fileURLToPath(dirUrl));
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
 * `seed` receives the directory holding `vinext-prerender.json`.
 */
export function withNitroPrerenderSeed<Args extends unknown[], Result>(
  entry: FetchEntry<Args, Result>,
  seed: (serverDir: string) => Promise<unknown>,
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
