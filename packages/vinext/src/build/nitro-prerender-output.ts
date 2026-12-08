import fs from "node:fs";
import path from "pathslash";
import {
  NITRO_PRERENDER_ASSETS_KEY,
  NITRO_PRERENDER_DIR_KEY,
} from "../server/nitro-prerender-seed.js";
import {
  FULL_SEGMENT_REQUEST_KEY,
  isFullSegmentPayloadCopy,
} from "../server/app-segment-request-key.js";

/**
 * The directory, inside Nitro's server output, that holds the shipped
 * prerender output (`vinext-prerender.json` and `prerendered-routes/`).
 */
export const NITRO_PRERENDER_OUTPUT_DIR = "vinext-prerender";

/** The virtual Nitro plugin that carries the output on a Worker preset. */
export const NITRO_PRERENDER_ASSETS_PLUGIN_ID = "#vinext/nitro-prerender-assets";

type NitroPrerenderAssetsOptions = {
  dev?: boolean;
  node?: boolean;
  preset?: string;
  plugins?: string[];
  virtual?: Record<string, string | (() => string)>;
};

/**
 * Whether a Nitro build inlines the prerender output into its server bundle:
 * a preset without a filesystem (`node: false`: Cloudflare, Deno Deploy, the
 * Vercel and Netlify edge presets) can't read files shipped beside its entry.
 */
export function usesNitroPrerenderAssets(options: NitroPrerenderAssetsOptions): boolean {
  return !options.dev && options.node === false && options.preset !== "nitro-prerender";
}

/**
 * The virtual Nitro plugin's source: every file of the prerender output,
 * base64-encoded by its relative path, recorded on `globalThis` under
 * {@link NITRO_PRERENDER_ASSETS_KEY} for nitro-prerender-seed.ts. Only the
 * manifest and the rendered routes are included; the rest of the directory
 * holds the build's server metadata.
 */
export function createNitroPrerenderAssetsPlugin(manifestDir: string | undefined): string {
  const files: Record<string, string> = {};
  const manifestPath = manifestDir ? path.join(manifestDir, "vinext-prerender.json") : null;
  if (manifestDir && manifestPath && fs.existsSync(manifestPath)) {
    files["vinext-prerender.json"] = fs.readFileSync(manifestPath).toString("base64");
    const routesDir = path.join(manifestDir, "prerendered-routes");
    for (const file of listFiles(routesDir)) {
      if (isPayloadCopy(routesDir, file)) continue;
      files[`prerendered-routes/${file}`] = fs
        .readFileSync(path.join(routesDir, file))
        .toString("base64");
    }
  }
  return [
    `const files = ${JSON.stringify(files)};`,
    `export default function vinextPrerenderAssets() {`,
    `  globalThis[Symbol.for(${JSON.stringify(NITRO_PRERENDER_ASSETS_KEY)})] ??= files;`,
    `}`,
    ``,
  ].join("\n");
}

/**
 * Register the Nitro plugin that carries the prerender output on a preset
 * without a filesystem. Nitro's own server assets can't carry it: under Vite,
 * a bundled `.html` asset is parsed as an HTML entry and fails the build.
 * vinext's services are built before the Nitro bundle, so a Nitro plugin,
 * bundled with it, hands the files over. Nitro creates its virtual modules
 * when its environment is configured, before the prerender phase, but renders
 * one when it bundles it, after that phase wrote the output, so the source
 * reads the directory then.
 */
export function registerNitroPrerenderAssetsPlugin(
  options: NitroPrerenderAssetsOptions,
  getManifestDir: () => string | undefined,
): void {
  if (!usesNitroPrerenderAssets(options)) return;
  options.virtual ??= {};
  options.virtual[NITRO_PRERENDER_ASSETS_PLUGIN_ID] = () =>
    createNitroPrerenderAssetsPlugin(getManifestDir());
  options.plugins ??= [];
  if (!options.plugins.includes(NITRO_PRERENDER_ASSETS_PLUGIN_ID)) {
    options.plugins.push(NITRO_PRERENDER_ASSETS_PLUGIN_ID);
  }
}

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

const FULL_SEGMENT_FILE_SUFFIX = ".segments/_full.segment.rsc";

/**
 * Whether `file` is a `/_full` segment response that repeats its entry's
 * payload byte for byte, as Next.js's collectSegmentData makes it
 * (collect-segment-data.tsx): the entry's static shell payload for a Cache
 * Components page, else its `.rsc`. It isn't shipped a second time; the seed
 * restores it from that payload (server/seed-cache.ts readSegmentData).
 */
function isPayloadCopy(routesDir: string, file: string): boolean {
  if (!file.endsWith(FULL_SEGMENT_FILE_SUFFIX)) return false;
  const base = file.slice(0, -FULL_SEGMENT_FILE_SUFFIX.length);
  const payloadFile = [`${base}.static-shell.rsc`, `${base}.rsc`]
    .map((candidate) => path.join(routesDir, candidate))
    .find((candidate) => fs.existsSync(candidate));
  return (
    payloadFile !== undefined &&
    isFullSegmentPayloadCopy(
      FULL_SEGMENT_REQUEST_KEY,
      fs.readFileSync(path.join(routesDir, file)),
      fs.readFileSync(payloadFile),
    )
  );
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
    if (isPayloadCopy(routesDir, file)) continue;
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
