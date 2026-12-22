import fs from "node:fs";
import path from "pathslash";
import { stripViteModuleQuery } from "./path.js";

const QUERY_OR_HASH_RE = /[?#]/;
const SASS_IMPORTER_RE = /\.(s[ac]ss)$/i;

/**
 * Whether a request Vite's resolver didn't resolve is the preprocessor's to
 * load or report, rather than a module-not-found for vinext to raise. Vite's
 * resolver runs before the preprocessor's own lookup:
 *
 * - Vite's Less file manager is the only caller that passes a synthetic
 *   `<dir>/*` importer (postcss-import and Lightning CSS pass the stylesheet's
 *   path). Less then does its own lookup (`paths`, `prefixes`, the working
 *   directory) and reports a file it can't find itself, so it gets them all.
 * - Sass (a `.scss`/`.sass` importer) tries its `loadPaths`, then each entry
 *   of the `SASS_PATH` environment variable, where an empty entry is the
 *   working directory, with the `_name` partial too. A `.scss` importer can
 *   also be postcss-import's, after Sass, so only a file Sass would find
 *   there is left to it.
 *
 * @param preprocessorOptions - The environment's `css.preprocessorOptions`
 * @param request - The request as written, maybe with a query or fragment
 * @param importer - The importer Vite's CSS resolver passed
 * @param env - The environment variables Sass reads
 * @returns `true` when the preprocessor loads or reports the request
 */
export function isLeftToPreprocessor(
  preprocessorOptions: Record<string, unknown> | undefined,
  request: string,
  importer: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (importer.endsWith("/*") || importer.endsWith("\\*")) return true;
  const lang = SASS_IMPORTER_RE.exec(stripViteModuleQuery(importer))?.[1]?.toLowerCase();
  if (!lang) return false;
  const options = preprocessorOptions?.[lang] as { loadPaths?: unknown } | undefined;
  const dirs = [
    ...(Array.isArray(options?.loadPaths) ? options.loadPaths : []),
    ...(env.SASS_PATH?.split(path.delimiter).map((dir) => dir || ".") ?? []),
  ];
  const file = request.split(QUERY_OR_HASH_RE)[0]!;
  return dirs.some((dir) => {
    if (typeof dir !== "string") return false;
    const candidate = path.resolve(dir, file);
    const partial = path.join(path.dirname(candidate), `_${path.basename(candidate)}`);
    return fs.existsSync(candidate) || fs.existsSync(partial);
  });
}
