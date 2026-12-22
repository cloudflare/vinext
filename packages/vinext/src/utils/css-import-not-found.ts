/**
 * Next.js reports a stylesheet `@import` it can't resolve as
 * `Module not found: Can't resolve '<specifier>'`: Turbopack formats every
 * resolve failure that way (turbopack-core/src/issue/resolve.rs), and
 * webpack's css-loader does too.
 *
 * Vite's CSS plugin (`vite:css`) leaves such an import to its bundled
 * postcss-import, which logs `Unable to resolve`, then opens the unresolved
 * specifier as a file. So the build fails with
 * `[postcss] ENOENT: no such file or directory, open '<specifier>'`, from the
 * top-level stylesheet or from any stylesheet it pulls in. A specifier Vite
 * resolved is an absolute path, so the unresolved `@import` is a relative
 * `path` on that error.
 *
 * Vite wraps every PostCSS error as `vite:css`, so a user PostCSS plugin's own
 * failed read of a relative path reaches us in the same shape. What tells the
 * two apart is where the read failed: postcss-import reads every `@import` in
 * its `loadImportContent`, which awaits Vite's loader, so that frame is on the
 * read error's async stack. Nothing else on the error says it: the CSS Vite
 * puts on it is only the top-level stylesheet's, and Vite reports the failed
 * resolve only as a log line. If a Vite upgrade renames that frame, the error
 * keeps Vite's ENOENT message, as before.
 *
 * Kept free of Node imports: the request error log, which also runs on
 * Workers, calls it.
 */
import { isUnknownRecord } from "./record.js";

const ABSOLUTE_PATH_RE = /^(?:[A-Za-z]:)?[\\/]/;
const POSTCSS_IMPORT_READ_FRAME_RE = /\n\s*at (?:async )?loadImportContent \(/;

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
 * still name the stylesheet being transformed. Any other error is left as it
 * is.
 */
export function rewriteUnresolvedCssImportError(error: unknown): boolean {
  if (!isUnknownRecord(error)) return false;
  const { plugin, syscall, path, message, stack } = error;
  if (
    plugin !== "vite:css" ||
    syscall !== "open" ||
    typeof path !== "string" ||
    ABSOLUTE_PATH_RE.test(path) ||
    typeof message !== "string" ||
    !message.includes("ENOENT") ||
    typeof stack !== "string" ||
    !POSTCSS_IMPORT_READ_FRAME_RE.test(stack)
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
