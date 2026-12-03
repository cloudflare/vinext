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
import path from "pathslash";

/** Native `id` filter for the Sass modules Vite compiles. */
export const SASS_MODULE_ID_RE = /\.s[ac]ss(?:$|\?)/;

function canResolve(from: string, specifier: string): boolean {
  try {
    createRequire(from).resolve(specifier);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether Vite can load a Sass implementation. Vite tries `sass-embedded`,
 * then `sass`, each from the project root and then from Vite's own location
 * (loadSassPackage). When Vite's location isn't known this answers yes, so
 * Vite reports whatever it finds.
 */
export function isSassInstalled(root: string): boolean {
  const fromRoot = path.join(root, "package.json");
  let fromVite: string | null = null;
  try {
    fromVite = createRequire(fromRoot).resolve("vite");
  } catch {
    return true;
  }
  return ["sass-embedded", "sass"].some(
    (specifier) => canResolve(fromRoot, specifier) || canResolve(fromVite, specifier),
  );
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
