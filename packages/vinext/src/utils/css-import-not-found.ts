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
 * specifier Vite resolved is an absolute path, so a relative `path` on that
 * error is the unresolved `@import`.
 *
 * Kept free of Node imports: the request error log, which also runs on
 * Workers, calls it.
 */
import { isUnknownRecord } from "./record.js";

const ABSOLUTE_PATH_RE = /^(?:[A-Za-z]:)?[\\/]/;

export function cssModuleNotFoundMessage(specifier: string): string {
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
    !message.includes("ENOENT")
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
