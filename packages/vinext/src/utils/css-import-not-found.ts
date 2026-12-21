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
 * that `path`. Vite's `runPostCSS` puts the CSS postcss processed (a
 * preprocessor's output, not its source) on the error as `code`. A build's
 * Rolldown error moves it to `pluginCode` and sets `code` to `PLUGIN_ERROR`;
 * in dev, `pluginCode` is the stylesheet's source instead.
 *
 * Kept free of Node imports: the request error log, which also runs on
 * Workers, calls it.
 */
import { isUnknownRecord } from "./record.js";

const ABSOLUTE_PATH_RE = /^(?:[A-Za-z]:)?[\\/]/;
const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//g;
// An `@import "x"`, `@import 'x'` or `@import url(x)` statement, quoted or not.
const CSS_IMPORT_RE =
  /(?:^|[;{}])\s*@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)|"([^"]*)"|'([^']*)')/g;

function postcssInput(error: Record<string, unknown>): unknown {
  return error.code === "PLUGIN_ERROR" ? error.pluginCode : error.code;
}

function importsSpecifier(css: unknown, specifier: string): boolean {
  if (typeof css !== "string" || !css.includes(specifier)) return false;
  for (const match of css.replace(CSS_COMMENT_RE, "").matchAll(CSS_IMPORT_RE)) {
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
    !importsSpecifier(postcssInput(error), path)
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
