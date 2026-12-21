/**
 * Next.js reports a stylesheet `@import` it can't resolve as
 * `Module not found: Can't resolve '<specifier>'`: Turbopack formats every
 * resolve failure that way (turbopack-core/src/issue/resolve.rs), and
 * webpack's css-loader does too.
 *
 * Vite's CSS plugin (`vite:css`) leaves such an import to its bundled
 * postcss-import, which logs `Unable to resolve`, then opens the unresolved
 * specifier as a file. So the build fails with
 * `[postcss] ENOENT: no such file or directory, open '<specifier>'`. A
 * specifier Vite resolved is an absolute path, so the unresolved `@import` is
 * a relative `path` on that error. A user PostCSS plugin's own failed read
 * reaches us looking the same, so the stylesheet must also `@import` exactly
 * that `path`. Vite puts the stylesheet's code on the error: `runPostCSS` sets
 * `code` to the CSS postcss processed, which Rolldown moves to `pluginCode` in
 * a build, and Vite's dev plugin container sets `pluginCode` to the source.
 *
 * Kept free of Node imports: the request error log, which also runs on
 * Workers, calls it.
 */
import { isUnknownRecord } from "./record.js";

const ABSOLUTE_PATH_RE = /^(?:[A-Za-z]:)?[\\/]/;
// `@import "x"`, `@import 'x'` and `@import url(x)`, quoted or not.
const CSS_IMPORT_RE =
  /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)|"([^"]*)"|'([^']*)')/g;

function importsSpecifier(code: unknown, specifier: string): boolean {
  if (typeof code !== "string" || !code.includes(specifier)) return false;
  for (const match of code.matchAll(CSS_IMPORT_RE)) {
    if (match.slice(1).includes(specifier)) return true;
  }
  return false;
}

function cssModuleNotFoundMessage(specifier: string): string {
  return (
    `Module not found: Can't resolve '${specifier}'\n\n` +
    "https://nextjs.org/docs/messages/module-not-found"
  );
}

/**
 * Rewrites, in place, the error `vite:css` throws for an unresolvable
 * stylesheet `@import` into Next's module-not-found message, and returns
 * whether it did. The error keeps its `plugin` and `id`, so Vite and Rolldown
 * still name the importing stylesheet. Any other error is left as it is.
 */
export function rewriteUnresolvedCssImportError(error: unknown): boolean {
  if (!isUnknownRecord(error)) return false;
  const { plugin, syscall, path, message } = error;
  if (
    plugin !== "vite:css" ||
    syscall !== "open" ||
    typeof path !== "string" ||
    ABSOLUTE_PATH_RE.test(path) ||
    typeof message !== "string" ||
    !message.includes("ENOENT") ||
    !(importsSpecifier(error.code, path) || importsSpecifier(error.pluginCode, path))
  ) {
    return false;
  }
  const notFound = cssModuleNotFoundMessage(path);
  error.message = notFound;
  // The stack is the failed file read inside postcss-import, not the import.
  error.stack = `${typeof error.name === "string" ? error.name : "Error"}: ${notFound}`;
  // postcss gives no position for this error, which Vite and Rolldown would
  // print as `:undefined:NaN` after the stylesheet's path.
  if (isUnknownRecord(error.loc) && typeof error.loc.line !== "number") delete error.loc;
  return true;
}
