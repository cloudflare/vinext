import fs from "node:fs";
import path from "pathslash";
import { NITRO_PRERENDER_DIR_KEY } from "../server/nitro-prerender-seed.js";

/**
 * The directory, inside Nitro's server output, that holds the shipped
 * prerender output (`vinext-prerender.json` and `prerendered-routes/`).
 */
export const NITRO_PRERENDER_OUTPUT_DIR = "vinext-prerender";

type NitroBundleOutput = {
  type: string;
  fileName: string;
  code?: string;
  isEntry?: boolean;
};

function listFiles(dir: string, prefix = ""): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return listFiles(path.join(dir, entry.name), relative);
    return entry.isFile() ? [relative] : [];
  });
}

/**
 * Ship the build's prerender output with Nitro's server bundle.
 *
 * `next start` answers a prerendered route from the files static generation
 * wrote, and `vinext start` seeds its memory cache from them. Nitro's output
 * is self-contained (`.output/server` moves and deploys on its own), so the
 * files are emitted into it, and each entry chunk records where they landed,
 * relative to its own URL, for nitro-prerender-seed.ts to read on the first
 * request. They are not written to Nitro's public directory: its static
 * handler would answer before middleware, ignore an RSC request's headers
 * and never revalidate an ISR route.
 *
 * The statement is appended, so the chunk's existing lines and source map
 * stay as they are. Returns whether there was output to ship.
 */
export function emitNitroPrerenderOutput(options: {
  /** The directory holding `vinext-prerender.json` and `prerendered-routes/`. */
  manifestDir: string;
  bundle: Record<string, NitroBundleOutput>;
  emitAsset: (fileName: string, source: Uint8Array) => void;
}): boolean {
  const { manifestDir, bundle, emitAsset } = options;
  const manifestPath = path.join(manifestDir, "vinext-prerender.json");
  if (!fs.existsSync(manifestPath)) return false;

  emitAsset(`${NITRO_PRERENDER_OUTPUT_DIR}/vinext-prerender.json`, fs.readFileSync(manifestPath));
  const routesDir = path.join(manifestDir, "prerendered-routes");
  for (const file of listFiles(routesDir)) {
    emitAsset(
      `${NITRO_PRERENDER_OUTPUT_DIR}/prerendered-routes/${file}`,
      fs.readFileSync(path.join(routesDir, file)),
    );
  }

  for (const output of Object.values(bundle)) {
    if (output.type !== "chunk" || !output.isEntry || typeof output.code !== "string") continue;
    const chunkDir = path.posix.dirname(output.fileName);
    const relative = path.posix.relative(chunkDir, NITRO_PRERENDER_OUTPUT_DIR) || ".";
    const url = relative.startsWith(".") ? `${relative}/` : `./${relative}/`;
    output.code += `\nglobalThis[Symbol.for(${JSON.stringify(NITRO_PRERENDER_DIR_KEY)})] ??= new URL(${JSON.stringify(url)}, import.meta.url).href;\n`;
  }
  return true;
}
