/**
 * Next.js reports a stylesheet `@import` it can't resolve as
 * `Module not found: Can't resolve '<specifier>'`: Turbopack formats every
 * resolve failure that way (turbopack-core/src/issue/resolve.rs), and
 * webpack's css-loader does too.
 *
 * Vite's CSS plugin (`vite:css`) leaves such an import to its bundled
 * postcss-import. When Vite's resolver can't find it, postcss-import logs
 * `Unable to resolve`, then opens the unresolved specifier as a file; an
 * alias whose target doesn't exist reaches the same read with the absolute
 * path the alias rewrote it to. So the build fails with
 * `[postcss] ENOENT: no such file or directory, open '<path>'`, from the
 * top-level stylesheet or from any stylesheet it pulls in.
 *
 * Vite wraps every PostCSS error as `vite:css`, so a user PostCSS plugin's own
 * failed read reaches us in the same shape. What tells the two apart is where
 * the read failed: postcss-import reads every `@import` in its
 * `loadImportContent`, in Vite's bundled `postcss-import.js`, which awaits
 * Vite's loader, so that frame is on the read error's async stack. Nothing
 * else on the error says it: the CSS Vite puts on it is only the top-level
 * stylesheet's, and Vite reports the failed resolve only as a log line. If a
 * Vite upgrade renames that function or file, the error keeps Vite's ENOENT
 * message, as before.
 *
 * With `css.transformer: "lightningcss"` (vinext sets it for
 * `experimental.useLightningcss`), Vite bundles `@import`s with Lightning
 * CSS instead. Its resolver hook returns an unresolved specifier unchanged
 * (an alias whose target doesn't exist, the absolute path), and its read hook
 * then opens it with `readFileSync`, so the error is
 * `[lightningcss] ENOENT: no such file or directory, open '<path>'`. No
 * PostCSS plugin runs on that path: the only file Vite reads inside Lightning
 * CSS's bundler is a stylesheet it pulls in, so the prefix is enough.
 *
 * Kept free of Node imports: the request error log, which also runs on
 * Workers, calls it.
 */
import { isUnknownRecord } from "./record.js";

// `runPostCSS` and `compileLightningCSS` prefix the message, and Vite
// overwrites `code` with the CSS, so the message's prefix is where the error
// code is; the path may contain "ENOENT".
const POSTCSS_ENOENT_MESSAGE_RE = /^\[postcss\] ENOENT: /;
const LIGHTNINGCSS_ENOENT_MESSAGE_RE = /^\[lightningcss\] ENOENT: /;
// `at async loadImportContent (file:///…/vite/dist/node/chunks/postcss-import.js:388:19)`
const POSTCSS_IMPORT_READ_FRAME_RE =
  /\n\s*at (?:async )?loadImportContent \([^\n]*[\\/]postcss-import\.js:\d+:\d+\)/;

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
    typeof message !== "string"
  ) {
    return false;
  }
  const isPostcssImportRead =
    POSTCSS_ENOENT_MESSAGE_RE.test(message) &&
    typeof stack === "string" &&
    POSTCSS_IMPORT_READ_FRAME_RE.test(stack);
  if (!isPostcssImportRead && !LIGHTNINGCSS_ENOENT_MESSAGE_RE.test(message)) return false;
  const notFound = cssModuleNotFoundMessage(path);
  error.message = notFound;
  // The stack is the failed file read inside postcss-import, not the import.
  error.stack = `${typeof error.name === "string" ? error.name : "Error"}: ${notFound}`;
  // postcss gives no position for this error, which Vite and Rolldown would
  // print as `:undefined:NaN` after the stylesheet's path.
  if (isUnknownRecord(error.loc) && typeof error.loc.line !== "number") delete error.loc;
  return true;
}
