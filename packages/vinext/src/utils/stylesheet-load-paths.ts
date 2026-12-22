import fs from "node:fs";
import path from "pathslash";
import { stripViteModuleQuery } from "./path.js";

const QUERY_OR_HASH_RE = /[?#]/;
const SASS_IMPORTER_RE = /\.(s[ac]ss)$/i;

/**
 * Whether a preprocessor would load `request` from its own load paths, after
 * Vite's resolver (which runs first) found nothing.
 *
 * - Sass (a `.scss`/`.sass` importer) tries its `loadPaths`, then each entry
 *   of the `SASS_PATH` environment variable, with the `_name` partial too.
 * - Vite's Less resolver passes a synthetic `<dir>/*` importer, as
 *   postcss-import does, and Less then tries its `paths` (Vite's default is
 *   `["node_modules"]`). A synthetic importer is checked against those, so a
 *   postcss-import request for a file on a Less path keeps Vite's handling.
 *
 * @param preprocessorOptions - The environment's `css.preprocessorOptions`
 * @param request - The request as written, maybe with a query or fragment
 * @param importer - The importer Vite's CSS resolver passed
 * @param env - The environment variables Sass reads
 * @returns `true` when one of those load paths holds the file
 */
export function isOnPreprocessorLoadPath(
  preprocessorOptions: Record<string, unknown> | undefined,
  request: string,
  importer: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const file = request.split(QUERY_OR_HASH_RE)[0]!;
  if (importer.endsWith("/*") || importer.endsWith("\\*")) {
    const less = preprocessorOptions?.less as { paths?: unknown } | undefined;
    const dirs = Array.isArray(less?.paths) ? less.paths : ["node_modules"];
    return dirs.some((dir) => typeof dir === "string" && fs.existsSync(path.resolve(dir, file)));
  }
  const lang = SASS_IMPORTER_RE.exec(stripViteModuleQuery(importer))?.[1]?.toLowerCase();
  if (!lang) return false;
  const options = preprocessorOptions?.[lang] as { loadPaths?: unknown } | undefined;
  const dirs = [
    ...(Array.isArray(options?.loadPaths) ? options.loadPaths : []),
    ...(env.SASS_PATH?.split(path.delimiter) ?? []),
  ];
  return dirs.some((dir) => {
    if (typeof dir !== "string" || dir === "") return false;
    const candidate = path.resolve(dir, file);
    const partial = path.join(path.dirname(candidate), `_${path.basename(candidate)}`);
    return fs.existsSync(candidate) || fs.existsSync(partial);
  });
}
