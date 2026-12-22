/**
 * Next.js reports a stylesheet `@import` it can't resolve as
 * `Module not found: Can't resolve '<specifier>'`: Turbopack formats every
 * resolve failure that way (turbopack-core/src/issue/resolve.rs), and
 * webpack's css-loader does too.
 *
 * Vite's CSS plugin (`vite:css`) leaves such an import to its bundled
 * postcss-import. When Vite's resolver can't find it, postcss-import logs
 * `Unable to resolve`, then opens the unresolved specifier as a file. So the
 * build fails with
 * `[postcss] ENOENT: no such file or directory, open '<specifier>'`, from the
 * top-level stylesheet or from any stylesheet it pulls in.
 *
 * With `css.transformer: "lightningcss"` (vinext sets it for
 * `experimental.useLightningcss`), Vite bundles `@import`s with Lightning
 * CSS instead. Its resolver hook returns an unresolved specifier unchanged,
 * and its read hook then opens it, so the error is
 * `[lightningcss] ENOENT: no such file or directory, open '<specifier>'`.
 *
 * An alias whose target doesn't exist reaches the same read, but with the
 * absolute path Vite's alias plugin rewrote the specifier to. Next.js names
 * the request as written, which the error no longer carries, so an absolute
 * path keeps Vite's ENOENT message, as before.
 *
 * Vite prefixes every error from those steps the same way, so other code's
 * failed read reaches us in the same shape: a user PostCSS plugin, a Sass
 * `additionalData` callback Vite runs on an imported .scss file, or a
 * `css.lightningcss` visitor. What tells them apart is who opened the file.
 * For an `@import`, it is Vite's own reader: the `load` option it gives
 * postcss-import, or the `read` hook it gives Lightning CSS, in Vite's
 * bundled `node/chunks/*.js`, in its package under `node_modules`. So that is
 * the first frame on the error's stack below Node's own `node:` frames, in dev
 * and in a Rolldown build. Nothing else on the error says it: the CSS Vite
 * puts on it is only the top-level stylesheet's, and Vite reports the failed
 * resolve only as a log line. If a Vite upgrade renames those functions or
 * moves that file, or Vite runs from outside `node_modules` (a linked
 * checkout), the error keeps Vite's ENOENT message, as before.
 *
 * Kept free of Node imports: the request error log, which also runs on
 * Workers, calls it.
 */
import { isUnknownRecord } from "./record.js";

// `runPostCSS` and `compileLightningCSS` prefix the message, and Vite
// overwrites `code` with the CSS, so the message's prefix is where the error
// code is; the path may contain "ENOENT". Each maps to the name of Vite's
// reader for that transformer:
// `at async Object.load (file:///…/vite/dist/node/chunks/node.js:37103:17)`
// `at read (file:///…/vite/dist/node/chunks/node.js:37948:24)`
const ENOENT_MESSAGE_RE = /^\[(postcss|lightningcss)\] ENOENT: /;
const VITE_IMPORT_READER = { postcss: "load", lightningcss: "read" } as const;
// The frame must be in the installed `vite` package (`dist/node/chunks/`) or
// Vite+'s `@voidzero-dev/vite-plus-core` (`dist/vite/node/chunks/`), which
// may also be installed as `vite`: a user's own bundle can have a
// `dist/node/chunks/` directory too.
const VITE_IMPORT_READER_FRAME_RE =
  /^at (?:async )?(?:Object\.)?(\w+) \([^\n]*[\\/]node_modules[\\/](?:vite|@voidzero-dev[\\/]vite-plus-core)[\\/]dist[\\/](?:vite[\\/])?node[\\/]chunks[\\/][\w.-]+\.js:\d+:\d+\)$/;
// A POSIX, Windows drive or UNC absolute path: what an alias rewrote the
// specifier to. Kept free of `node:path`, as the request error log runs on
// Workers too.
const ABSOLUTE_PATH_RE = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;
// Node's own frames, such as `at async open (node:internal/fs/promises:1345:25)`.
const NODE_FRAME_RE = /^at (?:[^\n]* \()?node:[^\n]*$/;

/** The first stack frame below Node's own: the code that opened the file. */
function firstNonNodeFrame(stack: string): string | undefined {
  for (const line of stack.split("\n")) {
    const frame = line.trim();
    if (frame.startsWith("at ") && !NODE_FRAME_RE.test(frame)) return frame;
  }
  return undefined;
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
    typeof message !== "string"
  ) {
    return false;
  }
  const transformer = ENOENT_MESSAGE_RE.exec(message)?.[1];
  if ((transformer !== "postcss" && transformer !== "lightningcss") || typeof stack !== "string") {
    return false;
  }
  const reader = VITE_IMPORT_READER_FRAME_RE.exec(firstNonNodeFrame(stack) ?? "")?.[1];
  if (reader !== VITE_IMPORT_READER[transformer]) return false;
  const notFound = cssModuleNotFoundMessage(path);
  error.message = notFound;
  // The stack is Vite's failed file read, not the import.
  error.stack = `${typeof error.name === "string" ? error.name : "Error"}: ${notFound}`;
  // postcss gives no position for this error, which Vite and Rolldown would
  // print as `:undefined:NaN` after the stylesheet's path.
  if (isUnknownRecord(error.loc) && typeof error.loc.line !== "number") delete error.loc;
  return true;
}
