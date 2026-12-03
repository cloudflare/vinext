/**
 * Next.js's message when a Sass file is compiled but `sass` isn't installed.
 *
 * webpack (shared/lib/format-webpack-messages.ts) and Turbopack
 * (shared/lib/turbopack/utils.ts) both replace the "Cannot find module
 * 'sass'" failure with this text. Vite fails the same build, but with its own
 * `Preprocessor dependency "sass-embedded" not found` error, so vinext checks
 * first and reports Next's text instead.
 */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "pathslash";

/** Native `id` filter for the Sass modules Vite compiles. */
export const SASS_MODULE_ID_RE = /\.s[ac]ss(?:$|\?)/;
/**
 * Virtual modules, and the requests Vite serves without running Sass: its
 * `vite:css` transform skips `?worker`, `?sharedworker`, `?raw` and `?url`
 * (Vite's SPECIAL_QUERY_RE).
 */
export const SASS_MODULE_EXCLUDED_ID_RE = /^\0|[?&](?:worker|sharedworker|raw|url)\b/;

/**
 * Remembers a found Sass implementation but checks again after a miss, as
 * Vite's loadPreprocessorPath caches only a found preprocessor. So once the
 * missing package is installed, the next Sass request in dev compiles.
 */
export function createSassInstallGate(check: () => Promise<boolean>): () => Promise<boolean> {
  let installed: Promise<boolean> | null = null;
  return async () => {
    installed ??= check();
    if (await installed) return true;
    installed = null;
    return false;
  };
}

function resolveFrom(from: string, specifier: string): string | null {
  try {
    return createRequire(from).resolve(specifier);
  } catch {
    return null;
  }
}

// The error sass-embedded throws when its platform package (for example
// `sass-embedded-darwin-arm64`) is missing, after which Vite uses `sass`.
const SASS_EMBEDDED_PLATFORM_ERROR_RE = /sass-embedded-[a-z0-9]+-[a-z0-9]+/i;

/**
 * Whether Vite can load a Sass implementation. Like Vite's loadSassPackage
 * and its Sass worker, this tries `sass-embedded`, then `sass`, each from
 * the project root and then from Vite's own location, and falls back to
 * `sass` when `sass-embedded` resolves but can't load its platform package.
 * Vite has no option for another implementation. When Vite's location isn't
 * known this answers yes, so Vite reports whatever it finds.
 */
export async function isSassInstalled(root: string): Promise<boolean> {
  const fromRoot = path.join(root, "package.json");
  const fromVite = resolveFrom(fromRoot, "vite");
  if (!fromVite) return true;
  const resolve = (specifier: string) =>
    resolveFrom(fromRoot, specifier) ?? resolveFrom(fromVite, specifier);

  const embedded = resolve("sass-embedded");
  if (embedded) {
    try {
      await import(pathToFileURL(embedded).href);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Any other failure is Vite's to report, as it keeps sass-embedded.
      if (!SASS_EMBEDDED_PLATFORM_ERROR_RE.test(message)) return true;
    }
  }
  return resolve("sass") !== null;
}

/** Next's message, naming the Sass file as `./<path from the root>`. */
export function sassNotInstalledMessage(root: string, filePath: string): string {
  return (
    `./${path.relative(root, filePath)}\n` +
    "To use Next.js' built-in Sass support, you first need to install `sass`.\n" +
    "Run `npm i sass` or `yarn add sass` inside your workspace.\n" +
    "\nLearn more: https://nextjs.org/docs/messages/install-sass"
  );
}
